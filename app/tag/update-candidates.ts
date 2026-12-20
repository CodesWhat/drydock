/**
 * Best update candidate per update type (patch, minor, major) relative to the
 * running version. The candidate list is already filtered (include/exclude,
 * family, ceilings, skipped lines) and sorted highest first, so the first tag
 * seen for each type is the best one.
 */

import { transform as transformTag } from './index.js';
import { getRunningVersion, type RunningVersion } from './running-version.js';
import type { ReleaseMaturityEvidence } from './version-population.js';

export type UpdateCandidateType = 'patch' | 'minor' | 'major';

export interface UpdateCandidate {
  tag: string;
  digest?: string;
  /** Digest of the manifest list the platform digest was picked from. Set only with `digest`. */
  indexDigest?: string;
  /**
   * How many earlier releases of this candidate's line the tag list shows, the same evidence the
   * primary carries. Only recorded when a policy counts releases and the tag has a concrete
   * version inside the running pin.
   */
  releaseMaturity?: ReleaseMaturityEvidence;
  /**
   * When this candidate (this tag, and digest once resolved) was first seen. Stamped by the
   * store, the way the primary's `firstSeenAt` is, so each candidate is aged from its own first
   * sighting instead of the primary's. A candidate without it has no recorded age.
   */
  firstSeenAt?: string;
  semverDiff: UpdateCandidateType;
}

export type UpdateCandidates = Partial<Record<UpdateCandidateType, UpdateCandidate>>;

function hasFirstSeen(candidate: UpdateCandidate): candidate is UpdateCandidate & {
  firstSeenAt: string;
} {
  return typeof candidate.firstSeenAt === 'string' && candidate.firstSeenAt.length > 0;
}

/** The same candidate: the same tag, and the same digest unless one side hasn't resolved it. */
function isSameCandidate(left: UpdateCandidate, right: UpdateCandidate): boolean {
  return (
    left.tag === right.tag &&
    (left.digest === undefined || right.digest === undefined || left.digest === right.digest)
  );
}

/**
 * Give each candidate its own first sighting. One the stored record already had, with the same
 * tag and digest, keeps it. One that arrives carrying its own (an agent's report) keeps that.
 * Any other starts at `nowIso`, which is also what a stored record from before candidates were
 * aged gets: no recorded age reads as just seen, so the minimum age fails closed.
 */
export function stampCandidateFirstSeen(
  previous: UpdateCandidates | undefined,
  next: UpdateCandidates,
  nowIso: string,
): UpdateCandidates {
  const stored = Object.values(previous ?? {});
  const stamped: UpdateCandidates = {};
  for (const [type, candidate] of Object.entries(next) as [
    UpdateCandidateType,
    UpdateCandidate,
  ][]) {
    const known = hasFirstSeen(candidate)
      ? candidate
      : stored.find((prior) => hasFirstSeen(prior) && isSameCandidate(prior, candidate));
    stamped[type] = { ...candidate, firstSeenAt: known?.firstSeenAt ?? nowIso };
  }
  return stamped;
}

function stripLeadingZeros(segment: string): string {
  const stripped = segment.replace(/^0+/, '');
  return stripped === '' ? '0' : stripped;
}

function compareSegment(a: string | undefined, b: string | undefined): number {
  const left = stripLeadingZeros(a ?? '0');
  const right = stripLeadingZeros(b ?? '0');
  if (left.length !== right.length) {
    return left.length > right.length ? 1 : -1;
  }
  if (left === right) {
    return 0;
  }
  return left > right ? 1 : -1;
}

function classify(
  running: RunningVersion,
  candidate: RunningVersion,
): UpdateCandidateType | undefined {
  const majorOrder = compareSegment(candidate.segments[0], running.segments[0]);
  if (majorOrder < 0) {
    return undefined;
  }
  if (majorOrder > 0) {
    return 'major';
  }
  const minorOrder = compareSegment(candidate.segments[1], running.segments[1]);
  if (minorOrder < 0) {
    return undefined;
  }
  return minorOrder > 0 ? 'minor' : 'patch';
}

/**
 * Pick the best candidate per update type from higher tags sorted highest first.
 * Returns undefined when the running tag has no numeric version or fewer than two
 * types have a candidate (a lone candidate is the primary update, which the
 * result already carries). `known` supplies the platform and index digests resolved for a
 * specific tag (only the primary candidate's digests are looked up).
 */
export function computeUpdateCandidates(
  sortedCandidateTags: string[],
  currentTag: string,
  transformTags: string | undefined,
  known: { tag?: string; digest?: string; indexDigest?: string } = {},
  evidenceFor?: (tag: string) => ReleaseMaturityEvidence | undefined,
): UpdateCandidates | undefined {
  const running = getRunningVersion(transformTag(transformTags, currentTag));
  if (!running) {
    return undefined;
  }
  const candidates: UpdateCandidates = {};
  for (const tag of sortedCandidateTags) {
    const version = getRunningVersion(transformTag(transformTags, tag));
    if (!version) {
      continue;
    }
    const type = classify(running, version);
    if (type === undefined || candidates[type] !== undefined) {
      continue;
    }
    const releaseMaturity = evidenceFor?.(tag);
    candidates[type] = {
      tag,
      ...candidateDigests(known, tag),
      ...(releaseMaturity === undefined ? {} : { releaseMaturity }),
      semverDiff: type,
    };
  }
  return Object.keys(candidates).length > 1 ? candidates : undefined;
}

function candidateDigests(
  known: { tag?: string; digest?: string; indexDigest?: string },
  tag: string,
) {
  if (known.digest === undefined || known.tag !== tag) return {};
  return {
    digest: known.digest,
    ...(known.indexDigest === undefined ? {} : { indexDigest: known.indexDigest }),
  };
}
