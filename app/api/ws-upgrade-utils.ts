import { type IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { ipKeyGenerator } from 'express-rate-limit';
import proxyaddr from 'proxy-addr';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import type { AuthenticatedPrincipal } from './principal.js';
import {
  getAuthenticatedRouteRateLimitKey,
  type IdentityAwareRateLimitRequestLike,
  isIdentityAwareRateLimitKeyingEnabled,
} from './rate-limit-key.js';
import { validateSessionUser } from './session-principal.js';
import { readSessionUsername } from './session-user.js';

const log = logger.child({ component: 'ws-upgrade-utils' });

export type SessionMiddleware = (
  request: IncomingMessage,
  response: ServerResponse,
  next: (error?: unknown) => void,
) => void;

export type UpgradeRequest = IncomingMessage & {
  session?: { passport?: { user?: unknown } };
  sessionID?: unknown;
  ip?: string;
  principal?: AuthenticatedPrincipal;
};

/**
 * Returns true when the server configuration has trust proxy enabled.
 * Mirrors the semantics used by isTrustProxyEnabled in auth.ts and by Express's
 * "trust proxy" setting: numeric hops ≥ 1 are enabled, boolean true is enabled,
 * any non-empty/non-false/non-zero string is enabled.
 */
export function isTrustProxyEnabled(serverConfiguration: Record<string, unknown>): boolean {
  const trustproxy = serverConfiguration.trustproxy;
  if (trustproxy === true) {
    return true;
  }
  if (typeof trustproxy === 'number') {
    return trustproxy > 0;
  }
  if (typeof trustproxy === 'string') {
    const normalized = trustproxy.trim().toLowerCase();
    return normalized !== '' && normalized !== '0' && normalized !== 'false';
  }
  return false;
}

function getFirstForwardedValue(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const firstValue = value
    .split(',')
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.length > 0);
  return firstValue || undefined;
}

function normalizeForwardedProtocol(forwardedProtocol: string): 'http:' | 'https:' | undefined {
  // Some proxies forward the WebSocket upgrade's client-facing scheme as
  // ws/wss rather than http/https (Traefik does, see traefik/traefik#6388).
  // Each pair carries the same security level, so map ws(s) to its HTTP
  // equivalent before comparing against the browser's http(s) Origin (#867).
  switch (forwardedProtocol.toLowerCase()) {
    case 'http':
    case 'ws':
      return 'http:';
    case 'https':
    case 'wss':
      return 'https:';
    default:
      return undefined;
  }
}

function getSocketOriginProtocol(request: IncomingMessage): 'http:' | 'https:' | undefined {
  const socket = request.socket as (Socket & { encrypted?: boolean }) | undefined;
  if (!socket) {
    return undefined;
  }
  return socket.encrypted === true ? 'https:' : 'http:';
}

/**
 * Whether the upgrade request reached us over TLS.
 *
 * Forwarded headers count only when trust proxy is enabled, the same rule
 * isOriginAllowed applies, so a client cannot claim https by sending
 * `X-Forwarded-Proto` to a controller that is not behind a proxy. With trust
 * proxy on and no usable forwarded protocol the answer is the socket's, which
 * is plaintext behind a TLS-terminating proxy that forwards nothing: that case
 * fails closed.
 */
export function isSecureUpgradeRequest(
  request: IncomingMessage,
  serverConfiguration?: Record<string, unknown>,
): boolean {
  const trustProxy = serverConfiguration !== undefined && isTrustProxyEnabled(serverConfiguration);
  if (trustProxy) {
    const forwarded = getFirstForwardedValue(request.headers['x-forwarded-proto']);
    const normalized = forwarded === undefined ? undefined : normalizeForwardedProtocol(forwarded);
    if (normalized !== undefined) {
      return normalized === 'https:';
    }
  }
  return getSocketOriginProtocol(request) === 'https:';
}

