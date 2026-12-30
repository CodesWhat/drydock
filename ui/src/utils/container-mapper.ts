/**
 * Maps API container objects to the UI Container type used by templates.
 *
 * API shape (from /api/containers):
 *   id, name, displayName, status, watcher, agent,
 *   image: { registry: { name, url }, name, tag: { value }, ... },
 *   result?: { tag, digest, noUpdateReason, ... }, error?: { message },
 *   updateAvailable, updateKind: { kind, semverDiff, ... },
 *   security?: { scan?: { status, blockingCount, summary, ... } },
 *   labels?: Record<string, string>
 *
 * UI shape (what templates expect):
 *   id, name, image, currentTag, newTag, status, registry, updateKind, registryError,
 *   bouncer, server, details: { ports, volumes, env, labels }
 */

import { getEffectiveDisplayIcon } from '../services/image-icon';
import type { ApiContainerUpdateOperation } from '../types/api';
import type {
  ActionPolicy,
  Container,
  ContainerLinks,
  ContainerReleaseNotes,
  ContainerSecurityDelta,
  ContainerSecuritySummary,
  LabelOwnedField,
  LabelOwnedSource,
  UpdateBlocker,
  UpdateBlockerReason,
  UpdateEligibility,
  UpdateEligibilityUpdateMode,
} from '../types/container';
import type { TranslateFn } from '../types/i18n';
import { normalizeSeverityCount } from '../views/security/securityViewUtils';
import { buildContainerIdentityKey } from './container-action-key';
import { isHttpUrl } from './http-url';
import {
  maturityMinAgeDaysToMilliseconds,
  normalizeMaturityMode,
  resolveMaturityClock,
  resolveMaturityMinAgeDays,
} from './maturity-policy';
import { findBackendMaturityBlocked } from './update-eligibility';
import { formatUpdateAge } from './update-maturity';

interface ApiContainerImage {
  name?: unknown;
  variant?: unknown;
  created?: unknown;
  softwareVersion?: unknown;
  registry?: {
    name?: unknown;
    url?: unknown;
  } | null;
  tag?: {
    value?: unknown;
    semver?: unknown;
    tagPrecision?: unknown;
  } | null;
  digest?: {
    watch?: unknown;
  } | null;
}

interface ApiContainerReleaseNotes {
  title?: unknown;
  body?: unknown;
  url?: unknown;
  publishedAt?: unknown;
  provider?: unknown;
}

interface ApiContainerUpdateInsight {
  tag?: unknown;
  kind?: unknown;
}

interface ApiContainerUpdateCandidate {
  tag?: unknown;
  digest?: unknown;
}

interface ApiContainerResult {
  tag?: unknown;
  suggestedTag?: unknown;
  digest?: unknown;
  link?: unknown;
  noUpdateReason?: unknown;
  publishedAt?: unknown;
  publishedAtTrusted?: unknown;
  releaseNotes?: ApiContainerReleaseNotes | null;
  updateInsight?: ApiContainerUpdateInsight | null;
  updateCandidates?: Record<string, ApiContainerUpdateCandidate | null | undefined> | null;
}

interface ApiContainerUpdateKind {
  kind?: unknown;
  semverDiff?: unknown;
  remoteValue?: unknown;
  localValue?: unknown;
  /** Set for locally built images whose base image has an update: rebuild, don't pull. */
  baseImage?: unknown;
}

interface ApiContainerUpdatePolicy {
  snoozeUntil?: unknown;
  skipTags?: unknown;
  skipDigests?: unknown;
  maturityMode?: unknown;
  maturityMinAgeDays?: unknown;
}

interface ApiContainerDetails {
  ports?: unknown;
  volumes?: unknown;
  env?: unknown;
  startedAt?: unknown;
  networks?: unknown;
  gpuVendors?: unknown;
  networkParent?: unknown;
}

interface ApiContainerSecuritySummary {
  unknown?: unknown;
  low?: unknown;
  medium?: unknown;
  high?: unknown;
  critical?: unknown;
}

interface ApiContainerSecurityScan {
  status?: unknown;
  summary?: ApiContainerSecuritySummary | null;
  error?: unknown;
  lastFailure?: { failedAt?: unknown } | null;
}

interface ApiContainerUpdateBlocker {
  reason?: unknown;
  severity?: unknown;
  message?: unknown;
  actionable?: unknown;
  actionHint?: unknown;
  liftableAt?: unknown;
  details?: unknown;
}

interface ApiContainerUpdateEligibility {
  eligible?: unknown;
  blockers?: unknown;
  evaluatedAt?: unknown;
  updateMode?: unknown;
  actionPolicy?: unknown;
}

type SecurityScanType = 'scan' | 'updateScan';

/**
 * Domain term used by UI templates.
 *
 * "bouncer" is the security gate verdict for a container image:
 * - `safe`: no high/critical vulnerabilities were found.
 * - `unsafe`: one or more high/critical vulnerabilities were found.
 * - `blocked`: update or deployment is blocked by policy.
 */
type BouncerStatus = 'safe' | 'unsafe' | 'blocked';

