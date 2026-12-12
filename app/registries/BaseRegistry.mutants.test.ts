import axios from 'axios';
import BaseRegistry from './BaseRegistry.js';
import Registry from './Registry.js';

// Pins behavior of the shared BaseRegistry that mutation testing showed was unasserted.
// Equivalent mutants (no observable effect) are listed in the commit message, not tested.

vi.mock('axios', () => ({
  default: vi.fn(),
}));
vi.mock('./http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => requestFn()),
}));
vi.mock('./token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

class TestBaseRegistry extends BaseRegistry {}

class UndefinedNormalizeRegistry extends BaseRegistry {
  override normalizeImage(): any {
    return undefined;
  }
}

class CustomExtractorRegistry extends BaseRegistry {
  protected override getBearerChallengeAuthOptions() {
    return {
      credentials: undefined,
      tokenExtractor: (response: { data?: Record<string, unknown> }) => response.data?.jwt,
      tokenFailureMessage: 'custom token failure',
    };
  }
}

const AUTH_URL = 'https://auth.example.com/token';
const REQUEST_URL = 'https://auth.example.com/v2/library/nginx/manifests/latest';

let registry: any;

function createRegistry(Ctor: new () => BaseRegistry = TestBaseRegistry) {
  const r: any = new Ctor();
  r.configuration = {};
  return r;
}

function image(overrides = {}): any {
  return {
    name: 'library/nginx',
    architecture: 'amd64',
    os: 'linux',
    tag: { value: '1.0' },
    registry: { url: 'https://registry.example.com/v2' },
    ...overrides,
  };
}

function bearerCacheSize(r: any): number {
  return r.bearerTokenCache.size;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  registry = createRegistry();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('bearer token cache lifetime', () => {
  const tokenResponse = (expiresIn?: number) => ({
    data: { token: 'abc', ...(expiresIn === undefined ? {} : { expires_in: expiresIn }) },
  });

  test('keeps a token until its expires_in elapses, then asks again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-22T00:00:00Z'));
    vi.mocked(axios).mockResolvedValue(tokenResponse(60) as any);
    const authenticate = () =>
      registry.authenticateBearerFromAuthUrl({ headers: {}, url: REQUEST_URL }, AUTH_URL);

    await authenticate();
    vi.advanceTimersByTime(30_000);
    await authenticate();
    expect(axios).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(31_000);
    await authenticate();
    expect(axios).toHaveBeenCalledTimes(2);
  });

  test('does not keep a token that expires immediately', async () => {
    vi.mocked(axios).mockResolvedValue(tokenResponse(0) as any);

    await registry.authenticateBearerFromAuthUrl({ headers: {}, url: REQUEST_URL }, AUTH_URL);

    expect(bearerCacheSize(registry)).toBe(0);
  });

  test('accepts a token endpoint response with no body when the extractor does not need one', async () => {
    vi.mocked(axios).mockResolvedValue({ status: 200, headers: {}, data: undefined } as any);

    const result = await registry.authenticateBearerFromAuthUrl(
      { headers: {}, url: REQUEST_URL },
      AUTH_URL,
      undefined,
      () => 'extracted',
    );

    expect(result.headers.Authorization).toBe('Bearer extracted');
    expect(bearerCacheSize(registry)).toBe(1);
  });
});

