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
import {
  type AutohealEpisodeRecord,
  deleteEpisode,
  episodeKey,
  listEpisodes,
  saveEpisode,
} from '../store/autoheal-episode.js';
import * as storeContainer from '../store/container.js';
import {
  getActiveOperationByContainerId,
  getActiveOperationByContainerIdentity,
} from '../store/update-operation.js';
import { readWithDeadline } from '../triggers/providers/docker/docker-read-deadline.js';
import { isRollbackMonitorActive } from '../triggers/providers/docker/rollback-monitor-registry.js';
import {
  type LifecycleDockerApi,
  type LifecycleInspection,
  runContainerLifecycleAction,
} from '../updates/container-lifecycle.js';
import { getErrorMessage, getErrorStatusCode } from '../util/error.js';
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

interface Episode extends AutohealEpisodeRecord {
  key: string;
  timer?: ReturnType<typeof setTimeout>;
  checking: boolean;
  restored: boolean;
}

const episodes = new Map<string, Episode>();
// Containers with a restart running, by episode key. Outlives an episode closed
// mid-restart, so a fresh episode for the same container can't start a second one.
const restartingKeys = new Set<string>();
let inFlightRestarts = 0;
let restartStartTimes: number[] = [];
let subscriptions: Array<() => void> = [];
let restoreTimer: ReturnType<typeof setTimeout> | undefined;
let healthRetryTimer: ReturnType<typeof setTimeout> | undefined;
const pendingHealthChanges = new Map<string, ContainerHealthStatusChangeEventPayload>();
const closedDuringRestore = new Set<string>();

function persistEpisode(episode: Episode): void {
  const { containerId, watcher, agent, attempts, lastRestartAt, nextCheckAt, gaveUp } = episode;
  saveEpisode(episode.key, {
    containerId,
    watcher,
    agent,
    attempts,
    lastRestartAt,
    nextCheckAt,
    gaveUp,
  });
}

function getEpisodeContainer(episode: Episode): Container | undefined {
  const container = storeContainer.getContainer(episode.containerId);
  return container && episodeKey(container) === episode.key ? container : undefined;
}

