import type { Container } from '../model/container.js';

/**
 * What a watch call found out about itself. A scan that could not see everything, or a check
 * whose registry lookup failed, still resolves normally, so callers have to ask.
 */

// Keyed on the result array so the mark travels with that scan, including to coalesced callers.
// A flag on the watcher could already belong to the next scan.
const incompleteScans = new WeakSet<object>();

export function markScanIncomplete<T extends object>(reports: T): T {
  incompleteScans.add(reports);
  return reports;
}

export function isScanIncomplete(reports: unknown): boolean {
  return typeof reports === 'object' && reports !== null && incompleteScans.has(reports);
}

// A scan of only the newly settled containers. Nothing failed, but it says nothing about the rest.
const partialScans = new WeakSet<object>();

export function markScanPartial<T extends object>(reports: T): T {
  partialScans.add(reports);
  return reports;
}

export function isScanPartial(reports: unknown): boolean {
  return typeof reports === 'object' && reports !== null && partialScans.has(reports);
}

// Records the scan kept although it has no report for them.
const retainedByScan = new WeakMap<object, Container[]>();

export function setRetainedContainers(reports: object, containers: Container[]): void {
  retainedByScan.set(reports, containers);
}

export function getRetainedContainers(reports: unknown): Container[] {
  return typeof reports === 'object' && reports !== null ? (retainedByScan.get(reports) ?? []) : [];
}

/** The lookup error on a resolved `watchContainer()` report. Watchers may resolve no report. */
export function getWatchReportError(report: unknown): string | undefined {
  const error = (report as { container?: { error?: { message?: string } } } | null | undefined)
    ?.container?.error;
  return error ? (error.message ?? 'unknown error') : undefined;
}