describe('token endpoint host trust', () => {
  const rejects = (promise: Promise<unknown>, host: string) =>
    expect(promise).rejects.toThrow(`token endpoint host ${host} is not trusted`);

  test('trims whitespace around a configured registry url', async () => {
    registry.configuration = { url: '  registry.example.com  ' };

    expect(() =>
      registry.validateAuthUrlHost('https://registry.example.com/token', {}),
    ).not.toThrow();
  });

  test('keeps hosts apart for plain-http registries instead of collapsing them to the scheme', async () => {
    const requestOptions = { url: 'http://registry.example.com/v2/library/nginx' };

    await rejects(
      Promise.resolve().then(() =>
        registry.validateAuthUrlHost('http://evil.example.net/token', requestOptions),
      ),
      'evil.example.net',
    );
    expect(() =>
      registry.validateAuthUrlHost('http://registry.example.com/token', requestOptions),
    ).not.toThrow();
  });

  test('compares a configured host without an explicit default port', () => {
    registry.configuration = { url: 'registry.example.com:443' };

    expect(() =>
      registry.validateAuthUrlHost('https://registry.example.com/token', {}),
    ).not.toThrow();
  });

  test('only treats a leading scheme as part of the configured host', () => {
    registry.configuration = { url: 'registry.example.com:5000/v2?mirror=https://other.example' };

    expect(() =>
      registry.validateAuthUrlHost('https://registry.example.com:5000/token', {}),
    ).not.toThrow();
  });

  test('validates against the configured registry when the request has no options', () => {
    registry.configuration = { url: 'https://auth.example.com/v2' };

    expect(() => registry.validateAuthUrlHost(AUTH_URL, undefined)).not.toThrow();
  });

  test('fails closed with the unavailable-host message when nothing names the registry', () => {
    registry.configuration = undefined;

    expect(() => registry.validateAuthUrlHost(AUTH_URL, {})).toThrow(
      'cannot be validated because registry host is unavailable',
    );
  });

  describe('malformed host fallback', () => {
    test.each([
      ['HTTP://Bad Host/path', 'bad host'],
      ['https://Bad Host/path', 'bad host'],
      ['Bad Host/path', 'bad host'],
      ['  Bad Host  ', 'bad host'],
      ['Bad Host?u=http://q/z', 'bad host?u=http:'],
    ])('normalizes %j to %j', (value, expected) => {
      expect(registry.getRegistryAuthHost(value)).toBe(expected);
    });
  });
});

describe('getRegistryHostname', () => {
  test.each([
    ['Registry.Example.com:5000/v2', 'registry.example.com'],
    ['registry.example.com:5000?u=https://x', 'registry.example.com'],
    ['HTTP://Bad Host/x', 'bad host'],
    ['Bad Host?u=http://q/z', 'bad host?u=http:'],
  ])('normalizes %j to %j', (value, expected) => {
    expect(registry.getRegistryHostname(value)).toBe(expected);
  });
});

describe('matchRegistryHost input handling', () => {
  test.each([
    ['no image', undefined],
    ['an image without a registry', {}],
    ['a registry without a url', { registry: {} }],
  ])('does not match %s', (_label, input) => {
    expect(registry.matchRegistryHost(input, 'ghcr.io')).toBe(false);
  });
});

describe('credential rejection statuses', () => {
  const failWith = (status: number) =>
    vi.mocked(axios).mockRejectedValue(new Error(`Request failed with status code ${status}`));
  const authenticate = (statuses: readonly number[]) =>
    registry.authenticateBearerFromAuthUrlWithPublicFallback(
      { headers: {}, url: REQUEST_URL },
      AUTH_URL,
      'x'.repeat(12),
      { rejectedCredentialStatuses: statuses },
    );

  test.each([
    [[500], 500],
    [[500, 502], 502],
    [[401, 500], 500],
    [[502, 500], 502],
  ])('treats %j as rejections, reporting HTTP %i', async (statuses, status) => {
    failWith(status);

    await expect(authenticate(statuses)).rejects.toThrow(`(HTTP ${status})`);
  });

  test.each([
    [[500], 401],
    [[500, 502], 500 + 1],
    [[401, 500], 403],
  ])('leaves a status outside %j alone (%i)', async (statuses, status) => {
    failWith(status);

    await expect(authenticate(statuses)).rejects.toThrow(
      `token request failed (Request failed with status code ${status})`,
    );
  });

  test('keeps 401 and 403 as the defaults', async () => {
    failWith(403);

    await expect(
      registry.authenticateBearerFromAuthUrlWithPublicFallback(
        { headers: {}, url: REQUEST_URL },
        AUTH_URL,
        'x'.repeat(12),
      ),
    ).rejects.toThrow('(HTTP 403)');
  });
});

