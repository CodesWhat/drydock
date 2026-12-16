/**
 * The CISA Known Exploited Vulnerabilities (KEV) catalog as Drydock holds it: a set of CVE ids
 * that the feed (`kev-feed.ts`) fills and that scan findings are checked against when a response
 * is built. Nothing is stored on the scans, so a feed refresh updates every flag without a rescan.
 *
 * This module imports nothing heavy, so the model and the API can use it without pulling in
 * the network code.
 */

/** The real feed is about 1.5 MB; anything past this is not the KEV feed. */
export const KEV_MAX_FEED_BYTES = 20 * 1024 * 1024;

const CVE_ID_PATTERN = /^CVE-\d{4}-\d{4,}$/;

let catalog: ReadonlySet<string> | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` is a CVE id of the shape the KEV feed uses. */
export function isKevCveId(value: unknown): value is string {
  return typeof value === 'string' && CVE_ID_PATTERN.test(value);
}

/**
 * Read the CVE ids out of a KEV feed document. The payload must be JSON with a `vulnerabilities`
 * array; entries without a well-formed `cveID` are dropped, and a feed left with no valid entry
 * is rejected so a broken mirror can't wipe a good catalog. Throws on any of those.
 */
export function parseKevFeed(text: string, maxBytes: number = KEV_MAX_FEED_BYTES): string[] {
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`KEV feed is larger than ${maxBytes} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('KEV feed is not valid JSON');
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.vulnerabilities)) {
    throw new Error('KEV feed has no vulnerabilities array');
  }
  const ids = new Set<string>();
  for (const entry of parsed.vulnerabilities) {
    const cveId = isRecord(entry) && typeof entry.cveID === 'string' ? entry.cveID.trim() : '';
    if (isKevCveId(cveId)) {
      ids.add(cveId);
    }
  }
  if (ids.size === 0) {
    throw new Error('KEV feed has no valid CVE entries');
  }
  return [...ids];
}

/** Replace the catalog; `undefined` clears it. */
export function setKevCatalog(ids: Iterable<string> | undefined): void {
  catalog = ids === undefined ? undefined : new Set(ids);
}

/** True once a catalog with entries is loaded. Disabled, or no feed and no cache yet: false. */
export function isKevCatalogActive(): boolean {
  return catalog !== undefined && catalog.size > 0;
}

export function isKevListed(id: unknown): boolean {
  return typeof id === 'string' && catalog?.has(id.trim().toUpperCase()) === true;
}

/** How many of `vulnerabilities` are in the catalog (0 when it isn't loaded). */
export function countKevFindings(
  vulnerabilities: ReadonlyArray<{ id?: unknown }> | undefined,
): number {
  if (!isKevCatalogActive() || !Array.isArray(vulnerabilities)) {
    return 0;
  }
  return vulnerabilities.filter((vulnerability) => isKevListed(vulnerability?.id)).length;
}

/**
 * The findings with `kev: true` set on those in the catalog. Returns the same array when the
 * catalog isn't loaded, so a disabled feed changes nothing in a response.
 */
export function annotateKevFindings<V extends { id?: unknown }>(
  vulnerabilities: V[],
): Array<V & { kev?: true }> {
  if (!isKevCatalogActive() || !Array.isArray(vulnerabilities)) {
    return vulnerabilities;
  }
  return vulnerabilities.map((vulnerability) =>
    isKevListed(vulnerability?.id) ? { ...vulnerability, kev: true as const } : vulnerability,
  );
}
