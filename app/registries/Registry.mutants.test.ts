import { createHash } from 'node:crypto';
import axios from 'axios';
import log from '../log/index.js';

// Pins behavior of the shared Registry base that mutation testing showed was unasserted.
// Equivalent mutants (no observable effect) are listed in the commit message, not tested.

const { observeSpy, summaryTagsRef, dnsLookupMock } = vi.hoisted(() => ({
  observeSpy: vi.fn(),
  summaryTagsRef: { current: undefined as unknown },
  dnsLookupMock: vi.fn(),
}));

vi.mock('axios');
vi.mock('node:dns/promises', () => ({ lookup: dnsLookupMock }));
vi.mock('../prometheus/registry', () => ({
  getSummaryTags: () => summaryTagsRef.current,
}));
vi.mock('./http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => requestFn()),
}));
vi.mock('./token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

import { withRetry } from './http-retry.js';
import Registry from './Registry.js';

const LIST = 'application/vnd.docker.distribution.manifest.list.v2+json';
const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';
const SINGLE = 'application/vnd.oci.image.manifest.v1+json';
const MAX_TAG_ITEMS = 250_000;
const DAY = 24 * 60 * 60 * 1000;

const sha = (char: string) => `sha256:${char.repeat(64)}`;
const platformAmd64 = { architecture: 'amd64', os: 'linux' };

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

function silentLog() {
  return { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() };
}

beforeEach(() => {
  vi.clearAllMocks();
  summaryTagsRef.current = { observe: observeSpy };
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * A registry whose callRegistry serves `routes` by URL suffix. HEAD requests answer with the
 * digest header named in `heads` (by URL suffix), or an empty header set.
 */
function routedRegistry(routes: Record<string, unknown>, heads: Record<string, string> = {}) {
  const r = createRegistry();
  const urls: string[] = [];
  r.callRegistry = vi.fn(async (options: any) => {
    urls.push(options.url);
    const route = Object.keys(routes).find((suffix) => options.url.endsWith(suffix));
    if (options.method === 'head') {
      const head = Object.keys(heads).find((suffix) => options.url.endsWith(suffix));
      return { headers: head ? { 'docker-content-digest': heads[head] } : {} };
    }
    if (route !== undefined) {
      const value = routes[route];
      if (typeof value === 'function') {
        return (value as () => unknown)();
      }
      return value;
    }
    return {};
  });
  return { r, urls };
}

describe('manifest media type inference from the Content-Type header', () => {
  const configAndLayers = {
    schemaVersion: 2,
    config: { digest: sha('c'), mediaType: 'application/vnd.oci.image.config.v1+json' },
    layers: [],
  };

  test('reads the content-type header even when an unrelated header comes first', async () => {
    const { r } = routedRegistry({
      '/manifests/tag': {
        status: 200,
        data: configAndLayers,
        headers: { 'x-first': 'a', 'Content-Type': OCI_INDEX },
      },
    });

    // The header says index (no manifests[]), so there is nothing to select; the body shape
    // alone would have said single manifest.
    await expect(r.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });

  test.each([`${OCI_INDEX} ; charset=utf-8`, `  ${OCI_INDEX.toUpperCase()}  `])(
    'normalizes the content-type media type %j',
    async (contentType) => {
      const { r } = routedRegistry({
        '/manifests/tag': {
          status: 200,
          data: configAndLayers,
          headers: { 'content-type': contentType },
        },
      });

      await expect(r.getImageManifestDigest(imageInput())).rejects.toThrow(
        'Unexpected error; no manifest found',
      );
    },
  );

  test('falls back to the body shape when the response has null headers', async () => {
    const { r } = routedRegistry(
      {
        '/manifests/tag': {
          status: 200,
          data: {
            schemaVersion: 2,
            manifests: [{ digest: sha('a'), mediaType: SINGLE, platform: platformAmd64 }],
          },
          headers: null,
        },
      },
      { [`/manifests/${sha('a')}`]: sha('a') },
    );

    const result = await r.getImageManifestDigest(imageInput());

    expect(result.digest).toBe(sha('a'));
  });

  test('uses an object with a numeric status but no data as a bare body', async () => {
    const { r } = routedRegistry({
      '/manifests/tag': {
        schemaVersion: 1,
        status: 200,
        history: [
          {
            v1Compatibility: JSON.stringify({
              config: { Image: sha('b') },
              created: '2026-01-02T03:04:05.000Z',
            }),
          },
        ],
      },
    });

    const result = await r.getImageManifestDigest(imageInput());

    expect(result).toEqual({
      digest: sha('b'),
      created: '2026-01-02T03:04:05.000Z',
      version: 1,
    });
  });

  test('does not infer a single manifest from a config without layers', async () => {
    const { r } = routedRegistry({
      '/manifests/tag': {
        schemaVersion: 2,
        config: { digest: sha('c'), mediaType: 'application/vnd.oci.image.config.v1+json' },
      },
    });

    await expect(r.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });

  test('does not infer a single manifest from layers without a config', async () => {
    const { r } = routedRegistry({
      '/manifests/tag': { schemaVersion: 2, layers: [] },
    });

    await expect(r.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });
});

describe('manifest schema and media type dispatch', () => {
  test.each([0, 3, undefined])(
    'rejects schemaVersion %s even with a single-manifest media type',
    async (schemaVersion) => {
      const { r } = routedRegistry({
        '/manifests/tag': { schemaVersion, mediaType: SINGLE },
      });

      await expect(r.getImageManifestDigest(imageInput())).rejects.toThrow(
        'Unexpected error; no manifest found',
      );
    },
  );

  test('reports a missing manifest body as no manifest found', async () => {
    const { r } = routedRegistry({ '/manifests/tag': () => null });

    await expect(r.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });

  test('does not treat a list entry with an unknown media type as a legacy image config', async () => {
    const { r, urls } = routedRegistry({
      '/manifests/tag': {
        schemaVersion: 2,
        mediaType: LIST,
        manifests: [
          {
            digest: sha('9'),
            mediaType: 'application/vnd.example.unknown.v1+json',
            platform: platformAmd64,
          },
        ],
      },
    });

    await expect(r.getImageManifestDigest(imageInput())).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
    expect(urls.some((url) => url.includes('/blobs/'))).toBe(false);
  });
});

describe('Link header next-page parsing', () => {
  const cursor = (name: string) => `/v2/img/tags/list?last=${name}&n=1000`;
  const absolute = (name: string) => `https://reg.io${cursor(name)}`;

  test.each([
    ['a comma inside a quoted parameter', `<${cursor('q1')}>; title="a, b"; rel="next"`, 'q1'],
    ['whitespace before the semicolon', `<${cursor('q2')}> ; rel="next"`, 'q2'],
    ['no whitespace after the semicolon', `<${cursor('q3')}>;rel="next"`, 'q3'],
    ['several spaces after the semicolon', `<${cursor('q4')}>;   rel="next"`, 'q4'],
    ['rel after another parameter', `<${cursor('q5')}>; title="t"; rel="next"`, 'q5'],
    ['spaces around the equals sign', `<${cursor('q6')}>; rel = "next"`, 'q6'],
  ])('follows the cursor with %s', async (_label, link, name) => {
    const r = createRegistry();
    const urls: string[] = [];
    r.callRegistry = vi.fn(async (options: any) => {
      urls.push(options.url);
      if (urls.length === 1) {
        return { headers: { link }, data: { tags: ['v1', 'v2'] } };
      }
      return { headers: {}, data: { tags: ['v3'] } };
    });

    await r.getTags({ name: 'img', registry: { url: 'https://reg.io/v2' } });

    expect(urls[1]).toBe(absolute(name));
  });
});

describe('getTags paging cursor fallback', () => {
  const unusableLink = 'x';
  const image = { name: 'img', registry: { url: 'https://reg.io/v2' } };

  test('tolerates a registry call that resolves to nothing', async () => {
    const r = createRegistry();
    r.getTagsPage = vi.fn(async () => undefined);

    await expect(r.getTags(image)).resolves.toEqual([]);
  });

  test('builds the fallback cursor from the last tag of the previous page only', async () => {
    const r = createRegistry();
    const urls: string[] = [];
    const pages = [
      { headers: { link: unusableLink } },
      { headers: { link: unusableLink }, data: {} },
      { headers: { link: unusableLink }, data: { tags: ['a', 'b', 'c'] } },
      { headers: {}, data: { tags: ['d'] } },
    ];
    r.callRegistry = vi.fn(async (options: any) => {
      urls.push(options.url);
      return pages[urls.length - 1];
    });

    const result = await r.getTags(image);

    expect(result).toEqual(['d', 'c', 'b', 'a']);
    expect(urls[1]).toBe('https://reg.io/v2/img/tags/list?n=1000');
    expect(urls[2]).toBe('https://reg.io/v2/img/tags/list?n=1000');
    expect(urls[3]).toBe('https://reg.io/v2/img/tags/list?n=1000&last=c');
  });
});

describe('tail listing after a truncated head', () => {
  const unusableLink = 'x';
  const imageWithTag = {
    name: 'img',
    tag: { value: 'v3.3.4' },
    registry: { url: 'https://reg.io/v2' },
  };

  /** A registry whose first 50 pages are truncated heads, then serves `tailPages` in order. */
  function truncatedHead(tailPages: any[], { creationOrdered = false } = {}) {
    const r = createRegistry();
    const warn = vi.fn();
    r.log = { ...silentLog(), warn };
    r.sortTagsDescending = vi.fn();
    r.listsTagsInCreationOrder = () => creationOrdered;
    const urls: string[] = [];
    let headCalls = 0;
    let tailIndex = 0;
    r.callRegistry = vi.fn(async (options: any) => {
      urls.push(options.url);
      if (headCalls < 50) {
        headCalls += 1;
        return { headers: { link: unusableLink }, data: { tags: [`old${headCalls}`] } };
      }
      const page = tailPages[Math.min(tailIndex, tailPages.length - 1)];
      tailIndex += 1;
      return page;
    });
    return { r, warn, urls };
  }

  test('derives the fallback cursor from the last tag of the previous tail page', async () => {
    const { r, warn, urls } = truncatedHead([
      { headers: { link: unusableLink } },
      { headers: { link: unusableLink }, data: {} },
      { headers: { link: unusableLink }, data: { tags: ['t1', 't2', 't3'] } },
      { headers: {}, data: { tags: ['t4'] } },
    ]);

    const result = await r.getTags(imageWithTag);

    expect(result).toEqual(expect.arrayContaining(['t1', 't2', 't3', 't4']));
    expect(urls[50]).toContain('last=v3.3.4');
    expect(urls[51]).not.toContain('last=');
    expect(urls[52]).not.toContain('last=');
    expect(urls[53]).toContain('last=t3');
    // Only the head truncation warns; no tail page made the listing fail.
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['without data', { headers: {} }],
    ['without headers', { data: { tags: ['t1'] } }],
  ])('accepts a tail page %s', async (_label, page) => {
    const { r, warn } = truncatedHead([page]);

    const result = await r.getTags(imageWithTag);

    expect(result).toHaveLength(page.data ? 51 : 50);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('warns when a tail page overflows the tag bound', async () => {
    const tags = Array.from({ length: MAX_TAG_ITEMS + 1 }, (_, i) => `n${i}`);
    const { r, warn } = truncatedHead([{ headers: {}, data: { tags } }]);

    const result = await r.getTags(imageWithTag);

    expect(result).toHaveLength(50 + MAX_TAG_ITEMS);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('more pages from tag v3.3.4'));
  });

  test('stops a tail that filled the tag bound exactly even with a next link', async () => {
    const tags = Array.from({ length: MAX_TAG_ITEMS }, (_, i) => `n${i}`);
    const { r, warn, urls } = truncatedHead([
      { headers: { link: unusableLink }, data: { tags } },
      { headers: {}, data: { tags: [] } },
    ]);

    await r.getTags(imageWithTag);

    expect(urls).toHaveLength(51);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('treats a head that filled the tag bound exactly as truncated', async () => {
    const r = createRegistry();
    const warn = vi.fn();
    r.log = { ...silentLog(), warn };
    r.sortTagsDescending = vi.fn();
    const tags = Array.from({ length: MAX_TAG_ITEMS }, (_, i) => `n${i}`);
    const pages = [
      { headers: { link: unusableLink }, data: { tags } },
      { headers: {}, data: { tags: [] } },
    ];
    let call = 0;
    r.callRegistry = vi.fn(async () => pages[call++]);

    const result = await r.getTags({ name: 'img', registry: { url: 'https://reg.io/v2' } });

    expect(result).toHaveLength(MAX_TAG_ITEMS);
    expect(call).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Stopped listing img tags'));
  });

  describe('the truncation memory window', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-22T00:00:00Z'));
    });

    async function truncateThenAdvance(elapsedMs: number) {
      const { r } = truncatedHead([{ headers: {}, data: { tags: ['v3.3.5'] } }], {
        creationOrdered: true,
      });
      await r.getTags(imageWithTag);
      vi.setSystemTime(Date.now() + elapsedMs);
      const urls: string[] = [];
      r.callRegistry = vi.fn(async (options: any) => {
        urls.push(options.url);
        return { headers: {}, data: { tags: ['v3.3.5'] } };
      });
      await r.getTags(imageWithTag);
      return urls;
    }

    test('still lists only the tail an hour after the truncation', async () => {
      const urls = await truncateThenAdvance(60 * 60 * 1000);

      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain('last=v3.3.4');
    });

    test('lists the head again once exactly 24 hours have passed', async () => {
      const urls = await truncateThenAdvance(DAY);

      expect(urls[0]).toBe('https://reg.io/v2/img/tags/list?n=1000');
    });

    test('still lists only the tail one millisecond before 24 hours', async () => {
      const urls = await truncateThenAdvance(DAY - 1);

      expect(urls[0]).toContain('last=v3.3.4');
    });
  });
});

describe('getImagePublishedAt', () => {
  test('does not invent a tag when neither the image nor the caller has one', async () => {
    const r = createRegistry();
    r.getImageManifestDigest = vi.fn(async () => ({ created: '2026-01-02T00:00:00.000Z' }));
    const image = imageInput();
    delete image.tag;

    await r.getImagePublishedAt(image);

    expect(r.getImageManifestDigest.mock.calls[0][0].tag).toBeUndefined();
  });

  test('adds an unversioned tag object when the image had none', async () => {
    const r = createRegistry();
    r.getImageManifestDigest = vi.fn(async () => ({ created: '2026-01-02T00:00:00.000Z' }));
    const image = imageInput();
    delete image.tag;

    await r.getImagePublishedAt(image, '1.2.3');

    expect(r.getImageManifestDigest.mock.calls[0][0].tag).toStrictEqual({
      value: '1.2.3',
      semver: false,
    });
  });

  test('returns undefined when the manifest lookup resolves to nothing', async () => {
    const r = createRegistry();
    r.getImageManifestDigest = vi.fn(async () => undefined);

    await expect(r.getImagePublishedAt(imageInput())).resolves.toBeUndefined();
  });
});

describe('manifest list platform selection', () => {
  const listOf = (manifests: unknown[]) => ({ schemaVersion: 2, mediaType: LIST, manifests });

  test('skips null entries in the manifest list', async () => {
    const { r } = routedRegistry(
      {
        '/manifests/tag': listOf([
          null,
          { digest: sha('a'), mediaType: SINGLE, platform: platformAmd64 },
        ]),
      },
      { [`/manifests/${sha('a')}`]: sha('a') },
    );

    const result = await r.getImageManifestDigest(imageInput());

    expect(result.digest).toBe(sha('a'));
  });

  test('takes the first match when the image names no variant', async () => {
    const arm = { architecture: 'arm', os: 'linux' };
    const { r, urls } = routedRegistry(
      {
        '/manifests/tag': listOf([
          { digest: sha('6'), mediaType: SINGLE, platform: { ...arm, variant: 'v6' } },
          { digest: sha('0'), mediaType: SINGLE, platform: arm },
        ]),
      },
      { [`/manifests/${sha('6')}`]: sha('6') },
    );

    const result = await r.getImageManifestDigest(imageInput({ architecture: 'arm' }));

    expect(result.digest).toBe(sha('6'));
    expect(urls.some((url) => url.endsWith(sha('0')))).toBe(false);
  });

  test('prefers the entry with the requested variant among several matches', async () => {
    const arm = { architecture: 'arm', os: 'linux' };
    const { r } = routedRegistry(
      {
        '/manifests/tag': listOf([
          { digest: sha('6'), mediaType: SINGLE, platform: { ...arm, variant: 'v6' } },
          { digest: sha('7'), mediaType: SINGLE, platform: { ...arm, variant: 'v7' } },
        ]),
      },
      { [`/manifests/${sha('7')}`]: sha('7') },
    );

    const result = await r.getImageManifestDigest(
      imageInput({ architecture: 'arm', variant: 'v7' }),
    );

    expect(result.digest).toBe(sha('7'));
  });
});

describe('nested manifest index depth bound', () => {
  const platform = platformAmd64;
  const nestedList = (nextDigest: string, nextMediaType: string) => ({
    schemaVersion: 2,
    mediaType: LIST,
    manifests: [{ digest: nextDigest, mediaType: nextMediaType, platform }],
  });

  test('refuses to follow a fourth level of nesting even if it would resolve', async () => {
    const { r } = routedRegistry(
      {
        '/manifests/tag': nestedList(sha('1'), LIST),
        [`/manifests/${sha('1')}`]: nestedList(sha('2'), LIST),
        [`/manifests/${sha('2')}`]: nestedList(sha('3'), LIST),
        [`/manifests/${sha('3')}`]: nestedList(sha('4'), LIST),
        // Would resolve to a platform manifest if the bound let the lookup get this far.
        [`/manifests/${sha('4')}`]: nestedList(sha('5'), SINGLE),
      },
      { [`/manifests/${sha('5')}`]: sha('5') },
    );

    await expect(r.getImageManifestDigest(imageInput())).rejects.toThrow(
      'manifest index nested past 3 levels',
    );
  });

  test('follows three levels of nesting down to the platform manifest', async () => {
    const { r } = routedRegistry(
      {
        '/manifests/tag': nestedList(sha('1'), LIST),
        [`/manifests/${sha('1')}`]: nestedList(sha('2'), LIST),
        [`/manifests/${sha('2')}`]: nestedList(sha('3'), LIST),
        [`/manifests/${sha('3')}`]: nestedList(sha('5'), SINGLE),
      },
      { [`/manifests/${sha('5')}`]: sha('5') },
    );

    const result = await r.getImageManifestDigest(imageInput());

    expect(result.digest).toBe(sha('5'));
  });
});

describe('index digest resolution', () => {
  const listBody = {
    schemaVersion: 2,
    mediaType: LIST,
    manifests: [{ digest: sha('a'), mediaType: SINGLE, platform: platformAmd64 }],
  };

  test('does not look up an index by digest when the tag HEAD has no usable digest', async () => {
    const { r, urls } = routedRegistry(
      { '/manifests/tag': listBody },
      { [`/manifests/${sha('a')}`]: sha('a') },
    );

    const result = await r.getImageManifestDigest(imageInput());

    expect(result.indexDigest).toBeUndefined();
    expect(urls.some((url) => url.includes('undefined'))).toBe(false);
  });

  test('has no index digest to report when the list chain is empty', async () => {
    const { r, urls } = routedRegistry({}, { '/manifests/tag': sha('d') });

    await expect(r.resolveOuterListDigest(imageInput(), 'tag', [])).resolves.toBeUndefined();

    expect(urls).toEqual(['https://reg.io/v2/image/manifests/tag']);
  });
});

describe('manifest config and blob metadata', () => {
  /** A single-manifest tag whose config blob answers with `blob` (or throws a function result). */
  function withBlob(blob: unknown) {
    return routedRegistry(
      {
        '/manifests/tag': { schemaVersion: 2, mediaType: SINGLE },
        [`/manifests/${sha('a')}`]: { config: { digest: sha('c') } },
        [`/blobs/${sha('c')}`]: blob,
      },
      { '/manifests/tag': sha('a') },
    );
  }

  test('leaves created out when the config blob has none', async () => {
    const { r } = withBlob({
      config: { Labels: { 'org.opencontainers.image.version': '1.0.0' } },
    });

    const result = await r.getImageManifestDigest(imageInput());

    expect(Object.hasOwn(result, 'created')).toBe(false);
    expect(result.softwareVersion).toBe('1.0.0');
  });

  test('tolerates a config blob that resolves to nothing', async () => {
    const { r } = withBlob(undefined);

    const result = await r.getImageManifestDigest(imageInput());

    expect(result).toEqual({ digest: sha('a'), version: 2 });
  });

  test('accepts an OCI version label of exactly 256 characters', async () => {
    const version = 'v'.repeat(256);
    const { r } = withBlob({
      config: { Labels: { 'org.opencontainers.image.version': version } },
    });

    const result = await r.getImageManifestDigest(imageInput());

    expect(result.softwareVersion).toBe(version);
  });
});

describe('redirect responses while reading manifest metadata', () => {
  const redirectStatuses = [301, 302, 303, 307, 308];
  const errorStatuses = [300, 304, 305, 306, 309, 400, 500];
  const httpError = (status: unknown) => Object.assign(new Error('boom'), { response: { status } });

  function failingAt(stage: 'manifest' | 'blob', failure: () => never) {
    return routedRegistry(
      {
        '/manifests/tag': { schemaVersion: 2, mediaType: SINGLE },
        [`/manifests/${sha('a')}`]:
          stage === 'manifest'
            ? failure
            : () => ({
                config: { digest: sha('c') },
              }),
        [`/blobs/${sha('c')}`]: failure,
      },
      { '/manifests/tag': sha('a') },
    );
  }

  describe.each(['manifest', 'blob'] as const)('when the %s request fails', (stage) => {
    test.each(redirectStatuses)('skips the optional metadata on a %i redirect', async (status) => {
      const { r } = failingAt(stage, () => {
        throw httpError(status);
      });

      const result = await r.getImageManifestDigest(imageInput());

      expect(result).toEqual({ digest: sha('a'), version: 2 });
    });

    test.each([...errorStatuses, '302'])('rethrows a %s response', async (status) => {
      const { r } = failingAt(stage, () => {
        throw httpError(status);
      });

      await expect(r.getImageManifestDigest(imageInput())).rejects.toThrow('boom');
    });

    test('rethrows a null rejection unchanged', async () => {
      const { r } = failingAt(stage, () => {
        throw null;
      });

      await expect(r.getImageManifestDigest(imageInput())).rejects.toBeNull();
    });

    test('does not read a response status off a function rejection', async () => {
      const failure = Object.assign(() => undefined, { response: { status: 302 } });
      const { r } = failingAt(stage, () => {
        throw failure;
      });

      await expect(r.getImageManifestDigest(imageInput())).rejects.toBe(failure);
    });
  });
});

describe('callRegistry', () => {
  const err401 = () =>
    Object.assign(new Error('Request failed with status code 401'), {
      response: { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://a.io/t"' } },
    });
  const retryOptions = { url: 'https://reg.io/v2/x', method: 'get' };

  function retryingRegistry() {
    const r = createRegistry();
    r.type = 'hub';
    r.name = 'test';
    r.resolveBearerChallengeOptions = vi.fn(async () => retryOptions);
    return r;
  }

  test('observes the elapsed seconds of a retried request that succeeds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-22T00:00:00Z'));
    const r = retryingRegistry();
    vi.mocked(axios)
      .mockImplementationOnce((async () => {
        vi.advanceTimersByTime(1000);
        throw err401();
      }) as any)
      .mockImplementationOnce((async () => {
        vi.advanceTimersByTime(500);
        return { status: 200, headers: {}, data: { ok: true } };
      }) as any);

    await expect(r.callRegistry({ image: {}, url: 'https://reg.io/v2/x' })).resolves.toEqual({
      ok: true,
    });

    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(observeSpy).toHaveBeenCalledWith({ type: 'hub', name: 'test' }, 1.5);
  });

  test('observes the elapsed seconds of a retried request that fails again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-22T00:00:00Z'));
    const r = retryingRegistry();
    const retryFailure = new Error('still failing');
    vi.mocked(axios)
      .mockImplementationOnce((async () => {
        vi.advanceTimersByTime(1000);
        throw err401();
      }) as any)
      .mockImplementationOnce((async () => {
        vi.advanceTimersByTime(250);
        throw retryFailure;
      }) as any);

    await expect(r.callRegistry({ image: {}, url: 'https://reg.io/v2/x' })).rejects.toBe(
      retryFailure,
    );

    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(observeSpy).toHaveBeenCalledWith({ type: 'hub', name: 'test' }, 1.25);
  });

  test('works without a metrics summary on a successful retry', async () => {
    summaryTagsRef.current = undefined;
    const r = retryingRegistry();
    vi.mocked(axios)
      .mockRejectedValueOnce(err401())
      .mockResolvedValueOnce({ status: 200, headers: {}, data: { ok: true } });

    await expect(r.callRegistry({ image: {}, url: 'https://reg.io/v2/x' })).resolves.toEqual({
      ok: true,
    });
  });

  test('works without a metrics summary when the retry fails', async () => {
    summaryTagsRef.current = undefined;
    const r = retryingRegistry();
    const retryFailure = new Error('still failing');
    vi.mocked(axios).mockRejectedValueOnce(err401()).mockRejectedValueOnce(retryFailure);

    await expect(r.callRegistry({ image: {}, url: 'https://reg.io/v2/x' })).rejects.toBe(
      retryFailure,
    );
  });

  test('rethrows a null rejection without consulting the bearer hook', async () => {
    const r = retryingRegistry();
    vi.mocked(axios).mockRejectedValueOnce(null);

    await expect(r.callRegistry({ image: {}, url: 'https://reg.io/v2/x' })).rejects.toBeNull();

    expect(r.resolveBearerChallengeOptions).not.toHaveBeenCalled();
  });

  test('does not read a 401 off a function rejection', async () => {
    const r = retryingRegistry();
    const failure = Object.assign(() => undefined, { response: { status: 401 } });
    vi.mocked(axios).mockRejectedValueOnce(failure);

    await expect(r.callRegistry({ image: {}, url: 'https://reg.io/v2/x' })).rejects.toBe(failure);

    expect(r.resolveBearerChallengeOptions).not.toHaveBeenCalled();
  });
});

describe('401 handling without response headers', () => {
  test('hands an undefined challenge to the bearer hook when the 401 carries no headers', async () => {
    const r = createRegistry();
    r.resolveBearerChallengeOptions = vi.fn(async () => undefined);
    const failure = Object.assign(new Error('Request failed with status code 401'), {
      response: { status: 401 },
    });
    vi.mocked(axios).mockRejectedValueOnce(failure);

    await expect(r.callRegistry({ image: {}, url: 'https://reg.io/v2/x' })).rejects.toBe(failure);

    expect(r.resolveBearerChallengeOptions).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.anything(),
    );
  });
});

describe('config blob redirect handling', () => {
  const redirectError = (headers: Record<string, unknown>) =>
    Object.assign(new Error('redirect'), { response: { status: 307, headers } });
  const PUBLIC_ADDRESS = [{ address: '93.184.216.34', family: 4 }];
  const CDN_BLOB = 'https://cdn.example/blobs/sha256:cfg';
  const CONFIG_BODY = {
    created: '2026-08-02T12:00:00.000Z',
    config: { Labels: { 'org.opencontainers.image.version': '2.0.2' } },
  };

  /** A single-manifest tag whose config blob request answers with `blob`. */
  function blobBehind(blob: unknown, extraRoutes: Record<string, unknown> = {}) {
    return routedRegistry(
      {
        '/manifests/tag': { schemaVersion: 2, mediaType: SINGLE },
        [`/manifests/${sha('a')}`]: { config: { digest: sha('c') } },
        [`/blobs/${sha('c')}`]: blob,
        ...extraRoutes,
      },
      { '/manifests/tag': sha('a') },
    );
  }
  const blobRequests = (urls: string[]) => urls.filter((url) => url.includes('/blobs/'));
  const NO_METADATA = { digest: sha('a'), version: 2 };

  beforeEach(() => {
    dnsLookupMock.mockReset();
    dnsLookupMock.mockResolvedValue(PUBLIC_ADDRESS);
    vi.mocked(axios).mockReset();
    vi.mocked(axios).mockResolvedValue({ status: 200, headers: {}, data: CONFIG_BODY } as any);
  });

  test.each([
    ['no Location header', {}],
    ['an empty Location', { location: '' }],
    ['a blank Location', { location: '   ' }],
    ['a Location that is not a string', { location: 42 }],
  ])('does not follow a redirect with %s', async (_label, headers) => {
    const { r, urls } = blobBehind(() => {
      throw redirectError(headers);
    });
    const log = silentLog();
    r.log = log;

    await expect(r.getImageManifestDigest(imageInput())).resolves.toEqual(NO_METADATA);

    expect(blobRequests(urls)).toHaveLength(1);
    expect(axios).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining('missing, invalid or unsafe Location'),
    );
  });

  test.each([
    ['a username only', 'https://user@reg.io/v2/storage/blob'],
    ['a password only', 'https://:pass@reg.io/v2/storage/blob'],
    ['a username and password', 'https://user:pass@reg.io/v2/storage/blob'],
  ])('refuses a same-origin target carrying %s', async (_label, location) => {
    const { r, urls } = blobBehind(
      () => {
        throw redirectError({ location });
      },
      { '/v2/storage/blob': CONFIG_BODY },
    );

    await expect(r.getImageManifestDigest(imageInput())).resolves.toEqual(NO_METADATA);

    expect(blobRequests(urls)).toHaveLength(1);
    expect(axios).not.toHaveBeenCalled();
  });

  test('sends the config blob Accept header on a same-origin follow-up', async () => {
    const { r } = blobBehind(
      () => {
        throw redirectError({ location: '/v2/storage/blob' });
      },
      { '/v2/storage/blob': CONFIG_BODY },
    );

    const result = await r.getImageManifestDigest(imageInput());

    expect(result.softwareVersion).toBe('2.0.2');
    const followUp = r.callRegistry.mock.calls
      .map(([options]: [any]) => options)
      .find((options: any) => options.url === 'https://reg.io/v2/storage/blob');
    expect(followUp.headers.Accept).toContain('application/vnd.oci.image.config.v1+json');
  });

  test('refuses an internal name written with a trailing dot, without resolving it', async () => {
    const { r } = blobBehind(() => {
      throw redirectError({ location: 'https://minio.internal./blobs/sha256:cfg' });
    });

    await expect(r.getImageManifestDigest(imageInput())).resolves.toEqual(NO_METADATA);

    expect(dnsLookupMock).not.toHaveBeenCalled();
    expect(axios).not.toHaveBeenCalled();
  });

  test('follows a public IPv6 literal without resolving it', async () => {
    const { r } = blobBehind(() => {
      throw redirectError({
        location: 'https://[2606:2800:220:1:248:1893:25c8:1946]/blobs/sha256:cfg',
      });
    });

    const result = await r.getImageManifestDigest(imageInput());

    expect(result.softwareVersion).toBe('2.0.2');
    expect(dnsLookupMock).not.toHaveBeenCalled();
    expect(axios).toHaveBeenCalledTimes(1);
  });

  test('releases the deadline listener once the cross-origin follow is settled', async () => {
    const removeSpy = vi.spyOn(EventTarget.prototype, 'removeEventListener');
    const { r } = blobBehind(() => {
      throw redirectError({ location: CDN_BLOB });
    });

    try {
      const result = await r.getImageManifestDigest(imageInput());
      expect(result.softwareVersion).toBe('2.0.2');
      await vi.waitFor(() => {
        expect(removeSpy.mock.calls.filter(([type]) => type === 'abort')).toHaveLength(1);
      });
    } finally {
      removeSpy.mockRestore();
    }
  });

  test('labels the cross-origin retry with the method and the target without its query', async () => {
    const { r } = blobBehind(() => {
      throw redirectError({ location: `${CDN_BLOB}?sig=abc` });
    });

    await r.getImageManifestDigest(imageInput());

    const options = vi.mocked(withRetry).mock.calls.at(-1)?.[1];
    expect(options?.requestLabel).toContain(' get https://cdn.example/blobs/sha256:cfg');
    expect(options?.requestLabel).not.toContain('sig=');
  });
});

