/**
 * Local user administration (RBAC S8a).
 *
 * Mounted at `/api/v1/users`. Every route is session-only with an `admin` role
 * floor: an API key is refused by the scope check before a handler runs, so a
 * key can never mint a standing login that outlives it. Anonymous access and a
 * session that signed in with a recovery code are refused for the same reason
 * (an account outlives anonymous access and a factor reset).
 *
 * Accounts configured through `DD_AUTH_BASIC_*` are listed read-only and always
 * win a name collision. Two guards keep an admin from locking the instance out:
 * `self-modification` (you cannot delete, disable or demote yourself) and
 * `last-admin` (a change may not leave nothing that grants admin).
 *
 * A role change needs no session work, the role is read per request. Disable,
 * delete and a password reset cut the user's sessions at once.
 *
 * Keys are the credential that outlives a session, so a change that lowers a
 * person's authority also ends the keys they minted that the new role no
 * longer covers (everything, on disable or delete). A key is checked against
 * its scopes rather than its minter on each request, and an OIDC or
 * environment-configured minter cannot be looked up later, so the cut has to
 * happen here, when the change is made.
 */
import express, { type Request, type Response } from 'express';
import nocache from 'nocache';
import { hashPassword } from '../authentications/providers/basic/password-hash.js';
import {
  deleteEnrollment,
  getEnrollmentBySubject,
  getFactorBySubject,
  getSubjectVersion,
  removeFactor,
  revokeSessionsIssuedBefore,
} from '../store/totp.js';
import {
  countEnabledAdmins,
  createUser,
  deleteUser,
  getUserById,
  isUserRole,
  listUsers,
  type StoredUser,
  USER_ROLES,
  UserConflictError,
  type UserRole,
  type UserValidationError,
  updateUser,
  validateUsername,
} from '../store/users.js';
import { destroyOtherSubjectSessions } from '../util/session-limit.js';
import { refuseAnonymousEnrollment } from './anonymous-enrollment.js';
import { revokeKeysBeyondRole } from './api-key-revocation.js';
import { recordAuditEvent } from './audit-events.js';
import type { AuthRequest } from './auth-types.js';
import { getAuthenticators } from './authenticator-registry.js';
import { sendErrorResponse } from './error-response.js';
import { refuseRecoveryAssuranceSession } from './recovery-assurance.js';
import { roleAtLeast } from './roles.js';
import { SESSION_ONLY, scoped } from './route-scopes.js';
import { closeStreamsForLocalSubjects } from './session-streams.js';
import {
  type EnvBasicUser,
  findEnvBasicUserByName,
  isShadowedByEnvironment,
  listEnvBasicUsers,
  STORED_USERS_PROVIDER_ID,
  storedUserSubjectId,
} from './stored-users-authenticator.js';
import { deleteLoginChallengesForSubject } from './totp-challenge.js';
import { deriveSubjectId, isSecondFactorRequired } from './totp-identity.js';

const router = express.Router();

const MIN_PASSWORD_LENGTH = 12;
/** The same ceiling the password re-check applies, so a stored password can always be re-entered. */
const MAX_PASSWORD_LENGTH = 1024;

const AUDIT_SENTINEL = 'users';
const PATCHABLE_FIELDS = ['role', 'disabled', 'password'] as const;

interface UserView {
  id: string;
  username: string;
  role: UserRole;
  disabled: boolean;
  source: 'database' | 'environment';
  createdAt: string | null;
  updatedAt: string | null;
  twoFactor: boolean;
  shadowed?: true;
}

function toStoredView(user: StoredUser): UserView {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    disabled: user.disabled,
    source: 'database',
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    twoFactor: isSecondFactorRequired(storedUserSubjectId(user.username)),
    ...(isShadowedByEnvironment(user) ? { shadowed: true as const } : {}),
  };
}

