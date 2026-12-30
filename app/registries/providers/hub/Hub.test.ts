import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getVersion } from '../../../configuration/index.js';
import { getRegistryRequestTimeoutMs } from '../../configuration.js';
import Hub from './Hub.js';

const USER_AGENT = `Drydock/${getVersion()}`;

// Mock axios
vi.mock('axios', () => ({ default: vi.fn() }));

// Pass-through withRetry; no-op acquireToken — unit tests don't need real retry/rate-limiting
vi.mock('../../http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => requestFn()),
}));
vi.mock('../../token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

describe('Docker Hub Registry', () => {
  let hub;

  beforeEach(async () => {
    hub = new Hub();
    await hub.register('registry', 'hub', 'test', {});
    vi.clearAllMocks();
  });

  test('should create instance', async () => {
    expect(hub).toBeDefined();
    expect(hub).toBeInstanceOf(Hub);
  });

  test('should have correct registry url after init', async () => {
    expect(hub.configuration.url).toBe('https://registry-1.docker.io');
  });

  test('should match registry', async () => {
    expect(hub.match({ registry: { url: 'registry-1.docker.io' } })).toBe(true);
    expect(hub.match({ registry: { url: 'docker.io' } })).toBe(true);
    expect(hub.match({ registry: { url: undefined } })).toBe(true);
    expect(hub.match({ registry: { url: 'other.registry.com' } })).toBe(false);
  });

  test('should match missing registry object as Docker Hub default', async () => {
    expect(() => hub.match({})).not.toThrow();
    expect(hub.match({})).toBe(true);
  });

  test('should reject hostnames that bypass unescaped dot in regex', async () => {
    expect(hub.match({ registry: { url: 'dockerXio' } })).toBe(false);
    expect(hub.match({ registry: { url: 'evil-docker.io.attacker.com' } })).toBe(false);
    expect(hub.match({ registry: { url: 'notdocker.io' } })).toBe(false);
  });

  test('should keep matching its own canonical url across repeated normalization (#1591)', async () => {
    const once = hub.normalizeImage({ name: 'nginx', registry: { url: 'docker.io' } });
    expect(once.registry.url).toBe('https://registry-1.docker.io/v2');
    expect(hub.match(once)).toBe(true);
    const twice = hub.normalizeImage(once);
    expect(twice.registry.url).toBe('https://registry-1.docker.io/v2');
    expect(twice.name).toBe('library/nginx');
    expect(hub.match({ registry: { url: 'https://registry-1.docker.io' } })).toBe(true);
  });

  test('should still reject canonical-looking urls on other hosts (#1591)', async () => {
    expect(hub.match({ registry: { url: 'https://ghcr.io/v2' } })).toBe(false);
    expect(hub.match({ registry: { url: 'https://docker.io.attacker.com/v2' } })).toBe(false);
    expect(hub.match({ registry: { url: 'https://evil-docker.io/v2' } })).toBe(false);
  });

  test('should normalize image name for official images', async () => {
    const image = { name: 'nginx', registry: {} };
    const normalized = hub.normalizeImage(image);
    expect(normalized.name).toBe('library/nginx');
    expect(normalized.registry.url).toBe('https://registry-1.docker.io/v2');
  });

  test('should not normalize image name for user images', async () => {
    const image = { name: 'user/nginx', registry: {} };
    const normalized = hub.normalizeImage(image);
    expect(normalized.name).toBe('user/nginx');
    expect(normalized.registry.url).toBe('https://registry-1.docker.io/v2');
  });

  test('should keep undefined image name when normalizing', async () => {
    const image = { registry: {} };
    const normalized = hub.normalizeImage(image);
    expect(normalized.name).toBeUndefined();
    expect(normalized.registry.url).toBe('https://registry-1.docker.io/v2');
  });

  test('should mask configuration with token', async () => {
    hub.configuration = { login: 'testuser', token: 'secret_token' };
    const masked = hub.maskConfiguration();
    expect(masked.login).toBe('testuser');
    expect(masked.token).toBe('[REDACTED]');
  });

  test('should get image full name without registry prefix', async () => {
    const image = {
      name: 'library/nginx',
      registry: { url: 'https://registry-1.docker.io/v2' },
    };
    const fullName = hub.getImageFullName(image, '1.0.0');
    expect(fullName).toBe('nginx:1.0.0');
  });

  test('should get image full name for user images', async () => {
    const image = {
      name: 'user/nginx',
      registry: { url: 'https://registry-1.docker.io/v2' },
    };
    const fullName = hub.getImageFullName(image, '1.0.0');
    expect(fullName).toBe('user/nginx:1.0.0');
  });

  test('should preserve private mirror domain for images that look up tags from docker hub', async () => {
    // Regression for issue #336: when `dd.registry.lookup.image` diverts
    // tag/manifest queries to Docker Hub but the container is deployed from
    // a private mirror, the rebuilt image must retain the mirror's domain.
    const image = {
      name: 'nextcloud',
      registry: { url: 'myPrivateRegistry' },
    };
    const fullName = hub.getImageFullName(image, '33.0.2-apache');
    expect(fullName).toBe('myPrivateRegistry/nextcloud:33.0.2-apache');
  });

  test('should drop docker.io prefix for un-prefixed hub images', async () => {
    const image = {
      name: 'library/nginx',
      registry: { url: 'docker.io' },
    };
    const fullName = hub.getImageFullName(image, '1.27.0');
    expect(fullName).toBe('nginx:1.27.0');
  });

  test('should keep a dotted first segment of the image name from becoming the registry host', async () => {
    const image = {
      name: 'evil.example.com/x',
      registry: { url: 'https://registry-1.docker.io/v2' },
    };
    expect(hub.getImageFullName(image, '1.0')).toBe('docker.io/evil.example.com/x:1.0');
    expect(hub.getImageFullName(image, `sha256:${'a'.repeat(64)}`)).toBe(
      `docker.io/evil.example.com/x@sha256:${'a'.repeat(64)}`,
    );
    expect(
      hub.getImageFullName({ name: 'localhost/x', registry: { url: 'docker.io' } }, '1.0'),
    ).toBe('docker.io/localhost/x:1.0');
    expect(
      hub.getImageFullName({ name: 'host:5000/x', registry: { url: 'docker.io' } }, '1.0'),
    ).toBe('docker.io/host:5000/x:1.0');
  });

  test('should keep an uppercase first segment of the image name from becoming the registry host', async () => {
    for (const name of ['LOCALHOST/x', 'Evilhost/x', 'MyOrg/app']) {
      expect(hub.getImageFullName({ name, registry: { url: 'docker.io' } }, '1.0')).toBe(
        `docker.io/${name}:1.0`,
      );
    }
    expect(hub.getImageFullName({ name: 'myorg/app', registry: { url: 'docker.io' } }, '1.0')).toBe(
      'myorg/app:1.0',
    );
    expect(hub.getImageFullName({ name: 'Nginx', registry: { url: 'docker.io' } }, '1.0')).toBe(
      'Nginx:1.0',
    );
  });

  test('should only strip the leading hub host and library prefix from the reference', async () => {
    expect(
      hub.getImageFullName(
        { name: 'user/library/app', registry: { url: 'https://registry-1.docker.io/v2' } },
        '1.0',
      ),
    ).toBe('user/library/app:1.0');
    expect(
      hub.getImageFullName({ name: 'user/docker.io/app', registry: { url: 'docker.io' } }, '1.0'),
    ).toBe('user/docker.io/app:1.0');
    expect(
      hub.getImageFullName(
        { name: 'library/nginx', registry: { url: 'myPrivateRegistry' } },
        '1.0',
      ),
    ).toBe('myPrivateRegistry/library/nginx:1.0');
  });

  test('should initialize with token as password', async () => {
    const hubWithToken = new Hub();
    await hubWithToken.register('registry', 'hub', 'test', {
      login: 'mydockerid',
      token: 'mytoken',
    });
    expect(hubWithToken.configuration.password).toBe('mytoken');
  });

  test('should authenticate with credentials', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { token: 'auth-token' } });

    hub.getAuthCredentials = vi.fn().mockReturnValue('base64credentials');

    const image = { name: 'library/nginx' };
    const requestOptions = { headers: {} };

    const result = await hub.authenticate(image, requestOptions);

    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fnginx%3Apull&grant_type=password',
      maxRedirects: 0,
      maxContentLength: 1048576,
      timeout: 30000,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        Authorization: 'Basic base64credentials',
      },
    });
    expect(result.headers.Authorization).toBe('Bearer auth-token');
  });

  test('should authenticate without credentials', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { token: 'public-token' } });

    hub.getAuthCredentials = vi.fn().mockReturnValue(null);

    const image = { name: 'library/nginx' };
    const requestOptions = { headers: {} };

    const result = await hub.authenticate(image, requestOptions);

    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fnginx%3Apull&grant_type=password',
      maxRedirects: 0,
      maxContentLength: 1048576,
      timeout: 30000,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
    });
    expect(result.headers.Authorization).toBe('Bearer public-token');
  });

  test('should throw actionable error when configured credentials are rejected with 401', async () => {
    const { default: axios } = await import('axios');
    axios.mockRejectedValueOnce(new Error('Request failed with status code 401'));

    hub.getAuthCredentials = vi.fn().mockReturnValue('base64credentials');

    const image = { name: 'library/nginx' };
    const requestOptions = { headers: {} };

    await expect(hub.authenticate(image, requestOptions)).rejects.toThrow(
      /Authentication failed for registry hub\.test \(HTTP 401\): Docker Hub credentials were rejected/,
    );

    expect(axios).toHaveBeenCalledTimes(1);
    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fnginx%3Apull&grant_type=password',
      maxRedirects: 0,
      maxContentLength: 1048576,
      timeout: 30000,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        Authorization: 'Basic base64credentials',
      },
    });
  });

  test('should fetch published date from Docker Hub tag metadata', async () => {
    const { default: axios } = await import('axios');
    const { withRetry } = await import('../../http-retry.js');
    const { acquireToken, getBucketForUrl } = await import('../../token-bucket.js');
    axios.mockResolvedValue({ data: { last_updated: '2026-03-01T12:34:56.000Z' } });

    const publishedAt = await hub.getImagePublishedAt(
      { name: 'library/nginx', tag: { value: 'latest' } },
      '1.26.0',
    );

    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://hub.docker.com/v2/repositories/library/nginx/tags/1.26.0',
      maxRedirects: 0,
      maxContentLength: 8388608,
      timeout: getRegistryRequestTimeoutMs(),
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
    });
    expect(getBucketForUrl).toHaveBeenCalledWith(
      'https://hub.docker.com/v2/repositories/library/nginx/tags/1.26.0',
    );
    expect(acquireToken).toHaveBeenCalledWith(expect.objectContaining({ key: 'mock-host' }));
    expect(withRetry).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ requestLabel: expect.stringContaining('Docker Hub metadata') }),
    );
    expect(publishedAt).toBe('2026-03-01T12:34:56.000Z');
  });

  test.each([
    [undefined, 30_000],
    ['2345', 2345],
    ['invalid', 30_000],
  ])('should bound metadata requests with configured timeout %s', async (configured, expected) => {
    const { default: axios } = await import('axios');
    vi.stubEnv('DD_OUTBOUND_HTTP_TIMEOUT_MS', configured);
    try {
      axios.mockResolvedValueOnce({ data: { last_updated: '2026-03-01T12:34:56.000Z' } });

      await hub.getImagePublishedAt({ name: 'library/nginx', tag: { value: 'latest' } });

      expect(axios).toHaveBeenCalledWith(expect.objectContaining({ timeout: expected }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('should abort a stalled metadata response with the real HTTP transport', async () => {
    const { default: axios } = await import('axios');
    const { default: realAxios } = await vi.importActual<typeof import('axios')>('axios');
    let responseTimer: ReturnType<typeof setTimeout> | undefined;
    const server = createServer((_request, response) => {
      responseTimer = setTimeout(() => {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ last_updated: '2026-03-01T12:34:56.000Z' }));
      }, 1000);
    });
    vi.stubEnv('DD_OUTBOUND_HTTP_TIMEOUT_MS', '100');
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const { port } = server.address() as AddressInfo;
      axios.mockImplementationOnce((request) =>
        realAxios({ ...request, url: `http://127.0.0.1:${port}`, proxy: false, adapter: 'http' }),
      );

      await expect(
        hub.getImagePublishedAt({ name: 'library/nginx', tag: { value: 'latest' } }),
      ).rejects.toMatchObject({ code: 'ECONNABORTED' });
    } finally {
      clearTimeout(responseTimer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.unstubAllEnvs();
    }
  });

  test('should acquire a rate-limit token for every metadata retry attempt', async () => {
    const { default: axios } = await import('axios');
    const { withRetry } = await import('../../http-retry.js');
    const { acquireToken } = await import('../../token-bucket.js');
    axios
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce({ data: { last_updated: '2026-03-01T12:34:56.000Z' } });
    withRetry.mockImplementationOnce(async (requestFn) => {
      await requestFn().catch(() => undefined);
      return requestFn();
    });

    await hub.getImagePublishedAt({ name: 'library/nginx', tag: { value: 'latest' } }, '1.26.0');

    expect(acquireToken).toHaveBeenCalledTimes(2);
  });

  test('should return undefined when Docker Hub tag metadata has no last_updated', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });

    const publishedAt = await hub.getImagePublishedAt({
      name: 'library/nginx',
      tag: { value: 'latest' },
    });

    expect(publishedAt).toBeUndefined();
  });

  test('should return undefined when Docker Hub image name or tag is missing', async () => {
    const { default: axios } = await import('axios');

    const missingName = await hub.getImagePublishedAt({
      tag: { value: 'latest' },
    } as any);
    const missingTag = await hub.getImagePublishedAt({
      name: 'library/nginx',
      tag: { value: '' },
    });

    expect(missingName).toBeUndefined();
    expect(missingTag).toBeUndefined();
    expect(axios).not.toHaveBeenCalled();
  });

  test('should return undefined when Docker Hub last_updated is not a valid date', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { last_updated: 'invalid-date' } });

    const publishedAt = await hub.getImagePublishedAt({
      name: 'library/nginx',
      tag: { value: 'latest' },
    });

    expect(publishedAt).toBeUndefined();
  });

  test('should validate string configuration', async () => {
    expect(() => hub.validateConfiguration('')).not.toThrow();
    expect(() => hub.validateConfiguration('some-string')).toThrow();
  });

  test('should reject conflicting object configuration with auth and password', async () => {
    const config = {
      login: 'user',
      password: 'pass',
      auth: Buffer.from('user:pass').toString('base64'),
    };
    expect(() => hub.validateConfiguration(config)).toThrow();
  });

  test('should validate object configuration with login/token', async () => {
    const config = {
      login: 'user',
      token: 'pat-token',
    };
    expect(() => hub.validateConfiguration(config)).not.toThrow();
  });

  test('should mask all configuration fields', async () => {
    hub.configuration = {
      url: 'https://registry-1.docker.io',
      login: 'testuser',
      password: 'testpass',
      token: 'testtoken',
      auth: 'dGVzdDp0ZXN0',
    };
    const masked = hub.maskConfiguration();
    expect(masked).toEqual({
      url: 'https://registry-1.docker.io',
      login: 'testuser',
      password: '[REDACTED]',
      token: '[REDACTED]',
      auth: '[REDACTED]',
    });
  });

  test('should throw when hub token response is missing token', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    const image = { name: 'library/nginx' };
    const requestOptions = { headers: {} };

    await expect(hub.authenticate(image, requestOptions)).rejects.toThrow(
      'Docker Hub token endpoint response does not contain token',
    );
  });

  test('should propagate network errors from authenticate', async () => {
    const { default: axios } = await import('axios');
    axios.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:443'));
    const image = { name: 'library/nginx' };

    await expect(hub.authenticate(image, { headers: {} })).rejects.toThrow(
      'connect ECONNREFUSED 127.0.0.1:443',
    );
  });

  test('should propagate timeout errors from authenticate', async () => {
    const { default: axios } = await import('axios');
    axios.mockRejectedValue(new Error('timeout of 15000ms exceeded'));
    const image = { name: 'library/nginx' };

    await expect(hub.authenticate(image, { headers: {} })).rejects.toThrow(
      'timeout of 15000ms exceeded',
    );
  });

  test('should propagate 401 errors from authenticate', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 401');
    (error as any).response = { status: 401 };
    axios.mockRejectedValue(error);
    const image = { name: 'library/nginx' };

    await expect(hub.authenticate(image, { headers: {} })).rejects.toThrow(
      'Request failed with status code 401',
    );
  });

  test('should propagate 429 rate limit errors from authenticate', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 429');
    (error as any).response = { status: 429 };
    axios.mockRejectedValue(error);
    const image = { name: 'library/nginx' };

    await expect(hub.authenticate(image, { headers: {} })).rejects.toThrow(
      'Request failed with status code 429',
    );
  });

  test('should propagate network errors from getImagePublishedAt', async () => {
    const { default: axios } = await import('axios');
    axios.mockRejectedValue(new Error('connect ETIMEDOUT 10.0.0.1:443'));
    const image = { name: 'library/nginx', tag: { value: 'latest' } };

    await expect(hub.getImagePublishedAt(image)).rejects.toThrow('connect ETIMEDOUT 10.0.0.1:443');
  });

  test('should propagate 404 errors from getImagePublishedAt', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 404');
    (error as any).response = { status: 404 };
    axios.mockRejectedValue(error);
    const image = { name: 'library/nginx', tag: { value: 'nonexistent' } };

    await expect(hub.getImagePublishedAt(image)).rejects.toThrow(
      'Request failed with status code 404',
    );
  });

  test('should propagate 429 rate limit errors from getImagePublishedAt', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 429');
    (error as any).response = { status: 429 };
    axios.mockRejectedValue(error);
    const image = { name: 'library/nginx', tag: { value: 'latest' } };

    await expect(hub.getImagePublishedAt(image)).rejects.toThrow(
      'Request failed with status code 429',
    );
  });

  test('publishedAtIsPushDate is true on Hub', () => {
    expect(hub.publishedAtIsPushDate).toBe(true);
  });

  test('containers sharing an image and tag hit Docker Hub once per poll cycle', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { last_updated: '2026-03-01T12:34:56.000Z' } });
    const image = { name: 'library/nginx', tag: { value: 'latest' } };
    hub.startDigestCachePollCycle();

    const results = await Promise.all([
      hub.getImagePublishedAt(image, '1.26.0', { usePollCycleCache: true }),
      hub.getImagePublishedAt(image, '1.26.0', { usePollCycleCache: true }),
    ]);
    await hub.getImagePublishedAt(image, '1.26.0', { usePollCycleCache: true });

    expect(results).toEqual(['2026-03-01T12:34:56.000Z', '2026-03-01T12:34:56.000Z']);
    expect(axios).toHaveBeenCalledTimes(1);

    hub.endDigestCachePollCycle();
    await hub.getImagePublishedAt(image, '1.26.0');
    expect(axios).toHaveBeenCalledTimes(2);
  });
});
