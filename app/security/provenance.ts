/**
 * Which scanner build and vulnerability database produced a scan. The fast lane reuses a scan
 * only when it was made by the same scanner, scanner version and DB build as the current ones,
 * so a scan from an older scanner or database can never look the same as a fresh one.
 *
 * Grype reports it in its own JSON. Trivy's comes from the database status read around a scan.
 */

type ProvenanceProvider = 'trivy' | 'grype';

export interface ScannerProvenance {
  scanner: ProvenanceProvider;
  version: string;
  /** DB build identifier: Trivy's `v<Version>@<UpdatedAt>`, or Grype's `<built>#<checksum>`. */
  dbBuild: string;
}

/** One entry per provider that ran, sorted by scanner name. */
export type ScanProvenance = ScannerProvenance[];

const currentByProvider = new Map<ProvenanceProvider, ScannerProvenance>();

function providersOf(scanner: string): ProvenanceProvider[] {
  return scanner === 'both' ? ['grype', 'trivy'] : [scanner as ProvenanceProvider];
}

function toTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  return value.trim() || undefined;
}

export function resetScannerProvenance(): void {
  currentByProvider.clear();
}

export function recordScannerProvenance(provenance: ScannerProvenance): void {
  currentByProvider.set(provenance.scanner, provenance);
}

/** The provenance of the latest scan of every provider of `scanner`, or undefined if any is unknown. */
export function getCurrentProvenance(scanner: string): ScanProvenance | undefined {
  const entries = providersOf(scanner).map((provider) => currentByProvider.get(provider));
  return entries.every((entry) => entry !== undefined) ? (entries as ScanProvenance) : undefined;
}

/**
 * The provenance to store on a scan, from what each provider reported. Undefined when any
 * provider did not report one. A complete set also becomes the current provenance.
 */
export function buildScanProvenance(
  entries: Array<ScannerProvenance | undefined>,
): ScanProvenance | undefined {
  const known = entries.filter((entry): entry is ScannerProvenance => entry !== undefined);
  if (known.length === 0 || known.length !== entries.length) {
    return undefined;
  }
  for (const entry of known) {
    recordScannerProvenance(entry);
  }
  return [...known].sort((a, b) => a.scanner.localeCompare(b.scanner));
}

/** Equal, entry by entry. A missing or empty side never matches. */
export function provenanceEquals(a: ScanProvenance | undefined, b: ScanProvenance | undefined) {
  if (!a || !b || a.length === 0 || a.length !== b.length) {
    return false;
  }
  return a.every(
    (entry, index) =>
      entry.scanner === b[index].scanner &&
      entry.version === b[index].version &&
      entry.dbBuild === b[index].dbBuild,
  );
}

/** Whether a stored scan was made by the scanner and DB build that are current now. */
export function isScanProvenanceCurrent(scan: {
  scanner: string;
  provenance?: ScanProvenance;
}): boolean {
  return provenanceEquals(scan.provenance, getCurrentProvenance(scan.scanner));
}

export function parseTrivyVersionProvenance(payload: unknown): ScannerProvenance | undefined {
  if (typeof payload !== 'object' || payload === null) {
    return undefined;
  }
  const { Version, VulnerabilityDB } = payload as {
    Version?: unknown;
    VulnerabilityDB?: { Version?: unknown; UpdatedAt?: unknown };
  };
  const version = toTrimmedString(Version);
  const updatedAt = toTrimmedString(VulnerabilityDB?.UpdatedAt);
  if (!version || !updatedAt) {
    return undefined;
  }
  const dbVersion = VulnerabilityDB?.Version;
  const dbBuild = dbVersion === undefined ? updatedAt : `v${dbVersion}@${updatedAt}`;
  return { scanner: 'trivy', version, dbBuild };
}

/** Forget Trivy's provenance after its database was downloaded or the worker was re-warmed. */
export function invalidateTrivyProvenance(): void {
  currentByProvider.delete('trivy');
}

/** Take a `trivy version` answer already read for the database status. */
export function rememberTrivyProvenance(payload: unknown): ScannerProvenance | undefined {
  const provenance = parseTrivyVersionProvenance(payload);
  if (provenance) {
    recordScannerProvenance(provenance);
  }
  return provenance;
}
