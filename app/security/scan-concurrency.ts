/**
 * Resolves DD_SECURITY_SCAN_CONCURRENCY to a usable worker count. Scheduled and on-demand bulk
 * scans share it, so "Scan all" never runs more scanners at once than the operator allowed.
 */
export function normalizeScanConcurrency(concurrency: unknown): number {
  return Math.max(1, Math.floor(Number(concurrency) || 1));
}
