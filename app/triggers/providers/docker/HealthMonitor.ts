import { getAuditCounter } from '../../../prometheus/audit.js';
import * as auditStore from '../../../store/audit.js';
import * as backupStore from '../../../store/backup.js';
import { dockerHostKey } from '../../../updates/docker-host-activity.js';
import { verifyContainerStillRunning } from '../../../updates/post-start-liveness.js';
import { buildContainerLockKey, withContainerUpdateLocks } from '../../../updates/update-locks.js';
import {
  buildRollbackImageReference,
  type ContainerBackupScope,
  requirePreviousRollbackImage,
  resolveRollbackImageReference,
} from '../../../util/backup.js';
import { getErrorMessage } from '../../../util/error.js';
import type ContainerRuntimeConfigManager from './ContainerRuntimeConfigManager.js';
import type { RuntimeConfigOptions } from './ContainerRuntimeConfigManager.js';
import {
  cleanupCreatedContainerCandidate,
  getCreatedContainerCandidate,
  isComposeRollbackFailed,
} from './created-container-candidate.js';
import type { NativeRollbackOptions } from './Docker.js';
import { readWithDeadline } from './docker-read-deadline.js';
import { announceRollbackOutcome } from './rollback-events.js';
import { isContainerRecreating, onContainerRecreated } from './rollback-monitor-registry.js';
import {
  finishRollbackOperation,
  recordDependentFailures,
  resyncAfterRollback,
  startRollbackOperation,
} from './rollback-operation.js';
import { getRollbackCandidateTarget, recordUpdateRollback } from './rollback-state.js';
import {
  describeNamespaceOwnerOutage,
  findNamespaceOwnerOutage,
  getDrydockPidNamespaceRefusal,
  recordSharedNamespaceSharers,
  type SharerFollowUp,
} from './SharedNamespaceDependents.js';

type UnknownRecord = Record<string, unknown>;

