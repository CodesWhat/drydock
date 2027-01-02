import crypto from 'node:crypto';
import path from 'node:path';
import type { ContainerInfo, ImageInfo } from 'dockerode';
import { getAgent } from '../../../agent/manager.js';
import { containerStopArgs } from '../../../agent/portwing-request-timeout.js';
import { getSelfUpdateFinalizeSecretForOperation } from '../../../api/internal-self-update.js';
import {
  getSecurityConfiguration,
  getServerConfiguration,
  getStoreConfiguration,
} from '../../../configuration/index.js';
import { destroyPullStream, type PullStream, readPullStream } from '../../../docker/pull-stream.js';
import {
  type ContainerRollbackTrigger,
  emitContainerUpdateApplied,
  emitContainerUpdateFailed,
  emitSecurityAlert,
  emitSelfUpdateStarting,
} from '../../../event/index.js';
import { sanitizeLogParam } from '../../../log/sanitize.js';
import {
  type Container,
  type ContainerImage,
  deriveContainerIdentityKey,
  fullName,
  hasRegistryCopy,
  isLocalBuildContainer,
  LOCAL_BUILD_UPDATE_REFUSAL_MESSAGE,
} from '../../../model/container.js';
import { getAuditCounter } from '../../../prometheus/audit.js';
import { getRollbackCounter } from '../../../prometheus/rollback.js';
import { buildImageReference, cleanRegistryUrl } from '../../../registries/image-reference.js';
import {
  getPullAuthForReference,
  referenceTargetsRegistry,
  registryComponentServesImage,
} from '../../../registries/registry-binding.js';
import { getState } from '../../../registry/index.js';
import { resolveConfiguredPath } from '../../../runtime/paths.js';
import { isImmutableDigest } from '../../../security/digest.js';
import { exportDockerImage } from '../../../security/local-image-source.js';
import { getTrivyDatabaseStatus } from '../../../security/runtime.js';
import { offloadSbomDocuments } from '../../../security/sbom-migration.js';
import { createSbomStorage } from '../../../security/sbom-storage.js';
import {
  generateImageSbom,
  scanImageForVulnerabilities,
  scanImageWithDedup,
  verifyImageSignature,
} from '../../../security/scan.js';
import { getSchedulerScanIntervalMs } from '../../../security/scheduler.js';
import * as auditStore from '../../../store/audit.js';
import * as backupStore from '../../../store/backup.js';
import * as storeContainer from '../../../store/container.js';
import { cacheSecurityState } from '../../../store/container.js';
import { isMemoryStore, save as saveStore } from '../../../store/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { resolveActionConcurrency } from '../../../updates/action-concurrency.js';
import { acquireDockerHostUpdates, dockerHostKey } from '../../../updates/docker-host-activity.js';
import { classifyDuplicateOpTerminalStatus } from '../../../updates/duplicate-op-classification.js';
import { Semaphore } from '../../../updates/lock-primitives.js';
import {
  POST_START_LIVENESS_GRACE_MS,
  verifyContainerStillRunning,
} from '../../../updates/post-start-liveness.js';
import { buildContainerLockKey, withContainerUpdateLocks } from '../../../updates/update-locks.js';
import { createContainerBackupScope } from '../../../util/backup.js';
import { getErrorMessage, getErrorStatusCode } from '../../../util/error.js';
import parse from '../../../util/parse-image-name.js';
import { sleep } from '../../../util/sleep.js';
import { getDockerWatcherSourceKey } from '../../../watchers/providers/docker/container-init.js';
import { ddRuntimeRollbackImage } from '../../../watchers/providers/docker/label.js';
import { runHook } from '../../hooks/HookRunner.js';
import Trigger, { type TriggerConfiguration } from '../Trigger.js';
import { approvedDigestPullTarget, assertApprovedDigest } from './approved-digest-guard.js';
import ContainerRuntimeConfigManager, {
  type RuntimeConfigOptions,
} from './ContainerRuntimeConfigManager.js';
import ContainerUpdateExecutor, {
  type BuiltImageUpdateRequest,
} from './ContainerUpdateExecutor.js';
import { syncComposeFileTag } from './compose-file-sync.js';
import {
  captureInlineConfigsFromLabels,
  type InlineConfigSnapshot,
  mayHaveInlineConfigs,
  restoreInlineConfigs,
} from './compose-inline-configs.js';
import {
  attachCreatedContainerCandidate,
  cleanupCreatedContainerCandidate,
  getCreatedContainerCandidate,
} from './created-container-candidate.js';
import { assertDispatchedDigest } from './dispatched-digest.js';
import {
  DOCKER_CLEANUP_TIMEOUT_MS,
  HealthGateUnansweredError,
  isDockerReadTimeout,
  readWithDeadline,
} from './docker-read-deadline.js';
import { assertAdmittedDigest, isHeldToAdmittedDigest } from './fast-lane-guard.js';
import { startHealthMonitor } from './HealthMonitor.js';
import HookExecutor from './HookExecutor.js';
import ImagePreloader, {
  DEFAULT_PRELOAD_CONCURRENCY,
  DEFAULT_PRELOAD_MAX_CANDIDATES,
} from './ImagePreloader.js';
import {
  acquirePullSlot,
  DEFAULT_PULL_CONCURRENCY,
  detectPullThrottle,
  getPullPacingState,
  normalizePullRegistryHost,
  reportPullSuccess,
  reportPullThrottle,
} from './pull-pacing.js';
import RegistryResolver from './RegistryResolver.js';
import RollbackMonitor from './RollbackMonitor.js';
import { assertVisibleCreateConfig } from './redacted-create-config.js';
import { announceRollbackOutcome, type RollbackEventContainer } from './rollback-events.js';
import {
  cancelRollbackMonitor,
  markContainerRecreating,
  notifyContainerRecreated,
} from './rollback-monitor-registry.js';
import {
  finishRollbackOperation,
  NativeRollbackRecoveryDeferredError,
  resyncAfterRollback,
  startRollbackOperation,
} from './rollback-operation.js';
import {
  clearUpdateRollback,
  getRollbackCandidateTarget,
  recordUpdateRollback,
} from './rollback-state.js';
import SecurityGate, { type SecurityStatePatch } from './SecurityGate.js';
import { isDrydockImageReference, type SelfContainerProbe } from './SelfContainerIdentity.js';
import SelfUpdateOrchestrator, { type SelfUpdateClassification } from './SelfUpdateOrchestrator.js';
import {
  pickHelperAccessSpec,
  RetainSelfUpdateLifecycleError,
} from './SelfUpdateTransitionShared.js';
import {
  getDrydockPidNamespaceRefusal,
  recreateSharedNamespaceDependents,
  restartSharedNamespaceSharers,
  type SharerFollowUp,
  type SharerRecord,
} from './SharedNamespaceDependents.js';
import {
  markSelfUpdateOperationFailed as markSelfUpdateOperationFailedFromStore,
  markSelfUpdateOperationSkipped as markSelfUpdateOperationSkippedFromStore,
  prepareSelfUpdateOperation as preparePersistedSelfUpdateOperation,
} from './self-update-operation.js';
import type { SelfUpdateDockerApi, SelfUpdateObservedHelperRuntime } from './self-update-types.js';
import UpdateLifecycleExecutor, {
  type PostPullHookOptions,
  type SelfUpdateLifecycleResult,
} from './UpdateLifecycleExecutor.js';
import { getRequestedOperationId } from './update-runtime-context.js';

const PULL_PROGRESS_LOG_INTERVAL_MS = 2000;
const DEFAULT_PULL_TIMEOUT_MS = 600_000;
const MAX_SIGNED_32_BIT_TIMEOUT_MS = 2_147_483_647;
const NON_SELF_UPDATE_HEALTH_TIMEOUT_MS = 120_000;
const NON_SELF_UPDATE_HEALTH_POLL_INTERVAL_MS = 1_000;
/** How long past its timeout the health gate may run, and the longest one poll may take. */
const HEALTH_GATE_OVERRUN_MS = 30_000;
/** A poll near the end of the gate still gets this long to answer. */
const HEALTH_GATE_MIN_POLL_LIMIT_MS = 5_000;

/** Ids of containers recreated to follow their owner, per Docker host. */
const replacedContainerIds = new WeakMap<object, Map<string, string>>();

type ComposeRollbackTerminalPatch =
  | {
      status: 'rolled-back';
      phase: 'rolled-back';
      rollbackReason?: string;
      lastError: string;
    }
  | {
      status: 'failed';
      phase: 'rollback-failed';
      rollbackReason?: string;
      lastError: string;
    };

function isSelfUpdateLifecycleResult(value: unknown): value is SelfUpdateLifecycleResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as SelfUpdateLifecycleResult).updated === 'boolean' &&
    typeof (value as SelfUpdateLifecycleResult).operationId === 'string'
  );
}

export interface DockerTriggerConfiguration extends TriggerConfiguration {
  prune: boolean;
  dryrun: boolean;
  autoremovetimeout: number;
  pulltimeout: number;
  pullconcurrency: number;
  preload: boolean | 'label';
  preloadconcurrency: number;
  preloadmaxcandidates: number;
  helpercompletiontimeout: number;
  backupcount: number;
}

export type DockerContainerHandle = Awaited<ReturnType<ContainerUpdateExecutor['createContainer']>>;

export interface NativeRollbackOptions {
  dockerApi: Parameters<ContainerRuntimeConfigManager['getCloneRuntimeConfigOptions']>[0];
  image: string;
  expectedImageId?: string;
  shouldRun: boolean;
  fromVersion?: string;
  toVersion?: string;
  reason: string;
  gate?: ReturnType<typeof getRollbackCandidateTarget>;
  sharerRecord?: SharerRecord;
  onStop: () => void;
}

type ContainerFullNameReference = {
  name: string;
  watcher?: unknown;
};

type DirectLocalDockerWatcher = {
  agent?: unknown;
  configuration?: {
    host?: unknown;
    socket?: unknown;
    protocol?: unknown;
    port?: unknown;
  };
  dockerApi: unknown;
};

type AuthoritativeLocalDockerRuntime = {
  dockerApi: unknown;
  identity: { id: string; name: string };
  sourceKey: string;
};

function normalizeNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim();
  return normalized === '' ? undefined : normalized;
}

function isSameDockerContainerId(left: unknown, right: string): boolean {
  if (typeof left !== 'string' || !left) {
    return false;
  }
  if (left === right) {
    return true;
  }
  return (
    /^[a-f0-9]{12,64}$/i.test(left) &&
    /^[a-f0-9]{12,64}$/i.test(right) &&
    (left.startsWith(right) || right.startsWith(left))
  );
}

function isDirectLocalDockerWatcher(
  registryId: string,
  watcher: unknown,
): watcher is DirectLocalDockerWatcher {
  if (!registryId.startsWith('docker.') || !watcher || typeof watcher !== 'object') {
    return false;
  }
  const candidate = watcher as DirectLocalDockerWatcher;
  if (normalizeNonEmptyString(candidate.agent)) {
    return false;
  }
  if (normalizeNonEmptyString(candidate.configuration?.host)) {
    return false;
  }
  return !!candidate.dockerApi;
}

function isTcpDockerWatcher(
  registryId: string,
  watcher: unknown,
): watcher is { dockerApi: unknown } {
  if (!registryId.startsWith('docker.') || !watcher || typeof watcher !== 'object') {
    return false;
  }
  const candidate = watcher as DirectLocalDockerWatcher;
  return (
    !normalizeNonEmptyString(candidate.agent) &&
    !!normalizeNonEmptyString(candidate.configuration?.host)
  );
}

/** The parts of the controller's own inspect that its helper is built from. */
type ContainerNetworks = Record<string, { Aliases?: unknown } | undefined>;

type ControllerInspect = {
  Image?: unknown;
  NetworkSettings?: { Networks?: ContainerNetworks };
  Config?: { Image?: string; Env?: unknown[] };
  HostConfig?: { GroupAdd?: unknown };
};

type ControllerHelperSettings = Pick<
  SelfUpdateObservedHelperRuntime,
  'helperImage' | 'controllerSpec'
>;

type InfrastructureTargetInspect = {
  Id?: unknown;
  Name?: unknown;
  NetworkSettings?: { Networks?: ContainerNetworks };
};

const CONTROLLER_NOT_FOUND_MESSAGE =
  'Infrastructure helper update could not find the running Drydock container on the Docker host behind this watcher. Remove any custom hostname from the Drydock container and recreate it, or update this container with Docker Compose';

function readControllerHelperSettings(inspected: ControllerInspect): ControllerHelperSettings {
  const helperImage = normalizeNonEmptyString(inspected.Image);
  const controllerSpec = pickHelperAccessSpec(inspected);
  return {
    ...(helperImage ? { helperImage } : {}),
    ...(controllerSpec ? { controllerSpec } : {}),
  };
}

/**
 * Renaming a container drops its name from Docker DNS, while its network aliases
 * stay. An alias only resolves on its own network, so Drydock has to be on it too.
 */
// Docker's DNS ignores case and a trailing dot.
function normalizeDnsName(name: unknown): string | undefined {
  return normalizeNonEmptyString(name)?.toLowerCase().replace(/\.$/, '');
}

function assertWatcherHostSurvivesRename(
  host: unknown,
  targetName: string,
  target: InfrastructureTargetInspect,
  controllerNetworks: ContainerNetworks,
): void {
  const targetDnsName = normalizeDnsName(targetName);
  if (normalizeDnsName(host) !== targetDnsName) {
    return;
  }
  const networks = Object.entries(target.NetworkSettings?.Networks ?? {});
  if (
    networks.some(
      ([networkName, network]) =>
        networkName in controllerNetworks &&
        (network?.Aliases as string[] | undefined)?.some(
          (alias) => normalizeDnsName(alias) === targetDnsName,
        ),
    )
  ) {
    return;
  }
  throw new Error(
    `Infrastructure helper update would cut Drydock off, because the watcher host "${targetName}" is only the container's name. Add it as a network alias on that container, on a network Drydock is also on, or connect through its Docker Compose service name`,
  );
}

function getPreferredLabelValue(labels, ddKey, _logger?) {
  return labels?.[ddKey];
}

function getComposeRollbackTerminalPatch(error: unknown): ComposeRollbackTerminalPatch | undefined {
  /* v8 ignore next 3 -- compose rollback errors are object errors; primitive input is defensive. */
  // Stryker disable next-line ConditionalExpression: a primitive error has no composeRollbackOutcome, so the next guard returns the same undefined.
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  const outcome = (error as Record<string, unknown>).composeRollbackOutcome;
  // Stryker disable next-line ConditionalExpression: a primitive outcome has no status, so the status checks below return the same undefined.
  if (!outcome || typeof outcome !== 'object') {
    return undefined;
  }

  const record = outcome as Record<string, unknown>;
  const rollbackReason =
    typeof record.rollbackReason === 'string' && record.rollbackReason.trim() !== ''
      ? record.rollbackReason
      : undefined;
  const lastError =
    typeof record.lastError === 'string' && record.lastError.trim() !== ''
      ? record.lastError
      : getErrorMessage(error);

  if (record.status === 'rolled-back') {
    return {
      status: 'rolled-back',
      phase: 'rolled-back',
      ...(rollbackReason ? { rollbackReason } : {}),
      lastError,
    };
  }

  if (record.status === 'rollback-failed') {
    return {
      status: 'failed',
      phase: 'rollback-failed',
      ...(rollbackReason ? { rollbackReason } : {}),
      lastError,
    };
  }

  return undefined;
}

function getRollbackStateContainerId(
  operation: {
    containerId?: unknown;
    container?: { id?: unknown };
  },
  container: { id?: unknown },
): string | undefined {
  const candidates = [operation.containerId, operation.container?.id, container.id];
  for (const candidate of candidates) {
    /* v8 ignore next 3 -- rollback operations carry string ids from at least one source. */
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate;
    }
  }
  /* v8 ignore next -- update operations always carry at least one container id source. */
  return undefined;
}

type PruneRegistry = {
  match?: (image: ContainerImage) => boolean;
  normalizeImage: (image: ContainerImage) => ContainerImage;
};

function matchPruneRepository(registry: PruneRegistry, image: ContainerImage) {
  const repository = registry.normalizeImage(image).name;
  return (reference: string) => {
    const parsed = parse(reference);
    if (!parsed.path || !referenceTargetsRegistry(reference, image.registry.url)) {
      return undefined;
    }
    const candidate = {
      ...image,
      registry: { ...image.registry, url: parsed.domain ?? '' },
      name: parsed.path,
    };
    // A provider can rewrite the registry URL, so check ownership before normalizing.
    if (!registryComponentServesImage(registry, candidate, { requireMatch: false })) {
      return undefined;
    }
    return registry.normalizeImage(candidate).name === repository ? parsed : undefined;
  };
}

async function getContainerPruneReference(
  dockerApi,
  container: Pick<ContainerInfo, 'Id' | 'Image' | 'ImageID'>,
) {
  if (container.Image !== container.ImageID) {
    return container.Image;
  }
  // Docker substitutes the ID in the listing when the original tag has moved.
  const inspected = await readWithDeadline(
    dockerApi.getContainer(container.Id).inspect(),
    `Inspect of container ${container.Id} for image pruning`,
  );
  return inspected.Config.Image;
}

function findPrunableTags(
  images: ImageInfo[],
  matchRepository: ReturnType<typeof matchPruneRepository>,
  protectedImages: { ids: Set<string>; tags: Set<string>; digests: Set<string> },
) {
  const { ids, tags, digests } = protectedImages;
  return images.flatMap((image) => {
    if (
      ids.has(image.Id) ||
      image.RepoDigests?.some((ref) => digests.has(matchRepository(ref)?.digest))
    ) {
      return [];
    }
    return (image.RepoTags ?? []).filter((reference) => {
      const tag = matchRepository(reference)?.tag;
      return tag !== undefined && !tags.has(tag);
    });
  });
}

function getContainerFullNameForLifecycle(container: ContainerFullNameReference): string {
  return `${container.watcher}_${container.name}`;
}

function getErrorNumberField(error: unknown, field: 'statusCode' | 'status'): number | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === 'number' ? value : undefined;
}

async function pollHealthGate(
  containerToCheck,
  containerName: string,
  logContainer,
  limitMs: number,
): Promise<'healthy' | 'waiting' | 'unanswered'> {
  let inspection;
  try {
    inspection = await readWithDeadline(
      containerToCheck.inspect(),
      `Inspect of container ${containerName}`,
      limitMs,
    );
  } catch (error: unknown) {
    if (!isDockerReadTimeout(error)) {
      throw error;
    }
    logContainer.warn?.(error.message);
    return 'unanswered';
  }
  const healthState = inspection?.State?.Health;
  if (!healthState) {
    logContainer.debug?.(
      `Container ${containerName} health state not yet available — waiting for health gate`,
    );
    return 'waiting';
  }
  if (healthState.Status === 'healthy') {
    logContainer.info(`Container ${containerName} passed health gate`);
    return 'healthy';
  }
  if (healthState.Status === 'unhealthy') {
    throw new Error(`Health gate failed: container ${containerName} reported unhealthy`);
  }
  return 'waiting';
}

function getErrorStringField(error: unknown, field: 'message' | 'reason'): string | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : undefined;
}

function getErrorJsonMessage(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const json = (error as { json?: unknown }).json;
  if (!json || typeof json !== 'object') {
    return undefined;
  }
  const jsonMessage = (json as { message?: unknown }).message;
  return typeof jsonMessage === 'string' ? jsonMessage : undefined;
}

const HOOK_EXECUTOR_ORCHESTRATOR_METHODS = ['recordHookAudit'] as const;
const SELF_UPDATE_ORCHESTRATOR_METHODS = [
  'pullImage',
  'cloneContainer',
  'createContainer',
  'insertContainerImageBackup',
] as const;
const CONTAINER_UPDATE_ORCHESTRATOR_METHODS = [
  'getRollbackConfig',
  'stopContainer',
  'waitContainerRemoved',
  'removeContainer',
  'createContainer',
  'startContainer',
  'pullImage',
  'cloneContainer',
  'recreateSharedNamespaceDependents',
  'restartSharedNamespaceSharers',
  'isContainerNotFoundError',
  'recordRollbackTelemetry',
  'hasHealthcheckConfigured',
  'waitForContainerHealthy',
  'bindPulledImageIdentity',
  'describeComposeFileLeftover',
  'resolveRecoveryPostStartHook',
  'rebuildRemovedContainer',
] as const;
const ROLLBACK_MONITOR_ORCHESTRATOR_METHODS = ['getCurrentContainer', 'inspectContainer'] as const;
const UPDATE_LIFECYCLE_ORCHESTRATOR_METHODS = [
  'createTriggerContext',
  'maybeScanAndGateUpdate',
  'verifySignaturePreUpdate',
  'scanAndGatePostPull',
  'buildHookConfig',
  'recordHookConfigurationAudit',
  'runPreUpdateHook',
  'isSelfUpdate',
  'isInfrastructureUpdate',
  'prepareSelfUpdateOperation',
  'maybeNotifySelfUpdate',
  'executeSelfUpdate',
  'pullAndBindSpecialUpdateImage',
  'markSelfUpdateOperationFailed',
  'markSelfUpdateOperationSkipped',
  'runPreRuntimeUpdateLifecycle',
  'performContainerUpdate',
  'runPostUpdateHook',
  'cleanupOldImages',
  'getRollbackConfig',
  'maybeStartAutoRollbackMonitor',
] as const;
const SECURITY_GATE_ORCHESTRATOR_METHODS = ['recordSecurityAudit'] as const;

