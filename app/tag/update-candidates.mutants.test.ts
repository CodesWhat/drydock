import { describe, expect, test } from 'vitest';

import { computeUpdateCandidates } from './update-candidates.js';

describe('computeUpdateCandidates mutation guards', () => {
  test('treats zero-padded segments as their numeric value', () => {
    // 007 is the same minor as 7, so 1.007.1 is a patch update rather than a minor one.
    expect(computeUpdateCandidates(['2.0.0', '1.007.1'], '1.7.0', undefined)).toStrictEqual({
      major: { tag: '2.0.0', semverDiff: 'major' },
      patch: { tag: '1.007.1', semverDiff: 'patch' },
    });
    // 0010 is the same major as 10, so it is not a major update from 10.x.
    expect(computeUpdateCandidates(['0010.1.0', '10.2.0'], '10.1.0', undefined)).toStrictEqual({
      minor: { tag: '10.2.0', semverDiff: 'minor' },
      patch: { tag: '0010.1.0', semverDiff: 'patch' },
    });
  });

  test('a zero segment is lower than any positive segment, in both directions', () => {
    // Running 1.0.0: a candidate 0.x is older, so only the real major remains.
    expect(computeUpdateCandidates(['2.0.0', '0.9.0'], '1.0.0', undefined)).toBeUndefined();
    // Running 0.5.0: 1.0.0 is a major update, 0.6.0 a minor one.
    expect(computeUpdateCandidates(['1.0.0', '0.6.0'], '0.5.0', undefined)).toStrictEqual({
      major: { tag: '1.0.0', semverDiff: 'major' },
      minor: { tag: '0.6.0', semverDiff: 'minor' },
    });
    // Zero minor equal to running zero minor is a patch.
    expect(computeUpdateCandidates(['2.0.0', '1.0.3'], '1.0.0', undefined)).toStrictEqual({
      major: { tag: '2.0.0', semverDiff: 'major' },
      patch: { tag: '1.0.3', semverDiff: 'patch' },
    });
  });

  test('compares segments by numeric value, not by string length or order', () => {
    // 9 < 10: a shorter digit string is the lower number.
    expect(computeUpdateCandidates(['2.0.0', '1.9.0'], '1.10.0', undefined)).toBeUndefined();
    expect(computeUpdateCandidates(['10.0.0', '1.0.0'], '9.0.0', undefined)).toBeUndefined();
    // 10 > 9: a longer digit string is the higher number.
    expect(computeUpdateCandidates(['10.0.0', '9.1.0'], '9.0.0', undefined)).toStrictEqual({
      major: { tag: '10.0.0', semverDiff: 'major' },
      minor: { tag: '9.1.0', semverDiff: 'minor' },
    });
    // Same length compares digit by digit.
    expect(computeUpdateCandidates(['2.0.0', '1.12.0'], '1.19.0', undefined)).toBeUndefined();
    expect(computeUpdateCandidates(['2.0.0', '1.29.0'], '1.19.0', undefined)).toStrictEqual({
      major: { tag: '2.0.0', semverDiff: 'major' },
      minor: { tag: '1.29.0', semverDiff: 'minor' },
    });
  });

  test('drops candidates with a lower major', () => {
    expect(computeUpdateCandidates(['2.0.0', '0.9.0'], '1.0.0', undefined)).toBeUndefined();
    expect(computeUpdateCandidates(['3.0.0', '1.5.0'], '2.1.0', undefined)).toBeUndefined();
  });

  test('drops candidates with the same major and a lower minor', () => {
    expect(computeUpdateCandidates(['2.0.0', '1.2.9'], '1.5.0', undefined)).toBeUndefined();
  });

  test('keeps the first, highest candidate for each update type', () => {
    expect(
      computeUpdateCandidates(
        ['3.1.0', '3.0.0', '1.2.5', '1.2.3', '1.4.0', '1.3.0'],
        '1.2.0',
        undefined,
      ),
    ).toStrictEqual({
      major: { tag: '3.1.0', semverDiff: 'major' },
      patch: { tag: '1.2.5', semverDiff: 'patch' },
      minor: { tag: '1.4.0', semverDiff: 'minor' },
    });
  });

  test('skips tags that have no numeric version without ending the scan', () => {
    expect(
      computeUpdateCandidates(['latest', '2.0.0', 'edge', '1.4.0'], '1.2.0', undefined),
    ).toStrictEqual({
      major: { tag: '2.0.0', semverDiff: 'major' },
      minor: { tag: '1.4.0', semverDiff: 'minor' },
    });
  });

  test('returns nothing when the running tag has no numeric version', () => {
    expect(computeUpdateCandidates(['2.0.0', '1.4.0'], 'latest', undefined)).toBeUndefined();
  });

  test('a missing segment counts as zero', () => {
    // Running "2" has no minor or patch, so 2.0.1 is a patch and 2.1 a minor.
    expect(computeUpdateCandidates(['2.1', '2.0.1'], '2', undefined)).toStrictEqual({
      minor: { tag: '2.1', semverDiff: 'minor' },
      patch: { tag: '2.0.1', semverDiff: 'patch' },
    });
    // A candidate with no minor ties the running minor.
    expect(computeUpdateCandidates(['4', '3.0.2'], '3.0.1', undefined)).toStrictEqual({
      major: { tag: '4', semverDiff: 'major' },
      patch: { tag: '3.0.2', semverDiff: 'patch' },
    });
  });

  test('a known digest for a tag with no digest value adds no digest key', () => {
    const result = computeUpdateCandidates(['3.0.0', '2.3.5'], '2.3.4', undefined, {
      tag: '3.0.0',
    });

    expect(result).toStrictEqual({
      major: { tag: '3.0.0', semverDiff: 'major' },
      patch: { tag: '2.3.5', semverDiff: 'patch' },
    });
  });

  test('a known digest is attached to its own tag and no other', () => {
    const result = computeUpdateCandidates(['3.0.0', '2.3.5'], '2.3.4', undefined, {
      tag: '2.3.5',
      digest: 'sha256:feed',
    });

    expect(result).toStrictEqual({
      major: { tag: '3.0.0', semverDiff: 'major' },
      patch: { tag: '2.3.5', digest: 'sha256:feed', semverDiff: 'patch' },
    });
  });

  test('a known digest without a matching tag attaches to nothing', () => {
    const result = computeUpdateCandidates(['3.0.0', '2.3.5'], '2.3.4', undefined, {
      digest: 'sha256:feed',
    });

    expect(result).toStrictEqual({
      major: { tag: '3.0.0', semverDiff: 'major' },
      patch: { tag: '2.3.5', semverDiff: 'patch' },
    });
  });

  test('applies the tag transform to the running tag and the candidates', () => {
    expect(
      computeUpdateCandidates(['v3.0.0', 'v2.3.5'], 'v2.3.4', '^v(\\d+\\.\\d+\\.\\d+) => $1'),
    ).toStrictEqual({
      major: { tag: 'v3.0.0', semverDiff: 'major' },
      patch: { tag: 'v2.3.5', semverDiff: 'patch' },
    });
  });
});
