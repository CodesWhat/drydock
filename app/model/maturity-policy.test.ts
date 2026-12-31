import { describe, expect, test } from 'vitest';
import {
  DEFAULT_MATURITY_MIN_AGE_DAYS,
  daysToMs,
  getMaturityStartMs,
  getUpdateAgeMs,
  isMaturityGatePending,
  MATURITY_MIN_AGE_DAYS_MAX,
  MATURITY_MIN_AGE_DAYS_MIN,
  MS_PER_DAY,
  maturityMinAgeDaysToMilliseconds,
  normalizeMaturityMode,
  parseMaturityMinAgeDays,
  resolveCandidateMaturityAge,
  resolveMaturityClock,
  resolveMaturityMinAgeDays,
} from './maturity-policy.js';

describe('model/maturity-policy', () => {
  test('exports canonical maturity bounds and defaults', () => {
    expect(DEFAULT_MATURITY_MIN_AGE_DAYS).toBe(7);
    expect(MATURITY_MIN_AGE_DAYS_MIN).toBe(1);
    expect(MATURITY_MIN_AGE_DAYS_MAX).toBe(365);
  });

  test('exports day-millisecond helpers', () => {
    expect(MS_PER_DAY).toBe(86_400_000);
    expect(daysToMs(1)).toBe(86_400_000);
    expect(daysToMs(7)).toBe(604_800_000);
    expect(maturityMinAgeDaysToMilliseconds(7)).toBe(604_800_000);
  });

  test.each([
    [1, 1],
    [7, 7],
    [365, 365],
    ['21', 21],
    [0, undefined],
    [366, undefined],
    [3.5, undefined],
    [Number.NaN, undefined],
    [Number.POSITIVE_INFINITY, undefined],
    [undefined, undefined],
  ])('parses maturity min age days (%s)', (value, expected) => {
    expect(parseMaturityMinAgeDays(value)).toBe(expected);
  });

  test('resolves invalid values to a valid fallback default', () => {
    expect(resolveMaturityMinAgeDays(undefined)).toBe(DEFAULT_MATURITY_MIN_AGE_DAYS);
    expect(resolveMaturityMinAgeDays(366)).toBe(DEFAULT_MATURITY_MIN_AGE_DAYS);
    expect(resolveMaturityMinAgeDays(0, 21)).toBe(21);
    expect(resolveMaturityMinAgeDays(0, 999)).toBe(DEFAULT_MATURITY_MIN_AGE_DAYS);
  });

  test.each([
    ['all', 'all'],
    ['mature', 'mature'],
    ['  ALL ', 'all'],
    [' Mature ', 'mature'],
    ['fresh', undefined],
    [undefined, undefined],
  ])('normalizes maturity modes (%s)', (value, expected) => {
    expect(normalizeMaturityMode(value)).toBe(expected);
  });
});

