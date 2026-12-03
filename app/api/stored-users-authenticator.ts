/**
 * The one authenticator behind every database-backed user (RBAC S8a).
 *
 * Env-configured Basic providers each register their own authenticator. Stored
 * users are many accounts that change at runtime, so a single authenticator
 * owns them all and answers per subject through the optional members of the
 * `Authenticator` interface. It behaves like Basic on the wire: it reads an
 * `Authorization: Basic` header, persists no session, declines a verified
 * password on the header path when a second factor is due, and answers it on
 * the login path so the login route can start the challenge.
 *
 * A name that matches an env Basic user case-insensitively is refused here: the
 * environment wins, so a database row can never shadow or impersonate an
 * account configured in the environment.
 */
import {
  getBasicAuthorizationFailureStatus,
  parseBasicAuthorization,
} from '../authentications/providers/basic/basic-authorization.js';
import { hashPassword, verifyPassword } from '../authentications/providers/basic/password-hash.js';
import { recordAuthLogin } from '../prometheus/auth.js';
import * as registry from '../registry/index.js';
import {
  countEnabledAdmins,
  getUserCredentialByUsername,
  hasEnabledUsers,
  hasUsers,
  listUsers,
  type StoredUser,
  usernameKey,
} from '../store/users.js';
import type { AuthRequest } from './auth-types.js';
import { type Authenticator, markVerifiedCredentialsDeclined } from './authenticator-chain.js';
import type { AuthenticatedPrincipal } from './principal.js';
import type { Role } from './roles.js';
import { deriveSubjectId, isSecondFactorRequired, resolveLocalIdentity } from './totp-identity.js';
import { assertNotShadowedByOrphanedFactor } from './totp-orphans.js';

/** Provider id every stored user signs in under. */
export const STORED_USERS_PROVIDER_ID = 'users.local';

export interface EnvBasicUser {
  providerId: string;
  username: string;
  role: Role;
  explicitRole: boolean;
}

interface BasicComponentLike {
  getRole?: () => Role;
  getStrategyDescription?: () => { type?: string };
  configuration?: { user?: unknown; role?: unknown };
}

/** The Basic users configured through the environment, read from the live registry. */
export function listEnvBasicUsers(): EnvBasicUser[] {
  const found: EnvBasicUser[] = [];
  for (const [providerId, component] of Object.entries(registry.getState().authentication)) {
    const basic = component as unknown as BasicComponentLike;
    if (basic.getStrategyDescription?.().type !== 'basic') {
      continue;
    }
    const username = basic.configuration?.user;
    if (typeof username !== 'string' || username.length === 0) {
      continue;
    }
    found.push({
      providerId,
      username,
      role: basic.getRole?.() ?? 'admin',
      explicitRole: basic.configuration?.role !== undefined,
    });
  }
  return found;
}

/** The env Basic user whose name equals `username` ignoring case, if any. */
export function findEnvBasicUserByName(username: string): EnvBasicUser | undefined {
  const key = usernameKey(username);
  return listEnvBasicUsers().find((user) => usernameKey(user.username) === key);
}

/** Whether a stored user is hidden because an env Basic user holds the same name. */
export function isShadowedByEnvironment(user: Pick<StoredUser, 'username'>): boolean {
  return findEnvBasicUserByName(user.username) !== undefined;
}

/** The subject a stored user's sessions and second factor are keyed on. */
export function storedUserSubjectId(username: string): string {
  return deriveSubjectId(STORED_USERS_PROVIDER_ID, username);
}

let dummyHash: Promise<string> | undefined;

/** A real hash to verify unknown names against, so they cost what a known name costs. */
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword('drydock-unknown-user-timing-pad');
  return dummyHash;
}

function findUserBySubject(subjectId: string): StoredUser | undefined {
  return listUsers().find((user) => storedUserSubjectId(user.username) === subjectId);
}

/** Whether an enabled stored admin that env does not shadow exists. */
function storedAdminGrantsAdmin(): boolean {
  if (countEnabledAdmins() === 0) {
    return false;
  }
  return listUsers().some(
    (user) => user.role === 'admin' && !user.disabled && !isShadowedByEnvironment(user),
  );
}

async function verifyCredentials(
  req: AuthRequest,
): Promise<(AuthenticatedPrincipal & { kind: 'basic' }) | undefined> {
  // No enabled user means nothing to enumerate: skip parsing and the dummy
  // verify an unconfigured install would otherwise pay on every Basic header.
  if (!hasEnabledUsers()) {
    return undefined;
  }
  const authorization = parseBasicAuthorization(req.headers?.authorization);
  if (authorization.outcome !== 'credentials') {
    return undefined;
  }
  const { userid, password } = authorization;
  const credential = getUserCredentialByUsername(userid);
  const usable =
    credential !== undefined &&
    !credential.disabled &&
    findEnvBasicUserByName(userid) === undefined;
  // Always one verification, against a dummy hash when the name is unknown, so
  // latency does not tell a caller which names exist.
  const hash = usable ? credential.passwordHash : await getDummyHash();
  const matches = await verifyPassword(password, hash);
  if (!usable || !matches) {
    recordAuthLogin('invalid', 'basic');
    return undefined;
  }
  recordAuthLogin('success', 'basic');
  const identity = resolveLocalIdentity(STORED_USERS_PROVIDER_ID, credential.username);
  assertNotShadowedByOrphanedFactor(identity.subjectId);
  return { kind: 'basic', username: credential.username, identity };
}

export const storedUsersAuthenticator: Authenticator = {
  id: STORED_USERS_PROVIDER_ID,
  persistsSession: false,
  get readsBasicHeader(): boolean {
    return hasEnabledUsers();
  },
  // With no enabled stored user this authenticator can admit nobody, so it must
  // not make an unconfigured install look ready.
  get countsTowardReadiness(): boolean {
    return hasEnabledUsers();
  },
  async authenticate(req: AuthRequest) {
    const principal = await verifyCredentials(req);
    if (principal === undefined) {
      return undefined;
    }
    if (isSecondFactorRequired(principal.identity.subjectId)) {
      markVerifiedCredentialsDeclined(req);
      return undefined;
    }
    return principal;
  },
  authenticateForLogin: (req: AuthRequest) => verifyCredentials(req),
  getFailureStatus: (req: AuthRequest) =>
    hasEnabledUsers() ? getBasicAuthorizationFailureStatus(req.headers?.authorization) : undefined,
  ownsLocalSubject: (subjectId: string) => hasUsers() && findUserBySubject(subjectId) !== undefined,
  roleForLocalSubject(subjectId: string): Role {
    const user = findUserBySubject(subjectId);
    // A disabled or shadowed account holds nothing; its sessions are revoked anyway.
    if (user === undefined || user.disabled || isShadowedByEnvironment(user)) {
      return 'viewer';
    }
    return user.role;
  },
  rolesInUse: () => hasUsers(),
  grantsAdminRole: storedAdminGrantsAdmin,
  async verifyPasswordForUser(username: string, password: string): Promise<boolean> {
    const credential = getUserCredentialByUsername(username);
    const usable = credential !== undefined && !credential.disabled;
    const hash = usable ? credential.passwordHash : await getDummyHash();
    const matches = typeof password === 'string' && (await verifyPassword(password, hash));
    return usable && matches;
  },
};
