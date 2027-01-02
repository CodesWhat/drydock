import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import yaml from 'yaml';
import { getCrossHostOrderingEnabled } from '../../../configuration/index.js';
import {
  buildDependencyGraph,
  buildDependentsByDependency,
  collectTransitiveDependents,
  topologicalSort,
} from '../../../dependencies/dependency-graph.js';
import { sanitizeLogParam } from '../../../log/sanitize.js';
import {
  type Container,
  type ContainerImage,
  hasRawUpdate,
  isLocalBuildContainer,
  LOCAL_BUILD_UPDATE_REFUSAL_MESSAGE,
} from '../../../model/container.js';
import type Registry from '../../../registries/Registry.js';
import { getPullAuthIfServed } from '../../../registries/registry-binding.js';
import { getState } from '../../../registry/index.js';
import { resolveConfiguredPath, resolveConfiguredPathWithinBase } from '../../../runtime/paths.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { dockerHostKey } from '../../../updates/docker-host-activity.js';
import {
  verifyContainerStillRunning,
  verifyReplacementStillRunning,
} from '../../../updates/post-start-liveness.js';
import {
  buildComposeFileLockKeys,
  buildComposeProjectLockKey,
  withContainerUpdateLocks,
} from '../../../updates/update-locks.js';
import { getErrorMessage } from '../../../util/error.js';
import { sleep } from '../../../util/sleep.js';
import type { RuntimeConfigOptions } from '../docker/ContainerRuntimeConfigManager.js';
import {
  buildContainerUpdateVersionFields,
  type ContainerReplacement,
  getHealthGateTimeoutMs,
  HEALTH_GATE_ROLLBACK_REASON,
  healthGateRollbackNotice,
  type ReplacementProgress,
} from '../docker/ContainerUpdateExecutor.js';
import {
  captureInlineConfigs,
  type InlineConfigSnapshot,
  resolveInlineConfigTargets,
  restoreInlineConfigs,
} from '../docker/compose-inline-configs.js';
import {
  attachCreatedContainerCandidate,
  cleanupCreatedContainerCandidate,
  getCreatedContainerCandidate,
} from '../docker/created-container-candidate.js';
import Docker, {
  type DockerContainerHandle,
  type DockerTriggerConfiguration,
} from '../docker/Docker.js';
import {
  isDockerReadTimeout,
  readWithDeadline,
  retryStalledRead,
} from '../docker/docker-read-deadline.js';
import { assertAdmittedDigest } from '../docker/fast-lane-guard.js';
import { assertVisibleCreateConfig } from '../docker/redacted-create-config.js';
import { recordDependentFailures } from '../docker/rollback-operation.js';
import { clearUpdateRollback } from '../docker/rollback-state.js';
import {
  getDrydockPidNamespaceRefusal,
  recordSharedNamespaceSharers,
  type SharerRecord,
} from '../docker/SharedNamespaceDependents.js';
import type { PostPullHookOptions } from '../docker/UpdateLifecycleExecutor.js';
import { getRequestedOperationId } from '../docker/update-runtime-context.js';
import {
  ComposeEnvTagError,
  type ComposeEnvTagResult,
  extractImageTag,
  refuseDigestOnlyEnvTagUpdate,
  resolveComposeEnvTagUpdate,
  resolveContainedComposeEnvFile,
} from './ComposeEnvTag.js';
import { type ComposeEnvTagStageResult, stageComposeEnvTagUpdate } from './ComposeEnvTagWrite.js';
import ComposeFileLockManager from './ComposeFileLockManager.js';
import { copyComposeFileMetadata } from './ComposeFileMetadata.js';
import ComposeFileParser, {
  COMPOSE_CACHE_MAX_ENTRIES,
  updateComposeServiceImageInText,
  updateComposeServiceImagesInText,
  YAML_MAX_ALIAS_COUNT,
} from './ComposeFileParser.js';
import { expandComposeFilesWithIncludes } from './ComposeIncludes.js';
import {
  COMPOSE_ESCAPED_DOLLAR,
  getComposeInterpolationVariables as getComposeImageInterpolationVariables,
} from './ComposeInterpolation.js';
import { resolveExplicitComposeMacAddresses } from './ComposeMacIntent.js';
import {
  getSelfContainerIdentifier as getRuntimeSelfContainerIdentifier,
  getSelfContainerBindMounts,
  isWindowsDrivePath,
  mapComposePathToContainerBindMount as mapComposePathThroughBindMounts,
  parseHostToContainerBindMount as parseHostContainerBindMount,
} from './ComposePathBindMounts.js';
import PostStartExecutor, {
  normalizePostStartEnvironmentValue,
  normalizePostStartHooks,
} from './PostStartExecutor.js';

const COMPOSE_RENAME_MAX_RETRIES = 5;
const COMPOSE_RENAME_RETRY_MS = 200;
const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';
const COMPOSE_PROJECT_CONFIG_FILES_LABEL = 'com.docker.compose.project.config_files';
const COMPOSE_PROJECT_WORKING_DIR_LABEL = 'com.docker.compose.project.working_dir';
const COMPOSE_DIRECTORY_FILE_CANDIDATES = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
];
/**
 * Per-resolution state threaded through the label readers (DR-127).
 * `rejectedLabelPaths` records paths containment dropped, which suppresses the
 * trigger's default file. `runtimeDefaultComposeFilePath` is the compose file
 * the trigger actually resolves to, which for a directory-form `file` is not
 * the configured value itself; the issue #365 tail comparison needs the
 * resolved name, and only an async caller can produce it.
 */
type ComposeLabelResolutionContext = {
  rejectedLabelPaths: string[];
  runtimeDefaultComposeFilePath: string | null;
  /**
   * Whether a containment rejection or a mount-prefix substitution is logged.
   * Off for trigger affinity checks, which run per container on every trigger
   * lookup and would otherwise repeat the warn the read path already emits.
   */
  logRejections: boolean;
};

const ROOT_MODE_BREAK_GLASS_HINT =
  'use socket proxy or adjust file permissions/group_add; break-glass root mode requires DD_RUN_AS_ROOT=true + DD_ALLOW_INSECURE_ROOT=true';
interface DockercomposeTriggerConfiguration extends DockerTriggerConfiguration {
  file?: string;
  backup: boolean;
  composeFileLabel: string;
  reconciliationMode: 'warn' | 'block' | 'off';
  digestPinning: boolean;
  composeFileOnce: boolean;
  /** Opt-in: write the updated compose file (or env file) and stop, recreating nothing. */
  fileOnly: boolean;
  mountPrefixFallback: boolean;
  /** Opt-in env file an interpolated image tag is read from (and, later, written to). */
  envfile?: string;
}

interface DockerApiLike {
  modem: {
    socketPath: string;
  };
  info?: () => Promise<{
    Architecture?: unknown;
  }>;
  getContainer: (containerName: string) => {
    inspect: () => Promise<{
      State?: {
        Running?: boolean;
      };
      Config?: {
        Labels?: Record<string, string>;
      };
      HostConfig?: {
        Binds?: string[];
      };
    }>;
    exec: (options: unknown) => Promise<{
      start: (options: { Detach: boolean; Tty: boolean }) => Promise<{
        once?: (event: string, callback: (error?: unknown) => void) => void;
        removeListener: (event: string, callback: (error?: unknown) => void) => void;
        resume?: () => void;
      }>;
      inspect: () => Promise<{
        ExitCode?: number;
      }>;
    }>;
  };
  getImage?: (imageRef: string) => {
    inspect: () => Promise<{
      Id?: string;
      RepoDigests?: string[];
      Architecture?: string;
      Os?: string;
    }>;
  };
}

type ContainersByComposeFileEntry = {
  composeFile: string;
  composeFiles: string[];
  containers: ComposeContainerReference[];
};

type HostToContainerBindMount = {
  source: string;
  destination: string;
};

type ComposeContainerReference = {
  id?: unknown;
  name?: string;
  labels?: Record<string, string>;
  watcher?: string;
  agent?: string;
  // Optional dependency-ordering fields (v1.7 Phase 6.1, #219). Not declared
  // by every caller of this narrowed reference type, but the underlying
  // watcher-discovered Container objects always carry them (resolved by
  // container-init.ts / compose-dependency-resolver.ts) — declaring them
  // here is a type-level-only change, see sortMappingsByDependencyOrder.
  dependsOn?: string[];
  dependsOnSource?: 'label' | 'compose';
  dependsOnAction?: 'update' | 'restart';
};

type RuntimeUpdateContainerReference = {
  image?: {
    tag?: {
      value?: string;
    };
  };
  result?: {
    digest?: unknown;
    channelMaturity?: {
      lag?: boolean;
    };
  };
  updateKind?: {
    kind?: string;
    remoteValue?: unknown;
  };
};

type RegistryImageContainerReference = {
  image: {
    registry: {
      name: string;
      url?: string;
    };
    tag: {
      value: string;
    };
  };
};

type RegistryPullAuth = Awaited<ReturnType<Registry['getAuthPull']>>;
type ComposeRuntimeContext = {
  dockerApi?: unknown;
  auth?: RegistryPullAuth;
  newImage?: string;
  imageIdentity?: string;
  /**
   * The local image ID the compose-file-once preflight's pull resolved to,
   * recorded only when the daemon could not bind that pull to a manifest
   * digest. Every replica of the service is then created from this exact
   * image instead of from the mutable tag (DR-54).
   */
  pulledImageId?: string;
  /**
   * Write-back for an image ID a runtime refresh resolved after the
   * compose-file-once preflight could not. Later replicas of the service read
   * the preflight's context, so a recovery that stays local to one replica
   * leaves the next one resolving the mutable tag again, and a tag that moves
   * mid-batch then splits the service with each replica passing its own
   * check against its own image (DR-54).
   */
  onPulledImageIdResolved?: (pulledImageId: string) => void;
  securityGateUnboundWarn?: boolean;
  securityGateUnboundReason?: string;
  securityGateUnboundWarnRecorded?: boolean;
  operationId?: string;
  registry?: unknown;
  /**
   * Which digest breaks a tie when the daemon records several `RepoDigests`
   * for the pulled repository, set only by a caller that names the image this
   * refresh deploys. `null` means "no preference, and do not fall back to the
   * update candidate's digest": a rollback pulls the image its backup
   * retained, which the candidate describes nothing about, so an unresolvable
   * tie is left unbound rather than picked (DR-64). Left undefined by the
   * update paths, which keep the candidate tie-break.
   */
  preferredDigest?: string | null;
};

/**
 * The post-pull gate fields `capturePulledImageIdentity()` computes inside
 * the compose-file-once preflight (`buildComposeFileOnceRuntimeContextByService()`)
 * or the ordinary runtime refresh (`refreshComposeServiceWithDockerApi()`):
 * which digest to gate against, and whether the gate had to be skipped with a
 * warning instead. `trigger()` and `triggerBatch()` accept an `unknown`
 * runtime-context argument from their callers — the agent trigger API
 * whitelists its own context to `{ operationIds }`, and every other caller is
 * internal, so this was flagged as CWE-693 and refuted only on that
 * unreachability basis. A value shaped like this arriving through that
 * argument must still never decide the gate: it picks which image gets
 * verified and scanned, and whether that happens at all.
 * `sanitizeComposeCallerRuntimeContext()` strips these exact keys from the
 * caller's argument at the `trigger()`/`triggerBatch()` boundary, before it is
 * merged into any service's runtime context, so nothing downstream of that
 * boundary can receive them from a caller (DR-52).
 */
type ComposeInternalGateOutcome = Pick<
  ComposeRuntimeContext,
  | 'imageIdentity'
  | 'securityGateUnboundWarn'
  | 'securityGateUnboundReason'
  | 'securityGateUnboundWarnRecorded'
>;

const COMPOSE_INTERNAL_GATE_OUTCOME_KEYS: (keyof ComposeInternalGateOutcome)[] = [
  'imageIdentity',
  'securityGateUnboundWarn',
  'securityGateUnboundReason',
  'securityGateUnboundWarnRecorded',
];

/**
 * Strip the internal-only gate outcome keys (see `ComposeInternalGateOutcome`)
 * from a caller-supplied runtime context. Called once, at the
 * `trigger()`/`triggerBatch()` boundary, on the raw `unknown` argument those
 * public entries accept, so every merge downstream of it is safe by
 * construction rather than by each call site remembering to filter.
 */
function sanitizeComposeCallerRuntimeContext(runtimeContext: unknown): unknown {
  if (!runtimeContext || typeof runtimeContext !== 'object') {
    return runtimeContext;
  }
  const candidate = runtimeContext as Record<string, unknown>;
  if (!COMPOSE_INTERNAL_GATE_OUTCOME_KEYS.some((key) => key in candidate)) {
    return runtimeContext;
  }
  const sanitized: Record<string, unknown> = { ...candidate };
  for (const key of COMPOSE_INTERNAL_GATE_OUTCOME_KEYS) {
    delete sanitized[key];
  }
  return sanitized;
}

type ComposeHookConfig = Awaited<ReturnType<Docker['buildHookConfig']>>;

type ComposeUpdateLifecycleContext = {
  composeFile: string;
  service: string;
  serviceDefinition?: unknown;
  composeFiles?: string[];
  composeFileOnceApplied?: boolean;
  onRuntimeUpdateApplied?: () => void;
  /** The operator cancelled before anything was replaced. */
  onRuntimeUpdateCancelled?: () => void;
  skipPull?: boolean;
  runtimeContext?: ComposeRuntimeContext;
  postPullGateCompleted?: boolean;
  /**
   * The hook configuration the batch preflight resolved for this container,
   * provenance check included. The lifecycle runs its hooks from this rather
   * than resolving it again, so the check has one answer per container and it
   * is the one given before the batch touched anything (SEC-27). It sits on
   * the lifecycle context itself and never under `runtimeContext`, which is
   * where a caller's argument is merged in: a hook configuration names the
   * commands that run, so it must not be something a caller can supply.
   */
  hookConfig?: ComposeHookConfig;
};

type ComposeRuntimeUpdateMapping = {
  service: string;
  container: ComposeContainerReference &
    RuntimeUpdateContainerReference &
    RegistryImageContainerReference;
};

type ComposeRuntimeRefreshOptions = {
  shouldStart?: boolean;
  skipPull?: boolean;
  forceRecreate?: boolean;
  composeFiles?: string[];
  runtimeContext?: ComposeRuntimeContext;
  /** The refresh is part of a rollback. */
  restoring?: boolean;
  /** The id the caller inspected. A different container found here is left alone. */
  expectedContainerId?: string;
  /** Called once nothing can refuse any more, before anything is stopped or removed. */
  onStop?: () => void;
  postPullHook?: (
    operationId: string,
    imageIdentity?: string,
    options?: PostPullHookOptions,
  ) => Promise<void>;
};

/** A compose service's container being replaced, and what its replacement is made from. */
type ComposeReplacement = ContainerReplacement & {
  dockerApi: any;
  container: any;
  logContainer: any;
  shouldStart: boolean;
  restoring?: boolean;
  newImage: string;
  cloneRuntimeConfigOptions: any;
  expectedImageId: string | undefined;
  preflightedServiceIdentity: boolean;
  originalImage: string;
  explicitEndpointMacAddresses: Record<string, string>;
  inlineConfigs?: InlineConfigSnapshot;
  sharerRecord?: SharerRecord;
  onStop?: () => void;
};

type ComposePostStartHook = {
  /** Resolves to whether any hook ran. */
  run: () => Promise<boolean>;
  /** The run against the replacement; a failure is reported once the refresh is done. */
  replacementRun?: Promise<boolean>;
};

/**
 * What `assertReplacementContainerImage` hands back when a moved tag was kept
 * under `DD_SECURITY_AVAILABILITY_POLICY=warn` instead of thrown over. The
 * caller records the audit row itself, once the recreate the container came
 * from has actually succeeded.
 */
type KeptMovedTagAudit = {
  details: string;
};

/**
 * The default reason for a failed Compose runtime refresh.
 */
const COMPOSE_RUNTIME_REFRESH_ROLLBACK_REASON = 'compose_runtime_refresh_failed';

type ComposeRollbackOutcome = {
  status: 'rolled-back' | 'rollback-failed';
  phase: 'rolled-back' | 'rollback-failed';
  rollbackReason:
    | typeof COMPOSE_RUNTIME_REFRESH_ROLLBACK_REASON
    | typeof HEALTH_GATE_ROLLBACK_REASON;
  lastError: string;
  /** The reference the replacement was created from. */
  attemptedImage?: string;
};

type StoredUpdateOperation = NonNullable<ReturnType<typeof updateOperationStore.getOperationById>>;

type ComposeRollbackError = Error & {
  composeRollbackOutcome?: ComposeRollbackOutcome;
};

function hasDefinedComposeRuntimeContextValue(runtimeContext: ComposeRuntimeContext): boolean {
  return Object.values(runtimeContext).some((value) => value !== undefined);
}

/**
 * Layer a compose-file-once service's preflight context (pulled image, auth,
 * bound identity) over the runtime context the caller requested, leaving the
 * context undefined when there is neither.
 */
function mergeComposeFileOnceRuntimeContext(
  requestedRuntimeContext: Record<string, unknown> | undefined,
  composeFileOnceRuntimeContext: ComposeRuntimeContext | undefined,
): ComposeRuntimeContext | undefined {
  if (!composeFileOnceRuntimeContext && !requestedRuntimeContext) {
    return undefined;
  }
  return {
    ...(requestedRuntimeContext || {}),
    ...(composeFileOnceRuntimeContext || {}),
  };
}

/**
 * A compose file left holding the candidate image because its restore failed
 * needs manual repair, so the restore failure travels with the error the
 * caller records rather than only reaching the log (DR-47). The original error
 * object is kept whenever there is one, so rollback details already attached
 * to it survive.
 */
function withComposeRestoreFailure(runtimeError: unknown, restoreError: unknown): unknown {
  const restoreDetail = `compose file restore failed: ${getErrorMessage(restoreError)}`;
  if (runtimeError instanceof Error) {
    runtimeError.message = `${runtimeError.message} (${restoreDetail})`;
    return runtimeError;
  }
  // A non-Error rejection has to be replaced rather than amended, so carry the
  // original across: the compose rollback outcome is what tells a caller the
  // container was restored, and losing it would downgrade the report.
  const replacement: Error & { composeRollbackOutcome?: unknown } = new Error(
    `${getErrorMessage(runtimeError)} (${restoreDetail})`,
    { cause: runtimeError },
  );
  const composeRollbackOutcome = isPlainObject(runtimeError)
    ? runtimeError.composeRollbackOutcome
    : undefined;
  if (composeRollbackOutcome !== undefined) {
    replacement.composeRollbackOutcome = composeRollbackOutcome;
  }
  return replacement;
}

/**
 * Collect the distinct update-operation ids requested for a set of compose
 * runtime mappings. Several replicas of one service can share a mapping list,
 * so the set is what callers want rather than one entry per container.
 */
/**
 * Whether a stored operation is the record this provider's rollback just wrote
 * for `container`. An update request for a single container carries a bare
 * `operationId` that every mapping in the batch resolves to, so the id alone
 * does not say which container the row belongs to; the container id, the kind
 * and the compose rollback reason together do.
 */
function isComposeRollbackRecordFor(
  operation: StoredUpdateOperation | undefined,
  container: ComposeRuntimeUpdateMapping['container'],
): operation is StoredUpdateOperation {
  return (
    operation !== undefined &&
    operation.status === 'rolled-back' &&
    operation.kind !== 'self-update' &&
    typeof container.id === 'string' &&
    operation.containerId === container.id &&
    (operation.rollbackReason === COMPOSE_RUNTIME_REFRESH_ROLLBACK_REASON ||
      operation.rollbackReason === HEALTH_GATE_ROLLBACK_REASON)
  );
}

type ComposeFileOncePreflightBlockingContext = {
  service: string;
  containerId?: string;
};

// Carries which service/container was actually being processed when a
// compose-file-once preflight step threw, so `terminalizeComposeFileOncePreflightOperations`
// can tell the service that failed from the services it never attempted
// (DR-37). A Symbol key keeps this off the error's own enumerable shape.
const COMPOSE_FILE_ONCE_BLOCKING_CONTEXT = Symbol('composeFileOnceBlockingContext');

function tagComposeFileOncePreflightError<TError>(
  error: TError,
  context: ComposeFileOncePreflightBlockingContext,
): TError {
  if (error && typeof error === 'object' && !(COMPOSE_FILE_ONCE_BLOCKING_CONTEXT in error)) {
    (error as Record<PropertyKey, unknown>)[COMPOSE_FILE_ONCE_BLOCKING_CONTEXT] = context;
  }
  return error;
}

function getComposeFileOncePreflightBlockingContext(
  error: unknown,
): ComposeFileOncePreflightBlockingContext | undefined {
  if (!error || typeof error !== 'object' || !(COMPOSE_FILE_ONCE_BLOCKING_CONTEXT in error)) {
    return undefined;
  }
  // Safe to trust the shape without a runtime check: `tagComposeFileOncePreflightError`
  // is the only writer of this symbol key, and it always assigns a well-formed
  // `ComposeFileOncePreflightBlockingContext` literal, never a partial one.
  return (error as Record<PropertyKey, unknown>)[
    COMPOSE_FILE_ONCE_BLOCKING_CONTEXT
  ] as ComposeFileOncePreflightBlockingContext;
}

/** The dependency graph over a batch's mappings, each under an id of its own. */
function buildMappingDependencyGraph(mappings: ComposeRuntimeUpdateMapping[]) {
  const mappingById = new Map<string, ComposeRuntimeUpdateMapping>();
  const graphContainers = mappings.map((mapping, index) => {
    const id = `mapping-${index}`;
    mappingById.set(id, mapping);
    return {
      id,
      name: mapping.container.name ?? mapping.service,
      watcher: mapping.container.watcher,
      labels: mapping.container.labels,
      dependsOn: mapping.container.dependsOn,
      dependsOnSource: mapping.container.dependsOnSource,
      dependsOnAction: mapping.container.dependsOnAction,
    };
  });
  const { nodes, edges } = buildDependencyGraph(graphContainers, {
    crossHostOrdering: getCrossHostOrderingEnabled(),
  });
  return { mappingById, nodes, edges };
}

/**
 * Block every service that depends on this one and is not blocked yet, and
 * return the first mapping found for each.
 */
function blockDependentServices(
  service: string,
  mappingById: Map<string, ComposeRuntimeUpdateMapping>,
  dependentsByDependency: ReturnType<typeof buildDependentsByDependency>,
  blocked: Set<string>,
): ComposeRuntimeUpdateMapping[] {
  const skipped: ComposeRuntimeUpdateMapping[] = [];
  const ids = [...mappingById].filter(([, mapping]) => mapping.service === service);
  for (const [id] of ids) {
    for (const dependentId of collectTransitiveDependents(id, dependentsByDependency)) {
      const dependent = mappingById.get(dependentId)!;
      if (!blocked.has(dependent.service)) {
        blocked.add(dependent.service);
        skipped.push(dependent);
      }
    }
  }
  return skipped;
}

/**
 * Re-order `mappingsNeedingRuntimeUpdate` into dependency-graph topological
 * order before `runRuntimeUpdatesForComposeMappings`'s sequential loop
 * (v1.7 Phase 6.1, #219 — design §3): this loop was already the easiest
 * dependency-ordering integration point in the codebase since it's a plain
 * `for...of` with no concurrency to restructure — just swap "discovery
 * order" for "topological order". `buildDependencyGraph`'s own compose-edge
 * resolution matches candidates by compose project/service LABEL, not by the
 * node id supplied here, so a synthetic per-index id is used as the node id
 * — service names are not reliably unique across mappings (e.g. `docker
 * compose up --scale`, which produces multiple containers for one service).
 * A mapping list with no `depends_on` edges resolves to a single wave and is
 * returned unchanged.
 */
function sortMappingsByDependencyOrder(
  mappings: ComposeRuntimeUpdateMapping[],
): ComposeRuntimeUpdateMapping[] {
  if (mappings.length <= 1) {
    return mappings;
  }

  const { mappingById, nodes, edges } = buildMappingDependencyGraph(mappings);
  const { waves } = topologicalSort(nodes, edges);

  const ordered: ComposeRuntimeUpdateMapping[] = [];
  for (const wave of waves) {
    for (const id of wave) {
      const mapping = mappingById.get(id);
      // Stryker disable ConditionalExpression,BlockStatement: equivalent, unreachable defensive guard (see the note below)
      /* v8 ignore next 3 -- defensive only: every wave id originates from
         graphContainers built from this same mappings array, so mappingById
         (keyed the same way) always has a match. */
      if (!mapping) {
        continue;
      }
      // Stryker restore ConditionalExpression,BlockStatement
      ordered.push(mapping);
    }
  }
  return ordered;
}

type ValidateComposeConfigurationOptions = {
  composeFiles?: string[];
  parsedComposeFileObject?: unknown;
};

type MutateComposeFileOptions = ValidateComposeConfigurationOptions & {
  captureSnapshot?: boolean;
  backupFilePath?: string;
  validateCurrentState?: (
    composeFileText: string,
    filePath: string,
    composeFileChain: string[],
  ) => Promise<void>;
};

type ComposeFileMutationSnapshot = {
  filePath: string;
  originalText: string;
};

type ComposeRuntimeUpdateCompletion = {
  service: string;
  containerName?: string;
};

type RestoreComposeFileMutationOptions = {
  composeFileChain?: string[];
  composeByFile?: Map<string, unknown>;
  mappingsToPreserve?: unknown[];
};

type ComposeFileWithServices = {
  services?: Record<string, { image?: string }>;
};

function getDockerApiFromWatcher(watcher: unknown): DockerApiLike | undefined {
  if (!watcher || typeof watcher !== 'object') {
    return undefined;
  }
  const dockerApi = (watcher as { dockerApi?: unknown }).dockerApi;
  if (!dockerApi || typeof dockerApi !== 'object') {
    return undefined;
  }
  const maybeDockerApi = dockerApi as Partial<DockerApiLike>;
  if (!maybeDockerApi.modem || typeof maybeDockerApi.getContainer !== 'function') {
    return undefined;
  }
  return maybeDockerApi as DockerApiLike;
}

function resolveComposeInterpolation(
  value: unknown,
  environment: Record<string, string> = {},
): unknown {
  // Stryker disable next-line StringLiteral: equivalent, the replace below leaves a string without a ${ expression unchanged
  if (typeof value !== 'string' || !value.includes('${')) {
    return value;
  }

  return value.replace(
    /\$\$|\$\{([_a-zA-Z][_a-zA-Z0-9]*)(?:(:-|-)([^}]*))?\}/g,
    (
      expression,
      variableName: string | undefined,
      operator: string | undefined,
      fallback: string | undefined,
    ) => {
      // An escaped `$$` is a literal dollar: leave it, and whatever follows it, alone.
      // Stryker disable next-line ConditionalExpression,BlockStatement: equivalent, with no variable name the lookups below fall through to returning expression anyway
      if (variableName === undefined) {
        return expression;
      }
      const configuredValue = environment[variableName];
      if (configuredValue !== undefined && (operator !== ':-' || configuredValue !== '')) {
        return configuredValue;
      }
      if (operator === ':-' || operator === '-') {
        return fallback as string;
      }
      return configuredValue ?? expression;
    },
  );
}

function buildComposeInterpolatedImageError(
  service: string,
  composeFileSummary: string,
  image: string,
  variables: string[],
): Error {
  return new Error(
    `Compose service ${service} in ${composeFileSummary} sets its image through ` +
      `${variables.length > 1 ? 'variables' : 'a variable'} (${variables.join(', ')}) in "${image}"; ` +
      'refusing to rewrite the compose file and flatten it to a literal tag. ' +
      `Update ${variables.length > 1 ? 'those variables' : 'the variable'} yourself ` +
      '(for example in the .env file) and recreate the service. ' +
      'Set the envfile option on this action to let drydock stage the new tag in that env file.',
  );
}

function resolveComposeImageForContinuity(
  value: unknown,
  authoritativeResolvedImage?: unknown,
): unknown {
  if (typeof value !== 'string' || !value.includes('${')) {
    return value;
  }
  return authoritativeResolvedImage ?? value;
}

