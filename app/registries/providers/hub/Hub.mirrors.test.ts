import axios from 'axios';
import log from '../../../log/index.js';
import { resetRegistryMirrorHealth, runWithRegistryMirrors } from '../../registry-mirrors.js';
import Ghcr from '../ghcr/Ghcr.js';
import Quay from '../quay/Quay.js';
import Hub from './Hub.js';

vi.mock('axios', () => ({ default: vi.fn() }));
vi.mock('../../http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => requestFn()),
}));
vi.mock('../../token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

const axiosMock = axios as unknown as ReturnType<typeof vi.fn>;
const MIRROR = 'https://mirror.example.com';
const HUB_CREDENTIALS = Buffer.from('hub-user:hub-secret').toString('base64');
const MANIFEST_DIGEST = `sha256:${'c'.repeat(64)}`;
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';

function httpError(status: number) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, headers: {} },
  });
}

interface Responders {
  mirror: (options: { url: string; method: string }) => unknown;
}

/** Route the mocked axios by host: the mirror, Docker Hub's token service, then upstream Hub. */
function routeAxios({ mirror }: Responders) {
  axiosMock.mockImplementation(async (options: { url: string; method: string }) => {
    const { host } = new URL(options.url);
    if (host === 'mirror.example.com') {
      return mirror(options);
    }
    if (host === 'auth.docker.io') {
      return { status: 200, headers: {}, data: { token: 'hub-bearer' } };
    }
    if (host === 'registry-1.docker.io') {
      if (options.url.includes('/tags/list')) {
        return { status: 200, headers: {}, data: { name: 'library/nginx', tags: ['upstream'] } };
      }
      if (options.method === 'head') {
        return { status: 200, headers: { 'docker-content-digest': MANIFEST_DIGEST }, data: '' };
      }
      return {
        status: 200,
        headers: {},
        data: { schemaVersion: 2, mediaType: OCI_MANIFEST, config: { digest: 'sha256:cfg' } },
      };
    }
    throw httpError(404);
  });
}

function callsTo(host: string) {
  return axiosMock.mock.calls.filter((call) => new URL(call[0].url).host === host);
}

const mirrorServesEverything: Responders['mirror'] = (options) => {
  if (options.url.includes('/tags/list')) {
    return { status: 200, headers: {}, data: { name: 'library/nginx', tags: ['from-mirror'] } };
  }
  if (options.method === 'head') {
    return { status: 200, headers: { 'docker-content-digest': MANIFEST_DIGEST }, data: '' };
  }
  return {
    status: 200,
    headers: {},
    data: { schemaVersion: 2, mediaType: OCI_MANIFEST, config: { digest: 'sha256:cfg' } },
  };
};

