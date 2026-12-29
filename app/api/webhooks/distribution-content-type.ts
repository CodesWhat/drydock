import type { Request } from 'express';

/** Media types Docker Distribution (registry:2, GitLab, Gitea, Nexus) labels its event envelopes with. */
export const DISTRIBUTION_EVENTS_CONTENT_TYPES = [
  'application/vnd.docker.distribution.events.v1+json',
  'application/vnd.docker.distribution.events.v2+json',
];

const REGISTRY_WEBHOOK_PATH = /^\/webhooks\/registry(?:\/|$)/;

/**
 * True when the request is a registry webhook delivery sent with a Distribution
 * event envelope media type. These bodies are plain JSON, but neither the JSON
 * content-type guard nor the JSON body parser recognizes the vendor type, so the
 * registry webhook routes opt in here. Every other route stays JSON-only.
 */
export function isDistributionEventsRequest(req: Pick<Request, 'path' | 'is'>): boolean {
  return (
    typeof req.path === 'string' &&
    REGISTRY_WEBHOOK_PATH.test(req.path) &&
    Boolean(req.is(DISTRIBUTION_EVENTS_CONTENT_TYPES))
  );
}

/** Body-parser `type` matcher: application/json everywhere, plus Distribution envelopes on registry webhooks. */
export function isJsonRequestBody(req: Request): boolean {
  return Boolean(req.is('application/json')) || isDistributionEventsRequest(req);
}
