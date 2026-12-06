import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
  },
}));

import { compileFilterRegex } from './filter-regex.js';
import { transform } from './index.js';

const warn = vi.fn();
const logger = { warn };

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
}

// A small regex grammar both RE2 and JS RegExp agree on.
const atom = fc.constantFrom('a', 'b', 'c', '.', '[ab]', '[^a]', '\\d', '\\w', '1');
const pattern: fc.Arbitrary<string> = fc.letrec((tie) => ({
  re: fc.oneof(
    { depthSize: 'small' },
    atom,
    fc.tuple(tie('re'), fc.constantFrom('*', '+', '?')).map(([re, q]) => `(?:${re})${q}`),
    fc.tuple(tie('re'), tie('re')).map(([a, b]) => `${a}${b}`),
    fc.tuple(tie('re'), tie('re')).map(([a, b]) => `(?:${a}|${b})`),
    tie('re').map((re) => `(${re})`),
  ),
})).re as fc.Arbitrary<string>;
const subject = fc.stringMatching(/^[abc1 ]{0,12}$/);

describe('tag safe regex wrapper fuzz tests', () => {
  it('compiles a simple pattern and rejects an overlong one', () => {
    expect(compileFilterRegex('^v\\d+', logger)?.test('v12')).toBe(true);
    expect(compileFilterRegex('a'.repeat(1025), logger)).toBeNull();
  });

  fcTest.prop([
    fc.string({ unit: 'binary', maxLength: 200 }),
    fc.string({ unit: 'binary', maxLength: 50 }),
  ])('compileFilterRegex never throws, whatever the pattern or subject', (patternText, value) => {
    const compiled = compileFilterRegex(patternText, logger);
    if (compiled !== null) {
      expect(typeof compiled.test(value)).toBe('boolean');
    }
  });

  fcTest.prop([fc.string({ minLength: 1025, maxLength: 1100 })])(
    'compileFilterRegex rejects every pattern past the length bound',
    (patternText) => {
      expect(compileFilterRegex(patternText, logger)).toBeNull();
    },
  );

  fcTest.prop([
    fc.string({ unit: 'binary', maxLength: 60 }),
    fc.string({ unit: 'binary', maxLength: 60 }),
  ])('an escaped literal matches exactly when the subject contains it', (needle, haystack) => {
    const compiled = compileFilterRegex(escapeRegex(needle), logger);
    expect(compiled).not.toBeNull();
    expect(compiled?.test(`${haystack}${needle}`)).toBe(true);
    expect(compiled?.test(haystack)).toBe(haystack.includes(needle));
  });

  fcTest.prop([pattern, subject])(
    'matches agree with the JS RegExp engine on the shared grammar',
    (patternText, value) => {
      const compiled = compileFilterRegex(patternText, logger);
      expect(compiled).not.toBeNull();
      expect(compiled?.test(value)).toBe(new RegExp(patternText).test(value));
    },
  );

  fcTest.prop([
    fc.constantFrom('(a)\\1', '(?=a)', '(?!a)', '(?<=a)b', '(?<!a)b', '\\k<n>', '(?<n>a)\\k<n>'),
  ])(
    'constructs RE2 cannot run (backreferences, lookaround) are rejected, not executed',
    (patternText) => {
      expect(compileFilterRegex(patternText, logger)).toBeNull();
    },
  );

  const catastrophicPatterns = [
    '(a+)+$',
    '(a*)*b',
    '(a|aa)+$',
    '(.*a){12}$',
    '^(([a-z])+.)+[A-Z]([a-z])+$',
  ];
  const assertLinearTime = (patternText: string, length: number) => {
    const compiled = compileFilterRegex(patternText, logger);
    expect(compiled).not.toBeNull();
    const started = performance.now();
    expect(typeof compiled?.test(`${'a'.repeat(length)}!`)).toBe('boolean');
    // Exponential backtracking would take minutes here; the bound only has to
    // separate that from linear time on a loaded CI runner.
    expect(performance.now() - started).toBeLessThan(2_000);
  };

  // 100 runs of up to 20k characters add up on a loaded runner, so the property
  // gets its own generous timeout. The per-match bound above stays tight.
  fcTest.prop([fc.constantFrom(...catastrophicPatterns), fc.integer({ min: 20, max: 20_000 })])(
    'catastrophic-backtracking patterns finish in linear time',
    (patternText, length) => assertLinearTime(patternText, length),
    60_000,
  );

  // Seed 344224447 timed out the property above on a loaded runner. Pinned so
  // that exact run keeps being exercised.
  fcTest.prop([fc.constantFrom(...catastrophicPatterns), fc.integer({ min: 20, max: 20_000 })], {
    seed: 344224447,
  })(
    'catastrophic-backtracking patterns finish in linear time (pinned seed 344224447)',
    (patternText, length) => assertLinearTime(patternText, length),
    60_000,
  );

  it.each(catastrophicPatterns)(
    '%s finishes in linear time at the maximum length',
    (patternText) => {
      assertLinearTime(patternText, 20_000);
    },
  );

  fcTest.prop([
    fc.string({ unit: 'binary', maxLength: 80 }),
    fc.string({ unit: 'binary', maxLength: 40 }),
  ])(
    'transform either returns a string or throws a labelled configuration error',
    (formula, tag) => {
      try {
        expect(typeof transform(formula, tag)).toBe('string');
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/Regex pattern exceeds|Invalid regex pattern/);
      }
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    },
  );

  fcTest.prop([fc.stringMatching(/^[a-z]{1,6}$/), fc.stringMatching(/^[0-9][0-9.]{0,8}$/)])(
    'transform strips a literal prefix and re-wraps captures',
    (prefix, version) => {
      expect(transform(`^${prefix}-(.*)$ => $1`, `${prefix}-${version}`)).toBe(version);
      expect(transform(`^${prefix}-(.*)$ => release-$1-final`, `${prefix}-${version}`)).toBe(
        `release-${version}-final`,
      );
      // No match leaves the tag untouched.
      expect(transform(`^${prefix}-(.*)$ => $1`, `other-${version}`)).toBe(`other-${version}`);
    },
  );

  fcTest.prop([fc.stringMatching(/^[a-z0-9.]{0,20}$/), fc.integer({ min: 0, max: 20 })])(
    'transform replaces capture groups that do not exist with an empty string',
    (tag, group) => {
      const result = transform(`^(.*)$ => [$${group}]`, tag);
      expect(result).toBe(group === 0 ? `[${tag}]` : group === 1 ? `[${tag}]` : '[]');
    },
  );
});
