import type { Container } from '../model/container.js';
import { isImmutableDigest, isScannedRefPinnedTo } from './digest.js';
import { isKevCatalogActive, isKevListed } from './kev-catalog.js';
import { isScanProvenanceCurrent } from './provenance.js';

/** Per-container opt-in (or opt-out of the global default). */
export const SECURITY_FAST_LANE_LABEL = 'dd.security.fastlane';
/** Global default for containers that carry no label. */
export const SECURITY_FAST_LANE_ENV = 'DD_SECURITY_FASTLANE';
/**
 * Global, off by default: an update that fixes a CISA KEV finding of any severity qualifies, not
 * only one that fixes critical or high findings. It does not opt a container in to the fast lane.
 */
export const SECURITY_FAST_LANE_KEV_ENV = 'DD_SECURITY_FASTLANE_KEV';
/** Most fixed vulnerability IDs carried on the container, events and audit entries. */
export const SECURITY_FAST_LANE_ID_CAP = 10;

export interface SecurityFastLane {
  /** Capped list of critical/high IDs present in the running image and absent from the candidate. */
  fixedIds: string[];
  /** Total number of such IDs, including those past the cap. */
  fixedCount: number;
  fixedCritical: number;
  fixedHigh: number;
  /**
   * KEV findings of other severities the candidate fixes (`DD_SECURITY_FASTLANE_KEV`), counted
   * in `fixedCount` and listed in `fixedIds` after the critical and high ones. Absent when none.
   */
  fixedKev?: number;
}

type ContainerScan = NonNullable<NonNullable<Container['security']>['scan']>;

function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }
  return undefined;
}

/**
 * The label wins over the global default, in either direction, so one container can opt out
 * of a fleet-wide `DD_SECURITY_FASTLANE=true`.
 */
export function isSecurityFastLaneEnabled(container: Pick<Container, 'labels'>): boolean {
  return (
    parseBoolean(container.labels?.[SECURITY_FAST_LANE_LABEL]) ??
    parseBoolean(process.env[SECURITY_FAST_LANE_ENV]) ??
    false
  );
}

/**
 * Whether a candidate scan describes the candidate the container currently has pending.
 * Digest wins; a tag-only candidate falls back to the scanned image reference.
 */
export function updateScanMatchesCandidate(container: Container, updateScan: ContainerScan) {
  const candidateDigest = container.result?.digest;
  if (candidateDigest) {
    return (
      updateScan.imageDigest === candidateDigest || updateScan.image.endsWith(`@${candidateDigest}`)
    );
  }

  const candidateTag = container.result?.tag;
  return Boolean(
    candidateTag &&
      (updateScan.image === candidateTag || updateScan.image.endsWith(`:${candidateTag}`)),
  );
}

/**
 * Like updateScanMatchesCandidate, but only a known candidate digest counts: a tag can move to
 * another image after the scan, so a tag-only match never clears a security hold.
 */
export function updateScanMatchesCandidateDigest(container: Container, updateScan: ContainerScan) {
  const candidateDigest = container.result?.digest;
  return Boolean(
    candidateDigest &&
      (updateScan.imageDigest === candidateDigest ||
        updateScan.image.endsWith(`@${candidateDigest}`)),
  );
}

export interface FastLaneCandidateDigests {
  /** Digest of the platform manifest the candidate scan and the install are bound to. */
  digest: string;
  /** Digest of the manifest list it was picked from, when the registry served one. */
  indexDigest?: string;
}

/**
 * The digests that identify the pending candidate, whether it is a newer digest of the running
 * tag or a newer tag. One definition for both kinds, so they can't drift apart: the platform
 * digest has to be a real content digest, and an index digest that is recorded has to be one
 * too. A candidate with no platform digest (a tag that was never resolved, or an older stored
 * record) or with a malformed one is not evaluated at all.
 */
