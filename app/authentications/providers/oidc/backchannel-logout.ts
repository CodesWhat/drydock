/**
 * OpenID Connect Back-Channel Logout 1.0: the identity provider calls
 * `POST /auth/oidc/<name>/backchannel-logout` with a signed logout token when a
 * person signs out or is disabled there, and the sessions that login opened end.
 *
 * Nothing here trusts the caller. The endpoint has no session and no CSRF
 * token, so the token is the whole credential: its signature, issuer, audience,
 * age, events and replay status are all checked before anything is revoked, and
 * a rejection says nothing about which check failed.
 */

import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import express from 'express';
import { type JWTPayload, type JWTVerifyGetKey, errors as joseErrors, jwtVerify } from 'jose';
import { API_ERROR_CODES } from '../../../api/error-codes.js';
import { DEFAULT_CLOCK_TOLERANCE_SECONDS } from './bearer-binding.js';

export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
const BACKCHANNEL_LOGOUT_ROUTE = '/auth/oidc/:provider/backchannel-logout';
export const LOGOUT_TOKEN_MAX_BODY_BYTES = 16 * 1024;
/** How old a logout token's `iat` may be. */
export const LOGOUT_TOKEN_MAX_AGE_SECONDS = 5 * 60;
export const LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS = DEFAULT_CLOCK_TOLERANCE_SECONDS;
/** How long a logout of one provider session is remembered against a login still in flight. */
export const LOGOUT_MARKER_TTL_MS =
  (LOGOUT_TOKEN_MAX_AGE_SECONDS + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS) * 1000;
export const LOGOUT_TOKEN_REPLAY_MAX_ENTRIES = 10_000;
/** Per provider and address, per 15 minutes. The IdP is a server, not a browser, and may send a burst. */
export const BACKCHANNEL_LOGOUT_RATE_LIMIT = 300;

const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';
const formBodyParser = express.urlencoded({
  extended: false,
  limit: LOGOUT_TOKEN_MAX_BODY_BYTES,
  parameterLimit: 10,
  type: FORM_CONTENT_TYPE,
});

/**
 * A request or token that must be refused. `reason` is for the log only: it
 * names the failed check by code and never carries any part of the token.
 */
export class LogoutTokenError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'LogoutTokenError';
  }
}

/** A SHA-256 digest of an identity provider value of any length, for a session row or a table key. */
export function hashIdpValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The key of a logout by `sub`: issuer, client and subject, kept apart by a NUL no value contains. */
export function subjectLogoutKey(issuer: string, clientId: string, sub: string): string {
  return createHash('sha256')
    .update(issuer)
    .update('\0')
    .update(clientId)
    .update('\0')
    .update(sub)
    .digest('hex');
}

interface ExpiringEntry {
  expiresAt: number;
  value: number;
}

/**
 * A bounded set of keys that each expire at a time of their own, and carry one
 * number. It holds the logout token ids already accepted, the provider sessions
 * and subjects already logged out (with the time of the logout), and the cutoff
 * a logout token's retries share. The key is a digest, so an input of any
 * length costs the same.
 *
 * An entry is only dropped once it has expired. When the set is full of live
 * entries, `add` and `mark` say so and keep them all: evicting a live id would
 * let its token be replayed, and evicting a live logout would let its login
 * through.
 */
export class ExpiringKeySet {
  private readonly entries = new Map<string, ExpiringEntry>();

  constructor(private readonly maxEntries = LOGOUT_TOKEN_REPLAY_MAX_ENTRIES) {}

  static keyFor(issuer: string, value: string): string {
    return createHash('sha256').update(issuer).update('\n').update(value).digest('hex');
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: string, nowMs: number): boolean {
    return this.get(key, nowMs) !== undefined;
  }

  /** The number kept with a live key. */
  get(key: string, nowMs: number): number | undefined {
    const entry = this.entries.get(key);
    return entry !== undefined && entry.expiresAt > nowMs ? entry.value : undefined;
  }

  /** Remember a key until `expiresAtMs`. Expired entries make room first. */
  add(key: string, nowMs: number, expiresAtMs: number, value = 0): 'added' | 'present' | 'full' {
    if (this.has(key, nowMs)) {
      return 'present';
    }
    if (this.entries.size >= this.maxEntries) {
      this.prune(nowMs);
      if (this.entries.size >= this.maxEntries) {
        return 'full';
      }
    }
    this.entries.set(key, { expiresAt: expiresAtMs, value });
    return 'added';
  }

