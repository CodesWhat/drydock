import { i18n } from '../boot/i18n';
import { readJsonResponse } from '../utils/api';

type UserRole = 'viewer' | 'operator' | 'admin';

/** A user as `/api/v1/users` returns it. There is no password field, by shape. */
interface UserView {
  id: string;
  username: string;
  role: UserRole;
  disabled: boolean;
  source: 'database' | 'environment';
  createdAt: string | null;
  updatedAt: string | null;
  twoFactor: boolean;
  shadowed?: boolean;
}

interface CreateUserInput {
  username: string;
  password: string;
  role: UserRole;
}

interface UpdateUserInput {
  role?: UserRole;
  disabled?: boolean;
  password?: string;
}

/** The `details.reason` values the API attaches to a 409. */
type UserConflictReason =
  | 'username-taken'
  | 'managed-by-environment'
  | 'self-modification'
  | 'last-admin';

const CONFLICT_REASONS: readonly string[] = [
  'username-taken',
  'managed-by-environment',
  'self-modification',
  'last-admin',
];

/** A failed request that keeps the status and conflict reason the tab branches on. */
class UsersHttpError extends Error {
  readonly status: number;
  readonly reason?: UserConflictReason;

  constructor(status: number, message: string, reason?: UserConflictReason) {
    super(message);
    this.name = 'UsersHttpError';
    this.status = status;
    if (reason !== undefined) {
      this.reason = reason;
    }
  }
}

const BASE_PATH = '/api/v1/users';

async function throwForResponse(response: Response, fallback: string): Promise<never> {
  const payload = await response.json().catch(() => null);
  const body = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const message =
    typeof body.error === 'string' && body.error.trim()
      ? body.error
      : `${fallback} (HTTP ${response.status})`;
  const details = body.details && typeof body.details === 'object' ? body.details : undefined;
  const rawReason = (details as { reason?: unknown } | undefined)?.reason;
  const reason =
    response.status === 409 && typeof rawReason === 'string' && CONFLICT_REASONS.includes(rawReason)
      ? (rawReason as UserConflictReason)
      : undefined;
  throw new UsersHttpError(response.status, message, reason);
}

async function listUsers(): Promise<UserView[]> {
  const response = await fetch(BASE_PATH, { credentials: 'include' });
  if (!response.ok) {
    return throwForResponse(response, i18n.global.t('usersTab.errors.load'));
  }
  const payload = await readJsonResponse<{ data?: UserView[] }>(response, 'Users');
  return Array.isArray(payload?.data) ? payload.data : [];
}

async function createUser(input: CreateUserInput): Promise<UserView> {
  const response = await fetch(BASE_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      username: input.username,
      password: input.password,
      role: input.role,
    }),
  });
  if (!response.ok) {
    return throwForResponse(response, i18n.global.t('usersTab.errors.create'));
  }
  return readJsonResponse<UserView>(response, 'Users');
}

async function updateUser(id: string, input: UpdateUserInput): Promise<UserView> {
  const response = await fetch(`${BASE_PATH}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    return throwForResponse(response, i18n.global.t('usersTab.errors.update'));
  }
  return readJsonResponse<UserView>(response, 'Users');
}

/** Resolves on 204. */
async function deleteUser(id: string): Promise<void> {
  const response = await fetch(`${BASE_PATH}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    credentials: 'include',
  });
  if (!response.ok) {
    return throwForResponse(response, i18n.global.t('usersTab.errors.delete'));
  }
}

export {
  type CreateUserInput,
  createUser,
  deleteUser,
  listUsers,
  type UpdateUserInput,
  type UserConflictReason,
  type UserRole,
  UsersHttpError,
  type UserView,
  updateUser,
};