export function getFastLaneCandidateDigests(
  result: { digest?: string; indexDigest?: string } | undefined,
): FastLaneCandidateDigests | undefined {
  const digest = result?.digest;
  const indexDigest = result?.indexDigest;
  if (
    !isImmutableDigest(digest) ||
    (indexDigest !== undefined && !isImmutableDigest(indexDigest))
  ) {
    return undefined;
  }
  return indexDigest === undefined ? { digest } : { digest, indexDigest };
}

/** A scan usable as fast lane evidence: no error or partial failure, and the full ID sets. */
function isCompleteScan(scan: ContainerScan): boolean {
  return !scan.error && scan.status !== 'error' && scan.severityIds !== undefined;
}

/**
 * The running image's scan, when it positively describes the digest that is running. A
 * missing digest on either side is not a match.
 */
function getRunningEvidence(container: Container): ContainerScan | undefined {
  const scan = container.security?.scan;
  const runningDigest = container.image?.digest?.value;
  if (
    !scan ||
    !isImmutableDigest(runningDigest) ||
    scan.imageDigest !== runningDigest ||
    !isScannedRefPinnedTo(scan.scannedRef, runningDigest) ||
    !isCompleteScan(scan)
  ) {
    return undefined;
  }
  return scan;
}

/**
 * Whether the stored candidate scan can be compared with the running scan: it was taken of
 * the pending candidate digest by the same scanner, and not before the running scan (a
 * scan of an older vulnerability database would credit fixes the candidate doesn't have).
 * Both scans must also carry the provenance (scanner, scanner version, DB build) that is
 * current now; a scan without it, or with a different one, is never comparable. Every
 * fast-lane path goes through this guard.
 */
export function isComparableCandidateScan(
  candidate: ContainerScan,
  running: ContainerScan,
  candidateDigest: string,
): boolean {
  return (
    isImmutableDigest(candidateDigest) &&
    candidate.imageDigest === candidateDigest &&
    isScannedRefPinnedTo(candidate.scannedRef, candidateDigest) &&
    isCompleteScan(candidate) &&
    candidate.scanner === running.scanner &&
    isScanProvenanceCurrent(candidate) &&
    isScanProvenanceCurrent(running) &&
    Date.parse(candidate.scannedAt) >= Date.parse(running.scannedAt)
  );
}

/**
 * Whether an opted-in container's pending candidate still needs a scan before the fast lane
 * can judge it: there is trustworthy running evidence, a candidate digest, and no stored
 * candidate scan that is comparable with it.
 */
export function needsFastLaneCandidateScan(container: Container): boolean {
  const running = getRunningEvidence(container);
  const candidateDigest = getFastLaneCandidateDigests(container.result)?.digest;
  // A running scan from another scanner build or DB can never be compared with, so scanning
  // the candidate would be wasted work.
  if (!running || !isScanProvenanceCurrent(running) || candidateDigest === undefined) {
    return false;
  }
  const candidate = container.security?.updateScan;
  return !(candidate && isComparableCandidateScan(candidate, running, candidateDigest));
}

function isFastLaneKevEnabled(): boolean {
  return parseBoolean(process.env[SECURITY_FAST_LANE_KEV_ENV]) === true;
}

/** Whether the stored findings are the whole scan; a list cut off at the storage limit is not. */
function hasCompleteFindingList(scan: ContainerScan): boolean {
  const { summary, vulnerabilities } = scan;
  const total = summary.unknown + summary.low + summary.medium + summary.high + summary.critical;
  return vulnerabilities.length >= total;
}

/** Takes only scans evaluateSecurityFastLane has already checked for both severity ID lists. */
function collectFindingIds(scan: ContainerScan): Set<string> {
  return new Set([
    ...scan.vulnerabilities.map((vulnerability) => vulnerability.id),
    ...scan.severityIds.critical,
    ...scan.severityIds.high,
  ]);
}

