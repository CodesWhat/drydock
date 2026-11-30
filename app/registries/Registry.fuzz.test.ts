import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
  },
}));

import Registry from './Registry.js';

const REGISTRY_URL = 'https://registry.example.com/v2';
const MEDIA_TYPES = [
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.container.image.v1+json',
  'application/vnd.oci.image.config.v1+json',
];
const SINGLE_MANIFEST_TYPES = MEDIA_TYPES.slice(2, 4);
const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

// Every error getImageManifestDigest documents. Anything else (TypeError,
// RangeError...) means the parser tripped over a response shape it did not expect.
const DOCUMENTED_MANIFEST_ERRORS = [
  'Unexpected error; no manifest found',
  'Failed to parse schemaVersion 1 manifest v1Compatibility',
  'Unexpected error; manifest index nested past',
];

function createRegistry() {
  const registry = new Registry();
  registry.log = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  } as unknown as typeof registry.log;
  return registry;
}

function createImage(overrides: Record<string, unknown> = {}) {
  return {
    name: 'library/app',
    architecture: 'amd64',
    os: 'linux',
    variant: undefined,
    tag: { value: 'latest', semver: false },
    registry: { url: REGISTRY_URL, name: 'test' },
    ...overrides,
  } as never;
}

const sha = fc.stringMatching(/^[0-9a-f]{64}$/).map((hex) => `sha256:${hex}`);

const platform = fc.record(
  {
    architecture: fc.oneof(
      fc.constantFrom('amd64', 'arm64', 'arm', '386'),
      fc.string({ maxLength: 8 }),
    ),
    os: fc.oneof(fc.constantFrom('linux', 'windows'), fc.string({ maxLength: 8 })),
    variant: fc.oneof(fc.constantFrom('v6', 'v7', 'v8'), fc.string({ maxLength: 4 })),
  },
  { requiredKeys: [] },
);

const manifestEntry = fc.record(
  {
    digest: fc.oneof(sha, fc.string({ maxLength: 20 })),
    mediaType: fc.oneof(fc.constantFrom(...MEDIA_TYPES), fc.string({ maxLength: 40 })),
    platform: fc.oneof(platform, fc.jsonValue()),
  },
  { requiredKeys: [] },
);

const hostileManifest = fc.oneof(
  fc.jsonValue(),
  fc.record(
    {
      schemaVersion: fc.oneof(fc.constantFrom(1, 2, 3), fc.jsonValue()),
      mediaType: fc.oneof(fc.constantFrom(...MEDIA_TYPES), fc.jsonValue()),
      manifests: fc.oneof(fc.array(manifestEntry, { maxLength: 6 }), fc.jsonValue()),
      config: fc.oneof(fc.record({ digest: sha, mediaType: fc.string() }), fc.jsonValue()),
      history: fc.oneof(
        fc.array(
          fc.record({ v1Compatibility: fc.oneof(fc.string(), fc.jsonValue().map(JSON.stringify)) }),
        ),
        fc.jsonValue(),
      ),
    },
    { requiredKeys: [] },
  ),
);

/** A fake callRegistry: the first GET answers `first`, later calls answer plausibly or hostilely. */
function fakeCallRegistry(first: unknown, later: unknown) {
  let calls = 0;
  return vi.fn(async (options: { method?: string; url: string }) => {
    calls += 1;
    if (options.method === 'head') {
      const digest = options.url.split('/').pop() ?? '';
      return { headers: { 'docker-content-digest': digest } };
    }
    return calls === 1 ? first : later;
  });
}

async function resolveManifest(first: unknown, later: unknown, imageOverrides = {}) {
  const registry = createRegistry();
  registry.callRegistry = fakeCallRegistry(first, later) as never;
  return registry.getImageManifestDigest(createImage(imageOverrides));
}

