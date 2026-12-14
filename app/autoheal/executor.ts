/**
 * Auto-heal restart executor.
 *
 * Restarts an opted-in container (`dd.autoheal=true`, or `DD_AUTOHEAL_ENABLED`) that
 * stays unhealthy, with a delay before each restart, a cooldown between restarts, a
 * retry cap per episode, and caps across the whole process so a bad day on a big
 * fleet can't become a restart storm.
 *
 * An episode is one unhealthy stretch of one container. A transition to `unhealthy`
 * opens it and schedules a restart after the policy delay. Any transition to
 * `healthy` closes it and resets the counter, and cancels a restart that hasn't
 * fired. `starting` and `none` change nothing: a restarted container passes through
 * `starting` on its way back to `unhealthy`, and that has to stay one episode.
 *
 * Every timer re-reads the container from the store when it fires and only acts if
 * the container still exists and is still unhealthy. After a restart the next check
 * is scheduled straight away (cooldown, then delay), so a container that comes back
 * unhealthy without the store seeing a transition in between still gets its next
 * restart, or its give-up, rather than stalling silently.
 *
 * Restarts go through the same path as `POST /api/v1/containers/:id/restart`: the
 * docker trigger's watcher's Docker API, which for an agent-managed container is the
 * agent's controller-side Docker transport. An agent that doesn't advertise that
 * transport can't be restarted from here and is skipped.
 */
import { containerStopArgsBestEffort } from '../agent/portwing-request-timeout.js';
import { recordAuditEvent } from '../api/audit-events.js';
import {
  AGENT_LIFECYCLE_UNSUPPORTED_ERROR,
  findDockerTriggerForContainer,
  isAgentLifecycleUnsupported,
  NO_DOCKER_TRIGGER_FOUND_ERROR,
} from '../api/docker-trigger.js';
import { getAutohealDefaults, getServerConfiguration } from '../configuration/index.js';
import {
  type ContainerHealthStatusChangeEventPayload,
  type ContainerLifecycleEventPayload,
  emitAutohealGaveUp,
  emitAutohealRestarted,
  registerContainerHealthStatusChange,
  registerContainerRemoved,
} from '../event/index.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import type { Container } from '../model/container.js';
import * as registry from '../registry/index.js';
import * as storeContainer from '../store/container.js';
import {
  getActiveOperationByContainerId,
  getActiveOperationByContainerIdentity,
} from '../store/update-operation.js';
import { isRollbackMonitorActive } from '../triggers/providers/docker/rollback-monitor-registry.js';
import { getErrorMessage } from '../util/error.js';
import { type AutohealPolicy, resolveAutohealPolicy } from './policy.js';

const log = logger.child({ component: 'autoheal' });

/**
 * At most this many auto-heal restarts run at once, across every container.
 * Docker restarts are slow (each waits out the stop timeout), and two keeps a
 * mass failure, such as a host losing its network, from hammering the daemon.
 */
export const AUTOHEAL_MAX_CONCURRENT_RESTARTS = 2;

/**
 * At most this many auto-heal restarts start in any rolling minute, across every
 * container. A mass failure drains through at a steady pace instead of all at once.
 */
export const AUTOHEAL_MAX_RESTARTS_PER_MINUTE = 10;

/** The rolling window `AUTOHEAL_MAX_RESTARTS_PER_MINUTE` counts over. */
const AUTOHEAL_RATE_WINDOW_MS = 60 * 1000;

/**
 * How long a restart waits before checking again when it was held back (a
 * global cap was full, or an update was in flight). A held-back restart is
 * never dropped and doesn't count as an attempt.
 */
export const AUTOHEAL_DEFER_MS = 10 * 1000;

const HANDLER_OPTIONS = { id: 'autoheal' };

interface Episode {
  key: string;
  containerId: string;
  watcher: string;
  agent?: string;
  /** Restarts run in this episode, failed ones included. */
  attempts: number;
  /** When the last restart in this episode finished (or started, while it runs). */
  lastRestartAt?: number;
  /** At most one: the next check of this container. */
  timer?: ReturnType<typeof setTimeout>;
  /** This episode's restart is running. */
  inFlight: boolean;
  /** The give-up has been announced; stay quiet until the container is healthy. */
  gaveUp: boolean;
}