describe('bearer challenge token exchange', () => {
  const challengeFor = (value: string) =>
    registry.resolveBearerChallengeOptions({ headers: {}, url: REQUEST_URL }, value, image());

  beforeEach(() => {
    vi.mocked(axios).mockResolvedValue({ data: { token: 'abc' } } as any);
  });

  test.each([
    ['only a realm', 'Bearer realm="https://auth.example.com/token"', AUTH_URL],
    [
      'a realm and a service',
      'Bearer realm="https://auth.example.com/token",service="registry.example.com"',
      `${AUTH_URL}?service=registry.example.com`,
    ],
    [
      'a realm and a scope',
      'Bearer realm="https://auth.example.com/token",scope="repository:library/nginx:pull"',
      `${AUTH_URL}?scope=repository%3Alibrary%2Fnginx%3Apull`,
    ],
  ])('requests the token endpoint from a challenge with %s', async (_label, header, expected) => {
    await challengeFor(header);

    expect(vi.mocked(axios).mock.calls[0][0].url).toBe(expected);
  });

  test('honours the provider token extractor and failure message', async () => {
    registry = createRegistry(CustomExtractorRegistry);
    vi.mocked(axios).mockResolvedValue({ data: { jwt: 'from-jwt' } } as any);

    const result = await registry.resolveBearerChallengeOptions(
      { headers: {}, url: REQUEST_URL },
      'Bearer realm="https://auth.example.com/token"',
      image(),
    );

    expect(result.headers.Authorization).toBe('Bearer from-jwt');
  });

  test('ignores a challenge header that is not a string', async () => {
    const result = await registry.resolveBearerChallengeOptions(
      { headers: {}, url: REQUEST_URL },
      ['Bearer realm="https://auth.example.com/token"'],
      image(),
    );

    expect(result).toBeUndefined();
    expect(axios).not.toHaveBeenCalled();
  });
});

