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
import type { ChannelHistory, ChannelHistoryEntry } from '../store/channel-digest-history.js';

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
  /**
   * Lag semantics (`dd.channel.lag`): the container follows the newest digest that is
   * old enough and has enough digests after it, not the head, so `targetDigest` can be
   * older than `headDigest`. Absent for hold semantics.
   */
  lag?: boolean;
  /** The digest the tag resolves to now, only set with `lag`. */
  headDigest?: string;
  /**
   * The lag target's manifest is gone from the registry, so this scan fell back to the head
   * under the hold gates and the update carries no lag.
   */
  lagDegraded?: boolean;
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

export interface ChannelLagPolicy {
  /** `maturitySkipReleases`: how many digests must have been observed after the target. */
  required: number;
  /** The day gate, in milliseconds. */
  minAgeMs: number;
  /** `maturityReleaseFallbackDays` in milliseconds, 0 when there is no fallback. */
  fallbackMs: number;
}

/**
 * When a history entry started aging: a trusted registry publish date wins unless
 * Drydock saw the digest even earlier, the same rule `resolveMaturityClock()` applies
 * to a candidate. The publish date of an untrusted registry is never consulted.
 */
export function getChannelEntryClockStartMs(entry: ChannelHistoryEntry, nowMs: number): number {
  const firstSeenMs = Date.parse(entry.firstSeenAt);
  if (entry.publishedAtTrusted && entry.publishedAt !== undefined) {
    const publishedMs = Date.parse(entry.publishedAt);
    if (Number.isFinite(publishedMs) && publishedMs <= nowMs) {
      return Math.min(publishedMs, firstSeenMs);
    }
  }
  return firstSeenMs;
}

function getNewestSeq(history: ChannelHistory): number {
  return Math.max(...history.entries.map((entry) => entry.seq));
}

/**
 * Lag semantics: the newest digest newer than the one the container runs that has at
 * least `required` digests observed after it and has itself aged past the day gate.
 * With the age fallback on, an entry also qualifies once it is older than the fallback,
 * whatever follows it, and the day gate still applies. A container whose digest the
 * history never saw has no known position on the channel, so only the fallback can
 * pick a target for it, from every entry.
 */
export function selectChannelLagTarget(
  history: ChannelHistory,
  anchorDigest: string | undefined,
  policy: ChannelLagPolicy,
  nowMs: number,
): ChannelHistoryEntry | undefined {
  const anchor = history.entries.find((entry) => entry.digest === anchorDigest);
  const newestSeq = getNewestSeq(history);
  return history.entries
    .filter((entry) => anchor === undefined || entry.seq > anchor.seq)
    .sort((left, right) => right.seq - left.seq)
    .find((entry) => {
      const ageMs = nowMs - getChannelEntryClockStartMs(entry, nowMs);
      if (ageMs < policy.minAgeMs) {
        return false;
      }
      const fallbackReached = policy.fallbackMs > 0 && ageMs >= policy.fallbackMs;
      if (anchor === undefined) {
        return fallbackReached;
      }
      return newestSeq - entry.seq >= policy.required || fallbackReached;
    });
}

/**
 * Evidence for a container held N digests behind the head. `target` is the digest the
 * update would move to, or undefined while none qualifies and the container stays on
 * its own digest. `successors` counts the digests observed after the target, or after
 * the anchor while there is no target.
 */
export function getChannelLagEvidence(
  history: ChannelHistory,
  anchorDigest: string | undefined,
  target: ChannelHistoryEntry | undefined,
): ChannelMaturityEvidence {
  const base = getChannelMaturityEvidence(history, anchorDigest);
  if (target === undefined) {
    return { ...base, lag: true, headDigest: history.headDigest };
  }
  return {
    ...base,
    lag: true,
    headDigest: history.headDigest,
    successors: getNewestSeq(history) - target.seq,
    targetDigest: target.digest,
    targetFirstSeenAt: target.firstSeenAt,
  };
}
