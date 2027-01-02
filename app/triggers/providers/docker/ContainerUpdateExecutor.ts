import { randomUUID } from 'node:crypto';
import { containerStopArgs } from '../../../agent/portwing-request-timeout.js';
import type { ContainerRollbackTrigger } from '../../../event/index.js';
import { withDeadline } from '../../../image-builds/deadline.js';
import type { BuildRecreatePlan } from '../../../image-builds/recreate.js';
import {
  BUILT_IMAGE_REFERENCE_LABEL,
  shortImageId,
} from '../../../image-builds/recreate-reference.js';
import { IMAGE_ID } from '../../../image-builds/reference.js';
import {
  type Container,
  isRollbackContainerName,
  REGISTRY_DIGEST_REQUIRED_MESSAGE,
  requiresRegistryDigest,
} from '../../../model/container.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { OperationCancelledError } from '../../../store/update-operation.js';
import { dockerHostKey } from '../../../updates/docker-host-activity.js';
import { classifyDuplicateOpTerminalStatus } from '../../../updates/duplicate-op-classification.js';
import { startHealthGateHeartbeat } from '../../../updates/health-gate-heartbeat.js';
import {
  POST_START_LIVENESS_GRACE_MS,
  PostStartLivenessFailedError,
  verifyContainerStillRunning,
  verifyReplacementStillRunning,
} from '../../../updates/post-start-liveness.js';
import { buildContainerLockKey, withContainerUpdateLocks } from '../../../updates/update-locks.js';
import { getErrorMessage } from '../../../util/error.js';
import { sleep as defaultSleep } from '../../../util/sleep.js';
import { ddRuntimeRecreateId } from '../../../watchers/providers/docker/label.js';
import type { DockerApiBindMountInspector } from '../dockercompose/ComposePathBindMounts.js';
import {
  captureInlineConfigsFromLabels,
  type InlineConfigSnapshot,
  restoreInlineConfigs,
} from './compose-inline-configs.js';
import { getCreatedContainerCandidate } from './created-container-candidate.js';
import { resolveFunctionDependencies } from './dependency-constructor.js';
import {
  DOCKER_CLEANUP_TIMEOUT_MS,
  HealthGateUnansweredError,
  isDockerReadTimeout,
  readWithDeadline,
  retryStalledRead,
} from './docker-read-deadline.js';
import { assertVisibleCreateConfig } from './redacted-create-config.js';
import { buildRollbackCascadeGuardError } from './rollback-cascade-guard.js';
import { announceRollbackOutcome, type RollbackEventContainer } from './rollback-events.js';
import { cancelRollbackMonitor } from './rollback-monitor-registry.js';
import {
  finishRollbackOperation,
  NativeRollbackOriginalRestoredError,
  NativeRollbackRecoveryDeferredError,
} from './rollback-operation.js';
import {
  type RollbackCandidateSource,
  recordUpdateRollback,
  type StoredContainerReference,
} from './rollback-state.js';
import {
  assertNoSharedNamespaceDependents,
  describeNetworkSharers,
  recordSharedNamespaceSharers,
  type SharerFollowUp,
  type SharerRecord,
} from './SharedNamespaceDependents.js';
import type { PostPullHookOptions } from './UpdateLifecycleExecutor.js';
import { getRequestedOperationId } from './update-runtime-context.js';

type ContainerUpdateLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  debug: (message: string) => void;
};

type ContainerHostConfig = {
  AutoRemove?: boolean;
  NetworkMode?: string;
  VolumesFrom?: string[] | null;
  [key: string]: unknown;
};

