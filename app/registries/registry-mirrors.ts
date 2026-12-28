/**
 * Docker daemon registry mirrors (`RegistryConfig.Mirrors` from `docker info`).
 *
 * A mirror is a read cache for Docker Hub lookups only: tag lists and manifests. It never
 * changes the image identity Drydock reports or the reference an update pulls.
 *
 * The watcher that owns the daemon wraps its registry lookups in `runWithRegistryMirrors`, so
 * the mirrors reach the Hub provider through the async context instead of being threaded
 * through every registry signature.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import axios, { type AxiosRequestConfig, type AxiosResponse } from 'axios';
import { isImmutableDigest } from '../security/digest.js';
import { getErrorMessage } from '../util/error.js';
import { getRegistryRequestTimeoutMs, REGISTRY_MAX_RESPONSE_BYTES } from './configuration.js';
import { assertTagListBody } from './tag-list-body.js';
import { acquireToken, getBucketForUrl } from './token-bucket.js';
import { parseBearerChallenge } from './www-authenticate.js';

/** Consecutive health failures that put a mirror in backoff. */
const MIRROR_FAILURE_THRESHOLD = 3;
/** How long a mirror in backoff is skipped. */
const MIRROR_BACKOFF_MS = 5 * 60 * 1000;
/** A dead mirror must not add the full registry timeout to every lookup. */
const MIRROR_MAX_TIMEOUT_MS = 10_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

const mirrorContext = new AsyncLocalStorage<readonly string[]>();

interface MirrorHealth {
  failures: number;
  backoffUntil: number;
}

const mirrorHealth = new Map<string, MirrorHealth>();

/**
 * Keep only http(s) mirror URLs, drop trailing slashes and duplicates. Anything else (other
 * schemes, unparseable values, non-strings) is rejected.
 */
export function normalizeRegistryMirrors(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const normalized: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(entry.trim());
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      continue;
    }
    parsed.search = '';
    parsed.hash = '';
    const value = parsed.toString().replace(/\/+$/, '');
    if (!normalized.includes(value)) {
      normalized.push(value);
    }
  }
  return normalized;
}

/** A mirror URL that is safe to log: no userinfo, query or fragment. */
export function redactMirrorUrl(mirror: string): string {
  try {
    const parsed = new URL(mirror);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '[invalid mirror url]';
    }
    return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return '[invalid mirror url]';
  }
}

export function runWithRegistryMirrors<T>(mirrors: readonly string[], run: () => T): T {
  return mirrorContext.run(mirrors, run);
}

export function getActiveRegistryMirrors(): readonly string[] {
  return mirrorContext.getStore() ?? [];
}

function isInBackoff(mirror: string, now: number): boolean {
  const health = mirrorHealth.get(mirror);
  return health !== undefined && health.backoffUntil > now;
}

function recordMirrorSuccess(mirror: string) {
  mirrorHealth.delete(mirror);
}

/**
 * After the backoff passes a mirror gets a single trial: its failure count is kept, so one more
 * failure puts it straight back into backoff.
 */
function recordMirrorFailure(mirror: string, now: number) {
  const failures = (mirrorHealth.get(mirror)?.failures ?? 0) + 1;
  mirrorHealth.set(mirror, {
    failures,
    backoffUntil: failures >= MIRROR_FAILURE_THRESHOLD ? now + MIRROR_BACKOFF_MS : 0,
  });
}

export function resetRegistryMirrorHealth() {
  mirrorHealth.clear();
}

/** The mirror answered, but not with something Drydock can trust. Says nothing about its health. */
class MirrorResponseRejectedError extends Error {}

function getStatus(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } } | undefined)?.response?.status;
  return typeof status === 'number' ? status : undefined;
}

/** Network errors, timeouts, 5xx and unsatisfiable auth say the mirror itself is unhealthy. */
function isMirrorHealthFailure(error: unknown): boolean {
  const status = getStatus(error);
  return status === undefined || status >= 500 || status === 401 || status === 403;
}

type DecorateRequest = (options: AxiosRequestConfig) => AxiosRequestConfig;

interface MirrorLogger {
  debug: (message: string) => void;
}

export interface MirrorRequest {
  mirrors: readonly string[];
  /** Path and query below the upstream origin, starting with `/v2/`. */
  pathAndQuery: string;
  method: 'get' | 'head';
  accept: string;
  responseType: AxiosRequestConfig['responseType'];
  /** The digest the request names, when the reference is a digest. */
  expectedDigest?: string;
  decorate: DecorateRequest;
  log: MirrorLogger;
}

async function requestMirror(
  options: AxiosRequestConfig,
  decorate: DecorateRequest,
): Promise<AxiosResponse> {
  await acquireToken(getBucketForUrl(options.url as string));
  // Only what the mirror needs: no Authorization, no registry credentials, no basic auth.
  return axios(
    decorate({
      ...options,
      maxRedirects: 0,
      maxContentLength: REGISTRY_MAX_RESPONSE_BYTES,
      timeout: Math.min(getRegistryRequestTimeoutMs(), MIRROR_MAX_TIMEOUT_MS),
    }),
  );
}

