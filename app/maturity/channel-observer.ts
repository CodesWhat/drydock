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
 */

import { computeChannelRetentionNeeds, deriveChannelKey } from '../model/channel-key.js';
import { type Container, deriveContainerIdentityKey } from '../model/container.js';
import {
  parseMaturityReleaseFallbackDays,
  resolveMaturityMinAgeDays,
  shouldCollectReleaseMaturity,
} from '../model/maturity-policy.js';
import { recordObservation } from '../store/channel-digest-history.js';
import { getImageForRegistryLookup } from '../watchers/providers/docker/docker-helpers.js';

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
