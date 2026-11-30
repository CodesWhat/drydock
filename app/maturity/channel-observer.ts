/**
 * Channel observer (COMM-558-HISTORY, slice S2).
 *
 * Records the digest a floating tag resolved to on this scan into the channel
 * digest history, for containers whose maturity policy needs it. Called once per
 * scanned container on the controller: from the local watch path after the
 * comparison settles, and from the agent ingest funnel, so an agent's containers
 * feed the same writer (the controller owns the history; an agent only reports
 * `result.digest` and friends).
 *
 * A container needs history only when it is in mature mode with a release count,
 * has no version-family evidence (a tag that resolves to a concrete version is
 * counted by family and never double counted), and its result carries the head
 * digest of the very tag it follows. A result for a different tag (a semver
 * update was found) describes another stream, not this channel.
 *
 * Lag semantics (`dd.channel.lag=true`, slice S5) moves the update candidate off the head.
 */

import { computeChannelRetentionNeeds, deriveChannelKey } from '../model/channel-key.js';
import { type Container, deriveContainerIdentityKey } from '../model/container.js';
import {
  daysToMs,
  parseMaturityReleaseFallbackDays,
  resolveMaturityMinAgeDays,
  shouldCollectReleaseMaturity,
} from '../model/maturity-policy.js';
import {
  type ChannelHistory,
  getChannelHistory,
  recordObservation,
} from '../store/channel-digest-history.js';
import {
  getChannelEntryClockStartMs,
  getChannelLagEvidence,
  getChannelMaturityEvidence,
  selectChannelLagTarget,
} from '../tag/channel-maturity.js';
import { isAgentProcess } from '../util/agent-process.js';
import { getImageForRegistryLookup } from '../watchers/providers/docker/docker-helpers.js';
import { ddChannelLag } from '../watchers/providers/docker/label.js';

/** What the channel key is derived from, shared by the observer and the evidence lookup. */
export function getChannelKeyForContainer(container: Container): string | undefined {
  const image = container.image;
  if (!image?.registry || typeof image.tag?.value !== 'string') {
    return undefined;
  }
  const lookupImage = getImageForRegistryLookup(image);
  return deriveChannelKey({
    registryUrl: lookupImage.registry.url,
    name: lookupImage.name,
    tag: image.tag.value,
    os: image.os,
    architecture: image.architecture,
    variant: image.variant,
  });
}

/** True when this container's scan result should feed, and later be judged by, channel history. */
export function needsChannelHistory(container: Container): boolean {
  return (
    shouldCollectReleaseMaturity(container) &&
    container.result?.releaseMaturity === undefined &&
    typeof container.result?.digest === 'string' &&
    container.result.digest !== '' &&
    container.result.tag === container.image.tag.value &&
    container.image.isLocalImage !== true
  );
}

/**
 * Record this scan's head digest for the container's channel. Returns the channel key
 * written to, or undefined when the container does not need history.
 */
export function observeChannelDigest(
  container: Container,
  nowMs: number = Date.now(),
): string | undefined {
  if (!needsChannelHistory(container)) {
    return undefined;
  }
  const channelKey = getChannelKeyForContainer(container);
  if (channelKey === undefined) {
    return undefined;
  }
  // needsChannelHistory() established a mature policy with a release count and a result digest.
  const { result, updatePolicy } = container;
  const needs = computeChannelRetentionNeeds({
    skipReleases: updatePolicy!.maturitySkipReleases!,
    minAgeDays: resolveMaturityMinAgeDays(updatePolicy!.maturityMinAgeDays),
    fallbackDays: parseMaturityReleaseFallbackDays(updatePolicy!.maturityReleaseFallbackDays) ?? 0,
  });
  recordObservation(
    channelKey,
    {
      digest: result!.digest!,
      indexDigest: result!.indexDigest,
      created: result!.created,
      publishedAt: result!.publishedAt,
      publishedAtTrusted: result!.publishedAtTrusted,
      softwareVersion: result!.softwareVersion,
    },
    {
      key: deriveContainerIdentityKey(container) ?? container.id,
      anchorDigest: container.image.digest?.value,
      ...needs,
    },
    nowMs,
  );
  return channelKey;
}

/**
 * True when the container opted in to lag semantics with `dd.channel.lag=true`, and this
 * process can act on it. Lag needs the controller's history and the lag target to reach the
 * process that runs the update. A container reported by an agent (`container.agent`) is
 * updated from the agent's own stored record, which holds no target, and an agent process
 * itself reports only the head it saw. Both follow the hold semantics.
 */
export function isChannelLagEnabled(container: Container): boolean {
  return (
    container.labels?.[ddChannelLag]?.trim().toLowerCase() === 'true' &&
    container.agent === undefined &&
    !isAgentProcess()
  );
}

export interface ApplyChannelMaturityOptions {
  /**
   * The controller's stored policy, when the container in hand carries another one (agent
   * ingest: the report carries the agent's own).
   */
  updatePolicy?: Container['updatePolicy'];
  /** `false` forces the hold semantics and the synchronous return: the caller cannot act on a lag target. */
  allowLag?: boolean;
  nowMs?: number;
  /**
   * Whether the registry still serves a digest. Lag semantics adopts a digest the tag has
   * moved off, which a registry may have dropped. Resolves false when the registry says the
   * manifest is gone, and rejects when it cannot say (rate limit, timeout, outage), which
   * keeps the container where it is for this scan. Absent in tests that trust the target.
   */
  probeManifest?: (digest: string) => Promise<boolean>;
}

function setOrDelete<K extends 'indexDigest' | 'created' | 'softwareVersion' | 'publishedAt'>(
  result: NonNullable<Container['result']>,
  key: K,
  value: string | undefined,
): void {
  if (value === undefined) {
    delete result[key];
  } else {
    result[key] = value;
  }
}