describe('candidate maturity minimum age', () => {
  const labels = {
    'dd.updatePolicy.maturityMinAgeDaysPatch': '2',
    'dd.updatePolicy.maturityMinAgeDaysMinor': '10',
    'dd.updatePolicy.maturityMinAgeDaysMajor': '30',
  };
  const base = {
    labels,
    updatePolicy: { maturityMode: 'mature' as const, maturityMinAgeDays: 7 },
    updatePolicySources: { maturityMinAgeDays: 'group' as const },
  };

  test.each([
    ['patch', 2],
    ['minor', 10],
    ['major', 30],
  ] as const)('uses the %s tag label ahead of a group default', (semverDiff, minAgeDays) => {
    expect(
      resolveCandidateMaturityAge({ ...base, updateKind: { kind: 'tag', semverDiff } }),
    ).toEqual({
      minAgeDays,
      source: 'label',
    });
  });

  test.each([
    { kind: 'digest', semverDiff: 'patch' },
    { kind: 'tag', semverDiff: 'unknown' },
    { kind: 'tag', semverDiff: 'prerelease' },
    { kind: 'unknown' },
  ] as const)('falls back to the general age for %j', (updateKind) => {
    expect(resolveCandidateMaturityAge({ ...base, updateKind })).toEqual({
      minAgeDays: 7,
      source: 'group',
    });
  });

  test.each([undefined, '', '0', '366', '2.5', 'bad'])(
    'falls back when the matching label is absent or invalid (%s)',
    (value) => {
      const container = {
        ...base,
        labels: { ...labels, 'dd.updatePolicy.maturityMinAgeDaysPatch': value },
        updateKind: { kind: 'tag', semverDiff: 'patch' } as const,
      };
      expect(resolveCandidateMaturityAge(container)).toEqual({ minAgeDays: 7, source: 'group' });
    },
  );

  test('prefers a UI/API age override, including a legacy flat policy', () => {
    const updateKind = { kind: 'tag', semverDiff: 'major' } as const;
    expect(
      resolveCandidateMaturityAge({
        ...base,
        updateKind,
        updatePolicySources: { maturityMinAgeDays: 'override' },
      }),
    ).toEqual({ minAgeDays: 7, source: 'override' });
    expect(
      resolveCandidateMaturityAge({
        ...base,
        updateKind,
        updatePolicySources: undefined,
      }).minAgeDays,
    ).toBe(7);
    expect(
      resolveCandidateMaturityAge({
        ...base,
        updateKind,
        updatePolicySources: undefined,
        updatePolicyOverrides: { maturityMinAgeDays: 7 },
      }).minAgeDays,
    ).toBe(7);
    expect(
      resolveCandidateMaturityAge({
        ...base,
        updateKind,
        updatePolicySources: undefined,
        updatePolicyOverrides: {},
      }).minAgeDays,
    ).toBe(30);
  });

  test('selects the supplied candidate instead of the primary update kind', () => {
    const container = { ...base, updateKind: { kind: 'tag', semverDiff: 'major' } } as const;
    expect(
      resolveCandidateMaturityAge(container, {
        candidateKind: { kind: 'tag', semverDiff: 'patch' },
      }).minAgeDays,
    ).toBe(2);
  });
});

describe('release-count maturity gate', () => {
  const now = Date.parse('2026-08-20T00:00:00Z');
  const candidate = (ageDays: number, earlierReleases?: number, fallbackDays?: number) => ({
    updateDetectedAt: new Date(now - daysToMs(ageDays)).toISOString(),
    updatePolicy: {
      maturityMode: 'mature' as const,
      maturityMinAgeDays: 5,
      maturitySkipReleases: 2,
      ...(fallbackDays !== undefined ? { maturityReleaseFallbackDays: fallbackDays } : {}),
    },
    result: {
      ...(earlierReleases !== undefined
        ? { releaseMaturity: { version: '2026.8.2', family: '2026.8', earlierReleases } }
        : {}),
    },
  });

  test('holds an old enough update until the release count is met', () => {
    expect(isMaturityGatePending(candidate(6, 1), now)).toBe(true);
    expect(isMaturityGatePending(candidate(6, 2), now)).toBe(false);
  });

  test('does not let release count bypass the existing day gate', () => {
    expect(isMaturityGatePending(candidate(4, 2), now)).toBe(true);
    expect(isMaturityGatePending(candidate(5, 2), now)).toBe(false);
  });

  test('holds unknown evidence, including reports from older agents', () => {
    expect(isMaturityGatePending(candidate(90), now)).toBe(true);
  });

  test('allows an explicit age escape without accelerating the day gate', () => {
    expect(isMaturityGatePending(candidate(9, 0, 10), now)).toBe(true);
    expect(isMaturityGatePending(candidate(10, 0, 10), now)).toBe(false);
    expect(isMaturityGatePending(candidate(10, undefined, 10), now)).toBe(false);
    expect(isMaturityGatePending(candidate(3, 0, 2), now)).toBe(true);
    expect(isMaturityGatePending(candidate(5, 0, 2), now)).toBe(false);
  });

  test('zero skip count and all mode preserve their existing behavior', () => {
    const noCountGate = candidate(6);
    noCountGate.updatePolicy.maturitySkipReleases = 0;
    expect(isMaturityGatePending(noCountGate, now)).toBe(false);
    expect(
      isMaturityGatePending({ ...candidate(0), updatePolicy: { maturityMode: 'all' } }, now),
    ).toBe(false);
  });

  test('fallback requires a known clock and respects publishedAt trust', () => {
    const missingClock = { ...candidate(10, 0, 10), updateDetectedAt: undefined };
    expect(isMaturityGatePending(missingClock, now)).toBe(true);
    const untrustedPublish = {
      ...candidate(6, 0, 10),
      result: {
        publishedAt: new Date(now - daysToMs(20)).toISOString(),
        publishedAtTrusted: false,
      },
    };
    expect(isMaturityGatePending(untrustedPublish, now)).toBe(true);
    expect(
      isMaturityGatePending(
        {
          ...untrustedPublish,
          result: { ...untrustedPublish.result, publishedAtTrusted: true },
        },
        now,
      ),
    ).toBe(false);
  });
});

