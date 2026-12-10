import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  DEFAULT_MATURITY_MIN_AGE_DAYS,
  getMaturityStartMs,
  getUpdateAgeMs,
  isMaturityGatePending,
  isReleaseMaturityGatePending,
  MS_PER_DAY,
  normalizeMaturityMode,
  parseMaturityMinAgeDays,
  parseMaturityReleaseFallbackDays,
  parseMaturitySkipReleases,
  resolveMaturityClock,
  resolveMaturityMinAgeDays,
  shouldCollectReleaseMaturity,
} from './maturity-policy.js';

const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

describe('maturity count parsers', () => {
  test.each([
    [0, 0],
    [1, 1],
    ['0', 0],
    ['5', 5],
    [' 7 ', 7],
    [100, 100],
  ])('parseMaturitySkipReleases(%j) accepts %j', (input, expected) => {
    expect(parseMaturitySkipReleases(input)).toBe(expected);
  });

  test.each([
    101,
    -1,
    1.5,
    '',
    '   ',
    'abc',
    '1.5',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    true,
    null,
    undefined,
    [5],
    {},
  ])('parseMaturitySkipReleases(%j) rejects', (input) => {
    expect(parseMaturitySkipReleases(input)).toBeUndefined();
  });

  test('the release fallback parser uses a 365 day ceiling', () => {
    expect(parseMaturityReleaseFallbackDays(365)).toBe(365);
    expect(parseMaturityReleaseFallbackDays('365')).toBe(365);
    expect(parseMaturityReleaseFallbackDays(366)).toBeUndefined();
    expect(parseMaturityReleaseFallbackDays(0)).toBe(0);
    expect(parseMaturityReleaseFallbackDays(-1)).toBeUndefined();
    expect(parseMaturityReleaseFallbackDays(true)).toBeUndefined();
  });
});

describe('maturity min age parsing', () => {
  test('accepts 1 through 365 and nothing else', () => {
    expect(parseMaturityMinAgeDays(1)).toBe(1);
    expect(parseMaturityMinAgeDays(365)).toBe(365);
    expect(parseMaturityMinAgeDays('30')).toBe(30);
    expect(parseMaturityMinAgeDays(0)).toBeUndefined();
    expect(parseMaturityMinAgeDays(366)).toBeUndefined();
    expect(parseMaturityMinAgeDays(2.5)).toBeUndefined();
    expect(parseMaturityMinAgeDays('abc')).toBeUndefined();
  });

  test('resolve falls back to the given fallback, then to the default', () => {
    expect(resolveMaturityMinAgeDays(14)).toBe(14);
    expect(resolveMaturityMinAgeDays(undefined)).toBe(DEFAULT_MATURITY_MIN_AGE_DAYS);
    expect(resolveMaturityMinAgeDays(undefined, 3)).toBe(3);
    expect(resolveMaturityMinAgeDays(0, 3)).toBe(3);
    expect(resolveMaturityMinAgeDays(undefined, 0)).toBe(DEFAULT_MATURITY_MIN_AGE_DAYS);
  });

  test('normalizeMaturityMode trims and lowercases', () => {
    expect(normalizeMaturityMode(' MATURE ')).toBe('mature');
    expect(normalizeMaturityMode('All')).toBe('all');
    expect(normalizeMaturityMode('soon')).toBeUndefined();
    expect(normalizeMaturityMode(5)).toBeUndefined();
  });
});

describe('shouldCollectReleaseMaturity', () => {
  test.each([
    [{ updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 } }, true],
    [{ updatePolicy: { maturityMode: 'mature', maturitySkipReleases: '2' } }, true],
    [{ updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 0 } }, false],
    [{ updatePolicy: { maturityMode: 'mature' } }, false],
    [{ updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 'abc' } }, false],
    [{ updatePolicy: { maturityMode: 'all', maturitySkipReleases: 2 } }, false],
    [{ updatePolicy: { maturitySkipReleases: 2 } }, false],
    [{}, false],
  ])('%j -> %j', (container, expected) => {
    expect(shouldCollectReleaseMaturity(container as never)).toBe(expected);
  });
});