/**
 * Holds the candidate on the digest the container runs. Everything else on the result still
 * describes the head (created date, publish date, version), and `hasRawUpdate` reads the
 * created date, so those are rewritten from the anchor's own history entry, or dropped when
 * the history never recorded it. Left alone they would keep the container showing an update,
 * and the update action would pull the head by tag.
 */
function holdOnAnchor(
  result: NonNullable<Container['result']>,
  history: ChannelHistory,
  anchorDigest: string,
): void {
  const anchor = history.entries.find((entry) => entry.digest === anchorDigest);
  result.digest = anchorDigest;
  setOrDelete(result, 'indexDigest', anchor?.indexDigest);
  setOrDelete(result, 'created', anchor?.created);
  setOrDelete(result, 'softwareVersion', anchor?.softwareVersion);
  setOrDelete(result, 'publishedAt', anchor?.publishedAt);
  if (anchor?.publishedAt === undefined) {
    delete result.publishedAtTrusted;
  } else {
    result.publishedAtTrusted = anchor.publishedAtTrusted;
  }
}

/**
 * Lag semantics. Moves the update candidate off the head onto the newest digest that is
 * old enough and has enough digests after it, or onto the digest the container already
 * runs while none qualifies, so nothing is offered. The target carries its own dates:
 * the age it was measured against becomes the candidate's trusted clock, so the day gate
 * the rest of the pipeline applies agrees with the selection made here.
 */
async function applyChannelLag(
  container: Container,
  subject: Container,
  history: ChannelHistory,
  options: ApplyChannelMaturityOptions,
  nowMs: number,
): Promise<void> {
  const result = container.result!;
  const anchorDigest = container.image.digest?.value;
  const policy = subject.updatePolicy!;
  const target = selectChannelLagTarget(
    history,
    anchorDigest,
    {
      required: policy.maturitySkipReleases!,
      minAgeMs: daysToMs(resolveMaturityMinAgeDays(policy.maturityMinAgeDays)),
      fallbackMs: daysToMs(
        parseMaturityReleaseFallbackDays(policy.maturityReleaseFallbackDays) ?? 0,
      ),
    },
    nowMs,
  );

  if (target !== undefined && target.digest !== history.headDigest && options.probeManifest) {
    let available = false;
    let unconfirmed = false;
    try {
      available = await options.probeManifest(target.digest);
    } catch {
      // The registry answered neither yes nor no (rate limit, timeout, outage). That is not a
      // dropped manifest, so it must not cost the container the lag it opted into.
      unconfirmed = true;
    }
    if (unconfirmed && anchorDigest !== undefined) {
      // Stay where the container is and look again next scan, rather than offering the head.
      holdOnAnchor(result, history, anchorDigest);
      result.noUpdateReason = `Following ${container.image.tag.value} ${policy.maturitySkipReleases} digests behind its head: the target manifest could not be confirmed with the registry, will retry`;
      result.channelMaturity = getChannelLagEvidence(history, anchorDigest, undefined);
      return;
    }
    if (!available) {
      // The manifest is gone (or there is no own digest to stay on): fall back to the head
      // under the hold gates, so the day gate still measures its age.
      result.channelMaturity = {
        ...getChannelMaturityEvidence(history, anchorDigest),
        lagDegraded: true,
      };
      return;
    }
  }

  if (target !== undefined) {
    result.digest = target.digest;
    setOrDelete(result, 'indexDigest', target.indexDigest);
    setOrDelete(result, 'created', target.created);
    setOrDelete(result, 'softwareVersion', target.softwareVersion);
    result.publishedAt = new Date(getChannelEntryClockStartMs(target, nowMs)).toISOString();
    result.publishedAtTrusted = true;
  } else if (anchorDigest !== undefined && history.entries.some((e) => e.digest === anchorDigest)) {
    holdOnAnchor(result, history, anchorDigest);
    result.noUpdateReason = `Following ${container.image.tag.value} ${policy.maturitySkipReleases} digests behind its head: no digest is old enough and deep enough yet`;
  }
  result.channelMaturity = getChannelLagEvidence(history, anchorDigest, target);
}

/**
 * Record this scan's head digest and set `result.channelMaturity` from the history,
 * or clear it when the container does not need history. Run by the controller on
 * every scanned or ingested container: evidence an agent computed against its own
 * store, or a previous cycle left behind, never survives. With `dd.channel.lag` it
 * also moves the update candidate to the lag target (see `applyChannelLag`), which may need to
 * ask the registry, so only that path returns a promise: the common one stays synchronous.
 */
export function applyChannelMaturity(
  container: Container,
  options: ApplyChannelMaturityOptions & { allowLag: false },
): void;
export function applyChannelMaturity(
  container: Container,
  options?: ApplyChannelMaturityOptions,
): void | Promise<void>;
export function applyChannelMaturity(
  container: Container,
  options: ApplyChannelMaturityOptions = {},
): void | Promise<void> {
  const { result } = container;
  if (!result) {
    return;
  }
  delete result.channelMaturity;
  const subject = options.updatePolicy
    ? ({ ...container, updatePolicy: options.updatePolicy } as Container)
    : container;
  const nowMs = options.nowMs ?? Date.now();
  const channelKey = observeChannelDigest(subject, nowMs);
  const history = channelKey === undefined ? undefined : getChannelHistory(channelKey);
  if (!history) {
    return;
  }
  if (options.allowLag !== false && isChannelLagEnabled(subject)) {
    return applyChannelLag(container, subject, history, options, nowMs);
  }
  result.channelMaturity = getChannelMaturityEvidence(history, container.image.digest?.value);
}
