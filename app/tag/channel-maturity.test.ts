import type { ChannelHistory, ChannelHistoryEntry } from '../store/channel-digest-history.js';
import {
  getChannelEntryClockStartMs,
  getChannelLagEvidence,
  getChannelMaturityEvidence,
  selectChannelLagTarget,
} from './channel-maturity.js';

function entry(digest: string, seq: number, firstSeenAt = '2026-11-01T00:00:00.000Z') {
  return {
    digest,
    seq,
    firstSeenAt,
    lastSeenAt: firstSeenAt,
    publishedAtTrusted: false,
  } as ChannelHistoryEntry;
}

function history(
  entries: ChannelHistoryEntry[],
  headDigest: string,
  headSeq: number,
): ChannelHistory {
  return { channelKey: 'ch', headDigest, headSeq, lastScanAt: '2026-11-05T00:00:00.000Z', entries };
}

describe('tag/channel-maturity', () => {
  test('counts the distinct digests observed after the one the container runs', () => {
    const evidence = getChannelMaturityEvidence(
      history(
        [entry('d1', 1), entry('d2', 2), entry('d3', 3, '2026-11-03T00:00:00.000Z')],
        'd3',
        3,
      ),
      'd1',
    );

    expect(evidence).toEqual({
      source: 'channel',
      channel: 'ch',
      anchorDigest: 'd1',
      successors: 2,
      coldStart: false,
      targetDigest: 'd3',
      targetFirstSeenAt: '2026-11-03T00:00:00.000Z',
    });
  });

  test('a container on the head has no successors', () => {
    const evidence = getChannelMaturityEvidence(
      history([entry('d1', 1), entry('d2', 2)], 'd2', 2),
      'd2',
    );

    expect(evidence.successors).toBe(0);
    expect(evidence.coldStart).toBe(false);
  });

  test('counts by seq distance, so entries pruned between the anchor and the head still count', () => {
    const evidence = getChannelMaturityEvidence(
      history([entry('d1', 1), entry('d8', 8), entry('d9', 9)], 'd9', 9),
      'd1',
    );

    expect(evidence.successors).toBe(8);
  });

  test('a rollback of the head does not hide the digests observed since the anchor', () => {
    const evidence = getChannelMaturityEvidence(
      history([entry('d1', 1), entry('d2', 2), entry('d3', 3)], 'd2', 2),
      'd1',
    );

    expect(evidence).toMatchObject({ successors: 2, targetDigest: 'd2' });
  });

  test('an anchor the history never saw is a cold start with no count', () => {
    const evidence = getChannelMaturityEvidence(
      history([entry('d1', 1), entry('d2', 2)], 'd2', 2),
      'unseen',
    );

    expect(evidence).toMatchObject({ successors: 0, coldStart: true, anchorDigest: 'unseen' });
  });

  test('a container with no known digest is a cold start and carries no anchor', () => {
    const evidence = getChannelMaturityEvidence(history([entry('d1', 1)], 'd1', 1), undefined);

    expect(evidence).toMatchObject({ successors: 0, coldStart: true });
    expect(evidence).not.toHaveProperty('anchorDigest');
  });
});

