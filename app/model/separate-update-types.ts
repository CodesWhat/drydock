/**
 * Threshold-aware candidate selection (opt-in via the trigger option
 * `separateupdatetypes`). When a trigger's threshold rules out the primary
 * update (for example the primary is a major and the threshold is `minor`),
 * the auto path offers the best candidate within the threshold instead of
 * doing nothing. The chosen candidate becomes the container's result, so the
 * notification, the approval item and the update itself all name its tag.
 */

import { evaluateSecurityFastLane } from '../security/fast-lane.js';
import type { UpdateCandidate, UpdateCandidateType } from '../tag/update-candidates.js';
import { isThresholdReached } from '../triggers/providers/trigger-threshold.js';
import { type Container, isUpdateSuppressed } from './container.js';
import { isMaturityAgeGatePending, resolveCandidateMaturityAge } from './maturity-policy.js';
import { isTagSkipped } from './skip-scope.js';

/** Highest change first: the best candidate inside the threshold is the largest one. */
const PREFERENCE: readonly UpdateCandidateType[] = ['major', 'minor', 'patch'];

export interface SeparateUpdateTypesTrigger {
  configuration?: { separateupdatetypes?: boolean; threshold?: string };
}

/** Whether the trigger opted in. Absent or false keeps the primary-only behavior. */
export function isSeparateUpdateTypesEnabled(
  trigger: SeparateUpdateTypesTrigger | undefined,
): boolean {
  return trigger?.configuration?.separateupdatetypes === true;
}

/**
 * The container with `candidate` as its result and update kind; the original is untouched.
 * A fast lane verdict belongs to the candidate it was evaluated for, so the primary's is not
 * inherited: the selected candidate is evaluated on its own digests and scan. The same goes for
 * the holds the verdict lifts (snooze, maturity): whether the candidate is available is decided
 * for the candidate, not carried over from a primary that a fast lane had let through.
 * The age is the candidate's own too: it is measured from when the candidate was first seen, and
 * a candidate with no recorded first sighting has none, which the maturity gate reads as just
 * seen. The primary's clock is never inherited.
 */
function withCandidate(container: Container, candidate: UpdateCandidate, now: number): Container {
  const {
    securityFastLane: _primaryFastLane,
    updateDetectedAt: _primaryDetectedAt,
    firstSeenAt: _primaryFirstSeenAt,
    ...rest
  } = container;
  const unevaluated: Container = {
    ...rest,
    ...(candidate.firstSeenAt === undefined
      ? {}
      : { updateDetectedAt: candidate.firstSeenAt, firstSeenAt: candidate.firstSeenAt }),
    result: {
      tag: candidate.tag,
      ...(candidate.digest === undefined ? {} : { digest: candidate.digest }),
      ...(candidate.digest === undefined || candidate.indexDigest === undefined
        ? {}
        : { indexDigest: candidate.indexDigest }),
      ...(candidate.releaseMaturity === undefined
        ? {}
        : { releaseMaturity: candidate.releaseMaturity }),
      // Stryker disable next-line OptionalChaining: a candidate only exists when `selectCandidateWithinThreshold` read `container.result.updateCandidates`.
      updateCandidates: container.result?.updateCandidates,
    },
    updateKind: {
      kind: 'tag',
      localValue: container.image.tag.value,
      remoteValue: candidate.tag,
      semverDiff: candidate.semverDiff,
    },
    // Stryker disable next-line BooleanLiteral: the final return overwrites `updateAvailable` from `isUpdateSuppressed`, and the fast lane evaluation does not read it.
    updateAvailable: true,
  };
  const securityFastLane = evaluateSecurityFastLane(unevaluated);
  const selected = securityFastLane ? { ...unevaluated, securityFastLane } : unevaluated;
  // Whether the candidate is held by its own snooze, maturity age or release count. The release
  // count reads the candidate's own evidence, and a candidate with none doesn't meet a
  // configured count: it stays held (the eligibility blocker says the release evidence is
  // unavailable for it) until the age fallback lifts it, like the primary.
  return {
    ...selected,
    updateAvailable: !isUpdateSuppressed(selected, selected.updateKind, { now }),
  };
}

function getAgeOnlyHoldDays(container: Container, now: number): number | undefined {
  if (!isMaturityAgeGatePending(container, now)) {
    return undefined;
  }
  if (isUpdateSuppressed(container, container.updateKind, { ignoreMaturityAge: true, now })) {
    return undefined;
  }
  return resolveCandidateMaturityAge(container).minAgeDays;
}

/**
 * Return the container the trigger should act on: the container itself when its
 * primary reaches the threshold (or nothing better exists), otherwise a copy
 * carrying the best candidate that does. An age-only hold on the primary
 * permits an alternate with a shorter delay and its own satisfied policy.
 */
export function selectCandidateWithinThreshold(container: Container, threshold: string): Container {
  const candidates = container.result?.updateCandidates;
  if (
    !candidates ||
    container.updateKind?.kind !== 'tag' ||
    isThresholdReached(container, threshold)
  ) {
    return container;
  }
  const now = Date.now();
  const primaryAvailable = container.updateAvailable;
  const primaryDelay = primaryAvailable ? undefined : getAgeOnlyHoldDays(container, now);
  if (!primaryAvailable && primaryDelay === undefined) {
    return container;
  }
  const skipTags = container.updatePolicy?.skipTags;
  for (const type of PREFERENCE) {
    const candidate = candidates[type];
    if (!candidate || isTagSkipped(candidate.tag, skipTags, container.transformTags)) {
      continue;
    }
    const selected = withCandidate(container, candidate, now);
    if (
      primaryDelay !== undefined &&
      resolveCandidateMaturityAge(selected).minAgeDays >= primaryDelay
    ) {
      continue;
    }
    if (selected.updateAvailable && isThresholdReached(selected, threshold)) {
      return selected;
    }
  }
  return container;
}

/** `selectCandidateWithinThreshold` for a trigger that opted in; a no-op otherwise. */
export function applySeparateUpdateTypes(
  container: Container,
  trigger: SeparateUpdateTypesTrigger | undefined,
): Container {
  if (!isSeparateUpdateTypesEnabled(trigger)) {
    return container;
  }
  // Stryker disable MethodExpression,OptionalChaining,StringLiteral: the trigger is defined once it opted in, and `isThresholdReached` lowercases and defaults its threshold itself.
  return selectCandidateWithinThreshold(
    container,
    (trigger?.configuration?.threshold ?? 'all').toLowerCase(),
  );
  // Stryker restore MethodExpression,OptionalChaining,StringLiteral
}
