import { createHash } from 'node:crypto';
import log from '../log/index.js';

// Pins Registry base behavior that mutation testing showed was unasserted.

const { dnsLookupMock } = vi.hoisted(() => ({ dnsLookupMock: vi.fn() }));

vi.mock('axios');
vi.mock('node:dns/promises', () => ({ lookup: dnsLookupMock }));
vi.mock('./http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => requestFn()),
}));
vi.mock('./token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

import Registry, { checkedRedirectLookup } from './Registry.js';

const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';

function createRegistry() {
  const r: any = new Registry();
  r.log = log;
  return r;
}

function imageInput(overrides = {}): any {
  return {
    name: 'image',
    architecture: 'amd64',
    os: 'linux',
    tag: { value: 'tag' },
    registry: { url: 'https://reg.io/v2' },
    ...overrides,
  };
}

describe('Content-Type header lookup for manifests without a mediaType', () => {
  const configAndLayers = {
    schemaVersion: 2,
    config: {
      digest: `sha256:${'c'.repeat(64)}`,
      mediaType: 'application/vnd.oci.image.config.v1+json',
    },
    layers: [],
  };

  function registryReturning(headers: unknown) {
    const r = createRegistry();
    r.callRegistry = vi.fn(async (options: any) => {
      if (options.method === 'head') {
        return { headers: {} };
      }
      if (options.url.endsWith('/manifests/tag')) {
        return { status: 200, data: configAndLayers, headers };
      }
      return {};
    });
    return r;
  }

  test('ignores a content-type property on a non-object headers value', async () => {
    const headers = Object.assign(() => undefined, { 'content-type': OCI_INDEX });
    const r = registryReturning(headers);

    // Read as headers it would say index (nothing to select); the body shape says manifest.
    await expect(r.getImageManifestDigest(imageInput())).resolves.toMatchObject({
      digest: 'tag',
      version: 2,
    });
  });

  test('does not read a header literally named "undefined" when no content-type is present', async () => {
    const r = registryReturning({ undefined: OCI_INDEX });

    await expect(r.getImageManifestDigest(imageInput())).resolves.toMatchObject({
      digest: 'tag',
      version: 2,
    });
  });
});

describe('config blob redirect scheme guard', () => {
  test('refuses a same-origin redirect on a registry whose scheme is not http or https', async () => {
    const r = createRegistry();
    r.callRegistry = vi.fn(async () => ({
      created: '2026-08-02T12:00:00.000Z',
    }));
    const redirectError = Object.assign(new Error('Request failed with status code 307'), {
      response: { status: 307, headers: { location: '/v2/image/blobs/sha256:other' } },
    });

    const result = await r.followConfigBlobRedirect(
      imageInput({ registry: { url: 'ftp://reg.io/v2' } }),
      'sha256:cfg',
      'ftp://reg.io/v2/image/blobs/sha256:cfg',
      redirectError,
    );

    expect(result).toBeUndefined();
    expect(r.callRegistry).not.toHaveBeenCalled();
  });
});

describe('cross-origin redirect target DNS pre-check', () => {
  beforeEach(() => {
    dnsLookupMock.mockReset();
  });

  test('refuses a target whose lookup fails and says it is not a reachable public destination', async () => {
    dnsLookupMock.mockRejectedValue(new Error('ENOTFOUND'));
    const r = createRegistry();
    const debug = vi.fn();
    r.log = { debug };
    r.callRegistry = vi.fn();
    const redirectError = Object.assign(new Error('Request failed with status code 307'), {
      response: { status: 307, headers: { location: 'https://cdn.example/blob' } },
    });

    const result = await r.followConfigBlobRedirect(
      imageInput(),
      'sha256:cfg',
      'https://reg.io/v2/image/blobs/sha256:cfg',
      redirectError,
    );

    expect(result).toBeUndefined();
    const messages = debug.mock.calls.map(([message]) => message).join('\n');
    expect(messages).toContain('internal, private, loopback or link-local destination');
    expect(messages).not.toContain('timed out');
  });
});

describe('manifest helpers', () => {
  test('returns a non-object body untouched even when the response names a manifest media type', async () => {
    const r = createRegistry();
    r.callRegistry = vi.fn(async () => ({
      status: 200,
      data: 'plain text',
      headers: { 'content-type': OCI_INDEX },
    }));

    await expect(
      r.fetchManifestBody(imageInput(), 'https://reg.io/v2/image/manifests/tag'),
    ).resolves.toBe('plain text');
  });

  test('ignores a non-string tag when resolving the published date', async () => {
    const r = createRegistry();
    r.getImageManifestDigest = vi.fn(async () => ({ created: '2026-08-02T12:00:00.000Z' }));

    await r.getImagePublishedAt(imageInput(), 123 as unknown as string);

    expect(r.getImageManifestDigest).toHaveBeenCalledWith(
      expect.objectContaining({ tag: { value: 'tag' } }),
    );
  });

  test('does not log a verification failure when the list holds no entry for the platform', async () => {
    const r = createRegistry();
    const debug = vi.fn();
    r.log = { debug };
    const bytes = Buffer.from(JSON.stringify({ manifests: [] }));
    const indexDigest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    r.callRegistry = vi.fn(async () => ({ data: bytes }));

    await expect(
      r.indexByDigestListsEntry(imageInput(), indexDigest, `sha256:${'a'.repeat(64)}`),
    ).resolves.toBe(false);
    expect(debug).not.toHaveBeenCalledWith(expect.stringContaining('Unable to verify'));
  });

  test('reads a missing header set as an unknown list digest without logging a failure', async () => {
    const r = createRegistry();
    const debug = vi.fn();
    r.log = { debug };
    r.callRegistry = vi.fn(async () => ({}));

    await expect(r.resolveManifestListDigest(imageInput(), 'tag')).resolves.toBeUndefined();
    expect(debug).not.toHaveBeenCalled();
  });

  test('never treats a missing platform digest as agreeing with the list', async () => {
    const r = createRegistry();
    const indexDigest = `sha256:${'a'.repeat(64)}`;
    r.resolveOuterListDigest = vi.fn(async () => indexDigest);

    // Even a chain that ends in a missing entry must not match a missing platform digest.
    await expect(
      r.resolveListBinding(imageInput(), 'tag', [undefined], undefined),
    ).resolves.toEqual({ indexDigest, platformBindingMismatch: true });
  });

  test('does not keep a cache slot for a skipped config blob fetch', () => {
    const r = createRegistry();

    expect(r.rememberConfigBlobMetadata('https://reg.io/v2/image/blobs/sha256:x', undefined)).toBe(
      undefined,
    );
    expect(r.configBlobMetadata.size).toBe(0);
  });
});

describe('checkedRedirectLookup failure callbacks', () => {
  function lookupOnce() {
    return new Promise<unknown[]>((resolve) => {
      (checkedRedirectLookup as any)('cdn.example', {}, (...args: unknown[]) => resolve(args));
    });
  }

  beforeEach(() => {
    dnsLookupMock.mockReset();
  });

  test('reports a blocked address with an empty address and family 0', async () => {
    dnsLookupMock.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);

    const [error, address, family] = await lookupOnce();

    expect((error as NodeJS.ErrnoException).code).toBe('ERR_BLOCKED_ADDRESS');
    expect(address).toBe('');
    expect(family).toBe(0);
  });

  test('passes a lookup failure on with an empty address and family 0', async () => {
    const failure = new Error('ENOTFOUND');
    dnsLookupMock.mockRejectedValue(failure);

    const [error, address, family] = await lookupOnce();

    expect(error).toBe(failure);
    expect(address).toBe('');
    expect(family).toBe(0);
  });
});
