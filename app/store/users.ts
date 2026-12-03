/**
 * Database-backed local users (RBAC S8a).
 *
 * Backed by the `users` table. A row is one local account an admin created
 * through `/api/v1/users`; accounts configured through `DD_AUTH_BASIC_*` stay in
 * the environment and are not stored here. The username is immutable: the
 * account's second-factor subject is derived from it, so a rename would orphan
 * its factor. Uniqueness is on the lowercased `username_key`.
 *
 * The password hash is returned only by `getUserCredentialByUsername`, which
 * the sign-in path uses. Every other read returns a `StoredUser`, which has no
 * hash field by shape.
 */
import crypto from 'node:crypto';
import logger from '../log/index.js';
import type { Database, Row } from './db/driver.js';
import { StoreConstraintError } from './db/driver.js';

const log = logger.child({ component: 'store.users' });

export const USER_ROLES = ['viewer', 'operator', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const USERNAME_MAX_LENGTH = 64;
const USERNAME_PATTERN = /^[A-Za-z0-9._@-]+$/;

export interface StoredUser {
  id: string;
  username: string;
  role: UserRole;
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StoredUserCredential extends StoredUser {
  passwordHash: string;
}

export class UserValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserValidationError';
  }
}

export class UserConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserConflictError';
  }
}

let db: Database | undefined;

/**
 * Wire the store to the shared SQLite database. Schema creation is the
 * migration runner's job; this only captures the handle.
 * @param database
 */
export function createCollections(database: Database): void {
  db = database;
}

function requireDb(): Database {
  if (!db) {
    throw new Error('users collection not initialized');
  }
  return db;
}

/** The lowercase form uniqueness and env-collision checks compare on. */
export function usernameKey(username: string): string {
  return username.toLowerCase();
}

/**
 * Check a username against the rule `[A-Za-z0-9._@-]{1,64}`.
 * @param username
 */
export function validateUsername(username: unknown): string {
  if (typeof username !== 'string' || username.length === 0) {
    throw new UserValidationError('username must be a non-empty string');
  }
  if (username.length > USERNAME_MAX_LENGTH) {
    throw new UserValidationError(`username must be at most ${USERNAME_MAX_LENGTH} characters`);
  }
  if (!USERNAME_PATTERN.test(username)) {
    throw new UserValidationError(
      'username may only contain letters, digits, ".", "_", "@" and "-"',
    );
  }
  return username;
}

export function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value);
}

function rowToUser(row: Row): StoredUser {
  return {
    id: String(row.id),
    username: String(row.username),
    role: String(row.role) as UserRole,
    disabled: Number(row.disabled) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function createUser(input: {
  username: string;
  passwordHash: string;
  role: UserRole;
  now?: Date;
}): StoredUser {
  const database = requireDb();
  const username = validateUsername(input.username);
  if (!isUserRole(input.role)) {
    throw new UserValidationError(`role must be one of ${USER_ROLES.join(', ')}`);
  }
  const id = crypto.randomUUID();
  const nowIso = (input.now ?? new Date()).toISOString();
  try {
    database
      .prepare(
        `INSERT INTO users
           (id, username, username_key, password_hash, role, disabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(id, username, usernameKey(username), input.passwordHash, input.role, nowIso, nowIso);
  } catch (error: unknown) {
    if (error instanceof StoreConstraintError) {
      throw new UserConflictError(`A user named ${username} already exists`);
    }
    throw error;
  }
  log.info({ id, role: input.role }, 'Created user');
  return getUserById(id) as StoredUser;
}

/** Every stored user, oldest first. */
export function listUsers(): StoredUser[] {
  if (!db) {
    return [];
  }
  return db.prepare('SELECT * FROM users ORDER BY created_at, id').all().map(rowToUser);
}

export function getUserById(id: string): StoredUser | undefined {
  const row = requireDb().prepare('SELECT * FROM users WHERE id = ?').get(id);
  return row ? rowToUser(row) : undefined;
}

/** Exact, case-sensitive match: the spelling a user signs in with is the spelling they were created with. */
export function getUserByUsername(username: string): StoredUser | undefined {
  const row = requireDb().prepare('SELECT * FROM users WHERE username = ?').get(username);
  return row ? rowToUser(row) : undefined;
}

/** The sign-in path's read: the user and the hash to verify against. */
export function getUserCredentialByUsername(username: string): StoredUserCredential | undefined {
  if (!db) {
    return undefined;
  }
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  return row ? { ...rowToUser(row), passwordHash: String(row.password_hash) } : undefined;
}

/** Whether any stored user exists, enabled or not. A cheap read the request path may call. */
export function hasUsers(): boolean {
  if (!db) {
    return false;
  }
  return db.prepare('SELECT 1 FROM users LIMIT 1').get() !== undefined;
}

export function hasEnabledUsers(): boolean {
  if (!db) {
    return false;
  }
  return db.prepare('SELECT 1 FROM users WHERE disabled = 0 LIMIT 1').get() !== undefined;
}

/** Enabled admins, optionally leaving one user out (the one a change is about to demote or disable). */
export function countEnabledAdmins(excludeId?: string): number {
  if (!db) {
    return 0;
  }
  const row = db
    .prepare(
      `SELECT COUNT(*) AS admins FROM users
       WHERE role = 'admin' AND disabled = 0 AND id <> ?`,
    )
    .get(excludeId ?? '');
  return Number((row as Row).admins);
}

export interface UserUpdate {
  role?: UserRole;
  disabled?: boolean;
  passwordHash?: string;
  now?: Date;
}

/** Apply a partial update. Returns the user as stored afterwards, or undefined for an unknown id. */
export function updateUser(id: string, update: UserUpdate): StoredUser | undefined {
  const database = requireDb();
  if (update.role !== undefined && !isUserRole(update.role)) {
    throw new UserValidationError(`role must be one of ${USER_ROLES.join(', ')}`);
  }
  const sets: string[] = [];
  const values: Array<string | number> = [];
  if (update.role !== undefined) {
    sets.push('role = ?');
    values.push(update.role);
  }
  if (update.disabled !== undefined) {
    sets.push('disabled = ?');
    values.push(update.disabled ? 1 : 0);
  }
  if (update.passwordHash !== undefined) {
    sets.push('password_hash = ?');
    values.push(update.passwordHash);
  }
  sets.push('updated_at = ?');
  values.push((update.now ?? new Date()).toISOString());
  const result = database
    .prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`)
    .run(...values, id);
  return result.changes === 0 ? undefined : getUserById(id);
}

/** Delete a user. Returns whether a row was removed. */
export function deleteUser(id: string): boolean {
  const result = requireDb().prepare('DELETE FROM users WHERE id = ?').run(id);
  if (result.changes > 0) {
    log.info({ id }, 'Deleted user');
  }
  return result.changes > 0;
}
