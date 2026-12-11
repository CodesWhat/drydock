import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockGetState, mockSuggestTag, mockLogWarn, mockLogDebug, mockComputeUpdateCandidates } =
  vi.hoisted(() => ({
    mockGetState: vi.fn(),
    mockSuggestTag: vi.fn(),
    mockLogWarn: vi.fn(),
    mockLogDebug: vi.fn(),
    mockComputeUpdateCandidates: vi.fn(),
  }));

vi.mock('../../../registry/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../registry/index.js')>();
  return { ...actual, getState: mockGetState };
});

vi.mock('../../../tag/suggest.js', () => ({ suggest: mockSuggestTag }));

vi.mock('../../../tag/update-candidates.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tag/update-candidates.js')>();
  mockComputeUpdateCandidates.mockImplementation(actual.computeUpdateCandidates);
  return { ...actual, computeUpdateCandidates: mockComputeUpdateCandidates };
});

vi.mock('../../../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
    warn: mockLogWarn,
    info: vi.fn(),
    debug: mockLogDebug,
    error: vi.fn(),
  },
}));

import { fullName } from '../../../model/container.js';
import { findNewVersion, normalizeContainer, probeManifestDigest } from './image-comparison.js';

function identityNormalizeImage<T>(image: T): T {
  return image;
}