function getComposeRepositoryPart(imageReference: string): string {
  const withoutDigest = imageReference.split('@')[0];
  const lastSlashIndex = withoutDigest.lastIndexOf('/');
  const lastColonIndex = withoutDigest.lastIndexOf(':');
  return lastColonIndex > lastSlashIndex ? withoutDigest.slice(0, lastColonIndex) : withoutDigest;
}

function composeImageRepositoryMatchesRuntime(
  composeImage: unknown,
  runtimeImage: unknown,
): boolean {
  // Stryker disable next-line StringLiteral: equivalent, without a ${ the repository part below resolves to the same repository key as the early return
  if (typeof composeImage !== 'string' || !composeImage.includes('${')) {
    return getImageRepositoryKey(runtimeImage) === getImageRepositoryKey(composeImage);
  }
  const repositoryPart = getComposeRepositoryPart(composeImage);
  const resolvedRepository = resolveComposeInterpolation(repositoryPart, {});
  if (typeof resolvedRepository !== 'string' || resolvedRepository.includes('${')) {
    return false;
  }
  return getImageRepositoryKey(runtimeImage) === getImageRepositoryKey(resolvedRepository);
}

function parseDoubleQuotedComposeEnvironmentValue(value: string): string | undefined {
  let decoded = '';
  for (let index = 0; index < value.length; index++) {
    if (value[index] !== '\\') {
      decoded += value[index];
      continue;
    }
    const escaped = value[++index];
    const replacements: Record<string, string> = {
      n: '\n',
      r: '\r',
      t: '\t',
      '\\': '\\',
      '"': '"',
    };
    if (escaped === '$') {
      decoded += COMPOSE_ESCAPED_DOLLAR;
      continue;
    }
    if (!(escaped in replacements)) {
      return undefined;
    }
    decoded += replacements[escaped];
  }
  return decoded;
}

function findComposeQuotedValueEnd(value: string, quote: string): number {
  // Stryker disable next-line EqualityOperator: equivalent, value[value.length] is undefined and never equals the quote
  for (let index = 0; index < value.length; index++) {
    if (value[index] !== quote) {
      continue;
    }
    let backslashCount = 0;
    // Stryker disable next-line ConditionalExpression: equivalent, value[-1] is undefined and never equals a backslash, so the walk stops at the start anyway
    for (let preceding = index - 1; preceding >= 0 && value[preceding] === '\\'; preceding--) {
      // Stryker disable next-line UpdateOperator: equivalent, only the parity of backslashCount is read and a negative odd count is still odd
      backslashCount++;
    }
    if (backslashCount % 2 === 0) {
      return index;
    }
  }
  return -1;
}