interface LoggerLike {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

interface DockerContainerLike {
  inspect(): Promise<unknown>;
}

interface DockerApiLike
  extends NonNullable<
    Parameters<ContainerRuntimeConfigManager['getCloneRuntimeConfigOptions']>[0]
  > {
  getContainer(containerId: string): DockerContainerLike;
}

interface TriggerInstanceLike {
  type?: string;
  rollbackNativeContainer?(
    container: unknown,
    spec: unknown,
    containerRef: ContainerRef,
    log: LoggerLike,
    options: NativeRollbackOptions,
  ): Promise<string>;
  pullRollbackImage(
    dockerApi: DockerApiLike,
    rollbackImage: string,
    containerRef: ContainerRef,
    log: LoggerLike,
  ): Promise<void>;
  /** Optional for the same reason as recreateSharedNamespaceDependents. */
  postStartLivenessGraceMs?: number;
  getWatcher?(container: ContainerRef): object;
  getCurrentContainer(dockerApi: DockerApiLike, containerRef: ContainerRef): Promise<unknown>;
  inspectContainer(container: unknown, log: LoggerLike): Promise<unknown>;
  /**
   * Keys serialising this container's update lifecycle. Optional so trigger
   * doubles without it fall back to the plain per-container key.
   */
  getUpdateLockKeys?(container: ContainerRef): string[];
  stopAndRemoveContainer(
    container: unknown,
    containerSpec: unknown,
    containerRef: ContainerRef,
    log: LoggerLike,
    rollback: {
      dockerApi: DockerApiLike;
      image: string;
      expectedImageId?: string;
      /** Called once nothing can refuse any more. Throwing leaves the container alone. */
      onStop?: () => void;
    },
  ): Promise<RuntimeConfigOptions | undefined>;
  recreateContainer(
    dockerApi: DockerApiLike,
    containerSpec: unknown,
    backupImage: string,
    containerRef: ContainerRef,
    log: LoggerLike,
    explicitEndpointMacAddresses?: Record<string, string>,
    rollbackRuntimeConfig?: RuntimeConfigOptions,
  ): Promise<void>;
  /**
   * Repoint containers that share the namespace or volumes of the container
   * just restored, which still reference the removed replacement. Optional so
   * trigger doubles without it keep working.
   */
  recreateSharedNamespaceDependents?(
    dockerApi: DockerApiLike,
    previousContainerId: string,
    containerName: string,
    log: LoggerLike,
    followUp?: SharerFollowUp<ContainerRef>,
  ): Promise<string[] | undefined>;
  /**
   * Same post-pull identity binder the update path and the manual rollback
   * API (`app/util/backup.ts`) use, exposed here so auto-rollback can resolve
   * its reference through `resolveRollbackImageReference` (DR-59). A trigger
   * instance that doesn't implement it (test doubles) falls back to the
   * mutable tag inside that helper.
   */
  bindPulledImageIdentity?: (
    dockerApi: unknown,
    imageReference: string,
    container: unknown,
    logContainer: { info: (msg: string) => void; warn: (msg: string) => void },
    options?: { preferredDigest: string | null },
  ) => Promise<{ imageIdentity?: string; skipSecurityGate?: boolean }>;
  getRollbackIdentityBindingPolicy?: (
    container: unknown,
  ) => 'required' | 'optional' | 'disabled' | Promise<'required' | 'optional' | 'disabled'>;
}

interface HealthMonitorOptions {
  dockerApi: unknown;
  container: MonitoredContainer;
  containerId: string;
  containerName: string;
  backupImageTag: string;
  backupImageDigest?: string;
  backupScope: ContainerBackupScope;
  window: number;
  interval: number;
  /**
   * `liveness` is for containers without a HEALTHCHECK: roll back when the
   * replacement exits, is OOM-killed or restarts (restart count rises above
   * `baselineRestartCount`) inside the window. Defaults to `health`.
   */
  mode?: MonitorMode;
  baselineRestartCount?: number;
  baselineStartedAt?: string;
  /**
   * Whether the container was running before the update. A rollback restores
   * that state: the container the monitor sees at failure time is usually dead
   * (liveness) and recreating from its spec would leave the service down.
   * Defaults to true, since a monitor is only armed for a running container.
   */
  wasRunning?: boolean;
  triggerInstance: unknown;
  log: unknown;
}

type MonitorMode = 'health' | 'liveness';

/**
 * The watcher-discovered container the update ran against. Carried whole
 * because a rollback is a trigger lifecycle call like any other: the compose
 * action reads the registry name, the watcher and the compose labels off it to
 * find the service to rewrite, and an `{ id, name }` stand-in threw a
 * TypeError before it got as far as the compose file (DR-101). The fields
 * named here are the ones this module's own consumers read; the rest ride
 * along under the index signature.
 */
interface MonitoredContainer {
  id?: string;
  watcher: string;
  agent?: string;
  result?: { digest?: string; tag?: string };
  labels: Record<string, string>;
  image: { id?: string; registry: { name: string }; tag: { value: string } };
  [field: string]: unknown;
}

interface ContainerRef extends MonitoredContainer {
  id: string;
  name: string;
}

interface MonitorTimers {
  pollTimer?: ReturnType<typeof setInterval>;
  windowTimer?: ReturnType<typeof setTimeout>;
}

interface RollbackContext {
  dockerApi: DockerApiLike;
  triggerInstance: TriggerInstanceLike;
  containerRef: ContainerRef;
  /** The container as the update saw it, before the replacement's id replaced its own. */
  monitoredContainer: MonitoredContainer;
  signal: AbortSignal;
  /** The id the monitor watches now, which moves when Drydock recreates the container. */
  watchedId: () => string;
  /** Cancels this monitor only, never a newer one for the same container. */
  endMonitor: () => void;
  wasRunning: boolean;
  containerName: string;
  backupImageTag: string;
  backupImageDigest?: string;
  backupScope: ContainerBackupScope;
  mode: MonitorMode;
  failedImageId: unknown;
  /** What the monitor saw that set the rollback off, for the notification. */
  failureReason: string;
  log: LoggerLike;
}

/** What the most recent poll saw, so the window-end log can report it. */
interface WindowOutcome {
  lastInspectError?: string;
  lastHealthStatus?: string;
  /** Set while the last poll saw a failure that came from a container this one joins. */
  ownerOutage?: string;
}

/** A rollback that was put off, leaving the monitor to watch on. */
interface DeferredRollback {
  /** Set when a container this one joins is why. */
  ownerOutage?: string;
}

interface HealthPollContext {
  outcome: WindowOutcome;
  dockerApi: DockerApiLike;
  /** Moves when Drydock recreates the container; a read of the old id is then dropped. */
  containerId: string;
  containerName: string;
  signal: AbortSignal;
  cleanup: () => void;
  /** Ends a monitor with nothing left to watch. */
  stop: () => void;
  onUnhealthy: (failureReason: string, inspection: unknown) => Promise<void>;
  mode: MonitorMode;
  baselineRestartCount: number;
  lastStartedAt?: number;
  ownerOutageLogged?: boolean;
  log: LoggerLike;
}

function asUnknownRecord(value: unknown): UnknownRecord | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return value as UnknownRecord;
}

function getInspectionHealthState(inspection: unknown): UnknownRecord | null {
  const inspectionRecord = asUnknownRecord(inspection);
  const stateRecord = asUnknownRecord(inspectionRecord?.State);
  return asUnknownRecord(stateRecord?.Health);
}

