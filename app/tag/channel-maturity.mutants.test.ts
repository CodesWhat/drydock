import { describe, expect, test } from 'vitest';
import type { ChannelHistory, ChannelHistoryEntry } from '../store/channel-digest-history.js';
import {
  type ChannelLagPolicy,
  getChannelEntryClockStartMs,
  getChannelLagEvidence,
  getChannelMaturityEvidence,
  selectChannelLagTarget,
} from './channel-maturity.js';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function entry(
  digest: string,
  seq: number,
  firstSeenMs: number,
  extra: Partial<ChannelHistoryEntry> = {},
): ChannelHistoryEntry {
  return {
    digest,
    seq,
    firstSeenAt: iso(firstSeenMs),
    lastSeenAt: iso(firstSeenMs),
    publishedAtTrusted: false,
    ...extra,
  };
}

function history(entries: ChannelHistoryEntry[], headDigest: string): ChannelHistory {
  return {
    channelKey: 'ch',
    headDigest,
    headSeq: Math.max(...entries.map((candidate) => candidate.seq)),
    lastScanAt: iso(NOW),
    entries,
  };
}

describe('getChannelEntryClockStartMs', () => {
  const firstSeen = NOW - 2 * DAY;

  test('ignores a publish date the registry is not trusted for, even an earlier one', () => {
    const candidate = entry('d', 1, firstSeen, {
      publishedAt: iso(NOW - 10 * DAY),
      publishedAtTrusted: false,
    });
    expect(getChannelEntryClockStartMs(candidate, NOW)).toBe(firstSeen);
  });

  test('a trusted earlier publish date wins over first sight', () => {
    const candidate = entry('d', 1, firstSeen, {
      publishedAt: iso(NOW - 10 * DAY),
      publishedAtTrusted: true,
    });
    expect(getChannelEntryClockStartMs(candidate, NOW)).toBe(NOW - 10 * DAY);
  });

  test('a trusted later publish date never delays the clock past first sight', () => {
    const candidate = entry('d', 1, firstSeen, {
      publishedAt: iso(NOW - DAY),
      publishedAtTrusted: true,
    });
    expect(getChannelEntryClockStartMs(candidate, NOW)).toBe(firstSeen);
  });

  test('a trusted entry with no publish date, or an unparseable one, uses first sight', () => {
    expect(
      getChannelEntryClockStartMs(entry('d', 1, firstSeen, { publishedAtTrusted: true }), NOW),
    ).toBe(firstSeen);
    expect(
      getChannelEntryClockStartMs(
        entry('d', 1, firstSeen, { publishedAt: 'not a date', publishedAtTrusted: true }),
        NOW,
      ),
    ).toBe(firstSeen);
  });

  test('a publish date in the future is not trusted to start the clock', () => {
    const futureFirstSeen = NOW + 2 * DAY;
    const candidate = entry('d', 1, futureFirstSeen, {
      publishedAt: iso(NOW + DAY),
      publishedAtTrusted: true,
    });
    expect(getChannelEntryClockStartMs(candidate, NOW)).toBe(futureFirstSeen);
  });

  test('a publish date equal to now is accepted', () => {
    const futureFirstSeen = NOW + 2 * DAY;
    const candidate = entry('d', 1, futureFirstSeen, {
      publishedAt: iso(NOW),
      publishedAtTrusted: true,
    });
    expect(getChannelEntryClockStartMs(candidate, NOW)).toBe(NOW);
  });
});

describe('getChannelMaturityEvidence', () => {
  const entries = [
    entry('a', 1, NOW - 3 * DAY),
    entry('b', 4, NOW - 2 * DAY),
    entry('c', 9, NOW - DAY),
  ];

  test('counts successors by seq distance and omits the anchor when none is given', () => {
    const cold = getChannelMaturityEvidence(history(entries, 'c'), undefined);
    expect(cold).toEqual({
      source: 'channel',
      channel: 'ch',
      successors: 0,
      coldStart: true,
      targetDigest: 'c',
      targetFirstSeenAt: iso(NOW - DAY),
    });
    expect('anchorDigest' in cold).toBe(false);
    const warm = getChannelMaturityEvidence(history(entries, 'c'), 'b');
    expect(warm.successors).toBe(5);
    expect(warm.coldStart).toBe(false);
    expect(warm.anchorDigest).toBe('b');
  });

  test('an anchor the history does not hold is a cold start but keeps the anchor digest', () => {
    const evidence = getChannelMaturityEvidence(history(entries, 'c'), 'zzz');
    expect(evidence.coldStart).toBe(true);
    expect(evidence.successors).toBe(0);
    expect(evidence.anchorDigest).toBe('zzz');
  });
});

