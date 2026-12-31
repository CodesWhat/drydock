import {
  ddUpdatePolicyMaturityMinAgeDaysMajor,
  ddUpdatePolicyMaturityMinAgeDaysMinor,
  ddUpdatePolicyMaturityMinAgeDaysPatch,
} from '../watchers/providers/docker/label.js';
import type { Container, ContainerUpdateKind, ContainerUpdatePolicySource } from './container.js';

export const DEFAULT_MATURITY_MIN_AGE_DAYS = 7;
export const MATURITY_MIN_AGE_DAYS_MIN = 1;
export const MATURITY_MIN_AGE_DAYS_MAX = 365;
export const MATURITY_SKIP_RELEASES_MAX = 100;
export const MATURITY_RELEASE_FALLBACK_DAYS_MAX = 365;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MATURITY_MODE_ALL_VALUE: string = 'all';
const MATURITY_MODE_MATURE_VALUE: string = 'mature';

export type MaturityMode = 'all' | 'mature';

function parseOptionalCount(value: unknown, maximum: number): number | undefined {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= maximum ? parsed : undefined;
}

export function parseMaturitySkipReleases(value: unknown): number | undefined {
  return parseOptionalCount(value, MATURITY_SKIP_RELEASES_MAX);
}

export function parseMaturityReleaseFallbackDays(value: unknown): number | undefined {
  return parseOptionalCount(value, MATURITY_RELEASE_FALLBACK_DAYS_MAX);
}

export function normalizeMaturityMode(value: unknown): MaturityMode | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === MATURITY_MODE_ALL_VALUE || normalized === MATURITY_MODE_MATURE_VALUE) {
    return normalized as MaturityMode;
  }
  return undefined;
}

export function parseMaturityMinAgeDays(value: unknown): number | undefined {
  const parsed = Number(value);
  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < MATURITY_MIN_AGE_DAYS_MIN ||
    parsed > MATURITY_MIN_AGE_DAYS_MAX
  ) {
    return undefined;
  }
  return parsed;
}

export function resolveMaturityMinAgeDays(
  value: unknown,
  fallbackDays = DEFAULT_MATURITY_MIN_AGE_DAYS,
): number {
  const normalizedFallback = parseMaturityMinAgeDays(fallbackDays) ?? DEFAULT_MATURITY_MIN_AGE_DAYS;
  return parseMaturityMinAgeDays(value) ?? normalizedFallback;
}

export function getMaturityLabelAges(labels?: Container['labels']) {
  return {
    patch: parseMaturityMinAgeDays(labels?.[ddUpdatePolicyMaturityMinAgeDaysPatch]),
    minor: parseMaturityMinAgeDays(labels?.[ddUpdatePolicyMaturityMinAgeDaysMinor]),
    major: parseMaturityMinAgeDays(labels?.[ddUpdatePolicyMaturityMinAgeDaysMajor]),
  };
}

type MaturityAgeSubject = Partial<
  Pick<
    Container,
    | 'labels'
    | 'updateKind'
    | 'updatePolicy'
    | 'updatePolicySources'
    | 'updatePolicyDeclarative'
    | 'updatePolicyOverrides'
  >
>;

function hasMaturityAgeOverride(container: MaturityAgeSubject): boolean {
  const source = container.updatePolicySources?.maturityMinAgeDays;
  if (source !== undefined) {
    return source === 'override';
  }
  if (container.updatePolicyOverrides !== undefined) {
    return container.updatePolicyOverrides.maturityMinAgeDays !== undefined;
  }
  // A flat policy from before declarative layers is treated as an override by the store.
  return (
    container.updatePolicyDeclarative === undefined &&
    container.updatePolicy?.maturityMinAgeDays !== undefined
  );
}

function getVersionedTagAge(
  container: MaturityAgeSubject,
  candidateKind: ContainerUpdateKind | undefined,
): number | undefined {
  const ages = getMaturityLabelAges(container.labels);
  if (Object.values(ages).every((age) => age === undefined)) {
    return undefined;
  }
  const kind = candidateKind ?? container.updateKind;
  if (kind?.kind !== 'tag') {
    return undefined;
  }
  switch (kind.semverDiff) {
    case 'patch':
    case 'minor':
    case 'major':
      return ages[kind.semverDiff];
    default:
      return undefined;
  }
}

