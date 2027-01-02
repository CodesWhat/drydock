import { snakeCase } from 'change-case';
import { flatten as flat } from 'flat';
import joi from 'joi';
import { evaluateSecurityFastLane, type SecurityFastLane } from '../security/fast-lane.js';
import type {
  ContainerSecuritySbom,
  ContainerSecurityScan,
  ContainerSignatureVerification,
} from '../security/scan.js';
import type { ChannelMaturityEvidence } from '../tag/channel-maturity.js';
import { isPinGateGoverned } from '../tag/family.js';
import * as tag from '../tag/index.js';
import { isTagPinned } from '../tag/precision.js';
import type { UpdateCandidates } from '../tag/update-candidates.js';
import type { ReleaseMaturityEvidence } from '../tag/version-population.js';
import type {
  ActiveContainerUpdateOperationPhase,
  ActiveContainerUpdateOperationStatus,
  ContainerUpdateOperationKind,
} from './container-update-operation.js';
import type { LabelOwnedState } from './label-owned.js';
import {
  leadingNumericComponents,
  preserveComponent,
  renderLinkTemplate,
  toHttpLink,
} from './link-template.js';
import {
  getUpdateAgeMs,
  isMaturityGatePending,
  isReleaseMaturityGatePending,
  MATURITY_MIN_AGE_DAYS_MAX,
  MATURITY_MIN_AGE_DAYS_MIN,
  MATURITY_RELEASE_FALLBACK_DAYS_MAX,
  MATURITY_SKIP_RELEASES_MAX,
  maturityMinAgeDaysToMilliseconds,
  resolveCandidateMaturityAge,
  resolveMaturityMinAgeDays,
} from './maturity-policy.js';
import { isTagSkipped } from './skip-scope.js';

const { parse: parseSemver, diff: diffSemver, transform: transformTag } = tag;
const DEFAULT_UI_MATURITY_THRESHOLD_DAYS = 7;
const ESTABLISHED_UPDATE_AGE_DAYS = 30;
const UI_MATURITY_THRESHOLD_DAYS_ENV = 'DD_UI_MATURITY_THRESHOLD_DAYS';
const OLD_ROLLBACK_CONTAINER_NAME_PATTERN = /-old-\d{10,}$/;
const UPDATE_KIND_UNKNOWN_VALUE: string = 'unknown';
const UPDATE_KIND_TAG_VALUE: string = 'tag';
const UPDATE_KIND_DIGEST_VALUE: string = 'digest';

function createUnknownUpdateKind(): ContainerUpdateKind {
  return {
    kind: UPDATE_KIND_UNKNOWN_VALUE as ContainerUpdateKind['kind'],
    localValue: undefined,
    remoteValue: undefined,
    semverDiff: UPDATE_KIND_UNKNOWN_VALUE as ContainerUpdateKind['semverDiff'],
  };
}

/**
 * True for an image that was built or loaded locally (no RepoDigests). The
 * registry only holds its declared upstream base, so an update action that
 * pulled a registry image would replace the local build with stock upstream.
 */
export function isLocalBuildContainer(container: Pick<Container, 'image'> | undefined): boolean {
  return container?.image?.isLocalImage === true;
}

/** Whether the image a container runs can be pulled again from a registry. */
export function hasRegistryCopy(container: Pick<Container, 'image'>): boolean {
  return container.image.isLocalImage !== true && Boolean(container.image.digest?.repo);
}

export const REGISTRY_DIGEST_REQUIRED_MESSAGE =
  'A local image ID cannot satisfy the required registry digest policy';

/** Whether the update policy only admits an image a registry digest identifies. */
export function requiresRegistryDigest(container: Container): boolean {
  const pinnedDigest = container.approvedDigest || container.dispatchedDigest;
  const maturityGated =
    container.maturityAdmission || container.updatePolicy?.maturityMode === 'mature';
  return Boolean(pinnedDigest || container.securityFastLane || maturityGated);
}

export const LOCAL_BUILD_UPDATE_REFUSAL_MESSAGE =
  'This container runs a locally built image. A base image update is notification-only; rebuild the image to apply it.';

export function isTagUpdateKind(updateKind: ContainerUpdateKind): boolean {
  return updateKind.kind === UPDATE_KIND_TAG_VALUE;
}

function isDigestUpdateKind(updateKind: ContainerUpdateKind): boolean {
  return updateKind.kind === UPDATE_KIND_DIGEST_VALUE;
}

export interface ContainerImage {
  id: string;
  registry: {
    name: string;
    url: string;
    lookupImage?: string;
    lookupUrl?: string;
  };
  name: string;
  tag: {
    value: string;
    semver: boolean;
    tagPrecision?: 'specific' | 'floating';
  };
  digest: {
    watch: boolean;
    value?: string;
    repo?: string;
    // Ordered candidate digests whose repo component matches this container's
    // own image reference, re-derived from the live Docker image inspect on
    // every discovery/refresh cycle (#669). Optional/additive — old stored
    // containers lack it and fall back to single-anchor comparison using
    // `repo` alone. See `getOrderedRepoDigests` in docker-helpers.ts and
    // `handleDigestWatch` in image-comparison.ts.
    repoDigests?: string[];
  };
  // True when the live Docker image inspect had no RepoDigests (built locally
  // or `docker load`ed) — derived once at discovery/refresh time, independent
  // of digest.repo/digest.watch, so watchContainer can skip registry lookups
  // that would otherwise 401/404 and get counted as watch errors.
  isLocalImage?: boolean;
  architecture: string;
  os: string;
  variant?: string;
  created?: string;
  softwareVersion?: string;
}

/** The candidate digest an enforced maturity policy admitted (see `Container.maturityAdmission`). */
export interface MaturityAdmission {
  digest: string;
  /** Digest of the manifest list the platform digest was picked from. */
  indexDigest?: string;
}

/** The candidate digest the controller dispatched to an agent (see `Container.dispatchedDigest`). */
export interface DispatchedDigest {
  digest: string;
  /** Digest of the manifest list the platform digest was picked from. */
  indexDigest?: string;
}

export interface ContainerResult {
  tag?: string;
  suggestedTag?: string;
  digest?: string;
  /** Digest of the manifest list the platform digest was picked from (what a pull by tag records). */
  indexDigest?: string;
  created?: string;
  softwareVersion?: string;
  releaseMaturity?: ReleaseMaturityEvidence;
  /**
   * Digest-history evidence for a floating tag with no concrete version. Only ever set when
   * `releaseMaturity` is absent, and always recomputed by the controller.
   */
  channelMaturity?: ChannelMaturityEvidence;
  publishedAt?: string;
  publishedAtTrusted?: boolean;
  link?: string;
  noUpdateReason?: string;
  /**
   * Transient: set by findNewVersion when a lookup failed. watchContainer moves
   * it onto container.error and strips it, so it is never persisted (#1590).
   */
  lookupError?: string;
  /**
   * Transient: the remote platform digest seen when every digest anchor failed to
   * normalize and the tag was unchanged. watchContainer uses it to drop a stored
   * digest verdict that is only this unresolved digest, then strips it, so it is
   * never persisted.
   */
  unresolvedDigest?: string;
  releaseNotes?: ContainerReleaseNotes;
  // #498: pure information about the best newer same-family tag for a
  // container caught by the pin gate. Additive only — never consulted by
  // updateAvailable/updateKind or trigger dispatch.
  updateInsight?: {
    tag: string;
    kind: 'major' | 'minor' | 'patch';
  };
  // Best newer tag per update type relative to the running version. The
  // primary tag above stays the highest allowed candidate; this only adds the
  // narrower options. Absent for digest-only and non-semver updates, and when
  // fewer than two types are on offer.
  updateCandidates?: UpdateCandidates;
}

export interface ContainerReleaseNotes {
  title: string;
  body: string;
  url: string;
  publishedAt: string;
  provider: 'github' | 'gitlab' | 'gitea';
}

/** The rendered `dd.link.doc`, `dd.link.changelog` and `dd.link.upstream` links; each is http(s). */
export interface ContainerLinks {
  doc?: string;
  changelog?: string;
  upstream?: string;
}

export interface ContainerUpdateKind {
  kind: 'tag' | 'digest' | 'unknown';
  // True when the update is a newer tag of the declared upstream base of a
  // locally built image (dd.registry.lookup.image). Additive: kind stays 'tag'.
  baseImage?: boolean;
  localValue?: string;
  remoteValue?: string;
  semverDiff?: 'major' | 'minor' | 'patch' | 'prerelease' | 'unknown';
}