export interface ApiContainerInput {
  id?: unknown;
  name?: unknown;
  displayName?: unknown;
  status?: unknown;
  watcher?: unknown;
  agent?: unknown;
  portLabel?: unknown;
  links?: unknown;
  image?: ApiContainerImage | null;
  result?: ApiContainerResult | null;
  updateAvailable?: unknown;
  updateKind?: ApiContainerUpdateKind | null;
  /** Transient server-side flag, present as `scanning` only while a scan runs. */
  securityScanState?: unknown;
  security?: {
    scan?: ApiContainerSecurityScan | null;
    updateScan?: ApiContainerSecurityScan | null;
  } | null;
  labels?: Record<string, unknown> | null;
  displayIcon?: unknown;
  updateDetectedAt?: unknown;
  firstSeenAt?: unknown;
  updateOperation?: ApiContainerUpdateOperation | null;
  updatePolicy?: ApiContainerUpdatePolicy | null;
  updateEligibility?: ApiContainerUpdateEligibility | null;
  labelOwnedSources?: unknown;
  details?: ApiContainerDetails | null;
  tagFamily?: unknown;
  includeTags?: unknown;
  excludeTags?: unknown;
  transformTags?: unknown;
  triggerInclude?: unknown;
  triggerExclude?: unknown;
  tagPinned?: unknown;
  tagPinGated?: unknown;
  sourceRepo?: unknown;
  currentReleaseNotes?: ApiContainerReleaseNotes | null;
  error?: { message?: unknown } | null;
  ports?: unknown;
  volumes?: unknown;
  env?: unknown;
  startedAt?: unknown;
  networks?: unknown;
  gpuVendors?: unknown;
  networkParent?: unknown;
  health?: unknown;
  dependencyCount?: unknown;
  dependentCount?: unknown;
}

const DOCKERHUB_REGISTRY_HOSTS = new Set(['docker.io', 'registry-1.docker.io', 'index.docker.io']);
const GHCR_REGISTRY_HOSTS = new Set(['ghcr.io']);

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** Accepts 0 — dependency/dependent counts are legitimately zero. */
function asNonNegativeInteger(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  // The \d+ match above already guarantees a non-negative parse.
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

const LABEL_OWNED_FIELDS: readonly LabelOwnedField[] = [
  'displayName',
  'displayIcon',
  'dependsOn',
  'dependsOnAction',
  'notificationTriggerInclude',
  'notificationTriggerExclude',
  'actionTriggerInclude',
  'actionTriggerExclude',
  'actionTriggerAuto',
];
const LABEL_OWNED_SOURCES: readonly string[] = [
  'override',
  'label',
  'compose',
  'watcher',
  'default',
  'unset',
];

/** Keep only the known label-owned fields whose source is a value the server can send. */
function deriveLabelOwnedSources(
  value: unknown,
): Partial<Record<LabelOwnedField, LabelOwnedSource>> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  return Object.fromEntries(
    LABEL_OWNED_FIELDS.flatMap((field) => {
      const source = raw[field];
      return typeof source === 'string' && LABEL_OWNED_SOURCES.includes(source)
        ? [[field, source as LabelOwnedSource]]
        : [];
    }),
  );
}

/** Derive a human-readable server/host name from watcher + agent fields. */
export function deriveServer(apiContainer: ApiContainerInput): string {
  const agent = asNonEmptyString(apiContainer.agent);
  if (agent) {
    return agent;
  }
  const watcher = asNonEmptyString(apiContainer.watcher);
  if (watcher && watcher !== 'local') {
    return watcher.charAt(0).toUpperCase() + watcher.slice(1);
  }
  return 'Local';
}

/** Map the API registry name to the UI registry category. */
function deriveRegistry(apiContainer: ApiContainerInput): 'dockerhub' | 'ghcr' | 'custom' {
  const registryName = deriveRegistryName(apiContainer) ?? '';
  const registryUrl = deriveRegistryUrl(apiContainer) ?? '';
  const registryHost = deriveRegistryHost(registryUrl);

  if (registryName === 'hub' || isKnownRegistryHost(registryHost, DOCKERHUB_REGISTRY_HOSTS)) {
    return 'dockerhub';
  }
  if (registryName === 'ghcr' || isKnownRegistryHost(registryHost, GHCR_REGISTRY_HOSTS)) {
    return 'ghcr';
  }
  return 'custom';
}

function deriveRegistryName(apiContainer: ApiContainerInput): string | undefined {
  return asNonEmptyString(apiContainer.image?.registry?.name);
}

function deriveRegistryUrl(apiContainer: ApiContainerInput): string | undefined {
  return asNonEmptyString(apiContainer.image?.registry?.url);
}