export function resolveCandidateMaturityAge(
  container: MaturityAgeSubject,
  options: { fallbackDays?: number; candidateKind?: ContainerUpdateKind } = {},
): { minAgeDays: number; source: ContainerUpdatePolicySource | undefined } {
  const { updatePolicy, updatePolicySources } = container;
  const versionedDays = hasMaturityAgeOverride(container)
    ? undefined
    : getVersionedTagAge(container, options.candidateKind);
  if (versionedDays !== undefined) {
    return { minAgeDays: versionedDays, source: 'label' };
  }
  return {
    minAgeDays: resolveMaturityMinAgeDays(updatePolicy?.maturityMinAgeDays, options.fallbackDays),
    source: updatePolicySources?.maturityMinAgeDays ?? updatePolicySources?.maturityMode,
  };
}

export function daysToMs(days: number): number {
  return days * MS_PER_DAY;
}

export function maturityMinAgeDaysToMilliseconds(days: number): number {
  return daysToMs(days);
}

type MaturityClockSource = 'publishedAt' | 'detectedAt';

interface MaturityPolicyContainer extends MaturityAgeSubject {
  updateDetectedAt?: string;
  firstSeenAt?: string;
  result?: {
    publishedAt?: string;
    publishedAtTrusted?: boolean;
    releaseMaturity?: { earlierReleases: number };
    channelMaturity?: { successors: number };
  };
}

export function shouldCollectReleaseMaturity(container: MaturityPolicyContainer): boolean {
  return (
    container.updatePolicy?.maturityMode === 'mature' &&
    (parseMaturitySkipReleases(container.updatePolicy.maturitySkipReleases) ?? 0) > 0
  );
}

export interface MaturityClock {
  startMs: number | undefined;
  source: MaturityClockSource | undefined;
}

/**
 * Resolve the single clock the maturity policy measures against, and which
 * clock it picked. Trusted registry `publishedAt` wins unless detection
 * happened even earlier (mirrors the historical `Math.min` tie-break exactly
 * — see getMaturityStartMs()). The UI previously re-derived "is this
 * maturity-blocked?" independently in container-mapper.ts and
 * useContainerPolicy.ts using only updateDetectedAt, drifting from this
 * server-side truth; both now consume the resolved clock via
 * updateEligibility blocker details instead (#display-honesty item 4).
 *
 * `firstSeenAt` is a fallback for `updateDetectedAt`, not a second source:
 * store/container.ts stamps both from the same getUpdateLifecycleTimestamp()
 * helper at the same call sites, so in steady state they carry the same
 * value. The fallback only matters for legacy/partial records where one of
 * the two fields is populated and the other isn't (#556).
 */
export function resolveMaturityClock(
  container: {
    updateDetectedAt?: string;
    firstSeenAt?: string;
    result?: { publishedAt?: string; publishedAtTrusted?: boolean };
  },
  nowMs: number = Date.now(),
): MaturityClock {
  // Stryker disable StringLiteral: any non-date placeholder parses to NaN exactly like `''`.
  const detectedMs = Date.parse(container.updateDetectedAt || '');
  const firstSeenMs = Date.parse(container.firstSeenAt || '');
  // Stryker restore StringLiteral
  const detectedFinite = Number.isFinite(detectedMs)
    ? detectedMs
    : Number.isFinite(firstSeenMs)
      ? firstSeenMs
      : undefined;
  if (container.result?.publishedAtTrusted === true) {
    // Stryker disable next-line StringLiteral: any non-date placeholder parses to NaN exactly like `''`.
    const publishedMs = Date.parse(container.result.publishedAt || '');
    if (Number.isFinite(publishedMs) && publishedMs <= nowMs) {
      // Stryker disable next-line ConditionalExpression: `undefined < publishedMs` is false, so the explicit undefined check changes nothing.
      if (detectedFinite !== undefined && detectedFinite < publishedMs) {
        return { startMs: detectedFinite, source: 'detectedAt' };
      }
      return { startMs: publishedMs, source: 'publishedAt' };
    }
  }
  return {
    startMs: detectedFinite,
    source: detectedFinite !== undefined ? 'detectedAt' : undefined,
  };
}

