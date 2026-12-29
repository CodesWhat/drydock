import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { isDistributionEnvelope, parseDistributionWebhookPayload } from './distribution.js';
import { parseRegistryWebhookPayload } from './index.js';

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

const WHITESPACE_OR_CONTROL = /[\s\p{Cc}]/u;

const actionName = fc.constantFrom('push', 'pull', 'delete', 'mount', 'PUSH', ' push', 'push ', '');
const mediaType = fc.constantFrom(
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.image.rootfs.diff.tar.gzip',
  'application/octet-stream',
  '',
);
const hostLike = fc.oneof(
  fc.constantFrom('registry.example.com', 'localhost:5000', 'a.b-c.d:65535', 'bad host', '::1', ''),
  fc.string({ maxLength: 20 }),
);
const urlLike = fc.oneof(
  fc.constantFrom(
    'https://registry.example.com/v2/app/manifests/sha256:abc',
    'http://localhost:5000/v2/x/manifests/latest',
    'not a url',
    'javascript:alert(1)',
    'https://user:pw@registry.example.com/x',
  ),
  fc.string({ maxLength: 40 }),
);

const maybe = <T>(arbitrary: fc.Arbitrary<T>) => fc.option(arbitrary, { nil: undefined });

const eventLike = fc.record(
  {
    action: fc.oneof(actionName, fc.anything()),
    target: fc.oneof(
      fc.record(
        {
          repository: fc.oneof(fc.string({ maxLength: 30 }), fc.anything()),
          tag: fc.oneof(fc.string({ maxLength: 20 }), fc.anything()),
          digest: fc.oneof(fc.string({ maxLength: 80 }), fc.anything()),
          mediaType: fc.oneof(mediaType, fc.anything()),
          url: fc.oneof(urlLike, fc.anything()),
        },
        { requiredKeys: [] },
      ),
      fc.anything(),
    ),
    request: fc.oneof(
      fc.record({ host: fc.oneof(hostLike, fc.anything()) }, { requiredKeys: [] }),
      fc.anything(),
    ),
  },
  { requiredKeys: [] },
);

const envelopeLike = fc.record(
  { events: fc.oneof(fc.array(eventLike, { maxLength: 6 }), fc.anything()) },
  { requiredKeys: [] },
);

function expectCleanDistributionReferences(
  references: { image: string; tag: string; digest?: string; hostless?: true }[],
) {
  for (const reference of references) {
    expect(typeof reference.image).toBe('string');
    expect(reference.image.length).toBeGreaterThan(0);
    expect(reference.image).not.toMatch(WHITESPACE_OR_CONTROL);
    expect(typeof reference.tag).toBe('string');
    expect(reference.tag).toBe(reference.tag.trim());
    if (reference.digest !== undefined) {
      expect(reference.digest.length).toBeGreaterThan(0);
      expect(reference.digest).toBe(reference.digest.trim());
    }
  }
}