function closeEpisode(key: string): void {
  pendingHealthChanges.delete(key);
  if (restoreTimer !== undefined) {
    closedDuringRestore.add(key);
  }
  const episode = episodes.get(key);
  if (!episode) {
    return;
  }
  // Stryker disable next-line ConditionalExpression: clearTimeout(undefined) is a no-op, so always calling it is equivalent
  if (episode.timer !== undefined) {
    clearTimeout(episode.timer);
  }
  episodes.delete(key);
  deleteEpisode(key);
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

function nextCheckAt(episode: Episode, policy: AutohealPolicy): number {
  const now = Date.now();
  const cooldownThrough =
    episode.lastRestartAt === undefined ? now : episode.lastRestartAt + policy.cooldownMs;
  return Math.max(now, cooldownThrough) + policy.delayMs;
}

function scheduleNext(episode: Episode, policy: AutohealPolicy): void {
  episode.nextCheckAt = nextCheckAt(episode, policy);
  try {
    persistEpisode(episode);
  } finally {
    armTimer(episode, episode.nextCheckAt - Date.now());
  }
}

function deferCheck(episode: Episode): void {
  armTimer(episode, Math.max(AUTOHEAL_DEFER_MS, episode.nextCheckAt - Date.now()));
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

function reserveRestartSlot(): number | undefined {
  const now = Date.now();
  restartStartTimes = restartStartTimes.filter(
    (startedAt) => now - startedAt < AUTOHEAL_RATE_WINDOW_MS,
  );
  if (
    inFlightRestarts >= AUTOHEAL_MAX_CONCURRENT_RESTARTS ||
    restartStartTimes.length >= AUTOHEAL_MAX_RESTARTS_PER_MINUTE
  ) {
    return undefined;
  }
  restartStartTimes.push(now);
  inFlightRestarts += 1;
  return now;
}

function getDockerContext(container: Container) {
  const trigger = findDockerTriggerForContainer(registry.getState().trigger, container);
  if (!trigger) {
    throw new Error(NO_DOCKER_TRIGGER_FOUND_ERROR);
  }
  const { dockerApi } = trigger.getWatcher(container) as { dockerApi: LifecycleDockerApi };
  return { trigger, dockerApi };
}

/** The engine may have completed a restart after the controller went away. */
function restoredCooldownElapsed(
  episode: Episode,
  policy: AutohealPolicy,
  startedAt: string | undefined,
): boolean {
  const completedAt = Date.parse(startedAt ?? '');
  const now = Date.now();
  if (
    episode.lastRestartAt !== undefined &&
    completedAt > episode.lastRestartAt &&
    completedAt <= now
  ) {
    episode.lastRestartAt = completedAt;
    episode.nextCheckAt = Math.max(
      episode.nextCheckAt,
      completedAt + policy.cooldownMs + policy.delayMs,
    );
    persistEpisode(episode);
  }
  return episode.nextCheckAt <= now;
}

/** A restored episode must confirm it still owns a live unhealthy container. */
async function verifyRestoredHealth(
  episode: Episode,
  container: Container,
  policy: AutohealPolicy,
): Promise<boolean> {
  try {
    const { dockerApi } = getDockerContext(container);
    const handle = await dockerApi.getContainer(container.id);
    const inspection = await readWithDeadline(handle.inspect(), 'inspect for resumed auto-heal');
    if (episodes.get(episode.key) !== episode) {
      return false;
    }
    if (inspection.Id !== container.id || inspection.State?.Health?.Status === 'healthy') {
      closeEpisode(episode.key);
      return false;
    }
    return (
      inspection.State?.Running === true &&
      inspection.State.Restarting !== true &&
      inspection.State.Health?.Status === 'unhealthy' &&
      restoredCooldownElapsed(episode, policy, inspection.State.StartedAt)
    );
  } catch (error: unknown) {
    if (getErrorStatusCode(error) === 404 && episodes.get(episode.key) === episode) {
      closeEpisode(episode.key);
      return false;
    }
    throw error;
  }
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
  try {
    persistEpisode(episode);
  } catch (error) {
    episode.gaveUp = false;
    throw error;
  }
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

function beginAttempt(episode: Episode, policy: AutohealPolicy): void {
  const { lastRestartAt, nextCheckAt: previousDeadline } = episode;
  episode.attempts += 1;
  episode.lastRestartAt = Date.now();
  episode.nextCheckAt = nextCheckAt(episode, policy);
  try {
    persistEpisode(episode);
  } catch (error) {
    episode.attempts -= 1;
    episode.lastRestartAt = lastRestartAt;
    episode.nextCheckAt = previousDeadline;
    throw error;
  }
}

function canResumeRestart(episode: Episode, inspection: LifecycleInspection): boolean {
  if (episodes.get(episode.key) !== episode) {
    return false;
  }
  const current = getEpisodeContainer(episode);
  if (!current || inspection.Id !== current.id || inspection.State?.Health?.Status === 'healthy') {
    closeEpisode(episode.key);
    return false;
  }
  const { State: state } = inspection;
  if (
    state?.Running !== true ||
    state.Restarting === true ||
    state.Health?.Status !== 'unhealthy'
  ) {
    return false;
  }
  if (current.health !== 'unhealthy' || getUpdateBlocker(current) !== undefined) {
    return false;
  }
  const policy = resolvePolicy(current);
  return (
    policy.enabled &&
    episode.attempts < policy.maxRetries &&
    restoredCooldownElapsed(episode, policy, state.StartedAt)
  );
}

interface RestartResult {
  failure?: string;
  details?: string;
}

function releaseRestartSlot(episode: Episode, attempted: boolean, reservedAt: number): void {
  inFlightRestarts -= 1;
  restartingKeys.delete(episode.key);
  if (!attempted) {
    const index = restartStartTimes.lastIndexOf(reservedAt);
    if (index !== -1) {
      restartStartTimes.splice(index, 1);
    }
  }
}

async function runRestartAttempt(
  episode: Episode,
  container: Container,
  policy: AutohealPolicy,
  reservedAt: number,
): Promise<RestartResult | undefined> {
  restartingKeys.add(episode.key);
  let attempted = false;
  let failure: string | undefined;
  let details: string | undefined;
  function begin() {
    beginAttempt(episode, policy);
    attempted = true;
    log.info(
      `Auto-heal restarting unhealthy container ${sanitizeLogParam(container.name)} (attempt ${episode.attempts})`,
    );
  }
  try {
    if (!episode.restored) {
      begin();
    }
    const { trigger, dockerApi } = getDockerContext(container);
    const result = await runContainerLifecycleAction(trigger, dockerApi, container, 'restart', {
      log,
      beforeRestart: episode.restored
        ? (inspection) => {
            if (!canResumeRestart(episode, inspection)) {
              return false;
            }
            begin();
            episode.restored = false;
            return true;
          }
        : undefined,
    });
    if (result.skipped) {
      if (episodes.get(episode.key) === episode) {
        deferCheck(episode);
      }
      return;
    }
    details = result.details;
  } catch (error: unknown) {
    if (!attempted) {
      if (getErrorStatusCode(error) === 404 && episodes.get(episode.key) === episode) {
        closeEpisode(episode.key);
        return;
      }
      throw error;
    }
    failure = getErrorMessage(error);
    log.warn(
      `Auto-heal restart ${episode.attempts} of container ${sanitizeLogParam(container.name)} failed (${sanitizeLogParam(failure)})`,
    );
  } finally {
    releaseRestartSlot(episode, attempted, reservedAt);
  }
  return { failure, details };
}

async function reportRestart(
  container: Container,
  attempt: number,
  result: RestartResult,
): Promise<void> {
  const { failure, details } = result;
  const success = failure === undefined;
  await bestEffort('record the restart', () =>
    recordAuditEvent({
      action: 'autoheal-restart',
      container,
      status: success ? 'success' : 'error',
      details: success
        ? `Auto-heal restart ${attempt} of an unhealthy container${details ? `. ${details}` : ''}`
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
}

async function restart(
  episode: Episode,
  container: Container,
  policy: AutohealPolicy,
  reservedAt: number,
): Promise<void> {
  const result = await runRestartAttempt(episode, container, policy, reservedAt);
  if (!result) {
    return;
  }
  const attempt = episode.attempts;
  if (episodes.get(episode.key) === episode) {
    episode.lastRestartAt = Date.now();
    episode.nextCheckAt = nextCheckAt(episode, policy);
    await bestEffort('save the restart cooldown', () => persistEpisode(episode));
  }
  await reportRestart(container, attempt, result);

  // The container went healthy or was removed while the restart ran: the episode is
  // closed and there is nothing left to schedule.
  if (episodes.get(episode.key) !== episode) {
    return;
  }
  const current = getEpisodeContainer(episode);
  if (!current || current.health === 'healthy') {
    closeEpisode(episode.key);
    return;
  }
  const currentPolicy = resolvePolicy(current);
  if (!currentPolicy.enabled) {
    closeEpisode(episode.key);
    return;
  }
  scheduleNext(episode, currentPolicy);
}

async function restartWhenAdmitted(
  episode: Episode,
  container: Container,
  policy: AutohealPolicy,
): Promise<void> {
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
  const reservedAt = reserveRestartSlot();
  if (reservedAt === undefined) {
    log.debug(
      `Auto-heal holding container ${sanitizeLogParam(container.name)}: the global restart cap is full; checking again in ${AUTOHEAL_DEFER_MS}ms`,
    );
    armTimer(episode, AUTOHEAL_DEFER_MS);
    return;
  }
  await restart(episode, container, policy, reservedAt);
}

async function checkGiveUp(
  episode: Episode,
  container: Container,
  policy: AutohealPolicy,
): Promise<void> {
  if (!episode.restored || (await verifyRestoredHealth(episode, container, policy))) {
    await giveUp(episode, container);
  } else if (episodes.get(episode.key) === episode) {
    deferCheck(episode);
  }
}

/** A timer fired: act only if the container still exists and is still unhealthy. */
async function check(episode: Episode): Promise<void> {
  episode.checking = true;
  try {
    const container = getEpisodeContainer(episode);
    if (!container || container.health === 'healthy') {
      closeEpisode(episode.key);
      return;
    }
    const policy = resolvePolicy(container);
    if (!policy.enabled) {
      closeEpisode(episode.key);
      return;
    }
    if (episode.gaveUp || container.health !== 'unhealthy') {
      return;
    }
    const unsupported = getRestartUnsupportedReason(container);
    if (unsupported !== undefined) {
      log.debug(
        `Auto-heal skipping container ${sanitizeLogParam(container.name)}: ${sanitizeLogParam(unsupported)}`,
      );
      if (episode.restored) {
        deferCheck(episode);
      }
      return;
    }
    if (episode.attempts >= policy.maxRetries) {
      await checkGiveUp(episode, container, policy);
      return;
    }
    await restartWhenAdmitted(episode, container, policy);
  } catch (error: unknown) {
    log.warn(
      `Auto-heal check failed for container ${sanitizeLogParam(episode.containerId)} (${sanitizeLogParam(getErrorMessage(error))})`,
    );
    if (episodes.get(episode.key) === episode && episode.timer === undefined && !episode.gaveUp) {
      deferCheck(episode);
    }
  } finally {
    episode.checking = false;
  }
}

function retryHealthChanges(): void {
  healthRetryTimer = undefined;
  const pending = [...pendingHealthChanges.values()];
  pendingHealthChanges.clear();
  for (const payload of pending) {
    handleHealthStatusChange(payload);
  }
}

function deferHealthChange(key: string, payload: ContainerHealthStatusChangeEventPayload): void {
  pendingHealthChanges.set(key, payload);
  if (restoreTimer === undefined && healthRetryTimer === undefined) {
    healthRetryTimer = setTimeout(retryHealthChanges, AUTOHEAL_DEFER_MS);
    healthRetryTimer.unref();
  }
}

function handleHealthStatusChange(payload: ContainerHealthStatusChangeEventPayload): void {
  const key = episodeKey({
    id: payload.containerId,
    watcher: payload.watcher,
    agent: payload.agent,
  });
  try {
    if (payload.health === 'healthy') {
      closeEpisode(key);
      return;
    }
    if (payload.health !== 'unhealthy') {
      return;
    }
    // Do not write a new episode before we know whether one already exists on disk.
    if (restoreTimer !== undefined) {
      deferHealthChange(key, payload);
      return;
    }
    const container = storeContainer.getContainer(payload.containerId);
    if (!container || episodeKey(container) !== key) {
      closeEpisode(key);
      return;
    }
    pendingHealthChanges.delete(key);
    if (container.health !== 'unhealthy') {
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
        ...(payload.agent ? { agent: payload.agent } : {}),
        attempts: 0,
        nextCheckAt: Date.now(),
        checking: false,
        restored: false,
        gaveUp: false,
      };
      episodes.set(key, episode);
    }
    if (episode.timer !== undefined || episode.checking || episode.gaveUp) {
      return;
    }
    scheduleNext(episode, policy);
  } catch (error: unknown) {
    if (payload.health === 'unhealthy' && !episodes.get(key)?.timer) {
      deferHealthChange(key, payload);
    }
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

function restoreEpisodes(): void {
  restoreTimer = undefined;
  try {
    for (const key of closedDuringRestore) {
      deleteEpisode(key);
      closedDuringRestore.delete(key);
    }
    for (const record of listEpisodes()) {
      const key = episodeKey({
        id: record.containerId,
        watcher: record.watcher,
        agent: record.agent,
      });
      const episode = { ...record, key, checking: false, restored: true };
      episodes.set(key, episode);
      // Even an exhausted episode gets one check so deleted or healthy rows are pruned.
      armTimer(episode, record.gaveUp ? 0 : record.nextCheckAt - Date.now());
    }
    retryHealthChanges();
  } catch (error: unknown) {
    log.warn(`Auto-heal could not restore episodes (${sanitizeLogParam(getErrorMessage(error))})`);
    restoreTimer = setTimeout(restoreEpisodes, AUTOHEAL_DEFER_MS);
    restoreTimer.unref();
  }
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
  restoreEpisodes();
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
  clearTimeout(restoreTimer);
  restoreTimer = undefined;
  clearTimeout(healthRetryTimer);
  healthRetryTimer = undefined;
  pendingHealthChanges.clear();
  closedDuringRestore.clear();
  for (const episode of episodes.values()) {
    // Stryker disable next-line ConditionalExpression: clearTimeout(undefined) is a no-op, so always calling it is equivalent
    if (episode.timer !== undefined) {
      clearTimeout(episode.timer);
    }
  }
  episodes.clear();
  restartStartTimes = [];
}
