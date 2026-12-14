import { describe, expect, test } from 'vitest';

import {
  computeUpdateCandidates,
  stampCandidateFirstSeen,
  type UpdateCandidates,
} from './update-candidates.js';

describe('computeUpdateCandidates', () => {
  test('picks the highest tag per update type', () => {
    const tags = ['3.0.0', '2.5.1', '2.5.0', '2.4.9', '2.3.7', '2.3.6'];
    expect(computeUpdateCandidates(tags, '2.3.4', undefined)).toEqual({
      patch: { tag: '2.3.7', semverDiff: 'patch' },
      minor: { tag: '2.5.1', semverDiff: 'minor' },
      major: { tag: '3.0.0', semverDiff: 'major' },
    });
  });

  test('omits types with no candidate', () => {
    expect(computeUpdateCandidates(['2.4.0', '2.3.5'], '2.3.4', undefined)).toEqual({
      patch: { tag: '2.3.5', semverDiff: 'patch' },
      minor: { tag: '2.4.0', semverDiff: 'minor' },
    });
  });

  test('returns nothing when only one type has a candidate', () => {
    expect(computeUpdateCandidates(['2.3.5', '2.3.6'], '2.3.4', undefined)).toBeUndefined();
  });

  test('attaches a known digest only to the matching tag', () => {
    const result = computeUpdateCandidates(['3.0.0', '2.3.5'], '2.3.4', undefined, {
      tag: '3.0.0',
      digest: 'sha256:abc',
    });
    expect(result?.major).toEqual({ tag: '3.0.0', digest: 'sha256:abc', semverDiff: 'major' });
    expect(result?.patch).toEqual({ tag: '2.3.5', semverDiff: 'patch' });
  });

  test('attaches the known index digest next to the digest, to the matching tag only', () => {
    const result = computeUpdateCandidates(['3.0.0', '2.3.5'], '2.3.4', undefined, {
      tag: '3.0.0',
      digest: 'sha256:abc',
      indexDigest: 'sha256:def',
    });
    expect(result?.major).toEqual({
      tag: '3.0.0',
      digest: 'sha256:abc',
      indexDigest: 'sha256:def',
      semverDiff: 'major',
    });
    expect(result?.patch).toEqual({ tag: '2.3.5', semverDiff: 'patch' });
  });

  test('never records an index digest without the platform digest it belongs to', () => {
    const result = computeUpdateCandidates(['3.0.0', '2.3.5'], '2.3.4', undefined, {
      tag: '3.0.0',
      indexDigest: 'sha256:def',
    });
    expect(result?.major).toEqual({ tag: '3.0.0', semverDiff: 'major' });
  });

  test('attaches the evidence the callback returns to the chosen candidate of each type only', () => {
    const asked: string[] = [];
    const result = computeUpdateCandidates(
      ['3.0.0', '2.3.7', '2.3.6'],
      '2.3.4',
      undefined,
      {},
      (tag) => {
        asked.push(tag);
        return tag === '2.3.7' ? undefined : { version: tag, family: '3', earlierReleases: 2 };
      },
    );
    expect(result?.major).toEqual({
      tag: '3.0.0',
      semverDiff: 'major',
      releaseMaturity: { version: '3.0.0', family: '3', earlierReleases: 2 },
    });
    expect(result?.patch).toEqual({ tag: '2.3.7', semverDiff: 'patch' });
    expect(asked).toEqual(['3.0.0', '2.3.7']);
  });

  test('classifies against the transformed running tag', () => {
    const transform = '^release-(\\d+\\.\\d+\\.\\d+) => $1';
    const result = computeUpdateCandidates(
      ['release-2.4.0', 'release-2.3.5'],
      'release-2.3.4',
      transform,
    );
    expect(result).toEqual({
      minor: { tag: 'release-2.4.0', semverDiff: 'minor' },
      patch: { tag: 'release-2.3.5', semverDiff: 'patch' },
    });
  });

  test('compares segments numerically with leading zeros', () => {
    const result = computeUpdateCandidates(['2.10.0', '2.9.1'], '2.09.0', undefined);
    expect(result).toEqual({
      minor: { tag: '2.10.0', semverDiff: 'minor' },
      patch: { tag: '2.9.1', semverDiff: 'patch' },
    });
  });

  test('rejects shorter and missing candidate segments below the running version', () => {
    expect(computeUpdateCandidates(['2.9.1'], '2.10.0', undefined)).toBeUndefined();
    expect(computeUpdateCandidates(['2'], '2.1.0', undefined)).toBeUndefined();
  });

  test('treats a missing minor segment as zero', () => {
    expect(computeUpdateCandidates(['3', '2.1'], '2', undefined)).toEqual({
      major: { tag: '3', semverDiff: 'major' },
      minor: { tag: '2.1', semverDiff: 'minor' },
    });
  });

  test('skips tags without a numeric version and lower versions', () => {
    expect(
      computeUpdateCandidates(['latest', '1.9.9', '2.2.9'], '2.3.4', undefined),
    ).toBeUndefined();
  });

  test('skips candidates with a lower minor in the same major', () => {
    expect(computeUpdateCandidates(['2.2.9'], '2.3.4', undefined)).toBeUndefined();
  });

  test('returns undefined when the running tag has no version', () => {
    expect(computeUpdateCandidates(['1.0.0'], 'latest', undefined)).toBeUndefined();
  });
});