describe('registries/Registry manifest and index fuzz tests', () => {
  it('resolves a single-platform manifest through its HEAD digest', async () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const result = await resolveManifest(
      { schemaVersion: 2, mediaType: MEDIA_TYPES[2] },
      { config: { digest: `sha256:${'b'.repeat(64)}` } },
      { tag: { value: digest, semver: false } },
    );
    expect(result).toMatchObject({ digest, version: 2 });
  });

  fcTest.prop([hostileManifest, hostileManifest])(
    'getImageManifestDigest resolves or fails with a documented error for any response body',
    async (first, later) => {
      try {
        const result = await resolveManifest(first, later);
        expect(typeof result).toBe('object');
        expect([1, 2]).toContain(result.version);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        const message = (error as Error).message;
        expect(
          DOCUMENTED_MANIFEST_ERRORS.some((documented) => message.startsWith(documented)),
          `undocumented error: ${(error as Error).name}: ${message}`,
        ).toBe(true);
      }
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    },
  );

  fcTest.prop([fc.jsonValue()])(
    'a hostile schemaVersion 1 v1Compatibility payload never escapes as a TypeError',
    async (compat) => {
      const body = {
        schemaVersion: 1,
        history: [{ v1Compatibility: JSON.stringify(compat) }],
      };
      try {
        const result = await resolveManifest(body, undefined);
        expect(result.version).toBe(1);
      } catch (error) {
        expect((error as Error).message).toMatch(/^Failed to parse schemaVersion 1/);
      }
    },
  );

  fcTest.prop([
    fc.array(fc.tuple(platform, sha, fc.constantFrom(...SINGLE_MANIFEST_TYPES)), {
      minLength: 1,
      maxLength: 8,
    }),
    fc.nat(),
    fc.boolean(),
    fc.constantFrom(MEDIA_TYPES[0], MEDIA_TYPES[1]),
  ])(
    'a manifest list resolves to the entry matching the requested platform',
    async (rawEntries, pick, useVariant, listType) => {
      const entries = rawEntries.map(([plat, digest, mediaType]) => ({
        platform: {
          architecture: plat.architecture ?? 'amd64',
          os: plat.os ?? 'linux',
          ...(plat.variant === undefined ? {} : { variant: plat.variant }),
        },
        digest,
        mediaType,
      }));
      const target = entries[pick % entries.length];
      const sameTarget = entries.filter(
        (entry) =>
          entry.platform.architecture === target.platform.architecture &&
          entry.platform.os === target.platform.os,
      );
      const variant = useVariant ? target.platform.variant : undefined;
      const expected =
        sameTarget.length > 1 && variant !== undefined
          ? (sameTarget.find((entry) => entry.platform.variant === variant) ?? sameTarget[0])
          : sameTarget[0];

      const result = await resolveManifest(
        { schemaVersion: 2, mediaType: listType, manifests: entries },
        { config: undefined },
        {
          architecture: target.platform.architecture,
          os: target.platform.os,
          variant,
          tag: { value: 'latest', semver: false },
        },
      );
      expect(result.digest).toBe(expected.digest);
      expect(result.version).toBe(2);
    },
  );

  it('stops following nested manifest indexes past the depth bound', async () => {
    const nestedDigest = `sha256:${'c'.repeat(64)}`;
    const index = {
      schemaVersion: 2,
      mediaType: MEDIA_TYPES[1],
      manifests: [
        {
          digest: nestedDigest,
          mediaType: MEDIA_TYPES[1],
          platform: { architecture: 'amd64', os: 'linux' },
        },
      ],
    };
    await expect(resolveManifest(index, index)).rejects.toThrow(/nested past/);
  });
});

describe('registries/Registry Link header pagination fuzz tests', () => {
  async function listTags(link: string | undefined) {
    const registry = createRegistry();
    const urls: string[] = [];
    registry.callRegistry = vi.fn(async (options: { url: string }) => {
      urls.push(options.url);
      return urls.length === 1
        ? { data: { name: 'app', tags: ['a'] }, headers: link === undefined ? {} : { link } }
        : { data: { name: 'app', tags: ['b'] }, headers: {} };
    }) as never;
    const tags = await registry.getTags(createImage());
    return { tags, urls };
  }

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 200 })])(
    'any Link header either follows a same-origin URL or falls back to the default cursor',
    async (link) => {
      const { tags, urls } = await listTags(link);
      expect(tags.length).toBeGreaterThanOrEqual(1);
      if (urls.length > 1) {
        expect(new URL(urls[1]).origin).toBe(new URL(REGISTRY_URL).origin);
      }
    },
  );

  fcTest.prop([
    fc.stringMatching(/^[a-z0-9]{1,12}$/),
    fc.constantFrom('next', 'NEXT', 'prev next', 'next last'),
  ])('follows a same-origin rel=next cursor verbatim', async (cursor, rel) => {
    const path = `/v2/library/app/tags/list?n=100&last=${cursor}`;
    const { urls } = await listTags(`<${path}>; rel="${rel}"`);
    expect(urls[1]).toBe(`https://registry.example.com${path}`);
  });

  fcTest.prop([
    fc.constantFrom(
      'https://evil.example',
      'http://registry.example.com',
      'https://registry.example.com:8443',
    ),
    fc.stringMatching(/^[a-z0-9]{1,12}$/),
  ])('never follows a rel=next cursor to another origin', async (origin, cursor) => {
    const { urls } = await listTags(
      `<${origin}/v2/library/app/tags/list?last=${cursor}>; rel="next"`,
    );
    expect(urls[1]).toBe(`${REGISTRY_URL}/library/app/tags/list?n=1000&last=a`);
  });

  fcTest.prop([fc.constantFrom('prev', 'next-page', 'nextish', 'first', 'last')])(
    'ignores relations that are not exactly next',
    async (rel) => {
      const { urls } = await listTags(`</v2/library/app/tags/list?last=zzz>; rel="${rel}"`);
      expect(urls[1]).toBe(`${REGISTRY_URL}/library/app/tags/list?n=1000&last=a`);
    },
  );
});
