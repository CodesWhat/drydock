import type { UpdateMode } from '../services/settings';
import type {
  UpdateBlocker,
  UpdateBlockerReason,
  UpdateBlockerSeverity,
  UpdateEligibility,
} from '../types/container';

/**
 * Mirror of the backend's BLOCKER_SEVERITY map (see app/model/update-eligibility.ts).
 *
 * Used as a fallback when the API payload predates the severity field. The backend is
 * canonical — keep these in sync.
 */
export const BLOCKER_SEVERITY: Record<UpdateBlockerReason, UpdateBlockerSeverity> = {
  'no-update-available': 'hard',
  'rollback-container': 'hard',
  'active-operation': 'hard',
  'security-scan-blocked': 'hard',
  'last-update-rolled-back': 'hard',
  'agent-mismatch': 'hard',
  'no-update-trigger-configured': 'hard',
  'self-update-unavailable': 'hard',
  snoozed: 'soft',
  'skip-tag': 'soft',
  'skip-digest': 'soft',
  'maturity-not-reached': 'soft',
  'maturity-releases-not-reached': 'soft',
  'threshold-not-reached': 'soft',
  // Hard as of v1.7.0 (spec-6.0.1-action-policy.md slice 6). See DEPRECATIONS.md.
  'trigger-excluded': 'hard',
  'trigger-not-included': 'hard',
  // hard: the group policy allows notifications only (spec 7.3 slice 2a)
  'group-notify-only': 'hard',
  // soft: manual UI updates bypass this; only auto-trigger dispatch is gated
  'maintenance-window-closed': 'soft',
  // soft: the rule gates automatic dispatch only; manual updates never read it
  'update-available-rule-disabled': 'soft',
};

export function severityOf(blocker: UpdateBlocker): UpdateBlockerSeverity {
  return blocker.severity ?? BLOCKER_SEVERITY[blocker.reason] ?? 'hard';
}

export function formatReleaseMaturityMessage(
  blocker: UpdateBlocker,
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  const details = blocker.details ?? {};
  // A floating tag counted by its digest history (source 'channel') says so in the blocker
  // details; nothing here re-derives the count or the cold start.
  if (details.source === 'channel') {
    if (details.coldStart === true) {
      return t('containerComponents.updateStatus.releaseMaturityChannelColdStart');
    }
    if (typeof details.successors === 'number' && typeof details.requiredReleases === 'number') {
      return t('containerComponents.updateStatus.releaseMaturityChannelCount', {
        count: details.successors,
        required: details.requiredReleases,
      });
    }
  }
  if (details.evidenceAvailable === false) {
    return t('containerComponents.updateStatus.releaseMaturityUnavailable');
  }
  if (
    details.evidenceAvailable === true &&
    typeof details.family === 'string' &&
    typeof details.earlierReleases === 'number' &&
    typeof details.requiredReleases === 'number'
  ) {
    return t('containerComponents.updateStatus.releaseMaturityCount', {
      family: details.family,
      count: details.earlierReleases,
      required: details.requiredReleases,
    });
  }
  return blocker.message;
}

export function findBackendReleaseMaturityBlocker(
  container: { updateEligibility?: unknown } | Record<string, unknown>,
): UpdateBlocker | undefined {
  const eligibility = container.updateEligibility;
  if (!eligibility || typeof eligibility !== 'object') return undefined;
  const blockers = (eligibility as { blockers?: unknown }).blockers;
  if (!Array.isArray(blockers)) return undefined;
  return blockers.find(
    (candidate) =>
      candidate &&
      typeof candidate === 'object' &&
      candidate.reason === 'maturity-releases-not-reached' &&
      typeof candidate.message === 'string',
  );
}

export function getHardBlockers(eligibility: UpdateEligibility | undefined): UpdateBlocker[] {
  if (!eligibility) return [];
  return eligibility.blockers.filter((blocker) => severityOf(blocker) === 'hard');
}

export function getSoftBlockers(eligibility: UpdateEligibility | undefined): UpdateBlocker[] {
  if (!eligibility) return [];
  return eligibility.blockers.filter((blocker) => severityOf(blocker) === 'soft');
}

export function hasHardBlocker(eligibility: UpdateEligibility | undefined): boolean {
  return getHardBlockers(eligibility).length > 0;
}

export function hasSoftBlocker(eligibility: UpdateEligibility | undefined): boolean {
  return getSoftBlockers(eligibility).length > 0;
}

export interface RawUpdateCandidate {
  newTag?: string | null;
  newDigest?: string | null;
  updateEligibility?: UpdateEligibility;
}

/**
 * Candidate identity may be intentionally hidden after snooze/skip filtering.
 * Eligibility blockers other than the internal no-update short-circuit prove
 * that the backend still evaluated a real candidate.
 */
export function hasRawUpdateCandidate(container: RawUpdateCandidate): boolean {
  return (
    Boolean(container.newTag || container.newDigest) ||
    Boolean(
      container.updateEligibility?.blockers.some(
        (blocker) => blocker.reason !== 'no-update-available',
      ),
    )
  );
}