/**
 * The KEV side of the verdict, when `DD_SECURITY_FASTLANE_KEV` is on and the catalog is loaded:
 * the KEV findings the running image has that the candidate no longer has (other than the
 * critical and high ones `counted` already holds), and whether the candidate has a KEV finding
 * the running image does not. A fix only counts when the candidate's own list is complete,
 * since an ID missing from a truncated list proves nothing.
 */
function evaluateKevFixes(
  running: ContainerScan,
  candidate: ContainerScan,
  counted: ReadonlySet<string>,
): { fixed: string[]; introduced: boolean } {
  if (!isFastLaneKevEnabled() || !isKevCatalogActive() || !hasCompleteFindingList(candidate)) {
    return { fixed: [], introduced: false };
  }
  const runningIds = collectFindingIds(running);
  const candidateIds = collectFindingIds(candidate);
  const fixed = [...runningIds].filter(
    (id) => isKevListed(id) && !candidateIds.has(id) && !counted.has(id),
  );
  const introduced = [...candidateIds].some((id) => isKevListed(id) && !runningIds.has(id));
  return { fixed: fixed.sort(), introduced };
}

/**
 * Decide whether the pending candidate is a security fix for what is running, from scans
 * that already exist. Never scans anything.
 *
 * "Fixes" means at least one critical or high vulnerability ID in the running image's
 * latest scan is absent from the candidate's critical and high IDs, and the candidate
 * carries no critical ID the running image did not already list as critical or high. With
 * `DD_SECURITY_FASTLANE_KEV` on, a CISA KEV finding of any severity that the candidate no
 * longer has counts as a fix too. Both
 * scans must be complete (no error, full ID sets recorded before the stored list is cut
 * off), positively bound to the running digest and the pending candidate digest, and
 * comparable in time and scanner. Anything less means no fast lane.
 */
export function evaluateSecurityFastLane(container: Container): SecurityFastLane | undefined {
  if (!isSecurityFastLaneEnabled(container)) {
    return undefined;
  }
  const running = getRunningEvidence(container);
  const candidateDigest = getFastLaneCandidateDigests(container.result)?.digest;
  const candidate = container.security?.updateScan;
  if (
    !running?.severityIds ||
    candidateDigest === undefined ||
    !candidate?.severityIds ||
    !isComparableCandidateScan(candidate, running, candidateDigest)
  ) {
    return undefined;
  }

  const candidateCritical = new Set(candidate.severityIds.critical);
  const candidateAll = new Set([...candidateCritical, ...candidate.severityIds.high]);
  const runningAll = new Set([...running.severityIds.critical, ...running.severityIds.high]);
  const fixedCritical = running.severityIds.critical.filter((id) => !candidateAll.has(id));
  const fixedCriticalSet = new Set(fixedCritical);
  const fixedHigh = running.severityIds.high.filter(
    (id) => !candidateAll.has(id) && !fixedCriticalSet.has(id),
  );

  const fixedBySeverity = fixedCritical.length + fixedHigh.length;
  const kev = evaluateKevFixes(running, candidate, new Set([...fixedCritical, ...fixedHigh]));
  const fixedCount = fixedBySeverity + kev.fixed.length;
  if (fixedCount === 0) {
    return undefined;
  }
  // An update that is only here for a KEV fix must not bring another known-exploited finding.
  if (fixedBySeverity === 0 && kev.introduced) {
    return undefined;
  }
  for (const id of candidateCritical) {
    if (!runningAll.has(id)) {
      return undefined;
    }
  }

  return {
    fixedIds: [...[...fixedCritical].sort(), ...[...fixedHigh].sort(), ...kev.fixed].slice(
      0,
      SECURITY_FAST_LANE_ID_CAP,
    ),
    fixedCount,
    fixedCritical: fixedCritical.length,
    fixedHigh: fixedHigh.length,
    ...(kev.fixed.length > 0 ? { fixedKev: kev.fixed.length } : {}),
  };
}
