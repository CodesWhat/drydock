/**
 * What every factor-management call has to clear before its handler runs
 * (spec 11.1.2): a browser session of a local account, a transport that is
 * HTTPS or genuinely local, and, for the calls that change something, proof of
 * the person again in the request itself. API keys, Basic header auth, OIDC and
 * anonymous access never reach a handler.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import log from '../log/index.js';
import * as registry from '../registry/index.js';
import { getSubjectVersion, type TotpFactorRecord } from '../store/totp.js';
import { getErrorMessage } from '../util/error.js';
import {
  clearLoginLockoutsAfterSuccess,
  rejectFailedReauthentication,
  rejectIfFactorLocked,
  rejectIfLockedOut,
} from './auth-lockout.js';
import type { AuthRequest } from './auth-types.js';
import { getAuthenticators } from './authenticator-registry.js';
import { sendErrorResponse } from './error-response.js';
import { getPrincipal } from './principal.js';
import { enforceApiKeyScope, SESSION_ONLY } from './route-scopes.js';
import { isSecondFactorRequired } from './totp-identity.js';
import { releaseRecoveryProof, verifyRecoveryProof, verifyTotpProof } from './totp-proof.js';

export const INVALID_BODY_MESSAGE = 'Invalid request body';
export const UNAVAILABLE_MESSAGE = 'Two-factor management is unavailable';
const MAX_PASSWORD_LENGTH = 1024;
const MAX_PROOF_LENGTH = 64;

/** The signed-in local account a management call acts for. */
export interface ManagementContext {
  readonly username: string;
  readonly subjectId: string;
  readonly providerId: string;
  /** The subject's factor version the session was minted at, which the guard has just confirmed is current. */
  readonly factorVersion: number;
}

const CONTEXT_KEY = 'totpManagement';

export function getManagementContext(res: Response): ManagementContext {
  return res.locals[CONTEXT_KEY] as ManagementContext;
}

const PROXY_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'forwarded',
  'x-real-ip',
] as const;

function isLoopbackAddress(address: string | undefined): boolean {
  // String() turns a missing address into text no pattern below matches.
  const text = String(address);
  const bare = text.startsWith('::ffff:') ? text.slice('::ffff:'.length) : text;
  return bare === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare);
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  const host = String(hostHeader);
  const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
  return hostname === 'localhost' || isLoopbackAddress(hostname);
}

/**
 * HTTPS as Express sees it (so a trusted proxy's `X-Forwarded-Proto` counts),
 * or a client that is really on this machine. Loopback means the socket peer
 * is loopback, the request names a loopback host, and nothing marks it as
 * forwarded: a reverse proxy on the same machine connects from 127.0.0.1 too,
 * and must not turn the public internet into "local". `allowPlainHttp` is the
 * operator's explicit opt-out of all of that (`DD_AUTH_TOTP_ALLOWHTTP`).
 */
export function isAllowedTransport(req: Request, allowPlainHttp: boolean): boolean {
  if (allowPlainHttp || req.secure) {
    return true;
  }
  return (
    isLoopbackAddress(req.socket?.remoteAddress) &&
    isLoopbackHost(req.headers.host) &&
    PROXY_HEADERS.every((name) => req.headers[name] === undefined)
  );
}

/**
 * The gate in front of every management route: a session of a local account
 * (never a key, a Basic header, OIDC or anonymous access), and for anything
 * that changes state, HTTPS or loopback unless the operator allowed plain HTTP.
 */
export function createManagementSessionGate({
  allowPlainHttp,
}: {
  allowPlainHttp: boolean;
}): RequestHandler {
  return (req, res, next) => requireManagementSession(req, res, next, allowPlainHttp);
}

function requireManagementSession(
  req: Request,
  res: Response,
  next: NextFunction,
  allowPlainHttp: boolean,
): void {
  const principal = getPrincipal(req);
  if (principal?.kind === 'api-key') {
    enforceApiKeyScope(req, res, SESSION_ONLY);
    return;
  }
  if (principal?.kind !== 'session') {
    sendErrorResponse(res, 403, 'Two-factor management requires a signed-in session');
    return;
  }
  const { identity } = principal;
  if (identity === undefined) {
    sendErrorResponse(
      res,
      403,
      'This session predates two-factor support. Sign out and sign in again.',
    );
    return;
  }
  if (identity.type !== 'local') {
    sendErrorResponse(res, 403, 'Two-factor authentication is only available for local accounts');
    return;
  }
  if (req.method !== 'GET' && !isAllowedTransport(req, allowPlainHttp)) {
    sendErrorResponse(res, 403, {
      message: 'Two-factor management requires HTTPS',
      details: { reason: 'https-required' },
    });
    return;
  }
  res.locals[CONTEXT_KEY] = {
    username: principal.username,
    subjectId: identity.subjectId,
    providerId: identity.providerId,
    factorVersion: identity.factorVersion,
  } satisfies ManagementContext;
  res.set('Cache-Control', 'no-store');
  next();
}

