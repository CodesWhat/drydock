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
import { DEFAULT_CLOCK_TOLERANCE_SECONDS } from './bearer-binding.js';

export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
export const BACKCHANNEL_LOGOUT_ROUTE = '/auth/oidc/:provider/backchannel-logout';
export const LOGOUT_TOKEN_MAX_BODY_BYTES = 16 * 1024;
/** How old a logout token's `iat` may be. */
export const LOGOUT_TOKEN_MAX_AGE_SECONDS = 5 * 60;
export const LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS = DEFAULT_CLOCK_TOLERANCE_SECONDS;
/** A token is refused once it is older than max age plus tolerance, so that is how long its jti is remembered. */
const REPLAY_TTL_MS = (LOGOUT_TOKEN_MAX_AGE_SECONDS + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS) * 1000;
export const LOGOUT_TOKEN_REPLAY_MAX_ENTRIES = 10_000;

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

/**
 * Logout token ids already accepted. The key is a digest of issuer and jti, so
 * an id of any length costs the same, and the table holds at most `maxEntries`:
 * when it is full the oldest entry makes room.
 */
export class LogoutTokenReplayCache {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly maxEntries = LOGOUT_TOKEN_REPLAY_MAX_ENTRIES,
    private readonly ttlMs = REPLAY_TTL_MS,
  ) {}

  static keyFor(issuer: string, jti: string): string {
    return createHash('sha256').update(issuer).update('\n').update(jti).digest('hex');
  }

  get size(): number {
    return this.seen.size;
  }

  /** Remember an id. False when it was already remembered and has not expired. */
  claim(key: string, nowMs: number): boolean {
    // Every entry lives the same time, so insertion order is expiry order.
    for (const [seenKey, expiresAt] of this.seen) {
      if (expiresAt > nowMs) {
        break;
      }
      this.seen.delete(seenKey);
    }
    if (this.seen.has(key)) {
      return false;
    }
    while (this.seen.size >= this.maxEntries) {
      this.seen.delete(this.seen.keys().next().value as string);
    }
    this.seen.set(key, nowMs + this.ttlMs);
    return true;
  }

  /** Let an id be presented again, for a token whose revocation failed and will be retried. */
  forget(key: string): void {
    this.seen.delete(key);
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
  replayCache: LogoutTokenReplayCache;
  now?: () => Date;
}

export interface VerifiedLogoutToken {
  sid?: string;
  sub?: string;
  /** Pass to {@link LogoutTokenReplayCache.forget} to let the token be retried. */
  replayKey: string;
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
    requiredClaims: ['iat', 'jti'],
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

  const { jti, events } = payload;
  if (typeof jti !== 'string' || jti === '') {
    throw new LogoutTokenError('jti-invalid');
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
  const replayKey = LogoutTokenReplayCache.keyFor(context.issuer, jti);
  if (!context.replayCache.claim(replayKey, now.getTime())) {
    throw new LogoutTokenError('jti-replayed');
  }
  return {
    ...(sid === undefined ? {} : { sid }),
    ...(sub === undefined ? {} : { sub }),
    replayKey,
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
  res.status(400).json({ error: 'invalid_request' });
}

export type BackchannelLogoutHandler = (req: Request, res: Response) => Promise<void>;

interface BackchannelLogoutApp {
  post: (path: string, handler: (req: Request, res: Response) => void) => void;
}

const handlersByApp = new WeakMap<object, Map<string, BackchannelLogoutHandler>>();

/**
 * Route the provider's logout calls to its handler. One route per app answers
 * for every provider name, so a name nothing registered gets a 404 from here
 * instead of falling through to the session-guarded routes behind it.
 */
export function registerBackchannelLogoutRoute(
  app: BackchannelLogoutApp,
  providerName: string,
  handler: BackchannelLogoutHandler,
): void {
  const existing = handlersByApp.get(app);
  if (existing !== undefined) {
    existing.set(providerName, handler);
    return;
  }
  const handlers = new Map([[providerName, handler]]);
  handlersByApp.set(app, handlers);
  app.post(BACKCHANNEL_LOGOUT_ROUTE, (req, res) => {
    const providerHandler = handlers.get(String(req.params.provider));
    if (providerHandler === undefined) {
      res.set('Cache-Control', 'no-store');
      res.status(404).json({ error: 'not_found' });
      return;
    }
    void providerHandler(req, res);
  });
}