  /**
   * Remember a key as `add` does, but a key that is already live keeps the
   * later of its two values and expiries: a second logout never loosens the first.
   */
  mark(key: string, nowMs: number, expiresAtMs: number, value = 0): 'added' | 'present' | 'full' {
    const entry = this.entries.get(key);
    if (entry !== undefined && entry.expiresAt > nowMs) {
      entry.expiresAt = Math.max(entry.expiresAt, expiresAtMs);
      entry.value = Math.max(entry.value, value);
      return 'present';
    }
    return this.add(key, nowMs, expiresAtMs, value);
  }

  /** Let a key be added again, for a token whose revocation failed and will be retried. */
  forget(key: string): void {
    this.entries.delete(key);
  }

  /** Seconds until the soonest entry expires, at least one: what a refused caller should wait. */
  retryAfterSeconds(nowMs: number): number {
    const soonest = Math.min(...[...this.entries.values()].map((entry) => entry.expiresAt));
    return Math.max(1, Math.ceil((soonest - nowMs) / 1000));
  }

  private prune(nowMs: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) {
        this.entries.delete(key);
      }
    }
  }
}

/** The replay table is full of tokens that can still be accepted, so this one can't be told apart from a replay. */
export class LogoutTokenCapacityError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('replay-table-full');
    this.name = 'LogoutTokenCapacityError';
  }
}

export interface LogoutTokenContext {
  /** The provider's issuer, exactly as its discovery document names it. */
  issuer: string;
  clientId: string;
  /** The one signing algorithm the provider is configured for. */
  algorithm: string;
  /** The provider's JWKS, or the client secret for an HS* algorithm. */
  key: JWTVerifyGetKey | Uint8Array;
  replayCache: ExpiringKeySet;
  now?: () => Date;
}

export interface VerifiedLogoutToken {
  sid?: string;
  sub?: string;
  /** When the IdP issued the token, in seconds: sessions that logged in after it are not its to end. */
  iat: number;
  /** Pass to {@link ExpiringKeySet.forget} to let the token be retried. */
  replayKey: string;
  /** When nothing could accept the token any more, in milliseconds: how long to keep what a retry needs. */
  expiresAtMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The failed check by jose error code and claim name, which never hold any of the token. */
function describeVerificationFailure(error: joseErrors.JOSEError & { claim?: string }): string {
  return `jwt:${error.code}${error.claim === undefined ? '' : `:${error.claim}`}`;
}

async function verifySignedClaims(token: string, context: LogoutTokenContext, now: Date) {
  const options = {
    issuer: context.issuer,
    audience: context.clientId,
    algorithms: [context.algorithm],
    clockTolerance: LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS,
    maxTokenAge: LOGOUT_TOKEN_MAX_AGE_SECONDS,
    // Back-Channel Logout 1.0 section 2.4 makes exp REQUIRED, with iat and jti.
    requiredClaims: ['iat', 'exp', 'jti'],
    currentDate: now,
  };
  try {
    const { payload } =
      typeof context.key === 'function'
        ? await jwtVerify(token, context.key, options)
        : await jwtVerify(token, context.key, options);
    return payload;
  } catch (error: unknown) {
    // Only a token that failed a check is the caller's fault. A key set that
    // could not be fetched is ours, and must not read as a bad token.
    if (error instanceof joseErrors.JOSEError && !(error instanceof joseErrors.JWKSTimeout)) {
      throw new LogoutTokenError(describeVerificationFailure(error));
    }
    throw error;
  }
}

function readIdentifier(payload: JWTPayload, name: 'sid' | 'sub'): string | undefined {
  const value = payload[name];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value === '') {
    throw new LogoutTokenError(`${name}-invalid`);
  }
  return value;
}

/**
 * Check a logout token against everything Back-Channel Logout 1.0 section 2.6
 * requires, and remember its jti. Throws {@link LogoutTokenError} for a token
 * that fails a check; anything else thrown is a fault on this side.
 */