/** What a call that must re-authenticate carries: the password, and a proof when a factor is active. */
export interface ReauthBody {
  password: string;
  proof?: { kind: 'totp' | 'recovery'; value: string };
}

/** The body, or undefined when it is not exactly `{ password }` plus at most one of `code` or `recoveryCode`. */
export function parseReauthBody(body: unknown): ReauthBody | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return undefined;
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((key) => !['password', 'code', 'recoveryCode'].includes(key))) {
    return undefined;
  }
  const { password } = record;
  if (
    typeof password !== 'string' ||
    password.length === 0 ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    return undefined;
  }
  const hasCode = Object.hasOwn(record, 'code');
  const hasRecovery = Object.hasOwn(record, 'recoveryCode');
  if (hasCode && hasRecovery) {
    return undefined;
  }
  if (!hasCode && !hasRecovery) {
    return { password };
  }
  const value = hasCode ? record.code : record.recoveryCode;
  if (typeof value !== 'string' || value.length > MAX_PROOF_LENGTH) {
    return undefined;
  }
  return { password, proof: { kind: hasCode ? 'totp' : 'recovery', value } };
}

interface PasswordVerifier {
  verifyPasswordForUser(username: string, password: string): Promise<boolean>;
}

/** The registered Basic provider the session's subject belongs to, if it is still configured. */
function findPasswordVerifier(providerId: string): PasswordVerifier | undefined {
  const component = registry.getState().authentication[providerId] as unknown as
    | Partial<PasswordVerifier>
    | undefined;
  if (typeof component?.verifyPasswordForUser === 'function') {
    return component as PasswordVerifier;
  }
  // Stored users sign in through one authenticator that is not a registry component.
  const authenticator = getAuthenticators().find(
    (candidate) => candidate.id === providerId && candidate.verifyPasswordForUser !== undefined,
  );
  return authenticator?.verifyPasswordForUser === undefined
    ? undefined
    : {
        verifyPasswordForUser: (username, password) =>
          authenticator.verifyPasswordForUser?.(username, password) ?? Promise.resolve(false),
      };
}

/** What a successful re-authentication spent, so a caller that then fails can give it back. */
export interface Reauthenticated {
  spentRecoveryCodeId?: string;
}

const CONCURRENT_REAUTH_MESSAGE = 'Too many concurrent reauthentication attempts';

/**
 * Subjects with a re-authentication in flight. The password check is the one
 * asynchronous step, and a failure is only counted once it returns, so calls
 * running side by side would all pass the lock checks before any of them was
 * counted. One at a time per subject keeps every attempt behind the count of
 * the one before it.
 */
const reauthenticating = new Set<string>();

/** Answer 423 while the account, the caller's address or (with a factor) the second factor is locked. */
function rejectIfLocked(
  req: AuthRequest,
  res: Response,
  context: ManagementContext,
  factor: TotpFactorRecord | undefined,
): boolean {
  return (
    rejectIfLockedOut(req, res, context.username) ||
    (factor !== undefined && rejectIfFactorLocked(req, res, context.subjectId, context.username))
  );
}

/**
 * Check the second-factor proof and answer when it fails. Synchronous from the
 * lock check that precedes it to the compare-and-set that spends the proof.
 */
function proveSecondFactor(
  req: AuthRequest,
  res: Response,
  context: ManagementContext,
  factor: TotpFactorRecord,
  proof: NonNullable<ReauthBody['proof']>,
): Reauthenticated | undefined {
  try {
    if (proof.kind === 'totp') {
      if (verifyTotpProof(factor, proof.value)) {
        return {};
      }
    } else {
      const spent = verifyRecoveryProof(factor, proof.value);
      if (spent !== undefined) {
        return { spentRecoveryCodeId: spent };
      }
    }
  } catch (error: unknown) {
    log.warn(`Unable to verify the second factor (${getErrorMessage(error)})`);
    sendErrorResponse(res, 503, UNAVAILABLE_MESSAGE);
    return undefined;
  }
  rejectFailedReauthentication(req, res, context.username, context.subjectId);
  return undefined;
}