export function getPrimaryHardBlocker(
  eligibility: UpdateEligibility | undefined,
): UpdateBlocker | undefined {
  return getHardBlockers(eligibility)[0];
}

export function getPrimarySoftBlocker(
  eligibility: UpdateEligibility | undefined,
): UpdateBlocker | undefined {
  return getSoftBlockers(eligibility)[0];
}

/**
 * Look up the backend-computed maturity-not-reached blocker on the raw eligibility payload,
 * when present. `computeUpdateEligibility` already resolves the trusted-publishedAt-vs-
 * updateDetectedAt clock (see app/model/update-eligibility.ts); re-deriving the same verdict
 * here from updateDetectedAt alone ignores that trust and can drift from the backend's own
 * answer. Returns undefined (not false) when eligibility wasn't computed for this payload, so
 * callers can fall back to the legacy detectedAt-only heuristic instead of assuming "not blocked".
 *
 * Shared by container-mapper.ts's `isMaturityBlocked` (list/detail mapping) and
 * useContainerPolicy.ts's list-view policy state — both resolve the maturity clock (publishedAt
 * vs updateDetectedAt, see app/model/maturity-policy.ts resolveMaturityClock()) once in
 * computeUpdateEligibility(); re-deriving it locally drifted from that truth (#display-honesty
 * item 4). Prefer the backend verdict and fall back to the local computation only when no
 * eligibility payload is present on the record at all.
 */
export function findBackendMaturityBlocked(
  container: { updateEligibility?: unknown } | Record<string, unknown>,
): boolean | undefined {
  const eligibility = (container as { updateEligibility?: unknown }).updateEligibility;
  if (!eligibility || typeof eligibility !== 'object') {
    return undefined;
  }
  const blockers = (eligibility as { blockers?: unknown }).blockers;
  if (!Array.isArray(blockers)) {
    return undefined;
  }
  return blockers.some(
    (blocker) =>
      !!blocker &&
      typeof blocker === 'object' &&
      ((blocker as { reason?: unknown }).reason === 'maturity-not-reached' ||
        (blocker as { reason?: unknown }).reason === 'maturity-releases-not-reached'),
  );
}

/**
 * Earliest `liftableAt` among the maturity blockers (age and release-count), or undefined when
 * none carries a parseable timestamp. Drives the list/card/dashboard unlock countdowns.
 */
export function findMaturityLiftableAt(
  container: { updateEligibility?: unknown } | Record<string, unknown>,
): string | undefined {
  const eligibility = (container as { updateEligibility?: unknown }).updateEligibility;
  if (!eligibility || typeof eligibility !== 'object') return undefined;
  const blockers = (eligibility as { blockers?: unknown }).blockers;
  if (!Array.isArray(blockers)) return undefined;
  let earliest: { raw: string; ms: number } | undefined;
  for (const blocker of blockers) {
    if (!blocker || typeof blocker !== 'object') continue;
    const { reason, liftableAt } = blocker as { reason?: unknown; liftableAt?: unknown };
    if (reason !== 'maturity-not-reached' && reason !== 'maturity-releases-not-reached') continue;
    if (typeof liftableAt !== 'string') continue;
    const ms = Date.parse(liftableAt);
    if (!Number.isFinite(ms)) continue;
    if (!earliest || ms < earliest.ms) earliest = { raw: liftableAt, ms };
  }
  return earliest?.raw;
}

export type UpdateButtonState = 'none' | 'ready' | 'soft' | 'hard';

/**
 * Single source of truth for what the per-row Update button should look like.
 * - `none`  — no update available; no button rendered
 * - `ready` — update available, no blockers; standard cloud-download
 * - `soft`  — update available, soft blockers only; cloud-download with warning
 *             indicator (click triggers warn-and-confirm; manual update still works)
 * - `hard`  — update available, hard blocker present; lock icon, button disabled
 *
 * `hasActiveOperationBadge` mirrors what the row already shows externally — when
 * an "Updating..." chip is in flight on the row, we suppress soft-warning state
 * so the button state doesn't fight the in-progress indicator.
 */
export function updateButtonState(
  eligibility: UpdateEligibility | undefined,
  hasNewTag: boolean,
  hasActiveOperationBadge = false,
  updateMode: UpdateMode = 'manual',
): UpdateButtonState {
  if (!hasNewTag) return 'none';
  if (updateMode === 'notify') return 'none';
  if (hasHardBlocker(eligibility)) return 'hard';
  if (!hasActiveOperationBadge && hasSoftBlocker(eligibility)) return 'soft';
  return 'ready';
}

/**
 * Pick the blocker whose message should drive the button's tooltip. Hard takes
 * precedence over soft; severity tier picks the first emitted by the backend.
 */
export function primaryBlockerForButton(
  eligibility: UpdateEligibility | undefined,
): UpdateBlocker | undefined {
  return getPrimaryHardBlocker(eligibility) ?? getPrimarySoftBlocker(eligibility);
}