describe('manifest list verification', () => {
  const listBytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: LIST,
      manifests: [{ digest: sha('a'), mediaType: SINGLE, platform: platformAmd64 }],
    }),
  );
  const digestOf = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

  test('accepts a list whose bytes hash to its digest and select the platform entry', async () => {
    const { r } = routedRegistry({ [`/manifests/${digestOf(listBytes)}`]: { data: listBytes } });

    await expect(
      r.resolveOuterListDigest(imageInput(), digestOf(listBytes), [sha('a')]),
    ).resolves.toBe(digestOf(listBytes));
  });

  test('rejects a list that does not hash to its own digest, and says so', async () => {
    const { r } = routedRegistry({ [`/manifests/${sha('d')}`]: { data: listBytes } });
    const log = silentLog();
    r.log = log;

    await expect(
      r.resolveOuterListDigest(imageInput(), sha('d'), [sha('a')]),
    ).resolves.toBeUndefined();

    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining(`Manifest list ${sha('d')} does not hash to its own digest`),
    );
  });

  test('rejects a list it cannot fetch, and logs why', async () => {
    const { r } = routedRegistry({
      [`/manifests/${sha('d')}`]: () => {
        throw new Error('registry unreachable');
      },
    });
    const log = silentLog();
    r.log = log;

    await expect(
      r.resolveOuterListDigest(imageInput(), sha('d'), [sha('a')]),
    ).resolves.toBeUndefined();

    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining(
        `Unable to verify the manifest list ${sha('d')} (registry unreachable)`,
      ),
    );
  });

  test('leaves the index digest unknown when the tag HEAD fails, and logs why', async () => {
    const r = createRegistry();
    r.callRegistry = vi.fn(async () => {
      throw new Error('head refused');
    });
    const log = silentLog();
    r.log = log;

    await expect(
      r.resolveOuterListDigest(imageInput(), 'tag', [sha('a')]),
    ).resolves.toBeUndefined();

    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining('Unable to read the manifest list digest (head refused)'),
    );
  });
});

