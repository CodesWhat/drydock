/**
 * Reading and writing the authenticated identity inside the express-session
 * payload, plus the session authenticator that fronts the chain.
 *
 * This is the only module that knows the on-disk session shape.
 */

import type { NextFunction, Request, Response } from 'express';
import log from '../log/index.js';
import { getErrorMessage } from '../util/error.js';
import type { AuthRequest, SessionUser } from './auth-types.js';
import type { Authenticator } from './authenticator-chain.js';
import type { AuthenticatedPrincipal, SessionIdentity } from './principal.js';
import { deserializeSessionUser, serializeSessionUser } from './session-user.js';
import { checkSessionIdentity } from './totp-identity.js';

/**
 * Key the serialized user is stored under inside the session payload.
 *
 * It is literally `passport` because that is the key Passport wrote for every
 * release up to and including v1.7. Renaming it would invalidate every session
 * already persisted in the store (the `sessions` table as of roadmap 7-STORE
 * slice 11, see `app/store/session.ts`) and log every user out on upgrade, so
 * the name stays: it is an on-disk format, not a dependency.
 * `util/session-limit.ts` and `api/ws-upgrade-utils.ts` read the same key.
 *
 * The serialized value under it is schema v2 (see `session-user.ts`); legacy
 * `{ username }` payloads stay readable.
 */
export const SESSION_USER_KEY = 'passport';

export const SESSION_AUTHENTICATOR_ID = 'session';

const MISSING_SESSION_SUPPORT_MESSAGE =
  'Login sessions require session support. Did you forget to use `express-session` middleware?';

type SessionUserContainer = { user?: unknown };

function getSession(req: AuthRequest): Record<string, unknown> | undefined {
  return req.session as unknown as Record<string, unknown> | undefined;
}

function getSessionUserContainer(req: AuthRequest): SessionUserContainer | undefined {
  const container = getSession(req)?.[SESSION_USER_KEY];
  if (!container || typeof container !== 'object') {
    return undefined;
  }
  return container as SessionUserContainer;
}

/**
 * The stored identity for a principal that may be persisted. A kind that must
 * never reach a session, or a Basic principal that lost its subject, throws:
 * falling back to the legacy `{ username }` shape would mint a session no
 * later check can tie to a subject. A restored session principal may still be
 * legacy, which is how an unchanged legacy session is written back as it was.
 */
function sessionIdentityOf(principal: AuthenticatedPrincipal): SessionIdentity | undefined {
  switch (principal.kind) {
    case 'basic':
      if (principal.identity) {
        return { type: 'local', ...principal.identity };
      }
      break;
    case 'oidc':
      return {
        type: 'oidc',
        ...(principal.role === undefined ? {} : { role: principal.role }),
        ...(principal.providerId === undefined ? {} : { providerId: principal.providerId }),
        ...(principal.identityId === undefined ? {} : { identityId: principal.identityId }),
        ...(principal.idpSidHash === undefined ? {} : { idpSidHash: principal.idpSidHash }),
        ...(principal.idpSubHash === undefined ? {} : { idpSubHash: principal.idpSubHash }),
        ...(principal.idpIssHash === undefined ? {} : { idpIssHash: principal.idpIssHash }),
        ...(principal.idpClientIdHash === undefined
          ? {}
          : { idpClientIdHash: principal.idpClientIdHash }),
        ...(principal.issuedAt === undefined ? {} : { issuedAt: principal.issuedAt }),
      };
    case 'session':
      return principal.identity;
    default:
      break;
  }
  throw new Error(`A ${principal.kind} principal is never persisted as a session`);
}

function serializePrincipal(principal: AuthenticatedPrincipal): string {
  return serializeSessionUser({
    username: principal.username,
    identity: sessionIdentityOf(principal),
  });
}

export type SessionUserValidation =
  | { status: 'valid'; user: SessionUser }
  | { status: 'malformed'; message: string }
  | { status: 'stale' }
  | { status: 'unavailable' };

