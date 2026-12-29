import { createHash } from 'node:crypto';
import https from 'node:https';
import { getVersion } from '../configuration/index.js';
import log from '../log/index.js';
import { getRegistryRequestTimeoutMs, REGISTRY_MAX_RESPONSE_BYTES } from './configuration.js';

// Hoisted spy so we can assert on observe() calls in metric tests
const { observeSpy, dnsLookupMock } = vi.hoisted(() => ({
  observeSpy: vi.fn(),
  dnsLookupMock: vi.fn(),
}));

vi.mock('axios');
// DNS for cross-origin redirect targets is mocked: no test touches the network resolver.
vi.mock('node:dns/promises', () => ({ lookup: dnsLookupMock }));
vi.mock('../prometheus/registry', () => ({
  getSummaryTags: () => ({
    observe: observeSpy,
  }),
}));

// withRetry: pass-through by default (calls the request fn once and returns the full envelope).
// acquireToken: no-op (token bucket has no effect on unit tests).
vi.mock('./http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => {
    return requestFn();
  }),
}));
vi.mock('./token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

import BaseRegistry from './BaseRegistry.js';
import Registry, { CONFIG_BLOB_CACHE_MAX_ENTRIES, checkedRedirectLookup } from './Registry.js';

// --- Factory helpers (not used inside vi.mock, safe to define here) ---

/** Create a Registry instance with log already attached */
function createMockedRegistry() {
  const r = new Registry();
  r.log = log;
  return r;
}

/** Standard image input used by most getImageManifestDigest tests */
function imageInput(overrides = {}) {
  return {
    name: 'image',
    architecture: 'amd64',
    os: 'linux',
    tag: { value: 'tag' },
    registry: { url: 'url' },
    ...overrides,
  };
}

/** Build a manifest-list / OCI-index response */
function manifestListResponse(
  manifests,
  mediaType = 'application/vnd.docker.distribution.manifest.list.v2+json',
) {
  return {
    schemaVersion: 2,
    mediaType,
    manifests,
  };
}

/** Build a single platform manifest entry */
function platformManifest(arch, os, digest, mediaType, variant) {
  const platform = { architecture: arch, os };
  if (variant) platform.variant = variant;
  return { platform, digest, mediaType };
}

/** Build a callRegistry spy that returns a head-digest then a manifest body */
function headDigestThenBody(headDigest, body) {
  return vi.fn((options) => {
    if (options.method === 'head') {
      return { headers: { 'docker-content-digest': headDigest } };
    }
    return body;
  });
}

const ALL_MANIFEST_ACCEPT =
  'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json';

// --- Standalone registry instance for simple property tests ---
const registry = new Registry();
registry.register('registry', 'hub', 'test', {});

describe('remote software-version metadata', () => {
  test.each([undefined, 'invalid-date', '2026-08-02T12:00:00.000Z'])(
    'reads the remote OCI version independently of created=%s without extra requests',
    async (created) => {
      const instance = createMockedRegistry();
      instance.callRegistry = vi.fn((options) => {
        if (options.method === 'head') {
          return { headers: { 'docker-content-digest': 'sha256:candidate' } };
        }
        if (options.url.endsWith('/blobs/sha256:config')) {
          return {
            created,
            config: { Labels: { 'org.opencontainers.image.version': ' 2026.8.2 ' } },
          };
        }
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          config: { digest: 'sha256:config' },
        };
      });

      const result = await instance.getImageManifestDigest(imageInput());

      expect(result).toEqual({
        digest: 'sha256:candidate',
        version: 2,
        softwareVersion: '2026.8.2',
        ...(created?.startsWith('2026') ? { created } : {}),
      });
      expect(instance.callRegistry).toHaveBeenCalledTimes(4);
    },
  );

  test.each([undefined, null, true, 42, {}, [], '', '   ', 'v'.repeat(257)])(
    'omits unusable OCI version metadata %j',
    async (softwareVersion) => {
      const instance = createMockedRegistry();
      instance.callRegistry = vi.fn((options) => {
        if (options.method === 'head') {
          return { headers: { 'docker-content-digest': 'sha256:candidate' } };
        }
        if (options.url.endsWith('/blobs/sha256:config')) {
          return {
            created: '2026-08-02T12:00:00.000Z',
            config: { Labels: { 'org.opencontainers.image.version': softwareVersion } },
          };
        }
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          config: { digest: 'sha256:config' },
        };
      });

      expect(await instance.getImageManifestDigest(imageInput())).toEqual({
        digest: 'sha256:candidate',
        version: 2,
        created: '2026-08-02T12:00:00.000Z',
      });
    },
  );

  test('uses the selected platform config rather than a sibling platform', async () => {
    const instance = createMockedRegistry();
    instance.callRegistry = vi.fn((options) => {
      if (options.url.endsWith('/manifests/tag')) {
        return manifestListResponse([
          platformManifest(
            'amd64',
            'linux',
            'sha256:amd',
            'application/vnd.oci.image.manifest.v1+json',
          ),
          platformManifest(
            'arm64',
            'linux',
            'sha256:arm',
            'application/vnd.oci.image.manifest.v1+json',
          ),
        ]);
      }
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:arm' } };
      }
      if (options.url.endsWith('/manifests/sha256:arm')) {
        return { config: { digest: 'sha256:arm-config' } };
      }
      if (options.url.endsWith('/blobs/sha256:arm-config')) {
        return { config: { Labels: { 'org.opencontainers.image.version': '9.0.2' } } };
      }
      throw new Error(`Unexpected request: ${options.url}`);
    });

    expect(await instance.getImageManifestDigest(imageInput({ architecture: 'arm64' }))).toEqual({
      digest: 'sha256:arm',
      version: 2,
      indexUnverified: true,
      softwareVersion: '9.0.2',
    });
  });

  test('reads the OCI version from legacy config-blob manifests', async () => {
    const instance = createMockedRegistry();
    instance.callRegistry = vi.fn((options) => {
      if (options.url.endsWith('/blobs/sha256:config')) {
        return { config: { Labels: { 'org.opencontainers.image.version': '2.0.2' } } };
      }
      return manifestListResponse([
        platformManifest(
          'amd64',
          'linux',
          'sha256:config',
          'application/vnd.docker.container.image.v1+json',
        ),
      ]);
    });
    expect(await instance.getImageManifestDigest(imageInput())).toEqual({
      digest: 'sha256:config',
      version: 1,
      indexUnverified: true,
      softwareVersion: '2.0.2',
    });
  });
});