export async function verifyLogoutToken(
  token: string,
  context: LogoutTokenContext,
): Promise<VerifiedLogoutToken> {
  const now = context.now?.() ?? new Date();
  const payload = await verifySignedClaims(token, context, now);

  const { jti, events, aud, azp } = payload;
  if (typeof jti !== 'string' || jti === '') {
    throw new LogoutTokenError('jti-invalid');
  }
  // OIDC Core 3.1.3.7: with several audiences, azp has to name this client.
  if (Array.isArray(aud) && aud.length > 1 && azp !== context.clientId) {
    throw new LogoutTokenError('azp-invalid');
  }
  if (
    !isRecord(events) ||
    !Object.hasOwn(events, BACKCHANNEL_LOGOUT_EVENT) ||
    !isRecord(events[BACKCHANNEL_LOGOUT_EVENT])
  ) {
    throw new LogoutTokenError('events-invalid');
  }
  if (Object.hasOwn(payload, 'nonce')) {
    throw new LogoutTokenError('nonce-present');
  }
  const sid = readIdentifier(payload, 'sid');
  const sub = readIdentifier(payload, 'sub');
  if (sid === undefined && sub === undefined) {
    throw new LogoutTokenError('sid-and-sub-missing');
  }

  // Last, so only a token that is otherwise good takes a place in the table.
  // It is kept until nothing could accept the token any more: not after exp,
  // and not after iat plus the max age, each with the tolerance. That is read
  // on this server's clock, and an iat a little ahead of it counts from there.
  // The age check compares whole seconds and takes the last one, so the entry
  // runs to the end of that second.
  const iat = payload.iat as number;
  const exp = payload.exp as number;
  const replayKey = ExpiringKeySet.keyFor(context.issuer, jti);
  const nowMs = now.getTime();
  const lastAcceptableMs =
    (Math.min(exp, iat + LOGOUT_TOKEN_MAX_AGE_SECONDS) + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS + 1) *
    1000;
  const claimed = context.replayCache.add(replayKey, nowMs, lastAcceptableMs);
  if (claimed === 'present') {
    throw new LogoutTokenError('jti-replayed');
  }
  if (claimed === 'full') {
    throw new LogoutTokenCapacityError(context.replayCache.retryAfterSeconds(nowMs));
  }
  return {
    ...(sid === undefined ? {} : { sid }),
    ...(sub === undefined ? {} : { sub }),
    iat,
    replayKey,
    expiresAtMs: lastAcceptableMs,
  };
}

/**
 * Read `logout_token` from an urlencoded body of at most 16 KB. Anything else
 * (another content type, a larger body, no parameter, a repeated one) is a
 * {@link LogoutTokenError}.
 */
export async function readLogoutTokenParameter(req: Request, res: Response): Promise<string> {
  if (!req.is(FORM_CONTENT_TYPE)) {
    throw new LogoutTokenError('content-type-invalid');
  }
  try {
    await new Promise<void>((resolve, reject) => {
      formBodyParser(req, res, (error?: unknown) => (error ? reject(error) : resolve()));
    });
  } catch {
    throw new LogoutTokenError('body-invalid');
  }
  const value = (req.body as Record<string, unknown> | undefined)?.logout_token;
  if (typeof value !== 'string' || value === '') {
    throw new LogoutTokenError('logout_token-missing');
  }
  return value;
}

/** The generic refusal: the body never says which check failed. */
export function sendInvalidRequest(res: Response): void {
  res.status(400).json({ error: 'invalid_request', code: API_ERROR_CODES.BAD_REQUEST });
}

type BackchannelLogoutHandler = (req: Request, res: Response) => Promise<void>;

interface BackchannelLogoutApp {
  post: (path: string, handler: (req: Request, res: Response) => void) => void;
}

/** The rate limiter of one provider's endpoint, run before its handler. */
type BackchannelLogoutLimiter = (req: Request, res: Response, next: () => void) => unknown;

interface BackchannelLogoutRoute {
  handler: BackchannelLogoutHandler;
  limiter: BackchannelLogoutLimiter;
}

const routesByApp = new WeakMap<object, Map<string, BackchannelLogoutRoute>>();

/**
 * Route the provider's logout calls to its handler. One route per app answers
 * for every provider name, so a name nothing registered gets a 404 from here
 * instead of falling through to the session-guarded routes behind it.
 *
 * The limiter runs here, on the provider the route resolved, and not as a
 * prefix mount of the raw path. A mount on `/auth/oidc/<name>` is matched
 * against the path as written, so `/auth/oidc/%69dp1/...` skipped it while this
 * route decoded the same name and dispatched it.
 */
export function registerBackchannelLogoutRoute(
  app: BackchannelLogoutApp,
  providerName: string,
  route: BackchannelLogoutRoute,
): void {
  const existing = routesByApp.get(app);
  if (existing !== undefined) {
    existing.set(providerName, route);
    return;
  }
  const routes = new Map([[providerName, route]]);
  routesByApp.set(app, routes);
  app.post(BACKCHANNEL_LOGOUT_ROUTE, (req, res) => {
    const resolved = routes.get(String(req.params.provider));
    if (resolved === undefined) {
      res.set('Cache-Control', 'no-store');
      res.status(404).json({ error: 'not_found', code: API_ERROR_CODES.NOT_FOUND });
      return;
    }
    res.set('Cache-Control', 'no-store');
    void resolved.limiter(req, res, () => {
      void resolved.handler(req, res);
    });
  });
}