function toEnvironmentView(user: EnvBasicUser): UserView {
  return {
    id: user.providerId,
    username: user.username,
    role: user.role,
    disabled: false,
    source: 'environment',
    createdAt: null,
    updatedAt: null,
    twoFactor: isSecondFactorRequired(deriveSubjectId(user.providerId, user.username)),
  };
}

function getBody(req: Request): Record<string, unknown> {
  const body = req.body;
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

function conflict(res: Response, message: string, reason: string): void {
  sendErrorResponse(res, 409, { message, details: { reason } });
}

/** Refuse the callers that must not mint or change logins. True when the request was answered. */
function refuseUnsuitableCaller(req: Request, res: Response, action: string): boolean {
  return (
    refuseAnonymousEnrollment(req, res, action) || refuseRecoveryAssuranceSession(req, res, action)
  );
}

/** The subject the calling session or Basic header proved, if it is a local one. */
function getCallerSubjectId(req: Request): string | undefined {
  const principal = (req as AuthRequest).principal;
  if (principal === undefined || !('identity' in principal)) {
    return undefined;
  }
  return 'subjectId' in principal.identity ? principal.identity.subjectId : undefined;
}

function isCaller(req: Request, user: StoredUser): boolean {
  const subjectId = getCallerSubjectId(req);
  return subjectId !== undefined && subjectId === storedUserSubjectId(user.username);
}

/**
 * Whether something other than `user` would still grant admin: an env Basic
 * admin, an OIDC provider or anonymous access that grants it, or another
 * enabled stored admin.
 */
function adminGrantRemainsWithout(user: StoredUser): boolean {
  const elsewhere = getAuthenticators().some(
    (authenticator) =>
      authenticator.id !== STORED_USERS_PROVIDER_ID && authenticator.grantedRole?.role === 'admin',
  );
  return elsewhere || countEnabledAdmins(user.id) > 0;
}

function isEnabledAdmin(user: StoredUser): boolean {
  return user.role === 'admin' && !user.disabled;
}

/**
 * Who is making the change, spelled the way a revocation records it. Only
 * called from handlers behind `scoped(SESSION_ONLY, ...)`, which refuse a
 * request without a principal before the handler runs.
 */
function getRevoker(req: Request): string {
  return `user:${(req as Required<Pick<AuthRequest, 'principal'>>).principal.username}`;
}

/** Cut every session of a stored user, now. */
async function revokeUserSessions(req: Request, user: StoredUser): Promise<void> {
  const subjectId = storedUserSubjectId(user.username);
  revokeSessionsIssuedBefore(subjectId, user.username, Date.now());
  // Streams opened with an Authorization header hang off the subject, not a
  // session, and a challenge issued before this moment could still complete
  // into a viewer session.
  closeStreamsForLocalSubjects([subjectId]);
  deleteLoginChallengesForSubject(subjectId);
  const { sessionStore } = req as AuthRequest;
  // Without a store there is nothing to destroy; the marker above already
  // invalidates whatever a session cookie still carries.
  if (sessionStore !== undefined) {
    await destroyOtherSubjectSessions({
      subjectId,
      username: user.username,
      sessionStore,
      currentSessionId: undefined,
    });
  }
}

/** Drop the factor, recovery codes and pending enrollment of a deleted user so a re-created name inherits none. */
function removeUserFactor(user: StoredUser): void {
  const subjectId = storedUserSubjectId(user.username);
  if (getFactorBySubject(subjectId) !== undefined) {
    removeFactor({ subjectId, expectedFactorVersion: getSubjectVersion(subjectId) });
  }
  const pending = getEnrollmentBySubject(subjectId);
  if (pending !== undefined) {
    deleteEnrollment(pending.enrollmentId);
  }
}

function auditUserEvent(
  action: 'user-created' | 'user-updated' | 'user-deleted',
  details: string,
): void {
  recordAuditEvent({ action, status: 'success', containerName: AUDIT_SENTINEL, details });
}

function validatePassword(password: unknown): string | undefined {
  if (typeof password !== 'string') {
    return 'password must be a string';
  }
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    return `password must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`;
  }
  return undefined;
}