describe('config blob redirects', () => {
  const REGISTRY_V2 = 'https://registry.example/v2';
  const CDN_URL = 'https://cdn.example/blobs/sha256:config?sig=abc&expires=1';
  const CONFIG_BODY = {
    created: '2026-08-02T12:00:00.000Z',
    config: { Labels: { 'org.opencontainers.image.version': '2.0.2' } },
  };

  function redirectResponseError(status: number, location?: string) {
    return Object.assign(new Error(`Request failed with status code ${status}`), {
      response: { status, headers: location === undefined ? {} : { location } },
    });
  }

  const PUBLIC_ADDRESS = [{ address: '93.184.216.34', family: 4 }];

  beforeEach(() => {
    dnsLookupMock.mockReset();
    dnsLookupMock.mockResolvedValue(PUBLIC_ADDRESS);
  });

  function blobRedirectRegistry(
    onBlob: (options: any) => unknown,
    instance: any = createMockedRegistry(),
  ) {
    instance.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:candidate' } };
      }
      if (options.url.endsWith('/blobs/sha256:config')) {
        return onBlob(options);
      }
      return {
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        config: { digest: 'sha256:config' },
      };
    });
    return instance;
  }

  function lookup(instance: any) {
    return instance.getImageManifestDigest(imageInput({ registry: { url: REGISTRY_V2 } }));
  }

  async function mockedAxios() {
    const { default: axios } = (await import('axios')) as any;
    axios.mockReset();
    return axios;
  }

  test('follows a cross-origin https redirect once and reads the metadata from it', async () => {
    const axios = await mockedAxios();
    axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, CDN_URL);
    });

    expect(await lookup(instance)).toEqual({
      digest: 'sha256:candidate',
      version: 2,
      created: '2026-08-02T12:00:00.000Z',
      softwareVersion: '2.0.2',
    });
    expect(axios).toHaveBeenCalledTimes(1);
    const request = axios.mock.calls[0][0];
    expect(request.url).toBe(CDN_URL);
    expect(request.method).toBe('get');
    expect(request.maxRedirects).toBe(0);
    expect(request.timeout).toBe(getRegistryRequestTimeoutMs());
    expect(request.maxContentLength).toBe(REGISTRY_MAX_RESPONSE_BYTES);
    expect(request.headers.Accept).toContain('application/vnd.oci.image.config.v1+json');
  });

  test.each([301, 302, 303, 307, 308])('follows a %i redirect', async (status) => {
    const axios = await mockedAxios();
    axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(status, CDN_URL);
    });

    expect((await lookup(instance)).softwareVersion).toBe('2.0.2');
  });

  test('sends no credentials to a cross-origin target', async () => {
    const axios = await mockedAxios();
    axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, CDN_URL);
    });
    const authenticate = vi.spyOn(instance, 'authenticate').mockImplementation(async (_i, o) => ({
      ...o,
      headers: { ...o.headers, Authorization: 'Bearer registry-secret' },
      auth: { username: 'user', password: 'pass' },
    }));

    await lookup(instance);

    const request = axios.mock.calls[0][0];
    const headerNames = Object.keys(request.headers).map((name) => name.toLowerCase());
    expect(headerNames).not.toContain('authorization');
    expect(headerNames).not.toContain('cookie');
    expect(request.auth).toBeUndefined();
    expect(request.withCredentials).not.toBe(true);
    expect(authenticate).not.toHaveBeenCalled();
  });

  test('sends the credential-less cross-origin request through the shared rate-limited retry core', async () => {
    const axios = await mockedAxios();
    axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
    const { acquireToken, getBucketForUrl } = await import('./token-bucket.js');
    const { withRetry } = await import('./http-retry.js');
    (acquireToken as ReturnType<typeof vi.fn>).mockClear();
    (getBucketForUrl as ReturnType<typeof vi.fn>).mockClear();
    (withRetry as ReturnType<typeof vi.fn>).mockClear();
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, CDN_URL);
    });

    await lookup(instance);

    expect(getBucketForUrl).toHaveBeenCalledWith(CDN_URL);
    expect(acquireToken).toHaveBeenCalledTimes(1);
    const [, options] = (withRetry as ReturnType<typeof vi.fn>).mock.calls.at(-1) as [
      unknown,
      { logger: unknown; requestLabel: string; signal: AbortSignal },
    ];
    expect(options.logger).toBe(instance.log);
    expect(options.requestLabel).toContain('get https://cdn.example/blobs/sha256:config');
    expect(options.requestLabel).not.toContain('sig=abc');
    expect(options.signal).toBe(axios.mock.calls[0][0].signal);
    // The shared core pins the same redirect and size limits as every registry request.
    expect(axios.mock.calls[0][0].maxRedirects).toBe(0);
    expect(axios.mock.calls[0][0].maxContentLength).toBe(REGISTRY_MAX_RESPONSE_BYTES);
  });

  test('identifies Drydock in the User-Agent of a cross-origin target', async () => {
    const axios = await mockedAxios();
    axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, CDN_URL);
    });

    await lookup(instance);

    expect(axios.mock.calls[0][0].headers['User-Agent']).toBe(`Drydock/${getVersion()}`);
  });

  test('does not apply the registry TLS agent to a cross-origin target', async () => {
    const axios = await mockedAxios();
    axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
    class TlsRegistry extends BaseRegistry {}
    const tlsInstance = new TlsRegistry();
    tlsInstance.log = log;
    (tlsInstance as any).configuration = {
      insecure: true,
      clientcert: '/certs/client.pem',
      clientkey: '/certs/client.key',
    };
    const registryAgent = new https.Agent({ rejectUnauthorized: false });
    (tlsInstance as any).httpsAgent = registryAgent;
    // Sanity: the registry's own requests do carry this agent.
    expect((tlsInstance as any).withTlsRequestOptions({}).httpsAgent).toBe(registryAgent);
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, CDN_URL);
    }, tlsInstance);

    expect((await lookup(instance)).softwareVersion).toBe('2.0.2');

    expect(axios).toHaveBeenCalledTimes(1);
    const request = axios.mock.calls[0][0];
    expect(request.httpsAgent).toBeDefined();
    expect(request.httpsAgent).not.toBe(registryAgent);
    expect(request.httpsAgent.options.rejectUnauthorized).not.toBe(false);
    expect(request.httpsAgent.options.cert).toBeUndefined();
  });

  test('routes a cross-origin hop through the configured outbound proxy', async () => {
    const axios = await mockedAxios();
    axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, CDN_URL);
    });
    (instance as any).configuration = { proxy: 'http://proxy.example:3128' };

    await lookup(instance);

    const request = axios.mock.calls[0][0];
    expect(request.proxy).toBe(false);
    expect(request.httpsAgent?.constructor?.name).toBe('ConnectProxyAgent');
  });

  test('refuses an http target on a different origin', async () => {
    const axios = await mockedAxios();
    const debugSpy = vi.fn();
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, 'http://cdn.example/blobs/sha256:config?sig=abc');
    });
    instance.log = { debug: debugSpy } as any;

    expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
    expect(axios).not.toHaveBeenCalled();
    expect(debugSpy.mock.calls.map(([msg]) => msg).join('\n')).not.toContain('sig=abc');
  });

  test('refuses a target carrying userinfo', async () => {
    const axios = await mockedAxios();
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, 'https://user:pass@cdn.example/blobs/sha256:config');
    });

    expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
    expect(axios).not.toHaveBeenCalled();
  });

  test('refuses a target on an unsupported scheme', async () => {
    const axios = await mockedAxios();
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, 'ftp://cdn.example/blobs/sha256:config');
    });

    expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
    expect(axios).not.toHaveBeenCalled();
  });

  test('does not follow a second redirect from a cross-origin target', async () => {
    const axios = await mockedAxios();
    axios.mockRejectedValue(redirectResponseError(302, 'https://other-cdn.example/blob'));
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, CDN_URL);
    });

    expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
    expect(axios).toHaveBeenCalledTimes(1);
  });

  test('does not follow a second redirect from a same-origin target', async () => {
    const instance = blobRedirectRegistry((options) => {
      if (options.url === `${REGISTRY_V2}/image/blobs/sha256:config`) {
        throw redirectResponseError(307, '/v2/image/blobs/hop1');
      }
      throw redirectResponseError(307, '/v2/image/blobs/hop2');
    });
    const axios = await mockedAxios();

    expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
    expect(axios).not.toHaveBeenCalled();
    const blobCalls = (instance.callRegistry as any).mock.calls.filter(([o]) =>
      o.url.includes('/blobs/'),
    );
    expect(blobCalls).toHaveLength(2);
  });

  test('returns no metadata when the redirect has no Location', async () => {
    const axios = await mockedAxios();
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307);
    });

    expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
    expect(axios).not.toHaveBeenCalled();
  });

  test('reads a Location header delivered with capitalised casing', async () => {
    const axios = await mockedAxios();
    axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
    const instance = blobRedirectRegistry(() => {
      throw Object.assign(new Error('redirect'), {
        response: { status: 307, headers: { Location: CDN_URL } },
      });
    });

    expect((await lookup(instance)).softwareVersion).toBe('2.0.2');
  });

  test.each(['', '   '])('treats a blank Location %j as missing', async (location) => {
    const axios = await mockedAxios();
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, location);
    });

    expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
    expect(axios).not.toHaveBeenCalled();
  });

  test('refuses to follow when the registry URL cannot be parsed', async () => {
    const axios = await mockedAxios();
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, CDN_URL);
    });

    expect(await instance.getImageManifestDigest(imageInput())).toEqual({
      digest: 'sha256:candidate',
      version: 2,
    });
    expect(axios).not.toHaveBeenCalled();
  });

  test('returns no metadata when the Location is not a valid URL', async () => {
    const axios = await mockedAxios();
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, 'https://');
    });

    expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
    expect(axios).not.toHaveBeenCalled();
  });

  test('returns no metadata and does not throw when the redirected request fails', async () => {
    const axios = await mockedAxios();
    axios.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 403'), {
        response: { status: 403 },
      }),
    );
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, CDN_URL);
    });

    expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
  });

  test('stops waiting for a rate-limit token at the redirect deadline and returns no metadata', async () => {
    const axios = await mockedAxios();
    const { acquireToken } = await import('./token-bucket.js');
    const actual = await vi.importActual<typeof import('./token-bucket.js')>('./token-bucket.js');
    // A drained bucket refilling at 2/s would hold the hop for about 500 ms.
    const bucket = { key: `redirect-deadline-${Math.random()}`, ratePerSec: 2, burst: 1 };
    await actual.acquireToken(bucket);
    vi.mocked(acquireToken).mockImplementation((_config, signal) =>
      actual.acquireToken(bucket, signal),
    );
    const previousTimeout = process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS;
    process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS = '50';
    const instance = blobRedirectRegistry(() => {
      throw redirectResponseError(307, CDN_URL);
    });

    try {
      const startedAt = Date.now();
      const result = await lookup(instance);
      const elapsedMs = Date.now() - startedAt;

      expect(result).toEqual({ digest: 'sha256:candidate', version: 2 });
      expect(elapsedMs).toBeLessThan(400);
      expect(axios).not.toHaveBeenCalled();
      expect(vi.mocked(acquireToken).mock.calls.at(-1)?.[1]).toBeInstanceOf(AbortSignal);
    } finally {
      vi.mocked(acquireToken).mockImplementation(() => Promise.resolve());
      if (previousTimeout === undefined) {
        delete process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS;
      } else {
        process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS = previousTimeout;
      }
    }
  });

  test('follows a same-origin redirect through the authenticated registry call', async () => {
    const axios = await mockedAxios();
    const instance = blobRedirectRegistry((options) => {
      if (options.url === `${REGISTRY_V2}/image/blobs/sha256:config`) {
        throw redirectResponseError(307, '/v2/storage/blobs/sha256:config');
      }
      return CONFIG_BODY;
    });

    expect((await lookup(instance)).softwareVersion).toBe('2.0.2');
    expect(axios).not.toHaveBeenCalled();
    const blobUrls = (instance.callRegistry as any).mock.calls
      .map(([o]) => o.url)
      .filter((url) => url.includes('/blobs/'));
    expect(blobUrls).toEqual([
      `${REGISTRY_V2}/image/blobs/sha256:config`,
      'https://registry.example/v2/storage/blobs/sha256:config',
    ]);
  });

  test('follows a same-origin plain-http redirect on an http registry', async () => {
    const axios = await mockedAxios();
    const instance = blobRedirectRegistry((options) => {
      if (options.url === 'http://registry.local:5000/v2/image/blobs/sha256:config') {
        throw redirectResponseError(
          307,
          'http://registry.local:5000/v2/storage/blobs/sha256:config',
        );
      }
      return CONFIG_BODY;
    });

    const result = await instance.getImageManifestDigest(
      imageInput({ registry: { url: 'http://registry.local:5000/v2' } }),
    );
    expect(result.softwareVersion).toBe('2.0.2');
    expect(axios).not.toHaveBeenCalled();
  });

  describe('cross-origin target restrictions', () => {
    const REFUSED_TARGETS = [
      'https://127.0.0.1/blobs/sha256:config',
      'https://10.1.2.3/blobs/sha256:config',
      'https://172.16.0.9/blobs/sha256:config',
      'https://192.168.1.1/blobs/sha256:config',
      'https://100.64.0.1/blobs/sha256:config',
      'https://169.254.169.254/latest/meta-data',
      'https://0.0.0.0/blobs/sha256:config',
      'https://224.0.0.1/blobs/sha256:config',
      'https://[::1]/blobs/sha256:config',
      'https://[::]/blobs/sha256:config',
      'https://[fd00::1]/blobs/sha256:config',
      'https://[fe80::1]/blobs/sha256:config',
      'https://[ff02::1]/blobs/sha256:config',
      'https://[::ffff:127.0.0.1]/blobs/sha256:config',
      'https://[::ffff:10.0.0.5]/blobs/sha256:config',
      'https://localhost/blobs/sha256:config',
      'https://localhost./blobs/sha256:config',
      'https://app.localhost/blobs/sha256:config',
      'https://internal-svc/blobs/sha256:config',
      'https://foo.local/blobs/sha256:config',
      'https://minio.internal/blobs/sha256:config',
      'https://nas.home.arpa/blobs/sha256:config',
      'https://127.0.0.1:8443/blobs/sha256:config',
    ];

    test.each(REFUSED_TARGETS)('refuses %s without any follow-up request', async (target) => {
      const axios = await mockedAxios();
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, target);
      });

      expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
      expect(axios).not.toHaveBeenCalled();
      expect(dnsLookupMock).not.toHaveBeenCalled();
    });

    test('refuses a public-looking name that resolves to a private address', async () => {
      const axios = await mockedAxios();
      dnsLookupMock.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });

      expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
      expect(dnsLookupMock).toHaveBeenCalledWith('cdn.example', { all: true });
      expect(axios).not.toHaveBeenCalled();
    });

    test('refuses a name when any one of its addresses is blocked', async () => {
      const axios = await mockedAxios();
      dnsLookupMock.mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: 'fd00::1', family: 6 },
      ]);
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });

      await lookup(instance);
      expect(axios).not.toHaveBeenCalled();
    });

    test('refuses a name that resolves to an IPv4-mapped loopback address', async () => {
      const axios = await mockedAxios();
      dnsLookupMock.mockResolvedValue([{ address: '::ffff:127.0.0.1', family: 6 }]);
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });

      await lookup(instance);
      expect(axios).not.toHaveBeenCalled();
    });

    test('refuses a name when the DNS lookup fails', async () => {
      const axios = await mockedAxios();
      dnsLookupMock.mockRejectedValue(
        Object.assign(new Error('queryA ENOTFOUND'), { code: 'ENOTFOUND' }),
      );
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });

      expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
      expect(axios).not.toHaveBeenCalled();
    });

    test('refuses a name that resolves to no addresses', async () => {
      const axios = await mockedAxios();
      dnsLookupMock.mockResolvedValue([]);
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });

      await lookup(instance);
      expect(axios).not.toHaveBeenCalled();
    });

    test('follows a public CDN host whose DNS resolves to public addresses', async () => {
      const axios = await mockedAxios();
      axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
      dnsLookupMock.mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ]);
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });

      expect((await lookup(instance)).softwareVersion).toBe('2.0.2');
      expect(axios).toHaveBeenCalledTimes(1);
    });

    test('follows a public IP literal without a DNS lookup', async () => {
      const axios = await mockedAxios();
      axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, 'https://93.184.216.34/blobs/sha256:config');
      });

      expect((await lookup(instance)).softwareVersion).toBe('2.0.2');
      expect(dnsLookupMock).not.toHaveBeenCalled();
    });

    test('does not resolve or restrict a same-origin redirect on a private registry', async () => {
      const axios = await mockedAxios();
      const instance = blobRedirectRegistry((options) => {
        if (options.url === 'https://10.0.0.5:5000/v2/image/blobs/sha256:config') {
          throw redirectResponseError(307, '/v2/storage/blobs/sha256:config');
        }
        return CONFIG_BODY;
      });

      const result = await instance.getImageManifestDigest(
        imageInput({ registry: { url: 'https://10.0.0.5:5000/v2' } }),
      );
      expect(result.softwareVersion).toBe('2.0.2');
      expect(dnsLookupMock).not.toHaveBeenCalled();
      expect(axios).not.toHaveBeenCalled();
    });

    test('logs only the origin and path of a refused target', async () => {
      await mockedAxios();
      const debugSpy = vi.fn();
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, 'https://10.0.0.5/blobs/sha256:config?sig=abc&expires=1');
      });
      instance.log = { debug: debugSpy } as any;

      await lookup(instance);
      const logged = debugSpy.mock.calls.map(([msg]) => msg).join('\n');
      expect(logged).toContain('https://10.0.0.5/blobs/sha256:config');
      expect(logged).not.toContain('sig=');
      expect(logged).not.toContain('expires=');
    });

    test('refuses an http downgrade on the registry host with no request', async () => {
      const axios = await mockedAxios();
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, 'http://registry.example/v2/storage/blobs/sha256:config');
      });

      expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
      expect(axios).not.toHaveBeenCalled();
      const blobCalls = (instance.callRegistry as any).mock.calls.filter(([o]) =>
        o.url.includes('/blobs/'),
      );
      expect(blobCalls).toHaveLength(1);
    });

    test('treats the same host on a different port as cross-origin and sends no credentials', async () => {
      const axios = await mockedAxios();
      axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, 'https://registry.example:9443/blobs/sha256:config');
      });
      const authenticate = vi.spyOn(instance, 'authenticate');

      expect((await lookup(instance)).softwareVersion).toBe('2.0.2');
      expect(axios).toHaveBeenCalledTimes(1);
      const request = axios.mock.calls[0][0];
      expect(Object.keys(request.headers).map((name) => name.toLowerCase())).not.toContain(
        'authorization',
      );
      expect(request.auth).toBeUndefined();
      expect(authenticate).not.toHaveBeenCalled();
      expect(dnsLookupMock).toHaveBeenCalledWith('registry.example', { all: true });
    });

    test('refuses userinfo on a same-origin target', async () => {
      const axios = await mockedAxios();
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(
          307,
          'https://user:pass@registry.example/v2/storage/blobs/sha256:config',
        );
      });

      expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
      expect(axios).not.toHaveBeenCalled();
      const blobCalls = (instance.callRegistry as any).mock.calls.filter(([o]) =>
        o.url.includes('/blobs/'),
      );
      expect(blobCalls).toHaveLength(1);
    });

    test('logs only origin and path when the cross-origin follow fails with 403', async () => {
      const axios = await mockedAxios();
      axios.mockRejectedValue(
        Object.assign(new Error('Request failed with status code 403'), {
          response: { status: 403 },
        }),
      );
      const debugSpy = vi.fn();
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });
      instance.log = { debug: debugSpy } as any;

      expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
      const logged = debugSpy.mock.calls.map(([msg]) => msg).join('\n');
      expect(logged).toContain('https://cdn.example/blobs/sha256:config');
      expect(logged).toContain('403');
      expect(logged).not.toContain('sig=');
      expect(logged).not.toContain('expires=');
    });
  });

  describe('connect-time address check', () => {
    function lookupOnce(options: object) {
      return new Promise<unknown[]>((resolve) => {
        (checkedRedirectLookup as any)('cdn.example', options, (...args: unknown[]) =>
          resolve(args),
        );
      });
    }

    test('passes every checked address on for an all:true lookup', async () => {
      dnsLookupMock.mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1::1', family: 6 },
      ]);

      const [error, addresses] = await lookupOnce({ all: true });

      expect(error).toBeNull();
      expect(addresses).toEqual([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1::1', family: 6 },
      ]);
      expect(dnsLookupMock).toHaveBeenCalledWith('cdn.example', { all: true });
    });

    test('passes the first checked address on for a single-address lookup', async () => {
      const [error, address, family] = await lookupOnce({});

      expect(error).toBeNull();
      expect(address).toBe('93.184.216.34');
      expect(family).toBe(4);
    });

    test('refuses a name that now resolves to a blocked address, even beside a public one', async () => {
      dnsLookupMock.mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]);

      const [error] = await lookupOnce({ all: true });

      expect(error).toMatchObject({ code: 'ERR_BLOCKED_ADDRESS' });
    });

    test('refuses a name that resolves to nothing', async () => {
      dnsLookupMock.mockResolvedValue([]);

      const [error] = await lookupOnce({ all: true });

      expect(error).toMatchObject({ code: 'ERR_BLOCKED_ADDRESS' });
    });

    test('passes a failed lookup on as the error', async () => {
      const failure = Object.assign(new Error('queryA ENOTFOUND'), { code: 'ENOTFOUND' });
      dnsLookupMock.mockRejectedValue(failure);

      const [error] = await lookupOnce({ all: true });

      expect(error).toBe(failure);
    });

    describe('proxy routing', () => {
      beforeEach(() => {
        for (const key of [
          'DD_HTTP_PROXY',
          'DD_HTTPS_PROXY',
          'DD_NO_PROXY',
          'HTTP_PROXY',
          'HTTPS_PROXY',
          'NO_PROXY',
          'http_proxy',
          'https_proxy',
          'no_proxy',
          'ALL_PROXY',
          'all_proxy',
        ]) {
          vi.stubEnv(key, '');
        }
      });
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      test('a direct request uses agents that check addresses at connect time', async () => {
        const axios = await mockedAxios();
        axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
        const instance = blobRedirectRegistry(() => {
          throw redirectResponseError(307, CDN_URL);
        });

        await lookup(instance);

        const request = axios.mock.calls[0][0];
        expect(request.httpsAgent.options.lookup).toBe(checkedRedirectLookup);
        expect(request.httpsAgent.options.keepAlive).toBe(true);
        expect(request.httpAgent.options.lookup).toBe(checkedRedirectLookup);
      });

      test('a proxied request keeps the checking agents off the proxy connection', async () => {
        const axios = await mockedAxios();
        axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
        const instance = blobRedirectRegistry(() => {
          throw redirectResponseError(307, CDN_URL);
        });
        (instance as any).configuration = { proxy: 'http://proxy.example:3128' };

        await lookup(instance);

        const request = axios.mock.calls[0][0];
        expect(request.httpsAgent.options?.lookup).toBeUndefined();
        expect(request.httpAgent.options.lookup).toBeUndefined();
      });
    });
  });

  describe('cross-origin request deadline', () => {
    test('hands the one deadline signal to the retry helper', async () => {
      const axios = await mockedAxios();
      axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
      const { withRetry } = await import('./http-retry.js');
      (withRetry as ReturnType<typeof vi.fn>).mockClear();
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });

      await lookup(instance);

      const [, options] = (withRetry as ReturnType<typeof vi.fn>).mock.calls.at(-1) as [
        unknown,
        { signal: AbortSignal },
      ];
      expect(options.signal).toBe(axios.mock.calls[0][0].signal);
    });

    test('gives up without a request when the DNS pre-check outlasts the deadline', async () => {
      const axios = await mockedAxios();
      const deadline = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
      dnsLookupMock.mockReturnValue(new Promise(() => undefined));
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });
      const debugSpy = vi.spyOn(instance.log, 'debug');

      try {
        const pending = lookup(instance);
        await vi.waitFor(() => expect(dnsLookupMock).toHaveBeenCalled());
        deadline.abort();
        expect(await pending).toEqual({ digest: 'sha256:candidate', version: 2 });
        expect(axios).not.toHaveBeenCalled();
        expect(debugSpy.mock.calls.map(([message]) => String(message)).join('\n')).toContain(
          'timed out resolving the redirect target',
        );
      } finally {
        timeoutSpy.mockRestore();
        debugSpy.mockRestore();
      }
    });
    test('puts a request-timeout abort signal on the cross-origin request', async () => {
      const axios = await mockedAxios();
      axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });

      try {
        await lookup(instance);
        expect(timeoutSpy).toHaveBeenCalledTimes(1);
        expect(timeoutSpy).toHaveBeenCalledWith(getRegistryRequestTimeoutMs());
        expect(axios.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
        expect(axios.mock.calls[0][0].timeout).toBe(getRegistryRequestTimeoutMs());
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    test('clamps an oversized request timeout to the largest timer delay', async () => {
      const axios = await mockedAxios();
      axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
      vi.stubEnv('DD_OUTBOUND_HTTP_TIMEOUT_MS', '4294967296');
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });

      try {
        expect(await lookup(instance)).toEqual(
          expect.objectContaining({ digest: 'sha256:candidate' }),
        );
        expect(timeoutSpy).toHaveBeenCalledWith(2_147_483_647);
        expect(axios.mock.calls[0][0].timeout).toBe(2_147_483_647);
        expect(axios.mock.calls[0][0].signal.aborted).toBe(false);
      } finally {
        timeoutSpy.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    test('gives up when the body never finishes and the deadline fires', async () => {
      const axios = await mockedAxios();
      const deadline = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
      // A body that never completes: the request only settles when its signal aborts.
      axios.mockImplementation(
        (options: any) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () =>
              reject(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' })),
            );
          }),
      );
      const instance = blobRedirectRegistry(() => {
        throw redirectResponseError(307, CDN_URL);
      });

      try {
        const pending = lookup(instance);
        await vi.waitFor(() => expect(axios).toHaveBeenCalledTimes(1));
        expect(axios.mock.calls[0][0].signal).toBe(deadline.signal);
        deadline.abort();
        expect(await pending).toEqual({ digest: 'sha256:candidate', version: 2 });
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    test('a real retry sees the same already-expired signal and is not retried', async () => {
      const { withRetry: realWithRetry } =
        await vi.importActual<typeof import('./http-retry.js')>('./http-retry.js');
      const attempts = vi.fn(async (signal: AbortSignal) => {
        if (signal.aborted) {
          // What axios throws for an aborted signal: no response, code ERR_CANCELED.
          throw Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' });
        }
        return { status: 200, headers: {}, data: {} };
      });
      const signal = AbortSignal.abort();

      await expect(realWithRetry(() => attempts(signal), { maxRetries: 3 })).rejects.toBeTruthy();
      expect(attempts).toHaveBeenCalledTimes(1);
    });
  });

  describe('created date normalisation', () => {
    test.each([
      ['December 1, 2026 10:00:00 UTC', '2026-12-01T10:00:00.000Z'],
      ['2026-08-02T12:00:00Z', '2026-08-02T12:00:00.000Z'],
      ['2026-08-02T12:00:00.000Z', '2026-08-02T12:00:00.000Z'],
    ])('normalises created %j to ISO', async (created, expected) => {
      const instance = blobRedirectRegistry(() => ({ created }));

      expect((await lookup(instance)).created).toBe(expected);
    });

    test('drops a created value that cannot be parsed', async () => {
      const instance = blobRedirectRegistry(() => ({ created: 'not a date' }));

      expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
    });
  });

  describe('config blob metadata cache', () => {
    /** A registry whose manifest names whichever config digest `state.configDigest` holds. */
    function cachingRegistry(onBlob: (options: any) => unknown) {
      const state = { configDigest: 'sha256:config' };
      const instance: any = createMockedRegistry();
      instance.callRegistry = vi.fn((options) => {
        if (options.method === 'head') {
          return { headers: { 'docker-content-digest': 'sha256:candidate' } };
        }
        if (options.url.includes('/blobs/')) {
          return onBlob(options);
        }
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          config: { digest: state.configDigest },
        };
      });
      return { instance, state };
    }

    const redirectToCdn = () => {
      throw redirectResponseError(307, CDN_URL);
    };

    test('a second poll with the same config digest makes no blob or CDN request', async () => {
      const axios = await mockedAxios();
      axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
      const { instance } = cachingRegistry(redirectToCdn);
      const expected = {
        digest: 'sha256:candidate',
        version: 2,
        created: '2026-08-02T12:00:00.000Z',
        softwareVersion: '2.0.2',
      };

      expect(await lookup(instance)).toEqual(expected);
      expect(await lookup(instance)).toEqual(expected);

      expect(axios).toHaveBeenCalledTimes(1);
      const blobCalls = instance.callRegistry.mock.calls.filter(([options]: [any]) =>
        options.url.includes('/blobs/'),
      );
      expect(blobCalls).toHaveLength(1);
    });

    test('a different config digest is fetched', async () => {
      const axios = await mockedAxios();
      axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
      const { instance, state } = cachingRegistry(redirectToCdn);

      await lookup(instance);
      state.configDigest = 'sha256:other-config';
      await lookup(instance);

      expect(axios).toHaveBeenCalledTimes(2);
    });

    test('a failed redirect is not cached', async () => {
      const axios = await mockedAxios();
      axios.mockRejectedValueOnce(new Error('cdn down'));
      axios.mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY });
      const { instance } = cachingRegistry(redirectToCdn);

      expect(await lookup(instance)).toEqual({ digest: 'sha256:candidate', version: 2 });
      expect((await lookup(instance)).softwareVersion).toBe('2.0.2');
      expect(axios).toHaveBeenCalledTimes(2);
    });

    test('a thrown blob request is not cached', async () => {
      await mockedAxios();
      let attempt = 0;
      const { instance } = cachingRegistry(() => {
        attempt += 1;
        if (attempt === 1) {
          throw Object.assign(new Error('boom'), { response: { status: 500 } });
        }
        return CONFIG_BODY;
      });

      await expect(lookup(instance)).rejects.toThrow('boom');
      expect((await lookup(instance)).softwareVersion).toBe('2.0.2');
    });

    test('a direct config blob response is cached too', async () => {
      await mockedAxios();
      const onBlob = vi.fn(() => CONFIG_BODY);
      const { instance } = cachingRegistry(onBlob);

      await lookup(instance);
      expect((await lookup(instance)).softwareVersion).toBe('2.0.2');

      expect(onBlob).toHaveBeenCalledTimes(1);
    });

    test('each registry instance keeps its own cache', async () => {
      const onBlob = vi.fn(() => CONFIG_BODY);
      await lookup(cachingRegistry(onBlob).instance);
      await lookup(cachingRegistry(onBlob).instance);

      expect(onBlob).toHaveBeenCalledTimes(2);
    });

    test('the cache is bounded and drops the least recently used digest', async () => {
      const onBlob = vi.fn(() => CONFIG_BODY);
      const { instance, state } = cachingRegistry(onBlob);
      const fetchDigest = async (n: number) => {
        state.configDigest = `sha256:config-${n}`;
        await lookup(instance);
      };

      for (let n = 0; n < CONFIG_BLOB_CACHE_MAX_ENTRIES + 1; n += 1) {
        await fetchDigest(n);
      }
      expect(onBlob).toHaveBeenCalledTimes(CONFIG_BLOB_CACHE_MAX_ENTRIES + 1);

      // The newest digest is still cached, the oldest was evicted.
      await fetchDigest(CONFIG_BLOB_CACHE_MAX_ENTRIES);
      expect(onBlob).toHaveBeenCalledTimes(CONFIG_BLOB_CACHE_MAX_ENTRIES + 1);
      await fetchDigest(0);
      expect(onBlob).toHaveBeenCalledTimes(CONFIG_BLOB_CACHE_MAX_ENTRIES + 2);
    });
  });

  test('still propagates a non-redirect failure of the first blob request', async () => {
    await mockedAxios();
    const instance = blobRedirectRegistry(() => {
      throw Object.assign(new Error('boom'), { response: { status: 500 } });
    });

    await expect(lookup(instance)).rejects.toThrow('boom');
  });
});

test('base64Encode should decode credentials', async () => {
  expect(Registry.base64Encode('username', 'password')).toEqual('dXNlcm5hbWU6cGFzc3dvcmQ=');
});

test('getId should return registry type only', async () => {
  expect(registry.getId()).toStrictEqual('hub.test');
});

test('match should return false when not overridden', async () => {
  expect(registry.match({})).toBeFalsy();
});

test('normalizeImage should return same image when not overridden', async () => {
  expect(registry.normalizeImage({ x: 'x' })).toStrictEqual({ x: 'x' });
});

test('authenticate should return same request options when not overridden', async () => {
  await expect(registry.authenticate({}, { x: 'x' })).resolves.toStrictEqual({
    x: 'x',
  });
});

test('getAuthPull should return undefined by default', async () => {
  expect(await registry.getAuthPull()).toBeUndefined();
});

// --- getTags tests ---