/** Standard anonymous token exchange against the realm a mirror's Bearer challenge names. */
async function fetchAnonymousToken(
  wwwAuthenticate: unknown,
  decorate: DecorateRequest,
): Promise<string | undefined> {
  const challenge = parseBearerChallenge(
    typeof wwwAuthenticate === 'string' ? wwwAuthenticate : undefined,
  );
  if (!challenge) {
    return undefined;
  }
  let realm: URL;
  try {
    realm = new URL(challenge.realm);
  } catch {
    return undefined;
  }
  if (realm.protocol !== 'http:' && realm.protocol !== 'https:') {
    return undefined;
  }
  if (challenge.service) {
    realm.searchParams.set('service', challenge.service);
  }
  if (challenge.scope) {
    realm.searchParams.set('scope', challenge.scope);
  }
  const response = await requestMirror(
    {
      url: realm.toString(),
      method: 'get',
      headers: { Accept: 'application/json' },
      responseType: 'json',
      maxContentLength: MAX_TOKEN_RESPONSE_BYTES,
    },
    decorate,
  );
  const data = response.data as { token?: unknown; access_token?: unknown } | undefined;
  const token = data?.token ?? data?.access_token;
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

/**
 * The digest a mirror reports must be the one the registry's own header would carry. A HEAD
 * answer without a valid `Docker-Content-Digest` header, or one that disagrees with the digest
 * the request named, is rejected so the lookup falls back upstream.
 */
function assertDigestHeader(request: MirrorRequest, response: AxiosResponse) {
  if (request.method !== 'head' && request.expectedDigest === undefined) {
    return;
  }
  const header = response.headers?.['docker-content-digest'];
  if (request.method === 'head' && !isImmutableDigest(header)) {
    throw new MirrorResponseRejectedError(
      'the mirror response has no valid Docker-Content-Digest header',
    );
  }
  if (
    request.expectedDigest !== undefined &&
    typeof header === 'string' &&
    header !== request.expectedDigest
  ) {
    throw new MirrorResponseRejectedError(
      'the mirror Docker-Content-Digest does not match the requested digest',
    );
  }
}

/** A mirror answering a tag list with anything else is skipped, so the lookup goes upstream. */
function assertTagList(request: MirrorRequest, response: AxiosResponse) {
  if (!request.pathAndQuery.split('?')[0].endsWith('/tags/list')) {
    return;
  }
  try {
    assertTagListBody(response.data);
  } catch (error: unknown) {
    throw new MirrorResponseRejectedError(getErrorMessage(error));
  }
}

async function requestOneMirror(mirror: string, request: MirrorRequest): Promise<AxiosResponse> {
  const options: AxiosRequestConfig = {
    url: `${mirror}${request.pathAndQuery}`,
    method: request.method,
    headers: { Accept: request.accept },
    responseType: request.responseType,
  };
  let response: AxiosResponse;
  try {
    response = await requestMirror(options, request.decorate);
  } catch (error: unknown) {
    if (getStatus(error) !== 401) {
      throw error;
    }
    const headers = (error as { response?: { headers?: Record<string, unknown> } }).response
      ?.headers;
    const token = await fetchAnonymousToken(headers?.['www-authenticate'], request.decorate);
    if (!token) {
      throw error;
    }
    response = await requestMirror(
      { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } },
      request.decorate,
    );
  }
  assertDigestHeader(request, response);
  assertTagList(request, response);
  return response;
}

/**
 * Try each usable mirror in order. Returns the first good response, or undefined when every
 * mirror failed or is in backoff, so the caller goes upstream.
 */
export async function fetchFromRegistryMirrors(
  request: MirrorRequest,
): Promise<AxiosResponse | undefined> {
  for (const mirror of request.mirrors) {
    const label = redactMirrorUrl(mirror);
    if (isInBackoff(mirror, Date.now())) {
      request.log.debug(`Registry mirror ${label} is in backoff, skipping it`);
      continue;
    }
    try {
      const response = await requestOneMirror(mirror, request);
      recordMirrorSuccess(mirror);
      request.log.debug(
        `Registry mirror ${label} served ${request.method} ${request.pathAndQuery}`,
      );
      return response;
    } catch (error: unknown) {
      if (error instanceof MirrorResponseRejectedError) {
        // Not counted either way.
      } else if (isMirrorHealthFailure(error)) {
        recordMirrorFailure(mirror, Date.now());
      } else {
        // Only an answered request gets here (no status is a health failure), and a 404 or
        // similar answer still proves the mirror is up.
        recordMirrorSuccess(mirror);
      }
      request.log.debug(
        `Registry mirror ${label} could not serve ${request.method} ${request.pathAndQuery} (${getErrorMessage(error)}), trying the next source`,
      );
    }
  }
  return undefined;
}