type ContainerInspection = {
  Id?: string;
  Name?: string;
  Image?: string;
  HostConfig?: ContainerHostConfig;
  Config?: {
    Image?: string;
    Labels?: Record<string, string>;
    [key: string]: unknown;
  };
  State?: {
    Running?: boolean;
    Restarting?: boolean;
    Status?: string;
    Health?: { Status?: string };
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

type DockerContainerHandle = {
  id?: string;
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
  listContainers?: (options: {
    all: boolean;
  }) => Promise<
    Array<{ Id: string; Names?: string[]; HostConfig?: Pick<ContainerHostConfig, 'NetworkMode'> }>
  >;
};

type ContainerSpecLike = {
  Name: string;
  Id: string;
  State: {
    Running: boolean;
    [key: string]: unknown;
  };
  HostConfig?: ContainerHostConfig;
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
  watcher: string;
  agent?: string;
  identityKey?: string;
  image: {
    id?: string;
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
  if (IMAGE_ID.test(pending.targetImage)) {
    return container.image.id === pending.targetImage;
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

/** An inspect that failed for any reason other than a 404 says nothing about the container. */
type UnknownContainerLookup = { unknownError: string };

/** Whether recovery can keep the replacement of an interrupted update. */
type ReplacementVerdict =
  | { action: 'forward' }
  | { action: 'reject'; reason: string }
  | { action: 'unknown'; reason: string };

/**
 * `deferred` leaves the operation in progress for another reconciliation.
 * `restored` means the old container is back under its name.
 */
type RecoveryOutcome = 'deferred' | 'restored' | undefined;

/** What every step of one recovery works with. */
type RecoveryContext = {
  dockerApi: DockerApiLike;
  pending: PendingContainerUpdateOperation;
  container: ContainerForUpdate;
  logContainer: ContainerUpdateLogger;
};

type InspectedContainer = { container: DockerContainerHandle; inspection: ContainerInspection };

function isUnknownLookup(lookup: object | undefined): lookup is UnknownContainerLookup {
  return lookup !== undefined && 'unknownError' in lookup;
}

const FORWARD: ReplacementVerdict = { action: 'forward' };

function rejectReplacement(reason: string): ReplacementVerdict {
  return { action: 'reject', reason };
}

function unknownReplacement(error: unknown): ReplacementVerdict {
  return { action: 'unknown', reason: getErrorMessage(error) };
}

function inspectWithDeadline(handle: DockerContainerHandle): Promise<ContainerInspection> {
  return readWithDeadline(handle.inspect(), 'inspect');
}

/** Inspects that remember a failure, for checks that tolerate one and carry on. */
type InspectSamples = {
  inspect: () => Promise<ContainerInspection>;
  /** The last failure, even if a later sample answered. */
  error?: unknown;
  /** The failure of the latest sample, unset once one answers. */
  lastError?: unknown;
};

function sampleContainer(handle: DockerContainerHandle): InspectSamples {
  let taken = 0;
  const samples: InspectSamples = {
    inspect: async () => {
      const sample = ++taken;
      try {
        const inspection = await inspectWithDeadline(handle);
        if (sample === taken) {
          samples.lastError = undefined;
        }
        return inspection;
      } catch (error: unknown) {
        samples.error = error;
        // One the caller gave up on can settle after a later one did.
        if (sample === taken) {
          samples.lastError = error;
        }
        throw error;
      }
    },
  };
  return samples;
}

function getErrorStatusCode(error: unknown): unknown {
  return (error as { statusCode?: unknown } | undefined)?.statusCode;
}

/** 502 and 504 come from the Portwing bridge or a proxy that lost the daemon's answer. */
function isGatewayError(error: unknown): boolean {
  const statusCode = getErrorStatusCode(error);
  return statusCode === 502 || statusCode === 504;
}

/** The daemon refused the request, as opposed to the request going unanswered. */
function isDaemonRefusal(error: unknown): boolean {
  return typeof getErrorStatusCode(error) === 'number' && !isGatewayError(error);
}

/** The request may still have been applied. */
function isOutcomeUnknown(error: unknown): boolean {
  return isGatewayError(error) || isConnectionError(error);
}

function isReplacementUp(state: ContainerInspection['State']): boolean {
  return state?.Running === true && state.Restarting !== true;
}

/** Dockerode turns the daemon's 304 for a running container into an error. */
async function startUnlessAlreadyStarted(start: () => Promise<void>): Promise<void> {
  try {
    await start();
  } catch (error: unknown) {
    if (
      (error as { statusCode?: unknown } | undefined)?.statusCode !== 304 &&
      !getErrorMessage(error).toLowerCase().includes('already started')
    ) {
      throw error;
    }
  }
}

/** Whether the old container has been stopped and started again since the update began. */
function wasStartedAgain(
  pending: PendingContainerUpdateOperation,
  old: ContainerInspection,
): boolean {
  return (
    pending.oldContainerStopped === true ||
    Date.parse(old.State?.StartedAt as string) >= Date.parse(pending.createdAt)
  );
}

function isRecordedOldContainer(
  pending: PendingContainerUpdateOperation,
  inspection: ContainerInspection,
): boolean {
  return !pending.oldContainerId || inspection.Id === pending.oldContainerId;
}

function isRecordedReplacement(
  pending: PendingContainerUpdateOperation,
  inspection: ContainerInspection,
): boolean {
  if (
    pending.targetImage &&
    IMAGE_ID.test(pending.targetImage) &&
    inspection.Image !== pending.targetImage
  ) {
    return false;
  }
  if (pending.newContainerId) {
    return inspection.Id === pending.newContainerId;
  }
  const image = inspection.Config?.Image;
  return (
    pending.targetImage !== undefined &&
    image !== undefined &&
    withoutImageDigest(image) === withoutImageDigest(pending.targetImage)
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

/** Internal request constructed from the server-side build confirmation. */
export interface BuiltImageUpdateRequest {
  plan: BuildRecreatePlan;
  validate: (
    buildId: string,
    ids: readonly string[],
    dockerApi: object,
  ) => Promise<BuildRecreatePlan>;
  /** Verify and scan the pinned image on the target daemon, then prepare the update.
   * Refuse if the configured policy requires evidence this local image cannot supply. */
  verifyAndPrepare: (operationId: string, imageId: string) => Promise<void>;
  /**
   * Refuse, under the update lock, what policy no longer allows since the request was
   * accepted. Asked before anything is touched and again right before the rename.
   */
  recheck: () => Promise<void>;
  /** Follow-up work for the replacement, run before the update lock is given up. */
  afterReplace: (replacementId: string) => Promise<void>;
}

type BuiltImageExecution = {
  tag: string;
  imageId: string;
  validate: () => Promise<void>;
  /** Set once the replacement has been inspected. */
  replacementId?: string;
};

type PostPullHook = (
  operationId: string,
  imageIdentity?: string,
  options?: PostPullHookOptions,
) => Promise<void>;

type UpdateExecutionOptions = {
  runtimeContext?: unknown;
  postPullHook?: PostPullHook;
  /** Present when the replacement runs an image built on this host, so nothing is pulled. */
  builtImage?: BuiltImageExecution;
};

/** True while a fresh preflight still describes the build and container that were confirmed. */
function isConfirmedRecreation(
  fresh: BuildRecreatePlan,
  confirmed: Omit<BuildRecreatePlan, 'targets'>,
  selected: BuildRecreatePlan['targets'][number],
): boolean {
  const sameBuild = (['buildId', 'hostId', 'tag', 'imageId'] as const).every(
    (key) => fresh[key] === confirmed[key],
  );
  const target = fresh.targets[0];
  const sameTarget =
    target?.id === selected.id &&
    target.name === selected.name &&
    target.previousImageId === selected.previousImageId;
  return sameBuild && IMAGE_ID.test(confirmed.imageId) && sameTarget;
}

/** What the steps of one replacement work on. Without an operation, nothing is recorded. */
export type ContainerReplacement = {
  currentContainer: DockerContainerHandle;
  currentContainerSpec: ContainerSpecLike;
  oldName: string;
  tempName: string;
  wasRunning: boolean;
  operationId?: string;
};

/** How far a replacement got, which decides what has to be put back. */
export type ReplacementProgress = {
  oldContainerStopped: boolean;
  /** A stop whose response was lost may still have reached the daemon. */
  oldContainerStopAttempted: boolean;
};

type RestoreOptions = {
  /** How long the restored container has to stay up. */
  graceMs?: number;
  /** The longest to wait first for a stop that got no answer to take the container down. */
  stopWaitMs?: number;
  /** Runs once the old container has been started again, before it is watched. */
  afterStart?: () => Promise<void>;
  /** Runs before the watch when there was no need to start it. */
  whenAlreadyRunning?: () => Promise<void>;
};

type NativeRollbackReplacement = ContainerReplacement & {
  operationId: string;
  dockerApi: DockerApiLike;
  createSpec: Record<string, unknown> & { Labels?: Record<string, string> };
  targetImage: string;
  rollbackRecovery: NonNullable<PendingContainerUpdateOperation['rollbackRecovery']>;
  inlineConfigs?: InlineConfigSnapshot;
  container: ContainerForUpdate;
  sharerRecord?: SharerRecord;
};

type NativeRollbackAttempt = ReplacementProgress & { candidate?: DockerContainerHandle };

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
  healthGateTimeoutMs: number;
  operationId: string;
  builtImage?: BuiltImageExecution;
  /** Compose inline config files read out of the old container, for the replacement. */
  inlineConfigs?: InlineConfigSnapshot;
  /** What shared the old container's namespaces before it was stopped. */
  sharerRecord?: SharerRecord;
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
  phase: 'pulling' | 'prepare';
  container: import('../../../model/container.js').Container;
};

type RestoreResult = 'restored' | 'failed' | 'unknown';

/** How putting the old container back went after a failed update. */
type OldContainerRestore = {
  restored: RestoreResult;
  /** Set when it was created again, with any containers that could not follow its new id. */
  rebuilt?: { dependentFailures?: string[] };
};

/** What recovery's run of a service's post_start hooks leaves to report. */
type RecoveredPostStart = {
  /** A hook failed, which fails the update on the replacement. */
  failure?: string;
  /** Why they are not known to have run, when that is worth reporting. */
  note?: string;
  /** There are hooks, or may be, and nothing says they ran. */
  unrun?: boolean;
};

/** How long recovery waits to read and run a service's post_start hooks. The API starts after it. */
const RECOVERY_POST_START_WAIT_MS = 60_000;

type ContainerUpdateAttemptState = ReplacementProgress & {
  newContainer: DockerContainerHandle | undefined;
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
    followUp?: SharerFollowUp,
  ) => Promise<string[] | undefined>;
  /** Optional for the same reason. */
  restartSharedNamespaceSharers?: (
    dockerApi: DockerApiLike,
    ownerId: string,
    containerName: string,
    logContainer: ContainerUpdateLogger,
    followUp?: SharerFollowUp,
  ) => Promise<string[]>;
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
  /**
   * The post_start hooks of the container's service, read again for recovery to run: an
   * update that was interrupted no longer holds them. Optional; only Compose has any.
   * Throws when they cannot be read.
   */
  resolveRecoveryPostStartHook?: (
    container: ContainerForUpdate,
    image: string | undefined,
  ) => Promise<(() => Promise<boolean>) | undefined>;
  /**
   * Create a container Docker deleted when it stopped (AutoRemove) again from its spec and
   * start it. Returns the containers sharing its namespace that could not follow. Optional.
   */
  rebuildRemovedContainer?: (
    dockerApi: DockerApiLike,
    spec: ContainerSpecLike,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
    carried: { inlineConfigs?: InlineConfigSnapshot; sharerRecord?: SharerRecord },
  ) => Promise<string[] | undefined>;
  /**
   * What the operator still has to fix when recovery leaves the old container in
   * place, such as a compose file already naming the new image. Optional.
   */
  describeComposeFileLeftover?: (
    container: ContainerForUpdate,
    targetImage: string | undefined,
    oldImage: string | undefined,
  ) => Promise<string | undefined>;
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
  resyncRecoveredRollback?: (container: ContainerForUpdate) => Promise<void>;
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
    ...args:
      | [container: StoredContainerReference, outcome: 'succeeded', rollbackInfo?: never]
      | [
          container: StoredContainerReference,
          outcome: 'rolled-back',
          rollbackInfo?: {
            reason: string;
            lastError: string;
            /** The container as the update attempted it, with its candidate. */
            attempted?: RollbackCandidateSource;
            /** The reference the replacement ran, pinned to the pulled digest when known. */
            pulledImage?: string;
          },
        ]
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
const AGENT_DEFERRED_RECONCILIATION_DELAY_MS = 300_000;
/** About 30 minutes of fast retries. The controller then relies on the active-operation TTL. */
const MAX_DEFERRED_RECONCILIATION_ATTEMPTS = 180;
const ROLLBACK_SETTLE_MS = 2_000;
/** Docker's stop grace period when the container sets none. */
const DEFAULT_STOP_GRACE_SECONDS = 10;
/** A sanity cap on waiting inline for a stop that got no answer. */
const MAX_STOP_GRACE_WAIT_MS = 600_000;
/** Phases written before the replacement is ever started. */
const BEFORE_START_PHASES = new Set(['renamed', 'new-created']);
/** Phases in which the replacement had not been started yet. */
const NEVER_STARTED_PHASES = new Set([...BEFORE_START_PHASES, 'old-stopped']);
/**
 * Phases from which a replacement left alone and stopped is safe to start: it
 * was fully prepared and never ran, or it had already passed the health gate.
 */
const RESUMABLE_PHASES = new Set(['new-created', 'old-stopped', 'health-gate-passed']);
const ROLLBACK_PHASES = new Set(['rollback-started', 'rollback-deferred']);
const NATIVE_ROLLBACK_COMMITTED = 'health-gate-passed';
/** Phases in which the old container's stop may have been sent and not yet heard back about. */
const STOP_UNCONFIRMED_PHASES = new Set(['new-created', ...ROLLBACK_PHASES]);
export const HEALTH_GATE_ROLLBACK_REASON = 'health_gate_failed';
const COMPOSE_POST_START_FAILURE_PREFIX = 'Compose post_start hook failed: ';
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

export function getHealthGateTimeoutMs(rollbackConfig: RollbackConfig): number {
  return Number.isFinite(rollbackConfig.rollbackWindow) && rollbackConfig.rollbackWindow > 0
    ? rollbackConfig.rollbackWindow
    : DEFAULT_HEALTH_GATE_TIMEOUT_MS;
}

export function healthGateRollbackNotice(
  error: unknown,
  rollbackSucceeded: boolean,
  rollbackDeferred: boolean,
) {
  const reason = getErrorMessage(error);
  return {
    trigger: 'health-gate' as const,
    reason: rollbackSucceeded
      ? reason
      : rollbackDeferred
        ? `${reason}; the Docker API was unavailable, so the rollback is deferred to a scheduled reconciliation`
        : `${reason}; the previous container could not be restored`,
  };
}

/** The old container was running and the row never heard that its stop, if sent, was done. */
function isStopUnrecorded(pending: PendingContainerUpdateOperation): boolean {
  return (
    pending.oldContainerWasRunning === true &&
    pending.oldContainerStopped === false &&
    (STOP_UNCONFIRMED_PHASES.has(pending.phase) ||
      pending.rollbackRecovery?.stopBeforeCreateRetry === true)
  );
}

function getStopGraceMs(spec: ContainerSpecLike): number {
  const seconds = Number(spec.Config?.StopTimeout);
  return (seconds > 0 ? seconds : DEFAULT_STOP_GRACE_SECONDS) * 1000;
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

  restartSharedNamespaceSharers?: ContainerUpdateExecutorDependencies['restartSharedNamespaceSharers'];

  hasHealthcheckConfigured: ContainerUpdateExecutorDependencies['hasHealthcheckConfigured'];

  describeComposeFileLeftover?: ContainerUpdateExecutorDependencies['describeComposeFileLeftover'];

  waitForContainerHealthy: ContainerUpdateExecutorDependencies['waitForContainerHealthy'];

  resolveRecoveryPostStartHook?: ContainerUpdateExecutorDependencies['resolveRecoveryPostStartHook'];

  rebuildRemovedContainer?: ContainerUpdateExecutorDependencies['rebuildRemovedContainer'];

  scheduleDeferredReconciliation?: ContainerUpdateExecutorDependencies['scheduleDeferredReconciliation'];

  resyncRecoveredRollback?: ContainerUpdateExecutorDependencies['resyncRecoveredRollback'];

  persistRollbackState?: ContainerUpdateExecutorDependencies['persistRollbackState'];

  postStartLivenessGraceMs: number = POST_START_LIVENESS_GRACE_MS;

  sleep: (ms: number) => Promise<void> = defaultSleep;

  private readonly deferredReconciliationAttempts = new Map<string, number>();
  /** By operation id, for the reconciliation that finishes a deferred rollback. */
  private readonly deferredSharerRecords = new Map<string, SharerRecord>();

  /** What a deferred update pulled, which its operation row does not carry. */
  private readonly deferredPulledImages = new Map<string, string>();

  /** Operations whose later look already leaves a stop the time to finish. */
  private readonly stopGraceWaited = new Set<string>();

  /** What the deferred reconciliation runs if it has to start the old container. */
  private readonly deferredPostStartHooks = new Map<string, () => Promise<void>>();

  /** By operation id, so later looks in this process don't run recovery's hooks again. */
  private readonly replacementPostStarts = new Map<string, RecoveredPostStart>();
  private readonly restoredPostStarts = new Map<string, RecoveredPostStart>();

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
      const inspection = await inspectWithDeadline(container);
      return { container, inspection };
    } catch (e: unknown) {
      if (this.isContainerNotFoundError(e)) {
        return undefined;
      }
      logContainer?.warn(
        `Unable to inspect container ${identifier} during recovery (${getErrorMessage(e)})`,
      );
      return { unknownError: getErrorMessage(e) } as UnknownContainerLookup;
    }
  }

  async stopAndRemoveContainerBestEffort(
    dockerApi: DockerApiLike,
    identifier: string,
    logContainer: ContainerUpdateLogger,
    operation?: PendingContainerUpdateOperation,
  ) {
    const inspected = await this.inspectContainerByIdentifier(dockerApi, identifier, logContainer);
    if (!inspected || isUnknownLookup(inspected)) {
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
    const name = operation?.tempName ?? identifier;
    try {
      await readWithDeadline(
        inspected.container.remove({ force: true }),
        `Removal of ${name}`,
        DOCKER_CLEANUP_TIMEOUT_MS,
      );
      return true;
    } catch (e: unknown) {
      if (operation && isDockerReadTimeout(e)) {
        this.recordOldCleanupFailure(operation.id, name, e.message, logContainer);
      }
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
    operationId?: string,
  ): Promise<RecoveryOutcome> {
    const pending = operationId
      ? this.findPendingOperation(operationId)
      : this.findPendingContainerOperation(container);

    if (!pending) {
      // Closed by something else, so there is nothing left to finish.
      if (operationId) {
        this.forgetDeferred(operationId);
      }
      return;
    }

    logContainer.warn(
      `Found in-progress update operation ${pending.id} for ${container.name}; attempting recovery`,
    );
    const outcome = await this.reconcilePendingOperation(
      dockerApi,
      pending,
      container,
      logContainer,
    );
    if (outcome !== 'deferred') {
      this.forgetDeferred(pending.id);
    }
    return outcome;
  }

  private forgetDeferred(operationId: string): void {
    this.deferredSharerRecords.delete(operationId);
    this.deferredPulledImages.delete(operationId);
    this.deferredPostStartHooks.delete(operationId);
    this.replacementPostStarts.delete(operationId);
    this.restoredPostStarts.delete(operationId);
    this.stopGraceWaited.delete(operationId);
  }

  /** A scheduled reconciliation must never pick up a later update of the same container. */
  private findPendingOperation(operationId: string): PendingContainerUpdateOperation | undefined {
    const operation = updateOperationStore.getOperationById(operationId);
    return operation?.status === 'in-progress' ? operation : undefined;
  }

  private findPendingContainerOperation(
    container: ContainerForUpdate,
  ): PendingContainerUpdateOperation | undefined {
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
    return pendingByContainerId ?? pendingByIdentityChecked;
  }

  private async reconcilePendingOperation(
    dockerApi: DockerApiLike,
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
  ): Promise<RecoveryOutcome> {
    const context: RecoveryContext = { dockerApi, pending, container, logContainer };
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

    if (isUnknownLookup(activeByOriginalName)) {
      return this.deferRecoveryRead(context, activeByOriginalName.unknownError);
    }
    if (isUnknownLookup(tempByRenamedName)) {
      return this.deferRecoveryRead(context, tempByRenamedName.unknownError);
    }

    const stopGraceMs = this.getUnwaitedStopGraceMs(
      pending,
      tempByRenamedName ?? activeByOriginalName,
    );
    if (stopGraceMs !== undefined) {
      this.stopGraceWaited.add(pending.id);
      return this.deferReconciliation(
        pending,
        logContainer,
        'the old container may still be stopping',
        stopGraceMs,
      );
    }

    if (pending.rollbackRecovery) {
      return this.reconcileNativeRollback(context, activeByOriginalName, tempByRenamedName);
    }

    if (activeByOriginalName && tempByRenamedName) {
      return this.reconcileWithActiveAndTempContainers(
        context,
        activeByOriginalName,
        tempByRenamedName,
      );
    }

    if (tempByRenamedName) {
      if (!isRecordedOldContainer(pending, tempByRenamedName.inspection)) {
        this.failRecovery(
          pending,
          container,
          `Container ${pending.tempName} (${tempByRenamedName.inspection.Id}) is not the one this update renamed, so it was not changed; check it by hand`,
          'startup_reconcile_identity_mismatch',
        );
        return;
      }
      const oldId = tempByRenamedName.inspection.Id!;
      return this.restoreInterruptedUpdate(context, tempByRenamedName, () =>
        dockerApi.getContainer(oldId).rename({ name: pending.oldName }),
      );
    }

    if (activeByOriginalName) {
      // A rollback already renamed the old container back. It still has to be
      // seen running, whether or not it looks that way right now.
      if (
        ROLLBACK_PHASES.has(pending.phase) &&
        pending.oldContainerId !== undefined &&
        activeByOriginalName.inspection.Id === pending.oldContainerId
      ) {
        return this.restoreInterruptedUpdate(context, activeByOriginalName, async () => {});
      }
      return this.reconcileWithActiveContainerOnly(
        dockerApi,
        pending,
        container,
        activeByOriginalName,
        logContainer,
      );
    }

    this.reconcileWithMissingContainers(pending, container);
  }

  /**
   * How long a stop this operation never heard back about can still take, when the old
   * container is running and nothing has waited for it yet. A process that restarted cannot
   * tell whether Docker is still stopping it, so seeing it run says nothing until then.
   */
  private getUnwaitedStopGraceMs(
    pending: PendingContainerUpdateOperation,
    old: InspectedContainer | undefined,
  ): number | undefined {
    if (
      !this.scheduleDeferredReconciliation ||
      this.stopGraceWaited.has(pending.id) ||
      !isStopUnrecorded(pending)
    ) {
      return undefined;
    }
    const found =
      old && isRecordedOldContainer(pending, old.inspection) ? old.inspection : undefined;
    return found?.State?.Running
      ? getStopGraceMs(found as unknown as ContainerSpecLike)
      : undefined;
  }

  private async deferRecoveryRead(
    { dockerApi, pending, logContainer }: RecoveryContext,
    reason: string,
  ): Promise<'deferred'> {
    const sharers =
      pending.oldContainerStopped && pending.oldContainerId
        ? await describeNetworkSharers(
            dockerApi,
            { Id: pending.oldContainerId, Name: pending.oldName! },
            this.deferredSharerRecords.get(pending.id),
          )
        : '';
    return this.deferReconciliation(pending, logContainer, reason + sharers);
  }

  private deferReconciliation(
    pending: PendingContainerUpdateOperation,
    logContainer: ContainerUpdateLogger,
    reason: string,
    extraDelayMs = 0,
  ): 'deferred' {
    logContainer.warn(
      `Unable to settle update operation ${pending.id} yet; leaving it in progress (${reason})`,
    );
    const attempts = this.deferredReconciliationAttempts.get(pending.id) ?? 0;
    let delayMs = DEFERRED_RECONCILIATION_DELAY_MS;
    if (attempts < MAX_DEFERRED_RECONCILIATION_ATTEMPTS) {
      this.deferredReconciliationAttempts.set(pending.id, attempts + 1);
    } else {
      if (!process.argv.includes('--agent')) {
        return 'deferred';
      }
      if (attempts === MAX_DEFERRED_RECONCILIATION_ATTEMPTS) {
        this.deferredReconciliationAttempts.set(pending.id, attempts + 1);
        logContainer.warn(
          `Update operation ${pending.id} is still in progress; retrying reconciliation every 5 minutes`,
        );
      }
      delayMs = AGENT_DEFERRED_RECONCILIATION_DELAY_MS;
    }
    this.scheduleDeferredReconciliation?.(pending.oldName, pending.id, delayMs + extraDelayMs);
    return 'deferred';
  }

  private async reconcileWithActiveAndTempContainers(
    context: RecoveryContext,
    active: InspectedContainer,
    temp: InspectedContainer,
  ): Promise<RecoveryOutcome> {
    const { dockerApi, pending, container, logContainer } = context;
    // With no recorded id, a matching image is the only proof that this is our
    // replacement. Before the start phase we had not started it, so one that
    // has run was created by someone else.
    const startedBySomeoneElse =
      !pending.newContainerId &&
      pending.oldContainerWasRunning !== false &&
      BEFORE_START_PHASES.has(pending.phase) &&
      active.inspection.State?.Status !== 'created';
    if (
      !isRecordedOldContainer(pending, temp.inspection) ||
      !isRecordedReplacement(pending, active.inspection) ||
      startedBySomeoneElse
    ) {
      this.failRecovery(
        pending,
        container,
        `Containers ${pending.oldName} (${active.inspection.Id}) and ${pending.tempName} (${temp.inspection.Id}) are not the pair this update created, so neither was changed; check them by hand`,
        'startup_reconcile_identity_mismatch',
      );
      return;
    }

    // Act on the ids that were just checked: someone else can take a name meanwhile.
    const replacement = dockerApi.getContainer(active.inspection.Id!);
    const oldId = temp.inspection.Id!;
    const verdict = await this.judgeRecoveredReplacement(
      pending,
      container,
      replacement,
      active.inspection,
      logContainer,
    );

    if (verdict.action === 'unknown') {
      return this.deferRecoveryRead(context, verdict.reason);
    }
    if (verdict.action === 'reject') {
      // A start is only recorded once it answered, so Docker is asked too. A rollback can
      // follow a start Docker refused.
      const startUnrecorded = pending.phase === 'old-stopped' || ROLLBACK_PHASES.has(pending.phase);
      if (startUnrecorded && active.inspection.State?.Status === 'created') {
        pending.replacementNeverStarted = true;
      }
      return this.restoreInterruptedUpdate(
        context,
        temp,
        async () => {
          await this.removeRecoveredReplacement(
            replacement,
            active.inspection,
            pending.oldName,
            logContainer,
          );
          await dockerApi.getContainer(oldId).rename({ name: pending.oldName });
        },
        verdict.reason,
      );
    }

    const removedTemp = await this.stopAndRemoveContainerBestEffort(
      dockerApi,
      oldId,
      logContainer,
      pending,
    );

    const dependentFailures = await this.recreateRecoveredDependents(
      dockerApi,
      pending,
      container,
      logContainer,
    );
    if (
      !this.recordRecoveredReplacement(
        pending,
        container,
        'recovered-cleanup-temp',
        dependentFailures,
      )
    ) {
      return;
    }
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

  /** The interruption can have come before the containers sharing its namespace followed it. */
  private async recreateRecoveredDependents(
    dockerApi: DockerApiLike,
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
  ): Promise<string | undefined> {
    if (
      !pending.oldContainerWasRunning ||
      !pending.oldContainerId ||
      (pending.targetImage && IMAGE_ID.test(pending.targetImage))
    ) {
      return undefined;
    }
    return this.recreateSharedNamespaceDependentsBestEffort(
      dockerApi,
      pending.oldContainerId,
      pending.oldName!,
      logContainer,
      { container, record: this.deferredSharerRecords.get(pending.id) },
    );
  }

  private isNativeRollbackCandidate(
    pending: PendingContainerUpdateOperation,
    candidate: InspectedContainer | undefined,
  ): candidate is InspectedContainer {
    if (!candidate?.inspection.Id || candidate.inspection.Image !== pending.targetImage) {
      return false;
    }
    if (pending.newContainerId) {
      return candidate.inspection.Id === pending.newContainerId;
    }
    // A container created by the user can have the same name and image.
    const recreateId = pending.rollbackRecovery?.recreateId;
    return (
      Boolean(recreateId) &&
      candidate.inspection.Config?.Labels?.[ddRuntimeRecreateId] === recreateId
    );
  }

  private nativeRollbackNamesMatch(
    pending: PendingContainerUpdateOperation,
    active: InspectedContainer | undefined,
    temp: InspectedContainer | undefined,
  ): boolean {
    if (active && active.inspection.Name !== `/${pending.oldName}`) {
      return false;
    }
    if (!temp) {
      return true;
    }
    return (
      temp.inspection.Name === `/${pending.tempName}` &&
      temp.inspection.Id === pending.oldContainerId &&
      active?.inspection.Id !== pending.oldContainerId
    );
  }

  private async reconcileNativeRollback(
    context: RecoveryContext,
    active: InspectedContainer | undefined,
    temp: InspectedContainer | undefined,
  ): Promise<RecoveryOutcome> {
    const { dockerApi, pending, container } = context;
    const { oldName, tempName, oldContainerId, targetImage } = pending;
    const committed = pending.phase === NATIVE_ROLLBACK_COMMITTED;
    const atOriginalName = active?.inspection.Id === oldContainerId;
    const original = atOriginalName ? active : temp;
    const candidate = atOriginalName ? undefined : active;
    const candidateMatches = this.isNativeRollbackCandidate(pending, candidate);
    const identified = committed ? candidateMatches : Boolean(original);
    const namesMatch = this.nativeRollbackNamesMatch(pending, active, temp);
    const foreignCandidate = candidate !== undefined && !candidateMatches;

    const refuse = (): undefined => {
      this.failRecovery(
        pending,
        container,
        `Cannot identify the containers for rollback of ${container.name}; check ${container.name} and ${tempName} by hand`,
        'startup_reconcile_identity_mismatch',
      );
      return undefined;
    };
    if (!oldName || !tempName || !oldContainerId || !targetImage) {
      return refuse();
    }
    if (!identified || !namesMatch || foreignCandidate) {
      return refuse();
    }

    const wasRunning = pending.oldContainerWasRunning === true;
    const replacement: ContainerReplacement = {
      currentContainer: dockerApi.getContainer(oldContainerId),
      currentContainerSpec: { Id: oldContainerId, Name: oldName, State: { Running: wasRunning } },
      oldName,
      tempName,
      wasRunning,
      operationId: pending.id,
    };
    if (committed) {
      return this.finishRecoveredNativeRollback(context, replacement, candidate!, temp);
    }
    return this.undoRecoveredNativeRollback(context, replacement, {
      original: original!,
      candidate,
      atOriginalName,
    });
  }

  private async finishRecoveredNativeRollback(
    context: RecoveryContext,
    replacement: ContainerReplacement,
    candidate: InspectedContainer,
    temp: InspectedContainer | undefined,
  ): Promise<RecoveryOutcome> {
    const { dockerApi, pending, container, logContainer } = context;
    const { oldName } = replacement;
    const oldContainerId = replacement.currentContainerSpec.Id;
    const recovery = pending.rollbackRecovery!;
    if (recovery.shouldRun && !isReplacementUp(candidate.inspection.State)) {
      const handle = dockerApi.getContainer(candidate.inspection.Id!);
      try {
        await this.ensureContainerRunning(handle, oldName, () => handle.start(), logContainer);
      } catch (error: unknown) {
        if (isOutcomeUnknown(error)) {
          return this.deferRecoveryRead(context, getErrorMessage(error));
        }
        this.recordFailedRestore(context, getErrorMessage(error));
        return;
      }
    }
    if (temp) {
      await this.cleanupRenamedContainer(replacement, logContainer);
    }
    const failures = await this.recreateSharedNamespaceDependentsBestEffort(
      dockerApi,
      oldContainerId,
      oldName,
      logContainer,
      { container, restored: true },
    );
    if (failures) {
      this.recordDependentFailures(pending.id, failures);
    }
    if (recovery.gate) {
      recordUpdateRollback(container, { ...recovery.gate, reason: pending.rollbackReason ?? '' });
    }
    finishRollbackOperation(pending.id, {});
    await this.resyncRecoveredRollback?.(container);
    return 'restored';
  }

  private async undoRecoveredNativeRollback(
    context: RecoveryContext,
    replacement: ContainerReplacement,
    {
      original,
      candidate,
      atOriginalName,
    }: {
      original: InspectedContainer;
      candidate: InspectedContainer | undefined;
      atOriginalName: boolean;
    },
  ): Promise<RecoveryOutcome> {
    const { dockerApi, pending, container, logContainer } = context;
    const { oldName, wasRunning } = replacement;
    const oldContainerId = replacement.currentContainerSpec.Id;
    const needsStart = !isReplacementUp(original.inspection.State);
    let originalRestarted = needsStart || wasStartedAgain(pending, original.inspection);
    const restoreOptions: RestoreOptions = {
      afterStart: async () => {
        originalRestarted = true;
      },
    };

    try {
      if (candidate) {
        await this.removeRecoveredReplacement(
          dockerApi.getContainer(candidate.inspection.Id!),
          candidate.inspection,
          oldName,
          logContainer,
        );
      }
      if (atOriginalName) {
        if (wasRunning && needsStart) {
          const handle = replacement.currentContainer;
          await this.ensureContainerRunning(handle, oldName, () => handle.start(), logContainer);
        }
      } else {
        const restored = await this.restoreOriginalContainerState(
          replacement,
          true,
          logContainer,
          restoreOptions,
        );
        const message = `the prior container ${oldName} could not be restored`;
        if (restored === 'unknown') {
          return this.deferRecoveryRead(context, message);
        }
        if (restored === 'failed') {
          throw new Error(message);
        }
      }
    } catch (error: unknown) {
      if (isOutcomeUnknown(error)) {
        return this.deferRecoveryRead(context, getErrorMessage(error));
      }
      this.recordFailedRestore(context, getErrorMessage(error));
      return;
    }
    const sharerFailures =
      wasRunning && originalRestarted
        ? await this.restartSharedNamespaceSharersBestEffort(
            dockerApi,
            oldContainerId,
            oldName,
            logContainer,
            { container, record: this.deferredSharerRecords.get(pending.id) },
          )
        : undefined;
    finishRollbackOperation(pending.id, {
      error: [`Rollback interrupted; the prior container ${oldName} was restored`, sharerFailures]
        .filter(Boolean)
        .join('; '),
    });
    return 'restored';
  }

  /** Close an operation recovery will not act on, leaving its containers as they are. */
  private failRecovery(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    message: string,
    reason: string,
    details = message,
  ): void {
    this.announceDeferredHealthGateRestore(pending, container, 'failed', message);
    updateOperationStore.markOperationTerminal(pending.id, {
      status: 'failed',
      phase: 'recovery-failed',
      lastError: message,
      recoveredAt: new Date().toISOString(),
    });
    this.recordRollbackTelemetry({
      container,
      outcome: 'error',
      reason,
      details,
      fromVersion: pending.fromVersion,
      toVersion: pending.toVersion,
    });
  }

  /**
   * Close an operation whose replacement recovery keeps. A failing post_start hook fails it
   * with the replacement left running, as it does in an update that was not interrupted.
   */
  private recordRecoveredReplacement(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    phase: 'recovered-cleanup-temp' | 'recovered-active',
    dependentFailures: string | undefined,
  ): boolean {
    const postStart = this.replacementPostStarts.get(pending.id);
    const postStartFailure =
      postStart?.failure ??
      (pending.lastError?.startsWith(COMPOSE_POST_START_FAILURE_PREFIX)
        ? pending.lastError.slice(COMPOSE_POST_START_FAILURE_PREFIX.length)
        : undefined);
    const lastError = [postStartFailure, postStart?.note, dependentFailures]
      .filter(Boolean)
      .join('; ');
    const recorded = {
      ...(lastError ? { lastError } : {}),
      recoveredAt: new Date().toISOString(),
    };
    if (!postStartFailure) {
      updateOperationStore.markOperationTerminal(pending.id, {
        status: 'succeeded',
        phase,
        ...recorded,
      });
      return true;
    }
    updateOperationStore.markOperationTerminal(pending.id, {
      status: 'failed',
      phase: 'failed',
      ...recorded,
    });
    this.recordRollbackTelemetry({
      container,
      outcome: 'error',
      reason: 'startup_reconcile_post_start_failed',
      details: postStartFailure,
      fromVersion: pending.fromVersion,
      toVersion: pending.toVersion,
    });
    return false;
  }

  /**
   * Written once a service's post_start hooks have run on the replacement, so a restart does
   * not run them again. The phase changes nothing else about how recovery judges it.
   */
  recordPostStartHooksRan(operationId: string | undefined) {
    try {
      this.recordPhase(operationId, { phase: 'health-gate' });
    } catch {
      // The active-TTL sweep may have closed the row. Only a restart reads this.
    }
  }

  private async readRecoveryPostStartHook(
    { pending, container, logContainer }: Omit<RecoveryContext, 'dockerApi'>,
    image: string | undefined,
  ): Promise<{ run?: () => Promise<unknown>; unread?: string }> {
    try {
      return {
        run: await this.resolveRecoveryPostStartHook?.(
          { ...container, name: pending.oldName! },
          image,
        ),
      };
    } catch (error: unknown) {
      const unread = `any post_start hooks of ${pending.oldName} were not run because its compose file could not be read (${getErrorMessage(error)})`;
      logContainer.warn(unread);
      return { unread };
    }
  }

  /**
   * Read a service's hooks and run them under one limit, leaving a slow one running so that
   * startup goes on. `found` says there were hooks to run. `ran` is false when they were
   * skipped or the wait ran out, which `note` reports. Throws for a hook that failed in time.
   */
  private async waitForRecoveryPostStartHooks(
    read: () => Promise<{ run?: () => Promise<unknown>; unread?: string }>,
    name: string,
    logContainer: ContainerUpdateLogger,
  ): Promise<{ found: boolean; ran: boolean; note?: string }> {
    const limit = `${RECOVERY_POST_START_WAIT_MS / 1000} seconds`;
    let hooks: Promise<unknown> | undefined;
    let unread: string | undefined;
    let wait: AbortSignal;
    try {
      const ran = await withDeadline(RECOVERY_POST_START_WAIT_MS, async (signal) => {
        wait = signal;
        const hook = await read();
        unread = hook.unread;
        // A read that ends after the wait did must not start anything.
        if (signal.aborted || !hook.run) {
          return false;
        }
        hooks = hook.run();
        return (await hooks) === true;
      });
      return { found: hooks !== undefined, ran, note: unread };
    } catch (error: unknown) {
      if (!wait!.aborted) {
        throw error;
      }
    }
    if (!hooks) {
      const note = `any post_start hooks of ${name} were not run because its compose file was not read within ${limit}`;
      logContainer.warn(note);
      return { found: false, ran: false, note };
    }
    hooks.catch((error: unknown) => {
      logContainer.warn(
        `Compose post_start hook for ${name} failed after recovery stopped waiting for it (${getErrorMessage(error)})`,
      );
    });
    const note = `the post_start hooks of ${name} were still running after ${limit} and recovery went on without waiting for them`;
    logContainer.warn(note);
    return { found: true, ran: false, note };
  }

  /**
   * An interrupted update may not have run the hooks on the replacement. Unless the row says
   * it did, they run, which can be a second time. True when they were run here.
   */
  private async runReplacementPostStartHooks(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    inspection: ContainerInspection,
    logContainer: ContainerUpdateLogger,
  ): Promise<boolean> {
    if (
      this.replacementPostStarts.has(pending.id) ||
      pending.phase === 'health-gate' ||
      pending.oldContainerWasRunning === false
    ) {
      return false;
    }
    let found = false;
    let failure: string | undefined;
    let note: string | undefined;
    let unrun = false;
    try {
      const waited = await this.waitForRecoveryPostStartHooks(
        () =>
          this.readRecoveryPostStartHook(
            { pending, container, logContainer },
            inspection.Config?.Image,
          ),
        pending.oldName!,
        logContainer,
      );
      ({ found, note } = waited);
      // A note without hooks says the compose file was not read, so there may be some.
      unrun = found ? !waited.ran : note !== undefined;
      if (waited.ran) {
        this.recordPostStartHooksRan(pending.id);
      }
    } catch (error: unknown) {
      // Only a hook throws here: a failed read is noted instead.
      found = true;
      failure = getErrorMessage(error);
      unrun = true;
      logContainer.warn(`Compose post_start hook for ${pending.oldName} failed (${failure})`);
    }
    this.replacementPostStarts.set(pending.id, { failure, note, unrun });
    return found;
  }

  /** As in an update's own undo, a failing hook on the restored container only warns. */
  private async runRestoredPostStartHooks(
    context: RecoveryContext,
    old: ContainerInspection,
  ): Promise<void> {
    const { pending, logContainer } = context;
    if (this.restoredPostStarts.has(pending.id)) {
      return;
    }
    // The update's own hook, when this process put the rollback off.
    const kept = this.deferredPostStartHooks.get(pending.id);
    // Once, however many checks it takes.
    this.deferredPostStartHooks.delete(pending.id);
    this.restoredPostStarts.set(pending.id, {});
    try {
      const { note } = await this.waitForRecoveryPostStartHooks(
        async () =>
          kept ? { run: kept } : this.readRecoveryPostStartHook(context, old.Config?.Image),
        pending.oldName!,
        logContainer,
      );
      this.restoredPostStarts.set(pending.id, { note });
    } catch (error: unknown) {
      logContainer.warn(
        `Compose post_start hook for restored ${pending.oldName} failed (${getErrorMessage(error)})`,
      );
    }
  }

  private async judgeRecoveredReplacement(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    replacement: DockerContainerHandle,
    inspection: ContainerInspection,
    logContainer: ContainerUpdateLogger,
  ): Promise<ReplacementVerdict> {
    if (ROLLBACK_PHASES.has(pending.phase)) {
      return rejectReplacement('the update had already failed');
    }
    const oldWasStopped = pending.oldContainerWasRunning === false;
    const status = inspection.State?.Status;
    if (oldWasStopped && (status === 'created' || status === 'exited')) {
      // Its inline configs are copied before new-created is recorded.
      return pending.phase === 'renamed'
        ? rejectReplacement('the replacement was not finished')
        : FORWARD;
    }
    if (pending.phase === 'health-gate-passed') {
      // It passed then, but may have started crashing since.
      return isReplacementUp(inspection.State)
        ? this.checkReplacementStaysUp(pending, replacement, logContainer)
        : this.resumeReplacement(pending, container, replacement, logContainer);
    }
    // A stopped container's update ends at new-created, so there the phase proves nothing.
    // It can be running from old-stopped: the start is only recorded afterwards.
    const startedUnrecorded = pending.phase === 'old-stopped' && isReplacementUp(inspection.State);
    if (!oldWasStopped && NEVER_STARTED_PHASES.has(pending.phase) && !startedUnrecorded) {
      return rejectReplacement('the replacement was never started');
    }
    return this.judgeLiveReplacement(pending, container, replacement, inspection, logContainer);
  }

  /**
   * The replacement is all that is left, so there is nothing to restore: it is
   * either shown to be what the update meant to leave, or the update failed.
   */
  private async judgeLoneReplacement(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    replacement: DockerContainerHandle,
    inspection: ContainerInspection,
    logContainer: ContainerUpdateLogger,
  ): Promise<ReplacementVerdict> {
    if (ROLLBACK_PHASES.has(pending.phase)) {
      return rejectReplacement('the update had already failed');
    }
    if (pending.oldContainerWasRunning === false) {
      return FORWARD;
    }
    if (isReplacementUp(inspection.State)) {
      return this.judgeLiveReplacement(pending, container, replacement, inspection, logContainer);
    }
    const isOurs = !pending.newContainerId || pending.newContainerId === inspection.Id;
    return isOurs && RESUMABLE_PHASES.has(pending.phase)
      ? this.resumeReplacement(pending, container, replacement, logContainer)
      : rejectReplacement('the replacement is not running');
  }

  private async judgeLiveReplacement(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    replacement: DockerContainerHandle,
    inspection: ContainerInspection,
    logContainer: ContainerUpdateLogger,
  ): Promise<ReplacementVerdict> {
    if (!isReplacementUp(inspection.State)) {
      return rejectReplacement('the replacement is not running');
    }
    const health = inspection.State?.Health?.Status;
    if (health === 'unhealthy') {
      return rejectReplacement('the replacement is unhealthy');
    }
    // Before the checks, as after a start: the service may need its hook to stay up.
    if (await this.runReplacementPostStartHooks(pending, container, inspection, logContainer)) {
      // The hooks can take a while, so it is judged again as it is now.
      let current: ContainerInspection;
      try {
        current = await inspectWithDeadline(replacement);
      } catch (error: unknown) {
        return this.judgeInspectError(error);
      }
      return this.judgeLiveReplacement(pending, container, replacement, current, logContainer);
    }
    // Docker still calls a container healthy for a moment while it dies, so that isn't enough.
    return health === 'healthy' ||
      !this.hasHealthcheckConfigured(inspection as unknown as ContainerSpecLike)
      ? this.checkReplacementStaysUp(pending, replacement, logContainer)
      : this.waitForRecoveredReplacement(pending, container, replacement, logContainer);
  }

  private async resumeReplacement(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    replacement: DockerContainerHandle,
    logContainer: ContainerUpdateLogger,
  ): Promise<ReplacementVerdict> {
    try {
      await startUnlessAlreadyStarted(() => replacement.start());
    } catch (error: unknown) {
      // The response can be lost after the daemon started it, so look before deciding.
      try {
        if (!isReplacementUp((await inspectWithDeadline(replacement)).State)) {
          return isDaemonRefusal(error)
            ? rejectReplacement(`the replacement could not be started (${getErrorMessage(error)})`)
            : unknownReplacement(error);
        }
      } catch (inspectError: unknown) {
        return this.judgeInspectError(inspectError);
      }
    }
    if (pending.phase === 'health-gate-passed') {
      return this.checkReplacementStaysUp(pending, replacement, logContainer);
    }
    let started: ContainerInspection;
    try {
      started = await inspectWithDeadline(replacement);
    } catch (error: unknown) {
      return this.judgeInspectError(error);
    }
    return this.judgeLiveReplacement(pending, container, replacement, started, logContainer);
  }

  private judgeInspectError(error: unknown): ReplacementVerdict {
    return this.isContainerNotFoundError(error)
      ? rejectReplacement('the replacement is gone')
      : unknownReplacement(error);
  }

  private async checkReplacementStaysUp(
    pending: PendingContainerUpdateOperation,
    replacement: DockerContainerHandle,
    logContainer: ContainerUpdateLogger,
  ): Promise<ReplacementVerdict> {
    const samples = sampleContainer(replacement);
    try {
      await verifyContainerStillRunning({
        container: samples,
        containerName: pending.oldName!,
        graceMs: this.postStartLivenessGraceMs,
        logger: logContainer,
        sleep: this.sleep,
      });
      // The liveness check tolerates a missed sample. The next step removes the
      // old container, so here it leaves the question open.
      if (samples.error) {
        return this.judgeInspectError(samples.error);
      }
      const { State } = await samples.inspect();
      if (!isReplacementUp(State)) {
        return rejectReplacement('the replacement is not running');
      }
      // A healthy one can turn during the watch. Starting again is not yet a failure.
      return State?.Health?.Status === 'unhealthy'
        ? rejectReplacement('the replacement is unhealthy')
        : FORWARD;
    } catch (error: unknown) {
      // A removed replacement is reported as one recovery finds missing.
      const gone = getErrorStatusCode(samples.error) === 404;
      return error instanceof PostStartLivenessFailedError && !gone
        ? rejectReplacement(error.message)
        : this.judgeInspectError(gone ? samples.error : error);
    }
  }

  private async waitForRecoveredReplacement(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    replacement: DockerContainerHandle,
    logContainer: ContainerUpdateLogger,
  ): Promise<ReplacementVerdict> {
    const samples = sampleContainer(replacement);
    const watched: DockerContainerHandle = { ...replacement, inspect: samples.inspect };
    const markWaiting = (operationId: string) => {
      // That phase says the post_start hooks ran, which they may not have.
      const unrun = this.replacementPostStarts.get(operationId)?.unrun;
      updateOperationStore.updateOperation(operationId, unrun ? {} : { phase: 'health-gate' });
    };
    markWaiting(pending.id);
    const cancelHeartbeat = startHealthGateHeartbeat(pending.id, markWaiting);
    try {
      await this.waitForContainerHealthy(
        watched,
        pending.oldName!,
        logContainer,
        getHealthGateTimeoutMs(this.getRollbackConfig(container)),
      );
      return FORWARD;
    } catch (error: unknown) {
      // The gate's last look can give up before the inspect under it fails.
      const unanswered =
        samples.lastError ?? (error instanceof HealthGateUnansweredError ? error : undefined);
      return unanswered && !this.isContainerNotFoundError(unanswered)
        ? unknownReplacement(unanswered)
        : rejectReplacement(getErrorMessage(error));
    } finally {
      cancelHeartbeat();
    }
  }

  private async removeRecoveredReplacement(
    replacement: DockerContainerHandle,
    inspection: ContainerInspection,
    containerName: string,
    logContainer: ContainerUpdateLogger,
  ): Promise<void> {
    if (inspection.State?.Running) {
      try {
        await replacement.stop(...containerStopArgs(inspection));
      } catch (error: unknown) {
        logContainer.warn(
          `Failed to stop replacement container ${containerName} during recovery (${getErrorMessage(error)})`,
        );
      }
    }
    try {
      await replacement.remove({ force: true });
    } catch (error: unknown) {
      if (!this.isContainerNotFoundError(error)) {
        throw error;
      }
    }
  }

  /**
   * Make sure the old container is running again. The settle wait is there
   * because a stop still in flight can land after the start. A restart policy
   * keeps a crash loop looking up, so restarts during the wait count too.
   */
  private async ensureContainerRunning(
    handle: DockerContainerHandle,
    containerName: string,
    start: () => Promise<void>,
    logContainer: ContainerUpdateLogger,
    {
      graceMs = this.postStartLivenessGraceMs,
      stopWaitMs,
      afterStart,
      whenAlreadyRunning,
    }: RestoreOptions = {},
  ): Promise<void> {
    const looksRunning = async () => {
      try {
        return (await inspectWithDeadline(handle)).State?.Running === true;
      } catch (error: unknown) {
        logContainer.warn(
          `Unable to inspect previous container ${containerName} during rollback (${getErrorMessage(error)})`,
        );
        return false;
      }
    };
    if (stopWaitMs !== undefined) {
      await this.waitForUnansweredStop(handle, stopWaitMs);
    }
    let running = await looksRunning();
    if (running && stopWaitMs === undefined) {
      // It may be on its way down from the update's own stop.
      await this.sleep(ROLLBACK_SETTLE_MS);
      running = await looksRunning();
    }
    if (running) {
      await whenAlreadyRunning?.();
    } else {
      await startUnlessAlreadyStarted(start);
      await afterStart?.();
    }
    if (graceMs > 0) {
      await this.watchRestoredContainer(handle, containerName, logContainer, graceMs);
    } else {
      await this.sleep(ROLLBACK_SETTLE_MS);
    }
    if (!isReplacementUp((await inspectWithDeadline(handle)).State)) {
      throw new Error(`Previous container ${containerName} is not running after the rollback`);
    }
  }

  /**
   * Wait out a stop that got no answer, until the container is seen stopped or gone. A look
   * that fails says neither, so the wait goes on.
   */
  private async waitForUnansweredStop(
    handle: DockerContainerHandle,
    waitMs: number,
  ): Promise<void> {
    // Looks that are slow to answer count against the wait too.
    const deadline = Date.now() + waitMs;
    for (let waited = 0; waited < waitMs && Date.now() < deadline; waited += ROLLBACK_SETTLE_MS) {
      try {
        if ((await inspectWithDeadline(handle)).State?.Running !== true) {
          return;
        }
      } catch (error: unknown) {
        if (this.isContainerNotFoundError(error)) {
          return;
        }
      }
      await this.sleep(ROLLBACK_SETTLE_MS);
    }
  }

  private async watchRestoredContainer(
    handle: DockerContainerHandle,
    containerName: string,
    logger: ContainerUpdateLogger,
    graceMs: number,
  ): Promise<void> {
    // A reused container can have restarted before, so only newer restarts count.
    let baselineRestartCount: number | undefined;
    try {
      baselineRestartCount = (await inspectWithDeadline(handle)).RestartCount as number | undefined;
    } catch {
      // The caller inspects again after the wait and decides on that.
    }
    const samples = sampleContainer(handle);
    await verifyContainerStillRunning({
      container: samples,
      containerName,
      graceMs: Math.max(graceMs, ROLLBACK_SETTLE_MS),
      logger,
      sleep: this.sleep,
      baselineRestartCount,
    });
    if (isOutcomeUnknown(samples.error)) {
      throw samples.error;
    }
  }

  private async restoreInterruptedUpdate(
    context: RecoveryContext,
    old: InspectedContainer,
    putBack: () => Promise<void>,
    cause?: string,
  ): Promise<RecoveryOutcome> {
    const { dockerApi, pending, logContainer } = context;
    const oldId = old.inspection.Id!;
    // Written first, so an interrupted restore is picked up as a rollback and
    // the old container is not mistaken for one the update never touched.
    const rollingBack = ROLLBACK_PHASES.has(pending.phase);
    if (!rollingBack || pending.replacementNeverStarted) {
      try {
        updateOperationStore.updateOperation(pending.id, {
          ...(rollingBack ? {} : { phase: 'rollback-started' }),
          // Kept on the row: the replacement is about to go, and Drydock can restart.
          ...(pending.replacementNeverStarted ? { replacementNeverStarted: true } : {}),
        });
      } catch {
        // The active-TTL sweep may have closed the row; the restore still matters.
      }
    }

    try {
      await putBack();
      if (pending.oldContainerWasRunning) {
        const restored = dockerApi.getContainer(oldId);
        // With the update's hook still held, this process knows what has run.
        const restartedEarlier =
          !this.deferredPostStartHooks.has(pending.id) && wasStartedAgain(pending, old.inspection);
        const runHooks = () => this.runRestoredPostStartHooks(context, old.inspection);
        await this.ensureContainerRunning(
          restored,
          pending.oldName!,
          () => restored.start(),
          logContainer,
          {
            afterStart: runHooks,
            // Started before this look, with nothing to say its hooks ran after that.
            whenAlreadyRunning: restartedEarlier ? runHooks : undefined,
          },
        );
      }
    } catch (error: unknown) {
      if (isOutcomeUnknown(error)) {
        return this.deferRecoveryRead(context, getErrorMessage(error));
      }
      this.recordFailedRestore(context, getErrorMessage(error));
      return undefined;
    }
    // A local build recreation never restarts a container outside its selection.
    const sharerFailures =
      pending.oldContainerWasRunning && !(pending.targetImage && IMAGE_ID.test(pending.targetImage))
        ? await this.restartSharedNamespaceSharersBestEffort(
            dockerApi,
            oldId,
            pending.oldName!,
            logContainer,
            { container: context.container, record: this.deferredSharerRecords.get(pending.id) },
          )
        : undefined;
    const leftover = await this.describeLeftover(pending, context.container, old.inspection);
    const note = this.restoredPostStarts.get(pending.id)?.note;
    this.recordRestored(
      context,
      cause,
      [note, sharerFailures, leftover].filter(Boolean).join('; ') || undefined,
    );
    return 'restored';
  }

  private async describeLeftover(
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    old: ContainerInspection,
  ): Promise<string | undefined> {
    return withDeadline(RECOVERY_POST_START_WAIT_MS, async () =>
      this.describeComposeFileLeftover?.(container, pending.targetImage, old.Config?.Image),
    ).catch(
      () => 'the compose file could not be checked; check it before the next docker compose up',
    );
  }

  private recordRestored(
    { pending, container }: RecoveryContext,
    cause?: string,
    followUp?: string,
  ): void {
    this.announceDeferredHealthGateRestore(
      pending,
      container,
      'rolled-back',
      'the previous container was restored after the Docker API came back',
    );
    updateOperationStore.markOperationTerminal(pending.id, {
      status: 'rolled-back',
      phase: 'recovered-rollback',
      ...(cause && !pending.lastError ? { lastError: cause } : {}),
      ...(followUp
        ? {
            lastError: [pending.lastError ?? cause, followUp].filter(Boolean).join('; '),
          }
        : {}),
      recoveredAt: new Date().toISOString(),
    });
    // A version whose replacement never started has not failed, so nothing holds it back. No
    // start comes before a stop the row records as done. An image ID target is a local build,
    // and its rollback says nothing about the registry candidate the stored record gates.
    // Nor has one whose update the operator cancelled.
    if (
      pending.oldContainerStopped !== false &&
      !pending.replacementNeverStarted &&
      !updateOperationStore.isOperationCancelRequested(pending.id) &&
      (!pending.targetImage || !IMAGE_ID.test(pending.targetImage))
    ) {
      this.persistRollbackState?.(container, 'rolled-back', {
        reason: pending.rollbackReason ?? '',
        lastError: pending.lastError ?? cause ?? '',
        attempted: pending.container,
        pulledImage: this.deferredPulledImages.get(pending.id),
      });
    }
    this.recordRollbackTelemetry({
      container,
      outcome: 'success',
      reason: 'startup_reconcile_restore_old',
      details: `Recovered interrupted update by restoring container name ${pending.oldName}${cause ? `: ${cause}` : ''}`,
      fromVersion: pending.fromVersion,
      toVersion: pending.toVersion,
    });
  }

  private recordFailedRestore({ pending, container }: RecoveryContext, message: string): void {
    this.announceDeferredHealthGateRestore(
      pending,
      container,
      'failed',
      `the deferred restore of the previous container failed: ${message}`,
    );
    updateOperationStore.markOperationTerminal(pending.id, {
      status: 'failed',
      phase: 'recovery-failed',
      lastError: message,
      recoveredAt: new Date().toISOString(),
    });
    this.recordRollbackTelemetry({
      container,
      outcome: 'error',
      reason: 'startup_reconcile_restore_failed',
      details: `Failed to recover interrupted update: ${message}`,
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

  private async reconcileWithActiveContainerOnly(
    dockerApi: DockerApiLike,
    pending: PendingContainerUpdateOperation,
    container: ContainerForUpdate,
    active: InspectedContainer,
    logContainer: ContainerUpdateLogger,
  ): Promise<RecoveryOutcome> {
    const activeContainerId = active.inspection.Id;
    const activeContainerImage = active.inspection.Config?.Image;
    const isPersistedReplacement =
      activeContainerId !== undefined && pending.newContainerId === activeContainerId;
    const isUntouchedOriginal =
      !isPersistedReplacement &&
      activeContainerId !== undefined &&
      pending.oldContainerId === activeContainerId;

    if (isUntouchedOriginal) {
      const leftover = await this.describeLeftover(pending, container, active.inspection);
      updateOperationStore.markOperationTerminal(pending.id, {
        status: 'failed',
        phase: 'recovery-failed',
        rollbackReason: ORIGINAL_INTACT_ROLLBACK_REASON,
        lastError: [
          `Original container ${pending.oldName} is still active; update did not reach replacement`,
          leftover,
        ]
          .filter(Boolean)
          .join('; '),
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
      pending.targetImage && IMAGE_ID.test(pending.targetImage)
        ? active.inspection.Image !== pending.targetImage
        : !isPersistedReplacement &&
          pending.targetImage !== undefined &&
          activeContainerImage !== undefined &&
          withoutImageDigest(activeContainerImage) !== withoutImageDigest(pending.targetImage);

    if (imageMismatch) {
      this.failRecovery(
        pending,
        container,
        `Container found under original name ${pending.oldName} is running image ${activeContainerImage}, not the target image ${pending.targetImage}; a different recreate likely occurred during the outage`,
        'startup_reconcile_active_image_mismatch',
        `Recovered interrupted update operation ${pending.id}: container ${pending.oldName} is running unexpected image ${activeContainerImage} (expected ${pending.targetImage})`,
      );
      return;
    }

    const verdict = await this.judgeLoneReplacement(
      pending,
      container,
      dockerApi.getContainer(activeContainerId!),
      active.inspection,
      logContainer,
    );
    if (verdict.action === 'unknown') {
      return this.deferRecoveryRead(
        { dockerApi, pending, container, logContainer },
        verdict.reason,
      );
    }
    if (verdict.action === 'reject') {
      const sharerNote = pending.oldContainerId
        ? await describeNetworkSharers(dockerApi, {
            Id: pending.oldContainerId,
            Name: pending.oldName!,
          })
        : '';
      this.failRecovery(
        pending,
        container,
        `Only container ${pending.oldName} (${activeContainerId}) was found and ${verdict.reason}; it was left in place, check it by hand${sharerNote}`,
        'startup_reconcile_replacement_rejected',
      );
      return;
    }

    const dependentFailures = await this.recreateRecoveredDependents(
      dockerApi,
      pending,
      container,
      logContainer,
    );
    if (
      !this.recordRecoveredReplacement(pending, container, 'recovered-active', dependentFailures)
    ) {
      return;
    }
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
    return this.executeUpdate(context, container, logContainer, { runtimeContext, postPullHook });
  }

  /** Take the normal native update lock before revalidating a confirmed local build. */
  async executeBuiltImage(
    dockerApi: DockerApiLike,
    container: Container,
    logContainer: ContainerUpdateLogger,
    request: BuiltImageUpdateRequest,
    runtimeContext?: unknown,
  ): Promise<boolean> {
    const recreate = async () => {
      const { buildId, hostId, tag, imageId } = request.plan;
      const selected = request.plan.targets.find(({ id }) => id === container.id);
      if (!selected || selected.name !== container.name || container.agent) {
        throw new Error('The selected container does not match the confirmed build recreation');
      }
      if (!this.getTriggerId().startsWith('docker.')) {
        throw new Error('Build recreation requires a native Docker action');
      }
      if (requiresRegistryDigest(container)) {
        throw new Error(REGISTRY_DIGEST_REQUIRED_MESSAGE);
      }
      await request.recheck();
      const validate = async () => {
        const fresh = await request.validate(buildId, [container.id], dockerApi);
        if (!isConfirmedRecreation(fresh, { buildId, hostId, tag, imageId }, selected)) {
          throw new Error('The build result or selected container changed after confirmation');
        }
      };
      await validate();
      const currentContainer = dockerApi.getContainer(container.id);
      const currentContainerSpec = (await readWithDeadline(
        currentContainer.inspect(),
        `Inspect of ${container.name}`,
      )) as ContainerSpecLike;
      if (
        currentContainerSpec.Id !== container.id ||
        currentContainerSpec.Name !== `/${container.name}` ||
        !currentContainerSpec.State.Running ||
        currentContainerSpec.Image !== selected.previousImageId
      ) {
        throw new Error('The selected container changed after confirmation');
      }
      const labels = currentContainerSpec.Config?.Labels as Record<string, string> | undefined;
      if (
        labels?.['com.docker.compose.project'] ||
        labels?.['com.docker.compose.service'] ||
        labels?.['com.docker.swarm.service.name'] ||
        currentContainerSpec.HostConfig?.AutoRemove
      ) {
        throw new Error(
          'Build recreation is unavailable for Compose, Swarm or auto-remove containers',
        );
      }
      // Asked before the hook, prune and backup, so a refusal costs nothing, and again
      // right before the stop.
      await assertNoSharedNamespaceDependents(dockerApi, currentContainerSpec);
      const builtImage: BuiltImageExecution = {
        tag,
        imageId,
        validate: async () => {
          await assertNoSharedNamespaceDependents(dockerApi, currentContainerSpec);
          await validate();
          // Policy can have been saved during the preflight, the scan or the hooks.
          await request.recheck();
        },
      };
      const updated = await this.executeUpdate(
        { dockerApi, auth: undefined, newImage: tag, currentContainer, currentContainerSpec },
        container as unknown as ContainerForUpdate,
        logContainer,
        {
          runtimeContext,
          postPullHook: (operationId) => request.verifyAndPrepare(operationId, imageId),
          builtImage,
        },
      );
      if (updated) {
        cancelRollbackMonitor(container);
        await request.afterReplace(builtImage.replacementId!);
      }
      return updated;
    };
    return withContainerUpdateLocks([buildContainerLockKey(container)], recreate, {
      dockerHostKeys: [dockerHostKey(container.watcher, container.agent)],
    });
  }

  private async executeUpdate(
    context: ContainerUpdateContext,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
    options: UpdateExecutionOptions = {},
  ) {
    const preparedExecution = await this.prepareContainerUpdateExecution(
      context,
      container,
      logContainer,
      options,
    );
    if (!preparedExecution) {
      return false;
    }

    const attemptState: ContainerUpdateAttemptState = {
      newContainer: undefined,
      oldContainerStopped: false,
      oldContainerStopAttempted: false,
      failureReason: 'update_runtime_failed',
    };
    const { builtImage } = options;

    try {
      attemptState.newContainer = await this.createAndStartReplacementContainer(
        preparedExecution,
        logContainer,
        attemptState,
      );
    } catch (e: unknown) {
      return this.rollbackFailedContainerUpdate(
        e,
        preparedExecution,
        attemptState,
        container,
        logContainer,
      );
    }
    await this.cleanupRenamedContainer(preparedExecution, logContainer);
    if (preparedExecution.wasRunning && !builtImage) {
      const failures = await this.recreateSharedNamespaceDependentsBestEffort(
        preparedExecution.dockerApi,
        preparedExecution.currentContainerSpec.Id,
        preparedExecution.oldName,
        logContainer,
        { container, record: preparedExecution.sharerRecord },
      );
      if (failures) {
        this.recordDependentFailures(preparedExecution.operationId, failures);
      }
    }
    this.markOperationSucceeded(preparedExecution.operationId);
    if (!builtImage) {
      this.persistRollbackState?.(container, 'succeeded');
    }
    return true;
  }

  resolveOrCreateOperation(
    requestedOperationId: string | undefined,
    operationFields: ContainerUpdateOperationStartFields,
  ): ContainerUpdateOperation | undefined {
    if (!requestedOperationId) {
      return updateOperationStore.insertOperation(operationFields);
    }

    const existingOperation = updateOperationStore.getOperationById(requestedOperationId);
    if (
      process.argv.includes('--agent') &&
      existingOperation?.containerId &&
      existingOperation.containerId !== operationFields.containerId
    ) {
      throw new Error('Update operation id already exists');
    }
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

    // The row keeps its place in its batch. A batch already announced is not announced again.
    return updateOperationStore.reopenTerminalOperation(requestedOperationId, {
      ...operationFields,
      batchId: existingOperation.batchId,
      queuePosition: existingOperation.queuePosition,
      queueTotal: existingOperation.queueTotal,
    })!;
  }

  assertNoPendingAgentUpdate(container: ContainerForUpdate): void {
    if (
      process.argv.includes('--agent') &&
      (updateOperationStore.getInProgressOperationByContainerId(container.id) ||
        updateOperationStore.getInProgressOperationByContainerIdentity(container.identityKey))
    ) {
      throw new Error('Container update already in progress');
    }
  }

  private async prepareContainerUpdateExecution(
    context: ContainerUpdateContext,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
    options: UpdateExecutionOptions,
  ): Promise<PreparedContainerUpdateExecution | undefined> {
    const { dockerApi, auth, newImage } = context;
    const { runtimeContext, postPullHook, builtImage } = options;
    let { currentContainer, currentContainerSpec } = context;
    const configuration = this.getConfiguration();
    const requestedOperationId = getRequestedOperationId(container, runtimeContext);

    this.assertNoPendingAgentUpdate(container);
    const recovery = await this.reconcileInProgressContainerUpdateOperation(
      dockerApi,
      container,
      logContainer,
    );
    if (recovery === 'deferred' || (builtImage && recovery === 'restored')) {
      throw new Error(
        `An earlier update of ${container.name} could not be checked, so no new update was started; try again once the Docker API responds`,
      );
    }

    const oldName = currentContainerSpec.Name.replace(/^\//, '');
    if (recovery === 'restored') {
      // Recovery removed the container this update was built from. Hold the
      // restored one by id: the replacement is about to take its name.
      currentContainerSpec = (await inspectWithDeadline(
        dockerApi.getContainer(oldName) as unknown as DockerContainerHandle,
      )) as ContainerSpecLike;
      currentContainer = dockerApi.getContainer(currentContainerSpec.Id);
    }
    const tempName = `${oldName}-old-${Date.now()}`;
    const wasRunning = currentContainerSpec.State.Running;
    const rollbackConfig = this.getRollbackConfig(container);
    const shouldHealthGate = wasRunning && this.hasHealthcheckConfigured(currentContainerSpec);
    // The replacement can turn the gate on, so the timeout is needed either way.
    const healthGateTimeoutMs = getHealthGateTimeoutMs(rollbackConfig);

    // The row was queued with the build marker, which this container copy does not carry.
    const buildRecreate =
      builtImage && requestedOperationId
        ? updateOperationStore.getOperationById(requestedOperationId)?.container?.buildRecreate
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
      ...(builtImage
        ? {
            fromVersion: shortImageId(currentContainerSpec.Image!),
            toVersion: shortImageId(builtImage.imageId),
            targetImage: builtImage.imageId,
          }
        : buildContainerUpdateVersionFields(container, newImage)),
      status: 'in-progress' as const,
      phase: builtImage ? 'prepare' : 'pulling',
      container: {
        ...container,
        ...(buildRecreate ? { buildRecreate } : {}),
      } as unknown as import('../../../model/container.js').Container,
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
      if (!builtImage) {
        await this.pullImage(dockerApi, auth, newImage, logContainer, container);
      }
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
    let imageIdentity = builtImage?.imageId;
    let skipSecurityGate = false;
    if (!builtImage && this.bindPulledImageIdentity) {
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

    let cloneRuntimeConfigOptions: unknown;
    let inlineConfigs: InlineConfigSnapshot | undefined;
    let sharerRecord: SharerRecord | undefined;
    try {
      cloneRuntimeConfigOptions = await this.getCloneRuntimeConfigOptions(
        dockerApi,
        currentContainerSpec,
        pinnedImage,
        logContainer,
      );
      // Before the rename, so a refusal is a plain failure that holds no version back.
      assertVisibleCreateConfig(
        this.cloneContainer(currentContainerSpec, pinnedImage, cloneRuntimeConfigOptions),
        oldName,
      );
      await builtImage?.validate();

      // Compose writes inline `configs:` files into the container's writable
      // layer, so a rebuilt container has none of them. They are read out of the
      // old one before it is renamed, so a stalled read can fail the update and
      // keep it. Where the compose files live is up to the remote side for an
      // agent's workload, which this host does not read.
      inlineConfigs = container.agent
        ? undefined
        : await captureInlineConfigsFromLabels({
            oldContainer: currentContainer,
            labels: currentContainerSpec.Config?.Labels as Record<string, string> | undefined,
            imageLabels: context.currentImageLabels,
            dockerApi: dockerApi as unknown as DockerApiBindMountInspector,
            log: logContainer,
          });

      // Read while the old container is untouched. A build recreation refuses sharers.
      if (!builtImage) {
        sharerRecord = await recordSharedNamespaceSharers(
          dockerApi,
          currentContainerSpec,
          logContainer,
        );
      }

      // Last, because the reads above can outlast the operation. It may have been
      // cancelled, or expired and closed, which makes this write throw.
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
      const checkpoint = updateOperationStore.updateOperation(operation.id, { phase: 'prepare' });
      if (process.argv.includes('--agent') && !checkpoint) {
        throw new Error(`Could not record the update before renaming ${oldName}`);
      }

      await this.renameForReplacement(
        { currentContainer, oldName, tempName, operationId: operation.id, sharerRecord },
        logContainer,
      );
    } catch (tailError: unknown) {
      // A rename that could not be settled is closed by the reconciliation it scheduled.
      if (updateOperationStore.getOperationById(operation.id)?.phase === 'rollback-deferred') {
        throw tailError;
      }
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
      builtImage,
      inlineConfigs,
      sharerRecord,
    };
  }

  throwIfCancelled(operationId: string | undefined) {
    if (updateOperationStore.isOperationCancelRequested(operationId)) {
      throw new OperationCancelledError(operationId!);
    }
  }

  private recordPhase(
    operationId: string | undefined,
    patch: Parameters<typeof updateOperationStore.updateOperation>[1],
  ) {
    if (operationId) {
      return updateOperationStore.updateOperation(operationId, patch);
    }
  }

  async renameForReplacement(
    {
      currentContainer,
      oldName,
      tempName,
      operationId,
      sharerRecord,
    }: Pick<ContainerReplacement, 'currentContainer' | 'oldName' | 'tempName' | 'operationId'> & {
      sharerRecord?: SharerRecord;
    },
    logContainer: ContainerUpdateLogger,
  ) {
    logContainer.info(`Rename container ${oldName} to ${tempName}`);
    try {
      await currentContainer.rename({ name: tempName });
      this.recordPhase(operationId, { phase: 'renamed' });
    } catch (error: unknown) {
      await this.revertUnconfirmedRename(
        { currentContainer, oldName, tempName, operationId, sharerRecord },
        logContainer,
        error,
      );
      throw error;
    }
  }

  /** A rename can go through with its answer lost, so look, and put the name back. */
  private async revertUnconfirmedRename(
    {
      currentContainer,
      oldName,
      tempName,
      operationId,
      sharerRecord,
    }: Pick<ContainerReplacement, 'currentContainer' | 'oldName' | 'tempName' | 'operationId'> & {
      sharerRecord?: SharerRecord;
    },
    logContainer: ContainerUpdateLogger,
    error: unknown,
  ) {
    // A refusal means nothing moved, unless the container says otherwise.
    let renamed = !isDaemonRefusal(error);
    try {
      const { Name } = await inspectWithDeadline(currentContainer);
      renamed = String(Name).replace(/^\//, '') === tempName;
      if (renamed) {
        await currentContainer.rename({ name: oldName });
        logContainer.warn(
          `Container ${oldName} was renamed although the rename failed; gave it its name back`,
        );
      }
    } catch (revertError: unknown) {
      if (!renamed || this.isContainerNotFoundError(revertError)) {
        return;
      }
      logContainer.warn(
        `Unable to give container ${oldName} its name back (${getErrorMessage(revertError)})`,
      );
      const deferred = this.deferRollbackReconciliation(
        { operationId, oldName, sharerRecord },
        {
          oldContainerStopped: false,
          rollbackReason: 'rename_failed',
          lastError: getErrorMessage(error),
        },
      );
      if (!deferred) {
        // Changed in place, so callers still classify the original error.
        Object.assign(error as Error, {
          message: `${getErrorMessage(error)}; container ${oldName} may still be named ${tempName}, rename it back to ${oldName}`,
        });
      }
    }
  }

  /** A stop nobody answered may still be shutting the old container down. */
  isStopUnanswered(wasRunning: boolean, progress: ReplacementProgress, error: unknown): boolean {
    return (
      wasRunning &&
      progress.oldContainerStopAttempted &&
      !progress.oldContainerStopped &&
      isOutcomeUnknown(error)
    );
  }

  /** How long to leave a restored container, with no later check to catch a late stop. */
  getUnansweredStopWaitMs(spec: ContainerSpecLike): number {
    return ROLLBACK_SETTLE_MS + Math.min(getStopGraceMs(spec), MAX_STOP_GRACE_WAIT_MS);
  }

  /**
   * Leave the operation to a later reconciliation when Docker has not settled how the rollback
   * went: seeing the old container run now does not answer for a stop still on its way.
   */
  deferUnsettledRollback(
    replacement: ContainerReplacement & {
      sharerRecord?: SharerRecord;
      newImage?: string;
      afterStart?: () => Promise<void>;
    },
    progress: ReplacementProgress,
    restored: RestoreResult,
    error: unknown,
    rollbackReason: string,
  ): boolean {
    const stopUnanswered = this.isStopUnanswered(replacement.wasRunning, progress, error);
    if (
      !stopUnanswered &&
      restored !== 'unknown' &&
      !(restored === 'failed' && isConnectionError(error))
    ) {
      return false;
    }
    return this.deferRollbackReconciliation(
      replacement,
      {
        oldContainerStopped: progress.oldContainerStopped,
        rollbackReason,
        lastError: getErrorMessage(error),
      },
      stopUnanswered ? getStopGraceMs(replacement.currentContainerSpec) : 0,
    );
  }

  /** False when there is no open operation, or nothing to reconcile it with. */
  private deferRollbackReconciliation(
    {
      operationId,
      oldName,
      sharerRecord,
      newImage,
      afterStart,
    }: {
      operationId?: string;
      oldName: string;
      sharerRecord?: SharerRecord;
      newImage?: string;
      afterStart?: () => Promise<void>;
    },
    patch: { oldContainerStopped: boolean; rollbackReason?: string; lastError: string },
    extraDelayMs = 0,
  ): boolean {
    if (!operationId || !this.scheduleDeferredReconciliation) {
      return false;
    }
    try {
      updateOperationStore.updateOperation(operationId, {
        status: 'in-progress',
        phase: 'rollback-deferred',
        ...patch,
      });
    } catch {
      // The active-TTL sweep may have closed the row.
      return false;
    }
    if (sharerRecord) {
      this.deferredSharerRecords.set(operationId, sharerRecord);
    }
    if (newImage) {
      this.deferredPulledImages.set(operationId, newImage);
    }
    if (afterStart) {
      this.deferredPostStartHooks.set(operationId, afterStart);
    }
    this.stopGraceWaited.add(operationId);
    this.scheduleDeferredReconciliation(
      oldName,
      operationId,
      DEFERRED_RECONCILIATION_DELAY_MS + extraDelayMs,
    );
    return true;
  }

  /** Recorded once the replacement is complete, so recovery may start it. */
  async recordReplacementCreated(
    { operationId, oldName }: Pick<ContainerReplacement, 'operationId' | 'oldName'>,
    newContainer: Pick<DockerContainerHandle, 'inspect'>,
    logContainer: ContainerUpdateLogger,
    onConfig?: (config: unknown) => void,
  ) {
    if (operationId || onConfig) {
      const newContainerId = await this.getContainerIdBestEffort(
        newContainer,
        oldName,
        logContainer,
        onConfig,
      );
      this.recordPhase(operationId, { phase: 'new-created', newContainerId });
    }
  }

  async stopReplacedContainer(
    replacement: ContainerReplacement,
    progress: ReplacementProgress,
    logContainer: ContainerUpdateLogger,
  ) {
    progress.oldContainerStopAttempted = true;
    await this.stopContainer(
      replacement.currentContainer,
      replacement.tempName,
      replacement.currentContainerSpec.Id,
      logContainer,
      replacement.currentContainerSpec,
    );
    progress.oldContainerStopped = true;
    this.recordPhase(replacement.operationId, {
      phase: 'old-stopped',
      oldContainerStopped: true,
    });
  }

  async startReplacement(
    { operationId, oldName }: Pick<ContainerReplacement, 'operationId' | 'oldName'>,
    newContainer: DockerContainerHandle,
    logContainer: ContainerUpdateLogger,
  ) {
    await this.startContainer(newContainer, oldName, logContainer);
    this.recordPhase(operationId, { phase: 'new-started' });
  }

  async executeNativeRollback(
    replacement: NativeRollbackReplacement,
    logContainer: ContainerUpdateLogger,
  ) {
    const attempt: NativeRollbackAttempt = {
      oldContainerStopped: false,
      oldContainerStopAttempted: false,
    };
    await this.renameForReplacement(replacement, logContainer);
    try {
      const created = await this.createNativeRollbackReplacement(
        replacement,
        attempt,
        logContainer,
      );
      await this.commitNativeRollbackReplacement(replacement, attempt, created, logContainer);
    } catch (error: unknown) {
      await this.restoreInterruptedNativeRollback(replacement, attempt, error, logContainer);
    }
    await this.cleanupRenamedContainer(replacement, logContainer);
  }

  private async createNativeRollbackReplacement(
    replacement: NativeRollbackReplacement,
    attempt: NativeRollbackAttempt,
    logContainer: ContainerUpdateLogger,
  ): Promise<DockerContainerHandle> {
    const { dockerApi, oldName, operationId, rollbackRecovery, wasRunning } = replacement;
    let recovery = rollbackRecovery;
    const create = async () => {
      // Each create, including a retry, owns just one candidate. Save its marker
      // before Docker can create it, even if Drydock never sees the response.
      const recreateId = randomUUID();
      recovery = { ...recovery, recreateId };
      if (!this.recordPhase(operationId, { rollbackRecovery: recovery })) {
        throw new Error(`Cannot record the rollback create for ${oldName}`);
      }
      const createSpec = {
        ...replacement.createSpec,
        Labels: { ...replacement.createSpec.Labels, [ddRuntimeRecreateId]: recreateId },
      };
      try {
        attempt.candidate = await this.createContainer(
          dockerApi,
          createSpec,
          oldName,
          logContainer,
        );
        return attempt.candidate;
      } catch (error: unknown) {
        attempt.candidate = getCreatedContainerCandidate<DockerContainerHandle>(error);
        throw error;
      }
    };

    try {
      return await create();
    } catch (error: unknown) {
      if (
        !wasRunning ||
        !isDaemonRefusal(error) ||
        !/address already in use|ip address .+already (?:in use|allocated)|endpoint with name .+already exists/i.test(
          getErrorMessage(error),
        )
      ) {
        throw error;
      }
      if (attempt.candidate) {
        await this.removeRecoveredReplacement(attempt.candidate, {}, oldName, logContainer);
        attempt.candidate = undefined;
      }
      // A retry can stop the original while the operation is still in the renamed phase.
      recovery = { ...recovery, stopBeforeCreateRetry: true };
      if (!this.recordPhase(operationId, { rollbackRecovery: recovery })) {
        throw new Error(`Cannot record the rollback stop for ${oldName}`);
      }
      await this.stopReplacedContainer(replacement, attempt, logContainer);
      return create();
    }
  }

  private async commitNativeRollbackReplacement(
    replacement: NativeRollbackReplacement,
    attempt: NativeRollbackAttempt,
    created: DockerContainerHandle,
    logContainer: ContainerUpdateLogger,
  ): Promise<void> {
    const { dockerApi, oldName, operationId, rollbackRecovery, targetImage, wasRunning } =
      replacement;
    const inspection = await inspectWithDeadline(created);
    if (!inspection.Id || inspection.Image !== targetImage) {
      throw new Error(`${oldName} was not shown to be on rollback image ${targetImage}`);
    }
    const handle = dockerApi.getContainer(inspection.Id);
    attempt.candidate = handle;
    this.recordPhase(operationId, { phase: 'new-created', newContainerId: inspection.Id });
    await restoreInlineConfigs({
      newContainer: handle,
      snapshot: replacement.inlineConfigs,
      log: logContainer,
    });

    if (wasRunning && !attempt.oldContainerStopped) {
      await this.stopReplacedContainer(replacement, attempt, logContainer);
    }
    if (rollbackRecovery.shouldRun) {
      await this.startReplacement(replacement, handle, logContainer);
      const started = await inspectWithDeadline(handle);
      if (started.State?.Running !== true) {
        throw new Error(`restored container ${oldName} is not running after the rollback`);
      }
      await verifyReplacementStillRunning({
        container: handle,
        containerName: oldName,
        graceMs: this.postStartLivenessGraceMs,
        logger: logContainer,
      });
    }
    const committed = this.recordPhase(operationId, { phase: NATIVE_ROLLBACK_COMMITTED });
    if (!committed) {
      throw new Error(`Cannot commit rollback of ${oldName}: the recovery record is missing`);
    }
  }

  private async restoreInterruptedNativeRollback(
    replacement: NativeRollbackReplacement,
    attempt: NativeRollbackAttempt,
    error: unknown,
    logContainer: ContainerUpdateLogger,
  ): Promise<never> {
    const { dockerApi, oldName, operationId, wasRunning } = replacement;
    this.recordRollbackStarted(operationId, getErrorMessage(error));
    const candidateHandle = attempt.candidate;
    await this.cleanupNewContainerBestEffort(
      candidateHandle?.id ? dockerApi.getContainer(candidateHandle.id) : candidateHandle,
      oldName,
      logContainer,
    );
    const restored = await this.restoreOriginalContainerState(
      replacement,
      attempt.oldContainerStopAttempted,
      logContainer,
      this.isStopUnanswered(wasRunning, attempt, error)
        ? { stopWaitMs: getStopGraceMs(replacement.currentContainerSpec) }
        : undefined,
    );
    if (restored === 'unknown') {
      this.deferRollbackReconciliation(replacement, {
        oldContainerStopped: attempt.oldContainerStopped,
        lastError: getErrorMessage(error),
      });
      throw new NativeRollbackRecoveryDeferredError(oldName, error);
    }
    const outcome =
      restored === 'restored'
        ? `the previous container ${oldName} was restored`
        : `the previous container ${oldName} could not be restored; check ${replacement.tempName}`;
    const sharerFailures =
      restored === 'restored' && wasRunning && attempt.oldContainerStopAttempted
        ? await this.restartSharedNamespaceSharersBestEffort(
            dockerApi,
            replacement.currentContainerSpec.Id,
            oldName,
            logContainer,
            { container: replacement.container, record: replacement.sharerRecord },
          )
        : undefined;
    const message = [getErrorMessage(error), outcome, sharerFailures].filter(Boolean).join('; ');
    if (restored === 'restored') {
      throw new NativeRollbackOriginalRestoredError(message, outcome, error);
    }
    throw new Error(message, { cause: error });
  }

  /** Written before anything is undone, so recovery finishes the undoing. */
  recordRollbackStarted(operationId: string | undefined, lastError: string) {
    try {
      this.recordPhase(operationId, { phase: 'rollback-started', lastError });
    } catch {
      // The active-TTL sweep may have closed the row; the restore still matters.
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

    const { builtImage } = preparedExecution;
    if (builtImage) {
      const config = containerToCreateInspect as { Labels?: Record<string, string> };
      config.Labels = {
        ...config.Labels,
        [BUILT_IMAGE_REFERENCE_LABEL]: `${preparedExecution.newImage} ${builtImage.tag}`,
      };
    }
    const newContainer = await this.createContainer(
      preparedExecution.dockerApi,
      containerToCreateInspect,
      preparedExecution.oldName,
      logContainer,
    );
    attemptState.newContainer = newContainer;

    if (builtImage) {
      const builtContainer = await readWithDeadline(
        newContainer.inspect(),
        'Inspect of built replacement',
      );
      if (!builtContainer.Id || builtContainer.Image !== preparedExecution.newImage) {
        throw new Error('The replacement does not use the recorded build image');
      }
      if (!builtContainer.Config) {
        throw new Error('The replacement container configuration could not be read');
      }
      builtImage.replacementId = builtContainer.Id;
      this.decideHealthGate(preparedExecution, builtContainer.Config);
    }

    // Between create and start, while the old container still exists.
    await restoreInlineConfigs({
      newContainer,
      snapshot: preparedExecution.inlineConfigs,
      log: logContainer,
    });

    const newContainerId =
      builtImage?.replacementId ??
      (await this.getContainerIdBestEffort(
        newContainer,
        preparedExecution.oldName,
        logContainer,
        (config) => this.decideHealthGate(preparedExecution, config),
      ));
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

  /** A new image can add or drop a healthcheck. Unread, the old container's answer stands. */
  decideHealthGate(
    state: Pick<PreparedContainerUpdateExecution, 'wasRunning' | 'shouldHealthGate'>,
    replacementConfig: unknown,
  ) {
    if (replacementConfig) {
      state.shouldHealthGate =
        state.wasRunning &&
        this.hasHealthcheckConfigured({ Config: replacementConfig } as ContainerSpecLike);
    }
  }

  private async getContainerIdBestEffort(
    container: Pick<DockerContainerHandle, 'inspect'>,
    containerName: string,
    logContainer: ContainerUpdateLogger,
    onConfig?: (config: unknown) => void,
  ) {
    try {
      const inspection = await retryStalledRead(() => container.inspect(), 'inspect');
      onConfig?.(inspection?.Config);
      return inspection?.Id;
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
    await this.stopReplacedContainer(preparedExecution, attemptState, logContainer);

    attemptState.failureReason = 'start_new_failed';
    await this.startReplacement(preparedExecution, newContainer, logContainer);

    let started: ContainerInspection | undefined;
    await verifyReplacementStillRunning({
      container: {
        inspect: async () => {
          started = await newContainer.inspect();
          return started;
        },
      },
      containerName: preparedExecution.oldName,
      graceMs: this.postStartLivenessGraceMs,
      logger: logContainer,
    });
    // Decides it if the replacement couldn't be read when it was created.
    this.decideHealthGate(preparedExecution, started?.Config);

    if (!preparedExecution.shouldHealthGate) {
      return;
    }

    attemptState.failureReason = HEALTH_GATE_ROLLBACK_REASON;
    await this.runHealthGate(
      preparedExecution,
      newContainer,
      logContainer,
      preparedExecution.healthGateTimeoutMs,
    );
  }

  async runHealthGate(
    { operationId, oldName }: Pick<ContainerReplacement, 'operationId' | 'oldName'>,
    newContainer: DockerContainerHandle,
    logContainer: ContainerUpdateLogger,
    timeoutMs: number,
    postStartFailure?: string,
  ) {
    const markWaiting = (id: string) => this.recordPhase(id, { phase: 'health-gate' });
    // While waiting or after the gate passes, startup won't run the hooks again.
    this.recordPhase(operationId, {
      phase: 'health-gate',
      ...(postStartFailure === undefined
        ? {}
        : { lastError: COMPOSE_POST_START_FAILURE_PREFIX + postStartFailure }),
    });
    const cancelHeartbeat = operationId && startHealthGateHeartbeat(operationId, markWaiting);
    try {
      await this.waitForContainerHealthy(newContainer, oldName, logContainer, timeoutMs);
    } finally {
      if (cancelHeartbeat) {
        cancelHeartbeat();
      }
    }
    this.recordPhase(operationId, { phase: 'health-gate-passed' });
  }

  async cleanupRenamedContainer(
    preparedExecution: ContainerReplacement,
    logContainer: ContainerUpdateLogger,
    bounded = true,
  ) {
    const { currentContainer, currentContainerSpec, tempName } = preparedExecution;
    try {
      const removal =
        currentContainerSpec.HostConfig?.AutoRemove === true && preparedExecution.wasRunning
          ? this.waitContainerRemoved(
              currentContainer,
              tempName,
              currentContainerSpec.Id,
              logContainer,
            )
          : this.removeContainer(currentContainer, tempName, currentContainerSpec.Id, logContainer);
      if (bounded) {
        await readWithDeadline(removal, `Removal of ${tempName}`, DOCKER_CLEANUP_TIMEOUT_MS);
      } else {
        await removal;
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
      this.recordOldCleanupFailure(
        preparedExecution.operationId,
        tempName,
        cleanupErrorMessage,
        logContainer,
      );
    }
  }

  private recordOldCleanupFailure(
    operationId: string | undefined,
    tempName: string,
    message: string,
    logContainer: ContainerUpdateLogger,
  ) {
    try {
      this.recordPhase(operationId, { lastError: `cleanup_old_failed: ${message}` });
    } catch {
      // The operation's TTL sweep can close the row while cleanup is waiting.
      logContainer.warn(
        `Unable to record the failed cleanup of ${tempName} on operation ${operationId}`,
      );
    }
  }

  private recordDependentFailures(operationId: string, failures: string) {
    try {
      const previous = updateOperationStore.getOperationById(operationId)?.lastError;
      updateOperationStore.updateOperation(operationId, {
        lastError: previous ? `${previous}; ${failures}` : failures,
      });
    } catch {
      // Only a record of what happened; the active-TTL sweep may have closed the row.
    }
  }

  /** Returns what to record on the operation when a dependent did not follow. */
  private async recreateSharedNamespaceDependentsBestEffort(
    dockerApi: DockerApiLike,
    previousContainerId: string,
    containerName: string,
    logContainer: ContainerUpdateLogger,
    followUp: SharerFollowUp<ContainerForUpdate>,
  ): Promise<string | undefined> {
    if (!this.recreateSharedNamespaceDependents) {
      return undefined;
    }
    try {
      const failures = await this.recreateSharedNamespaceDependents(
        dockerApi,
        previousContainerId,
        containerName,
        logContainer,
        followUp,
      );
      return failures && failures.length > 0
        ? `dependents_recreate_failed: ${failures.join('; ')}`
        : undefined;
    } catch (error: unknown) {
      // The replacement is already running and verified; a dependent that could
      // not be recreated must not send a finished update into rollback.
      logContainer.warn(
        `Unable to recreate containers sharing the namespace of ${containerName} (${getErrorMessage(error)})`,
      );
      return undefined;
    }
  }

  /** Returns what to record on the operation when a sharer did not come back. */
  async restartSharedNamespaceSharersBestEffort(
    dockerApi: DockerApiLike,
    ownerId: string,
    containerName: string,
    logContainer: ContainerUpdateLogger,
    followUp: SharerFollowUp<ContainerForUpdate>,
  ): Promise<string | undefined> {
    try {
      const failures = await this.restartSharedNamespaceSharers?.(
        dockerApi,
        ownerId,
        containerName,
        logContainer,
        followUp,
      );
      return failures && failures.length > 0
        ? `dependents_restart_failed: ${failures.join('; ')}`
        : undefined;
    } catch (error: unknown) {
      // The restore is done either way; its outcome must not change here.
      logContainer.warn(
        `Unable to restart containers sharing the namespace of ${containerName} (${getErrorMessage(error)})`,
      );
      return undefined;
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

    const { restored, rebuilt } = await this.restoreOrRebuildOldContainer(
      preparedExecution,
      attemptState,
      error,
      container,
      logContainer,
    );

    // A rebuild has no old container left for a later check to look for.
    const shouldDeferReconciliation =
      !rebuilt &&
      this.deferUnsettledRollback(
        preparedExecution,
        attemptState,
        restored,
        error,
        attemptState.failureReason,
      );
    const rollbackSucceeded = !shouldDeferReconciliation && restored === 'restored';
    // A rebuild has already pointed what shares the container at its new id.
    const sameContainerRestored = rollbackSucceeded && !rebuilt;

    // The old container keeps its id but has new namespaces once it was stopped.
    let sharerFailures = rebuilt?.dependentFailures?.length
      ? `dependents_recreate_failed: ${rebuilt.dependentFailures.join('; ')}`
      : undefined;
    if (
      sameContainerRestored &&
      !preparedExecution.builtImage &&
      preparedExecution.wasRunning &&
      attemptState.oldContainerStopAttempted
    ) {
      sharerFailures = await this.restartSharedNamespaceSharersBestEffort(
        preparedExecution.dockerApi,
        preparedExecution.currentContainerSpec.Id,
        preparedExecution.oldName,
        logContainer,
        { container, record: preparedExecution.sharerRecord },
      );
    }

    if (rollbackSucceeded) {
      updateOperationStore.markOperationTerminal(preparedExecution.operationId, {
        status: 'rolled-back',
        phase: 'rolled-back',
        oldContainerStopped: attemptState.oldContainerStopped,
        rollbackReason: attemptState.failureReason,
        lastError: [getErrorMessage(error), sharerFailures].filter(Boolean).join('; '),
      });
      // A cancelled update says nothing against its version, however far it had got.
      if (
        !preparedExecution.builtImage &&
        attemptState.failureReason !== 'cancelled' &&
        !updateOperationStore.isOperationCancelRequested(preparedExecution.operationId)
      ) {
        this.persistRollbackState?.(container, 'rolled-back', {
          reason: attemptState.failureReason,
          lastError: getErrorMessage(error),
          attempted: container,
          pulledImage: preparedExecution.newImage,
        });
      }
    } else if (!shouldDeferReconciliation) {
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
          ? `Rollback deferred after ${attemptState.failureReason}: Docker API unavailable, scheduled a reconciliation`
          : `Rollback failed after ${attemptState.failureReason}: ${getErrorMessage(error)}`,
      // Attempted, then restored. A build has no registry candidate to name.
      ...(preparedExecution.builtImage
        ? {
            fromVersion: shortImageId(preparedExecution.builtImage.imageId),
            toVersion: shortImageId(preparedExecution.currentContainerSpec.Image!),
          }
        : {
            fromVersion: container.updateKind.remoteValue ?? container.image.tag.value,
            toVersion: container.updateKind.localValue ?? container.image.tag.value,
          }),
      // The health gate is the only update-time failure a health check causes,
      // so it is the only one announced as a health rollback.
      ...(attemptState.failureReason === HEALTH_GATE_ROLLBACK_REASON
        ? { notify: healthGateRollbackNotice(error, rollbackSucceeded, shouldDeferReconciliation) }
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

  /**
   * Whether Docker has removed a container, waiting out a removal in progress. One that
   * cannot be read is not gone.
   */
  async isContainerRemoved(
    {
      handle,
      name,
      id,
      stopMayHaveLanded = false,
    }: { handle: unknown; name: string; id: string; stopMayHaveLanded?: boolean },
    logContainer: ContainerUpdateLogger,
  ): Promise<boolean> {
    const container = handle as DockerContainerHandle;
    const waitForRemoval = () => this.waitContainerRemoved(container, name, id, logContainer);
    if (stopMayHaveLanded) {
      // A wait that answers has seen it go. One that does not says nothing either way.
      try {
        await waitForRemoval();
        return true;
      } catch {
        // Ask for the container itself.
      }
    }
    try {
      const { State } = await inspectWithDeadline(container);
      if (State?.Status !== 'removing') {
        return false;
      }
      await waitForRemoval();
      return true;
    } catch (error: unknown) {
      return getErrorStatusCode(error) === 404;
    }
  }

  /**
   * Put the old container back. Docker deletes an AutoRemove container when it stops, so
   * that one is created again from the spec read before the update.
   */
  private async restoreOrRebuildOldContainer(
    preparedExecution: PreparedContainerUpdateExecution,
    attemptState: ContainerUpdateAttemptState,
    error: unknown,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
  ): Promise<OldContainerRestore> {
    const { currentContainer, currentContainerSpec, tempName, wasRunning } = preparedExecution;
    const autoRemove =
      this.rebuildRemovedContainer !== undefined &&
      currentContainerSpec.HostConfig?.AutoRemove === true &&
      attemptState.oldContainerStopAttempted;
    const isRemoved = (stopMayHaveLanded: boolean) =>
      this.isContainerRemoved(
        {
          handle: currentContainer,
          name: tempName,
          id: currentContainerSpec.Id,
          stopMayHaveLanded,
        },
        logContainer,
      );
    const rebuild = () =>
      this.rebuildOldContainer(preparedExecution, attemptState, container, logContainer);
    const stopMayHaveLanded =
      attemptState.oldContainerStopped || this.isStopUnanswered(wasRunning, attemptState, error);
    if (autoRemove && (await isRemoved(stopMayHaveLanded))) {
      return rebuild();
    }
    const restored = await this.restoreOriginalContainerState(
      preparedExecution,
      attemptState.oldContainerStopAttempted,
      logContainer,
    );
    // It can also disappear while it is being restored.
    if (restored !== 'restored' && autoRemove && (await isRemoved(false))) {
      return rebuild();
    }
    return { restored };
  }

  private async rebuildOldContainer(
    preparedExecution: PreparedContainerUpdateExecution,
    { newContainer }: ContainerUpdateAttemptState,
    container: ContainerForUpdate,
    logContainer: ContainerUpdateLogger,
  ): Promise<OldContainerRestore> {
    const { dockerApi, currentContainerSpec, oldName, inlineConfigs, sharerRecord } =
      preparedExecution;
    // The replacement is AutoRemove too, and holds the name until Docker has finished.
    await this.isContainerRemoved(
      { handle: newContainer, name: oldName, id: oldName },
      logContainer,
    );
    try {
      const dependentFailures = await this.rebuildRemovedContainer!(
        dockerApi,
        currentContainerSpec,
        { ...container, name: oldName },
        logContainer,
        { inlineConfigs, sharerRecord },
      );
      return { restored: 'restored', rebuilt: { dependentFailures } };
    } catch (rebuildError: unknown) {
      logContainer.warn(
        `Failed to create the previous container ${oldName} again (${getErrorMessage(rebuildError)}). Manual intervention may be required.`,
      );
      await this.cleanupNewContainerBestEffort(
        getCreatedContainerCandidate<DockerContainerHandle>(rebuildError),
        oldName,
        logContainer,
      );
      return { restored: 'failed', rebuilt: {} };
    }
  }

  async restoreOriginalContainerState(
    preparedExecution: ContainerReplacement,
    oldContainerStopAttempted: boolean,
    logContainer: ContainerUpdateLogger,
    options: RestoreOptions = {},
  ): Promise<RestoreResult> {
    let result: RestoreResult = 'restored';
    let restoreName = preparedExecution.tempName;
    const noteFailure = (error: unknown) => {
      if (result !== 'unknown') {
        result = isOutcomeUnknown(error) ? 'unknown' : 'failed';
      }
    };

    try {
      await preparedExecution.currentContainer.rename({ name: preparedExecution.oldName });
      restoreName = preparedExecution.oldName;
    } catch (renameError: unknown) {
      noteFailure(renameError);
      logContainer.warn(
        `Rollback failed to restore container name from ${preparedExecution.tempName} to ${preparedExecution.oldName} (${getErrorMessage(renameError)})`,
      );
    }

    if (preparedExecution.wasRunning && oldContainerStopAttempted) {
      try {
        await this.ensureContainerRunning(
          preparedExecution.currentContainer,
          restoreName,
          () => this.startContainer(preparedExecution.currentContainer, restoreName, logContainer),
          logContainer,
          options,
        );
      } catch (restartError: unknown) {
        noteFailure(restartError);
        logContainer.warn(
          `Rollback failed to restart previous container ${restoreName} (${getErrorMessage(restartError)})`,
        );
      }
    }

    return result;
  }
}

export default ContainerUpdateExecutor;