function listAllUsers(_req: Request, res: Response): void {
  res.json({
    data: [...listEnvBasicUsers().map(toEnvironmentView), ...listUsers().map(toStoredView)],
  });
}

async function createStoredUser(req: Request, res: Response): Promise<void> {
  if (refuseUnsuitableCaller(req, res, 'create users')) {
    return;
  }
  const body = getBody(req);

  let username: string;
  try {
    username = validateUsername(body.username);
  } catch (error: unknown) {
    sendErrorResponse(res, 400, (error as UserValidationError).message);
    return;
  }
  const passwordProblem = validatePassword(body.password);
  if (passwordProblem !== undefined) {
    sendErrorResponse(res, 400, passwordProblem);
    return;
  }
  if (!isUserRole(body.role)) {
    sendErrorResponse(res, 400, `role is required and must be one of ${USER_ROLES.join(', ')}`);
    return;
  }
  if (findEnvBasicUserByName(username) !== undefined) {
    conflict(
      res,
      `A user named ${username} is configured in the environment`,
      'managed-by-environment',
    );
    return;
  }

  const passwordHash = await hashPassword(body.password as string);
  let created: StoredUser;
  try {
    created = createUser({ username, passwordHash, role: body.role });
  } catch (error: unknown) {
    if (error instanceof UserConflictError) {
      conflict(res, error.message, 'username-taken');
      return;
    }
    throw error;
  }
  auditUserEvent('user-created', `Created user ${created.username} with role ${created.role}`);
  res.status(201).json(toStoredView(created));
}

interface ParsedPatch {
  role?: UserRole;
  disabled?: boolean;
  password?: string;
}

/** The validated patch, or the 400 message to answer with. */
function parsePatch(body: Record<string, unknown>): ParsedPatch | string {
  const unknownField = Object.keys(body).find(
    (key) => !(PATCHABLE_FIELDS as readonly string[]).includes(key),
  );
  if (unknownField !== undefined) {
    return `Unknown field ${unknownField}. Only ${PATCHABLE_FIELDS.join(', ')} can be changed`;
  }
  const patch: ParsedPatch = {};
  if (body.role !== undefined) {
    if (!isUserRole(body.role)) {
      return `role must be one of ${USER_ROLES.join(', ')}`;
    }
    patch.role = body.role;
  }
  if (body.disabled !== undefined) {
    if (typeof body.disabled !== 'boolean') {
      return 'disabled must be a boolean';
    }
    patch.disabled = body.disabled;
  }
  if (body.password !== undefined) {
    const problem = validatePassword(body.password);
    if (problem !== undefined) {
      return problem;
    }
    patch.password = body.password as string;
  }
  return Object.keys(patch).length === 0
    ? `Send at least one of ${PATCHABLE_FIELDS.join(', ')}`
    : patch;
}

/**
 * The stored user for `:id`, or undefined after answering: 409 for an
 * environment user (their id is the provider id), 404 for anything else.
 */
function findTargetOrAnswer(req: Request, res: Response): StoredUser | undefined {
  const { id } = req.params as { id: string };
  const user = getUserById(id);
  if (user !== undefined) {
    return user;
  }
  if (listEnvBasicUsers().some((envUser) => envUser.providerId === id)) {
    conflict(
      res,
      'This user is configured in the environment and can only be changed there',
      'managed-by-environment',
    );
    return undefined;
  }
  sendErrorResponse(res, 404, 'User not found');
  return undefined;
}

function refuseUnsafeChange(
  req: Request,
  res: Response,
  user: StoredUser,
  next: { role: UserRole; disabled: boolean },
): boolean {
  const demoted = !roleAtLeast(next.role, user.role);
  if (isCaller(req, user) && next.disabled) {
    conflict(res, 'You cannot disable your own account', 'self-modification');
    return true;
  }
  if (isCaller(req, user) && demoted) {
    conflict(res, 'You cannot lower your own role', 'self-modification');
    return true;
  }
  const losesAdmin = isEnabledAdmin(user) && (next.role !== 'admin' || next.disabled);
  if (losesAdmin && !adminGrantRemainsWithout(user)) {
    conflict(res, 'This would leave nothing that grants the admin role', 'last-admin');
    return true;
  }
  return false;
}