/**
 * Validates the Origin header against the effective origin to prevent WebSocket CSRF.
 * Browsers always send an Origin header on WebSocket upgrade requests, so a
 * browser request with a mismatched Origin indicates a cross-site connection
 * attempt. Non-browser clients (CLI tools, agents) typically omit Origin
 * entirely, which is allowed.
 *
 * When serverConfiguration has trust proxy enabled, the effective host and
 * protocol can come from the first X-Forwarded-Host / X-Forwarded-Proto values.
 * Otherwise forwarded headers are ignored and the socket transport is used.
 */
export function isOriginAllowed(
  request: IncomingMessage,
  serverConfiguration?: Record<string, unknown>,
): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) {
    return true;
  }

  const trustProxy = serverConfiguration !== undefined && isTrustProxyEnabled(serverConfiguration);
  const effectiveHost =
    (trustProxy ? getFirstForwardedValue(request.headers['x-forwarded-host']) : undefined) ??
    request.headers.host;

  const forwardedProtocol = trustProxy
    ? getFirstForwardedValue(request.headers['x-forwarded-proto'])
    : undefined;
  let effectiveProtocol: 'http:' | 'https:' | undefined;
  let allowed = true;

  if (!effectiveHost) {
    allowed = false;
  } else if (trustProxy) {
    if (forwardedProtocol === undefined) {
      allowed = false;
    } else {
      const normalizedProtocol = normalizeForwardedProtocol(forwardedProtocol);
      if (normalizedProtocol === undefined) {
        allowed = false;
      } else {
        effectiveProtocol = normalizedProtocol;
      }
    }
  } else {
    effectiveProtocol = getSocketOriginProtocol(request);
  }

  let parsedOrigin: URL | undefined;
  if (allowed) {
    try {
      parsedOrigin = new URL(origin);
    } catch {
      allowed = false;
    }
  }

  if (allowed && parsedOrigin !== undefined) {
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
      allowed = false;
    } else {
      allowed =
        parsedOrigin.host === effectiveHost &&
        (effectiveProtocol === undefined || parsedOrigin.protocol === effectiveProtocol);
    }
  }

  if (
    !allowed &&
    log.isLevelEnabled('debug') &&
    originRejectionLogLimiter.consume(getDefaultRateLimitKey(request))
  ) {
    log.debug(
      `WebSocket origin rejected: origin=${sanitizeLogParam(origin)} ` +
        `effectiveHost=${effectiveHost === undefined ? 'unknown' : sanitizeLogParam(effectiveHost)} ` +
        `effectiveProtocol=${effectiveProtocol ?? 'unknown'} trustProxy=${trustProxy} ` +
        `x-forwarded-host=${sanitizeOptionalHeaderForLog(request.headers['x-forwarded-host'])} ` +
        `x-forwarded-proto=${sanitizeOptionalHeaderForLog(request.headers['x-forwarded-proto'])}`,
    );
  }

  return allowed;
}

export function writeUpgradeError(socket: Socket, statusCode: number, message: string): void {
  if (socket.destroyed) {
    return;
  }
  const responseBody = `${message}\n`;
  socket.write(
    `HTTP/1.1 ${statusCode} ${message}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(responseBody)}\r\n` +
      '\r\n' +
      responseBody,
  );
  socket.destroy();
}

