import { emitContainerStateAlert } from '../event/index.js';
import type { Container } from '../model/container.js';
import { getContainer } from '../store/container.js';
import {
  ContainerStateAlertTracker,
  isDrydockInitiatedStateChange,
  type RestartLoopConfiguration,
} from '../watchers/providers/docker/container-state-alerts.js';

/** Edge tunnel message type and Standard-mode SSE event type Portwing sends. */
export const PORTWING_CONTAINER_EVENT = 'dd:container-event';

/** Capability a Portwing agent advertises when it replays missed container events after a reconnect. */
export const CAPABILITY_EVENT_REPLAY = 'event-replay';

/** Larger than the agent's 512 event replay ring, with room for the overlap on a reconnect. */
export const PORTWING_EVENT_DEDUPE_CAPACITY = 1024;
const MAX_DEDUPE_KEY_LENGTH = 512;
/** Event times further ahead than this are a skewed agent clock, so receive time is used. */
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const TIME_NANO_PATTERN = /^\d{1,25}$/;
const NANOS_PER_MS = 1_000_000n;

const TRACKED_ACTIONS: ReadonlySet<string> = new Set(['die', 'oom', 'stop', 'start']);

interface PortwingStateAlertLog {
  debug: (message: string) => void;
}

/** Docker event time in ms from `timeNano`, or undefined when it is unusable or implausible. */
function parseEventTimeMs(timeNano: unknown): number | undefined {
  if (typeof timeNano !== 'string' || !TIME_NANO_PATTERN.test(timeNano)) {
    return undefined;
  }
  const eventTimeMs = Number(BigInt(timeNano) / NANOS_PER_MS);
  return eventTimeMs > Date.now() + MAX_FUTURE_SKEW_MS ? undefined : eventTimeMs;
}

/**
 * Portwing agents forward raw Docker die/oom/stop/start/restart events (lossy on Edge, no
 * replay after a Docker stream reconnect) for every inventoried container. The
 * controller classifies them with the same tracker local watchers use, so one crash is
 * one alert, restart loops and Drydock's own updates and rollbacks behave identically.
 * `start` only closes a pending stop, and `restart` is ignored: neither is counted as a crash.
 *
 * An agent that advertises `event-replay` also replays what it missed after a reconnect, so
 * its events carry `timeNano` and `dedupeKey`. Those are deduplicated on `dedupeKey` alone
 * (the `replayed` flag uses the agent clock and is only advisory) and restart loops are
 * windowed on event time, so a catch-up burst is not read as a crash loop.
 */
export class PortwingStateAlerts {
  private readonly tracker: ContainerStateAlertTracker;

  /** Recently seen `dedupeKey`s, least recently seen first. */
  private readonly seenKeys = new Set<string>();

  constructor(
    private readonly agentName: string,
    log: PortwingStateAlertLog,
    restartLoop: RestartLoopConfiguration = {},
  ) {
    this.tracker = new ContainerStateAlertTracker(
      {
        // The store holds only containers Drydock watches (its own watch/include rules
        // already applied to the agent inventory), and an id from another agent never matches.
        getContainer: (containerId): Container | undefined => {
          const stored = getContainer(containerId);
          return stored?.agent === this.agentName ? stored : undefined;
        },
        // The controller has no Docker handle here; the events carry the exit code and OOM flag.
        inspectContainer: async () => undefined,
        isDrydockInitiated: (container) => isDrydockInitiatedStateChange(container),
        emit: (payload) => emitContainerStateAlert(payload),
        log,
      },
      { restartLoopThreshold: restartLoop.threshold, restartLoopWindowSeconds: restartLoop.window },
    );
  }

  /**
   * Feed one `dd:container-event` payload; malformed or non-crash events are ignored.
   * `replayCapable` is whether the sending agent advertised `event-replay`.
   */
  observe(data: unknown, replayCapable = false): void {
    if (!data || typeof data !== 'object') {
      return;
    }
    const payload = data as Record<string, unknown>;
    const { containerId, action, exitCode } = payload;
    if (
      typeof containerId !== 'string' ||
      containerId.length === 0 ||
      typeof action !== 'string' ||
      !TRACKED_ACTIONS.has(action)
    ) {
      return;
    }
    const dockerEvent = {
      Action: action,
      id: containerId,
      Actor: {
        ID: containerId,
        Attributes: Number.isInteger(exitCode) ? { exitCode } : {},
      },
    };
    if (!replayCapable) {
      this.tracker.observe(dockerEvent);
      return;
    }
    // A repeated `start` is harmless, so it takes no place among the remembered keys.
    if (action !== 'start' && this.isDuplicate(payload.dedupeKey)) {
      return;
    }
    this.tracker.observe(dockerEvent, {
      eventTimeMs: parseEventTimeMs(payload.timeNano),
      replayed: payload.replayed === true,
    });
  }

  /** True when `dedupeKey` was seen lately; otherwise remembers it. No usable key never dedupes. */
  private isDuplicate(dedupeKey: unknown): boolean {
    if (
      typeof dedupeKey !== 'string' ||
      dedupeKey.length === 0 ||
      dedupeKey.length > MAX_DEDUPE_KEY_LENGTH
    ) {
      return false;
    }
    const seen = this.seenKeys.delete(dedupeKey);
    this.seenKeys.add(dedupeKey);
    if (!seen && this.seenKeys.size > PORTWING_EVENT_DEDUPE_CAPACITY) {
      // Sets iterate in insertion order, so the first key is the least recently seen.
      this.seenKeys.delete(this.seenKeys.values().next().value as string);
    }
    return seen;
  }

  dispose(): void {
    this.tracker.dispose();
  }
}