describe('tag/channel-maturity lag semantics', () => {
  const DAY = 86_400_000;
  const NOW = Date.parse('2026-11-20T00:00:00.000Z');
  const seen = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();
  const POLICY = { required: 3, minAgeMs: 5 * DAY, fallbackMs: 0 };

  // d1 is the running digest; d2..d6 followed it, d6 is the head.
  const tautulli = () =>
    history(
      [
        entry('d1', 1, seen(30)),
        entry('d2', 2, seen(12)),
        entry('d3', 3, seen(9)),
        entry('d4', 4, seen(6)),
        entry('d5', 5, seen(1)),
        entry('d6', 6, seen(0.1)),
      ],
      'd6',
      6,
    );

  test('picks the newest digest with enough digests after it that has aged past the day gate', () => {
    // d3 has d4, d5, d6 after it (3) and is 9 days old. d4 has two after it.
    expect(selectChannelLagTarget(tautulli(), 'd1', POLICY, NOW)?.digest).toBe('d3');
  });

  test('a burst of same-day digests does not release a young target', () => {
    const burst = history(
      [
        entry('d1', 1, seen(30)),
        entry('d2', 2, seen(0.4)),
        entry('d3', 3, seen(0.3)),
        entry('d4', 4, seen(0.2)),
        entry('d5', 5, seen(0.1)),
      ],
      'd5',
      5,
    );

    expect(selectChannelLagTarget(burst, 'd1', POLICY, NOW)).toBeUndefined();
  });

  test('never moves the container to a digest older than the one it runs', () => {
    expect(selectChannelLagTarget(tautulli(), 'd4', POLICY, NOW)).toBeUndefined();
    expect(selectChannelLagTarget(tautulli(), 'd6', POLICY, NOW)).toBeUndefined();
  });

  test('the age fallback qualifies an aged digest whatever follows it, and the day gate still applies', () => {
    const slow = history([entry('d1', 1, seen(40)), entry('d2', 2, seen(20))], 'd2', 2);
    const withFallback = { ...POLICY, fallbackMs: 14 * DAY };

    expect(selectChannelLagTarget(slow, 'd1', POLICY, NOW)).toBeUndefined();
    expect(selectChannelLagTarget(slow, 'd1', withFallback, NOW)?.digest).toBe('d2');
    expect(
      selectChannelLagTarget(slow, 'd1', { ...withFallback, minAgeMs: 30 * DAY }, NOW),
    ).toBeUndefined();
  });

  test('a cold start has no position to count from, so only the fallback picks a target', () => {
    const cold = history([entry('d1', 1, seen(40)), entry('d2', 2, seen(20))], 'd2', 2);

    expect(selectChannelLagTarget(cold, 'unseen', POLICY, NOW)).toBeUndefined();
    expect(selectChannelLagTarget(cold, undefined, POLICY, NOW)).toBeUndefined();
    expect(
      selectChannelLagTarget(cold, 'unseen', { ...POLICY, fallbackMs: 14 * DAY }, NOW)?.digest,
    ).toBe('d2');
  });

  test('measures a digest from a trusted publish date when the registry saw it earlier', () => {
    const published = {
      ...entry('d1', 1, seen(1)),
      publishedAt: seen(10),
      publishedAtTrusted: true,
    } as ChannelHistoryEntry;

    expect(getChannelEntryClockStartMs(published, NOW)).toBe(NOW - 10 * DAY);
    expect(getChannelEntryClockStartMs({ ...published, publishedAtTrusted: false }, NOW)).toBe(
      NOW - 1 * DAY,
    );
    expect(getChannelEntryClockStartMs({ ...published, publishedAt: seen(-2) }, NOW)).toBe(
      NOW - 1 * DAY,
    );
    expect(getChannelEntryClockStartMs({ ...published, publishedAt: 'not a date' }, NOW)).toBe(
      NOW - 1 * DAY,
    );
    expect(getChannelEntryClockStartMs({ ...published, publishedAt: undefined }, NOW)).toBe(
      NOW - 1 * DAY,
    );
    // Drydock saw it earlier than the registry says it was published: the earlier wins.
    expect(getChannelEntryClockStartMs({ ...published, firstSeenAt: seen(12) }, NOW)).toBe(
      NOW - 12 * DAY,
    );
  });

  test('evidence names the target, the head and the digests observed after the target', () => {
    const lagHistory = tautulli();
    const target = selectChannelLagTarget(lagHistory, 'd1', POLICY, NOW);

    expect(getChannelLagEvidence(lagHistory, 'd1', target)).toMatchObject({
      source: 'channel',
      lag: true,
      anchorDigest: 'd1',
      headDigest: 'd6',
      targetDigest: 'd3',
      targetFirstSeenAt: seen(9),
      successors: 3,
      coldStart: false,
    });
  });

  test('evidence without a target keeps the container on its own digest and counts from the anchor', () => {
    const lagHistory = tautulli();

    expect(getChannelLagEvidence(lagHistory, 'd4', undefined)).toMatchObject({
      lag: true,
      headDigest: 'd6',
      targetDigest: 'd6',
      successors: 2,
    });
  });
});