function deriveRegistryHost(registryUrl: string): string | undefined {
  if (!registryUrl) {
    return undefined;
  }

  const normalizedUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(registryUrl)
    ? registryUrl
    : `https://${registryUrl}`;

  try {
    return new URL(normalizedUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function isKnownRegistryHost(host: string | undefined, knownHosts: ReadonlySet<string>): boolean {
  return host !== undefined && knownHosts.has(host);
}

function getSecurityScan(
  apiContainer: ApiContainerInput,
  scanType: SecurityScanType,
): ApiContainerSecurityScan | undefined {
  return apiContainer.security?.[scanType] ?? undefined;
}

function deriveBouncerFromScan(scan: ApiContainerSecurityScan | undefined): BouncerStatus {
  if (!scan) return 'safe';
  if (scan.status === 'blocked') return 'blocked';
  const summary = scan.summary;
  if (
    summary &&
    (normalizeSeverityCount(summary.critical) > 0 || normalizeSeverityCount(summary.high) > 0)
  ) {
    return 'unsafe';
  }
  return 'safe';
}

function deriveSecurityScanStateFromScan(
  scan: ApiContainerSecurityScan | undefined,
): 'scanned' | 'not-scanned' {
  if (!scan || scan.status === 'not-scanned' || scan.status === 'error') return 'not-scanned';
  return 'scanned';
}

function normalizeSecuritySummary(
  summary: ApiContainerSecuritySummary | null | undefined,
): ContainerSecuritySummary | undefined {
  if (!summary || typeof summary !== 'object') {
    return undefined;
  }
  return {
    unknown: normalizeSeverityCount(summary.unknown),
    low: normalizeSeverityCount(summary.low),
    medium: normalizeSeverityCount(summary.medium),
    high: normalizeSeverityCount(summary.high),
    critical: normalizeSeverityCount(summary.critical),
  };
}

function deriveSecuritySummaryFromScan(
  scan: ApiContainerSecurityScan | undefined,
): ContainerSecuritySummary | undefined {
  // A failed scan carries a zero summary, which would read as a clean image.
  if (scan?.status === 'error') return undefined;
  return normalizeSecuritySummary(scan?.summary);
}

/** Derive `bouncer` (security gate verdict) from current-image OR update-image scan data.
 * If either scan shows blocked, the container is blocked. The update scan takes
 * precedence since it reflects the SecurityGate verdict during the last update attempt. */
function deriveBouncer(apiContainer: ApiContainerInput): BouncerStatus {
  const updateScan = getSecurityScan(apiContainer, 'updateScan');
  if (updateScan?.status === 'blocked') return 'blocked';
  return deriveBouncerFromScan(getSecurityScan(apiContainer, 'scan'));
}

/** Derive whether a container has a persisted security scan result. */
function deriveSecurityScanState(
  apiContainer: ApiContainerInput,
): 'scanned' | 'not-scanned' | 'scanning' {
  if (apiContainer.securityScanState === 'scanning') return 'scanning';
  return deriveSecurityScanStateFromScan(getSecurityScan(apiContainer, 'scan'));
}

function deriveSecuritySummary(
  apiContainer: ApiContainerInput,
): ContainerSecuritySummary | undefined {
  return deriveSecuritySummaryFromScan(getSecurityScan(apiContainer, 'scan'));
}

/** When a later scan failed and the earlier result was kept. */
function deriveSecurityScanLastFailureAt(apiContainer: ApiContainerInput): string | undefined {
  return asNonEmptyString(getSecurityScan(apiContainer, 'scan')?.lastFailure?.failedAt);
}

/** Derive `updateBouncer` (security gate verdict) from candidate-update scan data. */
function deriveUpdateBouncer(apiContainer: ApiContainerInput): BouncerStatus | undefined {
  const updateScan = getSecurityScan(apiContainer, 'updateScan');
  if (!updateScan) return undefined;
  return deriveBouncerFromScan(updateScan);
}

/** Derive whether a container has a persisted update security scan result. */
function deriveUpdateSecurityScanState(
  apiContainer: ApiContainerInput,
): 'scanned' | 'not-scanned' | undefined {
  const updateScan = getSecurityScan(apiContainer, 'updateScan');
  if (!updateScan) return undefined;
  return deriveSecurityScanStateFromScan(updateScan);
}

function deriveUpdateSecuritySummary(
  apiContainer: ApiContainerInput,
): ContainerSecuritySummary | undefined {
  return deriveSecuritySummaryFromScan(getSecurityScan(apiContainer, 'updateScan'));
}

/** Compute the delta between current and update security summaries. */
export function computeSecurityDelta(
  current: ContainerSecuritySummary | undefined,
  update: ContainerSecuritySummary | undefined,
): ContainerSecurityDelta | undefined {
  if (!current || !update) return undefined;
  const severities = ['unknown', 'low', 'medium', 'high', 'critical'] as const;
  let fixed = 0;
  let newVulns = 0;
  let unchanged = 0;
  for (const sev of severities) {
    const diff = current[sev] - update[sev];
    if (diff > 0) fixed += diff;
    else if (diff < 0) newVulns += -diff;
    else unchanged += current[sev];
  }
  return {
    fixed,
    new: newVulns,
    unchanged,
    fixedCritical: Math.max(0, current.critical - update.critical),
    fixedHigh: Math.max(0, current.high - update.high),
    newCritical: Math.max(0, update.critical - current.critical),
    newHigh: Math.max(0, update.high - current.high),
  };
}

/** Derive the simplified updateKind string from the API updateKind object. */
function deriveUpdateKind(
  apiContainer: ApiContainerInput,
  updatePolicyState?: Container['updatePolicyState'],
): 'major' | 'minor' | 'patch' | 'digest' | null {
  if (!apiContainer.updateAvailable && updatePolicyState !== 'maturity-blocked') return null;
  const uk = apiContainer.updateKind;
  if (!uk) return null;
  if (uk.kind === 'digest') return 'digest';
  if (uk.semverDiff === 'major') return 'major';
  if (uk.semverDiff === 'minor') return 'minor';
  if (uk.semverDiff === 'patch') return 'patch';
  if (uk.semverDiff === 'prerelease') return 'patch';
  // Unknown tag change -- treat as patch
  if (uk.kind === 'tag') return 'patch';
  return null;
}

/** Derive the new tag (remote version) when an update is available. */
function deriveNewTag(
  apiContainer: ApiContainerInput,
  updatePolicyState?: Container['updatePolicyState'],
): string | null {
  if (!apiContainer.updateAvailable && updatePolicyState !== 'maturity-blocked') return null;
  return asNonEmptyString(apiContainer.result?.tag) ?? null;
}

/**
 * For digest updates, derive the remote digest from updateKind.remoteValue.
 * Returns null when no update is available or the kind is not 'digest'.
 */
function deriveNewDigest(
  apiContainer: ApiContainerInput,
  updatePolicyState?: Container['updatePolicyState'],
): string | null {
  if (!apiContainer.updateAvailable && updatePolicyState !== 'maturity-blocked') return null;
  const uk = apiContainer.updateKind;
  if (!uk || uk.kind !== 'digest') return null;
  return asNonEmptyString(uk.remoteValue) ?? null;
}

/**
 * For digest updates, derive the local digest from updateKind.localValue.
 * Independent of updateAvailable so detail panels can always show the local digest.
 */
function deriveCurrentDigest(apiContainer: ApiContainerInput): string | undefined {
  const uk = apiContainer.updateKind;
  if (!uk || uk.kind !== 'digest') return undefined;
  return asNonEmptyString(uk.localValue) ?? undefined;
}

/**
 * True when `image.tag.value` is a literal `sha256:…` reference — meaning the
 * container is digest-pinned (`docker run image@sha256:abc`) and has no
 * meaningful tag to display. False for floating-tag containers (`:latest`,
 * `v8.13.2`, etc.) even when digest watch is enabled, since those still have
 * a human-readable tag the user expects to see.
 */
function deriveIsDigestPinned(apiContainer: ApiContainerInput): boolean {
  const tag = asNonEmptyString(apiContainer.image?.tag?.value);
  return tag !== undefined && tag.startsWith('sha256:');
}

/** Derive the release/changelog URL for the update when present. */
function deriveReleaseLink(apiContainer: ApiContainerInput): string | undefined {
  const trimmed = asNonEmptyString(apiContainer.result?.link);
  if (!trimmed) return undefined;
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  return trimmed;
}

const CONTAINER_LINK_KEYS = ['doc', 'changelog', 'upstream'] as const;

/**
 * The doc, changelog and upstream links from the `dd.link.*` labels. The server
 * only sends http(s) urls; each one is checked again here before it can reach an href.
 */
function deriveContainerLinks(apiContainer: ApiContainerInput): ContainerLinks | undefined {
  const source = apiContainer.links;
  if (!source || typeof source !== 'object') return undefined;
  const links: ContainerLinks = {};
  for (const key of CONTAINER_LINK_KEYS) {
    const value = asNonEmptyString((source as Record<string, unknown>)[key]);
    if (isHttpUrl(value)) {
      links[key] = value;
    }
  }
  return Object.keys(links).length > 0 ? links : undefined;
}

function deriveImageCreated(apiContainer: ApiContainerInput): string | undefined {
  const value = asNonEmptyString(apiContainer.image?.created);
  if (!value) return undefined;
  const parsedAt = Date.parse(value);
  if (Number.isNaN(parsedAt)) return undefined;
  return new Date(parsedAt).toISOString();
}

function deriveUpdateDetectedAt(apiContainer: ApiContainerInput): string | undefined {
  const value = asNonEmptyString(apiContainer.updateDetectedAt);
  if (!value) return undefined;
  const parsedAt = Date.parse(value);
  if (Number.isNaN(parsedAt)) return undefined;
  return new Date(parsedAt).toISOString();
}

function deriveFirstSeenAt(apiContainer: ApiContainerInput): string | undefined {
  const value = asNonEmptyString(apiContainer.firstSeenAt);
  if (!value) return undefined;
  const parsedAt = Date.parse(value);
  if (Number.isNaN(parsedAt)) return undefined;
  return new Date(parsedAt).toISOString();
}

function hasPolicyRelevantUpdateKind(
  updateKind: ApiContainerUpdateKind | null | undefined,
): boolean {
  return updateKind?.kind === 'tag' || updateKind?.kind === 'digest';
}

function isFutureSnoozeUntil(updatePolicy: ApiContainerUpdatePolicy, nowMs: number): boolean {
  const snoozeUntil = asNonEmptyString(updatePolicy.snoozeUntil);
  if (!snoozeUntil) {
    return false;
  }

  const parsedSnoozeUntil = Date.parse(snoozeUntil);
  return !Number.isNaN(parsedSnoozeUntil) && parsedSnoozeUntil > nowMs;
}

function isSkippedByTagPolicy(
  updateKind: ApiContainerUpdateKind,
  updatePolicy: ApiContainerUpdatePolicy,
  remoteValue: string | undefined,
): boolean {
  return (
    updateKind.kind === 'tag' &&
    remoteValue !== undefined &&
    Array.isArray(updatePolicy.skipTags) &&
    updatePolicy.skipTags.includes(remoteValue)
  );
}

function isSkippedByDigestPolicy(
  updateKind: ApiContainerUpdateKind,
  updatePolicy: ApiContainerUpdatePolicy,
  remoteValue: string | undefined,
): boolean {
  return (
    updateKind.kind === 'digest' &&
    remoteValue !== undefined &&
    Array.isArray(updatePolicy.skipDigests) &&
    updatePolicy.skipDigests.includes(remoteValue)
  );
}

/**
 * Resolve the trust-aware maturity clock for an API container payload, via
 * the ported `resolveMaturityClock` mirror. Shared by `isMaturityBlocked`'s
 * fallback branch (no backend eligibility payload to read the resolved clock
 * off of) and the tooltip's age computation in `mapApiContainer` — both used
 * to hand-roll their own independent, updateDetectedAt-only heuristic that
 * ignored a trusted result.publishedAt (#556).
 */
function resolveContainerMaturityClock(apiContainer: ApiContainerInput) {
  return resolveMaturityClock({
    updateDetectedAt: deriveUpdateDetectedAt(apiContainer),
    firstSeenAt: deriveFirstSeenAt(apiContainer),
    result: {
      publishedAt: asNonEmptyString(apiContainer.result?.publishedAt),
      publishedAtTrusted: apiContainer.result?.publishedAtTrusted === true,
    },
  });
}

function isMaturityBlocked(
  apiContainer: ApiContainerInput,
  updatePolicy: ApiContainerUpdatePolicy,
): boolean {
  if (normalizeMaturityMode(updatePolicy.maturityMode) !== 'mature') {
    return false;
  }

  const backendVerdict = findBackendMaturityBlocked(apiContainer);
  if (backendVerdict !== undefined) {
    return backendVerdict;
  }

  const minAgeDays = resolveMaturityMinAgeDays(updatePolicy.maturityMinAgeDays);
  const { startMs } = resolveContainerMaturityClock(apiContainer);
  const minAgeMs = maturityMinAgeDaysToMilliseconds(minAgeDays);
  return startMs === undefined || Date.now() - startMs < minAgeMs;
}

function deriveUpdatePolicyState(apiContainer: ApiContainerInput): Container['updatePolicyState'] {
  const updateKind = apiContainer.updateKind;
  if (apiContainer.updateAvailable || !updateKind || !hasPolicyRelevantUpdateKind(updateKind)) {
    return undefined;
  }

  const updatePolicy = apiContainer.updatePolicy;
  if (!updatePolicy || typeof updatePolicy !== 'object') {
    return undefined;
  }

  if (isFutureSnoozeUntil(updatePolicy, Date.now())) {
    return 'snoozed';
  }

  const remoteValue = asNonEmptyString(updateKind.remoteValue);

  if (isSkippedByTagPolicy(updateKind, updatePolicy, remoteValue)) {
    return 'skipped';
  }

  if (isSkippedByDigestPolicy(updateKind, updatePolicy, remoteValue)) {
    return 'skipped';
  }

  if (isMaturityBlocked(apiContainer, updatePolicy)) {
    return 'maturity-blocked';
  }

  return undefined;
}

function deriveSuppressedUpdateTag(
  apiContainer: ApiContainerInput,
  updatePolicyState: Container['updatePolicyState'],
): string | undefined {
  if (!updatePolicyState) {
    return undefined;
  }

  const updateKind = apiContainer.updateKind;
  if (updateKind?.kind === 'digest') {
    const remoteDigest = asNonEmptyString(updateKind.remoteValue);
    if (remoteDigest) {
      return remoteDigest;
    }
    const resultDigest = asNonEmptyString(apiContainer.result?.digest);
    if (resultDigest) {
      return resultDigest;
    }
    return undefined;
  }

  const remoteTag = asNonEmptyString(updateKind?.remoteValue);
  if (remoteTag) {
    return remoteTag;
  }
  const resultTag = asNonEmptyString(apiContainer.result?.tag);
  if (resultTag) {
    return resultTag;
  }

  return undefined;
}

/** Derive no-update explanation when backend intentionally filtered candidate updates. */
function deriveNoUpdateReason(apiContainer: ApiContainerInput): string | undefined {
  if (apiContainer.updateAvailable) return undefined;
  return asNonEmptyString(apiContainer.result?.noUpdateReason);
}

/** True when a locally built image's base image has an update, so it needs a rebuild. */
function deriveBaseImageUpdate(apiContainer: ApiContainerInput): true | undefined {
  return apiContainer.updateKind?.baseImage === true ? true : undefined;
}

const VALID_UPDATE_INSIGHT_KINDS = new Set(['major', 'minor', 'patch']);

/**
 * Derive the pin-gate informational insight (#498): the best newer same-family
 * tag for a pinned container, surfaced as pure information. Additive only —
 * unrelated to updateAvailable/updateKind, which drive the actionable state.
 */
function deriveUpdateInsight(
  apiContainer: ApiContainerInput,
): Container['updateInsight'] | undefined {
  const insight = apiContainer.result?.updateInsight;
  if (!insight || typeof insight !== 'object') return undefined;
  const tag = asNonEmptyString(insight.tag);
  const kind = typeof insight.kind === 'string' ? insight.kind : undefined;
  if (!tag || !kind || !VALID_UPDATE_INSIGHT_KINDS.has(kind)) return undefined;
  return { tag, kind: kind as 'major' | 'minor' | 'patch' };
}

const UPDATE_CANDIDATE_KINDS = ['patch', 'minor', 'major'] as const;

/**
 * Derive the best candidate per update type (patch, minor, major) in that order.
 * Entries without a usable tag are dropped; undefined when none remain.
 */
function deriveUpdateCandidates(
  apiContainer: ApiContainerInput,
): Container['updateCandidates'] | undefined {
  const candidates = apiContainer.result?.updateCandidates;
  if (!candidates || typeof candidates !== 'object') return undefined;
  const derived: NonNullable<Container['updateCandidates']> = [];
  for (const kind of UPDATE_CANDIDATE_KINDS) {
    const tag = asNonEmptyString(candidates[kind]?.tag);
    if (tag) derived.push({ kind, tag });
  }
  return derived.length > 0 ? derived : undefined;
}

/** Derive a user-facing registry error message from API error payloads. */
function deriveRegistryError(apiContainer: ApiContainerInput): string | undefined {
  return asNonEmptyString(apiContainer.error?.message);
}

/** Classify the registry error into a kind for color-coded UI affordances. */
function deriveRegistryErrorKind(
  apiContainer: ApiContainerInput,
): 'rate-limited' | 'auth' | 'not-found' | 'transient' | 'unknown' | undefined {
  const msg = asNonEmptyString(apiContainer.error?.message);
  if (!msg) return undefined;
  if (/429|too\s+many\s+requests|rate[- ]?limit/i.test(msg)) return 'rate-limited';
  if (/401|403|unauthor|forbidden/i.test(msg)) return 'auth';
  if (/404|not[- ]?found/i.test(msg)) return 'not-found';
  if (/timeout|econnreset|econnrefused|enotfound|eai_again|network|socket hang up/i.test(msg))
    return 'transient';
  return 'unknown';
}

/** Extract labels from the API labels object into an array of "key=value" strings. */
function deriveLabels(apiContainer: ApiContainerInput): string[] {
  const labels = apiContainer.labels;
  if (!labels || typeof labels !== 'object') return [];
  return Object.entries(labels).map(([k, v]) => {
    if (v == null) {
      return k;
    }
    switch (v) {
      case '':
      case false:
      case 0:
        return k;
      default:
        return `${k}=${String(v)}`;
    }
  });
}

function normalizeStringArray(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function normalizeEnv(values: unknown): { key: string; value: string; sensitive?: boolean }[] {
  if (!Array.isArray(values)) return [];
  return values
    .filter(
      (value): value is { key: unknown; value: unknown; sensitive?: unknown } =>
        !!value && typeof value === 'object',
    )
    .map((value) => {
      const key = typeof value.key === 'string' ? value.key.trim() : '';
      const envValue = typeof value.value === 'string' ? value.value : `${value.value ?? ''}`;
      return {
        key,
        value: envValue,
        ...(typeof value.sensitive === 'boolean' ? { sensitive: value.sensitive } : {}),
      };
    })
    .filter((value) => value.key.length > 0);
}

function normalizeStartedAt(value: unknown): string | undefined {
  const str = asNonEmptyString(value);
  if (!str) return undefined;
  const parsed = Date.parse(str);
  if (Number.isNaN(parsed)) return undefined;
  return str;
}

function deriveHealth(value: unknown): Container['health'] {
  return value === 'starting' || value === 'healthy' || value === 'unhealthy' ? value : undefined;
}

function deriveRuntimeDetails(
  apiContainer: ApiContainerInput,
): Omit<Container['details'], 'labels'> {
  const detailsSource =
    apiContainer.details && typeof apiContainer.details === 'object'
      ? apiContainer.details
      : apiContainer;
  return {
    ports: normalizeStringArray(detailsSource.ports),
    volumes: normalizeStringArray(detailsSource.volumes),
    env: normalizeEnv(detailsSource.env),
    startedAt: normalizeStartedAt(detailsSource.startedAt),
    networks: Array.isArray(detailsSource.networks)
      ? normalizeStringArray(detailsSource.networks)
      : undefined,
    gpuVendors: [...new Set(normalizeStringArray(detailsSource.gpuVendors))],
    networkParent: asNonEmptyString(detailsSource.networkParent),
  };
}

export function normalizeReleaseNotes(
  rn: ApiContainerReleaseNotes | null | undefined,
): ContainerReleaseNotes | null {
  if (!rn || typeof rn !== 'object') return null;
  const title = asNonEmptyString(rn.title);
  const body = asNonEmptyString(rn.body);
  const url = asNonEmptyString(rn.url);
  const publishedAt = asNonEmptyString(rn.publishedAt);
  const provider = asNonEmptyString(rn.provider);
  const hasContent = title && body && url && isHttpUrl(url);
  const hasMetadata = publishedAt && provider;
  if (!hasContent || !hasMetadata) return null;
  return { title, body, url, publishedAt, provider };
}

/** Derive inline release notes summary for the new (update target) tag. */
function deriveReleaseNotes(apiContainer: ApiContainerInput): ContainerReleaseNotes | null {
  return normalizeReleaseNotes(apiContainer.result?.releaseNotes);
}

/** Derive inline release notes summary for the currently running tag. */
function deriveCurrentReleaseNotes(apiContainer: ApiContainerInput): ContainerReleaseNotes | null {
  return normalizeReleaseNotes(apiContainer.currentReleaseNotes);
}

const VALID_UPDATE_BLOCKER_REASONS: ReadonlySet<UpdateBlockerReason> = new Set([
  'no-update-available',
  'rollback-container',
  'active-operation',
  'security-scan-blocked',
  'last-update-rolled-back',
  'snoozed',
  'skip-tag',
  'skip-digest',
  'maturity-not-reached',
  'maturity-releases-not-reached',
  'threshold-not-reached',
  'trigger-excluded',
  'trigger-not-included',
  'agent-mismatch',
  'no-update-trigger-configured',
  'maintenance-window-closed',
  'update-available-rule-disabled',
  'group-notify-only',
]);

function isUpdateBlockerReason(value: unknown): value is UpdateBlockerReason {
  return (
    typeof value === 'string' && VALID_UPDATE_BLOCKER_REASONS.has(value as UpdateBlockerReason)
  );
}

function deriveUpdateBlocker(blocker: unknown): UpdateBlocker | null {
  if (!blocker || typeof blocker !== 'object') return null;
  const b = blocker as ApiContainerUpdateBlocker;
  if (!isUpdateBlockerReason(b.reason)) return null;
  const message = asNonEmptyString(b.message);
  if (!message) return null;
  const actionable = typeof b.actionable === 'boolean' ? b.actionable : false;
  const result: UpdateBlocker = { reason: b.reason, message, actionable };
  if (b.severity === 'hard' || b.severity === 'soft') result.severity = b.severity;
  const actionHint = asNonEmptyString(b.actionHint);
  if (actionHint) result.actionHint = actionHint;
  const liftableAt = asNonEmptyString(b.liftableAt);
  if (liftableAt) result.liftableAt = liftableAt;
  if (b.details && typeof b.details === 'object') {
    result.details = b.details as Record<string, unknown>;
  }
  return result;
}

const UPDATE_MODE_VALUES: ReadonlySet<unknown> = new Set(['notify', 'manual', 'auto']);

function deriveEligibilityUpdateMode(value: unknown): UpdateEligibilityUpdateMode | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as { value?: unknown; source?: unknown; group?: unknown };
  if (!UPDATE_MODE_VALUES.has(raw.value)) return undefined;
  if (raw.source !== 'global' && raw.source !== 'group') return undefined;
  const result: UpdateEligibilityUpdateMode = {
    value: raw.value as UpdateEligibilityUpdateMode['value'],
    source: raw.source,
  };
  if (raw.group !== undefined) {
    if (typeof raw.group !== 'string') return undefined;
    result.group = raw.group;
  }
  return result;
}

const ACTION_POLICY_STATES: ReadonlySet<unknown> = new Set(['blocked', 'manual', 'auto']);
const ACTION_POLICY_REASONS: ReadonlySet<unknown> = new Set(['excluded', 'not-included']);

function deriveActionPolicy(value: unknown): ActionPolicy | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as { state?: unknown; triggerId?: unknown; reason?: unknown };
  if (!ACTION_POLICY_STATES.has(raw.state)) return undefined;
  const result: ActionPolicy = { state: raw.state as ActionPolicy['state'] };
  if (typeof raw.triggerId === 'string') result.triggerId = raw.triggerId;
  if (ACTION_POLICY_REASONS.has(raw.reason)) result.reason = raw.reason as ActionPolicy['reason'];
  return result;
}

function deriveUpdateEligibility(apiContainer: ApiContainerInput): UpdateEligibility | undefined {
  const eligibility = apiContainer.updateEligibility;
  if (!eligibility || typeof eligibility !== 'object') return undefined;
  if (typeof eligibility.eligible !== 'boolean') return undefined;
  const evaluatedAt = asNonEmptyString(eligibility.evaluatedAt);
  if (!evaluatedAt) return undefined;
  const rawBlockers = Array.isArray(eligibility.blockers) ? eligibility.blockers : [];
  const blockers = rawBlockers
    .map(deriveUpdateBlocker)
    .filter((b): b is UpdateBlocker => b !== null);
  const updateMode = deriveEligibilityUpdateMode(eligibility.updateMode);
  const actionPolicy = deriveActionPolicy(eligibility.actionPolicy);
  return {
    eligible: eligibility.eligible,
    blockers,
    evaluatedAt,
    ...(actionPolicy ? { actionPolicy } : {}),
    ...(updateMode ? { updateMode } : {}),
  };
}

/** Map a single API container to the UI Container type. */
export function mapApiContainer(apiContainer: ApiContainerInput, t?: TranslateFn): Container {
  const runtimeDetails = deriveRuntimeDetails(apiContainer);
  const updatePolicyState = deriveUpdatePolicyState(apiContainer);
  const id = asNonEmptyString(apiContainer.id) ?? '';
  const name = asNonEmptyString(apiContainer.name) ?? id;
  const displayName = asNonEmptyString(apiContainer.displayName);
  const imageName = asNonEmptyString(apiContainer.image?.name) ?? '';
  const displayIcon = asNonEmptyString(apiContainer.displayIcon) ?? '';
  const currentTag = asNonEmptyString(apiContainer.image?.tag?.value) ?? 'latest';
  const currentSummary = deriveSecuritySummary(apiContainer);
  const updateSummary = deriveUpdateSecuritySummary(apiContainer);
  const detectedAt = deriveUpdateDetectedAt(apiContainer);
  const maturityClockStartMs = resolveContainerMaturityClock(apiContainer).startMs;
  const updateAgeMs =
    maturityClockStartMs === undefined ? undefined : Math.max(0, Date.now() - maturityClockStartMs);

  return {
    id,
    identityKey: buildContainerIdentityKey(apiContainer) || id || name,
    name: displayName ?? name,
    dockerName: name,
    image: imageName,
    icon: getEffectiveDisplayIcon(displayIcon, imageName),
    currentTag,
    newTag: deriveNewTag(apiContainer, updatePolicyState),
    tagFamily: asNonEmptyString(apiContainer.tagFamily),
    imageVariant: asNonEmptyString(apiContainer.image?.variant),
    imageDigestWatch: asOptionalBoolean(apiContainer.image?.digest?.watch),
    imageTagSemver: asOptionalBoolean(apiContainer.image?.tag?.semver),
    tagPrecision: apiContainer.image?.tag?.tagPrecision as 'specific' | 'floating' | undefined,
    tagPinned: asOptionalBoolean(apiContainer.tagPinned),
    tagPinGated: asOptionalBoolean(apiContainer.tagPinGated),
    suggestedTag: asNonEmptyString(apiContainer.result?.suggestedTag),
    sourceRepo: asNonEmptyString(apiContainer.sourceRepo),
    releaseNotes: deriveReleaseNotes(apiContainer),
    currentReleaseNotes: deriveCurrentReleaseNotes(apiContainer),
    releaseLink: deriveReleaseLink(apiContainer),
    links: deriveContainerLinks(apiContainer),
    updateDetectedAt: detectedAt,
    updateMaturityTooltip: formatUpdateAge(updateAgeMs, !!apiContainer.updateAvailable, t),
    updateEligibility: deriveUpdateEligibility(apiContainer),
    labelOwnedSources: deriveLabelOwnedSources(apiContainer.labelOwnedSources),
    updatePolicyState,
    suppressedUpdateTag: deriveSuppressedUpdateTag(apiContainer, updatePolicyState),
    status: apiContainer.status === 'running' ? 'running' : 'stopped',
    health: deriveHealth(apiContainer.health),
    registry: deriveRegistry(apiContainer),
    registryName: deriveRegistryName(apiContainer),
    registryUrl: deriveRegistryUrl(apiContainer),
    updateKind: deriveUpdateKind(apiContainer, updatePolicyState),
    registryError: deriveRegistryError(apiContainer),
    registryErrorKind: deriveRegistryErrorKind(apiContainer),
    noUpdateReason: deriveNoUpdateReason(apiContainer),
    baseImageUpdate: deriveBaseImageUpdate(apiContainer),
    updateInsight: deriveUpdateInsight(apiContainer),
    updateCandidates: deriveUpdateCandidates(apiContainer),
    bouncer: deriveBouncer(apiContainer),
    securityScanState: deriveSecurityScanState(apiContainer),
    securitySummary: currentSummary,
    securityScanLastFailureAt: deriveSecurityScanLastFailureAt(apiContainer),
    updateBouncer: deriveUpdateBouncer(apiContainer),
    updateSecurityScanState: deriveUpdateSecurityScanState(apiContainer),
    updateSecuritySummary: updateSummary,
    // A partly failed update scan undercounts, so it can't show that anything was fixed.
    securityDelta: getSecurityScan(apiContainer, 'updateScan')?.error
      ? undefined
      : computeSecurityDelta(currentSummary, updateSummary),
    softwareVersion: asNonEmptyString(apiContainer.image?.softwareVersion),
    imageCreated: deriveImageCreated(apiContainer),
    server: deriveServer(apiContainer),
    watcher: asNonEmptyString(apiContainer.watcher),
    agent: asNonEmptyString(apiContainer.agent),
    labels: { ...apiContainer.labels },
    portLabel: asNonEmptyString(apiContainer.portLabel),
    includeTags: asNonEmptyString(apiContainer.includeTags),
    excludeTags: asNonEmptyString(apiContainer.excludeTags),
    transformTags: asNonEmptyString(apiContainer.transformTags),
    triggerInclude: asNonEmptyString(apiContainer.triggerInclude),
    triggerExclude: asNonEmptyString(apiContainer.triggerExclude),
    currentDigest: deriveCurrentDigest(apiContainer),
    newDigest: deriveNewDigest(apiContainer, updatePolicyState),
    isDigestPinned: deriveIsDigestPinned(apiContainer),
    dependencyCount: asNonNegativeInteger(apiContainer.dependencyCount),
    dependentCount: asNonNegativeInteger(apiContainer.dependentCount),
    details: {
      ports: runtimeDetails.ports,
      volumes: runtimeDetails.volumes,
      env: runtimeDetails.env,
      labels: deriveLabels(apiContainer),
      startedAt: runtimeDetails.startedAt,
      networks: runtimeDetails.networks,
      gpuVendors: runtimeDetails.gpuVendors,
      networkParent: runtimeDetails.networkParent,
    },
  };
}

/** Map an array of API containers to UI containers. */
export function mapApiContainers(apiContainers: ApiContainerInput[], t?: TranslateFn): Container[] {
  return apiContainers.map((c) => mapApiContainer(c, t));
}