type DockerTriggerCallbackName =
  | (typeof HOOK_EXECUTOR_ORCHESTRATOR_METHODS)[number]
  | (typeof SELF_UPDATE_ORCHESTRATOR_METHODS)[number]
  | (typeof CONTAINER_UPDATE_ORCHESTRATOR_METHODS)[number]
  | (typeof ROLLBACK_MONITOR_ORCHESTRATOR_METHODS)[number]
  | (typeof UPDATE_LIFECYCLE_ORCHESTRATOR_METHODS)[number]
  | (typeof SECURITY_GATE_ORCHESTRATOR_METHODS)[number];

type DockerTriggerOrchestrator = Pick<Docker, DockerTriggerCallbackName>;

type RollbackTelemetryPayload = {
  container: unknown;
  outcome: 'success' | 'error' | 'info';
  reason: string;
  details: string;
  fromVersion?: string;
  toVersion?: string;
  /** Set when a health check forced the rollback, so the outcome reaches notifications. */
  notify?: { trigger: ContainerRollbackTrigger; reason: string };
};

type PulledImageIdentityOutcome = {
  imageIdentity?: string;
  /**
   * The local image ID the pull resolved to, carried on the outcomes that
   * could not be bound to a manifest digest. It is not a security binding and
   * the gate still refuses to run against it, but it is an immutable handle on
   * the exact image that was pulled, which is what lets a caller recreate
   * several containers from one image without a digest (DR-54).
   */
  localImageId?: string;
  unboundWarn: boolean;
  reason?: string;
};

type PulledImageIdentityBinding = {
  imageIdentity?: string;
  skipSecurityGate?: boolean;
};

/**
 * The image that was actually pulled, as the identity-binding code sees it:
 * the reference string handed to the pull, plus the parsed repository parts of
 * that same reference with any `@sha256:...` suffix already removed.
 */
type PulledImageReference = {
  reference: string;
  parsedImage: { domain?: string; path?: string };
  /** The pulled tag, trimmed. Undefined for a digest-only `repo@sha256:...`. */
  tag?: string;
};

/**
 * What the caller knows about the pull that the binding code cannot work out
 * for itself.
 *
 * Passing this object at all says the caller, not the binder, names the image
 * this pull is for. It replaces the update candidate's digest
 * (`container.result.digest`) as the tie-break between several `RepoDigests`,
 * and it makes an unresolved tie fail closed instead of picking one candidate
 * deterministically: a manual rollback pulls the image its backup retained,
 * which the candidate's digest describes nothing about (DR-64).
 */
type PulledImageIdentityOptions = {
  /**
   * The digest to prefer when the daemon records several `RepoDigests` for the
   * pulled repository, or `null` for "no preference, and do not fall back to
   * the update candidate's digest". The field is required so that the empty
   * object cannot express the same thing by accident: dropping the candidate
   * tie-break is a decision, not a default.
   */
  preferredDigest: string | null;
};

/**
 * How `selectPulledRepoDigest` breaks a tie between several `RepoDigests`, and
 * what it does when nothing breaks it.
 */
type PulledDigestTieBreak = {
  /** The digest to prefer, when the caller or the watcher knows one. */
  preferredDigest?: string;
  /**
   * True when the caller named the image this pull is for. Every candidate
   * still standing at the end is then a manifest that caller has already said
   * this pull is not, so the digest resolves to nothing and the binding policy
   * decides, rather than a lexicographic pick deploying one of them (DR-64).
   */
  callerPinned: boolean;
};

type PulledImageInspectApi = {
  getImage?: (imageRef: string) => {
    inspect: () => Promise<{
      Id?: string;
      RepoDigests?: string[];
    }>;
  };
};

function buildOrchestratorCallback<K extends keyof DockerTriggerOrchestrator>(
  orchestrator: DockerTriggerOrchestrator,
  callbackName: K,
): DockerTriggerOrchestrator[K] {
  return ((...args: Parameters<DockerTriggerOrchestrator[K]>) =>
    (
      orchestrator[callbackName] as (
        ...callbackArgs: Parameters<DockerTriggerOrchestrator[K]>
      ) => ReturnType<DockerTriggerOrchestrator[K]>
    ).apply(orchestrator, args)) as DockerTriggerOrchestrator[K];
}

function pickOrchestratorCallbacks<K extends keyof DockerTriggerOrchestrator>(
  orchestrator: DockerTriggerOrchestrator,
  callbackNames: readonly K[],
): Pick<DockerTriggerOrchestrator, K> {
  const callbacks = {} as Pick<DockerTriggerOrchestrator, K>;
  for (const callbackName of callbackNames) {
    callbacks[callbackName] = buildOrchestratorCallback(orchestrator, callbackName);
  }
  return callbacks;
}

/** A recreation from a finished build, as whoever accepted it hands it over. */
type BuildRecreation = Pick<BuiltImageUpdateRequest, 'plan' | 'validate'> & {
  /** Refuses what policy no longer allows, and answers whether the image must be scanned. */
  recheck: () => Promise<boolean>;
};

/** Whether any post-pull guard would compare this container's pull with one digest. */
function isHeldToDigest(container): boolean {
  return (
    isHeldToAdmittedDigest(container) ||
    isImmutableDigest(container.approvedDigest?.digest) ||
    Boolean(container.dispatchedDigest)
  );
}

/** A container created from a tag did not read back as the image it had to be on. */
export class CreatedImageMismatchError extends Error {}

/**
 * Replace a Docker container with an updated one.
 */
class Docker<
  TConfiguration extends DockerTriggerConfiguration = DockerTriggerConfiguration,