describe('channel history maturity gate (COMM-558-HISTORY)', () => {
  const now = Date.parse('2026-11-20T00:00:00Z');
  const channelCandidate = (ageDays: number, successors?: number, fallbackDays?: number) => ({
    updateDetectedAt: new Date(now - daysToMs(ageDays)).toISOString(),
    updatePolicy: {
      maturityMode: 'mature' as const,
      maturityMinAgeDays: 5,
      maturitySkipReleases: 3,
      ...(fallbackDays !== undefined ? { maturityReleaseFallbackDays: fallbackDays } : {}),
    },
    result: {
      ...(successors !== undefined ? { channelMaturity: { successors } } : {}),
    },
  });

  test('holds the head until enough digests have been observed since the one in use', () => {
    expect(isMaturityGatePending(channelCandidate(6, 2), now)).toBe(true);
    expect(isMaturityGatePending(channelCandidate(6, 3), now)).toBe(false);
  });

  test('a burst of digests never skips the day gate on the head', () => {
    expect(isMaturityGatePending(channelCandidate(0.2, 4), now)).toBe(true);
    expect(isMaturityGatePending(channelCandidate(4, 40), now)).toBe(true);
    expect(isMaturityGatePending(channelCandidate(5, 4), now)).toBe(false);
  });

  test('a cold start holds with no evidence and only the age fallback releases it', () => {
    expect(isMaturityGatePending(channelCandidate(90), now)).toBe(true);
    expect(isMaturityGatePending(channelCandidate(9, 0, 10), now)).toBe(true);
    expect(isMaturityGatePending(channelCandidate(10, 0, 10), now)).toBe(false);
  });

  test('version-family evidence wins, so a tag is never counted twice', () => {
    const familyBehind = {
      ...channelCandidate(6, 9),
      result: {
        releaseMaturity: { earlierReleases: 1 },
        channelMaturity: { successors: 9 },
      },
    };
    expect(isMaturityGatePending(familyBehind, now)).toBe(true);
  });
});

