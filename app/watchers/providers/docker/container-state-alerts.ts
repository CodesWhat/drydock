import type Joi from 'joi';
import {
  type ContainerStateAlertEventPayload,
  emitContainerStateAlert,
} from '../../../event/index.js';
import { type Container, isRollbackContainerName } from '../../../model/container.js';
import { getContainer } from '../../../store/container.js';
import { getOperationsByContainerId } from '../../../store/update-operation.js';
import { getErrorMessage } from '../../../util/error.js';

/** Restarts (crashes) inside the window that make a restart loop. */
const DEFAULT_RESTART_LOOP_THRESHOLD = 3;
/** Restart loop window, in seconds. */
const DEFAULT_RESTART_LOOP_WINDOW_SECONDS = 300;
/**
 * Docker emits `oom`, `die` and (for an explicit stop) `stop` within milliseconds of each
 * other, and `stop` can come before `die`. Wait this long after the first of them before
 * classifying, so one crash produces one alert whichever of the three arrives first.
 */
export const STATE_ALERT_SETTLE_MS = 1500;
/** Updates and rollbacks keep stopping and recreating containers shortly after they end. */
const DRYDOCK_OPERATION_GRACE_MS = 60 * 1000;

export interface RestartLoopConfiguration {
  threshold?: number;
  window?: number;
}

export function getRestartLoopConfigurationSchema(joi: typeof Joi) {
  return joi.object({
    threshold: joi.number().integer().min(2),
    window: joi.number().integer().min(1),
  });
}

type UnknownRecord = Record<string, unknown>;

/** Suffix added to the reason of an alert for an event the agent replayed after a reconnect. */
const CAUGHT_UP_SUFFIX = ' (caught up after reconnect)';

interface PendingStateEvent {
  exitCode?: number;
  oom: boolean;
  stopped: boolean;
  /** A `die` or `oom` was seen. A `stop` on its own is not a state change to report. */
  exited: boolean;
  /** Latest Docker event time seen for this crash, when the source supplies one. */
  eventTimeMs?: number;
  replayed: boolean;
  timer: ReturnType<typeof setTimeout>;
}

interface ContainerStateAlertLog {
  debug: (message: string) => void;
}

export interface ContainerStateAlertDependencies {
  getContainer: (containerId: string) => Container | undefined;
  inspectContainer: (containerId: string) => Promise<unknown>;
  /** True when Drydock itself is stopping/recreating this container (update or rollback). */
  isDrydockInitiated: (container: Container) => boolean;
  emit: (payload: ContainerStateAlertEventPayload) => Promise<void>;
  log: ContainerStateAlertLog;
  now?: () => number;
}

/** What a source with its own event clock (a Portwing agent catching up) adds to an event. */
export interface ContainerStateEventContext {
  /** Docker event time in ms. Windows restart loops instead of the receive time. */
  eventTimeMs?: number;
  /** The event was replayed after a reconnect rather than seen live. */
  replayed?: boolean;
}

export interface ContainerStateAlertOptions {
  restartLoopThreshold?: number;
  restartLoopWindowSeconds?: number;
  settleMs?: number;
}

function asRecord(value: unknown): UnknownRecord | undefined {
  return value && typeof value === 'object' ? (value as UnknownRecord) : undefined;
}

function resolveContainerId(dockerEvent: UnknownRecord): string | undefined {
  if (typeof dockerEvent.id === 'string' && dockerEvent.id !== '') {
    return dockerEvent.id;
  }
  const actorId = asRecord(dockerEvent.Actor)?.ID;
  return typeof actorId === 'string' ? actorId : undefined;
}

function parseExitCode(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number.parseInt(value, 10) : value;
  return typeof parsed === 'number' && Number.isInteger(parsed) ? parsed : undefined;
}

function describeExit(exitCode: number | undefined): string {
  return exitCode === undefined ? 'exited' : `exit code ${exitCode}`;
}

