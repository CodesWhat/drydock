import { containerStopArgs } from '../../../agent/portwing-request-timeout.js';
import type { ContainerRollbackTrigger } from '../../../event/index.js';
import { isRollbackContainerName } from '../../../model/container.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { OperationCancelledError } from '../../../store/update-operation.js';
import { classifyDuplicateOpTerminalStatus } from '../../../updates/duplicate-op-classification.js';
import { startHealthGateHeartbeat } from '../../../updates/health-gate-heartbeat.js';
import {
  POST_START_LIVENESS_GRACE_MS,
  verifyContainerStillRunning,
} from '../../../updates/post-start-liveness.js';
import { getErrorMessage } from '../../../util/error.js';
import type { DockerApiBindMountInspector } from '../dockercompose/ComposePathBindMounts.js';
import {
  captureInlineConfigsFromLabels,
  type InlineConfigSnapshot,
  restoreInlineConfigs,
} from './compose-inline-configs.js';
import { getCreatedContainerCandidate } from './created-container-candidate.js';
import { resolveFunctionDependencies } from './dependency-constructor.js';
import { buildRollbackCascadeGuardError } from './rollback-cascade-guard.js';
import { announceRollbackOutcome, type RollbackEventContainer } from './rollback-events.js';
import type { PostPullHookOptions } from './UpdateLifecycleExecutor.js';
import { getRequestedOperationId } from './update-runtime-context.js';

type ContainerUpdateLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  debug: (message: string) => void;
};