type DockerContainerHandle = {
  restart: (options?: { t: number }) => Promise<void>;
  inspect: () => Promise<unknown>;
};

type DockerWatcher = {
  dockerApi: {
    getContainer: (id: string) => DockerContainerHandle;
  };
};

const episodes = new Map<string, Episode>();
// Containers with a restart running, by episode key. Outlives an episode closed
// mid-restart, so a fresh episode for the same container can't start a second one.
const restartingKeys = new Set<string>();
let inFlightRestarts = 0;
let restartStartTimes: number[] = [];
let subscriptions: Array<() => void> = [];

function episodeKey(identity: { id: string; watcher: string; agent?: string }): string {
  return `${identity.agent ?? ''}\u0000${identity.watcher}\u0000${identity.id}`;
}

function closeEpisode(key: string): void {
  const episode = episodes.get(key);
  if (!episode) {
    return;
  }
  // Stryker disable next-line ConditionalExpression: clearTimeout(undefined) is a no-op, so always calling it is equivalent
  if (episode.timer !== undefined) {
    clearTimeout(episode.timer);
  }
  episodes.delete(key);
}

// Callers only arm a timer on an episode with none pending: the handler skips an
// episode that has one, and a timer clears its own slot before it runs.
function armTimer(episode: Episode, delayMs: number): void {
  const timer = setTimeout(
    () => {
      episode.timer = undefined;
      void check(episode);
    },
    Math.max(0, delayMs),
  );
  timer.unref();
  episode.timer = timer;
}

/**
 * Schedule the next check: the policy delay, counted from the later of now and
 * the end of the previous restart's cooldown.
 */
function scheduleNext(episode: Episode, policy: AutohealPolicy): void {
  const now = Date.now();
  const earliest =
    episode.lastRestartAt === undefined
      ? now
      : Math.max(now, episode.lastRestartAt + policy.cooldownMs);
  armTimer(episode, earliest + policy.delayMs - now);
}

function resolvePolicy(container: Container): AutohealPolicy {
  return resolveAutohealPolicy(container.labels, getAutohealDefaults(), {
    containerName: container.name,
  });
}

/** Why a restart has to wait (an update, or Docker restarting it), or undefined. */
function getUpdateBlocker(container: Container): string | undefined {
  // Docker's own restart policy is already restarting it. `status` is Docker's
  // State.Status, kept current from inspect on die/restart events (local) and from the
  // agent's inventory (agent), so 'restarting' means State.Restarting is true.
  if (container.status === 'restarting') {
    return 'Docker is already restarting it';
  }
  if (
    getActiveOperationByContainerId(container.id, { agent: container.agent }) !== undefined ||
    getActiveOperationByContainerIdentity(container.identityKey) !== undefined
  ) {
    return 'an update operation is in flight';
  }
  if (isRollbackMonitorActive(container)) {
    return 'the post-update health monitor is still watching';
  }
  return undefined;
}

/** Why this container can't be restarted from here at all, or undefined when it can. */
function getRestartUnsupportedReason(container: Container): string | undefined {
  if (!getServerConfiguration().feature.containeractions) {
    return 'container actions are disabled';
  }
  if (isAgentLifecycleUnsupported(container)) {
    return AGENT_LIFECYCLE_UNSUPPORTED_ERROR;
  }
  return undefined;
}

function reserveRestartSlot(): boolean {
  const now = Date.now();
  restartStartTimes = restartStartTimes.filter(
    (startedAt) => now - startedAt < AUTOHEAL_RATE_WINDOW_MS,
  );
  if (
    inFlightRestarts >= AUTOHEAL_MAX_CONCURRENT_RESTARTS ||
    restartStartTimes.length >= AUTOHEAL_MAX_RESTARTS_PER_MINUTE
  ) {
    return false;
  }
  restartStartTimes.push(now);
  inFlightRestarts += 1;
  return true;
}

