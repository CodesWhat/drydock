import {
  getReleaseMaturityEvidence,
  pickPreferredVersionTag,
  selectVersionPopulation,
} from './version-population.js';

const sources = (...tags: string[]) => tags.map((tag) => ({ tag, versionTag: tag }));

describe('getReleaseMaturityEvidence mutation guards', () => {
  test('trims whitespace around the candidate version', () => {
    expect(getReleaseMaturityEvidence('  1.2.3  ', [])).toEqual({
      version: '1.2.3',
      family: '1',
      earlierReleases: 0,
    });
  });

  test('rejects a candidate with a prefix before the version', () => {
    expect(getReleaseMaturityEvidence('=1.2.3', [])).toBeUndefined();
    expect(getReleaseMaturityEvidence('x1.2.3', [])).toBeUndefined();
  });

  test('ignores source tags with a prefix before the version', () => {
    const evidence = getReleaseMaturityEvidence('1.2.3', sources('=1.2.2', '1.2.1'));
    expect(evidence?.earlierReleases).toBe(1);
  });

  test('trims whitespace around source version tags', () => {
    const evidence = getReleaseMaturityEvidence('1.2.3', sources(' 1.2.2 ', '\t1.1.0\n'));
    expect(evidence?.earlierReleases).toBe(2);
  });

  test('counts distinct earlier releases within the same major family only', () => {
    const evidence = getReleaseMaturityEvidence(
      'v1.2.3',
      sources('1.2.2', 'v1.2.2', '1.1.9', '1.2.3', '1.3.0', '2.0.0', '0.9.9', 'latest'),
    );
    expect(evidence).toEqual({ version: '1.2.3', family: '1', earlierReleases: 2 });
  });

  test('treats a major of exactly 1000 as calendar versioning', () => {
    const evidence = getReleaseMaturityEvidence(
      '1000.5.3',
      sources('1000.5.1', '1000.5.2', '1000.4.9', '1000.6.0'),
    );
    expect(evidence).toEqual({ version: '1000.5.3', family: '1000.5', earlierReleases: 2 });
  });

  test('treats a major just under 1000 as semantic versioning', () => {
    const evidence = getReleaseMaturityEvidence('999.5.3', sources('999.4.9', '999.5.1'));
    expect(evidence).toEqual({ version: '999.5.3', family: '999', earlierReleases: 2 });
  });

  test('returns undefined for a non-concrete candidate', () => {
    expect(getReleaseMaturityEvidence('1.2', [])).toBeUndefined();
    expect(getReleaseMaturityEvidence('1.2.3-rc.1', [])).toBeUndefined();
  });
});

describe('getReleaseMaturityEvidence pattern and parse guards', () => {
  test('accepts multi-digit minor and patch groups and build metadata', () => {
    expect(getReleaseMaturityEvidence('10.12.34', [])).toEqual({
      version: '10.12.34',
      family: '10',
      earlierReleases: 0,
    });
    expect(getReleaseMaturityEvidence('1.2.3+build.5', [])?.version).toBe('1.2.3');
    expect(getReleaseMaturityEvidence('1.2.3+b', [])?.version).toBe('1.2.3');
  });

  test('rejects build metadata with illegal characters', () => {
    expect(getReleaseMaturityEvidence('1.2.3+bad_char', [])).toBeUndefined();
    expect(getReleaseMaturityEvidence('1.2.3+', [])).toBeUndefined();
  });

  test('counts source tags with multi-digit groups and build metadata', () => {
    const evidence = getReleaseMaturityEvidence(
      '1.20.30',
      sources('1.10.20', '1.20.10+build.7', '1.20.29'),
    );
    expect(evidence?.earlierReleases).toBe(3);
  });

  test('parses leading-zero versions loosely for candidate and sources', () => {
    expect(getReleaseMaturityEvidence('01.2.3', sources('01.2.1'))).toEqual({
      version: '1.2.3',
      family: '1',
      earlierReleases: 1,
    });
  });

  test('returns undefined when the candidate cannot be parsed', () => {
    expect(getReleaseMaturityEvidence('99999999999999999999.1.1', [])).toBeUndefined();
  });

  test('counts a v-prefixed source tag', () => {
    expect(getReleaseMaturityEvidence('1.2.3', sources('v1.2.2'))?.earlierReleases).toBe(1);
  });
});

