import type { SecuritySeverity } from '../configuration/index.js';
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
 * Apply the relative verdict to a candidate scan. Only a blocked scan is judged; any other
 * status is returned as is. `currentScan` is the running image's scan, already confirmed to
 * describe the running image by the caller, or undefined when there is none to compare with.
 * The severities compared are the ones the candidate scan blocked on, which is the configured
 * DD_SECURITY_BLOCK_SEVERITY list at scan time. A no-worse candidate is flipped to `passed`,
 * which is what update eligibility reads.
 */
export function applyRelativeVerdict(
  scanResult: ContainerSecurityScan,
  currentScan: ContainerSecurityScan | undefined,
): ContainerSecurityScan {
  if (scanResult.status !== 'blocked') {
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
