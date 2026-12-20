/**
 * Channel identity for floating tags (COMM-558-HISTORY).
 *
 * A channel is the stream of platform digests behind one floating tag at one
 * registry. The key is built from the registry-normalised lookup image, so a
 * rename alias or a registry URL spelled two ways is one channel, and from the
 * raw tag, so the include/exclude/transform filters (which only choose which
 * tag a container follows) never split or merge a channel. The platform is part
 * of the key because the per-platform manifest digest is what drydock compares:
 * counting index digests would mis-count a multi-arch republish where one
 * architecture did not change. It is deliberately not keyed by container.
 */
import { MS_PER_DAY } from './maturity-policy.js';

export interface ChannelKeyInput {
  /** Registry URL or host of the lookup image, in any spelling the registry providers emit. */
  registryUrl: string;
  /** Lookup image name as the registry normalises it (for example `library/nginx`). */
  name: string;
  /** The raw tag the container follows. */
  tag: string;
  os?: string;
  architecture?: string;
  variant?: string;
}

const CHANNEL_KEY_UNKNOWN_PLATFORM = 'unknown';

const DOCKER_HUB_CANONICAL_HOST = 'registry-1.docker.io';
const DOCKER_HUB_HOST_ALIASES = new Set([
  'docker.io',
  'index.docker.io',
  'registry.hub.docker.com',
  DOCKER_HUB_CANONICAL_HOST,
]);

function normalizeRegistryHost(registryUrl: string): string {
  const host = registryUrl
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/v2\/?$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  return DOCKER_HUB_HOST_ALIASES.has(host) ? DOCKER_HUB_CANONICAL_HOST : host;
}

function normalizePlatformPart(value: string | undefined): string {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : CHANNEL_KEY_UNKNOWN_PLATFORM;
}

/**
 * The channel key for a container following a floating tag, or undefined when
 * the reference is not a channel: no registry or name to key on, a digest-only
 * reference (nothing floats), or the `unknown` tag.
 */
export function deriveChannelKey(input: ChannelKeyInput): string | undefined {
  const host = normalizeRegistryHost(input.registryUrl);
  const trimmedName = input.name
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
  // Docker Hub files official images under library/, however the reference spells it.
  const name =
    host === DOCKER_HUB_CANONICAL_HOST && trimmedName !== '' && !trimmedName.includes('/')
      ? `library/${trimmedName}`
      : trimmedName;
  const tag = input.tag.trim();
  const missingTag = tag === '' || tag === 'unknown' || tag.startsWith('sha256:');
  if (host === '' || name === '' || missingTag) {
    return undefined;
  }
  const variant = input.variant?.trim().toLowerCase();
  const platform = [
    normalizePlatformPart(input.os),
    normalizePlatformPart(input.architecture),
    ...(variant ? [variant] : []),
  ].join('/');
  return `${host}/${name}:${tag}|${platform}`;
}

const MIN_CHANNEL_ENTRIES = 16;
const MAX_CHANNEL_ENTRIES = 64;
const DEFAULT_CHANNEL_RETENTION_DAYS = 90;
const RETENTION_DAYS_MARGIN = 30;

export interface ChannelRetentionNeeds {
  needsEntries: number;
  needsDays: number;
}

/**
 * What one policy needs the channel history to keep: `2 * skipReleases + 4`
 * newest entries (a burst of same-day digests can sit between the target and
 * the head), and enough days to cover the longer of the day gate and the
 * fallback. The store applies its own floor (16 entries, 90 days) and ceiling
 * (64 entries) across every observer of the channel.
 */
export function computeChannelRetentionNeeds(policy: {
  skipReleases: number;
  minAgeDays: number;
  fallbackDays: number;
}): ChannelRetentionNeeds {
  return {
    needsEntries: Math.min(MAX_CHANNEL_ENTRIES, 2 * policy.skipReleases + 4),
    needsDays: Math.max(policy.minAgeDays, policy.fallbackDays) + RETENTION_DAYS_MARGIN,
  };
}

export function resolveChannelEntryCap(neededEntries: number): number {
  return Math.min(MAX_CHANNEL_ENTRIES, Math.max(MIN_CHANNEL_ENTRIES, neededEntries));
}

export function resolveChannelRetentionMs(neededDays: number): number {
  return Math.max(DEFAULT_CHANNEL_RETENTION_DAYS, neededDays) * MS_PER_DAY;
}
