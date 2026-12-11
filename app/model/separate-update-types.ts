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
 */
function withCandidate(container: Container, candidate: UpdateCandidate): Container {
  const { securityFastLane: _primaryFastLane, ...rest } = container;
  const unevaluated: Container = {
    ...rest,
    result: {
      tag: candidate.tag,
      ...(candidate.digest === undefined ? {} : { digest: candidate.digest }),
      ...(candidate.digest === undefined || candidate.indexDigest === undefined
        ? {}
        : { indexDigest: candidate.indexDigest }),
      ...(candidate.releaseMaturity === undefined
        ? {}
        : { releaseMaturity: candidate.releaseMaturity }),
      updateCandidates: container.result?.updateCandidates,
    },
    updateKind: {
      kind: 'tag',
      localValue: container.image.tag.value,
      remoteValue: candidate.tag,
      semverDiff: candidate.semverDiff,
    },
    updateAvailable: true,
  };
  const securityFastLane = evaluateSecurityFastLane(unevaluated);
  const selected = securityFastLane ? { ...unevaluated, securityFastLane } : unevaluated;
  return { ...selected, updateAvailable: !isCandidateSuppressed(selected) };
}

/**
 * Whether the selected candidate is held by its own snooze, maturity age or release count.
 * The release count reads the candidate's own evidence. A candidate with none (the tag list
 * showed no concrete release for it inside the running pin) has nothing to count, so the count
 * is left out of this decision rather than holding it forever; its age and the snooze still
 * apply.
 */
function isCandidateSuppressed(selected: Container): boolean {
  const policy = selected.updatePolicy;
  const countsReleases = (policy?.maturitySkipReleases ?? 0) > 0;
  const withoutCount =
    countsReleases && selected.result?.releaseMaturity === undefined
      ? { ...selected, updatePolicy: { ...policy, maturitySkipReleases: 0 } }
      : selected;
  return isUpdateSuppressed(withoutCount, selected.updateKind);
}

/**
 * Return the container the trigger should act on: the container itself when its
 * primary reaches the threshold (or nothing better exists), otherwise a copy
 * carrying the best candidate that does. Only containers with an available tag
 * update are considered, so snoozed, digest-only and non-semver containers are
 * left exactly as they were.
 */
export function selectCandidateWithinThreshold(container: Container, threshold: string): Container {
  const candidates = container.result?.updateCandidates;
  if (
    !candidates ||
    !container.updateAvailable ||
    container.updateKind?.kind !== 'tag' ||
    isThresholdReached(container, threshold)
  ) {
    return container;
  }
  const skipTags = container.updatePolicy?.skipTags;
  for (const type of PREFERENCE) {
    const candidate = candidates[type];
    if (!candidate || isTagSkipped(candidate.tag, skipTags, container.transformTags)) {
      continue;
    }
    const selected = withCandidate(container, candidate);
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
  return selectCandidateWithinThreshold(
    container,
    (trigger?.configuration?.threshold ?? 'all').toLowerCase(),
  );
}