describe('resolveMaturityClock', () => {
  const published = NOW - 3 * MS_PER_DAY;

  test('trusted publishedAt wins over a later detection', () => {
    expect(
      resolveMaturityClock(
        {
          updateDetectedAt: iso(published + 1000),
          result: { publishedAt: iso(published), publishedAtTrusted: true },
        },
        NOW,
      ),
    ).toStrictEqual({ startMs: published, source: 'publishedAt' });
  });

  test('an earlier detection beats the trusted publishedAt', () => {
    expect(
      resolveMaturityClock(
        {
          updateDetectedAt: iso(published - 1000),
          result: { publishedAt: iso(published), publishedAtTrusted: true },
        },
        NOW,
      ),
    ).toStrictEqual({ startMs: published - 1000, source: 'detectedAt' });
  });

  test('a detection at exactly the publish time keeps publishedAt as the source', () => {
    expect(
      resolveMaturityClock(
        {
          updateDetectedAt: iso(published),
          result: { publishedAt: iso(published), publishedAtTrusted: true },
        },
        NOW,
      ),
    ).toStrictEqual({ startMs: published, source: 'publishedAt' });
  });

  test('a publishedAt exactly at now is used', () => {
    expect(
      resolveMaturityClock({ result: { publishedAt: iso(NOW), publishedAtTrusted: true } }, NOW),
    ).toStrictEqual({ startMs: NOW, source: 'publishedAt' });
  });

  test('a publishedAt in the future is ignored', () => {
    expect(
      resolveMaturityClock(
        {
          updateDetectedAt: iso(NOW - 1000),
          result: { publishedAt: iso(NOW + 1), publishedAtTrusted: true },
        },
        NOW,
      ),
    ).toStrictEqual({ startMs: NOW - 1000, source: 'detectedAt' });
  });

  test('an untrusted publishedAt is ignored', () => {
    expect(
      resolveMaturityClock(
        { updateDetectedAt: iso(NOW - 1000), result: { publishedAt: iso(published) } },
        NOW,
      ),
    ).toStrictEqual({ startMs: NOW - 1000, source: 'detectedAt' });
  });

  test('a trusted but unparseable publishedAt falls back to detection', () => {
    expect(
      resolveMaturityClock(
        {
          updateDetectedAt: iso(NOW - 1000),
          result: { publishedAt: 'nope', publishedAtTrusted: true },
        },
        NOW,
      ),
    ).toStrictEqual({ startMs: NOW - 1000, source: 'detectedAt' });
    expect(
      resolveMaturityClock(
        { updateDetectedAt: iso(NOW - 1000), result: { publishedAtTrusted: true } },
        NOW,
      ),
    ).toStrictEqual({ startMs: NOW - 1000, source: 'detectedAt' });
  });

  test('firstSeenAt backs up a missing or unparseable updateDetectedAt', () => {
    expect(resolveMaturityClock({ firstSeenAt: iso(NOW - 5000) }, NOW)).toStrictEqual({
      startMs: NOW - 5000,
      source: 'detectedAt',
    });
    expect(
      resolveMaturityClock({ updateDetectedAt: 'garbage', firstSeenAt: iso(NOW - 5000) }, NOW),
    ).toStrictEqual({ startMs: NOW - 5000, source: 'detectedAt' });
  });

  test('updateDetectedAt wins over firstSeenAt', () => {
    expect(
      resolveMaturityClock(
        { updateDetectedAt: iso(NOW - 1000), firstSeenAt: iso(NOW - 5000) },
        NOW,
      ),
    ).toStrictEqual({ startMs: NOW - 1000, source: 'detectedAt' });
  });

  test('no usable timestamp gives no clock', () => {
    expect(resolveMaturityClock({}, NOW)).toStrictEqual({ startMs: undefined, source: undefined });
    expect(resolveMaturityClock({ updateDetectedAt: '', firstSeenAt: 'x' }, NOW)).toStrictEqual({
      startMs: undefined,
      source: undefined,
    });
  });

  test('getMaturityStartMs and getUpdateAgeMs follow the resolved clock', () => {
    const container = { updateDetectedAt: iso(NOW - 4000) };
    expect(getMaturityStartMs(container, NOW)).toBe(NOW - 4000);
    expect(getUpdateAgeMs(container, NOW)).toBe(4000);
    expect(getUpdateAgeMs({ updateDetectedAt: iso(NOW + 4000) }, NOW)).toBe(0);
    expect(getUpdateAgeMs({}, NOW)).toBeUndefined();
  });

  describe('with the system clock', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    test('nowMs defaults to Date.now()', () => {
      expect(
        resolveMaturityClock({ result: { publishedAt: iso(NOW), publishedAtTrusted: true } }),
      ).toStrictEqual({
        startMs: NOW,
        source: 'publishedAt',
      });
      expect(getUpdateAgeMs({ updateDetectedAt: iso(NOW - 1500) })).toBe(1500);
      expect(getMaturityStartMs({ updateDetectedAt: iso(NOW - 1500) })).toBe(NOW - 1500);
      expect(
        isMaturityGatePending({
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 1 },
          updateDetectedAt: iso(NOW - MS_PER_DAY + 1),
        }),
      ).toBe(true);
      expect(
        isMaturityGatePending({
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 1 },
          updateDetectedAt: iso(NOW - MS_PER_DAY),
        }),
      ).toBe(false);
      expect(
        isReleaseMaturityGatePending({
          updatePolicy: {
            maturityMode: 'mature',
            maturitySkipReleases: 1,
            maturityReleaseFallbackDays: 1,
          },
          updateDetectedAt: iso(NOW - MS_PER_DAY + 1),
        }),
      ).toBe(true);
    });
  });
});

