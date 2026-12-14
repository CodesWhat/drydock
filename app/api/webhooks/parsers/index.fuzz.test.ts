import { createHmac } from 'node:crypto';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { verifyRegistryWebhookSignature } from '../signature.js';
import { parseAcrWebhookPayload } from './acr.js';
import { parseDockerHubWebhookPayload } from './docker-hub.js';
import { parseEcrEventBridgePayload } from './ecr.js';
import { parseGhcrWebhookPayload } from './ghcr.js';
import { parseHarborWebhookPayload } from './harbor.js';
import { parseRegistryWebhookPayload } from './index.js';
import { parseQuayWebhookPayload } from './quay.js';
import { extractImageFromRepositoryUrl, splitSubjectImageAndTag } from './shared.js';

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

const PROVIDERS = ['dockerhub', 'ghcr', 'harbor', 'quay', 'acr', 'ecr', 'distribution'];
const parsers = {
  dockerhub: parseDockerHubWebhookPayload,
  ghcr: parseGhcrWebhookPayload,
  harbor: parseHarborWebhookPayload,
  quay: parseQuayWebhookPayload,
  acr: parseAcrWebhookPayload,
  ecr: parseEcrEventBridgePayload,
} as const;

const imageName = fc.stringMatching(/^[a-z0-9]{1,8}(\/[a-z0-9]{1,8}){0,2}$/);
const tagName = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,20}$/);

function expectCleanReferences(references: { image: string; tag: string }[]) {
  for (const reference of references) {
    expect(typeof reference.image).toBe('string');
    expect(typeof reference.tag).toBe('string');
    expect(reference.image.length).toBeGreaterThan(0);
    expect(reference.tag.length).toBeGreaterThan(0);
    expect(reference.image).toBe(reference.image.trim());
    expect(reference.tag).toBe(reference.tag.trim());
  }
}

/** JSON values sprinkled with the keys the parsers actually read. */
const payloadLikeKeys = [
  'repository',
  'push_data',
  'tag',
  'repo_name',
  'namespace',
  'name',
  'registry_package',
  'package_type',
  'package_version',
  'metadata',
  'container',
  'container_metadata',
  'tags',
  'event_data',
  'resources',
  'resource_url',
  'repo_full_name',
  'updated_tags',
  'docker_url',
  'homepage',
  'eventType',
  'subject',
  'data',
  'target',
  'source',
  'detail-type',
  'detail',
  'action-type',
  'result',
  'repository-name',
  'image-tag',
  '__proto__',
  'constructor',
];
const textLeaf = fc.oneof(
  fc.string({ maxLength: 20 }),
  fc.constantFrom(
    'container',
    'Microsoft.ContainerRegistry.ImagePushed',
    'aws.ecr',
    'ECR Image Action',
    'PUSH',
    'SUCCESS',
  ),
);
const payloadLike: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  node: fc.oneof(
    { depthSize: 'small' },
    textLeaf,
    fc.constant(null),
    fc.integer(),
    fc.array(tie('node'), { maxLength: 3 }),
    fc.dictionary(fc.constantFrom(...payloadLikeKeys), tie('node'), { maxKeys: 5 }),
  ),
})).node;

