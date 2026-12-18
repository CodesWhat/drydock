import axios from 'axios';
import { ddEnvVars, getVersion } from '../../../configuration/index.js';
import { getRegistryRequestTimeoutMs } from '../../configuration.js';
import Ghcr, { getGhcrVersionsMaxPages } from './Ghcr.js';

const USER_AGENT = `Drydock/${getVersion()}`;

vi.mock('axios');
vi.mock('../../token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

/**
 * Create a proper Axios-shaped error so that `axios.isAxiosError(err)` returns
 * true and `err.response.status` carries the expected HTTP status code.
 */
function makeAxiosError(status: number) {
  const err = new Error(`Request failed with status code ${status}`) as Error & {
    isAxiosError: boolean;
    response: { status: number };
  };
  err.isAxiosError = true;
  err.response = { status };
  return err;
}

describe('GitHub Container Registry', () => {
  let ghcr;

  beforeEach(async () => {
    axios.mockReset();
    axios.mockResolvedValue({ data: { token: 'registry-token' } });
    // Restore the real isAxiosError behaviour: check for the `.isAxiosError` flag
    // that our makeAxiosError helper sets on the thrown error objects.
    (axios as any).isAxiosError = (err: unknown): boolean =>
      err != null &&
      typeof err === 'object' &&
      (err as { isAxiosError?: boolean }).isAxiosError === true;
    ghcr = new Ghcr();
    await ghcr.register('registry', 'ghcr', 'test', {
      username: 'testuser',
      token: 'testtoken',
    });
  });

  test('should create instance', async () => {
    expect(ghcr).toBeDefined();
    expect(ghcr).toBeInstanceOf(Ghcr);
  });

  test('lists tags in creation order', () => {
    expect((ghcr as any).listsTagsInCreationOrder()).toBe(true);
  });

  test('should match registry', async () => {
    expect(ghcr.match({ registry: { url: 'ghcr.io' } })).toBe(true);
    expect(ghcr.match({ registry: { url: 'docker.io' } })).toBe(false);
  });

  test.each(['evilghcr.io', 'ghcrXio', 'ghcr.io.attacker.com'])(
    'match should reject the ghcr.io lookalike %s',
    (registryUrl) => {
      expect(ghcr.match({ registry: { url: registryUrl } })).toBe(false);
    },
  );

  test.each(['ghcr.io'])('match should still accept %s', (registryUrl) => {
    expect(ghcr.match({ registry: { url: registryUrl } })).toBe(true);
  });

  test('should normalize image name', async () => {
    const image = { name: 'user/repo', registry: { url: 'ghcr.io' } };
    const normalized = ghcr.normalizeImage(image);
    expect(normalized.name).toBe('user/repo');
    expect(normalized.registry.url).toBe('https://ghcr.io/v2');
  });

  test('should not modify URL if already starts with https', async () => {
    const image = {
      name: 'user/repo',
      registry: { url: 'https://ghcr.io/v2' },
    };
    const normalized = ghcr.normalizeImage(image);
    expect(normalized.registry.url).toBe('https://ghcr.io/v2');
  });

  test('should mask configuration token', async () => {
    ghcr.configuration = { username: 'testuser', token: 'secret_token' };
    const masked = ghcr.maskConfiguration();
    expect(masked.username).toBe('testuser');
    expect(masked.token).toBe('[REDACTED]');
  });

  test('should return auth pull credentials', async () => {
    ghcr.configuration = { username: 'testuser', token: 'testtoken' };
    const auth = await ghcr.getAuthPull();
    expect(auth).toEqual({
      username: 'testuser',
      password: 'testtoken',
    });
  });

  test('should return undefined auth pull when no credentials', async () => {
    ghcr.configuration = {};
    const auth = await ghcr.getAuthPull();
    expect(auth).toBeUndefined();
  });

  test('should authenticate with token', async () => {
    ghcr.configuration = { username: 'test-user', token: 'test-token' };
    const image = { name: 'user/repo' };
    const requestOptions = {
      headers: {},
      url: 'https://ghcr.io/v2/user/repo/manifests/latest',
    };

    const result = await ghcr.authenticate(image, requestOptions);

    const expectedBasic = Buffer.from('test-user:test-token', 'utf-8').toString('base64');
    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://ghcr.io/token?service=ghcr.io&scope=repository%3Auser%2Frepo%3Apull',
      maxRedirects: 0,
      maxContentLength: 1048576,
      timeout: 30000,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        Authorization: `Basic ${expectedBasic}`,
      },
    });
    expect(result.headers.Authorization).toBe('Bearer registry-token');
  });

  test('should throw actionable error when configured credentials are rejected with 403', async () => {
    ghcr.configuration = { username: 'test-user', token: 'test-token' };
    axios.mockRejectedValueOnce(new Error('Request failed with status code 403'));
    const image = { name: 'user/repo' };
    const requestOptions = {
      headers: {},
      url: 'https://ghcr.io/v2/user/repo/manifests/latest',
    };

    await expect(ghcr.authenticate(image, requestOptions)).rejects.toThrow(
      /Authentication failed for registry ghcr\.test \(HTTP 403\): GHCR credentials were rejected/,
    );

    const expectedBasic = Buffer.from('test-user:test-token', 'utf-8').toString('base64');
    expect(axios).toHaveBeenCalledTimes(1);
    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://ghcr.io/token?service=ghcr.io&scope=repository%3Auser%2Frepo%3Apull',
      maxRedirects: 0,
      maxContentLength: 1048576,
      timeout: 30000,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        Authorization: `Basic ${expectedBasic}`,
      },
    });
  });

  test('should not retry anonymously when no credentials are configured', async () => {
    ghcr.configuration = {};
    axios.mockRejectedValueOnce(new Error('Request failed with status code 403'));
    const image = { name: 'user/repo' };
    const requestOptions = {
      headers: {},
      url: 'https://ghcr.io/v2/user/repo/manifests/latest',
    };

    await expect(ghcr.authenticate(image, requestOptions)).rejects.toThrow('status code 403');
    expect(axios).toHaveBeenCalledTimes(1);
  });

  test('should not retry anonymously for non-auth token failures', async () => {
    ghcr.configuration = { username: 'test-user', token: 'test-token' };
    axios.mockRejectedValueOnce(new Error('Request failed with status code 500'));
    const image = { name: 'user/repo' };
    const requestOptions = {
      headers: {},
      url: 'https://ghcr.io/v2/user/repo/manifests/latest',
    };

    await expect(ghcr.authenticate(image, requestOptions)).rejects.toThrow('status code 500');
    expect(axios).toHaveBeenCalledTimes(1);
  });

  test('should not retry when auth call rejects with a non-Error value', async () => {
    ghcr.configuration = { username: 'test-user', token: 'test-token' };
    axios.mockRejectedValueOnce('raw failure');
    const image = { name: 'user/repo' };
    const requestOptions = {
      headers: {},
      url: 'https://ghcr.io/v2/user/repo/manifests/latest',
    };

    await expect(ghcr.authenticate(image, requestOptions)).rejects.toThrow(
      'token request failed (raw failure)',
    );
    expect(axios).toHaveBeenCalledTimes(1);
  });

  test('should authenticate without token', async () => {
    ghcr.configuration = {};
    const image = { name: 'user/repo' };
    const requestOptions = {
      headers: {},
      url: 'https://ghcr.io/v2/user/repo/manifests/latest',
    };

    const result = await ghcr.authenticate(image, requestOptions);

    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://ghcr.io/token?service=ghcr.io&scope=repository%3Auser%2Frepo%3Apull',
      maxRedirects: 0,
      maxContentLength: 1048576,
      timeout: 30000,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
    });
    expect(result.headers.Authorization).toBe('Bearer registry-token');
  });

  test('should authenticate with token endpoint access_token field', async () => {
    ghcr.configuration = {};
    axios.mockResolvedValueOnce({ data: { access_token: 'access-token' } });
    const image = { name: 'user/repo' };
    const requestOptions = {
      headers: {},
      url: 'https://ghcr.io/v2/user/repo/manifests/latest',
    };

    const result = await ghcr.authenticate(image, requestOptions);

    expect(result.headers.Authorization).toBe('Bearer access-token');
  });

  test('should use configured credentials when resolving a Bearer challenge', async () => {
    ghcr.configuration = { username: 'test-user', token: 'test-token' };
    axios.mockResolvedValueOnce({ data: { access_token: 'challenge-token' } });

    const result = await (ghcr as any).resolveBearerChallengeOptions(
      {
        headers: {},
        url: 'https://ghcr.io/v2/user/repo/manifests/latest',
      },
      'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:user/repo:pull"',
      { name: 'user/repo' },
    );

    const expectedBasic = Buffer.from('test-user:test-token', 'utf-8').toString('base64');
    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://ghcr.io/token?service=ghcr.io&scope=repository%3Auser%2Frepo%3Apull',
      maxRedirects: 0,
      maxContentLength: 1048576,
      timeout: 30000,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        Authorization: `Basic ${expectedBasic}`,
      },
    });
    expect(result.headers.Authorization).toBe('Bearer challenge-token');
  });

  test('should fetch published date from GHCR package versions API (org endpoint)', async () => {
    axios.mockResolvedValueOnce({
      data: [
        {
          updated_at: '2026-03-02T09:30:00.000Z',
          metadata: {
            container: {
              tags: ['1.2.3', 'latest'],
            },
          },
        },
      ],
    });

    const publishedAt = await ghcr.getImagePublishedAt(
      { name: 'acme/widgets', tag: { value: 'latest' } },
      '1.2.3',
    );

    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://api.github.com/orgs/acme/packages/container/widgets/versions?per_page=100',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
        Authorization: 'Bearer testtoken',
      },
      timeout: getRegistryRequestTimeoutMs(),
      maxContentLength: 8388608,
    });
    expect(publishedAt).toBe('2026-03-02T09:30:00.000Z');
  });

  test('should fallback to GHCR user endpoint when org package lookup returns 404', async () => {
    axios.mockRejectedValueOnce(makeAxiosError(404)).mockResolvedValueOnce({
      data: [
        {
          updated_at: '2026-03-05T10:00:00.000Z',
          metadata: {
            container: {
              tags: ['2.0.0'],
            },
          },
        },
      ],
    });

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'octocat/demo',
      tag: { value: '2.0.0' },
    });

    expect(axios).toHaveBeenNthCalledWith(1, {
      method: 'GET',
      url: 'https://api.github.com/orgs/octocat/packages/container/demo/versions?per_page=100',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
        Authorization: 'Bearer testtoken',
      },
      timeout: getRegistryRequestTimeoutMs(),
      maxContentLength: 8388608,
    });
    expect(axios).toHaveBeenNthCalledWith(2, {
      method: 'GET',
      url: 'https://api.github.com/users/octocat/packages/container/demo/versions?per_page=100',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
        Authorization: 'Bearer testtoken',
      },
      timeout: getRegistryRequestTimeoutMs(),
      maxContentLength: 8388608,
    });
    expect(publishedAt).toBe('2026-03-05T10:00:00.000Z');
  });

  test('should return undefined when GHCR versions do not include the requested tag', async () => {
    axios.mockResolvedValueOnce({
      data: [
        {
          updated_at: '2026-03-02T09:30:00.000Z',
          metadata: {
            container: {
              tags: ['not-requested'],
            },
          },
        },
      ],
    });

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'acme/widgets',
      tag: { value: '1.2.3' },
    });

    expect(publishedAt).toBeUndefined();
  });

  test('keeps empty package names out of the poll cache', async () => {
    ghcr.startDigestCachePollCycle();
    const lookup = vi.spyOn(ghcr, 'memoizePublishedAt');
    expect(await ghcr.getImagePublishedAt({ name: '', tag: { value: '1.2.3' } })).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    expect(axios).not.toHaveBeenCalled();
  });

  test('should return undefined for invalid GHCR image/tag inputs', async () => {
    const missingTag = await ghcr.getImagePublishedAt({
      name: 'acme/widgets',
      tag: { value: '' },
    });
    const missingPackagePath = await ghcr.getImagePublishedAt({
      name: 'acme',
      tag: { value: '1.2.3' },
    });
    const missingName = await ghcr.getImagePublishedAt({
      name: '',
      tag: { value: '1.2.3' },
    });

    expect(missingTag).toBeUndefined();
    expect(missingPackagePath).toBeUndefined();
    expect(missingName).toBeUndefined();
    expect(axios).not.toHaveBeenCalled();
  });

  test('should return undefined when GHCR versions payload is not an array', async () => {
    axios.mockResolvedValueOnce({
      data: { message: 'not-an-array' },
    });

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'acme/widgets',
      tag: { value: '1.2.3' },
    });

    expect(publishedAt).toBeUndefined();
  });

  test('should return undefined when GHCR updated_at is not a valid date', async () => {
    axios.mockResolvedValueOnce({
      data: [
        {
          updated_at: 'invalid-date',
          metadata: {
            container: {
              tags: ['1.2.3'],
            },
          },
        },
      ],
    });

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'acme/widgets',
      tag: { value: '1.2.3' },
    });

    expect(publishedAt).toBeUndefined();
  });

  test('should rethrow GHCR org lookup errors that are not 404', async () => {
    axios.mockRejectedValueOnce(new Error('Request failed with status code 500'));

    await expect(
      ghcr.getImagePublishedAt({
        name: 'acme/widgets',
        tag: { value: '1.2.3' },
      }),
    ).rejects.toThrow('status code 500');
  });

  test('should return undefined when both GHCR org and user lookups return 404', async () => {
    axios.mockRejectedValueOnce(makeAxiosError(404)).mockRejectedValueOnce(makeAxiosError(404));

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'octocat/demo',
      tag: { value: '2.0.0' },
    });

    expect(publishedAt).toBeUndefined();
  });

  test('should rethrow non-404 errors from GHCR user lookup fallback', async () => {
    axios
      .mockRejectedValueOnce(makeAxiosError(404))
      .mockRejectedValueOnce(new Error('Request failed with status code 500'));

    await expect(
      ghcr.getImagePublishedAt({
        name: 'octocat/demo',
        tag: { value: '2.0.0' },
      }),
    ).rejects.toThrow('status code 500');
  });

  test('skips the packages API for anonymous pulls', async () => {
    ghcr.configuration = {};
    expect(
      await ghcr.getImagePublishedAt({ name: 'acme/widgets', tag: { value: '1.2.3' } }),
    ).toBeUndefined();
    expect(axios).not.toHaveBeenCalled();
  });

  test('should ignore non-Error values when parsing rejected credential status', async () => {
    expect((ghcr as any).getRejectedCredentialStatus('raw-failure')).toBeUndefined();
  });

  test('isNotFoundError: plain Error with status-code-404 message is not treated as a 404 (axios check required)', async () => {
    // A plain Error (no .isAxiosError flag) mentioning "status code 404" must NOT
    // be swallowed — it must propagate as an unexpected error.
    axios
      .mockRejectedValueOnce(new Error('Request failed with status code 404'))
      .mockRejectedValueOnce(new Error('Some other error'));

    await expect(
      ghcr.getImagePublishedAt({
        name: 'acme/widgets',
        tag: { value: '1.2.3' },
      }),
    ).rejects.toThrow('Request failed with status code 404');
  });

  test('isNotFoundError: proper AxiosError with status 404 is treated as a 404 and falls back to user endpoint', async () => {
    axios.mockRejectedValueOnce(makeAxiosError(404)).mockResolvedValueOnce({ data: [] });

    const result = await ghcr.getImagePublishedAt({
      name: 'octocat/demo',
      tag: { value: '1.0.0' },
    });

    expect(result).toBeUndefined();
    expect(axios).toHaveBeenCalledTimes(2);
  });

  test('should validate string configuration', async () => {
    expect(() => ghcr.validateConfiguration('')).not.toThrow();
    expect(() => ghcr.validateConfiguration('some-string')).not.toThrow();
  });

  test('should return undefined auth pull when missing username', async () => {
    ghcr.configuration = { token: 'test-token' };
    const auth = await ghcr.getAuthPull();
    expect(auth).toBeUndefined();
  });

  test('should return undefined auth pull when missing token', async () => {
    ghcr.configuration = { username: 'testuser' };
    const auth = await ghcr.getAuthPull();
    expect(auth).toBeUndefined();
  });

  test('publishedAtIsPushDate is true on Ghcr', () => {
    expect(ghcr.publishedAtIsPushDate).toBe(true);
  });

  test('should paginate via the Link header and return a tag found on page 2 of org endpoint', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      updated_at: '2026-01-01T00:00:00.000Z',
      metadata: { container: { tags: [`v0.${i}.0`] } },
    }));
    const page2 = [
      {
        updated_at: '2026-06-01T12:00:00.000Z',
        metadata: { container: { tags: ['target-tag'] } },
      },
    ];
    const page2Url =
      'https://api.github.com/orgs/acme/packages/container/widgets/versions?per_page=100&page=2';

    axios
      .mockResolvedValueOnce({
        data: page1,
        headers: { link: `<${page2Url}>; rel="next", <${page2Url}>; rel="last"` },
      })
      .mockResolvedValueOnce({ data: page2, headers: {} });

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'acme/widgets',
      tag: { value: 'target-tag' },
    });

    expect(publishedAt).toBe('2026-06-01T12:00:00.000Z');
    expect(axios).toHaveBeenCalledTimes(2);
    expect(axios).toHaveBeenNthCalledWith(1, {
      method: 'GET',
      url: 'https://api.github.com/orgs/acme/packages/container/widgets/versions?per_page=100',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
        Authorization: 'Bearer testtoken',
      },
      timeout: getRegistryRequestTimeoutMs(),
      maxContentLength: 8388608,
    });
    // Follows the literal Link: rel="next" URL, not a reconstructed page=N query param.
    expect(axios).toHaveBeenNthCalledWith(2, {
      method: 'GET',
      url: page2Url,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
        Authorization: 'Bearer testtoken',
      },
      timeout: getRegistryRequestTimeoutMs(),
      maxContentLength: 8388608,
    });
  });

  test('sends the shared registry request timeout on every paged request (#678)', async () => {
    axios.mockResolvedValueOnce({
      data: [{ updated_at: '2026-01-01T00:00:00.000Z', metadata: { container: { tags: ['v1'] } } }],
      headers: {},
    });

    await ghcr.getImagePublishedAt({ name: 'acme/widgets', tag: { value: 'not-here' } });

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({ timeout: getRegistryRequestTimeoutMs() }),
    );
  });

  test('does not follow a Link: rel="next" URL whose origin differs from the API base — stops pagination and warns (token exfiltration guard, #678)', async () => {
    const evilUrl = 'https://evil.example.com/steal-the-token';
    axios.mockResolvedValueOnce({
      data: [{ updated_at: '2026-01-01T00:00:00.000Z', metadata: { container: { tags: ['v1'] } } }],
      headers: { link: `<${evilUrl}>; rel="next"` },
    });
    const warnSpy = vi.spyOn(ghcr.log, 'warn');

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'acme/widgets',
      tag: { value: 'not-here' },
    });

    expect(publishedAt).toBeUndefined();
    // Only the first (same-origin) request is made — the off-origin next URL is
    // never sent to axios, so the Authorization header can never reach evil.example.com.
    expect(axios).toHaveBeenCalledTimes(1);
    expect(axios).not.toHaveBeenCalledWith(expect.objectContaining({ url: evilUrl }));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('outside the expected origin'));
  });

  test('treats a malformed Link: rel="next" URL as cross-origin and stops pagination (#678)', async () => {
    axios.mockResolvedValueOnce({
      data: [{ updated_at: '2026-01-01T00:00:00.000Z', metadata: { container: { tags: ['v1'] } } }],
      headers: { link: '<not a valid url>; rel="next"' },
    });
    const warnSpy = vi.spyOn(ghcr.log, 'warn');

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'acme/widgets',
      tag: { value: 'not-here' },
    });

    expect(publishedAt).toBeUndefined();
    expect(axios).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('outside the expected origin'));
  });

  test('should follow Link-header pagination past the old 10-page cap and find a tag on page 15', async () => {
    const buildPage = (n: number, tags: string[]) => [
      { updated_at: '2026-01-01T00:00:00.000Z', metadata: { container: { tags } } },
    ];
    for (let page = 1; page <= 14; page++) {
      const nextUrl = `https://api.github.com/orgs/acme/packages/container/big-package/versions?per_page=100&page=${page + 1}`;
      axios.mockResolvedValueOnce({
        data: buildPage(page, [`not-it-${page}`]),
        headers: { link: `<${nextUrl}>; rel="next"` },
      });
    }
    axios.mockResolvedValueOnce({
      data: [
        {
          updated_at: '2026-07-01T00:00:00.000Z',
          metadata: { container: { tags: ['deep-page-tag'] } },
        },
      ],
      headers: {},
    });

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'acme/big-package',
      tag: { value: 'deep-page-tag' },
    });

    expect(publishedAt).toBe('2026-07-01T00:00:00.000Z');
    expect(axios).toHaveBeenCalledTimes(15);
  });

  test('treats a Link header with only rel="last" (no rel="next") as the natural end of the list', async () => {
    axios.mockResolvedValueOnce({
      data: [{ updated_at: '2026-01-01T00:00:00.000Z', metadata: { container: { tags: ['v1'] } } }],
      headers: {
        link: '<https://api.github.com/orgs/acme/packages/container/widgets/versions?per_page=100&page=1>; rel="last"',
      },
    });
    const warnSpy = vi.spyOn(ghcr.log, 'warn');

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'acme/widgets',
      tag: { value: 'not-here' },
    });

    expect(publishedAt).toBeUndefined();
    expect(axios).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('reaches the natural end of the list (no Link header) with the tag never found — no warning', async () => {
    axios.mockResolvedValueOnce({
      data: [{ updated_at: '2026-01-01T00:00:00.000Z', metadata: { container: { tags: ['v1'] } } }],
      headers: {},
    });
    const warnSpy = vi.spyOn(ghcr.log, 'warn');

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'acme/widgets',
      tag: { value: 'not-here' },
    });

    expect(publishedAt).toBeUndefined();
    // No Link: rel="next" header — the list ended naturally, so only one page is fetched.
    expect(axios).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('stops at the configurable safety cap when Link: rel="next" is present indefinitely, logs a warning', async () => {
    ddEnvVars.DD_GHCR_VERSIONS_MAX_PAGES = '5';
    try {
      const { default: FreshGhcr } = await import('./Ghcr.js');
      const freshAxios = (await import('axios')).default as unknown as ReturnType<typeof vi.fn>;
      (freshAxios as any).mockReset();
      (freshAxios as any).isAxiosError = (err: unknown): boolean =>
        err != null &&
        typeof err === 'object' &&
        (err as { isAxiosError?: boolean }).isAxiosError === true;

      const freshGhcr = new FreshGhcr();
      await freshGhcr.register('registry', 'ghcr', 'test', {
        username: 'testuser',
        token: 'testtoken',
      });
      const warnSpy = vi.spyOn(freshGhcr.log, 'warn');

      const nextUrl =
        'https://api.github.com/orgs/acme/packages/container/endless/versions?per_page=100&page=next';
      (freshAxios as any).mockResolvedValue({
        data: [
          { updated_at: '2026-01-01T00:00:00.000Z', metadata: { container: { tags: ['nope'] } } },
        ],
        headers: { link: `<${nextUrl}>; rel="next"` },
      });

      const publishedAt = await freshGhcr.getImagePublishedAt({
        name: 'acme/endless',
        tag: { value: 'never-found' },
      });

      expect(publishedAt).toBeUndefined();
      // The org lookup never 404s, so only the org branch runs; it stops exactly
      // at the 5-page cap even though a Link: rel="next" header keeps offering more.
      expect(freshAxios).toHaveBeenCalledTimes(5);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('exceeded 5 pages'));
    } finally {
      delete ddEnvVars.DD_GHCR_VERSIONS_MAX_PAGES;
    }
  });

  test('DD_GHCR_VERSIONS_MAX_PAGES env override is respected', async () => {
    ddEnvVars.DD_GHCR_VERSIONS_MAX_PAGES = '3';
    try {
      expect(getGhcrVersionsMaxPages()).toBe(3);
      ddEnvVars.DD_GHCR_VERSIONS_MAX_PAGES = '0';
      expect(getGhcrVersionsMaxPages()).toBe(500);
    } finally {
      delete ddEnvVars.DD_GHCR_VERSIONS_MAX_PAGES;
    }
  });

  test('should paginate the user endpoint after org 404 and return a tag found on page 2', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      updated_at: '2026-01-01T00:00:00.000Z',
      metadata: { container: { tags: [`v0.${i}.0`] } },
    }));
    const page2 = [
      {
        updated_at: '2026-06-15T08:00:00.000Z',
        metadata: { container: { tags: ['user-page2-tag'] } },
      },
    ];
    const page2Url =
      'https://api.github.com/users/octocat/packages/container/demo/versions?per_page=100&page=2';

    axios
      .mockRejectedValueOnce(makeAxiosError(404)) // org 404
      .mockResolvedValueOnce({
        data: page1,
        headers: { link: `<${page2Url}>; rel="next"` },
      }) // user page 1: no match
      .mockResolvedValueOnce({ data: page2, headers: {} }); // user page 2: match

    const publishedAt = await ghcr.getImagePublishedAt({
      name: 'octocat/demo',
      tag: { value: 'user-page2-tag' },
    });

    expect(publishedAt).toBe('2026-06-15T08:00:00.000Z');
    expect(axios).toHaveBeenCalledTimes(3);
    expect(axios).toHaveBeenNthCalledWith(2, {
      method: 'GET',
      url: 'https://api.github.com/users/octocat/packages/container/demo/versions?per_page=100',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
        Authorization: 'Bearer testtoken',
      },
      timeout: getRegistryRequestTimeoutMs(),
      maxContentLength: 8388608,
    });
    expect(axios).toHaveBeenNthCalledWith(3, {
      method: 'GET',
      url: page2Url,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
        Authorization: 'Bearer testtoken',
      },
      timeout: getRegistryRequestTimeoutMs(),
      maxContentLength: 8388608,
    });
  });

  describe('poll-cycle publish-date cache', () => {
    const versionsPage = {
      data: [
        {
          updated_at: '2026-03-02T09:30:00.000Z',
          metadata: { container: { tags: ['1.2.3'] } },
        },
      ],
    };
    const image = (tag: string) => ({ name: 'acme/widgets', tag: { value: tag } });

    test('containers sharing an image and tag hit the GitHub API once per cycle', async () => {
      axios.mockResolvedValue(versionsPage);
      ghcr.startDigestCachePollCycle();

      const results = await Promise.all([
        ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3', { usePollCycleCache: true }),
        ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3', { usePollCycleCache: true }),
      ]);
      await ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3', { usePollCycleCache: true });

      expect(results).toEqual(['2026-03-02T09:30:00.000Z', '2026-03-02T09:30:00.000Z']);
      expect(axios).toHaveBeenCalledTimes(1);
    });

    test('a new poll cycle looks the date up again', async () => {
      axios.mockResolvedValue(versionsPage);
      ghcr.startDigestCachePollCycle();
      await ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3');
      ghcr.startDigestCachePollCycle();
      await ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3');

      expect(axios).toHaveBeenCalledTimes(2);
    });

    test('a failed lookup is not cached', async () => {
      axios.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(versionsPage);
      ghcr.startDigestCachePollCycle();

      await expect(ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3')).rejects.toThrow('boom');
      await expect(ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3')).resolves.toBe(
        '2026-03-02T09:30:00.000Z',
      );
      expect(axios).toHaveBeenCalledTimes(2);
    });

    test('a failure that lands after the cycle restarted leaves the new entry alone', async () => {
      let rejectFirst: (error: Error) => void = () => undefined;
      axios
        .mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectFirst = reject)))
        .mockResolvedValue(versionsPage);
      ghcr.startDigestCachePollCycle();
      const stale = ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3');
      ghcr.startDigestCachePollCycle();
      await ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3');
      rejectFirst(new Error('late'));
      await expect(stale).rejects.toThrow('late');
      await ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3');

      expect(axios).toHaveBeenCalledTimes(2);
    });

    test('keys the cache by registry url as well as image and tag', async () => {
      axios.mockResolvedValue(versionsPage);
      ghcr.startDigestCachePollCycle();
      const withRegistry = { ...image('1.2.3'), registry: { url: 'ghcr.io' } };
      await ghcr.getImagePublishedAt(withRegistry, '1.2.3');
      await ghcr.getImagePublishedAt(withRegistry, '1.2.3');

      expect(axios).toHaveBeenCalledTimes(1);
    });

    test('opting out of the poll-cycle cache always looks up', async () => {
      axios.mockResolvedValue(versionsPage);
      ghcr.startDigestCachePollCycle();
      await ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3', { usePollCycleCache: false });
      await ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3', { usePollCycleCache: false });

      expect(axios).toHaveBeenCalledTimes(2);
    });

    test('rate-limits each versions page request', async () => {
      const { acquireToken } = await import('../../token-bucket.js');
      vi.mocked(acquireToken).mockClear();
      axios.mockResolvedValue(versionsPage);
      await ghcr.getImagePublishedAt(image('1.2.3'), '1.2.3');

      expect(acquireToken).toHaveBeenCalledTimes(1);
    });
  });
});