describe('getMaturityStartMs', () => {
  const NOW = new Date('2026-04-23T12:00:00.000Z').getTime();

  test('returns undefined when both updateDetectedAt and publishedAt are missing', () => {
    expect(getMaturityStartMs({})).toBeUndefined();
    expect(getMaturityStartMs({ result: {} })).toBeUndefined();
  });

  test('returns detectedAt when publishedAtTrusted is false or absent', () => {
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    expect(getMaturityStartMs({ updateDetectedAt: detectedAt })).toBe(Date.parse(detectedAt));

    expect(
      getMaturityStartMs({
        updateDetectedAt: detectedAt,
        result: {
          publishedAt: new Date(NOW - daysToMs(10)).toISOString(),
          publishedAtTrusted: false,
        },
      }),
    ).toBe(Date.parse(detectedAt));

    expect(
      getMaturityStartMs({
        updateDetectedAt: detectedAt,
        result: { publishedAt: new Date(NOW - daysToMs(10)).toISOString() },
      }),
    ).toBe(Date.parse(detectedAt));
  });

  test('returns publishedAt when trusted and earlier than detectedAt', () => {
    const publishedAt = new Date(NOW - daysToMs(10)).toISOString();
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    const result = getMaturityStartMs({
      updateDetectedAt: detectedAt,
      result: { publishedAt, publishedAtTrusted: true },
    });
    expect(result).toBe(Date.parse(publishedAt));
  });

  test('returns detectedAt when trusted publishedAt is later than detectedAt', () => {
    const publishedAt = new Date(NOW - daysToMs(3)).toISOString();
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    const result = getMaturityStartMs({
      updateDetectedAt: detectedAt,
      result: { publishedAt, publishedAtTrusted: true },
    });
    expect(result).toBe(Date.parse(detectedAt));
  });

  test('clamps future publishedAt and falls back to detectedAt', () => {
    const futurePublishedAt = new Date(NOW + daysToMs(1)).toISOString();
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const result = getMaturityStartMs({
        updateDetectedAt: detectedAt,
        result: { publishedAt: futurePublishedAt, publishedAtTrusted: true },
      });
      expect(result).toBe(Date.parse(detectedAt));
    } finally {
      vi.useRealTimers();
    }
  });

  test('returns trusted publishedAt when detectedAt is missing', () => {
    const publishedAt = new Date(NOW - daysToMs(10)).toISOString();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const result = getMaturityStartMs({
        result: { publishedAt, publishedAtTrusted: true },
      });
      expect(result).toBe(Date.parse(publishedAt));
    } finally {
      vi.useRealTimers();
    }
  });

  test('falls back to detectedAt when publishedAtTrusted is true but publishedAt is absent', () => {
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    const result = getMaturityStartMs({
      updateDetectedAt: detectedAt,
      result: { publishedAtTrusted: true }, // no publishedAt → || '' → NaN → falls back
    });
    expect(result).toBe(Date.parse(detectedAt));
  });

  test('returns undefined when only trusted publishedAt is future and detectedAt is missing', () => {
    const futurePublishedAt = new Date(NOW + daysToMs(1)).toISOString();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const result = getMaturityStartMs({
        result: { publishedAt: futurePublishedAt, publishedAtTrusted: true },
      });
      expect(result).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test('injectable nowMs governs future-date guard without fake timers', () => {
    const pastNow = new Date('2026-01-01T00:00:00.000Z').getTime();
    // publishedAt is in the future relative to pastNow → rejected → falls back to detectedAt
    const futurePublishedAt = new Date('2026-06-01T00:00:00.000Z').toISOString();
    const detectedAt = new Date('2025-12-01T00:00:00.000Z').toISOString();
    expect(
      getMaturityStartMs(
        {
          updateDetectedAt: detectedAt,
          result: { publishedAt: futurePublishedAt, publishedAtTrusted: true },
        },
        pastNow,
      ),
    ).toBe(Date.parse(detectedAt));

    // Default-arg path: with real Date.now() a past publishedAt is accepted
    const pastPublishedAt = new Date(Date.now() - daysToMs(5)).toISOString();
    expect(
      getMaturityStartMs({ result: { publishedAt: pastPublishedAt, publishedAtTrusted: true } }),
    ).toBe(Date.parse(pastPublishedAt));
  });
});