/**
 * Turns Docker `die` / `oom` / `stop` events into container state alerts: stopped, exited
 * non-zero, OOM-killed, restart loop.
 *
 * Only containers in the store (the ones Drydock watches) alert, and never while Drydock is
 * itself replacing the container. The three raw events for one crash are coalesced into one
 * alert. Once a restart loop is reported, the per-crash alerts for that container pause
 * until the window passes, so a crash-looping container sends one message, not one per
 * crash.
 */
export class ContainerStateAlertTracker {
  private readonly pending = new Map<string, PendingStateEvent>();

  private readonly crashTimes = new Map<string, number[]>();

  private readonly loopAlertedAt = new Map<string, number>();

  private readonly threshold: number;

  private readonly windowMs: number;

  private readonly settleMs: number;

  private disposed = false;

  constructor(
    private readonly deps: ContainerStateAlertDependencies,
    options: ContainerStateAlertOptions = {},
  ) {
    this.threshold = options.restartLoopThreshold ?? DEFAULT_RESTART_LOOP_THRESHOLD;
    this.windowMs =
      (options.restartLoopWindowSeconds ?? DEFAULT_RESTART_LOOP_WINDOW_SECONDS) * 1000;
    this.settleMs = options.settleMs ?? STATE_ALERT_SETTLE_MS;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  observe(dockerEvent: unknown, context: ContainerStateEventContext = {}): void {
    const record = asRecord(dockerEvent);
    if (!record || this.disposed) {
      return;
    }
    const action = record.Action ?? record.status;
    if (action !== 'die' && action !== 'oom' && action !== 'stop' && action !== 'start') {
      return;
    }
    const containerId = resolveContainerId(record);
    if (!containerId) {
      return;
    }
    if (action === 'start') {
      this.closeStopped(containerId, context.eventTimeMs);
      return;
    }

    const { eventTimeMs } = context;
    let entry = this.pending.get(containerId);
    if (
      entry?.eventTimeMs !== undefined &&
      eventTimeMs !== undefined &&
      eventTimeMs - entry.eventTimeMs > this.settleMs
    ) {
      // A catch-up burst delivers many crashes in one tick; their event times say they are
      // separate crashes, so close the pending one instead of coalescing them into it.
      clearTimeout(entry.timer);
      void this.settle(containerId);
      entry = undefined;
    }
    if (!entry) {
      entry = {
        oom: false,
        stopped: false,
        exited: false,
        replayed: false,
        timer: setTimeout(() => {
          void this.settle(containerId);
        }, this.settleMs),
      };
      this.pending.set(containerId, entry);
    }

    if (eventTimeMs !== undefined) {
      entry.eventTimeMs = Math.max(entry.eventTimeMs ?? eventTimeMs, eventTimeMs);
    }
    if (context.replayed === true) {
      entry.replayed = true;
    }

    if (action === 'stop') {
      entry.stopped = true;
      return;
    }
    entry.exited = true;
    if (action === 'oom') {
      entry.oom = true;
    } else {
      const attributes = asRecord(asRecord(record.Actor)?.Attributes);
      entry.exitCode = parseExitCode(attributes?.exitCode);
    }
  }

  /** A new run began, so a pending stop must not be read as the reason the new run exits. */
  private closeStopped(containerId: string, startedAtMs = Number.POSITIVE_INFINITY): void {
    const entry = this.pending.get(containerId);
    if (entry?.stopped && startedAtMs >= (entry.eventTimeMs ?? 0)) {
      clearTimeout(entry.timer);
      void this.settle(containerId);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    this.crashTimes.clear();
    this.loopAlertedAt.clear();
  }

  private async settle(containerId: string): Promise<void> {
    // The timer only exists while the entry does, and dispose() clears every timer.
    const entry = this.pending.get(containerId) as PendingStateEvent;
    this.pending.delete(containerId);
    if (!entry.exited) {
      return;
    }
    try {
      await this.classify(containerId, entry);
    } catch (e: unknown) {
      this.deps.log.debug(
        `Unable to evaluate state alert for container id=[${containerId}] (${getErrorMessage(e)})`,
      );
    }
  }

  private async classify(containerId: string, entry: PendingStateEvent): Promise<void> {
    const container = this.deps.getContainer(containerId);
    if (!container) {
      return;
    }
    if (isRollbackContainerName(container.name) || this.deps.isDrydockInitiated(container)) {
      return;
    }

    let { exitCode } = entry;
    let oomKilled = entry.oom;
    try {
      const state = asRecord(asRecord(await this.deps.inspectContainer(containerId))?.State);
      oomKilled = oomKilled || state?.OOMKilled === true;
      exitCode = exitCode ?? parseExitCode(state?.ExitCode);
    } catch {
      // The container may already be gone (auto-remove); the events carry enough to classify.
    }

    const now = entry.eventTimeMs ?? this.now();
    const caughtUp = entry.replayed ? { replayed: true } : {};
    const withSuffix = (reason: string) =>
      entry.replayed ? `${reason}${CAUGHT_UP_SUFFIX}` : reason;
    const base = { containerName: container.name, container, exitCode, ...caughtUp };

    if (!entry.stopped) {
      const loop = this.recordCrash(containerId, now);
      if (loop !== undefined) {
        await this.deps.emit({
          ...base,
          kind: 'container-restart-loop',
          reason: withSuffix('restart loop'),
          restartCount: loop,
          windowSeconds: this.windowMs / 1000,
        });
        return;
      }
      if (this.isLoopActive(containerId, now)) {
        return;
      }
    }

    if (oomKilled) {
      await this.deps.emit({
        ...base,
        kind: 'container-oom-killed',
        reason: withSuffix('out of memory'),
      });
      return;
    }
    if (entry.stopped || exitCode === 0) {
      await this.deps.emit({
        ...base,
        kind: 'container-stopped',
        reason: withSuffix(describeExit(exitCode)),
      });
      return;
    }
    await this.deps.emit({
      ...base,
      kind: 'container-exited',
      reason: withSuffix(describeExit(exitCode)),
    });
  }

  /** Record a crash; returns the crash count when it newly completes a restart loop. */
  private recordCrash(containerId: string, now: number): number | undefined {
    const recent = (this.crashTimes.get(containerId) ?? []).filter(
      (at) => now - at < this.windowMs,
    );
    recent.push(now);
    this.crashTimes.set(containerId, recent);
    if (recent.length < this.threshold || this.isLoopActive(containerId, now)) {
      return undefined;
    }
    this.loopAlertedAt.set(containerId, now);
    return recent.length;
  }

  private isLoopActive(containerId: string, now: number): boolean {
    const alertedAt = this.loopAlertedAt.get(containerId);
    return alertedAt !== undefined && now - alertedAt < this.windowMs;
  }
}

/**
 * A container Drydock is updating or rolling back is stopped and recreated on purpose.
 * That covers an operation still running and one that ended moments ago, because the
 * replacement container keeps starting and stopping for a short while after the terminal
 * state is written.
 */
export function isDrydockInitiatedStateChange(container: Container, nowMs = Date.now()): boolean {
  return getOperationsByContainerId(container.id).some((operation) => {
    if (operation.status === 'queued') {
      return false;
    }
    if (operation.completedAt === undefined) {
      return true;
    }
    return nowMs - Date.parse(operation.completedAt) < DRYDOCK_OPERATION_GRACE_MS;
  });
}

interface ContainerStateAlertWatcher {
  dockerApi: { getContainer: (containerId: string) => { inspect: () => Promise<unknown> } };
  log: ContainerStateAlertLog;
  configuration: { restartloop?: RestartLoopConfiguration };
}

export function createContainerStateAlertTracker(
  watcher: ContainerStateAlertWatcher,
): ContainerStateAlertTracker {
  return new ContainerStateAlertTracker(
    {
      getContainer: (containerId) => getContainer(containerId),
      inspectContainer: async (containerId) =>
        watcher.dockerApi.getContainer(containerId).inspect(),
      isDrydockInitiated: (container) => isDrydockInitiatedStateChange(container),
      emit: (payload) => emitContainerStateAlert(payload),
      log: { debug: (message) => watcher.log.debug(message) },
    },
    {
      restartLoopThreshold: watcher.configuration.restartloop?.threshold,
      restartLoopWindowSeconds: watcher.configuration.restartloop?.window,
    },
  );
}
