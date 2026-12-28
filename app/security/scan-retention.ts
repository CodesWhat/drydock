import type { ContainerSecurityScan } from './scan.js';

const MAX_PRESERVED_SCAN_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function isWithinPreservationWindow(previousScan: ContainerSecurityScan): boolean {
  const scannedAtMs = new Date(previousScan.scannedAt).getTime();
  return Number.isFinite(scannedAtMs) && Date.now() - scannedAtMs < MAX_PRESERVED_SCAN_AGE_MS;
}

function hasFindings(scan: ContainerSecurityScan): boolean {
  return Object.values(scan.summary).some((count) => count > 0);
}

/** A partly failed scan is only kept when it has findings the new failure lacks. */
function isWorthKeeping(
  previousScan: ContainerSecurityScan,
  failedScan: ContainerSecurityScan,
): boolean {
  return previousScan.status !== 'error' || (hasFindings(previousScan) && !hasFindings(failedScan));
}

/** A result can be a cached one, older than a later failed rescan. Only a newer scan clears that. */
function carryLaterFailure(
  previousScan: ContainerSecurityScan | undefined,
  scanResult: ContainerSecurityScan,
): ContainerSecurityScan {
  const lastFailure = previousScan?.lastFailure;
  if (
    !lastFailure ||
    previousScan.imageDigest !== scanResult.imageDigest ||
    !(Date.parse(scanResult.scannedAt) < Date.parse(lastFailure.failedAt))
  ) {
    return scanResult;
  }
  return { ...scanResult, lastFailure };
}

/**
 * The record to store for a new scan of the running image, shared by the scheduled, bulk and
 * single-container scans.
 *
 * A failed scan (transient scanner failure, registry timeout, daemon hiccup) comes back as a
 * status:'error' result, usually empty, which would wipe useful findings (issue #357). The last
 * good scan, or a partly failed one with findings the new result lacks, is kept and the failure
 * recorded on it, as long as it describes the same image digest. After
 * MAX_PRESERVED_SCAN_AGE_MS it is overwritten, so a container cannot stay 'passed' while the
 * scanner keeps failing for weeks.
 */
export function retainLastGoodScan(
  previousScan: ContainerSecurityScan | undefined,
  scanResult: ContainerSecurityScan,
): ContainerSecurityScan {
  if (scanResult.status !== 'error') {
    return carryLaterFailure(previousScan, scanResult);
  }
  if (
    !previousScan ||
    previousScan.imageDigest !== scanResult.imageDigest ||
    !isWithinPreservationWindow(previousScan) ||
    !isWorthKeeping(previousScan, scanResult)
  ) {
    return scanResult;
  }
  return {
    ...previousScan,
    lastFailure: {
      failedAt: scanResult.scannedAt || new Date().toISOString(),
      error: scanResult.error || 'Unknown security scan error',
    },
  };
}
