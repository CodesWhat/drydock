import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockGetState, mockSuggestTag, mockDnsLookup } = vi.hoisted(() => ({
  mockGetState: vi.fn(),
  mockSuggestTag: vi.fn(),
  mockDnsLookup: vi.fn(),
}));

vi.mock('node:dns/promises', () => ({ lookup: mockDnsLookup }));

vi.mock('../../../registry/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../registry/index.js')>();
  return {
    ...actual,
    getState: mockGetState,
  };
});

vi.mock('../../../tag/suggest.js', () => ({
  suggest: mockSuggestTag,
}));

vi.mock('../../../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

import { ddEnvVars } from '../../../configuration/index.js';
import { validate } from '../../../model/container.js';
import Registry from '../../../registries/Registry.js';
import { createContainerFixture } from '../../../test/helpers.js';
import { requestTagSuggestionRefresh } from '../../tag-suggestion-refresh.js';
import { findNewVersion, normalizeContainer, probeManifestDigest } from './image-comparison.js';
import {
  buildReleaseProofCacheKey,
  clearReleaseProofCache,
  RELEASE_PROOF_CACHE_TTL_MS,
  rememberReleaseProofDigest,
} from './release-proof-cache.js';

function createDigestOnlyContainer(overrides: Record<string, unknown> = {}) {
  return {
    image: {
      id: 'image-1',
      registry: { name: 'hub' },
      tag: { value: 'sha256:abc123', semver: false },
      digest: { watch: true, repo: 'sha256:abc123' },
    },
    ...overrides,
  };
}

function createFloatingAliasContainer(overrides: Record<string, unknown> = {}) {
  return {
    image: {
      id: 'image-1',
      registry: { name: 'hub' },
      name: 'library/postgres',
      tag: { value: '16-alpine', semver: true, tagPrecision: 'floating' },
      digest: { watch: true, repo: 'sha256:local' },
    },
    tagFamily: 'strict',
    ...overrides,
  };
}

function createManifestLookup(version = 1) {
  return vi.fn().mockResolvedValue({
    digest: 'sha256:def456',
    created: '2026-04-01T00:00:00.000Z',
    version,
  });
}

function identityNormalizeImage<T>(image: T): T {
  return image;
}

describe('probeManifestDigest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const container = () =>
    ({
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/postgres',
        tag: { value: 'beta', semver: false },
        digest: { watch: true, repo: 'sha256:local' },
      },
    }) as never;

  test('is true while the registry serves the digest, asked of the lookup image', async () => {
    const getImageManifestDigest = vi.fn().mockResolvedValue({ digest: 'sha256:old' });
    mockGetState.mockReturnValue({
      registry: {
        hub: { match: () => true, normalizeImage: identityNormalizeImage, getImageManifestDigest },
      },
    });

    await expect(probeManifestDigest(container(), 'sha256:old')).resolves.toBe(true);

    expect(getImageManifestDigest).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'library/postgres' }),
      'sha256:old',
      {},
    );
  });

  test('is false when the registry answers 404 for the manifest', async () => {
    const getImageManifestDigest = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('manifest unknown'), { response: { status: 404 } }),
      );
    mockGetState.mockReturnValue({
      registry: {
        hub: { match: () => true, normalizeImage: identityNormalizeImage, getImageManifestDigest },
      },
    });

    await expect(probeManifestDigest(container(), 'sha256:old')).resolves.toBe(false);
  });

  test.each([
    ['a rate limit', Object.assign(new Error('429'), { response: { status: 429 } })],
    ['a server error', Object.assign(new Error('503'), { response: { status: 503 } })],
    ['a network failure', new Error('ECONNRESET')],
  ])('rejects on %s instead of reading it as a dropped manifest', async (_label, error) => {
    const getImageManifestDigest = vi.fn().mockRejectedValue(error);
    mockGetState.mockReturnValue({
      registry: {
        hub: { match: () => true, normalizeImage: identityNormalizeImage, getImageManifestDigest },
      },
    });

    await expect(probeManifestDigest(container(), 'sha256:old')).rejects.toBe(error);
  });

  test('is false when no registry is configured for the container', async () => {
    mockGetState.mockReturnValue({ registry: {} });

    await expect(probeManifestDigest(container(), 'sha256:old')).resolves.toBe(false);
  });
});