describe('selectChannelLagTarget', () => {
  const entries = [
    entry('d1', 1, NOW - 10 * DAY),
    entry('d2', 2, NOW - 8 * DAY),
    entry('d3', 3, NOW - 2 * DAY),
    entry('d4', 4, NOW - HOUR),
  ];
  const lag = (policy: Partial<ChannelLagPolicy>, anchor: string | undefined) =>
    selectChannelLagTarget(
      history(entries, 'd4'),
      anchor,
      { required: 1, minAgeMs: DAY, fallbackMs: 0, ...policy },
      NOW,
    )?.digest;

  test('picks the newest entry that is old enough and has enough followers', () => {
    expect(lag({ required: 1 }, 'd1')).toBe('d3');
    expect(lag({ required: 2 }, 'd1')).toBe('d2');
    expect(lag({ required: 3 }, 'd1')).toBeUndefined();
  });

  test('an entry exactly as old as the day gate qualifies, one a millisecond younger does not', () => {
    expect(lag({ required: 1, minAgeMs: 2 * DAY }, 'd1')).toBe('d3');
    expect(lag({ required: 1, minAgeMs: 2 * DAY + 1 }, 'd1')).toBe('d2');
  });

  test('only considers entries after the anchor', () => {
    expect(lag({ required: 1 }, 'd3')).toBeUndefined();
    expect(lag({ required: 0 }, 'd3')).toBeUndefined();
  });

  test('the day gate applies to the head even with nothing required', () => {
    expect(lag({ required: 0 }, 'd1')).toBe('d3');
  });

  test('an entry exactly at the fallback age qualifies without followers', () => {
    expect(lag({ required: 9, fallbackMs: 2 * DAY }, 'd1')).toBe('d3');
    expect(lag({ required: 9, fallbackMs: 2 * DAY + 1 }, 'd1')).toBe('d2');
  });

  test('a zero fallback is no fallback', () => {
    expect(lag({ required: 9, fallbackMs: 0 }, 'd1')).toBeUndefined();
  });

  test('the fallback never skips the day gate', () => {
    expect(lag({ required: 9, minAgeMs: 3 * DAY, fallbackMs: HOUR }, 'd1')).toBe('d2');
  });

  test('an unknown anchor is picked from every entry by the fallback alone', () => {
    expect(lag({ required: 0, fallbackMs: 2 * DAY }, 'unknown')).toBe('d3');
    expect(lag({ required: 0, fallbackMs: 2 * DAY }, undefined)).toBe('d3');
    expect(lag({ required: 0, fallbackMs: 9 * DAY }, undefined)).toBe('d1');
  });

  test('an unknown anchor with no fallback, or one nothing has reached, has no target', () => {
    expect(lag({ required: 0, fallbackMs: 0 }, 'unknown')).toBeUndefined();
    expect(lag({ required: 0, fallbackMs: 30 * DAY }, 'unknown')).toBeUndefined();
  });

  test('does not reorder the stored history', () => {
    const stored = history(entries, 'd4');
    selectChannelLagTarget(stored, 'd1', { required: 1, minAgeMs: DAY, fallbackMs: 0 }, NOW);
    expect(stored.entries.map((candidate) => candidate.digest)).toEqual(['d1', 'd2', 'd3', 'd4']);
  });
});

describe('getChannelLagEvidence', () => {
  const entries = [
    entry('a', 1, NOW - 5 * DAY),
    entry('b', 2, NOW - 4 * DAY),
    entry('c', 6, NOW - DAY),
  ];

  test('without a target it reports the head and the anchor successors', () => {
    const evidence = getChannelLagEvidence(history(entries, 'c'), 'a', undefined);
    expect(evidence).toMatchObject({
      lag: true,
      headDigest: 'c',
      targetDigest: 'c',
      successors: 5,
      coldStart: false,
    });
  });

  test('with a target it reports the target and the seq distance after it', () => {
    const evidence = getChannelLagEvidence(history(entries, 'c'), 'a', entries[1]);
    expect(evidence).toMatchObject({
      lag: true,
      headDigest: 'c',
      targetDigest: 'b',
      targetFirstSeenAt: iso(NOW - 4 * DAY),
      successors: 4,
    });
  });
});