/**
 * The container the rollback addresses: everything the watcher knows about it,
 * with the identity of the replacement that went unhealthy. The replacement
 * has its own Docker id, so the monitored id wins over the one the watcher
 * recorded for the container this update replaced.
 */
function createContainerRef(
  containerId: string,
  containerName: string,
  container: MonitoredContainer,
): ContainerRef {
  return { ...container, id: containerId, name: containerName };
}

function cleanupTimers(timers: MonitorTimers): void {
  if (timers.pollTimer !== undefined) {
    clearInterval(timers.pollTimer);
    timers.pollTimer = undefined;
  }
  if (timers.windowTimer !== undefined) {
    clearTimeout(timers.windowTimer);
    timers.windowTimer = undefined;
  }
}

function recordRollbackSuccess(
  containerName: string,
  backupImageTag: string,
  restoredTag: string,
  mode: MonitorMode,
): void {
  auditStore.insertAudit({
    id: '',
    timestamp: new Date().toISOString(),
    action: 'auto-rollback',
    containerName,
    fromVersion: backupImageTag,
    toVersion: restoredTag,
    status: 'success',
    details:
      mode === 'liveness'
        ? 'Automatic rollback triggered by liveness failure (container exited, restarted or was OOM-killed)'
        : 'Automatic rollback triggered by health check failure',
  });
  getAuditCounter()?.inc({ action: 'auto-rollback' });
}

function recordRollbackError(containerName: string, message: string): void {
  auditStore.insertAudit({
    id: '',
    timestamp: new Date().toISOString(),
    action: 'auto-rollback',
    containerName,
    status: 'error',
    details: `Auto-rollback failed: ${message}`,
  });
  getAuditCounter()?.inc({ action: 'auto-rollback' });
}

/**
 * Rollbacks take the same per-container lock updates do, so one can't
 * interleave with an update or a manual rollback of the same container. A
 * monitor cancelled while it waited (a newer update or a manual rollback took
 * over) stands down once it holds the lock.
 */
async function performRollback(context: RollbackContext): Promise<DeferredRollback | undefined> {
  const { triggerInstance, containerRef } = context;
  const lockKeys = triggerInstance.getUpdateLockKeys?.(containerRef) ?? [
    buildContainerLockKey(containerRef),
  ];
  return withContainerUpdateLocks(lockKeys, () => runRollback(context), {
    bypassGlobalCap: true,
    dockerHostKeys: [dockerHostKey(containerRef.watcher, containerRef.agent)],
  });
}

/**
 * The restored container must actually be up before the rollback counts as a
 * success. Looked up by name: the replacement's id is gone.
 */
async function assertRestoredContainerRunning(
  context: RollbackContext,
  containerName: string,
): Promise<void> {
  const { dockerApi, triggerInstance, log } = context;
  const restoredContainer = await triggerInstance.getCurrentContainer(dockerApi, {
    ...context.containerRef,
    id: containerName,
  });
  const restoredSpec = restoredContainer
    ? asUnknownRecord(await triggerInstance.inspectContainer(restoredContainer, log))
    : null;
  if (asUnknownRecord(restoredSpec?.State)?.Running !== true) {
    throw new Error(`restored container ${containerName} is not running after the rollback`);
  }
  // A restart policy reports a crash loop as running, so watch it too.
  await verifyContainerStillRunning({
    container: restoredContainer as Parameters<typeof verifyContainerStillRunning>[0]['container'],
    containerName,
    graceMs: triggerInstance.postStartLivenessGraceMs ?? 0,
    logger: log,
  });
}

/** The container was recreated, or is being, by the time the rollback was about to stop it. */
class RecreatedBeforeStopError extends Error {
  constructor() {
    super('the container was recreated before the rollback could stop it');
  }
}

function assertNotRecreated({ watchedId, containerRef }: RollbackContext): void {
  if (watchedId() !== containerRef.id || isContainerRecreating(containerRef.id)) {
    throw new RecreatedBeforeStopError();
  }
}

/**
 * Whether Drydock recreated the container since its failure was seen and the
 * monitor moved to the new one, which never failed, or is recreating it now,
 * when what was seen may be its own stop. A recreate that fails leaves the old
 * container to a later poll.
 */
function putOffForRecreate(context: RollbackContext): DeferredRollback | undefined {
  const { containerName, containerRef, log } = context;
  if (context.watchedId() !== containerRef.id) {
    log.info(
      `Auto-rollback of container ${containerName} skipped: the failure was in the container it replaced; watching the recreated container`,
    );
    return {};
  }
  if (isContainerRecreating(containerRef.id)) {
    log.info(
      `Auto-rollback of container ${containerName} put off: it is being recreated, still watching`,
    );
    return {};
  }
  return undefined;
}

/**
 * The last check before the container is touched: whether it was recreated
 * during the slower reads or is being now, or a container it joins has gone down since the
 * failure was seen, when the old version couldn't be started either.
 */