export function getMaturityStartMs(
  container: {
    updateDetectedAt?: string;
    firstSeenAt?: string;
    result?: { publishedAt?: string; publishedAtTrusted?: boolean };
  },
  nowMs: number = Date.now(),
): number | undefined {
  return resolveMaturityClock(container, nowMs).startMs;
}

/**
 * Trust-aware "how old is this update" in milliseconds — the one addition
 * call sites actually need beyond resolveMaturityClock/getMaturityStartMs.
 * Thin wrapper: resolves the same clock the eligibility gate measures
 * against and returns its age, clamped to >= 0 against clock skew. Replaces
 * the divergent, untrusted `Math.min(firstSeenAt, publishedAt)` blends that
 * used to live in app/model/container.ts's getRawUpdateAge and
 * app/api/container/update-age.ts's own three-way blend (#556).
 */
export function getUpdateAgeMs(
  container: {
    updateDetectedAt?: string;
    firstSeenAt?: string;
    result?: { publishedAt?: string; publishedAtTrusted?: boolean };
  },
  nowMs: number = Date.now(),
): number | undefined {
  const { startMs } = resolveMaturityClock(container, nowMs);
  return startMs === undefined ? undefined : Math.max(0, nowMs - startMs);
}

export function isMaturityAgeGatePending(
  container: MaturityPolicyContainer,
  nowMs: number = Date.now(),
  candidateKind?: ContainerUpdateKind,
): boolean {
  if (container.updatePolicy?.maturityMode !== MATURITY_MODE_MATURE_VALUE) {
    return false;
  }
  const maturityStartMs = getMaturityStartMs(container, nowMs);
  if (maturityStartMs === undefined) {
    return true;
  }
  const { minAgeDays } = resolveCandidateMaturityAge(container, { candidateKind });
  return nowMs - maturityStartMs < maturityMinAgeDaysToMilliseconds(minAgeDays);
}

/**
 * Whether an update is currently withheld by an active maturity gate, i.e.
 * `updatePolicy.maturityMode === 'mature'` and the resolved clock has not yet
 * reached `maturityMinAgeDays`. Mirrors the maturity branch of
 * `isUpdateSuppressed()` in model/container.ts, factored out here so callers
 * that only have the update-policy/result shape (not a full validated
 * Container) — e.g. the store write path stamping `maturityGatePendingSince`
 * — can reuse the same check without a circular import back into
 * model/container.ts.
 */
export function isMaturityGatePending(
  container: MaturityPolicyContainer,
  nowMs: number = Date.now(),
  candidateKind?: ContainerUpdateKind,
): boolean {
  return (
    isMaturityAgeGatePending(container, nowMs, candidateKind) ||
    isReleaseMaturityGatePending(container, nowMs)
  );
}

export function isReleaseMaturityGatePending(
  container: MaturityPolicyContainer,
  nowMs: number = Date.now(),
): boolean {
  const requiredReleases = container.updatePolicy?.maturitySkipReleases ?? 0;
  if (container.updatePolicy?.maturityMode !== 'mature' || requiredReleases === 0) {
    return false;
  }
  // Version-family evidence wins when it exists; channel history is consulted only when the
  // candidate has no concrete version, so a tag is never counted twice.
  const observedReleases =
    container.result?.releaseMaturity?.earlierReleases ??
    container.result?.channelMaturity?.successors;
  if (Number.isInteger(observedReleases) && observedReleases >= requiredReleases) {
    return false;
  }
  const fallbackDays = container.updatePolicy.maturityReleaseFallbackDays ?? 0;
  const startMs = getMaturityStartMs(container, nowMs);
  return fallbackDays === 0 || startMs === undefined || nowMs - startMs < daysToMs(fallbackDays);
}
