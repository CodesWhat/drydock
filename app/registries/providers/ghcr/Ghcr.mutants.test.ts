import axios from 'axios';
import { ddEnvVars, getVersion } from '../../../configuration/index.js';
import Ghcr from './Ghcr.js';

const USER_AGENT = `Drydock/${getVersion()}`;

vi.mock('axios');
vi.mock('../../token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

const axiosMock = axios as unknown as ReturnType<typeof vi.fn> & { isAxiosError: unknown };

function makeAxiosError(status?: number) {
  const err = new Error(
    status === undefined ? 'socket hang up' : `Request failed with status code ${status}`,
  ) as Error & { isAxiosError: boolean; response?: { status: number } };
  err.isAxiosError = true;
  if (status !== undefined) {
    err.response = { status };
  }
  return err;
}

function version(tags: string[] | undefined, updatedAt: unknown) {
  return {
    updated_at: updatedAt,
    metadata: { container: { tags } },
  };
}

const API_ORG = 'https://api.github.com/orgs/acme/packages/container/widgets/versions';

describe('Ghcr mutation pins', () => {
  let ghcr: any;
  const userName = 'u'.repeat(10);
  const secret = 's'.repeat(24);

  beforeEach(async () => {
    axiosMock.mockReset();
    axiosMock.mockResolvedValue({ data: { token: 'registry-token' } });
    axiosMock.isAxiosError = (err: unknown): boolean =>
      err != null &&
      typeof err === 'object' &&
      (err as { isAxiosError?: boolean }).isAxiosError === true;
    ghcr = new Ghcr();
    await ghcr.register('registry', 'ghcr', 'test', { username: userName, token: secret });
  });

  describe('token exchange', () => {
    test('trusts ghcr.io as a token host even when the request targets a mirror host', async () => {
      const result = await ghcr.authenticate(
        { name: 'user/repo' },
        { headers: {}, url: 'https://mirror.example/v2/user/repo/manifests/latest' },
      );
      expect(result.headers.Authorization).toBe('Bearer registry-token');
    });

    test('refuses a Bearer challenge realm on an untrusted host and never sends credentials there', async () => {
      const result = await ghcr.resolveBearerChallengeOptions(
        { headers: {}, url: 'https://ghcr.io/v2/user/repo/manifests/latest' },
        'Bearer realm="https://evil.example/token",service="ghcr.io",scope="repository:user/repo:pull"',
        { name: 'user/repo' },
      );
      expect(result).toBeUndefined();
      expect(axiosMock).not.toHaveBeenCalled();
    });

    test('sends Basic credentials only to the ghcr.io token endpoint', async () => {
      await ghcr.authenticate(
        { name: 'user/repo' },
        { headers: {}, url: 'https://ghcr.io/v2/user/repo/manifests/latest' },
      );
      const [request] = axiosMock.mock.calls[0];
      expect(new URL(request.url).hostname).toBe('ghcr.io');
      expect(request.headers.Authorization).toBe(
        `Basic ${Buffer.from(`${userName}:${secret}`, 'utf-8').toString('base64')}`,
      );
    });

    test.each([
      ['only a username', { username: 'u'.repeat(10) }],
      ['only a token', { token: 's'.repeat(24) }],
      ['an empty username', { username: '', token: 's'.repeat(24) }],
      ['an empty token', { username: 'u'.repeat(10), token: '' }],
    ])('requests the token anonymously when the configuration has %s', async (_label, config) => {
      ghcr.configuration = config;
      await ghcr.authenticate(
        { name: 'user/repo' },
        { headers: {}, url: 'https://ghcr.io/v2/user/repo/manifests/latest' },
      );
      const [request] = axiosMock.mock.calls[0];
      expect(request.headers).toStrictEqual({
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      });
    });

    test('Bearer challenge options expose the same credentials as authenticate', () => {
      const options = ghcr.getBearerChallengeAuthOptions();
      expect(options.credentials).toBe(
        Buffer.from(`${userName}:${secret}`, 'utf-8').toString('base64'),
      );
      ghcr.configuration = { username: userName };
      expect(ghcr.getBearerChallengeAuthOptions().credentials).toBeUndefined();
    });

    test('token extractor prefers token, falls back to access_token and tolerates a missing body', () => {
      const { tokenExtractor } = ghcr.getBearerChallengeAuthOptions();
      expect(tokenExtractor({ data: { token: 'a', access_token: 'b' } })).toBe('a');
      expect(tokenExtractor({ data: { access_token: 'b' } })).toBe('b');
      expect(tokenExtractor({ data: {} })).toBeUndefined();
      expect(tokenExtractor({})).toBeUndefined();
    });

    test('a rejected credential error names the provider but not the token', async () => {
      axiosMock.mockRejectedValueOnce(new Error('Request failed with status code 401'));
      const failure = await ghcr
        .authenticate(
          { name: 'user/repo' },
          { headers: {}, url: 'https://ghcr.io/v2/user/repo/manifests/latest' },
        )
        .catch((error: Error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toContain('GHCR credentials were rejected');
      expect(failure.message).not.toContain(secret);
      expect(failure.message).not.toContain(userName);
    });
  });

  describe('published-at lookup', () => {
    test('sends the Authorization header only to api.github.com and only with a non-empty token', async () => {
      axiosMock.mockResolvedValueOnce({ data: [version(['1.0.0'], '2026-01-01T00:00:00.000Z')] });
      await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0');
      const [request] = axiosMock.mock.calls[0];
      expect(new URL(request.url).hostname).toBe('api.github.com');
      expect(request.headers).toStrictEqual({
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
        Authorization: `Bearer ${secret}`,
      });
    });

    test.each([
      ['an empty token', { username: 'u'.repeat(10), token: '' }],
      ['a non-string token', { username: 'u'.repeat(10), token: 12345 }],
    ])('omits the Authorization header for %s', async (_label, config) => {
      ghcr.configuration = config;
      axiosMock.mockResolvedValueOnce({ data: [version(['1.0.0'], '2026-01-01T00:00:00.000Z')] });
      await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0');
      expect(axiosMock.mock.calls[0][0].headers).toStrictEqual({
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
      });
    });

    test('omits the Authorization header when no configuration is loaded', async () => {
      ghcr.configuration = undefined;
      axiosMock.mockResolvedValueOnce({ data: [version(['1.0.0'], '2026-01-01T00:00:00.000Z')] });
      await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0');
      expect(axiosMock.mock.calls[0][0].headers).toStrictEqual({
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
      });
    });

    test('looks up the explicit tag rather than the image tag, and ignores an empty explicit tag', async () => {
      const data = [
        version(['image-tag'], '2026-01-01T00:00:00.000Z'),
        version(['explicit-tag'], '2026-02-02T00:00:00.000Z'),
      ];
      axiosMock.mockResolvedValue({ data });
      const image = { name: 'acme/widgets', tag: { value: 'image-tag' } };
      expect(await ghcr.getImagePublishedAt(image, 'explicit-tag')).toBe(
        '2026-02-02T00:00:00.000Z',
      );

      ghcr = new Ghcr();
      await ghcr.register('registry', 'ghcr', 'test', { username: userName, token: secret });
      expect(await ghcr.getImagePublishedAt(image, '')).toBe('2026-01-01T00:00:00.000Z');
    });

    test('falls back to the image tag when no explicit tag is given', async () => {
      axiosMock.mockResolvedValue({
        data: [
          version(['other'], '2026-03-03T00:00:00.000Z'),
          version(['image-tag'], '2026-01-01T00:00:00.000Z'),
        ],
      });
      expect(
        await ghcr.getImagePublishedAt({ name: 'acme/widgets', tag: { value: 'image-tag' } }),
      ).toBe('2026-01-01T00:00:00.000Z');
    });

    test('returns undefined without a request when neither an explicit nor an image tag exists', async () => {
      expect(await ghcr.getImagePublishedAt({ name: 'acme/widgets' })).toBeUndefined();
      expect(await ghcr.getImagePublishedAt({ name: 'acme/widgets', tag: {} }, '')).toBeUndefined();
      expect(axiosMock).not.toHaveBeenCalled();
    });

    test('returns undefined without a request for an empty or missing image name', async () => {
      expect(await ghcr.getImagePublishedAt({ name: '' }, '1.0.0')).toBeUndefined();
      expect(await ghcr.getImagePublishedAt({}, '1.0.0')).toBeUndefined();
      expect(axiosMock).not.toHaveBeenCalled();
    });

    test('keeps nested package paths and encodes each segment in the versions URL', async () => {
      axiosMock.mockResolvedValueOnce({ data: [version(['1.0.0'], '2026-01-01T00:00:00.000Z')] });
      await ghcr.getImagePublishedAt({ name: 'acme/team/widgets' }, '1.0.0');
      expect(axiosMock.mock.calls[0][0].url).toBe(
        'https://api.github.com/orgs/acme/packages/container/team%2Fwidgets/versions?per_page=100',
      );
    });

    test('uses the users endpoint with the same package path after an org 404', async () => {
      axiosMock
        .mockRejectedValueOnce(makeAxiosError(404))
        .mockResolvedValueOnce({ data: [version(['1.0.0'], '2026-01-01T00:00:00.000Z')] });
      await ghcr.getImagePublishedAt({ name: 'acme/team/widgets' }, '1.0.0');
      expect(axiosMock.mock.calls[1][0].url).toBe(
        'https://api.github.com/users/acme/packages/container/team%2Fwidgets/versions?per_page=100',
      );
    });

    test('skips malformed version entries while searching for the tag', async () => {
      axiosMock.mockResolvedValueOnce({
        data: [
          null,
          { updated_at: '2026-01-01T00:00:00.000Z' },
          { updated_at: '2026-01-01T00:00:00.000Z', metadata: {} },
          { updated_at: '2026-01-01T00:00:00.000Z', metadata: { container: {} } },
          version(['1.0.0'], '2026-04-04T00:00:00.000Z'),
        ],
      });
      expect(await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0')).toBe(
        '2026-04-04T00:00:00.000Z',
      );
    });

    test.each([
      ['a missing updated_at', undefined],
      ['a numeric updated_at', 2026],
      ['an unparseable updated_at', 'not a date'],
    ])('returns undefined for a matching version with %s', async (_label, updatedAt) => {
      axiosMock.mockResolvedValueOnce({ data: [version(['1.0.0'], updatedAt)] });
      expect(await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0')).toBeUndefined();
    });

    test('tolerates a response with no body and no headers at all', async () => {
      axiosMock.mockResolvedValueOnce(undefined);
      expect(await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0')).toBeUndefined();
    });

    test('tolerates a response with a body but no headers', async () => {
      axiosMock.mockResolvedValueOnce({ data: [version(['other'], '2026-01-01T00:00:00.000Z')] });
      expect(await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0')).toBeUndefined();
      expect(axiosMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('error classification', () => {
    test('rethrows an axios error without a response instead of treating it as a 404', async () => {
      const failure = makeAxiosError();
      axiosMock.mockRejectedValueOnce(failure);
      await expect(ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0')).rejects.toBe(
        failure,
      );
      expect(axiosMock).toHaveBeenCalledTimes(1);
    });

    test('rethrows an axios error with a non-404 status from the org lookup', async () => {
      const failure = makeAxiosError(500);
      axiosMock.mockRejectedValueOnce(failure);
      await expect(ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0')).rejects.toBe(
        failure,
      );
      expect(axiosMock).toHaveBeenCalledTimes(1);
    });

    test('does not treat a non-axios error carrying a 404 response as not found', async () => {
      const failure = Object.assign(new Error('odd'), { response: { status: 404 } });
      axiosMock.mockRejectedValueOnce(failure);
      await expect(ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0')).rejects.toBe(
        failure,
      );
      expect(axiosMock).toHaveBeenCalledTimes(1);
    });

    test('rethrows an axios error with a non-404 status from the user lookup', async () => {
      const failure = makeAxiosError(502);
      axiosMock.mockRejectedValueOnce(makeAxiosError(404)).mockRejectedValueOnce(failure);
      await expect(ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0')).rejects.toBe(
        failure,
      );
    });

    test('rethrows an axios error without a response from the user lookup', async () => {
      const failure = makeAxiosError();
      axiosMock.mockRejectedValueOnce(makeAxiosError(404)).mockRejectedValueOnce(failure);
      await expect(ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0')).rejects.toBe(
        failure,
      );
    });

    test('does not treat a non-axios error carrying a 404 response from the user lookup as not found', async () => {
      const failure = Object.assign(new Error('odd'), { response: { status: 404 } });
      axiosMock.mockRejectedValueOnce(makeAxiosError(404)).mockRejectedValueOnce(failure);
      await expect(ghcr.getImagePublishedAt({ name: 'acme/widgets' }, '1.0.0')).rejects.toBe(
        failure,
      );
    });
  });

  describe('Link header pagination', () => {
    const nextUrl = `${API_ORG}?per_page=100&page=2`;
    const page = (tag: string) => ({
      data: [version([tag], '2026-01-01T00:00:00.000Z')],
    });

    test.each([
      ['no space around the semicolon', `<${nextUrl}>;rel="next"`],
      ['spaces before the semicolon', `<${nextUrl}> ;rel="next"`],
      ['several spaces on both sides of the semicolon', `<${nextUrl}>   ;   rel="next"`],
      ['a tab after the semicolon', `<${nextUrl}>;\trel="next"`],
    ])('follows a rel="next" link written with %s', async (_label, link) => {
      axiosMock
        .mockResolvedValueOnce({ ...page('other'), headers: { link } })
        .mockResolvedValueOnce({
          data: [version(['wanted'], '2026-05-05T00:00:00.000Z')],
          headers: {},
        });
      expect(await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, 'wanted')).toBe(
        '2026-05-05T00:00:00.000Z',
      );
      expect(axiosMock.mock.calls[1][0].url).toBe(nextUrl);
    });

    test('does not warn when the next page is on the expected origin', async () => {
      const warn = vi.spyOn(ghcr.log, 'warn');
      axiosMock
        .mockResolvedValueOnce({ ...page('other'), headers: { link: `<${nextUrl}>; rel="next"` } })
        .mockResolvedValueOnce({ ...page('wanted'), headers: {} });
      await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, 'wanted');
      expect(warn).not.toHaveBeenCalled();
    });

    test('warns with the exact off-origin message and does not follow the link', async () => {
      const warn = vi.spyOn(ghcr.log, 'warn');
      const offOrigin = 'https://collector.example/steal?page=2';
      axiosMock.mockResolvedValueOnce({
        ...page('other'),
        headers: { link: `<${offOrigin}>; rel="next"` },
      });
      expect(await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, 'wanted')).toBeUndefined();
      expect(axiosMock).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        `GHCR versions pagination for ${API_ORG} received a Link: rel="next" URL ` +
          'outside the expected origin (https://api.github.com); refusing to follow it. ' +
          'publishedAt left untrusted for this candidate',
      );
    });

    test('warns with the exact safety-cap message', async () => {
      ddEnvVars.DD_GHCR_VERSIONS_MAX_PAGES = '3';
      try {
        const warn = vi.spyOn(ghcr.log, 'warn');
        axiosMock.mockResolvedValue({
          ...page('other'),
          headers: { link: `<${nextUrl}>; rel="next"` },
        });
        expect(await ghcr.getImagePublishedAt({ name: 'acme/widgets' }, 'wanted')).toBeUndefined();
        expect(axiosMock).toHaveBeenCalledTimes(3);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          `GHCR versions pagination for ${API_ORG} exceeded 3 pages ` +
            "(300+ versions) before finding tag 'wanted'; " +
            'publishedAt left untrusted for this candidate',
        );
      } finally {
        delete ddEnvVars.DD_GHCR_VERSIONS_MAX_PAGES;
      }
    });
  });

  describe('isSameOrigin', () => {
    test('only accepts a candidate on the expected origin and fails closed on a malformed one', () => {
      const instance = new Ghcr() as any;

      expect(instance.isSameOrigin('https://api.github.com/next', 'https://api.github.com')).toBe(
        true,
      );
      expect(instance.isSameOrigin('https://evil.example/next', 'https://api.github.com')).toBe(
        false,
      );
      expect(instance.isSameOrigin('not a url', 'https://api.github.com')).toBe(false);
    });
  });

  describe('getImagePublishedAt input checks', () => {
    test('returns undefined without a request when the image has no name', async () => {
      const instance = new Ghcr() as any;

      await expect(instance.getImagePublishedAt({ tag: { value: '1.2.3' } })).resolves.toBe(
        undefined,
      );
      await expect(
        instance.getImagePublishedAt({ name: 42, tag: { value: '1.2.3' } }),
      ).resolves.toBe(undefined);
      expect(axiosMock).not.toHaveBeenCalled();
    });
  });
});