async function deferRollbackAfterReads(
  context: RollbackContext,
  currentContainerSpec: unknown,
  announce: (outcome: 'failed', reason: string) => void,
): Promise<DeferredRollback | undefined> {
  const { dockerApi, containerName, log } = context;
  const outage = await findNamespaceOwnerOutage(dockerApi, currentContainerSpec);
  const putOff = putOffForRecreate(context);
  if (putOff || !outage) {
    return putOff;
  }
  const description = describeNamespaceOwnerOutage(outage);
  if (outage.state === 'restarted') {
    log.info(`Auto-rollback of container ${containerName} skipped: ${description}`);
  } else {
    const reason = `${description}, so the old version could not be started`;
    log.warn(`Cannot auto-rollback container ${containerName}: ${reason}`);
    recordRollbackError(containerName, reason);
    announce('failed', reason);
  }
  return { ownerOutage: description };
}

/** Nothing to roll back to, unless a recreate has only just taken the container away. */
function giveUpOnMissingContainer(
  context: RollbackContext,
  announce: (outcome: 'failed', reason: string) => void,
): DeferredRollback | undefined {
  const putOff = putOffForRecreate(context);
  if (!putOff) {
    context.log.warn(`Container ${context.containerName} not found — cannot auto-rollback`);
    announce('failed', 'the container could not be found to roll back');
  }
  return putOff;
}

/**
 * Record a rollback that threw. Before the stop, a recreate takes the old
 * container away and fails a read of it, so that one is put off instead.
 */
async function endFailedRollback(
  context: RollbackContext,
  error: unknown,
  {
    stopStarted,
    openOperation,
  }: { stopStarted: boolean; openOperation?: () => string | undefined },
  announce: (outcome: 'failed', reason: string) => void,
): Promise<DeferredRollback | undefined> {
  // Compose changes things before the stop, so a failure to undo them is reported.
  if (!stopStarted && !isComposeRollbackFailed(error)) {
    const putOff = putOffForRecreate(context);
    // That recreate can have failed since, which leaves the old one to a later poll.
    if (putOff || error instanceof RecreatedBeforeStopError) {
      return putOff ?? {};
    }
  }
  const { containerName, log } = context;
  // recreateContainer may have created a replacement before a later step
  // (e.g. an additional-network connect) failed. The original container was
  // already stopped/removed by then, so there's no name to rename back to —
  // just reclaim the orphan so it doesn't squat the container name.
  await cleanupCreatedContainerCandidate(getCreatedContainerCandidate(error), containerName, log);
  const message = getErrorMessage(error);
  finishRollbackOperation(openOperation?.(), { error: message });
  log.error(`Auto-rollback failed for container ${containerName}: ${message}`);
  recordRollbackError(containerName, message);
  announce('failed', message);
}

async function restoreHealthRollbackBackup(
  context: RollbackContext,
  {
    currentContainer,
    currentContainerSpec,
    backupImage,
    expectedImageId,
    onStop,
  }: {
    currentContainer: NonNullable<Awaited<ReturnType<TriggerInstanceLike['getCurrentContainer']>>>;
    currentContainerSpec: Awaited<ReturnType<TriggerInstanceLike['inspectContainer']>>;
    backupImage: string;
    expectedImageId?: string;
    onStop: () => void;
  },
): Promise<void> {
  const { containerName, containerRef, dockerApi, log, triggerInstance, wasRunning } = context;
  const rollbackRuntimeConfig = await triggerInstance.stopAndRemoveContainer(
    currentContainer,
    currentContainerSpec,
    containerRef,
    log,
    { dockerApi, image: backupImage, expectedImageId, onStop },
  );
  // A liveness failure can leave the target dead. The backup should still start.
  const specToRestore = (
    wasRunning
      ? {
          ...(currentContainerSpec as UnknownRecord),
          State: {
            ...asUnknownRecord((currentContainerSpec as UnknownRecord).State),
            Running: true,
          },
        }
      : currentContainerSpec
  ) as UnknownRecord;
  await triggerInstance.recreateContainer(
    dockerApi,
    specToRestore,
    backupImage,
    containerRef,
    log,
    undefined,
    rollbackRuntimeConfig,
  );
  if (wasRunning) {
    await assertRestoredContainerRunning(context, containerName);
  }
}

function skipRecreatedRollbackTarget(context: RollbackContext): DeferredRollback | undefined {
  const putOff = putOffForRecreate(context);
  if (putOff) {
    return putOff;
  }
  context.log.info(
    `Auto-rollback of container ${context.containerName} skipped: it has been recreated since it was monitored`,
  );
  // Nothing is left to watch, and an active monitor holds back autoheal.
  context.endMonitor();
  return undefined;
}

