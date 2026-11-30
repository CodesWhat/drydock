import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it, vi } from 'vitest';
import parse from '../util/parse-image-name.js';

vi.mock('../log/index.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
  },
}));

import {
  getImageReferenceCandidates,
  getImageReferenceCandidatesFromPattern,
  getImgsetSpecificity,
} from '../watchers/providers/docker/docker-helpers.js';
import { buildImageReference, cleanRegistryUrl } from './image-reference.js';

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

const domainLabel = fc.stringMatching(/^[a-z0-9]{1,10}$/);
const domain = fc
  .tuple(
    domainLabel,
    domainLabel,
    fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
  )
  .map(([host, tld, port]) => `${host}.${tld}${port === undefined ? '' : `:${port}`}`);
const pathSegment = fc
  .tuple(
    fc.stringMatching(/^[a-z0-9]{1,8}$/),
    fc.array(
      fc
        .tuple(fc.constantFrom('.', '_', '-'), fc.stringMatching(/^[a-z0-9]{1,4}$/))
        .map((p) => p.join('')),
      { maxLength: 2 },
    ),
  )
  .map(([head, rest]) => head + rest.join(''));
const imagePath = fc.array(pathSegment, { minLength: 1, maxLength: 3 }).map((s) => s.join('/'));
const tag = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,30}$/);
const digest = fc.stringMatching(/^[0-9a-f]{64}$/).map((hex) => `sha256:${hex}`);

describe('image reference fuzz tests', () => {
  it('builds a tagged and a digest reference', () => {
    expect(buildImageReference('https://ghcr.io/v2', 'a/b', '1.0')).toBe('ghcr.io/a/b:1.0');
    expect(buildImageReference('https://ghcr.io/v2', 'a/b', 'sha256:abc')).toBe(
      'ghcr.io/a/b@sha256:abc',
    );
  });

  fcTest.prop([fc.string(), fc.string(), fc.string()])(
    'buildImageReference and cleanRegistryUrl never throw',
    (url, name, tagOrDigest) => {
      const cleaned = cleanRegistryUrl(url);
      expect(typeof cleaned).toBe('string');
      expect(cleaned).not.toMatch(/^https?:\/\//);
      expect(cleaned).not.toMatch(/\/v2\/?$/);
      const reference = buildImageReference(url, name, tagOrDigest);
      expect(reference).toBe(
        `${cleaned}/${name}${tagOrDigest.includes(':') ? '@' : ':'}${tagOrDigest}`,
      );
    },
  );

  fcTest.prop([
    domain,
    imagePath,
    tag,
    fc.constantFrom('http', 'https'),
    fc.constantFrom('/v2', '/v2/'),
  ])('a built tag reference parses back into its parts', (host, path, tagValue, scheme, suffix) => {
    const reference = buildImageReference(`${scheme}://${host}${suffix}`, path, tagValue);
    const parsed = parse(reference);
    expect(parsed.domain).toBe(host);
    expect(parsed.path).toBe(path);
    expect(parsed.tag).toBe(tagValue);
    expect(parsed.digest).toBeUndefined();
  });

  fcTest.prop([domain, imagePath, digest])(
    'a built digest reference parses back into its parts',
    (host, path, digestValue) => {
      const parsed = parse(buildImageReference(`https://${host}/v2`, path, digestValue));
      expect(parsed.domain).toBe(host);
      expect(parsed.path).toBe(path);
      expect(parsed.digest).toBe(digestValue);
    },
  );

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 200 })])(
    'parse never throws an untyped error and never pollutes Object.prototype',
    (input) => {
      try {
        const parsed = parse(input);
        expect(typeof parsed).toBe('object');
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
      }
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    },
  );

  fcTest.prop([
    fc.option(fc.string({ unit: 'binary' }), { nil: undefined }),
    fc.option(fc.string({ unit: 'binary' }), { nil: undefined }),
  ])(
    'getImageReferenceCandidates never throws and returns lowercase non-empty strings',
    (path, host) => {
      const candidates = getImageReferenceCandidates(path, host);
      expect(Array.isArray(candidates)).toBe(true);
      for (const candidate of candidates) {
        expect(candidate).not.toBe('');
        expect(candidate).toBe(candidate.toLowerCase());
      }
      expect(new Set(candidates).size).toBe(candidates.length);
    },
  );

  fcTest.prop([fc.anything(), fc.anything()])(
    'getImageReferenceCandidates tolerates non-string arguments',
    (path, host) => {
      expect(() =>
        getImageReferenceCandidates(path as string | undefined, host as string | undefined),
      ).not.toThrow();
    },
  );

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 200 })])(
    'getImageReferenceCandidatesFromPattern never throws',
    (pattern) => {
      expect(Array.isArray(getImageReferenceCandidatesFromPattern(pattern))).toBe(true);
    },
  );

  fcTest.prop([domain, imagePath])(
    'an imgset pattern naming an image exactly always matches that image',
    (host, path) => {
      const parsedImage = parse(`${host}/${path}:1.0`);
      expect(getImgsetSpecificity(`${host}/${path}`, parsedImage)).toBeGreaterThan(0);
      expect(getImgsetSpecificity(path, parsedImage)).toBeGreaterThan(0);
    },
  );

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 100 }), fc.anything()])(
    'getImgsetSpecificity never throws and answers -1 or a length',
    (pattern, parsedImage) => {
      const specificity = getImgsetSpecificity(
        pattern,
        parsedImage as Parameters<typeof getImgsetSpecificity>[1],
      );
      expect(Number.isInteger(specificity)).toBe(true);
      expect(specificity).toBeGreaterThanOrEqual(-1);
    },
  );
});