async function restartThroughDocker(container: Container): Promise<void> {
  const trigger = findDockerTriggerForContainer(registry.getState().trigger, container);
  if (!trigger) {
    throw new Error(NO_DOCKER_TRIGGER_FOUND_ERROR);
  }
  const { dockerApi } = trigger.getWatcher(container) as unknown as DockerWatcher;
  const handle = dockerApi.getContainer(container.id);
  // The container's own stop timeout, so a slow stop isn't cut off at the default.
  await handle.restart(...(await containerStopArgsBestEffort(handle)));
}

/** Run a side effect of a restart or give-up; one failing must not stop the others. */
async function bestEffort(what: string, run: () => void | Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error: unknown) {
    log.warn(`Auto-heal could not ${what} (${sanitizeLogParam(getErrorMessage(error))})`);
  }
}

async function giveUp(episode: Episode, container: Container): Promise<void> {
  episode.gaveUp = true;
  const { attempts } = episode;
  log.warn(
    `Auto-heal is giving up on container ${sanitizeLogParam(container.name)} after ${attempts} restart${attempts === 1 ? '' : 's'}; it is still unhealthy`,
  );
  await bestEffort('record the give-up', () =>
    recordAuditEvent({
      action: 'autoheal-gave-up',
      container,
      status: 'error',
      details: `Still unhealthy after ${attempts} auto-heal restart${attempts === 1 ? '' : 's'}`,
    }),
  );
  await bestEffort('announce the give-up', () =>
    emitAutohealGaveUp({
      containerId: container.id,
      containerName: container.name,
      watcher: container.watcher,
      ...(container.agent ? { agent: container.agent } : {}),
      attempts,
      lastStatus: 'unhealthy',
      timestamp: new Date().toISOString(),
    }),
  );
}

async function restart(episode: Episode, container: Container): Promise<void> {
  episode.inFlight = true;
  restartingKeys.add(episode.key);
  episode.attempts += 1;
  episode.lastRestartAt = Date.now();
  const attempt = episode.attempts;
  let failure: string | undefined;
  log.info(
    `Auto-heal restarting unhealthy container ${sanitizeLogParam(container.name)} (attempt ${attempt})`,
  );
  try {
    await restartThroughDocker(container);
  } catch (error: unknown) {
    failure = getErrorMessage(error);
    log.warn(
      `Auto-heal restart ${attempt} of container ${sanitizeLogParam(container.name)} failed (${sanitizeLogParam(failure)})`,
    );
  } finally {
    inFlightRestarts -= 1;
    episode.inFlight = false;
    restartingKeys.delete(episode.key);
  }
  const success = failure === undefined;
  await bestEffort('record the restart', () =>
    recordAuditEvent({
      action: 'autoheal-restart',
      container,
      status: success ? 'success' : 'error',
      details: success
        ? `Auto-heal restart ${attempt} of an unhealthy container`
        : `Auto-heal restart ${attempt} failed: ${failure}`,
    }),
  );
  await bestEffort('announce the restart', () =>
    emitAutohealRestarted({
      containerId: container.id,
      containerName: container.name,
      watcher: container.watcher,
      ...(container.agent ? { agent: container.agent } : {}),
      attempt,
      success,
      ...(failure === undefined ? {} : { error: failure }),
    }),
  );

  // The container went healthy or was removed while the restart ran: the episode is
  // closed and there is nothing left to schedule.
  if (episodes.get(episode.key) !== episode) {
    return;
  }
  episode.lastRestartAt = Date.now();
  const current = storeContainer.getContainer(episode.containerId);
  if (!current) {
    closeEpisode(episode.key);
    return;
  }
  const policy = resolvePolicy(current);
  if (!policy.enabled) {
    closeEpisode(episode.key);
    return;
  }
  scheduleNext(episode, policy);
}