describe('manifest body media type precedence', () => {
  test('keeps the media type the body declares over a conflicting Content-Type', async () => {
    const { r } = routedRegistry(
      {
        '/manifests/tag': {
          status: 200,
          data: {
            schemaVersion: 2,
            mediaType: LIST,
            manifests: [{ digest: sha('a'), mediaType: SINGLE, platform: platformAmd64 }],
          },
          headers: { 'content-type': SINGLE },
        },
      },
      { '/manifests/tag': sha('7'), [`/manifests/${sha('a')}`]: sha('a') },
    );

    const result = await r.getImageManifestDigest(imageInput());

    expect(result.digest).toBe(sha('a'));
  });
});

describe('manifest list entries without a platform', () => {
  const entry = { digest: sha('9'), mediaType: SINGLE };
  const matching = { digest: sha('a'), mediaType: SINGLE, platform: platformAmd64 };

  test('skips an entry that names no platform', async () => {
    const { r } = routedRegistry(
      { '/manifests/tag': { schemaVersion: 2, mediaType: LIST, manifests: [entry, matching] } },
      { [`/manifests/${sha('a')}`]: sha('a') },
    );

    const result = await r.getImageManifestDigest(imageInput());

    expect(result.digest).toBe(sha('a'));
  });

  test('finds no manifest, rather than crashing, when neither side names an architecture', async () => {
    const { r } = routedRegistry({
      '/manifests/tag': { schemaVersion: 2, mediaType: LIST, manifests: [entry] },
    });

    await expect(r.getImageManifestDigest(imageInput({ architecture: undefined }))).rejects.toThrow(
      'Unexpected error; no manifest found',
    );
  });
});