> extends Trigger<TConfiguration> {
  postStartLivenessGraceMs: number = POST_START_LIVENESS_GRACE_MS;

  public strictAgentMatch = true;

  registryResolver: RegistryResolver;

  runtimeConfigManager: ContainerRuntimeConfigManager;

  securityGate?: SecurityGate;

  hookExecutor: HookExecutor;

  selfUpdateOrchestrator: SelfUpdateOrchestrator;

  containerUpdateExecutor: ContainerUpdateExecutor;

  updateLifecycleExecutor: UpdateLifecycleExecutor;

  rollbackMonitor: RollbackMonitor;

  /**
   * Persistent per-instance semaphore gating every real container update
   * this action executes, regardless of caller. Sized once per instance so
   * it bounds concurrency across ALL entry points, not just calls that
   * happen to share one triggerBatch() invocation:
   * runAcceptedContainerUpdates() (manual "Update All", dependency-chain
   * updates, startup recovery) dispatches one trigger() call per container
   * from its own wave-worker pool, with no batch boundary of its own — a
   * pLimit created fresh inside trigger() would never see those sibling
   * calls and would not bound anything. A persistent Semaphore does,
   * because every trigger() call on this instance acquires from the same
   * pool of permits.
   */
  protected updateSemaphore?: Semaphore;

  protected getUpdateSemaphore(): Semaphore {
    if (!this.updateSemaphore) {
      this.updateSemaphore = new Semaphore(resolveActionConcurrency(this.configuration));
    }
    return this.updateSemaphore;
  }

  protected async acquireHostUpdatePermit(
    containers: readonly Partial<Pick<Container, 'watcher' | 'agent'>>[],
  ): Promise<() => void> {
    const semaphore = this.getUpdateSemaphore();
    const releaseHosts = await acquireDockerHostUpdates(
      containers.flatMap(({ watcher, agent }) => (watcher ? [dockerHostKey(watcher, agent)] : [])),
    );
    const releasePermit = await semaphore.acquire();
    return () => {
      releasePermit();
      releaseHosts();
    };
  }

  protected readonly imagePreloader: ImagePreloader = new ImagePreloader(this);

  async init() {
    await super.init();
    this.imagePreloader.start();
  }

  async deregisterComponent(): Promise<void> {
    this.imagePreloader.stop();
    await super.deregisterComponent();
  }

  constructor() {
    super();

    this.registryResolver = new RegistryResolver();
    this.runtimeConfigManager = new ContainerRuntimeConfigManager({
      getPreferredLabelValue,
      getLogger: () => this.log,
    });
    const getCloneRuntimeConfigOptions =
      this.runtimeConfigManager.getCloneRuntimeConfigOptions.bind(this.runtimeConfigManager);
    const buildRuntimeConfigCompatibilityError =
      this.runtimeConfigManager.buildRuntimeConfigCompatibilityError.bind(
        this.runtimeConfigManager,
      );
    this.hookExecutor = new HookExecutor({
      runHook,
      getPreferredLabelValue,
      getLogger: () => this.log,
      inspectImageConfig: (dockerApi, imageRef, logContainer) =>
        this.runtimeConfigManager.inspectImageConfig(dockerApi as never, imageRef, logContainer),
      inspectContainerSpec: async (dockerApi, container) =>
        this.inspectContainer(await this.getCurrentContainer(dockerApi, container), this.log),
      ...pickOrchestratorCallbacks(this, HOOK_EXECUTOR_ORCHESTRATOR_METHODS),
    });
    this.selfUpdateOrchestrator = new SelfUpdateOrchestrator({
      getConfiguration: () => this.configuration,
      runtimeConfigManager: this.runtimeConfigManager,
      ...pickOrchestratorCallbacks(this, SELF_UPDATE_ORCHESTRATOR_METHODS),
      emitSelfUpdateStarting,
      resolveFinalizeUrl: () => this.getSelfUpdateFinalizeUrl(),
      resolveFinalizeSecret: (operationId) => this.getSelfUpdateFinalizeSecret(operationId),
      resolveObserverNetworkMode: () => this.resolveObserverNetworkMode(),
      resolveObservedHelperRuntime: (context, container) =>
        this.resolveObservedHelperRuntime(context, container),
      finalizeObservedHelperOperation: (operationId, status, lastError) =>
        this.finalizeObservedHelperOperation(operationId, status, lastError),
      resolveHelperImage: async (container) => {
        if (this.isSelfUpdate(container)) {
          return undefined;
        }
        const drydockContainer = await this.findControllerHelperContainer();
        if (!drydockContainer) {
          return undefined;
        }
        const { name, tag, registry } = drydockContainer.image ?? {};
        if (!name || !tag?.value) {
          return undefined;
        }
        // The helper container is spawned from this reference without ever being
        // pulled, so it must match how the Docker daemon names the image locally.
        // Provider-specific getImageFullName implementations already encode that
        // normalization (e.g. Hub strips the registry-1.docker.io/ host prefix
        // the daemon also omits) — delegate to the resolved registry manager
        // rather than reconstructing the same logic here (#644).
        try {
          const registryManager = this.resolveRegistryManager(drydockContainer, this.log);
          return registryManager.getImageFullName(drydockContainer.image, tag.value);
        } catch {
          // No compatible registry manager — fall back to manual construction below.
        }
        // registry.url is the v2 API base (e.g. "https://ghcr.io/v2" or
        // "https://ghcr.io/v2/"). Docker's POST /containers/create rejects
        // that form with HTTP 400.  Delegate to buildImageReference which
        // strips the scheme and the trailing /v2[/] segment before
        // concatenation, matching Registry.getImageFullName exactly.
        if (!registry?.url) {
          return `${name}:${tag.value}`;
        }
        const builtReference = buildImageReference(registry.url, name, tag.value);
        // Mirrors Hub.getImageFullName: when no registry manager resolved (so
        // this manual fallback ran instead), a Docker Hub registry URL still
        // needs its host stripped — the daemon stores Hub images under the
        // short name, not under registry-1.docker.io/. Anchored at the start
        // only so non-Hub references pass through untouched (#644).
        return builtReference.replace(
          /^(?:registry-1\.docker\.io|index\.docker\.io|docker\.io)\//,
          '',
        );
      },
      touchOperation: (operationId) => {
        updateOperationStore.updateOperation(operationId, {});
      },
    });
    this.containerUpdateExecutor = new ContainerUpdateExecutor({
      getConfiguration: () => this.configuration,
      getTriggerId: () => this.getId(),
      resyncRecoveredRollback: (container) => resyncAfterRollback(this, container),
      ...pickOrchestratorCallbacks(this, CONTAINER_UPDATE_ORCHESTRATOR_METHODS),
      getCloneRuntimeConfigOptions,
      buildRuntimeConfigCompatibilityError,
      persistRollbackState: (...args) => {
        const [target, outcome, rollbackInfo] = args;
        // Success passes the container: the watcher may already have replaced its row.
        if (outcome === 'succeeded') {
          clearUpdateRollback(target);
          return;
        }
        // The store can hold a newer candidate by now than the one rolled back.
        const attempted = rollbackInfo?.attempted?.result;
        const namesCandidate = Boolean(attempted?.digest || attempted?.tag);
        const source = namesCandidate
          ? rollbackInfo!.attempted!
          : storeContainer.getContainer(target.id!);
        if (!source) {
          return;
        }
        // The stored row can already have the restored container's new id.
        recordUpdateRollback(target, {
          // The rollback gate compares against this on the next update attempt.
          // A stored row can name a newer candidate than the one that was pulled.
          ...getRollbackCandidateTarget(
            source,
            undefined,
            namesCandidate ? rollbackInfo!.pulledImage : undefined,
          ),
          reason: rollbackInfo?.reason ?? '',
          lastError: rollbackInfo?.lastError ?? '',
        });
      },
      scheduleDeferredReconciliation: (containerName, operationId, delayMs) => {
        setTimeout(async () => {
          try {
            const persistedOperation = updateOperationStore.getOperationById(operationId);
            if (
              persistedOperation?.rollbackRecovery &&
              persistedOperation.agent &&
              !getAgent(persistedOperation.agent)?.isConnected
            ) {
              return; // The agent handshake retries the rollback when the proxy is ready.
            }
            const container = this.getDeferredReconciliationContainer(
              containerName,
              persistedOperation,
            );
            if (!container) {
              return;
            }
            const watcher = this.getWatcher(container);
            const dockerApi = watcher.dockerApi as Parameters<
              typeof this.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation
            >[0];
            const logContainer = this.log?.child?.({ container: containerName }) ?? {
              info: () => {},
              warn: () => {},
              debug: () => {},
            };
            // Under the update lock, and only for the scheduled operation, so
            // the timer never acts on an update that started meanwhile.
            await withContainerUpdateLocks(
              this.getUpdateLockKeys(container),
              () =>
                this.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation(
                  dockerApi,
                  container,
                  logContainer,
                  operationId,
                ),
              { dockerHostKeys: [dockerHostKey(container.watcher, container.agent)] },
            );
          } catch (e: unknown) {
            this.log?.warn?.(
              `Deferred reconciliation failed for ${containerName}: ${String((e as Error)?.message ?? e)}`,
            );
            this.failDeferredReconciliation(operationId, e);
          }
        }, delayMs);
      },
    });
    this.rollbackMonitor = new RollbackMonitor({
      getPreferredLabelValue,
      getLogger: () => this.log,
      ...pickOrchestratorCallbacks(this, ROLLBACK_MONITOR_ORCHESTRATOR_METHODS),
      startHealthMonitor,
      getTriggerInstance: () => this,
      resolveContainerBackupScope: (container) => this.resolveContainerBackupScope(container),
    });
    const updateLifecycleCallbacks = pickOrchestratorCallbacks(
      this,
      UPDATE_LIFECYCLE_ORCHESTRATOR_METHODS,
    );
    this.updateLifecycleExecutor = new UpdateLifecycleExecutor({
      logger: {
        getLogger: () => this.log,
      },
      context: {
        getContainerFullName: (container) => getContainerFullNameForLifecycle(container),
        createTriggerContext: updateLifecycleCallbacks.createTriggerContext,
      },
      security: {
        maybeScanAndGateUpdate: updateLifecycleCallbacks.maybeScanAndGateUpdate,
        verifySignaturePreUpdate: updateLifecycleCallbacks.verifySignaturePreUpdate,
        scanAndGatePostPull: updateLifecycleCallbacks.scanAndGatePostPull,
      },
      hooks: {
        buildHookConfig: updateLifecycleCallbacks.buildHookConfig,
        recordHookConfigurationAudit: updateLifecycleCallbacks.recordHookConfigurationAudit,
        runPreUpdateHook: updateLifecycleCallbacks.runPreUpdateHook,
        runPostUpdateHook: updateLifecycleCallbacks.runPostUpdateHook,
      },
      selfUpdate: {
        isSelfUpdate: updateLifecycleCallbacks.isSelfUpdate,
        isInfrastructureUpdate: updateLifecycleCallbacks.isInfrastructureUpdate,
        prepareSelfUpdateOperation: updateLifecycleCallbacks.prepareSelfUpdateOperation,
        maybeNotifySelfUpdate: updateLifecycleCallbacks.maybeNotifySelfUpdate,
        executeSelfUpdate: updateLifecycleCallbacks.executeSelfUpdate,
        pullAndBindSpecialUpdateImage: updateLifecycleCallbacks.pullAndBindSpecialUpdateImage,
        markSelfUpdateOperationFailed: updateLifecycleCallbacks.markSelfUpdateOperationFailed,
        markSelfUpdateOperationSkipped: updateLifecycleCallbacks.markSelfUpdateOperationSkipped,
      },
      runtimeUpdate: {
        runPreRuntimeUpdateLifecycle: updateLifecycleCallbacks.runPreRuntimeUpdateLifecycle,
        performContainerUpdate: updateLifecycleCallbacks.performContainerUpdate,
        setOperationPhase: (operationId: string, phase: 'scanning' | 'sbom-generating') => {
          this.setOperationPhaseIfOpen(operationId, phase);
        },
      },
      postUpdate: {
        cleanupOldImages: updateLifecycleCallbacks.cleanupOldImages,
        getRollbackConfig: updateLifecycleCallbacks.getRollbackConfig,
        maybeStartAutoRollbackMonitor: updateLifecycleCallbacks.maybeStartAutoRollbackMonitor,
        pruneOldBackups: (container, backupCount) =>
          this.pruneContainerBackups(container, backupCount),
        getBackupCount: () => this.configuration?.backupcount,
      },
      telemetry: {
        emitContainerUpdateApplied,
        emitContainerUpdateFailed,
      },
    });
  }

  private getDeferredReconciliationContainer(
    containerName: string,
    operation: ReturnType<typeof updateOperationStore.getOperationById>,
  ) {
    if (process.argv.includes('--agent')) {
      // The inventory may already contain a replacement. Use the operation's saved watcher and name.
      return operation?.container;
    }
    const containerId = operation?.containerId;
    return (
      (containerId ? storeContainer.getContainer(containerId) : undefined) ??
      storeContainer
        .getContainers()
        .find(
          (container) =>
            container.name === containerName &&
            (container.agent ?? undefined) === (this.agent ?? undefined),
        ) ??
      operation?.container
    );
  }

  private failDeferredReconciliation(operationId: string, error: unknown): void {
    // Prevent the operation from being permanently stuck in-progress:
    // if the reconciliation callback itself throws, mark the operation
    // terminal as failed — unless it has already been terminalized by
    // another path or is a self-update (whose termination is owned by
    // the finalize callback, with startup reconciliation as the fallback).
    const deferredOperation = updateOperationStore.getOperationById(operationId);
    if (
      deferredOperation &&
      deferredOperation.kind !== 'self-update' &&
      (deferredOperation.status === 'queued' || deferredOperation.status === 'in-progress')
    ) {
      updateOperationStore.markOperationTerminal(operationId, {
        status: 'failed',
        phase: 'failed',
        lastError: getErrorMessage(error),
      });
    }
  }

  getSecurityGate() {
    if (!this.securityGate) {
      this.securityGate = new SecurityGate({
        getSecurityConfiguration,
        verifyImageSignature,
        scanImageForVulnerabilities,
        generateImageSbom,
        getContainer: (id) => storeContainer.getContainer(id),
        updateContainer: storeContainer.updateContainer,
        cacheSecurityState,
        emitSecurityAlert,
        fullName,
        scanImageWithDedup,
        getTrivyDbUpdatedAt: async () => {
          const status = await getTrivyDatabaseStatus({ fresh: true });
          return status?.updatedAt;
        },
        getScanIntervalMs: () => getSchedulerScanIntervalMs(),
        touchOperation: (operationId) => updateOperationStore.refreshActiveOperation(operationId),
        getOperationActiveTtlMs: () => updateOperationStore.getUpdateOperationActiveTtlMs(),
        readRunningImageLabels: (container) => this.readRunningImageLabels(container),
        offloadSbom: async (sbom, subjectDigest) => {
          if (isMemoryStore()) {
            return sbom;
          }
          const rootDir = resolveConfiguredPath(
            (getStoreConfiguration() as { path?: string }).path || '/store',
            { label: 'DD_STORE_PATH' },
          );
          return offloadSbomDocuments({
            sbom,
            subjectDigest,
            storage: createSbomStorage({ rootDir }),
          });
        },
        pruneImage: async (image, dockerApi) => {
          try {
            // Stryker disable next-line OptionalChaining: a missing dockerApi throws a TypeError that the catch below swallows, same as the skipped call.
            await dockerApi?.getImage(image).remove();
          } catch {
            /* swallow */
          }
        },
        ...pickOrchestratorCallbacks(this, SECURITY_GATE_ORCHESTRATOR_METHODS),
      });
    }
    return this.securityGate;
  }

  /**
   * Labels of the image the running container was created from, read by image
   * ID. A tag can't stand in: a same-tag pull has already moved it to the
   * candidate image by the time the security gate asks. Undefined when the
   * container or the image can't be inspected.
   */
  async readRunningImageLabels(container): Promise<Record<string, string> | undefined> {
    try {
      const { dockerApi } = this.getWatcher(container);
      const spec = await this.inspectContainer(
        await this.getCurrentContainer(dockerApi, container),
        this.log,
      );
      // Stryker disable next-line OptionalChaining: an undefined spec throws a TypeError that the catch below turns into the same undefined return.
      const imageId = spec?.Image;
      if (!imageId) {
        return undefined;
      }
      const imageConfig = await this.runtimeConfigManager.inspectImageConfig(
        dockerApi,
        imageId,
        this.log,
      );
      // Stryker disable next-line ConditionalExpression,BlockStatement: reading Labels off a missing config throws a TypeError that the catch below turns into the same undefined return.
      if (!imageConfig) {
        return undefined;
      }
      return imageConfig.Labels ?? {};
      // Stryker disable next-line BlockStatement: an empty catch falls off the end and returns the same undefined.
    } catch {
      return undefined;
    }
  }

  isContainerNotFoundError(error: unknown) {
    // Stryker disable next-line ConditionalExpression,BlockStatement: the field readers below return undefined for a falsy error, so the final check still answers false.
    if (!error) {
      return false;
    }

    const statusCode =
      getErrorNumberField(error, 'statusCode') ?? getErrorNumberField(error, 'status');
    if (statusCode === 404) {
      return true;
    }

    // Stryker disable next-line StringLiteral: the fallbacks are only joined into a haystack searched for "no such container", which any replacement text lacks.
    const errorMessage = `${getErrorStringField(error, 'message') ?? ''} ${getErrorStringField(error, 'reason') ?? ''} ${getErrorJsonMessage(error) ?? ''}`;
    return errorMessage.toLowerCase().includes('no such container');
  }

  /**
   * Get the Trigger configuration schema.
   * @returns {*}
   */
  getConfigurationSchema() {
    return this.joi.object().keys({
      prune: this.joi.boolean().default(false),
      dryrun: this.joi.boolean().default(false),
      autoremovetimeout: this.joi.number().default(10_000),
      pulltimeout: this.joi
        .number()
        .integer()
        .positive()
        .max(MAX_SIGNED_32_BIT_TIMEOUT_MS)
        .default(DEFAULT_PULL_TIMEOUT_MS),
      pullconcurrency: this.joi.number().integer().positive().default(DEFAULT_PULL_CONCURRENCY),
      preload: this.joi
        .alternatives()
        .try(this.joi.boolean(), this.joi.string().valid('label'))
        .default(false),
      preloadconcurrency: this.joi
        .number()
        .integer()
        .positive()
        .default(DEFAULT_PRELOAD_CONCURRENCY),
      preloadmaxcandidates: this.joi
        .number()
        .integer()
        .positive()
        .default(DEFAULT_PRELOAD_MAX_CANDIDATES),
      helpercompletiontimeout: this.joi
        .number()
        .integer()
        .positive()
        .max(MAX_SIGNED_32_BIT_TIMEOUT_MS)
        .default(DEFAULT_PULL_TIMEOUT_MS),
      backupcount: this.joi.number().default(3),
      livenesswindow: this.joi
        .number()
        .integer()
        .min(0)
        .max(MAX_SIGNED_32_BIT_TIMEOUT_MS)
        .optional(),
      concurrency: this.joi.number().integer().positive().optional(),
    });
  }

  /**
   * Get watcher responsible for the container.
   * @param container
   * @returns {*}
   */

  getWatcher(container) {
    const watcherId = container?.agent
      ? `${container.agent}.docker.${container.watcher}`
      : `docker.${container.watcher}`;
    const watcher = getState().watcher[watcherId];
    if (!watcher) {
      // Stryker disable next-line OptionalChaining: container.watcher was already read above, so a null container never reaches this line.
      const containerIdOrName = container?.id || container?.name || 'unknown';
      throw new Error(`No watcher found for container ${containerIdOrName} (${watcherId})`);
    }
    return watcher;
  }

  normalizeRegistryHost(registryUrlOrName) {
    return this.registryResolver.normalizeRegistryHost(registryUrlOrName);
  }

  buildRegistryLookupCandidates(image) {
    return this.registryResolver.buildRegistryLookupCandidates(image);
  }

  isRegistryManagerCompatible(registry, options = {}) {
    return this.registryResolver.isRegistryManagerCompatible(registry, options);
  }

  createAnonymousRegistryManager(container, logContainer) {
    return this.registryResolver.createAnonymousRegistryManager(container, logContainer);
  }

  resolveRegistryManager(container, logContainer, options = {}) {
    const registryName = container?.image?.registry?.name;
    const registryState = getState().registry || {};
    const requireNormalizeImage =
      this.configuration.prune === true && !this.isSelfUpdate(container);
    return this.registryResolver.resolveRegistryManager(container, logContainer, registryState, {
      ...options,
      requireNormalizeImage,
      registryName,
    });
  }

  /**
   * Get current container.
   * @param dockerApi
   * @param container
   * @returns {Promise<*>}
   */
  async getCurrentContainer(dockerApi, container) {
    let { id } = container;
    const replaced = replacedContainerIds.get(dockerApi);
    // Ids are never reused, so following the replacements can't go in a circle.
    while (replaced?.has(id)) {
      id = replaced.get(id);
    }
    this.log.debug(`Get container ${id}`);
    try {
      return await dockerApi.getContainer(id);
    } catch (e: unknown) {
      this.log.warn(`Error when getting container ${id}`);
      throw e;
    }
  }

  /**
   * Inspect container.
   * @param container
   * @returns {Promise<*>}
   */
  async inspectContainer(container, logContainer) {
    this.log.debug(`Inspect container ${container.id}`);
    try {
      return await readWithDeadline(container.inspect(), `Inspect of container ${container.id}`);
    } catch (e: unknown) {
      logContainer.warn(`Error when inspecting container ${container.id}`);
      throw e;
    }
  }

  /**
   * Retained rollback backups of this container and of every other one known on
   * the same watcher and agent, which share the images of one host.
   */
  private getHostRollbackBackups(container) {
    const neighbours = storeContainer
      .getContainers({ watcher: container.watcher })
      .filter((other) => other.agent === container.agent);
    return [container, ...neighbours].flatMap(
      (other) => backupStore.getBackupsForContainer(this.resolveContainerBackupScope(other)) ?? [],
    );
  }

  /**
   * Prune previous image versions.
   * @param dockerApi
   * @param registry
   * @param container
   * @param logContainer
   * @param keepImageIds images that must survive whatever their tags say
   * @returns {Promise<void>}
   */
  async pruneImages(dockerApi, registry, container, logContainer, keepImageIds: string[] = []) {
    logContainer.info('Pruning previous tags');
    try {
      const images = await readWithDeadline(dockerApi.listImages(), 'Image listing');
      const containers = await readWithDeadline(
        dockerApi.listContainers({ all: true }),
        'Container listing for image pruning',
      );
      const matchRepository = matchPruneRepository(registry, container.image);
      const ids = new Set(keepImageIds);
      const tags = new Set<string>([
        container.image.tag.value,
        container.updateKind.localValue,
        container.updateKind.remoteValue,
      ]);
      const digests = new Set<string>();
      for (const backup of this.getHostRollbackBackups(container)) {
        if (matchRepository(backup.imageName)) {
          tags.add(backup.imageTag);
          // The original tag may now point to a different image.
          if (backup.imageDigest) {
            digests.add(backup.imageDigest.split('@').at(-1));
          }
        }
      }
      for (const other of containers) {
        ids.add(other.ImageID);
        const reference = await getContainerPruneReference(dockerApi, other);
        const parsed = matchRepository(reference);
        if (parsed?.tag) {
          tags.add(parsed.tag);
        } else if (parsed && !parsed.digest) {
          tags.add('latest');
        }
      }
      for (const reference of findPrunableTags(images, matchRepository, { ids, tags, digests })) {
        logContainer.info(`Prune image ${reference}`);
        try {
          await dockerApi.getImage(reference).remove({ noprune: true });
        } catch (e: unknown) {
          logContainer.warn(`Unable to prune image ${reference} (${getErrorMessage(e)})`);
        }
      }
    } catch (e: unknown) {
      logContainer.warn(
        `Some errors occurred when trying to prune previous tags (${getErrorMessage(e)})`,
      );
    }
  }

  formatPullProgress(progressEvent) {
    const progressDetail = progressEvent?.progressDetail || {};
    if (
      typeof progressDetail.current === 'number' &&
      typeof progressDetail.total === 'number' &&
      progressDetail.total > 0
    ) {
      const percentage = Math.round((progressDetail.current * 100) / progressDetail.total);
      return `${progressDetail.current}/${progressDetail.total} (${percentage}%)`;
    }
    if (
      progressEvent &&
      typeof progressEvent.progress === 'string' &&
      progressEvent.progress.trim() !== ''
    ) {
      return progressEvent.progress;
    }
    return undefined;
  }

  createPullProgressLogger(logContainer, imageName) {
    let lastLogAt = 0;
    const logProgress = (progressEvent, force = false) => {
      if (!progressEvent || typeof logContainer.debug !== 'function') {
        return;
      }

      const status = progressEvent.status || 'progress';
      const layer = progressEvent.id ? ` layer=${progressEvent.id}` : '';
      const progress = this.formatPullProgress(progressEvent);
      const progressSnapshot = progress ? `${status}${layer} ${progress}` : `${status}${layer}`;
      const now = Date.now();

      if (!force && now - lastLogAt < PULL_PROGRESS_LOG_INTERVAL_MS) {
        return;
      }

      lastLogAt = now;
      logContainer.debug(`Pull progress for ${imageName}: ${progressSnapshot}`);
    };

    return {
      onProgress: (progressEvent) => logProgress(progressEvent),
      onDone: (progressEvent) => logProgress(progressEvent, true),
    };
  }

  /**
   * Pull new image.
   * @param dockerApi
   * @param auth
   * @param newImage
   * @param logContainer
   * @param container the container being updated; a digest-bound approval on it pulls by digest
   * @returns {Promise<void>}
   */

  async pullImage(dockerApi, auth, newImage, logContainer, container?) {
    const approvedTarget = approvedDigestPullTarget(container, newImage);
    const pullReference = approvedTarget?.pullReference ?? newImage;
    const registryHost = normalizePullRegistryHost(newImage);
    const pullConcurrency = this.configuration.pullconcurrency ?? DEFAULT_PULL_CONCURRENCY;
    const pacing = getPullPacingState(registryHost);
    if (pacing.blockedUntil !== undefined || pacing.active >= pullConcurrency) {
      logContainer.info(`Pull image ${newImage} is waiting for a ${registryHost} pull slot`);
    }
    const releasePullSlot = await acquirePullSlot(registryHost, { limit: pullConcurrency });
    logContainer.info(`Pull image ${newImage}`);
    try {
      const pullProgressLogger = this.createPullProgressLogger(logContainer, newImage);
      const pullTimeout = this.configuration.pulltimeout ?? DEFAULT_PULL_TIMEOUT_MS;
      const abortController = new AbortController();
      let pullStream: PullStream | undefined;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const settle = (error?: unknown) => {
          // Stryker disable next-line ConditionalExpression,BlockStatement: a second settle only repeats clearTimeout and resolve/reject on an already settled promise, which are no-ops.
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timeout);
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        };
        const timeout = setTimeout(() => {
          const timeoutError = new Error(`Pull image ${newImage} timed out after ${pullTimeout}ms`);
          settle(timeoutError);
          abortController.abort(timeoutError);
          destroyPullStream(pullStream);
        }, pullTimeout);

        void dockerApi
          .pull(pullReference, {
            authconfig: auth,
            abortSignal: abortController.signal,
          })
          .then((stream) => {
            pullStream = stream;
            if (settled) {
              destroyPullStream(stream);
              return;
            }
            let lastEvent: unknown;
            const finishPull = (error?: unknown) => {
              if (!settled) {
                pullProgressLogger.onDone(lastEvent);
                settle(error);
              }
            };
            return readPullStream(stream, (progressEvent) => {
              lastEvent = progressEvent;
              if (!settled) {
                pullProgressLogger.onProgress(progressEvent);
              }
            }).then(() => finishPull(), finishPull);
          })
          .catch(settle);
      });
      if (approvedTarget) {
        await dockerApi
          .getImage(approvedTarget.pullReference)
          .tag({ repo: approvedTarget.repo, tag: approvedTarget.tag });
      }
      reportPullSuccess(registryHost);
      logContainer.info(`Image ${pullReference} pulled with success`);
    } catch (e: unknown) {
      const throttle = detectPullThrottle(e);
      if (throttle) {
        reportPullThrottle(registryHost, throttle.retryAfterMs, logContainer);
      }
      logContainer.warn(`Error when pulling image ${newImage} (${getErrorMessage(e)})`);
      throw e;
    } finally {
      releasePullSlot();
    }
  }

  /**
   * Is `imageReference` already on the host?
   *
   * Any inspect failure answers no, not just the 404 that means the image is
   * genuinely absent. A daemon that is briefly unreachable, or a `dockerApi`
   * without `getImage` at all, has to fall through to the pull rather than
   * skip it: pulling an image that is already there costs a round trip, while
   * skipping the pull for one that is not there is the create failure the
   * caller exists to prevent (DR-110).
   */
  async isImageOnHost(dockerApi, imageReference, mustAnswer = false): Promise<boolean> {
    try {
      await readWithDeadline(
        dockerApi.getImage(imageReference).inspect(),
        `Inspect of image ${imageReference}`,
      );
      return true;
    } catch (error: unknown) {
      if (isDockerReadTimeout(error)) {
        if (mustAnswer) {
          throw error;
        }
        this.log.warn(error.message);
      }
      return false;
    }
  }

  /** Is `tag` one of this container's retained rollback backups? */
  isRollbackTag(container, tag): boolean {
    const backups =
      backupStore.getBackupsForContainer(this.resolveContainerBackupScope(container)) || [];
    return backups.some((backup) => backup.imageTag === tag);
  }

  /**
   * Pull the image a rollback is about to recreate from, resolving the pull
   * credentials the same way every other pull on this trigger does.
   *
   * Neither recreate path pulls for itself: `Docker.recreateContainer` goes
   * straight to `createContainer`, and the compose one runs its runtime
   * refresh with `skipPull` so the manual rollback in `app/api/backup.ts`,
   * which pulls before it calls in, is not made to pull twice. That leaves the
   * caller owning the pull, and the automatic rollback never did one. It only
   * logged that it was about to. A backup image that is no longer on the host
   * then failed at create, after the running container had already been
   * removed (DR-110).
   *
   * `rollbackImage` is whatever `buildRollbackImageReference` produced, so a
   * backup with a captured digest pulls `repo:tag@sha256:...` and the daemon
   * resolves it by digest: a retag between the backup and the rollback cannot
   * change what comes back.
   *
   * The pull only runs when that reference is not already on the host. A backup
   * image survives the prune, so a host with no route to a registry, and a
   * Docker Hub anonymous 429, both used to roll back fine from the retained
   * image; pulling unconditionally turned exactly those cases into a refusal
   * over a fetch there was nothing left to fetch. The registry resolution and
   * the credential lookup sit behind the same check, because `getAuthPull()`
   * can go to the network itself. A genuinely missing image is still refused
   * before anything destructive runs: the pull fails here, and the compose
   * refresh checks again through `verifyPulledImageCompatibility`'s
   * `requireLocalImage`.
   */
  async pullRollbackImage(dockerApi, rollbackImage, container, logContainer) {
    // Pulling a bare tag could move it off the backup image. A digest cannot move.
    if (await this.isImageOnHost(dockerApi, rollbackImage, !rollbackImage.includes('@'))) {
      logContainer.info(`Backup image ${rollbackImage} is already on the host, skipping pull`);
      return;
    }
    const registry = this.resolveRegistryManager(container, logContainer, {
      allowAnonymousFallback: true,
    });
    const auth = await this.getPullAuthForReference(
      registry,
      container,
      rollbackImage,
      logContainer,
    );
    try {
      await this.pullImage(dockerApi, auth, rollbackImage, logContainer);
    } catch (error: unknown) {
      throw new Error(
        `Backup image ${rollbackImage} is neither on the host nor pullable: ${getErrorMessage(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * Stop a container.
   * @param container
   * @param containerName
   * @param containerId
   * @param logContainer
   * @param inspection the container's inspect result; its StopTimeout is sent as
   * `t` so a slow stop gets a matching timeout on an agent connection
   * @returns {Promise<void>}
   */

  async stopContainer(container, containerName, containerId, logContainer, inspection?) {
    logContainer.info(`Stop container ${containerName} with id ${containerId}`);
    try {
      await container.stop(...containerStopArgs(inspection));
      logContainer.info(`Container ${containerName} with id ${containerId} stopped with success`);
    } catch (e: unknown) {
      logContainer.warn(`Error when stopping container ${containerName} with id ${containerId}`);
      throw e;
    }
  }

  /**
   * Remove a container.
   * @param container
   * @param containerName
   * @param containerId
   * @param logContainer
   * @returns {Promise<void>}
   */
  async removeContainer(container, containerName, containerId, logContainer) {
    logContainer.info(`Remove container ${containerName} with id ${containerId}`);
    try {
      await container.remove();
      logContainer.info(`Container ${containerName} with id ${containerId} removed with success`);
    } catch (e: unknown) {
      logContainer.warn(`Error when removing container ${containerName} with id ${containerId}`);
      throw e;
    }
  }

  /**
   * Wait for a container to be removed.
   */
  async waitContainerRemoved(container, containerName, containerId, logContainer) {
    logContainer.info(`Wait container ${containerName} with id ${containerId}`);
    const timeout = this.configuration.autoremovetimeout;
    const deadline = Date.now() + timeout;
    try {
      try {
        await container.wait({ condition: 'removed', abortSignal: AbortSignal.timeout(timeout) });
      } catch (error: unknown) {
        if (getErrorStatusCode(error) !== 403) {
          throw error;
        }
        // Some Docker proxies block POST /wait. Inspect the old ID until it disappears.
        for (
          let remaining = deadline - Date.now();
          remaining > 0;
          remaining = deadline - Date.now()
        ) {
          await readWithDeadline(
            container.inspect(),
            `Auto-removal of ${containerName}`,
            remaining,
          );
          await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
        }
        throw new Error(`Docker did not remove ${containerName} within ${timeout}ms`, {
          cause: error,
        });
      }
    } catch (e: unknown) {
      // Docker can finish auto-removal before the wait is registered.
      if (getErrorStatusCode(e) !== 404) {
        logContainer.warn(
          e,
          `Error while waiting for container ${containerName} with id ${containerId}`,
        );
        throw e;
      }
    }
    logContainer.info(
      `Container ${containerName} with id ${containerId} auto-removed successfully`,
    );
  }

  /**
   * Create a new container.
   * @param dockerApi
   * @param containerToCreate
   * @param containerName
   * @param logContainer
   * @returns {Promise<*>}
   */
  async createContainer(dockerApi, containerToCreate, containerName, logContainer) {
    logContainer.info(`Create container ${containerName}`);
    let newContainer: DockerContainerHandle | undefined;
    try {
      assertVisibleCreateConfig(containerToCreate, containerName);
      let containerToCreatePayload = containerToCreate;
      const endpointsConfig = containerToCreate.NetworkingConfig?.EndpointsConfig || {};
      const endpointNetworkNames = Object.keys(endpointsConfig);
      const additionalNetworkNames = [];

      if (endpointNetworkNames.length > 1) {
        const primaryNetworkName = this.runtimeConfigManager.getPrimaryNetworkName(
          containerToCreate,
          endpointNetworkNames,
        );

        const secondaryNetworkNames = endpointNetworkNames.filter(
          (networkName) => networkName !== primaryNetworkName,
        );
        // Network connect ignores an endpoint MAC below API 1.54, so when a
        // secondary endpoint pins one, create every endpoint at once (API 1.44+).
        const secondaryPinsMac = secondaryNetworkNames.some((networkName) =>
          Boolean(endpointsConfig[networkName]?.MacAddress),
        );
        if (!secondaryPinsMac) {
          containerToCreatePayload = {
            ...containerToCreate,
            NetworkingConfig: {
              EndpointsConfig: {
                [primaryNetworkName]: endpointsConfig[primaryNetworkName],
              },
            },
          };
          additionalNetworkNames.push(...secondaryNetworkNames);
        }
      }

      newContainer = await dockerApi.createContainer(containerToCreatePayload);

      for (const networkName of additionalNetworkNames) {
        logContainer.info(`Connect container ${containerName} to network ${networkName}`);
        const network = dockerApi.getNetwork(networkName);
        await network.connect({
          Container: containerName,
          EndpointConfig: endpointsConfig[networkName],
        });
        logContainer.info(
          `Container ${containerName} connected to network ${networkName} with success`,
        );
      }

      logContainer.info(`Container ${containerName} recreated on new image with success`);
      return newContainer;
    } catch (e: unknown) {
      // #macvlan incident: if the container was created but a later network
      // connect failed, stash the handle on the error so callers up the stack
      // (rollback/reconciliation paths) can stop+force-remove the orphan
      // instead of losing it — see created-container-candidate.ts.
      attachCreatedContainerCandidate(e, newContainer);
      logContainer.warn(`Error when creating container ${containerName} (${getErrorMessage(e)})`);
      throw e;
    }
  }

  /**
   * Start container.
   * @param container
   * @param containerName
   * @param logContainer
   * @returns {Promise<void>}
   */
  async startContainer(container, containerName, logContainer) {
    logContainer.info(`Start container ${containerName}`);
    try {
      await container.start();
      logContainer.info(`Container ${containerName} started with success`);
    } catch (e: unknown) {
      logContainer.warn(`Error when starting container ${containerName}`);
      throw e;
    }
  }

  /**
   * Remove an image.
   * @param dockerApi
   * @param imageToRemove
   * @param logContainer
   * @returns {Promise<void>}
   */
  async removeImage(dockerApi, imageToRemove, logContainer) {
    logContainer.info(`Remove image ${imageToRemove}`);
    try {
      const image = await dockerApi.getImage(imageToRemove);
      await image.remove();
      logContainer.info(`Image ${imageToRemove} removed with success`);
    } catch (e: unknown) {
      logContainer.warn(`Error when removing image ${imageToRemove}`);
      throw e;
    }
  }

  /**
   * Clone container specs.
   * @param currentContainer
   * @param newImage
   * @returns {*}
   */
  cloneContainer(currentContainer, newImage, runtimeOptionsOrLogContainer = {}) {
    const {
      sourceImageConfig,
      targetImageConfig,
      runtimeFieldOrigins,
      defaultRuntime,
      hookLabelProvenance,
      explicitEndpointMacAddresses,
      logContainer,
    } = this.runtimeConfigManager.buildCloneRuntimeConfigOptions(runtimeOptionsOrLogContainer);
    const containerName = currentContainer.Name.replace('/', '');
    const currentContainerNetworks = currentContainer.NetworkSettings?.Networks || {};
    const currentContainerNetworkNames = Object.keys(currentContainerNetworks);
    // Config.MacAddress is container-wide legacy data that Docker only ever
    // applies to the container's primary/create-time network (the one named
    // by HostConfig.NetworkMode, or the sole network for a single-network
    // container). Forwarding it to every network in a multi-network
    // container would re-pin the same MAC onto endpoints that never had it.
    const legacyContainerMacAddress = currentContainer.Config?.MacAddress;
    const primaryNetworkName = this.runtimeConfigManager.getPrimaryNetworkName(
      currentContainer,
      currentContainerNetworkNames,
    );
    const endpointsConfig = Object.entries(currentContainerNetworks).reduce(
      (acc: Record<string, unknown>, [networkName, endpointConfig]) => {
        acc[networkName] = this.runtimeConfigManager.sanitizeEndpointConfig(
          endpointConfig as Record<string, unknown> | null | undefined,
          currentContainer.Id,
          networkName === primaryNetworkName ? legacyContainerMacAddress : undefined,
        );
        return acc;
      },
      {},
    );
    // Explicit operator intent (Compose `mac_address`) is the one signal that
    // can pin a MAC on any endpoint, never a MAC copied from inspect.
    for (const [networkName, macAddress] of Object.entries(explicitEndpointMacAddresses || {})) {
      const endpointConfig = endpointsConfig[networkName] as Record<string, unknown> | undefined;
      if (endpointConfig && macAddress) {
        endpointConfig.MacAddress = macAddress;
      }
    }
    const sanitizedContainerConfig = this.runtimeConfigManager.sanitizeClonedRuntimeConfig(
      currentContainer.Config,
      sourceImageConfig,
      targetImageConfig,
      runtimeFieldOrigins,
      logContainer,
      hookLabelProvenance,
    );
    const shouldAnnotateRuntimeFieldOrigins =
      sourceImageConfig !== undefined ||
      targetImageConfig !== undefined ||
      runtimeFieldOrigins !== undefined;
    const clonedContainerConfig = shouldAnnotateRuntimeFieldOrigins
      ? this.runtimeConfigManager.annotateClonedRuntimeFieldOrigins(
          sanitizedContainerConfig,
          runtimeFieldOrigins,
          targetImageConfig,
          sourceImageConfig,
        )
      : sanitizedContainerConfig;

    const containerClone: {
      HostConfig?: { NetworkMode?: string };
      Hostname?: unknown;
      ExposedPorts?: unknown;
      [key: string]: unknown;
    } = {
      ...clonedContainerConfig,
      name: containerName,
      Image: newImage,
      HostConfig: currentContainer.HostConfig,
      NetworkingConfig: {
        EndpointsConfig: endpointsConfig,
      },
    };
    // The deprecated root-level `MacAddress` field (spread in above via
    // clonedContainerConfig, which carries Config.MacAddress verbatim) is
    // superseded by the primary network's endpoint-level MacAddress set
    // above via sanitizeEndpointConfig — that's now the canonical carrier.
    // But on daemons older than API 1.44, moby's handleMACAddressBC discards
    // an EndpointsConfig MacAddress entirely when the root field is empty
    // ("If a MAC address is supplied in EndpointsConfig, discard it because
    // the old API would have ignored it") — so clearing the root field
    // unconditionally would silently drop an explicitly-configured MAC on
    // those daemons. On API >= 1.44 a root field that matches the primary
    // endpoint's MAC is accepted (the 400 only fires on a mismatch), and it
    // always does match here since both are set from legacyContainerMacAddress
    // via sanitizeEndpointConfig above. So: keep the root field as a
    // back-compat carrier when the MAC was explicitly configured, and delete
    // it otherwise so a daemon-assigned MAC regenerates and doesn't trip
    // MAC-denying socket proxies (e.g. sockguard) that reject an explicit
    // root MacAddress on create.
    if (!legacyContainerMacAddress) {
      delete containerClone.MacAddress;
    }
    // Docker's default hostname is the first 12 chars of the container ID.
    // Copying it would pin the old ID onto the replacement container.
    if (containerClone.Hostname === currentContainer.Id.slice(0, 12)) {
      delete containerClone.Hostname;
    }
    // Handle situation when container is using network_mode: service:other_service
    if (containerClone.HostConfig?.NetworkMode?.startsWith('container:')) {
      delete containerClone.Hostname;
      delete containerClone.ExposedPorts;
    }

    // Drop HostConfig.Runtime when it merely restates the daemon default. The
    // inspect spec is copied verbatim, and most daemons report an explicit
    // Runtime ("runc") that a hardened socket proxy enforcing a runtime
    // allowlist will reject at POST /containers/create. Omitting it lets the
    // daemon apply its own default, while an explicitly-selected non-default
    // runtime (nvidia, kata, sysbox-runc, …) is preserved. Clone the HostConfig
    // before editing so the source inspect spec (reused for rollback) is left
    // untouched.
    const hostConfig = containerClone.HostConfig as
      | (Record<string, unknown> & { Runtime?: unknown })
      | undefined;
    if (defaultRuntime !== undefined && hostConfig && hostConfig.Runtime === defaultRuntime) {
      const hostConfigWithoutRuntime = { ...hostConfig };
      delete hostConfigWithoutRuntime.Runtime;
      containerClone.HostConfig = hostConfigWithoutRuntime as { NetworkMode?: string };
    }

    // Carry anonymous volumes (image VOLUME paths with no named volume or
    // bind) over to the replacement. The inspect HostConfig has no entry for
    // them, so without this the daemon would mint a fresh empty volume from
    // Config.Volumes and orphan the old one with the user's data on it.
    // Bind the existing volume by name at the same destination, as
    // docker compose does when it recreates a service.
    const { binds: anonymousVolumeBinds, mounts: pinnedMounts } =
      this.getAnonymousVolumeCarryOver(currentContainer);
    if (anonymousVolumeBinds.length > 0 || pinnedMounts) {
      const currentHostConfig = (containerClone.HostConfig ?? {}) as Record<string, unknown>;
      const nextHostConfig: Record<string, unknown> = { ...currentHostConfig };
      if (anonymousVolumeBinds.length > 0) {
        nextHostConfig.Binds = [
          ...(Array.isArray(currentHostConfig.Binds) ? (currentHostConfig.Binds as string[]) : []),
          ...anonymousVolumeBinds,
        ];
      }
      if (pinnedMounts) {
        nextHostConfig.Mounts = pinnedMounts;
      }
      containerClone.HostConfig = nextHostConfig as { NetworkMode?: string };
    }

    return containerClone;
  }

  /**
   * Work out how to reattach a container's anonymous volumes. Destinations are
   * compared normalized (no trailing slash) on every side, because a daemon
   * can report "/data/" in a bind or Config.Volumes and "/data" in Mounts.
   * Returns binds ("name:/destination[:ro]") for image-declared volume mounts
   * that no explicit bind or mount covers, and, when a HostConfig.Mounts
   * volume entry has no Source (so replaying it would mint a new volume), a
   * copy of HostConfig.Mounts with Source filled from the inspected volume.
   */
  private getAnonymousVolumeCarryOver(currentContainer): {
    binds: string[];
    mounts: Record<string, unknown>[] | undefined;
  } {
    const normalize = (destination: unknown): string | undefined => {
      if (typeof destination !== 'string' || destination === '') {
        return undefined;
      }
      const normalized = path.posix.normalize(destination);
      // Stryker disable next-line ConditionalExpression,EqualityOperator,Regex: posix.normalize leaves at most one trailing slash, and every comparison runs through this same normalizer, so a bare "/" and "" collide only with themselves.
      return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
    };
    // Stryker disable next-line ArrayDeclaration: a non-array Mounts falls back to a junk entry that the Type === 'volume' filter below drops.
    const inspectedMounts = Array.isArray(currentContainer.Mounts) ? currentContainer.Mounts : [];
    const volumeMounts = inspectedMounts.filter(
      (mount) =>
        mount?.Type === 'volume' &&
        typeof mount.Name === 'string' &&
        mount.Name !== '' &&
        normalize(mount.Destination) !== undefined,
    );
    // Stryker disable next-line ConditionalExpression,BlockStatement: with no volume mounts nothing below can add a bind or find a volume to pin, so the full path returns the same empty result.
    if (volumeMounts.length === 0) {
      return { binds: [], mounts: undefined };
    }
    const imageVolumePaths = new Set(
      Object.keys(currentContainer.Config?.Volumes ?? {}).map(normalize),
    );
    const hostConfig = currentContainer.HostConfig ?? {};
    const explicitDestinations = new Set<string | undefined>();
    // Stryker disable next-line ArrayDeclaration: a junk non-bind entry adds only an undefined destination, which no volume mount can have (the filter above requires one).
    for (const bind of Array.isArray(hostConfig.Binds) ? hostConfig.Binds : []) {
      if (typeof bind === 'string') {
        explicitDestinations.add(normalize(bind.split(':')[1]));
      }
    }
    let pinnedMounts: Record<string, unknown>[] | undefined;
    if (Array.isArray(hostConfig.Mounts)) {
      pinnedMounts = hostConfig.Mounts.map((mount) => {
        const target = normalize(mount?.Target);
        explicitDestinations.add(target);
        if (mount?.Type === 'volume' && !mount.Source) {
          const inspected = volumeMounts.find((m) => normalize(m.Destination) === target);
          if (inspected) {
            return { ...mount, Source: inspected.Name };
          }
        }
        return mount;
      });
      if (pinnedMounts.every((mount, index) => mount === hostConfig.Mounts[index])) {
        pinnedMounts = undefined;
      }
    }
    const binds = volumeMounts
      .filter((mount) => {
        const destination = normalize(mount.Destination);
        return imageVolumePaths.has(destination) && !explicitDestinations.has(destination);
      })
      .map((mount) => `${mount.Name}:${mount.Destination}${mount.RW === false ? ':ro' : ''}`);
    return { binds, mounts: pinnedMounts };
  }

  /**
   * Recreate every container that shares the namespace or volumes of a
   * container that was just replaced under the same name, so it follows the
   * new container instead of the removed one. Returns one message per
   * borrower that could not be recreated, and records them as an error audit
   * entry on the owner when the owner container is known, so a half-updated
   * stack is visible beyond the log.
   */
  async recreateSharedNamespaceDependents(
    dockerApi,
    previousContainerId,
    containerName,
    logContainer,
    { container, record, restored }: SharerFollowUp<any> = {},
  ): Promise<string[]> {
    const recreating = new Map<string, () => void>();
    const { failures, unchecked } = await recreateSharedNamespaceDependents({
      dockerApi,
      previousContainerId,
      containerName,
      logContainer,
      record,
      graceMs: this.postStartLivenessGraceMs,
      onReplaced: (oldId, newId) => {
        const replaced = replacedContainerIds.get(dockerApi) ?? new Map<string, string>();
        replacedContainerIds.set(dockerApi, replaced.set(oldId, newId));
        notifyContainerRecreated(oldId, newId);
        // Only now: a monitor has to be on the new id before the old one reads as gone.
        recreating.get(oldId)?.();
      },
      recreateDependent: async (dependentSpec, hostConfig) => {
        const done = markContainerRecreating(dependentSpec.Id);
        recreating.set(dependentSpec.Id, done);
        try {
          return await this.recreateSharedNamespaceDependent(
            dockerApi,
            dependentSpec,
            hostConfig,
            logContainer,
          );
        } catch (error: unknown) {
          done();
          throw error;
        }
      },
    });
    const problems = [
      failures.length > 0
        ? `containers sharing its namespace or volumes were not all recreated: ${failures.join('; ')}`
        : undefined,
      unchecked.length > 0
        ? `not every container could be checked for a shared namespace or volumes: ${unchecked.join('; ')}`
        : undefined,
    ].filter(Boolean);
    if (problems.length > 0 && container?.image) {
      this.recordAudit(
        'container-update',
        container,
        'error',
        `${restored ? 'Restored' : 'Updated'} ${containerName}, but ${problems.join('. Also, ')}`,
      );
    }
    return [...unchecked, ...failures];
  }

  /**
   * Restart the containers that share a namespace of a container that was
   * stopped and started again under the same id, and record an error audit
   * entry on the owner for any that did not come back.
   */
  async restartSharedNamespaceSharers(
    dockerApi,
    ownerId,
    containerName,
    logContainer,
    { container, record }: SharerFollowUp<any> = {},
  ): Promise<string[]> {
    const failures = await restartSharedNamespaceSharers({
      dockerApi,
      ownerId,
      containerName,
      logContainer,
      record,
      graceMs: this.postStartLivenessGraceMs,
    });
    if (failures.length > 0 && container?.image) {
      this.recordAudit(
        'container-update',
        container,
        'error',
        `Restored ${containerName}, but containers sharing its namespace were not all restarted: ${failures.join('; ')}`,
      );
    }
    return failures;
  }

  /**
   * The image to recreate a borrower from: the image it is running now, not
   * whatever its tag points at today. The tag is kept when it still names the
   * running image so the container keeps its readable reference; when the tag
   * was repointed by a later pull, the running image id is used, so updating the
   * owner never silently upgrades the borrower past its own update gates.
   */
  private async resolveRunningImageReference(dockerApi, dependentSpec): Promise<string> {
    const tag = dependentSpec.Config?.Image;
    if (tag) {
      try {
        const tagged = await readWithDeadline(
          dockerApi.getImage(tag).inspect(),
          `Inspect of image ${tag}`,
        );
        // Stryker disable next-line OptionalChaining: an undefined inspect result throws a TypeError that the catch below treats like an unresolvable tag.
        if (tagged?.Id === dependentSpec.Image) {
          return tag;
        }
      } catch {
        // Tag no longer resolves locally: fall back to the running image id.
      }
    }
    return dependentSpec.Image ?? tag;
  }

  /**
   * Replace one container that borrows its owner's namespace or volumes: same
   * image and config, host config rewritten to follow the new owner. The old
   * container is renamed out of the way first and removed once the replacement
   * runs. On failure the half-created replacement is removed, the old name
   * restored and the old container started again when it had been running.
   * AutoRemove containers are refused up front: stopping one deletes it, which
   * would leave nothing to fall back to.
   */
  async recreateSharedNamespaceDependent(
    dockerApi,
    dependentSpec,
    hostConfig,
    logContainer,
  ): Promise<{ id: string }> {
    const dependentName = dependentSpec.Name.replace(/^\//, '');
    if (dependentSpec.HostConfig?.AutoRemove === true) {
      throw new Error(
        `${dependentName} has AutoRemove set, so stopping it to recreate it would delete it; recreate it manually`,
      );
    }
    const tempName = `${dependentName}-old-${Date.now()}`;
    const oldContainer = dockerApi.getContainer(dependentSpec.Id);
    const image = await this.resolveRunningImageReference(dockerApi, dependentSpec);
    const wasRunning = dependentSpec.State?.Running === true;
    // Stopping its owner can have killed it already, so there is nothing to stop.
    const startOnly = !wasRunning && dependentSpec.startAfterRecreate === true;

    // The old container is stopped before the create, so check before touching it.
    assertVisibleCreateConfig(
      this.cloneContainer({ ...dependentSpec, HostConfig: hostConfig }, image, {}),
      dependentName,
    );
    logContainer.info(`Rename container ${dependentName} to ${tempName}`);
    await oldContainer.rename({ name: tempName });
    let replacement: unknown;
    try {
      if (wasRunning) {
        try {
          await this.stopContainer(
            oldContainer,
            tempName,
            dependentSpec.Id,
            logContainer,
            dependentSpec,
          );
        } catch (error: unknown) {
          // It stopped since it was read, as one does when the PID namespace it is in goes.
          if (getErrorNumberField(error, 'statusCode') !== 304) {
            throw error;
          }
        }
      }
      // Always the plain Docker recreate: a compose-managed dependent must not
      // go through Dockercompose.recreateContainer, which rewrites the compose file.
      replacement = await Docker.prototype.recreateContainer.call(
        this,
        dockerApi,
        {
          ...dependentSpec,
          HostConfig: hostConfig,
          ...(startOnly ? { State: { ...dependentSpec.State, Running: true } } : {}),
        },
        image,
        { name: dependentName },
        logContainer,
      );
    } catch (error: unknown) {
      await cleanupCreatedContainerCandidate(
        getCreatedContainerCandidate(error),
        dependentName,
        logContainer,
      );
      try {
        await oldContainer.rename({ name: dependentName });
        if (wasRunning) {
          await oldContainer.start();
        }
      } catch (restoreError: unknown) {
        logContainer.warn(
          `Unable to restore ${dependentName} after a failed recreate (${getErrorMessage(restoreError)})`,
        );
      }
      throw error;
    }
    try {
      await this.removeContainer(oldContainer, tempName, dependentSpec.Id, logContainer);
    } catch (error: unknown) {
      // The replacement is in place, so what borrows from it can still follow.
      logContainer.warn(
        `${dependentName} was recreated, but the old container is left as ${tempName} (${getErrorMessage(error)})`,
      );
    }
    return replacement as { id: string };
  }

  /**
   * Pull credential for a reference this trigger is about to pull. The registry
   * component was resolved from the container's stored registry, but the pull
   * goes to the host the reference names, which an image name or a backup
   * written under another registry can move. The credential only goes along
   * when both land on the same host.
   */
  async getPullAuthForReference(registry, container, reference: string, logContainer) {
    return getPullAuthForReference(registry, container.image, reference, () =>
      logContainer.warn(
        // Stryker disable next-line OptionalChaining: the callback only runs after image.registry was read on the same container.image, so image is never null here.
        `Registry "${sanitizeLogParam(container.image?.registry?.name)}" does not serve the host of ${sanitizeLogParam(reference)}; pulling without registry credentials`,
      ),
    );
  }

  /**
   * Get image full name.
   * @param registry the registry
   * @param container the container
   */
  getNewImageFullName(registry, container) {
    const currentRef = container.image.tag.value;
    const isDigestPinned = typeof currentRef === 'string' && currentRef.startsWith('sha256:');

    // Lag adoption (`dd.channel.lag`): the digest to run is a specific, older one the tag no
    // longer points at, so pulling the tag would fetch the head. Pull `repo:tag@digest`: the
    // daemon resolves the digest and ignores the tag, but the tag stays in the reference, so
    // the bound identity and the recreated container keep following the tag (a bare
    // `repo@digest` pull leaves no RepoTags and the next scan cannot name the container's tag).
    if (
      container.result?.channelMaturity?.lag === true &&
      container.updateKind.kind === 'digest' &&
      typeof container.updateKind.remoteValue === 'string'
    ) {
      const digest = container.updateKind.remoteValue;
      return typeof currentRef === 'string' && currentRef !== '' && !isDigestPinned
        ? `${registry.getImageFullName(container.image, currentRef)}@${digest}`
        : registry.getImageFullName(container.image, digest);
    }

    // Digest updates usually re-pull the same tag, but digest-pinned refs need
    // the new remote digest to move off the currently pinned image.
    const tagOrDigest =
      container.updateKind.kind === 'digest'
        ? isDigestPinned
          ? (container.updateKind.remoteValue ?? currentRef)
          : currentRef
        : (container.updateKind.remoteValue ?? currentRef);

    // Rebuild image definition string
    return registry.getImageFullName(container.image, tagOrDigest);
  }

  /**
   * Stop and remove (or wait for auto-removal of) a container.
   */
  async stopAndRemoveContainer(
    currentContainer,
    currentContainerSpec,
    container,
    logContainer,
    rollback?: {
      dockerApi: Parameters<ContainerRuntimeConfigManager['getCloneRuntimeConfigOptions']>[0];
      image: string;
      expectedImageId?: string;
      /** Called once the checks pass, before anything is stopped or removed. */
      onStop?: () => void;
    },
  ): Promise<RuntimeConfigOptions | undefined> {
    let rollbackRuntimeConfig: RuntimeConfigOptions | undefined;
    if (rollback) {
      rollbackRuntimeConfig = await this.getRollbackRuntimeConfig(
        currentContainerSpec,
        rollback,
        logContainer,
      );
      // The container is removed before the create, so check what will be created now.
      assertVisibleCreateConfig(
        this.cloneContainer(
          currentContainerSpec,
          rollbackRuntimeConfig.targetImageId ?? rollback.image,
          rollbackRuntimeConfig,
        ),
        container.name,
      );
    }
    rollback?.onStop?.();
    if (currentContainerSpec.State.Running) {
      await this.stopContainer(
        currentContainer,
        container.name,
        container.id,
        logContainer,
        currentContainerSpec,
      );
    }

    if (currentContainerSpec.HostConfig?.AutoRemove !== true) {
      await this.removeContainer(currentContainer, container.name, container.id, logContainer);
    } else {
      await this.waitContainerRemoved(currentContainer, container.name, container.id, logContainer);
    }
    return rollbackRuntimeConfig;
  }

  private async getRollbackRuntimeConfig(
    spec,
    {
      dockerApi,
      image,
      expectedImageId,
    }: Pick<NativeRollbackOptions, 'dockerApi' | 'image' | 'expectedImageId'>,
    logContainer,
    pinTargetImage = expectedImageId !== undefined || !image.includes('@'),
  ): Promise<RuntimeConfigOptions> {
    const config = await this.runtimeConfigManager.getCloneRuntimeConfigOptions(
      dockerApi,
      spec,
      image,
      logContainer,
      { pinTargetImage },
    );
    if (expectedImageId && config.targetImageId !== expectedImageId) {
      throw new Error(`Cannot roll back ${image}: the tag no longer points to the previous image`);
    }
    if (pinTargetImage && !config.targetImageId) {
      throw new Error(`Cannot resolve a local image ID for rollback image ${image}`);
    }
    return config;
  }

  async rollbackNativeContainer(
    currentContainer,
    currentContainerSpec,
    container,
    logContainer,
    options: NativeRollbackOptions,
  ): Promise<string> {
    const { dockerApi, image, shouldRun, onStop, gate, fromVersion, toVersion, reason } = options;
    const oldName = container.name;
    const runtime = await this.getRollbackRuntimeConfig(
      currentContainerSpec,
      options,
      logContainer,
      true,
    );
    const targetImage = runtime.targetImageId!;
    const createSpec = this.cloneRollbackContainer(
      currentContainerSpec,
      image,
      runtime,
      image.includes('@') ? undefined : targetImage,
    );
    assertVisibleCreateConfig(createSpec, oldName);
    const labels = currentContainerSpec.Config?.Labels;
    const imageLabels =
      !container.agent && mayHaveInlineConfigs(labels)
        ? await this.inspectImageLabels(dockerApi, currentContainerSpec.Image, logContainer, true)
        : undefined;
    const inlineConfigs = container.agent
      ? undefined
      : await captureInlineConfigsFromLabels({
          oldContainer: currentContainer,
          labels,
          imageLabels,
          dockerApi: dockerApi as unknown as Parameters<
            typeof captureInlineConfigsFromLabels
          >[0]['dockerApi'],
          log: logContainer,
        });

    const wasRunning = currentContainerSpec.State.Running;
    const tempName = `${oldName}-old-${Date.now()}`;
    const rollbackRecovery = { shouldRun, gate };
    const operationId = startRollbackOperation(
      container,
      { fromVersion, toVersion, reason, triggerName: this.getId() },
      {
        oldContainerId: currentContainerSpec.Id,
        oldName,
        tempName,
        oldContainerWasRunning: wasRunning,
        oldContainerStopped: false,
        targetImage,
        container,
        rollbackRecovery,
      },
    );
    if (!operationId || !updateOperationStore.getOperationById(operationId)) {
      throw new Error(`Cannot record rollback recovery for ${oldName}`);
    }
    try {
      onStop();
      this.containerUpdateExecutor.postStartLivenessGraceMs = this.postStartLivenessGraceMs;
      await this.containerUpdateExecutor.executeNativeRollback(
        {
          dockerApi: dockerApi as Parameters<
            ContainerUpdateExecutor['executeNativeRollback']
          >[0]['dockerApi'],
          currentContainer,
          currentContainerSpec,
          oldName,
          tempName,
          wasRunning,
          operationId,
          createSpec,
          targetImage,
          rollbackRecovery,
          container,
          sharerRecord: options.sharerRecord,
          inlineConfigs,
        },
        logContainer,
      );
    } catch (error: unknown) {
      if (error instanceof NativeRollbackRecoveryDeferredError) {
        throw error;
      }
      if (updateOperationStore.getOperationById(operationId)?.phase === 'rollback-deferred') {
        throw new NativeRollbackRecoveryDeferredError(oldName, error);
      }
      finishRollbackOperation(operationId, { error: getErrorMessage(error) });
      throw error;
    }
    return operationId;
  }

  private cloneRollbackContainer(
    spec,
    image: string,
    config: RuntimeConfigOptions,
    imageId?: string,
  ) {
    const clone = this.cloneContainer(spec, imageId ?? image, config);
    if (imageId) {
      clone.Labels = {
        ...(clone.Labels as Record<string, string> | undefined),
        [ddRuntimeRollbackImage]: `${imageId} ${image}`,
      };
    }
    return clone;
  }

  /**
   * Create a new container from the cloned spec and start it if
   * the previous container was running.
   */
  async recreateContainer(
    dockerApi,
    currentContainerSpec,
    newImage,
    container,
    logContainer,
    explicitEndpointMacAddresses?: Record<string, string>,
    rollbackRuntimeConfig?: RuntimeConfigOptions,
    inlineConfigs?: InlineConfigSnapshot,
    requiredImageId?: string,
  ): Promise<unknown> {
    // DR-126: resolve clone options through the same helper the update path
    // uses (ContainerUpdateExecutor.prepareContainerUpdateExecution) instead
    // of passing logContainer as the runtime-config options. Without this,
    // sourceImageConfig/targetImageConfig/runtimeFieldOrigins are all
    // undefined here, sourceImageKnown is false in
    // ContainerRuntimeConfigManager.shouldDropClonedRuntimeField, and the
    // UNKNOWN-origin sanitization never fires — so a rollback (auto-rollback
    // on an unhealthy update, or a manual restore) clones a runtime field the
    // daemon materialized from the newer image (e.g. Entrypoint) verbatim
    // onto the older image, which may not have the referenced file.
    const cloneRuntimeConfigOptions =
      rollbackRuntimeConfig ??
      (await this.runtimeConfigManager.getCloneRuntimeConfigOptions(
        dockerApi,
        currentContainerSpec,
        newImage,
        logContainer,
        // The old container is gone by now, so carry on as after any failed read.
        { tolerateReadTimeout: true },
      ));
    const rollbackImageId = rollbackRuntimeConfig?.targetImageId;
    const containerToCreateInspect = this.cloneRollbackContainer(
      currentContainerSpec,
      newImage,
      explicitEndpointMacAddresses
        ? { ...cloneRuntimeConfigOptions, explicitEndpointMacAddresses }
        : cloneRuntimeConfigOptions,
      rollbackImageId,
    );

    const newContainer = await this.createContainer(
      dockerApi,
      containerToCreateInspect,
      container.name,
      logContainer,
    );

    if (requiredImageId) {
      await this.assertCreatedOnImage(newContainer, container.name, requiredImageId, logContainer);
    }

    // Compose inline `configs:` files live in the writable layer, so the
    // caller hands over what it read out of the old container.
    await restoreInlineConfigs({ newContainer, snapshot: inlineConfigs, log: logContainer });

    if (currentContainerSpec.State.Running) {
      try {
        await this.startContainer(newContainer, container.name, logContainer);
      } catch (e: unknown) {
        // #macvlan incident: createContainer already succeeded here, so the
        // handle isn't lost the way an in-flight create failure is — but
        // startContainer's own catch only logs+rethrows, so without this the
        // created-but-unstarted container would still squat the canonical
        // name with nothing recovering it. Attach it the same way
        // createContainer does so every consumer that recovers orphans via
        // getCreatedContainerCandidate(error) (HealthMonitor, backup
        // rollback, Dockercompose) picks it up too.
        attachCreatedContainerCandidate(e, newContainer);
        throw e;
      }
    }
    return newContainer;
  }

  /**
   * A tag can move between being checked and being created from. Throws with the container
   * attached, before it is started, unless it reads back as the image the caller needs.
   */
  private async assertCreatedOnImage(
    newContainer,
    containerName: string,
    imageId: string,
    logContainer,
  ): Promise<void> {
    let createdImageId: string | undefined;
    try {
      const created = await readWithDeadline(
        newContainer.inspect(),
        `Inspect of new container ${containerName}`,
      );
      createdImageId = created.Image;
    } catch (error: unknown) {
      logContainer.warn(
        `Unable to read back the image of ${containerName} (${getErrorMessage(error)})`,
      );
    }
    if (createdImageId !== imageId) {
      const mismatch = new CreatedImageMismatchError(
        `${containerName} was not shown to be on image ${imageId}`,
      );
      attachCreatedContainerCandidate(mismatch, newContainer);
      throw mismatch;
    }
  }

  /**
   * Remove old images after a container update when pruning is enabled.
   */
  async cleanupOldImages(dockerApi, registry, container, logContainer, operationId?: string) {
    if (!this.configuration.prune) return;

    // Don't prune images that are retained as backups — they're needed for rollback,
    // of this container or of another one on the host that runs the same image.
    const imageName = this.getBackupImageName(registry, container);
    const retainedBackups = [
      ...(backupStore.getBackupsForContainer(this.resolveContainerBackupScope(container)) ?? []),
      ...this.getHostRollbackBackups(container).filter((backup) => backup.imageName === imageName),
    ];
    const retainedTags = new Set(retainedBackups.map((b) => b.imageTag));
    const retainedDigests = new Set(
      retainedBackups
        .map((b) => b.imageDigest)
        // Stryker disable next-line ConditionalExpression,StringLiteral: an empty digest only adds "" to retainedDigests, which is looked up solely by a non-empty digest.repo.
        .filter((d): d is string => typeof d === 'string' && d !== '')
        .map((d) => d.substring(d.indexOf('@') + 1)),
    );

    const kind = container.updateKind.kind;
    const oldReference =
      kind === 'tag'
        ? container.image.tag.value
        : kind === 'digest'
          ? container.image.digest.repo || undefined
          : undefined;
    if (oldReference === undefined) {
      return;
    }
    const retained = kind === 'tag' ? retainedTags : retainedDigests;
    if (retained.has(oldReference)) {
      const label = kind === 'tag' ? oldReference : `digest ${oldReference}`;
      logContainer.info(`Skipping prune of ${label} — retained for rollback`);
      return;
    }
    try {
      const oldImage = registry.getImageFullName(container.image, oldReference);
      await readWithDeadline(
        this.removeImage(dockerApi, oldImage, logContainer),
        `Removal of image ${oldImage}`,
        DOCKER_CLEANUP_TIMEOUT_MS,
      );
    } catch (error: unknown) {
      logContainer.warn(`Unable to remove previous ${kind} image (${getErrorMessage(error)})`);
      this.recordImageCleanupTimeout(operationId, error, logContainer);
    }
  }

  private recordImageCleanupTimeout(operationId: string | undefined, error: unknown, logContainer) {
    if (operationId && isDockerReadTimeout(error)) {
      try {
        updateOperationStore.noteCommittedImageCleanupFailure(operationId, getErrorMessage(error));
      } catch (error: unknown) {
        logContainer.warn(
          `Unable to record image cleanup on operation ${operationId} (${getErrorMessage(error)})`,
        );
      }
    }
  }

  /**
   * Preview what an update would do without performing it.
   * @param container the container
   * @returns {Promise<object>} preview info
   */
  async preview(container) {
    const logContainer = this.log.child({ container: fullName(container) });
    const watcher = this.getWatcher(container);
    const { dockerApi } = watcher;
    const registry = this.resolveRegistryManager(container, logContainer, {
      allowAnonymousFallback: true,
    });
    const newImage = this.getNewImageFullName(registry, container);

    const currentContainer = await this.getCurrentContainer(dockerApi, container);
    if (currentContainer) {
      const currentContainerSpec = await this.inspectContainer(currentContainer, logContainer);

      return {
        containerName: container.name,
        currentImage: `${container.image.registry.name}/${container.image.name}:${container.image.tag.value}`,
        newImage,
        updateKind: container.updateKind,
        isRunning: currentContainerSpec.State.Running,
        networks: Object.keys(currentContainerSpec.NetworkSettings?.Networks || {}),
      };
    }
    return { error: 'Container not found in Docker' };
  }

  async buildHookConfig(container, context?, _runtimeContext?: unknown) {
    return this.hookExecutor.resolveHookConfig(container, context, {
      remoteWorkload: this.isRemoteWorkload(container),
    });
  }

  /**
   * True when the workload runs on an agent's host rather than this one: the
   * container is agent-owned, or this trigger is the controller-side delegate
   * of an agent. Anything this host executes or writes from such a workload's
   * labels would be driven by the remote side.
   */
  isRemoteWorkload(container?: { agent?: unknown } | null): boolean {
    return (
      normalizeNonEmptyString(container?.agent) !== undefined ||
      normalizeNonEmptyString(this.agent) !== undefined
    );
  }

  recordAudit(action, container, status, details) {
    auditStore.insertAudit({
      id: '',
      timestamp: new Date().toISOString(),
      action,
      containerName: fullName(container),
      containerImage: container.image.name,
      status,
      details,
    });
    getAuditCounter()?.inc({ action });
  }

  recordRollbackAudit(container, status, details, fromVersion?: string, toVersion?: string) {
    auditStore.insertAudit({
      id: '',
      timestamp: new Date().toISOString(),
      action: 'rollback',
      containerName: fullName(container),
      containerImage: container.image.name,
      status,
      details,
      fromVersion,
      toVersion,
    });
    getAuditCounter()?.inc({ action: 'rollback' });
  }

  recordRollbackTelemetry({
    container,
    outcome,
    reason,
    details,
    fromVersion,
    toVersion,
    notify,
  }: RollbackTelemetryPayload) {
    // Stryker disable next-line StringLiteral: an empty fallback reaches the reasonLabel || 'unspecified' default below.
    const reasonLabel = String(reason || 'unspecified')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      // Stryker disable next-line Regex: the replace above collapses every run of separators to one underscore, so at most one sits at each end and the single-underscore forms trim the same.
      .replace(/^_+|_+$/g, '')
      .slice(0, 63);

    getRollbackCounter()?.inc({
      type: this.type || 'docker',
      name: this.name || 'update',
      outcome,
      reason: reasonLabel || 'unspecified',
    });

    const auditStatus = outcome === 'error' ? 'error' : outcome === 'success' ? 'success' : 'info';
    this.recordRollbackAudit(container, auditStatus, details, fromVersion, toVersion);

    if (notify && outcome !== 'info') {
      // Rollback audit rows run from the failing version to the restored one;
      // the event names the restored version first, like the update events.
      announceRollbackOutcome(outcome === 'success' ? 'rolled-back' : 'failed', {
        container: container as RollbackEventContainer,
        trigger: notify.trigger,
        restoredVersion: toVersion ?? '',
        attemptedVersion: fromVersion ?? '',
        reason: notify.reason,
      });
    }
  }

  hasHealthcheckConfigured(containerSpec) {
    if (containerSpec?.State?.Health) {
      return true;
    }
    // Test ['NONE'], [] or a missing Test means the healthcheck is disabled or inherited-off.
    const healthcheckTest = containerSpec?.Config?.Healthcheck?.Test;
    return (
      Array.isArray(healthcheckTest) &&
      (healthcheckTest[0] === 'CMD' || healthcheckTest[0] === 'CMD-SHELL')
    );
  }

  async waitForContainerHealthy(containerToCheck, containerName, logContainer, timeoutMs?) {
    const healthGateTimeoutMs =
      // Stryker disable next-line ConditionalExpression,EqualityOperator: a zero or negative timeout loses the Math.max against the positive default, so the default applies either way.
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.max(NON_SELF_UPDATE_HEALTH_TIMEOUT_MS, timeoutMs)
        : NON_SELF_UPDATE_HEALTH_TIMEOUT_MS;
    const deadlineAt = Date.now() + healthGateTimeoutMs;
    const poll = (limitMs: number) =>
      pollHealthGate(containerToCheck, containerName, logContainer, limitMs);
    const pollLimit = (leftMs: number) =>
      Math.max(HEALTH_GATE_MIN_POLL_LIMIT_MS, Math.min(HEALTH_GATE_OVERRUN_MS, leftMs));
    for (let now = Date.now(); now < deadlineAt; now = Date.now()) {
      const state = await poll(pollLimit(deadlineAt - now));
      if (state === 'healthy') {
        return;
      }
      // An unanswered poll has waited already, so ask again straight away.
      if (state === 'waiting') {
        await sleep(NON_SELF_UPDATE_HEALTH_POLL_INTERVAL_MS);
      }
    }

    // One last look, so polls that hung don't roll back a container that got healthy.
    const last = await poll(pollLimit(deadlineAt + HEALTH_GATE_OVERRUN_MS - Date.now()));
    if (last === 'healthy') {
      return;
    }
    const TimedOut = last === 'unanswered' ? HealthGateUnansweredError : Error;
    throw new TimedOut(
      `Health gate timed out after ${healthGateTimeoutMs}ms for container ${containerName}`,
    );
  }

  // Unknown so overrides that never defer (Portainer) keep their own return type.
  async reconcileInProgressContainerUpdateOperation(
    dockerApi,
    container,
    logContainer,
    operationId?: string,
  ): Promise<unknown> {
    return this.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation(
      dockerApi,
      container,
      logContainer,
      operationId,
    );
  }

  recordHookAudit(action, container, status, details) {
    this.recordAudit(action, container, status, details);
  }

  recordHookConfigurationAudit(container, hookConfig) {
    const hasPreHook = Boolean(hookConfig.hookPre);
    const hasPostHook = Boolean(hookConfig.hookPost);
    if (!hasPreHook && !hasPostHook) {
      return;
    }

    this.recordHookAudit(
      'hook-configured',
      container,
      'info',
      `Lifecycle hooks configured from labels (pre=${hasPreHook}, post=${hasPostHook}, preAbort=${hookConfig.hookPreAbort}, timeout=${hookConfig.hookTimeout}ms)`,
    );
  }

  recordSecurityAudit(action, container, status, details) {
    this.recordAudit(action, container, status, details);
  }

  isHookFailure(hookResult) {
    return this.hookExecutor.isHookFailure(hookResult);
  }

  getHookFailureDetails(prefix, hookResult, hookTimeout) {
    return this.hookExecutor.getHookFailureDetails(prefix, hookResult, hookTimeout);
  }

  /** Every update runs this ahead of the backup and prune, so a dry run is reported here. */
  async runPreUpdateHook(container, hookConfig, logContainer) {
    if (this.configuration.dryrun) {
      logContainer.info('Skip pre-update hook, backup and prune because dry-run mode is enabled');
      return;
    }
    await this.hookExecutor.runPreUpdateHook(container, hookConfig, logContainer);
  }

  async runPostUpdateHook(container, hookConfig, logContainer) {
    await this.hookExecutor.runPostUpdateHook(container, hookConfig, logContainer);
  }

  isSelfUpdate(container) {
    return this.selfUpdateOrchestrator.isSelfUpdate(container);
  }

  async classifySelfUpdate(container) {
    const imageName = container?.image?.name;
    if (imageName !== 'drydock' && !imageName?.endsWith('/drydock')) {
      return this.selfUpdateOrchestrator.classifySelfUpdate(container, undefined, 'peer');
    }
    let candidateWatcher: unknown;
    try {
      candidateWatcher = this.getWatcher(container);
      // Stryker disable next-line BlockStatement: candidateWatcher is still undefined when the try throws, so an empty catch behaves the same.
    } catch {
      candidateWatcher = undefined;
    }
    if (!candidateWatcher) {
      return this.selfUpdateOrchestrator.classifySelfUpdate(container, undefined, 'authoritative');
    }
    // Stryker disable next-line OptionalChaining: a null container returned as a peer at the image-name check above.
    const candidateRegistryId = container?.agent
      ? // Stryker disable next-line StringLiteral: an agent-prefixed id and an empty one both fail the docker. prefix check in the two watcher predicates.
        `${container.agent}.docker.${container.watcher}`
      : `docker.${container.watcher}`;
    if (!isDirectLocalDockerWatcher(candidateRegistryId, candidateWatcher)) {
      if (isTcpDockerWatcher(candidateRegistryId, candidateWatcher)) {
        return this.selfUpdateOrchestrator.classifySelfUpdateOverWatcherApi(
          container,
          candidateWatcher.dockerApi,
        );
      }
      return this.selfUpdateOrchestrator.classifySelfUpdate(container, undefined, 'peer');
    }
    const localRuntime = await this.resolveAuthoritativeLocalDockerRuntime();
    if (!localRuntime) {
      return this.selfUpdateOrchestrator.classifySelfUpdateAsIndeterminate(container);
    }
    const candidateSourceKey = getDockerWatcherSourceKey(candidateWatcher as never);
    if (candidateSourceKey !== localRuntime.sourceKey) {
      return this.selfUpdateOrchestrator.classifySelfUpdate(container, undefined, 'peer');
    }
    return this.selfUpdateOrchestrator.classifySelfUpdateFromIdentity(
      container,
      localRuntime.identity,
    );
  }

  /**
   * Pick the store row for this controller's own container, used as the source
   * of the infrastructure-update helper image. Agent-reported rows are never
   * eligible: an agent controls its rows' image metadata, and the helper runs
   * on the local daemon. The row is matched by the controller's own container
   * id. When that id can't be resolved, a single local drydock-named row is
   * accepted; several candidates are ambiguous, so none is chosen.
   */
  async findControllerHelperContainer() {
    const localDrydockRows = storeContainer
      .getContainers()
      .filter(
        (c) => !c.agent && (c.image?.name === 'drydock' || c.image?.name?.endsWith('/drydock')),
      );
    let selfId = '';
    try {
      // Stryker disable next-line OptionalChaining: a null runtime throws a TypeError that the catch below turns into the same empty selfId.
      selfId = (await this.resolveAuthoritativeLocalDockerRuntime())?.identity.id.trim() ?? '';
      // Stryker disable next-line BlockStatement: selfId is already '' when the try throws, so an empty catch behaves the same.
    } catch {
      selfId = '';
    }
    if (!selfId) {
      return localDrydockRows.length === 1 ? localDrydockRows[0] : undefined;
    }
    return localDrydockRows.find((c) => isSameDockerContainerId(c.id, selfId));
  }

  async resolveAuthoritativeLocalDockerRuntime(): Promise<AuthoritativeLocalDockerRuntime | null> {
    const uniqueSources = new Map<string, DirectLocalDockerWatcher>();
    for (const [registryId, watcher] of Object.entries(getState().watcher)) {
      if (!isDirectLocalDockerWatcher(registryId, watcher)) {
        continue;
      }
      uniqueSources.set(getDockerWatcherSourceKey(watcher as never), watcher);
    }
    if (uniqueSources.size !== 1) {
      return null;
    }
    const [sourceKey, watcher] = uniqueSources.entries().next().value as [
      string,
      DirectLocalDockerWatcher,
    ];
    let identity: { id: string; name: string } | null;
    try {
      identity = await this.selfUpdateOrchestrator.resolveSelfContainerIdentity(watcher.dockerApi);
      // Stryker disable next-line BlockStatement: an unassigned identity is undefined, and the !identity?.id check below returns null for it just like null.
    } catch {
      identity = null;
    }
    if (!identity?.id || !identity.name) {
      return null;
    }
    return { dockerApi: watcher.dockerApi, identity, sourceKey };
  }

  async resolveObserverNetworkMode(): Promise<string> {
    const directLocalWatchers = Object.entries(getState().watcher).filter(([registryId, watcher]) =>
      isDirectLocalDockerWatcher(registryId, watcher),
    );
    if (directLocalWatchers.length === 0) {
      throw new Error('Observed self-update requires an authoritative local Docker watcher');
    }
    const localRuntime = await this.resolveAuthoritativeLocalDockerRuntime();
    if (!localRuntime) {
      throw new Error('Observed self-update could not resolve the local Drydock container');
    }
    return `container:${localRuntime.identity.id}`;
  }

  private async inspectController(
    dockerApi: SelfUpdateDockerApi,
    controllerId: string,
  ): Promise<ControllerInspect> {
    const handle = (await Promise.resolve(dockerApi.getContainer(controllerId))) as {
      inspect: () => Promise<ControllerInspect>;
    };
    return readWithDeadline(handle.inspect(), `Inspect of container ${controllerId}`);
  }

  /**
   * The image ID the controller itself runs, and its access to the socket. The
   * image tag can be moved to an older build, whose helper would skip checks
   * this controller counts on.
   */
  private async resolveControllerHelperSettings(
    dockerApi: SelfUpdateDockerApi,
    controllerId: string,
  ): Promise<ControllerHelperSettings> {
    try {
      return readControllerHelperSettings(await this.inspectController(dockerApi, controllerId));
    } catch (error: unknown) {
      if (isDockerReadTimeout(error)) {
        throw error;
      }
      this.log.warn(
        `Unable to resolve the controller image ID, using its tag for the helper (${getErrorMessage(error)})`,
      );
      return {};
    }
  }

  /**
   * The local runtime of a proxy-only setup, where Drydock mounts no Docker
   * socket. The watcher's own connection can start the helper once Drydock is
   * proven to run on that daemon. The helper itself uses the target's socket,
   * so it keeps working while the proxy is down.
   */
  private async resolveTcpWatcherLocalRuntime(watcher: DirectLocalDockerWatcher): Promise<
    Pick<AuthoritativeLocalDockerRuntime, 'dockerApi' | 'identity'> & {
      controllerSettings: ControllerHelperSettings;
      controllerNetworks: ContainerNetworks;
    }
  > {
    if (!normalizeNonEmptyString(watcher.configuration?.host)) {
      throw new Error('Infrastructure helper update requires one direct local Docker watcher');
    }
    let probe: SelfContainerProbe;
    try {
      probe = await this.selfUpdateOrchestrator.probeSelfContainerIdentity(watcher.dockerApi);
    } catch {
      probe = { status: 'unknown' };
    }
    if (probe.status === 'absent') {
      throw new Error('Infrastructure helper updates are unsupported for remote Docker watchers');
    }
    if (probe.status === 'unknown') {
      throw new Error(CONTROLLER_NOT_FOUND_MESSAGE);
    }
    // With `network_mode: service:X` the hostname is X's, so the probe can find X.
    const controller = await this.inspectController(
      watcher.dockerApi as SelfUpdateDockerApi,
      probe.identity.id,
    ).catch(() => undefined);
    const image = controller?.Config?.Image;
    if (!isDrydockImageReference(image)) {
      if (typeof image === 'string' && !/^sha256:[0-9a-f]{64}$/i.test(image) && parse(image).path) {
        throw new Error(
          "Drydock could not recognize its own container because the image repository isn't named drydock. Use an image whose repository is named drydock, or update this container with Docker Compose",
        );
      }
      throw new Error(CONTROLLER_NOT_FOUND_MESSAGE);
    }
    return {
      dockerApi: watcher.dockerApi,
      identity: probe.identity,
      controllerSettings: readControllerHelperSettings(controller),
      controllerNetworks: controller.NetworkSettings?.Networks ?? {},
    };
  }

  private async inspectInfrastructureTarget(
    dockerApi: SelfUpdateDockerApi,
    targetId: string,
  ): Promise<InfrastructureTargetInspect> {
    try {
      const targetHandle = (await Promise.resolve(dockerApi.getContainer(targetId))) as {
        inspect?: () => Promise<InfrastructureTargetInspect>;
      };
      if (typeof targetHandle?.inspect !== 'function') {
        throw new Error('stable Docker target handle is not inspectable');
      }
      return await readWithDeadline(targetHandle.inspect(), `Inspect of container ${targetId}`);
    } catch (error: unknown) {
      throw new Error(
        `Infrastructure target is not proven on the local Docker daemon: ${getErrorMessage(error)}`,
      );
    }
  }

  async resolveObservedHelperRuntime(context, container): Promise<SelfUpdateObservedHelperRuntime> {
    if (normalizeNonEmptyString(container?.agent)) {
      throw new Error('Infrastructure helper updates are unsupported for agent-owned watchers');
    }
    let targetWatcher: unknown;
    try {
      targetWatcher = this.getWatcher(container);
    } catch (error: unknown) {
      throw new Error(`Infrastructure helper watcher is unavailable: ${getErrorMessage(error)}`);
    }
    const targetWatcherRuntime = targetWatcher as DirectLocalDockerWatcher;
    if (normalizeNonEmptyString(targetWatcherRuntime.agent)) {
      throw new Error('Infrastructure helper updates are unsupported for agent-owned watchers');
    }
    if (
      normalizeNonEmptyString(targetWatcherRuntime.configuration?.host) &&
      !this.findDockerSocketBind(context.currentContainerSpec)
    ) {
      throw new Error('Infrastructure helper updates are unsupported for remote Docker watchers');
    }
    const directRuntime = await this.resolveAuthoritativeLocalDockerRuntime();
    const proxyRuntime = directRuntime
      ? undefined
      : await this.resolveTcpWatcherLocalRuntime(targetWatcherRuntime);
    const localRuntime = directRuntime ?? proxyRuntime!;
    const stableDockerApi = localRuntime.dockerApi as SelfUpdateDockerApi;
    if (
      typeof stableDockerApi.createContainer !== 'function' ||
      typeof stableDockerApi.getContainer !== 'function'
    ) {
      throw new Error('Infrastructure helper update requires stable local Docker control');
    }
    const targetId = context.currentContainerSpec?.Id;
    const targetName = context.currentContainerSpec?.Name?.replace(/^\/+/, '');
    const targetInspect = await this.inspectInfrastructureTarget(stableDockerApi, targetId);
    const inspectedName =
      typeof targetInspect.Name === 'string' ? targetInspect.Name.replace(/^\/+/, '') : '';
    if (targetInspect.Id !== targetId || inspectedName !== targetName) {
      throw new Error('Infrastructure target identity does not match the local Docker daemon');
    }
    if (proxyRuntime) {
      assertWatcherHostSurvivesRename(
        targetWatcherRuntime.configuration?.host,
        inspectedName,
        targetInspect,
        proxyRuntime.controllerNetworks,
      );
    }
    const controllerSettings =
      proxyRuntime?.controllerSettings ??
      (await this.resolveControllerHelperSettings(stableDockerApi, localRuntime.identity.id));
    return {
      dockerApi: stableDockerApi,
      networkMode: `container:${localRuntime.identity.id}`,
      ...controllerSettings,
    };
  }

  isInfrastructureUpdate(container) {
    return this.selfUpdateOrchestrator.isInfrastructureUpdate(container);
  }

  findDockerSocketBind(spec) {
    return this.selfUpdateOrchestrator.findDockerSocketBind(spec);
  }

  getSelfUpdateFinalizeUrl() {
    const serverConfiguration = getServerConfiguration() as {
      port?: unknown;
    };
    if (
      typeof serverConfiguration?.port !== 'number' ||
      !Number.isInteger(serverConfiguration.port) ||
      serverConfiguration.port <= 0
    ) {
      throw new Error(
        `Self-update finalize URL requires a valid server port; got ${String(serverConfiguration?.port)}`,
      );
    }
    const port = serverConfiguration.port;
    // This callback stays on loopback within the local Drydock process boundary.
    // Keep it on plain HTTP so we do not need to weaken TLS verification for a
    // localhost-only helper callback.
    return `http://127.0.0.1:${port}/api/v1/internal/self-update/finalize`;
  }

  getSelfUpdateFinalizeSecret(operationId: string) {
    return getSelfUpdateFinalizeSecretForOperation(operationId);
  }

  async prepareSelfUpdateOperation(context, container, _logContainer, runtimeContext?: unknown) {
    return preparePersistedSelfUpdateOperation({
      container,
      context,
      triggerName: this.getId(),
      runtimeContext,
      isCurrentProcess: this.isSelfUpdate(container),
    });
  }

  async executeSelfUpdate(
    context,
    container,
    logContainer,
    operationId?: string,
    _runtimeContext?: unknown,
  ) {
    return this.selfUpdateOrchestrator.execute(context, container, logContainer, operationId);
  }

  async pullAndBindSpecialUpdateImage(context, container, logContainer) {
    await this.pullImage(
      context.dockerApi,
      context.auth,
      context.newImage,
      logContainer,
      container,
    );
    return this.bindPulledImageIdentity(
      context.dockerApi,
      context.newImage,
      container,
      logContainer,
    );
  }

  async maybeNotifySelfUpdate(container, logContainer, operationId?: string) {
    await this.selfUpdateOrchestrator.maybeNotify(container, logContainer, operationId);
  }

  async markSelfUpdateOperationFailed(operationId: string, lastError: string): Promise<void> {
    markSelfUpdateOperationFailedFromStore(operationId, lastError);
  }

  async markSelfUpdateOperationSkipped(operationId: string): Promise<void> {
    markSelfUpdateOperationSkippedFromStore(operationId);
  }

  async finalizeObservedHelperOperation(
    operationId: string,
    status: 'succeeded' | 'rolled-back' | 'failed',
    lastError?: string,
  ): Promise<void> {
    const operation =
      status === 'succeeded'
        ? updateOperationStore.markOperationTerminal(operationId, {
            status: 'succeeded',
            phase: 'succeeded',
          })
        : status === 'rolled-back'
          ? updateOperationStore.markOperationTerminal(operationId, {
              status: 'rolled-back',
              phase: 'rolled-back',
              ...(lastError ? { lastError } : {}),
            })
          : updateOperationStore.markOperationTerminal(operationId, {
              status: 'failed',
              phase: 'failed',
              ...(lastError ? { lastError } : {}),
            });
    if (!operation || operation.status !== status) {
      throw new Error(`Failed to durably finalize observed helper operation ${operationId}`);
    }
    await saveStore();
  }

  async persistSecurityState(container, securityPatch: SecurityStatePatch, logContainer) {
    await this.getSecurityGate().persistSecurityState(container, securityPatch, logContainer);
  }

  async maybeScanAndGateUpdate(context, container, logContainer) {
    await this.getSecurityGate().maybeScanAndGateUpdate(context, container, logContainer);
  }

  async isScanGateActive(container): Promise<boolean> {
    return this.getSecurityGate().isScanGateActive(container, this.log);
  }

  async verifySignaturePreUpdate(context, container, logContainer) {
    await this.getSecurityGate().verifySignaturePreUpdate(context, container, logContainer);
  }

  async scanAndGatePostPull(context, container, logContainer, options?) {
    await this.getSecurityGate().scanAndGatePostPull(context, container, logContainer, options);
  }

  /**
   * Resolve the pulled image to an immutable `repo:tag@sha256:...` reference and
   * decide whether the post-pull security gate can run against it. A registry
   * retag between the pull and the replacement would otherwise let a different
   * image be verified, scanned and deployed than the one that was pulled.
   * Returns `skipSecurityGate` only under availability policy `warn`, where the
   * caller records the skip and continues without scanning the mutable tag.
   */
  async bindPulledImageIdentity(
    dockerApi: PulledImageInspectApi,
    imageReference: string,
    container,
    logContainer: { info: (msg: string) => void; warn: (msg: string) => void },
    options?: PulledImageIdentityOptions,
  ): Promise<PulledImageIdentityBinding> {
    const outcome = await this.capturePulledImageIdentity(
      dockerApi,
      imageReference,
      container,
      logContainer,
      options,
    );
    if (outcome.unboundWarn) {
      this.recordUnboundSecurityWarning(container, outcome.reason);
      return { skipSecurityGate: true };
    }
    return outcome.imageIdentity ? { imageIdentity: outcome.imageIdentity } : {};
  }

  protected async capturePulledImageIdentity(
    dockerApi: PulledImageInspectApi,
    imageReference: string,
    container,
    logContainer: { info: (msg: string) => void; warn: (msg: string) => void },
    options?: PulledImageIdentityOptions,
    bindingPolicyOverride?: 'required' | 'optional' | 'disabled',
    // Every container a shared compose preflight resolves this image for.
    replicas: readonly unknown[] = [],
  ): Promise<PulledImageIdentityOutcome> {
    const outcome = await this.resolvePulledImageIdentity(
      dockerApi,
      imageReference,
      container,
      logContainer,
      options,
      bindingPolicyOverride,
      replicas,
    );
    // Fast-lane and maturity admission each qualified one candidate digest, but the update
    // pulls by tag, so the digest that arrived must be that candidate.
    assertAdmittedDigest(container, outcome.imageIdentity, options !== undefined);
    // An approval that named a digest holds the install to that digest, whatever the tag is now.
    assertApprovedDigest(container, outcome.imageIdentity, options !== undefined);
    // An agent pulls by tag from its own record, so the digest that arrived must be the one
    // the controller dispatched.
    assertDispatchedDigest(container, outcome.imageIdentity, options !== undefined);
    return outcome;
  }

  /**
   * Whether going on with an unbound pull would leave a digest guard or a security
   * check with nothing to compare.
   */
  private isUnboundPullUnchecked(
    containers: readonly unknown[],
    bindingPolicy: 'required' | 'optional' | 'disabled',
    sharedPreflight: boolean,
  ): boolean {
    if (containers.some(isHeldToDigest)) {
      return true;
    }
    return sharedPreflight
      ? this.getActiveSecurityConfiguration() !== undefined
      : bindingPolicy !== 'disabled';
  }

  private async resolvePulledImageIdentity(
    dockerApi: PulledImageInspectApi,
    imageReference: string,
    container,
    logContainer: { info: (msg: string) => void; warn: (msg: string) => void },
    options?: PulledImageIdentityOptions,
    // Compose-file-once resolves one digest per service from a single,
    // arbitrarily-picked replica (DR-42), so that resolution must not apply
    // *that* replica's binding policy: `required` would abort the whole batch
    // over one container's label, and `disabled` would silently drop a bind
    // failure every other replica still needs to see. Overriding to `optional`
    // there gets the raw `{ imageIdentity | reason }` back without either
    // failure mode; each container then applies its own policy to that result.
    bindingPolicyOverride?: 'required' | 'optional' | 'disabled',
    replicas: readonly unknown[] = [],
  ): Promise<PulledImageIdentityOutcome> {
    const bindingPolicy =
      bindingPolicyOverride ?? (await this.getPostPullIdentityBindingPolicy(container));
    if (typeof dockerApi.getImage !== 'function') {
      return this.handleMissingPulledImageIdentity(
        container,
        bindingPolicy,
        'Docker image inspection is unavailable',
      );
    }

    let localImageId: string | undefined;
    try {
      const imageInspect = await readWithDeadline(
        dockerApi.getImage(imageReference).inspect(),
        `Inspect of image ${imageReference}`,
      );
      const imageId = imageInspect?.Id?.trim();
      localImageId = imageId;
      const imageWithoutDigest = imageReference.split('@', 1)[0];
      const parsedImage = parse(imageWithoutDigest);
      const referenceCandidates = this.getPulledImageRepositoryCandidates(parsedImage);
      // Stryker disable next-line ArrayDeclaration: a junk fallback entry has no "@", so the separator guard below drops it.
      const matchingRepoDigests = (imageInspect?.RepoDigests ?? []).filter((repoDigest) => {
        const separatorIndex = repoDigest.indexOf('@');
        // Stryker disable next-line ConditionalExpression,LogicalOperator,EqualityOperator,ArithmeticOperator,BlockStatement: an entry with no repo or no digest part still fails the checks after it, because the candidate list never holds an empty repo and the digest pattern needs at least one hex character.
        if (separatorIndex <= 0 || separatorIndex === repoDigest.length - 1) {
          return false;
        }
        const repo = repoDigest.substring(0, separatorIndex).toLowerCase();
        const digest = repoDigest.substring(separatorIndex + 1);
        return referenceCandidates.includes(repo) && /^sha256:[0-9a-f]+$/i.test(digest);
      });
      // Stryker disable next-line MethodExpression: the reference grammar's tag is \w-based, so a parsed tag never carries whitespace to trim.
      const tag = parsedImage.tag?.trim();
      // Which digest breaks a tie is the caller's to say. The update path has
      // the candidate the watcher resolved for this container; a rollback has
      // only what its backup captured, and reading the candidate here anyway
      // would pin the rollback to the manifest it is undoing (DR-64).
      const preferredDigest = options
        ? (options.preferredDigest ?? undefined)
        : container?.result?.digest;
      const matchingRepoDigest = await this.selectPulledRepoDigest(
        matchingRepoDigests,
        container,
        logContainer,
        { reference: imageReference, parsedImage, tag },
        { preferredDigest, callerPinned: Boolean(options) },
      );
      if (imageId && matchingRepoDigest && tag) {
        const separatorIndex = matchingRepoDigest.indexOf('@');
        const repo = matchingRepoDigest.substring(0, separatorIndex);
        const manifestDigest = matchingRepoDigest.substring(separatorIndex + 1);
        const imageIdentity = `${repo}:${tag}@${manifestDigest}`;
        logContainer.info(
          `Pinned pulled image ${imageReference} (local ${imageId}) to ${imageIdentity}`,
        );
        return { imageIdentity, unboundWarn: false };
      }
      if (imageId && matchingRepoDigest && imageReference.includes('@sha256:')) {
        return { imageIdentity: matchingRepoDigest, unboundWarn: false };
      }
    } catch (error: unknown) {
      if (isDockerReadTimeout(error)) {
        // A caller that named the image (`options`) is rolling back, and a shared compose
        // preflight (`bindingPolicyOverride`) speaks for every replica.
        if (
          options !== undefined ||
          this.isUnboundPullUnchecked(
            [container, ...replicas],
            bindingPolicy,
            bindingPolicyOverride !== undefined,
          )
        ) {
          throw error;
        }
        logContainer.warn(error.message);
      }
      return this.handleMissingPulledImageIdentity(
        container,
        bindingPolicy,
        getErrorMessage(error),
      );
    }

    return {
      ...this.handleMissingPulledImageIdentity(
        container,
        bindingPolicy,
        'Docker image inspection returned no local ID and matching manifest digest',
      ),
      localImageId,
    };
  }

  /**
   * Disambiguate multiple `RepoDigests` entries that match the pulled image's
   * repository. Docker never drops a stale entry: when a multi-arch index is
   * republished without touching this platform's layers, the local image ID
   * can carry both the old and the new manifest digest for the same repo
   * (`[repo@OLD, repo@NEW]`). Picking the wrong one pins the security gate,
   * cosign verification and the scan to a manifest that was never the one
   * gated for this update, while the operation still reports success.
   *
   * Prefers the digest the pulled reference itself names when it is
   * digest-pinned, then `tieBreak.preferredDigest`, the digest the caller
   * already knows describes this pull: the candidate the watcher resolved
   * during discovery on the update path, the backup record's captured digest
   * on a rollback. Falls back to a registry manifest lookup, which is cheap
   * when the same image was already resolved earlier in the same poll cycle
   * (BaseRegistry caches it).
   *
   * What happens when none of those answers depends on who asked. The update
   * path picks deterministically and logs every candidate, so the ambiguity is
   * visible instead of silently picked. A caller that named the image this
   * pull is for (`tieBreak.callerPinned`, the rollback path) gets nothing: a
   * lexicographic pick between manifests it has already said this pull is not
   * would deploy, gate and report one of them at random, so the image is left
   * unbound and the binding policy refuses or warns instead (DR-64).
   */
  protected async selectPulledRepoDigest(
    candidates: string[],
    container,
    logContainer: { info: (msg: string) => void; warn: (msg: string) => void },
    pulled: PulledImageReference,
    tieBreak: PulledDigestTieBreak,
  ): Promise<string | undefined> {
    if (candidates.length <= 1) {
      return candidates[0];
    }

    const digestOf = (repoDigest: string) => repoDigest.substring(repoDigest.indexOf('@') + 1);

    // A digest-pinned pull already names the manifest the daemon resolved, so
    // the reference outranks anything read off the still-running container.
    // Matching it here also keeps the digest out of the lookup below, which
    // would otherwise have to append it to a reference that already carries one.
    const referenceSeparatorIndex = pulled.reference.indexOf('@');
    if (referenceSeparatorIndex >= 0) {
      const referenceDigest = pulled.reference.substring(referenceSeparatorIndex + 1);
      const pinned = candidates.find((candidate) => digestOf(candidate) === referenceDigest);
      if (pinned) {
        return pinned;
      }
    }

    const { preferredDigest } = tieBreak;
    if (typeof preferredDigest === 'string' && /^sha256:[0-9a-f]+$/i.test(preferredDigest)) {
      const preferred = candidates.find((candidate) => digestOf(candidate) === preferredDigest);
      if (preferred) {
        return preferred;
      }
    }

    try {
      const lookupImage = this.buildPulledManifestLookupImage(container, pulled);
      if (lookupImage) {
        const registry = this.resolveRegistryManager(container, logContainer, {
          allowAnonymousFallback: true,
        });
        // Stryker disable next-line ConditionalExpression,LogicalOperator: a missing registry or lookup method throws a TypeError that the catch below swallows, same as skipping the call.
        if (registry && typeof registry.getImageManifestDigest === 'function') {
          const manifest = await registry.getImageManifestDigest(lookupImage);
          // Stryker disable next-line ConditionalExpression,OptionalChaining: a missing manifest or digest throws or matches nothing, and the catch below swallows it, same as skipping the lookup.
          if (typeof manifest?.digest === 'string') {
            const resolved = candidates.find(
              (candidate) => digestOf(candidate) === manifest.digest,
            );
            if (resolved) {
              return resolved;
            }
          }
        }
      }
    } catch {
      // Best-effort disambiguation only. Fall through to the deterministic pick.
    }

    const ambiguity = `Multiple manifest digests match the pulled image repository for ${container?.name}: [${candidates.join(', ')}]`;
    // Nothing here names the manifest that was pulled, and the caller pinned
    // this pull to an image none of these candidates has been shown to be.
    // Deploying whichever one sorts first is a coin flip the rollback contract
    // does not allow, so hand back nothing and let the policy decide (DR-64).
    if (tieBreak.callerPinned) {
      logContainer.warn(
        `${ambiguity}; none of them is the manifest this pull was pinned to, leaving the image unbound`,
      );
      return undefined;
    }
    const sorted = [...candidates].sort();
    const chosen = sorted[0];
    logContainer.warn(`${ambiguity}; picked ${chosen}`);
    return chosen;
  }

  /**
   * Build the image descriptor the fallback manifest lookup queries.
   *
   * `container.image` describes what the container is still *running*, so its
   * tag names a different manifest than the one that was just pulled on any
   * tag update, and on every rollback, where the reference is the backup's
   * older tag. Binding the security gate and the deployment to that manifest
   * gates an image nobody pulled, so repository and tag both come from the
   * pulled reference instead.
   *
   * A Docker reference carries neither the registry's v2 API URL nor its
   * credentials, so those stay on `container.image`, and the repository is
   * only taken from the reference while it sits under that same registry.
   * A repository from anywhere else would be queried against the wrong
   * endpoint with the wrong auth.
   *
   * Returns undefined for a digest-only `repo@sha256:...` pull. The reference
   * has already answered what that manifest is, and quietly querying the
   * container's own tag instead is the mis-binding this exists to prevent.
   */
  protected buildPulledManifestLookupImage(container, pulled: PulledImageReference) {
    if (!pulled.tag) {
      return undefined;
    }
    const containerImage = container.image;
    const repository = [pulled.parsedImage.domain, pulled.parsedImage.path]
      .filter(Boolean)
      .join('/');
    const registryPrefix = `${cleanRegistryUrl(containerImage.registry.url)}/`;
    const name = repository.startsWith(registryPrefix)
      ? repository.substring(registryPrefix.length)
      : containerImage.name;
    return { ...containerImage, name, tag: { ...containerImage.tag, value: pulled.tag } };
  }

  protected getPulledImageRepositoryCandidates(parsedImage: { domain?: string; path?: string }) {
    const path = parsedImage.path?.trim().toLowerCase();
    if (!path) {
      return [];
    }
    const domain = parsedImage.domain?.trim().toLowerCase();
    // `index.docker.io` is the legacy Docker Hub host: the daemon rewrites it to
    // `docker.io` before recording RepoDigests, so a reference pulled under that
    // alias has to be matched against the short Hub forms, not against itself.
    const isDockerHub =
      !domain ||
      domain === 'docker.io' ||
      domain === 'index.docker.io' ||
      domain === 'registry-1.docker.io';
    if (!isDockerHub) {
      return [`${domain}/${path}`];
    }
    const pathWithoutLibrary = path.startsWith('library/')
      ? path.substring('library/'.length)
      : path;
    return [
      path,
      pathWithoutLibrary,
      `docker.io/${path}`,
      `docker.io/${pathWithoutLibrary}`,
      `registry-1.docker.io/${path}`,
      `registry-1.docker.io/${pathWithoutLibrary}`,
    ];
  }

  protected handleMissingPulledImageIdentity(
    container,
    bindingPolicy: 'required' | 'optional' | 'disabled',
    reason: string,
  ): PulledImageIdentityOutcome {
    if (bindingPolicy === 'required') {
      throw new Error(
        `Unable to bind security gate to the pulled image for ${container.name}: ${reason}`,
      );
    }
    if (bindingPolicy === 'optional') {
      this.log.warn(
        `Unable to bind security gate to the pulled image for ${container.name}: ${reason}; proceeding without an immutable image reference`,
      );
      return { unboundWarn: true, reason };
    }
    return { unboundWarn: false };
  }

  protected recordUnboundSecurityWarning(container, reason = 'unknown binding error'): void {
    this.recordSecurityAudit(
      'security-scan-skipped',
      container,
      'error',
      `Security scan skipped because the pulled image could not be bound to an immutable digest; update allowed by DD_SECURITY_AVAILABILITY_POLICY=warn: ${reason}`,
    );
  }

  private getSecurityGateView() {
    return this.getSecurityGate() as {
      securityConfig?: {
        getSecurityConfiguration?: () => {
          enabled?: boolean;
          availabilityPolicy?: string;
          signature?: { verify?: boolean };
          gate?: { mode?: string };
        };
      };
      shouldRunSecurityGate?: (configuration: { enabled?: boolean }) => boolean;
      getEffectiveGateMode?: (
        container: unknown,
        configuration: {
          enabled?: boolean;
          availabilityPolicy?: string;
          signature?: { verify?: boolean };
          gate?: { mode?: string };
        },
      ) => Promise<string>;
    };
  }

  /** The security configuration, when it has a gate or a signature check to run at all. */
  private getActiveSecurityConfiguration() {
    const securityGate = this.getSecurityGateView();
    const securityConfiguration = securityGate.securityConfig?.getSecurityConfiguration?.();
    if (!securityConfiguration || securityConfiguration.enabled !== true) {
      return undefined;
    }
    if (
      securityGate.shouldRunSecurityGate &&
      !securityGate.shouldRunSecurityGate(securityConfiguration)
    ) {
      return undefined;
    }
    return securityConfiguration;
  }

  protected async getPostPullIdentityBindingPolicy(
    container,
  ): Promise<'required' | 'optional' | 'disabled'> {
    const securityGate = this.getSecurityGateView();
    const securityConfiguration = this.getActiveSecurityConfiguration();
    if (!securityConfiguration) {
      return 'disabled';
    }
    if (securityConfiguration.signature?.verify === true) {
      return 'required';
    }
    if ((await securityGate.getEffectiveGateMode?.(container, securityConfiguration)) === 'off') {
      return 'disabled';
    }
    return securityConfiguration.availabilityPolicy === 'warn' ? 'optional' : 'required';
  }

  /**
   * Public alias of {@link getPostPullIdentityBindingPolicy} for callers
   * outside this class, such as the manual rollback API in
   * `app/util/backup.ts`, which needs the same required/optional/disabled
   * decision to know whether an unresolvable rollback digest should refuse
   * the rollback or fall back to the mutable tag with a warning.
   */
  async getRollbackIdentityBindingPolicy(container): Promise<'required' | 'optional' | 'disabled'> {
    return this.getPostPullIdentityBindingPolicy(container);
  }

  async createTriggerContext(container, logContainer, _runtimeContext?: unknown) {
    const watcher = this.getWatcher(container);
    const { dockerApi } = watcher;

    logContainer.debug(`Get ${container.image.registry.name} registry manager`);
    const registry = this.resolveRegistryManager(container, logContainer, {
      allowAnonymousFallback: true,
    });

    const newImage = this.getNewImageFullName(registry, container);

    logContainer.debug(`Get ${container.image.registry.name} registry credentials`);
    const auth = await this.getPullAuthForReference(registry, container, newImage, logContainer);
    const currentContainer = await this.getCurrentContainer(dockerApi, container);

    if (!currentContainer) {
      logContainer.warn('Unable to update the container because it does not exist');
      return undefined;
    }

    const currentContainerSpec = await this.inspectContainer(currentContainer, logContainer);
    // Ahead of the pull, hooks and prune. A self update has a helper that brings Drydock back.
    if (!this.isSelfUpdate(container)) {
      const refusal = await getDrydockPidNamespaceRefusal(dockerApi, container.name, logContainer);
      if (refusal) {
        throw refusal;
      }
    }
    const currentImageLabels = await this.inspectImageLabels(
      dockerApi,
      currentContainerSpec?.Image ?? currentContainerSpec?.Config?.Image,
      logContainer,
      // Without them a compose service's inline configs are not copied into its replacement.
      mayHaveInlineConfigs(currentContainerSpec?.Config?.Labels),
    );
    return {
      dockerApi,
      registry,
      auth,
      newImage,
      // Signature verification runs in the post-pull gate so it verifies the
      // immutable reference that was actually pulled, not the mutable tag that
      // a registry retag could repoint between verification and creation.
      deferSignatureVerification: true,
      // Because the gate moved behind the pull, the pre-update hook and the
      // prune/backup step move behind the gate. Otherwise an image the gate is
      // about to reject would already have run an operator hook, deleted cached
      // images and written a rollback row.
      deferPreRuntimeUpdateLifecycle: true,
      currentContainer,
      currentContainerSpec,
      currentImageLabels,
    };
  }

  /**
   * Labels baked into an image, captured before the update replaces the
   * container. Container inspect merges these into `Config.Labels`, so the
   * compose file sync needs them to tell labels Compose set on the container
   * apart from labels an image author chose. Returns undefined when the image
   * cannot be inspected, which makes the sync skip rather than trust the labels.
   */
  async inspectImageLabels(
    dockerApi,
    imageRef: string | undefined,
    logContainer,
    mustAnswer = false,
  ): Promise<Record<string, string> | undefined> {
    if (!imageRef) {
      return undefined;
    }
    try {
      const imageInspect = await readWithDeadline(
        dockerApi.getImage(imageRef).inspect(),
        `Inspect of image ${imageRef}`,
      );
      return imageInspect?.Config?.Labels ?? {};
    } catch (e: unknown) {
      if (isDockerReadTimeout(e)) {
        if (mustAnswer) {
          throw e;
        }
        logContainer.warn(e.message);
      }
      logContainer.debug(
        `Unable to inspect image ${imageRef} for compose label provenance (${getErrorMessage(e)})`,
      );
      return undefined;
    }
  }

  /**
   * The image name a backup is stored under: the Docker-pullable reference
   * (e.g. "nginx"), not the internal registry-prefixed name
   * (e.g. "hub.public/library/nginx").
   */
  private getBackupImageName(registry, container): string {
    // A sentinel tag leaves just the base name: getImageFullName returns
    // "name:tag" and the tag is stored separately.
    return registry.getImageFullName(container.image, '__TAG__').replace(/:__TAG__$/, '');
  }

  insertContainerImageBackup(context, container) {
    const baseImageName = this.getBackupImageName(context.registry, container);
    backupStore.insertBackup({
      id: crypto.randomUUID(),
      containerId: container.id,
      containerName: container.name,
      containerIdentityKey: container.identityKey ?? deriveContainerIdentityKey(container),
      imageName: baseImageName,
      imageTag: container.image.tag.value,
      imageDigest: container.image.digest?.repo,
      timestamp: new Date().toISOString(),
      triggerName: this.getId(),
    });
  }

  resolveContainerBackupScope(container) {
    return createContainerBackupScope(container);
  }

  /** Drop the backup rows beyond the retention count. A dry run deletes none. */
  pruneContainerBackups(container, backupCount: number | undefined) {
    if (this.configuration.dryrun) {
      return;
    }
    backupStore.pruneOldBackups(this.resolveContainerBackupScope(container), backupCount);
  }

  /**
   * A compose file this trigger changed that no longer matches a container
   * recovery left on its old image. Only the compose trigger changes one first.
   */
  async describeComposeFileLeftover(
    _container,
    _targetImage: string | undefined,
    _oldImage: string | undefined,
  ): Promise<string | undefined> {
    return undefined;
  }

  /**
   * The post_start hooks of the container's service, for recovery to run after a restart.
   * Only Compose has any.
   */
  async resolveRecoveryPostStartHook(
    _container,
    _image: string | undefined,
  ): Promise<(() => Promise<boolean>) | undefined> {
    return undefined;
  }

  /**
   * A same-tag pull moves the original reference to the candidate, so restoring
   * from it would recreate the build that just failed. Returns options that pin
   * the restore to the old image ID unless the reference is known to still name
   * it. An ID Docker cannot create from then fails the restore.
   */
  async resolveRestoreRuntimeConfig(
    dockerApi,
    originalContainerSpec,
    originalImage: string,
    logContainer,
  ) {
    const originalImageId: string | undefined = originalContainerSpec.Image;
    if (!originalImageId || originalImage.includes('@')) {
      return undefined;
    }
    try {
      const original = await readWithDeadline(
        dockerApi.getImage(originalImage).inspect(),
        `Inspect of image ${originalImage}`,
      );
      if (original.Id === originalImageId) {
        return undefined;
      }
    } catch {
      // The reference no longer resolves locally: pin by ID.
    }
    return this.pinRestoreRuntimeConfig(
      dockerApi,
      originalContainerSpec,
      originalImageId,
      logContainer,
    );
  }

  private async pinRestoreRuntimeConfig(
    dockerApi,
    originalContainerSpec,
    originalImageId: string,
    logContainer,
  ) {
    const runtimeConfig = await this.runtimeConfigManager.getCloneRuntimeConfigOptions(
      dockerApi,
      originalContainerSpec,
      originalImageId,
      logContainer,
      // The old container is gone by now, so carry on as after any failed read.
      { pinTargetImage: true, tolerateReadTimeout: true },
    );
    return { ...runtimeConfig, targetImageId: originalImageId };
  }

  /** Recreate a removed container on its original image even if the tag moves during the create. */
  protected async recreateRemovedContainerOnOriginalImage(
    dockerApi,
    container,
    logContainer,
    {
      spec,
      image,
      explicitEndpointMacAddresses,
      inlineConfigs,
    }: {
      spec: Parameters<Docker['recreateContainer']>[1];
      image: string;
      explicitEndpointMacAddresses?: Record<string, string>;
      inlineConfigs?: InlineConfigSnapshot;
    },
  ): Promise<void> {
    // The Docker recreate: Dockercompose.recreateContainer rewrites the compose file.
    const recreate = (runtimeConfig?: RuntimeConfigOptions, requiredImageId?: string) =>
      Docker.prototype.recreateContainer.call(
        this,
        dockerApi,
        spec,
        image,
        container,
        logContainer,
        explicitEndpointMacAddresses,
        runtimeConfig,
        inlineConfigs,
        requiredImageId,
      );
    const pinned = await this.resolveRestoreRuntimeConfig(dockerApi, spec, image, logContainer);
    try {
      // Unpinned, the tag named the captured image a moment ago. A digest cannot move.
      await recreate(pinned, pinned || image.includes('@') ? undefined : spec.Image);
    } catch (error: unknown) {
      if (!(error instanceof CreatedImageMismatchError)) {
        throw error;
      }
      const candidate = getCreatedContainerCandidate<{
        remove: (options: object) => Promise<unknown>;
      }>(error)!;
      try {
        await candidate.remove({ force: true });
      } catch (removeError: unknown) {
        // The caller cleans up what the error carries.
        attachCreatedContainerCandidate(removeError, candidate);
        throw removeError;
      }
      await recreate(await this.pinRestoreRuntimeConfig(dockerApi, spec, spec.Image, logContainer));
    }
  }

  /**
   * Create a container Docker deleted when it stopped (AutoRemove) again from its spec, on
   * the image it ran, check that it stays up and point what shares its namespace at it.
   * Returns the containers that could not follow.
   */
  async rebuildRemovedContainer(
    dockerApi,
    spec,
    container,
    logContainer,
    {
      inlineConfigs,
      sharerRecord,
    }: { inlineConfigs?: InlineConfigSnapshot; sharerRecord?: SharerRecord },
  ) {
    await this.recreateRemovedContainerOnOriginalImage(dockerApi, container, logContainer, {
      spec,
      image: spec.Config.Image,
      inlineConfigs,
    });
    await verifyContainerStillRunning({
      container: dockerApi.getContainer(container.name),
      containerName: container.name,
      graceMs: this.postStartLivenessGraceMs,
      logger: logContainer,
    });
    return this.recreateSharedNamespaceDependents(
      dockerApi,
      spec.Id,
      container.name,
      logContainer,
      { container, record: sharerRecord, restored: true },
    );
  }

  async runPreRuntimeUpdateLifecycle(context, container, logContainer, _runtimeContext?: unknown) {
    if (this.configuration.dryrun) {
      return;
    }
    const { dockerApi, registry, keepImageIds } = context;

    if (this.configuration.prune) {
      const keep: [string[]?] = keepImageIds ? [keepImageIds] : [];
      await this.pruneImages(dockerApi, registry, container, logContainer, ...keep);
    }

    this.insertContainerImageBackup(context, container);
  }

  async executeContainerUpdate(
    context,
    container,
    logContainer,
    runtimeContext?: unknown,
    postPullHook?: (
      operationId: string,
      imageIdentity?: string,
      options?: PostPullHookOptions,
    ) => Promise<void>,
  ) {
    return this.containerUpdateExecutor.execute(
      context,
      container,
      logContainer,
      runtimeContext,
      postPullHook,
    );
  }

  /**
   * Perform the container update (pull, stop, recreate).
   * Subclasses (e.g. Dockercompose) override this to use their own runtime
   * mechanics while reusing the shared lifecycle orchestrator.
   */
  async performContainerUpdate(
    context,
    container,
    logContainer,
    runtimeContext?: unknown,
    postPullHook?: (
      operationId: string,
      imageIdentity?: string,
      options?: PostPullHookOptions,
    ) => Promise<void>,
  ) {
    const updated = await this.executeContainerUpdate(
      context,
      container,
      logContainer,
      runtimeContext,
      postPullHook,
    );
    /* v8 ignore next -- V8 mis-maps an import destructuring branch to this line */
    if (updated && container.updateKind?.kind === 'tag' && this.isRemoteWorkload(container)) {
      // The compose file lives on the remote host, and its path and service
      // come from labels the remote side reports. Never write a controller file.
      logContainer.debug(
        'Skipping compose file sync for a remote workload; the controller does not own its compose file',
      );
    } else if (updated && container.updateKind?.kind === 'tag') {
      await syncComposeFileTag({
        dockerApi: context.dockerApi,
        labels: context.currentContainerSpec?.Config?.Labels,
        imageLabels: context.currentImageLabels,
        newImage: context.newImage,
        logContainer,
      });
    }
    return updated;
  }

  /**
   * Close a dry run's operation from the provider. A provider that replaced
   * nothing resolves the lifecycle the same way a completed update does, so the
   * lifecycle wrapper would otherwise record it as applied.
   */
  protected markRequestedOperationDryRun(container, runtimeContext?: unknown): void {
    const operationId = getRequestedOperationId(container, runtimeContext);
    if (operationId) {
      updateOperationStore.markOperationTerminal(operationId, {
        status: 'succeeded',
        phase: 'dryrun',
      });
    }
  }

  getRollbackConfig(container) {
    return this.rollbackMonitor.getConfig(
      container,
      (this.configuration as { livenesswindow?: number } | undefined)?.livenesswindow,
    );
  }

  async maybeStartAutoRollbackMonitor(
    dockerApi,
    container,
    rollbackConfig,
    logContainer,
    ...replacement: [expectedContainerId?: string]
  ) {
    return this.rollbackMonitor.start(
      dockerApi,
      container,
      rollbackConfig,
      logContainer,
      ...replacement,
    );
  }

  /**
   * Lock keys serialising the update lifecycle for this container.
   * Subclasses extend this to add coarser-grained keys (e.g. compose project)
   * when their update touches shared state beyond the single container.
   */
  getUpdateLockKeys(container: { name: string; watcher: string }): string[] {
    return [buildContainerLockKey(container)];
  }

  /** A cancel closes an operation that is still queued; the update stops further on. */
  setOperationPhaseIfOpen(operationId: string, phase: 'scanning' | 'sbom-generating') {
    const status = updateOperationStore.getOperationById(operationId)?.status;
    if (status && status !== 'queued' && status !== 'in-progress') {
      return;
    }
    updateOperationStore.updateOperation(operationId, { phase });
  }

  /**
   * Close the requested operation after a failed update, unless something else
   * owns closing it. The caller rethrows the error.
   */
  private terminalizeFailedUpdate(
    error: unknown,
    container,
    requestedOperationId: string | undefined,
  ): void {
    const operation = requestedOperationId
      ? updateOperationStore.getOperationById(requestedOperationId)
      : undefined;

    if (!operation) {
      return;
    }

    if (operation.kind === 'self-update') {
      // Self-update terminalization is owned by the helper finalize callback.
      // If the outgoing process dies before that callback runs, startup
      // reconciliation will fail the orphaned active row on the next boot.
      return;
    }

    if (operation.phase === 'rollback-deferred') {
      // rollback-deferred is terminalized by the deferred reconciliation callback in the
      // normal case; if the process dies before that callback runs, startup reconciliation
      // will fail the orphaned active row on the next boot.
      return;
    }

    if (operation.status !== 'queued' && operation.status !== 'in-progress') {
      // Already terminalized by an inner handler or prior recovery path. The outer wrapper
      // must not rewrite completedAt/error fields by terminalizing the row a second time.
      return;
    }

    // Issue #410 Part C / #421 (outer catch): if the error looks like a
    // benign duplicate-update vanish (Docker 404, HTTP 409, compose "no
    // longer exists") AND either a recent succeeded op exists for the same
    // container name, OR another active operation is still in flight for
    // the same container and identity (issue #421 race), reclassify to
    // `expired` (silent) instead of `failed` (emits update-failed
    // notification).
    const composeRollbackPatch = getComposeRollbackTerminalPatch(error);
    if (composeRollbackPatch) {
      const pulledImage = (error as { composeRollbackOutcome: { attemptedImage?: string } })
        .composeRollbackOutcome.attemptedImage;
      updateOperationStore.markOperationTerminal(operation.id, composeRollbackPatch);
      // A cancelled update says nothing against its version.
      if (composeRollbackPatch.status === 'rolled-back' && !operation.cancelRequested) {
        const rollbackContainerId = getRollbackStateContainerId(operation, container);
        if (rollbackContainerId) {
          const { name, watcher, agent } = container;
          this.containerUpdateExecutor.persistRollbackState?.(
            { id: rollbackContainerId, name, watcher, agent },
            'rolled-back',
            {
              reason: composeRollbackPatch.rollbackReason ?? '',
              lastError: composeRollbackPatch.lastError,
              attempted: container,
              pulledImage,
            },
          );
        }
      }
    } else if (
      classifyDuplicateOpTerminalStatus(
        error,
        operation.containerIdentityKey,
        undefined,
        operation.id,
      ) === 'expired'
    ) {
      updateOperationStore.markOperationTerminal(operation.id, {
        status: 'expired',
        phase: 'expired',
        lastError: getErrorMessage(error),
      });
    } else {
      updateOperationStore.markOperationTerminal(operation.id, {
        status: 'failed',
        phase: 'failed',
        lastError: getErrorMessage(error),
      });
    }
  }

  /**
   * Shared per-container update lifecycle. Handles security scanning, hooks,
   * prune/backup preparation, backup pruning, rollback monitoring, and events.
   * Delegates the actual runtime update to `performContainerUpdate()` which
   * subclasses can override.
   */
  async runContainerUpdateLifecycle(
    container,
    runtimeContext?: unknown,
    options?: {
      lifecycleAlreadyAcquired?: boolean;
      selfUpdateClassification?: SelfUpdateClassification;
      onSelfUpdateOperationId?: (operationId: string, updated: boolean) => void;
    },
  ) {
    // Never replace a locally built image with the pulled upstream base.
    if (isLocalBuildContainer(container)) {
      throw new Error(LOCAL_BUILD_UPDATE_REFUSAL_MESSAGE);
    }
    const selfUpdateClassification =
      options?.selfUpdateClassification ?? (await this.classifySelfUpdate(container));
    if (selfUpdateClassification === 'indeterminate') {
      this.selfUpdateOrchestrator.clearSelfUpdateClassification(container);
      throw new Error('Drydock container identity is indeterminate; refusing unsafe update');
    }
    const selfUpdate = selfUpdateClassification === 'current';
    const exclusiveUpdate = selfUpdate || this.isInfrastructureUpdate(container);
    let exclusiveUpdateOperationId: string | undefined;
    const lifecycle = withContainerUpdateLocks(
      this.getUpdateLockKeys(container),
      async () => {
        // The update replaces the container a health or liveness monitor is
        // watching; a rollback queued behind this lock would undo this update.
        // A dry run replaces nothing, so the monitor keeps watching.
        if (!this.configuration.dryrun) {
          cancelRollbackMonitor(container);
        }
        const requestedOperationId = getRequestedOperationId(container, runtimeContext);
        try {
          const lifecycleResult: unknown = await this.updateLifecycleExecutor.run(
            container,
            runtimeContext,
          );
          let result: unknown = lifecycleResult;
          if (isSelfUpdateLifecycleResult(lifecycleResult)) {
            exclusiveUpdateOperationId = lifecycleResult.operationId;
            options?.onSelfUpdateOperationId?.(exclusiveUpdateOperationId, lifecycleResult.updated);
            result = lifecycleResult.updated;
          }
          if (result !== false && requestedOperationId) {
            const operation = updateOperationStore.getOperationById(requestedOperationId);
            if (
              operation &&
              operation.kind !== 'self-update' &&
              (operation.status === 'queued' || operation.status === 'in-progress')
            ) {
              updateOperationStore.markOperationTerminal(operation.id, {
                status: 'succeeded',
                phase: 'succeeded',
              });
            }
          }
          return result;
        } catch (error: unknown) {
          if (selfUpdate && error instanceof RetainSelfUpdateLifecycleError) {
            exclusiveUpdateOperationId = error.operationId;
            options?.onSelfUpdateOperationId?.(error.operationId, true);
          }
          this.terminalizeFailedUpdate(error, container, requestedOperationId);
          throw error;
        }
      },
      {
        bypassGlobalCap: exclusiveUpdate,
        exclusive: exclusiveUpdate,
        dockerHostKeys: [dockerHostKey(container.watcher, container.agent)],
        skipLifecycleGate: options?.lifecycleAlreadyAcquired === true,
        // Stryker disable next-line ConditionalExpression: skipUpdateLocks is only read when skipLifecycleGate is true, which is the same condition.
        skipUpdateLocks: options?.lifecycleAlreadyAcquired === true,
        retainExclusiveOnResult: (result) =>
          selfUpdate && result === true && exclusiveUpdateOperationId
            ? { operationId: exclusiveUpdateOperationId }
            : undefined,
        retainExclusiveOnError: (error) =>
          error instanceof RetainSelfUpdateLifecycleError
            ? { operationId: error.operationId }
            : undefined,
      },
    );
    try {
      return await lifecycle;
    } finally {
      this.selfUpdateOrchestrator.clearSelfUpdateClassification(container);
    }
  }

  /**
   * Update the container.
   *
   * The fan-out limit is DD_UPDATE_CONCURRENCY (default 1), or this action's
   * own DD_ACTION_DOCKER_<NAME>_CONCURRENCY override when set. This is the
   * single choke point where the docker action executes container updates
   * concurrently: every caller (triggerBatch()'s own fan-out, and
   * runAcceptedContainerUpdates()'s per-container dispatch for manual bulk
   * updates, dependency chains, and startup recovery) funnels through this
   * one method, so they all draw from the same permit pool.
   * Dockercompose.triggerBatch resolves the same value for its own
   * (compose-file-scoped) fan-out.
   * @param container the container
   * @returns {Promise<void>}
   */
  async trigger(container, runtimeContext?: unknown) {
    await this.runWithUpdatePermit(container, runtimeContext, () =>
      this.runContainerUpdateLifecycle(container, runtimeContext),
    );
  }

  private async runWithUpdatePermit(
    container,
    runtimeContext: unknown,
    update: () => Promise<unknown>,
  ): Promise<void> {
    const release = await this.acquireHostUpdatePermit([container]);
    try {
      // An operator can cancel while this update waits for a permit. The
      // cancel API already closed the operation, so just give the permit back.
      const requestedOperationId = getRequestedOperationId(container, runtimeContext);
      if (
        requestedOperationId &&
        updateOperationStore.isOperationCancelRequested(requestedOperationId)
      ) {
        return;
      }
      await update();
    } finally {
      release();
    }
  }

  /**
   * Recreate one container from a finished local build. The image is already on
   * the target engine, so nothing is pulled; the gates, hooks, backup and
   * follow-up work run as they do for a normal update.
   */
  async recreateFromBuild(
    container: Container,
    recreate: BuildRecreation,
    runtimeContext?: unknown,
  ): Promise<void> {
    await this.runWithUpdatePermit(container, runtimeContext, async () => {
      try {
        await this.runBuildRecreate(container, recreate, runtimeContext);
      } catch (error: unknown) {
        this.terminalizeFailedUpdate(
          error,
          container,
          getRequestedOperationId(container, runtimeContext),
        );
        throw error;
      }
    });
  }

  private async runBuildRecreate(
    container: Container,
    recreate: BuildRecreation,
    runtimeContext: unknown,
  ): Promise<void> {
    const logContainer = this.log.child({ container: fullName(container) });
    const { dockerApi } = this.getWatcher(container) as {
      dockerApi: Parameters<ContainerUpdateExecutor['executeBuiltImage']>[0] & {
        getImage: (name: string) => { get: () => Promise<NodeJS.ReadableStream> };
      };
    };
    const { tag, imageId } = recreate.plan;
    const previousImageId = container.image.id;
    // Hooks and the rollback monitor describe this image change, not whatever
    // the registry is offering the container.
    const change: Container = {
      ...container,
      result: undefined,
      updateKind: { kind: 'unknown', localValue: previousImageId, remoteValue: imageId },
    };
    // A backup row names an image to pull back later. A previous image with no
    // registry copy gets none; the in-place rollback still covers this update.
    const keepsBackup = hasRegistryCopy(container);
    let hookConfig: Awaited<ReturnType<Docker['buildHookConfig']>>;
    // What a recheck under the update lock requires of the scan only ever tightens.
    let scanRequired = false;
    // Unset until the scan step, then whether the built image passed it.
    let scanPassed: boolean | undefined;
    const recheck = async () => {
      const required = await recreate.recheck();
      scanRequired ||= required;
      if (scanRequired && scanPassed === false) {
        throw new Error('The built image has to be scanned now, and it has not passed a scan');
      }
    };
    const verifyAndPrepare = async (operationId: string) => {
      hookConfig = await this.buildHookConfig(change, { dockerApi });
      this.recordHookConfigurationAudit(change, hookConfig);
      const securityContext = {
        dockerApi,
        newImage: tag,
        auth: undefined,
        localImage: {
          imageId,
          exportImage: (abortSignal?: AbortSignal) =>
            exportDockerImage(dockerApi.getImage(imageId), abortSignal),
        },
      };
      await this.verifySignaturePreUpdate(securityContext, container, logContainer);
      scanPassed = false;
      await this.scanAndGatePostPull(securityContext, container, logContainer, {
        operationId,
        setPhase: (phase: 'scanning' | 'sbom-generating') => {
          updateOperationStore.updateOperation(operationId, { phase });
        },
        builtImage: {
          scanRequired,
          onScanPassed: () => {
            scanPassed = true;
          },
        },
      });
      await this.runPreUpdateHook(change, hookConfig, logContainer);
      if (keepsBackup) {
        const registry = this.resolveRegistryManager(container, logContainer, {
          allowAnonymousFallback: true,
        });
        await this.runPreRuntimeUpdateLifecycle(
          { dockerApi, registry, keepImageIds: [imageId, previousImageId] },
          container,
          logContainer,
        );
      }
    };
    const pruneOldBackups = () =>
      this.pruneContainerBackups(container, this.configuration.backupcount);

    // Run under the update lock: a later recreation must not replace the container
    // between the hook, the monitor and the prune.
    const afterReplace = async (replacementId: string) => {
      await this.runPostUpdateHook(change, hookConfig, logContainer);
      // No old image cleanup: it goes by tag, and the tag now names the new image.
      if (keepsBackup) {
        // The replacement is in place, so failing to watch it does not fail the update.
        await this.maybeStartAutoRollbackMonitor(
          dockerApi,
          change,
          this.getRollbackConfig(container),
          logContainer,
          replacementId,
        ).catch((error: unknown) => {
          logContainer.warn(
            `Unable to start rollback monitoring for ${container.name}: ${getErrorMessage(error)}`,
          );
        });
      }
      pruneOldBackups();
    };

    try {
      await this.containerUpdateExecutor.executeBuiltImage(
        dockerApi,
        container,
        logContainer,
        { ...recreate, recheck, verifyAndPrepare, afterReplace },
        runtimeContext,
      );
    } catch (error: unknown) {
      try {
        pruneOldBackups();
      } catch (pruneError: unknown) {
        logContainer.warn(
          `Failed to prune old backups after update failure for ${container.name}: ${getErrorMessage(pruneError)}`,
        );
      }
      throw error;
    }
  }

  /**
   * Update the containers. Concurrency is bounded by trigger()'s own
   * persistent semaphore, so this fan-out needs no limiter of its own.
   * @param containers
   * @returns {Promise<unknown[]>}
   */
  async triggerBatch(
    containers,
    runtimeContext?: unknown,
    waitForAllOnError = false,
  ): Promise<unknown[]> {
    return this.finishUpdateBatch(
      containers.map((container) =>
        runtimeContext === undefined
          ? this.trigger(container)
          : this.trigger(container, runtimeContext),
      ),
      waitForAllOnError,
    );
  }

  protected async finishUpdateBatch<T>(
    updates: Promise<T>[],
    waitForAllOnError: boolean,
  ): Promise<T[]> {
    const batch = Promise.all(updates);
    if (!waitForAllOnError) {
      return batch;
    }
    try {
      return await batch;
    } catch (error) {
      await Promise.allSettled(updates);
      throw error;
    }
  }
}

export default Docker;
