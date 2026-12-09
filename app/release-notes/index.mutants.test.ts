import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockAxiosGet = vi.hoisted(() => vi.fn());
const mockLogDebug = vi.hoisted(() => vi.fn());
const mockLogChild = vi.hoisted(() => vi.fn());

vi.mock('axios', () => ({
  default: {
    get: (...args: unknown[]) => mockAxiosGet(...args),
  },
}));

vi.mock('../registries/ghcr-token-fallback.js', () => ({
  getGhcrTokenFallback: () => undefined,
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: (bindings: unknown) => {
      mockLogChild(bindings);
      return { debug: mockLogDebug, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    },
  },
}));

import { ddEnvVars } from '../configuration/index.js';
import {
  _resetReleaseNotesCacheForTests,
  detectSourceRepoFromImageMetadata,
  getIntermediateReleaseNotes,
  getReleaseNotesForTag,
  resolveSourceRepoForContainer,
  truncateReleaseNotesBody,
} from './index.js';
import GithubProvider from './providers/GithubProvider.js';

const loggerBindingsAtImport = mockLogChild.mock.calls.map(([bindings]) => bindings);

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const START_MS = Date.UTC(2026, 0, 1);

function makeNotes(count: number, tagPrefix = 'v1.0.') {
  return Array.from({ length: count }, (_, index) => ({
    title: `Release ${index + 1}`,
    body: `Body ${index + 1}`,
    url: `https://github.com/acme/svc/releases/tag/${tagPrefix}${index + 1}`,
    publishedAt: '2026-01-01T00:00:00.000Z',
    provider: 'github' as const,
  }));
}

const trustedImageLabels = {
  'org.opencontainers.image.source': 'https://github.com/acme/svc',
};

function trustedContainer(overrides: Record<string, unknown> = {}) {
  return {
    labels: {},
    image: { name: 'acme/image', registry: { url: 'registry.example.com' } },
    result: { tag: '2.0.0' },
    ...overrides,
  } as any;
}

function hubContainer(name: string, tag = '1.0.0', registryUrl?: string) {
  return {
    labels: {},
    image: {
      name,
      tag: { value: tag },
      ...(registryUrl === undefined ? {} : { registry: { url: registryUrl } }),
    },
  } as any;
}

function hubSource(source: string) {
  return { data: { source } };
}

function resolvedRepo(sourceRepoRaw: string) {
  return detectSourceRepoFromImageMetadata({
    imageLabels: { 'dd.source.repo': sourceRepoRaw },
  })?.sourceRepo;
}