describe('pickPreferredVersionTag mutation guards', () => {
  test('accepts bare numeric versions whose groups have several digits', () => {
    expect(pickPreferredVersionTag(['13.45'])).toBe('13.45');
    expect(pickPreferredVersionTag(['v10.20.30'])).toBe('v10.20.30');
    expect(pickPreferredVersionTag(['1.22'])).toBe('1.22');
  });

  test('rejects coercion-lossy tags', () => {
    expect(pickPreferredVersionTag(['3.11-bullseye'])).toBeNull();
    expect(pickPreferredVersionTag(['2026.8.0.dev202607050315'])).toBeNull();
  });

  test('accepts a loosely parseable tag that is not strictly valid semver', () => {
    expect(pickPreferredVersionTag(['01.2.3+build5'])).toBe('01.2.3+build5');
  });

  test('trims whitespace when recognizing a bare numeric version', () => {
    expect(pickPreferredVersionTag([' 13.4'])).toBe(' 13.4');
  });

  test('trims whitespace when recognizing a bare integer tag', () => {
    expect(pickPreferredVersionTag(['1.43.3', ' 168'])).toBe('1.43.3');
    expect(pickPreferredVersionTag([' 168 ', '1.43.3'])).toBe('1.43.3');
  });

  test('prefers the tag without build metadata on a version tie in either order', () => {
    expect(pickPreferredVersionTag(['v1.43.3', '1.43.3+build.5'])).toBe('v1.43.3');
    expect(pickPreferredVersionTag(['1.43.3+build.5', 'v1.43.3'])).toBe('v1.43.3');
  });

  test('breaks an exact tie lexically regardless of input order', () => {
    expect(pickPreferredVersionTag(['v1.2.3', '1.2.3'])).toBe('1.2.3');
    expect(pickPreferredVersionTag(['1.2.3', 'v1.2.3'])).toBe('1.2.3');
  });

  test('ranks by major then minor then patch', () => {
    expect(pickPreferredVersionTag(['1.9.9', '2.0.0', '1.10.0', '2.0.1', '2.0.0'])).toBe('2.0.1');
    expect(pickPreferredVersionTag(['1.2.3', '1.3.0'])).toBe('1.3.0');
    expect(pickPreferredVersionTag(['1.2.3', '1.2.4'])).toBe('1.2.4');
  });

  test('never lets a bare integer outrank a dotted release', () => {
    expect(pickPreferredVersionTag(['168', '1.43.3'])).toBe('1.43.3');
  });

  test('falls back to the highest integer when the population is integer-only', () => {
    expect(pickPreferredVersionTag(['latest', '167', '168'])).toBe('168');
  });

  test('offers nothing when only prerelease tags sit beside integers', () => {
    expect(pickPreferredVersionTag(['168', '1.44.0-rc.1'])).toBeNull();
  });
});

describe('selectVersionPopulation mutation guards', () => {
  test('returns only the eligible integers when the population is integer-only', () => {
    const all = sources('latest', '10', '11', 'nightly');
    const result = selectVersionPopulation(all, (source) => /^\d+$/.test(source.versionTag));
    expect(result.map((source) => source.tag)).toEqual(['10', '11']);
  });

  test('does not return ineligible integers', () => {
    const all = sources('10', '11');
    const result = selectVersionPopulation(all, (source) => source.tag === '11');
    expect(result.map((source) => source.tag)).toEqual(['11']);
  });

  test('returns an empty pool when a non-integer version signal exists', () => {
    const all = sources('10', '1.44.0-rc.1');
    expect(selectVersionPopulation(all, (source) => source.tag === '10')).toEqual([]);
  });
});
