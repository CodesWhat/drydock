/**
 * The authenticated identity carried on a request.
 *
 * Replaces Passport's `req.user` truthiness check. `req.user` was an untyped
 * bag whose absence meant two different things — "nobody authenticated" and
 * "anonymous access was granted" — because passport-anonymous granted access by
 * calling `pass()` without ever setting a user. `req.principal` makes that
 * distinction explicit: anonymous access produces a principal whose `kind` says
 * so, and the two questions are asked with two different helpers.
 */

import type { ApiKeyRestrictions } from '../store/api-key.js';
import type { Role } from './roles.js';
import type { LocalIdentityFields } from './totp-identity.js';

interface PrincipalBase {
  readonly username: string;
}

/**
 * Every principal that is a person rather than a key carries a role.
 *
 * Set on the principal only when the authenticator asserts it for the request
 * (anonymous access does). Otherwise it is resolved per request from the
 * account that signed the principal in, by `resolvePrincipalRole()`, which
 * answers `admin` for anything that configured nothing.
 */
interface HumanPrincipalBase extends PrincipalBase {
  readonly role?: Role;
}

/**
 * What a stored session says about where its identity came from. Absent on a
 * legacy `{ username }` session, whose origin was never recorded.
 */
export type SessionIdentity =
  | {
      readonly type: 'oidc';
      readonly role?: Role;
      /** The authenticator that minted the session; absent on one minted before it was recorded. */
      readonly providerId?: string;
      /**
       * The linked (issuer, subject) identity the login resolved to. Absent on a
       * session minted before identities existed, which falls back to its username.
       */
      readonly identityId?: string;
      /**
       * SHA-256 digests of the identity provider's own session id (`sid` claim) and
       * subject, recorded at login so a back-channel logout token can find the
       * session. A digest, so an id of any length fits. Absent when the provider
       * sent none, and on a session minted before they were recorded.
       */
      readonly idpSidHash?: string;
      readonly idpSubHash?: string;
      /**
       * SHA-256 digests of the issuer and client id the login was verified
       * against; a logout matches on both. A digest, so a value of any length
       * fits a session row.
       */
      readonly idpIssHash?: string;
      readonly idpClientIdHash?: string;
      /** When the login completed, in milliseconds. A logout never ends a session newer than itself. */
      readonly issuedAt?: number;
    }
  | ({ readonly type: 'local' } & LocalIdentityFields);

/** Identity restored from an existing express-session cookie. */
interface SessionPrincipal extends HumanPrincipalBase {
  readonly kind: 'session';
  readonly identity?: SessionIdentity;
}

/**
 * Identity proven by an `Authorization: Basic` header on this request.
 * `identity` is the stable local subject the credential verified.
 */
interface BasicPrincipal extends HumanPrincipalBase {
  readonly kind: 'basic';
  readonly identity: LocalIdentityFields;
}

/** Identity proven by an `Authorization: Bearer` OIDC access token. */
interface OidcPrincipal extends HumanPrincipalBase {
  readonly kind: 'oidc';
  /** The authenticator that signed the user in, recorded when it becomes a session. */
  readonly providerId?: string;
  /** The linked (issuer, subject) identity this login or token resolved to. */
  readonly identityId?: string;
  /** Digests of the provider's `sid` and `sub` for a browser login, kept on the session for back-channel logout. */
  readonly idpSidHash?: string;
  readonly idpSubHash?: string;
  readonly idpIssHash?: string;
  readonly idpClientIdHash?: string;
  readonly issuedAt?: number;
}

/**
 * Access granted without credentials because anonymous auth is configured and
 * explicitly confirmed. Carries no identity: see {@link isIdentityPrincipal}.
 */
interface AnonymousPrincipal extends HumanPrincipalBase {
  readonly kind: 'anonymous';
}

/**
 * Identity proven by a scoped API key.
 *
 * `username` is the operator-supplied key name, which is not unique — two keys
 * may share one. `keyId` is the identity anything that must distinguish them
 * keys on, which is why the rate limiter buckets on it rather than on the name.
 */
interface ApiKeyPrincipal extends PrincipalBase {
  readonly kind: 'api-key';
  readonly keyId: string;
  readonly scopes: readonly string[];
  /** Null for a key minted from a human session; those never cascade. */
  readonly parentKeyId: string | null;
  /** Agent, watcher and group allowlists from the verified record; absent when unrestricted. */
  readonly restrictions?: ApiKeyRestrictions;
  /** Per-key request ceiling; falls back to the global limit when absent. */
  readonly rateLimitMax?: number;
}