function canRollbackNativeContainer(
  trigger: TriggerInstanceLike,
  spec: unknown,
): trigger is TriggerInstanceLike & Required<Pick<TriggerInstanceLike, 'rollbackNativeContainer'>> {
  return (
    trigger.type === 'docker' &&
    Boolean(trigger.rollbackNativeContainer) &&
    (spec as { HostConfig?: { AutoRemove?: boolean } }).HostConfig?.AutoRemove !== true
  );
}

async function prepareHealthRollbackImage(
  context: RollbackContext,
  latestBackup: ReturnType<typeof backupStore.getBackupsForContainer>[number],
) {
  const {
    backupImageDigest,
    dockerApi,
    monitoredContainer,
    failedImageId,
    triggerInstance,
    containerRef,
    log,
  } = context;
  // A record written before backup-time digest capture carries no
  // imageDigest of its own; the pre-update running image's digest (captured
  // before the health-checked update replaced it) is a trustworthy stand-in
  // because it is the exact image that was backed up. Route through the same
  // resolveRollbackImageReference the manual rollback API uses (DR-43) so
  // this fallback and the required-policy refusal it enforces both apply
  // here (DR-59), instead of pinning to whatever it finds unconditionally.
  const backupForResolution =
    backupImageDigest && !latestBackup.imageDigest
      ? { ...latestBackup, imageDigest: backupImageDigest }
      : latestBackup;
  const expectedImageId = backupForResolution.imageDigest
    ? undefined
    : await requirePreviousRollbackImage(
        dockerApi,
        buildRollbackImageReference(backupForResolution),
        monitoredContainer.image.id,
        failedImageId,
      );
  const backupImage = await resolveRollbackImageReference(
    triggerInstance,
    dockerApi,
    { ...containerRef, image: { ...containerRef.image, id: failedImageId } },
    backupForResolution,
    log,
  );

  log.info(`Auto-rollback: resolving backup image ${backupImage}`);
  // Actually pull it, and pull it first. Neither recreate path fetches the
  // image for itself, so a backup that is no longer on the host used to fail
  // at create: on the Docker path after stopAndRemoveContainer had already
  // taken the running container away, and on the compose path after the
  // runtime refresh removed it and then "restored" the failing image the
  // rollback exists to undo. Pulling ahead of every destructive step turns
  // that into a refusal that leaves the container running (DR-110).
  await triggerInstance.pullRollbackImage(dockerApi, backupImage, containerRef, log);
  return { backupImage, expectedImageId };
}

/**
 * Returns when the rollback was put off: the container was recreated and the
 * monitor followed it, it is being recreated, or a container this one joins was down or had restarted
 * by the time it could start. The monitor then keeps watching.
 */