/**
 * Prove the person again: their password, and, when a factor is active, a
 * current code or recovery code. Answers the request itself and resolves
 * undefined on any failure. Failures draw on the same account, IP and
 * persisted second-factor budgets login does, one call at a time per subject
 * so a burst cannot outrun them. A code that proves the call is spent like any
 * other, so a replayed one fails.
 *
 * Success forgives those budgets exactly as a login's does, and no sooner: the
 * password alone forgives nothing while a factor is active, so guessing codes
 * behind a right password cannot reset the count that bounds the guesses. The
 * persisted second-factor count is cleared only by a proof that passed.
 */
export async function reauthenticate(
  req: Request,
  res: Response,
  context: ManagementContext,
  body: ReauthBody,
  factor: TotpFactorRecord | undefined,
): Promise<Reauthenticated | undefined> {
  const authRequest = req as AuthRequest;
  if ((factor === undefined) !== (body.proof === undefined)) {
    sendErrorResponse(res, 400, INVALID_BODY_MESSAGE);
    return undefined;
  }
  if (rejectIfLocked(authRequest, res, context, factor)) {
    return undefined;
  }

  const verifier = findPasswordVerifier(context.providerId);
  if (verifier === undefined) {
    log.warn('Unable to re-authenticate: the sign-in provider of this session is not available');
    sendErrorResponse(res, 503, UNAVAILABLE_MESSAGE);
    return undefined;
  }

  if (reauthenticating.has(context.subjectId)) {
    res.set('Retry-After', '1');
    sendErrorResponse(res, 429, CONCURRENT_REAUTH_MESSAGE);
    return undefined;
  }
  reauthenticating.add(context.subjectId);
  try {
    const passwordMatches = await verifier.verifyPasswordForUser(context.username, body.password);
    // A login failing beside this call may have spent a budget while the
    // password was being hashed, so the locks are read again here, in the same
    // synchronous run as the verdict and the proof check. A lock that arrived
    // meanwhile answers before either says anything about what was sent.
    if (rejectIfLocked(authRequest, res, context, factor)) {
      return undefined;
    }
    if (!passwordMatches) {
      rejectFailedReauthentication(authRequest, res, context.username);
      return undefined;
    }
    if (factor === undefined || body.proof === undefined) {
      // The factor state was read before the password was hashed. A factor
      // confirmed meanwhile bumps the subject version, and the password alone
      // must not forgive anything for an account that now holds one, so the
      // answer is the one a factor-holding account gets without a proof.
      if (
        isSecondFactorRequired(context.subjectId) ||
        getSubjectVersion(context.subjectId) !== context.factorVersion
      ) {
        sendErrorResponse(res, 400, INVALID_BODY_MESSAGE);
        return undefined;
      }
      clearLoginLockoutsAfterSuccess(authRequest, context.username);
      return {};
    }
    const proven = proveSecondFactor(authRequest, res, context, factor, body.proof);
    if (proven !== undefined) {
      clearLoginLockoutsAfterSuccess(authRequest, context.username, context.subjectId);
    }
    return proven;
  } finally {
    reauthenticating.delete(context.subjectId);
  }
}

/** Give back a recovery code that proved a call which then changed nothing. */
export function refundReauthentication(reauthenticated: Reauthenticated): void {
  if (reauthenticated.spentRecoveryCodeId !== undefined) {
    releaseRecoveryProof(reauthenticated.spentRecoveryCodeId);
  }
}

/** Express 5 forwards rejected promises, but a management failure is a 503 with a fixed body, never a stack. */
export function guarded(
  handler: (req: Request, res: Response) => Promise<void> | void,
): RequestHandler {
  return (req: Request, res: Response, _next: NextFunction): void => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((error: unknown) => {
        log.warn(`Two-factor management failed (${String((error as { code?: unknown }).code)})`);
        if (!res.headersSent) {
          sendErrorResponse(res, 503, UNAVAILABLE_MESSAGE);
        }
      });
  };
}