export async function applySessionMiddleware(
  sessionMiddleware: SessionMiddleware,
  request: IncomingMessage,
): Promise<void> {
  const response = new ServerResponse(request);
  await new Promise<void>((resolve, reject) => {
    sessionMiddleware(request, response, (error?: unknown) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

export interface IsAuthenticatedSessionOptions {
  anonymousAuthActive?: boolean;
}

export function isAuthenticatedSession(
  request: UpgradeRequest,
  options: IsAuthenticatedSessionOptions = {},
): boolean {
  const { anonymousAuthActive = false } = options;
  // An upgrade never runs the authenticator chain, so it has to ask the same
  // validator HTTP restoration asks. Presence of a stored user is not enough:
  // a stale, legacy-after-enrollment or malformed one must read as absent.
  const storedUser = request.session?.passport?.user;
  const sessionValid =
    storedUser !== undefined && validateSessionUser(storedUser).status === 'valid';
  return sessionValid || anonymousAuthActive;
}

export function getDefaultRateLimitKey(request: UpgradeRequest): string {
  const rawIpAddress = request.socket?.remoteAddress;
  if (typeof rawIpAddress !== 'string') {
    return 'ip:unknown';
  }
  const ipAddress = rawIpAddress.trim();
  if (ipAddress.length === 0) {
    return 'ip:unknown';
  }
  // Collapse IPv6 to its allocation prefix so one /56 is one budget, not 2^72.
  return `ip:${ipKeyGenerator(ipAddress)}`;
}

/**
 * The trust function Express builds from its `trust proxy` setting, so a
 * WebSocket upgrade resolves the client the same way an HTTP request does.
 */
function compileTrust(
  trustproxy: boolean | number | string,
): (address: string, hop: number) => boolean {
  if (typeof trustproxy === 'number') {
    return (_address, hop) => hop < trustproxy;
  }
  if (typeof trustproxy === 'string') {
    return proxyaddr.compile(trustproxy.split(',').map((entry) => entry.trim()));
  }
  return () => true;
}

/**
 * Rate-limit key for the client behind the connection. With trust proxy off
 * it is the socket address. With it on, the forwarded client address, so every
 * caller behind one reverse proxy does not share the proxy's bucket. An
 * unusable trust setting falls back to the socket address.
 */
export function getClientRateLimitKey(
  request: UpgradeRequest,
  serverConfiguration?: Record<string, unknown>,
): string {
  if (serverConfiguration !== undefined && isTrustProxyEnabled(serverConfiguration)) {
    const socketAddress = request.socket?.remoteAddress;
    if (typeof socketAddress === 'string' && socketAddress.trim().length > 0) {
      try {
        const forwarded = proxyaddr(
          {
            headers: request.headers,
            connection: { remoteAddress: socketAddress },
            socket: { remoteAddress: socketAddress },
          },
          compileTrust(serverConfiguration.trustproxy as boolean | number | string),
        );
        if (forwarded) {
          return `ip:${ipKeyGenerator(forwarded)}`;
        }
      } catch {
        // A malformed trust list or forwarded header falls back to the socket.
      }
    }
  }
  return getDefaultRateLimitKey(request);
}

const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

const DEFAULT_MAX_ENTRIES = 10_000;

const DEFAULT_SWEEP_EVERY = 100;

const ORIGIN_REJECTION_LOG_WINDOW_MS = 60_000;

const ORIGIN_REJECTION_LOG_MAX_PER_WINDOW = 5;

const ORIGIN_REJECTION_LOG_MAX_ADDRESSES = 10_000;

export function createFixedWindowRateLimiter(options: {
  windowMs: number;
  max: number;
  cleanupIntervalMs?: number;
  maxEntries?: number;
  sweepEvery?: number;
}) {
  const {
    windowMs,
    max,
    cleanupIntervalMs = DEFAULT_CLEANUP_INTERVAL_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
    sweepEvery = DEFAULT_SWEEP_EVERY,
  } = options;
  const counters = new Map<string, { count: number; resetAt: number }>();
  let consumeCount = 0;

  // Lower bound on every live resetAt. Deletes can leave it stale-low, which
  // only costs one extra sweep that recomputes it; it is never too high, so a
  // sweep is skipped only when nothing can have expired.
  let minResetAt = Number.POSITIVE_INFINITY;

  // Full sweep: Date.now() can move backwards, so insertion order is not
  // guaranteed to be resetAt order and a live window may sit ahead of an
  // expired one. Never stop early, but skip it while nothing is due.
  function evictExpired(now: number): void {
    if (now < minResetAt) {
      return;
    }
    let nextMin = Number.POSITIVE_INFINITY;
    for (const [entryKey, entry] of counters) {
      if (now >= entry.resetAt) {
        counters.delete(entryKey);
      } else if (entry.resetAt < nextMin) {
        nextMin = entry.resetAt;
      }
    }
    minResetAt = nextMin;
  }

  function getActiveCounter(key: string, now: number) {
    const counter = counters.get(key);
    if (!counter) {
      return undefined;
    }
    if (now >= counter.resetAt) {
      counters.delete(key);
      return undefined;
    }
    return counter;
  }

  const cleanupTimer = setInterval(() => {
    evictExpired(Date.now());
  }, cleanupIntervalMs);
  cleanupTimer.unref();

  return {
    consume(key: string): boolean {
      const now = Date.now();
      consumeCount += 1;
      if (consumeCount % sweepEvery === 0) {
        evictExpired(now);
      }
      const counter = getActiveCounter(key, now);
      if (!counter) {
        if (counters.size >= maxEntries) {
          evictExpired(now);
          // Still full of live windows. Drop the oldest (Map order is insertion
          // order) instead of refusing: failing closed would let a stream of
          // made-up keys lock every new caller out.
          while (counters.size >= maxEntries) {
            const oldest = counters.keys().next().value as string;
            counters.delete(oldest);
          }
        }
        counters.set(key, { count: 1, resetAt: now + windowMs });
        minResetAt = Math.min(minResetAt, now + windowMs);
        return true;
      }
      if (counter.count >= max) {
        return false;
      }
      counter.count += 1;
      return true;
    },
    destroy(): void {
      clearInterval(cleanupTimer);
      counters.clear();
    },
  };
}

const originRejectionLogLimiter = createFixedWindowRateLimiter({
  windowMs: ORIGIN_REJECTION_LOG_WINDOW_MS,
  max: ORIGIN_REJECTION_LOG_MAX_PER_WINDOW,
  maxEntries: ORIGIN_REJECTION_LOG_MAX_ADDRESSES,
});

function sanitizeOptionalHeaderForLog(value: unknown): string {
  return value === undefined ? 'absent' : sanitizeLogParam(value);
}

export function createIdentityAwareUpgradeRateLimitKeyResolver(
  serverConfiguration: Record<string, unknown>,
) {
  if (!isIdentityAwareRateLimitKeyingEnabled(serverConfiguration)) {
    return (request: UpgradeRequest, _authenticated: boolean) => getDefaultRateLimitKey(request);
  }

  return (request: UpgradeRequest, authenticated: boolean) => {
    return getAuthenticatedRouteRateLimitKey(
      toIdentityAwareUpgradeRateLimitRequest(request, authenticated),
    );
  };
}

/**
 * The identity to charge this upgrade to.
 *
 * An upgrade never runs the authenticator chain — it only gets the session
 * middleware — so the principal is reconstructed from the stored session
 * payload unless a caller already attached one.
 */
function getUpgradeRateLimitPrincipal(request: UpgradeRequest): AuthenticatedPrincipal | undefined {
  if (request.principal) {
    return request.principal;
  }

  const username = readSessionUsername(request.session?.passport?.user);
  return { kind: 'session', username: username ?? '' };
}

function toIdentityAwareUpgradeRateLimitRequest(
  request: UpgradeRequest,
  authenticated: boolean,
): IdentityAwareRateLimitRequestLike {
  return {
    ip: request.socket.remoteAddress,
    sessionID: request.sessionID,
    // An unauthenticated upgrade carries no principal at all, so it keys by
    // address exactly as it did when isAuthenticated() answered false. The
    // strict comparison is deliberate: a truthy non-boolean is not an
    // authenticated request, which is what `authenticated === true` meant here
    // before the principal replaced the isAuthenticated() thunk.
    principal: authenticated === true ? getUpgradeRateLimitPrincipal(request) : undefined,
  };
}