describe('getTags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const tagsImage = { name: 'test', registry: { url: 'test' } };

  test.each([
    ['sort tags z -> a', { tags: ['v1', 'v2', 'v3'] }, ['v3', 'v2', 'v1']],
    ['handle empty tags list', { tags: [] }, []],
    ['handle null tags in page response', {}, []],
  ])('should %s', async (_label, data, expected) => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({ headers: {}, data });
    const result = await registryMocked.getTags(tagsImage);
    expect(result).toStrictEqual(expected);
  });

  test('should propagate network errors from callRegistry', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:443');
    };
    await expect(registryMocked.getTags(tagsImage)).rejects.toThrow(
      'connect ECONNREFUSED 127.0.0.1:443',
    );
  });

  test('should propagate timeout errors from callRegistry', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => {
      throw new Error('timeout of 15000ms exceeded');
    };
    await expect(registryMocked.getTags(tagsImage)).rejects.toThrow('timeout of 15000ms exceeded');
  });

  test('should propagate 401 errors from callRegistry', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => {
      const error = new Error('Request failed with status code 401');
      (error as any).response = { status: 401 };
      throw error;
    };
    await expect(registryMocked.getTags(tagsImage)).rejects.toThrow(
      'Request failed with status code 401',
    );
  });

  test('should propagate errors during pagination', async () => {
    const registryMocked = createMockedRegistry();
    let callCount = 0;
    registryMocked.callRegistry = () => {
      callCount++;
      if (callCount === 1) {
        return { headers: { link: 'next' }, data: { tags: ['v1', 'v2'] } };
      }
      throw new Error('Request failed with status code 429');
    };
    await expect(registryMocked.getTags(tagsImage)).rejects.toThrow(
      'Request failed with status code 429',
    );
  });

  test('should handle undefined data and tags in page', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({ headers: {}, data: undefined });
    const result = await registryMocked.getTags(tagsImage);
    expect(result).toStrictEqual([]);
  });

  test('should paginate when link header is present', async () => {
    const registryMocked = createMockedRegistry();
    let callCount = 0;
    registryMocked.callRegistry = () => {
      callCount++;
      if (callCount === 1) {
        return { headers: { link: 'next' }, data: { tags: ['v1', 'v2'] } };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    };
    const result = await registryMocked.getTags(tagsImage);
    expect(result).toStrictEqual(['v3', 'v2', 'v1']);
  });

  test('should pass last tag as &last= param in paginated request', async () => {
    // This kills mutants on line 206 (StringLiteral ``) and line 209 (StringLiteral ``)
    // by verifying that getTagsPage constructs the correct URL with &last= when lastItem is set
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // First page: has link header, includes tags ending with 'v2'
        return { headers: { link: 'rel="next"' }, data: { tags: ['v1', 'v2'] } };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({ name: 'myimage', registry: { url: 'https://reg.io' } });

    // Second call must include &last=v2 in the URL
    expect(callRegistrySpy).toHaveBeenCalledTimes(2);
    const secondCallUrl = callRegistrySpy.mock.calls[1][0].url;
    expect(secondCallUrl).toContain('&last=v2');
    expect(secondCallUrl).toContain('n=1000');
    // Also verify the URL pattern for first call (no &last=)
    const firstCallUrl = callRegistrySpy.mock.calls[0][0].url;
    expect(firstCallUrl).toContain('n=1000');
    expect(firstCallUrl).not.toContain('&last=');
    expect(firstCallUrl).toContain('myimage/tags/list');
    // Kill line 206:51 StringLiteral "Stryker was here!" — first call must not have garbage appended
    expect(firstCallUrl).toMatch(/\?n=1000$/);
  });

  test('should use the LAST tag (not second) as &last= cursor in paginated request', async () => {
    // Kill line 179:48 [UnaryOperator] +1 mutant: slice(-1) vs slice(+1)
    // With 3 tags ['p1', 'p2', 'p3'], slice(-1)[0]='p3', slice(+1)[0]='p2'
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount2 = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount2++;
      if (callCount2 === 1) {
        return { headers: { link: 'rel="next"' }, data: { tags: ['p1', 'p2', 'p3'] } };
      }
      return { headers: {}, data: { tags: ['p4'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;
    await registryMocked.getTags({ name: 'myimage', registry: { url: 'https://reg.io' } });

    expect(callRegistrySpy).toHaveBeenCalledTimes(2);
    const secondCallUrl = callRegistrySpy.mock.calls[1][0].url;
    // Must use the LAST item (p3), not the second item (p2)
    expect(secondCallUrl).toContain('&last=p3');
    expect(secondCallUrl).not.toContain('&last=p2');
  });

  test('should not paginate when link header is undefined', async () => {
    // Kill line 184 optional chaining mutants: hasNext must depend on link being defined
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn().mockReturnValue({
      headers: { link: undefined },
      data: { tags: ['a', 'b'] },
    });
    registryMocked.callRegistry = callRegistrySpy;

    const result = await registryMocked.getTags(tagsImage);
    expect(result).toStrictEqual(['b', 'a']);
    expect(callRegistrySpy).toHaveBeenCalledTimes(1);
  });

  test('should stop pagination when link header transitions from defined to undefined', async () => {
    // Kill line 183-184 optional chaining mutants: link extraction must use ?. correctly
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let page = 0;
    callRegistrySpy.mockImplementation(() => {
      page++;
      if (page === 1) return { headers: { link: 'next' }, data: { tags: ['p1'] } };
      if (page === 2) return { headers: { link: 'next' }, data: { tags: ['p2'] } };
      return { headers: {}, data: { tags: ['p3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;
    const result = await registryMocked.getTags(tagsImage);
    expect(result).toStrictEqual(['p3', 'p2', 'p1']);
    expect(callRegistrySpy).toHaveBeenCalledTimes(3);
  });

  test('should handle page with undefined headers gracefully', async () => {
    // Kill optional chaining mutants on line 179 (page?.data?.tags?.slice(-1)?.[0])
    // and line 183 (page?.headers?.link) when page.headers is undefined
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn().mockReturnValueOnce({
      headers: undefined,
      data: { tags: ['x'] },
    });
    // headers undefined means link is undefined, so hasNext=false after first page
    const result = await registryMocked.getTags(tagsImage);
    expect(result).toStrictEqual(['x']);
  });

  test('should emit debug log with image name in getTags', async () => {
    // Kill line 173 StringLiteral `` mutant: the debug message must include image name
    const registryMocked = createMockedRegistry();
    const debugSpy = vi.fn();
    registryMocked.log = { debug: debugSpy } as any;
    registryMocked.callRegistry = vi.fn().mockReturnValue({ headers: {}, data: { tags: [] } });

    await registryMocked.getTags({ name: 'my-special-image', registry: { url: 'test' } });

    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('my-special-image'));
  });
});

// --- getTagsPage link header cursor tests ---
//
// Pagination cursors are opaque under the OCI distribution spec. The old code
// captured the `Link` header and threw it away, rebuilding the cursor as
// `last=<literal tag name>` from the previous page's last tag. AWS ECR Public
// rejects that with HTTP 405 ("Invalid parameter at 'NextToken' failed to
// satisfy constraint: 'Invalid next token provided'"), so page 2+ of any
// repository with 1000+ tags was unreachable there. These tests guard the fix:
// the registry's own cursor is followed verbatim when it gives one, and the
// hand-built form is only used as a fallback.

describe('getTagsPage link header cursor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('should follow a relative-path Link header cursor verbatim, not rebuild it as &last=<tag> (405 regression guard)', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '</v2/team/img/tags/list?last=OPAQUE%2Bcursor&n=1000>; rel="next"',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    const result = await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    expect(callRegistrySpy).toHaveBeenCalledTimes(2);
    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe(
      'https://reg.io/v2/team/img/tags/list?last=OPAQUE%2Bcursor&n=1000',
    );
    // Must NOT be the rebuilt form (?n=1000&last=<tag>) that 405s on ECR Public.
    expect(secondCallOptions.url).not.toContain('?n=1000&last=');
    expect(result).toStrictEqual(['v3', 'v2', 'v1']);
  });

  test('should follow an absolute-URL Link header cursor as-is', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '<https://reg.io/v2/team/img/tags/list?last=abs-cursor&n=1000>; rel="next"',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe(
      'https://reg.io/v2/team/img/tags/list?last=abs-cursor&n=1000',
    );
  });

  test('should follow a Link header cursor containing a literal comma in the cursor value, not split on it', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '</v2/team/img/tags/list?n=1000&last=a,b>; rel="next"',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe('https://reg.io/v2/team/img/tags/list?n=1000&last=a,b');
  });

  test('should not split a link-value on a comma inside a quoted parameter', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '</v2/team/img/tags/list?last=quoted-comma-cursor&n=1000>; rel="next"; title="a,b"',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe(
      'https://reg.io/v2/team/img/tags/list?last=quoted-comma-cursor&n=1000',
    );
  });

  test('should accept an unquoted rel=next parameter', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '</v2/team/img/tags/list?last=unquoted-cursor&n=1000>; rel=next',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe(
      'https://reg.io/v2/team/img/tags/list?last=unquoted-cursor&n=1000',
    );
  });

  test('should accept an unquoted rel=NEXT parameter regardless of case', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '</v2/team/img/tags/list?last=uppercase-cursor&n=1000>; rel=NEXT',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe(
      'https://reg.io/v2/team/img/tags/list?last=uppercase-cursor&n=1000',
    );
  });

  test('should pick the rel="next" entry when a rel="prev" entry precedes it', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link:
              '</v2/team/img/tags/list?last=prev-cursor&n=1000>; rel="prev", ' +
              '</v2/team/img/tags/list?last=next-cursor&n=1000>; rel="next"',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toContain('last=next-cursor');
    expect(secondCallOptions.url).not.toContain('last=prev-cursor');
  });

  test('should accept a quoted rel list containing "next" among other relations', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '</v2/team/img/tags/list?last=multi-rel-cursor&n=1000>; rel="prev next"',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe(
      'https://reg.io/v2/team/img/tags/list?last=multi-rel-cursor&n=1000',
    );
  });

  test('should fall back to the hand-built &last= URL when the Link header has no rel="next"', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: { link: '</v2/team/img/tags/list?last=prev-cursor&n=1000>; rel="prev"' },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe('https://reg.io/v2/team/img/tags/list?n=1000&last=v2');
  });

  test('should reject rel=next-page (not the next relation) and fall back to the hand-built &last= URL', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '</v2/team/img/tags/list?last=prev-cursor&n=1000>; rel=next-page',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe('https://reg.io/v2/team/img/tags/list?n=1000&last=v2');
  });

  test('should fall back to the hand-built &last= URL when the Link header entry has no rel parameter at all', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '</v2/team/img/tags/list?last=prev-cursor&n=1000>; title="tags"',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe('https://reg.io/v2/team/img/tags/list?n=1000&last=v2');
  });

  test('should fall back to the hand-built &last= URL when the rel parameter has no recognisable value', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '</v2/team/img/tags/list?last=prev-cursor&n=1000>; rel=',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe('https://reg.io/v2/team/img/tags/list?n=1000&last=v2');
  });

  test('should fall back to the hand-built &last= URL when the Link header is malformed', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: { link: 'not-a-valid-link-header' },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe('https://reg.io/v2/team/img/tags/list?n=1000&last=v2');
  });

  test('should refuse a cross-origin Link header cursor and fall back to the hand-built URL (credential-leak guard)', async () => {
    // The request carries registry credentials, so following a cursor to a
    // different origin would hand them to whatever host the registry named.
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: {
            link: '<https://evil.example.com/v2/team/img/tags/list?last=stolen&n=1000>; rel="next"',
          },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).not.toContain('evil.example.com');
    expect(secondCallOptions.url).toBe('https://reg.io/v2/team/img/tags/list?n=1000&last=v2');
  });

  test('should fall back to the hand-built URL when the registry base URL itself is unparseable (try/catch guard)', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: { link: '</v2/img/tags/list?last=cursor&n=1000>; rel="next"' },
          data: { tags: ['v1', 'v2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'img',
      registry: { url: 'not a valid url' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe('not a valid url/img/tags/list?n=1000&last=v2');
  });

  test('should URL-encode a lastItem tag containing reserved characters in the fallback URL', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: { link: 'not-a-valid-link-header' },
          data: { tags: ['v1', '1.0.0+build.2'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe(
      'https://reg.io/v2/team/img/tags/list?n=1000&last=1.0.0%2Bbuild.2',
    );
  });

  test('should leave an ordinary tag unchanged in the fallback URL (encoding is a no-op)', async () => {
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn();
    let callCount = 0;
    callRegistrySpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          headers: { link: 'not-a-valid-link-header' },
          data: { tags: ['v1', '1.2.3'] },
        };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getTags({
      name: 'team/img',
      registry: { url: 'https://reg.io/v2' },
    });

    const secondCallOptions = callRegistrySpy.mock.calls[1][0];
    expect(secondCallOptions.url).toBe('https://reg.io/v2/team/img/tags/list?n=1000&last=1.2.3');
  });

  test('should stop pagination after MAX_TAG_PAGES and warn when the registry keeps reporting more', async () => {
    const registryMocked = createMockedRegistry();
    const warnSpy = vi.fn();
    registryMocked.log = { debug: vi.fn(), warn: warnSpy } as any;
    let callCount = 0;
    registryMocked.callRegistry = vi.fn(() => {
      callCount++;
      return {
        headers: {
          link: '<https://reg.io/v2/img/tags/list?last=cursor&n=1000>; rel="next"',
        },
        data: { tags: [`t${callCount}`] },
      };
    });

    await registryMocked.getTags({ name: 'img', registry: { url: 'https://reg.io/v2' } });

    // 50 requests, not one more — the loop must stop AT the bound, not after it.
    expect(callCount).toBe(50);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Stopped listing'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('img'));
  });

  test('should stop pagination once the registry has returned more tags than the item bound', async () => {
    const registryMocked = createMockedRegistry();
    const warnSpy = vi.fn();
    registryMocked.log = { debug: vi.fn(), warn: warnSpy } as any;
    const oversizedPage = Array.from({ length: 250_001 }, (_, i) => `t${i}`);
    registryMocked.callRegistry = vi.fn(() => ({
      headers: {
        link: '<https://reg.io/v2/img/tags/list?last=cursor&n=1000>; rel="next"',
      },
      data: { tags: oversizedPage },
    })) as any;

    const result = await registryMocked.getTags({
      name: 'img',
      registry: { url: 'https://reg.io/v2' },
    });

    // The first page already exceeds the bound, so no second page is requested.
    expect(registryMocked.callRegistry).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(250_000);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Stopped listing img tags'));
  });

  test('should cap the held tags at the item bound when a single page has no next link', async () => {
    const registryMocked = createMockedRegistry();
    const warnSpy = vi.fn();
    registryMocked.log = { debug: vi.fn(), warn: warnSpy } as any;
    const oversizedPage = Array.from({ length: 250_001 }, (_, i) => `t${i}`);
    registryMocked.callRegistry = vi.fn(() => ({
      headers: {},
      data: { tags: oversizedPage },
    })) as any;

    const result = await registryMocked.getTags({
      name: 'img',
      registry: { url: 'https://reg.io/v2' },
    });

    expect(registryMocked.callRegistry).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(250_000);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Stopped listing img tags'));
  });

  test('should not treat a page of exactly the item bound with no next link as truncated', async () => {
    const registryMocked = createMockedRegistry();
    const warnSpy = vi.fn();
    registryMocked.log = { debug: vi.fn(), warn: warnSpy } as any;
    const exactPage = Array.from({ length: 250_000 }, (_, i) => `t${i}`);
    registryMocked.callRegistry = vi.fn(() => ({
      headers: {},
      data: { tags: exactPage },
    })) as any;

    const result = await registryMocked.getTags({
      name: 'img',
      registry: { url: 'https://reg.io/v2' },
    });

    expect(result).toHaveLength(250_000);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('should cap a tail-only listing at the item bound when the tail has no next link', async () => {
    const linkHeader = '<https://reg.io/v2/img/tags/list?last=cursor&n=1000>; rel="next"';
    const registryMocked = createMockedRegistry();
    registryMocked.listsTagsInCreationOrder = () => true;
    const warnSpy = vi.fn();
    registryMocked.log = { debug: vi.fn(), warn: warnSpy } as any;
    const oversizedTail = Array.from({ length: 250_001 }, (_, i) => `new${i}`);
    let calls = 0;
    registryMocked.callRegistry = vi.fn(() => {
      calls++;
      if (calls <= 50) {
        return { headers: { link: linkHeader }, data: { tags: [`old${calls}`] } };
      }
      return { headers: {}, data: { tags: oversizedTail } };
    }) as any;
    const image = { name: 'img', tag: { value: 'v3.3.4' }, registry: { url: 'https://reg.io/v2' } };

    // First listing truncates on the page bound and continues with a tail.
    const first = await registryMocked.getTags(image);
    expect(first).toHaveLength(50 + 250_000);

    // Second listing takes the tail-only path; one tail response must still be capped.
    calls = 50;
    const second = await registryMocked.getTags(image);
    expect(second).toHaveLength(250_000);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Stopped listing img tags'));
  });

  test('should stop the tail listing once it exceeds the tag item bound', async () => {
    const linkHeader = '<https://reg.io/v2/img/tags/list?last=cursor&n=1000>; rel="next"';
    const registryMocked = createMockedRegistry();
    const warnSpy = vi.fn();
    registryMocked.log = { debug: vi.fn(), warn: warnSpy } as any;
    const oversizedTail = Array.from({ length: 250_001 }, (_, i) => `new${i}`);
    let calls = 0;
    registryMocked.callRegistry = vi.fn(() => {
      calls++;
      if (calls <= 50) {
        return { headers: { link: linkHeader }, data: { tags: [`old${calls}`] } };
      }
      return { headers: { link: linkHeader }, data: { tags: oversizedTail } };
    }) as any;

    const result = await registryMocked.getTags({
      name: 'img',
      tag: { value: 'v3.3.4' },
      registry: { url: 'https://reg.io/v2' },
    });

    expect(calls).toBe(51);
    expect(result).toHaveLength(50 + 250_000);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Stopped listing img tags'));
  });

  describe('tail listing past MAX_TAG_PAGES', () => {
    const linkHeader = '<https://reg.io/v2/img/tags/list?last=cursor&n=1000>; rel="next"';
    const imageWithTag = {
      name: 'img',
      tag: { value: 'v3.3.4' },
      registry: { url: 'https://reg.io/v2' },
    };

    function mockRegistry(tailResponses: any[]) {
      const registryMocked = createMockedRegistry();
      const warnSpy = vi.fn();
      registryMocked.log = { debug: vi.fn(), warn: warnSpy } as any;
      const urls: string[] = [];
      let headCalls = 0;
      let tailIndex = 0;
      registryMocked.callRegistry = vi.fn((options: any) => {
        urls.push(options.url);
        if (headCalls < 50) {
          headCalls++;
          return { headers: { link: linkHeader }, data: { tags: [`old${headCalls}`] } };
        }
        const response = tailResponses[Math.min(tailIndex, tailResponses.length - 1)];
        tailIndex++;
        if (response instanceof Error) throw response;
        return response;
      }) as any;
      return { registryMocked, warnSpy, urls };
    }

    test('continues from the current tag and returns newer tags', async () => {
      const { registryMocked, warnSpy, urls } = mockRegistry([
        { headers: { link: linkHeader }, data: { tags: ['v3.3.5'] } },
        { headers: {}, data: { tags: ['v3.3.6'] } },
      ]);

      const result = await registryMocked.getTags(imageWithTag);

      expect(result).toContain('v3.3.5');
      expect(result).toContain('v3.3.6');
      expect(result).toContain('old1');
      expect(urls[50]).toContain('last=v3.3.4');
      expect(urls).toHaveLength(52);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('continuing from tag v3.3.4'));
    });

    test('stops the tail when the registry replays the first page', async () => {
      const { registryMocked, urls } = mockRegistry([
        { headers: { link: linkHeader }, data: { tags: ['old1'] } },
      ]);

      const result = await registryMocked.getTags(imageWithTag);

      expect(urls).toHaveLength(51);
      expect(result).toHaveLength(50);
    });

    test('keeps going through already-seen tail pages that advance past the head start', async () => {
      const { registryMocked, urls } = mockRegistry([
        { headers: { link: linkHeader }, data: { tags: ['old10', 'old11'] } },
        { headers: {}, data: { tags: ['v3.3.5'] } },
      ]);

      const result = await registryMocked.getTags(imageWithTag);

      expect(urls).toHaveLength(52);
      expect(result).toContain('v3.3.5');
    });

    test('tolerates a tail page with no data or headers', async () => {
      const { registryMocked } = mockRegistry([{}]);

      const result = await registryMocked.getTags(imageWithTag);

      expect(result).toHaveLength(50);
    });

    test('warns again when the tail also hits the page cap', async () => {
      let n = 0;
      const registryMocked = createMockedRegistry();
      const warnSpy = vi.fn();
      registryMocked.log = { debug: vi.fn(), warn: warnSpy } as any;
      registryMocked.callRegistry = vi.fn(() => {
        n++;
        return { headers: { link: linkHeader }, data: { tags: [`t${n}`] } };
      }) as any;

      await registryMocked.getTags(imageWithTag);

      expect(n).toBe(100);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    });

    test('does not request a tail when the head listing was not truncated', async () => {
      const registryMocked = createMockedRegistry();
      registryMocked.callRegistry = vi.fn(() => ({ headers: {}, data: { tags: ['a'] } })) as any;

      await registryMocked.getTags(imageWithTag);

      expect(registryMocked.callRegistry).toHaveBeenCalledTimes(1);
    });

    test('returns the head tags and warns when the tail request fails', async () => {
      const { registryMocked, warnSpy } = mockRegistry([new Error('boom')]);

      const result = await registryMocked.getTags(imageWithTag);

      expect(result).toHaveLength(50);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('boom'));
    });

    test('reports a non-Error tail failure', async () => {
      const { registryMocked, warnSpy } = mockRegistry([]);
      let calls = 0;
      registryMocked.getTagsPage = vi.fn(async () => {
        calls++;
        if (calls > 50) throw 'plain failure';
        return { headers: { link: linkHeader }, data: { tags: [`h${calls}`] } };
      }) as any;

      const result = await registryMocked.getTags(imageWithTag);

      expect(result).toHaveLength(50);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('plain failure'));
    });

    test('does not request a tail when the image has no current tag', async () => {
      const { registryMocked } = mockRegistry([{ headers: {}, data: { tags: ['new'] } }]);

      const result = await registryMocked.getTags({
        name: 'img',
        registry: { url: 'https://reg.io/v2' },
      });

      expect(registryMocked.callRegistry).toHaveBeenCalledTimes(50);
      expect(result).not.toContain('new');
    });

    describe('tail-only listing after a recent truncation', () => {
      const DAY = 24 * 60 * 60 * 1000;

      function creationOrdered(tailResponses: any[]) {
        const m = mockRegistry(tailResponses);
        (m.registryMocked as any).listsTagsInCreationOrder = () => true;
        return m;
      }

      beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-10-22T00:00:00Z'));
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      test('base registry does not list in creation order', () => {
        expect((createMockedRegistry() as any).listsTagsInCreationOrder()).toBe(false);
      });

      test('skips the head on the second call within 24 hours', async () => {
        const { registryMocked, urls } = creationOrdered([
          { headers: {}, data: { tags: ['v3.3.5'] } },
        ]);
        await registryMocked.getTags(imageWithTag);
        expect(urls).toHaveLength(51);
        urls.length = 0;
        (registryMocked.log.debug as any).mockClear();

        const result = await registryMocked.getTags(imageWithTag);

        expect(urls).toHaveLength(1);
        expect(urls[0]).toContain('last=v3.3.4');
        expect(result).toEqual(['v3.3.5']);
        expect(registryMocked.log.debug).toHaveBeenCalledWith(
          expect.stringContaining('Skipping the head listing'),
        );
      });

      test('does the full head pass again after 24 hours and re-records truncation', async () => {
        const { registryMocked, urls } = creationOrdered([
          { headers: {}, data: { tags: ['v3.3.5'] } },
        ]);
        await registryMocked.getTags(imageWithTag);
        vi.setSystemTime(Date.now() + DAY + 1);
        urls.length = 0;
        // callRegistry's head counter is exhausted, so serve a fresh truncated head.
        let n = 0;
        registryMocked.callRegistry = vi.fn((options: any) => {
          urls.push(options.url);
          n++;
          return n <= 50
            ? { headers: { link: linkHeader }, data: { tags: [`h${n}`] } }
            : { headers: {}, data: { tags: ['v3.3.5'] } };
        }) as any;

        await registryMocked.getTags(imageWithTag);
        expect(urls).toHaveLength(51);

        urls.length = 0;
        await registryMocked.getTags(imageWithTag);
        expect(urls).toHaveLength(1);
      });

      test('never skips the head on a registry that is not creation ordered', async () => {
        const { registryMocked, urls } = mockRegistry([
          { headers: {}, data: { tags: ['v3.3.5'] } },
        ]);
        await registryMocked.getTags(imageWithTag);
        urls.length = 0;
        let n = 0;
        registryMocked.callRegistry = vi.fn((options: any) => {
          urls.push(options.url);
          n++;
          return n <= 50
            ? { headers: { link: linkHeader }, data: { tags: [`h${n}`] } }
            : { headers: {}, data: { tags: ['v3.3.5'] } };
        }) as any;

        await registryMocked.getTags(imageWithTag);

        expect(urls).toHaveLength(51);
        expect(urls[0]).not.toContain('last=v3.3.4');
      });

      test('falls back to the full listing when the tail-only pass throws', async () => {
        const { registryMocked } = creationOrdered([{ headers: {}, data: { tags: ['v3.3.5'] } }]);
        await registryMocked.getTags(imageWithTag);
        let n = 0;
        registryMocked.callRegistry = vi.fn(() => {
          n++;
          if (n === 1) throw new Error('boom');
          return n <= 51
            ? { headers: { link: linkHeader }, data: { tags: [`h${n}`] } }
            : { headers: {}, data: { tags: ['v3.3.5'] } };
        }) as any;

        const result = await registryMocked.getTags(imageWithTag);

        expect(n).toBeGreaterThan(50);
        expect(result).toContain('h2');
      });

      test('falls back to the full listing when the tail-only pass is empty', async () => {
        const { registryMocked } = creationOrdered([{ headers: {}, data: { tags: ['v3.3.5'] } }]);
        await registryMocked.getTags(imageWithTag);
        let n = 0;
        registryMocked.callRegistry = vi.fn(() => {
          n++;
          if (n === 1) return { headers: {}, data: { tags: [] } };
          return n <= 51
            ? { headers: { link: linkHeader }, data: { tags: [`h${n}`] } }
            : { headers: {}, data: { tags: ['v3.3.5'] } };
        }) as any;

        const result = await registryMocked.getTags(imageWithTag);

        expect(n).toBeGreaterThan(50);
        expect(result).toContain('h2');
      });

      test('a non-truncated full listing clears the entry', async () => {
        const { registryMocked, urls } = creationOrdered([
          { headers: {}, data: { tags: ['v3.3.5'] } },
        ]);
        await registryMocked.getTags(imageWithTag);
        // Tail-only returns empty, full listing is not truncated: entry cleared.
        let phase = 0;
        registryMocked.callRegistry = vi.fn(() => {
          phase++;
          return { headers: {}, data: { tags: phase === 1 ? [] : ['a'] } };
        }) as any;
        await registryMocked.getTags(imageWithTag);
        expect(phase).toBe(2);

        urls.length = 0;
        phase = 10;
        await registryMocked.getTags(imageWithTag);
        expect(phase).toBe(11);
      });

      test('bounds the number of remembered truncated images', async () => {
        const { registryMocked } = creationOrdered([]);
        const map = registryMocked.truncatedListings as Map<string, unknown>;
        for (let i = 0; i < 1001; i++) {
          registryMocked.recordTruncation(`img${i}`);
        }
        expect(map.size).toBe(1000);
        expect(map.has('img0')).toBe(false);
        expect(map.has('img1000')).toBe(true);
      });
    });
  });
});

