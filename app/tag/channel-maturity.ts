/**
 * Channel maturity evidence (COMM-558-HISTORY, slice S3, hold semantics).
 *
 * The counterpart of `getReleaseMaturityEvidence()` for a floating tag that
 * resolves to no concrete version: how many distinct digests the channel has
 * produced since the one the container runs. It is a measure of churn while the
 * container waited, not of safety, so it only ever adds to the day gate, which
 * measures the age of the target (the head) and is what an attacker cannot
 * speed up. A burst of same-day digests raises the count and leaves the head
 * young.
 */
import type { ChannelHistory } from '../store/channel-digest-history.js';

export interface ChannelMaturityEvidence {
  source: 'channel';
  /** The channel key the count was taken from. */
  channel: string;
  /** The platform digest the container runs, when known. */
  anchorDigest?: string;
  /** Distinct digests first observed on the channel after the anchor. Always 0 on a cold start. */
  successors: number;
  /** The container's digest is not in the history, so no count is possible. */
  coldStart: boolean;
  /** The digest the gate holds: the head of the channel. */
  targetDigest: string;
  /** When the target was first observed on the channel. */
  targetFirstSeenAt: string;
}

/**
 * Count the anchor's successors on a channel. Order is first observation, so the
 * count is the distance in `seq` from the anchor to the newest entry ever
 * minted, which stays exact when old entries between them were pruned. An anchor
 * the history does not hold (history began after the container pulled it, or
 * the container runs a digest this install never saw at head) yields a cold
 * start: the count is 0 until the container is moved onto a digest the history
 * knows. `created` is never consulted.
 */
export function getChannelMaturityEvidence(
  history: ChannelHistory,
  anchorDigest: string | undefined,
): ChannelMaturityEvidence {
  const anchor =
    anchorDigest === undefined
      ? undefined
      : history.entries.find((entry) => entry.digest === anchorDigest);
  const newestSeq = Math.max(...history.entries.map((entry) => entry.seq));
  // The head row always names an entry: the store never prunes it.
  const target = history.entries.find((entry) => entry.digest === history.headDigest)!;
  return {
    source: 'channel',
    channel: history.channelKey,
    ...(anchorDigest === undefined ? {} : { anchorDigest }),
    successors: anchor === undefined ? 0 : newestSeq - anchor.seq,
    coldStart: anchor === undefined,
    targetDigest: target.digest,
    targetFirstSeenAt: target.firstSeenAt,
  };
}
