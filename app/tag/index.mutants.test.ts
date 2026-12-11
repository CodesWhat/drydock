import log from '../log/index.js';
import * as semver from './index.js';

describe('parse of numeric multi-segment tags', () => {
  test('a v-prefixed four segment tag keeps its numbers', () => {
    expect(semver.parse('v1.2.3.4')?.version).toBe('1.2.3-4');
    expect(semver.parse('1.2.3.4.5')?.version).toBe('1.2.3-4.5');
  });
});

describe('transform pattern length limit', () => {
  test('a pattern of exactly the maximum length still compiles', () => {
    const pattern = 'a'.repeat(1024);
    expect(semver.transform(`${pattern} => b`, pattern)).toBe('b');
  });

  test('one character over the maximum length is refused and logged', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      expect(() => semver.transform(`${'a'.repeat(1025)} => b`, 'a')).toThrow(
        'Regex pattern exceeds maximum length of 1024 characters',
      );
      expect(warn).toHaveBeenCalledWith('Regex pattern exceeds maximum length of 1024 characters');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('transform formulas', () => {
  test('a formula without a separator leaves the tag alone', () => {
    expect(semver.transform('^v', 'v1.0')).toBe('v1.0');
    expect(semver.transform('v', 'v1.0')).toBe('v1.0');
  });

  test('a tag the pattern does not match is returned untouched', () => {
    expect(semver.transform('^zzz(.+)$ => $1', 'abc')).toBe('abc');
    expect(semver.transform('^zzz$ => fixed', 'abc')).toBe('abc');
  });

  test('placeholders with more than one digit address the matching group', () => {
    const groups = '^(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)$';
    expect(semver.transform(`${groups} => $10-$1`, 'abcdefghij')).toBe('j-a');
  });

  test('a placeholder without a matching group becomes empty', () => {
    expect(semver.transform('^(a)$ => x$2y$1', 'a')).toBe('xya');
  });

  test('an unexpected failure falls back to the tag and is logged with the formula', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const debug = vi.spyOn(log, 'debug').mockImplementation(() => {});
    try {
      expect(semver.transform(5 as unknown as string, 'v1.2.3')).toBe('v1.2.3');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Error when applying transform function [5]'),
      );
      expect(debug).toHaveBeenCalledWith(expect.any(TypeError));
    } finally {
      warn.mockRestore();
      debug.mockRestore();
    }
  });
});