describe('stampCandidateFirstSeen', () => {
  const NOW = '2026-06-01T12:00:00.000Z';
  const EARLIER = '2026-05-01T00:00:00.000Z';
  const OTHER = '2026-05-15T00:00:00.000Z';
  const DIGEST_A = `sha256:${'a'.repeat(64)}`;
  const DIGEST_B = `sha256:${'b'.repeat(64)}`;

  test('starts a candidate seen for the first time at the current time', () => {
    const next: UpdateCandidates = {
      patch: { tag: '1.2.5', semverDiff: 'patch' },
      minor: { tag: '1.3.0', semverDiff: 'minor' },
    };
    expect(stampCandidateFirstSeen(undefined, next, NOW)).toEqual({
      patch: { tag: '1.2.5', semverDiff: 'patch', firstSeenAt: NOW },
      minor: { tag: '1.3.0', semverDiff: 'minor', firstSeenAt: NOW },
    });
    // The input is left as it was.
    expect(next.patch).not.toHaveProperty('firstSeenAt');
  });

  test('keeps the first sighting of a tag the stored record already had', () => {
    const previous: UpdateCandidates = {
      patch: { tag: '1.2.5', semverDiff: 'patch', firstSeenAt: EARLIER },
      minor: { tag: '1.3.0', semverDiff: 'minor', firstSeenAt: OTHER },
    };
    const next: UpdateCandidates = {
      patch: { tag: '1.2.5', semverDiff: 'patch' },
      minor: { tag: '1.3.1', semverDiff: 'minor' },
    };
    expect(stampCandidateFirstSeen(previous, next, NOW)).toEqual({
      patch: { tag: '1.2.5', semverDiff: 'patch', firstSeenAt: EARLIER },
      minor: { tag: '1.3.1', semverDiff: 'minor', firstSeenAt: NOW },
    });
  });

  test('finds the stored tag under another update type', () => {
    const previous: UpdateCandidates = {
      minor: { tag: '1.3.0', semverDiff: 'minor', firstSeenAt: EARLIER },
    };
    const next: UpdateCandidates = { patch: { tag: '1.3.0', semverDiff: 'patch' } };
    expect(stampCandidateFirstSeen(previous, next, NOW).patch?.firstSeenAt).toBe(EARLIER);
  });

  test('treats a stored record with no first sighting as just seen', () => {
    const previous: UpdateCandidates = { minor: { tag: '1.3.0', semverDiff: 'minor' } };
    const next: UpdateCandidates = { minor: { tag: '1.3.0', semverDiff: 'minor' } };
    expect(stampCandidateFirstSeen(previous, next, NOW).minor?.firstSeenAt).toBe(NOW);
    const empty: UpdateCandidates = {
      minor: { tag: '1.3.0', semverDiff: 'minor', firstSeenAt: '' },
    };
    expect(stampCandidateFirstSeen(empty, next, NOW).minor?.firstSeenAt).toBe(NOW);
  });

  test('restarts the clock when the same tag now points at a different digest', () => {
    const previous: UpdateCandidates = {
      minor: { tag: '1.3.0', digest: DIGEST_A, semverDiff: 'minor', firstSeenAt: EARLIER },
    };
    const moved: UpdateCandidates = {
      minor: { tag: '1.3.0', digest: DIGEST_B, semverDiff: 'minor' },
    };
    expect(stampCandidateFirstSeen(previous, moved, NOW).minor?.firstSeenAt).toBe(NOW);
    const same: UpdateCandidates = {
      minor: { tag: '1.3.0', digest: DIGEST_A, semverDiff: 'minor' },
    };
    expect(stampCandidateFirstSeen(previous, same, NOW).minor?.firstSeenAt).toBe(EARLIER);
  });

  test('keeps the clock when only one side has resolved the digest', () => {
    const withDigest: UpdateCandidates = {
      minor: { tag: '1.3.0', digest: DIGEST_A, semverDiff: 'minor', firstSeenAt: EARLIER },
    };
    const without: UpdateCandidates = { minor: { tag: '1.3.0', semverDiff: 'minor' } };
    expect(stampCandidateFirstSeen(withDigest, without, NOW).minor?.firstSeenAt).toBe(EARLIER);
    const bare: UpdateCandidates = {
      minor: { tag: '1.3.0', semverDiff: 'minor', firstSeenAt: EARLIER },
    };
    const resolved: UpdateCandidates = {
      minor: { tag: '1.3.0', digest: DIGEST_A, semverDiff: 'minor' },
    };
    expect(stampCandidateFirstSeen(bare, resolved, NOW).minor?.firstSeenAt).toBe(EARLIER);
  });

  test('keeps a first sighting the incoming candidate already carries', () => {
    const next: UpdateCandidates = {
      minor: { tag: '1.3.0', semverDiff: 'minor', firstSeenAt: OTHER },
    };
    const previous: UpdateCandidates = {
      minor: { tag: '1.3.0', semverDiff: 'minor', firstSeenAt: EARLIER },
    };
    expect(stampCandidateFirstSeen(previous, next, NOW).minor?.firstSeenAt).toBe(OTHER);
  });
});