/** A timer fired: act only if the container still exists and is still unhealthy. */
async function check(episode: Episode): Promise<void> {
  try {
    const container = storeContainer.getContainer(episode.containerId);
    if (!container) {
      closeEpisode(episode.key);
      return;
    }
    if (container.health !== 'unhealthy') {
      return;
    }
    const policy = resolvePolicy(container);
    if (!policy.enabled) {
      closeEpisode(episode.key);
      return;
    }
    const unsupported = getRestartUnsupportedReason(container);
    if (unsupported !== undefined) {
      log.debug(
        `Auto-heal skipping container ${sanitizeLogParam(container.name)}: ${sanitizeLogParam(unsupported)}`,
      );
      return;
    }
    if (episode.attempts >= policy.maxRetries) {
      await giveUp(episode, container);
      return;
    }
    const blocker = restartingKeys.has(episode.key)
      ? 'a restart of it is already running'
      : getUpdateBlocker(container);
    if (blocker !== undefined) {
      log.debug(
        `Auto-heal holding container ${sanitizeLogParam(container.name)}: ${blocker}; checking again in ${AUTOHEAL_DEFER_MS}ms`,
      );
      armTimer(episode, AUTOHEAL_DEFER_MS);
      return;
    }
    if (!reserveRestartSlot()) {
      log.debug(
        `Auto-heal holding container ${sanitizeLogParam(container.name)}: the global restart cap is full; checking again in ${AUTOHEAL_DEFER_MS}ms`,
      );
      armTimer(episode, AUTOHEAL_DEFER_MS);
      return;
    }
    await restart(episode, container);
  } catch (error: unknown) {
    log.warn(
      `Auto-heal check failed for container ${sanitizeLogParam(episode.containerId)} (${sanitizeLogParam(getErrorMessage(error))})`,
    );
  }
}

function handleHealthStatusChange(payload: ContainerHealthStatusChangeEventPayload): void {
  try {
    const key = episodeKey({
      id: payload.containerId,
      watcher: payload.watcher,
      agent: payload.agent,
    });
    if (payload.health === 'healthy') {
      closeEpisode(key);
      return;
    }
    if (payload.health !== 'unhealthy') {
      return;
    }
    const container = storeContainer.getContainer(payload.containerId);
    if (!container) {
      closeEpisode(key);
      return;
    }
    const policy = resolvePolicy(container);
    if (!policy.enabled) {
      closeEpisode(key);
      return;
    }
    let episode = episodes.get(key);
    if (!episode) {
      episode = {
        key,
        containerId: payload.containerId,
        watcher: payload.watcher,
        // Stryker disable next-line ObjectLiteral: Episode.agent is write-only, nothing reads it; the agent is already part of the episode key
        ...(payload.agent ? { agent: payload.agent } : {}),
        attempts: 0,
        inFlight: false,
        gaveUp: false,
      };
      episodes.set(key, episode);
    }
    if (episode.timer !== undefined || episode.inFlight || episode.gaveUp) {
      return;
    }
    scheduleNext(episode, policy);
  } catch (error: unknown) {
    log.warn(
      `Auto-heal could not handle a health change (${sanitizeLogParam(getErrorMessage(error))})`,
    );
  }
}

function handleContainerRemoved(payload: ContainerLifecycleEventPayload): void {
  if (payload.id === undefined || payload.watcher === undefined) {
    return;
  }
  closeEpisode(episodeKey({ id: payload.id, watcher: payload.watcher, agent: payload.agent }));
}

/** Start listening. Idempotent. */
export function init(): void {
  if (subscriptions.length > 0) {
    return;
  }
  subscriptions = [
    registerContainerHealthStatusChange(handleHealthStatusChange, HANDLER_OPTIONS),
    registerContainerRemoved(handleContainerRemoved),
  ];
}

/**
 * Stop listening and cancel every pending restart. A restart already running is
 * left to finish; it finds its episode gone and schedules nothing.
 */
export function shutdown(): void {
  for (const unsubscribe of subscriptions) {
    unsubscribe();
  }
  subscriptions = [];
  for (const episode of episodes.values()) {
    // Stryker disable next-line ConditionalExpression: clearTimeout(undefined) is a no-op, so always calling it is equivalent
    if (episode.timer !== undefined) {
      clearTimeout(episode.timer);
    }
  }
  episodes.clear();
  restartStartTimes = [];
}