async function runRollback(context: RollbackContext): Promise<DeferredRollback | undefined> {
  const {
    dockerApi,
    triggerInstance,
    containerRef,
    monitoredContainer,
    signal,
    wasRunning,
    containerName,
    backupImageTag,
    backupScope,
    mode,
    failedImageId,
    failureReason,
    log,
  } = context;

  if (signal.aborted) {
    log.info(
      `Auto-rollback of container ${containerName} skipped: monitoring was cancelled by a newer update or rollback`,
    );
    return;
  }
  const putOffAtStart = putOffForRecreate(context);
  if (putOffAtStart) {
    return putOffAtStart;
  }

  // The version a rollback restores is only known once a backup is chosen.
  let restoredVersion = '';
  const announce = (outcome: 'rolled-back' | 'failed', reason: string) =>
    announceRollbackOutcome(outcome, {
      container: {
        id: monitoredContainer.id,
        name: containerName,
        watcher: monitoredContainer.watcher,
        agent: monitoredContainer.agent,
      },
      trigger: 'health-window',
      restoredVersion,
      attemptedVersion: backupImageTag,
      reason,
    });

  let operationId: string | undefined;
  // Set once the reads are done. A failure before that is not recorded as a rollback.
  let openOperation: (() => string | undefined) | undefined;
  // Set from the stop onwards, when a failure is the rollback's own.
  let stopStarted = false;
  try {
    const backups = backupStore.getBackupsForContainer(backupScope);
    if (backups.length === 0) {
      log.warn(`No backups found for container ${containerName} — cannot auto-rollback`);
      announce('failed', 'no backup is available to roll back to');
      return;
    }

    const latestBackup = backups[0];
    restoredVersion = latestBackup.imageTag;
    const { backupImage, expectedImageId } = await prepareHealthRollbackImage(
      context,
      latestBackup,
    );
    // A recreate begun during the pull can have removed the container by now.
    const putOffAfterPull = putOffForRecreate(context);
    if (putOffAfterPull) {
      return putOffAfterPull;
    }
    if (expectedImageId) {
      await requirePreviousRollbackImage(dockerApi, backupImage, expectedImageId, failedImageId);
    }

    const currentContainer = await triggerInstance.getCurrentContainer(dockerApi, containerRef);
    if (!currentContainer) {
      return giveUpOnMissingContainer(context, announce);
    }

    const currentContainerSpec = await triggerInstance.inspectContainer(currentContainer, log);
    // The container we found may already be a replacement that never failed.
    if ((currentContainerSpec as { Id: string }).Id !== containerRef.id) {
      return skipRecreatedRollbackTarget(context);
    }
    const refusal = await getDrydockPidNamespaceRefusal(dockerApi, containerName, log);
    if (refusal) {
      throw refusal;
    }
    const sharerRecord = await recordSharedNamespaceSharers(dockerApi, currentContainerSpec, log);
    const deferred = await deferRollbackAfterReads(context, currentContainerSpec, announce);
    if (deferred) {
      return deferred;
    }
    const rollbackReason = mode === 'liveness' ? 'liveness-failure' : 'health-check-failure';
    const operation = {
      fromVersion: backupImageTag,
      toVersion: latestBackup.imageTag,
      reason: rollbackReason,
    };
    const gate = getRollbackCandidateTarget(
      monitoredContainer,
      backupImageTag,
      (currentContainerSpec as { Config?: { Image?: string } }).Config?.Image,
    );
    // The trigger still reads what it recreates from, and a recreate can begin
    // meanwhile. Opened just before the container is stopped: state alerts hold off
    // while an operation covers the container, so Drydock's own stop isn't reported.
    const onStop = () => {
      assertNotRecreated(context);
      openOperation?.();
      stopStarted = true;
    };
    if (canRollbackNativeContainer(triggerInstance, currentContainerSpec)) {
      operationId = await triggerInstance.rollbackNativeContainer(
        currentContainer,
        currentContainerSpec,
        containerRef,
        log,
        {
          ...operation,
          dockerApi,
          image: backupImage,
          expectedImageId,
          shouldRun: wasRunning,
          gate,
          sharerRecord,
          onStop,
        },
      );
    } else {
      openOperation = () => {
        operationId ??= startRollbackOperation(containerRef, operation);
        return operationId;
      };
      await restoreHealthRollbackBackup(context, {
        currentContainer,
        currentContainerSpec,
        backupImage,
        expectedImageId,
        onStop,
      });
    }
    const sharerFailures = await triggerInstance.recreateSharedNamespaceDependents?.(
      dockerApi,
      (currentContainerSpec as { Id: string }).Id,
      containerName,
      log,
      { container: containerRef, record: sharerRecord, restored: true },
    );
    operationId ??= openOperation?.();
    recordDependentFailures(operationId, sharerFailures);

    recordUpdateRollback(
      {
        id: monitoredContainer.id,
        name: containerName,
        watcher: monitoredContainer.watcher,
        agent: monitoredContainer.agent,
      },
      {
        ...gate,
        reason: rollbackReason,
      },
    );
    finishRollbackOperation(operationId, {});
    void resyncAfterRollback(triggerInstance, containerRef);
    recordRollbackSuccess(containerName, backupImageTag, latestBackup.imageTag, mode);
    announce('rolled-back', failureReason);
    log.info(`Auto-rollback of container ${containerName} completed successfully`);
  } catch (error: unknown) {
    return endFailedRollback(context, error, { stopStarted, openOperation }, announce);
  }
}

/**
 * Why a container without a healthcheck counts as failed, or undefined while
 * it is still up. A restart under a restart policy leaves it running, so the
 * restart count is what catches a crash loop.
 */
function getLivenessFailure(inspection: unknown, baselineRestartCount: number): string | undefined {
  const inspectionRecord = asUnknownRecord(inspection);
  const state = asUnknownRecord(inspectionRecord?.State);
  if (!state) {
    return undefined;
  }
  if (state.OOMKilled === true) {
    return 'was OOM-killed';
  }
  const restartCount = inspectionRecord?.RestartCount;
  if (typeof restartCount === 'number' && restartCount > baselineRestartCount) {
    return `restarted (restart count ${baselineRestartCount} -> ${restartCount})`;
  }
  if (state.Running === false) {
    const exitCode = typeof state.ExitCode === 'number' ? ` with exit code ${state.ExitCode}` : '';
    return `exited${exitCode}`;
  }
  return undefined;
}

/**
 * Whether a failure is the monitored container's to answer for. One that came
 * from a container it joins is waited out: a rollback couldn't start the old
 * version while that one is down.
 */