describe('isMaturityGatePending', () => {
  const policy = (extra: Record<string, unknown> = {}) => ({
    maturityMode: 'mature' as const,
    maturityMinAgeDays: 3,
    ...extra,
  });

  test('is never pending outside mature mode', () => {
    expect(isMaturityGatePending({ updatePolicy: { maturityMode: 'all' } }, NOW)).toBe(false);
    expect(isMaturityGatePending({}, NOW)).toBe(false);
  });

  test('is pending when there is no clock', () => {
    expect(isMaturityGatePending({ updatePolicy: policy() }, NOW)).toBe(true);
  });

  test('is pending one millisecond short of the minimum age and clear at exactly the minimum', () => {
    const minAgeMs = 3 * MS_PER_DAY;
    expect(
      isMaturityGatePending(
        { updatePolicy: policy(), updateDetectedAt: iso(NOW - minAgeMs + 1) },
        NOW,
      ),
    ).toBe(true);
    expect(
      isMaturityGatePending({ updatePolicy: policy(), updateDetectedAt: iso(NOW - minAgeMs) }, NOW),
    ).toBe(false);
  });

  test('uses the default minimum age when none is configured', () => {
    const minAgeMs = DEFAULT_MATURITY_MIN_AGE_DAYS * MS_PER_DAY;
    const container = (age: number) => ({
      updatePolicy: { maturityMode: 'mature' as const },
      updateDetectedAt: iso(NOW - age),
    });
    expect(isMaturityGatePending(container(minAgeMs - 1), NOW)).toBe(true);
    expect(isMaturityGatePending(container(minAgeMs), NOW)).toBe(false);
  });

  test('an old enough update is still pending while the release gate holds', () => {
    const container = {
      updatePolicy: policy({ maturitySkipReleases: 2 }),
      updateDetectedAt: iso(NOW - 10 * MS_PER_DAY),
      result: { releaseMaturity: { earlierReleases: 1 } },
    };
    expect(isMaturityGatePending(container, NOW)).toBe(true);
    expect(
      isMaturityGatePending(
        { ...container, result: { releaseMaturity: { earlierReleases: 2 } } },
        NOW,
      ),
    ).toBe(false);
  });
});

