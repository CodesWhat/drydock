/**
 * Re-authenticating a database user for TOTP enrollment: the sign-in provider
 * of the session is the stored-users authenticator, not a registry component.
 */
const { mockRegistryState } = vi.hoisted(() => ({
  mockRegistryState: { authentication: {} as Record<string, unknown> },
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() })),
    warn: vi.fn(),
    info: vi.fn(),
  },
}));
vi.mock('../registry/index.js', () => ({ getState: () => mockRegistryState }));

import type { Request, Response } from 'express';
import { hashPassword } from '../authentications/providers/basic/password-hash.js';
import type { Database } from '../store/db/driver.js';
import * as totpStore from '../store/totp.js';
import * as usersStore from '../store/users.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { clearAuthenticators, registerAuthenticator } from './authenticator-chain.js';
import {
  STORED_USERS_PROVIDER_ID,
  storedUserSubjectId,
  storedUsersAuthenticator,
} from './stored-users-authenticator.js';
import { type ManagementContext, reauthenticate } from './totp-management.js';

const PASSWORD = 'a-long-password-1';
let db: Database;

function context(providerId: string): ManagementContext {
  return {
    username: 'vera',
    subjectId: storedUserSubjectId('vera'),
    providerId,
    factorVersion: 0,
  } as unknown as ManagementContext;
}

function fakeResponse() {
  const res = { status: vi.fn(), json: vi.fn(), set: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}

const req = { ip: '127.0.0.1', headers: {} } as unknown as Request;

beforeEach(async () => {
  db = createMigratedMemoryDatabase();
  totpStore.createCollections(db);
  usersStore.createCollections(db);
  clearAuthenticators();
  registerAuthenticator(storedUsersAuthenticator);
  usersStore.createUser({
    username: 'vera',
    passwordHash: await hashPassword(PASSWORD),
    role: 'viewer',
  });
});

afterEach(() => {
  clearAuthenticators();
  db.close();
});

describe('reauthenticate for a stored user', () => {
  test('the right password passes', async () => {
    const res = fakeResponse();
    const result = await reauthenticate(
      req,
      res as unknown as Response,
      context(STORED_USERS_PROVIDER_ID),
      { password: PASSWORD },
      undefined,
    );
    expect(result).toEqual({});
    expect(res.status).not.toHaveBeenCalled();
  });

  test('a wrong password is refused with 403', async () => {
    const res = fakeResponse();
    const result = await reauthenticate(
      req,
      res as unknown as Response,
      context(STORED_USERS_PROVIDER_ID),
      { password: 'wrong-password-123' },
      undefined,
    );
    expect(result).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('a provider nothing registered is 503', async () => {
    const res = fakeResponse();
    const result = await reauthenticate(
      req,
      res as unknown as Response,
      context('basic.missing'),
      { password: PASSWORD },
      undefined,
    );
    expect(result).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(503);
  });
});