type ContainerInspection = {
  Id?: string;
  Config?: {
    Image?: string;
    [key: string]: unknown;
  };
  State?: {
    Running?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

type DockerContainerHandle = {
  inspect: () => Promise<ContainerInspection>;
  stop: (options?: { t: number }) => Promise<void>;
  remove: (options?: { force?: boolean }) => Promise<void>;
  rename: (options: { name: string }) => Promise<void>;
  start: () => Promise<void>;
  getArchive: (options: { path: string }) => Promise<NodeJS.ReadableStream>;
  putArchive: (archive: Buffer, options: { path: string }) => Promise<unknown>;
};

type DockerApiLike = {
  getContainer: (identifier: string) => DockerContainerHandle;
};

type ContainerSpecLike = {
  Name: string;
  Id: string;
  State: {
    Running: boolean;
    [key: string]: unknown;
  };
  HostConfig?: {
    AutoRemove?: boolean;
    [key: string]: unknown;
  };
  Config?: {
    Image?: string;
    [key: string]: unknown;
  };
  Image?: string;
  [key: string]: unknown;
};

type ContainerForUpdate = {
  id: string;
  name: string;
  identityKey?: string;
  image: {
    name?: string;
    tag: {
      value: string;
    };
  };
  updateKind: {
    localValue?: string | null;
    remoteValue?: string | null;
  };
  [key: string]: unknown;
};

/**
 * Drop a `@sha256:...` digest suffix so a pinned reference
 * (`app:2.0@sha256:...`) and its unpinned form (`app:2.0`) compare equal.
 * The operation's `targetImage` is deliberately recorded unpinned — it is a
 * documented API field (`content/docs/current/api/container.mdx`) whose
 * example shows a plain `repo:tag` — but `bindPulledImageIdentity` pins the
 * replacement container's actual image to a digest, so the container found
 * running under the original name reports the pinned form. Comparing the raw
 * strings would treat the executor's own replacement as foreign whenever
 * `getContainerIdBestEffort()` failed to capture `newContainerId`.
 */
function withoutImageDigest(imageReference: string): string {
  return imageReference.split('@')[0];
}

/**
 * DR-122: a same-identity, different-id match from
 * getInProgressOperationByContainerIdentity is ambiguous. It's either our
 * own replacement — found by identity because getContainerIdBestEffort()
 * never persisted newContainerId — or a genuine same-identity-key collision
 * with an unrelated container something else recreated during the outage.
 * The operation record has nothing else to tell the two apart with (no
 * discriminator narrower than the image survives past the id itself), so
 * this reuses the same targetImage-vs-running-image check
 * reconcileWithActiveContainerOnly already applies to the equivalent
 * ambiguity on the by-name fallback path.
 */
function matchesReplacementTargetImage(
  pending: PendingContainerUpdateOperation,
  container: ContainerForUpdate,
): boolean {
  if (pending.targetImage === undefined) {
    return false;
  }
  const imageName = container.image?.name;
  const imageTag = container.image?.tag?.value;
  if (!imageName || !imageTag) {
    return false;
  }
  const currentImage = `${imageName}:${imageTag}`;
  return (
    currentImage === pending.targetImage ||
    withoutImageDigest(currentImage) === withoutImageDigest(pending.targetImage)
  );
}

type ContainerUpdateContext = {
  dockerApi: DockerApiLike;
  auth: unknown;
  newImage: string;
  currentContainer: DockerContainerHandle;
  currentContainerSpec: ContainerSpecLike;
  /** Labels baked into the running image, to tell them from labels Compose set. */
  currentImageLabels?: Record<string, string>;
};

type PreparedContainerUpdateExecution = {
  dockerApi: DockerApiLike;
  newImage: string;
  currentContainer: DockerContainerHandle;
  currentContainerSpec: ContainerSpecLike;
  cloneRuntimeConfigOptions: unknown;
  oldName: string;
  tempName: string;
  wasRunning: boolean;
  shouldHealthGate: boolean;
  healthGateTimeoutMs?: number;
  operationId: string;
  /** Compose inline config files read out of the old container, for the replacement. */
  inlineConfigs?: InlineConfigSnapshot;
};

type ContainerUpdateOperation = ReturnType<typeof updateOperationStore.insertOperation>;

/**
 * The version and image fields every update-operation record carries, shared
 * by the docker action's executor and the compose action's runtime path so both
 * record the same values for the same container.
 */
export function buildContainerUpdateVersionFields(
  container: ContainerForUpdate,
  newImage: string,
): { fromVersion: string; toVersion: string; targetImage: string } {
  return {
    fromVersion: container.updateKind.localValue ?? container.image.tag.value,
    toVersion: container.updateKind.remoteValue ?? container.image.tag.value,
    targetImage: newImage,
  };
}

type ContainerUpdateOperationStartFields = {
  containerId: string;
  containerName: string;
  triggerName: string;
  oldContainerId: string;
  oldName: string;
  tempName: string;
  oldContainerWasRunning: boolean;
  oldContainerStopped: false;
  fromVersion: string;
  toVersion: string;
  targetImage: string;
  status: 'in-progress';
  phase: 'pulling';
  container: import('../../../model/container.js').Container;
};

type ContainerUpdateAttemptState = {
  newContainer: DockerContainerHandle | undefined;
  oldContainerStopped: boolean;
  failureReason: string;
};

type RollbackTelemetryPayload = {
  container: ContainerForUpdate;
  outcome: 'success' | 'error' | 'info';
  reason: string;
  details: string;
  fromVersion?: string;
  toVersion?: string;
  /**
   * Set when a health check forced this rollback, so the outcome is announced
   * to notifications as well as audited.
   */
  notify?: { trigger: ContainerRollbackTrigger; reason: string };
};

type RollbackConfig = {
  autoRollback?: boolean;
  rollbackWindow?: number;
  [key: string]: unknown;
};

type PendingContainerUpdateOperation = NonNullable<
  ReturnType<typeof updateOperationStore.getInProgressOperationByContainerIdentity>
>;

type ContainerUpdateExecutorDependencies = {
  getConfiguration: () => { dryrun?: boolean };
  getTriggerId: () => string;
  getRollbackConfig: (container: ContainerForUpdate) => RollbackConfig;
  stopContainer: (
    container: DockerContainerHandle,
    containerName: string,
    containerId: string,
    logContainer: ContainerUpdateLogger,
    inspection?: ContainerInspection,
  ) => Promise<void>;
  waitContainerRemoved: (
    container: DockerContainerHandle,
    containerName: string,
    containerId: string,
    logContainer: ContainerUpdateLogger,
  ) => Promise<void>;
  removeContainer: (
    container: DockerContainerHandle,
    containerName: string,
    containerId: string,
    logContainer: ContainerUpdateLogger,
  ) => Promise<void>;
  createContainer: (
    dockerApi: DockerApiLike,
    containerToCreateInspect: unknown,
    containerName: string,
    logContainer: ContainerUpdateLogger,
  ) => Promise<DockerContainerHandle>;
  startContainer: (
    container: DockerContainerHandle,
    containerName: string,
    logContainer: ContainerUpdateLogger,
  ) => Promise<void>;
  pullImage: (
    dockerApi: DockerApiLike,
    auth: unknown,
    newImage: string,
    logContainer: ContainerUpdateLogger,
    container?: ContainerForUpdate,
  ) => Promise<void>;
  cloneContainer: (
    currentContainerSpec: ContainerSpecLike,
    newImage: string,
    cloneRuntimeConfigOptions: unknown,
  ) => unknown;
  /**
   * Recreate containers that share the replaced container's namespace or
   * volumes so they follow the new container. Optional so executors built
   * without it keep working.
   */
  recreateSharedNamespaceDependents?: (
    dockerApi: DockerApiLike,
    previousContainerId: string,
    containerName: string,
    logContainer: ContainerUpdateLogger,
    container?: unknown,
  ) => Promise<string[] | undefined>;
  getCloneRuntimeConfigOptions: (
    dockerApi: DockerApiLike,
    currentContainerSpec: ContainerSpecLike,
    newImage: string,
    logContainer: ContainerUpdateLogger,
  ) => Promise<unknown>;
  isContainerNotFoundError: (error: unknown) => boolean;
  recordRollbackTelemetry: (payload: RollbackTelemetryPayload) => void;
  buildRuntimeConfigCompatibilityError: (
    error: unknown,
    containerName: string,
    currentContainerSpec: ContainerSpecLike,
    targetImage: string,
    rollbackSucceeded: boolean,
  ) => Error | undefined;
  /**
   * Resolve the just-pulled image to an immutable `repo:tag@sha256:...` reference.
   * Throws when the security policy requires a bound identity and none is
   * available; returns `skipSecurityGate` when availability policy `warn` allows
   * the update to continue without scanning a mutable tag. Optional — omitting it
   * keeps the mutable reference (e.g. in tests that don't need identity binding).
   */
  bindPulledImageIdentity?: (
    dockerApi: unknown,
    imageReference: string,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
  ) => Promise<{ imageIdentity?: string; skipSecurityGate?: boolean }>;
  hasHealthcheckConfigured: (currentContainerSpec: ContainerSpecLike) => boolean;
  waitForContainerHealthy: (
    container: DockerContainerHandle,
    containerName: string,
    logContainer: ContainerUpdateLogger,
    timeoutMs?: number,
  ) => Promise<void>;
  scheduleDeferredReconciliation?: (
    containerName: string,
    operationId: string,
    delayMs: number,
  ) => void;
  /**
   * Persist rollback state onto the container record when an update rolls back, or clear
   * it on success. Optional — omitting it skips state persistence (e.g. in tests that
   * don't need it).
   *
   * Called with:
   *   - 'rolled-back': operation terminated as rolled-back; caller provides digest +
   *     reason/lastError from the operation.
   *   - 'succeeded': operation succeeded; caller clears any prior rollback state.
   */
  persistRollbackState?: (
    containerId: string,
    outcome: 'rolled-back' | 'succeeded',
    rollbackInfo?: { reason: string; lastError: string },
  ) => void;
};

type ContainerUpdateExecutorConstructorOptions = Omit<
  ContainerUpdateExecutorDependencies,
  'getConfiguration'
> & {
  getConfiguration?: ContainerUpdateExecutorDependencies['getConfiguration'];
};

const DEFAULT_HEALTH_GATE_TIMEOUT_MS = 120_000;

const REQUIRED_CONTAINER_UPDATE_EXECUTOR_DEPENDENCY_KEYS = [
  'getTriggerId',
  'getRollbackConfig',
  'stopContainer',
  'waitContainerRemoved',
  'removeContainer',
  'createContainer',
  'startContainer',
  'pullImage',
  'cloneContainer',
  'getCloneRuntimeConfigOptions',
  'isContainerNotFoundError',
  'recordRollbackTelemetry',
  'buildRuntimeConfigCompatibilityError',
  'hasHealthcheckConfigured',
  'waitForContainerHealthy',
] as const;

const DEFERRED_RECONCILIATION_DELAY_MS = 10_000;
const HEALTH_GATE_ROLLBACK_REASON = 'health_gate_failed';
/**
 * Recorded when startup recovery finds the original container untouched and
 * running. The operation still ends in `recovery-failed`, but no restore was
 * needed or attempted, so update-failed must not claim one failed.
 */
const ORIGINAL_INTACT_ROLLBACK_REASON = 'original_container_intact';

function isConnectionError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return (
    message.includes('econnrefused') ||
    message.includes('econnreset') ||
    message.includes('socket hang up') ||
    message.includes('connect etimedout')
  );
}

function getHealthGateTimeoutMs(rollbackConfig: RollbackConfig): number {
  return Number.isFinite(rollbackConfig.rollbackWindow) && rollbackConfig.rollbackWindow > 0
    ? rollbackConfig.rollbackWindow
    : DEFAULT_HEALTH_GATE_TIMEOUT_MS;
}

class ContainerUpdateExecutor {
  getConfiguration: ContainerUpdateExecutorDependencies['getConfiguration'];

  getTriggerId: ContainerUpdateExecutorDependencies['getTriggerId'];

  getRollbackConfig: ContainerUpdateExecutorDependencies['getRollbackConfig'];

  stopContainer: ContainerUpdateExecutorDependencies['stopContainer'];

  waitContainerRemoved: ContainerUpdateExecutorDependencies['waitContainerRemoved'];

  removeContainer: ContainerUpdateExecutorDependencies['removeContainer'];

  createContainer: ContainerUpdateExecutorDependencies['createContainer'];

  startContainer: ContainerUpdateExecutorDependencies['startContainer'];

  pullImage: ContainerUpdateExecutorDependencies['pullImage'];

  cloneContainer: ContainerUpdateExecutorDependencies['cloneContainer'];

  getCloneRuntimeConfigOptions: ContainerUpdateExecutorDependencies['getCloneRuntimeConfigOptions'];

  isContainerNotFoundError: ContainerUpdateExecutorDependencies['isContainerNotFoundError'];

  recordRollbackTelemetry: ContainerUpdateExecutorDependencies['recordRollbackTelemetry'];

  buildRuntimeConfigCompatibilityError: ContainerUpdateExecutorDependencies['buildRuntimeConfigCompatibilityError'];

  bindPulledImageIdentity?: ContainerUpdateExecutorDependencies['bindPulledImageIdentity'];

  recreateSharedNamespaceDependents?: ContainerUpdateExecutorDependencies['recreateSharedNamespaceDependents'];

  hasHealthcheckConfigured: ContainerUpdateExecutorDependencies['hasHealthcheckConfigured'];

  waitForContainerHealthy: ContainerUpdateExecutorDependencies['waitForContainerHealthy'];

  scheduleDeferredReconciliation?: ContainerUpdateExecutorDependencies['scheduleDeferredReconciliation'];

  persistRollbackState?: ContainerUpdateExecutorDependencies['persistRollbackState'];

  postStartLivenessGraceMs: number = POST_START_LIVENESS_GRACE_MS;

  constructor(options: ContainerUpdateExecutorConstructorOptions) {
    const dependencies = resolveFunctionDependencies<ContainerUpdateExecutorDependencies>(options, {
      requiredKeys: REQUIRED_CONTAINER_UPDATE_EXECUTOR_DEPENDENCY_KEYS,
      defaults: {
        getConfiguration: () => ({}),
      },
      componentName: 'ContainerUpdateExecutor',
    });
    Object.assign(this, dependencies);
  }

  async inspectContainerByIdentifier(
    dockerApi: DockerApiLike,
    identifier: string | undefined,
    logContainer?: ContainerUpdateLogger,
  ) {
    if (!identifier) {
      return undefined;
    }
    try {
      const container = dockerApi.getContainer(identifier);
      const inspection = await container.inspect();
      return { container, inspection };
    } catch (e: unknown) {
      if (!this.isContainerNotFoundError(e)) {
        logContainer?.warn(
          `Unable to inspect container ${identifier} during recovery (${getErrorMessage(e)})`,
        );
      }
      return undefined;
    }
  }

  async stopAndRemoveContainerBestEffort(
    dockerApi: DockerApiLike,
    identifier: string,
    logContainer: ContainerUpdateLogger,
  ) {
    const inspected = await this.inspectContainerByIdentifier(dockerApi, identifier, logContainer);
    if (!inspected) {
      return false;
    }
    try {
      if (inspected.inspection?.State?.Running) {
        await inspected.container.stop(...containerStopArgs(inspected.inspection));
      }
    } catch (e: unknown) {
      logContainer.warn(
        `Failed to stop stale container ${identifier} during recovery (${getErrorMessage(e)})`,
      );
    }
    try {
      await inspected.container.remove({ force: true });
      return true;
    } catch (e: unknown) {
      logContainer.warn(
        `Failed to remove stale container ${identifier} during recovery (${getErrorMessage(e)})`,
      );
      return false;
    }
  }

  async reconcileInProgressContainerUpdateOperation(
    dockerApi: DockerApiLike,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
  ) {
    const pendingByContainerId = updateOperationStore.getInProgressOperationByContainerId(
      container.id,
    );
    // getInProgressOperationByContainerId matches on EITHER container_id or
    // new_container_id. A new_container_id match (the post-update container,
    // found by its own id) leaves the operation's own `containerId` pointed
    // at the pre-update id, so it never equals `container.id` — that's the
    // whole point of the match, not a mismatch. The identity cross-check
    // below exists to reject a stale identity-key collision from the
    // identity-based fallback lookup; applying it to an id-based match as
    // well discarded every valid post-update recovery (roadmap 7-STORE
    // slice 10 review finding 6).
    const pendingByContainerIdentity = pendingByContainerId
      ? undefined
      : updateOperationStore.getInProgressOperationByContainerIdentity(container.identityKey);
    const identityIdMismatch =
      !!container.id &&
      !!pendingByContainerIdentity?.containerId &&
      pendingByContainerIdentity.containerId !== container.id;
    // A mismatch here is ambiguous, not automatically a collision: when the
    // update path never persisted `newContainerId` (getContainerIdBestEffort()
    // best-effort id capture failed), the replacement container is found by
    // identity with its own fresh id, which never equals the operation's
    // recorded `containerId` either. Accept it anyway when the operation's
    // target image confirms this is that replacement; otherwise it's a real
    // same-identity-key collision and stays discarded (DR-122).
    const pendingByIdentityChecked =
      identityIdMismatch && !matchesReplacementTargetImage(pendingByContainerIdentity, container)
        ? undefined
        : pendingByContainerIdentity;
    const pending = pendingByContainerId ?? pendingByIdentityChecked;

    if (!pending) {
      return;
    }

    logContainer.warn(
      `Found in-progress update operation ${pending.id} for ${container.name}; attempting recovery`,
    );

    const activeByOriginalName = await this.inspectContainerByIdentifier(
      dockerApi,
      pending.oldName,
      logContainer,
    );
    const tempByRenamedName = await this.inspectContainerByIdentifier(
      dockerApi,
      pending.tempName,
      logContainer,
    );

    if (activeByOriginalName && tempByRenamedName) {
      await this.reconcileWithActiveAndTempContainers(dockerApi, pending, container, logContainer);
      return;
    }

    if (tempByRenamedName) {
      await this.reconcileWithTempContainerOnly(
        dockerApi,
        pending,
        container,
        tempByRenamedName.container,
      );
      return;
    }

    if (activeByOriginalName) {
      this.reconcileWithActiveContainerOnly(
        pending,
        container,
        activeByOriginalName.inspection?.Id,
        activeByOriginalName.inspection?.Config?.Image,
      );
      return;
    }

    this.reconcileWithMissingContainers(pending, container);
  }

  private async reconcileWithActiveAndTempContainers(
    dockerApi: DockerApiLike,
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
  ): Promise<void> {
    const removedTemp = await this.stopAndRemoveContainerBestEffort(
      dockerApi,
      pending.tempName,
      logContainer,
    );

    updateOperationStore.markOperationTerminal(pending.id, {
      status: 'succeeded',
      phase: 'recovered-cleanup-temp',
      recoveredAt: new Date().toISOString(),
    });
    this.recordRollbackTelemetry({
      container,
      outcome: 'info',
      reason: 'startup_reconcile_cleanup_temp',
      details: removedTemp
        ? `Recovered stale renamed container ${pending.tempName}`
        : `Detected stale renamed container ${pending.tempName}, cleanup incomplete`,
      fromVersion: pending.fromVersion,
      toVersion: pending.toVersion,
    });
  }

  private async reconcileWithTempContainerOnly(
    dockerApi: DockerApiLike,
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    tempContainer: DockerContainerHandle,
  ): Promise<void> {
    let recoveryError: unknown;
    try {
      await tempContainer.rename({ name: pending.oldName });
      if (pending.oldContainerWasRunning && pending.oldContainerStopped) {
        const restored = dockerApi.getContainer(pending.oldName);
        await restored.start();
      }
    } catch (e: unknown) {
      recoveryError = e;
    }

    const recovered = !recoveryError;
    this.announceDeferredHealthGateRestore(
      pending,
      container,
      recovered ? 'rolled-back' : 'failed',
      recovered
        ? 'the previous container was restored after the Docker API came back'
        : `the deferred restore of the previous container failed: ${getErrorMessage(recoveryError)}`,
    );
    if (recovered) {
      updateOperationStore.markOperationTerminal(pending.id, {
        status: 'rolled-back',
        phase: 'recovered-rollback',
        recoveredAt: new Date().toISOString(),
      });
      this.persistRollbackState?.(container.id, 'rolled-back', {
        reason: pending.rollbackReason ?? '',
        lastError: pending.lastError ?? '',
      });
    } else {
      updateOperationStore.markOperationTerminal(pending.id, {
        status: 'failed',
        phase: 'recovery-failed',
        lastError: getErrorMessage(recoveryError),
        recoveredAt: new Date().toISOString(),
      });
    }
    this.recordRollbackTelemetry({
      container,
      outcome: recovered ? 'success' : 'error',
      reason: recovered ? 'startup_reconcile_restore_old' : 'startup_reconcile_restore_failed',
      details: recovered
        ? `Recovered interrupted update by restoring container name ${pending.oldName}`
        : `Failed to recover interrupted update: ${getErrorMessage(recoveryError)}`,
      fromVersion: pending.fromVersion,
      toVersion: pending.toVersion,
    });
  }

  /**
   * A health-gate rollback deferred because the Docker API was down was
   * announced as failed when it was deferred. When the scheduled reconciliation
   * (or startup recovery) settles it, say how it ended. Any other operation
   * already told its own story and stays quiet.
   */
  private announceDeferredHealthGateRestore(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    outcome: 'rolled-back' | 'failed',
    detail: string,
  ): void {
    if (
      pending.phase !== 'rollback-deferred' ||
      pending.rollbackReason !== HEALTH_GATE_ROLLBACK_REASON
    ) {
      return;
    }
    announceRollbackOutcome(outcome, {
      container: container as unknown as RollbackEventContainer,
      trigger: 'health-gate',
      restoredVersion: pending.fromVersion ?? '',
      attemptedVersion: pending.toVersion ?? '',
      reason: pending.lastError ? `${pending.lastError}; ${detail}` : detail,
    });
  }

  private reconcileWithActiveContainerOnly(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    activeContainerId?: string,
    activeContainerImage?: string,
  ): void {
    const isPersistedReplacement =
      activeContainerId !== undefined && pending.newContainerId === activeContainerId;
    const isUntouchedOriginal =
      !isPersistedReplacement &&
      activeContainerId !== undefined &&
      pending.oldContainerId === activeContainerId;

    if (isUntouchedOriginal) {
      updateOperationStore.markOperationTerminal(pending.id, {
        status: 'failed',
        phase: 'recovery-failed',
        rollbackReason: ORIGINAL_INTACT_ROLLBACK_REASON,
        lastError: `Original container ${pending.oldName} is still active; update did not reach replacement`,
        recoveredAt: new Date().toISOString(),
      });
      this.recordRollbackTelemetry({
        container,
        outcome: 'error',
        reason: 'startup_reconcile_original_untouched',
        details: `Recovered interrupted update operation ${pending.id} without replacing original container ${pending.oldName}`,
        fromVersion: pending.fromVersion,
        toVersion: pending.toVersion,
      });
      return;
    }

    // The container's id under the original name doesn't match the id we
    // recorded for our own replacement, so something else recreated it while
    // this instance was down (e.g. a compose/Portainer recreate racing the
    // outage). Best-effort id capture can also leave newContainerId
    // undefined, in which case we can't tell it apart from our own
    // replacement by id alone — fall through to an image check when we have
    // both a target image and the found container's image to compare.
    const imageMismatch =
      !isPersistedReplacement &&
      pending.targetImage !== undefined &&
      activeContainerImage !== undefined &&
      activeContainerImage !== pending.targetImage &&
      withoutImageDigest(activeContainerImage) !== withoutImageDigest(pending.targetImage);

    if (imageMismatch) {
      updateOperationStore.markOperationTerminal(pending.id, {
        status: 'failed',
        phase: 'recovery-failed',
        lastError: `Container found under original name ${pending.oldName} is running image ${activeContainerImage}, not the target image ${pending.targetImage}; a different recreate likely occurred during the outage`,
        recoveredAt: new Date().toISOString(),
      });
      this.recordRollbackTelemetry({
        container,
        outcome: 'error',
        reason: 'startup_reconcile_active_image_mismatch',
        details: `Recovered interrupted update operation ${pending.id}: container ${pending.oldName} is running unexpected image ${activeContainerImage} (expected ${pending.targetImage})`,
        fromVersion: pending.fromVersion,
        toVersion: pending.toVersion,
      });
      return;
    }

    updateOperationStore.markOperationTerminal(pending.id, {
      status: 'succeeded',
      phase: 'recovered-active',
      recoveredAt: new Date().toISOString(),
    });
    this.recordRollbackTelemetry({
      container,
      outcome: 'info',
      reason: 'startup_reconcile_active_only',
      details: `Recovered interrupted update operation ${pending.id} with active container ${pending.oldName}`,
      fromVersion: pending.fromVersion,
      toVersion: pending.toVersion,
    });
  }

  private reconcileWithMissingContainers(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
  ): void {
    this.announceDeferredHealthGateRestore(
      pending,
      container,
      'failed',
      'the deferred restore found no container to put back',
    );
    updateOperationStore.markOperationTerminal(pending.id, {
      status: 'failed',
      phase: 'recovery-missing-containers',
      lastError: 'No active or temporary container found during update-operation recovery',
      recoveredAt: new Date().toISOString(),
    });
    this.recordRollbackTelemetry({
      container,
      outcome: 'error',
      reason: 'startup_reconcile_missing_containers',
      details: `Failed to recover interrupted update operation ${pending.id}: no containers found`,
      fromVersion: pending.fromVersion,
      toVersion: pending.toVersion,
    });
  }

  async execute(
    context: ContainerUpdateContext,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
    runtimeContext?: unknown,
    postPullHook?: (
      operationId: string,
      imageIdentity?: string,
      options?: PostPullHookOptions,
    ) => Promise<void>,
  ) {
    const preparedExecution = await this.prepareContainerUpdateExecution(
      context,
      container,
      logContainer,
      runtimeContext,
      postPullHook,
    );
    if (!preparedExecution) {
      return false;
    }

    const attemptState: ContainerUpdateAttemptState = {
      newContainer: undefined,
      oldContainerStopped: false,
      failureReason: 'update_runtime_failed',
    };

    try {
      attemptState.newContainer = await this.createAndStartReplacementContainer(
        preparedExecution,
        logContainer,
        attemptState,
      );
      await this.cleanupRenamedContainer(preparedExecution, logContainer);
      await this.recreateSharedNamespaceDependentsBestEffort(
        preparedExecution,
        logContainer,
        container,
      );
      this.markOperationSucceeded(preparedExecution.operationId);
      this.persistRollbackState?.(container.id, 'succeeded');
      return true;
    } catch (e: unknown) {
      return this.rollbackFailedContainerUpdate(
        e,
        preparedExecution,
        attemptState,
        container,
        logContainer,
      );
    }
  }

  private resolveOrCreateOperation(
    requestedOperationId: string | undefined,
    operationFields: ContainerUpdateOperationStartFields,
  ): ContainerUpdateOperation | undefined {
    if (!requestedOperationId) {
      return updateOperationStore.insertOperation(operationFields);
    }

    const existingOperation = updateOperationStore.getOperationById(requestedOperationId);
    if (!existingOperation) {
      return updateOperationStore.insertOperation({
        id: requestedOperationId,
        ...operationFields,
      });
    }

    if (existingOperation.status === 'queued' || existingOperation.status === 'in-progress') {
      return updateOperationStore.updateOperation(requestedOperationId, {
        ...operationFields,
        lastError: undefined,
        rollbackReason: undefined,
        newContainerId: undefined,
        completedAt: undefined,
      })!;
    }

    // An operator-cancelled row stays cancelled. Only other terminal rows
    // (for example TTL-expired queued ops) are reopened.
    if (existingOperation.cancelRequested) {
      return undefined;
    }

    return updateOperationStore.reopenTerminalOperation(requestedOperationId, {
      ...operationFields,
    })!;
  }

  private async prepareContainerUpdateExecution(
    context: ContainerUpdateContext,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
    runtimeContext?: unknown,
    postPullHook?: (
      operationId: string,
      imageIdentity?: string,
      options?: PostPullHookOptions,
    ) => Promise<void>,
  ): Promise<PreparedContainerUpdateExecution | undefined> {
    const { dockerApi, auth, newImage, currentContainer, currentContainerSpec } = context;
    const configuration = this.getConfiguration();
    const requestedOperationId = getRequestedOperationId(container, runtimeContext);

    await this.reconcileInProgressContainerUpdateOperation(dockerApi, container, logContainer);

    const oldName = currentContainerSpec.Name.replace(/^\//, '');
    const tempName = `${oldName}-old-${Date.now()}`;
    const wasRunning = currentContainerSpec.State.Running;
    const rollbackConfig = this.getRollbackConfig(container);
    const shouldHealthGate = wasRunning && this.hasHealthcheckConfigured(currentContainerSpec);
    const healthGateTimeoutMs = shouldHealthGate
      ? getHealthGateTimeoutMs(rollbackConfig)
      : undefined;

    const operationFields: ContainerUpdateOperationStartFields = {
      containerId: container.id,
      containerName: container.name,
      triggerName: this.getTriggerId(),
      oldContainerId: currentContainerSpec.Id,
      oldName,
      tempName,
      oldContainerWasRunning: wasRunning,
      oldContainerStopped: false,
      ...buildContainerUpdateVersionFields(container, newImage),
      status: 'in-progress' as const,
      phase: 'pulling' as const,
      container: container as unknown as import('../../../model/container.js').Container,
    };

    // If an operation was pre-created by the API handler, always reuse that row
    // so the original operationId stays stable even if queued TTL expiry
    // already transitioned it to a terminal state before execution begins.
    const operation = this.resolveOrCreateOperation(requestedOperationId, operationFields);
    if (!operation) {
      logContainer.info(
        `Update for ${oldName} was cancelled before it started; skipping without rollback`,
      );
      return undefined;
    }

    // Cascade guard: a container already carries the "-old-<epoch-ms>" rollback
    // rename suffix, meaning a previous update attempt failed mid-recreate and
    // was never restored (see created-container-candidate.ts / the macvlan
    // incident). Recreating from this name would nest a second rollback rename
    // on top of the first, compounding the mess. Fail terminally instead of
    // renaming/pulling/creating so the operator gets an explanatory error and
    // can clean up the orphan manually.
    if (isRollbackContainerName(oldName)) {
      const cascadeError = buildRollbackCascadeGuardError(oldName);
      updateOperationStore.markOperationTerminal(operation.id, {
        status: 'failed',
        phase: 'failed',
        lastError: getErrorMessage(cascadeError),
      });
      throw cascadeError;
    }

    try {
      await this.pullImage(dockerApi, auth, newImage, logContainer, container);
    } catch (pullError: unknown) {
      updateOperationStore.markOperationTerminal(operation.id, {
        status: 'failed',
        phase: 'pull-failed',
        lastError: getErrorMessage(pullError),
      });
      throw pullError;
    }

    // Pin the mutable `repo:tag` to the digest that was actually pulled. Every
    // step after this point — signature verification, scan/SBOM, the runtime
    // config lookup and the replacement create — uses the pinned reference, so a
    // registry retag between the pull and the create cannot swap what is
    // verified for what is deployed.
    let imageIdentity: string | undefined;
    let skipSecurityGate = false;
    if (this.bindPulledImageIdentity) {
      try {
        const binding = await this.bindPulledImageIdentity(
          dockerApi,
          newImage,
          container,
          logContainer,
        );
        imageIdentity = binding.imageIdentity;
        skipSecurityGate = binding.skipSecurityGate === true;
      } catch (identityError: unknown) {
        updateOperationStore.markOperationTerminal(operation.id, {
          status: 'failed',
          phase: 'failed',
          lastError: getErrorMessage(identityError),
        });
        throw identityError;
      }
    }
    const pinnedImage = imageIdentity ?? newImage;

    // The hook always runs, even when the binding warned instead of failing: it
    // carries the deferred pre-update hook and prune/backup step as well as the
    // security gate, and `skipSecurityGate` only suppresses the gate half.
    if (postPullHook) {
      try {
        await postPullHook(operation.id, imageIdentity, { skipSecurityGate });
      } catch (hookError: unknown) {
        updateOperationStore.markOperationTerminal(operation.id, {
          status: 'failed',
          phase: 'failed',
          lastError: getErrorMessage(hookError),
        });
        throw hookError;
      }
    }

    if (configuration.dryrun) {
      logContainer.warn('Do not replace the existing container because dry-run mode is enabled');
      updateOperationStore.markOperationTerminal(operation.id, {
        status: 'succeeded',
        phase: 'dryrun',
      });
      return undefined;
    }

    if (updateOperationStore.isOperationCancelRequested(operation.id)) {
      logContainer.info(
        `Cancellation requested for ${oldName} before rename; aborting cleanly without rollback`,
      );
      updateOperationStore.markOperationTerminal(operation.id, {
        status: 'failed',
        phase: 'failed',
        lastError: 'Cancelled by operator',
      });
      return undefined;
    }

    let cloneRuntimeConfigOptions: unknown;
    try {
      cloneRuntimeConfigOptions = await this.getCloneRuntimeConfigOptions(
        dockerApi,
        currentContainerSpec,
        pinnedImage,
        logContainer,
      );

      updateOperationStore.updateOperation(operation.id, { phase: 'prepare' });

      logContainer.info(`Rename container ${oldName} to ${tempName}`);
      await currentContainer.rename({ name: tempName });
      updateOperationStore.updateOperation(operation.id, { phase: 'renamed' });
    } catch (tailError: unknown) {
      // Issue #410 Part B / #421 (Docker-native path): classify the rename error
      // as expired (benign duplicate) or failed (genuine failure) via the shared
      // classifier.  Note: rename errors here are dockerode-shaped (statusCode,
      // not axios response.status), so the classifier's 409 lock-body branch
      // cannot fire on this path; only the 404 recent-success and other-active-op
      // branches apply.
      const terminalStatus = classifyDuplicateOpTerminalStatus(
        tailError,
        container.identityKey,
        undefined,
        operation.id,
      );
      if (terminalStatus === 'expired') {
        updateOperationStore.markOperationTerminal(operation.id, {
          status: 'expired',
          phase: 'expired',
          lastError: getErrorMessage(tailError),
        });
      } else {
        updateOperationStore.markOperationTerminal(operation.id, {
          status: 'failed',
          phase: 'failed',
          lastError: getErrorMessage(tailError),
        });
      }
      throw tailError;
    }

    // Compose writes inline `configs:` files into the container's writable
    // layer, so a rebuilt container has none of them. The old container is
    // only renamed at this point, so read them out of it now. Where the
    // compose files live is up to the remote side for an agent's workload,
    // which this host does not read.
    const inlineConfigs = container.agent
      ? undefined
      : await captureInlineConfigsFromLabels({
          oldContainer: currentContainer,
          labels: currentContainerSpec.Config?.Labels as Record<string, string> | undefined,
          imageLabels: context.currentImageLabels,
          dockerApi: dockerApi as unknown as DockerApiBindMountInspector,
          log: logContainer,
        });

    return {
      dockerApi,
      newImage: pinnedImage,
      currentContainer,
      currentContainerSpec,
      cloneRuntimeConfigOptions,
      oldName,
      tempName,
      wasRunning,
      shouldHealthGate,
      healthGateTimeoutMs,
      operationId: operation.id,
      inlineConfigs,
    };
  }

  private throwIfCancelled(operationId: string) {
    if (updateOperationStore.isOperationCancelRequested(operationId)) {
      throw new OperationCancelledError(operationId);
    }
  }

  private async createAndStartReplacementContainer(
    preparedExecution: PreparedContainerUpdateExecution,
    logContainer: ContainerUpdateLogger,
    attemptState: ContainerUpdateAttemptState,
  ): Promise<DockerContainerHandle> {
    this.throwIfCancelled(preparedExecution.operationId);
    attemptState.failureReason = 'create_new_failed';
    const containerToCreateInspect = this.cloneContainer(
      preparedExecution.currentContainerSpec,
      preparedExecution.newImage,
      preparedExecution.cloneRuntimeConfigOptions,
    );

    const newContainer = await this.createContainer(
      preparedExecution.dockerApi,
      containerToCreateInspect,
      preparedExecution.oldName,
      logContainer,
    );
    attemptState.newContainer = newContainer;

    // Between create and start, while the old container still exists.
    await restoreInlineConfigs({
      newContainer,
      snapshot: preparedExecution.inlineConfigs,
      log: logContainer,
    });

    const newContainerId = await this.getContainerIdBestEffort(
      newContainer,
      preparedExecution.oldName,
      logContainer,
    );
    updateOperationStore.updateOperation(preparedExecution.operationId, {
      phase: 'new-created',
      newContainerId,
    });

    if (preparedExecution.wasRunning) {
      await this.runReplacementContainerTransition(
        preparedExecution,
        newContainer,
        logContainer,
        attemptState,
      );
    }

    return newContainer;
  }

  private async getContainerIdBestEffort(
    container: DockerContainerHandle,
    containerName: string,
    logContainer: ContainerUpdateLogger,
  ) {
    try {
      return (await container.inspect())?.Id;
    } catch (inspectError: unknown) {
      logContainer.warn(
        `Unable to inspect candidate container ${containerName} after creation (${getErrorMessage(
          inspectError,
        )})`,
      );
      return undefined;
    }
  }

  private async runReplacementContainerTransition(
    preparedExecution: PreparedContainerUpdateExecution,
    newContainer: DockerContainerHandle,
    logContainer: ContainerUpdateLogger,
    attemptState: ContainerUpdateAttemptState,
  ) {
    this.throwIfCancelled(preparedExecution.operationId);
    attemptState.failureReason = 'stop_old_failed';
    await this.stopContainer(
      preparedExecution.currentContainer,
      preparedExecution.tempName,
      preparedExecution.currentContainerSpec.Id,
      logContainer,
      preparedExecution.currentContainerSpec,
    );
    attemptState.oldContainerStopped = true;
    updateOperationStore.updateOperation(preparedExecution.operationId, {
      phase: 'old-stopped',
      oldContainerStopped: true,
    });

    attemptState.failureReason = 'start_new_failed';
    await this.startContainer(newContainer, preparedExecution.oldName, logContainer);
    updateOperationStore.updateOperation(preparedExecution.operationId, { phase: 'new-started' });

    await verifyContainerStillRunning({
      container: newContainer,
      containerName: preparedExecution.oldName,
      graceMs: this.postStartLivenessGraceMs,
      logger: logContainer,
    });

    if (!preparedExecution.shouldHealthGate) {
      return;
    }

    attemptState.failureReason = 'health_gate_failed';
    updateOperationStore.updateOperation(preparedExecution.operationId, { phase: 'health-gate' });
    const cancelHeartbeat = startHealthGateHeartbeat(
      preparedExecution.operationId,
      (operationId) => {
        updateOperationStore.updateOperation(operationId, { phase: 'health-gate' });
      },
    );
    try {
      await this.waitForContainerHealthy(
        newContainer,
        preparedExecution.oldName,
        logContainer,
        preparedExecution.healthGateTimeoutMs,
      );
    } finally {
      cancelHeartbeat();
    }
    updateOperationStore.updateOperation(preparedExecution.operationId, {
      phase: 'health-gate-passed',
    });
  }

  private async cleanupRenamedContainer(
    preparedExecution: PreparedContainerUpdateExecution,
    logContainer: ContainerUpdateLogger,
  ) {
    try {
      if (
        preparedExecution.currentContainerSpec.HostConfig?.AutoRemove === true &&
        preparedExecution.wasRunning
      ) {
        await this.waitContainerRemoved(
          preparedExecution.currentContainer,
          preparedExecution.tempName,
          preparedExecution.currentContainerSpec.Id,
          logContainer,
        );
      } else {
        await this.removeContainer(
          preparedExecution.currentContainer,
          preparedExecution.tempName,
          preparedExecution.currentContainerSpec.Id,
          logContainer,
        );
      }
    } catch (cleanupError: unknown) {
      if (this.isContainerNotFoundError(cleanupError)) {
        logContainer.info(
          `Container ${preparedExecution.tempName} with id ${preparedExecution.currentContainerSpec.Id} was already removed during cleanup`,
        );
        return;
      }
      // Cleanup only runs once the replacement has started and cleared the health
      // gate, so the update itself is already done. Rethrowing here would send a
      // finished update into rollback, which stops the verified new container and
      // restarts the old one — and when the old one had AutoRemove set, Docker may
      // already have deleted it, leaving nothing running at all. A removal that
      // times out or conflicts leaves a stopped container behind, which is a prune
      // job, not a reason to undo the update.
      const cleanupErrorMessage = getErrorMessage(cleanupError);
      logContainer.warn(
        `Unable to remove previous container ${preparedExecution.tempName} with id ${preparedExecution.currentContainerSpec.Id} after the update completed (${cleanupErrorMessage}); it is left stopped for manual removal or prune`,
      );
      try {
        updateOperationStore.updateOperation(preparedExecution.operationId, {
          lastError: `cleanup_old_failed: ${cleanupErrorMessage}`,
        });
      } catch {
        // The operation row is only a record of what happened. If the active-TTL
        // sweep already terminalised it, updateOperation() throws, and letting that
        // escape would undo the update for exactly the reason this branch avoids.
        logContainer.warn(
          `Unable to record the failed cleanup of ${preparedExecution.tempName} on operation ${preparedExecution.operationId}`,
        );
      }
    }
  }

  private recordDependentFailures(operationId: string, failures: string) {
    try {
      updateOperationStore.updateOperation(operationId, {
        lastError: `dependents_recreate_failed: ${failures}`,
      });
    } catch {
      // Only a record of what happened; the active-TTL sweep may have closed the row.
    }
  }

  private async recreateSharedNamespaceDependentsBestEffort(
    preparedExecution: PreparedContainerUpdateExecution,
    logContainer: ContainerUpdateLogger,
    container: ContainerForUpdate,
  ) {
    if (!this.recreateSharedNamespaceDependents || !preparedExecution.wasRunning) {
      return;
    }
    try {
      const failures = await this.recreateSharedNamespaceDependents(
        preparedExecution.dockerApi,
        preparedExecution.currentContainerSpec.Id,
        preparedExecution.oldName,
        logContainer,
        container,
      );
      if (failures && failures.length > 0) {
        this.recordDependentFailures(preparedExecution.operationId, failures.join('; '));
      }
    } catch (error: unknown) {
      // The replacement is already running and verified; a dependent that could
      // not be recreated must not send a finished update into rollback.
      logContainer.warn(
        `Unable to recreate containers sharing the namespace of ${preparedExecution.oldName} (${getErrorMessage(error)})`,
      );
    }
  }

  private markOperationSucceeded(operationId: string) {
    updateOperationStore.markOperationTerminal(operationId, {
      status: 'succeeded',
      phase: 'succeeded',
    });
  }

  private async rollbackFailedContainerUpdate(
    error: unknown,
    preparedExecution: PreparedContainerUpdateExecution,
    attemptState: ContainerUpdateAttemptState,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
  ): Promise<never> {
    if (error instanceof OperationCancelledError) {
      attemptState.failureReason = 'cancelled';
    }
    logContainer.warn(
      `Container update failed for ${preparedExecution.oldName}, attempting rollback (${getErrorMessage(error)})`,
    );
    updateOperationStore.updateOperation(preparedExecution.operationId, {
      phase: 'rollback-started',
      lastError: getErrorMessage(error),
    });

    // If createContainer itself rejected (e.g. a post-create network.connect
    // failure), attemptState.newContainer never got assigned — but the created
    // handle may still be recoverable off the error (see created-container-candidate.ts),
    // so it doesn't get orphaned squatting the canonical container name.
    await this.cleanupNewContainerBestEffort(
      attemptState.newContainer ?? getCreatedContainerCandidate<DockerContainerHandle>(error),
      preparedExecution.oldName,
      logContainer,
    );

    const rollbackSucceeded = await this.restoreOriginalContainerState(
      preparedExecution,
      attemptState.oldContainerStopped,
      logContainer,
    );

    const shouldDeferReconciliation =
      !rollbackSucceeded && isConnectionError(error) && this.scheduleDeferredReconciliation;

    if (shouldDeferReconciliation) {
      updateOperationStore.updateOperation(preparedExecution.operationId, {
        status: 'in-progress',
        phase: 'rollback-deferred',
        oldContainerStopped: attemptState.oldContainerStopped,
        rollbackReason: attemptState.failureReason,
        lastError: getErrorMessage(error),
      });
      this.scheduleDeferredReconciliation(
        preparedExecution.oldName,
        preparedExecution.operationId,
        DEFERRED_RECONCILIATION_DELAY_MS,
      );
    } else if (rollbackSucceeded) {
      updateOperationStore.markOperationTerminal(preparedExecution.operationId, {
        status: 'rolled-back',
        phase: 'rolled-back',
        oldContainerStopped: attemptState.oldContainerStopped,
        rollbackReason: attemptState.failureReason,
        lastError: getErrorMessage(error),
      });
      this.persistRollbackState?.(container.id, 'rolled-back', {
        reason: attemptState.failureReason,
        lastError: getErrorMessage(error),
      });
    } else {
      updateOperationStore.markOperationTerminal(preparedExecution.operationId, {
        status: 'failed',
        phase: 'rollback-failed',
        oldContainerStopped: attemptState.oldContainerStopped,
        rollbackReason: attemptState.failureReason,
        lastError: getErrorMessage(error),
      });
    }

    this.recordRollbackTelemetry({
      container,
      outcome: rollbackSucceeded ? 'success' : 'error',
      reason: rollbackSucceeded
        ? attemptState.failureReason
        : shouldDeferReconciliation
          ? `${attemptState.failureReason}_rollback_deferred`
          : `${attemptState.failureReason}_rollback_failed`,
      details: rollbackSucceeded
        ? `Rollback completed after ${attemptState.failureReason} during container update`
        : shouldDeferReconciliation
          ? `Rollback deferred after ${attemptState.failureReason}: Docker API unavailable, scheduled reconciliation in ${DEFERRED_RECONCILIATION_DELAY_MS}ms`
          : `Rollback failed after ${attemptState.failureReason}: ${getErrorMessage(error)}`,
      fromVersion: container.updateKind.remoteValue ?? container.image.tag.value,
      toVersion: container.updateKind.localValue ?? container.image.tag.value,
      // The health gate is the only update-time failure a health check causes,
      // so it is the only one announced as a health rollback.
      ...(attemptState.failureReason === 'health_gate_failed'
        ? {
            notify: {
              trigger: 'health-gate' as const,
              reason: rollbackSucceeded
                ? getErrorMessage(error)
                : shouldDeferReconciliation
                  ? `${getErrorMessage(error)}; the Docker API was unavailable, so the rollback is deferred to a scheduled reconciliation`
                  : `${getErrorMessage(error)}; the previous container could not be restored`,
            },
          }
        : {}),
    });

    const compatibilityError = this.buildRuntimeConfigCompatibilityError(
      error,
      preparedExecution.oldName,
      preparedExecution.currentContainerSpec,
      preparedExecution.newImage,
      rollbackSucceeded,
    );
    if (compatibilityError) {
      throw compatibilityError;
    }

    throw error;
  }

  private async cleanupNewContainerBestEffort(
    newContainer: DockerContainerHandle | undefined,
    containerName: string,
    logContainer: ContainerUpdateLogger,
  ) {
    if (!newContainer) {
      return;
    }
    try {
      await newContainer.stop();
    } catch (stopError: unknown) {
      logContainer.warn(
        `Unable to stop failed candidate container ${containerName} during rollback (${getErrorMessage(
          stopError,
        )})`,
      );
    }
    try {
      await newContainer.remove({ force: true });
    } catch (removeError: unknown) {
      logContainer.warn(
        `Unable to remove failed candidate container ${containerName} during rollback (${getErrorMessage(
          removeError,
        )})`,
      );
    }
  }

  private async restoreOriginalContainerState(
    preparedExecution: PreparedContainerUpdateExecution,
    oldContainerStopped: boolean,
    logContainer: ContainerUpdateLogger,
  ): Promise<boolean> {
    let rollbackSucceeded = true;
    let restoreName = preparedExecution.tempName;

    try {
      await preparedExecution.currentContainer.rename({ name: preparedExecution.oldName });
      restoreName = preparedExecution.oldName;
    } catch (renameError: unknown) {
      rollbackSucceeded = false;
      logContainer.warn(
        `Rollback failed to restore container name from ${preparedExecution.tempName} to ${preparedExecution.oldName} (${getErrorMessage(renameError)})`,
      );
    }

    if (preparedExecution.wasRunning && oldContainerStopped) {
      try {
        await this.startContainer(preparedExecution.currentContainer, restoreName, logContainer);
      } catch (restartError: unknown) {
        rollbackSucceeded = false;
        logContainer.warn(
          `Rollback failed to restart previous container ${restoreName} (${getErrorMessage(restartError)})`,
        );
      }
    }

    return rollbackSucceeded;
  }
}

export default ContainerUpdateExecutor;