describe('image-comparison', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearReleaseProofCache();
    mockSuggestTag.mockReturnValue(null);
    mockDnsLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  });

  describe('digest-only tag traffic (#1977)', () => {
    function setup(value = 'latest', semver = false) {
      const getTags = vi.fn().mockResolvedValue(['1.2.3']);
      const getImageManifestDigest = createManifestLookup();
      const hub = {
        getTags,
        getImageManifestDigest,
        match: () => true,
        normalizeImage: identityNormalizeImage,
      };
      mockGetState.mockReturnValue({ registry: { hub } });
      const current = createFloatingAliasContainer();
      Object.assign(current.image.tag, { value, semver, tagPrecision: 'specific' });
      const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
      const scan = (extra = {}) =>
        findNewVersion(current as never, log, { useRegistryPollCache: true, ...extra });
      return { scan, current, getTags, getImageManifestDigest, log };
    }

    test.each([' Latest ', '', '  '])(
      'uses the suggestion cache for a normalized tag %j',
      async (value) => {
        const { scan, getTags, getImageManifestDigest } = setup(value);
        mockSuggestTag.mockReturnValueOnce('1.2.3');
        expect((await scan()).suggestedTag).toBe('1.2.3');
        getImageManifestDigest.mockClear();
        expect((await scan()).suggestedTag).toBe('1.2.3');
        expect(getTags).toHaveBeenCalledTimes(1);
        expect(getImageManifestDigest).toHaveBeenCalled();
      },
    );

    test('reuses only the suggestion across polls and refreshes after 24 hours', async () => {
      const { scan, getTags, getImageManifestDigest, current } = setup();
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
      try {
        mockSuggestTag.mockReturnValueOnce('1.2.3');
        expect((await scan()).suggestedTag).toBe('1.2.3');
        now.mockReturnValue(1000 + 86400000 - 1);
        getImageManifestDigest.mockClear();
        expect((await scan()).suggestedTag).toBe('1.2.3');
        expect(getImageManifestDigest).toHaveBeenCalled();
        expect(getTags).toHaveBeenCalledTimes(1);
        now.mockReturnValue(1000 + 86400000);
        expect((await scan()).suggestedTag).toBeUndefined();
        await scan();
        expect(getTags).toHaveBeenCalledTimes(2);
        Object.assign(current, { excludeTags: '^1' });
        await scan();
        await scan({ collectReleaseMaturity: true });
        await scan({ useRegistryPollCache: false });
        expect(getTags).toHaveBeenCalledTimes(5);
      } finally {
        now.mockRestore();
      }
    });

    test('still checks the manifest after a suggestion failure and retries next poll', async () => {
      const { scan, getTags, getImageManifestDigest, log } = setup();
      getTags.mockRejectedValueOnce(new Error('429'));
      const result = await scan();
      expect(result.digest).toBe('sha256:def456');
      expect(result).not.toHaveProperty('suggestedTag');
      expect(log.debug).toHaveBeenCalledWith('Tag suggestion unavailable (429)');
      expect(getImageManifestDigest).toHaveBeenCalled();
      await scan();
      expect(getTags).toHaveBeenCalledTimes(2);
    });

    test.each(['false', ' FALSE '])(
      'dd.tag.suggest=%j ignores a warm suggestion cache but still checks the digest',
      async (value) => {
        const { scan, current, getTags, getImageManifestDigest } = setup();
        mockSuggestTag.mockReturnValue('1.2.3');
        expect((await scan()).suggestedTag).toBe('1.2.3');
        expect(getTags).toHaveBeenCalledTimes(1);
        Object.assign(current, { labels: { 'dd.tag.suggest': value } });
        getImageManifestDigest.mockClear();
        const result = await scan();
        expect(result).not.toHaveProperty('suggestedTag');
        expect(result.digest).toBe('sha256:def456');
        expect(getImageManifestDigest).toHaveBeenCalled();
        expect(getTags).toHaveBeenCalledTimes(1);
      },
    );

    test('dd.tag.suggest=false skips the list on a cold cache', async () => {
      const { scan, current, getTags } = setup();
      Object.assign(current, { labels: { 'dd.tag.suggest': 'false' } });
      mockSuggestTag.mockReturnValue('1.2.3');
      expect(await scan()).not.toHaveProperty('suggestedTag');
      expect(getTags).not.toHaveBeenCalled();
    });

    test('dd.tag.suggest=true keeps the default suggestion behavior', async () => {
      const { scan, current, getTags } = setup();
      Object.assign(current, { labels: { 'dd.tag.suggest': 'true' } });
      mockSuggestTag.mockReturnValue('1.2.3');
      expect((await scan()).suggestedTag).toBe('1.2.3');
      expect(getTags).toHaveBeenCalledTimes(1);
    });

    test('dd.tag.suggest=false still lists tags when rules need them, without a suggestion', async () => {
      const { scan, current, getTags } = setup();
      Object.assign(current, { labels: { 'dd.tag.suggest': 'false' }, includeTags: '^1' });
      mockSuggestTag.mockReturnValue('1.2.3');
      const result = await scan();
      expect(getTags).toHaveBeenCalledTimes(1);
      expect(result).not.toHaveProperty('suggestedTag');
      Object.assign(current, { includeTags: undefined });
      await scan({ collectReleaseMaturity: true });
      expect(getTags).toHaveBeenCalledTimes(2);
      expect(await scan({ useRegistryPollCache: false })).not.toHaveProperty('suggestedTag');
      expect(getTags).toHaveBeenCalledTimes(3);
    });

    test('an explicit check stores its fresh suggestion for later polls', async () => {
      const { scan, getTags } = setup();
      mockSuggestTag.mockReturnValueOnce('1.3.0').mockReturnValueOnce('1.9.0');
      await scan();
      expect((await scan({ useRegistryPollCache: false })).suggestedTag).toBe('1.9.0');
      expect((await scan()).suggestedTag).toBe('1.9.0');
      expect((await scan()).suggestedTag).toBe('1.9.0');
      expect(getTags).toHaveBeenCalledTimes(2);
    });

    test('a failed explicit check leaves the cached suggestion alone', async () => {
      const { scan, getTags } = setup();
      mockSuggestTag.mockReturnValueOnce('1.3.0');
      await scan();
      getTags.mockRejectedValueOnce(new Error('429'));
      expect((await scan({ useRegistryPollCache: false })).suggestedTag).toBe('1.3.0');
      expect((await scan()).suggestedTag).toBe('1.3.0');
      expect(getTags).toHaveBeenCalledTimes(2);
    });

    test.each(['latest', ''])(
      'a recheck of tag %j still checks the digest when the tag list fails',
      async (value) => {
        const { scan, getTags, getImageManifestDigest, log } = setup(value);
        getTags.mockRejectedValueOnce(new Error('429'));
        const result = await scan({ useRegistryPollCache: false });
        expect(result.digest).toBe('sha256:def456');
        expect(result.lookupError).toBeUndefined();
        expect(result).not.toHaveProperty('suggestedTag');
        expect(getImageManifestDigest).toHaveBeenCalled();
        expect(log.debug).toHaveBeenCalledWith('Tag suggestion unavailable (429)');
      },
    );

    test('a recheck with suggestions off ignores a warm cache when the tag list fails', async () => {
      const { scan, current, getTags } = setup();
      mockSuggestTag.mockReturnValueOnce('1.3.0');
      await scan();
      Object.assign(current, { labels: { 'dd.tag.suggest': 'false' } });
      getTags.mockRejectedValueOnce(new Error('429'));
      const result = await scan({ useRegistryPollCache: false });
      expect(result.digest).toBe('sha256:def456');
      expect(result).not.toHaveProperty('suggestedTag');
    });

    test.each([
      ['an include filter', { includeTags: '^1' }, {}],
      ['release maturity', {}, { collectReleaseMaturity: true }],
      ['a version tag', { image: { tag: { value: '16', semver: true } } }, {}],
      ['another floating tag', { image: { tag: { value: 'stable', semver: false } } }, {}],
      ['digest watch off', { image: { digest: { watch: false } } }, {}],
      ['no repository digest', { image: { digest: { watch: true } } }, {}],
    ])('a recheck of a container with %s still fails on the tag list', async (_l, other, extra) => {
      const { scan, current, getTags } = setup();
      const { image, ...rest } = other as { image?: Record<string, object> };
      Object.assign(current, rest);
      for (const [key, value] of Object.entries(image ?? {})) {
        Object.assign(current.image, { [key]: value });
      }
      getTags.mockRejectedValueOnce(new Error('429'));
      await expect(scan({ useRegistryPollCache: false, ...extra })).rejects.toThrow('429');
    });

    test.each([
      ['a version tag', { image: { tag: { value: '16', semver: false } } }],
      ['an include filter', { includeTags: '^2' }],
      ['suggestions turned off', { labels: { 'dd.tag.suggest': 'false' } }],
    ])('a check of a container with %s does not fill the shared cache', async (_label, other) => {
      const { scan, current, getTags } = setup();
      mockSuggestTag.mockReturnValue('1.3.0');
      await scan();
      const original = structuredClone(current);
      mockSuggestTag.mockReturnValue(null);
      const { image, ...rest } = other as { image?: { tag: object } };
      Object.assign(current, rest);
      Object.assign(current.image.tag, image?.tag);
      await scan({ useRegistryPollCache: false });
      Object.assign(current, original, { includeTags: undefined, labels: undefined });
      expect((await scan()).suggestedTag).toBe('1.3.0');
      expect(getTags).toHaveBeenCalledTimes(2);
    });

    test('a check-all request lists once more and keeps the fresh suggestion', async () => {
      const { scan, getTags } = setup();
      mockSuggestTag.mockReturnValueOnce('1.3.0').mockReturnValueOnce('1.9.0');
      await scan();
      requestTagSuggestionRefresh();
      expect((await scan()).suggestedTag).toBe('1.9.0');
      expect((await scan()).suggestedTag).toBe('1.9.0');
      expect(getTags).toHaveBeenCalledTimes(2);
    });

    test('a rate-limited check-all keeps the cached suggestion without retrying on polls', async () => {
      const { scan, getTags } = setup();
      mockSuggestTag.mockReturnValueOnce('1.3.0');
      await scan();
      requestTagSuggestionRefresh();
      getTags.mockRejectedValueOnce(new Error('429'));
      expect((await scan()).suggestedTag).toBe('1.3.0');
      expect((await scan()).suggestedTag).toBe('1.3.0');
      expect(getTags).toHaveBeenCalledTimes(2);
    });

    test('a failed listing after the cache expired shows no suggestion and retries', async () => {
      const { scan, getTags } = setup();
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
      try {
        mockSuggestTag.mockReturnValueOnce('1.3.0');
        await scan();
        now.mockReturnValue(1000 + 86400000);
        getTags.mockRejectedValueOnce(new Error('429'));
        expect(await scan()).not.toHaveProperty('suggestedTag');
        await scan();
        expect(getTags).toHaveBeenCalledTimes(3);
      } finally {
        now.mockRestore();
      }
    });

    function holdNextListing(getTags: ReturnType<typeof vi.fn>) {
      let resolve!: (tags: string[]) => void;
      let reject!: (error: Error) => void;
      getTags.mockImplementationOnce(
        () =>
          new Promise<string[]>((onResolve, onReject) => {
            resolve = onResolve;
            reject = onReject;
          }),
      );
      return {
        resolve: (tags: string[]) => resolve(tags),
        reject: (error: Error) => reject(error),
      };
    }

    test('a poll finishing its digest check keeps a newer manual suggestion', async () => {
      const { scan, getTags, getImageManifestDigest } = setup();
      mockSuggestTag.mockImplementation((_container, tags: string[]) => tags[0]);
      const listed = Promise.withResolvers<void>();
      const digest = Promise.withResolvers<never>();
      getTags.mockResolvedValueOnce(['1.3.0']).mockResolvedValueOnce(['1.9.0']);
      getImageManifestDigest.mockImplementationOnce(() => {
        listed.resolve();
        return digest.promise;
      });
      const slow = scan();
      await listed.promise;
      expect((await scan({ useRegistryPollCache: false })).suggestedTag).toBe('1.9.0');
      digest.reject(new Error('late digest failure'));
      expect((await slow).suggestedTag).toBe('1.9.0');
    });

    test('a lookup that finishes late leaves a newer check-all result cached', async () => {
      const { scan, getTags } = setup();
      mockSuggestTag.mockImplementation((_container, tags: string[]) => tags[0]);
      const held = holdNextListing(getTags);
      const slow = scan();
      requestTagSuggestionRefresh();
      getTags.mockResolvedValueOnce(['1.9.0']);
      await scan({ useRegistryPollCache: false });
      held.resolve(['1.3.0']);
      await slow;
      expect((await scan()).suggestedTag).toBe('1.9.0');
      expect(getTags).toHaveBeenCalledTimes(2);
    });

    test.each([
      ['a recheck', () => {}],
      ['a later check-all', () => requestTagSuggestionRefresh()],
    ])('a failed refresh keeps what %s stored while it was listing', async (_label, newer) => {
      const { scan, getTags } = setup();
      mockSuggestTag.mockImplementation((_container, tags: string[]) => tags[0]);
      getTags.mockResolvedValueOnce(['1.3.0']);
      await scan();
      requestTagSuggestionRefresh();
      const held = holdNextListing(getTags);
      const slow = scan();
      newer();
      getTags.mockResolvedValueOnce(['1.9.0']);
      await scan({ useRegistryPollCache: false });
      held.reject(new Error('429'));
      expect((await slow).suggestedTag).toBe('1.9.0');
      expect((await scan()).suggestedTag).toBe('1.9.0');
      expect(getTags).toHaveBeenCalledTimes(3);
    });

    test('a failed first listing returns what a recheck stored meanwhile', async () => {
      const { scan, getTags } = setup();
      mockSuggestTag.mockImplementation((_container, tags: string[]) => tags[0]);
      const held = holdNextListing(getTags);
      const slow = scan();
      getTags.mockResolvedValueOnce(['1.9.0']);
      await scan({ useRegistryPollCache: false });
      held.reject(new Error('429'));
      expect((await slow).suggestedTag).toBe('1.9.0');
      expect((await scan()).suggestedTag).toBe('1.9.0');
      expect(getTags).toHaveBeenCalledTimes(2);
    });

    test.each([
      ['a poll', {}],
      ['another recheck', { useRegistryPollCache: false }],
    ])(
      '%s that finishes after a later recheck gives its newer suggestion',
      async (_label, slowScan) => {
        const { scan, getTags } = setup();
        mockSuggestTag.mockImplementation((_container, tags: string[]) => tags[0]);
        const held = holdNextListing(getTags);
        const slow = scan(slowScan);
        getTags.mockResolvedValueOnce(['1.9.0']);
        await scan({ useRegistryPollCache: false });
        held.resolve(['1.3.0']);
        expect((await slow).suggestedTag).toBe('1.9.0');
        expect((await scan()).suggestedTag).toBe('1.9.0');
        expect(getTags).toHaveBeenCalledTimes(2);
      },
    );

    test('a late lookup cannot replace a newer suggestion even after its cache lifetime', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { scan, getTags } = setup();
        mockSuggestTag.mockImplementation((_container, tags: string[]) => tags[0]);
        const held = holdNextListing(getTags);
        const slow = scan();
        getTags.mockResolvedValueOnce(['1.9.0']);
        await scan({ useRegistryPollCache: false });
        vi.advanceTimersByTime(25 * 60 * 60 * 1000);
        held.resolve(['1.3.0']);
        expect((await slow).suggestedTag).toBe('1.9.0');
      } finally {
        vi.useRealTimers();
      }
    });

    test('a listing older than a failed refresh is still cached, and not asked for again', async () => {
      const { scan, getTags } = setup();
      mockSuggestTag.mockImplementation((_container, tags: string[]) => tags[0]);
      getTags.mockResolvedValueOnce(['1.0.0']);
      await scan();
      const held = holdNextListing(getTags);
      const slow = scan({ useRegistryPollCache: false });
      requestTagSuggestionRefresh();
      getTags.mockRejectedValueOnce(new Error('429'));
      expect((await scan()).suggestedTag).toBe('1.0.0');
      held.resolve(['1.3.0']);
      expect((await slow).suggestedTag).toBe('1.3.0');
      expect((await scan()).suggestedTag).toBe('1.3.0');
      expect(getTags).toHaveBeenCalledTimes(3);
    });

    test('skips the list for strict pins without insight, but keeps it for loose tags and filters', async () => {
      const { scan, current, getTags } = setup('1.2.3', true);
      await scan({ pinInfoEnabled: false });
      expect(getTags).not.toHaveBeenCalled();
      await scan();
      current.tagFamily = 'loose';
      await scan({ pinInfoEnabled: false });
      expect(getTags).toHaveBeenCalledTimes(2);
      const alias = setup('stable');
      expect(await alias.scan()).not.toHaveProperty('suggestedTag');
      expect(alias.getTags).not.toHaveBeenCalled();
      Object.assign(alias.current, { includeTags: '^1' });
      await alias.scan();
      expect(alias.getTags).toHaveBeenCalledTimes(1);
    });
  });

  test('retains the remote candidate version separately from the installed alias version', async () => {
    const getImageManifestDigest = vi.fn().mockResolvedValue({
      digest: 'sha256:remote',
      version: 2,
      softwareVersion: '2026.8.2',
    });
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest', '2026.8.2']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer();
    current.image.tag.value = 'latest';
    current.image.tag.semver = false;
    Object.assign(current.image, { softwareVersion: '2026.7.5' });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await findNewVersion(current as never, log);

    expect(result).toHaveProperty('softwareVersion', '2026.8.2');
    expect(result.tag).toBe('latest');
    expect(current.image).toHaveProperty('softwareVersion', '2026.7.5');
  });

  test('leaves result.softwareVersion unset when the remote lookup carries no version label', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest: vi
            .fn()
            .mockResolvedValue({ digest: 'sha256:remote', version: 2 }),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer();
    current.image.tag.value = 'latest';
    current.image.tag.semver = false;
    Object.assign(current.image, { softwareVersion: '2026.7.5' });

    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });

    expect(result.digest).toBe('sha256:remote');
    expect(result).not.toHaveProperty('softwareVersion');
  });

  test('sets result.softwareVersion when the remote config blob arrives through a redirect', async () => {
    const instance = new Registry();
    instance.log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() } as never;
    const redirectError = Object.assign(new Error('Request failed with status code 307'), {
      response: {
        status: 307,
        headers: { location: 'https://pkg-containers.example/blobs/sha256:config?sig=abc' },
      },
    });
    instance.callRegistry = vi.fn((options: { method?: string; url: string }) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:remote' } };
      }
      if (options.url.endsWith('/blobs/sha256:config')) {
        throw redirectError;
      }
      return {
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        config: { digest: 'sha256:config' },
      };
    }) as never;
    const cdnFetch = vi
      .spyOn(instance as never, 'fetchConfigBlobWithoutCredentials')
      .mockResolvedValue({
        created: '2026-08-02T12:00:00.000Z',
        config: { Labels: { 'org.opencontainers.image.version': 'v2.0.2.5116-ls99' } },
      } as never);
    Object.assign(instance, {
      getTags: vi.fn().mockResolvedValue(['latest']),
      match: () => true,
      normalizeImage: identityNormalizeImage,
    });
    mockGetState.mockReturnValue({ registry: { hub: instance } });
    const current = createFloatingAliasContainer();
    current.image.tag.value = 'latest';
    current.image.tag.semver = false;
    Object.assign(current.image, {
      architecture: 'amd64',
      os: 'linux',
      registry: { name: 'hub', url: 'https://ghcr.io/v2' },
    });

    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });

    expect(cdnFetch).toHaveBeenCalled();
    expect(result).toHaveProperty('softwareVersion', 'v2.0.2.5116-ls99');
    expect(result).toHaveProperty('created', '2026-08-02T12:00:00.000Z');
  });

  test('records the manifest list digest beside the platform digest, and drops it when the registry gives none', async () => {
    const indexDigest = `sha256:${'1'.repeat(64)}`;
    const stateFor = (lookup: ReturnType<typeof vi.fn>) => ({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest: lookup,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    mockGetState.mockReturnValue(
      stateFor(vi.fn().mockResolvedValue({ digest: 'sha256:remote', indexDigest, version: 2 })),
    );
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const current = createFloatingAliasContainer();
    current.image.tag.value = 'latest';
    current.image.tag.semver = false;

    const first = await findNewVersion(current as never, log);
    expect(first).toMatchObject({ digest: 'sha256:remote', indexDigest });

    // A new platform digest never inherits the previous cycle's index digest.
    mockGetState.mockReturnValue(
      stateFor(vi.fn().mockResolvedValue({ digest: 'sha256:remote-2', version: 2 })),
    );
    const next = createFloatingAliasContainer();
    next.image.tag.value = 'latest';
    next.image.tag.semver = false;
    const second = await findNewVersion(next as never, log);
    expect(second.digest).toBe('sha256:remote-2');
    expect(second.indexDigest).toBeUndefined();
  });

  test.each([
    {
      tag: 'latest',
      semver: false,
      version: '2026.8.2',
      tags: ['2026.7.9', '2026.8.0', 'v2026.8.0', '2026.8.1', '2026.8.2'],
      family: '2026.8',
    },
    {
      tag: '9',
      semver: true,
      version: '9.0.2',
      tags: ['8.0.0', '9.0.0', 'v9.0.0', 'V9.0.0', '9.0.1', '9.0.2', '10.0.0'],
      family: '9',
    },
  ])(
    'discovers release evidence behind $tag without changing its deploy tag or adding requests',
    async ({ tag, semver, version, tags, family }) => {
      const lookup = vi
        .fn()
        .mockResolvedValue({ digest: 'sha256:remote', version: 2, softwareVersion: version });
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue([tag, ...tags]),
            getImageManifestDigest: lookup,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      const current = createFloatingAliasContainer();
      Object.assign(current.image.tag, { value: tag, semver });
      const result = await findNewVersion(current as never, {
        error: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
      });
      expect(result.tag).toBe(tag);
      expect(result.releaseMaturity).toEqual({ version, family, earlierReleases: 2 });
      expect(lookup).toHaveBeenCalledTimes(2);
    },
  );

  test('release evidence uses all filtered releases, including releases older than the install', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['2.0.0', '2.0.1', '2.0.2', '2.0.3', '2.0.4']),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer({
      excludeTags: '^2\\.0\\.[01]$',
      tagFamily: 'loose',
    });
    Object.assign(current.image.tag, { value: '2.0.3', tagPrecision: 'specific' });
    current.image.digest.watch = false;
    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });
    expect(result.tag).toBe('2.0.4');
    expect(result.releaseMaturity).toEqual({ version: '2.0.4', family: '2', earlierReleases: 2 });
  });

  test('release evidence preserves the strict numeric padding constraint', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['5.01.4', '5.1.5']),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer({ includeTags: '^5\\.' });
    Object.assign(current.image.tag, { value: '5.1.4', tagPrecision: 'specific' });
    current.image.digest.watch = false;
    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });
    expect(result.tag).toBe('5.1.5');
    expect(result.releaseMaturity).toEqual({ version: '5.1.5', family: '5', earlierReleases: 0 });
  });

  test('does not use installed version or a remote version outside a pinned alias track as release evidence', async () => {
    const lookup = vi
      .fn()
      .mockResolvedValue({ digest: 'sha256:remote', version: 2, softwareVersion: '10.0.2' });
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['9', '9.0.0', '9.0.1', '10.0.0', '10.0.1']),
          getImageManifestDigest: lookup,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer();
    current.image.tag.value = '9';
    Object.assign(current.image, { softwareVersion: '9.0.2' });
    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });
    expect(result.tag).toBe('9');
    expect(result.releaseMaturity).toBeUndefined();
  });

  test.each([
    {
      tag: 'latest',
      version: '2026.8.2',
      family: '2026.8',
      tags: ['2026.8.0', '2026.8.1', '2026.8.2', '2026.8.3'],
    },
    {
      tag: '2',
      version: '2.0.2',
      family: '2',
      tags: ['2.0.0', '2.0.1', '2.0.2', '2.0.3', '3.0.0'],
    },
    {
      tag: '9',
      version: '9.0.2',
      family: '9',
      tags: ['9.0.0', '9.0.1', '9.0.2', '9.0.3', '10.0.0'],
    },
  ])(
    'proves the concrete version behind unlabeled $tag by matching remote digests',
    async ({ tag, version, family, tags }) => {
      const lookup = vi.fn().mockImplementation(async (image) => ({
        digest: [tag, version].includes(image.tag.value)
          ? 'sha256:remote'
          : `sha256:${image.tag.value}`,
        version: 2,
      }));
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue([tag, ...tags]),
            getImageManifestDigest: lookup,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      const current = createFloatingAliasContainer({
        updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
      });
      Object.assign(current.image.tag, { value: tag, semver: tag !== 'latest' });
      const result = await findNewVersion(current as never, {
        error: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
      });
      expect(result.tag).toBe(tag);
      expect(current.image.tag.value).toBe(tag);
      expect(result.releaseMaturity).toEqual({ version, family, earlierReleases: 2 });
      expect(lookup.mock.calls.map(([image]) => image.tag.value).slice(2)).toEqual([
        tags[3],
        version,
      ]);
    },
  );

  test('limits alias proof lookups to eight stable tags and ignores excluded or foreign tracks', async () => {
    const lookup = vi
      .fn()
      .mockImplementation(async (image) => ({ digest: `sha256:${image.tag.value}`, version: 1 }));
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi
            .fn()
            .mockResolvedValue([
              '2',
              '3.0.99',
              '2.0.99-beta.1',
              '2.0.99-debug',
              ...Array.from({ length: 15 }, (_, i) => `2.0.${i}`),
              'v2.0.14',
            ]),
          getImageManifestDigest: lookup,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer({
      updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
      excludeTags: '^2\\.0\\.14$',
    });
    current.image.tag.value = '2';
    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });
    expect(result.releaseMaturity).toBeUndefined();
    expect(lookup.mock.calls.map(([image]) => image.tag.value)).toEqual([
      '2',
      'v2.0.14',
      '2.0.13',
      '2.0.12',
      '2.0.11',
      '2.0.10',
      '2.0.9',
      '2.0.8',
      '2.0.7',
    ]);
  });

  test.each([
    undefined,
    { maturityMode: 'mature', maturitySkipReleases: 0 },
    { maturityMode: 'all', maturitySkipReleases: 2 },
  ])('adds no alias proof requests when release counting is disabled: %j', async (updatePolicy) => {
    const lookup = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['2', '2.0.0', '2.0.1']),
          getImageManifestDigest: lookup,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer({ updatePolicy });
    current.image.tag.value = '2';
    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(result.releaseMaturity).toBeUndefined();
  });

  test('collection hints prove transformed releases through the registry lookup image and survive one failed lookup', async () => {
    const lookup = vi.fn().mockImplementation(async (image) => {
      if (image.tag.value === 'release-2.0.3') throw new Error('registry unavailable');
      return { digest: 'sha256:remote', version: 1 };
    });
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi
            .fn()
            .mockResolvedValue([
              '2',
              'release-2.0.0',
              'release-2.0.1',
              'release-2.0.2',
              'release-2.0.3',
            ]),
          getImageManifestDigest: lookup,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer({
      transformTags: '^release-(.+) => $1',
      includeTags: '^release-',
      tagFamily: 'loose',
    });
    Object.assign(current.image, {
      name: 'private/mirror',
      registry: { name: 'hub', lookupImage: 'library/upstream' },
      architecture: 'arm64',
      os: 'linux',
    });
    Object.assign(current.image.tag, { value: '2', semver: true });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const result = await findNewVersion(current as never, log, {
      collectReleaseMaturity: true,
      useRegistryPollCache: true,
    });
    expect(result.releaseMaturity).toEqual({ version: '2.0.2', family: '2', earlierReleases: 2 });
    expect(result.tag).toBe('2');
    expect(current.image.name).toBe('private/mirror');
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Release version proof lookup failed'),
    );
    expect(
      lookup.mock.calls.every(
        ([image, digest, options]) =>
          image.name === 'library/upstream' &&
          image.architecture === 'arm64' &&
          digest === undefined &&
          options.usePollCycleCache,
      ),
    ).toBe(true);
  });

  test('does not fabricate release evidence when an enabled alias has no remote digest', async () => {
    const lookup = vi.fn().mockResolvedValue({ version: 1 });
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['2', '2.0.0']),
          getImageManifestDigest: lookup,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer({
      updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
    });
    current.image.tag.value = '2';
    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(result.releaseMaturity).toBeUndefined();
  });

  test('proves uppercase-prefixed release tags using their exact registry spelling', async () => {
    const lookup = vi.fn().mockImplementation(async (image) => ({
      digest: ['9', 'V9.0.2'].includes(image.tag.value) ? 'sha256:remote' : 'sha256:other',
      version: 1,
    }));
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['9', 'V9.0.0', 'V9.0.1', 'V9.0.2', 'V9.0.3']),
          getImageManifestDigest: lookup,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer({
      updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
    });
    current.image.tag.value = '9';
    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });
    expect(result.tag).toBe('9');
    expect(result.releaseMaturity).toEqual({ version: '9.0.2', family: '9', earlierReleases: 2 });
    expect(lookup.mock.calls.map(([image]) => image.tag.value)).toEqual(['9', 'V9.0.3', 'V9.0.2']);
  });

  test('tries alternate raw tags for one canonical version without counting the release twice', async () => {
    const lookup = vi.fn().mockImplementation(async (image) => ({
      digest: ['9', 'v9.0.2'].includes(image.tag.value) ? 'sha256:remote' : 'sha256:other',
      version: 1,
    }));
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['9', '9.0.0', '9.0.1', '9.0.2', 'v9.0.2']),
          getImageManifestDigest: lookup,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer({
      updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
    });
    current.image.tag.value = '9';
    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });
    expect(result.releaseMaturity).toEqual({ version: '9.0.2', family: '9', earlierReleases: 2 });
    expect(lookup.mock.calls.map(([image]) => image.tag.value)).toEqual(['9', '9.0.2', 'v9.0.2']);
  });

  test('shares the eight-proof budget across alternate spellings and ignores duplicate raw tags', async () => {
    const aliases = [
      '9.0.9',
      'v9.0.9',
      'V9.0.9',
      '09.0.9',
      '9.00.9',
      '9.0.09',
      '09.00.9',
      '09.0.09',
      '09.00.09',
    ];
    const lookup = vi
      .fn()
      .mockImplementation(async (image) => ({ digest: `sha256:${image.tag.value}`, version: 1 }));
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest', aliases[0], ...aliases, '9.0.8']),
          getImageManifestDigest: lookup,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const current = createFloatingAliasContainer({
      updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
    });
    Object.assign(current.image.tag, { value: 'latest', semver: false });
    const result = await findNewVersion(current as never, {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    });
    expect(result.releaseMaturity).toBeUndefined();
    expect(lookup.mock.calls.map(([image]) => image.tag.value)).toEqual([
      'latest',
      ...aliases.slice(0, 8),
    ]);
  });

  test('warns and ignores invalid digest include filters', async () => {
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    await findNewVersion(createDigestOnlyContainer({ includeTags: '[invalid' }) as never, log);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Invalid regex pattern'));
    expect(getImageManifestDigest.mock.calls[0][0].tag.value).toBe('latest');
  });

  describe('digest filter pattern length boundary', () => {
    async function run(filters: { includeTags?: string; excludeTags?: string }) {
      const getImageManifestDigest = createManifestLookup();
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue(['latest', 'stable']),
            getImageManifestDigest,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
      await findNewVersion(createDigestOnlyContainer(filters) as never, log);
      return { getImageManifestDigest, log };
    }

    test('applies a 1024-character include pattern without a warning', async () => {
      const { getImageManifestDigest, log } = await run({ includeTags: 'a'.repeat(1024) });

      expect(getImageManifestDigest).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('ignores a 1025-character include pattern with a warning', async () => {
      const { getImageManifestDigest, log } = await run({ includeTags: 'a'.repeat(1025) });

      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Regex pattern exceeds maximum length of 1024'),
      );
      expect(getImageManifestDigest.mock.calls[0][0].tag.value).toBe('latest');
    });

    test('applies a 1024-character exclude pattern without a warning', async () => {
      const { getImageManifestDigest, log } = await run({ excludeTags: 'a'.repeat(1024) });

      expect(log.warn).not.toHaveBeenCalled();
      expect(getImageManifestDigest.mock.calls[0][0].tag.value).toBe('latest');
    });

    test('ignores a 1025-character exclude pattern with a warning', async () => {
      const { getImageManifestDigest, log } = await run({ excludeTags: 'a'.repeat(1025) });

      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Regex pattern exceeds maximum length of 1024'),
      );
      expect(getImageManifestDigest.mock.calls[0][0].tag.value).toBe('latest');
    });
  });

  test('applies digest exclude filters before choosing a comparison tag', async () => {
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest', 'stable']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    await findNewVersion(createDigestOnlyContainer({ excludeTags: '^latest$' }) as never, log);

    expect(getImageManifestDigest.mock.calls[0][0].tag.value).toBe('stable');
  });

  test('keeps digest-only updates idle when filtering removes every candidate tag', async () => {
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest', 'stable']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await findNewVersion(
      createDigestOnlyContainer({ includeTags: '^nonexistent$' }) as never,
      log,
    );

    expect(getImageManifestDigest).not.toHaveBeenCalled();
    expect(result).toEqual({
      tag: 'sha256:abc123',
      noUpdateReason: 'Running by digest — no tag to compare',
    });
    expect(log.debug).toHaveBeenCalledWith(
      'Digest-only image — no registry tag candidate available',
    );
  });

  test('falls back to reverse-alphabetical digest tag ordering when no latest or suggested tag exists', async () => {
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['alpha', 'beta']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    await findNewVersion(createDigestOnlyContainer() as never, log);

    expect(getImageManifestDigest.mock.calls[0][0].tag.value).toBe('beta');
  });

  test('compares strict floating aliases by digest without advancing to the next tag alias', async () => {
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['16-alpine', '16.1-alpine', '17-alpine']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await findNewVersion(createFloatingAliasContainer() as never, log);

    expect(result.tag).toBe('16-alpine');
    expect(result.digest).toBe('sha256:def456');
    expect(result.noUpdateReason).toBeUndefined();
    expect(getImageManifestDigest.mock.calls[0][0].tag.value).toBe('16-alpine');
  });

  test('passes explicit poll-cycle cache scope through registry lookups', async () => {
    const getTags = vi.fn().mockResolvedValue(['16-alpine']);
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags,
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    await findNewVersion(createFloatingAliasContainer() as never, log, {
      useRegistryPollCache: true,
    });

    expect(getTags).toHaveBeenCalledWith(expect.any(Object), { usePollCycleCache: true });
    expect(getImageManifestDigest).toHaveBeenCalledWith(expect.any(Object), undefined, {
      usePollCycleCache: true,
    });
  });

  test('sets publishedAtTrusted=true in result when provider.publishedAtIsPushDate is true', async () => {
    const publishedAt = '2026-04-01T00:00:00.000Z';
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.1.0']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockResolvedValue(publishedAt),
          publishedAtIsPushDate: true,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: false },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.publishedAt).toBe(publishedAt);
    expect(result.publishedAtTrusted).toBe(true);
  });

  test('does not set publishedAtTrusted when provider.publishedAtIsPushDate is false', async () => {
    const publishedAt = '2026-04-01T00:00:00.000Z';
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.1.0']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockResolvedValue(publishedAt),
          publishedAtIsPushDate: false,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: false },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.publishedAt).toBe(publishedAt);
    expect(result.publishedAtTrusted).toBeUndefined();
  });

  test('does not set publishedAtTrusted when publishedAtIsPushDate is absent from provider', async () => {
    const publishedAt = '2026-04-01T00:00:00.000Z';
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.1.0']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockResolvedValue(publishedAt),
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: false },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.publishedAt).toBe(publishedAt);
    expect(result.publishedAtTrusted).toBeUndefined();
  });

  test('returns current tag with a lookup error when registry is unsupported (#1591)', async () => {
    mockGetState.mockReturnValue({ registry: {} });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'unknown-registry', url: 'registry.example.com' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: false },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result).toEqual({
      tag: '1.0.0',
      lookupError: 'no configured registry matches registry.example.com',
    });
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Unsupported registry'));
  });

  test('names the registry in the lookup error when it has no url (#1591)', async () => {
    mockGetState.mockReturnValue({ registry: {} });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'unknown' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: false },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.lookupError).toBe('no configured registry matches unknown');
  });

  test('returns early with no-update reason when tag is "unknown"', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: 'unknown', semver: false },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.noUpdateReason).toBe('Running by digest — no tag to compare');
    expect(result.tag).toBe('unknown');
    expect(log.debug).toHaveBeenCalledWith(
      'Digest-only image — no tag available for version comparison',
    );
  });

  test('digest-only container skips handleDigestWatch when digest.repo is missing', async () => {
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const result = await findNewVersion(
      createDigestOnlyContainer({
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          tag: { value: 'sha256:abc123', semver: false },
          digest: { watch: true },
        },
      }) as never,
      log,
    );
    // getTags is NOT called when digest.repo is missing and digest.watch is true
    expect(getImageManifestDigest).not.toHaveBeenCalled();
    expect(result.noUpdateReason).toBe('Running by digest — no tag to compare');
  });

  test('digest-only with comparisonTag on trusted provider sets publishedAt and publishedAtTrusted', async () => {
    const publishedAt = '2026-05-01T12:00:00.000Z';
    const getImagePublishedAt = vi.fn().mockResolvedValue(publishedAt);
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt,
          publishedAtIsPushDate: true,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await findNewVersion(createDigestOnlyContainer() as never, log);

    expect(result.publishedAt).toBe(publishedAt);
    expect(result.publishedAtTrusted).toBe(true);
    expect(getImagePublishedAt).toHaveBeenCalledWith(expect.any(Object), 'latest', {
      usePollCycleCache: false,
    });
  });

  test('digest-only with comparisonTag on untrusted provider sets publishedAt but not publishedAtTrusted', async () => {
    const publishedAt = '2026-05-01T12:00:00.000Z';
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockResolvedValue(publishedAt),
          publishedAtIsPushDate: false,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await findNewVersion(createDigestOnlyContainer() as never, log);

    expect(result.publishedAt).toBe(publishedAt);
    expect(result.publishedAtTrusted).toBeUndefined();
  });

  test('digest-only with comparisonTag swallows getImagePublishedAt errors and still returns result', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockRejectedValue(new Error('registry timeout')),
          publishedAtIsPushDate: true,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await findNewVersion(createDigestOnlyContainer() as never, log);

    expect(result.publishedAt).toBeUndefined();
    expect(result.publishedAtTrusted).toBeUndefined();
    expect(result.digest).toBe('sha256:def456');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('registry timeout'));
  });

  test('digest-only with comparisonTag continues when getImagePublishedAt throws and logContainer.warn is absent', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockRejectedValue(new Error('timeout')),
        },
      },
    });
    const log = { error: vi.fn(), debug: vi.fn() } as unknown as Parameters<
      typeof findNewVersion
    >[1];

    const result = await findNewVersion(createDigestOnlyContainer() as never, log);

    expect(result.publishedAt).toBeUndefined();
    expect(result.digest).toBe('sha256:def456');
  });

  test('digest-only with comparisonTag does not set publishedAt when getImagePublishedAt returns non-string', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockResolvedValue(null),
          publishedAtIsPushDate: true,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await findNewVersion(createDigestOnlyContainer() as never, log);

    expect(result.publishedAt).toBeUndefined();
    expect(result.publishedAtTrusted).toBeUndefined();
    expect(result.digest).toBe('sha256:def456');
  });

  test('digest-only with no comparisonTag returns result without publishedAt', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest', 'stable']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockResolvedValue('2026-05-01T12:00:00.000Z'),
          publishedAtIsPushDate: true,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    // includeTags that matches nothing forces comparisonTag to be undefined
    const result = await findNewVersion(
      createDigestOnlyContainer({ includeTags: '^nonexistent$' }) as never,
      log,
    );

    expect(result.publishedAt).toBeUndefined();
    expect(result.publishedAtTrusted).toBeUndefined();
    expect(result.noUpdateReason).toBe('Running by digest — no tag to compare');
  });

  test('resolveDigestComparisonTag returns suggestTag result when no latest and suggestTag is non-null', async () => {
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['stable', 'edge']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    // suggestTag returns non-null to cover the `if (suggestedTag) { return suggestedTag }` branch
    mockSuggestTag.mockReturnValue('stable');
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    await findNewVersion(createDigestOnlyContainer() as never, log);
    // 'stable' was selected as the comparison tag (not 'edge')
    expect(getImageManifestDigest.mock.calls[0][0].tag.value).toBe('stable');
  });

  test('handleDigestWatch calls getImageManifestDigest twice for v2 manifests', async () => {
    const getImageManifestDigest = vi
      .fn()
      .mockResolvedValueOnce({
        digest: 'sha256:def456',
        created: '2026-04-01T00:00:00.000Z',
        version: 2,
      })
      .mockResolvedValueOnce({ digest: 'sha256:v2digest' });
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['latest']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const result = await findNewVersion(createDigestOnlyContainer() as never, log);
    expect(getImageManifestDigest).toHaveBeenCalledTimes(2);
    expect(result.digest).toBe('sha256:def456');
  });

  describe('multi-anchor digest comparison (#669)', () => {
    function createMultiAnchorContainer(overrides: Record<string, unknown> = {}) {
      return {
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/postgres',
          tag: { value: '16-alpine', semver: true, tagPrecision: 'floating' },
          digest: {
            watch: true,
            repo: 'sha256:anchor-a',
            repoDigests: ['sha256:anchor-a', 'sha256:anchor-b'],
          },
        },
        tagFamily: 'strict',
        ...overrides,
      };
    }

    function mockRegistry(getImageManifestDigest: ReturnType<typeof vi.fn>) {
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue(['16-alpine']),
            getImageManifestDigest,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
    }

    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    test('(b) raw match on a non-first anchor short-circuits with no normalization call and re-anchors digest.repo', async () => {
      const getImageManifestDigest = vi.fn().mockResolvedValueOnce({
        digest: 'sha256:anchor-b',
        created: '2026-04-01T00:00:00.000Z',
        version: 2,
      });
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer();

      await findNewVersion(container as never, log);

      // Only the initial remote-digest lookup happened — the raw match at
      // step 2 skips the normalize-and-compare registry call entirely.
      expect(getImageManifestDigest).toHaveBeenCalledTimes(1);
      expect(container.image.digest.value).toBe('sha256:anchor-b');
      expect(container.image.digest.repo).toBe('sha256:anchor-b');
    });

    test('(c) match only after normalizing a non-first anchor (e.g. manifest-list digest) re-anchors digest.repo', async () => {
      const getImageManifestDigest = vi
        .fn()
        .mockResolvedValueOnce({
          digest: 'sha256:platform-digest',
          created: '2026-04-01T00:00:00.000Z',
          version: 2,
        })
        .mockResolvedValueOnce({ digest: 'sha256:normalized-a' })
        .mockResolvedValueOnce({ digest: 'sha256:platform-digest' });
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer();

      await findNewVersion(container as never, log);

      expect(getImageManifestDigest).toHaveBeenCalledTimes(3);
      expect(getImageManifestDigest.mock.calls[1][1]).toBe('sha256:anchor-a');
      expect(getImageManifestDigest.mock.calls[2][1]).toBe('sha256:anchor-b');
      expect(container.image.digest.value).toBe('sha256:platform-digest');
      expect(container.image.digest.repo).toBe('sha256:anchor-b');
    });

    test('(d) genuine republish: no anchor matches, update still flagged using the first anchor normalized value', async () => {
      const getImageManifestDigest = vi
        .fn()
        .mockResolvedValueOnce({
          digest: 'sha256:new-republish',
          created: '2026-04-01T00:00:00.000Z',
          version: 2,
        })
        .mockResolvedValueOnce({ digest: 'sha256:normalized-a' })
        .mockResolvedValueOnce({ digest: 'sha256:normalized-b' });
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer();

      await findNewVersion(container as never, log);

      expect(getImageManifestDigest).toHaveBeenCalledTimes(3);
      expect(container.image.digest.value).toBe('sha256:normalized-a');
      // digest.repo is left untouched — no anchor matched, so no re-anchoring.
      expect(container.image.digest.repo).toBe('sha256:anchor-a');
    });

    test('(e) one anchor fails to normalize, a later anchor matches — comparison still succeeds', async () => {
      const getImageManifestDigest = vi
        .fn()
        .mockResolvedValueOnce({
          digest: 'sha256:target',
          created: '2026-04-01T00:00:00.000Z',
          version: 2,
        })
        .mockRejectedValueOnce(new Error('manifest unknown (404)'))
        .mockResolvedValueOnce({ digest: 'sha256:target' });
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer();

      const result = await findNewVersion(container as never, log);

      expect(getImageManifestDigest).toHaveBeenCalledTimes(3);
      expect(result.digest).toBe('sha256:target');
      expect(container.image.digest.value).toBe('sha256:target');
      expect(container.image.digest.repo).toBe('sha256:anchor-b');
    });

    test('(f) every anchor fails to normalize — findNewVersion resolves with container.error set instead of rejecting', async () => {
      const getImageManifestDigest = vi
        .fn()
        .mockResolvedValueOnce({
          digest: 'sha256:target',
          created: '2026-04-01T00:00:00.000Z',
          version: 2,
        })
        .mockRejectedValueOnce(new Error('anchor-a manifest unknown'))
        .mockRejectedValueOnce(new Error('anchor-b manifest unknown'));
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer();

      const result = await findNewVersion(container as never, log);

      expect(getImageManifestDigest).toHaveBeenCalledTimes(3);
      expect(result.lookupError).toContain('anchor-b manifest unknown');
      // getTags only returns the container's own current tag, so there is no
      // newer tag to fabricate — the tag-based result stands unchanged.
      expect(result.tag).toBe(container.image.tag.value);
    });

    test('an anchor equal to the remote index digest is a raw match: no normalize call, value takes the platform digest', async () => {
      const getImageManifestDigest = vi.fn().mockResolvedValueOnce({
        digest: 'sha256:platform',
        indexDigest: 'sha256:index-b',
        created: '2026-04-01T00:00:00.000Z',
        version: 2,
      });
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer({
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/postgres',
          tag: { value: '16-alpine', semver: true, tagPrecision: 'floating' },
          digest: {
            watch: true,
            repo: 'sha256:index-a',
            repoDigests: ['sha256:index-a', 'sha256:index-b'],
            value: 'sha256:index-b',
          },
        },
      });

      const result = await findNewVersion(container as never, log);

      expect(getImageManifestDigest).toHaveBeenCalledTimes(1);
      expect(container.image.digest.value).toBe('sha256:platform');
      expect(container.image.digest.repo).toBe('sha256:index-b');
      expect(result.digest).toBe('sha256:platform');
      expect(result.indexDigest).toBe('sha256:index-b');
      expect(result.lookupError).toBeUndefined();
    });

    test('registry-mixed RepoDigests (lscr/ghcr/docker.io) re-anchor to the index match with no ping-pong across cycles', async () => {
      const repoDigests = ['sha256:lscr-index', 'sha256:ghcr-index', 'sha256:dockerio-index'];
      const getImageManifestDigest = vi.fn().mockResolvedValue({
        digest: 'sha256:platform',
        indexDigest: 'sha256:dockerio-index',
        version: 2,
      });
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer({
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/postgres',
          tag: { value: '16-alpine', semver: true, tagPrecision: 'floating' },
          digest: { watch: true, repo: repoDigests[0], repoDigests, value: repoDigests[0] },
        },
      });

      await findNewVersion(container as never, log);
      expect(container.image.digest.repo).toBe('sha256:dockerio-index');
      await findNewVersion(container as never, log);
      expect(container.image.digest.repo).toBe('sha256:dockerio-index');

      // Raw match every cycle: only the initial remote lookup is ever made.
      expect(getImageManifestDigest).toHaveBeenCalledTimes(2);
      expect(container.image.digest.value).toBe('sha256:platform');
    });

    test('an old and a new index on one image id re-anchor to the current index and stay there', async () => {
      const getImageManifestDigest = vi.fn().mockResolvedValue({
        digest: 'sha256:platform-new',
        indexDigest: 'sha256:index-new',
        version: 2,
      });
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer({
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/postgres',
          tag: { value: '16-alpine', semver: true, tagPrecision: 'floating' },
          digest: {
            watch: true,
            repo: 'sha256:index-old',
            repoDigests: ['sha256:index-old', 'sha256:index-new'],
            value: 'sha256:index-old',
          },
        },
      });

      await findNewVersion(container as never, log);
      const firstRepo = container.image.digest.repo;
      await findNewVersion(container as never, log);

      expect(firstRepo).toBe('sha256:index-new');
      expect(container.image.digest.repo).toBe('sha256:index-new');
      expect(getImageManifestDigest).toHaveBeenCalledTimes(2);
    });

    test('every anchor failing clears the remote digest and index so the index-vs-platform comparison cannot fire', async () => {
      const getImageManifestDigest = vi
        .fn()
        .mockResolvedValueOnce({
          digest: 'sha256:platform',
          indexDigest: 'sha256:index-remote',
          version: 2,
        })
        .mockRejectedValueOnce(new Error('anchor-a unauthorized'))
        .mockRejectedValueOnce(new Error('anchor-b unauthorized'));
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer({
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/postgres',
          tag: { value: '16-alpine', semver: true, tagPrecision: 'floating' },
          digest: {
            watch: true,
            repo: 'sha256:anchor-a',
            repoDigests: ['sha256:anchor-a', 'sha256:anchor-b'],
            value: 'sha256:anchor-a',
          },
        },
      });

      const result = await findNewVersion(container as never, log);

      expect(result.lookupError).toContain('anchor-b unauthorized');
      expect(result.digest).toBeUndefined();
      expect(result.indexDigest).toBeUndefined();

      // End to end: a fresh container (no previous verdict) must not read the
      // local index digest against the remote platform digest as an update.
      const validated = validate(
        createContainerFixture({
          image: {
            id: 'image-123456789',
            registry: { name: 'registry', url: 'https://hub' },
            name: 'library/postgres',
            tag: { value: '16-alpine', semver: false },
            digest: { watch: true, repo: 'sha256:anchor-a', value: container.image.digest.value },
            architecture: 'amd64',
            os: 'linux',
          },
          result: { tag: result.tag, digest: result.digest, indexDigest: result.indexDigest },
        }),
      );
      expect(validated.updateAvailable).toBe(false);
    });

    test('every anchor failing keeps the newer tag candidate digest and index', async () => {
      const getImageManifestDigest = vi
        .fn()
        .mockResolvedValueOnce({
          digest: 'sha256:platform-16-2',
          indexDigest: 'sha256:index-16-2',
          version: 2,
        })
        .mockRejectedValueOnce(new Error('anchor-a unauthorized'))
        .mockRejectedValueOnce(new Error('anchor-b unauthorized'));
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue(['16.1.0', '16.2.0']),
            getImageManifestDigest,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      const container = createMultiAnchorContainer({
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/postgres',
          tag: { value: '16.1.0', semver: true },
          digest: {
            watch: true,
            repo: 'sha256:anchor-a',
            repoDigests: ['sha256:anchor-a', 'sha256:anchor-b'],
            value: 'sha256:anchor-a',
          },
        },
      });

      const result = await findNewVersion(container as never, log);

      expect(result.tag).toBe('16.2.0');
      expect(result.lookupError).toContain('anchor-b unauthorized');
      // The tag moved, so the candidate's own digest identity stays intact.
      expect(result.digest).toBe('sha256:platform-16-2');
      expect(result.indexDigest).toBe('sha256:index-16-2');
    });

    test('(g) legacy container with no repoDigests field falls back to single-anchor comparison unchanged', async () => {
      const getImageManifestDigest = vi
        .fn()
        .mockResolvedValueOnce({
          digest: 'sha256:new-manifest',
          created: '2026-04-01T00:00:00.000Z',
          version: 2,
        })
        .mockResolvedValueOnce({ digest: 'sha256:normalized-legacy' });
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer({
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/postgres',
          tag: { value: '16-alpine', semver: true, tagPrecision: 'floating' },
          digest: { watch: true, repo: 'sha256:legacy-anchor' },
        },
      });

      await findNewVersion(container as never, log);

      expect(getImageManifestDigest).toHaveBeenCalledTimes(2);
      expect(getImageManifestDigest.mock.calls[1][1]).toBe('sha256:legacy-anchor');
      expect(container.image.digest.value).toBe('sha256:normalized-legacy');
      expect(container.image.digest.repo).toBe('sha256:legacy-anchor');
    });

    test('(i) self-heal: a stale digest.repo absent from the fresh repoDigests list is replaced by the matching entry', async () => {
      const getImageManifestDigest = vi.fn().mockResolvedValueOnce({
        digest: 'sha256:anchor-b',
        created: '2026-04-01T00:00:00.000Z',
        version: 2,
      });
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer({
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/postgres',
          tag: { value: '16-alpine', semver: true, tagPrecision: 'floating' },
          digest: {
            watch: true,
            // Poisoned: not present anywhere in the freshly derived list below.
            repo: 'sha256:very-stale-and-foreign',
            repoDigests: ['sha256:anchor-a', 'sha256:anchor-b'],
          },
        },
      });

      await findNewVersion(container as never, log);

      expect(container.image.digest.repo).toBe('sha256:anchor-b');
      expect(container.image.digest.value).toBe('sha256:anchor-b');
    });

    test('(j) version !== 2 fallback is unchanged: digest.value takes digest.repo verbatim, repoDigests is not consulted', async () => {
      const getImageManifestDigest = vi.fn().mockResolvedValueOnce({
        digest: 'sha256:anchor-b',
        created: '2026-04-01T00:00:00.000Z',
        version: 1,
      });
      mockRegistry(getImageManifestDigest);
      const container = createMultiAnchorContainer();

      await findNewVersion(container as never, log);

      expect(getImageManifestDigest).toHaveBeenCalledTimes(1);
      expect(container.image.digest.value).toBe('sha256:anchor-a');
      expect(container.image.digest.repo).toBe('sha256:anchor-a');
    });
  });

  describe('digest watch failure degrades to container.error instead of erasing the tag result (#814, #808)', () => {
    test('digest lookup throws, a newer tag was found — findNewVersion resolves with the new tag and returns the lookup error', async () => {
      const getImageManifestDigest = vi.fn().mockRejectedValue(new Error('registry unavailable'));
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue(['1.0.0', '1.1.0', '2.0.0']),
            getImageManifestDigest,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
      const container = {
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/nginx',
          tag: { value: '1.0.0', semver: true },
          digest: { watch: true, repo: 'sha256:local' },
        },
      };

      const result = await findNewVersion(container as never, log);

      expect(result.tag).toBe('2.0.0');
      expect(result.lookupError).toBe('registry unavailable');
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('registry unavailable'));
    });

    test('digest lookup throws, no newer tag available — findNewVersion resolves with the tag unchanged and returns the lookup error', async () => {
      const getImageManifestDigest = vi.fn().mockRejectedValue(new Error('registry unavailable'));
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue(['1.0.0', '1.1.0', '2.0.0']),
            getImageManifestDigest,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
      const container = {
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/nginx',
          tag: { value: '2.0.0', semver: true },
          digest: { watch: true, repo: 'sha256:local' },
        },
      };

      const result = await findNewVersion(container as never, log);

      expect(result.tag).toBe('2.0.0');
      expect(result.lookupError).toBe('registry unavailable');
    });

    test('regression: a digest-only (sha256-pinned) container still rejects when its digest lookup fails', async () => {
      const getImageManifestDigest = vi.fn().mockRejectedValue(new Error('manifest unreachable'));
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue(['latest']),
            getImageManifestDigest,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

      await expect(findNewVersion(createDigestOnlyContainer() as never, log)).rejects.toThrow(
        'manifest unreachable',
      );
    });

    test('regression: a getTags failure still rejects findNewVersion', async () => {
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockRejectedValue(new Error('tag listing failed')),
            getImageManifestDigest: createManifestLookup(),
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
      const container = {
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/nginx',
          tag: { value: '1.0.0', semver: true },
          digest: { watch: true, repo: 'sha256:local' },
        },
      };

      await expect(findNewVersion(container as never, log)).rejects.toThrow('tag listing failed');
    });
  });

  test('sets noUpdateReason from getTagCandidates when tag is pinned-specific and digest watch is off', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.2.3', '1.2.4', '2.0.0']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.2.3', semver: true, tagPrecision: 'specific' },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.noUpdateReason).toBeDefined();
    expect(result.noUpdateReason).toContain('Pinned tag');
  });

  test('short-circuits without a registry call for a locally-built image (isLocalImage marker)', async () => {
    const getTags = vi.fn().mockResolvedValue(['1.0.0']);
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags,
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'portwing',
        tag: { value: '0.3.0-qa', semver: false },
        digest: { watch: false },
        isLocalImage: true,
      },
    };

    const result = await findNewVersion(container as never, log);

    expect(getTags).not.toHaveBeenCalled();
    expect(result.noUpdateReason).toBe(
      'Locally-built image (no repository digest) — registry not queried',
    );
    expect(result.tag).toBe('0.3.0-qa');
    expect(log.debug).toHaveBeenCalledWith(
      'Locally-built image (no repository digest) — registry not queried',
    );
  });

  test('looks up the declared upstream base for a locally-built image with an explicit lookup label', async () => {
    const getTags = vi.fn().mockResolvedValue(['1.25.0', '1.26.0']);
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags,
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub', lookupImage: 'library/nginx' },
        name: 'myapp',
        tag: { value: '1.25.0', semver: true, tagPrecision: 'specific' },
        digest: { watch: false },
        isLocalImage: true,
      },
    };

    const result = await findNewVersion(container as never, log);

    expect(getTags).toHaveBeenCalledTimes(1);
    expect(getTags.mock.calls[0][0].name).toBe('library/nginx');
    expect(result.tag).toBe('1.26.0');
    expect(result.noUpdateReason).toBeUndefined();
  });

  test('keeps the local-image short circuit when the lookup label is blank', async () => {
    const getTags = vi.fn().mockResolvedValue(['1.0.0']);
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags,
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub', lookupImage: '   ' },
        name: 'myapp',
        tag: { value: '1.0.0', semver: true },
        digest: { watch: false },
        isLocalImage: true,
      },
    };

    const result = await findNewVersion(container as never, log);

    expect(getTags).not.toHaveBeenCalled();
    expect(result.noUpdateReason).toContain('Locally-built image');
  });

  test('does not short-circuit a registry-backed container that merely lacks digest.repo', async () => {
    // Regression guard: many registry-backed fixtures don't populate digest.repo
    // (digest watching is off), so the gate must key off the explicit
    // isLocalImage marker, not digest.repo absence, or this would wrongly skip
    // the registry call for real registry-backed images too.
    const getTags = vi.fn().mockResolvedValue(['1.0.0', '2.0.0']);
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags,
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: true, tagPrecision: 'floating' },
        digest: { watch: false },
      },
    };

    await findNewVersion(container as never, log);

    expect(getTags).toHaveBeenCalledTimes(1);
  });

  test('populates result.updateInsight for a pinned specific tag when a newer same-family tag exists (#498)', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.2.3', '1.2.4', '2.0.0']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.2.3', semver: true, tagPrecision: 'specific' },
        digest: { watch: false },
      },
      tagFamily: 'strict',
    };
    const result = await findNewVersion(container as never, log);
    // The pin gate still blocks the actionable path — updateAvailable-affecting fields
    // are untouched — but the insight is surfaced as pure information.
    expect(result.tag).toBe('1.2.3');
    expect(result.updateInsight).toEqual({ tag: '2.0.0', kind: 'major' });
  });

  test('does not populate result.updateInsight when pinInfoEnabled option is false (#498)', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.2.3', '1.2.4', '2.0.0']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.2.3', semver: true, tagPrecision: 'specific' },
        digest: { watch: false },
      },
      tagFamily: 'strict',
    };
    const result = await findNewVersion(container as never, log, { pinInfoEnabled: false });
    expect(result.updateInsight).toBeUndefined();
  });

  test('specific pin + digest.watch=true detects a same-tag rebuild via digest, no semver climb (#498)', async () => {
    const getImageManifestDigest = vi.fn().mockResolvedValue({
      digest: 'sha256:newmanifest',
      created: '2026-07-01T00:00:00.000Z',
      version: 1,
    });
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.2.3', '1.2.4', '2.0.0']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.2.3', semver: true, tagPrecision: 'specific' },
        digest: { watch: true, repo: 'sha256:oldmanifest' },
      },
      tagFamily: 'strict',
    };

    const result = await findNewVersion(container as never, log);

    // The pinned tag itself is the only digest query — no semver climbing.
    expect(getImageManifestDigest.mock.calls.map(([image]) => image.tag.value)).toEqual(['1.2.3']);
    expect(result.digest).toBe('sha256:newmanifest');
    expect(result.noUpdateReason).toBeUndefined();
    expect(result.tag).toBe('1.2.3');
  });

  test('sets result.suggestedTag and result.tag from tagsCandidates on semver container', async () => {
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.0.0', '1.1.0', '2.0.0']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    mockSuggestTag.mockReturnValue('1.1.0');
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: true },
        digest: { watch: true, repo: 'sha256:local' },
      },
    };
    const result = await findNewVersion(container as never, log);
    // suggestedTag should be set by mockSuggestTag
    expect(result.suggestedTag).toBe('1.1.0');
    // tagsCandidates should include newer tags → result.tag advances
    expect(result.tag).toBeDefined();
    // digest watch should be triggered (handleDigestWatch called)
    expect(getImageManifestDigest).toHaveBeenCalled();
  });

  test('suggests the real stable tag alongside a PEP 440 nightly without disturbing the digest path (#473)', async () => {
    const actualSuggest =
      await vi.importActual<typeof import('../../../tag/suggest.js')>('../../../tag/suggest.js');
    mockSuggestTag.mockImplementation(actualSuggest.suggest);
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['2026.7.1', '2026.8.0.dev202607050315']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/homeassistant',
        tag: { value: 'latest', semver: false },
        digest: { watch: true, repo: 'sha256:local' },
      },
    };
    const result = await findNewVersion(container as never, log);
    // The real suggest() must reject the coercion-lossy nightly and offer the stable release.
    expect(result.suggestedTag).toBe('2026.7.1');
    // The suggested-tag hint is independent of the digest-comparison path: tag stays 'latest'.
    expect(result.tag).toBe('latest');
    expect(getImageManifestDigest).toHaveBeenCalled();
  });

  // #859: linuxserver/plex repro — a bare integer build-number tag ("168")
  // must never outrank a real dotted release ("1.43.3"), neither in the
  // suggested-tag badge nor in the actionable tag advanced to result.tag.
  test('watched latest tag suggests the dotted version over a bare integer and leaves the actionable tag untouched (#859)', async () => {
    const actualSuggest =
      await vi.importActual<typeof import('../../../tag/suggest.js')>('../../../tag/suggest.js');
    mockSuggestTag.mockImplementation(actualSuggest.suggest);
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['168', '1.43.3']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'linuxserver/plex',
        tag: { value: 'latest', semver: false },
        digest: { watch: true, repo: 'sha256:local' },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.suggestedTag).toBe('1.43.3');
    // No includeTags is set, so getTagCandidates never enters the recovery
    // branch — the actionable tag stays put rather than forcing an update.
    expect(result.tag).toBe('latest');
  });

  test('a permissive includeTags never lets the actionable tag advance to a bare integer over a real dotted version (#859)', async () => {
    const actualSuggest =
      await vi.importActual<typeof import('../../../tag/suggest.js')>('../../../tag/suggest.js');
    mockSuggestTag.mockImplementation(actualSuggest.suggest);
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['168', '1.43.3']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      includeTags: String.raw`^\d+(\.\d+)*$`,
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'linuxserver/plex',
        tag: { value: 'latest', semver: false },
        digest: { watch: true, repo: 'sha256:local' },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.suggestedTag).toBe('1.43.3');
    expect(result.tag).toBe('1.43.3');
    expect(result.tag).not.toBe('168');
  });

  test('digest comparison never resolves a bare integer tag over a real dotted version (#859)', async () => {
    const actualSuggest =
      await vi.importActual<typeof import('../../../tag/suggest.js')>('../../../tag/suggest.js');
    mockSuggestTag.mockImplementation(actualSuggest.suggest);
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['168', '1.43.3']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    await findNewVersion(createDigestOnlyContainer() as never, log);

    expect(getImageManifestDigest.mock.calls[0][0].tag.value).toBe('1.43.3');
  });

  test('digest comparison sorts a genuinely integer-only tag pool numerically, not lexically (#859)', async () => {
    const actualSuggest =
      await vi.importActual<typeof import('../../../tag/suggest.js')>('../../../tag/suggest.js');
    mockSuggestTag.mockImplementation(actualSuggest.suggest);
    const getImageManifestDigest = createManifestLookup();
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['9', '10']),
          getImageManifestDigest,
          match: () => true,
          normalizeImage: identityNormalizeImage,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    await findNewVersion(createDigestOnlyContainer() as never, log);

    expect(getImageManifestDigest.mock.calls[0][0].tag.value).toBe('10');
  });

  test('publishedTag falls back to container.image.tag.value when result.tag is falsy', async () => {
    const getImagePublishedAt = vi.fn().mockResolvedValue('2026-04-01T00:00:00.000Z');
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue([]),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt,
          publishedAtIsPushDate: true,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        // Empty string tag so result.tag is falsy → triggers the || fallback
        tag: { value: '', semver: false },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    // The publishedAt lookup should have been called with the fallback tag (empty string)
    expect(result.publishedAt).toBe('2026-04-01T00:00:00.000Z');
    expect(getImagePublishedAt).toHaveBeenCalled();
  });

  test('does not set publishedAt when getImagePublishedAt returns non-string', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.1.0']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockResolvedValue(null),
          publishedAtIsPushDate: true,
        },
      },
    });
    const log = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: false },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.publishedAt).toBeUndefined();
    expect(result.publishedAtTrusted).toBeUndefined();
  });

  test('logs warn and continues when getImagePublishedAt throws', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.1.0']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockRejectedValue(new Error('API error')),
        },
      },
    });
    const warnFn = vi.fn();
    const log = { error: vi.fn(), warn: warnFn, debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: false },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.publishedAt).toBeUndefined();
    expect(warnFn).toHaveBeenCalledWith(expect.stringContaining('API error'));
  });

  test('logs warn on registry auth failure so it is not silently swallowed', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.1.0']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockRejectedValue(new Error('401 Unauthorized')),
        },
      },
    });
    const warnFn = vi.fn();
    const log = { error: vi.fn(), warn: warnFn, debug: vi.fn() };
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: false },
        digest: { watch: false },
      },
    };
    const result = await findNewVersion(container as never, log);
    expect(result.publishedAt).toBeUndefined();
    expect(warnFn).toHaveBeenCalledWith(expect.stringContaining('401 Unauthorized'));
  });

  test('continues silently when getImagePublishedAt throws and logContainer.warn is absent', async () => {
    mockGetState.mockReturnValue({
      registry: {
        hub: {
          getTags: vi.fn().mockResolvedValue(['1.1.0']),
          getImageManifestDigest: createManifestLookup(),
          match: () => true,
          normalizeImage: identityNormalizeImage,
          getImagePublishedAt: vi.fn().mockRejectedValue(new Error('timeout')),
        },
      },
    });
    // Intentionally omit warn from log to exercise the false branch of typeof logContainer.warn
    const log = { error: vi.fn(), debug: vi.fn() } as unknown as Parameters<
      typeof findNewVersion
    >[1];
    const container = {
      image: {
        id: 'image-1',
        registry: { name: 'hub' },
        name: 'library/nginx',
        tag: { value: '1.0.0', semver: false },
        digest: { watch: false },
      },
    };
    // Should not throw
    const result = await findNewVersion(container as never, log);
    expect(result.publishedAt).toBeUndefined();
  });

  describe('normalizeContainer', () => {
    function createBaseContainer(registryOverrides: Record<string, unknown> = {}) {
      return {
        id: 'c1',
        name: 'test-container',
        watcher: 'docker',
        image: {
          id: 'sha256:abc',
          registry: {
            name: 'hub',
            url: 'docker.io',
            ...registryOverrides,
          },
          name: 'library/nginx',
          tag: { value: '1.25', semver: true },
          digest: { watch: false },
          architecture: 'amd64',
          os: 'linux',
        },
      };
    }

    test('normalizeContainer applies provider name canonicalization and URL normalization for a plain Docker Hub container', () => {
      // Regression guard for 594a07e8 + follow-up fix: removing normalizeImage
      // left registry.url in raw form ("docker.io") instead of the API base form.
      // The follow-up fix restores image.name canonicalization too — Hub's
      // normalizeImage adds a "library/" prefix to un-prefixed names, and without
      // it the Prometheus image_name label emits "nginx" instead of "library/nginx".
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getId: () => 'hub',
            match: () => true,
            // Faithful stub of Hub.normalizeImage semantics: adds "library/" to
            // un-prefixed names and rewrites the URL to the API base form.
            normalizeImage: (image: { name: string; registry: { url: string } }) => ({
              ...image,
              name: image.name.includes('/') ? image.name : `library/${image.name}`,
              registry: {
                ...image.registry,
                url: 'https://registry-1.docker.io/v2',
              },
            }),
          },
        },
      });

      const container = {
        ...createBaseContainer({ url: 'docker.io' }),
        image: {
          ...createBaseContainer({ url: 'docker.io' }).image,
          name: 'nginx',
        },
      };
      const result = normalizeContainer(container as never);

      expect(result.image.name).toBe('library/nginx');
      expect(result.image.registry.url).toBe('https://registry-1.docker.io/v2');
    });

    test('normalizeContainer preserves image.name when a lookup-label diverts queries to the same registry', () => {
      // Regression guard for #336 staying fixed: the lookup-label substitution
      // must not bleed back into the deploy identity (image.name).
      // In this case the deploy URL is docker.io and the hub provider also
      // matches the deploy image, so URL normalization still applies.
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getId: () => 'hub',
            match: () => true,
            normalizeImage: (image: { name: string; registry: { url: string } }) => ({
              ...image,
              registry: {
                ...image.registry,
                url: 'https://registry-1.docker.io/v2',
              },
              // Simulate what Hub.normalizeImage does for an already-namespaced name —
              // it is a no-op because the name already contains '/'.
              name: image.name.includes('/') ? image.name : `library/${image.name}`,
            }),
          },
        },
      });

      const container = {
        ...createBaseContainer({ url: 'docker.io', lookupImage: 'library/nextcloud' }),
        image: {
          ...createBaseContainer({ url: 'docker.io', lookupImage: 'library/nextcloud' }).image,
          name: 'myreg/nextcloud',
        },
      };

      const result = normalizeContainer(container as never);

      // Deploy identity name must be preserved
      expect(result.image.name).toBe('myreg/nextcloud');
      // URL is normalized because the provider also matches the deploy image
      expect(result.image.registry.url).toBe('https://registry-1.docker.io/v2');
    });

    test('normalizeContainer preserves deploy URL when lookup-label diverts to a different registry', () => {
      // Regression guard for harbor-mirror case: a container running at
      // harbor.example.com uses dd.registry.lookup.image to look up tags from
      // Docker Hub. The hub provider matches the LOOKUP image (library/traefik)
      // but NOT the deploy image (harbor.example.com). The deploy URL must not
      // be overwritten with the Hub API URL.
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getId: () => 'hub',
            // Matches the lookup image (no domain → docker.io) but NOT the deploy image
            match: (img: { registry: { url: string } }) =>
              !img.registry.url ||
              img.registry.url === 'docker.io' ||
              /docker\.io$/.test(img.registry.url),
            normalizeImage: (image: { registry: { url: string } }) => ({
              ...image,
              registry: { ...image.registry, url: 'https://registry-1.docker.io/v2' },
            }),
          },
        },
      });

      const container = {
        ...createBaseContainer({
          url: 'harbor.example.com',
          lookupImage: 'library/traefik',
        }),
        image: {
          ...createBaseContainer({ url: 'harbor.example.com' }).image,
          name: 'dockerhub-proxy/traefik',
          registry: { name: 'hub', url: 'harbor.example.com', lookupImage: 'library/traefik' },
        },
      };

      const result = normalizeContainer(container as never);

      // Deploy identity name and URL must both be preserved
      expect(result.image.name).toBe('dockerhub-proxy/traefik');
      expect(result.image.registry.url).toBe('harbor.example.com');
      // Registry name is resolved from the matched provider
      expect(result.image.registry.name).toBe('hub');
    });

    test('normalizeContainer sets registry name to unknown when no provider matches', () => {
      mockGetState.mockReturnValue({ registry: {} });

      const container = createBaseContainer({ url: 'unknown.registry.io' });
      const result = normalizeContainer(container as never);

      expect(result.image.registry.name).toBe('unknown');
    });

    test('normalizeContainer does not mutate the input container', () => {
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getId: () => 'hub',
            match: () => true,
            normalizeImage: (image: { name: string; registry: { url: string } }) => ({
              ...image,
              name: image.name.includes('/') ? image.name : `library/${image.name}`,
              registry: { ...image.registry, url: 'https://registry-1.docker.io/v2' },
            }),
          },
        },
      });

      const originalUrl = 'docker.io';
      const originalName = 'nginx';
      const container = {
        ...createBaseContainer({ url: originalUrl }),
        image: { ...createBaseContainer({ url: originalUrl }).image, name: originalName },
      };

      normalizeContainer(container as never);

      // Input must be unmodified
      expect(container.image.registry.url).toBe(originalUrl);
      expect(container.image.name).toBe(originalName);
    });

    describe('pickRegistryProvider — deterministic routing', () => {
      function makeProvider(
        id: string,
        configuration: Record<string, unknown> = {},
        matchAll = true,
      ) {
        return {
          getId: () => id,
          name: id.split('.').pop() ?? id,
          match: () => matchAll,
          normalizeImage: identityNormalizeImage,
          configuration,
        };
      }

      test('credentialed instance wins over anonymous regardless of insertion order', () => {
        // anonymous inserted first, credentialed second
        mockGetState.mockReturnValue({
          registry: {
            'ghcr.public': makeProvider('ghcr.public', {}),
            'ghcr.token': makeProvider('ghcr.token', { token: 'ghp_secret' }),
          },
        });

        const container = createBaseContainer({ url: 'ghcr.io' });
        const result = normalizeContainer(container as never);

        expect(result.image.registry.name).toBe('ghcr.token');
      });

      test('credentialed instance wins even when inserted first and anonymous second', () => {
        // credentialed first, anonymous second — order must not matter
        mockGetState.mockReturnValue({
          registry: {
            'ghcr.token': makeProvider('ghcr.token', { token: 'ghp_secret' }),
            'ghcr.public': makeProvider('ghcr.public', {}),
          },
        });

        const container = createBaseContainer({ url: 'ghcr.io' });
        const result = normalizeContainer(container as never);

        expect(result.image.registry.name).toBe('ghcr.token');
      });

      test('alphabetical tie-break when multiple anonymous instances match', () => {
        mockGetState.mockReturnValue({
          registry: {
            'ghcr.zzz': makeProvider('ghcr.zzz', {}),
            'ghcr.aaa': makeProvider('ghcr.aaa', {}),
          },
        });

        const container = createBaseContainer({ url: 'ghcr.io' });
        const result = normalizeContainer(container as never);

        // 'aaa' sorts before 'zzz' → aaa wins
        expect(result.image.registry.name).toBe('ghcr.aaa');
      });

      test('alphabetical tie-break when multiple credentialed instances match', () => {
        mockGetState.mockReturnValue({
          registry: {
            'ghcr.zzz': makeProvider('ghcr.zzz', { token: 'tok1' }),
            'ghcr.aaa': makeProvider('ghcr.aaa', { token: 'tok2' }),
          },
        });

        const container = createBaseContainer({ url: 'ghcr.io' });
        const result = normalizeContainer(container as never);

        expect(result.image.registry.name).toBe('ghcr.aaa');
      });

      test('single matching provider is returned directly without sorting', () => {
        mockGetState.mockReturnValue({
          registry: {
            'hub.public': makeProvider('hub.public', {}),
            'ghcr.public': { ...makeProvider('ghcr.public', {}), match: () => false },
          },
        });

        const container = createBaseContainer({});
        const result = normalizeContainer(container as never);

        expect(result.image.registry.name).toBe('hub.public');
      });

      test('whitespace-only token is treated as anonymous — public wins alphabetical tie-break', () => {
        // Registry with token='   ' must NOT be treated as credentialed
        mockGetState.mockReturnValue({
          registry: {
            'ghcr.aaa': makeProvider('ghcr.aaa', {}),
            'ghcr.ws': makeProvider('ghcr.ws', { token: '   ' }),
          },
        });

        const container = createBaseContainer({ url: 'ghcr.io' });
        const result = normalizeContainer(container as never);

        // Both are treated as anonymous; alphabetical tie-break picks 'aaa'
        expect(result.image.registry.name).toBe('ghcr.aaa');
      });

      test('ECR-style accesskeyid/secretaccesskey causes registry to be picked as credentialed', () => {
        mockGetState.mockReturnValue({
          registry: {
            'ecr.public': makeProvider('ecr.public', {}),
            'ecr.creds': makeProvider('ecr.creds', {
              accesskeyid: 'AKIAIOSFODNN7EXAMPLE',
              secretaccesskey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
            }),
          },
        });

        const container = createBaseContainer({ url: '123456789.dkr.ecr.us-east-1.amazonaws.com' });
        const result = normalizeContainer(container as never);

        expect(result.image.registry.name).toBe('ecr.creds');
      });
    });
  });

  describe('per-type update candidates', () => {
    function mockTags(tags: string[], manifestDigest = 'sha256:primary') {
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue(tags),
            getImageManifestDigest: vi.fn().mockResolvedValue({
              digest: manifestDigest,
              created: '2026-04-01T00:00:00.000Z',
              version: 2,
            }),
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
    }

    function createSemverContainer(overrides: Record<string, unknown> = {}, tag = '1.2.3') {
      return {
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/app',
          tag: { value: tag, semver: true, tagPrecision: 'specific' },
          digest: { watch: false },
        },
        tagFamily: 'loose',
        ...overrides,
      };
    }

    const log = () => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn() });

    test('records the best candidate per type and keeps the highest as the primary', async () => {
      mockTags(['1.2.4', '1.2.5', '1.3.0', '1.4.2', '2.0.0', '3.1.0']);
      const result = await findNewVersion(createSemverContainer() as never, log());
      expect(result.tag).toBe('3.1.0');
      expect(result.updateCandidates).toEqual({
        patch: { tag: '1.2.5', semverDiff: 'patch' },
        minor: { tag: '1.4.2', semverDiff: 'minor' },
        major: { tag: '3.1.0', semverDiff: 'major' },
      });
    });

    test('respects the running-version ceiling', async () => {
      mockTags(['1.2.5', '1.4.2', '2.0.0']);
      const result = await findNewVersion(
        createSemverContainer({ tagCeiling: 'major' }) as never,
        log(),
      );
      expect(result.tag).toBe('1.4.2');
      expect(result.updateCandidates).toEqual({
        patch: { tag: '1.2.5', semverDiff: 'patch' },
        minor: { tag: '1.4.2', semverDiff: 'minor' },
      });
    });

    test('respects running-version variables in the include filter', async () => {
      mockTags(['1.2.5', '1.4.2', '2.0.0']);
      const result = await findNewVersion(
        createSemverContainer({ includeTags: '^${major}\\.' }) as never,
        log(),
      );
      expect(result.updateCandidates).toEqual({
        patch: { tag: '1.2.5', semverDiff: 'patch' },
        minor: { tag: '1.4.2', semverDiff: 'minor' },
      });
    });

    test('respects the include and exclude filters', async () => {
      mockTags(['1.2.5-alpine', '1.2.6', '1.5.0', '2.0.0']);
      const result = await findNewVersion(
        createSemverContainer({ excludeTags: '^2\\.' }) as never,
        log(),
      );
      expect(result.updateCandidates).toEqual({
        patch: { tag: '1.2.6', semverDiff: 'patch' },
        minor: { tag: '1.5.0', semverDiff: 'minor' },
      });
    });

    test('keeps the tag family: strict family drops other suffix families', async () => {
      mockTags(['1.2.4-alpine', '1.2.5', '1.3.0-alpine', '2.0.0']);
      const result = await findNewVersion(
        createSemverContainer({ tagFamily: 'strict', includeTags: '.*' }, '1.2.3-alpine') as never,
        log(),
      );
      expect(result.updateCandidates).toEqual({
        patch: { tag: '1.2.4-alpine', semverDiff: 'patch' },
        minor: { tag: '1.3.0-alpine', semverDiff: 'minor' },
      });
    });

    test('classifies against the transformed running tag', async () => {
      mockTags(['release-1.2.4', 'release-1.3.0']);
      const result = await findNewVersion(
        createSemverContainer(
          { transformTags: '^release-(\\d+\\.\\d+\\.\\d+) => $1' },
          'release-1.2.3',
        ) as never,
        log(),
      );
      expect(result.updateCandidates).toEqual({
        patch: { tag: 'release-1.2.4', semverDiff: 'patch' },
        minor: { tag: 'release-1.3.0', semverDiff: 'minor' },
      });
    });

    test('skips rejected release lines so the next eligible tag is offered', async () => {
      mockTags(['1.2.5', '1.3.0', '1.4.0', '2.0.0', '2.1.0']);
      const result = await findNewVersion(
        createSemverContainer({ updatePolicy: { skipTags: ['major:2', 'minor:1.4'] } }) as never,
        log(),
      );
      expect(result.updateCandidates).toEqual({
        patch: { tag: '1.2.5', semverDiff: 'patch' },
        minor: { tag: '1.3.0', semverDiff: 'minor' },
      });
    });

    test('attaches the resolved digest to the primary candidate only', async () => {
      mockTags(['1.2.4', '2.0.0']);
      const container = createSemverContainer();
      container.image.digest = { watch: true, repo: 'sha256:local' } as never;
      const result = await findNewVersion(container as never, log());
      expect(result.updateCandidates?.major).toEqual({
        tag: '2.0.0',
        digest: 'sha256:primary',
        semverDiff: 'major',
      });
      expect(result.updateCandidates?.patch).toEqual({ tag: '1.2.4', semverDiff: 'patch' });
    });

    test('gives each candidate its own release-count evidence from the tag list when a policy counts releases', async () => {
      mockTags(['1.2.4', '1.2.5', '1.3.0', '1.4.2', '2.0.0', '3.1.0']);
      const container = createSemverContainer({
        updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 1 },
      });
      const result = await findNewVersion(container as never, log());
      expect(result.updateCandidates).toEqual({
        patch: {
          tag: '1.2.5',
          semverDiff: 'patch',
          releaseMaturity: { version: '1.2.5', family: '1', earlierReleases: 1 },
        },
        minor: {
          tag: '1.4.2',
          semverDiff: 'minor',
          releaseMaturity: { version: '1.4.2', family: '1', earlierReleases: 3 },
        },
        major: {
          tag: '3.1.0',
          semverDiff: 'major',
          releaseMaturity: { version: '3.1.0', family: '3', earlierReleases: 0 },
        },
      });
    });

    test('collects candidate evidence when the controller hints it, without a policy of its own', async () => {
      mockTags(['1.2.4', '1.2.5', '1.3.0', '1.4.2', '2.0.0', '3.1.0']);
      const result = await findNewVersion(createSemverContainer() as never, log(), {
        collectReleaseMaturity: true,
      });
      expect(result.updateCandidates?.patch).toEqual({
        tag: '1.2.5',
        semverDiff: 'patch',
        releaseMaturity: { version: '1.2.5', family: '1', earlierReleases: 1 },
      });
      expect(result.updateCandidates?.minor?.releaseMaturity).toEqual({
        version: '1.4.2',
        family: '1',
        earlierReleases: 3,
      });
      expect(result.updateCandidates?.major?.releaseMaturity).toEqual({
        version: '3.1.0',
        family: '3',
        earlierReleases: 0,
      });
    });

    test('collects no candidate evidence without a hint or a policy that counts releases', async () => {
      mockTags(['1.2.4', '1.2.5', '1.3.0', '1.4.2', '2.0.0', '3.1.0']);
      const unhinted = await findNewVersion(createSemverContainer() as never, log());
      const declined = await findNewVersion(createSemverContainer() as never, log(), {
        collectReleaseMaturity: false,
      });
      for (const result of [unhinted, declined]) {
        const candidates = Object.values(result.updateCandidates ?? {});
        expect(candidates.length).toBe(3);
        for (const candidate of candidates) {
          expect(candidate).not.toHaveProperty('releaseMaturity');
        }
      }
    });

    test('adds no evidence to a candidate whose release is not in the running pin, and no registry call for any', async () => {
      const lookup = vi.fn();
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue(['1.3', '2.0']),
            getImageManifestDigest: lookup,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      const container = createSemverContainer(
        {
          includeTags: '^\\d',
          updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 1 },
        },
        '1.2',
      );
      const result = await findNewVersion(container as never, log());
      const candidates = Object.values(result.updateCandidates ?? {});
      expect(candidates.length).toBeGreaterThan(0);
      for (const candidate of candidates) {
        expect(candidate).not.toHaveProperty('releaseMaturity');
      }
      expect(lookup).not.toHaveBeenCalled();
    });

    test('records no candidates for a non-semver running tag', async () => {
      mockTags(['1.0.0', '2.0.0']);
      const container = createSemverContainer({ includeTags: '^\\d' }, 'latest');
      container.image.tag.semver = false;
      const result = await findNewVersion(container as never, log());
      expect(result.updateCandidates).toBeUndefined();
    });

    test('records no candidates when only the primary update is on offer', async () => {
      mockTags(['1.2.4', '1.2.5']);
      const result = await findNewVersion(createSemverContainer() as never, log());
      expect(result.tag).toBe('1.2.5');
      expect(result.updateCandidates).toBeUndefined();
    });

    test('records no candidates when nothing is newer', async () => {
      mockTags(['1.0.0', '1.2.3']);
      const result = await findNewVersion(createSemverContainer() as never, log());
      expect(result.updateCandidates).toBeUndefined();
    });

    test('records no candidates when the running tag has no numeric version', async () => {
      mockTags(['1.2.3']);
      const container = createSemverContainer({}, 'stable');
      const result = await findNewVersion(container as never, log());
      expect(result.updateCandidates).toBeUndefined();
    });
  });

  describe('fast lane tag candidate digests', () => {
    const PLATFORM = `sha256:${'b'.repeat(64)}`;
    const INDEX = `sha256:${'e'.repeat(64)}`;
    const FAST_LANE_LABELS = { 'dd.security.fastlane': 'true' };

    function mockRegistry(manifest: unknown | Error, tags = ['1.2.4', '1.3.0']) {
      const getImageManifestDigest =
        manifest instanceof Error
          ? vi.fn().mockRejectedValue(manifest)
          : vi.fn().mockResolvedValue(manifest);
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue(tags),
            getImageManifestDigest,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      return getImageManifestDigest;
    }

    function createContainer(overrides: Record<string, unknown> = {}, digestWatch = false) {
      return {
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/app',
          tag: { value: '1.2.3', semver: true, tagPrecision: 'specific' },
          digest: digestWatch ? { watch: true, repo: 'sha256:local' } : { watch: false },
          architecture: 'amd64',
          os: 'linux',
        },
        tagFamily: 'loose',
        labels: FAST_LANE_LABELS,
        ...overrides,
      };
    }

    const log = () => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn() });

    afterEach(() => {
      delete process.env.DD_SECURITY_FASTLANE;
    });

    test('records the platform and index digests of the new tag for an opted-in container', async () => {
      const lookup = mockRegistry({ digest: PLATFORM, indexDigest: INDEX, version: 2 });
      const result = await findNewVersion(createContainer() as never, log());
      expect(result.tag).toBe('1.3.0');
      expect(result.digest).toBe(PLATFORM);
      expect(result.indexDigest).toBe(INDEX);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls[0][0].tag.value).toBe('1.3.0');
      expect(lookup.mock.calls[0][0].architecture).toBe('amd64');
    });

    test('resolves the digests once and shares them with the primary update candidate', async () => {
      const lookup = mockRegistry({ digest: PLATFORM, indexDigest: INDEX, version: 2 });
      const result = await findNewVersion(createContainer() as never, log());
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(result.updateCandidates?.minor).toEqual({
        tag: '1.3.0',
        digest: PLATFORM,
        indexDigest: INDEX,
        semverDiff: 'minor',
      });
      expect(result.updateCandidates?.patch).toEqual({ tag: '1.2.4', semverDiff: 'patch' });
    });

    test('does not record the created date, which would read as a registry-side update', async () => {
      mockRegistry({
        digest: PLATFORM,
        indexDigest: INDEX,
        created: '2026-04-01T00:00:00.000Z',
        version: 2,
      });
      const result = await findNewVersion(createContainer() as never, log());
      expect(result.created).toBeUndefined();
    });

    test('records only the platform digest on a single-arch image', async () => {
      mockRegistry({ digest: PLATFORM, version: 2 });
      const result = await findNewVersion(createContainer() as never, log());
      expect(result.digest).toBe(PLATFORM);
      expect(result).not.toHaveProperty('indexDigest');
    });

    test('is enabled by the global default as well as the label', async () => {
      process.env.DD_SECURITY_FASTLANE = 'true';
      mockRegistry({ digest: PLATFORM, indexDigest: INDEX, version: 2 });
      const result = await findNewVersion(createContainer({ labels: {} }) as never, log());
      expect(result.digest).toBe(PLATFORM);
    });

    test('makes no extra lookup for a container that is not opted in', async () => {
      const lookup = mockRegistry({ digest: PLATFORM, indexDigest: INDEX, version: 2 });
      const result = await findNewVersion(createContainer({ labels: {} }) as never, log());
      expect(lookup).not.toHaveBeenCalled();
      expect(result.digest).toBeUndefined();
      expect(result.indexDigest).toBeUndefined();
    });

    test.each([
      ['digest watch is on but the image has no repository digest', { watch: true }],
      ['the image has a repository digest but digest watch is off', { watch: false, repo: INDEX }],
    ])('still resolves the digests of the new tag when %s', async (_label, digest) => {
      const lookup = mockRegistry({ digest: PLATFORM, indexDigest: INDEX, version: 2 });
      const container = createContainer();
      container.image.digest = digest as typeof container.image.digest;
      const result = await findNewVersion(container as never, log());
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(result.digest).toBe(PLATFORM);
      expect(result.indexDigest).toBe(INDEX);
    });

    test('makes no extra lookup when digest watch already resolved the digests', async () => {
      const lookup = mockRegistry({ digest: PLATFORM, indexDigest: INDEX, version: 2 });
      await findNewVersion(createContainer({ labels: {} }, true) as never, log());
      const withoutFastLane = lookup.mock.calls.length;

      lookup.mockClear();
      const result = await findNewVersion(createContainer({}, true) as never, log());
      expect(lookup).toHaveBeenCalledTimes(withoutFastLane);
      expect(result.digest).toBe(PLATFORM);
      expect(result.indexDigest).toBe(INDEX);
    });

    test('makes no lookup when there is no newer tag', async () => {
      const lookup = mockRegistry({ digest: PLATFORM, version: 2 }, ['1.0.0', '1.2.3']);
      const result = await findNewVersion(createContainer() as never, log());
      expect(lookup).not.toHaveBeenCalled();
      expect(result.digest).toBeUndefined();
    });

    test('leaves the candidate without digests, and the update intact, when the lookup fails', async () => {
      mockRegistry(new Error('registry unavailable'));
      const logger = log();
      const result = await findNewVersion(createContainer() as never, logger);
      expect(result.tag).toBe('1.3.0');
      expect(result.digest).toBeUndefined();
      expect(result.indexDigest).toBeUndefined();
      expect(result.lookupError).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('registry unavailable'));
    });

    test('records nothing when the registry returned no real content digest', async () => {
      mockRegistry({ digest: '1.3.0', indexDigest: INDEX, version: 2 });
      const result = await findNewVersion(createContainer() as never, log());
      expect(result.digest).toBeUndefined();
      expect(result.indexDigest).toBeUndefined();
    });

    test('records nothing when the platform digest could not be tied to a verified index', async () => {
      // The registry reached the platform through a manifest list but the list digest could
      // not be verified, so it must not pass for a single-arch image.
      mockRegistry({ digest: PLATFORM, indexUnverified: true, version: 2 });
      const logger = log();
      const result = await findNewVersion(createContainer() as never, logger);
      expect(result.tag).toBe('1.3.0');
      expect(result.digest).toBeUndefined();
      expect(result.indexDigest).toBeUndefined();
      expect(result.updateCandidates?.minor).toEqual({ tag: '1.3.0', semverDiff: 'minor' });
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('1.3.0'));
    });

    test('records nothing when the platform digest does not match the entry the verified index selected', async () => {
      mockRegistry({
        digest: PLATFORM,
        indexDigest: INDEX,
        platformBindingMismatch: true,
        version: 2,
      });
      const result = await findNewVersion(createContainer() as never, log());
      expect(result.tag).toBe('1.3.0');
      expect(result.digest).toBeUndefined();
      expect(result.indexDigest).toBeUndefined();
    });

    test('digest watch still matches the local digest against the verified index when the platform digest disagrees', async () => {
      const lookup = mockRegistry({
        digest: PLATFORM,
        indexDigest: INDEX,
        platformBindingMismatch: true,
        version: 2,
      });
      const container = createContainer({}, true);
      Object.assign(container.image.digest, { repo: INDEX, value: INDEX });
      const result = await findNewVersion(container as never, log());
      // One lookup for the candidate, matched raw against the index: no anchor lookup and no
      // lookup error for an unchanged tag.
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(result.lookupError).toBeUndefined();
      expect(container.image.digest.repo).toBe(INDEX);
      expect(result.digest).toBe(PLATFORM);
      expect(result.indexDigest).toBeUndefined();
    });

    test('digest watch keeps the platform digest but never pairs it with an unbound index digest', async () => {
      mockRegistry({
        digest: PLATFORM,
        indexDigest: INDEX,
        platformBindingMismatch: true,
        version: 2,
      });
      const container = createContainer({}, true);
      const result = await findNewVersion(container as never, log());
      expect(result.digest).toBe(PLATFORM);
      expect(result).not.toHaveProperty('indexDigest');
      expect(result.updateCandidates?.minor).toEqual({
        tag: '1.3.0',
        digest: PLATFORM,
        semverDiff: 'minor',
      });
    });

    test('digest watch pairs the platform digest with the index digest when the binding matches', async () => {
      mockRegistry({ digest: PLATFORM, indexDigest: INDEX, version: 2 });
      const container = createContainer({}, true);
      const result = await findNewVersion(container as never, log());
      expect(result.digest).toBe(PLATFORM);
      expect(result.indexDigest).toBe(INDEX);
    });

    test('does not let the recorded digest switch on the release-maturity alias probe', async () => {
      const lookup = mockRegistry({ digest: PLATFORM, indexDigest: INDEX, version: 2 }, [
        '1.2',
        '1.2.4',
        '1.2.5',
        '1.3',
      ]);
      // A running tag pinned to 1.2 has no release evidence for a 1.3.0 candidate, which is
      // what sends the lookup to the alias probe over the 1.2.x tags.
      const pinned = (digestWatch: boolean) => {
        const base = createContainer({}, digestWatch);
        return createContainer(
          {
            image: { ...base.image, tag: { value: '1.2', semver: true, tagPrecision: 'specific' } },
            includeTags: '^1\\.',
            updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
          },
          digestWatch,
        );
      };
      const options = { collectReleaseMaturity: true };

      // Control: with a digest already recorded (digest watch), the alias probe does run.
      const watched = await findNewVersion(pinned(true) as never, log(), options);
      expect(watched.releaseMaturity).toBeDefined();
      const probeCalls = lookup.mock.calls.filter(([image]) =>
        ['1.2.4', '1.2.5'].includes(image.tag.value),
      );
      expect(probeCalls.length).toBeGreaterThan(0);

      // The fast lane's digest must not switch it on: one lookup, for the candidate itself.
      lookup.mockClear();
      const result = await findNewVersion(pinned(false) as never, log(), options);
      expect(result.tag).toBe('1.3');
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls[0][0].tag.value).toBe('1.3');
      expect(result.releaseMaturity).toBeUndefined();
      expect(result.digest).toBe(PLATFORM);
      expect(result.indexDigest).toBe(INDEX);
    });

    test('drops an index digest that is not a real content digest', async () => {
      mockRegistry({ digest: PLATFORM, indexDigest: 'latest', version: 2 });
      const result = await findNewVersion(createContainer() as never, log());
      expect(result.digest).toBeUndefined();
      expect(result.indexDigest).toBeUndefined();
    });
  });
  describe('relative gate tag candidate digests', () => {
    const PLATFORM = `sha256:${'b'.repeat(64)}`;

    function setup() {
      const getImageManifestDigest = vi.fn().mockResolvedValue({ digest: PLATFORM, version: 2 });
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            getTags: vi.fn().mockResolvedValue(['1.3.0']),
            getImageManifestDigest,
            match: () => true,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      return getImageManifestDigest;
    }

    function createContainer(scanStatus?: string) {
      return {
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/app',
          tag: { value: '1.2.3', semver: true, tagPrecision: 'specific' },
          digest: { watch: false },
          architecture: 'amd64',
          os: 'linux',
        },
        tagFamily: 'loose',
        ...(scanStatus ? { security: { scan: { status: scanStatus } } } : {}),
      };
    }

    const log = () => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn() });

    afterEach(() => {
      delete ddEnvVars.DD_SECURITY_GATE_RELATIVE;
    });

    test('looks up the new tag digest once when the running image scan is blocked', async () => {
      ddEnvVars.DD_SECURITY_GATE_RELATIVE = 'true';
      const lookup = setup();
      const result = await findNewVersion(createContainer('blocked') as never, log());
      expect(result.tag).toBe('1.3.0');
      expect(result.digest).toBe(PLATFORM);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls[0][0].tag.value).toBe('1.3.0');
    });

    test.each([
      ['the running image passed its scan', 'true', 'passed'],
      ['the running image has not been scanned', 'true', undefined],
      ['the relative gate is off', 'false', 'blocked'],
    ])('makes no extra lookup when %s', async (_label, relative, status) => {
      ddEnvVars.DD_SECURITY_GATE_RELATIVE = relative;
      const lookup = setup();
      const result = await findNewVersion(createContainer(status) as never, log());
      expect(lookup).not.toHaveBeenCalled();
      expect(result.digest).toBeUndefined();
    });
  });

  describe('release proof cache across scans', () => {
    const quietLog = () => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn() });
    const isProofCall = ([image]: [{ tag: { value: string } }]) => image.tag.value.includes('.');

    function setup(
      tags: string[],
      digestFor: (tag: string) => string = (tag) =>
        ['2', '2.0.2'].includes(tag) ? 'sha256:remote' : 'sha256:other',
      overrides: Record<string, unknown> = {},
    ) {
      const lookup = vi.fn().mockImplementation(async (image) => ({
        digest: digestFor(image.tag.value),
        version: 1,
      }));
      const getTags = vi.fn().mockResolvedValue(tags);
      mockGetState.mockReturnValue({
        registry: {
          hub: {
            match: () => true,
            getTags,
            getImageManifestDigest: lookup,
            normalizeImage: identityNormalizeImage,
          },
        },
      });
      const current = createFloatingAliasContainer({
        updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
        ...overrides,
      });
      current.image.tag.value = '2';
      return { lookup, getTags, current };
    }

    const proofCalls = (lookup: ReturnType<typeof vi.fn>) =>
      lookup.mock.calls.filter((call) => isProofCall(call as never));

    test('a second scan of an unchanged tag set makes no proof request and keeps the counts', async () => {
      const { lookup, current } = setup(['2', '2.0.0', '2.0.1', '2.0.2', '2.0.3']);
      const first = await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup).length).toBeGreaterThan(0);
      lookup.mockClear();
      const second = await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup)).toHaveLength(0);
      expect(first.releaseMaturity).toEqual({ version: '2.0.2', family: '2', earlierReleases: 2 });
      expect(second.releaseMaturity).toEqual(first.releaseMaturity);
    });

    test('recomputes counts from the current tag population while reusing digests', async () => {
      const { lookup, getTags, current } = setup(['2', '2.0.0', '2.0.1', '2.0.2', '2.0.3']);
      const first = await findNewVersion(current as never, quietLog());
      expect(first.releaseMaturity?.earlierReleases).toBe(2);
      lookup.mockClear();
      getTags.mockResolvedValue(['2', '2.0.0', '2.0.1', '2.0.1-a', '2.0.2', '2.0.3', '2.0.4']);
      // Tag added: 2.0.4 is new, the rest are cached, counts come from the new list.
      const added = await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup).map(([image]) => image.tag.value)).toEqual(['2.0.4']);
      expect(added.releaseMaturity?.earlierReleases).toBe(2);
      getTags.mockResolvedValue(['2', '2.0.1', '2.0.2', '2.0.3']);
      lookup.mockClear();
      // Tag removed: one fewer earlier release, no new lookups.
      const removed = await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup)).toHaveLength(0);
      expect(removed.releaseMaturity).toEqual({
        version: '2.0.2',
        family: '2',
        earlierReleases: 1,
      });
    });

    test('keeps the eight raw tag budget', async () => {
      const tags = ['2', ...Array.from({ length: 12 }, (_, i) => `2.0.${i}`)];
      const { lookup, current } = setup(tags, (tag) =>
        tag === '2' ? 'sha256:remote' : 'sha256:other',
      );
      await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup)).toHaveLength(8);
      lookup.mockClear();
      await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup)).toHaveLength(0);
    });

    test('does not read or write the cache when release counting is off', async () => {
      const { lookup, current } = setup(['2', '2.0.0', '2.0.1', '2.0.2'], undefined, {
        updatePolicy: undefined,
      });
      await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup)).toHaveLength(0);
      // Counting on later: nothing was cached, so proofs are fetched.
      await findNewVersion(current as never, quietLog(), { collectReleaseMaturity: true });
      expect(proofCalls(lookup).length).toBeGreaterThan(0);
    });

    test('does not cache a failed lookup, warns, and retries next scan', async () => {
      let fail = true;
      const { lookup, current } = setup(['2', '2.0.0', '2.0.1', '2.0.2'], () => 'sha256:remote');
      const impl = lookup.getMockImplementation() as (image: {
        tag: { value: string };
      }) => Promise<unknown>;
      lookup.mockImplementation(async (image) => {
        if (fail && image.tag.value === '2.0.2') throw new Error('registry unavailable');
        return impl(image);
      });
      const log = quietLog();
      await findNewVersion(current as never, log);
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Release version proof lookup failed'),
      );
      fail = false;
      lookup.mockClear();
      const second = await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup).map(([image]) => image.tag.value)).toContain('2.0.2');
      expect(second.releaseMaturity?.version).toBe('2.0.2');
    });

    test.each([
      ['no digest', undefined],
      ['an empty digest', ''],
    ])('does not cache a proof response with %s', async (_name, missing) => {
      const { lookup, current } = setup(['2', '2.0.0', '2.0.1', '2.0.2'], (tag) =>
        tag === '2.0.2' ? (missing as string) : tag === '2' ? 'sha256:remote' : 'sha256:other',
      );
      const first = await findNewVersion(current as never, quietLog());
      expect(first.releaseMaturity).toBeUndefined();
      lookup.mockClear();
      const second = await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup).map(([image]) => image.tag.value)).toContain('2.0.2');
      expect(second.releaseMaturity).toBeUndefined();
    });

    test('refetches after the ttl', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        const { lookup, current } = setup(['2', '2.0.0', '2.0.1', '2.0.2']);
        await findNewVersion(current as never, quietLog());
        lookup.mockClear();
        vi.setSystemTime(Date.now() + RELEASE_PROOF_CACHE_TTL_MS + 1);
        await findNewVersion(current as never, quietLog());
        expect(proofCalls(lookup).length).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
      }
    });

    test.each([
      ['os', { os: 'windows' }],
      ['architecture', { architecture: 'arm64' }],
      ['variant', { variant: 'v8' }],
      ['lookup image', { registry: { name: 'hub', lookupImage: 'library/upstream' } }],
      ['registry instance', { registry: { name: 'hub', url: 'https://mirror.example' } }],
    ])('misses when the %s changes', async (_name, imageOverride) => {
      const { lookup, current } = setup(['2', '2.0.0', '2.0.1', '2.0.2']);
      await findNewVersion(current as never, quietLog());
      lookup.mockClear();
      Object.assign(current.image, imageOverride);
      await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup).length).toBeGreaterThan(0);
    });

    test('a changed alias digest refetches non-matching tags', async () => {
      let alias = 'sha256:remote';
      const digests: Record<string, string> = { '2.0.2': 'sha256:remote' };
      const { lookup, current } = setup(['2', '2.0.0', '2.0.1', '2.0.2', '2.0.3']);
      lookup.mockImplementation(async (image) => ({
        digest: image.tag.value === '2' ? alias : (digests[image.tag.value] ?? 'sha256:other'),
        version: 1,
      }));
      await findNewVersion(current as never, quietLog());
      // The alias and the floating 2.0.3 tag move together to a digest nothing cached has.
      alias = 'sha256:new';
      digests['2.0.3'] = 'sha256:new';
      lookup.mockClear();
      const moved = await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup).map(([image]) => image.tag.value)).toContain('2.0.3');
      expect(moved.releaseMaturity?.version).toBe('2.0.3');
    });

    test('a changed alias digest refetches a tag whose cached digest equals the new target', async () => {
      let alias = 'sha256:remote';
      const { lookup, current } = setup(['2', '2.0.0', '2.0.1', '2.0.2', '2.0.3']);
      lookup.mockImplementation(async (image) => ({
        digest:
          image.tag.value === '2'
            ? alias
            : image.tag.value === '2.0.2'
              ? 'sha256:remote'
              : 'sha256:b',
        version: 1,
      }));
      await findNewVersion(current as never, quietLog());
      alias = 'sha256:b';
      lookup.mockClear();
      const moved = await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup).length).toBeGreaterThan(0);
      expect(moved.releaseMaturity?.version).toBe('2.0.3');
    });

    test('key and entry helpers line up with the lookup that is sent', async () => {
      const { lookup, current } = setup(['2', '2.0.0', '2.0.1', '2.0.2'], (tag) =>
        tag === '2' ? 'sha256:remote' : 'sha256:other',
      );
      Object.assign(current.image, { os: 'linux', architecture: 'amd64' });
      rememberReleaseProofDigest(
        buildReleaseProofCacheKey({
          registry: 'hub',
          registryUrl: undefined,
          imageName: 'library/postgres',
          os: 'linux',
          architecture: 'amd64',
          variant: undefined,
          tag: '2.0.2',
        }),
        'sha256:remote',
        'sha256:remote',
      );
      const result = await findNewVersion(current as never, quietLog());
      expect(proofCalls(lookup).map(([image]) => image.tag.value)).not.toContain('2.0.2');
      expect(result.releaseMaturity?.version).toBe('2.0.2');
    });
  });
});