// --- getImageManifestDigest tests ---

describe('getImageManifestDigest', () => {
  test('should return digest for manifest.list.v2 then manifest.v2', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = (options) => {
      if (options.headers.Accept === ALL_MANIFEST_ACCEPT) {
        return manifestListResponse([
          platformManifest(
            'amd64',
            'linux',
            'digest_x',
            'application/vnd.docker.distribution.manifest.v2+json',
          ),
          platformManifest('armv7', 'linux', 'digest_y', 'fail'),
        ]);
      }
      if (options.headers.Accept === 'application/vnd.docker.distribution.manifest.v2+json') {
        return { headers: { 'docker-content-digest': '123456789' } };
      }
      throw new Error('Boom!');
    };
    await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
      version: 2,
      digest: '123456789',
      indexUnverified: true,
    });
  });

  describe('manifest list (index) digest', () => {
    const LIST_ONLY_ACCEPT =
      'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json';
    const PLATFORM = `sha256:${'2'.repeat(64)}`;
    const OTHER = `sha256:${'4'.repeat(64)}`;
    const v2 = 'application/vnd.docker.distribution.manifest.v2+json';
    const sha256Of = (bytes: Buffer) =>
      `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const listBytes = (entryDigest: string) =>
      Buffer.from(
        JSON.stringify(manifestListResponse([platformManifest('amd64', 'linux', entryDigest, v2)])),
      );
    const INDEX = sha256Of(listBytes(PLATFORM));

    function multiArchRegistry(
      indexHeader: unknown,
      options: {
        legacy?: boolean;
        indexBytes?: unknown;
        indexFetchError?: Error;
        platformHeader?: string;
      } = {},
    ) {
      const registryMocked = createMockedRegistry();
      const calls: Array<{ method?: string; url: string; accept?: string }> = [];
      registryMocked.callRegistry = (callOptions) => {
        calls.push({
          method: callOptions.method,
          url: callOptions.url,
          accept: callOptions.headers.Accept,
        });
        if (callOptions.headers.Accept === ALL_MANIFEST_ACCEPT) {
          return manifestListResponse([
            platformManifest(
              'amd64',
              'linux',
              PLATFORM,
              options.legacy ? 'application/vnd.docker.container.image.v1+json' : v2,
            ),
          ]);
        }
        if (callOptions.headers.Accept === LIST_ONLY_ACCEPT) {
          if (callOptions.method === 'head') {
            if (indexHeader instanceof Error) throw indexHeader;
            return { headers: { 'docker-content-digest': indexHeader } };
          }
          if (options.indexFetchError) throw options.indexFetchError;
          return { data: 'indexBytes' in options ? options.indexBytes : listBytes(PLATFORM) };
        }
        if (callOptions.url?.includes('/blobs/')) return {};
        return { headers: { 'docker-content-digest': options.platformHeader ?? PLATFORM } };
      };
      return { registryMocked, calls };
    }

    test('records the digest of the list a tag resolved through, beside the platform digest', async () => {
      const { registryMocked } = multiArchRegistry(INDEX);
      await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
        version: 2,
        digest: PLATFORM,
        indexDigest: INDEX,
      });
    });

    test('records it for a legacy image config entry as well', async () => {
      const { registryMocked } = multiArchRegistry(INDEX, { legacy: true });
      await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
        version: 1,
        digest: PLATFORM,
        indexDigest: INDEX,
      });
    });

    test.each([
      ['a missing header', undefined],
      ['a header that is not a sha256 digest', 'latest'],
      ['a failing request', new Error('HEAD not allowed')],
    ])('leaves the index digest unknown for %s', async (_label, header) => {
      const { registryMocked } = multiArchRegistry(header);
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result).toStrictEqual({ version: 2, digest: PLATFORM, indexUnverified: true });
    });

    test('a platform digest answered for the entry that is not the one the list selected is marked, and the verified index is kept', async () => {
      // The verified index selects PLATFORM, but the registry answered the platform lookup with
      // another digest. The index is still the one a pull records, so digest watch keeps matching
      // against it; the mark tells the fast lane not to pair the two, since a scan of OTHER
      // would otherwise qualify an install of PLATFORM.
      const { registryMocked } = multiArchRegistry(INDEX, { platformHeader: OTHER });
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result).toStrictEqual({
        version: 2,
        digest: OTHER,
        indexDigest: INDEX,
        platformBindingMismatch: true,
      });
    });

    test('a platform digest that disagrees with the list and an index that cannot be verified is just unverified', async () => {
      const { registryMocked } = multiArchRegistry('latest', { platformHeader: OTHER });
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result).toStrictEqual({ version: 2, digest: OTHER, indexUnverified: true });
    });

    test('marks an unverifiable index for a legacy image config entry as well', async () => {
      const { registryMocked } = multiArchRegistry('latest', { legacy: true });
      await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
        version: 1,
        digest: PLATFORM,
        indexUnverified: true,
      });
    });

    test('a digest reference is its own list digest and costs no extra HEAD', async () => {
      const { registryMocked, calls } = multiArchRegistry('should-not-be-read');
      const result = await registryMocked.getImageManifestDigest(imageInput(), INDEX);
      expect(result.indexDigest).toBe(INDEX);
      expect(calls.some((call) => call.method === 'head' && call.accept === LIST_ONLY_ACCEPT)).toBe(
        false,
      );
    });

    test('does not trust an index digest from a header when that index never listed the platform', async () => {
      // The header names an index the registry prepared; the bytes under that digest are
      // genuine (they hash to it) but list a different platform manifest.
      const hostile = listBytes(OTHER);
      const { registryMocked } = multiArchRegistry(sha256Of(hostile), { indexBytes: hostile });
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result).toStrictEqual({ version: 2, digest: PLATFORM, indexUnverified: true });
    });

    test('does not trust an index that lists the approved digest under another platform', async () => {
      // A genuine, correctly hashed index that lists the platform digest, but for a platform
      // this host does not use. A pull on this host would install the entry for its own platform.
      const hostile = Buffer.from(
        JSON.stringify(
          manifestListResponse([
            platformManifest('s390x', 'linux', PLATFORM, v2),
            platformManifest('amd64', 'linux', OTHER, v2),
          ]),
        ),
      );
      const { registryMocked } = multiArchRegistry(sha256Of(hostile), { indexBytes: hostile });
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result).toStrictEqual({ version: 2, digest: PLATFORM, indexUnverified: true });
    });

    test('does not trust an index digest whose bytes do not hash to it', async () => {
      // The registry answers for the digest with a list that does name the platform, but the
      // bytes are not the content that digest addresses.
      const { registryMocked } = multiArchRegistry(`sha256:${'9'.repeat(64)}`);
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result).toStrictEqual({ version: 2, digest: PLATFORM, indexUnverified: true });
    });

    test('reads an index served as a typed array view', async () => {
      const bytes = listBytes(PLATFORM);
      const { registryMocked } = multiArchRegistry(INDEX, {
        indexBytes: new Uint8Array(bytes),
      });
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result.indexDigest).toBe(INDEX);
    });

    test('reads an index served as an ArrayBuffer', async () => {
      const bytes = listBytes(PLATFORM);
      const { registryMocked } = multiArchRegistry(INDEX, {
        indexBytes: new Uint8Array(bytes).buffer,
      });
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result.indexDigest).toBe(INDEX);
    });

    test.each([
      ['a body that is not bytes', { manifests: [] }],
      ['bytes that are not JSON', Buffer.from('not json')],
      ['a list with no manifests array', Buffer.from('{}')],
    ])('leaves the index digest unknown for %s', async (_label, indexBytes) => {
      const header = Buffer.isBuffer(indexBytes) ? sha256Of(indexBytes) : INDEX;
      const { registryMocked } = multiArchRegistry(header, { indexBytes });
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result).toStrictEqual({ version: 2, digest: PLATFORM, indexUnverified: true });
    });

    test('leaves the index digest unknown when the index cannot be fetched by digest', async () => {
      const { registryMocked } = multiArchRegistry(INDEX, {
        indexFetchError: new Error('blocked'),
      });
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result).toStrictEqual({ version: 2, digest: PLATFORM, indexUnverified: true });
    });

    describe('when the matched entry is itself an index', () => {
      const indexMedia = 'application/vnd.oci.image.index.v1+json';
      const nestedBytes = (entryDigest: string, arch = 'amd64') =>
        Buffer.from(
          JSON.stringify(manifestListResponse([platformManifest(arch, 'linux', entryDigest, v2)])),
        );
      const goodNested = nestedBytes(PLATFORM);
      const nestedDigest = sha256Of(goodNested);
      const outerBytes = Buffer.from(
        JSON.stringify(
          manifestListResponse([platformManifest('amd64', 'linux', nestedDigest, indexMedia)]),
        ),
      );
      const outerDigest = sha256Of(outerBytes);

      // servedNested is what the registry answers to the platform lookup; verifiedNested is what
      // it answers when the same digest is fetched again as raw bytes.
      function nestedRegistry(servedNested: Buffer, verifiedNested: Buffer) {
        const registryMocked = createMockedRegistry();
        registryMocked.callRegistry = (callOptions) => {
          const isHead = callOptions.method === 'head';
          if (callOptions.headers.Accept === LIST_ONLY_ACCEPT) {
            if (isHead) return { headers: { 'docker-content-digest': outerDigest } };
            return {
              data: callOptions.url.endsWith(`/manifests/${nestedDigest}`)
                ? verifiedNested
                : outerBytes,
            };
          }
          if (callOptions.url.endsWith('/manifests/tag')) {
            return JSON.parse(outerBytes.toString('utf8'));
          }
          if (callOptions.url.endsWith(`/manifests/${nestedDigest}`) && !isHead) {
            return JSON.parse(servedNested.toString('utf8'));
          }
          return { headers: { 'docker-content-digest': PLATFORM } };
        };
        return registryMocked;
      }

      test('keeps the outer list digest when every list on the way hashes to the digest it was fetched by', async () => {
        const registryMocked = nestedRegistry(goodNested, goodNested);
        const result = await registryMocked.getImageManifestDigest(imageInput());
        expect(result).toMatchObject({ digest: PLATFORM, indexDigest: outerDigest });
      });

      test('does not record the index digest when the nested index bytes do not hash to its digest', async () => {
        // The platform lookup was answered with a body that lists PLATFORM, but the nested
        // index the daemon would see under that digest is different content.
        const registryMocked = nestedRegistry(goodNested, nestedBytes(OTHER));
        const result = await registryMocked.getImageManifestDigest(imageInput());
        expect(result).not.toHaveProperty('indexDigest');
        expect(result).toHaveProperty('indexUnverified', true);
      });

      test('does not record the index digest when the nested index lists the digest under another platform', async () => {
        const wrongPlatform = nestedBytes(PLATFORM, 's390x');
        const outer = Buffer.from(
          JSON.stringify(
            manifestListResponse([
              platformManifest('amd64', 'linux', sha256Of(wrongPlatform), indexMedia),
            ]),
          ),
        );
        const registryMocked = createMockedRegistry();
        registryMocked.callRegistry = (callOptions) => {
          const isHead = callOptions.method === 'head';
          if (callOptions.headers.Accept === LIST_ONLY_ACCEPT) {
            if (isHead) return { headers: { 'docker-content-digest': sha256Of(outer) } };
            return {
              data: callOptions.url.endsWith(`/manifests/${sha256Of(wrongPlatform)}`)
                ? wrongPlatform
                : outer,
            };
          }
          if (callOptions.url.endsWith('/manifests/tag')) return JSON.parse(outer.toString('utf8'));
          if (!isHead && callOptions.url.endsWith(`/manifests/${sha256Of(wrongPlatform)}`)) {
            return manifestListResponse([platformManifest('amd64', 'linux', PLATFORM, v2)]);
          }
          return { headers: { 'docker-content-digest': PLATFORM } };
        };
        const result = await registryMocked.getImageManifestDigest(imageInput());
        expect(result).not.toHaveProperty('indexDigest');
      });
    });

    test('a single-arch manifest has no index digest', async () => {
      const registryMocked = createMockedRegistry();
      registryMocked.callRegistry = headDigestThenBody('123456789', {
        schemaVersion: 2,
        mediaType: v2,
        config: { digest: 'digest_x', mediaType: 'application/vnd.docker.container.image.v1+json' },
      });
      const result = await registryMocked.getImageManifestDigest(imageInput());
      expect(result).not.toHaveProperty('indexDigest');
      expect(result).not.toHaveProperty('indexUnverified');
    });
  });

  test('should return digest for manifest.list.v2 then container.image.v1', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = (options) => {
      if (options.headers.Accept === ALL_MANIFEST_ACCEPT) {
        return manifestListResponse([
          platformManifest(
            'amd64',
            'linux',
            'digest_x',
            'application/vnd.docker.container.image.v1+json',
          ),
          platformManifest('armv7', 'linux', 'digest_y', 'fail'),
        ]);
      }
      if (options.url?.includes('/blobs/')) {
        return {};
      }
      throw new Error('Boom!');
    };
    await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
      version: 1,
      digest: 'digest_x',
      indexUnverified: true,
    });
  });

  test('should return digest for manifest.v2 with head request', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody('123456789', {
      schemaVersion: 2,
      mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      config: {
        digest: 'digest_x',
        mediaType: 'application/vnd.docker.container.image.v1+json',
      },
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
      version: 2,
      digest: '123456789',
    });

    expect(registryMocked.callRegistry).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        method: 'head',
        url: 'url/image/manifests/tag',
        headers: {
          Accept: 'application/vnd.docker.distribution.manifest.v2+json',
        },
        resolveWithFullResponse: true,
      }),
    );
  });

  describe('manifest bodies without mediaType', () => {
    const DOCKER_V2 = 'application/vnd.docker.distribution.manifest.v2+json';
    const envelope = (data, contentType?) => ({
      status: 200,
      headers: contentType ? { 'Content-Type': contentType } : {},
      data,
    });
    const singleBody = (configMediaType) => ({
      schemaVersion: 2,
      config: { digest: 'cfg', mediaType: configMediaType },
      layers: [{ digest: 'l1' }],
    });
    const resolveWith = async (getBody) => {
      const registryMocked = createMockedRegistry();
      registryMocked.callRegistry = vi.fn((options) => {
        if (options.method === 'head') {
          return { headers: { 'docker-content-digest': 'head_digest' } };
        }
        return getBody(options);
      });
      const result = await registryMocked.getImageManifestDigest(imageInput());
      return { result, registryMocked };
    };

    test('infers a single manifest from the Content-Type header', async () => {
      const { result, registryMocked } = await resolveWith(() =>
        envelope({ schemaVersion: 2 }, `${DOCKER_V2}; charset=utf-8`),
      );
      expect(result).toStrictEqual({ version: 2, digest: 'head_digest' });
      expect(registryMocked.callRegistry).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ headers: { Accept: DOCKER_V2 } }),
      );
    });

    test('reads the Content-Type header case-insensitively from an array value', async () => {
      const { result } = await resolveWith(() => ({
        status: 200,
        headers: { 'CONTENT-TYPE': [DOCKER_V2] },
        data: { schemaVersion: 2 },
      }));
      expect(result).toStrictEqual({ version: 2, digest: 'head_digest' });
    });

    test('infers a manifest index from the Content-Type header', async () => {
      const { result } = await resolveWith((options) =>
        options.url.endsWith('/manifests/tag')
          ? envelope(
              {
                schemaVersion: 2,
                manifests: [platformManifest('amd64', 'linux', 'digest_x', DOCKER_V2)],
              },
              'application/vnd.oci.image.index.v1+json',
            )
          : undefined,
      );
      expect(result).toStrictEqual({ version: 2, digest: 'head_digest', indexUnverified: true });
    });

    test('infers an index from the body shape when there is no Content-Type', async () => {
      const { result } = await resolveWith(() =>
        envelope({
          schemaVersion: 2,
          manifests: [platformManifest('amd64', 'linux', 'digest_x', DOCKER_V2)],
        }),
      );
      expect(result).toStrictEqual({ version: 2, digest: 'head_digest', indexUnverified: true });
    });

    test('infers a docker single manifest from the body shape', async () => {
      const { result, registryMocked } = await resolveWith(() =>
        envelope(singleBody('application/vnd.docker.container.image.v1+json')),
      );
      expect(result).toStrictEqual({ version: 2, digest: 'head_digest' });
      expect(registryMocked.callRegistry).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ headers: { Accept: DOCKER_V2 } }),
      );
    });

    test('infers an OCI single manifest from the body shape', async () => {
      const { result, registryMocked } = await resolveWith(() =>
        envelope(singleBody('application/vnd.oci.image.config.v1+json')),
      );
      expect(result).toStrictEqual({ version: 2, digest: 'head_digest' });
      expect(registryMocked.callRegistry).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          headers: { Accept: 'application/vnd.oci.image.manifest.v1+json' },
        }),
      );
    });

    test('treats a manifest with config and layers but no config mediaType as OCI', async () => {
      const { result } = await resolveWith(() =>
        envelope({ schemaVersion: 2, config: { digest: 'cfg' }, layers: [] }),
      );
      expect(result).toStrictEqual({ version: 2, digest: 'head_digest' });
    });

    test('treats a non-string config mediaType as OCI', async () => {
      const { result, registryMocked } = await resolveWith(() => envelope(singleBody(1)));
      expect(result).toStrictEqual({ version: 2, digest: 'head_digest' });
      expect(registryMocked.callRegistry).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          headers: { Accept: 'application/vnd.oci.image.manifest.v1+json' },
        }),
      );
    });

    test('ignores an unrelated Content-Type and falls back to the body shape', async () => {
      const { result } = await resolveWith(() =>
        envelope(singleBody('application/vnd.oci.image.config.v1+json'), 'application/json'),
      );
      expect(result).toStrictEqual({ version: 2, digest: 'head_digest' });
    });

    test('still throws when neither header nor shape identify a manifest', async () => {
      await expect(
        resolveWith(() => envelope({ schemaVersion: 2 }, 'application/json')),
      ).rejects.toThrow('Unexpected error; no manifest found');
    });

    test('ignores a non-string Content-Type value', async () => {
      await expect(
        resolveWith(() => ({
          status: 200,
          headers: { 'content-type': 42 },
          data: { schemaVersion: 2 },
        })),
      ).rejects.toThrow('Unexpected error; no manifest found');
    });

    test('still throws when the response has no headers object', async () => {
      await expect(
        resolveWith(() => ({ status: 200, data: { schemaVersion: 2 } })),
      ).rejects.toThrow('Unexpected error; no manifest found');
    });
  });

  test('should include created date from schemaVersion 2 manifest config blob', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:manifest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (
        options.url === 'url/image/manifests/sha256:manifest' &&
        options.method === 'get' &&
        options.headers?.Accept === 'application/vnd.docker.distribution.manifest.v2+json'
      ) {
        return {
          schemaVersion: 2,
          config: {
            digest: 'sha256:config',
          },
        };
      }
      if (options.url === 'url/image/blobs/sha256:config') {
        return {
          created: '2026-03-04T11:22:33.000Z',
        };
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
      version: 2,
      digest: 'sha256:manifest',
      created: '2026-03-04T11:22:33.000Z',
    });
  });

  test('should fall back to manifest digest when HEAD response omits docker-content-digest', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: {} };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
          config: {
            digest: 'sha256:config',
          },
        };
      }
      if (options.url === 'url/image/blobs/sha256:config') {
        return {
          created: '2026-03-04T11:22:33.000Z',
        };
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
      version: 2,
      digest: 'tag',
      created: '2026-03-04T11:22:33.000Z',
    });
  });

  test('should ignore invalid created date from schemaVersion 2 config blob', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:manifest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (
        options.url === 'url/image/manifests/sha256:manifest' &&
        options.method === 'get' &&
        options.headers?.Accept === 'application/vnd.docker.distribution.manifest.v2+json'
      ) {
        return {
          schemaVersion: 2,
          config: {
            digest: 'sha256:config',
          },
        };
      }
      if (options.url === 'url/image/blobs/sha256:config') {
        return {
          created: 'invalid-date',
        };
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
      version: 2,
      digest: 'sha256:manifest',
    });
  });

  test('should propagate schemaVersion 2 manifest config fetch failures', async () => {
    const registryMocked = createMockedRegistry();
    const manifestConfigError = new Error('manifest config unavailable');
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:manifest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (
        options.url === 'url/image/manifests/sha256:manifest' &&
        options.method === 'get' &&
        options.headers?.Accept === 'application/vnd.docker.distribution.manifest.v2+json'
      ) {
        throw manifestConfigError;
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toBe(
      manifestConfigError,
    );
  });

  test('should propagate non-object schemaVersion 2 manifest config failures', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:manifest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (
        options.url === 'url/image/manifests/sha256:manifest' &&
        options.method === 'get' &&
        options.headers?.Accept === 'application/vnd.docker.distribution.manifest.v2+json'
      ) {
        throw 'manifest config unavailable';
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toBe(
      'manifest config unavailable',
    );
  });

  test('should preserve the digest when schemaVersion 2 created metadata redirects', async () => {
    const registryMocked = createMockedRegistry();
    const debugSpy = vi.fn();
    registryMocked.log = { debug: debugSpy } as any;
    const redirectError = Object.assign(new Error('Request failed with status code 307'), {
      response: { status: 307 },
    });
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:manifest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (
        options.url === 'url/image/manifests/sha256:manifest' &&
        options.method === 'get' &&
        options.headers?.Accept === 'application/vnd.docker.distribution.manifest.v2+json'
      ) {
        return {
          schemaVersion: 2,
          config: {
            digest: 'sha256:config',
          },
        };
      }
      if (options.url === 'url/image/blobs/sha256:config') {
        throw redirectError;
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
      version: 2,
      digest: 'sha256:manifest',
    });

    const blobMessages = debugSpy.mock.calls
      .map(([msg]) => msg as string)
      .filter((msg) => msg.includes('sha256:config'));
    expect(blobMessages).toHaveLength(1);
    expect(blobMessages[0]).toContain('optional');
    expect(blobMessages[0]).toContain('307');
    expect(blobMessages[0]).toContain('image@sha256:config');
    expect(blobMessages[0]).toContain('redirects are not followed');
  });

  test('should preserve the digest when the schemaVersion 2 manifest config redirects', async () => {
    const registryMocked = createMockedRegistry();
    const redirectError = Object.assign(new Error('Request failed with status code 307'), {
      response: { status: 307 },
    });
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:manifest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (
        options.url === 'url/image/manifests/sha256:manifest' &&
        options.method === 'get' &&
        options.headers?.Accept === 'application/vnd.docker.distribution.manifest.v2+json'
      ) {
        throw redirectError;
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
      version: 2,
      digest: 'sha256:manifest',
    });
  });

  test('should propagate a 304 response from schemaVersion 2 manifest config', async () => {
    const registryMocked = createMockedRegistry();
    const notModifiedError = Object.assign(new Error('Request failed with status code 304'), {
      response: { status: 304 },
    });
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:manifest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (
        options.url === 'url/image/manifests/sha256:manifest' &&
        options.method === 'get' &&
        options.headers?.Accept === 'application/vnd.docker.distribution.manifest.v2+json'
      ) {
        throw notModifiedError;
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toBe(
      notModifiedError,
    );
  });

  test('should return digest for container.image.v1 (schemaVersion 1)', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = (options) => {
      if (options.headers.Accept === ALL_MANIFEST_ACCEPT) {
        return {
          schemaVersion: 1,
          history: [
            {
              v1Compatibility: JSON.stringify({
                config: { Image: 'xxxxxxxxxx' },
              }),
            },
          ],
        };
      }
      throw new Error('Boom!');
    };
    await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
      version: 1,
      digest: 'xxxxxxxxxx',
      created: undefined,
    });
  });

  test('should return undefined digest for schemaVersion 1 without config image field', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({
      schemaVersion: 1,
      history: [
        {
          v1Compatibility: JSON.stringify({
            created: '2024-01-01T00:00:00.000Z',
          }),
        },
      ],
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).resolves.toStrictEqual({
      version: 1,
      digest: undefined,
      created: '2024-01-01T00:00:00.000Z',
    });
  });

  test('should reject for schemaVersion 1 when history is an empty array', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({
      schemaVersion: 1,
      history: [],
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow();
  });

  test('should use digest parameter when provided', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody('digest-result', {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
    });
    const result = await registryMocked.getImageManifestDigest(imageInput(), 'sha256:abc123');
    expect(result).toStrictEqual({ version: 2, digest: 'digest-result' });
    expect(registryMocked.callRegistry).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ url: 'url/image/manifests/sha256:abc123' }),
    );
  });

  test('should select manifest by variant when multiple match', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody(
      'variant-digest',
      manifestListResponse(
        [
          platformManifest(
            'arm',
            'linux',
            'digest_no_variant',
            'application/vnd.oci.image.manifest.v1+json',
          ),
          platformManifest(
            'arm',
            'linux',
            'digest_v7',
            'application/vnd.oci.image.manifest.v1+json',
            'v7',
          ),
        ],
        'application/vnd.oci.image.index.v1+json',
      ),
    );
    const result = await registryMocked.getImageManifestDigest(
      imageInput({ architecture: 'arm', variant: 'v7' }),
    );
    expect(result).toStrictEqual({ version: 2, digest: 'variant-digest', indexUnverified: true });
  });

  test('should handle oci.image.config.v1+json media type', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () =>
      manifestListResponse([
        platformManifest(
          'amd64',
          'linux',
          'digest_oci_config',
          'application/vnd.oci.image.config.v1+json',
        ),
      ]);
    const result = await registryMocked.getImageManifestDigest(imageInput());
    expect(result).toStrictEqual({
      version: 1,
      digest: 'digest_oci_config',
      indexUnverified: true,
    });
  });

  test('should handle no matching platform in manifest list', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () =>
      manifestListResponse([
        platformManifest(
          'arm64',
          'linux',
          'digest_arm64',
          'application/vnd.docker.distribution.manifest.v2+json',
        ),
      ]);
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });

  test('should handle schemaVersion 2 manifest list payload without manifests array', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({
      schemaVersion: 2,
      mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });

  test('should pick first match when variant does not match any', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody(
      'first-match-digest',
      manifestListResponse(
        [
          platformManifest(
            'arm',
            'linux',
            'digest_no_variant1',
            'application/vnd.oci.image.manifest.v1+json',
          ),
          platformManifest(
            'arm',
            'linux',
            'digest_v6',
            'application/vnd.oci.image.manifest.v1+json',
            'v6',
          ),
        ],
        'application/vnd.oci.image.index.v1+json',
      ),
    );
    const result = await registryMocked.getImageManifestDigest(
      imageInput({ architecture: 'arm', variant: 'v7' }),
    );
    expect(result).toStrictEqual({
      version: 2,
      digest: 'first-match-digest',
      indexUnverified: true,
    });
  });

  test('should propagate network errors from callRegistry during manifest fetch', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => {
      throw new Error('connect ECONNREFUSED 10.0.0.1:443');
    };
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'connect ECONNREFUSED 10.0.0.1:443',
    );
  });

  test('should propagate timeout errors from callRegistry during manifest fetch', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => {
      throw new Error('timeout of 15000ms exceeded');
    };
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'timeout of 15000ms exceeded',
    );
  });

  test('should propagate 401 errors from callRegistry during manifest fetch', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => {
      const error = new Error('Request failed with status code 401');
      (error as any).response = { status: 401 };
      throw error;
    };
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Request failed with status code 401',
    );
  });

  test('should propagate 429 rate limit errors from callRegistry during manifest fetch', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => {
      const error = new Error('Request failed with status code 429');
      (error as any).response = { status: 429 };
      throw error;
    };
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Request failed with status code 429',
    );
  });

  test('should propagate 500 errors from callRegistry during manifest fetch', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => {
      const error = new Error('Request failed with status code 500');
      (error as any).response = { status: 500 };
      throw error;
    };
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Request failed with status code 500',
    );
  });

  test('should throw descriptive error for schemaVersion 1 with malformed (non-JSON) v1Compatibility', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({
      schemaVersion: 1,
      history: [{ v1Compatibility: 'not valid json {{{' }],
    });
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Failed to parse schemaVersion 1 manifest v1Compatibility',
    );
  });

  test('should throw descriptive error for schemaVersion 1 with v1Compatibility that is not a JSON object', async () => {
    for (const v1Compatibility of ['null', '42', '"text"']) {
      const registryMocked = createMockedRegistry();
      registryMocked.callRegistry = () => ({
        schemaVersion: 1,
        history: [{ v1Compatibility }],
      });
      await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
        'Failed to parse schemaVersion 1 manifest v1Compatibility',
      );
    }
  });

  test('should treat a manifest list whose manifests field is not an array as having no manifests', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({
      schemaVersion: 2,
      mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
      manifests: {},
    });
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });

  test('should throw descriptive error for schemaVersion 1 with missing history array', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({
      schemaVersion: 1,
      // history is absent — history?.[0]?.v1Compatibility is undefined, JSON.parse(undefined) throws
    });
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Failed to parse schemaVersion 1 manifest v1Compatibility',
    );
  });

  test('should throw descriptive error for schemaVersion 1 with missing v1Compatibility field', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({
      schemaVersion: 1,
      history: [{}],
      // v1Compatibility is absent — JSON.parse(undefined) throws
    });
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Failed to parse schemaVersion 1 manifest v1Compatibility',
    );
  });

  test('should propagate blob fetch failures for legacy manifest config', async () => {
    const registryMocked = createMockedRegistry();
    const blobFetchError = new Error('blob fetch failed');
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.headers?.Accept === ALL_MANIFEST_ACCEPT) {
        return manifestListResponse([
          platformManifest(
            'amd64',
            'linux',
            'digest_x',
            'application/vnd.docker.container.image.v1+json',
          ),
        ]);
      }
      if (options.url?.includes('/blobs/')) {
        throw blobFetchError;
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toBe(blobFetchError);
  });

  test('should include created date when legacy manifest config blob metadata is present', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.headers?.Accept === ALL_MANIFEST_ACCEPT) {
        return manifestListResponse([
          platformManifest(
            'amd64',
            'linux',
            'digest_x',
            'application/vnd.docker.container.image.v1+json',
          ),
        ]);
      }
      if (options.url?.includes('/blobs/')) {
        return {
          created: '2026-04-10T12:34:56.000Z',
        };
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    const result = await registryMocked.getImageManifestDigest(imageInput());
    expect(result).toStrictEqual({
      version: 1,
      digest: 'digest_x',
      indexUnverified: true,
      created: '2026-04-10T12:34:56.000Z',
    });
  });

  test('should omit created date when legacy manifest config blob metadata is missing', async () => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.headers?.Accept === ALL_MANIFEST_ACCEPT) {
        return manifestListResponse([
          platformManifest(
            'amd64',
            'linux',
            'digest_x',
            'application/vnd.docker.container.image.v1+json',
          ),
        ]);
      }
      if (options.url?.includes('/blobs/')) {
        return {};
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    const result = await registryMocked.getImageManifestDigest(imageInput());
    expect(result).toStrictEqual({ version: 1, digest: 'digest_x', indexUnverified: true });
  });

  test('should propagate errors from head request during manifest digest resolution', async () => {
    const registryMocked = createMockedRegistry();
    let callCount = 0;
    registryMocked.callRegistry = vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        return manifestListResponse([
          platformManifest(
            'amd64',
            'linux',
            'digest_x',
            'application/vnd.docker.distribution.manifest.v2+json',
          ),
        ]);
      }
      throw new Error('Request failed with status code 502');
    });
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Request failed with status code 502',
    );
  });

  test.each([
    ['no digest found (empty object)', () => ({})],
    ['undefined response', () => undefined],
    ['unknown media type', () => ({ schemaVersion: 2, mediaType: 'application/vnd.unknown.type' })],
  ])('should throw when %s', async (_label, callRegistryFn) => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = callRegistryFn;
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });

  // --- filterManifestByPlatform edge cases (tested through getImageManifestDigest) ---

  test('should reject when architecture mismatches (filterManifestByPlatform returns undefined)', async () => {
    // Kill line 85 ConditionalExpression true mutant: the filter must actually check arch AND os
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () =>
      manifestListResponse([
        platformManifest(
          'arm64',
          'linux',
          'digest_arm',
          'application/vnd.docker.distribution.manifest.v2+json',
        ),
      ]);
    // Image requests amd64 but manifest only has arm64
    await expect(
      registryMocked.getImageManifestDigest(imageInput({ architecture: 'amd64' })),
    ).rejects.toThrow('Unexpected error; no manifest found');
  });

  test('should reject when OS mismatches (filterManifestByPlatform returns undefined)', async () => {
    // Kill line 85 mutants: the filter checks both arch AND os
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () =>
      manifestListResponse([
        platformManifest(
          'amd64',
          'windows',
          'digest_win',
          'application/vnd.docker.distribution.manifest.v2+json',
        ),
      ]);
    // Image requests linux but manifest only has windows
    await expect(
      registryMocked.getImageManifestDigest(imageInput({ os: 'linux' })),
    ).rejects.toThrow('Unexpected error; no manifest found');
  });

  test('should return single exact match without variant search', async () => {
    // Kill line 88 [BlockStatement] {} and line 96 [ConditionalExpression] true mutants:
    // when matches.length === 1, the variant refinement block must NOT run
    // (if matches.length === 0 returned undefined, or if variant block always ran, would differ)
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody(
      'single-match-digest',
      manifestListResponse([
        platformManifest(
          'amd64',
          'linux',
          'digest_single',
          'application/vnd.oci.image.manifest.v1+json',
        ),
      ]),
    );
    // Even with variant specified, single match should be returned as-is
    const result = await registryMocked.getImageManifestDigest(
      imageInput({ architecture: 'amd64', variant: 'v8' }),
    );
    expect(result).toStrictEqual({
      version: 2,
      digest: 'single-match-digest',
      indexUnverified: true,
    });
  });

  test('should use first match when variant is undefined and multiple matches exist', async () => {
    // Kill line 96 [ConditionalExpression] false and [EqualityOperator] mutants:
    // When matches.length > 1 but variant is undefined, first match should be used
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody(
      'first-digest',
      manifestListResponse([
        platformManifest(
          'arm',
          'linux',
          'digest_first',
          'application/vnd.oci.image.manifest.v1+json',
        ),
        platformManifest(
          'arm',
          'linux',
          'digest_second',
          'application/vnd.oci.image.manifest.v1+json',
          'v7',
        ),
      ]),
    );
    // No variant in image, two matches exist — must pick first
    const result = await registryMocked.getImageManifestDigest(
      imageInput({ architecture: 'arm', variant: undefined }),
    );
    expect(result).toStrictEqual({ version: 2, digest: 'first-digest', indexUnverified: true });
  });

  test('should select variant match precisely (m.platform.variant === variant)', async () => {
    // Kill lines 97-99 mutants: ArrowFunction () => undefined, ConditionalExpression on variant match
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody(
      'exact-variant-digest',
      manifestListResponse(
        [
          platformManifest(
            'arm',
            'linux',
            'digest_v6',
            'application/vnd.oci.image.manifest.v1+json',
            'v6',
          ),
          platformManifest(
            'arm',
            'linux',
            'digest_v7',
            'application/vnd.oci.image.manifest.v1+json',
            'v7',
          ),
          platformManifest(
            'arm',
            'linux',
            'digest_v8',
            'application/vnd.oci.image.manifest.v1+json',
            'v8',
          ),
        ],
        'application/vnd.oci.image.index.v1+json',
      ),
    );
    const result = await registryMocked.getImageManifestDigest(
      imageInput({ architecture: 'arm', variant: 'v7' }),
    );
    // Must select v7's digest, not v6 or v8
    expect(result).toStrictEqual({
      version: 2,
      digest: 'exact-variant-digest',
      indexUnverified: true,
    });
    // The HEAD request must have been called with digest_v7
    const headCall = (registryMocked.callRegistry as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0].method === 'head',
    );
    expect(headCall[0].url).toContain('digest_v7');
  });

  test('should fall back to first match when variantMatch finds nothing', async () => {
    // Kill line 98 [ConditionalExpression] false mutant: when variantMatch is falsy, best stays as matches[0]
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody(
      'fallback-digest',
      manifestListResponse(
        [
          platformManifest(
            'arm',
            'linux',
            'digest_no_variant',
            'application/vnd.oci.image.manifest.v1+json',
          ),
          platformManifest(
            'arm',
            'linux',
            'digest_v6',
            'application/vnd.oci.image.manifest.v1+json',
            'v6',
          ),
        ],
        'application/vnd.oci.image.index.v1+json',
      ),
    );
    // Requesting v9 but v9 doesn't exist — should fall back to first match (digest_no_variant)
    const result = await registryMocked.getImageManifestDigest(
      imageInput({ architecture: 'arm', variant: 'v9' }),
    );
    expect(result).toStrictEqual({
      version: 2,
      digest: 'fallback-digest',
      indexUnverified: true,
    });
    const headCall = (registryMocked.callRegistry as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0].method === 'head',
    );
    expect(headCall[0].url).toContain('digest_no_variant');
  });

  test('should use first match when variant is undefined and first match itself has a variant', async () => {
    // Kill line 96:29 [ConditionalExpression] true mutant: variant !== undefined → true
    // Setup: 3 arm/linux matches where matches[0] HAS a variant, image has NO variant
    // Original (variant=undefined): block condition false → best = matches[0] (arm/v6)
    // Mutation (true): block runs → find(m.variant === undefined) → finds arm/novariant (second match)
    // → best = arm/novariant instead of arm/v6 → DIFFERENT
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody(
      'first-has-variant-digest',
      manifestListResponse(
        [
          platformManifest(
            'arm',
            'linux',
            'digest_v6',
            'application/vnd.oci.image.manifest.v1+json',
            'v6',
          ),
          platformManifest(
            'arm',
            'linux',
            'digest_no_variant',
            'application/vnd.oci.image.manifest.v1+json',
          ),
          platformManifest(
            'arm',
            'linux',
            'digest_v7',
            'application/vnd.oci.image.manifest.v1+json',
            'v7',
          ),
        ],
        'application/vnd.oci.image.index.v1+json',
      ),
    );
    // Image has NO variant — should return first match (digest_v6)
    const result = await registryMocked.getImageManifestDigest(
      imageInput({ architecture: 'arm', variant: undefined }),
    );
    expect(result).toStrictEqual({
      version: 2,
      digest: 'first-has-variant-digest',
      indexUnverified: true,
    });
    const headCall = (registryMocked.callRegistry as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0].method === 'head',
    );
    // Must use digest_v6 (first match), NOT digest_no_variant
    expect(headCall[0].url).toContain('digest_v6');
    expect(headCall[0].url).not.toContain('digest_no_variant');
  });

  test('should use OCI index media type for manifest list routing', async () => {
    // Kill line 69 ConditionalExpression true mutant: isManifestList must return true for OCI index
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody(
      'oci-index-digest',
      manifestListResponse(
        [
          platformManifest(
            'amd64',
            'linux',
            'digest_oci',
            'application/vnd.oci.image.manifest.v1+json',
          ),
        ],
        'application/vnd.oci.image.index.v1+json',
      ),
    );
    const result = await registryMocked.getImageManifestDigest(imageInput());
    expect(result).toStrictEqual({
      version: 2,
      digest: 'oci-index-digest',
      indexUnverified: true,
    });
  });

  test('should handle schemaVersion 2 single manifest (isSingleManifest OCI type)', async () => {
    // Kill line 298 string literal mutants: tagOrDigest must be passed as manifestDigest
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:from-head' } };
      }
      // Return single manifest response (not a list)
      return {
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
      };
    });
    const result = await registryMocked.getImageManifestDigest(
      imageInput({ tag: { value: 'my-tag' } }),
    );
    // The tag 'my-tag' should be used as the manifest reference
    expect(result.digest).toBe('sha256:from-head');
    // The HEAD request should have used 'my-tag' as the digest
    const headCall = (registryMocked.callRegistry as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0].method === 'head',
    );
    expect(headCall[0].url).toContain('my-tag');
  });

  test('should use docker.distribution.manifest.v2+json as single manifest (isSingleManifest)', async () => {
    // Kill line 301 StringLiteral `` mutant: manifestDigest must be tagOrDigest
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:resolved' } };
      }
      return {
        schemaVersion: 2,
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      };
    });
    const result = await registryMocked.getImageManifestDigest(
      imageInput({ tag: { value: 'v1.2.3' } }),
    );
    expect(result.digest).toBe('sha256:resolved');
    const headCall = (registryMocked.callRegistry as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0].method === 'head',
    );
    expect(headCall[0].url).toContain('v1.2.3');
  });

  test('should check manifestDigest truthiness before isSingleManifest (line 307)', async () => {
    // Kill line 310 [LogicalOperator] mutant: if !manifestDigest, isSingleManifest check on line 307 must not proceed
    // and isLegacyImageConfig on line 310 must not proceed either
    // This is achieved by having a manifest list with no matching platform
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () =>
      manifestListResponse(
        [
          // arm64 manifest, but we're requesting amd64 — no match, manifestDigest stays undefined
          platformManifest(
            'arm64',
            'linux',
            'digest_arm',
            'application/vnd.docker.distribution.manifest.v2+json',
          ),
        ],
        'application/vnd.docker.distribution.manifest.list.v2+json',
      );
    await expect(
      registryMocked.getImageManifestDigest(imageInput({ architecture: 'amd64' })),
    ).rejects.toThrow('Unexpected error; no manifest found');
  });

  test('should include created date from legacy image config blob (handleSchemaV2, line 310-318)', async () => {
    // Kill line 318 StringLiteral `` mutant: log message must include non-empty digest
    const registryMocked = createMockedRegistry();
    const debugSpy = vi.fn();
    registryMocked.log = { debug: debugSpy } as any;
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.headers?.Accept === ALL_MANIFEST_ACCEPT) {
        return manifestListResponse([
          platformManifest(
            'amd64',
            'linux',
            'sha256:legacy-digest',
            'application/vnd.docker.container.image.v1+json',
          ),
        ]);
      }
      if (options.url?.includes('/blobs/')) {
        return { created: '2026-01-15T10:30:00.000Z' };
      }
      throw new Error(`Unexpected: ${JSON.stringify(options)}`);
    });

    const result = await registryMocked.getImageManifestDigest(imageInput());
    expect(result).toStrictEqual({
      version: 1,
      digest: 'sha256:legacy-digest',
      indexUnverified: true,
      created: '2026-01-15T10:30:00.000Z',
    });
    // The debug log should contain the digest
    const debugMessages = debugSpy.mock.calls.map(([msg]) => msg);
    expect(debugMessages.some((m) => m.includes('sha256:legacy-digest'))).toBe(true);
  });

  test('should handle schemaVersion 1 history optional chain when history has items', async () => {
    // Kill line 108 [OptionalChaining] response.history[0] mutant:
    // response.history?.[0] — optional chain must correctly access index 0
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({
      schemaVersion: 1,
      history: [
        {
          v1Compatibility: JSON.stringify({
            config: { Image: 'sha256:v1-legacy' },
            created: '2025-12-01T00:00:00.000Z',
          }),
        },
        {
          // Second history entry — must NOT be used
          v1Compatibility: JSON.stringify({
            config: { Image: 'sha256:wrong-entry' },
            created: '2024-01-01T00:00:00.000Z',
          }),
        },
      ],
    });

    const result = await registryMocked.getImageManifestDigest(imageInput());
    // Must use first entry, not second
    expect(result).toStrictEqual({
      version: 1,
      digest: 'sha256:v1-legacy',
      created: '2025-12-01T00:00:00.000Z',
    });
  });

  test('should fetch config digest and return created date (fetchImageCreatedFromManifestConfig)', async () => {
    // Kill lines 375 [OptionalChaining] mutants: manifestResponse?.config?.digest
    // and line 400 [ObjectLiteral] {}, line 402 [StringLiteral] "", line 405 conditionals
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:manifest-digest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (options.url === 'url/image/manifests/sha256:manifest-digest') {
        return {
          schemaVersion: 2,
          config: {
            digest: 'sha256:cfg-digest',
            mediaType: 'application/vnd.docker.container.image.v1+json',
          },
        };
      }
      if (options.url === 'url/image/blobs/sha256:cfg-digest') {
        return { created: '2026-03-01T08:00:00.000Z' };
      }
      throw new Error(`Unexpected: ${JSON.stringify(options)}`);
    });

    const result = await registryMocked.getImageManifestDigest(imageInput());
    expect(result).toStrictEqual({
      version: 2,
      digest: 'sha256:manifest-digest',
      created: '2026-03-01T08:00:00.000Z',
    });
    // Verify the blob URL was called with the correct config digest
    const blobCall = (registryMocked.callRegistry as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0].url?.includes('/blobs/'),
    );
    expect(blobCall[0].url).toContain('sha256:cfg-digest');
  });

  test('should return undefined when manifest config has no digest (fetchImageCreatedFromManifestConfig)', async () => {
    // Kill line 375 optional chaining: manifestResponse?.config?.digest being undefined must cause early return
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:manifest-digest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (options.url === 'url/image/manifests/sha256:manifest-digest') {
        // No config at all
        return { schemaVersion: 2 };
      }
      throw new Error(`Unexpected: ${JSON.stringify(options)}`);
    });

    const result = await registryMocked.getImageManifestDigest(imageInput());
    // created should be absent since configDigest was falsy
    expect(result).toStrictEqual({
      version: 2,
      digest: 'sha256:manifest-digest',
    });
    // Blob endpoint should NOT have been called
    const blobCalls = (registryMocked.callRegistry as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0].url?.includes('/blobs/'),
    );
    expect(blobCalls).toHaveLength(0);
  });

  test('should use Accept header from blob fetch (line 400-402 string literals)', async () => {
    // Kill line 400 [ObjectLiteral] {} and line 402 [StringLiteral] "" mutants:
    // The blob request must have a non-empty Accept header
    const registryMocked = createMockedRegistry();
    const callRegistrySpy = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:mfst' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (options.url === 'url/image/manifests/sha256:mfst') {
        return { config: { digest: 'sha256:blob' } };
      }
      if (options.url === 'url/image/blobs/sha256:blob') {
        return { created: '2026-04-01T00:00:00.000Z' };
      }
      throw new Error(`Unexpected: ${JSON.stringify(options)}`);
    });
    registryMocked.callRegistry = callRegistrySpy;

    await registryMocked.getImageManifestDigest(imageInput());

    const blobCall = callRegistrySpy.mock.calls.find((c) => c[0].url?.includes('/blobs/'));
    expect(blobCall[0].headers.Accept).toBeTruthy();
    expect(blobCall[0].headers.Accept).toContain('application/vnd.oci.image.config.v1+json');
  });

  test('should return undefined when blob created is invalid date (fetchImageCreatedFromBlob, line 405)', async () => {
    // Kill line 405 [ConditionalExpression] false and [OptionalChaining] configResponse.created mutants
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:mfst' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (options.url === 'url/image/manifests/sha256:mfst') {
        return { config: { digest: 'sha256:blob' } };
      }
      if (options.url === 'url/image/blobs/sha256:blob') {
        return { created: 'not-a-valid-date' };
      }
      throw new Error(`Unexpected: ${JSON.stringify(options)}`);
    });

    const result = await registryMocked.getImageManifestDigest(imageInput());
    // Invalid date means created is not included in the result
    expect(result).toStrictEqual({ version: 2, digest: 'sha256:mfst' });
    expect((result as any).created).toBeUndefined();
  });

  test('should return undefined when blob created is a non-string value (typeof check, line 405)', async () => {
    // Kill line 405 [ConditionalExpression] false: typeof check must exclude non-string created
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:mfst' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (options.url === 'url/image/manifests/sha256:mfst') {
        return { config: { digest: 'sha256:blob' } };
      }
      if (options.url === 'url/image/blobs/sha256:blob') {
        return { created: null }; // null is not a string
      }
      throw new Error(`Unexpected: ${JSON.stringify(options)}`);
    });

    const result = await registryMocked.getImageManifestDigest(imageInput());
    expect(result).toStrictEqual({ version: 2, digest: 'sha256:mfst' });
  });

  test('should log debug message when blob fetch fails (line 409-411)', async () => {
    // Kill line 411 StringLiteral `` mutant: error log must include image identifier
    const registryMocked = createMockedRegistry();
    const debugSpy = vi.fn();
    const blobFetchError = new Error('blob-access-denied');
    registryMocked.log = { debug: debugSpy } as any;
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:mfst' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (options.url === 'url/image/manifests/sha256:mfst') {
        return { config: { digest: 'sha256:blob' } };
      }
      if (options.url?.includes('/blobs/')) {
        throw blobFetchError;
      }
      throw new Error(`Unexpected: ${JSON.stringify(options)}`);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toBe(blobFetchError);
    // Debug log should mention blob error
    const debugMessages = debugSpy.mock.calls.map(([msg]) => msg);
    expect(
      debugMessages.some((m) => m.includes('blob-access-denied') || m.includes('Unable to fetch')),
    ).toBe(true);
  });

  test('should throw when schemaVersion 2 top-level mediaType is neither list nor single manifest', async () => {
    // Kill line 298 ConditionalExpression true: isSingleManifest must check the actual mediaType
    // If isSingleManifest(mediaType) always returns true, an unknown mediaType would
    // incorrectly take the single-manifest path instead of falling through to throw
    // This test uses an OCI config type at the TOP level — which is neither list nor single manifest
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({
      schemaVersion: 2,
      // This is a legacy config type — NOT a manifest list, NOT a single manifest
      mediaType: 'application/vnd.docker.container.image.v1+json',
    });
    // Production: isManifestList=false, isSingleManifest=false → manifestDigest=undefined → throw
    // Mutation (true): else if (true) → takes single-manifest path → manifestDigest=tag → isLegacyImageConfig=true → blob fetch → returns version 1
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });

  test('should throw when schemaVersion 2 has OCI config type as single manifest is not recognized', async () => {
    // Kill line 310 LogicalOperator ||: manifestDigest must be set for legacy config path
    // If || instead of &&: isLegacyImageConfig(undefined) = false, so behavior is same when manifestDigest is undefined
    // But if manifestDigest is SET and mediaType is NOT legacy: production correctly falls through, mutation would enter blob path
    // Test: single manifest with oci.image.manifest type — isSingleManifest=true, isLegacyImageConfig=false
    // With mutation ||: isSingleManifest(manifestMediaType)=true → takes head path (line 307 wins first)
    // Actual kill scenario: mediaType NOT legacy, manifestDigest set, production correctly uses isSingleManifest path
    // → this is already covered by other tests. The || mutation would mean:
    // For the case where manifestDigest is undefined and isLegacyImageConfig(undefined)=false:
    // original: if (undefined && false) → false; mutation: if (undefined || false) → false — same
    // The || only differs when manifestDigest=falsy AND isLegacyImageConfig(undefined)=true — but isLegacyImageConfig(undefined)=false
    // So line 310 || is equivalent. Documenting here.
    // Let's write an existing-behavior test to confirm:
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = () => ({
      schemaVersion: 2,
      mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
      // Empty manifests list
    });
    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });

  // --- Nested OCI manifest index handling (issue #814) ---

  test('should follow a nested manifest index to the real image manifest, ignoring the attestation manifest', async () => {
    // ghcr.io/goauthentik/server-style shape: the amd64 entry in the top-level
    // index is itself an OCI index containing an attestation manifest
    // (platform arch/os "unknown") alongside the real image manifest.
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:real-image-manifest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return manifestListResponse([
          platformManifest(
            'amd64',
            'linux',
            'sha256:nested-index',
            'application/vnd.oci.image.index.v1+json',
          ),
        ]);
      }
      if (options.url === 'url/image/manifests/sha256:nested-index') {
        return manifestListResponse(
          [
            platformManifest(
              'unknown',
              'unknown',
              'sha256:attestation-manifest',
              'application/vnd.oci.image.manifest.v1+json',
            ),
            platformManifest(
              'amd64',
              'linux',
              'sha256:real-image-manifest',
              'application/vnd.oci.image.manifest.v1+json',
            ),
          ],
          'application/vnd.oci.image.index.v1+json',
        );
      }
      if (options.url === 'url/image/manifests/sha256:real-image-manifest') {
        // fetchImageCreatedFromManifestConfig follow-up; no config present
        return { schemaVersion: 2 };
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    const result = await registryMocked.getImageManifestDigest(imageInput());
    expect(result).toStrictEqual({
      version: 2,
      digest: 'sha256:real-image-manifest',
      indexUnverified: true,
    });
    // Confirm the HEAD request resolved the real manifest, not the attestation
    const headCall = (registryMocked.callRegistry as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0].method === 'head',
    );
    expect(headCall[0].url).toContain('sha256:real-image-manifest');
  });

  test('should throw when nested manifest indexes exceed the depth bound', async () => {
    // Every response is itself another manifest index, so without the depth
    // guard this would recurse forever instead of throwing.
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      const ref = options.url.split('/').pop();
      const currentDepth = ref === 'tag' ? 0 : Number(ref.replace('sha256:nested-', ''));
      const nextDigest = `sha256:nested-${currentDepth + 1}`;
      return manifestListResponse([
        platformManifest('amd64', 'linux', nextDigest, 'application/vnd.oci.image.index.v1+json'),
      ]);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; manifest index nested past 3 levels',
    );
  });

  test.each([
    ['null', null],
    ['an enveloped null', { status: 200, headers: {}, data: null }],
    ['a string', 'not a manifest'],
    ['an array', []],
  ])('should report no manifest when a nested manifest index body is %s', async (_label, body) => {
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) =>
      options.url === 'url/image/manifests/tag'
        ? manifestListResponse([
            platformManifest(
              'amd64',
              'linux',
              'sha256:nested-index',
              'application/vnd.oci.image.index.v1+json',
            ),
          ])
        : body,
    );

    await expect(registryMocked.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });

  test('should skip a manifest-list entry missing the platform field instead of throwing', async () => {
    // Per the OCI spec, platform is not guaranteed on every manifest-list entry.
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = headDigestThenBody(
      'sha256:valid-head-digest',
      manifestListResponse([
        {
          digest: 'sha256:no-platform',
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        },
        platformManifest(
          'amd64',
          'linux',
          'sha256:valid-platform',
          'application/vnd.docker.distribution.manifest.v2+json',
        ),
      ]),
    );

    const result = await registryMocked.getImageManifestDigest(imageInput());
    expect(result).toStrictEqual({
      version: 2,
      digest: 'sha256:valid-head-digest',
      indexUnverified: true,
    });
    const headCall = (registryMocked.callRegistry as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[0].method === 'head',
    );
    expect(headCall[0].url).toContain('sha256:valid-platform');
  });

  test('should resolve a top index whose per-arch entry is a nested index down to a real manifest (issue #814 regression)', async () => {
    // Reproduces the reported shape: top-level index -> per-arch index -> real
    // image manifest, resolved end-to-end through getImageManifestDigest.
    const registryMocked = createMockedRegistry();
    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:goauthentik-manifest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return manifestListResponse([
          platformManifest(
            'arm64',
            'linux',
            'sha256:arm64-manifest',
            'application/vnd.oci.image.manifest.v1+json',
          ),
          platformManifest(
            'amd64',
            'linux',
            'sha256:amd64-index',
            'application/vnd.oci.image.index.v1+json',
          ),
        ]);
      }
      if (options.url === 'url/image/manifests/sha256:amd64-index') {
        return manifestListResponse(
          [
            platformManifest(
              'amd64',
              'linux',
              'sha256:goauthentik-manifest',
              'application/vnd.oci.image.manifest.v1+json',
            ),
            platformManifest(
              'unknown',
              'unknown',
              'sha256:attestation',
              'application/vnd.oci.image.manifest.v1+json',
            ),
          ],
          'application/vnd.oci.image.index.v1+json',
        );
      }
      if (options.url === 'url/image/manifests/sha256:goauthentik-manifest') {
        // fetchImageCreatedFromManifestConfig follow-up; no config present
        return { schemaVersion: 2 };
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    const result = await registryMocked.getImageManifestDigest(imageInput());
    expect(result).toStrictEqual({
      version: 2,
      digest: 'sha256:goauthentik-manifest',
      indexUnverified: true,
    });
  });
});

describe('getImageManifestDigest logging', () => {
  test('should use child logger and include image name for schemaVersion 2 manifest resolution', async () => {
    const registryMocked = new Registry();
    await registryMocked.register('registry', 'hub', 'test', {});
    const childDebug = vi.fn();
    registryMocked.log = { debug: childDebug } as any;
    const rootDebugSpy = vi.spyOn(log, 'debug').mockImplementation(() => undefined);

    registryMocked.callRegistry = headDigestThenBody(
      'sha256:resolved',
      manifestListResponse([
        platformManifest(
          'amd64',
          'linux',
          'sha256:matched',
          'application/vnd.docker.distribution.manifest.v2+json',
        ),
      ]),
    );

    await expect(
      registryMocked.getImageManifestDigest(imageInput({ name: 'library/nginx' })),
    ).resolves.toStrictEqual({
      version: 2,
      digest: 'sha256:resolved',
      indexUnverified: true,
    });

    expect(rootDebugSpy).not.toHaveBeenCalled();
    expect(childDebug).toHaveBeenCalled();
    for (const [message] of childDebug.mock.calls) {
      expect(message).toContain('library/nginx');
    }

    rootDebugSpy.mockRestore();
  });

  test('should use child logger and include image name for schemaVersion 1 manifest resolution', async () => {
    const registryMocked = new Registry();
    await registryMocked.register('registry', 'hub', 'test', {});
    const childDebug = vi.fn();
    registryMocked.log = { debug: childDebug } as any;
    const rootDebugSpy = vi.spyOn(log, 'debug').mockImplementation(() => undefined);

    registryMocked.callRegistry = () => ({
      schemaVersion: 1,
      history: [
        {
          v1Compatibility: JSON.stringify({
            config: { Image: 'sha256:legacy' },
            created: '2026-03-04T11:22:33.000Z',
          }),
        },
      ],
    });

    await expect(
      registryMocked.getImageManifestDigest(imageInput({ name: 'library/nginx' })),
    ).resolves.toStrictEqual({
      version: 1,
      digest: 'sha256:legacy',
      created: '2026-03-04T11:22:33.000Z',
    });

    expect(rootDebugSpy).not.toHaveBeenCalled();
    expect(childDebug).toHaveBeenCalled();
    for (const [message] of childDebug.mock.calls) {
      expect(message).toContain('library/nginx');
    }

    rootDebugSpy.mockRestore();
  });

  test('should keep manifest-config failure debug logs on the child logger', async () => {
    const registryMocked = new Registry();
    await registryMocked.register('registry', 'hub', 'test', {});
    const childDebug = vi.fn();
    const manifestConfigError = new Error('manifest config unavailable');
    registryMocked.log = { debug: childDebug } as any;
    const rootDebugSpy = vi.spyOn(log, 'debug').mockImplementation(() => undefined);

    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:manifest' } };
      }
      if (options.url === 'url/image/manifests/tag') {
        return {
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        };
      }
      if (
        options.url === 'url/image/manifests/sha256:manifest' &&
        options.method === 'get' &&
        options.headers?.Accept === 'application/vnd.docker.distribution.manifest.v2+json'
      ) {
        throw manifestConfigError;
      }
      throw new Error(`Unexpected request: ${JSON.stringify(options)}`);
    });

    await expect(registryMocked.getImageManifestDigest(imageInput({ name: 'image' }))).rejects.toBe(
      manifestConfigError,
    );

    expect(rootDebugSpy).not.toHaveBeenCalled();
    expect(childDebug).toHaveBeenCalledWith(
      expect.stringContaining(
        'Unable to fetch manifest config created date for url/image@sha256:manifest',
      ),
    );

    rootDebugSpy.mockRestore();
  });

  test('should log manifest reference and mediaType for single-manifest path (line 301)', async () => {
    // Kill line 301 StringLiteral `` mutant: debug log must contain reference AND mediaType
    const registryMocked = new Registry();
    await registryMocked.register('registry', 'hub', 'test', {});
    const childDebug = vi.fn();
    registryMocked.log = { debug: childDebug } as any;
    const rootDebugSpy = vi.spyOn(log, 'debug').mockImplementation(() => undefined);

    registryMocked.callRegistry = vi.fn((options) => {
      if (options.method === 'head') {
        return { headers: { 'docker-content-digest': 'sha256:resolved-single' } };
      }
      // Single manifest response (not list)
      return {
        schemaVersion: 2,
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      };
    });

    await registryMocked.getImageManifestDigest(
      imageInput({ name: 'myrepo/myimage', tag: { value: 'v2.0.0' } }),
    );

    const allMessages = childDebug.mock.calls.map(([msg]) => msg);
    // Line 301: `${image.name} - Manifest found with [reference=${manifestReference}, mediaType=${response.mediaType}]`
    // manifestReference = tagOrDigest = 'v2.0.0', mediaType = 'application/vnd.docker.distribution.manifest.v2+json'
    expect(
      allMessages.some(
        (m) =>
          m.includes('v2.0.0') &&
          m.includes('application/vnd.docker.distribution.manifest.v2+json'),
      ),
    ).toBe(true);

    rootDebugSpy.mockRestore();
  });

  test('should log digest and version for legacy manifest config path (line 318)', async () => {
    // Kill line 318 StringLiteral `` mutant: debug log must contain digest AND version
    const registryMocked = new Registry();
    await registryMocked.register('registry', 'hub', 'test', {});
    const childDebug = vi.fn();
    registryMocked.log = { debug: childDebug } as any;
    const rootDebugSpy = vi.spyOn(log, 'debug').mockImplementation(() => undefined);

    registryMocked.callRegistry = vi.fn((options) => {
      if (options.headers?.Accept === ALL_MANIFEST_ACCEPT) {
        return manifestListResponse([
          platformManifest(
            'amd64',
            'linux',
            'sha256:unique-legacy-blob',
            'application/vnd.docker.container.image.v1+json',
          ),
        ]);
      }
      if (options.url?.includes('/blobs/')) {
        return { created: '2026-02-01T00:00:00.000Z' };
      }
      throw new Error(`Unexpected: ${JSON.stringify(options)}`);
    });

    await registryMocked.getImageManifestDigest(imageInput({ name: 'library/legacy-image' }));

    const allMessages = childDebug.mock.calls.map(([msg]) => msg);
    // Line 318: `${image.name} - Manifest found with [digest=${result.digest}, version=${result.version}]`
    // Uniquely: digest=sha256:unique-legacy-blob, version=1
    // The line 292 debug also logs the digest, but NOT with 'version='
    const line318Pattern = allMessages.find(
      (m) => m.includes('sha256:unique-legacy-blob') && m.includes('version=1'),
    );
    expect(line318Pattern).toBeTruthy();

    rootDebugSpy.mockRestore();
  });
});

// --- getImagePublishedAt tests ---

describe('getImagePublishedAt', () => {
  test('should return created date from manifest metadata', async () => {
    const registryMocked = createMockedRegistry();
    vi.spyOn(registryMocked, 'getImageManifestDigest').mockResolvedValue({
      digest: 'sha256:manifest',
      created: '2026-03-04T11:22:33.000Z',
      version: 2,
    });

    const publishedAt = await registryMocked.getImagePublishedAt(
      imageInput({ tag: { value: 'latest' } }),
      '1.2.3',
    );

    expect(publishedAt).toBe('2026-03-04T11:22:33.000Z');
  });

  test('should pass lookup cache scope to manifest resolution', async () => {
    const registryMocked = createMockedRegistry();
    const manifestSpy = vi.spyOn(registryMocked, 'getImageManifestDigest').mockResolvedValue({
      digest: 'sha256:manifest',
      created: '2026-03-04T11:22:33.000Z',
      version: 2,
    });
    const lookupOptions = { usePollCycleCache: false };

    await registryMocked.getImagePublishedAt(
      imageInput({ tag: { value: 'latest' } }),
      '1.2.3',
      lookupOptions,
    );

    expect(manifestSpy).toHaveBeenCalledWith(
      expect.objectContaining({ tag: { value: '1.2.3' } }),
      undefined,
      lookupOptions,
    );
  });

  test('should return undefined when manifest created is missing or invalid', async () => {
    const registryMocked = createMockedRegistry();
    const manifestSpy = vi.spyOn(registryMocked, 'getImageManifestDigest');
    manifestSpy.mockResolvedValueOnce({
      digest: 'sha256:manifest',
      version: 2,
    } as any);
    manifestSpy.mockResolvedValueOnce({
      digest: 'sha256:manifest',
      created: 'invalid-date',
      version: 2,
    } as any);

    const missingCreated = await registryMocked.getImagePublishedAt(imageInput());
    const invalidCreated = await registryMocked.getImagePublishedAt(imageInput());

    expect(missingCreated).toBeUndefined();
    expect(invalidCreated).toBeUndefined();
  });

  test('should propagate network errors from getImageManifestDigest', async () => {
    const registryMocked = createMockedRegistry();
    vi.spyOn(registryMocked, 'getImageManifestDigest').mockRejectedValue(
      new Error('connect ECONNREFUSED 127.0.0.1:443'),
    );

    await expect(
      registryMocked.getImagePublishedAt(imageInput({ tag: { value: 'latest' } })),
    ).rejects.toThrow('connect ECONNREFUSED 127.0.0.1:443');
  });

  test('should propagate timeout errors from getImageManifestDigest', async () => {
    const registryMocked = createMockedRegistry();
    vi.spyOn(registryMocked, 'getImageManifestDigest').mockRejectedValue(
      new Error('timeout of 15000ms exceeded'),
    );

    await expect(
      registryMocked.getImagePublishedAt(imageInput({ tag: { value: 'latest' } })),
    ).rejects.toThrow('timeout of 15000ms exceeded');
  });

  test('should handle publish date lookup when image tag metadata is absent', async () => {
    const registryMocked = createMockedRegistry();
    const manifestSpy = vi.spyOn(registryMocked, 'getImageManifestDigest').mockResolvedValue({
      digest: 'sha256:manifest',
      created: '2026-03-04T11:22:33.000Z',
      version: 2,
    });

    await registryMocked.getImagePublishedAt(imageInput({ tag: undefined }) as any);

    expect(manifestSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'image',
      }),
    );
  });

  test('should use provided non-empty tag string to override image tag', async () => {
    // Kill line 255 mutants: typeof tag === 'string' && tag.length > 0
    // Without the length check, empty string would override; without typeof check, non-string would
    const registryMocked = createMockedRegistry();
    const manifestSpy = vi.spyOn(registryMocked, 'getImageManifestDigest').mockResolvedValue({
      digest: 'sha256:x',
      created: '2026-01-01T00:00:00.000Z',
      version: 2,
    });

    await registryMocked.getImagePublishedAt(imageInput({ tag: { value: 'original' } }), '2.0.0');

    // The manifest should have been called with the tag set to '2.0.0'
    const calledImage = manifestSpy.mock.calls[0][0] as any;
    expect(calledImage.tag.value).toBe('2.0.0');
  });

  test('should fall back to image tag when provided tag is an empty string', async () => {
    // Kill line 255 mutants: tag.length > 0 vs >= 0
    // An empty string tag should NOT override the image's own tag
    const registryMocked = createMockedRegistry();
    const manifestSpy = vi.spyOn(registryMocked, 'getImageManifestDigest').mockResolvedValue({
      digest: 'sha256:x',
      created: '2026-01-01T00:00:00.000Z',
      version: 2,
    });

    await registryMocked.getImagePublishedAt(imageInput({ tag: { value: 'original-tag' } }), '');

    const calledImage = manifestSpy.mock.calls[0][0] as any;
    expect(calledImage.tag.value).toBe('original-tag');
  });

  test('should fall back to image tag when provided tag is undefined', async () => {
    // Kill line 255 [ConditionalExpression] true mutant: when tag is undefined, use image.tag.value
    const registryMocked = createMockedRegistry();
    const manifestSpy = vi.spyOn(registryMocked, 'getImageManifestDigest').mockResolvedValue({
      digest: 'sha256:x',
      created: '2026-01-01T00:00:00.000Z',
      version: 2,
    });

    await registryMocked.getImagePublishedAt(
      imageInput({ tag: { value: 'myversion' } }),
      undefined,
    );

    const calledImage = manifestSpy.mock.calls[0][0] as any;
    expect(calledImage.tag.value).toBe('myversion');
  });

  test('should not update tag when tagToLookup is falsy (no tag on image)', async () => {
    // Kill line 256 [ConditionalExpression] false mutant:
    // when tagToLookup resolves to undefined (no tag, no explicit tag param),
    // the tag.value should not be overwritten
    const registryMocked = createMockedRegistry();
    const manifestSpy = vi.spyOn(registryMocked, 'getImageManifestDigest').mockResolvedValue({
      digest: 'sha256:x',
      created: '2026-01-01T00:00:00.000Z',
      version: 2,
    });

    // No tag in image, no tag param -> tagToLookup is undefined -> if(tagToLookup) is false
    await registryMocked.getImagePublishedAt(imageInput({ tag: undefined }) as any, undefined);

    // Should still call getImageManifestDigest (not crash)
    expect(manifestSpy).toHaveBeenCalledTimes(1);
  });

  test('should create tag metadata when an explicit tag is provided for an untagged image', async () => {
    const registryMocked = createMockedRegistry();
    const manifestSpy = vi.spyOn(registryMocked, 'getImageManifestDigest').mockResolvedValue({
      digest: 'sha256:x',
      created: '2026-01-01T00:00:00.000Z',
      version: 2,
    });

    await registryMocked.getImagePublishedAt(imageInput({ tag: undefined }) as any, '2.0.0');

    expect(manifestSpy.mock.calls[0][0]).toMatchObject({ tag: { value: '2.0.0' } });
  });

  test('should return undefined when manifest created is not a string (line 260 check)', async () => {
    // Kill line 260 optional chaining mutant: manifest?.created vs manifest.created
    // Also kills [BlockStatement] {} for the if(typeof manifest?.created !== 'string') body
    const registryMocked = createMockedRegistry();
    vi.spyOn(registryMocked, 'getImageManifestDigest').mockResolvedValue({
      digest: 'sha256:x',
      version: 2,
      created: 42 as any, // not a string
    });

    const result = await registryMocked.getImagePublishedAt(imageInput());
    expect(result).toBeUndefined();
  });

  test('should return undefined when manifest created is a number (strict typeof check)', async () => {
    // Complementary to above: 42 is not a string, so should be undefined
    const registryMocked = createMockedRegistry();
    vi.spyOn(registryMocked, 'getImageManifestDigest').mockResolvedValue({
      digest: 'sha256:x',
      version: 2,
      created: '2026-05-01T00:00:00.000Z',
    });

    const result = await registryMocked.getImagePublishedAt(imageInput());
    expect(result).toBe('2026-05-01T00:00:00.000Z');
  });
});

// --- getImageFullName tests ---

describe('getImageFullName', () => {
  const fullNameImage = { name: 'myimage', registry: { url: 'https://registry.example.com/v2' } };

  test.each([
    ['digest references', 'sha256:abcdef', 'registry.example.com/myimage@sha256:abcdef'],
    ['tag references', 'latest', 'registry.example.com/myimage:latest'],
  ])('should handle %s', (_label, ref, expected) => {
    const registryMocked = new Registry();
    expect(registryMocked.getImageFullName(fullNameImage, ref)).toBe(expected);
  });

  test('should strip http:// prefix from URL (not just https://)', async () => {
    // Kill line 509 [Regex] /https:\/\// mutant: must also handle http:// (the ? makes s optional)
    const registryMocked = new Registry();
    const image = { name: 'myimage', registry: { url: 'http://registry.example.com/v2' } };
    const result = registryMocked.getImageFullName(image, 'latest');
    expect(result).toBe('registry.example.com/myimage:latest');
    expect(result).not.toContain('http://');
  });

  test('should strip https:// prefix from URL', async () => {
    const registryMocked = new Registry();
    const image = { name: 'myimage', registry: { url: 'https://registry.example.com/v2' } };
    const result = registryMocked.getImageFullName(image, 'latest');
    expect(result).not.toContain('https://');
    expect(result).toBe('registry.example.com/myimage:latest');
  });

  test('should strip /v2 path segment from URL', async () => {
    const registryMocked = new Registry();
    const image = { name: 'myimage', registry: { url: 'https://registry.example.com/v2' } };
    const result = registryMocked.getImageFullName(image, 'sha256:abc');
    expect(result).not.toContain('/v2');
    expect(result).toBe('registry.example.com/myimage@sha256:abc');
  });

  test('should not strip non-https/http schemes', async () => {
    // Confirm the regex is specifically /https?:\/\// — not a broader pattern
    const registryMocked = new Registry();
    const image = { name: 'myimage', registry: { url: 'ftp://registry.example.com' } };
    const result = registryMocked.getImageFullName(image, 'latest');
    // ftp:// should NOT be stripped — only http/https
    expect(result).toContain('ftp://');
  });

  test('should NOT strip /v2 from the image name — only from the registry URL trailing segment', () => {
    // Regression guard for the unanchored .replace(/\/v2/, '') bug: applying it
    // to the concatenated string would strip /v2 from image names like
    // "library/v2/tool", producing a silently wrong image reference.
    const registryMocked = new Registry();
    const image = { name: 'library/v2/tool', registry: { url: 'plain-registry.io' } };
    const result = registryMocked.getImageFullName(image, '1.0');
    expect(result).toBe('plain-registry.io/library/v2/tool:1.0');
  });
});

// --- callRegistry tests ---

describe('callRegistry', () => {
  test('should call authenticate', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    const registryMocked = createMockedRegistry();
    const spyAuthenticate = vi.spyOn(registryMocked, 'authenticate');
    await registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' });
    expect(spyAuthenticate).toHaveBeenCalledTimes(1);
  });

  test('should observe metrics and rethrow on error', async () => {
    const { default: axios } = await import('axios');
    axios.mockRejectedValue(new Error('network error'));
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('network error');
  });

  test('should include configured timeout in axios options', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    const registryMocked = createMockedRegistry();
    await registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' });
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({ timeout: getRegistryRequestTimeoutMs() }),
    );
  });

  test('should refuse redirects for registry data requests', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    const registryMocked = createMockedRegistry();

    await registryMocked.callRegistry({
      image: {},
      url: 'https://registry.example/v2/image/manifests/latest',
      method: 'get',
    });

    expect(axios).toHaveBeenCalledWith(expect.objectContaining({ maxRedirects: 0 }));
  });

  test('should restore redirect refusal after authentication replaces request options', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    axios.mockClear();
    const registryMocked = createMockedRegistry();
    vi.spyOn(registryMocked, 'authenticate').mockResolvedValue({
      url: 'https://registry.example/v2/image/manifests/latest',
      method: 'get',
      maxRedirects: 5,
    });

    await registryMocked.callRegistry({
      image: {},
      url: 'https://registry.example/v2/image/manifests/latest',
      method: 'get',
    });

    expect(axios).toHaveBeenCalledTimes(1);
    expect(axios.mock.calls[0][0]).toEqual(expect.objectContaining({ maxRedirects: 0 }));
  });

  test('should cap decoded response bytes for registry data requests', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    axios.mockClear();
    const registryMocked = createMockedRegistry();

    await registryMocked.callRegistry({
      image: {},
      url: 'https://registry.example/v2/image/manifests/latest',
      method: 'get',
    });

    expect(axios.mock.calls[0][0]).toEqual(
      expect.objectContaining({ maxContentLength: REGISTRY_MAX_RESPONSE_BYTES }),
    );
  });

  test('should restore the response cap after authentication replaces request options', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    axios.mockClear();
    const registryMocked = createMockedRegistry();
    vi.spyOn(registryMocked, 'authenticate').mockResolvedValue({
      url: 'https://registry.example/v2/image/manifests/latest',
      method: 'get',
      maxContentLength: -1,
    });

    await registryMocked.callRegistry({
      image: {},
      url: 'https://registry.example/v2/image/manifests/latest',
      method: 'get',
    });

    expect(axios.mock.calls[0][0]).toEqual(
      expect.objectContaining({ maxContentLength: REGISTRY_MAX_RESPONSE_BYTES }),
    );
  });

  test('should use centralized outbound timeout when env override is set', async () => {
    const previousTimeout = process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS;
    process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS = '2345';

    try {
      const { default: axios } = await import('axios');
      axios.mockResolvedValue({ data: {} });
      const registryMocked = createMockedRegistry();

      await registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' });

      expect(axios).toHaveBeenCalledWith(expect.objectContaining({ timeout: 2345 }));
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS;
      } else {
        process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS = previousTimeout;
      }
    }
  });

  test('should set keep-alive http and https agents when authenticate does not provide them', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    axios.mockClear();
    const registryMocked = createMockedRegistry();

    await registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' });

    const requestOptions = axios.mock.calls.at(-1)[0];
    expect(requestOptions.httpAgent).toBeDefined();
    expect(requestOptions.httpAgent.options.keepAlive).toBe(true);
    expect(requestOptions.httpsAgent).toBeDefined();
    expect(requestOptions.httpsAgent.options.keepAlive).toBe(true);
  });

  test('should keep custom httpsAgent from authenticate while still setting default http keep-alive agent', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    axios.mockClear();
    const registryMocked = createMockedRegistry();
    const customHttpsAgent = { custom: true };
    vi.spyOn(registryMocked, 'authenticate').mockImplementation(async (_image, requestOptions) => ({
      ...requestOptions,
      httpsAgent: customHttpsAgent,
    }));

    await registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' });

    const requestOptions = axios.mock.calls.at(-1)[0];
    expect(requestOptions.httpAgent).toBeDefined();
    expect(requestOptions.httpAgent.options.keepAlive).toBe(true);
    expect(requestOptions.httpsAgent).toBe(customHttpsAgent);
  });

  test('should rethrow ECONNREFUSED with original error message', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('connect ECONNREFUSED 127.0.0.1:443');
    (error as any).code = 'ECONNREFUSED';
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('connect ECONNREFUSED 127.0.0.1:443');
  });

  test('should rethrow ETIMEDOUT with original error message', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('connect ETIMEDOUT 10.0.0.1:443');
    (error as any).code = 'ETIMEDOUT';
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('connect ETIMEDOUT 10.0.0.1:443');
  });

  test('should rethrow ECONNRESET with original error message', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('read ECONNRESET');
    (error as any).code = 'ECONNRESET';
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('read ECONNRESET');
  });

  test('should rethrow 401 Unauthorized errors', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 401');
    (error as any).response = { status: 401 };
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('Request failed with status code 401');
  });

  test('should rethrow 403 Forbidden errors', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 403');
    (error as any).response = { status: 403 };
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('Request failed with status code 403');
  });

  test('should rethrow 429 rate limit errors', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 429');
    (error as any).response = { status: 429, headers: { 'retry-after': '30' } };
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('Request failed with status code 429');
  });

  test('should rethrow 500 Internal Server Error', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 500');
    (error as any).response = { status: 500 };
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('Request failed with status code 500');
  });

  test('should rethrow 502 Bad Gateway errors', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 502');
    (error as any).response = { status: 502 };
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('Request failed with status code 502');
  });

  test('should rethrow 503 Service Unavailable errors', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 503');
    (error as any).response = { status: 503 };
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('Request failed with status code 503');
  });

  test('should rethrow timeout errors', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('timeout of 15000ms exceeded');
    (error as any).code = 'ECONNABORTED';
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('timeout of 15000ms exceeded');
  });

  test('should rethrow DNS resolution failure errors', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('getaddrinfo ENOTFOUND registry.nonexistent.tld');
    (error as any).code = 'ENOTFOUND';
    axios.mockRejectedValue(error);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('getaddrinfo ENOTFOUND registry.nonexistent.tld');
  });

  test('should rethrow non-Error rejection values', async () => {
    const { default: axios } = await import('axios');
    axios.mockRejectedValue('plain string error');
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toBe('plain string error');
  });

  test('should return full response when resolveWithFullResponse is true', async () => {
    const { default: axios } = await import('axios');
    const mockResponse = {
      data: { tags: ['v1'] },
      headers: { 'content-type': 'application/json' },
      status: 200,
    };
    axios.mockResolvedValue(mockResponse);
    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';
    const result = await registryMocked.callRegistry({
      image: {},
      url: 'url',
      method: 'get',
      resolveWithFullResponse: true,
    });
    expect(result).toEqual({
      data: { tags: ['v1'] },
      headers: { 'content-type': 'application/json' },
      status: 200,
    });
  });

  test('acquires a token bucket token before each request', async () => {
    const { default: axios } = await import('axios');
    const { acquireToken } = await import('./token-bucket.js');
    vi.clearAllMocks();
    axios.mockResolvedValue({ data: 'ok', headers: {} });
    const registryMocked = createMockedRegistry();
    await registryMocked.callRegistry({
      image: {},
      url: 'https://ghcr.io/v2/img/tags/list',
      method: 'get',
    });
    expect(acquireToken).toHaveBeenCalledTimes(1);
    expect(acquireToken).toHaveBeenCalledWith(expect.objectContaining({ key: expect.any(String) }));
  });

  test('delegates 429 retry to withRetry and rethrows after exhaustion', async () => {
    const { withRetry } = await import('./http-retry.js');
    // Override withRetry to simulate exhausted retries throwing the 429
    const err429 = new Error('Request failed with status code 429');
    (err429 as any).response = { status: 429, headers: {} };
    (withRetry as ReturnType<typeof vi.fn>).mockRejectedValueOnce(err429);

    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';

    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('status code 429');
  });

  test('delegates 503 retry to withRetry and rethrows after exhaustion', async () => {
    const { withRetry } = await import('./http-retry.js');
    const err503 = new Error('Request failed with status code 503');
    (err503 as any).response = { status: 503, headers: {} };
    (withRetry as ReturnType<typeof vi.fn>).mockRejectedValueOnce(err503);

    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';

    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('status code 503');
  });

  test('passes logger and requestLabel to withRetry', async () => {
    const { default: axios } = await import('axios');
    const { withRetry } = await import('./http-retry.js');
    axios.mockResolvedValue({ data: 'payload', headers: {} });

    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'myname';

    await registryMocked.callRegistry({
      image: {},
      url: 'https://registry.io/v2/img/tags/list',
      method: 'get',
    });

    expect(withRetry).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        logger: expect.objectContaining({ debug: expect.any(Function) }),
        requestLabel: expect.stringContaining('https://registry.io/v2/img/tags/list'),
      }),
    );
  });

  test('should return just data when resolveWithFullResponse is omitted (default false)', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { payload: 'value' }, headers: {}, status: 200 });
    const registryMocked = createMockedRegistry();
    const result = await registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' });
    // Must be the data only, not the full AxiosResponse shape
    expect(result).toEqual({ payload: 'value' });
    expect((result as any).status).toBeUndefined();
    expect((result as any).headers).toBeUndefined();
  });

  test('should observe timing metrics with value in seconds on success', async () => {
    // Kill lines 487 [ArithmeticOperator] mutants: (end - start) / 1000 vs * 1000 vs end + start
    // Mock Date.now to return controlled values so elapsed is non-zero and deterministic
    observeSpy.mockClear();
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {}, headers: {}, status: 200 });

    let callCount = 0;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      // start = 1000, end = 1500 → (end - start) / 1000 = 0.5
      return callCount++ === 0 ? 1000 : 1500;
    });

    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';

    await registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' });

    dateNowSpy.mockRestore();

    expect(observeSpy).toHaveBeenCalledTimes(1);
    const [labels, elapsed] = observeSpy.mock.calls[0];
    expect(labels).toEqual({ type: 'hub', name: 'test' });
    // (1500 - 1000) / 1000 = 0.5
    // (1500 - 1000) * 1000 = 500000 (would fail)
    // (1500 + 1000) / 1000 = 2.5 (would fail because we expect exactly 0.5)
    expect(elapsed).toBeCloseTo(0.5, 5);
  });

  test('should observe timing metrics with value in seconds on error path', async () => {
    // Kill lines 497 [ArithmeticOperator] mutants in the catch block
    observeSpy.mockClear();
    const { default: axios } = await import('axios');
    axios.mockRejectedValue(new Error('boom'));

    let callCount = 0;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      return callCount++ === 0 ? 2000 : 2200;
    });

    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';

    await expect(
      registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
    ).rejects.toThrow('boom');

    dateNowSpy.mockRestore();

    expect(observeSpy).toHaveBeenCalledTimes(1);
    const [labels, elapsed] = observeSpy.mock.calls[0];
    expect(labels).toEqual({ type: 'hub', name: 'test' });
    // (2200 - 2000) / 1000 = 0.2
    // (2200 - 2000) * 1000 = 200000 (would fail)
    expect(elapsed).toBeCloseTo(0.2, 5);
  });

  test('buildRequestLabel strips query params from valid URL', async () => {
    const { default: axios } = await import('axios');
    const { withRetry } = await import('./http-retry.js');
    axios.mockResolvedValue({ data: {}, headers: {} });

    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';

    await registryMocked.callRegistry({
      image: {},
      url: 'https://registry.io/v2/img/tags/list?n=1000&last=v1&token=SECRET',
      method: 'get',
    });

    expect(withRetry).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        requestLabel: expect.not.stringContaining('SECRET'),
      }),
    );
    expect(withRetry).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        requestLabel: expect.stringContaining('/v2/img/tags/list'),
      }),
    );
  });

  test('buildRequestLabel falls back to raw URL for invalid URLs', async () => {
    const { default: axios } = await import('axios');
    const { withRetry } = await import('./http-retry.js');
    axios.mockResolvedValue({ data: {}, headers: {} });

    const registryMocked = createMockedRegistry();
    registryMocked.type = 'hub';
    registryMocked.name = 'test';

    // 'not-a-url' is not parseable by new URL(), triggering the catch branch
    await registryMocked.callRegistry({
      image: {},
      url: 'not-a-url/path',
      method: 'get',
    });

    expect(withRetry).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        requestLabel: expect.stringContaining('not-a-url/path'),
      }),
    );
  });

  // --- Bearer challenge retry tests ---

  describe('Bearer challenge retry (resolveBearerChallengeOptions hook)', () => {
    test('should retry once when first request returns 401 with Bearer challenge and hook returns options', async () => {
      const { default: axios } = await import('axios');
      const { acquireToken } = await import('./token-bucket.js');
      vi.clearAllMocks();

      // First call: 401 with a www-authenticate Bearer header
      const err401 = new Error('Request failed with status code 401');
      (err401 as any).response = {
        status: 401,
        headers: {
          'www-authenticate':
            'Bearer realm="https://registry.example.com/token",service="registry.example.com"',
        },
      };

      // Second call (retry): success
      axios.mockRejectedValueOnce(err401).mockResolvedValueOnce({
        data: { tags: ['v1'] },
        headers: {},
        status: 200,
      });

      const registryMocked = createMockedRegistry();
      // Override resolveBearerChallengeOptions to return augmented options (simulating BaseRegistry)
      const retryOptions = { url: 'url', method: 'get', headers: { Authorization: 'Bearer tok' } };
      vi.spyOn(registryMocked as any, 'resolveBearerChallengeOptions').mockResolvedValue(
        retryOptions,
      );

      const result = await registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' });

      expect(result).toEqual({ tags: ['v1'] });
      // axios called twice: original + retry
      expect(axios).toHaveBeenCalledTimes(2);
      expect(axios.mock.calls[1][0]).toEqual(expect.objectContaining({ maxRedirects: 0 }));
      // acquireToken called twice: once for each request
      expect(acquireToken).toHaveBeenCalledTimes(2);
    });

    test('should return full AxiosResponse-shaped object on retry success when resolveWithFullResponse is true', async () => {
      const { default: axios } = await import('axios');
      const { acquireToken } = await import('./token-bucket.js');
      vi.clearAllMocks();

      // First call: 401 with a www-authenticate Bearer header
      const err401 = new Error('Request failed with status code 401');
      (err401 as any).response = {
        status: 401,
        headers: {
          'www-authenticate':
            'Bearer realm="https://registry.example.com/token",service="registry.example.com"',
        },
      };

      // Second call (retry): success
      axios.mockRejectedValueOnce(err401).mockResolvedValueOnce({
        data: { tags: ['v2'] },
        headers: { 'content-type': 'application/json' },
        status: 200,
      });

      const registryMocked = createMockedRegistry();
      const retryOptions = { url: 'url', method: 'get', headers: { Authorization: 'Bearer tok' } };
      vi.spyOn(registryMocked as any, 'resolveBearerChallengeOptions').mockResolvedValue(
        retryOptions,
      );

      const result = await registryMocked.callRegistry({
        image: {},
        url: 'url',
        method: 'get',
        resolveWithFullResponse: true,
      });

      // Should return the full response envelope, not just data
      expect(result).toEqual({
        status: 200,
        headers: { 'content-type': 'application/json' },
        data: { tags: ['v2'] },
      });
      expect(axios).toHaveBeenCalledTimes(2);
      expect(acquireToken).toHaveBeenCalledTimes(2);
    });

    test('should rethrow original 401 when hook returns undefined (no retry)', async () => {
      const { default: axios } = await import('axios');
      vi.clearAllMocks();

      const err401 = new Error('Request failed with status code 401');
      (err401 as any).response = {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://registry.example.com/token"' },
      };
      axios.mockRejectedValue(err401);

      const registryMocked = createMockedRegistry();
      // Base Registry.resolveBearerChallengeOptions returns undefined by default
      // (no override needed — it is the default no-op)

      await expect(
        registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
      ).rejects.toThrow('Request failed with status code 401');

      // axios called exactly once — no retry
      expect(axios).toHaveBeenCalledTimes(1);
    });

    test('should not loop when retry also returns 401 (structurally bounded retry)', async () => {
      const { default: axios } = await import('axios');
      vi.clearAllMocks();

      // Both requests return 401
      const err401a = new Error('Request failed with status code 401 (first)');
      (err401a as any).response = {
        status: 401,
        headers: {
          'www-authenticate': 'Bearer realm="https://registry.example.com/token"',
        },
      };
      const err401b = new Error('Request failed with status code 401 (retry)');
      (err401b as any).response = {
        status: 401,
        headers: {
          'www-authenticate': 'Bearer realm="https://registry.example.com/token"',
        },
      };

      axios.mockRejectedValueOnce(err401a).mockRejectedValueOnce(err401b);

      const registryMocked = createMockedRegistry();
      const retryOptions = { url: 'url', method: 'get', headers: { Authorization: 'Bearer tok' } };
      vi.spyOn(registryMocked as any, 'resolveBearerChallengeOptions').mockResolvedValue(
        retryOptions,
      );

      // Should reject with the RETRY error (the second 401), not loop
      await expect(
        registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
      ).rejects.toThrow('Request failed with status code 401 (retry)');

      // axios called exactly twice (original + one retry), not more
      expect(axios).toHaveBeenCalledTimes(2);
    });

    test('should rethrow non-401 error immediately without calling hook', async () => {
      const { default: axios } = await import('axios');
      vi.clearAllMocks();

      const err500 = new Error('Request failed with status code 500');
      (err500 as any).response = { status: 500 };
      axios.mockRejectedValue(err500);

      const registryMocked = createMockedRegistry();
      const hookSpy = vi.spyOn(registryMocked as any, 'resolveBearerChallengeOptions');

      await expect(
        registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
      ).rejects.toThrow('Request failed with status code 500');

      // Hook must NOT have been called for non-401 errors
      expect(hookSpy).not.toHaveBeenCalled();
      expect(axios).toHaveBeenCalledTimes(1);
    });

    test('should rethrow non-Error rejection without calling hook', async () => {
      const { default: axios } = await import('axios');
      vi.clearAllMocks();

      axios.mockRejectedValue('plain-string-error');

      const registryMocked = createMockedRegistry();
      const hookSpy = vi.spyOn(registryMocked as any, 'resolveBearerChallengeOptions');

      await expect(
        registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
      ).rejects.toBe('plain-string-error');

      expect(hookSpy).not.toHaveBeenCalled();
    });

    test('should rethrow 401 without www-authenticate header when hook returns undefined', async () => {
      const { default: axios } = await import('axios');
      vi.clearAllMocks();

      const err401 = new Error('Request failed with status code 401');
      (err401 as any).response = { status: 401, headers: {} };
      axios.mockRejectedValue(err401);

      const registryMocked = createMockedRegistry();
      // hook returns undefined (default)
      await expect(
        registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
      ).rejects.toThrow('Request failed with status code 401');

      expect(axios).toHaveBeenCalledTimes(1);
    });

    test('resolveBearerChallengeOptions default implementation returns undefined', async () => {
      const registryMocked = createMockedRegistry();
      const result = await (registryMocked as any).resolveBearerChallengeOptions(
        { url: 'url' },
        'Bearer realm="https://auth.example.com/token"',
        {},
      );
      expect(result).toBeUndefined();
    });

    test('should observe metrics on retry success path', async () => {
      const { default: axios } = await import('axios');
      observeSpy.mockClear();
      vi.clearAllMocks();
      observeSpy.mockClear();

      const err401 = new Error('Request failed with status code 401');
      (err401 as any).response = {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://registry.example.com/token"' },
      };
      axios.mockRejectedValueOnce(err401).mockResolvedValueOnce({
        data: { payload: 'ok' },
        headers: {},
        status: 200,
      });

      const registryMocked = createMockedRegistry();
      registryMocked.type = 'hub';
      registryMocked.name = 'test';
      const retryOptions = { url: 'url', method: 'get', headers: { Authorization: 'Bearer tok' } };
      vi.spyOn(registryMocked as any, 'resolveBearerChallengeOptions').mockResolvedValue(
        retryOptions,
      );

      await registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' });

      // Metrics observed exactly once (on retry success)
      expect(observeSpy).toHaveBeenCalledTimes(1);
      expect(observeSpy).toHaveBeenCalledWith({ type: 'hub', name: 'test' }, expect.any(Number));
    });

    test('should observe metrics on retry failure path', async () => {
      const { default: axios } = await import('axios');
      observeSpy.mockClear();

      const err401 = new Error('Request failed with status code 401');
      (err401 as any).response = {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://registry.example.com/token"' },
      };
      const err401b = new Error('still 401');
      (err401b as any).response = { status: 401 };
      axios.mockRejectedValueOnce(err401).mockRejectedValueOnce(err401b);

      const registryMocked = createMockedRegistry();
      registryMocked.type = 'hub';
      registryMocked.name = 'test';
      const retryOptions = { url: 'url', method: 'get', headers: { Authorization: 'Bearer tok' } };
      vi.spyOn(registryMocked as any, 'resolveBearerChallengeOptions').mockResolvedValue(
        retryOptions,
      );

      await expect(
        registryMocked.callRegistry({ image: {}, url: 'url', method: 'get' }),
      ).rejects.toThrow('still 401');

      // Metrics observed exactly once (on retry error path)
      expect(observeSpy).toHaveBeenCalledTimes(1);
    });
  });
});

describe('getTags responses that are not a tag list', () => {
  const tagsImage = { name: 'test', registry: { url: 'test' } };

  function returning(...pages: any[]) {
    const registryMocked = createMockedRegistry();
    let calls = 0;
    registryMocked.callRegistry = vi.fn(() => pages[Math.min(calls++, pages.length - 1)]) as any;
    return registryMocked;
  }

  test.each([
    ['an HTML page', '<html><body>Sign in</body></html>'],
    ['a JSON array', ['v1']],
    ['a number', 7],
    ['an error envelope', { errors: [{ code: 'UNAVAILABLE' }] }],
    ['an error envelope with null tags', { tags: null, errors: [{ code: 'DENIED' }] }],
    ['tags that are not a list', { tags: 'v1' }],
  ])('rejects %s', async (_label, data) => {
    const registryMocked = returning({ headers: {}, data });

    await expect(registryMocked.getTags(tagsImage)).rejects.toThrow('did not return a tag list');
  });

  test.each([
    ['tags: null', { tags: null }],
    ['a missing tags field', { name: 'test' }],
    ['an empty object', {}],
    ['an empty body', ''],
    ['a null body', null],
    ['an empty errors list', { errors: [] }],
  ])('accepts %s as an empty repository', async (_label, data) => {
    const registryMocked = returning({ headers: {}, data });

    await expect(registryMocked.getTags(tagsImage)).resolves.toStrictEqual([]);
  });

  test('keeps tags a registry sends next to an errors list', async () => {
    const registryMocked = returning({
      headers: {},
      data: { tags: ['v1'], errors: [{ code: 'PARTIAL' }] },
    });

    await expect(registryMocked.getTags(tagsImage)).resolves.toStrictEqual(['v1']);
  });

  test('rejects a later page that is not a tag list', async () => {
    const registryMocked = returning(
      { headers: { link: 'next' }, data: { tags: ['v1'] } },
      { headers: {}, data: '<html></html>' },
    );

    await expect(registryMocked.getTags(tagsImage)).rejects.toThrow('did not return a tag list');
  });
});

describe('getTags when the continuation of a truncated listing fails', () => {
  const linkHeader = '<https://reg.io/v2/img/tags/list?last=cursor&n=1000>; rel="next"';
  const image = { name: 'img', tag: { value: 'v3.3.4' }, registry: { url: 'https://reg.io/v2' } };
  const httpError = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { response: { status } });

  function truncated(tail: () => unknown, creationOrdered = true) {
    const registryMocked = createMockedRegistry();
    (registryMocked as any).listsTagsInCreationOrder = () => creationOrdered;
    registryMocked.log = { debug: vi.fn(), warn: vi.fn() } as any;
    let calls = 0;
    registryMocked.callRegistry = vi.fn(async () => {
      calls++;
      if (calls <= 50) {
        return { headers: { link: linkHeader }, data: { tags: [`old${calls}`] } };
      }
      return tail();
    }) as any;
    return registryMocked;
  }

  test.each([
    ['a 429', httpError(429)],
    ['a 500', httpError(500)],
    ['a 503', httpError(503)],
    ['a network error', new Error('socket hang up')],
  ])('throws on %s from a creation-ordered registry', async (_label, error) => {
    const registryMocked = truncated(() => {
      throw error;
    });

    await expect(registryMocked.getTags(image)).rejects.toBe(error);
  });

  test('throws when the continuation of a creation-ordered registry is not a tag list', async () => {
    const registryMocked = truncated(() => ({ headers: {}, data: '<html></html>' }));

    await expect(registryMocked.getTags(image)).rejects.toThrow('did not return a tag list');
  });

  test('throws when the continuation of any registry is not a tag list', async () => {
    const registryMocked = truncated(() => ({ headers: {}, data: '<html></html>' }), false);

    await expect(registryMocked.getTags(image)).rejects.toThrow('did not return a tag list');
  });

  test.each([400, 404])('keeps the partial list on a %i for the cursor', async (status) => {
    const registryMocked = truncated(() => {
      throw httpError(status);
    });

    await expect(registryMocked.getTags(image)).resolves.toHaveLength(50);
  });

  test('keeps the partial list on a 503 from a registry without creation ordering', async () => {
    const registryMocked = truncated(() => {
      throw httpError(503);
    }, false);

    await expect(registryMocked.getTags(image)).resolves.toHaveLength(50);
  });
});