async function patchStoredUser(req: Request, res: Response): Promise<void> {
  if (refuseUnsuitableCaller(req, res, 'change users')) {
    return;
  }
  const parsed = parsePatch(getBody(req));
  if (typeof parsed === 'string') {
    sendErrorResponse(res, 400, parsed);
    return;
  }
  const user = findTargetOrAnswer(req, res);
  if (user === undefined) {
    return;
  }
  const next = {
    role: parsed.role ?? user.role,
    disabled: parsed.disabled ?? user.disabled,
  };
  if (refuseUnsafeChange(req, res, user, next)) {
    return;
  }

  const passwordHash =
    parsed.password === undefined ? undefined : await hashPassword(parsed.password);
  const updated = updateUser(user.id, {
    ...(parsed.role === undefined ? {} : { role: parsed.role }),
    ...(parsed.disabled === undefined ? {} : { disabled: parsed.disabled }),
    ...(passwordHash === undefined ? {} : { passwordHash }),
  }) as StoredUser;

  // Keys go first: the session cleanup below can reject, and a key
  // authenticates without looking the user up, so nothing may sit between the
  // change and its revocation.
  // A failing audit insert in the key revocation must not skip the session
  // cleanup, so the sessions go in a finally and the error still propagates.
  try {
    if (parsed.role !== undefined || parsed.disabled !== undefined) {
      revokeKeysBeyondRole(
        updated.username,
        updated.disabled ? null : updated.role,
        getRevoker(req),
      );
    }
  } finally {
    if (parsed.disabled === true || passwordHash !== undefined) {
      await revokeUserSessions(req, updated);
    }
  }
  const changed = PATCHABLE_FIELDS.filter((field) => parsed[field] !== undefined);
  auditUserEvent('user-updated', `Updated user ${updated.username}: ${changed.join(', ')}`);
  res.json(toStoredView(updated));
}

async function deleteStoredUser(req: Request, res: Response): Promise<void> {
  if (refuseUnsuitableCaller(req, res, 'delete users')) {
    return;
  }
  const user = findTargetOrAnswer(req, res);
  if (user === undefined) {
    return;
  }
  if (isCaller(req, user)) {
    conflict(res, 'You cannot delete your own account', 'self-modification');
    return;
  }
  if (isEnabledAdmin(user) && !adminGrantRemainsWithout(user)) {
    conflict(res, 'This would leave nothing that grants the admin role', 'last-admin');
    return;
  }

  // Keys first, before anything that can fail: once the row is gone a retry
  // is a 404, and a key authenticates without a user lookup.
  // If the key revocation's audit insert fails, the sessions still go and the
  // error propagates; the user row stays, so a retry finds it.
  try {
    revokeKeysBeyondRole(user.username, null, getRevoker(req));
  } catch (error: unknown) {
    await revokeUserSessions(req, user);
    throw error;
  }
  deleteUser(user.id);
  removeUserFactor(user);
  await revokeUserSessions(req, user);
  auditUserEvent('user-deleted', `Deleted user ${user.username}`);
  res.status(204).send();
}

export function init(): express.Router {
  router.use(nocache());
  router.get('/', scoped(SESSION_ONLY, listAllUsers, { role: 'admin' }));
  router.post('/', scoped(SESSION_ONLY, createStoredUser, { role: 'admin' }));
  router.patch('/:id', scoped(SESSION_ONLY, patchStoredUser, { role: 'admin' }));
  router.delete('/:id', scoped(SESSION_ONLY, deleteStoredUser, { role: 'admin' }));
  return router;
}