/**
 * The one validator for a stored session user. HTTP restoration and the
 * WebSocket upgrade both call it, because an upgrade bypasses the
 * authenticator chain and a second, looser reader is how a revoked session
 * keeps working on a stream.
 *
 * `malformed` and `stale` are permanent and the caller may drop the session
 * user; `unavailable` is the store failing to answer, so it is refused now but
 * not destroyed.
 */
export function validateSessionUser(rawUser: unknown): SessionUserValidation {
  let user: SessionUser;
  try {
    user = deserializeSessionUser(rawUser);
  } catch (error: unknown) {
    return { status: 'malformed', message: getErrorMessage(error) };
  }

  const check = checkSessionIdentity(user);
  return check === 'valid' ? { status: 'valid', user } : { status: check };
}

/**
 * Restore the identity a previous login persisted, or undefined when there is
 * none. A payload that no longer deserializes, or whose subject version has
 * moved on, is dropped from the session so the next request starts clean,
 * which is what Passport's SessionStrategy did for the former.
 */
export function readSessionPrincipal(req: AuthRequest): AuthenticatedPrincipal | undefined {
  const container = getSessionUserContainer(req);
  if (!container || container.user === undefined) {
    return undefined;
  }

  const validation = validateSessionUser(container.user);
  switch (validation.status) {
    case 'valid': {
      const { user } = validation;
      return user.identity === undefined
        ? { kind: 'session', username: user.username }
        : { kind: 'session', username: user.username, identity: user.identity };
    }
    case 'malformed':
      log.warn(`Unable to deserialize session user (${validation.message})`);
      delete container.user;
      return undefined;
    case 'stale':
      log.debug('Dropped a session whose subject version is stale');
      delete container.user;
      return undefined;
    default:
      return undefined;
  }
}

/**
 * Persist an identity into the session. Writing the same value twice would mark
 * the session dirty and force a needless store round-trip on every request, so
 * an unchanged payload is left alone.
 */
export function writeSessionPrincipal(req: AuthRequest, principal: AuthenticatedPrincipal): void {
  const session = getSession(req);
  if (!session) {
    return;
  }

  const serialized = serializePrincipal(principal);
  const container = getSessionUserContainer(req);
  if (container) {
    if (container.user === serialized) {
      return;
    }
    container.user = serialized;
    return;
  }

  session[SESSION_USER_KEY] = { user: serialized };
}

/**
 * Drop the identity from the session, the way Passport's `req.logout()` did.
 * Throws when there is no session at all, which is the error `req.logout()`
 * reported and which the logout route turns into a 500.
 */
export function clearSessionPrincipal(req: AuthRequest): void {
  req.principal = undefined;

  if (!getSession(req)) {
    throw new Error(MISSING_SESSION_SUPPORT_MESSAGE);
  }

  const container = getSessionUserContainer(req);
  if (container) {
    delete container.user;
  }
}

/**
 * First link in the chain: a request that already carries a valid session
 * resolves to that identity before any credential is inspected.
 *
 * This is the only authenticator that declares `persistsSession: true` — its
 * credential *is* the session.
 */
export const sessionAuthenticator: Authenticator = {
  id: SESSION_AUTHENTICATOR_ID,
  persistsSession: true,
  // It can only restore an identity another authenticator established, so a
  // chain holding nothing else can never admit a first request.
  countsTowardReadiness: false,
  authenticate: (req: AuthRequest) => Promise.resolve(readSessionPrincipal(req)),
};

/**
 * Express middleware replacing `passport.session()`. Mounted immediately after
 * express-session so that everything downstream — rate limiters included — sees
 * the same session identity Passport used to publish as `req.user`.
 */
export function restoreSessionPrincipal(req: Request, _res: Response, next: NextFunction): void {
  const principal = readSessionPrincipal(req as AuthRequest);
  if (principal !== undefined) {
    if ((req as AuthRequest).headers?.authorization === undefined) {
      req.principal = principal;
    }
  }
  next();
}
