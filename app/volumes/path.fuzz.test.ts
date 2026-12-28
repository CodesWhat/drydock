import path from 'node:path';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { VolumeBrowserError } from './errors.js';
import { normalizeVolumePath, VOLUME_ROOT } from './path.js';

const MAX_PATH_LENGTH = 4096;

function outcome(raw: unknown): ReturnType<typeof normalizeVolumePath> | VolumeBrowserError {
  try {
    return normalizeVolumePath(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(VolumeBrowserError);
    return error as VolumeBrowserError;
  }
}

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// A malformed escape elsewhere in the value stops the decode, so the encoded
// forms are only expected to be caught when the whole value decodes.
function decodes(value: string): boolean {
  try {
    decodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

function hasDotDotSegment(value: string): boolean {
  return value.split('/').includes('..');
}

const segment = fc.oneof(
  fc.constantFrom(
    '..',
    '.',
    '',
    'a',
    'etc',
    '%2e%2e',
    '%2E%2e',
    '%252e%252e',
    '%2e',
    '%00',
    '%2f',
    '%5c',
    '..\\',
    'a\\b',
    '\0',
    'é',
    '日本',
    '😀',
    '\ud800',
    '%',
    '%zz',
  ),
  fc.string({ unit: 'binary', maxLength: 12 }),
);

const structuredPath = fc
  .tuple(fc.array(segment, { maxLength: 10 }), fc.boolean(), fc.boolean())
  .map(([parts, leadingSlash, trailingSlash]) => {
    const joined = parts.join('/');
    return `${leadingSlash ? '/' : ''}${joined}${trailingSlash ? '/' : ''}`;
  });

const anyPathInput = fc.oneof(
  { weight: 4, arbitrary: structuredPath },
  { weight: 2, arbitrary: fc.string({ unit: 'binary', maxLength: 300 }) },
  { weight: 1, arbitrary: fc.string({ unit: 'binary-ascii', minLength: 4000, maxLength: 4200 }) },
);

describe('volume path fuzz tests', () => {
  it('keeps the documented examples', () => {
    expect(normalizeVolumePath('/etc/passwd').absolute).toBe('/v/etc/passwd');
    expect(normalizeVolumePath(undefined).relative).toBe('/');
  });

  fcTest.prop([anyPathInput])(
    'normalization throws the typed error or stays inside the volume root',
    (raw) => {
      const result = outcome(raw);
      if (result instanceof VolumeBrowserError) {
        expect(result.status).toBe(400);
        expect(result.reason).toBe('invalid-path');
        return;
      }
      expect(result.relative.startsWith('/')).toBe(true);
      expect(result.relative).not.toContain('\0');
      expect(result.absolute === VOLUME_ROOT || result.absolute.startsWith(`${VOLUME_ROOT}/`)).toBe(
        true,
      );
      const resolved = path.posix.resolve(VOLUME_ROOT, `.${result.relative}`);
      expect(resolved === VOLUME_ROOT || resolved.startsWith(`${VOLUME_ROOT}/`)).toBe(true);
      expect(resolved).toBe(result.absolute);
    },
  );

  fcTest.prop([anyPathInput])(
    'an accepted path has no .. or . segment, no empty segment and no trailing slash',
    (raw) => {
      const result = outcome(raw);
      if (result instanceof VolumeBrowserError) {
        return;
      }
      expect(hasDotDotSegment(result.relative)).toBe(false);
      expect(hasDotDotSegment(decodeOnce(result.relative))).toBe(false);
      if (result.relative !== '/') {
        const segments = result.relative.slice(1).split('/');
        expect(segments.every((part) => part !== '' && part !== '.')).toBe(true);
        expect(result.name).toBe(segments[segments.length - 1]);
      } else {
        expect(result.name).toBe('');
      }
    },
  );

  fcTest.prop([anyPathInput])('normalizing an accepted path again gives the same result', (raw) => {
    const first = outcome(raw);
    if (first instanceof VolumeBrowserError) {
      return;
    }
    expect(normalizeVolumePath(first.relative)).toEqual(first);
  });

  // Right at the length bound, with and without the leading slash the
  // normalizer adds, so an accepted path can never become too long to accept.
  fcTest.prop([fc.integer({ min: MAX_PATH_LENGTH - 3, max: MAX_PATH_LENGTH + 3 }), fc.boolean()])(
    'a path at the length bound is rejected or stable',
    (length, leadingSlash) => {
      const raw = `${leadingSlash ? '/' : ''}${'a'.repeat(length - (leadingSlash ? 1 : 0))}`;
      const first = outcome(raw);
      if (first instanceof VolumeBrowserError) {
        return;
      }
      expect(normalizeVolumePath(first.relative)).toEqual(first);
    },
  );

  fcTest.prop([
    fc.array(segment, { maxLength: 4 }),
    fc.constantFrom('..', '%2e%2e', '%2E%2E', '%2e.', '.%2e'),
    fc.array(segment, { maxLength: 4 }),
    fc.boolean(),
  ])(
    'a .. segment, raw or percent-encoded once, is always rejected',
    (before, dots, after, abs) => {
      const raw = `${abs ? '/' : ''}${[...before, dots, ...after].join('/')}`;
      fc.pre(raw.length <= MAX_PATH_LENGTH && decodes(raw));
      const result = outcome(raw);
      expect(result).toBeInstanceOf(VolumeBrowserError);
      expect((result as VolumeBrowserError).reason).toBe('invalid-path');
    },
  );

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 40 }), fc.string({ maxLength: 40 })])(
    'a NUL byte, raw or percent-encoded, is always rejected',
    (before, after) => {
      for (const nul of ['\0', '%00']) {
        const raw = `${before}${nul}${after}`;
        if (nul === '\0' || decodes(raw)) {
          expect(outcome(raw)).toBeInstanceOf(VolumeBrowserError);
        }
      }
    },
  );

  fcTest.prop([fc.anything()])(
    'a non-string input is rejected with the typed error, never a raw one',
    (raw) => {
      fc.pre(typeof raw !== 'string' && raw !== undefined);
      const result = outcome(raw);
      expect(result).toBeInstanceOf(VolumeBrowserError);
      expect((result as VolumeBrowserError).reason).toBe('invalid-path');
    },
  );
});