describe('Docker Hub registry mirrors', () => {
  let hub: Hub;
  const image = {
    name: 'library/nginx',
    registry: { name: 'hub', url: 'https://registry-1.docker.io/v2' },
    tag: { value: 'latest', semver: false },
    architecture: 'amd64',
    os: 'linux',
  } as never;

  beforeEach(async () => {
    vi.clearAllMocks();
    axiosMock.mockReset();
    resetRegistryMirrorHealth();
    hub = new Hub();
    await hub.register('registry', 'hub', 'test', {});
    hub.getAuthCredentials = vi.fn().mockReturnValue(HUB_CREDENTIALS);
  });

  describe('lookups served by a mirror', () => {
    test('reads the tag list from the mirror and never contacts Docker Hub', async () => {
      routeAxios({ mirror: mirrorServesEverything });

      const tags = await runWithRegistryMirrors([MIRROR], () => hub.getTags(image));

      expect(tags).toEqual(['from-mirror']);
      expect(callsTo('mirror.example.com')[0][0].url).toBe(
        `${MIRROR}/v2/library/nginx/tags/list?n=1000`,
      );
      expect(callsTo('registry-1.docker.io')).toHaveLength(0);
      expect(callsTo('auth.docker.io')).toHaveLength(0);
    });

    test('reads the manifest and digest from the mirror, using its Docker-Content-Digest header', async () => {
      routeAxios({ mirror: mirrorServesEverything });

      const manifest = await runWithRegistryMirrors([MIRROR], () =>
        hub.getImageManifestDigest(image),
      );

      expect(manifest.digest).toBe(MANIFEST_DIGEST);
      expect(callsTo('mirror.example.com').some((call) => call[0].method === 'head')).toBe(true);
      // Only the optional config blob lookup (the created date) is not mirrored.
      for (const [options] of callsTo('registry-1.docker.io')) {
        expect(options.url).toContain('/blobs/');
      }
    });

    test('keeps the image identity untouched', async () => {
      routeAxios({ mirror: mirrorServesEverything });
      const before = structuredClone(image);

      await runWithRegistryMirrors([MIRROR], () => hub.getTags(image));

      expect(image).toEqual(before);
      expect(hub.getImageFullName(image, 'latest')).toBe('nginx:latest');
    });
  });

  describe('falling back upstream', () => {
    test.each([
      ['404', () => Promise.reject(httpError(404))],
      ['500', () => Promise.reject(httpError(500))],
      ['503', () => Promise.reject(httpError(503))],
      [
        'timeout',
        () => Promise.reject(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })),
      ],
      [
        'network error',
        () => Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })),
      ],
    ])('tags fall back to Docker Hub on a mirror %s', async (_label, fail) => {
      routeAxios({ mirror: fail });

      const tags = await runWithRegistryMirrors([MIRROR], () => hub.getTags(image));

      expect(tags).toEqual(['upstream']);
      expect(callsTo('mirror.example.com')).toHaveLength(1);
      expect(callsTo('registry-1.docker.io').length).toBeGreaterThan(0);
    });

    test('the digest falls back to Docker Hub when the mirror has no digest header', async () => {
      routeAxios({
        mirror: (options) =>
          options.method === 'head'
            ? { status: 200, headers: {}, data: '' }
            : mirrorServesEverything(options),
      });

      const manifest = await runWithRegistryMirrors([MIRROR], () =>
        hub.getImageManifestDigest(image),
      );

      expect(manifest.digest).toBe(MANIFEST_DIGEST);
      expect(callsTo('registry-1.docker.io').some((call) => call[0].method === 'head')).toBe(true);
    });

    test('a manifest requested by digest falls back when the mirror answers with another digest', async () => {
      routeAxios({
        mirror: () => ({
          status: 200,
          headers: { 'docker-content-digest': `sha256:${'d'.repeat(64)}` },
          data: { schemaVersion: 2, mediaType: OCI_MANIFEST, config: { digest: 'sha256:other' } },
        }),
      });

      const manifest = await runWithRegistryMirrors([MIRROR], () =>
        hub.callRegistry({
          image,
          url: `https://registry-1.docker.io/v2/library/nginx/manifests/${MANIFEST_DIGEST}`,
          headers: { Accept: OCI_MANIFEST },
        }),
      );

      expect(callsTo('mirror.example.com')).toHaveLength(1);
      expect(callsTo('registry-1.docker.io')).toHaveLength(1);
      expect(manifest).toMatchObject({ config: { digest: 'sha256:cfg' } });
    });

    test('tries the next mirror before going upstream', async () => {
      axiosMock.mockImplementation(async (options: { url: string }) => {
        const { host } = new URL(options.url);
        if (host === 'down.example.com') {
          throw httpError(503);
        }
        return { status: 200, headers: {}, data: { tags: ['second-mirror'] } };
      });

      const tags = await runWithRegistryMirrors(
        ['https://down.example.com', 'https://up.example.com'],
        () => hub.getTags(image),
      );

      expect(tags).toEqual(['second-mirror']);
      expect(callsTo('registry-1.docker.io')).toHaveLength(0);
    });

    test('a dead mirror is skipped after repeated failures', async () => {
      routeAxios({ mirror: () => Promise.reject(httpError(500)) });

      for (let i = 0; i < 5; i += 1) {
        await runWithRegistryMirrors([MIRROR], () => hub.getTags(image));
      }

      expect(callsTo('mirror.example.com')).toHaveLength(3);
    });
  });

  describe('no mirror involved', () => {
    test('does not change behavior without mirrors', async () => {
      routeAxios({ mirror: mirrorServesEverything });

      const tags = await hub.getTags(image);
      const inEmptyContext = await runWithRegistryMirrors([], () => hub.getTags(image));

      expect(tags).toEqual(['upstream']);
      expect(inEmptyContext).toEqual(['upstream']);
      expect(callsTo('mirror.example.com')).toHaveLength(0);
    });

    test('never routes a Docker Hub metadata request or blob through a mirror', async () => {
      routeAxios({ mirror: mirrorServesEverything });

      await runWithRegistryMirrors([MIRROR], () =>
        hub.callRegistry({
          image,
          url: 'https://registry-1.docker.io/v2/library/nginx/blobs/sha256:abc',
        }),
      );

      expect(callsTo('mirror.example.com')).toHaveLength(0);
    });

    test('never routes a custom lookup url through a mirror', async () => {
      axiosMock.mockResolvedValue({ status: 200, headers: {}, data: { tags: ['x'] } });
      hub.authenticate = vi.fn(async (_image, options) => options);
      const privateImage = {
        ...image,
        registry: { name: 'hub', url: 'https://registry.private.example/v2' },
      } as never;

      await runWithRegistryMirrors([MIRROR], () => hub.getTags(privateImage));

      expect(callsTo('mirror.example.com')).toHaveLength(0);
    });
  });

  describe('credentials', () => {
    test('never sends Docker Hub credentials or its bearer to a mirror host', async () => {
      routeAxios({ mirror: () => Promise.reject(httpError(404)) });

      await runWithRegistryMirrors([MIRROR], () => hub.getTags(image));
      await runWithRegistryMirrors([MIRROR], () => hub.getImageManifestDigest(image));

      const mirrorCalls = callsTo('mirror.example.com');
      expect(mirrorCalls.length).toBeGreaterThan(0);
      for (const [options] of mirrorCalls) {
        const serialized = JSON.stringify(options);
        expect(serialized).not.toContain(HUB_CREDENTIALS);
        expect(serialized).not.toContain('hub-bearer');
        expect(options.headers.Authorization).toBeUndefined();
        expect(options.auth).toBeUndefined();
      }
      // The same credentials do reach upstream Hub's own token service.
      expect(JSON.stringify(callsTo('auth.docker.io'))).toContain(HUB_CREDENTIALS);
    });

    test('uses an anonymous token from the mirror realm, not the Hub token', async () => {
      let mirrorAttempts = 0;
      axiosMock.mockImplementation(async (options: { url: string; headers: any }) => {
        const { host } = new URL(options.url);
        if (host === 'mirror.example.com') {
          mirrorAttempts += 1;
          if (!options.headers.Authorization) {
            throw Object.assign(new Error('unauthorized'), {
              response: {
                status: 401,
                headers: {
                  'www-authenticate':
                    'Bearer realm="https://auth.mirror.example.com/token",service="mirror"',
                },
              },
            });
          }
          return { status: 200, headers: {}, data: { tags: ['authed-mirror'] } };
        }
        if (host === 'auth.mirror.example.com') {
          return { status: 200, headers: {}, data: { token: 'mirror-anon' } };
        }
        throw httpError(500);
      });

      const tags = await runWithRegistryMirrors([MIRROR], () => hub.getTags(image));

      expect(tags).toEqual(['authed-mirror']);
      expect(mirrorAttempts).toBe(2);
      const withAuth = callsTo('mirror.example.com').find((call) => call[0].headers.Authorization);
      expect(withAuth?.[0].headers.Authorization).toBe('Bearer mirror-anon');
      expect(JSON.stringify(axiosMock.mock.calls)).not.toContain(HUB_CREDENTIALS);
    });
  });

  describe('a lookup that names no Accept type', () => {
    test('asks the mirror for JSON', async () => {
      routeAxios({ mirror: mirrorServesEverything });

      await runWithRegistryMirrors([MIRROR], () =>
        hub.callRegistry({
          image,
          url: 'https://registry-1.docker.io/v2/library/nginx/tags/list?n=1000',
          headers: {},
        }),
      );

      expect(callsTo('mirror.example.com')[0][0].headers.Accept).toBe('application/json');
      expect(callsTo('registry-1.docker.io')).toHaveLength(0);
    });
  });

  describe('other registries', () => {
    test('Quay lookups never use a mirror', async () => {
      axiosMock.mockResolvedValue({ status: 200, headers: {}, data: { tags: ['q'] } });
      const quay = new Quay();
      quay.configuration = { namespace: 'namespace', account: 'account', token: 'quay' } as never;
      quay.log = log;
      quay.authenticate = vi.fn(async (_image, options) => options);

      await runWithRegistryMirrors([MIRROR], () =>
        quay.callRegistry({
          image: { name: 'org/app', registry: { url: 'https://quay.io/v2' } } as never,
          url: 'https://quay.io/v2/org/app/tags/list?n=1000',
          resolveWithFullResponse: true,
        }),
      );

      expect(axiosMock).toHaveBeenCalled();
      expect(callsTo('mirror.example.com')).toHaveLength(0);
    });

    test('GHCR lookups never use a mirror', async () => {
      axiosMock.mockResolvedValue({ status: 200, headers: {}, data: { tags: ['g'] } });
      const ghcr = new Ghcr();
      ghcr.configuration = {} as never;
      ghcr.log = log;
      ghcr.authenticate = vi.fn(async (_image, options) => options);

      await runWithRegistryMirrors([MIRROR], () =>
        ghcr.callRegistry({
          image: { name: 'org/app', registry: { url: 'https://ghcr.io/v2' } } as never,
          url: 'https://ghcr.io/v2/org/app/tags/list?n=1000',
          resolveWithFullResponse: true,
        }),
      );

      expect(axiosMock).toHaveBeenCalled();
      expect(callsTo('mirror.example.com')).toHaveLength(0);
    });

    test('a non-Hub registry never mirrors even a Docker Hub looking url', async () => {
      axiosMock.mockResolvedValue({ status: 200, headers: {}, data: { tags: ['q'] } });
      const quay = new Quay();
      quay.configuration = { namespace: 'namespace', account: 'account', token: 'quay' } as never;
      quay.log = log;
      quay.authenticate = vi.fn(async (_image, options) => options);

      await runWithRegistryMirrors([MIRROR], () =>
        quay.callRegistry({
          image: {
            name: 'library/nginx',
            registry: { url: 'https://registry-1.docker.io/v2' },
          } as never,
          url: 'https://registry-1.docker.io/v2/library/nginx/tags/list?n=1000',
          resolveWithFullResponse: true,
        }),
      );

      expect(callsTo('mirror.example.com')).toHaveLength(0);
    });
  });
});
