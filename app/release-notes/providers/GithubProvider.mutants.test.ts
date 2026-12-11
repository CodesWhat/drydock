import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockAxiosGet = vi.hoisted(() => vi.fn());
const mockLogDebug = vi.hoisted(() => vi.fn());
const mockLogWarn = vi.hoisted(() => vi.fn());
const mockLogInfo = vi.hoisted(() => vi.fn());
const mockLogError = vi.hoisted(() => vi.fn());
const mockLogChild = vi.hoisted(() => vi.fn());
const mockSleep = vi.hoisted(() => vi.fn(async (_ms: number) => undefined));
const mockGetGhcrTokenFallback = vi.hoisted(() => vi.fn<[], string | undefined>(() => undefined));

vi.mock('axios', () => ({
  default: {
    get: (...args: unknown[]) => mockAxiosGet(...args),
  },
}));

vi.mock('../../log/index.js', () => ({
  default: {
    child: (bindings: unknown) => {
      mockLogChild(bindings);
      return {
        debug: mockLogDebug,
        info: mockLogInfo,
        warn: mockLogWarn,
        error: mockLogError,
      };
    },
  },
}));

vi.mock('../../util/sleep.js', () => ({
  sleep: (ms: number) => mockSleep(ms),
}));

vi.mock('../../registries/ghcr-token-fallback.js', () => ({
  getGhcrTokenFallback: () => mockGetGhcrTokenFallback(),
}));

import GithubProvider, { _resetGithubProviderCooldownForTests } from './GithubProvider.js';

// Module scope: the logger is created at import time, before any per-test reset.
const importTimeChildCalls = [...mockLogChild.mock.calls];

const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const NOW_EPOCH_SECONDS = NOW / 1000;
const ENDPOINT_BASE = 'https://api.github.com/repos/acme/service';

function freezeNow(at = NOW) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
}

function failure(status: number, headers?: Record<string, string> | null) {
  return { response: { status, headers } };
}

function sleepDelays() {
  return mockSleep.mock.calls.map(([ms]) => ms);
}

function makeRelease(tag: string) {
  return {
    tag_name: tag,
    name: `Release ${tag}`,
    body: `Body ${tag}`,
    html_url: `https://github.com/acme/service/releases/tag/${tag}`,
    published_at: '2026-01-01T00:00:00Z',
  };
}

function ok(data: unknown) {
  return { status: 200, headers: {}, data };
}