describe('release-notes service mutation pins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetReleaseNotesCacheForTests();
    delete ddEnvVars.DD_RELEASE_NOTES_GITHUB_TOKEN;
    delete ddEnvVars.DD_RELEASE_NOTES_MAX_INTERMEDIATE;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete ddEnvVars.DD_RELEASE_NOTES_GITHUB_TOKEN;
    delete ddEnvVars.DD_RELEASE_NOTES_MAX_INTERMEDIATE;
  });

  test('uses the release-notes logger component', () => {
    expect(loggerBindingsAtImport).toContainEqual({ component: 'release-notes' });
  });

  describe('cache lifetimes', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(START_MS);
    });

    test('found release notes are cached for exactly one hour', async () => {
      const fetchByTag = vi
        .spyOn(GithubProvider.prototype, 'fetchByTag')
        .mockResolvedValue(makeNotes(1)[0]);
      const lookup = () => getReleaseNotesForTag(trustedContainer(), '2.0.0', trustedImageLabels);

      await lookup();
      vi.setSystemTime(START_MS + HOUR_MS - 1);
      await lookup();
      expect(fetchByTag).toHaveBeenCalledTimes(1);

      vi.setSystemTime(START_MS + HOUR_MS);
      await lookup();
      expect(fetchByTag).toHaveBeenCalledTimes(2);
    });

    test('missing release notes are cached for exactly ten minutes', async () => {
      const fetchByTag = vi
        .spyOn(GithubProvider.prototype, 'fetchByTag')
        .mockResolvedValue(undefined);
      const lookup = () => getReleaseNotesForTag(trustedContainer(), '2.0.0', trustedImageLabels);

      await lookup();
      vi.setSystemTime(START_MS + 10 * MINUTE_MS - 1);
      await lookup();
      expect(fetchByTag).toHaveBeenCalledTimes(1);

      vi.setSystemTime(START_MS + 10 * MINUTE_MS);
      await lookup();
      expect(fetchByTag).toHaveBeenCalledTimes(2);
    });

    test('a Docker Hub source repo is cached for exactly six hours', async () => {
      mockAxiosGet.mockResolvedValue(hubSource('https://github.com/acme/ttl-found'));
      const resolve = () => resolveSourceRepoForContainer(hubContainer('acme/ttl-found'));

      await resolve();
      vi.setSystemTime(START_MS + 6 * HOUR_MS - 1);
      await resolve();
      expect(mockAxiosGet).toHaveBeenCalledTimes(1);

      vi.setSystemTime(START_MS + 6 * HOUR_MS);
      await resolve();
      expect(mockAxiosGet).toHaveBeenCalledTimes(2);
    });

    test('a missing Docker Hub source repo is cached for exactly thirty minutes', async () => {
      mockAxiosGet.mockResolvedValue({ data: {} });
      const resolve = () => resolveSourceRepoForContainer(hubContainer('acme/ttl-missing'));

      await resolve();
      // tag metadata plus repository metadata per lookup
      expect(mockAxiosGet).toHaveBeenCalledTimes(2);
      vi.setSystemTime(START_MS + 30 * MINUTE_MS - 1);
      await resolve();
      expect(mockAxiosGet).toHaveBeenCalledTimes(2);

      vi.setSystemTime(START_MS + 30 * MINUTE_MS);
      await resolve();
      expect(mockAxiosGet).toHaveBeenCalledTimes(4);
    });

    test('an intermediate range is cached for exactly one hour', async () => {
      const fetchRange = vi
        .spyOn(GithubProvider.prototype, 'fetchRange')
        .mockResolvedValue({ notes: makeNotes(2), interrupted: false });
      const lookup = () =>
        getIntermediateReleaseNotes(trustedContainer(), '1.0.0', '2.0.0', trustedImageLabels);

      await lookup();
      vi.setSystemTime(START_MS + HOUR_MS - 1);
      await lookup();
      expect(fetchRange).toHaveBeenCalledTimes(1);

      vi.setSystemTime(START_MS + HOUR_MS);
      await lookup();
      expect(fetchRange).toHaveBeenCalledTimes(2);
    });
  });

  describe('registry hostname detection', () => {
    test('an image without a registry is a Docker Hub image', async () => {
      mockAxiosGet.mockResolvedValue(hubSource('https://github.com/acme/no-registry'));

      const resolution = await resolveSourceRepoForContainer(hubContainer('acme/no-registry'));

      expect(resolution).toEqual({ sourceRepo: 'github.com/acme/no-registry', trusted: true });
    });

    test('an http registry url still resolves its hostname for the GHCR path fallback', async () => {
      const container = { ...hubContainer('acme/svc', '1.0.0', 'http://ghcr.io') };

      expect(await resolveSourceRepoForContainer(container)).toEqual({
        sourceRepo: 'github.com/acme/svc',
        trusted: true,
      });
    });

    test('a scheme-less registry with a port and an embedded url keeps its own hostname', async () => {
      const container = hubContainer('acme/svc', '1.0.0', 'ghcr.io:443/path/https://elsewhere');

      expect(await resolveSourceRepoForContainer(container)).toEqual({
        sourceRepo: 'github.com/acme/svc',
        trusted: true,
      });
    });

    test.each([
      ['an unparseable empty authority', 'http://'],
      ['an unparseable docker.io subdomain', 'https://a b.docker.io'],
      ['an unparseable uppercase docker.io subdomain', 'HTTPS://A B.DOCKER.IO/v2'],
      ['a docker.io subdomain', 'https://mirror.docker.io'],
    ])('%s is treated as Docker Hub', async (_label, registryUrl) => {
      mockAxiosGet.mockResolvedValue(hubSource('https://github.com/acme/hubby'));

      const resolution = await resolveSourceRepoForContainer(
        hubContainer('acme/hubby', '1.0.0', registryUrl),
      );

      expect(resolution).toEqual({ sourceRepo: 'github.com/acme/hubby', trusted: true });
      expect(mockAxiosGet).toHaveBeenCalled();
    });

    test('a non docker.io registry never triggers a Docker Hub lookup', async () => {
      const resolution = await resolveSourceRepoForContainer(
        hubContainer('acme/hubby', '1.0.0', 'https://docker.io.evil.test'),
      );

      expect(resolution).toBeUndefined();
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });
  });

  describe('source repo normalization', () => {
    test.each([
      ['surrounding whitespace', '  github.com/acme/trimmed  ', 'github.com/acme/trimmed'],
      ['an http url', 'http://github.com/acme/plain', 'github.com/acme/plain'],
      [
        'an https url embedded in the query',
        'github.com/acme/embedded?ref=https://elsewhere.test',
        'github.com/acme/embedded',
      ],
      ['repeated leading slashes', 'https://github.com//acme/doubled', 'github.com/acme/doubled'],
      ['a trailing slash', 'https://github.com/acme/slashed/', 'github.com/acme/slashed'],
      [
        'a .git suffix before repeated trailing slashes',
        'https://github.com/acme/suffix.git//',
        'github.com/acme/suffix',
      ],
      ['an uppercase .GIT suffix', 'https://github.com/acme/Shouty.GIT', 'github.com/acme/Shouty'],
      [
        'a repo name containing .git mid-word',
        'https://github.com/acme/foo.github',
        'github.com/acme/foo.github',
      ],
      ['an ssh remote', 'git@github.com:acme/ssh.git', 'github.com/acme/ssh'],
    ])('%s', (_label, raw, expected) => {
      expect(resolvedRepo(raw)).toBe(expected);
    });

    test.each([
      ['a git@ value without a colon and without a repo', 'git@github.com/acme'],
      ['an ssh remote with an empty host', 'git@:github.com/acme/repo'],
      ['an ssh remote with an empty path', 'git@github.com:'],
      ['only an owner', 'https://github.com/acme'],
      ['no path', 'https://github.com'],
    ])('%s is rejected', (_label, raw) => {
      expect(resolvedRepo(raw)).toBeUndefined();
    });

    test.each([
      ['no image path', 'ghcr.io', undefined, undefined],
      ['an owner only', 'ghcr.io', 'acme', undefined],
      ['blank segments', 'ghcr.io', 'acme//svc', 'github.com/acme/svc'],
      ['padded segments', 'ghcr.io', ' acme / svc ', 'github.com/acme/svc'],
      ['whitespace-only segments', 'ghcr.io', 'acme/ /svc', 'github.com/acme/svc'],
      ['extra path segments', 'ghcr.io', 'acme/svc/extra', 'github.com/acme/svc'],
      ['another registry', 'quay.io', 'acme/svc', undefined],
    ])('GHCR path derivation with %s', (_label, domain, imagePath, expected) => {
      expect(
        detectSourceRepoFromImageMetadata({
          imageRegistryDomain: domain,
          imagePath,
        })?.sourceRepo,
      ).toBe(expected);
    });
  });

  describe('Docker Hub lookups', () => {
    test('a hub image with a pre-resolved sourceRepo is untrusted and skips the network', async () => {
      const container = { ...hubContainer('acme/preset'), sourceRepo: 'github.com/acme/preset' };

      expect(await resolveSourceRepoForContainer(container)).toEqual({
        sourceRepo: 'github.com/acme/preset',
        trusted: false,
      });
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    test.each([
      ['no image', { labels: {} }],
      ['no image name', { labels: {}, image: { tag: { value: '1.0.0' } } }],
      ['a blank image name', hubContainer('   ')],
      ['an empty image name', hubContainer('')],
      ['no tag at all', { labels: {}, image: { name: 'acme/untagged' } }],
      ['a blank tag', hubContainer('acme/blank-tag', '   ')],
      ['an empty tag', hubContainer('acme/empty-tag', '')],
    ])('%s cannot be looked up', async (_label, container) => {
      expect(await resolveSourceRepoForContainer(container as any)).toBeUndefined();
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    test('the lookup cache ignores case but keeps distinct images apart', async () => {
      mockAxiosGet.mockImplementation(async (url: string) =>
        hubSource(`https://github.com/acme/${url.toLowerCase().includes('/one') ? 'one' : 'two'}`),
      );

      const first = await resolveSourceRepoForContainer(hubContainer('Acme/One', 'V1'));
      const repeat = await resolveSourceRepoForContainer(hubContainer('acme/one', 'v1'));
      const other = await resolveSourceRepoForContainer(hubContainer('acme/two', 'v1'));

      expect(first?.sourceRepo).toBe('github.com/acme/one');
      expect(repeat?.sourceRepo).toBe('github.com/acme/one');
      expect(other?.sourceRepo).toBe('github.com/acme/two');
      expect(mockAxiosGet).toHaveBeenCalledTimes(2);
    });

    test('an empty tag response and an empty repository response are not errors', async () => {
      mockAxiosGet.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ data: null });

      expect(await resolveSourceRepoForContainer(hubContainer('acme/empty-a'))).toBeUndefined();
      expect(mockLogDebug).not.toHaveBeenCalled();
    });

    test('a null payload from the tag endpoint is not an error and the repository is still queried', async () => {
      mockAxiosGet.mockResolvedValueOnce({ data: null }).mockResolvedValueOnce(undefined);

      expect(await resolveSourceRepoForContainer(hubContainer('acme/empty-b'))).toBeUndefined();
      expect(mockAxiosGet).toHaveBeenCalledTimes(2);
      expect(mockLogDebug).not.toHaveBeenCalled();
    });

    test('lookup failures are logged per endpoint', async () => {
      mockAxiosGet
        .mockRejectedValueOnce(new Error('tag boom'))
        .mockRejectedValueOnce(new Error('repo boom'));

      expect(await resolveSourceRepoForContainer(hubContainer('acme/failing'))).toBeUndefined();

      expect(mockLogDebug).toHaveBeenCalledWith(
        'Unable to query Docker Hub tag metadata (tag boom)',
      );
      expect(mockLogDebug).toHaveBeenCalledWith(
        'Unable to query Docker Hub repository metadata (repo boom)',
      );
    });
  });

  describe('which release notes are fetched', () => {
    test.each([
      ['an empty tag', ''],
      ['a blank tag', '   '],
      ['no tag', undefined],
    ])('%s never reaches the provider', async (_label, tag) => {
      const fetchByTag = vi.spyOn(GithubProvider.prototype, 'fetchByTag');

      expect(
        await getReleaseNotesForTag(trustedContainer(), tag as any, trustedImageLabels),
      ).toBeUndefined();
      expect(fetchByTag).not.toHaveBeenCalled();
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    test('a trusted source forwards the trimmed operator token and allows the fallback', async () => {
      ddEnvVars.DD_RELEASE_NOTES_GITHUB_TOKEN = `  ${'t'.repeat(12)}  `;
      const fetchByTag = vi
        .spyOn(GithubProvider.prototype, 'fetchByTag')
        .mockResolvedValue(undefined);

      await getReleaseNotesForTag(trustedContainer(), '2.0.0', trustedImageLabels);

      expect(fetchByTag).toHaveBeenCalledWith('github.com/acme/svc', '2.0.0', 't'.repeat(12), {
        allowToken: true,
      });
    });

    test('a blank operator token is passed as undefined', async () => {
      ddEnvVars.DD_RELEASE_NOTES_GITHUB_TOKEN = '   ';
      const fetchByTag = vi
        .spyOn(GithubProvider.prototype, 'fetchByTag')
        .mockResolvedValue(undefined);

      await getReleaseNotesForTag(trustedContainer(), '2.0.0', trustedImageLabels);

      expect(fetchByTag.mock.calls[0][2]).toBeUndefined();
    });

    test('a container label source does not allow the token fallback', async () => {
      const fetchByTag = vi
        .spyOn(GithubProvider.prototype, 'fetchByTag')
        .mockResolvedValue(undefined);

      await getReleaseNotesForTag(
        trustedContainer({ labels: { 'dd.source.repo': 'github.com/acme/labelled' } }),
        '2.0.0',
      );

      expect(fetchByTag).toHaveBeenCalledWith('github.com/acme/labelled', '2.0.0', undefined, {
        allowToken: false,
      });
    });

    test('a Docker Hub image without a tag in the result falls back to the installed tag', async () => {
      mockAxiosGet.mockResolvedValue(hubSource('https://github.com/acme/installed'));
      const resolution = await resolveSourceRepoForContainer({
        ...hubContainer('acme/installed', '3.1.0'),
        result: {},
      } as any);

      expect(resolution?.sourceRepo).toBe('github.com/acme/installed');
      expect(mockAxiosGet.mock.calls[0][0]).toContain('/tags/3.1.0');
    });

    test('the update target tag wins over the installed tag when both are present', async () => {
      mockAxiosGet.mockResolvedValue(hubSource('https://github.com/acme/target'));
      await resolveSourceRepoForContainer({
        ...hubContainer('acme/target', '3.1.0'),
        result: { tag: '3.2.0' },
      } as any);

      expect(mockAxiosGet.mock.calls[0][0]).toContain('/tags/3.2.0');
    });
  });

  describe('intermediate release notes', () => {
    function spyRange(count: number) {
      return vi
        .spyOn(GithubProvider.prototype, 'fetchRange')
        .mockResolvedValue({ notes: makeNotes(count), interrupted: false });
    }

    test.each([
      ['an undefined fromTag', undefined, '2.0.0'],
      ['an empty fromTag', '', '2.0.0'],
      ['a blank fromTag', '   ', '2.0.0'],
      ['an undefined toTag', '1.0.0', undefined],
      ['an empty toTag', '1.0.0', ''],
      ['a blank toTag', '1.0.0', '   '],
      ['identical tags', '1.0.0', '1.0.0'],
      ['tags that only differ by padding', '1.0.0 ', ' 1.0.0'],
    ])('%s returns nothing and skips the provider', async (_label, fromTag, toTag) => {
      const fetchRange = spyRange(3);

      const result = await getIntermediateReleaseNotes(
        trustedContainer(),
        fromTag as any,
        toTag as any,
        trustedImageLabels,
      );

      expect(result).toEqual({ releaseNotes: [], hiddenCount: 0 });
      expect(fetchRange).not.toHaveBeenCalled();
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    test.each([
      ['a negative integer', '-5', 20, 10],
      ['a fractional number', '1.5', 20, 10],
      ['a valid cap', '3', 3, 27],
    ])('DD_RELEASE_NOTES_MAX_INTERMEDIATE as %s', async (_label, raw, shown, hidden) => {
      ddEnvVars.DD_RELEASE_NOTES_MAX_INTERMEDIATE = raw;
      spyRange(30);

      const result = await getIntermediateReleaseNotes(
        trustedContainer(),
        '1.0.0',
        '2.0.0',
        trustedImageLabels,
      );

      expect(result.releaseNotes).toHaveLength(shown);
      expect(result.hiddenCount).toBe(hidden);
    });

    test('different ranges of one repo never share a cache entry', async () => {
      const fetchRange = spyRange(1);
      const range = (from: string, to: string) =>
        getIntermediateReleaseNotes(trustedContainer(), from, to, trustedImageLabels);

      await range('1.0.0', '2.0.0');
      await range('2.0.0', '3.0.0');
      await range('dev-1.0.0', '2.0.0');
      await range('de-1.0.0', '2.0.0');

      expect(fetchRange).toHaveBeenCalledTimes(4);
    });

    test('padding, case and a leading v do not split a cache entry', async () => {
      const fetchRange = spyRange(1);
      const range = (from: string, to: string) =>
        getIntermediateReleaseNotes(trustedContainer(), from, to, trustedImageLabels);

      await range('1.0.0', '2.0.0');
      await range(' V1.0.0 ', 'v2.0.0 ');

      expect(fetchRange).toHaveBeenCalledTimes(1);
    });
  });

  describe('truncateReleaseNotesBody', () => {
    test.each([
      ['a body exactly at the limit', 'abcde', 5, 'abcde'],
      ['a body one past the limit', 'abcdef', 5, 'ab...'],
      ['a tiny limit equal to the length', 'abc', 3, 'abc'],
      ['a tiny limit below the length', 'abcd', 3, 'abc'],
      ['a zero limit', 'abcd', 0, ''],
      ['a negative limit', 'abcd', -1, ''],
    ])('%s', (_label, body, maxLength, expected) => {
      expect(truncateReleaseNotesBody(body, maxLength)).toBe(expected);
    });
  });
});