export interface ContainerDeclarativeUpdatePolicy {
  skipTags?: string[];
  skipDigests?: string[];
  maturityMode?: 'all' | 'mature';
  maturityMinAgeDays?: number;
  maturitySkipReleases?: number;
  maturityReleaseFallbackDays?: number;
}

export interface ContainerUpdatePolicy extends ContainerDeclarativeUpdatePolicy {
  snoozeUntil?: string;
}

export type ContainerUpdatePolicySource = 'env' | 'group' | 'label' | 'override';
export type ContainerUpdatePolicySources = Partial<
  Record<keyof ContainerDeclarativeUpdatePolicy, ContainerUpdatePolicySource>
>;
export interface ContainerUpdatePolicyDeclarative {
  env: ContainerDeclarativeUpdatePolicy;
  label: ContainerDeclarativeUpdatePolicy;
}

/** Group action rules only restrict, so `auto` is not a value a group can hold. */
export type ContainerGroupPolicyUpdateMode = 'manual' | 'notify';

export interface ContainerGroupPolicyActions {
  updateMode?: ContainerGroupPolicyUpdateMode;
  exclude?: string[];
}

/**
 * The group policy a container's last store write applied (spec 7.3). Re-derived from the
 * container's current labels and the current policy on every write, never carried over
 * from a predecessor, and absent when no policy applies.
 */
export interface ContainerGroupPolicySnapshot {
  id: string;
  group: string;
  revision: number;
  updatePolicy: ContainerDeclarativeUpdatePolicy;
  actions: ContainerGroupPolicyActions;
}

export interface ContainerSecurityState {
  scan?: ContainerSecurityScan;
  signature?: ContainerSignatureVerification;
  sbom?: ContainerSecuritySbom;
  updateScan?: ContainerSecurityScan;
  updateSignature?: ContainerSignatureVerification;
  updateSbom?: ContainerSecuritySbom;
}

export interface ContainerUpdateRollbackState {
  /** ISO 8601 timestamp when the rollback was recorded. */
  recordedAt: string;
  /** Registry digest of the candidate image that was attempted, or tag when digest is unavailable. */
  targetDigest: string;
  /** Tag of an undone version that `targetDigest` names by digest. */
  targetTag?: string;
  /** Human-readable reason for the rollback (from operation.rollbackReason). */
  reason: string;
  /** Last error message from the failed update attempt (from operation.lastError). */
  lastError: string;
}

export interface ContainerRuntimeEnv {
  key: string;
  value: string;
  /** Set on a redacted entry so the reveal control survives storage (#1523). */
  sensitive?: boolean;
}

export const GPU_ASSIGNMENT_VENDORS = ['NVIDIA', 'AMD'] as const;
export const MAX_GPU_ASSIGNMENTS = 64;