describe('release-notes/providers/GithubProvider mutation pins', () => {
  beforeEach(() => {
    mockAxiosGet.mockReset();
    mockLogDebug.mockClear();
    mockLogWarn.mockClear();
    mockLogInfo.mockClear();
    mockLogError.mockClear();
    mockSleep.mockClear();
    mockGetGhcrTokenFallback.mockReset();
    mockGetGhcrTokenFallback.mockReturnValue(undefined);
    _resetGithubProviderCooldownForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('logger is scoped to the github release-notes component', () => {
    expect(importTimeChildCalls).toStrictEqual([[{ component: 'release-notes.provider.github' }]]);
  });

  describe('source repo normalization', () => {
    test.each([
      ['surrounding whitespace is trimmed', ' https://github.com/acme/service/ ', 'acme/service'],
      ['plain http is accepted', 'http://github.com/acme/service', 'acme/service'],
      ['https scheme is stripped', 'https://github.com/acme/service', 'acme/service'],
      [
        'a repeated trailing slash run is stripped before .git',
        'github.com/acme/service.git//',
        'acme/service',
      ],
      ['a trailing .git is stripped', 'github.com/acme/service.git', 'acme/service'],
      ['a mid-name .git is kept', 'github.com/acme/foo.gitops', 'acme/foo.gitops'],
      ['a mid-path scheme-looking segment is kept', 'github.com/acme/https:', 'acme/https:'],
      ['host case is ignored', 'HTTPS://GitHub.com/acme/service', 'acme/service'],
    ])('%s', async (_name, sourceRepo, ownerRepo) => {
      mockAxiosGet.mockResolvedValueOnce(ok({ name: 'x' }));

      await new GithubProvider().fetchByTag(sourceRepo, '1.0.0');

      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
      expect(mockAxiosGet.mock.calls[0][0]).toBe(
        `https://api.github.com/repos/${ownerRepo}/releases/tags/v1.0.0`,
      );
    });

    test('a scheme inside the string does not turn a non-github host into github', async () => {
      // Without the ^ anchor the scheme would be cut out of the middle: "git" + "hub.com/..."
      await expect(
        new GithubProvider().fetchByTag('githttps://hub.com/acme/service', '1.0.0'),
      ).resolves.toBeUndefined();
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    test('supports follows the same anchored scheme rules', () => {
      const provider = new GithubProvider();
      expect(provider.supports('http://github.com/acme/service')).toBe(true);
      expect(provider.supports('HTTPS://GITHUB.COM/acme/service')).toBe(true);
      expect(provider.supports('githttps://hub.com/acme/service')).toBe(false);
    });
  });

  describe('request shape and credential handling', () => {
    test('fetchByTag sends the github media type and no Authorization without a credential', async () => {
      mockAxiosGet.mockResolvedValueOnce(ok({ name: 'x' }));

      await new GithubProvider().fetchByTag('github.com/acme/service', 'v1.0.0');

      expect(mockAxiosGet.mock.calls[0][1]).toMatchObject({
        headers: { Accept: 'application/vnd.github+json' },
        timeout: 10_000,
      });
      expect(mockAxiosGet.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
    });

    test('fetchRange sends the github media type and a bearer header only with a credential', async () => {
      const credential = 'x'.repeat(24);
      mockAxiosGet.mockResolvedValue(ok([]));

      await new GithubProvider().fetchRange('github.com/acme/service', '1.0.0', '2.0.0');
      await new GithubProvider().fetchRange(
        'github.com/acme/service',
        '1.0.0',
        '2.0.0',
        credential,
      );

      expect(mockAxiosGet.mock.calls[0][1].headers).toStrictEqual({
        Accept: 'application/vnd.github+json',
      });
      expect(mockAxiosGet.mock.calls[1][1].headers).toStrictEqual({
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${credential}`,
      });
    });

    test('the configured credential never reaches logs or results', async () => {
      const credential = 'y'.repeat(24);
      mockAxiosGet
        .mockRejectedValueOnce(failure(401, {}))
        .mockResolvedValueOnce(ok({ name: 'n', body: 'b' }));
      const provider = new GithubProvider();

      const rejected = await provider.fetchByTag('github.com/acme/service', '1.0.0', credential, {
        allowToken: false,
      });
      const accepted = await provider.fetchByTag('github.com/acme/service', '1.0.0', credential, {
        allowToken: false,
      });

      const everything = JSON.stringify([
        rejected,
        accepted,
        mockLogDebug.mock.calls,
        mockLogWarn.mock.calls,
        mockLogInfo.mock.calls,
        mockLogError.mock.calls,
      ]);
      expect(everything).not.toContain(credential);
    });

    test('the GHCR fallback credential is never logged either', async () => {
      const credential = 'z'.repeat(24);
      mockGetGhcrTokenFallback.mockReturnValue(credential);
      mockAxiosGet.mockRejectedValue(failure(403, {}));
      const provider = new GithubProvider();

      await provider.fetchByTag('github.com/acme/service', '1.0.0');
      await provider.fetchRange('github.com/acme/service', '1.0.0', '2.0.0');

      expect(JSON.stringify([mockLogDebug.mock.calls, mockLogWarn.mock.calls])).not.toContain(
        credential,
      );
    });

    test('the untrusted-source notice is logged only for an explicit credential on an untrusted source', async () => {
      const credential = 'a'.repeat(24);
      mockAxiosGet.mockResolvedValue(ok({ name: 'x' }));
      const provider = new GithubProvider();
      const noticeCalls = () =>
        mockLogDebug.mock.calls.filter(([message]) =>
          String(message).includes('forwarded to untrusted source repo'),
        );

      await provider.fetchByTag('github.com/acme/service', '1.0.0', credential);
      await provider.fetchByTag('github.com/acme/service', '1.0.0', undefined, {
        allowToken: false,
      });
      await provider.fetchByTag('github.com/acme/service', '1.0.0');
      expect(noticeCalls()).toHaveLength(0);

      await provider.fetchByTag('github.com/acme/service', '1.0.0', credential, {
        allowToken: false,
      });
      expect(noticeCalls()).toHaveLength(1);
    });

    test('a blank tag makes no request and logs no forwarding notice', async () => {
      const credential = 'c'.repeat(24);
      const provider = new GithubProvider();

      const notes = await provider.fetchByTag('github.com/acme/service', '   ', credential, {
        allowToken: false,
      });

      expect(notes).toBeUndefined();
      expect(mockAxiosGet).not.toHaveBeenCalled();
      expect(
        mockLogDebug.mock.calls.filter(([message]) =>
          String(message).includes('forwarded to untrusted source repo'),
        ),
      ).toHaveLength(0);
    });

    test('the range untrusted-source notice follows the same conditions', async () => {
      const credential = 'b'.repeat(24);
      mockAxiosGet.mockResolvedValue(ok([]));
      const provider = new GithubProvider();
      const noticeCalls = () =>
        mockLogDebug.mock.calls.filter(([message]) =>
          String(message).includes('forwarded to untrusted source repo'),
        );

      await provider.fetchRange('github.com/acme/service', '1.0.0', '2.0.0', credential);
      await provider.fetchRange('github.com/acme/service', '1.0.0', '2.0.0', undefined, {
        allowToken: false,
      });
      await provider.fetchRange('github.com/acme/service', '1.0.0', '2.0.0');
      expect(noticeCalls()).toHaveLength(0);

      await provider.fetchRange('github.com/acme/service', '1.0.0', '2.0.0', credential, {
        allowToken: false,
      });
      expect(noticeCalls()).toHaveLength(1);
    });
  });

  describe('what counts as a secondary rate limit', () => {
    test.each([
      ['a retry-after header', { 'retry-after': '30' }],
      ['x-ratelimit-remaining 0', { 'x-ratelimit-remaining': '0' }],
    ])('a non-403 error with %s is not treated as a rate limit', async (_name, headers) => {
      mockAxiosGet.mockRejectedValueOnce(failure(500, headers));
      const provider = new GithubProvider();

      await expect(
        provider.fetchByTag('github.com/acme/service', '1.0.0'),
      ).resolves.toBeUndefined();

      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
      expect(mockSleep).not.toHaveBeenCalled();
      expect(mockLogWarn).not.toHaveBeenCalled();

      // No cooldown was set, so the next lookup goes out.
      mockAxiosGet.mockResolvedValueOnce(ok({ name: 'x' }));
      await expect(provider.fetchByTag('github.com/acme/service', '1.0.0')).resolves.toBeDefined();
    });

    test.each([
      ['an empty retry-after', { 'retry-after': '' }],
      ['a whitespace retry-after', { 'retry-after': '   ' }],
      ['a remaining count above zero', { 'x-ratelimit-remaining': '4999' }],
    ])('a 403 with %s is an auth failure, not a rate limit', async (_name, headers) => {
      mockAxiosGet.mockRejectedValueOnce(failure(403, headers));
      const provider = new GithubProvider();

      await expect(
        provider.fetchByTag('github.com/acme/service', '1.0.0', 'c'.repeat(24)),
      ).resolves.toBeUndefined();

      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
      expect(mockSleep).not.toHaveBeenCalled();
      expect(mockLogWarn).toHaveBeenCalledTimes(1);
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Configured GITHUB_TOKEN rejected by GitHub API — check token scopes',
      );

      mockAxiosGet.mockResolvedValueOnce(ok({ name: 'x' }));
      await expect(provider.fetchByTag('github.com/acme/service', '1.0.0')).resolves.toBeDefined();
    });

    test.each([
      ['missing', undefined],
      ['null', null],
    ])(
      'a 403 whose headers are %s is an auth failure with the rejection warning',
      async (_n, headers) => {
        mockAxiosGet.mockRejectedValueOnce(failure(403, headers));

        await new GithubProvider().fetchByTag('github.com/acme/service', '1.0.0', 'd'.repeat(24));

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockLogWarn).toHaveBeenCalledWith(
          'Configured GITHUB_TOKEN rejected by GitHub API — check token scopes',
        );
      },
    );

    test('a 403 on the list endpoint with missing headers reports the rejection and interrupts', async () => {
      mockAxiosGet.mockRejectedValueOnce(failure(403));

      const result = await new GithubProvider().fetchRange(
        'github.com/acme/service',
        '1.0.0',
        '2.0.0',
        'e'.repeat(24),
      );

      expect(result).toStrictEqual({ notes: [], interrupted: true });
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Configured GITHUB_TOKEN rejected by GitHub API — check token scopes',
      );
    });
  });

  describe('retry delay taken from the rate-limit headers', () => {
    test.each([
      ['retry-after in seconds', { 'retry-after': '30' }, 30_000, 30],
      ['retry-after with padding', { 'retry-after': ' 30 ' }, 30_000, 30],
      ['retry-after of zero keeps the zero delay', { 'retry-after': '0' }, 0, 60],
      [
        'retry-after with trailing text falls back to the default',
        { 'retry-after': '5abc' },
        60_000,
        60,
      ],
      [
        'retry-after with leading text falls back to the default',
        { 'retry-after': 'abc5' },
        60_000,
        60,
      ],
      ['retry-after with a sign falls back to the default', { 'retry-after': '+30' }, 60_000, 60],
      [
        'no usable reset header falls back to the default',
        { 'x-ratelimit-remaining': '0' },
        60_000,
        60,
      ],
      [
        'a non-numeric reset falls back to the default',
        { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'soon' },
        60_000,
        60,
      ],
    ])('%s', async (_name, headers, delayMs, cooldownSeconds) => {
      freezeNow();
      mockAxiosGet.mockRejectedValue(failure(403, headers));

      await expect(
        new GithubProvider().fetchByTag('github.com/acme/service', '1.0.0', 'f'.repeat(24)),
      ).resolves.toBeUndefined();

      expect(mockAxiosGet).toHaveBeenCalledTimes(4);
      expect(sleepDelays()).toStrictEqual([delayMs, delayMs, delayMs]);
      expect(mockLogWarn).toHaveBeenCalledWith(
        `GitHub release notes lookup is rate-limited (authenticated) — cooldown active for ${cooldownSeconds}s`,
      );
    });

    test.each([
      ['a future reset epoch', String(NOW_EPOCH_SECONDS + 20), 20_000, 20],
      ['a padded future reset epoch', `  ${NOW_EPOCH_SECONDS + 20}  `, 20_000, 20],
      ['a reset epoch of exactly now', String(NOW_EPOCH_SECONDS), 60_000, 60],
      ['a reset epoch in the past', String(NOW_EPOCH_SECONDS - 100), 60_000, 60],
      ['a reset epoch with trailing text', `${NOW_EPOCH_SECONDS + 20}abc`, 60_000, 60],
      ['a reset epoch with a sign', `+${NOW_EPOCH_SECONDS + 20}`, 60_000, 60],
    ])('x-ratelimit-reset: %s', async (_name, reset, delayMs, cooldownSeconds) => {
      freezeNow();
      mockAxiosGet.mockRejectedValue(
        failure(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }),
      );

      await new GithubProvider().fetchByTag('github.com/acme/service', '1.0.0');

      expect(sleepDelays()).toStrictEqual([delayMs, delayMs, delayMs]);
      expect(mockLogWarn).toHaveBeenCalledWith(
        `GitHub release notes lookup is rate-limited (unauthenticated) — cooldown active for ${cooldownSeconds}s`,
      );
    });

    test('a 429 still uses the backoff schedule, not the rate-limit header delay', async () => {
      mockAxiosGet
        .mockRejectedValueOnce(failure(429, {}))
        .mockRejectedValueOnce(failure(429, {}))
        .mockResolvedValueOnce(ok({ name: 'x' }));

      await new GithubProvider().fetchByTag('github.com/acme/service', '1.0.0');

      expect(sleepDelays()).toStrictEqual([1000, 2000]);
    });

    test('the retry log names the request being retried', async () => {
      mockAxiosGet.mockRejectedValueOnce(failure(429, {})).mockResolvedValueOnce(ok({ name: 'x' }));

      await new GithubProvider().fetchByTag('github.com/acme/service', '1.0.0');

      expect(mockLogDebug).toHaveBeenCalledWith(
        `Retrying github-release-notes GET ${ENDPOINT_BASE}/releases/tags/v1.0.0 after 1000ms (attempt 1/3, reason: HTTP 429)`,
      );
    });
  });

  describe('cooldown window', () => {
    test('an hour-long hint is the hard cap and the window ends exactly there (fetchByTag)', async () => {
      freezeNow();
      mockAxiosGet.mockRejectedValue(failure(403, { 'retry-after': '99999999' }));
      const provider = new GithubProvider();

      await provider.fetchByTag('github.com/acme/service', '1.0.0');
      expect(mockLogWarn).toHaveBeenCalledWith(
        'GitHub release notes lookup is rate-limited (unauthenticated) — cooldown active for 3600s',
      );

      mockAxiosGet.mockReset();
      mockAxiosGet.mockResolvedValue(ok({ name: 'x' }));

      vi.setSystemTime(NOW + 3_600_000 - 1);
      await expect(
        provider.fetchByTag('github.com/acme/service', '1.0.0'),
      ).resolves.toBeUndefined();
      expect(mockAxiosGet).not.toHaveBeenCalled();

      vi.setSystemTime(NOW + 3_600_000);
      await expect(provider.fetchByTag('github.com/acme/service', '1.0.0')).resolves.toBeDefined();
      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });

    test('the list lookup honours the header hint for its cooldown and window end', async () => {
      freezeNow();
      mockAxiosGet.mockRejectedValue(failure(403, { 'retry-after': '120' }));
      const provider = new GithubProvider();

      const first = await provider.fetchRange('github.com/acme/service', '1.0.0', '2.0.0');

      expect(first).toStrictEqual({ notes: [], interrupted: true });
      expect(sleepDelays()).toStrictEqual([60_000, 60_000, 60_000]);
      expect(mockLogWarn).toHaveBeenCalledWith(
        'GitHub release list is rate-limited (unauthenticated) — cooldown active for 120s',
      );

      mockAxiosGet.mockReset();
      mockAxiosGet.mockResolvedValue(ok([]));

      vi.setSystemTime(NOW + 1);
      await expect(
        provider.fetchRange('github.com/acme/service', '1.0.0', '2.0.0'),
      ).resolves.toStrictEqual({ notes: [], interrupted: true });
      vi.setSystemTime(NOW + 119_999);
      await expect(
        provider.fetchRange('github.com/acme/service', '1.0.0', '2.0.0'),
      ).resolves.toStrictEqual({ notes: [], interrupted: true });
      expect(mockAxiosGet).not.toHaveBeenCalled();

      vi.setSystemTime(NOW + 120_000);
      await expect(
        provider.fetchRange('github.com/acme/service', '1.0.0', '2.0.0'),
      ).resolves.toStrictEqual({ notes: [], interrupted: false });
      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });

    test('the list lookup floors a zero hint at the default cooldown and says whether it was authenticated', async () => {
      freezeNow();
      mockAxiosGet.mockRejectedValue(failure(403, { 'retry-after': '0' }));

      await new GithubProvider().fetchRange(
        'github.com/acme/service',
        '1.0.0',
        '2.0.0',
        'g'.repeat(24),
      );

      expect(mockLogWarn).toHaveBeenCalledWith(
        'GitHub release list is rate-limited (authenticated) — cooldown active for 60s',
      );
    });

    test('the list lookup uses the reset-epoch hint as the retry delay', async () => {
      freezeNow();
      mockAxiosGet.mockRejectedValue(
        failure(403, {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(NOW_EPOCH_SECONDS + 20),
        }),
      );

      await new GithubProvider().fetchRange('github.com/acme/service', '1.0.0', '2.0.0');

      expect(mockAxiosGet).toHaveBeenCalledTimes(4);
      expect(sleepDelays()).toStrictEqual([20_000, 20_000, 20_000]);
    });

    test('the list lookup retries a secondary 403 and logs the page it retries', async () => {
      mockAxiosGet
        .mockRejectedValueOnce(failure(403, { 'retry-after': '5' }))
        .mockResolvedValueOnce(ok([makeRelease('v1.5.0')]));

      const result = await new GithubProvider().fetchRange(
        'github.com/acme/service',
        '1.0.0',
        '2.0.0',
      );

      expect(result.interrupted).toBe(false);
      expect(result.notes).toHaveLength(1);
      expect(sleepDelays()).toStrictEqual([5000]);
      expect(mockLogDebug).toHaveBeenCalledWith(
        `Retrying github-release-notes GET ${ENDPOINT_BASE}/releases?per_page=100&page=1 after 5000ms (attempt 1/3, reason: HTTP 403)`,
      );
    });
  });

  describe('release mapping', () => {
    test('a release payload of null maps to the fallback values', async () => {
      mockAxiosGet.mockResolvedValueOnce(ok(null));

      await expect(
        new GithubProvider().fetchByTag('github.com/acme/service', '1.0.0'),
      ).resolves.toStrictEqual({
        title: 'v1.0.0',
        body: '',
        url: 'https://github.com/acme/service/releases/tag/v1.0.0',
        publishedAt: new Date(0).toISOString(),
        provider: 'github',
      });
    });

    test('blank title and url fall back, a real url and title are kept', async () => {
      mockAxiosGet
        .mockResolvedValueOnce(
          ok({ name: ' ', html_url: '   ', body: 'text', published_at: '2026-02-03T04:05:06Z' }),
        )
        .mockResolvedValueOnce(
          ok({
            name: 'Named',
            html_url: 'https://example.test/r',
            body: 'text',
            published_at: '2026-02-03T04:05:06Z',
          }),
        );
      const provider = new GithubProvider();

      await expect(provider.fetchByTag('github.com/acme/service', '1.0.0')).resolves.toStrictEqual({
        title: 'v1.0.0',
        body: 'text',
        url: 'https://github.com/acme/service/releases/tag/v1.0.0',
        publishedAt: '2026-02-03T04:05:06Z',
        provider: 'github',
      });
      await expect(provider.fetchByTag('github.com/acme/service', '1.0.0')).resolves.toStrictEqual({
        title: 'Named',
        body: 'text',
        url: 'https://example.test/r',
        publishedAt: '2026-02-03T04:05:06Z',
        provider: 'github',
      });
    });

    test('the fallback url percent-encodes the tag', async () => {
      mockAxiosGet.mockResolvedValueOnce(ok({}));

      const notes = await new GithubProvider().fetchByTag(
        'github.com/acme/service',
        'v1.0.0+build',
      );

      expect(notes?.url).toBe('https://github.com/acme/service/releases/tag/v1.0.0%2Bbuild');
      expect(mockAxiosGet.mock.calls[0][0]).toBe(`${ENDPOINT_BASE}/releases/tags/v1.0.0%2Bbuild`);
    });

    test('lookup tries the v-prefixed tag first and then the bare tag', async () => {
      mockAxiosGet.mockRejectedValueOnce(failure(404)).mockResolvedValueOnce(ok({ name: 'bare' }));

      const notes = await new GithubProvider().fetchByTag('github.com/acme/service', '1.0.0');

      expect(mockAxiosGet.mock.calls.map(([url]) => url)).toStrictEqual([
        `${ENDPOINT_BASE}/releases/tags/v1.0.0`,
        `${ENDPOINT_BASE}/releases/tags/1.0.0`,
      ]);
      expect(notes?.title).toBe('bare');
    });

    test('a v-prefixed tag is tried as given and then without the prefix', async () => {
      mockAxiosGet.mockRejectedValue(failure(404));

      await new GithubProvider().fetchByTag('github.com/acme/service', ' v2.0.0 ');

      expect(mockAxiosGet.mock.calls.map(([url]) => url)).toStrictEqual([
        `${ENDPOINT_BASE}/releases/tags/v2.0.0`,
        `${ENDPOINT_BASE}/releases/tags/2.0.0`,
      ]);
    });
  });

  describe('error reporting', () => {
    test('an unexpected error is logged with its message only', async () => {
      mockAxiosGet.mockRejectedValueOnce(new Error('boom'));

      await new GithubProvider().fetchByTag('github.com/acme/service', '1.0.0');

      expect(mockLogDebug).toHaveBeenCalledWith('Unable to fetch GitHub release notes (boom)');
    });

    test('an unexpected list error is logged with its message only', async () => {
      mockAxiosGet.mockRejectedValueOnce({ message: 'list boom' });

      await new GithubProvider().fetchRange('github.com/acme/service', '1.0.0', '2.0.0');

      expect(mockLogDebug).toHaveBeenCalledWith('Unable to list GitHub releases (list boom)');
    });

    test('an error without a message is logged through its string form', async () => {
      mockAxiosGet.mockRejectedValueOnce('plain failure');

      await new GithubProvider().fetchByTag('github.com/acme/service', '1.0.0');

      expect(mockLogDebug).toHaveBeenCalledWith(
        'Unable to fetch GitHub release notes (plain failure)',
      );
    });
  });

  describe('release range pagination', () => {
    test('null entries in a page are skipped without ending the walk', async () => {
      mockAxiosGet.mockResolvedValueOnce(ok([null, makeRelease('v1.5.0')]));

      const result = await new GithubProvider().fetchRange(
        'github.com/acme/service',
        '1.0.0',
        '2.0.0',
      );

      expect(result.interrupted).toBe(false);
      expect(result.notes.map((note) => note.title)).toStrictEqual(['Release v1.5.0']);
    });

    test('a prerelease tag that only parses with its v intact stays in range', async () => {
      mockAxiosGet.mockResolvedValueOnce(ok([makeRelease('1.5.0-v')]));

      const result = await new GithubProvider().fetchRange(
        'github.com/acme/service',
        '1.0.0',
        '2.0.0',
      );

      expect(result.notes.map((note) => note.title)).toStrictEqual(['Release 1.5.0-v']);
    });

    test('a release record without a title still maps through the fallbacks', async () => {
      mockAxiosGet.mockResolvedValueOnce(ok([{ tag_name: 'v1.5.0' }]));

      const result = await new GithubProvider().fetchRange(
        'github.com/acme/service',
        '1.0.0',
        '2.0.0',
      );

      expect(result.notes).toStrictEqual([
        {
          title: 'v1.5.0',
          body: '',
          url: 'https://github.com/acme/service/releases/tag/v1.5.0',
          publishedAt: new Date(0).toISOString(),
          provider: 'github',
        },
      ]);
    });

    test('a full page requests the next page, and a short page ends the walk', async () => {
      const fullPage = Array.from({ length: 100 }, (_, index) => ({
        ...makeRelease(`v0.0.${index}`),
      }));
      mockAxiosGet
        .mockResolvedValueOnce(ok(fullPage))
        .mockResolvedValueOnce(ok([makeRelease('v1.5.0')]));

      const result = await new GithubProvider().fetchRange(
        'github.com/acme/service',
        '1.0.0',
        '2.0.0',
      );

      expect(mockAxiosGet.mock.calls.map(([url]) => url)).toStrictEqual([
        `${ENDPOINT_BASE}/releases?per_page=100&page=1`,
        `${ENDPOINT_BASE}/releases?per_page=100&page=2`,
      ]);
      expect(result.interrupted).toBe(false);
      expect(result.notes).toHaveLength(1);
    });
  });
});
