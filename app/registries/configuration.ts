import {
  DEFAULT_OUTBOUND_HTTP_TIMEOUT_MS,
  getOutboundHttpTimeoutMs,
} from '../configuration/runtime-defaults.js';

export const REGISTRY_BEARER_TOKEN_CACHE_TTL_MS = 5 * 60 * 1000;
export const REGISTRY_REQUEST_TIMEOUT_MS = DEFAULT_OUTBOUND_HTTP_TIMEOUT_MS;

/**
 * Decoded-byte caps for registry HTTP responses. axios counts bytes after content-encoding
 * is removed, so a small compressed body cannot expand past the cap. A request that hits a
 * cap is rejected without a status code and is therefore never retried.
 */
const MIB = 1024 * 1024;
/** Tag lists, manifests and image config blobs. */
export const REGISTRY_MAX_RESPONSE_BYTES = 32 * MIB;
/** Bearer token endpoint responses, which hold a short JSON document. */
export const REGISTRY_AUTH_MAX_RESPONSE_BYTES = 1 * MIB;
/** Provider metadata lookups (Docker Hub tag metadata, GHCR package versions). */
export const REGISTRY_METADATA_MAX_RESPONSE_BYTES = 8 * MIB;

export function getRegistryRequestTimeoutMs(): number {
  return getOutboundHttpTimeoutMs();
}
