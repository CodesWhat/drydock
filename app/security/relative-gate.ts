import type { SecuritySeverity } from '../configuration/index.js';
import { buildImageReference } from '../registries/image-reference.js';
import type { ContainerSecurityScan, ContainerVulnerabilitySummary } from './scan.js';

/**
 * The relative security gate (DD_SECURITY_GATE_RELATIVE): a blocked candidate scan still passes
 * when it is no worse than the running image's scan. One implementation, shared by the update
 * gate and every path that stores a candidate scan, so the two can never drift.
 */

/**
 * Whether the candidate has no more findings than the running image in every severity that
 * blocks (DD_SECURITY_BLOCK_SEVERITY). Severities outside the block list never fail the
 * comparison, so an extra LOW or UNKNOWN finding does not hold an update that only blocks on
 * CRITICAL,HIGH.
 */
export function isNoWorseThanCurrent(
  candidate: ContainerVulnerabilitySummary,
  current: ContainerVulnerabilitySummary,
  blockSeverities: readonly SecuritySeverity[],
): boolean {
  return blockSeverities.every((severity) => {
    const key = severity.toLowerCase() as Lowercase<SecuritySeverity>;
    return candidate[key] <= current[key];
  });
}

/**
 * Apply the relative verdict to a candidate scan. Only a blocked scan that every scanner
 * completed is judged; anything else is returned as is, because a partial count (`error` set)
 * cannot show the candidate is no worse. `currentScan` is the running image's scan, already confirmed to
 * describe the running image by the caller, or undefined when there is none to compare with.
 * The severities compared are the ones the candidate scan blocked on, which is the configured
 * DD_SECURITY_BLOCK_SEVERITY list at scan time. A no-worse candidate is flipped to `passed`,
 * which is what update eligibility reads.
 */
export function applyRelativeVerdict(
  scanResult: ContainerSecurityScan,
  currentScan: ContainerSecurityScan | undefined,
): ContainerSecurityScan {
  if (scanResult.status !== 'blocked' || scanResult.error) {
    return scanResult;
  }

  if (!currentScan || currentScan.status === 'error') {
    return {
      ...scanResult,
      relativeGate: { decision: 'blocked', reason: 'current-scan-unavailable' },
    };
  }

  if (!isNoWorseThanCurrent(scanResult.summary, currentScan.summary, scanResult.blockSeverities)) {
    return {
      ...scanResult,
      relativeGate: {
        decision: 'blocked',
        reason: 'candidate-worse',
        currentSummary: currentScan.summary,
      },
    };
  }

  return {
    ...scanResult,
    status: 'passed',
    relativeGate: {
      decision: 'passed',
      reason: 'no-worse-than-current',
      currentSummary: currentScan.summary,
    },
  };
}

interface RunningImageSource {
  image?: {
    registry?: { url?: string };
    name?: string;
    tag?: { value?: string };
    digest?: { value?: string };
  };
}

function runningImageReference(container: RunningImageSource): string | undefined {
  const image = container.image;
  if (!image?.registry?.url || !image.name || !image.tag?.value) {
    return undefined;
  }
  return buildImageReference(image.registry.url, image.name, image.tag.value);
}

/**
 * The running image's scan, only when it still describes the running image: it must have
 * completed, name the current image reference, and carry the current digest when one is known.
 * Otherwise undefined, so the relative verdict comes out `current-scan-unavailable`. The
 * containers are tried in order for the image reference and the digest (the persisted record
 * first, then the caller's snapshot).
 */
export function getFreshRunningScan(
  scan: ContainerSecurityScan | undefined,
  containers: readonly RunningImageSource[],
): ContainerSecurityScan | undefined {
  const currentImage = containers.map(runningImageReference).find((ref) => ref !== undefined);
  const currentDigest = containers.map((container) => container.image?.digest?.value).find(Boolean);
  if (
    !scan ||
    scan.status === 'error' ||
    !currentImage ||
    scan.image !== currentImage ||
    (currentDigest !== undefined && scan.imageDigest !== currentDigest)
  ) {
    return undefined;
  }
  return scan;
}