async function isOwnFailure(
  context: HealthPollContext,
  inspection: unknown,
  failure: string,
  previousStart?: number,
): Promise<boolean> {
  const { containerId } = context;
  const outage = await findNamespaceOwnerOutage(context.dockerApi, inspection, previousStart);
  if (context.containerId !== containerId) {
    return false;
  }
  if (!outage) {
    return true;
  }
  context.outcome.ownerOutage = describeNamespaceOwnerOutage(outage);
  if (!context.ownerOutageLogged) {
    context.ownerOutageLogged = true;
    context.log.info(
      `Container ${context.containerName} ${failure}, but ${context.outcome.ownerOutage}; not rolling back, still watching`,
    );
  }
  return false;
}

/**
 * Reads the watched container and tells whether a failure in the answer has to
 * be left for later: Drydock was recreating it, so the answer may be its own stop.
 */
async function readWatchedContainer(context: HealthPollContext) {
  const { dockerApi, containerId, containerName } = context;
  const startedDuringRecreate = isContainerRecreating(containerId);
  const inspection = await readWithDeadline(
    dockerApi.getContainer(containerId).inspect(),
    `Inspect of container ${containerName}`,
  );
  const notNow = () => startedDuringRecreate || isContainerRecreating(containerId);
  return { inspection, notNow };
}

async function inspectLivenessAndHandle(context: HealthPollContext): Promise<void> {
  const { containerId, containerName, cleanup, onUnhealthy, log } = context;
  const { inspection, notNow } = await readWatchedContainer(context);
  if (context.containerId !== containerId) {
    return;
  }
  context.outcome.lastInspectError = undefined;
  context.outcome.ownerOutage = undefined;
  if (notNow()) {
    return;
  }
  const record = asUnknownRecord(inspection);
  const state = asUnknownRecord(record?.State);
  const startedAt = Date.parse(String(state?.StartedAt));
  const restartCount = record?.RestartCount;
  const failure = getLivenessFailure(inspection, context.baselineRestartCount);
  if (!failure) {
    context.lastStartedAt = startedAt;
    return;
  }
  // A restart policy can rejoin the owner's new namespace between two polls.
  const previousStart =
    state?.Running === true &&
    state.OOMKilled !== true &&
    restartCount === context.baselineRestartCount + 1 &&
    startedAt > (context.lastStartedAt ?? Number.POSITIVE_INFINITY)
      ? context.lastStartedAt
      : undefined;
  const own = await isOwnFailure(context, inspection, failure, previousStart);
  if (context.containerId !== containerId || notNow()) {
    return;
  }
  context.lastStartedAt = startedAt;
  if (!own) {
    // A restart that came with the owner's isn't counted against this version later.
    if (typeof restartCount === 'number') {
      context.baselineRestartCount = restartCount;
    }
    return;
  }

  log.warn(`Container ${containerName} ${failure} — initiating automatic rollback`);
  cleanup();
  await onUnhealthy(`the container ${failure}`, inspection);
}

async function inspectHealthAndHandle(context: HealthPollContext): Promise<void> {
  const { containerId, containerName, cleanup, stop, onUnhealthy, log } = context;
  const { inspection, notNow } = await readWatchedContainer(context);
  if (context.containerId !== containerId) {
    return;
  }
  const healthState = getInspectionHealthState(inspection);
  context.outcome.lastInspectError = undefined;
  context.outcome.ownerOutage = undefined;

  if (!healthState) {
    log.warn(`Container ${containerName} has no HEALTHCHECK defined — stopping health monitoring`);
    stop();
    return;
  }

  context.outcome.lastHealthStatus =
    typeof healthState.Status === 'string' ? healthState.Status : undefined;

  if (healthState.Status !== 'unhealthy' || notNow()) {
    return;
  }
  const own = await isOwnFailure(context, inspection, 'became unhealthy');
  // The monitor can have moved to a replacement while the owner was looked up.
  if (!own || context.containerId !== containerId || notNow()) {
    return;
  }

  log.warn(`Container ${containerName} became unhealthy — initiating automatic rollback`);
  cleanup();
  await onUnhealthy('the health check reported unhealthy', inspection);
}

function createPollHandler(context: HealthPollContext): () => Promise<void> {
  let checkInFlight = false;

  return async () => {
    if (context.signal.aborted || checkInFlight) return;
    checkInFlight = true;
    const { containerId } = context;

    try {
      await (context.mode === 'liveness'
        ? inspectLivenessAndHandle(context)
        : inspectHealthAndHandle(context));
    } catch (error: unknown) {
      if (context.containerId !== containerId) return;
      const message = getErrorMessage(error);
      context.outcome.lastInspectError = message;
      context.log.warn(
        `Error inspecting container ${context.containerName} during health monitoring: ${message}`,
      );
    } finally {
      checkInFlight = false;
    }
  };
}