describe('isReleaseMaturityGatePending', () => {
  const policy = (extra: Record<string, unknown> = {}) => ({
    maturityMode: 'mature' as const,
    maturitySkipReleases: 2,
    ...extra,
  });

  test('is off outside mature mode even when skip releases is set', () => {
    expect(
      isReleaseMaturityGatePending(
        { updatePolicy: { maturityMode: 'all', maturitySkipReleases: 3 } },
        NOW,
      ),
    ).toBe(false);
    expect(isReleaseMaturityGatePending({ updatePolicy: { maturitySkipReleases: 3 } }, NOW)).toBe(
      false,
    );
  });

  test('is off when no releases are required', () => {
    expect(isReleaseMaturityGatePending({ updatePolicy: { maturityMode: 'mature' } }, NOW)).toBe(
      false,
    );
    expect(
      isReleaseMaturityGatePending({ updatePolicy: policy({ maturitySkipReleases: 0 }) }, NOW),
    ).toBe(false);
  });

  test('is pending with no result and no fallback', () => {
    expect(isReleaseMaturityGatePending({ updatePolicy: policy() }, NOW)).toBe(true);
    expect(isReleaseMaturityGatePending({ updatePolicy: policy(), result: {} }, NOW)).toBe(true);
  });

  test('counts earlier releases against the requirement, boundary inclusive', () => {
    const at = (earlierReleases: number) => ({
      updatePolicy: policy(),
      result: { releaseMaturity: { earlierReleases } },
    });
    expect(isReleaseMaturityGatePending(at(1), NOW)).toBe(true);
    expect(isReleaseMaturityGatePending(at(2), NOW)).toBe(false);
    expect(isReleaseMaturityGatePending(at(3), NOW)).toBe(false);
  });

  test('falls back to channel successors when there is no release evidence', () => {
    const at = (successors: number) => ({
      updatePolicy: policy(),
      result: { channelMaturity: { successors } },
    });
    expect(isReleaseMaturityGatePending(at(1), NOW)).toBe(true);
    expect(isReleaseMaturityGatePending(at(2), NOW)).toBe(false);
  });

  test('release evidence wins over channel history', () => {
    expect(
      isReleaseMaturityGatePending(
        {
          updatePolicy: policy(),
          result: { releaseMaturity: { earlierReleases: 0 }, channelMaturity: { successors: 9 } },
        },
        NOW,
      ),
    ).toBe(true);
  });

  test('a non-integer observed count never satisfies the requirement', () => {
    expect(
      isReleaseMaturityGatePending(
        { updatePolicy: policy(), result: { releaseMaturity: { earlierReleases: 2.5 } } },
        NOW,
      ),
    ).toBe(true);
  });

  test('the fallback window releases the gate once the update is old enough, boundary inclusive', () => {
    const container = (age: number) => ({
      updatePolicy: policy({ maturityReleaseFallbackDays: 5 }),
      updateDetectedAt: iso(NOW - age),
    });
    expect(isReleaseMaturityGatePending(container(5 * MS_PER_DAY - 1), NOW)).toBe(true);
    expect(isReleaseMaturityGatePending(container(5 * MS_PER_DAY), NOW)).toBe(false);
  });

  test('a fallback window with no clock keeps the gate closed', () => {
    expect(
      isReleaseMaturityGatePending(
        { updatePolicy: policy({ maturityReleaseFallbackDays: 5 }) },
        NOW,
      ),
    ).toBe(true);
  });

  test('observed releases beat an elapsed fallback window in either direction', () => {
    expect(
      isReleaseMaturityGatePending(
        {
          updatePolicy: policy({ maturityReleaseFallbackDays: 5 }),
          updateDetectedAt: iso(NOW - MS_PER_DAY),
          result: { releaseMaturity: { earlierReleases: 2 } },
        },
        NOW,
      ),
    ).toBe(false);
  });
});
