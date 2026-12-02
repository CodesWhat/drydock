/**
 * Cross-scan cache for the single-manifest lookups that prove a release tag
 * points at the watched alias digest. Only digests are cached, never release
 * counts or maturity evidence, so those are recomputed from the current tag
 * list on every scan.
 */

export const RELEASE_PROOF_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const RELEASE_PROOF_CACHE_MAX_ENTRIES = 2048;

interface ReleaseProofCacheEntry {
  digest: string;
  checkedFor: string;
  expiresAt: number;
}

export interface ReleaseProofCacheKeyParts {
  registry: string;
  registryUrl: string | undefined;
  imageName: string;
  os: string | undefined;
  architecture: string | undefined;
  variant: string | undefined;
  tag: string;
}

const cache = new Map<string, ReleaseProofCacheEntry>();

export function buildReleaseProofCacheKey(parts: ReleaseProofCacheKeyParts): string {
  return JSON.stringify([
    parts.registry,
    parts.registryUrl ?? null,
    parts.imageName,
    parts.os ?? null,
    parts.architecture ?? null,
    parts.variant ?? null,
    parts.tag,
  ]);
}

/**
 * A hit needs a live entry whose digest is the target, or that was checked
 * against this same target. A non-matching digest recorded for an older alias
 * digest is stale once the alias moves, because floating version tags move
 * together with the alias.
 */
export function getCachedReleaseProofDigest(
  key: string,
  targetDigest: string,
  now: number = Date.now(),
): string | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    cache.delete(key);
    return undefined;
  }
  if (entry.digest === targetDigest || entry.checkedFor === targetDigest) {
    return entry.digest;
  }
  return undefined;
}

export function rememberReleaseProofDigest(
  key: string,
  digest: string,
  targetDigest: string,
  now: number = Date.now(),
): void {
  // Delete first so a re-inserted key moves to the newest position.
  cache.delete(key);
  cache.set(key, { digest, checkedFor: targetDigest, expiresAt: now + RELEASE_PROOF_CACHE_TTL_MS });
  // One insert grows the map by at most one, so a single eviction restores the cap.
  if (cache.size > RELEASE_PROOF_CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value as string);
  }
}

export function clearReleaseProofCache(): void {
  cache.clear();
}