describe('resolveMaturityClock', () => {
  const NOW = new Date('2026-04-23T12:00:00.000Z').getTime();

  test('returns startMs=undefined and source=undefined when nothing resolves', () => {
    expect(resolveMaturityClock({})).toEqual({ startMs: undefined, source: undefined });
    expect(resolveMaturityClock({ result: {} })).toEqual({
      startMs: undefined,
      source: undefined,
    });
  });

  test('trusted publishedAt wins over a later detectedAt', () => {
    const publishedAt = new Date(NOW - daysToMs(10)).toISOString();
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    expect(
      resolveMaturityClock(
        { updateDetectedAt: detectedAt, result: { publishedAt, publishedAtTrusted: true } },
        NOW,
      ),
    ).toEqual({ startMs: Date.parse(publishedAt), source: 'publishedAt' });
  });

  test('detectedAt wins the tie-break when it is earlier than trusted publishedAt', () => {
    const publishedAt = new Date(NOW - daysToMs(3)).toISOString();
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    expect(
      resolveMaturityClock(
        { updateDetectedAt: detectedAt, result: { publishedAt, publishedAtTrusted: true } },
        NOW,
      ),
    ).toEqual({ startMs: Date.parse(detectedAt), source: 'detectedAt' });
  });

  test('untrusted publishedAt is ignored in favor of detectedAt', () => {
    const publishedAt = new Date(NOW - daysToMs(10)).toISOString();
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    expect(
      resolveMaturityClock(
        { updateDetectedAt: detectedAt, result: { publishedAt, publishedAtTrusted: false } },
        NOW,
      ),
    ).toEqual({ startMs: Date.parse(detectedAt), source: 'detectedAt' });
    expect(
      resolveMaturityClock({ updateDetectedAt: detectedAt, result: { publishedAt } }, NOW),
    ).toEqual({ startMs: Date.parse(detectedAt), source: 'detectedAt' });
  });

  test('future publishedAt is rejected even when trusted, falling back to detectedAt', () => {
    const futurePublishedAt = new Date(NOW + daysToMs(1)).toISOString();
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    expect(
      resolveMaturityClock(
        {
          updateDetectedAt: detectedAt,
          result: { publishedAt: futurePublishedAt, publishedAtTrusted: true },
        },
        NOW,
      ),
    ).toEqual({ startMs: Date.parse(detectedAt), source: 'detectedAt' });
  });

  test('future publishedAt with no detectedAt resolves to nothing', () => {
    const futurePublishedAt = new Date(NOW + daysToMs(1)).toISOString();
    expect(
      resolveMaturityClock(
        { result: { publishedAt: futurePublishedAt, publishedAtTrusted: true } },
        NOW,
      ),
    ).toEqual({ startMs: undefined, source: undefined });
  });

  test('trusted publishedAt alone resolves when detectedAt is missing', () => {
    const publishedAt = new Date(NOW - daysToMs(10)).toISOString();
    expect(
      resolveMaturityClock({ result: { publishedAt, publishedAtTrusted: true } }, NOW),
    ).toEqual({ startMs: Date.parse(publishedAt), source: 'publishedAt' });
  });

  test('defaults nowMs to Date.now() when omitted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
      expect(resolveMaturityClock({ updateDetectedAt: detectedAt })).toEqual({
        startMs: Date.parse(detectedAt),
        source: 'detectedAt',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('falls back to firstSeenAt when updateDetectedAt is absent', () => {
    const firstSeenAt = new Date(NOW - daysToMs(4)).toISOString();
    expect(resolveMaturityClock({ firstSeenAt }, NOW)).toEqual({
      startMs: Date.parse(firstSeenAt),
      source: 'detectedAt',
    });
  });

  test('falls back to firstSeenAt when updateDetectedAt fails to parse', () => {
    const firstSeenAt = new Date(NOW - daysToMs(4)).toISOString();
    expect(resolveMaturityClock({ updateDetectedAt: 'not-a-date', firstSeenAt }, NOW)).toEqual({
      startMs: Date.parse(firstSeenAt),
      source: 'detectedAt',
    });
  });

  test('prefers updateDetectedAt over firstSeenAt when both are present', () => {
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    const firstSeenAt = new Date(NOW - daysToMs(9)).toISOString();
    expect(resolveMaturityClock({ updateDetectedAt: detectedAt, firstSeenAt }, NOW)).toEqual({
      startMs: Date.parse(detectedAt),
      source: 'detectedAt',
    });
  });

  test('firstSeenAt fallback also participates in the trusted-publishedAt tie-break', () => {
    const publishedAt = new Date(NOW - daysToMs(3)).toISOString();
    const firstSeenAt = new Date(NOW - daysToMs(5)).toISOString();
    expect(
      resolveMaturityClock({ firstSeenAt, result: { publishedAt, publishedAtTrusted: true } }, NOW),
    ).toEqual({ startMs: Date.parse(firstSeenAt), source: 'detectedAt' });
  });

  test('getMaturityStartMs is a thin wrapper returning resolveMaturityClock().startMs', () => {
    const scenarios: Array<{
      updateDetectedAt?: string;
      result?: { publishedAt?: string; publishedAtTrusted?: boolean };
    }> = [
      {},
      { updateDetectedAt: new Date(NOW - daysToMs(5)).toISOString() },
      {
        updateDetectedAt: new Date(NOW - daysToMs(5)).toISOString(),
        result: {
          publishedAt: new Date(NOW - daysToMs(10)).toISOString(),
          publishedAtTrusted: true,
        },
      },
      {
        updateDetectedAt: new Date(NOW - daysToMs(5)).toISOString(),
        result: {
          publishedAt: new Date(NOW - daysToMs(3)).toISOString(),
          publishedAtTrusted: true,
        },
      },
    ];
    for (const scenario of scenarios) {
      expect(getMaturityStartMs(scenario, NOW)).toBe(resolveMaturityClock(scenario, NOW).startMs);
    }
  });
});

describe('isMaturityGatePending', () => {
  const NOW = new Date('2026-04-23T12:00:00.000Z').getTime();

  test('returns false when updatePolicy is missing', () => {
    expect(isMaturityGatePending({}, NOW)).toBe(false);
  });

  test('returns false when maturityMode is not mature', () => {
    expect(isMaturityGatePending({ updatePolicy: { maturityMode: 'all' } }, NOW)).toBe(false);
    expect(isMaturityGatePending({ updatePolicy: {} }, NOW)).toBe(false);
  });

  test('returns true when maturityMode is mature and the clock has not resolved', () => {
    expect(isMaturityGatePending({ updatePolicy: { maturityMode: 'mature' } }, NOW)).toBe(true);
  });

  test('returns true while the resolved clock is within the min-age window', () => {
    const updateDetectedAt = new Date(NOW - daysToMs(2)).toISOString();
    expect(
      isMaturityGatePending(
        {
          updateDetectedAt,
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        },
        NOW,
      ),
    ).toBe(true);
  });

  test('returns false once the resolved clock has cleared the min-age window', () => {
    const updateDetectedAt = new Date(NOW - daysToMs(8)).toISOString();
    expect(
      isMaturityGatePending(
        {
          updateDetectedAt,
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        },
        NOW,
      ),
    ).toBe(false);
  });

  test('defaults maturityMinAgeDays to 7 when not provided', () => {
    const updateDetectedAt = new Date(NOW - daysToMs(2)).toISOString();
    expect(
      isMaturityGatePending({ updateDetectedAt, updatePolicy: { maturityMode: 'mature' } }, NOW),
    ).toBe(true);
  });

  test('defaults nowMs to Date.now() when omitted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const updateDetectedAt = new Date(NOW - daysToMs(2)).toISOString();
      expect(
        isMaturityGatePending({
          updateDetectedAt,
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
        }),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('getUpdateAgeMs', () => {
  const NOW = new Date('2026-04-23T12:00:00.000Z').getTime();

  test('returns undefined when neither updateDetectedAt, firstSeenAt, nor a trusted publishedAt resolve', () => {
    expect(getUpdateAgeMs({}, NOW)).toBeUndefined();
    expect(
      getUpdateAgeMs({ result: { publishedAt: 'bogus', publishedAtTrusted: true } }, NOW),
    ).toBeUndefined();
  });

  test('uses a trusted publishedAt earlier than detectedAt', () => {
    const publishedAt = new Date(NOW - daysToMs(10)).toISOString();
    const detectedAt = new Date(NOW - daysToMs(5)).toISOString();
    expect(
      getUpdateAgeMs(
        { updateDetectedAt: detectedAt, result: { publishedAt, publishedAtTrusted: true } },
        NOW,
      ),
    ).toBe(daysToMs(10));
  });

  test('ignores an untrusted publishedAt earlier than detectedAt, uses detectedAt instead', () => {
    const publishedAt = new Date(NOW - daysToMs(45)).toISOString();
    const detectedAt = new Date(NOW - daysToMs(2)).toISOString();
    expect(
      getUpdateAgeMs(
        { updateDetectedAt: detectedAt, result: { publishedAt, publishedAtTrusted: false } },
        NOW,
      ),
    ).toBe(daysToMs(2));
  });

  test('clamps to 0 instead of going negative when nowMs is before the resolved startMs', () => {
    const detectedAt = new Date(NOW + daysToMs(1)).toISOString();
    expect(getUpdateAgeMs({ updateDetectedAt: detectedAt }, NOW)).toBe(0);
  });

  test('defaults nowMs to Date.now() when omitted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const detectedAt = new Date(NOW - daysToMs(3)).toISOString();
      expect(getUpdateAgeMs({ updateDetectedAt: detectedAt })).toBe(daysToMs(3));
    } finally {
      vi.useRealTimers();
    }
  });
});