function createLog() {
  return { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

function createDigestOnlyContainer(overrides: Record<string, unknown> = {}) {
  return {
    image: {
      id: 'image-1',
      registry: { name: 'hub' },
      name: 'library/app',
      tag: { value: 'sha256:abc123', semver: false },
      digest: { watch: true, repo: 'sha256:abc123' },
    },
    includeTags: undefined,
    excludeTags: undefined,
    ...overrides,
  };
}

function createSemverContainer(overrides: Record<string, unknown> = {}) {
  return {
    image: {
      id: 'image-1',
      registry: { name: 'hub' },
      name: 'library/app',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
    },
    tagFamily: 'strict',
    ...overrides,
  };
}

function createFloatingContainer(overrides: Record<string, unknown> = {}) {
  return {
    image: {
      id: 'image-1',
      registry: { name: 'hub' },
      name: 'library/app',
      tag: { value: 'latest', semver: false },
      digest: { watch: true, repo: 'sha256:local' },
    },
    tagFamily: 'strict',
    ...overrides,
  };
}

function registerProvider(provider: Record<string, unknown>) {
  const fullProvider = { match: () => true, normalizeImage: identityNormalizeImage, ...provider };
  mockGetState.mockReturnValue({ registry: { hub: fullProvider } });
  return fullProvider as any;
}

describe('image comparison mutation pins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSuggestTag.mockReturnValue(null);
  });

  describe('digest-only comparison tag selection', () => {
    function digestOnlyProvider(tags: string[]) {
      return registerProvider({
        getTags: vi.fn().mockResolvedValue(tags),
        getImageManifestDigest: vi.fn().mockResolvedValue({ digest: 'sha256:new', version: 1 }),
      });
    }

    test('drops empty, sha-prefixed and .sig tags but keeps look-alikes', async () => {
      const provider = digestOnlyProvider([
        '',
        'sha256-aaaa',
        'shaker',
        'v1.sig',
        'beta',
        'alpha',
        'my-sha',
        '.sigx',
      ]);

      await findNewVersion(createDigestOnlyContainer() as never, createLog());

      const [, filteredTags] = mockSuggestTag.mock.calls[0];
      expect(filteredTags).toEqual(['beta', 'alpha', 'my-sha', '.sigx']);
      // Nothing suggested, so the highest tag by reverse locale order is the one looked up.
      expect(provider.getImageManifestDigest.mock.calls[0][0].tag.value).toBe('my-sha');
    });

    test('keeps a non-sha tag that ends in .sigx and drops one that ends in .sig', async () => {
      digestOnlyProvider(['a.sig', 'b.sigx']);

      await findNewVersion(createDigestOnlyContainer() as never, createLog());

      expect(mockSuggestTag.mock.calls[0][1]).toEqual(['b.sigx']);
    });

    test('does nothing when every tag is filtered out', async () => {
      const provider = digestOnlyProvider(['', 'sha256-aaaa', 'x.sig']);
      mockSuggestTag.mockReturnValue('bogus');
      const log = createLog();

      const result = await findNewVersion(createDigestOnlyContainer() as never, log);

      expect(mockSuggestTag).not.toHaveBeenCalled();
      expect(provider.getImageManifestDigest).not.toHaveBeenCalled();
      expect(result.digest).toBeUndefined();
    });

    test('asks the suggester about the floating latest tag, not a semver one', async () => {
      digestOnlyProvider(['beta', 'alpha']);
      const container = createDigestOnlyContainer({ includeTags: '^b', excludeTags: 'x$' });

      await findNewVersion(container as never, createLog());

      const [suggestContainer] = mockSuggestTag.mock.calls[0];
      expect(suggestContainer.image.tag).toEqual({
        value: 'latest',
        semver: false,
      });
      expect(suggestContainer.includeTags).toBe('^b');
      expect(suggestContainer.excludeTags).toBe('x$');
    });

    test('prefers a literal latest tag over the suggester', async () => {
      const provider = digestOnlyProvider(['beta', 'LATEST']);
      mockSuggestTag.mockReturnValue('beta');

      await findNewVersion(createDigestOnlyContainer() as never, createLog());

      expect(mockSuggestTag).not.toHaveBeenCalled();
      expect(provider.getImageManifestDigest.mock.calls[0][0].tag.value).toBe('LATEST');
    });

    test('uses the suggested tag when there is no latest', async () => {
      const provider = digestOnlyProvider(['beta', 'alpha']);
      mockSuggestTag.mockReturnValue('alpha');

      await findNewVersion(createDigestOnlyContainer() as never, createLog());

      expect(provider.getImageManifestDigest.mock.calls[0][0].tag.value).toBe('alpha');
    });

    test('applies the include and exclude filters before choosing', async () => {
      digestOnlyProvider(['v1', 'v2', 'beta-1', 'beta-2']);
      const container = createDigestOnlyContainer({ includeTags: '^beta', excludeTags: '2$' });

      await findNewVersion(container as never, createLog());

      expect(mockSuggestTag.mock.calls[0][1]).toEqual(['beta-1']);
    });
  });

  describe('digest watch bookkeeping', () => {
    test('leaves softwareVersion off the result when the manifest has none', async () => {
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['latest']),
        getImageManifestDigest: vi.fn().mockResolvedValue({ digest: 'sha256:remote', version: 1 }),
      });

      const result = await findNewVersion(createFloatingContainer() as never, createLog());

      expect('softwareVersion' in result).toBe(false);
    });

    test('records softwareVersion when the manifest has one', async () => {
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['latest']),
        getImageManifestDigest: vi
          .fn()
          .mockResolvedValue({ digest: 'sha256:remote', version: 1, softwareVersion: '3.2.1' }),
      });

      const result = await findNewVersion(createFloatingContainer() as never, createLog());

      expect(result.softwareVersion).toBe('3.2.1');
    });

    test('falls back to the single repo anchor when repoDigests is empty', async () => {
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['latest']),
        getImageManifestDigest: vi.fn().mockResolvedValue({ digest: 'sha256:remote', version: 2 }),
      });
      const container = createFloatingContainer();
      Object.assign(container.image.digest, { repo: 'sha256:remote', repoDigests: [] });
      const log = createLog();

      const result = await findNewVersion(container as never, log);

      expect(result.lookupError).toBeUndefined();
      expect(log.warn).not.toHaveBeenCalled();
      expect((container.image.digest as any).value).toBe('sha256:remote');
      expect(container.image.digest.repo).toBe('sha256:remote');
    });

    test('falls back to the single repo anchor when repoDigests is absent', async () => {
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['latest']),
        getImageManifestDigest: vi.fn().mockResolvedValue({ digest: 'sha256:remote', version: 2 }),
      });
      const container = createFloatingContainer();
      container.image.digest.repo = 'sha256:remote';
      const log = createLog();

      const result = await findNewVersion(container as never, log);

      expect(result.lookupError).toBeUndefined();
      expect((container.image.digest as any).value).toBe('sha256:remote');
    });

    test('matches any listed anchor against the remote platform digest without a second lookup', async () => {
      const getImageManifestDigest = vi
        .fn()
        .mockResolvedValue({ digest: 'sha256:remote', version: 2 });
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['latest']),
        getImageManifestDigest,
      });
      const container = createFloatingContainer();
      Object.assign(container.image.digest, {
        repoDigests: ['sha256:stale', 'sha256:remote'],
      });

      await findNewVersion(container as never, createLog());

      expect(getImageManifestDigest).toHaveBeenCalledTimes(1);
      expect(container.image.digest.repo).toBe('sha256:remote');
    });

    test('matches an anchor equal to the remote index digest of a multi-arch image', async () => {
      const getImageManifestDigest = vi.fn().mockResolvedValue({
        digest: 'sha256:platform',
        indexDigest: 'sha256:index',
        version: 2,
      });
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['latest']),
        getImageManifestDigest,
      });
      const container = createFloatingContainer();
      Object.assign(container.image.digest, { repoDigests: ['sha256:index'] });

      const result = await findNewVersion(container as never, createLog());

      expect(getImageManifestDigest).toHaveBeenCalledTimes(1);
      expect((container.image.digest as any).value).toBe('sha256:platform');
      expect(container.image.digest.repo).toBe('sha256:index');
      expect(result.indexDigest).toBe('sha256:index');
    });

    test('does not match an anchor against a missing index digest', async () => {
      const getImageManifestDigest = vi
        .fn()
        .mockResolvedValueOnce({ digest: 'sha256:platform', version: 2 })
        .mockResolvedValue({ digest: 'sha256:other', version: 2 });
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['latest']),
        getImageManifestDigest,
      });
      const container = createFloatingContainer();
      Object.assign(container.image.digest, { repoDigests: ['sha256:undefined-look-alike'] });

      await findNewVersion(container as never, createLog());

      // No raw match, so the anchor was normalized through a second registry call.
      expect(getImageManifestDigest).toHaveBeenCalledTimes(2);
      expect((container.image.digest as any).value).toBe('sha256:other');
    });
  });

  describe('result shape for a plain tag update', () => {
    function registerSemverRegistry(extra: Record<string, unknown> = {}) {
      return registerProvider({
        getTags: vi.fn().mockResolvedValue(['1.0.0', '1.1.0']),
        getImageManifestDigest: vi.fn(),
        ...extra,
      });
    }

    test('carries only the tag and its release maturity when nothing else applies', async () => {
      registerSemverRegistry();

      const result = await findNewVersion(createSemverContainer() as never, createLog());

      expect(Object.keys(result).sort()).toEqual(['releaseMaturity', 'tag']);
      expect(result.tag).toBe('1.1.0');
    });

    test('carries only the tag when a floating tag has no release maturity evidence', async () => {
      registerSemverRegistry({ getTags: vi.fn().mockResolvedValue(['latest']) });
      const container = createFloatingContainer();
      container.image.digest = { watch: false } as never;

      const result = await findNewVersion(container as never, createLog());

      expect(result).toStrictEqual({ tag: 'latest' });
    });

    test('records a tag filter error and nothing else for an invalid include filter', async () => {
      registerSemverRegistry();
      const container = createSemverContainer({ includeTags: '(' });

      const result = await findNewVersion(container as never, createLog());

      expect(typeof result.lookupError).toBe('string');
      expect(result.tag).toBe('1.0.0');
    });

    test('looks up the publish date of the newer tag, not the running one', async () => {
      const getImagePublishedAt = vi.fn().mockResolvedValue('2026-01-02T03:04:05.000Z');
      registerSemverRegistry({ getImagePublishedAt });

      const result = await findNewVersion(createSemverContainer() as never, createLog());

      expect(getImagePublishedAt).toHaveBeenCalledTimes(1);
      expect(getImagePublishedAt.mock.calls[0][1]).toBe('1.1.0');
      expect(result.publishedAt).toBe('2026-01-02T03:04:05.000Z');
    });

    test('does not warn when the registry has no publish date lookup', async () => {
      registerSemverRegistry();
      const log = createLog();

      await findNewVersion(createSemverContainer() as never, log);

      expect(log.warn).not.toHaveBeenCalled();
    });

    test('warns, but still returns the tag, when the publish date lookup fails', async () => {
      registerSemverRegistry({
        getImagePublishedAt: vi.fn().mockRejectedValue(new Error('boom')),
      });
      const log = createLog();

      const result = await findNewVersion(createSemverContainer() as never, log);

      expect(result.tag).toBe('1.1.0');
      expect(log.warn).toHaveBeenCalledWith('Remote publish date lookup failed (boom)');
    });
  });

  describe('per-type update candidates', () => {
    const THREE_LINES = ['2.0.0', '1.2.0', '1.1.1', '1.0.0'];

    test('computes candidates only for a semver tag with candidates, and records them', async () => {
      registerProvider({
        getTags: vi.fn().mockResolvedValue(THREE_LINES),
        getImageManifestDigest: vi.fn(),
      });

      const result = await findNewVersion(createSemverContainer() as never, createLog());

      expect(mockComputeUpdateCandidates).toHaveBeenCalledTimes(1);
      expect(mockComputeUpdateCandidates.mock.calls[0].slice(0, 2)).toEqual([
        expect.arrayContaining(['2.0.0']),
        '1.0.0',
      ]);
      expect(mockComputeUpdateCandidates.mock.calls[0][3]).toEqual({
        tag: '2.0.0',
        digest: undefined,
      });
      expect(result.updateCandidates).toBeDefined();
    });

    test('does not compute candidates for a non-semver tag even when include filters yield some', async () => {
      registerProvider({
        getTags: vi.fn().mockResolvedValue(THREE_LINES),
        getImageManifestDigest: vi.fn(),
      });
      const container = createSemverContainer({
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/app',
          tag: { value: 'stable', semver: false },
          digest: { watch: false },
        },
        includeTags: '^\\d+\\.\\d+\\.\\d+$',
      });

      const result = await findNewVersion(container as never, createLog());

      expect(mockComputeUpdateCandidates).not.toHaveBeenCalled();
      expect('updateCandidates' in result).toBe(false);
    });

    test('does not compute candidates when a semver tag has no candidates', async () => {
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['1.0.0']),
        getImageManifestDigest: vi.fn(),
      });

      const result = await findNewVersion(createSemverContainer() as never, createLog());

      expect(mockComputeUpdateCandidates).not.toHaveBeenCalled();
      expect('updateCandidates' in result).toBe(false);
    });

    test('leaves updateCandidates off when the computation offers none', async () => {
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['1.0.0', '1.0.1']),
        getImageManifestDigest: vi.fn(),
      });
      mockComputeUpdateCandidates.mockReturnValueOnce(undefined);

      const result = await findNewVersion(createSemverContainer() as never, createLog());

      expect(mockComputeUpdateCandidates).toHaveBeenCalledTimes(1);
      expect('updateCandidates' in result).toBe(false);
    });

    test('passes the resolved digest of the primary candidate along', async () => {
      registerProvider({
        getTags: vi.fn().mockResolvedValue(THREE_LINES),
        getImageManifestDigest: vi.fn().mockResolvedValue({ digest: 'sha256:new', version: 1 }),
      });
      const container = createSemverContainer();
      container.image.digest = { watch: true, repo: 'sha256:local' } as never;

      await findNewVersion(container as never, createLog());

      expect(mockComputeUpdateCandidates.mock.calls[0][3]).toEqual({
        tag: '2.0.0',
        digest: 'sha256:new',
      });
    });
  });

  describe('probeManifestDigest', () => {
    const container = () =>
      ({
        image: {
          id: 'image-1',
          registry: { name: 'hub' },
          name: 'library/app',
          tag: { value: 'beta', semver: false },
          digest: { watch: true, repo: 'sha256:local' },
        },
      }) as never;

    test('rethrows a nullish rejection untouched instead of crashing on it', async () => {
      registerProvider({ getImageManifestDigest: vi.fn().mockRejectedValue(undefined) });

      await expect(probeManifestDigest(container(), 'sha256:old')).rejects.toBeUndefined();
    });

    test('rethrows a null rejection untouched', async () => {
      registerProvider({ getImageManifestDigest: vi.fn().mockRejectedValue(null) });

      await expect(probeManifestDigest(container(), 'sha256:old')).rejects.toBeNull();
    });

    test('rethrows a rejection that has no response', async () => {
      const failure = new Error('timeout');
      registerProvider({ getImageManifestDigest: vi.fn().mockRejectedValue(failure) });

      await expect(probeManifestDigest(container(), 'sha256:old')).rejects.toBe(failure);
    });

    test('rethrows a non-404 response status', async () => {
      const failure = Object.assign(new Error('rate limited'), { response: { status: 429 } });
      registerProvider({ getImageManifestDigest: vi.fn().mockRejectedValue(failure) });

      await expect(probeManifestDigest(container(), 'sha256:old')).rejects.toBe(failure);
    });
  });

  describe('digest watch gating', () => {
    test('does not look up a digest when watching but no local digest is known', async () => {
      const getImageManifestDigest = vi.fn();
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['1.0.0']),
        getImageManifestDigest,
      });
      const container = createSemverContainer();
      container.image.digest = { watch: true } as never;

      const result = await findNewVersion(container as never, createLog());

      expect(getImageManifestDigest).not.toHaveBeenCalled();
      expect(result.digest).toBeUndefined();
    });

    test('does not look up a digest when a local digest is known but watching is off', async () => {
      const getImageManifestDigest = vi.fn();
      registerProvider({
        getTags: vi.fn().mockResolvedValue(['1.0.0']),
        getImageManifestDigest,
      });
      const container = createSemverContainer();
      container.image.digest = { watch: false, repo: 'sha256:local' } as never;

      await findNewVersion(container as never, createLog());

      expect(getImageManifestDigest).not.toHaveBeenCalled();
    });
  });

  describe('normalizeContainer provider routing', () => {
    function makeProvider(
      id: string,
      options: { configuration?: Record<string, unknown>; matches?: boolean } = {},
    ) {
      return {
        getId: vi.fn(() => id),
        name: id.split('.').pop() ?? id,
        match: () => options.matches ?? true,
        normalizeImage: identityNormalizeImage,
        configuration: options.configuration ?? {},
      };
    }

    const baseContainer = () => ({
      id: 'c1',
      name: 'test-container',
      watcher: 'docker',
      image: {
        id: 'sha256:abc',
        registry: { name: 'hub', url: 'ghcr.io' },
        name: 'org/app',
        tag: { value: '1.25', semver: true },
        digest: { watch: false },
        architecture: 'amd64',
        os: 'linux',
      },
    });

    test('ignores providers that do not match the image', () => {
      const matching = makeProvider('zzz.only', { matches: true });
      mockGetState.mockReturnValue({
        registry: {
          'aaa.skipped': makeProvider('aaa.skipped', { matches: false }),
          'zzz.only': matching,
        },
      });

      const result = normalizeContainer(baseContainer() as never);

      expect(result.image.registry.name).toBe('zzz.only');
      // A lone match is taken as is, with no routing decision and no routing log.
      expect(matching.getId).toHaveBeenCalledTimes(1);
      expect(mockLogDebug).not.toHaveBeenCalled();
    });

    test('logs the routing decision when a credentialed provider wins', () => {
      mockGetState.mockReturnValue({
        registry: {
          'ghcr.public': makeProvider('ghcr.public'),
          'ghcr.private': makeProvider('ghcr.private', {
            configuration: { password: 'placeholder' },
          }),
        },
      });

      const result = normalizeContainer(baseContainer() as never);

      expect(result.image.registry.name).toBe('ghcr.private');
      expect(mockLogDebug).toHaveBeenCalledWith(
        'Routing org/app to credentialed ghcr.private (2 matched)',
      );
    });

    test('logs the routing decision when only anonymous providers match', () => {
      mockGetState.mockReturnValue({
        registry: {
          'ghcr.zeta': makeProvider('ghcr.zeta'),
          'ghcr.alpha': makeProvider('ghcr.alpha'),
        },
      });

      const result = normalizeContainer(baseContainer() as never);

      expect(result.image.registry.name).toBe('ghcr.alpha');
      expect(mockLogDebug).toHaveBeenCalledWith(
        'Routing org/app to anonymous ghcr.alpha (no credentialed match)',
      );
    });
  });

  describe('normalizeContainer', () => {
    test('warns with the container name when no registry provider matches', () => {
      mockGetState.mockReturnValue({ registry: {} });
      const container = {
        id: 'c1',
        name: 'test-container',
        watcher: 'docker',
        image: {
          id: 'sha256:abc',
          registry: { name: 'hub', url: 'unknown.registry.io' },
          name: 'library/nginx',
          tag: { value: '1.25', semver: true },
          digest: { watch: false },
          architecture: 'amd64',
          os: 'linux',
        },
      };

      normalizeContainer(container as never);

      expect(mockLogWarn).toHaveBeenCalledWith(
        `${fullName(container as never)} - No Registry Provider found`,
      );
    });
  });
});