describe('logging of nested manifest indexes', () => {
  test('reports the depth of the index it is about to follow', async () => {
    const platform = platformAmd64;
    const { r } = routedRegistry(
      {
        '/manifests/tag': {
          schemaVersion: 2,
          mediaType: LIST,
          manifests: [{ digest: sha('1'), mediaType: LIST, platform }],
        },
        [`/manifests/${sha('1')}`]: {
          schemaVersion: 2,
          mediaType: LIST,
          manifests: [{ digest: sha('5'), mediaType: SINGLE, platform }],
        },
      },
      { [`/manifests/${sha('5')}`]: sha('5') },
    );
    const log = silentLog();
    r.log = log;

    await r.getImageManifestDigest(imageInput());

    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining(
        `Matched entry [digest=${sha('1')}] is itself a manifest index, following [depth=1]`,
      ),
    );
  });
});

describe('tail-only listing fallbacks', () => {
  function recentlyTruncated(getTagsPage: (...args: unknown[]) => unknown) {
    const r = createRegistry();
    r.listsTagsInCreationOrder = () => true;
    r.truncatedListings.set('image', { truncatedAt: Date.now() });
    r.getTagsPage = vi.fn(getTagsPage);
    r.log = silentLog();
    return r;
  }

  test('lists in full, and says so, when nothing follows the current tag', async () => {
    const r = recentlyTruncated(async (_image, last) => ({
      data: { tags: last === undefined ? ['1.0'] : [] },
      headers: {},
    }));

    await expect(r.getTags(imageInput())).resolves.toEqual(['1.0']);

    expect(r.log.debug).toHaveBeenCalledWith('No tags found after tag for image, listing in full');
  });

  test('lists in full, and says why, when the tail listing fails', async () => {
    const r = recentlyTruncated(async (_image, last) => {
      if (last === 'tag') {
        throw new Error('tail boom');
      }
      return { data: { tags: ['1.0'] }, headers: {} };
    });

    await expect(r.getTags(imageInput())).resolves.toEqual(['1.0']);

    expect(r.log.debug).toHaveBeenCalledWith(
      'Tail-only listing of image from tag tag failed (tail boom), listing in full',
    );
  });
});

describe('configuration handling', () => {
  test('hands a null configuration to schema validation instead of probing it for a proxy', () => {
    const r = createRegistry();

    expect(() => r.validateConfiguration(null)).toThrow('"value" must be of type object');
  });

  test('routes a request through the outbound proxy resolution without a configuration', () => {
    const r = createRegistry();
    r.configuration = undefined;

    expect(() => r.applyOutboundProxy({ url: 'https://reg.io/v2/x' })).not.toThrow();
  });
});
