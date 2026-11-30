import type { ChannelHistory, ChannelHistoryEntry } from '../store/channel-digest-history.js';
import { getChannelMaturityEvidence } from './channel-maturity.js';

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