/** The values `by: index`, `uuid` and `count` accept. `all` and `unknown` carry none. */
export const GPU_ASSIGNMENT_VALUE_PATTERNS = {
  index: /^\d{1,3}$/,
  uuid: /^(?:(?:GPU-)?[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|0x[0-9a-fA-F]{1,32})$/,
  count: /^(?:[1-9]|[1-5]\d|6[0-4])$/,
} as const;

export interface ContainerGpuAssignment {
  vendor: (typeof GPU_ASSIGNMENT_VENDORS)[number];
  by: 'all' | 'unknown' | keyof typeof GPU_ASSIGNMENT_VALUE_PATTERNS;
  value?: string;
}

export interface ContainerRuntimeDetails {
  ports: string[];
  volumes: string[];
  env: ContainerRuntimeEnv[];
  networks?: string[];
  /** Id or name of the container whose network this one uses (`container:<ref>`). */
  networkParent?: string;
  gpuVendors?: string[];
  /** Which GPUs the container was given, as its inspect data says. */
  gpus?: ContainerGpuAssignment[];
  startedAt?: string;
}

export interface ContainerUpdateOperationState {
  id: string;
  kind?: ContainerUpdateOperationKind;
  status: ActiveContainerUpdateOperationStatus;
  phase: ActiveContainerUpdateOperationPhase;
  updatedAt: string;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
  fromVersion?: string;
  toVersion?: string;
  targetImage?: string;
}

export type TriggerCategory = 'action' | 'notification';

/**
 * Where a container record comes from. Only `file` is ever stored on a record: it marks a
 * synthetic container produced by the `file` watcher provider (a static image list), which
 * has no running Docker container behind it and so can never be updated by an action.
 */
export type ContainerSource = 'docker' | 'file';

/**
 * Synthetic file-watcher ids start with this prefix. Docker container ids are lowercase hex,
 * so the hyphen makes the prefix impossible to collide with, or be spoofed by, a real
 * container. `source` is derived from it on every `validate()`, which is why no store column
 * carries it.
 */
export const FILE_CONTAINER_ID_PREFIX = 'file-';

export function isFileSourcedContainer(container: { id?: unknown } | undefined | null): boolean {
  return typeof container?.id === 'string' && container.id.startsWith(FILE_CONTAINER_ID_PREFIX);
}

/** The candidate digest an operator approved from the approval queue (see `Container.approvedDigest`). */
export interface ApprovedDigest {
  digest: string;
  /** Digest of the manifest list the platform digest was picked from. */
  indexDigest?: string;
}

/** The confirmed local build a container is being recreated from (see `Container.buildRecreate`). */
export interface BuildRecreateMarker {
  buildId: string;
  imageId: string;
  tag: string;
  /** The admin who asked, for the audit row written when the operation ends. */
  actor: string;
}

export interface Container {
  id: string;
  name: string;
  displayName: string;
  displayIcon: string;
  status: string;
  health?: 'starting' | 'healthy' | 'unhealthy';
  /**
   * Docker's consecutive failed healthcheck count from the observation that set `health`.
   * Transient: the store reads it for the health-status event and never persists it.
   */
  healthFailingStreak?: number;
  watcher: string;
  agent?: string;
  identityKey?: string;
  /** `file` for a synthetic container from a static image list; absent for Docker containers. */
  source?: ContainerSource;
  includeTags?: string;
  excludeTags?: string;
  transformTags?: string;
  tagFamily?: string;
  tagPinInfo?: boolean;
  tagCeiling?: string;
  tagStops?: string;
  linkTemplate?: string;
  /** Raw `dd.link.doc` template; `links.doc` is its rendered form. */
  linkDocTemplate?: string;
  /** Raw `dd.link.changelog` template; `links.changelog` is its rendered form. */
  linkChangelogTemplate?: string;
  /** Raw `dd.link.upstream` template; `links.upstream` is its rendered form. */
  linkUpstreamTemplate?: string;
  portLabel?: string;
  link?: string;
  /** Computed from the three link templates and the current tag; absent when none renders. */
  links?: ContainerLinks;
  actionTriggerInclude?: string;
  actionTriggerExclude?: string;
  notificationTriggerInclude?: string;
  notificationTriggerExclude?: string;
  /** Action category only — no notification counterpart, no deprecated mirror. */
  actionTriggerAuto?: string;
  /** @deprecated compat mirror for /api/v1, persisted store, and mixed-version agents. */
  triggerInclude?: string;
  /** @deprecated compat mirror. */
  triggerExclude?: string;
  // Dependency-ordering fields (#219). Re-resolved from the container's
  // labels/compose file every watch cycle, and persisted in the store's
  // containers.dependency_config column the way actionTriggerInclude is in
  // trigger_config. See app/dependencies/dependency-graph.ts for how these
  // are consumed.
  dependsOn?: string[];
  dependsOnSource?: 'label' | 'compose' | 'override';
  dependsOnAction?: 'update' | 'restart';
  tagPinned?: boolean;
  tagPinGated?: boolean;
  updatePolicy?: ContainerUpdatePolicy;
  updatePolicyDeclarative?: ContainerUpdatePolicyDeclarative;
  updatePolicyOverrides?: ContainerUpdatePolicy;
  updatePolicySources?: ContainerUpdatePolicySources;
  groupPolicy?: ContainerGroupPolicySnapshot;
  /** Spec 7.5: the declared layer and effective sources behind the label-owned fields. */
  labelOwned?: LabelOwnedState;
  security?: ContainerSecurityState;
  /**
   * Derived on every validate(): set only when the container opted in to the security fast
   * lane and its pending candidate fixes critical/high findings of the running image. While
   * set, snooze and maturity no longer suppress `updateAvailable`.
   */
  securityFastLane?: SecurityFastLane;
  /**
   * Transient, never stored: the candidate the controller admitted under an enforced maturity
   * policy, attached to an agent's in-flight copy so the post-pull check binds to it instead
   * of the agent's own record.
   */
  maturityAdmission?: MaturityAdmission;
  /**
   * Transient, never stored: the candidate digest the controller dispatched to an agent,
   * attached to the agent's in-flight copy. The agent re-reads its own record and pulls by tag,
   * so the post-pull check binds the install to what the controller dispatched, not to
   * whatever the tag points at by then. Absent from an older controller's dispatch.
   */
  dispatchedDigest?: DispatchedDigest;
  updateRollback?: ContainerUpdateRollbackState;
  image: ContainerImage;
  result?: ContainerResult;
  error?: {
    message: string;
  };
  updateAvailable: boolean;
  updateKind: ContainerUpdateKind;
  updateDetectedAt?: string;
  firstSeenAt?: string;
  maturityGatePendingSince?: string;
  updateAge?: number;
  updateMaturityLevel?: 'hot' | 'mature' | 'established';
  updateOperation?: ContainerUpdateOperationState;
  /**
   * Never on the stored container record: the digest an operator approved from the approval
   * queue, attached to the dispatched copy. That copy is also the queued operation's snapshot,
   * which is how startup recovery gets it back. The pull is by tag, so the post-pull check
   * binds the install to this digest. Absent for a tag-only approval and every other update path.
   */
  approvedDigest?: ApprovedDigest;
  /**
   * Never on the stored container record: the local build an admin chose to recreate this
   * container from, attached to the dispatched copy. That copy is the queued operation's
   * snapshot, so startup recovery never replays the recreation as a registry update.
   */
  buildRecreate?: BuildRecreateMarker;
  updateEligibility?: import('./update-eligibility.js').UpdateEligibility;
  // Attached by the container API only, never persisted: the auto-rollback settings once each
  // dd.rollback.* label is resolved against its DD_ROLLBACK_* default.
  effectiveRollback?: import('./rollback-auto.js').EffectiveRollback;
  // Attached by the container API only, never persisted: state of the optional background
  // download of this container's held update candidate (absent means none).
  imagePreload?: import('../updates/image-preload-state.js').ImagePreloadView;
  // List-view badge counts (#219, design §4) — attached only by the container
  // list handler, derived from buildDependencyGraph over the whole fleet, not
  // persisted. Full graph detail lives behind GET /containers/dependencies.
  dependencyCount?: number;
  dependentCount?: number;
  labels?: Record<string, string>;
  sourceRepo?: string;
  currentReleaseNotes?: ContainerReleaseNotes;
  details?: ContainerRuntimeDetails;
  resultChanged?: (otherContainer: Container | undefined) => boolean;
}

export type ContainerIdentity = Partial<Pick<Container, 'agent' | 'watcher' | 'name'>>;

export interface ContainerReport {
  container: Container;
  changed: boolean;
  /**
   * Set when a newer image reference was accepted while this watch ran. The
   * result was not persisted, and batch report listeners must not act on it.
   */
  superseded?: boolean;
}

const releaseMaturityEvidenceSchema = joi.object({
  version: joi.string().max(256).required(),
  family: joi.string().max(256).required(),
  earlierReleases: joi.number().integer().min(0).max(Number.MAX_SAFE_INTEGER).required(),
});

const updateCandidateSchema = joi.object({
  tag: joi.string().min(1).required(),
  digest: joi.string(),
  indexDigest: joi.string(),
  releaseMaturity: releaseMaturityEvidenceSchema,
  firstSeenAt: joi.string().isoDate(),
  semverDiff: joi.string().valid('major', 'minor', 'patch').required(),
});

const containerSecurityVulnerabilitySchema = joi.object({
  id: joi.string().required(),
  target: joi.string(),
  packageName: joi.string(),
  installedVersion: joi.string(),
  fixedVersion: joi.string(),
  severity: joi.string().valid('UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'),
  title: joi.string(),
  primaryUrl: joi.string(),
  scanners: joi.array().items(joi.string().valid('trivy', 'grype')).unique(),
});

const containerSecuritySummarySchema = joi.object({
  unknown: joi.number().integer().min(0).required(),
  low: joi.number().integer().min(0).required(),
  medium: joi.number().integer().min(0).required(),
  high: joi.number().integer().min(0).required(),
  critical: joi.number().integer().min(0).required(),
});

const containerSecurityScanSchema = joi.object({
  scanner: joi.string().valid('trivy', 'grype', 'both').required(),
  image: joi.string().required(),
  imageDigest: joi.string(),
  scannedRef: joi.string(),
  scannedAt: joi.string().isoDate().required(),
  status: joi.string().valid('passed', 'blocked', 'error').required(),
  blockSeverities: joi
    .array()
    .items(joi.string().valid('UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'))
    .required(),
  blockingCount: joi.number().integer().min(0).required(),
  summary: containerSecuritySummarySchema.required(),
  vulnerabilities: joi.array().items(containerSecurityVulnerabilitySchema).required(),
  severityIds: joi.object({
    critical: joi.array().items(joi.string()).required(),
    high: joi.array().items(joi.string()).required(),
  }),
  provenance: joi.array().items(
    joi.object({
      scanner: joi.string().valid('trivy', 'grype').required(),
      version: joi.string().required(),
      dbBuild: joi.string().required(),
    }),
  ),
  relativeGate: joi.object({
    decision: joi.string().valid('passed', 'blocked').required(),
    reason: joi
      .string()
      .valid('no-worse-than-current', 'candidate-worse', 'current-scan-unavailable')
      .required(),
    currentSummary: containerSecuritySummarySchema,
  }),
  error: joi.string(),
  lastFailure: joi.object({
    failedAt: joi.string().isoDate().required(),
    error: joi.string().required(),
  }),
});

const containerSecuritySignatureSchema = joi.object({
  verifier: joi.string().valid('cosign').required(),
  image: joi.string().required(),
  verifiedAt: joi.string().isoDate().required(),
  status: joi.string().valid('verified', 'unverified', 'error').required(),
  keyless: joi.boolean().required(),
  signatures: joi.number().integer().min(0).required(),
  error: joi.string(),
});

const containerSecuritySbomSchema = joi
  .object({
    generator: joi.string().valid('trivy', 'syft').required(),
    image: joi.string().required(),
    subjectDigest: joi.string(),
    generatedAt: joi.string().isoDate().required(),
    status: joi.string().valid('generated', 'error').required(),
    formats: joi.array().items(joi.string().valid('spdx-json', 'cyclonedx-json')).required(),
    documents: joi.object(),
    documentRefs: joi.object().pattern(
      joi.string().valid('spdx-json', 'cyclonedx-json'),
      joi.object({
        key: joi
          .string()
          .pattern(/^sbom\/[a-f0-9]{64}(?:\/[a-f0-9]{64})?\/(?:spdx-json|cyclonedx-json)\.json$/)
          .required(),
        sha256: joi
          .string()
          .pattern(/^[a-f0-9]{64}$/)
          .required(),
        bytes: joi.number().integer().min(0).required(),
      }),
    ),
    error: joi.string(),
  })
  .or('documents', 'documentRefs');

/** One declarative update-policy layer: env, group or label. */
export const containerDeclarativeUpdatePolicySchema = joi.object({
  skipTags: joi.array().items(joi.string()),
  skipDigests: joi.array().items(joi.string()),
  maturityMode: joi.string().valid('all', 'mature'),
  maturitySkipReleases: joi.number().integer().min(0).max(MATURITY_SKIP_RELEASES_MAX),
  maturityReleaseFallbackDays: joi
    .number()
    .integer()
    .min(0)
    .max(MATURITY_RELEASE_FALLBACK_DAYS_MAX),
  maturityMinAgeDays: joi
    .number()
    .integer()
    .min(MATURITY_MIN_AGE_DAYS_MIN)
    .max(MATURITY_MIN_AGE_DAYS_MAX),
});

export const containerGroupPolicyActionsSchema = joi.object({
  updateMode: joi.string().valid('manual', 'notify'),
  exclude: joi.array().items(joi.string()),
});

const UPDATE_POLICY_SOURCE_VALUES = ['env', 'group', 'label', 'override'];

// Container data schema
/** Release notes link out to the forge, so the url is limited to http(s). */
export const containerReleaseNotesSchema = joi.object({
  title: joi.string().required(),
  body: joi.string().required(),
  url: joi
    .string()
    .uri({ scheme: ['http', 'https'], encodeUri: true })
    .required(),
  publishedAt: joi.string().isoDate().required(),
  provider: joi.string().valid('github', 'gitlab', 'gitea').required(),
});

const releaseNotesUrlSchema = containerReleaseNotesSchema.extract('url');

function hasSafeReleaseNotesUrl(notes: unknown): boolean {
  // Stryker disable next-line ConditionalExpression: a non-object (string, number) has no `url`, so skipping the typeof check falls through to the same `url === undefined` return.
  if (!notes || typeof notes !== 'object') {
    return true;
  }
  const url = (notes as { url?: unknown }).url;
  if (url === undefined) {
    return true;
  }
  return releaseNotesUrlSchema.validate(url).error === undefined;
}

/**
 * Drop release notes whose url is not http(s) before validation. A container
 * stored before the scheme restriction must still load, so this strips rather
 * than rejects; the notes are re-fetched on the next watch.
 */
function stripUnsafeReleaseNotes(container: unknown): unknown {
  // Stryker disable next-line ConditionalExpression: a primitive has no `result` or `currentReleaseNotes`, so nothing is dropped and the guard below returns the same value.
  if (!container || typeof container !== 'object') {
    return container;
  }
  const source = container as Record<string, unknown>;
  const result = source.result as Record<string, unknown> | undefined;
  const dropCurrent = !hasSafeReleaseNotesUrl(source.currentReleaseNotes);
  const dropUpdate = !!result && !hasSafeReleaseNotesUrl(result.releaseNotes);
  // Stryker disable next-line ConditionalExpression,BlockStatement: skipping this early return only rebuilds an equal copy of the container, and `validate()` clones it through joi anyway.
  if (!dropCurrent && !dropUpdate) {
    return container;
  }
  return {
    ...source,
    ...(dropCurrent ? { currentReleaseNotes: undefined } : {}),
    ...(dropUpdate ? { result: { ...result, releaseNotes: undefined } } : {}),
  };
}

const gpuAssignmentSchema = joi
  .object({
    vendor: joi
      .string()
      .valid(...GPU_ASSIGNMENT_VENDORS)
      .required(),
    by: joi.string().valid('all', 'unknown', 'index', 'uuid', 'count').required(),
    value: joi.when('by', {
      switch: Object.entries(GPU_ASSIGNMENT_VALUE_PATTERNS).map(([by, pattern]) => ({
        is: by,
        then: joi.string().pattern(pattern).required(),
      })),
      otherwise: joi.forbidden(),
    }),
  })
  // Records are validated with unknown keys allowed. An agent's entry keeps only these.
  .prefs({ stripUnknown: true });

const schema = joi.object({
  id: joi.string().min(1).required(),
  name: joi.string().min(1).required(),
  displayName: joi.string().default(joi.ref('name')),
  displayIcon: joi.string().default('mdi:docker'),
  status: joi.string().default('unknown'),
  health: joi.string().valid('starting', 'healthy', 'unhealthy').optional(),
  healthFailingStreak: joi.number().integer().min(0).optional(),
  watcher: joi.string().min(1).required(),
  agent: joi.string().optional(),
  identityKey: joi.string().optional(),
  source: joi.string().valid('file').optional(),
  includeTags: joi.string(),
  excludeTags: joi.string(),
  transformTags: joi.string(),
  tagFamily: joi.string(),
  tagPinInfo: joi.boolean(),
  tagCeiling: joi.string(),
  tagStops: joi.string(),
  linkTemplate: joi.string(),
  linkDocTemplate: joi.string(),
  linkChangelogTemplate: joi.string(),
  linkUpstreamTemplate: joi.string(),
  portLabel: joi.string(),
  link: joi.string(),
  actionTriggerInclude: joi.string(),
  actionTriggerExclude: joi.string(),
  notificationTriggerInclude: joi.string(),
  notificationTriggerExclude: joi.string(),
  actionTriggerAuto: joi.string(),
  triggerInclude: joi.string(),
  triggerExclude: joi.string(),
  dependsOn: joi.array().items(joi.string()).optional(),
  dependsOnSource: joi.string().valid('label', 'compose', 'override').optional(),
  dependsOnAction: joi.string().valid('update', 'restart').optional(),
  tagPinned: joi.boolean(),
  tagPinGated: joi.boolean(),
  securityFastLane: joi.object({
    fixedIds: joi.array().items(joi.string()).required(),
    fixedCount: joi.number().integer().min(1).required(),
    fixedCritical: joi.number().integer().min(0).required(),
    fixedHigh: joi.number().integer().min(0).required(),
    fixedKev: joi.number().integer().min(1),
  }),
  updatePolicy: joi.object({
    skipTags: joi.array().items(joi.string()),
    skipDigests: joi.array().items(joi.string()),
    snoozeUntil: joi.string().isoDate(),
    maturityMode: joi.string().valid('all', 'mature'),
    maturitySkipReleases: joi.number().integer().min(0).max(MATURITY_SKIP_RELEASES_MAX),
    maturityReleaseFallbackDays: joi
      .number()
      .integer()
      .min(0)
      .max(MATURITY_RELEASE_FALLBACK_DAYS_MAX),
    maturityMinAgeDays: joi
      .number()
      .integer()
      .min(MATURITY_MIN_AGE_DAYS_MIN)
      .max(MATURITY_MIN_AGE_DAYS_MAX),
  }),
  updatePolicyDeclarative: joi.object({
    env: containerDeclarativeUpdatePolicySchema,
    label: containerDeclarativeUpdatePolicySchema,
  }),
  updatePolicyOverrides: joi.object({
    skipTags: joi.array().items(joi.string()),
    skipDigests: joi.array().items(joi.string()),
    snoozeUntil: joi.string().isoDate(),
    maturityMode: joi.string().valid('all', 'mature'),
    maturitySkipReleases: joi.number().integer().min(0).max(MATURITY_SKIP_RELEASES_MAX),
    maturityReleaseFallbackDays: joi
      .number()
      .integer()
      .min(0)
      .max(MATURITY_RELEASE_FALLBACK_DAYS_MAX),
    maturityMinAgeDays: joi
      .number()
      .integer()
      .min(MATURITY_MIN_AGE_DAYS_MIN)
      .max(MATURITY_MIN_AGE_DAYS_MAX),
  }),
  updatePolicySources: joi.object({
    skipTags: joi.string().valid(...UPDATE_POLICY_SOURCE_VALUES),
    skipDigests: joi.string().valid(...UPDATE_POLICY_SOURCE_VALUES),
    maturityMode: joi.string().valid(...UPDATE_POLICY_SOURCE_VALUES),
    maturityMinAgeDays: joi.string().valid(...UPDATE_POLICY_SOURCE_VALUES),
    maturitySkipReleases: joi.string().valid(...UPDATE_POLICY_SOURCE_VALUES),
    maturityReleaseFallbackDays: joi.string().valid(...UPDATE_POLICY_SOURCE_VALUES),
  }),
  groupPolicy: joi.object({
    id: joi.string().min(1).required(),
    group: joi.string().min(1).required(),
    revision: joi.number().integer().min(1).required(),
    updatePolicy: containerDeclarativeUpdatePolicySchema.required(),
    actions: containerGroupPolicyActionsSchema.required(),
  }),
  // Spec 7.5. Built and read by the store (`model/label-owned.ts`), so only its shape is checked.
  labelOwned: joi.object({
    v: joi.number().valid(1).required(),
    declared: joi.object().required(),
    declaredSources: joi.object().required(),
    sources: joi.object().required(),
  }),
  security: joi.object({
    scan: containerSecurityScanSchema,
    signature: containerSecuritySignatureSchema,
    sbom: containerSecuritySbomSchema,
    updateScan: containerSecurityScanSchema,
    updateSignature: containerSecuritySignatureSchema,
    updateSbom: containerSecuritySbomSchema,
  }),
  updateRollback: joi.object({
    recordedAt: joi.string().isoDate().required(),
    targetDigest: joi.string().required(),
    targetTag: joi.string(),
    reason: joi.string().allow('').required(),
    lastError: joi.string().allow('').required(),
  }),
  image: joi
    .object({
      id: joi.string().min(1).required(),
      registry: joi
        .object({
          name: joi.string().min(1).required(),
          url: joi.string().min(1).required(),
          lookupImage: joi.string(),
          lookupUrl: joi.string(),
        })
        .required(),
      name: joi.string().min(1).required(),
      tag: joi
        .object({
          value: joi.string().min(1).required(),
          semver: joi.boolean().default(false),
          tagPrecision: joi.string().valid('specific', 'floating'),
        })
        .required(),
      digest: joi
        .object({
          watch: joi.boolean().default(false),
          value: joi.string(),
          repo: joi.string(),
          repoDigests: joi.array().items(joi.string()),
        })
        .required(),
      isLocalImage: joi.boolean(),
      architecture: joi.string().min(1).required(),
      os: joi.string().min(1).required(),
      variant: joi.string(),
      created: joi.string().isoDate(),
      softwareVersion: joi.string(),
    })
    .required(),
  result: joi.object({
    tag: joi.string().min(1),
    suggestedTag: joi.string().min(1),
    digest: joi.string(),
    indexDigest: joi.string(),
    created: joi.string().isoDate(),
    softwareVersion: joi.string().max(256),
    releaseMaturity: releaseMaturityEvidenceSchema,
    channelMaturity: joi.object({
      source: joi.string().valid('channel').required(),
      channel: joi.string().max(1024).required(),
      anchorDigest: joi.string().max(256),
      successors: joi.number().integer().min(0).max(Number.MAX_SAFE_INTEGER).required(),
      coldStart: joi.boolean().required(),
      targetDigest: joi.string().max(256).required(),
      targetFirstSeenAt: joi.string().isoDate().required(),
      lag: joi.boolean(),
      headDigest: joi.string().max(256),
      lagDegraded: joi.boolean(),
    }),
    publishedAt: joi.string().isoDate(),
    publishedAtTrusted: joi.boolean(),
    link: joi.string(),
    noUpdateReason: joi.string().min(1),
    releaseNotes: containerReleaseNotesSchema,
    updateInsight: joi.object({
      tag: joi.string().min(1).required(),
      kind: joi.string().valid('major', 'minor', 'patch').required(),
    }),
    updateCandidates: joi.object({
      patch: updateCandidateSchema,
      minor: updateCandidateSchema,
      major: updateCandidateSchema,
    }),
  }),
  error: joi.object({
    message: joi.string().min(1).required(),
  }),
  updateAvailable: joi.boolean().default(false),
  updateKind: joi
    .object({
      kind: joi.string().valid('tag', 'digest', 'unknown').required(),
      baseImage: joi.boolean(),
      localValue: joi.string(),
      remoteValue: joi.string(),
      semverDiff: joi.string().valid('major', 'minor', 'patch', 'prerelease', 'unknown'),
    })
    .default({ kind: 'unknown' }),
  updateDetectedAt: joi.string().isoDate(),
  firstSeenAt: joi.string().isoDate(),
  maturityGatePendingSince: joi.string().isoDate(),
  updateAge: joi.number().integer().min(0),
  updateMaturityLevel: joi.string().valid('hot', 'mature', 'established'),
  resultChanged: joi.function(),
  labels: joi.object(),
  sourceRepo: joi.string(),
  currentReleaseNotes: containerReleaseNotesSchema,
  details: joi.object({
    ports: joi.array().items(joi.string()).required(),
    volumes: joi.array().items(joi.string()).required(),
    env: joi
      .array()
      .items(
        joi.object({
          key: joi.string().required(),
          value: joi.string().allow('').required(),
          sensitive: joi.boolean().optional(),
        }),
      )
      .required(),
    networks: joi.array().items(joi.string()).optional(),
    networkParent: joi.string().optional(),
    gpuVendors: joi.array().items(joi.string()).optional(),
    gpus: joi.array().max(MAX_GPU_ASSIGNMENTS).items(gpuAssignmentSchema).optional(),
    startedAt: joi.string().isoDate().optional(),
  }),
});

/** Map a `semver.diff()` result onto the update-kind vocabulary (pre* variants fold in). */
function mapSemverDiff(semverDiff: string | null): ContainerUpdateKind['semverDiff'] {
  switch (semverDiff) {
    case 'major':
    case 'premajor':
      return 'major';
    case 'minor':
    case 'preminor':
      return 'minor';
    case 'patch':
    case 'prepatch':
      return 'patch';
    case 'prerelease':
      return 'prerelease';
    default:
      return 'unknown';
  }
}

// A version label has to open with a number: semver coercion would otherwise read
// "build-124" as 124.0.0 and report a bogus major bump.
const VERSION_LABEL_PATTERN = /^v?\d/;

/**
 * Semver diff between the local and remote `org.opencontainers.image.version` values of a
 * digest update. Unknown unless both sides parse as versions and the remote one is newer, so
 * a floating tag that moved backwards is not reported as a bump.
 */
function getDigestSemverDiff(container: Container): ContainerUpdateKind['semverDiff'] {
  const localVersion = container.image.softwareVersion;
  const remoteVersion = container.result.softwareVersion;
  // Stryker disable ConditionalExpression,LogicalOperator: an undefined or non-numeric label ends in 'unknown' either way, because the pattern test fails on `undefined` and `tag.isGreater` rejects a label it cannot read as a version.
  if (
    localVersion === undefined ||
    remoteVersion === undefined ||
    !VERSION_LABEL_PATTERN.test(localVersion) ||
    !VERSION_LABEL_PATTERN.test(remoteVersion)
  ) {
    return 'unknown';
  }
  // Stryker restore ConditionalExpression,LogicalOperator
  const localTransformed = transformTag(container.transformTags, localVersion);
  const remoteTransformed = transformTag(container.transformTags, remoteVersion);
  if (!tag.isGreater(remoteTransformed, localTransformed)) {
    return 'unknown';
  }
  return mapSemverDiff(diffSemver(localTransformed, remoteTransformed));
}

export function getRawTagUpdate(container: Container): ContainerUpdateKind {
  const updateKind = createUnknownUpdateKind();
  if (!container.image || !container.result) {
    return updateKind;
  }
  if (container.image.tag?.value === undefined || container.result.tag === undefined) {
    return updateKind;
  }

  // Stryker disable all: `hasTagOrCreatedUpdate` only feeds a guard that returns the same `updateKind` as the `!hasTagUpdate` guard right after it, so every mutation of it, and of the created-date fallback, changes nothing observable. The two initial values are overwritten before they are read.
  let hasTagOrCreatedUpdate = false;
  let hasTagUpdate = false;
  const localTag = transformTag(container.transformTags, container.image.tag.value);
  const remoteTag = transformTag(container.transformTags, container.result.tag);
  hasTagUpdate = localTag !== remoteTag;
  hasTagOrCreatedUpdate = hasTagUpdate;

  // Fallback to image created date (especially for legacy v1 manifests)
  if (container.image.created !== undefined && container.result.created !== undefined) {
    const createdDate = new Date(container.image.created).getTime();
    const createdDateResult = new Date(container.result.created).getTime();
    hasTagOrCreatedUpdate = hasTagOrCreatedUpdate || createdDate !== createdDateResult;
  }

  if (!hasTagOrCreatedUpdate) {
    return updateKind;
  }
  // Stryker restore all
  if (!hasTagUpdate) {
    // Created-date-only updates are considered updates, but they do not
    // carry a stable remote value to be skipped as a specific version.
    return updateKind;
  }

  let semverDiffResult: ContainerUpdateKind['semverDiff'] = 'unknown';
  const isSemver = container.image.tag.semver;
  if (isSemver) {
    semverDiffResult = mapSemverDiff(
      diffSemver(
        transformTag(container.transformTags, container.image.tag.value),
        transformTag(container.transformTags, container.result.tag),
      ),
    );
  }

  return {
    kind: UPDATE_KIND_TAG_VALUE as ContainerUpdateKind['kind'],
    ...(isLocalBuildContainer(container) ? { baseImage: true } : {}),
    localValue: container.image.tag.value,
    remoteValue: container.result.tag,
    semverDiff: semverDiffResult,
  };
}

function getRawDigestUpdate(container: Container): ContainerUpdateKind {
  const updateKind = createUnknownUpdateKind();
  if (!container.image || !container.result) {
    return updateKind;
  }
  if (
    container.image.digest?.watch &&
    container.image.digest.value !== undefined &&
    container.result.digest !== undefined &&
    container.image.digest.value !== container.result.digest
  ) {
    return {
      kind: UPDATE_KIND_DIGEST_VALUE as ContainerUpdateKind['kind'],
      localValue: container.image.digest.value,
      remoteValue: container.result.digest,
      semverDiff: getDigestSemverDiff(container),
    };
  }
  return updateKind;
}

function getRawUpdateKind(container: Container): ContainerUpdateKind {
  const unknownUpdateKind = createUnknownUpdateKind();
  if (!container.image || !container.result) {
    return unknownUpdateKind;
  }

  // Prefer explicit tag updates when both tag and digest changes are present.
  // Digest updates still apply when there is no tag update.
  const tagUpdate = getRawTagUpdate(container);
  if (isTagUpdateKind(tagUpdate)) {
    return tagUpdate;
  }

  // Stryker disable ConditionalExpression,LogicalOperator,BlockStatement: `getRawDigestUpdate` repeats this guard and returns an unknown kind when it fails, which equals the unknown `tagUpdate` returned below.
  if (
    container.image.digest?.watch &&
    container.image.digest.value !== undefined &&
    container.result.digest !== undefined
  ) {
    const digestUpdate = getRawDigestUpdate(container);
    if (isDigestUpdateKind(digestUpdate)) {
      return digestUpdate;
    }
  }
  // Stryker restore ConditionalExpression,LogicalOperator,BlockStatement

  return tagUpdate;
}

function hasRawUpdate(container: Container): boolean {
  if (!container.image || !container.result) {
    return false;
  }

  // Only compare tags when both sides are defined; undefined result.tag means
  // the registry scan did not return a tag (e.g. after a 429 error), so it
  // must not be treated as a tag change. This mirrors the guard in
  // getRawTagUpdate() which returns unknown when result.tag is undefined.
  let tagOrCreatedUpdateAvailable = false;
  if (container.image.tag?.value !== undefined && container.result.tag !== undefined) {
    const localTag = transformTag(container.transformTags, container.image.tag.value);
    const remoteTag = transformTag(container.transformTags, container.result.tag);
    tagOrCreatedUpdateAvailable = localTag !== remoteTag;
  }

  // Fallback to image created date (especially for legacy v1 manifests)
  if (container.image.created !== undefined && container.result.created !== undefined) {
    const createdDate = new Date(container.image.created).getTime();
    const createdDateResult = new Date(container.result.created).getTime();

    tagOrCreatedUpdateAvailable = tagOrCreatedUpdateAvailable || createdDate !== createdDateResult;
  }

  if (
    container.image.digest?.watch &&
    container.image.digest.value !== undefined &&
    container.result.digest !== undefined
  ) {
    return container.image.digest.value !== container.result.digest || tagOrCreatedUpdateAvailable;
  }
  return tagOrCreatedUpdateAvailable;
}

function isUpdateSuppressed(
  container: Container,
  updateKind: ContainerUpdateKind,
  options: { ignoreMaturityAge?: boolean; now?: number } = {},
): boolean {
  const updatePolicy = container.updatePolicy;
  if (!updatePolicy) {
    return false;
  }

  // The security fast lane lifts exactly these two holds; skip lists below still apply.
  if (container.securityFastLane === undefined) {
    const now = options.now ?? Date.now();
    // Stryker disable next-line ConditionalExpression: an absent `snoozeUntil` parses to an invalid Date, which the NaN check below already rejects.
    if (updatePolicy.snoozeUntil) {
      const snoozeUntilDate = new Date(updatePolicy.snoozeUntil);
      if (!Number.isNaN(snoozeUntilDate.getTime()) && snoozeUntilDate.getTime() > now) {
        return true;
      }
    }

    const maturityPending = options.ignoreMaturityAge
      ? isReleaseMaturityGatePending(container, now)
      : isMaturityGatePending(container, now, updateKind);
    if (maturityPending) {
      return true;
    }
  }

  if (
    isTagUpdateKind(updateKind) &&
    updateKind.remoteValue &&
    Array.isArray(updatePolicy.skipTags)
  ) {
    return isTagSkipped(updateKind.remoteValue, updatePolicy.skipTags, container.transformTags);
  }

  if (
    isDigestUpdateKind(updateKind) &&
    updateKind.remoteValue &&
    Array.isArray(updatePolicy.skipDigests)
  ) {
    return updatePolicy.skipDigests.includes(updateKind.remoteValue);
  }

  return false;
}

function resolveUiMaturityThresholdDays(): number {
  return resolveMaturityMinAgeDays(
    process.env[UI_MATURITY_THRESHOLD_DAYS_ENV],
    DEFAULT_UI_MATURITY_THRESHOLD_DAYS,
  );
}

/**
 * Trust-aware "how old is this update" — delegates to the same resolved
 * clock the eligibility gate (isUpdateSuppressed/computeUpdateEligibility)
 * measures against, via getUpdateAgeMs. Previously blended firstSeenAt and
 * result.publishedAt with a bare Math.min and no publishedAtTrusted check,
 * so an untrusted early publishedAt (e.g. Docker Hub's `created` date) could
 * make an update look older/more mature than it actually is (#556).
 */
function getRawUpdateAge(container: Container): number | undefined {
  if (!container.updateAvailable) {
    return undefined;
  }

  return getUpdateAgeMs(container);
}

function getRawUpdateMaturityLevel(
  container: Container,
): 'hot' | 'mature' | 'established' | undefined {
  const updateAge = getRawUpdateAge(container);
  if (updateAge === undefined) {
    return undefined;
  }

  const establishedThresholdMs = maturityMinAgeDaysToMilliseconds(ESTABLISHED_UPDATE_AGE_DAYS);
  if (updateAge >= establishedThresholdMs) {
    return 'established';
  }

  const { minAgeDays: maturityThresholdDays } = resolveCandidateMaturityAge(container, {
    fallbackDays: resolveUiMaturityThresholdDays(),
  });
  const maturityThresholdMs = maturityMinAgeDaysToMilliseconds(maturityThresholdDays);
  return updateAge >= maturityThresholdMs ? 'mature' : 'hot';
}

/**
 * The values a link template may use. `major`, `minor` and `patch` are the
 * components as written in the tag, so `2024.03.07` keeps its zeros; they are
 * empty when the tag isn't semver.
 */
function getLinkVariables(container: Container, originalTagValue: string): Record<string, string> {
  let transformedTagValue = originalTagValue;
  // Stryker disable ConditionalExpression,BlockStatement: `transformTag` returns the original for an absent formula, and the throwing assignment never ran, so the catch restores a value that is already there.
  if (container.transformTags) {
    try {
      transformedTagValue = transformTag(container.transformTags, originalTagValue);
    } catch {
      transformedTagValue = originalTagValue;
    }
  }
  // Stryker restore ConditionalExpression,BlockStatement

  const vars: Record<string, string> = {};
  vars.raw = originalTagValue; // deprecated, kept for backward compatibility
  vars.original = originalTagValue;
  vars.transformed = transformedTagValue;
  vars.major = '';
  vars.minor = '';
  vars.patch = '';
  vars.prerelease = '';

  if (container.image.tag.semver) {
    const versionSemver = parseSemver(vars.transformed);
    if (versionSemver) {
      const written = leadingNumericComponents(vars.transformed);
      vars.major = preserveComponent(written[0], versionSemver.major);
      vars.minor = preserveComponent(written[1], versionSemver.minor);
      vars.patch = preserveComponent(written[2], versionSemver.patch);
      vars.prerelease =
        versionSemver.prerelease && versionSemver.prerelease.length > 0
          ? String(versionSemver.prerelease[0])
          : '';
    }
  }
  return vars;
}

/**
 * Render Link template.
 * @param container
 * @returns {undefined|*}
 */
function getLink(container: Container, originalTagValue: string) {
  if (!container?.linkTemplate) {
    return undefined;
  }
  return renderLinkTemplate(container.linkTemplate, getLinkVariables(container, originalTagValue));
}

/**
 * Render the doc, changelog and upstream link labels against the current tag.
 * A link that doesn't render to an http(s) URL is left out; no template at all,
 * or none that renders, gives undefined.
 */
function getLinks(container: Container): ContainerLinks | undefined {
  const templates = {
    doc: container.linkDocTemplate,
    changelog: container.linkChangelogTemplate,
    upstream: container.linkUpstreamTemplate,
  };
  let variables: Record<string, string> | undefined;
  const links: ContainerLinks = {};
  for (const [name, template] of Object.entries(templates) as [
    keyof ContainerLinks,
    string | undefined,
  ][]) {
    if (!template) {
      continue;
    }
    variables ??= getLinkVariables(container, container.image.tag.value);
    const link = toHttpLink(renderLinkTemplate(template, variables));
    if (link) {
      links[name] = link;
    }
  }
  return Object.keys(links).length > 0 ? links : undefined;
}

function addSecurityFastLaneProperty(container: Container) {
  // Recomputed from the scans on every validate(), so a stale value that rode in on a clone
  // never outlives the scan or policy it was derived from.
  delete container.securityFastLane;
  if (!hasRawUpdate(container)) {
    return;
  }
  const securityFastLane = evaluateSecurityFastLane(container);
  if (securityFastLane) {
    container.securityFastLane = securityFastLane;
  }
}

function addTagPinnedProperty(container: Container) {
  // Materialize to a plain data property instead of a live getter. Store reads clone
  // containers via spread + structuredClone on every request, and an enumerable getter
  // would recompile the user's transform-tags regex for every container in every clone.
  // Tag values don't mutate in production once validate() runs, so the cached value stays
  // accurate; `validate()` recomputes it on any re-entry into the model.
  container.tagPinned = isTagPinned(container.image.tag.value, container.transformTags);
  // Pin-GATE verdict, distinct from shape-based tagPinned: true only when the
  // tag-candidates pin gate governs this container (specific precision, no
  // include filter, non-loose family) — i.e. drydock will not climb this tag.
  // Drives the UI pin glyph; tagPinned keeps feeding the shape-based filters.
  container.tagPinGated = isPinGateGoverned(container);
}

/**
 * Computed function to check whether there is an update.
 * @param container
 * @returns {boolean}
 */
function addUpdateAvailableProperty(container: Container) {
  Object.defineProperty(container, 'updateAvailable', {
    enumerable: true,
    get(this: Container) {
      if (!hasRawUpdate(this)) {
        return false;
      }
      const updateKind = getRawUpdateKind(this);
      return !isUpdateSuppressed(this, updateKind);
    },
  });
}

/**
 * Computed link property.
 * @param container
 * @returns {undefined|*}
 */
function addLinkProperty(container: Container) {
  if (container.linkTemplate) {
    Object.defineProperty(container, 'link', {
      enumerable: true,
      get(this: Container) {
        return getLink(container, container.image.tag.value);
      },
    });

    if (container.result) {
      Object.defineProperty(container.result, 'link', {
        enumerable: true,
        get() {
          return getLink(container, container.result.tag ?? '');
        },
      });
    }
  }
}

/**
 * Computed links property, from the three link label templates.
 *
 * Materialized as plain data, like `tagPinned`: it is cloned on every store read, and
 * a live getter would redo the tag transform for each clone. A `links` value that rode
 * in on the input never survives, so a removed label doesn't leave a stale link behind.
 * @param container
 */
function addLinksProperty(container: Container) {
  delete container.links;
  const links = getLinks(container);
  if (links) {
    container.links = links;
  }
}

/**
 * Computed updateKind property.
 * @param container
 * @returns {{semverDiff: undefined, kind: string, remoteValue: undefined, localValue: undefined}}
 */
function addUpdateKindProperty(container: Container) {
  Object.defineProperty(container, 'updateKind', {
    enumerable: true,
    get(this: Container) {
      return getRawUpdateKind(this);
    },
  });
}

function addUpdateAgeProperty(container: Container) {
  if (getRawUpdateAge(container) === undefined) {
    return;
  }
  Object.defineProperty(container, 'updateAge', {
    enumerable: true,
    get(this: Container) {
      return getRawUpdateAge(this);
    },
  });
}

function addUpdateMaturityLevelProperty(container: Container) {
  if (getRawUpdateMaturityLevel(container) === undefined) {
    return;
  }
  Object.defineProperty(container, 'updateMaturityLevel', {
    enumerable: true,
    get(this: Container) {
      return getRawUpdateMaturityLevel(this);
    },
  });
}

/**
 * Computed function to check whether the result is different.
 * @param otherContainer
 * @returns {boolean}
 */
function hasResultChanged(
  currentResult: Container['result'],
  otherResult: Container['result'],
): boolean {
  return (
    currentResult?.tag !== otherResult?.tag ||
    currentResult?.suggestedTag !== otherResult?.suggestedTag ||
    currentResult?.digest !== otherResult?.digest ||
    currentResult?.created !== otherResult?.created
  );
}

export interface CandidateIdentityFields {
  tag: string | undefined;
  digest: string | undefined;
  created: string | undefined;
}

/**
 * Canonical "update candidate identity" for a result: the fields that
 * actually define which candidate a result points at, as opposed to
 * display-only metadata that can drift between scans without the candidate
 * itself changing.
 *
 * This is the single source of truth for that notion across the codebase —
 * `hasCandidateIdentityChanged` (same-container-ID recheck path, #568),
 * `getResultSignature` in `app/store/container.ts` (container-recreate path,
 * companion to #568), and `computeResultHash` in
 * `app/store/notification-history.ts` (notification dedup) all derive from
 * this. Three independently hand-rolled comparators previously disagreed
 * with each other; do not add a fourth.
 *
 * `tag` and `digest` always participate. `created` participates only when
 * `digest` is undefined: with a digest present the candidate is already
 * uniquely identified, and `created` is display-only metadata that
 * registries don't all derive identically from the digest, so it can differ
 * between scans (e.g. pre-delete snapshot vs. post-recreate rescan, or a
 * manual recheck bypassing the poll cache) without the candidate changing.
 * Without a digest, `created` is the only available immutable discriminator
 * (legacy manifests) and must participate.
 * @param result
 * @returns {CandidateIdentityFields}
 */
export function getCandidateIdentityFields(result: Container['result']): CandidateIdentityFields {
  const digest = result?.digest;
  return {
    tag: result?.tag,
    digest,
    created: digest === undefined ? result?.created : undefined,
  };
}

/**
 * Check whether the update candidate's identity changed, i.e. the tag or
 * digest a recheck would actually promote. Unlike hasResultChanged, this
 * ignores display-only metadata (suggestedTag and, when a digest is present,
 * created) that can wobble between scans without the candidate itself
 * changing. For legacy manifests without a digest, created is the only
 * available immutable candidate discriminator and must participate in the
 * identity.
 * @param currentResult
 * @param otherResult
 * @returns {boolean}
 */
export function hasCandidateIdentityChanged(
  currentResult: Container['result'],
  otherResult: Container['result'],
): boolean {
  const current = getCandidateIdentityFields(currentResult);
  const other = getCandidateIdentityFields(otherResult);
  return (
    current.tag !== other.tag ||
    current.digest !== other.digest ||
    current.created !== other.created
  );
}

function resultChangedFunction(this: Container, otherContainer: Container | undefined) {
  return otherContainer === undefined || hasResultChanged(this.result, otherContainer.result);
}

/**
 * Add computed function to check whether the result is different.
 * @param container
 * @returns {*}
 */
function addResultChangedFunction(container: Container) {
  // Non-enumerable so structuredClone skips it and the store-clone hotpath can avoid a
  // preliminary spread to strip the function off. structuredClone throws DataCloneError
  // on function values, so the store re-attaches resultChanged to the clone directly.
  Object.defineProperty(container, 'resultChanged', {
    value: resultChangedFunction,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return container;
}

/**
 * Normalize a raw health value to the known `Container['health']` enum.
 * The three known Docker health strings pass through unchanged; anything
 * else — undefined, null, numbers, or a future Docker value like `'none'` —
 * degrades to `undefined` instead of being treated as a failure state.
 * @param value
 * @returns {Container['health']}
 */
export function normalizeContainerHealth(value: unknown): Container['health'] {
  return value === 'starting' || value === 'healthy' || value === 'unhealthy' ? value : undefined;
}

/**
 * Normalize Docker's `Health.FailingStreak` to a non-negative integer, or
 * `undefined` when Docker did not report a usable count.
 * @param value
 */
export function normalizeHealthFailingStreak(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Apply validation to the container object.
 * @param container
 * @returns {*}
 */
export function validate(container: unknown): Container {
  const rawHealth = container ? (container as { health?: unknown }).health : undefined;
  const healthChecked =
    rawHealth !== undefined && normalizeContainerHealth(rawHealth) === undefined
      ? { ...(container as Record<string, unknown>), health: undefined }
      : container;
  const containerToValidate = stripUnsafeReleaseNotes(healthChecked);
  const validation = schema.validate(containerToValidate, { allowUnknown: true });
  if (validation.error) {
    throw new Error(`Error when validating container properties ${validation.error}`);
  }
  const containerValidated = validation.value as Container;

  // Backward compatibility: old experimental branches persisted lookupUrl.
  // Stryker disable OptionalChaining: the schema requires both `image` and `image.registry`, so validation has already thrown if either were missing.
  if (
    containerValidated.image?.registry?.lookupImage === undefined &&
    containerValidated.image?.registry?.lookupUrl !== undefined
  ) {
    containerValidated.image.registry.lookupImage = containerValidated.image.registry.lookupUrl;
  }
  delete containerValidated.image?.registry?.lookupUrl;
  // Stryker restore OptionalChaining

  // Always derived from the canonical fields (agent, watcher, name, compose
  // labels) — recompute on every validate() so renames or label edits flow
  // through. The schema permits identityKey as an input so persisted store
  // entries round-trip cleanly, but the derived value wins.
  containerValidated.identityKey = deriveContainerIdentityKey(containerValidated);
  // Derived from the id, like identityKey, so a stored row needs no column for it.
  if (isFileSourcedContainer(containerValidated)) {
    containerValidated.source = 'file';
  } else {
    delete containerValidated.source;
  }
  addTagPinnedProperty(containerValidated);
  addSecurityFastLaneProperty(containerValidated);
  addUpdateAvailableProperty(containerValidated);
  addUpdateKindProperty(containerValidated);
  addUpdateAgeProperty(containerValidated);
  addUpdateMaturityLevelProperty(containerValidated);
  addLinkProperty(containerValidated);
  addLinksProperty(containerValidated);

  // Add computed functions
  addResultChangedFunction(containerValidated);
  return containerValidated;
}

/**
 * Clear stale raw update detection state after a successful update.
 * `updateAvailable` is derived from `image` + `result`, so callers must
 * remove the raw result payload rather than trying to persist `false`.
 */
export function clearDetectedUpdateState(container: Container): Container {
  const {
    result: _result,
    error: _error,
    updateAvailable: _updateAvailable,
    updateKind: _updateKind,
    updateDetectedAt: _updateDetectedAt,
    firstSeenAt: _firstSeenAt,
    updateAge: _updateAge,
    updateMaturityLevel: _updateMaturityLevel,
    maturityGatePendingSince: _maturityGatePendingSince,
    resultChanged: _resultChanged,
    ...containerWithoutUpdateState
  } = container;

  return {
    ...containerWithoutUpdateState,
    result: undefined,
    error: undefined,
    updateAvailable: false,
  } as Container;
}

/**
 * Flatten the container object (useful for k/v based integrations).
 * @param container
 * @returns {*}
 */
export function flatten(container: Container) {
  const containerFlatten = flat<Container, Record<string, unknown>>(container, {
    delimiter: '_',
    transformKey: (key: string) => snakeCase(key),
  });
  delete containerFlatten.result_changed;
  return containerFlatten;
}

function hasContainerIdentityValue(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function hasValidContainerIdentity(containerIdentity: ContainerIdentity | undefined): boolean {
  return (
    containerIdentity !== undefined &&
    hasContainerIdentityValue(containerIdentity.watcher) &&
    hasContainerIdentityValue(containerIdentity.name)
  );
}

function getContainerIdentityAgentPrefix(containerIdentity: ContainerIdentity): string {
  return hasContainerIdentityValue(containerIdentity.agent) ? containerIdentity.agent : '';
}

export function getContainerIdentityKey(containerIdentity: ContainerIdentity) {
  if (!hasValidContainerIdentity(containerIdentity)) {
    return undefined;
  }

  return `${getContainerIdentityAgentPrefix(containerIdentity)}::${containerIdentity.watcher}::${containerIdentity.name}`;
}

const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';
const COMPOSE_SERVICE_LABEL = 'com.docker.compose.service';

/**
 * The Compose project/service pair a container's `com.docker.compose.*`
 * labels carry, when both are present and non-empty. `undefined` for a
 * container that was never started by Compose (or is missing one of the
 * pair) — the only case that means anything here is having both.
 */
export function getComposeProjectService(
  container: Pick<Container, 'labels'>,
): { project: string; service: string } | undefined {
  const composeProject = container.labels?.[COMPOSE_PROJECT_LABEL];
  const composeService = container.labels?.[COMPOSE_SERVICE_LABEL];
  if (
    typeof composeProject === 'string' &&
    composeProject.length > 0 &&
    typeof composeService === 'string' &&
    composeService.length > 0
  ) {
    return { project: composeProject, service: composeService };
  }
  return undefined;
}

/**
 * Build a stable per-container identity key that survives container recreates
 * but still discriminates between same-named siblings (e.g. two `pi-hole`
 * services in different compose projects, or a service vs container created
 * separately). Compose labels take priority because they survive recreates;
 * without them we fall back to the legacy `${agent}::${watcher}::${name}` key.
 */
export function deriveContainerIdentityKey(container: Container): string | undefined {
  if (
    typeof container.watcher !== 'string' ||
    container.watcher.length === 0 ||
    typeof container.name !== 'string' ||
    container.name.length === 0
  ) {
    return undefined;
  }
  const agent = typeof container.agent === 'string' ? container.agent : '';
  const composeProjectService = getComposeProjectService(container);
  if (composeProjectService) {
    return `${agent}::${container.watcher}::compose:${composeProjectService.project}/${composeProjectService.service}`;
  }
  return `${agent}::${container.watcher}::${container.name}`;
}

const CONTAINER_ID_RETENTION_KEY_PREFIX = 'id::';

/**
 * Build the update-policy retention key for the mirror image of a recreate.
 *
 * `deriveContainerIdentityKey` above survives a recreate, which mints a new
 * Docker id while agent, watcher and name stay put. This one survives the
 * opposite move, where the Docker id stays put and the identity changes: a
 * container handed from the controller's local watcher to an agent that now
 * watches the same daemon, or a watcher renamed under it. The identity key
 * changes with the container, so it cannot match across that hand-off; the
 * Docker id can, because it is the same physical container on both sides.
 *
 * The two key spaces cannot collide. An identity key always carries two `::`
 * separators and a Docker id carries none, so no container's identity key can
 * ever read as another's id key.
 */
export function deriveContainerIdRetentionKey(container: Container): string | undefined {
  if (typeof container.id !== 'string' || container.id.length === 0) {
    return undefined;
  }
  return `${CONTAINER_ID_RETENTION_KEY_PREFIX}${container.id}`;
}

/**
 * Build the business id of the container.
 * @param container
 * @returns {string}
 */
export function fullName(container: Container) {
  return `${container.watcher}_${container.name}`;
}

export function isRollbackContainerName(name: unknown) {
  return typeof name === 'string' && OLD_ROLLBACK_CONTAINER_NAME_PATTERN.test(name);
}

export function isRollbackContainer(container: { name?: unknown }) {
  return isRollbackContainerName(container?.name);
}

// Strip a trailing "-old-<epoch-ms>" rollback rename suffix repeatedly, not
// just once — a container that was renamed, recreated, and failed again
// (nesting a second rollback rename on top of the first, e.g.
// "app-old-<ms1>-old-<ms2>") would otherwise resolve to "app-old-<ms1>",
// which still matches isRollbackContainerName and just trips the same guard
// again on the next attempt.
export function getCanonicalContainerName(name: string): string {
  let canonicalName = name;
  while (isRollbackContainerName(canonicalName)) {
    canonicalName = canonicalName.replace(OLD_ROLLBACK_CONTAINER_NAME_PATTERN, '');
  }
  return canonicalName;
}

// Production exports: hasRawUpdate is needed by store/container.ts to gate lifecycle timestamps
// on raw-update presence rather than the suppression-aware updateAvailable getter, and
// isUpdateSuppressed by separate-update-types.ts to decide availability for a selected candidate.
// The following exports are meant for testing only
export {
  addLinkProperty as testable_addLinkProperty,
  addUpdateKindProperty as testable_addUpdateKindProperty,
  getLink as testable_getLink,
  getRawDigestUpdate as testable_getRawDigestUpdate,
  getRawTagUpdate as testable_getRawTagUpdate,
  getRawUpdateAge as testable_getRawUpdateAge,
  getRawUpdateKind as testable_getRawUpdateKind,
  hasRawUpdate,
  hasRawUpdate as testable_hasRawUpdate,
  isUpdateSuppressed,
  isUpdateSuppressed as testable_isUpdateSuppressed,
  resultChangedFunction as testable_resultChangedFunction,
};