/**
 * Every identity Drydock can put on a request. `kind` is the discriminant:
 * consumers branch on it instead of probing for the presence of a field.
 *
 * The members are not exported individually. Narrowing on `kind` gets you the
 * right one without naming it, and `api-key` is declared here rather than in
 * Phase 11.1 so the set of identities is written down in exactly one place.
 */
export type AuthenticatedPrincipal =
  | SessionPrincipal
  | BasicPrincipal
  | OidcPrincipal
  | AnonymousPrincipal
  | ApiKeyPrincipal;

/**
 * Username reported for a request that authenticated anonymously. Kept as the
 * principal's `username` (rather than leaving it blank) so response bodies and
 * preference lookups read the same field for every principal kind.
 */
export const ANONYMOUS_USERNAME = 'anonymous';

/** Anything carrying a principal: an Express request, or a test double. */
export type PrincipalCarrier = {
  principal?: AuthenticatedPrincipal;
};

declare global {
  namespace Express {
    interface Request {
      principal?: AuthenticatedPrincipal;
    }
  }
}

export function getPrincipal(req: PrincipalCarrier): AuthenticatedPrincipal | undefined {
  return req.principal;
}

/**
 * Did this request authenticate at all? This is the access gate, and it is true
 * for anonymous access.
 */
export function isAuthenticated(req: PrincipalCarrier): boolean {
  return req.principal !== undefined;
}

/** Every principal except the anonymous one: the kinds that name someone. */
type IdentityPrincipal = Exclude<AuthenticatedPrincipal, { kind: 'anonymous' }>;

/**
 * Does this request carry a real identity — something worth keying a rate limit
 * or an audit record on? False for anonymous, which is what Passport expressed
 * by leaving `req.user` undefined on the anonymous path.
 */
export function isIdentityPrincipal(
  principal: AuthenticatedPrincipal | undefined,
): principal is IdentityPrincipal {
  return principal !== undefined && principal.kind !== 'anonymous';
}

/**
 * Only a verified password may mint a session. A session cookie is not a
 * credential here: if it were, a copied cookie could be traded for a fresh
 * session of its own at `POST /auth/login` and would outlive the owner's
 * logout, and the factor an enrolled subject must present would be skipped.
 * API keys and anonymous access never could, and OIDC sessions are minted by
 * the provider's callback, never by this route.
 */
export function isLoginSessionEligible(
  principal: AuthenticatedPrincipal | undefined,
): principal is Extract<AuthenticatedPrincipal, { kind: 'basic' }> {
  return principal?.kind === 'basic';
}

/**
 * Did this request's session sign in with a recovery code instead of a live
 * code from the authenticator? A recovery code is a bearer secret that proves
 * less than the factor it stands in for, so the few things that must outlast a
 * factor reset ask this before they act (spec 11.1.2 decision 8). Only a local
 * session can be one: keys, OIDC, legacy sessions and anonymous access are not.
 */
export function isRecoveryAssuranceSession(principal: AuthenticatedPrincipal | undefined): boolean {
  return (
    principal?.kind === 'session' &&
    principal.identity?.type === 'local' &&
    principal.identity.assurance === 'recovery'
  );
}

/**
 * Did this principal sign in through OIDC, as a bearer token or a session an
 * OIDC login minted? A legacy session that never recorded its origin is not.
 */
export function isOidcPrincipal(principal: AuthenticatedPrincipal | undefined): boolean {
  return (
    principal?.kind === 'oidc' ||
    (principal?.kind === 'session' && principal.identity?.type === 'oidc')
  );
}

/**
 * The linked OIDC identity id the principal carries, or undefined for a local
 * user, an API key, anonymous access, and an OIDC login that predates identities.
 */
export function getPrincipalIdentityId(
  principal: AuthenticatedPrincipal | undefined,
): string | undefined {
  if (principal?.kind === 'oidc') {
    return principal.identityId;
  }
  if (principal?.kind === 'session' && principal.identity?.type === 'oidc') {
    return principal.identity.identityId;
  }
  return undefined;
}

/**
 * The identified username, or undefined when the request is unauthenticated or
 * anonymous. Returned verbatim — callers that need it trimmed trim it, because
 * the two existing consumers disagree about that and both are load-bearing.
 */
export function getIdentityUsername(req: PrincipalCarrier): string | undefined {
  const principal = req.principal;
  if (!isIdentityPrincipal(principal)) {
    return undefined;
  }
  return typeof principal.username === 'string' ? principal.username : undefined;
}
