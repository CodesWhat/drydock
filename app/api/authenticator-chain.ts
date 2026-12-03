/**
 * The ordered authenticator chain.
 *
 * Replaces `passport.use()` plus the global `STRATEGY_IDS` array that
 * `passport.authenticate(getAllIds())` used to index into. Authenticators are
 * registered as objects in a list, tried in registration order, and the first
 * one to return a principal wins.
 *
 * Session persistence is a property of the authenticator, not an argument at
 * the call site. `passport.authenticate(ids, { session: true })` meant every
 * header-authenticated request minted a 30-day session (DR-7); here a header
 * authenticator declares `persistsSession: false` and the chain has no path
 * that can write a session for it.
 */

import type { AuthRequest } from './auth-types.js';
import { getAuthenticators } from './authenticator-registry.js';
import type { AuthenticatedPrincipal } from './principal.js';
import type { Role } from './roles.js';
import { writeSessionPrincipal } from './session-principal.js';

const DEFAULT_AUTHENTICATION_FAILURE_STATUS = 401;

/**
 * A terminal refusal. An authenticator returns this instead of `undefined`
 * when the request carried a credential that is unmistakably its own and that
 * credential did not check out, so the chain must stop rather than let a
 * weaker authenticator behind it admit the request.
 *
 * The distinction matters for exactly one reason: an API key is presented as
 * `Authorization: Bearer ddk_…`, and a browser that also holds a session
 * cookie would otherwise have a revoked key silently upgraded back to the
 * cookie's identity. `undefined` means "not my credential, keep going";
 * a rejection means "mine, and it is bad".
 *
 * It carries only a status, which the existing sanitized failure path already
 * knows how to render, so no authenticator can put a message of its own into
 * the response body.
 */
export interface AuthenticationRejection {
  readonly rejected: true;
  readonly status: number;
}

/** What one authenticator, or the whole chain, can answer. */
export type AuthenticationOutcome = AuthenticatedPrincipal | AuthenticationRejection | undefined;

export function isAuthenticationRejection(
  outcome: AuthenticationOutcome,
): outcome is AuthenticationRejection {
  return outcome !== undefined && (outcome as AuthenticationRejection).rejected === true;
}

/**
 * Build a terminal refusal.
 * @param status - the HTTP status the chain should answer with
 */
export function rejectAuthentication(status = DEFAULT_AUTHENTICATION_FAILURE_STATUS) {
  return { rejected: true, status } as const satisfies AuthenticationRejection;
}

const declinedVerifiedCredentials = new WeakSet<object>();

/**
 * An authenticator verified the credential on this request and still declined
 * it (Basic, for a subject whose second factor is due). A correct password is
 * not a failed guess, so the caller must not count it against a lockout.
 */
export function markVerifiedCredentialsDeclined(req: object): void {
  declinedVerifiedCredentials.add(req);
}

export function wereVerifiedCredentialsDeclined(req: object): boolean {
  return declinedVerifiedCredentials.has(req);
}

export interface Authenticator {
  /** Stable id, used in logs and in registration diagnostics. */
  readonly id: string;

  /**
   * Whether a principal produced by this authenticator may be written into the
   * express-session store. True only for authenticators whose credential *is*
   * the session. Everything that authenticates from a request header declares
   * false, which is the whole mechanism: the chain never reaches a session
   * write for them, so there is no conditional to get wrong.
   */
  readonly persistsSession: boolean;

  /**
   * Resolve the request to a principal, or undefined to let the next
   * authenticator try, or a rejection to stop the chain.
   *
   * Returning undefined must be indistinguishable between "no credential of my
   * kind was presented" and "the credential was wrong", so a caller cannot
   * probe which one happened. An authenticator that owns an unambiguous prefix
   * returns a rejection instead, and then every failure behind that prefix —
   * malformed, unknown, wrong, revoked, expired — must return the identical
   * rejection, for the same reason.
   */
  authenticate(req: AuthRequest): Promise<AuthenticationOutcome>;

  /**
   * Like `authenticate`, but for the login route only. An authenticator that
   * declines a verified credential on every other route (Basic, for a subject
   * with an active second factor) answers here with the verified identity, so
   * login can start the factor challenge instead of treating the correct
   * password as a wrong one. Absent means `authenticate` applies unchanged.
   */
  authenticateForLogin?(req: AuthRequest): Promise<AuthenticationOutcome>;

  /**
   * The one local subject this authenticator signs in: a Basic provider's
   * account. Absent for everything else. A TOTP factor whose subject no
   * registered authenticator names is orphaned (see `totp-orphans.ts`).
   */
  readonly localSubjectId?: string;

