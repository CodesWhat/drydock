import { beforeEach, describe, expect, test } from 'vitest';
import {
  buildReleaseProofCacheKey,
  clearReleaseProofCache,
  getCachedReleaseProofDigest,
  RELEASE_PROOF_CACHE_MAX_ENTRIES,
  RELEASE_PROOF_CACHE_TTL_MS,
  rememberReleaseProofDigest,
} from './release-proof-cache.js';

const base = {
  registry: 'hub',
  registryUrl: 'https://registry-1.docker.io/v2',
  imageName: 'library/postgres',
  os: 'linux',
  architecture: 'amd64',
  variant: undefined as string | undefined,
  tag: '16.1.0',
};

describe('release-proof-cache', () => {
  beforeEach(() => {
    clearReleaseProofCache();
  });

  test('exposes the documented bounds', () => {
    expect(RELEASE_PROOF_CACHE_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(RELEASE_PROOF_CACHE_MAX_ENTRIES).toBe(2048);
  });

  describe('buildReleaseProofCacheKey', () => {
    test('is stable for identical input', () => {
      expect(buildReleaseProofCacheKey(base)).toBe(buildReleaseProofCacheKey({ ...base }));
    });

    test.each([
      ['registry', { registry: 'other' }],
      ['registryUrl', { registryUrl: 'https://mirror.example/v2' }],
      ['imageName', { imageName: 'library/upstream' }],
      ['os', { os: 'windows' }],
      ['architecture', { architecture: 'arm64' }],
      ['variant', { variant: 'v8' }],
      ['tag', { tag: 'v16.1.0' }],
    ])('differs when %s changes', (_name, override) => {
      expect(buildReleaseProofCacheKey({ ...base, ...override })).not.toBe(
        buildReleaseProofCacheKey(base),
      );
    });

    test('does not collide when parts shift across fields', () => {
      expect(buildReleaseProofCacheKey({ ...base, imageName: 'a', tag: 'b/c' })).not.toBe(
        buildReleaseProofCacheKey({ ...base, imageName: 'a/b', tag: 'c' }),
      );
    });
  });

  describe('hit rules', () => {
    test('misses when nothing is stored', () => {
      expect(getCachedReleaseProofDigest('k', 'sha256:a', 0)).toBeUndefined();
    });

    test('hits when the stored digest equals the target', () => {
      rememberReleaseProofDigest('k', 'sha256:a', 'sha256:a', 0);
      expect(getCachedReleaseProofDigest('k', 'sha256:a', 1)).toBe('sha256:a');
    });

    test('hits a non-matching digest only for the target it was checked against', () => {
      rememberReleaseProofDigest('k', 'sha256:other', 'sha256:a', 0);
      expect(getCachedReleaseProofDigest('k', 'sha256:a', 1)).toBe('sha256:other');
      expect(getCachedReleaseProofDigest('k', 'sha256:b', 1)).toBeUndefined();
    });

    test('does not reuse a tag whose cached digest equals a new target it was not checked for', () => {
      rememberReleaseProofDigest('k', 'sha256:b', 'sha256:a', 0);
      expect(getCachedReleaseProofDigest('k', 'sha256:b', 1)).toBeUndefined();
    });
  });

  describe('expiry', () => {
    test('expires exactly at the ttl and deletes on read', () => {
      rememberReleaseProofDigest('k', 'sha256:a', 'sha256:a', 1000);
      expect(
        getCachedReleaseProofDigest('k', 'sha256:a', 1000 + RELEASE_PROOF_CACHE_TTL_MS - 1),
      ).toBe('sha256:a');
      expect(
        getCachedReleaseProofDigest('k', 'sha256:a', 1000 + RELEASE_PROOF_CACHE_TTL_MS),
      ).toBeUndefined();
      // Deleted: a read at an earlier clock no longer finds it.
      expect(getCachedReleaseProofDigest('k', 'sha256:a', 1001)).toBeUndefined();
    });
  });

  describe('eviction', () => {
    test('never exceeds the cap and evicts the oldest inserted', () => {
      for (let i = 0; i < RELEASE_PROOF_CACHE_MAX_ENTRIES + 3; i += 1) {
        rememberReleaseProofDigest(`k${i}`, 'sha256:a', 'sha256:a', 0);
      }
      expect(getCachedReleaseProofDigest('k0', 'sha256:a', 1)).toBeUndefined();
      expect(getCachedReleaseProofDigest('k2', 'sha256:a', 1)).toBeUndefined();
      expect(getCachedReleaseProofDigest('k3', 'sha256:a', 1)).toBe('sha256:a');
      expect(
        getCachedReleaseProofDigest(`k${RELEASE_PROOF_CACHE_MAX_ENTRIES + 2}`, 'sha256:a', 1),
      ).toBe('sha256:a');
    });

    test('re-inserting a key moves it to the newest position', () => {
      for (let i = 0; i < RELEASE_PROOF_CACHE_MAX_ENTRIES; i += 1) {
        rememberReleaseProofDigest(`k${i}`, 'sha256:a', 'sha256:a', 0);
      }
      rememberReleaseProofDigest('k0', 'sha256:a', 'sha256:a', 0);
      rememberReleaseProofDigest('extra', 'sha256:a', 'sha256:a', 0);
      expect(getCachedReleaseProofDigest('k0', 'sha256:a', 1)).toBe('sha256:a');
      expect(getCachedReleaseProofDigest('k1', 'sha256:a', 1)).toBeUndefined();
    });
  });

  test('clear empties the cache', () => {
    rememberReleaseProofDigest('k', 'sha256:a', 'sha256:a', 0);
    clearReleaseProofCache();
    expect(getCachedReleaseProofDigest('k', 'sha256:a', 1)).toBeUndefined();
  });
});