describe('distribution webhook parser fuzz tests', () => {
  it('parses a registry:2 manifest push', () => {
    expect(
      parseDistributionWebhookPayload({
        events: [
          {
            action: 'push',
            target: {
              repository: 'library/app',
              tag: 'v1',
              mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
            },
            request: { host: 'registry.example.com' },
          },
        ],
      }),
    ).toEqual([{ image: 'registry.example.com/library/app', tag: 'v1' }]);
  });

  fcTest.prop([fc.anything()])(
    'arbitrary values never throw and give references or an unrecognized result',
    (payload) => {
      const references = parseDistributionWebhookPayload(payload);
      expect(Array.isArray(references)).toBe(true);
      expectCleanDistributionReferences(references);
      expect(typeof isDistributionEnvelope(payload)).toBe('boolean');
      const parsed = parseRegistryWebhookPayload(payload);
      if (parsed !== undefined) {
        expect(Array.isArray(parsed.references)).toBe(true);
      }
    },
  );

  fcTest.prop([envelopeLike], { numRuns: 300 })(
    'envelope-shaped payloads never throw and every image is free of whitespace and control characters',
    (payload) => {
      const references = parseDistributionWebhookPayload(payload);
      expectCleanDistributionReferences(references);
      if (references.length > 0) {
        expect(isDistributionEnvelope(payload)).toBe(true);
      }
      const keys = references.map((reference) =>
        JSON.stringify([reference.image, reference.tag, reference.digest]),
      );
      expect(new Set(keys).size).toBe(keys.length);
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    },
  );

  fcTest.prop([fc.array(eventLike, { minLength: 1, maxLength: 6 })], { numRuns: 300 })(
    'only manifest push events produce references',
    (events) => {
      const references = parseDistributionWebhookPayload({ events });
      const pushCount = events.filter((event) => event.action === 'push').length;
      expect(references.length).toBeLessThanOrEqual(pushCount);
      if (pushCount === 0) {
        expect(references).toEqual([]);
      }
      const withoutPush = events.map((event) => ({
        ...event,
        action: event.action === 'push' ? 'pull' : event.action,
      }));
      expect(parseDistributionWebhookPayload({ events: withoutPush })).toEqual([]);
    },
  );

  fcTest.prop([
    fc.constantFrom('pull', 'delete', 'mount', 'PUSH', 'Push', 'push ', ' push', 'repository'),
    fc.stringMatching(/^[a-z0-9]{1,8}(\/[a-z0-9]{1,8}){0,2}$/),
    fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,20}$/),
  ])('an event whose action is not exactly push yields nothing', (action, repository, tag) => {
    const payload = { events: [{ action, target: { repository, tag } }] };
    expect(parseDistributionWebhookPayload(payload)).toEqual([]);
    expect(isDistributionEnvelope(payload)).toBe(action.trim() !== '');
  });

  fcTest.prop([
    fc.stringMatching(/^[a-z0-9]{1,8}(\/[a-z0-9]{1,8}){0,2}$/),
    maybe(fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,20}$/)),
    maybe(fc.stringMatching(/^sha256:[a-f0-9]{64}$/)),
    maybe(fc.constantFrom('registry.example.com', 'localhost:5000', 'reg-1.example.com:443')),
    fc.constantFrom('', ' ', '\t', '\n'),
  ])(
    'a well-formed push round-trips image, tag and digest',
    (repository, tag, digest, host, pad) => {
      const references = parseDistributionWebhookPayload({
        events: [
          {
            action: 'push',
            target: {
              repository: `${pad}${repository}${pad}`,
              ...(tag === undefined ? {} : { tag }),
              ...(digest === undefined ? {} : { digest }),
            },
            ...(host === undefined ? {} : { request: { host } }),
          },
        ],
      });
      expect(references).toEqual([
        {
          image: host ? `${host}/${repository}` : repository,
          tag: tag ?? '',
          ...(digest ? { digest } : {}),
          ...(host ? {} : { hostless: true }),
        },
      ]);
    },
  );

  fcTest.prop([fc.string({ maxLength: 30 }), fc.string({ maxLength: 20 }), hostLike, urlLike])(
    'whitespace and control characters in the repository, host or url never reach an image',
    (repository, tag, host, url) => {
      const references = parseDistributionWebhookPayload({
        events: [
          { action: 'push', target: { repository, tag, url }, request: { host } },
          { action: 'push', target: { repository: `a${repository}b`, tag, url } },
        ],
      });
      for (const reference of references) {
        expect(reference.image).not.toMatch(WHITESPACE_OR_CONTROL);
      }
    },
  );

  fcTest.prop([fc.integer({ min: 1, max: 200 }), fc.integer({ min: 0, max: 40 })])(
    'wide and deeply nested envelopes parse without throwing',
    (width, depth) => {
      let nested: unknown = 'leaf';
      for (let level = 0; level < depth; level += 1) {
        nested = { nested, list: [nested] };
      }
      const events = Array.from({ length: width }, (_unused, index) => ({
        action: 'push',
        target: { repository: `app${index % 7}`, tag: `t${index % 5}`, extra: nested },
        extra: nested,
      }));
      const references = parseDistributionWebhookPayload({ events, extra: nested });
      expect(references.length).toBeLessThanOrEqual(35);
      expectCleanDistributionReferences(references);
    },
  );

  it('survives a hostile __proto__ envelope without polluting prototypes', () => {
    const hostile = JSON.parse(
      '{"__proto__":{"polluted":true},"events":[{"action":"push","__proto__":{"polluted":true},"target":{"repository":"a/b","tag":"t","__proto__":{"polluted":true}}}]}',
    );
    expect(parseDistributionWebhookPayload(hostile)).toEqual([
      { image: 'a/b', tag: 't', hostless: true },
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
