import { asNonEmptyString, asRecord } from './shared.js';
import type { RegistryWebhookReference } from './types.js';

const REGISTRY_HOST_PATTERN = /^[a-z0-9.-]+(?::\d{1,5})?$/i;
const WHITESPACE_OR_CONTROL_PATTERN = /[\s\p{Cc}]/u;

function getEnvelopeEvents(payload: unknown): Record<string, unknown>[] | undefined {
  const events = asRecord(payload)?.events;
  if (!Array.isArray(events) || events.length === 0) {
    return undefined;
  }
  const records = events.map((event) => asRecord(event));
  if (records.some((event) => !event || asNonEmptyString(event.action) === undefined)) {
    return undefined;
  }
  return records as Record<string, unknown>[];
}

/**
 * True for a well-formed Docker Distribution notification envelope
 * (`{ events: [{ action, ... }] }`), whether or not any event in it is a push.
 * It lets the receiver answer pull and delete envelopes with a 2xx and no
 * check, while a body that is not an envelope stays an unsupported payload.
 */
export function isDistributionEnvelope(payload: unknown): boolean {
  return getEnvelopeEvents(payload) !== undefined;
}

/** Layer blobs are pushed through the same event stream; only manifests name an image version. */
function isManifestMediaType(mediaType: string | undefined): boolean {
  return mediaType === undefined || /manifest|image\.index/i.test(mediaType);
}

function resolveRegistryHost(
  request: Record<string, unknown> | undefined,
  target: Record<string, unknown>,
): string | undefined {
  const requestHost = asNonEmptyString(request?.host);
  if (requestHost && REGISTRY_HOST_PATTERN.test(requestHost)) {
    return requestHost;
  }

  const targetUrl = asNonEmptyString(target.url);
  if (!targetUrl) {
    return undefined;
  }
  try {
    const urlHost = new URL(targetUrl).host;
    return REGISTRY_HOST_PATTERN.test(urlHost) ? urlHost : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parse Docker Distribution notification envelopes. `registry:2`, GitLab,
 * Gitea, Forgejo and Nexus all send this shape. Only manifest `push` events
 * count. The reference names the registry host when the event does, so the
 * origin check can tell registries apart, and carries the tag and digest the
 * event has. A manifest pushed by digest alone has an empty tag.
 */
export function parseDistributionWebhookPayload(payload: unknown): RegistryWebhookReference[] {
  const events = getEnvelopeEvents(payload) ?? [];
  const references: RegistryWebhookReference[] = [];
  const seen = new Set<string>();

  for (const event of events) {
    const reference = distributionPush(event);
    if (!reference) continue;
    const { image, tag, digest } = reference;
    const key = JSON.stringify([image, tag, digest]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    references.push(reference);
  }

  return references;
}

function distributionPush(event: Record<string, unknown>): RegistryWebhookReference | undefined {
  if (event.action !== 'push') {
    return undefined;
  }
  const target = asRecord(event.target);
  const repository = asNonEmptyString(target?.repository);
  // A repository name never holds whitespace or control characters; one that does is not an image.
  if (!target || !repository || WHITESPACE_OR_CONTROL_PATTERN.test(repository)) {
    return undefined;
  }
  if (!isManifestMediaType(asNonEmptyString(target.mediaType))) {
    return undefined;
  }

  const host = resolveRegistryHost(asRecord(event.request), target);
  const image = host ? `${host}/${repository}` : repository;
  const tag = asNonEmptyString(target.tag) ?? '';
  const digest = asNonEmptyString(target.digest);

  return {
    image,
    tag,
    ...(digest ? { digest } : {}),
    ...(host ? {} : { hostless: true as const }),
  };
}