  /**
   * Whether this authenticator signs in the local subject. For an authenticator
   * that owns many (the stored users), where `localSubjectId` names just one.
   * Read on every request, so it must be cheap and must not throw for a subject
   * it does not know.
   */
  ownsLocalSubject?(subjectId: string): boolean;

  /**
   * The role held by a local subject this authenticator owns, read live so a
   * role change applies on the next request.
   */
  roleForLocalSubject?(subjectId: string): Role;

  /**
   * True while roles are in use because this authenticator holds accounts with
   * a role of their own, so a session whose account no longer exists resolves
   * to the least role instead of admin.
   */
  rolesInUse?(): boolean;

  /**
   * Re-check the password of an account this authenticator owns, for actions
   * that ask the person to prove themselves again (TOTP enrollment).
   */
  verifyPasswordForUser?(username: string, password: string): Promise<boolean>;

  /** True while an enabled account of this authenticator holds the admin role. */
  grantsAdminRole?(): boolean;

  /**
   * The role a principal from this authenticator holds, and whether it was
   * configured or defaulted. Absent for the authenticators that only
   * re-present an identity something else established (the session, an API
   * key). Read by `resolvePrincipalRole()` and by the startup check that some
   * authenticator still grants admin.
   */
  readonly grantedRole?: { readonly role: Role; readonly explicit: boolean };

  /**
   * True when this authenticator derives the role from the identity
   * provider's group claims. A session it minted without a role can no longer
   * be trusted as admin once that is configured, so it is dropped and the
   * user signs in again.
   */
  readonly mapsRolesFromClaims?: boolean;

  /**
   * True for the authenticator that reads `Authorization: Basic` headers. A
   * Basic header only counts as a password guess when one is in the chain;
   * without it (OIDC-only, say) the header is just a header.
   */
  readonly readsBasicHeader?: boolean;

  /**
   * Whether this authenticator's presence means a caller can actually get in.
   *
   * Absent means yes. It is declared false by the two authenticators that can
   * only re-present an identity something else already established — the
   * session, and an API key, which cannot exist until somebody authenticated to
   * mint it. A chain holding only those can never admit a first request, so
   * /health must keep reporting 503 rather than open an unguarded dashboard.
   */
  readonly countsTowardReadiness?: boolean;

  /**
   * Optional HTTP status the chain should reject with when nothing in it
   * authenticated. Mirrors Passport's per-strategy `fail(status)`: the first
   * authenticator to name a status wins, and the default is 401.
   */
  getFailureStatus?(req: AuthRequest): number | undefined;
}

export {
  clearAuthenticators,
  getAuthenticators,
  isBasicHeaderAuthenticationRegistered,
  registerAuthenticator,
} from './authenticator-registry.js';

/**
 * Run the chain. Sets `req.principal` and returns it when an authenticator
 * accepts the request, returns a rejection when one refuses terminally, and
 * otherwise returns undefined and leaves the request unauthenticated.
 */
async function runChain(req: AuthRequest, forLogin: boolean): Promise<AuthenticationOutcome> {
  for (const authenticator of getAuthenticators()) {
    const outcome =
      forLogin && authenticator.authenticateForLogin
        ? await authenticator.authenticateForLogin(req)
        : await authenticator.authenticate(req);
    if (outcome === undefined) {
      continue;
    }

    // Terminal: return without touching req.principal, so a rejected request
    // is left unauthenticated rather than half-authenticated, and without
    // running the rest of the chain, so nothing behind it can admit the
    // caller on a different credential.
    if (isAuthenticationRejection(outcome)) {
      return outcome;
    }

    req.principal = outcome;
    if (authenticator.persistsSession) {
      writeSessionPrincipal(req, outcome);
    }
    return outcome;
  }

  return undefined;
}

export async function authenticateRequest(req: AuthRequest): Promise<AuthenticationOutcome> {
  return runChain(req, false);
}

/** Run the chain for the login route, where a verified password is reported even when a factor is due. */
export async function authenticateLoginRequest(req: AuthRequest): Promise<AuthenticationOutcome> {
  return runChain(req, true);
}

/**
 * The status to reject with once the whole chain has declined. 401 unless an
 * authenticator asks for something else — Basic asks for 400 on a syntactically
 * broken `Authorization` header, which is what passport-http did.
 */
export function getAuthenticationFailureStatus(req: AuthRequest): number {
  for (const authenticator of getAuthenticators()) {
    const status = authenticator.getFailureStatus?.(req);
    if (status !== undefined) {
      return status;
    }
  }

  return DEFAULT_AUTHENTICATION_FAILURE_STATUS;
}