function describeWindowOutcome(outcome: WindowOutcome, mode: MonitorMode): string {
  if (outcome.lastInspectError !== undefined) {
    return `could not be inspected at the end of the window (${outcome.lastInspectError})`;
  }
  if (outcome.ownerOutage !== undefined) {
    return `was left alone because ${outcome.ownerOutage}`;
  }
  if (mode === 'liveness') {
    return 'stayed up';
  }
  if (outcome.lastHealthStatus === 'healthy') {
    return 'is healthy';
  }
  if (outcome.lastHealthStatus === 'starting') {
    return 'is still starting';
  }
  return 'never reported a health status';
}

function handleWindowExpiry(
  signal: AbortSignal,
  containerName: string,
  cleanup: () => void,
  log: LoggerLike,
  mode: MonitorMode,
  outcome: WindowOutcome,
): void {
  if (signal.aborted) return;
  const label = mode === 'liveness' ? 'Liveness watch' : 'Health monitoring';
  const message = `${label} window expired for container ${containerName} — container ${describeWindowOutcome(outcome, mode)}`;
  if (outcome.lastInspectError !== undefined) {
    log.warn(message);
  } else {
    log.info(message);
  }
  cleanup();
}

/**
 * Start monitoring a container's health status after an update.
 * If the container becomes unhealthy within the monitoring window,
 * automatically roll back to the previous image. A recreate by Drydock moves
 * the monitor to the new container for the rest of the window.
 *
 * Returns an AbortController that can be used to cancel monitoring.
 */
export function startHealthMonitor(options: HealthMonitorOptions): AbortController {
  const {
    dockerApi: dockerApiOption,
    container,
    containerId,
    containerName,
    backupImageTag,
    backupImageDigest,
    backupScope,
    window: monitorWindow,
    interval,
    mode = 'health',
    baselineRestartCount = 0,
    baselineStartedAt,
    wasRunning = true,
    triggerInstance: triggerInstanceOption,
    log: logOption,
  } = options;
  const dockerApi = dockerApiOption as DockerApiLike;
  const triggerInstance = triggerInstanceOption as TriggerInstanceLike;
  const log = logOption as LoggerLike;

  const abortController = new AbortController();
  const { signal } = abortController;
  const timers: MonitorTimers = {};
  const expiresAt = Date.now() + monitorWindow;
  const cleanup = () => cleanupTimers(timers);
  const stop = () => {
    cleanup();
    stopFollowing();
  };
  signal.addEventListener('abort', stop);

  const outcome: WindowOutcome = {};
  const context: HealthPollContext = {
    outcome,
    dockerApi,
    containerId,
    containerName,
    signal,
    cleanup,
    stop,
    onUnhealthy: async (failureReason, inspection) => {
      let deferred: DeferredRollback | undefined;
      try {
        deferred = await performRollback({
          dockerApi,
          triggerInstance,
          // The id that failed: the monitor's own can move while this waits.
          containerRef: createContainerRef(context.containerId, containerName, container),
          monitoredContainer: container,
          signal,
          watchedId: () => context.containerId,
          endMonitor: () => abortController.abort(),
          wasRunning,
          containerName,
          backupImageTag,
          backupImageDigest,
          backupScope,
          mode,
          failedImageId: asUnknownRecord(inspection)?.Image,
          failureReason,
          log,
        });
      } finally {
        if (!deferred) stopFollowing();
      }
      // The timers were cleared for the rollback. One that was put off leaves
      // this monitor watching for the rest of its window.
      if (deferred && !signal.aborted) {
        outcome.ownerOutage = deferred.ownerOutage;
        watch();
      }
    },
    mode,
    baselineRestartCount,
    lastStartedAt: Date.parse(String(baselineStartedAt)),
    log,
  };
  const checkHealth = createPollHandler(context);

  const stopFollowing = onContainerRecreated((previousId, newId) => {
    // A window that has run out isn't reopened.
    if (previousId !== context.containerId || Date.now() >= expiresAt) return;
    context.containerId = newId;
    context.baselineRestartCount = 0;
    context.lastStartedAt = undefined;
    context.ownerOutageLogged = false;
    outcome.lastInspectError = undefined;
    outcome.lastHealthStatus = undefined;
    outcome.ownerOutage = undefined;
    log.info(
      `Container ${containerName} was recreated, still watching the new container for the rest of the window`,
    );
  });

  const watch = () => {
    // A deferred rollback can outlast the window, and a poll must not run after it.
    if (Date.now() >= expiresAt) {
      handleWindowExpiry(signal, containerName, stop, log, mode, outcome);
      return;
    }
    timers.pollTimer = setInterval(checkHealth, interval);
    timers.windowTimer = setTimeout(
      () => handleWindowExpiry(signal, containerName, stop, log, mode, outcome),
      expiresAt - Date.now(),
    );
  };
  watch();

  return abortController;
}