function parseComposeEnvironmentFile(contents: string): Record<string, string> {
  const resolvedEnvironment: Record<string, string> = {};
  const invalidEnvironmentKeys = new Set<string>();
  const lines = contents.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const assignment = lines[lineIndex].match(
      /^\s*(?:export\s+)?([_a-zA-Z][_a-zA-Z0-9]*)\s*(?:=|:)\s*(.*)$/,
    );
    if (!assignment) {
      continue;
    }
    const variableName = assignment[1];
    const keyAlreadyInvalid = invalidEnvironmentKeys.has(variableName);
    const value = assignment[2].trimStart();
    if (value.startsWith("'")) {
      let quotedValue = value.slice(1);
      let closingIndex = findComposeQuotedValueEnd(quotedValue, "'");
      // Stryker disable next-line EqualityOperator,ArithmeticOperator: equivalent, running past the last line only appends an "undefined" line, which holds no closing quote, so the key is invalid either way
      while (closingIndex < 0 && lineIndex + 1 < lines.length) {
        lineIndex++;
        quotedValue += `\n${lines[lineIndex]}`;
        closingIndex = findComposeQuotedValueEnd(quotedValue, "'");
      }
      const remainder = quotedValue.slice(closingIndex + 1).trim();
      if (closingIndex < 0 || (remainder !== '' && !remainder.startsWith('#'))) {
        invalidEnvironmentKeys.add(variableName);
        delete resolvedEnvironment[variableName];
        continue;
      }
      if (!keyAlreadyInvalid) {
        resolvedEnvironment[variableName] = quotedValue.slice(0, closingIndex).replace(/\\'/g, "'");
      }
      continue;
    }
    if (value.startsWith('"')) {
      let quotedValue = value.slice(1);
      let closingIndex = findComposeQuotedValueEnd(quotedValue, '"');
      // Stryker disable next-line EqualityOperator,ArithmeticOperator: equivalent, running past the last line only appends an "undefined" line, which holds no closing quote, so the key is invalid either way
      while (closingIndex < 0 && lineIndex + 1 < lines.length) {
        lineIndex++;
        quotedValue += `\n${lines[lineIndex]}`;
        closingIndex = findComposeQuotedValueEnd(quotedValue, '"');
      }
      const remainder = quotedValue.slice(closingIndex + 1).trim();
      if (closingIndex < 0 || (remainder !== '' && !remainder.startsWith('#'))) {
        invalidEnvironmentKeys.add(variableName);
        delete resolvedEnvironment[variableName];
        continue;
      }
      const decoded = parseDoubleQuotedComposeEnvironmentValue(quotedValue.slice(0, closingIndex));
      if (decoded === undefined || /(?<!\\)\$(?!\{)/.test(decoded)) {
        invalidEnvironmentKeys.add(variableName);
        delete resolvedEnvironment[variableName];
        continue;
      }
      if (!keyAlreadyInvalid) {
        resolvedEnvironment[variableName] = String(
          resolveComposeInterpolation(decoded, resolvedEnvironment),
        ).replaceAll(COMPOSE_ESCAPED_DOLLAR, '$');
      }
      continue;
    }
    if (/["'`]|\$\(/.test(value)) {
      invalidEnvironmentKeys.add(variableName);
      delete resolvedEnvironment[variableName];
      continue;
    }
    const commentIndex = value.search(/\s#/);
    // Stryker disable next-line EqualityOperator: equivalent, value was trimStart()ed so a comment can never start at index 0
    const unquotedValue = (commentIndex < 0 ? value : value.slice(0, commentIndex))
      .trimEnd()
      .replace(/\\\$/g, COMPOSE_ESCAPED_DOLLAR);
    if (/\$(?!\{)/.test(unquotedValue)) {
      invalidEnvironmentKeys.add(variableName);
      delete resolvedEnvironment[variableName];
      continue;
    }
    if (!keyAlreadyInvalid) {
      resolvedEnvironment[variableName] = String(
        resolveComposeInterpolation(unquotedValue, resolvedEnvironment),
      ).replaceAll(COMPOSE_ESCAPED_DOLLAR, '$');
    }
  }
  return resolvedEnvironment;
}
/** The tag of a reference without its digest, `latest` when it has none. */
function getReferenceTag(reference: string): string {
  const name = reference.slice(reference.lastIndexOf('/') + 1);
  return name.includes(':') ? name.slice(name.indexOf(':') + 1) : 'latest';
}

/** Compared by tag and digest: a compose file and a container can spell the repository differently. */
function namesAnotherImage(reference: string, runningReference: string): boolean {
  const [name, digest] = reference.split('@');
  const [runningName, runningDigest] = runningReference.split('@');
  return digest === undefined
    ? getReferenceTag(name) !== getReferenceTag(runningName)
    : digest !== runningDigest;
}

function getServiceKey(compose, container, currentImage) {
  const composeServiceName = container.labels?.['com.docker.compose.service'];
  if (composeServiceName) {
    return compose.services?.[composeServiceName] ? composeServiceName : undefined;
  }

  const hasComposeIdentityLabels = Boolean(
    container.labels?.[COMPOSE_PROJECT_LABEL] ||
      container.labels?.[COMPOSE_PROJECT_CONFIG_FILES_LABEL] ||
      container.labels?.[COMPOSE_PROJECT_WORKING_DIR_LABEL],
  );
  if (hasComposeIdentityLabels) {
    return undefined;
  }

  const matchesServiceImage = (serviceImage, imageToMatch) => {
    if (!serviceImage || !imageToMatch) {
      return false;
    }
    const resolvedServiceImage = resolveComposeInterpolation(serviceImage);
    const normalizedServiceImage = normalizeImplicitLatest(resolvedServiceImage);

    // Match priority (most strict to most lenient):
    // Stryker disable ConditionalExpression,BlockStatement: equivalent, the exact tiers only short-circuit what the substring tiers below would also accept, and the result is a plain boolean
    // 1) Exact `service.image` match.
    if (serviceImage === imageToMatch) {
      return true;
    }
    if (resolvedServiceImage === imageToMatch) {
      return true;
    }
    // 2) Exact match after normalizing implicit `:latest`.
    if (normalizedServiceImage === imageToMatch) {
      return true;
    }
    // Stryker restore ConditionalExpression,BlockStatement
    // 3) Substring match against raw `service.image`.
    // Stryker disable next-line ConditionalExpression,BlockStatement: equivalent, a substring that lies outside a ${} expression survives interpolation, so the normalized check below accepts it too
    if (serviceImage.includes(imageToMatch)) {
      return true;
    }
    // 4) Substring match against normalized `service.image`.
    return normalizedServiceImage.includes(imageToMatch);
  };

  return Object.keys(compose.services).find((serviceKey) => {
    const service = compose.services[serviceKey];
    return matchesServiceImage(service.image, currentImage);
  });
}

function normalizeImplicitLatest(image) {
  if (!image) {
    return image;
  }
  if (image.includes('@')) {
    return image;
  }
  const lastSegment = image.split('/').pop() || image;
  if (lastSegment.includes(':')) {
    return image;
  }
  return `${image}:latest`;
}

function hasExplicitRegistryHost(imageReference: string): boolean {
  if (!imageReference) {
    return false;
  }
  const referenceWithoutDigest = imageReference.split('@')[0];
  const firstSlashIndex = referenceWithoutDigest.indexOf('/');
  // Stryker disable next-line EqualityOperator: equivalent, a leading slash gives an empty first segment, which fails every host check below and returns false too
  if (firstSlashIndex < 0) {
    return false;
  }
  const firstSegment = referenceWithoutDigest.slice(0, firstSlashIndex);
  return firstSegment.includes('.') || firstSegment.includes(':') || firstSegment === 'localhost';
}

/**
 * Keep an explicit `docker.io/` prefix a compose service's `image:` wrote
 * literally, which the identity binder's normalised repository otherwise
 * drops. Exported so the Portainer trigger's stack-file digest pin
 * (`applyPortainerDigestPin`) can reuse the same rule instead of rewriting
 * the operator's `docker.io/library/nginx:1.27` down to `library/nginx:1.27`
 * (DR-65).
 */
export function preserveExplicitDockerIoPrefix(
  currentComposeImage: string | null | undefined,
  targetImageReference: string,
): string {
  if (!targetImageReference || typeof currentComposeImage !== 'string') {
    return targetImageReference;
  }
  if (!/^docker\.io\//i.test(currentComposeImage.trim())) {
    return targetImageReference;
  }
  if (hasExplicitRegistryHost(targetImageReference)) {
    return targetImageReference;
  }
  return `docker.io/${targetImageReference}`;
}

const HUB_ALIAS_HOST_PREFIX = /^(?:index\.docker\.io|registry-1\.docker\.io|docker\.io)\//i;
const HUB_LIBRARY_NAMESPACE_PREFIX = /^library\//;

/**
 * Reduce an image reference to the repository it names, with the tag, the
 * digest and the Docker Hub aliases that `Hub.getImageFullName` strips removed,
 * so `docker.io/library/nginx:1.27.0` and `nginx@sha256:...` compare equal.
 * @param imageReference
 * @returns the normalized repository, or '' when there is nothing to compare
 */
function getImageRepositoryKey(imageReference: unknown): string {
  const reference = typeof imageReference === 'string' ? imageReference.trim() : '';
  const referenceWithoutDigest = reference.split('@')[0];
  const lastSlashIndex = referenceWithoutDigest.lastIndexOf('/');
  const lastColonIndex = referenceWithoutDigest.lastIndexOf(':');
  const repository =
    lastColonIndex > lastSlashIndex
      ? referenceWithoutDigest.slice(0, lastColonIndex)
      : referenceWithoutDigest;
  const repositoryWithoutHubHost = repository.replace(HUB_ALIAS_HOST_PREFIX, '');
  return hasExplicitRegistryHost(repositoryWithoutHubHost)
    ? repositoryWithoutHubHost
    : repositoryWithoutHubHost.replace(HUB_LIBRARY_NAMESPACE_PREFIX, '');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Whether `candidate` (an already `path.resolve`d absolute path) sits inside
 * `root`, including `root` itself. Symlink-free: uses `path.relative` rather
 * than `fs.realpath` so it never requires the path to exist (DR-127).
 */
function isPathWithinAllowedRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  // Stryker disable next-line ConditionalExpression,StringLiteral,BlockStatement: equivalent, an empty relative path falls through every check below to the same true
  if (relative === '') {
    return true;
  }
  // Compare whole segments: a leading `..` only escapes the root when it is the
  // entire first segment, so a directory legitimately named `..cache` stays in.
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) {
    return false;
  }
  return !path.isAbsolute(relative);
}

/**
 * The last two segments of a compose path (`<project directory>/<file name>`),
 * which is what the issue #365 mount-prefix fallback compares when the host and
 * the container see the same stack under different prefixes.
 */
function getComposeFilePathTail(composeFilePath: string): string {
  return path.join(path.basename(path.dirname(composeFilePath)), path.basename(composeFilePath));
}

/**
 * Return true if the container belongs to the compose file.
 * @param compose
 * @param container
 * @returns true/false
 */
function doesContainerBelongToCompose(compose, container) {
  // Get registry configuration
  const registry = getState().registry[container.image.registry.name];

  // Rebuild image definition string
  const currentImage = registry.getImageFullName(container.image, container.image.tag.value);
  return Boolean(getServiceKey(compose, container, currentImage));
}

function getComposeEnvTagStageKey(container): string {
  return String(container?.id || container?.name);
}

function buildComposeEnvTagStageMessage(result: ComposeEnvTagStageResult, dryRun: boolean): string {
  const change = `${result.variable}=${result.nextValue} in ${result.envFile} for ${result.services.join(', ')}`;
  if (dryRun) {
    return `Dry-run: would stage ${change}; no file was written`;
  }
  return result.written
    ? `Staged ${change}; run docker compose up to apply`
    : `Already staged ${change}; run docker compose up to apply`;
}

type ComposeFileOnlyMapping = ComposeRuntimeUpdateMapping & {
  current: string;
  update: string;
  composeUpdate: string;
};

function buildComposeFileOnlyStageMessage(
  mapping: ComposeFileOnlyMapping,
  composeFileChainSummary: string,
  written: boolean,
): string {
  return written
    ? `Staged ${mapping.service} image ${mapping.current} -> ${mapping.composeUpdate} in ${composeFileChainSummary}; run docker compose up to apply`
    : `Already staged ${mapping.service} image ${mapping.composeUpdate} in ${composeFileChainSummary}; run docker compose up to apply`;
}

function buildComposePatchPreview(composeFile, service, currentImage, updateImage) {
  return {
    path: composeFile,
    format: 'unified',
    diff: [
      `--- ${composeFile}`,
      `+++ ${composeFile}`,
      `@@ compose service ${service} image @@`,
      `-  image: ${currentImage}`,
      `+  image: ${updateImage}`,
    ].join('\n'),
  };
}

function declaresPostStartHooks(service: unknown): boolean {
  const definition = service as { post_start?: unknown } | undefined;
  return normalizePostStartHooks(definition?.post_start).length > 0;
}

/**
 * Update a Docker compose stack with an updated one.
 */
class Dockercompose extends Docker<DockercomposeTriggerConfiguration> {
  _composeFileLockManager = new ComposeFileLockManager({
    getLog: () => this.log,
  });
  _composeFileParser = new ComposeFileParser({
    resolveComposeFilePath: (file) => this.resolveComposeFilePath(file),
    getDefaultComposeFilePath: () => this.configuration?.file,
    getLog: () => this.log,
    composeCacheMaxEntries: COMPOSE_CACHE_MAX_ENTRIES,
  });
  _postStartExecutor = new PostStartExecutor({
    getLog: () => this.log,
    getWatcher: (container) => this.getWatcher(container as ComposeContainerReference),
    isDryRun: () => this.configuration?.dryrun === true,
    getDockerApiFromWatcher,
  });
  _hostToContainerBindMountsLoaded = false;
  _hostToContainerBindMountsLoadPromise: Promise<void> | null = null;
  _hostToContainerBindMounts: HostToContainerBindMount[] = [];
  /**
   * Containers whose current trigger() call staged an env-file tag change or a
   * file-only compose write. Staging recreates nothing, so trigger() needs this
   * to tell it apart from an update that was silently skipped.
   */
  _stagedEnvTagContainerKeys = new Set<string>();
  /** post_start hooks of the updates in flight, run by the refresh right after start. */
  private _pendingPostStartHooks = new WeakMap<object, ComposePostStartHook>();
  /** A rollback's `onStop`, by the container it goes on to recreate. */
  private rollbackStopCallbacks = new WeakMap<object, () => void>();

  get _composeCacheMaxEntries() {
    return this._composeFileParser._composeCacheMaxEntries;
  }

  set _composeCacheMaxEntries(maxEntries: number) {
    this._composeFileParser.setComposeCacheMaxEntries(maxEntries);
  }

  override async runContainerUpdateLifecycle(
    container,
    runtimeContext?: unknown,
    options?: {
      lifecycleAlreadyAcquired?: boolean;
      selfUpdateClassification?: 'current' | 'peer' | 'indeterminate';
      onSelfUpdateOperationId?: (operationId: string, updated: boolean) => void;
    },
  ) {
    return super.runContainerUpdateLifecycle(container, runtimeContext, options);
  }

  get _composeObjectCache() {
    return this._composeFileParser._composeObjectCache;
  }

  get _composeDocumentCache() {
    return this._composeFileParser._composeDocumentCache;
  }

  /**
   * Get the Trigger configuration schema.
   * @returns {*}
   */
  getConfigurationSchema() {
    const schemaDocker = super.getConfigurationSchema();
    return schemaDocker
      .append({
        // Make file optional since we now support per-container compose files
        file: this.joi.string().optional(),
        backup: this.joi.boolean().default(false),
        // Add configuration for the label name to look for
        composeFileLabel: this.joi.string().default('dd.compose.file'),
        reconciliationMode: this.joi.string().valid('warn', 'block', 'off').default('warn'),
        digestPinning: this.joi.boolean().default(false),
        composeFileOnce: this.joi.boolean().default(false),
        // Opt-in: write the updated compose file and stop. Nothing is pulled,
        // recreated or hooked; the operator applies the file themselves.
        fileOnly: this.joi.boolean().default(false),
        mountPrefixFallback: this.joi.boolean().default(false),
        // Opt-in env file holding an interpolated image tag (`image: repo:${TAG}`).
        // Relative paths resolve against the compose file's directory.
        envfile: this.joi.string().optional(),
      })
      .rename('composefilelabel', 'composeFileLabel', {
        ignoreUndefined: true,
        override: true,
      })
      .rename('reconciliationmode', 'reconciliationMode', {
        ignoreUndefined: true,
        override: true,
      })
      .rename('digestpinning', 'digestPinning', {
        ignoreUndefined: true,
        override: true,
      })
      .rename('composefileonce', 'composeFileOnce', {
        ignoreUndefined: true,
        override: true,
      })
      .rename('fileonly', 'fileOnly', {
        ignoreUndefined: true,
        override: true,
      })
      .rename('mountprefixfallback', 'mountPrefixFallback', {
        ignoreUndefined: true,
        override: true,
      });
  }

  async initTrigger() {
    // Force mode=batch to avoid docker-compose concurrent operations
    this.configuration.mode = 'batch';

    // Check default docker-compose file exists if specified
    if (this.configuration.file) {
      try {
        await fs.access(this.configuration.file);
      } catch (e: unknown) {
        const reason =
          getErrorCode(e) === 'EACCES'
            ? `permission denied (${ROOT_MODE_BREAK_GLASS_HINT})`
            : 'does not exist';
        this.log.error(`The default file ${this.configuration.file} ${reason}`);
        throw e;
      }
    }
  }

  parseHostToContainerBindMount(bindDefinition: string): HostToContainerBindMount | null {
    return parseHostContainerBindMount(bindDefinition);
  }

  getSelfContainerIdentifier(): string | null {
    return getRuntimeSelfContainerIdentifier();
  }

  protected isHostToContainerBindMountCacheLoaded(): boolean {
    return this._hostToContainerBindMountsLoaded;
  }

  protected getHostToContainerBindMountCache(): HostToContainerBindMount[] {
    return [...this._hostToContainerBindMounts];
  }

  protected setHostToContainerBindMountCache(bindMounts: HostToContainerBindMount[]): void {
    this._hostToContainerBindMounts = [...bindMounts];
  }

  protected resetHostToContainerBindMountCache(): void {
    this._hostToContainerBindMountsLoaded = false;
    this._hostToContainerBindMountsLoadPromise = null;
    this._hostToContainerBindMounts = [];
  }

  async ensureHostToContainerBindMountsLoaded(container: ComposeContainerReference): Promise<void> {
    if (this._hostToContainerBindMountsLoadPromise) {
      await this._hostToContainerBindMountsLoadPromise;
      return;
    }

    if (this._hostToContainerBindMountsLoaded) {
      return;
    }

    this._hostToContainerBindMountsLoadPromise = (async () => {
      const selfContainerIdentifier = this.getSelfContainerIdentifier();
      if (!selfContainerIdentifier) {
        this._hostToContainerBindMountsLoaded = true;
        return;
      }

      const watcher = this.getWatcher(container);
      const dockerApi = getDockerApiFromWatcher(watcher);
      if (!dockerApi) {
        return;
      }

      this._hostToContainerBindMountsLoaded = true;
      try {
        this._hostToContainerBindMounts = await readWithDeadline(
          getSelfContainerBindMounts(dockerApi, selfContainerIdentifier),
          'Inspect of own bind mounts',
        );
      } catch (e: unknown) {
        if (isDockerReadTimeout(e)) {
          // Caching no mounts would point every later update at the wrong compose path.
          this._hostToContainerBindMountsLoaded = false;
          throw e;
        }
        this.log.debug(
          `Unable to inspect bind mounts for compose host-path remapping (${getErrorMessage(e)})`,
        );
      }
    })();

    try {
      await this._hostToContainerBindMountsLoadPromise;
    } finally {
      this._hostToContainerBindMountsLoadPromise = null;
    }
  }

  mapComposePathToContainerBindMount(composeFilePath: string): string {
    return mapComposePathThroughBindMounts(composeFilePath, this._hostToContainerBindMounts);
  }

  resolveComposeFilePath(
    composeFilePathToResolve: string,
    options: {
      enforceWorkingDirectoryBoundary?: boolean;
      label?: string;
    } = {},
  ) {
    const { enforceWorkingDirectoryBoundary = false, label = 'Compose file path' } = options;
    const composeFilePath = resolveConfiguredPath(composeFilePathToResolve, {
      label,
    });

    if (!enforceWorkingDirectoryBoundary) {
      return composeFilePath;
    }

    // Absolute compose paths are explicit operator configuration and are valid.
    // Boundary enforcement is only applied to relative paths to prevent traversal.
    if (path.isAbsolute(composeFilePathToResolve.trim())) {
      return composeFilePath;
    }

    return resolveConfiguredPathWithinBase(
      process.cwd(),
      path.relative(process.cwd(), composeFilePath),
      {
        label,
      },
    );
  }

  /**
   * Get the compose file path for a specific container.
   * First checks for a label, then falls back to default configuration.
   * @param container
   * @returns {string|null}
   */
  createComposeLabelResolutionContext(
    runtimeDefaultComposeFilePath: string | null = null,
    options: { logRejections?: boolean } = {},
  ): ComposeLabelResolutionContext {
    const { logRejections = true } = options;
    return { rejectedLabelPaths: [], runtimeDefaultComposeFilePath, logRejections };
  }

  getConfiguredComposeFilesForContainer(
    container: ComposeContainerReference,
    options: {
      includeDefaultComposeFile?: boolean;
      context?: ComposeLabelResolutionContext;
    } = {},
  ): string[] {
    const {
      includeDefaultComposeFile = true,
      context = this.createComposeLabelResolutionContext(),
    } = options;
    const composeFileFromLegacyLabel = this.getComposeFileFromLegacyLabel(container, context);
    if (composeFileFromLegacyLabel) {
      return [composeFileFromLegacyLabel];
    }

    const composeFilesFromComposeLabels = this.getComposeFilesFromProjectLabels(
      container.labels,
      container.name,
      context,
    );
    if (composeFilesFromComposeLabels.length > 0) {
      return composeFilesFromComposeLabels;
    }

    // A label naming a compose file outside every allowed root (DR-127) leaves
    // the container with no compose file. Falling through to the trigger's
    // default would sweep it into a stack it never asked for, which is what
    // the configured-file mismatch check already refuses to do.
    if (!includeDefaultComposeFile || context.rejectedLabelPaths.length > 0) {
      return [];
    }
    const composeFileFromDefault = this.getDefaultComposeFilePath();
    if (composeFileFromDefault) {
      return [composeFileFromDefault];
    }
    return [];
  }

  getComposeFileForContainer(container: ComposeContainerReference): string | null {
    const composeFiles = this.getConfiguredComposeFilesForContainer(container);
    if (composeFiles.length > 0) {
      return composeFiles[0];
    }

    const composeFileLabel = this.configuration.composeFileLabel;
    if (!this.configuration.file) {
      return null;
    }
    this.log.warn(
      `No compose file found for container ${container.name} (no label '${composeFileLabel}' or '${COMPOSE_PROJECT_CONFIG_FILES_LABEL}' and no default file configured)`,
    );
    return null;
  }

  getComposeFileFromLegacyLabel(
    container: ComposeContainerReference,
    context: ComposeLabelResolutionContext = this.createComposeLabelResolutionContext(),
  ): string | null {
    const composeFileLabel = this.configuration.composeFileLabel;
    const labelValue = container.labels?.[composeFileLabel];
    if (labelValue) {
      let resolvedComposeFilePath: string;
      try {
        resolvedComposeFilePath = this.resolveComposeFilePath(labelValue, {
          label: `Compose file label ${composeFileLabel}`,
        });
      } catch (e: unknown) {
        this.log.warn(
          `Compose file label ${composeFileLabel} on container ${container.name} is invalid (${getErrorMessage(e)})`,
        );
        return null;
      }
      // The legacy label is used verbatim, without bind-mount mapping, so it is
      // checked against the host side of the mount table as well (DR-127).
      const containedComposeFilePath = this.resolveContainedComposeLabelPath(
        resolvedComposeFilePath,
        context,
        labelValue,
        composeFileLabel,
        container.name,
      );
      if (!containedComposeFilePath) {
        context.rejectedLabelPaths.push(resolvedComposeFilePath);
        return null;
      }
      return containedComposeFilePath;
    }
    return null;
  }

  getDefaultComposeFilePath(): string | null {
    if (!this.configuration.file) {
      return null;
    }
    try {
      return this.resolveComposeFilePath(this.configuration.file, {
        label: 'Default compose file path',
      });
    } catch (e: unknown) {
      this.log.warn(`Default compose file path is invalid (${getErrorMessage(e)})`);
      return null;
    }
  }

  /**
   * Roots a label-sourced compose path (`dd.compose.file` or
   * `com.docker.compose.project.config_files`, see DR-127) is allowed to
   * resolve into: the directory holding the trigger's configured `file`, plus
   * both sides of every bind mount Drydock itself has — the same mount table
   * `mapComposePathToContainerBindMount` maps label paths through. Both sides
   * of the pair count because the legacy label is used verbatim (a host-side
   * path) while `config_files` paths are checked after mapping (a
   * container-side path).
   *
   * An empty list turns containment off rather than rejecting everything:
   * Drydock is then running on the host with no configured `file` and no bind
   * mounts of its own, so there is no known root to contain anything to and
   * label paths keep their pre-DR-127 behaviour. Trigger-configured paths never
   * go through this check; only container-supplied labels do.
   */
  getAllowedComposeLabelPathRoots(): string[] {
    const allowedRoots = new Set<string>();
    const configuredComposeFile = this.getDefaultComposeFilePath();
    if (configuredComposeFile) {
      // `file` may name the compose file or the directory holding it. The path
      // itself covers the directory form; its parent covers the file form,
      // except when that parent is the filesystem root, which would allow every
      // path on the machine and make containment a no-op.
      allowedRoots.add(configuredComposeFile);
      const configuredComposeDirectory = path.dirname(configuredComposeFile);
      if (configuredComposeDirectory !== path.parse(configuredComposeFile).root) {
        allowedRoots.add(configuredComposeDirectory);
      }
    }
    for (const bindMount of this._hostToContainerBindMounts) {
      allowedRoots.add(bindMount.source);
      allowedRoots.add(bindMount.destination);
    }
    return [...allowedRoots];
  }

  /**
   * The configured compose file to use in place of `composeFilePath` under the
   * issue #365 mount-prefix fallback, or null when the fallback does not apply.
   * The two paths name the same stack seen under different mount prefixes, so
   * only the trailing `<project directory>/<file name>` can match.
   */
  getMountPrefixFallbackComposeFilePath(
    composeFilePath: string,
    context: ComposeLabelResolutionContext,
  ): string | null {
    if (!this.configuration.mountPrefixFallback) {
      return null;
    }
    // Prefer the runtime-resolved path: a directory-form `file` names the stack
    // directory, and only its resolved compose file has a tail to compare.
    const configuredComposeFile =
      context.runtimeDefaultComposeFilePath ?? this.getDefaultComposeFilePath();
    if (!configuredComposeFile) {
      return null;
    }
    if (getComposeFilePathTail(composeFilePath) !== getComposeFilePathTail(configuredComposeFile)) {
      return null;
    }
    return configuredComposeFile;
  }

  /**
   * The compose path to actually use for a label-sourced value, or null when
   * the label has to be dropped. Dropping is never fatal: the caller falls back
   * to the resolution it would have used had the label not been present.
   *
   * A path outside every allowed root is never returned as-is. Under the issue
   * #365 mount-prefix fallback it is *replaced* by the configured path, so
   * every consumer downstream reads the file Drydock was pointed at rather than
   * the one the container named.
   */
  resolveContainedComposeLabelPath(
    composeFilePath: string,
    context: ComposeLabelResolutionContext,
    labelValue: string,
    label: string,
    containerName: string | undefined,
  ): string | null {
    const allowedRoots = this.getAllowedComposeLabelPathRoots();
    if (allowedRoots.length === 0) {
      return composeFilePath;
    }
    if (allowedRoots.some((allowedRoot) => isPathWithinAllowedRoot(composeFilePath, allowedRoot))) {
      return composeFilePath;
    }
    const mountPrefixFallbackComposeFilePath = this.getMountPrefixFallbackComposeFilePath(
      composeFilePath,
      context,
    );
    if (mountPrefixFallbackComposeFilePath) {
      if (context.logRejections) {
        this.log.warn(
          `Container ${containerName} compose file path differs by mount prefix; using configured path ${mountPrefixFallbackComposeFilePath} instead of label path ${composeFilePath} (issue #365 fallback)`,
        );
      }
      return mountPrefixFallbackComposeFilePath;
    }
    if (context.logRejections) {
      this.log.warn(
        `Compose file label ${label} on container ${containerName} value ${labelValue} resolved to ${composeFilePath}, which is outside the allowed roots (${allowedRoots.join(', ')}); ignoring the label`,
      );
    }
    return null;
  }

  getComposeFilesFromProjectLabels(
    labels: Record<string, string> | undefined,
    containerName: string | undefined,
    context: ComposeLabelResolutionContext = this.createComposeLabelResolutionContext(),
  ): string[] {
    const composeProjectFilesLabel = labels?.[COMPOSE_PROJECT_CONFIG_FILES_LABEL];
    if (!composeProjectFilesLabel) {
      return [];
    }
    // Stryker disable next-line OptionalChaining: equivalent, the config files label read above proved labels is defined
    const composeWorkingDirectoryRaw = labels?.[COMPOSE_PROJECT_WORKING_DIR_LABEL];
    let composeWorkingDirectory: string | null = null;
    if (composeWorkingDirectoryRaw) {
      try {
        // A Windows drive path means nothing to path.resolve on Linux, so map it
        // through the drive bind mounts before resolving config files against it.
        composeWorkingDirectory = resolveConfiguredPath(
          isWindowsDrivePath(composeWorkingDirectoryRaw.trim())
            ? this.mapComposePathToContainerBindMount(composeWorkingDirectoryRaw.trim())
            : composeWorkingDirectoryRaw,
          {
            label: `Compose file label ${COMPOSE_PROJECT_WORKING_DIR_LABEL}`,
          },
        );
      } catch (e: unknown) {
        this.log.warn(
          `Compose file label ${COMPOSE_PROJECT_WORKING_DIR_LABEL} on container ${containerName} is invalid (${getErrorMessage(e)})`,
        );
      }
    }

    const composeFiles = new Set<string>();
    composeProjectFilesLabel
      .split(',')
      .map((composeFilePath) => composeFilePath.trim())
      .filter((composeFilePath) => composeFilePath.length > 0)
      .forEach((composeFilePathRaw) => {
        const composeFilePath =
          composeWorkingDirectory && !isWindowsDrivePath(composeFilePathRaw)
            ? path.resolve(composeWorkingDirectory, composeFilePathRaw)
            : composeFilePathRaw;
        try {
          let resolvedComposeFilePath: string;
          if (isWindowsDrivePath(composeFilePath)) {
            resolvedComposeFilePath = this.mapComposePathToContainerBindMount(composeFilePath);
            if (isWindowsDrivePath(resolvedComposeFilePath)) {
              throw new Error(
                `Windows host path ${composeFilePath} is not covered by a bind mount of this container`,
              );
            }
          } else {
            resolvedComposeFilePath = this.resolveComposeFilePath(composeFilePath, {
              label: `Compose file label ${COMPOSE_PROJECT_CONFIG_FILES_LABEL}`,
            });
          }
          // Containment runs AFTER bind-mount mapping (DR-127): a foreign host
          // path that maps onto one of Drydock's own mount destinations lands
          // inside an allowed root by construction, so mapping it first keeps
          // foreign-host-layout deployments working.
          const mappedComposeFilePath =
            this.mapComposePathToContainerBindMount(resolvedComposeFilePath);
          const containedComposeFilePath = this.resolveContainedComposeLabelPath(
            mappedComposeFilePath,
            context,
            composeFilePathRaw,
            COMPOSE_PROJECT_CONFIG_FILES_LABEL,
            containerName,
          );
          if (!containedComposeFilePath) {
            context.rejectedLabelPaths.push(mappedComposeFilePath);
            return;
          }
          composeFiles.add(containedComposeFilePath);
        } catch (e: unknown) {
          this.log.warn(
            `Compose file label ${COMPOSE_PROJECT_CONFIG_FILES_LABEL} on container ${containerName} is invalid (${getErrorMessage(e)})`,
          );
        }
      });

    return [...composeFiles];
  }

  normalizeComposeFileChain(
    composeFile: string | null | undefined,
    composeFiles: string[] | null | undefined,
  ): string[] {
    const composeFileChain =
      Array.isArray(composeFiles) && composeFiles.length > 0
        ? composeFiles
        : composeFile
          ? [composeFile]
          : [];
    const uniqueComposeFiles = new Set<string>();
    composeFileChain.forEach((composeFilePath) => {
      if (composeFilePath) {
        uniqueComposeFiles.add(composeFilePath);
      }
    });
    return [...uniqueComposeFiles];
  }

  /**
   * Compose files for trigger affinity (`api/docker-trigger.ts`), which only
   * compares paths and never reads them. A label path containment rejected
   * (DR-127) is still the file the container named, so it is returned here:
   * otherwise the trigger could use a default file for another stack.
   * Only label-sourced files establish affinity. Nothing is logged on this
   * path; the read path logs the rejection once when it actually matters.
   */
  getComposeFilesForContainer(container: ComposeContainerReference): string[] {
    const context = this.createComposeLabelResolutionContext(null, { logRejections: false });
    const composeFiles = this.getConfiguredComposeFilesForContainer(container, {
      context,
      includeDefaultComposeFile: false,
    });
    // Stryker disable next-line ConditionalExpression,EqualityOperator: equivalent, with no rejected paths the spread below is the same empty array composeFiles already is
    if (composeFiles.length === 0 && context.rejectedLabelPaths.length > 0) {
      return [...context.rejectedLabelPaths];
    }
    return composeFiles;
  }

  async getComposeFilesFromInspect(
    container: ComposeContainerReference,
    context: ComposeLabelResolutionContext = this.createComposeLabelResolutionContext(),
  ): Promise<string[]> {
    const watcher = this.getWatcher(container);
    const dockerApi = getDockerApiFromWatcher(watcher);
    if (!dockerApi) {
      return [];
    }

    try {
      const inspectedContainer = await readWithDeadline(
        dockerApi.getContainer(container.name).inspect(),
        `Inspect of container ${container.name}`,
      );
      return this.getComposeFilesFromProjectLabels(
        inspectedContainer?.Config?.Labels,
        container.name,
        context,
      );
    } catch (e: unknown) {
      // The default compose file may not be the one this container came from.
      if (isDockerReadTimeout(e)) {
        throw e;
      }
      this.log.warn(
        `Unable to inspect compose labels for container ${container.name}; falling back to default compose file resolution (${getErrorMessage(e)})`,
      );
      return [];
    }
  }

  /**
   * Append the files the chain includes with compose `include:`, which the
   * `config_files` label never lists. See ComposeIncludes.ts.
   */
  async expandComposeFilesWithIncludes(composeFiles: string[]): Promise<string[]> {
    const allowedRoots = this.getAllowedComposeLabelPathRoots();
    return expandComposeFilesWithIncludes({
      composeFiles,
      readCompose: (composeFile) => this.getComposeFileAsObject(composeFile),
      mapPath: (composeFilePath) => this.mapComposePathToContainerBindMount(composeFilePath),
      isAllowed: (composeFilePath) =>
        allowedRoots.length === 0 ||
        allowedRoots.some((allowedRoot) => isPathWithinAllowedRoot(composeFilePath, allowedRoot)),
      warn: (message) => this.log.warn(message),
    });
  }

  /**
   * @param container the container
   * @param runtimeDefaultComposeFilePath the already-resolved default compose
   * file when the caller has one (triggerBatch resolves it once per batch);
   * undefined resolves it here, which probes the filesystem.
   */
  async resolveComposeFilesForContainer(
    container: ComposeContainerReference,
    runtimeDefaultComposeFilePath?: string | null,
  ): Promise<string[]> {
    await this.ensureHostToContainerBindMountsLoaded(container);

    const resolveRuntimeDefaultComposeFilePath = async (): Promise<string | null> =>
      runtimeDefaultComposeFilePath !== undefined
        ? runtimeDefaultComposeFilePath
        : this.resolveDefaultComposeFilePathForRuntime();

    // Only the mount-prefix fallback needs the resolved default up front, and
    // resolving it touches the filesystem, so leave the default path alone
    // unless that opt-in flag is on.
    const context = this.createComposeLabelResolutionContext(
      this.configuration.mountPrefixFallback ? await resolveRuntimeDefaultComposeFilePath() : null,
    );
    const composeFilesFromConfiguration = this.getConfiguredComposeFilesForContainer(container, {
      includeDefaultComposeFile: false,
      context,
    });
    if (composeFilesFromConfiguration.length > 0) {
      return this.expandComposeFilesWithIncludes(composeFilesFromConfiguration);
    }

    const composeFilesFromInspect = await this.getComposeFilesFromInspect(container, context);
    if (composeFilesFromInspect.length > 0) {
      return this.expandComposeFilesWithIncludes(composeFilesFromInspect);
    }

    // See getConfiguredComposeFilesForContainer(): a contained-out label leaves
    // the container with no compose file rather than the trigger's default.
    if (context.rejectedLabelPaths.length > 0) {
      return [];
    }

    const composeFileFromDefault =
      context.runtimeDefaultComposeFilePath ?? (await resolveRuntimeDefaultComposeFilePath());
    if (!composeFileFromDefault) {
      return [];
    }
    return this.expandComposeFilesWithIncludes([composeFileFromDefault]);
  }

  async resolveComposeFilePathFromDirectory(composePath: string): Promise<string | null> {
    try {
      const composePathStat = await fs.stat(composePath);
      if (!composePathStat.isDirectory()) {
        return composePath;
      }
    } catch {
      // Keep existing behavior for missing/inaccessible files; downstream checks
      // emit detailed does-not-exist/permission warnings.
      return composePath;
    }

    for (const composeFileCandidate of COMPOSE_DIRECTORY_FILE_CANDIDATES) {
      const composeFileCandidatePath = path.join(composePath, composeFileCandidate);
      try {
        await fs.access(composeFileCandidatePath);
        return composeFileCandidatePath;
      } catch {
        // try next candidate
      }
    }

    this.log.warn(
      `Configured compose path ${composePath} is a directory and does not contain a compose file candidate (${COMPOSE_DIRECTORY_FILE_CANDIDATES.join(', ')})`,
    );
    return null;
  }

  async resolveDefaultComposeFilePathForRuntime(): Promise<string | null> {
    const composeFileFromDefault = this.getDefaultComposeFilePath();
    if (!composeFileFromDefault) {
      return null;
    }
    return this.resolveComposeFilePathFromDirectory(composeFileFromDefault);
  }

  normalizeDigestPinningValue(value: unknown): string | null {
    if (!value || typeof value !== 'string') {
      return null;
    }
    const normalizedValue = value.trim();
    // Stryker disable next-line ConditionalExpression,BlockStatement: equivalent, an empty value matches neither hex pattern below and ends in the same null
    if (!normalizedValue) {
      return null;
    }
    if (/^sha256:[A-Fa-f0-9]+$/.test(normalizedValue)) {
      return normalizedValue;
    }
    if (/^[A-Fa-f0-9]+$/.test(normalizedValue)) {
      return `sha256:${normalizedValue}`;
    }
    return null;
  }

  getImageNameFromReference(imageReference: string | null | undefined): string | null | undefined {
    if (!imageReference || typeof imageReference !== 'string') {
      return imageReference;
    }
    const referenceWithoutDigest = imageReference.split('@')[0];
    const lastSlashIndex = referenceWithoutDigest.lastIndexOf('/');
    const lastColonIndex = referenceWithoutDigest.lastIndexOf(':');
    if (lastColonIndex > lastSlashIndex) {
      return referenceWithoutDigest.slice(0, lastColonIndex);
    }
    return referenceWithoutDigest;
  }

  getComposeMutationImageReference(
    container: RuntimeUpdateContainerReference,
    runtimeUpdateImage: string,
    currentComposeImage?: string,
  ): string {
    let composeMutationReference = runtimeUpdateImage;
    const followedTag = container?.image?.tag?.value;
    if (
      container?.result?.channelMaturity?.lag === true &&
      // Stryker disable next-line OptionalChaining: equivalent, the lag check above already proved container is defined
      container?.updateKind?.kind === 'digest' &&
      followedTag
    ) {
      // Lag adoption pulls by digest, but the compose file keeps following the tag; only
      // `digestPinning` writes a digest into it (below).
      const imageName = this.getImageNameFromReference(runtimeUpdateImage);
      if (imageName) {
        composeMutationReference = `${imageName}:${followedTag}`;
      }
    }
    if (this.configuration.digestPinning === true) {
      const digestPinningCandidate =
        container?.result?.digest ||
        // Stryker disable next-line OptionalChaining: equivalent, a digest kind proves container and updateKind are defined
        (container?.updateKind?.kind === 'digest' ? container?.updateKind?.remoteValue : undefined);
      const digestToPin = this.normalizeDigestPinningValue(digestPinningCandidate);
      if (digestToPin) {
        const imageName = this.getImageNameFromReference(runtimeUpdateImage);
        if (imageName) {
          composeMutationReference = `${imageName}@${digestToPin}`;
        }
      }
    }
    return preserveExplicitDockerIoPrefix(currentComposeImage, composeMutationReference);
  }

  getContainerRuntimeImageReference(container: RegistryImageContainerReference): string {
    const registry = getState().registry[container.image.registry.name];
    return registry.getImageFullName(container.image as ContainerImage, container.image.tag.value);
  }

  /**
   * Refuse to touch a service whose compose `image:` names a different
   * repository than the container is actually running. `getServiceKey` resolves
   * the service from the `com.docker.compose.service` label without comparing
   * images, so a container carrying a label for a service it is not an instance
   * of would otherwise have that service's `image:` rewritten to its own
   * repository. Runs in every `reconciliationMode`, `off` included, because a
   * repository mismatch is not drift to reconcile: the container is not that
   * service. Tag-only drift keeps its warn/block/off behaviour below.
   * @param composeFileChainSummary
   * @param versionMappings
   */
  assertComposeImageNotInterpolated(composeFileChainSummary, versionMappings) {
    for (const mapping of versionMappings) {
      const variables = getComposeImageInterpolationVariables(mapping.current);
      if (variables.length > 0) {
        throw buildComposeInterpolatedImageError(
          mapping.service,
          composeFileChainSummary,
          mapping.current,
          variables,
        );
      }
    }
  }

  assertComposeRepositoryContinuity(composeFileChainSummary, versionMappings) {
    for (const mapping of versionMappings) {
      const currentImage =
        mapping.currentResolved ?? resolveComposeImageForContinuity(mapping.current);
      if (composeImageRepositoryMatchesRuntime(currentImage, mapping.runtimeImage)) {
        continue;
      }
      throw new Error(
        `Compose service ${mapping.service} in ${composeFileChainSummary} declares image ` +
          `${mapping.current} but container ${mapping.container?.name} runs ${mapping.runtimeImage}; ` +
          'refusing to rewrite a different repository',
      );
    }
  }

  async assertComposeRepositoryContinuityFromFreshChain(
    composeFileChain,
    composeFilePath,
    composeFileText,
    mappings,
  ) {
    const composeByFile = new Map<string, unknown>();
    composeByFile.set(
      composeFilePath,
      yaml.parse(composeFileText, {
        maxAliasCount: YAML_MAX_ALIAS_COUNT,
      }),
    );
    for (const composeFile of composeFileChain) {
      if (composeFile !== composeFilePath) {
        composeByFile.set(
          composeFile,
          yaml.parse((await this.getComposeFile(composeFile)).toString(), {
            maxAliasCount: YAML_MAX_ALIAS_COUNT,
          }),
        );
      }
    }
    const compose = await this.getComposeFileChainAsObject(composeFileChain, composeByFile);
    const resolvedComposeImages = await this.getComposeResolvedImages(composeFileChain, compose);
    this.assertComposeRepositoryContinuity(
      composeFileChain.join(', '),
      mappings.map((mapping) => ({
        ...mapping,
        // Stryker disable OptionalChaining: equivalent, getComposeFileChainAsObject always returns an object with a services map
        current: isPlainObject(compose?.services?.[mapping.service])
          ? (compose.services[mapping.service] as { image?: unknown }).image
          : undefined,
        currentResolved: resolveComposeImageForContinuity(
          isPlainObject(compose?.services?.[mapping.service])
            ? (compose.services[mapping.service] as { image?: unknown }).image
            : undefined,
          resolvedComposeImages.get(mapping.service),
        ),
        // Stryker restore OptionalChaining
      })),
    );
  }

  reconcileComposeMappings(composeFileChainSummary, versionMappings) {
    this.assertComposeRepositoryContinuity(composeFileChainSummary, versionMappings);
    // Stryker disable next-line StringLiteral: equivalent, only 'off' and 'block' are checked below, so an empty mode behaves exactly like 'warn'
    const reconciliationMode = this.configuration.reconciliationMode || 'warn';
    if (reconciliationMode === 'off') {
      return;
    }
    for (const mapping of versionMappings) {
      const currentImage =
        mapping.currentResolved ?? resolveComposeImageForContinuity(mapping.current);
      if (typeof currentImage === 'string' && currentImage.includes('${')) {
        continue;
      }
      const currentResolvedNormalized = normalizeImplicitLatest(currentImage);
      if (mapping.runtimeNormalized === currentResolvedNormalized) {
        continue;
      }
      const reconciliationMessage =
        `Compose reconciliation mismatch for ${composeFileChainSummary} service ${mapping.service}: ` +
        `runtime=${mapping.runtimeImage} compose=${mapping.current}`;
      if (reconciliationMode === 'block') {
        throw new Error(
          `${reconciliationMessage} (blocking update because reconciliationMode=block)`,
        );
      }
      this.log.warn(`${reconciliationMessage} (continuing because reconciliationMode=warn)`);
    }
  }

  buildComposeServiceImageUpdates(mappingsNeedingComposeUpdate) {
    const serviceImageUpdates = new Map<string, string>();
    mappingsNeedingComposeUpdate.forEach(({ service, update, composeUpdate }) => {
      const updateImage = composeUpdate ?? update;
      const existingUpdate = serviceImageUpdates.get(service);
      if (existingUpdate !== undefined && existingUpdate !== updateImage) {
        throw new Error(
          `Conflicting compose image updates for service ${service} (${existingUpdate} vs ${updateImage})`,
        );
      }
      serviceImageUpdates.set(service, updateImage);
    });
    return serviceImageUpdates;
  }

  buildUpdatedComposeFileObjectForValidation(composeFileObject, serviceImageUpdates) {
    if (!isPlainObject(composeFileObject)) {
      return undefined;
    }

    const composeFileRecord = composeFileObject;
    const existingServices = composeFileRecord.services;
    const servicesRecord = isPlainObject(existingServices) ? existingServices : {};
    const updatedServices = { ...servicesRecord };

    for (const [serviceName, newImage] of serviceImageUpdates.entries()) {
      const serviceDefinition = updatedServices[serviceName];
      if (isPlainObject(serviceDefinition)) {
        updatedServices[serviceName] = {
          ...serviceDefinition,
          image: newImage,
        };
        continue;
      }
      updatedServices[serviceName] = {
        image: newImage,
      };
    }

    return {
      ...composeFileRecord,
      services: updatedServices,
    };
  }

  async getComposeFileChainAsObject(composeFiles, composeByFile = null) {
    const mergedCompose = {
      services: {},
    } as {
      services: Record<string, unknown>;
    };

    for (const composeFile of composeFiles) {
      const compose =
        composeByFile?.get(composeFile) || (await this.getComposeFileAsObject(composeFile));
      if (!compose?.services || typeof compose.services !== 'object') {
        continue;
      }
      Object.entries(compose.services).forEach(([serviceName, serviceDefinition]) => {
        const existingServiceDefinition = mergedCompose.services[serviceName];
        if (isPlainObject(existingServiceDefinition) && isPlainObject(serviceDefinition)) {
          mergedCompose.services[serviceName] = {
            ...existingServiceDefinition,
            ...serviceDefinition,
          };
          return;
        }
        mergedCompose.services[serviceName] = serviceDefinition;
      });
    }

    return mergedCompose;
  }

  async getWritableComposeFileForService(composeFiles, service, composeByFile = null) {
    if (!Array.isArray(composeFiles) || composeFiles.length === 0) {
      throw new Error(
        `Cannot resolve writable compose file for service ${service} because compose file chain is empty`,
      );
    }
    const filesContainingService = [];
    for (const composeFile of composeFiles) {
      const compose =
        composeByFile?.get(composeFile) || (await this.getComposeFileAsObject(composeFile));
      const composeServices = (compose as { services?: Record<string, unknown> } | null | undefined)
        ?.services;
      if (composeServices && composeServices[service] !== undefined) {
        filesContainingService.push(composeFile);
      }
    }
    const candidateFiles =
      filesContainingService.length > 0 ? [...filesContainingService].reverse() : [composeFiles[0]];
    let lastAccessError: unknown;
    for (const candidateFile of candidateFiles) {
      try {
        await fs.access(candidateFile, fsConstants.W_OK);
        return candidateFile;
      } catch (e: unknown) {
        lastAccessError = e;
      }
    }
    throw lastAccessError;
  }

  async groupComposeUpdatesByWritableFile(
    composeFiles,
    mappingsNeedingComposeUpdate,
    composeByFile = null,
  ) {
    const mappingsByComposeFile = new Map<string, unknown[]>();
    for (const mapping of mappingsNeedingComposeUpdate) {
      const composeFile = await this.getWritableComposeFileForService(
        composeFiles,
        mapping.service,
        composeByFile,
      );
      if (!mappingsByComposeFile.has(composeFile)) {
        mappingsByComposeFile.set(composeFile, []);
      }
      mappingsByComposeFile.get(composeFile)!.push(mapping);
    }
    return mappingsByComposeFile;
  }

  async maybeReleaseStaleComposeFileLock(lockFilePath) {
    return this._composeFileLockManager.maybeReleaseStaleComposeFileLock(lockFilePath);
  }

  async waitForComposeFileLockChange(lockFilePath, timeoutMs) {
    return this._composeFileLockManager.waitForComposeFileLockChange(lockFilePath, timeoutMs);
  }

  async withComposeFileLock(file, operation) {
    return this._composeFileLockManager.withComposeFileLock(file, operation);
  }

  async tryRenameComposeFile(temporaryFilePath, filePath) {
    try {
      await fs.rename(temporaryFilePath, filePath);
      return undefined;
    } catch (error: unknown) {
      return error;
    }
  }

  async handleBusyComposeRenameRetry(error, filePath, attempt) {
    if (getErrorCode(error) !== 'EBUSY' || attempt >= COMPOSE_RENAME_MAX_RETRIES) {
      return false;
    }
    this.log.warn(
      `Compose file ${filePath} is busy (EBUSY); retry ${attempt + 1}/${COMPOSE_RENAME_MAX_RETRIES}`,
    );
    await sleep(COMPOSE_RENAME_RETRY_MS);
    return true;
  }

  async cleanupComposeTemporaryFile(temporaryFilePath) {
    try {
      await fs.unlink(temporaryFilePath);
    } catch {
      // best-effort temp cleanup
    }
  }

  async handleBusyComposeRenameFallback(error, filePath, data, temporaryFilePath) {
    if (getErrorCode(error) !== 'EBUSY') {
      return false;
    }
    this.log.warn(
      `Atomic rename to ${filePath} failed after ${COMPOSE_RENAME_MAX_RETRIES} retries; falling back to direct write`,
    );
    try {
      await fs.writeFile(filePath, data);
    } finally {
      await this.cleanupComposeTemporaryFile(temporaryFilePath);
    }
    return true;
  }

  async writeComposeFileAtomic(filePath, data) {
    const composeDirectory = path.dirname(filePath);
    const composeFileName = path.basename(filePath);
    const temporaryFilePath = path.join(
      composeDirectory,
      `.${composeFileName}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    try {
      await fs.writeFile(temporaryFilePath, data);
      await copyComposeFileMetadata(filePath, temporaryFilePath, this.log);
    } catch (error: unknown) {
      await this.cleanupComposeTemporaryFile(temporaryFilePath);
      throw error;
    }
    for (let attempt = 0; ; attempt++) {
      const renameError = await this.tryRenameComposeFile(temporaryFilePath, filePath);
      if (!renameError) {
        return;
      }
      if (await this.handleBusyComposeRenameRetry(renameError, filePath, attempt)) {
        continue;
      }
      // Rename exhausted or non-EBUSY — fall back to direct overwrite so
      // the update is not lost.  This sacrifices crash-atomicity but
      // guarantees the compose file is written (common on Docker bind
      // mounts where rename can fail persistently with EBUSY).
      if (
        await this.handleBusyComposeRenameFallback(renameError, filePath, data, temporaryFilePath)
      ) {
        return;
      }
      await this.cleanupComposeTemporaryFile(temporaryFilePath);
      throw renameError;
    }
  }

  async validateComposeConfiguration(
    composeFilePath,
    composeFileText,
    options: ValidateComposeConfigurationOptions = {},
  ) {
    const composeFileChain = this.normalizeComposeFileChain(composeFilePath, options.composeFiles);
    const effectiveComposeFileChain = composeFileChain.includes(composeFilePath)
      ? composeFileChain
      : [...composeFileChain, composeFilePath];
    try {
      const composeByFile = new Map<string, unknown>();
      for (const composeFile of effectiveComposeFileChain) {
        if (composeFile === composeFilePath) {
          if (options.parsedComposeFileObject !== undefined) {
            composeByFile.set(composeFile, options.parsedComposeFileObject);
          } else {
            composeByFile.set(
              composeFile,
              yaml.parse(composeFileText, {
                maxAliasCount: YAML_MAX_ALIAS_COUNT,
              }),
            );
          }
          continue;
        }
        composeByFile.set(composeFile, await this.getComposeFileAsObject(composeFile));
      }
      await this.getComposeFileChainAsObject(effectiveComposeFileChain, composeByFile);
    } catch (e: unknown) {
      throw new Error(
        `Error when validating compose configuration for ${composeFilePath} (${getErrorMessage(e)})`,
      );
    }
  }

  async mutateComposeFile(file, updateComposeText, options: MutateComposeFileOptions = {}) {
    return this.withComposeFileLock(file, async (filePath) => {
      const composeFileText = (await this.getComposeFile(filePath)).toString();
      const composeFileStat = await fs.stat(filePath);
      const composeFileChain = this.normalizeComposeFileChain(filePath, options.composeFiles);
      if (options.validateCurrentState) {
        await options.validateCurrentState(composeFileText, filePath, composeFileChain);
      }
      if (options.backupFilePath) {
        await this.backup(filePath, options.backupFilePath);
      }
      const updatedComposeFileText = updateComposeText(composeFileText, {
        filePath,
        mtimeMs: composeFileStat.mtimeMs,
      });
      if (updatedComposeFileText === composeFileText) {
        return false;
      }
      const validationOptions: ValidateComposeConfigurationOptions = {};
      if (composeFileChain.length > 1) {
        validationOptions.composeFiles = composeFileChain;
      }
      if (options.parsedComposeFileObject !== undefined) {
        validationOptions.parsedComposeFileObject = options.parsedComposeFileObject;
      }
      if (Object.keys(validationOptions).length === 0) {
        await this.validateComposeConfiguration(filePath, updatedComposeFileText);
      } else {
        await this.validateComposeConfiguration(
          filePath,
          updatedComposeFileText,
          validationOptions,
        );
      }
      await this.writeComposeFile(filePath, updatedComposeFileText);
      if (options.captureSnapshot) {
        return {
          filePath,
          originalText: composeFileText,
        };
      }
      return true;
    });
  }

  /**
   * Override: provide shared runtime dependencies once per lifecycle run.
   * Runtime container state is still resolved on demand per service refresh.
   */
  async createTriggerContext(
    container,
    logContainer,
    composeContext?: ComposeUpdateLifecycleContext,
  ) {
    const runtimeContext = composeContext?.runtimeContext;
    // Behind the gate go the pre-update hook and the prune/backup step, so a
    // candidate the gate rejects never fires an operator hook, deletes a cached
    // image or writes a rollback row. Compose-file-once gates in its preflight
    // instead, but it defers the same steps for the same reason: the deferred
    // point is inside the refresh, past the two guards that can still abort it
    // there, one for a container that has vanished and one for an inspect that
    // came back without usable runtime state. Running the steps ahead of those
    // guards left the side effects behind on a refresh that then aborted
    // (DR-75). performContainerUpdate hands that path a post-pull hook with the
    // gate suppressed, so the deferred steps still have something to run them.
    // Stryker disable OptionalChaining: equivalent, the first operand already short-circuits an undefined runtimeContext
    if (
      runtimeContext?.dockerApi &&
      runtimeContext?.registry &&
      runtimeContext?.auth !== undefined &&
      runtimeContext?.newImage
    ) {
      // Stryker restore OptionalChaining
      return {
        dockerApi: runtimeContext.dockerApi,
        registry: runtimeContext.registry,
        auth: runtimeContext.auth,
        newImage: runtimeContext.newImage,
        deferSignatureVerification: true,
        deferPreRuntimeUpdateLifecycle: true,
        currentContainer: null,
        currentContainerSpec: null,
        currentImageLabels: undefined,
      };
    }

    const watcher = this.getWatcher(container);
    const { dockerApi } = watcher;
    const registry = getState().registry[container.image.registry.name];
    const newImage = this.getNewImageFullName(registry, container);
    const auth = await getPullAuthIfServed(
      registry,
      container.image,
      () =>
        logContainer.warn(
          `Registry "${sanitizeLogParam(container.image.registry.name)}" does not serve the image registry; pulling without registry credentials`,
        ),
      newImage,
    );
    return {
      dockerApi,
      registry,
      auth,
      newImage,
      deferSignatureVerification: true,
      deferPreRuntimeUpdateLifecycle: true,
      currentContainer: null,
      currentContainerSpec: null,
      currentImageLabels: undefined,
    };
  }

  /**
   * Override: a batch resolves every container's hook configuration in its
   * preflight, before anything is pulled or written, and each lifecycle runs
   * from the one resolved for it there. A lifecycle that arrives without one
   * resolves it here, the ordinary way.
   */
  override async buildHookConfig(
    container,
    context?,
    composeContext?: ComposeUpdateLifecycleContext,
  ) {
    return composeContext?.hookConfig ?? super.buildHookConfig(container, context);
  }

  /**
   * Override: apply compose-specific hooks while performing runtime refresh
   * through the Docker Engine API.
   */
  requireComposeUpdateContext(
    container: { name?: string },
    composeCtx?: ComposeUpdateLifecycleContext,
  ): ComposeUpdateLifecycleContext {
    if (composeCtx) {
      return composeCtx;
    }
    throw new Error(`Missing compose context for container ${container.name}`);
  }

  buildComposeRuntimeContext(
    context: ComposeRuntimeContext | undefined,
    composeCtx: ComposeUpdateLifecycleContext,
  ): ComposeRuntimeContext {
    const runtimeContext: ComposeRuntimeContext = {};

    if (context?.dockerApi !== undefined) {
      runtimeContext.dockerApi = context.dockerApi;
    }
    if (context?.auth !== undefined) {
      runtimeContext.auth = context.auth;
    }
    if (context?.newImage !== undefined) {
      runtimeContext.newImage = context.newImage;
    }
    if (context?.imageIdentity !== undefined) {
      runtimeContext.imageIdentity = context.imageIdentity;
    }
    if (context?.operationId !== undefined) {
      runtimeContext.operationId = context.operationId;
    }
    if (context?.registry !== undefined) {
      runtimeContext.registry = context.registry;
    }

    // Stryker disable next-line ConditionalExpression: equivalent, Object.assign ignores an undefined source
    if (composeCtx.runtimeContext) {
      Object.assign(runtimeContext, composeCtx.runtimeContext);
    }

    return runtimeContext;
  }

  /**
   * Compose-file-once binds one pull/gate per service, not per container
   * (DR-54): a later replica of an already-handled service must still be
   * recreated, reusing the identity the preflight already bound and gated
   * for the service, rather than being left running its old image while the
   * lifecycle reports success.
   */
  async maybeRunPerServiceComposeRefresh(
    composeCtx: ComposeUpdateLifecycleContext,
    container,
    composeUpdateOptions: Pick<
      ComposeRuntimeRefreshOptions,
      'composeFiles' | 'skipPull' | 'runtimeContext' | 'postPullHook'
    >,
  ): Promise<'cancelled' | undefined> {
    if (composeCtx.composeFileOnceApplied === true) {
      const logContainer = this.log.child({
        container: container.name,
      });
      logContainer.info(
        `Recreate ${container.name} for compose-file-once service ${composeCtx.service} reusing the identity already bound and gated for ${composeCtx.composeFile}`,
      );
    }

    return this.updateContainerWithCompose(
      composeCtx.composeFile,
      composeCtx.service,
      container,
      composeUpdateOptions,
    );
  }

  /**
   * Compose updates mutate project-level state (compose file rewrites,
   * `docker compose up` orchestration), so two services in the same project
   * cannot recreate concurrently. Add a per-project lock on top of the
   * per-container lock from the Docker base class.
   */
  override getUpdateLockKeys(container: {
    name: string;
    watcher: string;
    labels?: Record<string, string>;
  }): string[] {
    const keys = super.getUpdateLockKeys(container);
    const composeProject = container.labels?.[COMPOSE_PROJECT_LABEL];
    if (composeProject) {
      keys.push(buildComposeProjectLockKey(container, composeProject));
    }
    return keys;
  }

  async performContainerUpdate(
    context,
    container,
    _logContainer,
    composeCtx?: ComposeUpdateLifecycleContext,
    postPullHook?: (
      operationId: string,
      imageIdentity?: string,
      options?: PostPullHookOptions,
    ) => Promise<void>,
  ) {
    const requiredComposeCtx = this.requireComposeUpdateContext(container, composeCtx);
    const runtimeContext = this.buildComposeRuntimeContext(context, requiredComposeCtx);
    this.recordComposeOperationDetails(container, context, runtimeContext);
    const composeUpdateOptions = this.buildPerformContainerUpdateOptions(
      requiredComposeCtx,
      runtimeContext,
      postPullHook,
    );

    const postStartHook: ComposePostStartHook = {
      run: () =>
        this.runServicePostStartHooks(
          container,
          requiredComposeCtx.service,
          requiredComposeCtx.serviceDefinition,
        ),
    };
    this._pendingPostStartHooks.set(container, postStartHook);
    let refreshOutcome: 'cancelled' | undefined;
    try {
      refreshOutcome = await this.maybeRunPerServiceComposeRefresh(
        requiredComposeCtx,
        container,
        composeUpdateOptions,
      );
    } finally {
      this._pendingPostStartHooks.delete(container);
    }
    if (refreshOutcome === 'cancelled') {
      requiredComposeCtx.onRuntimeUpdateCancelled?.();
      return false;
    }
    if (!this.configuration.dryrun) {
      requiredComposeCtx.onRuntimeUpdateApplied?.();
    }

    // Already run if the refresh started a replacement; this reports how it went.
    await (postStartHook.replacementRun ?? postStartHook.run());

    if (this.configuration.dryrun) {
      this.markRequestedOperationDryRun(container, runtimeContext);
    } else {
      clearUpdateRollback(container);
    }
    return !this.configuration.dryrun;
  }

  /**
   * The compose path never goes through the docker executor, which is what
   * stamps the trigger name, versions and target image on an operation row.
   * Stamp the same values here so the record matches the docker action's.
   */
  private recordComposeOperationDetails(
    container,
    context,
    runtimeContext: ComposeRuntimeContext,
  ): void {
    const operationId = getRequestedOperationId(container, runtimeContext);
    if (!operationId || typeof context?.newImage !== 'string') {
      return;
    }
    const operation = updateOperationStore.getOperationById(operationId);
    if (operation?.status !== 'queued' && operation?.status !== 'in-progress') {
      return;
    }
    updateOperationStore.updateOperation(operationId, {
      triggerName: this.getId(),
      ...buildContainerUpdateVersionFields(container, context.newImage),
    });
  }

  buildPerformContainerUpdateOptions(
    composeCtx: ComposeUpdateLifecycleContext,
    runtimeContext: ComposeRuntimeContext,
    postPullHook?: (
      operationId: string,
      imageIdentity?: string,
      options?: PostPullHookOptions,
    ) => Promise<void>,
  ): Pick<
    ComposeRuntimeRefreshOptions,
    'composeFiles' | 'skipPull' | 'runtimeContext' | 'postPullHook'
  > {
    const composeUpdateOptions = {} as Pick<
      ComposeRuntimeRefreshOptions,
      'composeFiles' | 'skipPull' | 'runtimeContext' | 'postPullHook'
    >;

    if (Array.isArray(composeCtx.composeFiles) && composeCtx.composeFiles.length > 1) {
      composeUpdateOptions.composeFiles = composeCtx.composeFiles;
    }
    if (composeCtx.skipPull === true) {
      composeUpdateOptions.skipPull = true;
    }
    if (hasDefinedComposeRuntimeContextValue(runtimeContext)) {
      composeUpdateOptions.runtimeContext = runtimeContext;
    }
    if (postPullHook) {
      // A compose-file-once service was already gated by the preflight, so the
      // hook must not gate it a second time. It is still forwarded, because the
      // deferred pre-update hook and prune/backup step ride on it and belong
      // after the refresh's own guards have cleared the container (DR-75).
      composeUpdateOptions.postPullHook =
        composeCtx.postPullGateCompleted === true
          ? async (operationId, imageIdentity, options) =>
              postPullHook(operationId, imageIdentity, { ...options, skipSecurityGate: true })
          : postPullHook;
    }

    return composeUpdateOptions;
  }

  /**
   * Self-update for compose-managed Drydock service. Delegate to the parent
   * self-update transition so the helper container can enforce startup/health
   * gates and rollback before retiring the old process.
   */
  async executeSelfUpdate(context, container, logContainer, operationId, composeCtx) {
    if (!composeCtx) {
      throw new Error(`Missing compose context for self-update container ${container.name}`);
    }

    if (this.configuration.dryrun) {
      logContainer.warn('Do not replace the existing container because dry-run mode is enabled');
      return false;
    }

    // Stryker disable OptionalChaining: equivalent, an undefined context throws the same TypeError at context.dockerApi either way
    const currentContainer =
      context?.currentContainer ?? (await this.getCurrentContainer(context.dockerApi, container));
    const currentContainerSpec =
      context?.currentContainerSpec ??
      (await this.inspectContainer(currentContainer, logContainer));
    // Stryker restore OptionalChaining

    const selfUpdateContext = {
      ...context,
      currentContainer,
      currentContainerSpec,
    };

    return super.executeSelfUpdate(selfUpdateContext, container, logContainer, operationId);
  }

  /**
   * Update the container.
   * @param container the container
   * @returns {Promise<void>}
   */
  async trigger(container, runtimeContext?: unknown) {
    const stagedEnvTagKey = getComposeEnvTagStageKey(container);
    this._stagedEnvTagContainerKeys.delete(stagedEnvTagKey);
    const triggerBatchResults =
      runtimeContext === undefined
        ? await this.triggerBatch([container])
        : await this.triggerBatch([container], runtimeContext);
    const hasRuntimeUpdates = triggerBatchResults.some((result) => result === true);
    // A manual request may override a snooze, maturity or skip hold, which keeps
    // updateAvailable false while there is still an update to apply.
    if (!container || (container.updateAvailable !== true && !hasRawUpdate(container))) {
      return;
    }

    if (hasRuntimeUpdates) {
      return;
    }

    // The new tag was staged in the env file: nothing was recreated, and that
    // is the whole outcome, not a skipped update.
    if (this._stagedEnvTagContainerKeys.delete(stagedEnvTagKey)) {
      return;
    }

    // An operator cancelled this update while it waited for the update
    // semaphore. That is not an upstream failure, so dependents must not be
    // skipped by a thrown error.
    const operationId = getRequestedOperationId(
      container,
      sanitizeComposeCallerRuntimeContext(runtimeContext),
    );
    if (updateOperationStore.isOperationCancelRequested(operationId)) {
      return;
    }

    const status = operationId
      ? updateOperationStore.getOperationById(operationId)?.status
      : undefined;
    // A dry run applies nothing, and each preview closes its own operation. One
    // still open here was never previewed.
    if (this.configuration.dryrun === true && status !== 'queued' && status !== 'in-progress') {
      return;
    }

    const message = `No compose updates were applied for container ${container.name || 'unknown'}`;
    // The dispatcher closes a row that is still queued, but not one already in progress.
    if (operationId && status === 'in-progress') {
      updateOperationStore.markOperationTerminal(operationId, {
        status: 'failed',
        phase: 'failed',
        lastError: message,
      });
    }
    throw new Error(message);
  }

  isContainerEligibleForComposeFileGrouping(container: ComposeContainerReference): boolean {
    const watcher = this.getWatcher(container);
    const dockerApi = getDockerApiFromWatcher(watcher);
    if (dockerApi && dockerApi.modem.socketPath !== '') {
      return true;
    }

    this.log.warn(`Cannot update container ${container.name} because not running on local host`);
    return false;
  }

  async resolveComposeFilesForGrouping(
    container: ComposeContainerReference,
    configuredComposeFilePath: string | null,
  ): Promise<string[] | null> {
    const composeFiles = await this.resolveComposeFilesForContainer(
      container,
      configuredComposeFilePath,
    );
    if (composeFiles.length === 0) {
      this.log.warn(
        `No compose file found for container ${container.name} (no label '${this.configuration.composeFileLabel}' or '${COMPOSE_PROJECT_CONFIG_FILES_LABEL}' and no default file configured)`,
      );
      return null;
    }

    // The issue #365 mount-prefix fallback is applied where the label path is
    // read (resolveContainedComposeLabelPath), so a rescued path has already
    // become the configured path by the time it gets here and can never reach a
    // consumer verbatim.
    if (configuredComposeFilePath && !composeFiles.includes(configuredComposeFilePath)) {
      this.log.warn(
        `Skip container ${container.name} because compose files ${composeFiles.join(', ')} do not match configured file ${configuredComposeFilePath}`,
      );
      return null;
    }

    return composeFiles;
  }

  async getComposeFileAccessError(
    composeFile: string,
    composeFileAccessErrorByPath: Map<string, string | null>,
  ): Promise<string | null> {
    if (composeFileAccessErrorByPath.has(composeFile)) {
      return composeFileAccessErrorByPath.get(composeFile) ?? null;
    }

    try {
      await fs.access(composeFile);
      composeFileAccessErrorByPath.set(composeFile, null);
      return null;
    } catch (e: unknown) {
      const reason =
        getErrorCode(e) === 'EACCES'
          ? `permission denied (${ROOT_MODE_BREAK_GLASS_HINT})`
          : 'does not exist';
      composeFileAccessErrorByPath.set(composeFile, reason);
      return reason;
    }
  }

  async findMissingComposeFileForContainer(
    composeFiles: string[],
    composeFileAccessErrorByPath: Map<string, string | null>,
  ): Promise<{ file: string; reason: string } | null> {
    for (const composeFile of composeFiles) {
      const composeFileAccessError = await this.getComposeFileAccessError(
        composeFile,
        composeFileAccessErrorByPath,
      );
      if (composeFileAccessError) {
        return {
          file: composeFile,
          reason: composeFileAccessError,
        };
      }
    }
    return null;
  }

  addContainerToComposeFileGroup(
    containersByComposeFile: Map<string, ContainersByComposeFileEntry>,
    composeFiles: string[],
    container: ComposeContainerReference,
  ): void {
    const composeFile = composeFiles[0];
    const composeFileKey = composeFiles.join('\n');
    const existingEntry = containersByComposeFile.get(composeFileKey);
    if (existingEntry) {
      existingEntry.containers.push(container);
      return;
    }

    containersByComposeFile.set(composeFileKey, {
      composeFile,
      composeFiles,
      containers: [container],
    });
  }

  async resolveAndGroupContainersByComposeFile(
    containers: ComposeContainerReference[],
    configuredComposeFilePath: string | null,
  ): Promise<Map<string, ContainersByComposeFileEntry>> {
    const containersByComposeFile = new Map<string, ContainersByComposeFileEntry>();
    const composeFileAccessErrorByPath = new Map<string, string | null>();

    for (const container of containers) {
      if (!this.isContainerEligibleForComposeFileGrouping(container)) {
        continue;
      }

      const composeFiles = await this.resolveComposeFilesForGrouping(
        container,
        configuredComposeFilePath,
      );
      if (!composeFiles) {
        continue;
      }

      const missingComposeFile = await this.findMissingComposeFileForContainer(
        composeFiles,
        composeFileAccessErrorByPath,
      );
      if (missingComposeFile) {
        this.log.warn(
          `Compose file ${missingComposeFile.file} for container ${container.name} ${missingComposeFile.reason}`,
        );
        continue;
      }

      this.addContainerToComposeFileGroup(containersByComposeFile, composeFiles, container);
    }

    return containersByComposeFile;
  }

  /**
   * Update the docker-compose stack.
   * @param containers the containers
   * @returns {Promise<boolean[]>}
   */
  async triggerBatch(
    containers,
    runtimeContext?: unknown,
    waitForAllOnError = false,
  ): Promise<boolean[]> {
    // Never replace a locally built image (compose `build:` service) with the pulled
    // upstream base: a base image update is notification-only. A project often mixes
    // one local build with stock services, so skip the local builds and update the rest.
    // Only a batch with nothing else in it is refused outright.
    const localBuilds = containers.filter((container) => isLocalBuildContainer(container));
    if (localBuilds.length === containers.length && localBuilds.length > 0) {
      throw new Error(LOCAL_BUILD_UPDATE_REFUSAL_MESSAGE);
    }
    for (const localBuild of localBuilds) {
      this.log.warn(
        // Stryker disable next-line OptionalChaining: equivalent, localBuilds only holds containers isLocalBuildContainer already dereferenced
        `Skipping container ${localBuild?.name} in the compose update batch: ${LOCAL_BUILD_UPDATE_REFUSAL_MESSAGE}`,
      );
    }
    if (localBuilds.length > 0) {
      return this.triggerBatch(
        containers.filter((container) => !isLocalBuildContainer(container)),
        runtimeContext,
        waitForAllOnError,
      );
    }

    // Strip the internal-only gate outcome keys here, at the public entry,
    // before the caller's argument is threaded anywhere it could be merged
    // into a service's runtime context (DR-52). trigger() delegates to this
    // method, so this is the one place both public entries have to guard.
    const sanitizedRuntimeContext = sanitizeComposeCallerRuntimeContext(runtimeContext);
    const configuredComposeFilePath = await this.resolveDefaultComposeFilePathForRuntime();
    const containersByComposeFile = await this.resolveAndGroupContainersByComposeFile(
      containers,
      configuredComposeFilePath,
    );

    if (containersByComposeFile.size === 0) {
      this.log.warn('No containers matched any compose file for this trigger');
    }

    // Process each compose file group, up to DD_UPDATE_CONCURRENCY (or this
    // action's own DD_ACTION_DOCKERCOMPOSE_<NAME>_CONCURRENCY override)
    // groups at once. This only unlocks concurrency ACROSS independent
    // compose files/projects: each group still runs processComposeFile()
    // to completion as one unit — a single withContainerUpdateLocks()
    // critical section, one docker-compose invocation, one write to the
    // group's compose file(s) — so a compose-file-once batch keeps its
    // existing serial ordering guarantees inside that unit. Concurrent
    // groups never collide because their lock keys and compose object/
    // document caches are both keyed by file path (see
    // buildComposeFileLockKeys() and _composeObjectCache).
    //
    // getUpdateSemaphore() (inherited from Docker) is a persistent
    // per-instance permit pool, not a limiter scoped to this call: trigger()
    // delegates to triggerBatch([container]) for a single container, so a
    // fresh per-call limiter would never see sibling calls made by
    // runAcceptedContainerUpdates()'s per-container dispatch (manual bulk
    // updates, dependency chains, startup recovery) and would bound
    // nothing. The shared semaphore does, because every group here, and
    // every single-container call routed through it, draws from the same
    // pool of permits.
    return this.finishUpdateBatch(
      Array.from(containersByComposeFile.values()).map(
        async ({ composeFile, composeFiles, containers: queuedContainersInFile }) => {
          const release = await this.acquireHostUpdatePermit(queuedContainersInFile);
          try {
            // An operator can cancel while this group waits for a permit. The
            // cancel API already closed those operations, so leave them out.
            const containersInFile = queuedContainersInFile.filter(
              (container) =>
                !updateOperationStore.isOperationCancelRequested(
                  getRequestedOperationId(container, sanitizedRuntimeContext),
                ),
            );
            if (containersInFile.length === 0) {
              return false;
            }
            return composeFiles.length > 1
              ? sanitizedRuntimeContext === undefined
                ? await this.processComposeFile(composeFile, containersInFile, composeFiles)
                : await this.processComposeFile(
                    composeFile,
                    containersInFile,
                    composeFiles,
                    sanitizedRuntimeContext,
                  )
              : sanitizedRuntimeContext === undefined
                ? await this.processComposeFile(composeFile, containersInFile)
                : await this.processComposeFile(
                    composeFile,
                    containersInFile,
                    undefined,
                    sanitizedRuntimeContext,
                  );
          } finally {
            release();
          }
        },
      ),
      waitForAllOnError,
    );
  }

  /**
   * Resolve the one image a compose-file-once service will be pulled and gated
   * on, and refuse the batch when its containers disagree. Only the first
   * container of a service used to be consulted, so per-container tag filters
   * that resolved two replicas of one service to different candidates got the
   * first replica's image pulled, bound and gated while the compose file was
   * written with the last replica's (DR-49).
   */
  private resolveComposeFileOnceServiceTarget(
    service: string,
    serviceMappings: ComposeRuntimeUpdateMapping[],
  ): string {
    let serviceTarget: string | undefined;
    let serviceTargetContainerName: string | undefined;
    for (const { container } of serviceMappings) {
      const logContainer = this.log.child({
        container: container.name,
      });
      const registry = this.resolveRegistryManager(container, logContainer, {
        allowAnonymousFallback: true,
      });
      const containerTarget = this.getNewImageFullName(registry, container);
      if (serviceTarget === undefined) {
        serviceTarget = containerTarget;
        serviceTargetContainerName = container.name;
        continue;
      }
      if (containerTarget !== serviceTarget) {
        throw tagComposeFileOncePreflightError(
          new Error(
            `Compose service ${service} resolves to different update targets for its containers ` +
              `(${serviceTargetContainerName} wants ${serviceTarget}, ${container.name} wants ${containerTarget}); ` +
              'align their tag filters or disable compose-file-once mode',
          ),
          { service, containerId: typeof container.id === 'string' ? container.id : undefined },
        );
      }
    }
    return serviceTarget as string;
  }

  private async buildComposeFileOnceRuntimeContextByService(
    mappingsNeedingRuntimeUpdate: ComposeRuntimeUpdateMapping[],
    versionMappings: ComposeRuntimeUpdateMapping[] = mappingsNeedingRuntimeUpdate,
  ): Promise<Map<string, NonNullable<ComposeRuntimeRefreshOptions['runtimeContext']>>> {
    const composeFileOnceRuntimeContextByService = new Map<
      string,
      NonNullable<ComposeRuntimeRefreshOptions['runtimeContext']>
    >();
    const mappingsByService = new Map<string, ComposeRuntimeUpdateMapping[]>();
    for (const mapping of mappingsNeedingRuntimeUpdate) {
      const serviceMappings = mappingsByService.get(mapping.service);
      if (serviceMappings) {
        serviceMappings.push(mapping);
      } else {
        mappingsByService.set(mapping.service, [mapping]);
      }
    }
    // Divergence has to be judged against every replica of the service, not
    // just the ones needing a runtime update: an already-current replica
    // still shares the compose file's single image, so a filter that
    // resolves it to a different target than a divergent replica must still
    // refuse the batch, or preflight only sees the divergent target, pulls
    // and gates it, and writes it over the up-to-date replica's target too.
    const allMappingsByService = new Map<string, ComposeRuntimeUpdateMapping[]>();
    for (const mapping of versionMappings) {
      const serviceMappings = allMappingsByService.get(mapping.service);
      if (serviceMappings) {
        serviceMappings.push(mapping);
      } else {
        allMappingsByService.set(mapping.service, [mapping]);
      }
    }
    // Agree every service's target before pulling anything, so a divergent
    // service refuses the batch instead of leaving one service's image pulled.
    // Every service here came from mappingsNeedingRuntimeUpdate, and
    // versionMappings is always a superset of it, so the lookup below is
    // never empty.
    const serviceTargets = [...mappingsByService.entries()].map(([service, serviceMappings]) => ({
      service,
      container: serviceMappings[0].container,
      replicas: serviceMappings.map((mapping) => mapping.container),
      newImage: this.resolveComposeFileOnceServiceTarget(
        service,
        allMappingsByService.get(service) as ComposeRuntimeUpdateMapping[],
      ),
    }));
    for (const { service, container: runtimeContainer, replicas, newImage } of serviceTargets) {
      const logContainer = this.log.child({
        container: runtimeContainer.name,
      });
      try {
        const watcher = this.getWatcher(runtimeContainer);
        const { dockerApi } = watcher;
        const registry = this.resolveRegistryManager(runtimeContainer, logContainer, {
          allowAnonymousFallback: true,
        });
        const auth = await this.getPullAuthForReference(
          registry,
          runtimeContainer,
          newImage,
          logContainer,
        );
        await this.pullImage(dockerApi, auth, newImage, logContainer, runtimeContainer);
        // Resolved once for the service, from whichever replica happened to be
        // first, so this must not apply that replica's own binding policy: a
        // `required` container would abort every other replica's pull over its
        // own label, and a `disabled` one would silently drop the failure
        // before any gated replica ever saw it (DR-42). `optional` gets the
        // raw `{ imageIdentity | reason }` back either way; each container
        // applies its own policy to it in runComposeFileOncePostPullGate.
        const identityOutcome = await this.capturePulledImageIdentity(
          dockerApi as DockerApiLike,
          newImage,
          runtimeContainer,
          logContainer,
          undefined,
          'optional',
          replicas,
        );
        // Pre-flight guard (DR-41): confirm the bound image runs on this host
        // before any service in the batch is touched. A single-arch image
        // that pulls cleanly but targets the wrong platform must fail here,
        // before the compose file is rewritten or any container recreated,
        // not partway through the batch's per-container recreate loop.
        await this.verifyPulledImageCompatibility(
          dockerApi as DockerApiLike,
          identityOutcome.imageIdentity || newImage,
          logContainer,
        );
        composeFileOnceRuntimeContextByService.set(service, {
          dockerApi,
          registry,
          auth,
          newImage,
          // A bound digest is the reference every replica is created from. When
          // there is none, the local image ID the pull resolved to takes its
          // place, so the replicas still share one image rather than each
          // re-resolving a tag that can move under them (DR-54).
          ...(identityOutcome.imageIdentity
            ? { imageIdentity: identityOutcome.imageIdentity }
            : {
                pulledImageId: identityOutcome.localImageId,
                securityGateUnboundReason: identityOutcome.reason,
              }),
        });
      } catch (error: unknown) {
        throw tagComposeFileOncePreflightError(error, {
          service,
          containerId: typeof runtimeContainer.id === 'string' ? runtimeContainer.id : undefined,
        });
      }
    }
    return composeFileOnceRuntimeContextByService;
  }

  /**
   * @returns whether the unbound-image security warning was recorded here, so
   *   the service's runtime refresh does not record a second row for the same
   *   skipped scan (DR-50).
   */
  private async runComposeFileOncePostPullGate(
    container,
    composeContext: ComposeUpdateLifecycleContext,
  ): Promise<boolean> {
    const logContainer = this.log.child({
      container: container.name,
    });
    const context = await this.createTriggerContext(container, logContainer, composeContext);
    if (!context) {
      throw new Error(
        `Unable to create update context for compose service ${composeContext.service}`,
      );
    }

    const operationId = getRequestedOperationId(container, composeContext.runtimeContext) ?? '';
    const imageIdentity = composeContext.runtimeContext?.imageIdentity;
    const rawUnboundReason = composeContext.runtimeContext?.securityGateUnboundReason;
    if (!imageIdentity && rawUnboundReason !== undefined) {
      // The service-level capture never applied a binding policy (DR-42), so a
      // bind failure is judged here against this container's own policy, not
      // whichever replica the service happened to resolve identity from: a
      // service mixing `dd.security.gate=off` replicas with gated ones must
      // not let one replica's label decide the others' outcome.
      const bindingPolicy = await this.getPostPullIdentityBindingPolicy(container);
      const policyOutcome = this.handleMissingPulledImageIdentity(
        container,
        bindingPolicy,
        rawUnboundReason,
      );
      if (policyOutcome.unboundWarn) {
        this.recordUnboundSecurityWarning(container, policyOutcome.reason);
        return true;
      }
    }
    const gateContext = imageIdentity ? { ...context, newImage: imageIdentity } : context;
    try {
      // The service pulled once and its pull-time check only saw the first replica. Every
      // replica is admitted under its own policy and candidate (a per-container override can
      // enforce maturity on one and not another), so each one confirms the shared pull is the
      // digest it was admitted at, before the compose file is rewritten.
      assertAdmittedDigest(container, imageIdentity, false);
      await this.verifySignaturePreUpdate(gateContext, container, logContainer);
      await this.scanAndGatePostPull(gateContext, container, logContainer, {
        operationId,
        setPhase: (phase) => {
          if (operationId) {
            this.setOperationPhaseIfOpen(operationId, phase);
          }
        },
      });
    } catch (error: unknown) {
      if (operationId) {
        updateOperationStore.markOperationTerminal(operationId, {
          status: 'failed',
          phase: 'failed',
          lastError: getErrorMessage(error),
        });
      }
      throw error;
    }
    return false;
  }

  /**
   * Terminalize every operation caught up in a compose-file-once preflight
   * failure. Every normal flow already has an operation row —
   * request-update.ts inserts it at admission and passes its id down, which
   * this looks up via `getRequestedOperationId`. That covers API requests and
   * scheduled single auto-updates and cron/digest batches, which Trigger.ts
   * enqueues through the same admission. Only a direct compose invocation
   * with no id (no normal flow) has no row to find. Without inserting one for
   * it here, `markOperationTerminal` has nothing to terminalize and the
   * failed lifecycle event never fires for it, leaving only the audit record
   * the preflight itself wrote (DR-36).
   *
   * Only the service whose preflight step actually threw (tagged via
   * `tagComposeFileOncePreflightError`) is genuinely at fault, so it alone
   * terminalizes `failed` with the real error; every other mapping was never
   * attempted and terminalizes `skipped-dependency` naming the blocker
   * instead, reusing the shape the dependency-wave dispatch already writes
   * for the same "never attempted" story (DR-37). When the error carries no
   * attribution (nothing above tagged it), every mapping falls back to
   * `failed`, as before.
   *
   * The hook provenance preflight, which runs in every mode and not only
   * compose-file-once, records its failures through this too (SEC-27).
   */
  private terminalizeComposeFileOncePreflightOperations(
    mappings: ComposeRuntimeUpdateMapping[],
    runtimeContext: Record<string, unknown> | undefined,
    error: unknown,
  ): void {
    const lastError = getErrorMessage(error);
    const blockingContext = getComposeFileOncePreflightBlockingContext(error);
    const blockingMapping = blockingContext
      ? mappings.find(
          (mapping) =>
            mapping.service === blockingContext.service &&
            (blockingContext.containerId === undefined ||
              mapping.container.id === blockingContext.containerId),
        )
      : undefined;
    const blockingOperationId = blockingMapping
      ? getRequestedOperationId(blockingMapping.container, runtimeContext)
      : undefined;

    for (const { container, service } of mappings) {
      const isBlocking = !blockingContext || service === blockingContext.service;
      const requestedOperationId = getRequestedOperationId(container, runtimeContext);

      const operationId = this.openPreflightOperation(container, service, requestedOperationId);
      if (!operationId) {
        continue;
      }

      if (isBlocking) {
        updateOperationStore.markOperationTerminal(operationId, {
          status: 'failed',
          phase: 'failed',
          lastError,
        });
      } else {
        updateOperationStore.markOperationTerminal(operationId, {
          status: 'skipped-dependency',
          phase: 'skipped-dependency',
          skippedDependencyReason: 'upstream-failed',
          // The controller is told the status and this text, not the fields above and below.
          lastError: `Skipped: the update of ${blockingContext?.service} failed (${lastError})`,
          // Stryker disable next-line OptionalChaining: equivalent, this branch only runs when isBlocking is false, which needs a defined blockingContext
          blockingContainerId: blockingContext?.containerId,
          blockingOperationId,
        });
      }
    }
  }

  /**
   * The operation a preflight failure closes, or nothing when it has already ended. An agent
   * has no row for an id its controller sent: it is filed under that id, so that closing it
   * here reaches the controller's row.
   */
  private openPreflightOperation(
    container: ComposeRuntimeUpdateMapping['container'],
    service: string,
    requestedOperationId: string | undefined,
  ): string | undefined {
    const operation = requestedOperationId
      ? updateOperationStore.getOperationById(requestedOperationId)
      : undefined;
    if (operation) {
      const open = operation.status === 'queued' || operation.status === 'in-progress';
      return open ? requestedOperationId : undefined;
    }
    return updateOperationStore.insertOperation({
      id: requestedOperationId,
      containerName: container.name ?? service,
      containerId: typeof container.id === 'string' ? container.id : undefined,
      // The failed event is built from this row alone. Without the
      // snapshot it names a container no notification can be matched to,
      // where the lifecycle's own failure event carries the container.
      container: container as Container,
    }).id;
  }

  /**
   * Bring update operations back in line with the compose file after a restore
   * failure. The runtime rollback has already terminalized them as
   * `rolled-back`, and `markOperationTerminal` refuses to rewrite a terminal
   * row, so without this the record would keep claiming a clean rollback while
   * the compose file is still mutated. Reopen those rows and terminalize them
   * again as a failed rollback carrying the combined error, which also emits a
   * superseding lifecycle event. Rows that already record a failed rollback are
   * left alone: they are not lying, and re-terminalizing them would only send a
   * duplicate notification.
   */
  private correctRolledBackOperationsAfterComposeRestoreFailure(
    mappings: ComposeRuntimeUpdateMapping[],
    runtimeContext: Record<string, unknown> | undefined,
    error: unknown,
  ): void {
    const lastError = getErrorMessage(error);
    const correctedOperationIds = new Set<string>();
    for (const { container } of mappings) {
      const operationId = getRequestedOperationId(container, runtimeContext);
      if (!operationId || correctedOperationIds.has(operationId)) {
        continue;
      }
      const operation = updateOperationStore.getOperationById(operationId);
      if (!isComposeRollbackRecordFor(operation, container)) {
        continue;
      }
      correctedOperationIds.add(operationId);
      // Reopening clears the batch fields, so carry them across: without them
      // the corrected row detaches from its batch and the superseding
      // update-failed event loses its batch id.
      updateOperationStore.reopenTerminalOperation(operationId, {
        status: 'in-progress',
        phase: 'rollback-started',
        batchId: operation.batchId,
        queuePosition: operation.queuePosition,
        queueTotal: operation.queueTotal,
      });
      updateOperationStore.markOperationTerminal(operationId, {
        status: 'failed',
        phase: 'rollback-failed',
        rollbackReason: operation.rollbackReason,
        lastError,
      });
    }
  }

  // Stryker disable next-line ArrayDeclaration: equivalent, normalizeComposeFileChain falls back to [composeFile] for an empty chain
  async loadComposeProcessingContext(composeFile, composeFiles = [composeFile]) {
    const composeFileChain = this.normalizeComposeFileChain(composeFile, composeFiles);
    const composeFileChainSummary = composeFileChain.join(', ');
    this.log.info(`Processing compose file: ${composeFileChainSummary}`);
    const composeByFile = new Map<string, unknown>();
    for (const composeFilePath of composeFileChain) {
      composeByFile.set(composeFilePath, await this.getComposeFileAsObject(composeFilePath));
    }
    const compose = await this.getComposeFileChainAsObject(composeFileChain, composeByFile);
    return {
      composeFileChain,
      composeFileChainSummary,
      composeByFile,
      compose,
    };
  }

  filterContainersBelongingToCompose(compose, containers, composeFileChainSummary) {
    return containers.filter((container) => {
      const belongs = doesContainerBelongToCompose(compose, container);
      if (!belongs) {
        this.log.warn(
          `Container ${container.name} not found in compose file ${composeFileChainSummary} (image mismatch)`,
        );
      }
      return belongs;
    });
  }

  async getComposeResolvedImages(composeFiles: string[], compose): Promise<Map<string, string>> {
    const composeServices = compose?.services ?? {};
    const hasInterpolatedImage = Object.values(composeServices).some(
      (service) =>
        isPlainObject(service) && typeof service.image === 'string' && service.image.includes('${'),
    );
    if (!hasInterpolatedImage || composeFiles.length === 0) {
      return new Map();
    }

    const environment: Record<string, string> = {};
    try {
      const projectEnvironmentFile = path.join(path.dirname(composeFiles[0]), '.env');
      const contents = await fs.readFile(projectEnvironmentFile, 'utf8');
      const environmentText =
        typeof contents === 'string'
          ? contents
          : new TextDecoder().decode(contents as unknown as Uint8Array);
      Object.assign(environment, parseComposeEnvironmentFile(environmentText));
    } catch {
      // An unavailable environment source cannot safely establish continuity.
    }

    const resolvedImages = new Map<string, string>();
    for (const [serviceName, service] of Object.entries(composeServices)) {
      if (!isPlainObject(service) || typeof service.image !== 'string') {
        continue;
      }
      const resolvedImage = resolveComposeInterpolation(service.image, environment);
      if (typeof resolvedImage === 'string' && !resolvedImage.includes('${')) {
        resolvedImages.set(serviceName, resolvedImage);
        continue;
      }
      const repositoryPart = getComposeRepositoryPart(service.image);
      const resolvedRepository = resolveComposeInterpolation(repositoryPart, environment);
      if (typeof resolvedRepository === 'string' && !resolvedRepository.includes('${')) {
        resolvedImages.set(
          serviceName,
          resolvedRepository + service.image.slice(repositoryPart.length),
        );
      }
    }
    return resolvedImages;
  }

  buildVersionMappingsForCompose(containersFiltered, compose, resolvedComposeImages = new Map()) {
    return containersFiltered
      .map((container) => {
        const map = this.mapCurrentVersionToUpdateVersion(compose, container);
        if (!map) {
          return undefined;
        }
        const runtimeImage = this.getContainerRuntimeImageReference(container);
        const composeUpdate = this.getComposeMutationImageReference(
          container,
          map.update,
          map.current,
        );
        return {
          container,
          runtimeImage,
          runtimeNormalized: normalizeImplicitLatest(runtimeImage),
          composeUpdate,
          composeUpdateNormalized: normalizeImplicitLatest(composeUpdate),
          currentResolved: resolveComposeImageForContinuity(
            map.current,
            resolvedComposeImages.get(map.service),
          ),
          ...map,
        };
      })
      .filter((entry) => entry !== undefined);
  }

  splitComposeAndRuntimeMappings(versionMappings) {
    const mappingsNeedingComposeUpdate = versionMappings.filter(
      ({ currentNormalized, composeUpdateNormalized }) =>
        currentNormalized !== composeUpdateNormalized,
    );
    const mappingsNeedingRuntimeUpdate = versionMappings.filter(
      ({ container, currentNormalized, updateNormalized }) =>
        container.updateAvailable === true ||
        hasRawUpdate(container) ||
        container.updateKind?.kind === 'digest' ||
        currentNormalized !== updateNormalized,
    );
    return {
      mappingsNeedingComposeUpdate,
      mappingsNeedingRuntimeUpdate,
    };
  }

  logAllComposeContainersUpToDate(composeFileChainSummary, versionMappings): void {
    this.log.info(
      `All containers in ${composeFileChainSummary} are already up to date (checked: ${versionMappings.map((m) => m.container.name).join(', ') || 'none'})`,
    );
  }

  async applyComposeFileMutationsByWritableFile(
    writableComposeFile,
    composeUpdates,
    composeFileChain,
    composeByFile,
  ): Promise<ComposeFileMutationSnapshot | undefined> {
    // Replace only the targeted compose service image values.
    const serviceImageUpdates = this.buildComposeServiceImageUpdates(composeUpdates);
    const parsedComposeFileObject = this.buildUpdatedComposeFileObjectForValidation(
      composeByFile.get(writableComposeFile),
      serviceImageUpdates,
    );
    const mutationResult = await this.mutateComposeFile(
      writableComposeFile,
      (composeFileText, composeFileMetadata) =>
        updateComposeServiceImagesInText(
          composeFileText,
          serviceImageUpdates,
          this.getCachedComposeDocument(
            composeFileMetadata.filePath,
            composeFileMetadata.mtimeMs,
            composeFileText,
          ),
        ),
      {
        composeFiles: composeFileChain,
        parsedComposeFileObject,
        captureSnapshot: true,
        backupFilePath: this.configuration.backup ? `${writableComposeFile}.back` : undefined,
        validateCurrentState: (composeFileText, filePath, currentComposeFileChain) =>
          this.assertComposeRepositoryContinuityFromFreshChain(
            currentComposeFileChain,
            filePath,
            composeFileText,
            composeUpdates,
          ),
      },
    );
    return isPlainObject(mutationResult) &&
      typeof mutationResult.filePath === 'string' &&
      typeof mutationResult.originalText === 'string'
      ? (mutationResult as ComposeFileMutationSnapshot)
      : undefined;
  }

  async maybeApplyComposeFileMutations(
    composeFileChain,
    composeByFile,
    composeFileChainSummary,
    mappingsNeedingComposeUpdate,
  ): Promise<ComposeFileMutationSnapshot[]> {
    if (mappingsNeedingComposeUpdate.length === 0) {
      return [];
    }

    if (this.configuration.dryrun) {
      this.log.warn(
        `Do not replace existing docker-compose file ${composeFileChainSummary} (dry-run mode enabled)`,
      );
      return [];
    }

    const composeUpdatesByWritableFile = await this.groupComposeUpdatesByWritableFile(
      composeFileChain,
      mappingsNeedingComposeUpdate,
      composeByFile,
    );

    const mutationSnapshots: ComposeFileMutationSnapshot[] = [];
    for (const [writableComposeFile, composeUpdates] of composeUpdatesByWritableFile.entries()) {
      const mutationSnapshot = await this.applyComposeFileMutationsByWritableFile(
        writableComposeFile,
        composeUpdates,
        composeFileChain,
        composeByFile,
      );
      /* v8 ignore next 3 -- mutation helpers return snapshots only when a write was required. */
      if (mutationSnapshot) {
        mutationSnapshots.push(mutationSnapshot);
      }
    }
    return mutationSnapshots;
  }

  async restoreComposeFileMutations(
    mutationSnapshots: ComposeFileMutationSnapshot[],
    options: RestoreComposeFileMutationOptions = {},
  ): Promise<void> {
    /* v8 ignore next 7 -- preserve mappings are covered through compose mutation grouping tests. */
    const preservedUpdatesByWritableFile =
      options.mappingsToPreserve && options.mappingsToPreserve.length > 0
        ? await this.groupComposeUpdatesByWritableFile(
            options.composeFileChain ?? mutationSnapshots.map((snapshot) => snapshot.filePath),
            options.mappingsToPreserve,
            options.composeByFile,
          )
        : new Map<string, unknown[]>();
    const restoreErrors: string[] = [];

    for (const mutationSnapshot of [...mutationSnapshots].reverse()) {
      try {
        await this.withComposeFileLock(mutationSnapshot.filePath, async (filePath) => {
          const preservedUpdates = preservedUpdatesByWritableFile.get(filePath) ?? [];
          const restoreText =
            preservedUpdates.length > 0
              ? updateComposeServiceImagesInText(
                  mutationSnapshot.originalText,
                  this.buildComposeServiceImageUpdates(preservedUpdates),
                  this.getCachedComposeDocument(
                    filePath,
                    Date.now(),
                    mutationSnapshot.originalText,
                  ),
                )
              : mutationSnapshot.originalText;
          await this.writeComposeFile(filePath, restoreText);
          // Stryker disable next-line BooleanLiteral: equivalent, restoreComposeFileMutations ignores the lock callback's result
          return true;
        });
      } catch (restoreError: unknown) {
        restoreErrors.push(`${mutationSnapshot.filePath}: ${getErrorMessage(restoreError)}`);
        this.log.warn(
          `Failed to restore compose file ${mutationSnapshot.filePath} after failed runtime refresh ` +
            `(${getErrorMessage(restoreError)}). Manual intervention may be required.`,
        );
      }
    }

    if (restoreErrors.length > 0) {
      throw new Error(`Failed to restore compose file mutations (${restoreErrors.join('; ')})`);
    }
  }

  /**
   * Resolve every container's lifecycle hook configuration, provenance check
   * included, before the batch pulls an image or writes the compose file. The
   * check used to run only at the start of each container's own lifecycle,
   * which in a batch is after the compose file was rewritten, after every
   * compose-file-once candidate was pulled, and after the services ahead of it
   * were recreated, so a `hook-provenance-unverified` failure arrived with all
   * of that already done (SEC-27). The check reads the running container and
   * the image it was created from, neither of which the batch has changed yet,
   * so each lifecycle is handed its answer instead of asking a second time.
   *
   * A failure is recorded the way the compose-file-once preflight records its
   * own: the container that failed terminalizes `failed` and the rest of the
   * batch `skipped-dependency`, since none of them was attempted.
   */
  private async runComposeHookProvenancePreflight(
    orderedMappings: ComposeRuntimeUpdateMapping[],
    requestedRuntimeContext: Record<string, unknown> | undefined,
  ): Promise<Map<object, ComposeHookConfig>> {
    const hookConfigByContainer = new Map<object, ComposeHookConfig>();
    for (const { container, service } of orderedMappings) {
      try {
        hookConfigByContainer.set(
          container,
          await this.buildHookConfig(container, {
            dockerApi: this.getWatcher(container).dockerApi,
          }),
        );
      } catch (error: unknown) {
        const failure = tagComposeFileOncePreflightError(error, {
          service,
          containerId: typeof container.id === 'string' ? container.id : undefined,
        });
        this.terminalizeComposeFileOncePreflightOperations(
          orderedMappings,
          requestedRuntimeContext,
          failure,
        );
        throw failure;
      }
    }
    return hookConfigByContainer;
  }

  /**
   * Pull, bind and gate every compose-file-once service in the batch. Runs
   * before `maybeApplyComposeFileMutations` so a candidate the gate rejects
   * leaves neither a rewritten compose file nor a stray `.back` behind
   * (DR-47); the contexts it returns are what the container updates then
   * refresh from, so nothing is pulled or bound twice.
   */
  private async runComposeFileOncePreflight(
    composeFile,
    composeFileChain,
    compose,
    orderedMappings: ComposeRuntimeUpdateMapping[],
    requestedRuntimeContext: Record<string, unknown> | undefined,
    versionMappings: ComposeRuntimeUpdateMapping[] = orderedMappings,
  ): Promise<Map<string, NonNullable<ComposeRuntimeRefreshOptions['runtimeContext']>>> {
    try {
      const composeFileOnceRuntimeContextByService =
        await this.buildComposeFileOnceRuntimeContextByService(orderedMappings, versionMappings);
      for (const { container, service } of orderedMappings) {
        const composeFileOnceRuntimeContext = composeFileOnceRuntimeContextByService.get(service);
        const composeContext: ComposeUpdateLifecycleContext = {
          composeFile,
          composeFiles: composeFileChain,
          service,
          serviceDefinition: compose.services[service],
          runtimeContext: mergeComposeFileOnceRuntimeContext(
            requestedRuntimeContext,
            composeFileOnceRuntimeContext,
          ),
        };
        let recordedUnboundWarning: boolean;
        try {
          recordedUnboundWarning = await this.runComposeFileOncePostPullGate(
            container,
            composeContext,
          );
        } catch (gateError: unknown) {
          throw tagComposeFileOncePreflightError(gateError, {
            service,
            containerId: typeof container.id === 'string' ? container.id : undefined,
          });
        }
        if (recordedUnboundWarning) {
          composeFileOnceRuntimeContextByService.set(service, {
            ...composeFileOnceRuntimeContext,
            securityGateUnboundWarnRecorded: true,
          });
        }
      }
      return composeFileOnceRuntimeContextByService;
    } catch (error: unknown) {
      this.terminalizeComposeFileOncePreflightOperations(
        orderedMappings,
        requestedRuntimeContext,
        error,
      );
      throw error;
    }
  }

  /**
   * Hand a compose-file-once service context a way to record the image ID a
   * runtime refresh resolved when the preflight's own inspect failed. The
   * merged context each replica gets is a copy, so without this the first
   * replica's recovery dies with it and the second replica resolves the tag
   * again (DR-54).
   */
  private attachRecoveredPulledImageIdSink(
    composeFileOnceRuntimeContextByService: Map<
      string,
      NonNullable<ComposeRuntimeRefreshOptions['runtimeContext']>
    >,
    service: string,
    composeFileOnceRuntimeContext: ComposeRuntimeContext | undefined,
  ): ComposeRuntimeContext | undefined {
    if (!composeFileOnceRuntimeContext) {
      return undefined;
    }
    return {
      ...composeFileOnceRuntimeContext,
      onPulledImageIdResolved: (pulledImageId: string) => {
        composeFileOnceRuntimeContextByService.set(service, {
          ...composeFileOnceRuntimeContext,
          pulledImageId,
        });
      },
    };
  }

  private isComposeFileOnceEnabled(): boolean {
    return this.configuration.composeFileOnce === true && this.configuration.dryrun !== true;
  }

  /** Dry-run writes nothing, so it wins over file-only. */
  private isComposeFileOnlyEnabled(): boolean {
    return this.configuration.fileOnly === true && this.configuration.dryrun !== true;
  }

  async runRuntimeUpdatesForComposeMappings(
    composeFile,
    composeFileChain,
    compose,
    mappingsNeedingRuntimeUpdate,
    runtimeContext?: unknown,
    completedRuntimeUpdates: ComposeRuntimeUpdateCompletion[] = [],
    lifecycleAlreadyAcquired = false,
    onSelfUpdateOperationId?: (operationId: string, updated: boolean) => void,
    lifecycleClassifications?: Map<object, 'current' | 'peer' | 'indeterminate'>,
    composeFileOnceRuntimeContextByService: Map<
      string,
      NonNullable<ComposeRuntimeRefreshOptions['runtimeContext']>
    > = new Map(),
    hookConfigByContainer: Map<object, ComposeHookConfig> = new Map(),
  ): Promise<Set<string>> {
    const requestedRuntimeContext =
      runtimeContext && typeof runtimeContext === 'object'
        ? (runtimeContext as Record<string, unknown>)
        : undefined;
    const composeFileOnceHandledServices = new Set<string>();
    const cancelledServices = new Set<string>();
    const composeFileOnceEnabled = this.isComposeFileOnceEnabled();
    const orderedMappings = sortMappingsByDependencyOrder(mappingsNeedingRuntimeUpdate);

    // Refresh all containers requiring a runtime update via the shared
    // lifecycle orchestrator (security gate, hooks, prune/backup, events), in
    // dependency-graph order (v1.7 Phase 6.1, #219) rather than discovery order.
    for (const { container, service } of orderedMappings) {
      const composeFileOnceApplied =
        composeFileOnceEnabled && composeFileOnceHandledServices.has(service);
      const composeFileOnceRuntimeContext = composeFileOnceRuntimeContextByService.get(service);
      // Only a service the preflight actually pulled, bound and gated may skip
      // the per-container gate. Without that context the batch has to fail
      // closed and run the ordinary gated path, or a caller that reaches this
      // method with no preflight would suppress the gate entirely.
      const composeFileOncePreflighted =
        composeFileOnceEnabled && composeFileOnceRuntimeContext !== undefined;
      // A container the hook preflight did not cover carries no configuration,
      // and its lifecycle then resolves one itself, provenance check included.
      const preflightedHookConfig = hookConfigByContainer.get(container);
      const composeContext: ComposeUpdateLifecycleContext = {
        composeFile,
        composeFiles: composeFileChain,
        service,
        serviceDefinition: compose.services[service],
        composeFileOnceApplied,
        // Preflight pulls each service's image exactly once, before any
        // replica's runtime update runs, so every preflighted replica skips
        // the pull, not just the first one to reach this loop. Re-pulling a
        // mutable tag for a later replica could resolve a different digest
        // than the one already bound and gated (DR-54). That holds whether or
        // not the preflight managed to bind a digest: an unbound service
        // carries the local image ID of the pull instead, and pulling again
        // per replica would reintroduce exactly the divergence the recorded
        // ID exists to prevent.
        skipPull: composeFileOncePreflighted,
        runtimeContext: mergeComposeFileOnceRuntimeContext(
          requestedRuntimeContext,
          this.attachRecoveredPulledImageIdSink(
            composeFileOnceRuntimeContextByService,
            service,
            composeFileOnceRuntimeContext,
          ),
        ),
        postPullGateCompleted: composeFileOncePreflighted,
        ...(preflightedHookConfig ? { hookConfig: preflightedHookConfig } : {}),
      };
      let runtimeUpdateRecorded = false;
      const recordRuntimeUpdate = () => {
        if (runtimeUpdateRecorded) {
          return;
        }
        runtimeUpdateRecorded = true;
        completedRuntimeUpdates.push({
          service,
          // Stryker disable OptionalChaining: equivalent, container is a mapping's container and always defined here
          /* v8 ignore next -- runtime update payloads usually include the container name. */
          ...(typeof container?.name === 'string' ? { containerName: container.name } : {}),
          // Stryker restore OptionalChaining
        });
      };
      composeContext.onRuntimeUpdateApplied = recordRuntimeUpdate;
      composeContext.onRuntimeUpdateCancelled = () => {
        cancelledServices.add(service);
        // Nothing was replaced, so the call below has nothing to record.
        runtimeUpdateRecorded = true;
      };
      const selfUpdateOperationIdHandler =
        lifecycleClassifications?.get(container) === 'current'
          ? onSelfUpdateOperationId
          : undefined;
      await this.runContainerUpdateLifecycle(container, composeContext, {
        lifecycleAlreadyAcquired,
        selfUpdateClassification: lifecycleClassifications?.get(container),
        onSelfUpdateOperationId: selfUpdateOperationIdHandler,
      });
      recordRuntimeUpdate();
      // Only a preflighted service may be marked handled. On the fail-closed
      // fallback each container runs the ordinary gated refresh, and marking
      // the service handled would make a later replica skip that refresh, and
      // with it the post-pull gate that runs inside it.
      if (composeFileOncePreflighted) {
        composeFileOnceHandledServices.add(service);
      }
    }
    return cancelledServices;
  }

  async applyComposeMutationsAndRuntimeUpdates(
    composeFile,
    composeFileChain,
    composeByFile,
    composeFileChainSummary,
    compose,
    mappingsNeedingComposeUpdate,
    mappingsNeedingRuntimeUpdate,
    runtimeContext,
    lifecycleAlreadyAcquired = false,
    onSelfUpdateOperationId?: (operationId: string, updated: boolean) => void,
    lifecycleClassifications?: Map<object, 'current' | 'peer' | 'indeterminate'>,
    versionMappings: ComposeRuntimeUpdateMapping[] = mappingsNeedingRuntimeUpdate,
  ): Promise<boolean> {
    const requestedRuntimeContext =
      runtimeContext && typeof runtimeContext === 'object'
        ? (runtimeContext as Record<string, unknown>)
        : undefined;
    const orderedMappings = sortMappingsByDependencyOrder(mappingsNeedingRuntimeUpdate);
    // Hook provenance is settled for the whole batch first, in every mode: it
    // needs nothing pulled, so a failure here costs no pull and no file write
    // (SEC-27).
    const hookConfigByContainer = await this.runComposeHookProvenancePreflight(
      orderedMappings,
      requestedRuntimeContext,
    );
    // Compose-file-once gates the whole batch before the compose file is
    // touched, so a rejected candidate leaves no rewritten file and no `.back`
    // to clean up (DR-47).
    const composeFileOnceRuntimeContextByService = this.isComposeFileOnceEnabled()
      ? await this.runComposeFileOncePreflight(
          composeFile,
          composeFileChain,
          compose,
          orderedMappings,
          requestedRuntimeContext,
          versionMappings,
        )
      : undefined;
    const mutationSnapshots = await this.maybeApplyComposeFileMutations(
      composeFileChain,
      composeByFile,
      composeFileChainSummary,
      mappingsNeedingComposeUpdate,
    );
    const completedRuntimeUpdates: ComposeRuntimeUpdateCompletion[] = [];
    let cancelledServices: Set<string> | undefined;
    try {
      cancelledServices = await this.runRuntimeUpdatesForComposeMappings(
        composeFile,
        composeFileChain,
        compose,
        mappingsNeedingRuntimeUpdate,
        runtimeContext,
        completedRuntimeUpdates,
        lifecycleAlreadyAcquired,
        onSelfUpdateOperationId,
        lifecycleClassifications,
        composeFileOnceRuntimeContextByService,
        hookConfigByContainer,
      );
    } catch (runtimeError: unknown) {
      if (completedRuntimeUpdates.length === 0) {
        try {
          await this.restoreComposeFileMutations(mutationSnapshots);
        } catch (restoreError: unknown) {
          // restoreComposeFileMutations already logged the restore failure; carry it
          // on the runtime error so the caller records that the file needs repair.
          const failure = withComposeRestoreFailure(runtimeError, restoreError);
          this.correctRolledBackOperationsAfterComposeRestoreFailure(
            mappingsNeedingRuntimeUpdate,
            requestedRuntimeContext,
            failure,
          );
          throw failure;
        }
      } else {
        /* v8 ignore next 4 -- service is a fallback for malformed runtime update payloads. */
        const completedServices = completedRuntimeUpdates
          .map((update) => update.containerName || update.service)
          .join(', ');
        const completedServiceNames = new Set(
          completedRuntimeUpdates.map((update) => update.service),
        );
        try {
          await this.restoreComposeFileMutations(mutationSnapshots, {
            composeFileChain,
            composeByFile,
            mappingsToPreserve: mappingsNeedingComposeUpdate.filter(({ service }) =>
              completedServiceNames.has(service),
            ),
          });
        } catch (restoreError: unknown) {
          // restoreComposeFileMutations already logged the restore failure; carry it
          // on the runtime error rather than claiming a restore that did not happen.
          const failure = withComposeRestoreFailure(runtimeError, restoreError);
          this.correctRolledBackOperationsAfterComposeRestoreFailure(
            mappingsNeedingRuntimeUpdate,
            requestedRuntimeContext,
            failure,
          );
          throw failure;
        }
        this.log.warn(
          `Restored compose file mutations for ${composeFileChainSummary} after failed runtime refresh while ` +
            `preserving completed services (${completedServices}). Manual intervention may be required.`,
        );
      }
      throw runtimeError;
    }
    if (cancelledServices?.size) {
      // A cancelled service goes back to the image it still runs.
      const completed = new Set(completedRuntimeUpdates.map((update) => update.service));
      await this.restoreComposeFileMutations(mutationSnapshots, {
        composeFileChain,
        composeByFile,
        mappingsToPreserve: mappingsNeedingComposeUpdate.filter(
          ({ service }) => completed.has(service) || !cancelledServices.has(service),
        ),
      });
    }
    return true;
  }

  /**
   * Leave out every service whose update would kill a Drydock, before anything
   * is pulled or written, and close its operations as failed. What depends on
   * one is left out too and closed as `skipped-dependency`. The rest of the
   * batch goes on; with nothing left, the refusal is thrown.
   */
  private async withoutUpdatesThatKillDrydock(
    runtimeMappings: ComposeRuntimeUpdateMapping[],
    composeMappings: ComposeRuntimeUpdateMapping[],
    runtimeContext: unknown,
    lifecycleClassifications: Map<object, 'current' | 'peer' | 'indeterminate'>,
  ) {
    const refused = new Map<string, Error>();
    for (const { container, service } of runtimeMappings) {
      // A self update has a helper that brings Drydock back.
      if (lifecycleClassifications.get(container) === 'current') {
        continue;
      }
      const refusal = await getDrydockPidNamespaceRefusal(
        this.getWatcher(container).dockerApi,
        container.name,
        this.log,
      );
      if (refusal) {
        refused.set(service, refusal);
      }
    }
    const blocked = new Set(refused.keys());
    if (refused.size > 0) {
      const { mappingById, edges } = buildMappingDependencyGraph(runtimeMappings);
      const dependentsByDependency = buildDependentsByDependency(edges);
      for (const [service, refusal] of refused) {
        this.log.warn(refusal.message);
        const upstream = runtimeMappings.filter((mapping) => mapping.service === service);
        const skipped = blockDependentServices(
          service,
          mappingById,
          dependentsByDependency,
          blocked,
        );
        for (const { container } of skipped) {
          this.log.warn(
            `Skipping the update of ${container.name}: ${upstream[0].container.name}, which it depends on, is not updated`,
          );
        }
        const dependents = skipped.flatMap((dependent) =>
          runtimeMappings.filter((other) => other.service === dependent.service),
        );
        this.terminalizeComposeFileOncePreflightOperations(
          [...upstream, ...dependents],
          runtimeContext as Record<string, unknown> | undefined,
          tagComposeFileOncePreflightError(refusal, {
            service,
            containerId: upstream[0].container.id as string | undefined,
          }),
        );
      }
    }
    const allowed = ({ service }: ComposeRuntimeUpdateMapping) => !blocked.has(service);
    const allowedRuntimeMappings = runtimeMappings.filter(allowed);
    if (allowedRuntimeMappings.length === 0) {
      throw refused.values().next().value;
    }
    return {
      runtimeMappings: allowedRuntimeMappings,
      composeMappings: composeMappings.filter(allowed),
    };
  }

  /**
   * Process a specific compose file with its associated containers.
   * @param composeFile
   * @param containers
   * @returns {Promise<boolean>} true if runtime updates were applied, false otherwise
   */
  async processComposeFile(
    composeFile,
    containers,
    // Stryker disable next-line ArrayDeclaration: equivalent, normalizeComposeFileChain falls back to [composeFile] for an empty chain
    composeFiles = [composeFile],
    runtimeContext?: unknown,
  ): Promise<boolean> {
    const { composeFileChain, composeFileChainSummary, composeByFile, compose } =
      await this.loadComposeProcessingContext(composeFile, composeFiles);
    const containersFiltered = this.filterContainersBelongingToCompose(
      compose,
      containers,
      composeFileChainSummary,
    );

    if (containersFiltered.length === 0) {
      this.log.warn(`No containers found in compose file ${composeFileChainSummary}`);
      return false;
    }

    const resolvedComposeImages = await this.getComposeResolvedImages(composeFileChain, compose);
    const versionMappings = this.buildVersionMappingsForCompose(
      containersFiltered,
      compose,
      resolvedComposeImages,
    );
    const {
      mappingsNeedingComposeUpdate: composeCandidates,
      mappingsNeedingRuntimeUpdate: runtimeCandidates,
    } = this.splitComposeAndRuntimeMappings(versionMappings);
    // With an opt-in env file, an interpolated image is staged there instead of
    // refused; every other interpolated image keeps the refusal below.
    const envTagMappings =
      this.getComposeEnvFileSetting() === undefined
        ? []
        : runtimeCandidates.filter(
            ({ current }) => getComposeImageInterpolationVariables(current).length > 0,
          );
    const withoutEnvTagMappings = (mappings: typeof runtimeCandidates) =>
      // Stryker disable next-line ConditionalExpression: equivalent, filtering against an empty list returns the same mappings
      envTagMappings.length === 0
        ? mappings
        : mappings.filter((mapping) => !envTagMappings.includes(mapping));
    const mappingsNeedingRuntimeUpdate = withoutEnvTagMappings(runtimeCandidates);
    // The compose file is never rewritten for a staged service.
    const mappingsNeedingComposeUpdate = withoutEnvTagMappings(composeCandidates);
    // Refuse before reconciliation, any lock, write or container change
    // (dry-run included): the variable's value is not ours to flatten.
    this.assertComposeImageNotInterpolated(composeFileChainSummary, mappingsNeedingRuntimeUpdate);
    this.reconcileComposeMappings(composeFileChainSummary, versionMappings);

    if (envTagMappings.length > 0) {
      await this.stageComposeEnvTagMappings(
        composeFileChain,
        composeByFile,
        envTagMappings,
        runtimeContext,
      );
    }

    if (mappingsNeedingRuntimeUpdate.length === 0) {
      if (envTagMappings.length === 0) {
        this.logAllComposeContainersUpToDate(composeFileChainSummary, versionMappings);
      }
      return false;
    }

    // File-only writes the compose file and stops, so there is no lifecycle to
    // classify, no self-update to retain and no container to recreate. It only
    // takes the compose file and container locks the write itself needs.
    if (this.isComposeFileOnlyEnabled()) {
      const fileOnlyLockKeys: string[] = [
        ...buildComposeFileLockKeys(containersFiltered[0], composeFileChain),
        ...new Set(
          mappingsNeedingRuntimeUpdate.flatMap(({ container }) =>
            this.getUpdateLockKeys(container),
          ),
        ),
      ] as string[];
      return withContainerUpdateLocks(fileOnlyLockKeys, async () => {
        await this.stageComposeFileOnlyMappings(
          composeFileChain,
          composeByFile,
          composeFileChainSummary,
          mappingsNeedingComposeUpdate,
          mappingsNeedingRuntimeUpdate,
          runtimeContext,
        );
        return false;
      });
    }

    const lifecycleClassifications = new Map<object, 'current' | 'peer' | 'indeterminate'>();
    const lifecycleAccessOptions = await Promise.all(
      mappingsNeedingRuntimeUpdate.map(async ({ container }) => {
        const classification = await this.classifySelfUpdate(container);
        lifecycleClassifications.set(container, classification);
        if (classification === 'indeterminate') {
          throw new Error('Drydock container identity is indeterminate; refusing unsafe update');
        }
        const infrastructureUpdate = this.isInfrastructureUpdate(container);
        return {
          bypassGlobalCap: classification === 'current' || infrastructureUpdate,
          exclusive: classification === 'current' || infrastructureUpdate,
        };
      }),
    );
    const exclusiveLifecycleRequired = lifecycleAccessOptions.some(({ exclusive }) => exclusive);
    const bypassGlobalCap = lifecycleAccessOptions.some(
      ({ bypassGlobalCap: shouldBypassGlobalCap }) => shouldBypassGlobalCap,
    );
    const composeFileLockKeys = buildComposeFileLockKeys(containersFiltered[0], composeFileChain);
    const updateLockKeys: string[] = [
      ...composeFileLockKeys,
      ...new Set(
        mappingsNeedingRuntimeUpdate.flatMap(({ container }) => this.getUpdateLockKeys(container)),
      ),
    ] as string[];
    let selfUpdateOperationId: string | undefined;
    return withContainerUpdateLocks(
      updateLockKeys,
      async () => {
        const onSelfUpdateOperationId = (operationId: string, updated: boolean) => {
          if (updated) {
            selfUpdateOperationId = operationId;
          }
        };
        const { runtimeMappings, composeMappings } = await this.withoutUpdatesThatKillDrydock(
          mappingsNeedingRuntimeUpdate,
          mappingsNeedingComposeUpdate,
          runtimeContext,
          lifecycleClassifications,
        );
        return this.applyComposeMutationsAndRuntimeUpdates(
          composeFile,
          composeFileChain,
          composeByFile,
          composeFileChainSummary,
          compose,
          composeMappings,
          runtimeMappings,
          runtimeContext,
          true,
          onSelfUpdateOperationId,
          lifecycleClassifications,
          versionMappings,
        );
      },
      {
        bypassGlobalCap,
        exclusive: exclusiveLifecycleRequired,
        dockerHostKeys: mappingsNeedingRuntimeUpdate.map(({ container }) =>
          dockerHostKey(container.watcher, container.agent),
        ),
        retainExclusiveOnResult: (result) =>
          exclusiveLifecycleRequired && result === true && selfUpdateOperationId
            ? { operationId: selfUpdateOperationId }
            : undefined,
        retainExclusiveOnError: () =>
          exclusiveLifecycleRequired && selfUpdateOperationId
            ? { operationId: selfUpdateOperationId }
            : undefined,
      },
    );
  }

  async resolveComposeServiceContext(
    container,
    currentImage,
    options: { allowInterpolatedImage?: boolean } = {},
  ) {
    const composeFiles = await this.resolveComposeFilesForContainer(container);
    if (composeFiles.length === 0) {
      throw new Error(`No compose file configured for ${container.name}`);
    }

    const composeByFile = new Map<string, unknown>();
    for (const composeFilePath of composeFiles) {
      composeByFile.set(composeFilePath, await this.getComposeFileAsObject(composeFilePath));
    }
    const compose = await this.getComposeFileChainAsObject(composeFiles, composeByFile);
    const resolvedComposeImages = await this.getComposeResolvedImages(composeFiles, compose);
    const service = getServiceKey(compose, container, currentImage);
    // Stryker disable next-line OptionalChaining: equivalent, getComposeFileChainAsObject always returns an object with a services map
    if (!service || !compose?.services?.[service]) {
      const composeFileSummary = composeFiles.join(', ');
      throw new Error(
        `Unable to resolve compose service for ${container.name} from ${composeFileSummary}`,
      );
    }

    // Only the read-only env-tag preview may look at an interpolated image;
    // every update path keeps refusing it.
    if (options.allowInterpolatedImage !== true) {
      this.assertComposeImageNotInterpolated(composeFiles.join(', '), [
        // Stryker disable next-line OptionalChaining: equivalent, the guard above proved compose.services[service] exists
        { service, current: (compose as ComposeFileWithServices).services?.[service]?.image },
      ]);
    }
    this.assertComposeRepositoryContinuity(composeFiles.join(', '), [
      {
        container,
        service,
        runtimeImage: currentImage,
        // Stryker disable next-line OptionalChaining: equivalent, the guard above proved compose.services[service] exists
        current: (compose as ComposeFileWithServices).services?.[service]?.image,
        currentResolved: resolveComposeImageForContinuity(
          // Stryker disable next-line OptionalChaining: equivalent, the guard above proved compose.services[service] exists
          (compose as ComposeFileWithServices).services?.[service]?.image,
          resolvedComposeImages.get(service),
        ),
      },
    ]);
    const composeFile = await this.getWritableComposeFileForService(
      composeFiles,
      service,
      composeByFile,
    );
    return { composeFile, composeFiles, compose, service };
  }

  getComposeEnvFileSetting(): string | undefined {
    const envFile = this.configuration.envfile?.trim();
    return envFile === '' ? undefined : envFile;
  }

  /**
   * Resolve the configured env file, relative to the first compose file's
   * directory, to a real path that must be a regular file inside that
   * directory (symlinks followed).
   */
  async resolveComposeEnvFilePath(composeFiles: string[]) {
    return resolveContainedComposeEnvFile(
      path.dirname(composeFiles[0]),
      this.getComposeEnvFileSetting() as string,
    );
  }

  /**
   * Run the pre-update security gate for a candidate that is staged, not
   * pulled. It is the same signature check and vulnerability scan the pull path
   * runs, with the same refusals and audit entries, but against the candidate
   * image in the registry: the scanners resolve a remote reference, so nothing
   * has to be pulled first. The scan covers the tag as it resolves now; the pull
   * at `docker compose up` is Compose's own and is not scanned again by drydock.
   * A refusal ends the operation as failed, as it does on the pull path.
   */
  private async gateStagedCandidate(
    container,
    logContainer,
    runtimeContext?: unknown,
  ): Promise<void> {
    const registry = this.resolveRegistryManager(container, logContainer, {
      allowAnonymousFallback: true,
    });
    const newImage = this.getNewImageFullName(registry, container);
    const auth = await this.getPullAuthForReference(registry, container, newImage, logContainer);
    const operationId = getRequestedOperationId(container, runtimeContext);
    try {
      await this.verifySignaturePreUpdate({ newImage, auth }, container, logContainer);
      await this.scanAndGatePostPull({ newImage, auth }, container, logContainer, {
        operationId,
        setPhase: (phase) => {
          if (operationId) {
            this.setOperationPhaseIfOpen(operationId, phase);
          }
        },
      });
    } catch (error: unknown) {
      if (operationId) {
        updateOperationStore.markOperationTerminal(operationId, {
          status: 'failed',
          phase: 'failed',
          lastError: getErrorMessage(error),
        });
      }
      throw error;
    }
  }

  /**
   * Stage each interpolated image tag update in the opt-in env file and stop:
   * nothing is pulled, recreated or restarted, and services that share the
   * variable are left alone until the next `docker compose up`. The outcome is
   * reported as staged (a `succeeded` operation in the `staged` phase, a
   * `update-staged` audit entry), never as an applied update, and the
   * container record is left alone so the update stays available until applied.
   */
  async stageComposeEnvTagMappings(
    composeFileChain: string[],
    composeByFile: Map<string, unknown>,
    mappings: Array<ComposeRuntimeUpdateMapping & { update: string }>,
    runtimeContext?: unknown,
  ): Promise<void> {
    const dryRun = this.configuration.dryrun === true;
    for (const { container, service, update } of mappings) {
      const logContainer = this.log.child({ container: container.name });
      const newTag = extractImageTag(update);
      const digestRefusal = refuseDigestOnlyEnvTagUpdate({
        // Stryker disable next-line OptionalChaining: equivalent, a mapping with no updateKind never reaches staging because getNewImageFullName dereferences it first
        updateKind: container.updateKind?.kind,
        runningTag: container.image.tag.value,
        newTag,
      });
      if (digestRefusal) {
        throw new ComposeEnvTagError(digestRefusal.code, digestRefusal.reason);
      }
      await this.gateStagedCandidate(container, logContainer, runtimeContext);
      const stageInput = {
        composeDocuments: composeFileChain.map((composeFilePath) =>
          composeByFile.get(composeFilePath),
        ),
        service,
        newTag,
        runningTag: container.image.tag.value,
        dryRun,
        log: this.log,
      };
      const contained = await this.resolveComposeEnvFilePath(composeFileChain);
      if (contained.ok === false) {
        throw new ComposeEnvTagError(contained.code, contained.reason);
      }
      const result = (await this.withComposeFileLock(contained.envFile, async (lockedFile) => {
        // The path is resolved again under the lock, so a file or symlink swapped
        // in since the first check cannot redirect the write.
        const locked = await this.resolveComposeEnvFilePath(composeFileChain);
        if (locked.ok === false) {
          throw new ComposeEnvTagError(locked.code, locked.reason);
        }
        if (locked.envFile !== lockedFile) {
          throw new ComposeEnvTagError(
            'env-file-drifted',
            `The env file ${lockedFile} now resolves to ${locked.envFile}, so it was not modified.`,
          );
        }
        return stageComposeEnvTagUpdate({ ...stageInput, envFile: lockedFile });
      })) as ComposeEnvTagStageResult;
      const message = buildComposeEnvTagStageMessage(result, dryRun);
      const operationId = getRequestedOperationId(container, runtimeContext);
      if (dryRun) {
        logContainer.warn(message);
        if (operationId) {
          updateOperationStore.markOperationTerminal(operationId, {
            status: 'succeeded',
            phase: 'dryrun',
          });
        }
        continue;
      }
      logContainer.info(message);
      this.recordAudit('update-staged', container, 'info', message);
      this._stagedEnvTagContainerKeys.add(getComposeEnvTagStageKey(container));
      if (operationId) {
        updateOperationStore.markOperationTerminal(operationId, {
          status: 'succeeded',
          phase: 'staged',
        });
      }
    }
  }

  /**
   * File-only mode: write each updated image into the compose file and stop.
   * The write goes through the same backup, validation, compare-and-set and
   * containment path as an applied update, and the candidate passes the same
   * security gate first. Nothing is pulled, recreated, hooked or monitored.
   *
   * The outcome is reported as staged, exactly as an env-file stage is (a
   * `succeeded` operation in the `staged` phase, an `update-staged` audit
   * entry), never as an applied update, and the container record is left alone
   * so the update stays available until the operator applies it.
   *
   * A service whose compose file already names the target is a no-op: no
   * rewrite, no backup, no audit entry. The operation still ends staged so it
   * does not sit open. A digest-only update has nothing to write into a tag
   * and is refused instead of being reported as already staged.
   */
  async stageComposeFileOnlyMappings(
    composeFileChain: string[],
    composeByFile: Map<string, unknown>,
    composeFileChainSummary: string,
    mappingsNeedingComposeUpdate: ComposeFileOnlyMapping[],
    mappingsNeedingRuntimeUpdate: ComposeFileOnlyMapping[],
    runtimeContext?: unknown,
  ): Promise<void> {
    const writeMappings = mappingsNeedingRuntimeUpdate.filter((mapping) =>
      mappingsNeedingComposeUpdate.includes(mapping),
    );
    for (const mapping of mappingsNeedingRuntimeUpdate) {
      if (!writeMappings.includes(mapping)) {
        this.refuseComposeFileOnlyDigestUpdate(mapping);
      }
    }
    for (const { container } of writeMappings) {
      await this.gateStagedCandidate(
        container,
        this.log.child({ container: container.name }),
        runtimeContext,
      );
    }
    const mutationSnapshots = await this.maybeApplyComposeFileMutations(
      composeFileChain,
      composeByFile,
      composeFileChainSummary,
      writeMappings,
    );
    const written = mutationSnapshots.length > 0;
    for (const mapping of mappingsNeedingRuntimeUpdate) {
      const { container } = mapping;
      const mappingWritten = written && writeMappings.includes(mapping);
      const message = buildComposeFileOnlyStageMessage(
        mapping,
        composeFileChainSummary,
        mappingWritten,
      );
      this.log.child({ container: container.name }).info(message);
      if (mappingWritten) {
        this.recordAudit('update-staged', container, 'info', message);
      }
      this._stagedEnvTagContainerKeys.add(getComposeEnvTagStageKey(container));
      const operationId = getRequestedOperationId(container, runtimeContext);
      if (operationId) {
        updateOperationStore.markOperationTerminal(operationId, {
          status: 'succeeded',
          phase: 'staged',
        });
      }
    }
  }

  /**
   * A compose file that already names the target has nothing left to stage,
   * unless the update is a digest-only change: then the file names the running
   * tag and the new digest has nowhere to go. With digest pinning the file
   * records the digest, so a file already pinned to it really is staged.
   */
  private refuseComposeFileOnlyDigestUpdate(mapping: ComposeFileOnlyMapping): void {
    if (this.configuration.digestPinning === true) {
      return;
    }
    const { container } = mapping;
    const refusal = refuseDigestOnlyEnvTagUpdate({
      updateKind: container.updateKind?.kind,
      runningTag: container.image.tag.value,
      newTag: extractImageTag(mapping.update),
    });
    if (refusal) {
      throw new Error(
        `Cannot stage the update for ${container.name} in file-only mode: it is a digest-only ` +
          `update, so the tag stays ${container.image.tag.value} and the compose file has ` +
          'nothing to change. Pin the image by tag so updates move the tag, enable ' +
          'digestPinning, or pull and recreate the service yourself.',
      );
    }
  }

  /**
   * Preview moving an interpolated image tag by editing the opt-in env file.
   * Resolves and describes the change only; the env file is never written.
   */
  async previewComposeEnvTag(
    composeFiles: string[],
    service: string,
    newImage: unknown,
    container: { updateKind?: { kind?: string }; image: { tag: { value?: string } } },
  ): Promise<ComposeEnvTagResult & { summary?: string }> {
    const digestRefusal = refuseDigestOnlyEnvTagUpdate({
      updateKind: container.updateKind?.kind,
      runningTag: container.image.tag.value,
      newTag: extractImageTag(newImage),
    });
    if (digestRefusal) {
      return digestRefusal;
    }
    const contained = await this.resolveComposeEnvFilePath(composeFiles);
    if (contained.ok === false) {
      return contained;
    }
    const composeDocuments = await Promise.all(
      composeFiles.map((composeFile) => this.getComposeFileAsObject(composeFile)),
    );
    const result = await resolveComposeEnvTagUpdate({
      composeDocuments,
      service,
      newTag: extractImageTag(newImage),
      envFile: contained.envFile,
    });
    if (!result.ok) {
      return result;
    }
    return {
      ...result,
      summary: `${result.variable}: ${result.currentValue} -> ${result.nextValue} in ${result.envFile}`,
    };
  }

  async preview(container) {
    const preview = await super.preview(container);
    if (!preview || typeof preview !== 'object' || 'error' in preview) {
      return preview;
    }

    const registry = getState().registry[container.image.registry.name];
    const currentImage = registry.getImageFullName(container.image, container.image.tag.value);
    const envFileConfigured = this.getComposeEnvFileSetting() !== undefined;
    const { composeFile, composeFiles, compose, service } = await this.resolveComposeServiceContext(
      container,
      currentImage,
      { allowInterpolatedImage: envFileConfigured },
    );

    // Stryker disable next-line OptionalChaining: equivalent, resolveComposeServiceContext only returns a service that exists in compose.services
    const serviceImage = (compose as ComposeFileWithServices)?.services?.[service]?.image;
    if (envFileConfigured && getComposeImageInterpolationVariables(serviceImage).length > 0) {
      // Read-only: describes the env-file change the update would stage.
      const envTag = await this.previewComposeEnvTag(
        composeFiles,
        service,
        preview.newImage,
        container,
      );
      return {
        ...preview,
        compose: {
          files: composeFiles,
          paths: composeFiles,
          service,
          mutation: {
            intent: 'update-compose-env-tag',
            dryRun: Boolean(this.configuration.dryrun),
            willWrite: envTag.ok && !this.configuration.dryrun,
          },
          envTag,
        },
      };
    }

    const mapping = this.mapCurrentVersionToUpdateVersion(compose, container);
    const currentServiceImage =
      // Stryker disable next-line OptionalChaining: equivalent, resolveComposeServiceContext only returns a service that exists in compose.services
      mapping?.current || (compose as ComposeFileWithServices)?.services?.[service]?.image;
    const targetServiceImage = mapping
      ? this.getComposeMutationImageReference(container, mapping.update, currentServiceImage)
      : preview.newImage;
    const composePreview = {
      files: composeFiles,
      paths: composeFiles,
      service,
      mutation: {
        intent: 'update-compose-service-image',
        dryRun: Boolean(this.configuration.dryrun),
        willWrite: !this.configuration.dryrun,
      },
    } as {
      files: string[];
      paths: string[];
      service: string;
      mutation: {
        intent: string;
        dryRun: boolean;
        willWrite: boolean;
      };
      patch?: {
        path: string;
        format: string;
        diff: string;
      };
    };

    if (currentServiceImage && targetServiceImage && currentServiceImage !== targetServiceImage) {
      composePreview.patch = buildComposePatchPreview(
        composeFile,
        service,
        currentServiceImage,
        targetServiceImage,
      );
    }

    return {
      ...preview,
      compose: composePreview,
    };
  }

  async updateContainerWithCompose(composeFile, service, container, options = {}) {
    return this.refreshComposeServiceWithDockerApi(composeFile, service, container, options);
  }

  async createContainer(dockerApi, containerToCreate, containerName, logContainer) {
    logContainer.info(`Create container ${containerName}`);
    let newContainer: DockerContainerHandle | undefined;
    try {
      assertVisibleCreateConfig(containerToCreate, containerName);
      let containerToCreatePayload = containerToCreate;
      /* v8 ignore next -- Docker create payloads normally include NetworkingConfig.EndpointsConfig. */
      const endpointsConfig = containerToCreate.NetworkingConfig?.EndpointsConfig || {};
      const endpointNetworkNames = Object.keys(endpointsConfig);
      const additionalNetworkNames: string[] = [];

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
    } catch (error: unknown) {
      attachCreatedContainerCandidate(error, newContainer);
      logContainer.warn(
        `Error when creating container ${containerName} (${getErrorMessage(error)})`,
      );
      throw error;
    }
  }

  /**
   * Normalize Docker image and daemon Architecture strings to Docker platform
   * architecture names. Returns undefined for unknown architectures (treated as
   * compatible to avoid false-positive blocks on exotic platforms).
   */
  private static normalizeDockerArchitecture(architecture: string): string | undefined {
    const map: Record<string, string> = {
      amd64: 'amd64',
      x86_64: 'amd64',
      x64: 'amd64',
      aarch64: 'arm64',
      arm64: 'arm64',
      arm: 'arm',
      armv6: 'arm',
      armv7: 'arm',
      armhf: 'arm',
      '386': '386',
      i386: '386',
      i686: '386',
      ia32: '386',
      ppc64le: 'ppc64le',
      ppc64: 'ppc64',
      s390x: 's390x',
      riscv64: 'riscv64',
    };
    return map[architecture.toLowerCase()];
  }

  // Stryker disable ConditionalExpression,BlockStatement,OptionalChaining: equivalent, a missing info function, an undefined info result and a rejected call all end in the TypeError or rejection caught below and return undefined
  private static async getDockerDaemonArchitecture(
    dockerApi: DockerApiLike,
  ): Promise<string | undefined> {
    if (typeof dockerApi.info !== 'function') {
      return undefined;
    }
    try {
      const info = await readWithDeadline(dockerApi.info(), 'Daemon info');
      /* v8 ignore next 3 -- Docker info normally reports a nonblank Architecture string. */
      return typeof info?.Architecture === 'string' && info.Architecture.trim() !== ''
        ? info.Architecture.trim()
        : undefined;
    } catch (error: unknown) {
      if (isDockerReadTimeout(error)) {
        throw error;
      }
      /* v8 ignore next -- Docker info failures skip the architecture gate. */
      return undefined;
    }
  }

  // Stryker restore ConditionalExpression,BlockStatement,OptionalChaining
  private static attachComposeRollbackOutcome(
    error: unknown,
    rollbackOutcome: ComposeRollbackOutcome,
  ): void {
    /* v8 ignore next 3 -- helper only receives object errors from compose rollback paths. */
    if (!error || typeof error !== 'object') {
      return;
    }
    (error as ComposeRollbackError).composeRollbackOutcome = rollbackOutcome;
  }

  /**
   * Pre-flight guard: inspect the just-pulled image and verify its architecture
   * matches the Docker daemon before performing any destructive step. Throws a clear,
   * actionable error on mismatch so the running container is left untouched.
   *
   * Skipped when dockerApi does not expose getImage/info (older mocks / proxies) —
   * in that case we fall through to the existing stop/create sequence and let
   * Docker surface its own error.
   *
   * `requireLocalImage` turns a failed inspect from "let create report it" into
   * the refusal it has to be when nothing pulled on this path. Letting create
   * report a missing image is only harmless behind a pull, which would have
   * failed first; behind `skipPull` the create is reached with the running
   * container already removed, and the rollback net then restores the old
   * `Config.Image`, which on an automatic rollback is the failing update the
   * rollback was undoing (DR-110).
   */
  async verifyPulledImageCompatibility(
    dockerApi: DockerApiLike,
    newImage: string,
    logContainer: { info: (msg: string) => void; warn: (msg: string) => void },
    options: { requireLocalImage?: boolean } = {},
  ): Promise<void> {
    if (typeof dockerApi.getImage !== 'function') {
      return;
    }
    let imageInspect: { Architecture?: string; Os?: string } | undefined;
    try {
      imageInspect = await readWithDeadline(
        dockerApi.getImage(newImage).inspect(),
        `Inspect of image ${newImage}`,
      );
    } catch (error: unknown) {
      if (isDockerReadTimeout(error)) {
        throw error;
      }
      if (options.requireLocalImage === true) {
        throw new Error(
          `Cannot recreate from ${newImage}: the image is not available locally and this operation does not pull it (${getErrorMessage(error)}). ` +
            `The running container has been left untouched.`,
        );
      }
      // Image inspect failed — not a hard error; Docker will surface the real
      // problem during container creation.
      return;
    }
    if (!imageInspect?.Architecture) {
      return;
    }
    const imageArch = imageInspect.Architecture;
    const daemonArch = await Dockercompose.getDockerDaemonArchitecture(dockerApi);
    if (!daemonArch) {
      return;
    }
    const normalizedImageArch = Dockercompose.normalizeDockerArchitecture(imageArch);
    const normalizedDaemonArch = Dockercompose.normalizeDockerArchitecture(daemonArch);
    /* v8 ignore next 4 -- unknown architectures are treated as compatible by design. */
    if (normalizedImageArch === undefined || normalizedDaemonArch === undefined) {
      // Unknown architecture — treat as compatible to avoid false-positive blocks.
      return;
    }
    if (normalizedImageArch !== normalizedDaemonArch) {
      throw new Error(
        `Cannot update to ${newImage}: image architecture "${imageArch}" is not compatible with Docker daemon architecture "${daemonArch}". ` +
          `The running container has been left untouched.`,
      );
    }
    logContainer.info(
      `Image ${newImage} architecture "${imageArch}" is compatible with Docker daemon "${daemonArch}"`,
    );
  }

  /**
   * For a container Docker deleted when it stopped (AutoRemove): attempt to
   * restore the original container from the captured spec. Logs the outcome
   * but does NOT swallow the original error — the caller re-throws it.
   */
  private async attemptRollbackRestoreOldContainer(
    dockerApi: DockerApiLike,
    originalContainerSpec,
    originalImage: string,
    container,
    logContainer: { info: (msg: string) => void; warn: (msg: string) => void },
    updateError: unknown,
    explicitEndpointMacAddresses?: Record<string, string>,
    inlineConfigs?: InlineConfigSnapshot,
    sharerRecord?: SharerRecord,
  ): Promise<ComposeRollbackOutcome> {
    const containerName = container.name;
    const lastError = getErrorMessage(updateError);
    logContainer.warn(
      `Recreate failed for ${containerName}; attempting to restore the original container from captured spec`,
    );
    try {
      await this.recreateRemovedContainerOnOriginalImage(dockerApi, container, logContainer, {
        spec: originalContainerSpec,
        image: originalImage,
        explicitEndpointMacAddresses,
        inlineConfigs,
      });
      const dependentFailures = originalContainerSpec.State?.Running
        ? await this.settleRestoredContainer(
            dockerApi,
            originalContainerSpec.Id,
            container,
            logContainer,
            sharerRecord,
          )
        : [];
      logContainer.info(
        `Original container ${containerName} restored successfully after failed update`,
      );
      return {
        status: 'rolled-back',
        phase: 'rolled-back',
        rollbackReason: COMPOSE_RUNTIME_REFRESH_ROLLBACK_REASON,
        lastError:
          dependentFailures.length > 0
            ? `${lastError}; dependents_recreate_failed: ${dependentFailures.join('; ')}`
            : lastError,
      };
    } catch (rollbackError: unknown) {
      logContainer.warn(
        `Failed to restore original container ${containerName} after failed update ` +
          `(${getErrorMessage(rollbackError)}). Manual intervention may be required.`,
      );
      // #macvlan incident: Docker.recreateContainer
      // attaches a created-but-unstarted/unconnected container handle to the
      // thrown error when create succeeds but start (or a network connect)
      // fails. Without recovering and cleaning it up here, that orphan is
      // dropped on the floor and squats the canonical container name.
      // Cleanup is best-effort (cleanupFailedReplacementCandidate swallows
      // its own stop/remove errors) so it never changes the rollback-failed
      // status returned below.
      const orphanCandidate = getCreatedContainerCandidate(rollbackError);
      await this.cleanupFailedReplacementCandidate(orphanCandidate, containerName, logContainer);
      return {
        status: 'rollback-failed',
        phase: 'rollback-failed',
        rollbackReason: COMPOSE_RUNTIME_REFRESH_ROLLBACK_REASON,
        lastError,
      };
    }
  }

  private async runRestoredPostStartHook(
    container,
    logContainer: { warn: (msg: string) => void },
  ): Promise<void> {
    await this.getRestoredPostStartHook(container, logContainer)?.();
  }

  /** The hook of the update in progress, for running against the restored container. */
  private getRestoredPostStartHook(
    container,
    logContainer: { warn: (msg: string) => void },
  ): (() => Promise<void>) | undefined {
    const hook = this._pendingPostStartHooks.get(container);
    return (
      hook &&
      (() =>
        hook.run().then(
          () => undefined,
          (error: unknown) => {
            logContainer.warn(
              `Compose post_start hook for restored ${container.name} failed (${getErrorMessage(error)})`,
            );
          },
        ))
    );
  }

  /**
   * Finish a restore that created the old image again: run its post_start hook,
   * make sure it stays up, then point namespace borrowers at its new ID.
   * Returns the borrowers that could not follow.
   */
  private async settleRestoredContainer(
    dockerApi: DockerApiLike,
    previousContainerId: string,
    container,
    logContainer: { info: (msg: string) => void; warn: (msg: string) => void },
    sharerRecord?: SharerRecord,
  ): Promise<string[]> {
    await this.runRestoredPostStartHook(container, logContainer);
    await verifyContainerStillRunning({
      container: dockerApi.getContainer(container.name),
      containerName: container.name,
      graceMs: this.postStartLivenessGraceMs,
      logger: logContainer,
    });
    return this.recreateSharedNamespaceDependents(
      dockerApi,
      previousContainerId,
      container.name,
      logContainer,
      { container, record: sharerRecord, restored: true },
    );
  }

  /**
   * Docker inspect cannot tell a Compose-configured MAC from a generated one,
   * so read the explicit `mac_address` settings from the service definition.
   * A compose read failure must not block the update: the MAC is then simply
   * not pinned, as it was before.
   */
  private async resolveExplicitEndpointMacAddresses(
    composeFile: string,
    composeFiles: string[] | undefined,
    service: string,
    currentContainerSpec,
    logContainer: { warn: (msg: string) => void },
  ): Promise<Record<string, string>> {
    try {
      const runtimeNetworkNames = Object.keys(
        currentContainerSpec?.NetworkSettings?.Networks || {},
      );
      if (runtimeNetworkNames.length === 0) {
        return {};
      }
      const composeDocuments = [] as unknown[];
      for (const file of this.normalizeComposeFileChain(composeFile, composeFiles)) {
        composeDocuments.push(await this.getComposeFileAsObject(file));
      }
      return resolveExplicitComposeMacAddresses({
        composeDocuments,
        service,
        // Stryker disable next-line OptionalChaining: equivalent, the runtime network names above already came from a defined currentContainerSpec
        project: currentContainerSpec?.Config?.Labels?.[COMPOSE_PROJECT_LABEL],
        runtimeNetworkNames,
        primaryNetworkName: this.runtimeConfigManager.getPrimaryNetworkName(
          currentContainerSpec,
          runtimeNetworkNames,
        ),
        warn: (message) => logContainer.warn(message),
      });
    } catch (error: unknown) {
      logContainer.warn(
        `Unable to read explicit MAC addresses for ${service} (${getErrorMessage(error)})`,
      );
      return {};
    }
  }

  /**
   * Compose writes inline `configs:` (`content:` or `environment:`) files into
   * the container's writable layer, so the recreate loses them. Read them out
   * of the old container while it still exists, because this path removes it
   * before it creates the replacement. Best effort: a compose read failure or a
   * missing file must not block the update, the file is then simply not
   * carried over, as it was before.
   */
  private async captureInlineConfigsBeforeRemoval(
    oldContainer: DockerContainerHandle,
    composeFile: string,
    composeFiles: string[] | undefined,
    service: string,
    container,
    logContainer: { warn: (msg: string) => void; debug: (msg: string) => void },
  ): Promise<InlineConfigSnapshot | undefined> {
    // The compose files of an agent's workload are on the agent's host.
    if (this.isRemoteWorkload(container)) {
      return undefined;
    }
    let targets: string[];
    try {
      const composeDocuments = [] as unknown[];
      for (const file of this.normalizeComposeFileChain(composeFile, composeFiles)) {
        composeDocuments.push(await this.getComposeFileAsObject(file));
      }
      targets = resolveInlineConfigTargets(composeDocuments, service);
    } catch (error: unknown) {
      logContainer.debug(
        `Skip inline config copy for ${service} because the compose files are not readable (${getErrorMessage(error)})`,
      );
      return undefined;
    }
    // The old container is still in place, so a stalled read can fail the update and keep it.
    return captureInlineConfigs({ oldContainer, targets, log: logContainer, readDeadline: true });
  }

  private async cleanupFailedReplacementCandidate(
    candidateContainer: unknown,
    containerName: string,
    logContainer: { warn: (msg: string) => void },
  ): Promise<void> {
    return cleanupCreatedContainerCandidate(candidateContainer, containerName, logContainer);
  }

  private ensureComposeRuntimeState(currentContainerSpec, composeFile, service): void {
    if (typeof currentContainerSpec?.State?.Running !== 'boolean') {
      throw new Error(
        `Unable to refresh compose service ${service} from ${composeFile} because Docker inspection data is missing runtime state`,
      );
    }
  }

  /**
   * Whether `DD_SECURITY_AVAILABILITY_POLICY` is set to `warn`, read off the
   * security gate the same way the Docker trigger reads it when a pulled image
   * cannot be bound to a digest. `warn` is the operator saying they would
   * rather an update land than have it refused for want of a certain answer;
   * `block`, the default, is the opposite.
   *
   * Deliberately read without gating on `security.enabled`. The policy states
   * a preference for availability over strictness, and an install with no
   * scanner configured has exactly the same preference to state: the moved-tag
   * check runs there too, because it is the create-from-mutable-tag fallback
   * that reaches it, not the scanner.
   *
   * Guarded the way {@link Docker.getPostPullIdentityBindingPolicy} guards the
   * same read. Without it, a gate carrying no `securityConfig` throws a
   * TypeError from inside the recreate's own try, which the rollback net then
   * reports as a failed replacement, so a wiring bug would be indistinguishable
   * from a tag that actually moved.
   */
  private isSecurityAvailabilityPolicyPermissive(): boolean {
    const securityGate = this.getSecurityGate() as {
      securityConfig?: {
        getSecurityConfiguration?: () => { availabilityPolicy?: string } | undefined;
      };
    };
    const availabilityPolicy =
      securityGate.securityConfig?.getSecurityConfiguration?.()?.availabilityPolicy;
    return availabilityPolicy === 'warn';
  }

  /**
   * Confirm the container that was just created runs the image the pull
   * resolved to. The create reference stays the operator's `repo:tag` so the
   * watcher can still read the tag back off `Config.Image`, which means a
   * local retag between the pull and this create would silently hand the
   * container a different image, and under compose-file-once it would hand
   * one replica of a service a different image than another (DR-54). Throwing
   * here runs inside the recreate's own try, so the candidate is removed and
   * the previous container is restored by the rollback net.
   *
   * What a mismatch costs depends on where `expectedImageId` came from, which
   * is what `preflightedServiceIdentity` carries (DR-67). A preflighted
   * identity is one the whole service shares: every container of that service
   * is created against it and runs on the one gate decision the preflight
   * made, so keeping a mismatched one leaves it on an image the gate never
   * cleared while its siblings run the image it did clear: a split service
   * rather than a slower one. That is refused whatever the policy says, and it
   * covers the first replica of a batch whose preflight inspect failed, which
   * resolves the ID the rest of the batch is then held to. Without a preflight
   * there is no shared decision to split, because each container pulls and
   * resolves for itself,
   * and a moved tag is one container getting an image nobody asked for. That
   * is the availability-versus-certainty trade
   * `DD_SECURITY_AVAILABILITY_POLICY` already settles for the security gate,
   * so it is settled the same way here: `warn` names both image IDs and lets
   * the container stand, `block`, the default, keeps the refusal. Whether the
   * service has one container or ten does not enter into it; a scaled service
   * on the unpreflighted path keeps going container by container under `warn`,
   * each one on its own resolved image and each one logged.
   *
   * A kept mismatch does not record its own audit row here: the container has
   * not started yet, and a start failure after this point tears the candidate
   * down and restores the previous container, which would leave a
   * `security-scan-skipped` row on the books for a container that never ran.
   * The descriptor this returns is recorded by the caller once the recreate
   * has actually succeeded.
   */
  private async assertReplacementContainerImage(
    newContainer: unknown,
    expectedImageId: string | undefined,
    newImage: string,
    container: { name: string; watcher?: string; image?: { name?: string } },
    logContainer: { info: (msg: string) => void; warn: (msg: string) => void },
    preflightedServiceIdentity: boolean,
    onInspection?: (inspection: Awaited<ReturnType<DockerContainerHandle['inspect']>>) => void,
  ): Promise<KeptMovedTagAudit | undefined> {
    if (!expectedImageId) {
      // Either the create reference is already digest-pinned, which cannot
      // resolve to a second image, or nothing was resolvable at pull time and
      // the caller has already warned about it.
      return undefined;
    }
    const inspect = (newContainer as Partial<DockerContainerHandle>)?.inspect;
    if (typeof inspect !== 'function') {
      return undefined;
    }
    const inspection = await retryStalledRead(
      () => inspect.call(newContainer),
      `Inspect of recreated container ${container.name}`,
    );
    onInspection?.(inspection);
    const createdImageId = inspection?.Image;
    if (!createdImageId || createdImageId === expectedImageId) {
      return undefined;
    }
    const movedTagDetail =
      `Recreated container ${container.name} runs image ${createdImageId} but ${newImage} was pulled as ${expectedImageId}; ` +
      'the local tag moved between the pull and the recreate';
    if (preflightedServiceIdentity || !this.isSecurityAvailabilityPolicyPermissive()) {
      throw new Error(movedTagDetail);
    }
    logContainer.warn(
      `${movedTagDetail}. Keeping the container because DD_SECURITY_AVAILABILITY_POLICY=warn`,
    );
    return {
      details:
        `Security scan skipped because the local tag moved between the pull and the recreate: ` +
        `${container.name} runs image ${createdImageId} but ${newImage} was pulled as ${expectedImageId}; ` +
        'container kept by DD_SECURITY_AVAILABILITY_POLICY=warn',
    };
  }

  /**
   * The id of the operation a restart can finish this replacement on. An agent has no row yet for
   * its controller's id. A rollback has none, and a batch sharing one id records only the
   * container it is for.
   */
  private findReplacementOperationId(
    container,
    operationId: string | undefined,
  ): string | undefined {
    const operation = operationId ? updateOperationStore.getOperationById(operationId) : undefined;
    if (!operation) {
      return operationId;
    }
    // Recovery leaves these two kinds to someone else.
    if (operation.kind === 'self-update' || operation.kind === 'rollback') {
      return undefined;
    }
    const isOwn = operation.containerId
      ? operation.containerId === container.id
      : operation.containerName === container.name;
    return isOwn ? operationId : undefined;
  }

  /**
   * Take the operation out of `queued`, so a restart no longer replays it, and record what
   * startup recovery needs: the docker action's fields. As there, an expired row is reopened
   * and a missing one inserted.
   */
  private recordReplacementStart(
    replacement: ComposeReplacement,
    operationId: string | undefined,
    recordedImage: string,
  ): void {
    const { container, currentContainerSpec, oldName, tempName, wasRunning } = replacement;
    const queued = operationId
      ? updateOperationStore.getOperationById(operationId)?.container
      : undefined;
    // A cancelled row, the one case with nothing to return, stopped the refresh earlier.
    replacement.operationId = this.containerUpdateExecutor.resolveOrCreateOperation(operationId, {
      status: 'in-progress',
      phase: 'prepare',
      containerId: container.id,
      containerName: container.name,
      triggerName: this.getId(),
      oldContainerId: currentContainerSpec.Id,
      oldName,
      tempName,
      oldContainerWasRunning: wasRunning,
      oldContainerStopped: false,
      ...buildContainerUpdateVersionFields(container, recordedImage),
      // The queued snapshot carries what was approved, and recovery reads it.
      container: queued ?? container,
    })!.id;
  }

  /**
   * Replace a compose service's container through the docker action's steps:
   * rename, create, stop, start, check, remove. The old container is kept under
   * its `-old-` name until the replacement is up, so a failure here, or startup
   * recovery after a restart, can put it back.
   */
  private async replaceComposeContainer(
    replacement: ComposeReplacement,
  ): Promise<KeptMovedTagAudit | undefined> {
    const { dockerApi, container, logContainer, oldName, operationId, newImage } = replacement;
    const executor = this.containerUpdateExecutor;
    const progress = {
      newContainer: undefined as any,
      oldContainerStopped: false,
      oldContainerStopAttempted: false,
    };
    const checkHealth = replacement.wasRunning && replacement.shouldStart && !replacement.restoring;
    const healthGate = {
      wasRunning: replacement.wasRunning,
      shouldHealthGate:
        checkHealth && this.hasHealthcheckConfigured(replacement.currentContainerSpec),
    };
    const onConfig = checkHealth
      ? (config: unknown) => executor.decideHealthGate(healthGate, config)
      : undefined;
    let rollbackReason: ComposeRollbackOutcome['rollbackReason'] =
      COMPOSE_RUNTIME_REFRESH_ROLLBACK_REASON;
    let keptMovedTagAudit: KeptMovedTagAudit | undefined;
    // The first change on the host: a failure here leaves nothing to undo.
    await executor.renameForReplacement(replacement, logContainer);
    try {
      executor.throwIfCancelled(operationId);
      progress.newContainer = await this.createContainer(
        dockerApi,
        this.cloneContainer(
          replacement.currentContainerSpec,
          newImage,
          replacement.cloneRuntimeConfigOptions,
        ),
        oldName,
        logContainer,
      );
      let createdInspection: Awaited<ReturnType<DockerContainerHandle['inspect']>> | undefined;
      keptMovedTagAudit = await this.assertReplacementContainerImage(
        progress.newContainer,
        replacement.expectedImageId,
        newImage,
        container,
        logContainer,
        replacement.preflightedServiceIdentity,
        (inspection) => {
          createdInspection = inspection;
        },
      );

      if (
        replacement.restoring &&
        replacement.preflightedServiceIdentity &&
        !createdInspection?.Image
      ) {
        throw new Error(
          `Cannot verify the previous image of recreated container ${container.name}`,
        );
      }

      // Between create and start, from what was read out of the old container.
      await restoreInlineConfigs({
        newContainer: progress.newContainer,
        snapshot: replacement.inlineConfigs,
        log: logContainer,
      });
      await executor.recordReplacementCreated(
        replacement,
        { inspect: async () => createdInspection ?? progress.newContainer.inspect() },
        logContainer,
        onConfig,
      );

      if (replacement.wasRunning) {
        executor.throwIfCancelled(operationId);
      }
      // One that isn't running is only removed, at the end, when it's too late to undo.
      replacement.onStop?.();
      if (replacement.wasRunning) {
        await executor.stopReplacedContainer(replacement, progress, logContainer);
      }
      if (replacement.shouldStart) {
        const postStartFailure = await this.startAndCheckReplacement(
          replacement,
          progress.newContainer,
          onConfig,
        );
        if (healthGate.shouldHealthGate) {
          rollbackReason = HEALTH_GATE_ROLLBACK_REASON;
          await executor.runHealthGate(
            replacement,
            progress.newContainer,
            logContainer,
            getHealthGateTimeoutMs(this.getRollbackConfig(container)),
            postStartFailure,
          );
        }
      }
    } catch (error: unknown) {
      const rollbackOutcome = await this.undoComposeReplacement(
        replacement,
        progress,
        error,
        rollbackReason,
      );
      if (rollbackOutcome) {
        Dockercompose.attachComposeRollbackOutcome(error, {
          ...rollbackOutcome,
          rollbackReason,
          attemptedImage: newImage,
        });
      }
      if (rollbackReason === HEALTH_GATE_ROLLBACK_REASON) {
        this.reportHealthGateRollback(container, newImage, error, rollbackOutcome);
      }
      throw error;
    }
    await executor.cleanupRenamedContainer(replacement, logContainer, !replacement.restoring);
    return keptMovedTagAudit;
  }

  private reportHealthGateRollback(
    container,
    newImage: string,
    error: unknown,
    rollback: ComposeRollbackOutcome | undefined,
  ) {
    const restored = rollback?.status === 'rolled-back';
    // A gate starts after the old container stopped. Only a deferred restore has no result yet.
    const deferred = rollback === undefined;
    const notify = healthGateRollbackNotice(error, restored, deferred);
    const { fromVersion, toVersion } = buildContainerUpdateVersionFields(container, newImage);
    this.recordRollbackTelemetry({
      container,
      outcome: restored ? 'success' : 'error',
      reason: restored
        ? HEALTH_GATE_ROLLBACK_REASON
        : deferred
          ? 'health_gate_failed_rollback_deferred'
          : 'health_gate_failed_rollback_failed',
      details: notify.reason,
      fromVersion: toVersion,
      toVersion: fromVersion,
      notify,
    });
  }

  private async startAndCheckReplacement(
    replacement: ComposeReplacement,
    newContainer: DockerContainerHandle,
    onConfig: ((config: unknown) => void) | undefined,
  ): Promise<string | undefined> {
    const { container, logContainer } = replacement;
    await this.containerUpdateExecutor.startReplacement(replacement, newContainer, logContainer);
    // The service may need its hook to stay up, so it cannot wait for the check.
    const postStartHook = this._pendingPostStartHooks.get(container);
    let postStartFailure: string | undefined;
    if (postStartHook) {
      postStartHook.replacementRun = postStartHook.run();
      await postStartHook.replacementRun.then(
        (ran) => {
          if (ran) {
            this.containerUpdateExecutor.recordPostStartHooksRan(replacement.operationId);
          }
        },
        (error: unknown) => {
          postStartFailure = getErrorMessage(error);
          logContainer.warn(
            `Compose post_start hook for ${container.name} failed (${postStartFailure})`,
          );
        },
      );
    }
    await verifyReplacementStillRunning({
      container: {
        inspect: async () => {
          const inspection = await newContainer.inspect();
          onConfig?.(inspection?.Config);
          return inspection;
        },
      },
      containerName: container.name,
      graceMs: this.postStartLivenessGraceMs,
      logger: logContainer,
    });
    return postStartFailure;
  }

  /**
   * Remove the replacement and give the old container its name back. Returns the
   * rollback outcome to report, or nothing when the old container would not stop:
   * it was never replaced, so the update only failed.
   */
  private async undoComposeReplacement(
    replacement: ComposeReplacement,
    progress: ReplacementProgress & { newContainer: unknown },
    error: unknown,
    rollbackReason: ComposeRollbackOutcome['rollbackReason'],
  ): Promise<ComposeRollbackOutcome | undefined> {
    const { dockerApi, container, logContainer, wasRunning, sharerRecord } = replacement;
    const executor = this.containerUpdateExecutor;
    const lastError = getErrorMessage(error);
    logContainer.warn(
      `Recreate failed for ${container.name}; restoring the previous container (${lastError})`,
    );
    executor.recordRollbackStarted(replacement.operationId, lastError);
    await this.cleanupFailedReplacementCandidate(
      progress.newContainer || getCreatedContainerCandidate(error),
      container.name,
      logContainer,
    );

    const stopUnanswered = executor.isStopUnanswered(wasRunning, progress, error);
    // Docker deletes an AutoRemove container when it stops, so only its spec may be left.
    const autoRemove =
      replacement.currentContainerSpec.HostConfig?.AutoRemove === true &&
      progress.oldContainerStopAttempted;
    const rebuild = () =>
      this.attemptRollbackRestoreOldContainer(
        dockerApi,
        replacement.currentContainerSpec,
        replacement.originalImage,
        container,
        logContainer,
        error,
        replacement.explicitEndpointMacAddresses,
        replacement.inlineConfigs,
        sharerRecord,
      );
    const stopMayHaveLanded = progress.oldContainerStopped || stopUnanswered;
    const isRemoved = (mayHaveLanded: boolean) =>
      executor.isContainerRemoved(
        {
          handle: replacement.currentContainer,
          name: replacement.tempName,
          id: replacement.currentContainerSpec.Id,
          stopMayHaveLanded: mayHaveLanded,
        },
        logContainer,
      );
    if (autoRemove && (await isRemoved(stopMayHaveLanded))) {
      return rebuild();
    }

    const restored = await executor.restoreOriginalContainerState(
      replacement,
      progress.oldContainerStopAttempted,
      logContainer,
      {
        graceMs: this.postStartLivenessGraceMs,
        afterStart: () => this.runRestoredPostStartHook(container, logContainer),
        // With no operation to check later, the stop has to land before the container is judged.
        ...(stopUnanswered && !replacement.operationId
          ? { stopWaitMs: executor.getUnansweredStopWaitMs(replacement.currentContainerSpec) }
          : {}),
      },
    );
    // It can also disappear while it is being restored.
    if (restored !== 'restored' && autoRemove && (await isRemoved(false))) {
      return rebuild();
    }
    if (
      executor.deferUnsettledRollback(
        // The update is over by the time of the later check, so the hook goes with it.
        { ...replacement, afterStart: this.getRestoredPostStartHook(container, logContainer) },
        progress,
        restored,
        error,
        rollbackReason,
      )
    ) {
      logContainer.warn(
        `Docker has not confirmed how the rollback of ${container.name} went; checking again later`,
      );
      return undefined;
    }
    if (restored !== 'restored') {
      logContainer.warn(
        `Failed to restore original container ${container.name} after failed update. Manual intervention may be required.`,
      );
      return {
        status: 'rollback-failed',
        phase: 'rollback-failed',
        rollbackReason,
        lastError,
      };
    }
    // The old container keeps its id but has new namespaces once it was stopped.
    const sharerFailures =
      wasRunning && progress.oldContainerStopAttempted
        ? await executor.restartSharedNamespaceSharersBestEffort(
            dockerApi,
            replacement.currentContainerSpec.Id,
            replacement.oldName,
            logContainer,
            { container, record: sharerRecord },
          )
        : undefined;
    logContainer.info(`Original container ${container.name} restored after failed update`);
    if (progress.oldContainerStopAttempted && !progress.oldContainerStopped) {
      return undefined;
    }
    return {
      status: 'rolled-back',
      phase: 'rolled-back',
      rollbackReason,
      lastError: [lastError, sharerFailures].filter(Boolean).join('; '),
    };
  }

  /** The hooks of the container's service, read from the compose files as an update does. */
  override async resolveRecoveryPostStartHook(
    container,
    image: string | undefined,
  ): Promise<(() => Promise<boolean>) | undefined> {
    // The compose files of an agent's workload are on the agent's host.
    if (this.configuration.dryrun || this.isRemoteWorkload(container)) {
      return undefined;
    }
    const { compose, service } = await this.resolveComposeServiceContext(container, image, {
      allowInterpolatedImage: true,
    });
    const definition = (compose as ComposeFileWithServices).services![service];
    return declaresPostStartHooks(definition)
      ? () => this.runServicePostStartHooks(container, service, definition)
      : undefined;
  }

  /** The file is changed before the container, so say so when the container stayed behind. */
  override async describeComposeFileLeftover(
    container,
    targetImage: string | undefined,
    oldImage: string | undefined,
  ): Promise<string | undefined> {
    if (!targetImage || !oldImage) {
      return undefined;
    }
    try {
      const { composeFile, compose, service } = await this.resolveComposeServiceContext(
        container,
        oldImage,
        { allowInterpolatedImage: true },
      );
      const fileImage = (compose as ComposeFileWithServices).services![service].image as string;
      return namesAnotherImage(fileImage, oldImage)
        ? `the compose file ${composeFile} still names ${fileImage} but the container runs ${oldImage}; edit the file before the next docker compose up, or that applies the update`
        : undefined;
    } catch (error: unknown) {
      this.log.debug(
        `Unable to read the compose file of ${container.name} (${getErrorMessage(error)})`,
      );
      return namesAnotherImage(targetImage, oldImage)
        ? `the compose file may still name ${targetImage}; check it before the next docker compose up`
        : undefined;
    }
  }

  /**
   * Refresh one compose-managed service by using the Docker Engine API
   * directly. Shared by updateContainerWithCompose() and recreateContainer()
   * to keep the runtime recreation path explicit and non-recursive.
   */
  private async refreshComposeServiceWithDockerApi(
    composeFile,
    service,
    container,
    options: ComposeRuntimeRefreshOptions = {},
  ): Promise<'cancelled' | undefined> {
    const logContainer = this.log.child({
      container: container.name,
    });

    const {
      shouldStart = undefined,
      skipPull = false,
      forceRecreate = false,
      restoring,
      expectedContainerId,
      onStop,
      postPullHook,
    } = options;

    if (this.configuration.dryrun) {
      logContainer.warn(
        `Do not refresh compose service ${service} from ${composeFile} because dry-run mode is enabled`,
      );
      // An update lifecycle passes the hook, and its preview still pulls and gates below.
      if (!postPullHook) {
        return;
      }
    }

    const runtimeContext = options.runtimeContext || {};
    const dockerApi = runtimeContext.dockerApi || this.getWatcher(container).dockerApi;
    let auth = runtimeContext.auth;
    let newImage = runtimeContext.newImage;

    if (!newImage || (!skipPull && auth === undefined)) {
      const registry =
        runtimeContext.registry ||
        this.resolveRegistryManager(container, logContainer, {
          allowAnonymousFallback: true,
        });
      if (!newImage) {
        newImage = this.getNewImageFullName(registry, container);
      }
      if (!skipPull && auth === undefined) {
        auth = await this.getPullAuthForReference(registry, container, newImage, logContainer);
      }
    }
    const currentContainer = await this.getCurrentContainer(dockerApi, container);
    if (!currentContainer) {
      throw new Error(
        `Unable to refresh compose service ${service} from ${composeFile} because container ${container.name} no longer exists`,
      );
    }
    const currentContainerSpec = await this.inspectContainer(currentContainer, logContainer);
    // The lookup follows replaced ids, so it can land on another update's replacement.
    if (expectedContainerId && currentContainerSpec.Id !== expectedContainerId) {
      throw new Error(
        `Unable to refresh compose service ${service} from ${composeFile} because container ${container.name} has been recreated since it was inspected`,
      );
    }
    this.ensureComposeRuntimeState(currentContainerSpec, composeFile, service);
    const serviceShouldStart =
      shouldStart !== undefined ? shouldStart : currentContainerSpec.State.Running;

    logContainer.info(
      `Refresh compose service ${service} from ${composeFile} using Docker Engine API`,
    );
    if (!skipPull) {
      await this.pullImage(dockerApi, auth, newImage, logContainer, container);
    } else {
      logContainer.debug(`Skip image pull for ${service} from ${composeFile}`);
    }
    let imageIdentity = runtimeContext.imageIdentity;
    let securityGateUnboundWarn = runtimeContext.securityGateUnboundWarn === true;
    let securityGateUnboundReason = runtimeContext.securityGateUnboundReason;
    // What the compose-file-once preflight resolved for this service, before
    // any replica was touched. A bound digest goes into the create reference
    // below; a bare local image ID cannot, because the daemon would record it
    // as Config.Image and the watcher could then never recover the compose
    // repo:tag from it. It becomes the expectation the recreated container is
    // checked against instead (DR-54).
    let expectedImageId = runtimeContext.pulledImageId;
    // Whether this refresh belongs to a compose-file-once batch, whose
    // containers all run on the one identity and the one gate decision the
    // preflight settled ahead of every container in it, rather than resolving
    // its own. Read here, at entry, from the runtime context the caller
    // handed in, so it reflects what the caller actually passed for this
    // container: a preflight's `pulledImageId` or `imageIdentity`, or the
    // `onPulledImageIdResolved` sink a compose-file-once batch attaches
    // (DR-54).
    //
    // The write-back sink is part of the test, not a belt-and-braces third
    // clause. A preflight whose own inspect threw stores no image ID, so its
    // first replica arrives with `pulledImageId` undefined and recovers one
    // here, which is then published to every replica after it. Reading only the
    // two identity fields would leave that first replica looking unpreflighted
    // and keep it under `warn`, while its siblings compared against the ID it
    // published and were refused: the split service this check exists to
    // prevent. The sink only exists on a compose-file-once batch
    // (attachRecoveredPulledImageIdSink), so it is the batch marker that
    // survives a failed preflight inspect. A caller with no preflight at all,
    // such as recreateContainer() or a direct updateContainerWithCompose(),
    // carries none of the three and reaches the post-create check with nothing
    // shared to protect (DR-67).
    const preflightedServiceIdentity =
      runtimeContext.pulledImageId !== undefined ||
      // Stryker disable next-line ConditionalExpression: equivalent, the flag only matters when an expected image ID exists, and that is runtimeContext.pulledImageId, already covered by the first operand
      runtimeContext.imageIdentity !== undefined ||
      typeof runtimeContext.onPulledImageIdResolved === 'function';
    // Nothing to re-resolve once the preflight has an answer for the service.
    // Asking again per replica could bind a digest the preflight never saw,
    // which is the divergence this check exists to refuse, not to adopt.
    if (!imageIdentity && !securityGateUnboundWarn && !expectedImageId) {
      const identityOutcome = await this.capturePulledImageIdentity(
        dockerApi as DockerApiLike,
        newImage,
        container,
        logContainer,
        // Only a caller that named the image this refresh deploys gets to
        // replace the candidate tie-break, and saying so is what makes an
        // unresolved tie fail closed instead of picking one. The update paths
        // pass nothing and keep reading `container.result.digest` (DR-64).
        runtimeContext.preferredDigest !== undefined
          ? { preferredDigest: runtimeContext.preferredDigest }
          : undefined,
      );
      imageIdentity = identityOutcome.imageIdentity;
      securityGateUnboundWarn = identityOutcome.unboundWarn;
      securityGateUnboundReason = identityOutcome.reason;
      // A preflight whose inspect failed stores no image ID, so the recovery
      // here is the only one this replica gets. Discarding it would leave the
      // recreate unverified against anything at all, and keeping it local to
      // this replica would leave the next one resolving the tag again.
      expectedImageId = identityOutcome.localImageId;
      if (expectedImageId) {
        runtimeContext.onPulledImageIdResolved?.(expectedImageId);
      }
    }
    const pinnedImage = imageIdentity || newImage;
    if (!imageIdentity && !expectedImageId) {
      // Neither a digest to create from nor an image ID to check the recreate
      // against: the container gets whatever the tag resolves to at create
      // time, exactly as it did before the check existed.
      logContainer.warn(
        `Cannot verify which image ${container.name} is recreated from because ${newImage} was not resolved to a local image ID`,
      );
    }
    const currentId = currentContainerSpec.Id;
    const hookOptions =
      currentId && container.id && currentId !== container.id
        ? { currentContainerId: currentId }
        : undefined;
    if (securityGateUnboundWarn) {
      // Compose-file-once already recorded this service's skipped scan in its
      // preflight, so recording it again here would add one audit row per
      // batch on top of the one per container (DR-50).
      if (runtimeContext.securityGateUnboundWarnRecorded !== true) {
        this.recordUnboundSecurityWarning(container, securityGateUnboundReason);
      }
      if (postPullHook) {
        // The gate must not run against the mutable tag, but the hook also
        // carries the deferred pre-update hook and prune/backup step, which
        // still have to run before the replacement.
        await postPullHook(getRequestedOperationId(container, runtimeContext) ?? '', undefined, {
          ...hookOptions,
          skipSecurityGate: true,
        });
      }
    } else if (postPullHook) {
      const operationId = getRequestedOperationId(container, runtimeContext) ?? '';
      if (hookOptions) {
        await postPullHook(operationId, imageIdentity, hookOptions);
      } else if (imageIdentity) {
        await postPullHook(operationId, imageIdentity);
      } else {
        await postPullHook(operationId);
      }
    }
    if (this.configuration.dryrun) {
      return;
    }
    if (forceRecreate) {
      logContainer.debug(
        `Force recreate requested for ${service}; Docker Engine API path always recreates containers`,
      );
    }

    // (a) PRE-FLIGHT GUARD — verify the target image is usable on this host
    // before performing any destructive step. On arch mismatch the old
    // container is left running and we throw without touching it.
    await this.verifyPulledImageCompatibility(
      dockerApi as DockerApiLike,
      pinnedImage,
      logContainer,
      // Nothing pulled on this refresh, so a missing image has to stop it here
      // rather than at create, which is past the stop/remove below (DR-110).
      { requireLocalImage: skipPull },
    );
    const explicitEndpointMacAddresses = await this.resolveExplicitEndpointMacAddresses(
      composeFile,
      options.composeFiles,
      service,
      currentContainerSpec,
      logContainer,
    );
    const cloneRuntimeConfigOptions = {
      ...(await this.runtimeConfigManager.getCloneRuntimeConfigOptions(
        dockerApi,
        currentContainerSpec,
        pinnedImage,
        logContainer,
      )),
      explicitEndpointMacAddresses,
    };
    // Before the rename, so a refusal is a plain failure that holds no version back.
    assertVisibleCreateConfig(
      this.cloneContainer(currentContainerSpec, pinnedImage, cloneRuntimeConfigOptions),
      container.name,
    );

    // The image the restore rebuilds from, should the old container be gone.
    // Stryker disable next-line OptionalChaining: equivalent, currentContainerSpec was inspected and dereferenced (State.Running) earlier in this refresh
    const originalImage: string = currentContainerSpec?.Config?.Image ?? newImage;

    // Read the inline `configs:` files out of the old container before anything changes.
    const inlineConfigs = await this.captureInlineConfigsBeforeRemoval(
      currentContainer,
      composeFile,
      options.composeFiles,
      service,
      container,
      logContainer,
    );

    // The stop kills whatever shares the PID namespace, so read the sharers first.
    // The recreate after this refresh, or the restart after a restore, starts them again.
    const sharerRecord = await recordSharedNamespaceSharers(
      dockerApi,
      currentContainerSpec,
      logContainer,
    );

    // Read after the reads above, which an operator can cancel and which can outlast an operation.
    const requestedOperationId = restoring
      ? undefined
      : getRequestedOperationId(container, runtimeContext);
    const oldName = (currentContainerSpec.Name as string).replace(/^\//, '');
    if (updateOperationStore.isOperationCancelRequested(requestedOperationId)) {
      logContainer.info(
        `Cancellation requested for ${oldName} before rename; aborting cleanly without rollback`,
      );
      // The cancel closed a queued operation itself; this closes a running one.
      updateOperationStore.markOperationTerminal(requestedOperationId!, {
        status: 'failed',
        phase: 'failed',
        lastError: 'Cancelled by operator',
      });
      return 'cancelled';
    }
    if (!restoring) {
      this.containerUpdateExecutor.assertNoPendingAgentUpdate(container);
    }
    const operationId = this.findReplacementOperationId(container, requestedOperationId);
    const replacement: ComposeReplacement = {
      dockerApi,
      container,
      logContainer,
      currentContainer,
      currentContainerSpec,
      oldName,
      tempName: `${oldName}-old-${Date.now()}`,
      wasRunning: currentContainerSpec.State.Running,
      shouldStart: serviceShouldStart,
      restoring,
      newImage: pinnedImage,
      cloneRuntimeConfigOptions,
      expectedImageId,
      preflightedServiceIdentity,
      originalImage,
      explicitEndpointMacAddresses,
      inlineConfigs,
      sharerRecord,
      onStop,
    };
    if (operationId || (!restoring && process.argv.includes('--agent'))) {
      this.recordReplacementStart(replacement, operationId, newImage);
    }
    const keptMovedTagAudit = await this.replaceComposeContainer(replacement);
    if (serviceShouldStart) {
      // Never throws: the replacement is already running, so a dependent that
      // cannot follow it is logged rather than rolled back.
      const sharerFailures = await this.recreateSharedNamespaceDependents(
        dockerApi,
        currentContainerSpec.Id,
        container.name,
        logContainer,
        { container, record: sharerRecord, restored: restoring },
      );
      // A rollback through here has no operation id to pass: it is the one open
      // on the container.
      recordDependentFailures(
        getRequestedOperationId(container, runtimeContext),
        sharerFailures,
        container.id,
      );
    }
    if (keptMovedTagAudit) {
      // Recorded only now that the replacement above has actually succeeded:
      // recording it earlier, inside the assert, would leave a
      // `security-scan-skipped` row on the books even when `startContainer`
      // throws right after and the restore removes the candidate. On the path
      // this is reached from there may be no other row saying the scan was
      // skipped: an install with no scanner and no signature verification has
      // an identity binding policy of `disabled`, which never records the
      // unbound-image skip. Where one does exist, such as a configured scanner
      // with an optional binding policy, this row still names both the image
      // that was pulled and the one that ran, so it stands on its own either way.
      this.recordSecurityAudit(
        'security-scan-skipped',
        container,
        'error',
        keptMovedTagAudit.details,
      );
    }
  }

  /**
   * No-op for generic callers that invoke stop/remove and recreate as two
   * separate steps (for example health-monitor rollback paths). In compose
   * mode, recreateContainer() owns the full mutation + runtime refresh and
   * would otherwise duplicate stop/remove work.
   *
   * The compose refresh does not use it: it renames the old container, stops it
   * and removes it itself in replaceComposeContainer().
   */
  async stopAndRemoveContainer(
    _currentContainer,
    _currentContainerSpec,
    container,
    logContainer,
    rollback?: { onStop?: () => void; expectedImageId?: string },
  ): Promise<RuntimeConfigOptions | undefined> {
    logContainer.info(
      `Skip direct stop/remove for compose-managed container ${container.name}; using compose lifecycle`,
    );
    // recreateContainer() does the stopping, so it is the one to call this.
    if (rollback?.onStop) {
      this.rollbackStopCallbacks.set(container, rollback.onStop);
    }
    if (rollback?.expectedImageId) {
      return { targetImageId: rollback.expectedImageId };
    }
    return undefined;
  }

  async recreateContainer(...args: Parameters<Docker['recreateContainer']>) {
    const [, currentContainerSpec, newImage, container, , , rollbackRuntimeConfig] = args;
    const registry = getState().registry[container.image.registry.name];
    const fallbackCurrentImage = registry.getImageFullName(
      container.image,
      container.image.tag.value,
    );
    const currentImage = currentContainerSpec?.Config?.Image || fallbackCurrentImage;
    const { composeFile, composeFiles, service } = await this.resolveComposeServiceContext(
      container,
      currentImage,
    );

    const mutationResult = await this.mutateComposeFile(
      composeFile,
      (composeFileText, composeFileMetadata) =>
        updateComposeServiceImageInText(
          composeFileText,
          service,
          newImage,
          this.getCachedComposeDocument(
            composeFileMetadata.filePath,
            composeFileMetadata.mtimeMs,
            composeFileText,
          ),
        ),
      {
        composeFiles,
        captureSnapshot: true,
        validateCurrentState: (composeFileText, filePath, currentComposeFileChain) =>
          this.assertComposeRepositoryContinuityFromFreshChain(
            currentComposeFileChain,
            filePath,
            composeFileText,
            [{ container, service, runtimeImage: currentImage }],
          ),
      },
    );
    const mutationSnapshots =
      isPlainObject(mutationResult) &&
      typeof mutationResult.filePath === 'string' &&
      typeof mutationResult.originalText === 'string'
        ? [mutationResult as ComposeFileMutationSnapshot]
        : [];

    const composeUpdateOptions = {
      shouldStart: currentContainerSpec?.State?.Running === true,
      skipPull: true,
      forceRecreate: true,
      restoring: true,
      expectedContainerId: currentContainerSpec?.Id,
      onStop: this.rollbackStopCallbacks.get(container),
      // The caller names the image this recreates from, and the compose file
      // was just rewritten to it above. Without handing it to the runtime
      // refresh, that refresh re-derives its own target from the container's
      // update candidate, so a rollback wrote the backup image into the
      // compose file and then created the container from the very update it
      // was undoing, while the operation reported success (DR-101).
      runtimeContext: {
        newImage,
        // No digest to hand over: a digest-pinned newImage is already
        // matched by the pulled reference itself in selectPulledRepoDigest,
        // so re-parsing it here would only be read back never used. Passing
        // this key at all is still required, though, so the options bag
        // marks the pull caller-pinned and `container.result.digest` (the
        // candidate this recreate is moving away from) never breaks the tie
        // by default (DR-64).
        preferredDigest: null,
        ...(rollbackRuntimeConfig?.targetImageId
          ? { pulledImageId: rollbackRuntimeConfig.targetImageId }
          : {}),
      },
    } as ComposeRuntimeRefreshOptions;
    if (composeFiles.length > 1) {
      composeUpdateOptions.composeFiles = composeFiles;
    }

    try {
      await this.refreshComposeServiceWithDockerApi(
        composeFile,
        service,
        container,
        composeUpdateOptions,
      );
    } catch (runtimeError: unknown) {
      try {
        await this.restoreComposeFileMutations(mutationSnapshots);
      } catch {
        Dockercompose.attachComposeRollbackOutcome(runtimeError, {
          status: 'rollback-failed',
          phase: 'rollback-failed',
          rollbackReason: COMPOSE_RUNTIME_REFRESH_ROLLBACK_REASON,
          lastError: getErrorMessage(runtimeError),
        });
      }
      throw runtimeError;
    }
  }

  async runServicePostStartHooks(container, serviceKey, service) {
    return this._postStartExecutor.runServicePostStartHooks(container, serviceKey, service);
  }

  /**
   * Backup a file.
   * @param file
   * @param backupFile
   * @returns {Promise<void>}
   */
  async backup(file, backupFile) {
    try {
      this.log.debug(`Backup ${file} as ${backupFile}`);
      await fs.copyFile(file, backupFile);
      await copyComposeFileMetadata(file, backupFile, this.log);
    } catch (e: unknown) {
      this.log.warn(
        `Error when trying to backup file ${file} to ${backupFile} (${getErrorMessage(e)})`,
      );
    }
  }

  /**
   * Return a map containing the image declaration
   * with the current version
   * and the image declaration with the update version.
   * @param compose
   * @param container
   * @returns {{service, current, update}|undefined}
   */
  mapCurrentVersionToUpdateVersion(compose, container) {
    // Get registry configuration
    this.log.debug(`Get ${container.image.registry.name} registry manager`);
    const registry = getState().registry[container.image.registry.name];

    // Rebuild image definition string
    const currentFullImage = registry.getImageFullName(container.image, container.image.tag.value);

    const serviceKeyToUpdate = getServiceKey(compose, container, currentFullImage);

    if (!serviceKeyToUpdate) {
      this.log.warn(
        `Could not find service for container ${container.name} with image ${currentFullImage}`,
      );
      return undefined;
    }
    const serviceToUpdate = compose.services[serviceKeyToUpdate];
    // Stryker disable next-line OptionalChaining: equivalent, getServiceKey only returns a key whose service definition is a non-null object
    if (!serviceToUpdate?.image) {
      this.log.warn(
        `Could not update service ${serviceKeyToUpdate} for container ${container.name} because image is missing`,
      );
      return undefined;
    }

    const updateImage = this.getNewImageFullName(registry, container);
    const currentImage = serviceToUpdate.image;

    return {
      service: serviceKeyToUpdate,
      current: currentImage,
      update: updateImage,
      currentNormalized: normalizeImplicitLatest(currentImage),
      updateNormalized: normalizeImplicitLatest(updateImage),
    };
  }

  /**
   * Write docker-compose file.
   * @param file
   * @param data
   * @returns {Promise<void>}
   */
  async writeComposeFile(file, data) {
    const filePath = this.resolveComposeFilePath(file);
    try {
      await this.withComposeFileLock(filePath, async () => {
        await this.writeComposeFileAtomic(filePath, data);
      });
      this.invalidateComposeCaches(filePath);
    } catch (e: unknown) {
      this.log.error(`Error when writing ${filePath} (${getErrorMessage(e)})`);
      this.log.debug(e);
      throw e;
    }
  }

  invalidateComposeCaches(filePath) {
    this._composeFileParser.invalidateComposeCaches(filePath);
  }

  setComposeCacheEntry(cache, filePath, value) {
    this._composeFileParser.setComposeCacheEntry(cache, filePath, value);
  }

  getCachedComposeDocument(filePath, mtimeMs, composeFileText) {
    return this._composeFileParser.getCachedComposeDocument(filePath, mtimeMs, composeFileText);
  }

  /**
   * Read docker-compose file as a buffer.
   * @param file - Optional file path, defaults to configuration file
   * @returns {Promise<Buffer>}
   */
  getComposeFile(file = null) {
    return this._composeFileParser.getComposeFile(file);
  }

  /**
   * Read docker-compose file as an object.
   * @param file - Optional file path, defaults to configuration file
   * @returns {Promise<unknown>}
   */
  async getComposeFileAsObject(file = null) {
    const configuredFilePath = file || this.configuration.file;
    try {
      const filePath = this.resolveComposeFilePath(configuredFilePath);
      const composeFileStat = await fs.stat(filePath);
      const cachedComposeObject = this._composeObjectCache.get(filePath);
      if (cachedComposeObject && cachedComposeObject.mtimeMs === composeFileStat.mtimeMs) {
        this.setComposeCacheEntry(this._composeObjectCache, filePath, cachedComposeObject);
        return cachedComposeObject.compose;
      }
      const compose = yaml.parse((await this.getComposeFile(filePath)).toString(), {
        maxAliasCount: YAML_MAX_ALIAS_COUNT,
      });
      this.setComposeCacheEntry(this._composeObjectCache, filePath, {
        mtimeMs: composeFileStat.mtimeMs,
        compose,
      });
      return compose;
    } catch (e: unknown) {
      this.log.error(
        `Error when parsing the docker-compose yaml file ${configuredFilePath} (${getErrorMessage(e)})`,
      );
      throw e;
    }
  }
}

export default Dockercompose;

export {
  getImageRepositoryKey as testable_getImageRepositoryKey,
  hasExplicitRegistryHost as testable_hasExplicitRegistryHost,
  normalizeImplicitLatest as testable_normalizeImplicitLatest,
  normalizePostStartEnvironmentValue as testable_normalizePostStartEnvironmentValue,
  normalizePostStartHooks as testable_normalizePostStartHooks,
  resolveComposeInterpolation as testable_resolveComposeInterpolation,
  updateComposeServiceImageInText as testable_updateComposeServiceImageInText,
};