describe('poll cycle generations', () => {
  test('numbers cycles upward, counting the ending of one as a generation', () => {
    expect(registry.startDigestCachePollCycle()).toBe(1);
    expect(registry.startDigestCachePollCycle()).toBe(2);
    registry.endDigestCachePollCycle();
    expect(registry.startDigestCachePollCycle()).toBe(4);
  });

  test('ends the cycle when called without a generation', async () => {
    const spy = vi.spyOn(Registry.prototype, 'getTags').mockResolvedValue(['1.0']);
    registry.startDigestCachePollCycle();

    registry.endDigestCachePollCycle();
    await registry.getTags(image());
    await registry.getTags(image());

    expect(spy).toHaveBeenCalledTimes(2);
  });

  test('ignores an end for an older generation', async () => {
    const spy = vi.spyOn(Registry.prototype, 'getTags').mockResolvedValue(['1.0']);
    const first = registry.startDigestCachePollCycle();
    registry.startDigestCachePollCycle();

    registry.endDigestCachePollCycle(first);
    await registry.getTags(image());
    await registry.getTags(image());

    expect(spy).toHaveBeenCalledTimes(1);
  });

  test('does not let a lookup from an ended cycle fill the next cycle', async () => {
    const first = deferred<string[]>();
    const spy = vi
      .spyOn(Registry.prototype, 'getTags')
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(['fresh']);
    registry.startDigestCachePollCycle();
    const stale = registry.getTags(image());

    registry.endDigestCachePollCycle();
    registry.startDigestCachePollCycle();
    first.resolve(['stale']);
    await stale;

    await expect(registry.getTags(image())).resolves.toEqual(['fresh']);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  test('does not let a manifest lookup from an ended cycle fill the next cycle', async () => {
    const first = deferred<any>();
    const spy = vi
      .spyOn(Registry.prototype, 'getImageManifestDigest')
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({ digest: 'sha256:fresh', version: 2 });
    registry.startDigestCachePollCycle();
    const stale = registry.getImageManifestDigest(image());

    registry.endDigestCachePollCycle();
    registry.startDigestCachePollCycle();
    first.resolve({ digest: 'sha256:stale', version: 2 });
    await stale;

    await expect(registry.getImageManifestDigest(image())).resolves.toMatchObject({
      digest: 'sha256:fresh',
    });
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('tag list in-flight bookkeeping', () => {
  test('retries after a failed lookup instead of replaying the failure', async () => {
    const spy = vi
      .spyOn(Registry.prototype, 'getTags')
      .mockRejectedValueOnce(new Error('registry down'))
      .mockResolvedValue(['1.0']);
    registry.startDigestCachePollCycle();

    await expect(registry.getTags(image())).rejects.toThrow('registry down');
    await expect(registry.getTags(image())).resolves.toEqual(['1.0']);

    expect(spy).toHaveBeenCalledTimes(2);
  });

  test('a finished lookup from an old cycle leaves the new cycle in-flight lookup alone', async () => {
    const oldLookup = deferred<string[]>();
    const newLookup = deferred<string[]>();
    const spy = vi
      .spyOn(Registry.prototype, 'getTags')
      .mockReturnValueOnce(oldLookup.promise)
      .mockReturnValueOnce(newLookup.promise)
      .mockResolvedValue(['unexpected third lookup']);
    registry.startDigestCachePollCycle();
    const oldCall = registry.getTags(image());
    registry.startDigestCachePollCycle();
    const newCall = registry.getTags(image());

    oldLookup.resolve(['old']);
    await oldCall;
    const joined = registry.getTags(image());
    newLookup.resolve(['new']);

    await expect(joined).resolves.toEqual(['new']);
    await newCall;
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('cache keys', () => {
  const manifest = { digest: 'sha256:abc', version: 2 };

  function manifestSpy() {
    return vi.spyOn(Registry.prototype, 'getImageManifestDigest').mockResolvedValue(manifest);
  }

  test.each([
    ['tag', image({ tag: { value: '2.0' } })],
    ['os', image({ os: 'windows' })],
    ['architecture', image({ architecture: 'arm64' })],
    ['variant', image({ variant: 'v8' })],
  ])('looks up images that differ by %s separately', async (_label, other) => {
    const spy = manifestSpy();
    registry.startDigestCachePollCycle();

    await registry.getImageManifestDigest(image());
    await registry.getImageManifestDigest(other);
    await registry.getImageManifestDigest(image());
    await registry.getImageManifestDigest(other);

    expect(spy).toHaveBeenCalledTimes(2);
  });

  test('keys by the requested digest, falling back to the tag when it is empty', async () => {
    const spy = manifestSpy();
    registry.startDigestCachePollCycle();

    await registry.getImageManifestDigest(image(), 'sha256:one');
    await registry.getImageManifestDigest(image(), 'sha256:two');
    await registry.getImageManifestDigest(image(), 'sha256:one');
    expect(spy).toHaveBeenCalledTimes(2);

    await registry.getImageManifestDigest(image(), '');
    await registry.getImageManifestDigest(image());
    expect(spy).toHaveBeenCalledTimes(3);
  });

  test('builds keys for images with no registry, name or tag', async () => {
    const spy = manifestSpy();
    registry.startDigestCachePollCycle();
    const bare = { architecture: 'amd64', os: 'linux' };

    await registry.getImageManifestDigest(bare);
    await registry.getImageManifestDigest(bare);

    expect(spy).toHaveBeenCalledTimes(1);
  });

  test('builds keys when the provider normalization yields nothing', async () => {
    registry = createRegistry(UndefinedNormalizeRegistry);
    const manifests = manifestSpy();
    const tags = vi.spyOn(Registry.prototype, 'getTags').mockResolvedValue(['1.0']);
    registry.startDigestCachePollCycle();

    await registry.getImageManifestDigest(image());
    await registry.getImageManifestDigest(image());
    await registry.getTags(image());
    await registry.getTags(image());

    expect(manifests).toHaveBeenCalledTimes(1);
    expect(tags).toHaveBeenCalledTimes(1);
  });

  test('shares a Docker Hub library image between its short and full names only', async () => {
    const spy = vi.spyOn(Registry.prototype, 'getTags').mockResolvedValue(['1.0']);
    registry.startDigestCachePollCycle();
    const hub = (name: string) =>
      image({ name, registry: { url: 'https://registry-1.docker.io/v2' } });
    const ghcr = (name: string) => image({ name, registry: { url: 'https://ghcr.io/v2' } });

    await registry.getTags(hub('nginx'));
    await registry.getTags(hub('library/nginx'));
    expect(spy).toHaveBeenCalledTimes(1);

    // Outside Docker Hub there is no implicit library/ namespace.
    await registry.getTags(ghcr('nginx'));
    await registry.getTags(ghcr('library/nginx'));
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

describe('memoizePublishedAt keys', () => {
  test.each([
    ['name', { name: 'other', registry: { url: 'https://a.example' } }, '1.0'],
    ['registry', { name: 'app', registry: { url: 'https://b.example' } }, '1.0'],
    ['tag', { name: 'app', registry: { url: 'https://a.example' } }, '2.0'],
  ])('looks up a different %s separately', async (_label, other, otherTag) => {
    const loader = vi.fn(async () => 'date');
    registry.startDigestCachePollCycle();
    const first = { name: 'app', registry: { url: 'https://a.example' } };

    await registry.memoizePublishedAt(first, '1.0', undefined, loader);
    await registry.memoizePublishedAt(other, otherTag, undefined, loader);
    await registry.memoizePublishedAt(first, '1.0', undefined, loader);

    expect(loader).toHaveBeenCalledTimes(2);
  });
});

describe('getImagePublishedAt', () => {
  test('does not invent a tag when neither the image nor the caller has one', async () => {
    const spy = vi
      .spyOn(registry, 'getImageManifestDigest')
      .mockResolvedValue({ created: '2026-01-02T00:00:00.000Z' });
    const noTag = image();
    delete noTag.tag;

    await registry.getImagePublishedAt(noTag);

    expect(spy.mock.calls[0][0].tag).toBeUndefined();
  });

  test('returns undefined when the manifest lookup resolves to nothing', async () => {
    vi.spyOn(registry, 'getImageManifestDigest').mockResolvedValue(undefined);

    await expect(registry.getImagePublishedAt(image())).resolves.toBeUndefined();
  });

  test('ignores a created value that is not a string', async () => {
    vi.spyOn(registry, 'getImageManifestDigest').mockResolvedValue({ created: 1_700_000_000_000 });

    await expect(registry.getImagePublishedAt(image())).resolves.toBeUndefined();
  });
});

describe('poll cycle end by generation', () => {
  test('ends the cycle when called with the current generation', async () => {
    const spy = vi.spyOn(Registry.prototype, 'getTags').mockResolvedValue(['1.0']);
    const generation = registry.startDigestCachePollCycle();

    registry.endDigestCachePollCycle(generation);
    await registry.getTags(image());
    await registry.getTags(image());

    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('tag list cache key for an image with no registry', () => {
  test('is built without a registry on the image', async () => {
    const spy = vi.spyOn(Registry.prototype, 'getTags').mockResolvedValue(['1.0']);
    registry.startDigestCachePollCycle();
    const bare = { name: 'nginx' };

    await registry.getTags(bare);
    await registry.getTags(bare);

    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('credential rejection of a non-Error failure', () => {
  test('rethrows it untouched even when its message reads like a rejected credential', async () => {
    const failure = { message: 'token request failed (Request failed with status code 401)' };
    vi.spyOn(registry, 'authenticateBearerFromAuthUrl').mockRejectedValue(failure);

    await expect(
      registry.authenticateBearerFromAuthUrlWithPublicFallback(
        { headers: {}, url: REQUEST_URL },
        AUTH_URL,
        'x'.repeat(12),
      ),
    ).rejects.toBe(failure);
  });
});

describe('bearer challenge fallbacks', () => {
  const challengeFor = (value: string) =>
    registry.resolveBearerChallengeOptions({ headers: {}, url: REQUEST_URL }, value, image());

  test('quietly skips a header that is not a Bearer challenge', async () => {
    const log = { debug: vi.fn(), warn: vi.fn() };
    registry.log = log;

    await expect(challengeFor('Basic realm="registry"')).resolves.toBeUndefined();

    expect(log.debug).not.toHaveBeenCalled();
    expect(axios).not.toHaveBeenCalled();
  });

  test('skips a malformed realm without asking for a token, and logs it', async () => {
    const log = { debug: vi.fn(), warn: vi.fn() };
    registry.log = log;

    await expect(challengeFor('Bearer realm="not a url"')).resolves.toBeUndefined();

    expect(axios).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledTimes(1);
    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining('realm URL is malformed ("not a url"), falling back'),
    );
  });
});

describe('matchRegistryHost with a registry url that is not a string', () => {
  test.each([
    ['undefined', undefined, 'undefined'],
    ['a number', 123, '0.0.0.123'],
  ])('does not match %s against the host it would stringify to', (_label, url, baseHost) => {
    expect(registry.matchRegistryHost({ registry: { url } }, baseHost)).toBe(false);
  });
});

describe('credential rejection status set', () => {
  test('does not treat a single listed status as the default pair', async () => {
    vi.mocked(axios).mockRejectedValue(new Error('Request failed with status code 403'));

    await expect(
      registry.authenticateBearerFromAuthUrlWithPublicFallback(
        { headers: {}, url: REQUEST_URL },
        AUTH_URL,
        'x'.repeat(12),
        { rejectedCredentialStatuses: [401] },
      ),
    ).rejects.toThrow('token request failed (Request failed with status code 403)');
  });
});