describe('registry webhook parser fuzz tests', () => {
  it('parses a Docker Hub push', () => {
    expect(
      parseRegistryWebhookPayload({
        push_data: { tag: 'latest' },
        repository: { repo_name: 'library/nginx' },
      }),
    ).toEqual({ provider: 'dockerhub', references: [{ image: 'library/nginx', tag: 'latest' }] });
  });

  fcTest.prop([fc.anything()])(
    'parseRegistryWebhookPayload never throws on arbitrary values',
    (payload) => {
      const result = parseRegistryWebhookPayload(payload);
      if (result !== undefined) {
        expect(PROVIDERS).toContain(result.provider);
        // A distribution envelope with no push is recognized with no references, and a
        // digest-only push has an empty tag; distribution.fuzz.test.ts covers that shape.
        if (result.provider !== 'distribution') {
          expect(result.references.length).toBeGreaterThan(0);
          expectCleanReferences(result.references);
        }
      }
    },
  );

  fcTest.prop([payloadLike], { numRuns: 300 })(
    'every provider parser tolerates payloads shaped like real webhooks',
    (payload) => {
      for (const [provider, parse] of Object.entries(parsers)) {
        const references = parse(payload);
        expect(Array.isArray(references), provider).toBe(true);
        expectCleanReferences(references);
      }
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    },
  );

  fcTest.prop([fc.string({ maxLength: 400 })])(
    'parsers survive raw JSON text and __proto__ payloads without polluting prototypes',
    (text) => {
      const payload = (() => {
        try {
          return JSON.parse(text);
        } catch {
          return undefined;
        }
      })();
      expect(() => parseRegistryWebhookPayload(payload)).not.toThrow();

      const hostile = JSON.parse(
        `{"__proto__":{"polluted":true},"push_data":{"tag":${JSON.stringify(text)}},"repository":{"repo_name":"a/b","__proto__":{"polluted":true}}}`,
      );
      parseRegistryWebhookPayload(hostile);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    },
  );

  fcTest.prop([imageName, tagName, fc.constantFrom('', ' ', '\t', '\n')])(
    'Docker Hub payloads round-trip image and tag, trimming surrounding whitespace',
    (image, tag, pad) => {
      const result = parseRegistryWebhookPayload({
        push_data: { tag: `${pad}${tag}${pad}` },
        repository: { repo_name: `${pad}${image}${pad}` },
      });
      expect(result).toEqual({ provider: 'dockerhub', references: [{ image, tag }] });
    },
  );

  fcTest.prop([imageName, fc.uniqueArray(tagName, { minLength: 1, maxLength: 5 })])(
    'Quay payloads yield one reference per distinct updated tag',
    (repository, tags) => {
      const references = parseQuayWebhookPayload({
        repository,
        updated_tags: [...tags, ...tags],
      });
      expect(references).toEqual(tags.map((tag) => ({ image: repository, tag })));
    },
  );

  fcTest.prop([imageName, tagName])('ECR and ACR events round-trip', (image, tag) => {
    expect(
      parseEcrEventBridgePayload({
        source: 'aws.ecr',
        'detail-type': 'ECR Image Action',
        detail: {
          'action-type': 'PUSH',
          result: 'SUCCESS',
          'repository-name': image,
          'image-tag': tag,
        },
      }),
    ).toEqual([{ image, tag }]);
    expect(
      parseAcrWebhookPayload([
        {
          eventType: 'Microsoft.ContainerRegistry.ImagePushed',
          data: { target: { repository: image, tag } },
        },
        {
          eventType: 'Microsoft.ContainerRegistry.ImageDeleted',
          data: { target: { repository: image, tag } },
        },
      ]),
    ).toEqual([{ image, tag }]);
    expect(
      parseAcrWebhookPayload({
        eventType: 'Microsoft.ContainerRegistry.ImagePushed',
        subject: `${image}:${tag}`,
      }),
    ).toEqual([{ image, tag }]);
  });

  fcTest.prop([imageName, fc.uniqueArray(tagName, { minLength: 1, maxLength: 4 })])(
    'GHCR and Harbor payloads round-trip image and tags',
    (image, tags) => {
      expect(
        parseGhcrWebhookPayload({
          registry_package: {
            package_type: 'CONTAINER',
            name: image,
            package_version: { container_metadata: { tag: { tags } } },
          },
        }),
      ).toEqual(tags.map((tag) => ({ image, tag })));
      expect(
        parseHarborWebhookPayload({
          event_data: {
            repository: { repo_full_name: image },
            resources: tags.map((tag) => ({ tag })),
          },
        }),
      ).toEqual(tags.map((tag) => ({ image, tag })));
    },
  );

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 200 })])(
    'shared URL and subject helpers never throw',
    (value) => {
      const image = extractImageFromRepositoryUrl(value);
      expect(image === undefined || image.length > 0).toBe(true);
      const split = splitSubjectImageAndTag(value);
      if (split !== undefined) {
        expect(split.image).toBe(split.image?.trim());
        expect(split.tag).toBe(split.tag?.trim());
      }
    },
  );
});

describe('registry webhook signature fuzz tests', () => {
  const secret = fc.string({ minLength: 1, maxLength: 40 });
  const body = fc.string({ unit: 'binary', maxLength: 200 });

  fcTest.prop([secret, body, fc.boolean(), fc.boolean()])(
    'a correct HMAC verifies with or without the sha256= prefix and in any case',
    (key, payload, prefixed, upper) => {
      const digest = createHmac('sha256', key).update(payload).digest('hex');
      const signature = `${prefixed ? 'sha256=' : ''}${upper ? digest.toUpperCase() : digest}`;
      expect(verifyRegistryWebhookSignature({ payload, secret: key, signature })).toEqual({
        valid: true,
      });
      expect(
        verifyRegistryWebhookSignature({ payload: Buffer.from(payload), secret: key, signature }),
      ).toEqual({ valid: true });
    },
  );

  fcTest.prop([secret, body, fc.string({ unit: 'binary', maxLength: 200 })])(
    'arbitrary signatures never throw and a wrong one is never valid',
    (key, payload, signature) => {
      const result = verifyRegistryWebhookSignature({ payload, secret: key, signature });
      const expected = createHmac('sha256', key).update(payload).digest('hex');
      const normalized = signature
        .trim()
        .toLowerCase()
        .replace(/^sha256=/, '');
      expect(result.valid).toBe(normalized === expected);
      if (!result.valid) {
        expect(['missing-signature', 'invalid-signature']).toContain(result.reason);
      }
    },
  );

  it('reports a missing secret before looking at the signature', () => {
    expect(verifyRegistryWebhookSignature({ payload: 'x', secret: '', signature: 'abc' })).toEqual({
      valid: false,
      reason: 'missing-secret',
    });
  });
});
