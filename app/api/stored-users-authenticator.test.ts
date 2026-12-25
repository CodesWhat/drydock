const { mockLog, mockRegistryState } = vi.hoisted(() => ({
  mockLog: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), child: vi.fn() },
  mockRegistryState: { authentication: {} as Record<string, unknown> },
}));

vi.mock('../log/index.js', () => {
  mockLog.child.mockReturnValue(mockLog);
  return { default: mockLog };
});
vi.mock('../registry/index.js', () => ({ getState: () => mockRegistryState }));

import { hashPassword } from '../authentications/providers/basic/password-hash.js';
import type { Database } from '../store/db/driver.js';
import * as totpStore from '../store/totp.js';
import * as usersStore from '../store/users.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { AuthRequest } from './auth-types.js';
import { wereVerifiedCredentialsDeclined } from './authenticator-chain.js';
import {
  storedUsersAuthenticator as authenticator,
  findEnvBasicUserByName,
  listEnvBasicUsers,
  STORED_USERS_PROVIDER_ID,
  storedUserSubjectId,
} from './stored-users-authenticator.js';
import { enrollFactor, keyringOf, OLD_KEY } from './totp-offline.test.helpers.js';

let db: Database;

function basicRequest(user: string, password: string): AuthRequest {
  const encoded = Buffer.from(`${user}:${password}`, 'utf8').toString('base64');
  return { headers: { authorization: `Basic ${encoded}` } } as unknown as AuthRequest;
}

async function seed(username: string, password: string, role: usersStore.UserRole = 'viewer') {
  return usersStore.createUser({
    username,
    passwordHash: await hashPassword(password),
    role,
  });
}

function envBasic(user: string, role?: string) {
  mockRegistryState.authentication[`basic.${user}`] = {
    getStrategyDescription: () => ({ type: 'basic', name: 'Login' }),
    getRole: () => role ?? 'admin',
    configuration: { user, ...(role ? { role } : {}) },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockLog.child.mockReturnValue(mockLog);
  mockRegistryState.authentication = {};
  db = createMigratedMemoryDatabase();
  totpStore.createCollections(db);
  usersStore.createCollections(db);
});

afterEach(() => {
  db.close();
});

describe('stored users authenticator', () => {
  test('is a header authenticator that is idle until an enabled user exists', async () => {
    expect(authenticator.id).toBe(STORED_USERS_PROVIDER_ID);
    expect(authenticator.persistsSession).toBe(false);
    expect(authenticator.readsBasicHeader).toBe(false);
    expect(authenticator.countsTowardReadiness).toBe(false);
    expect(authenticator.getFailureStatus?.(basicRequest('a', 'b'))).toBeUndefined();
    const user = await seed('alice', 'a-long-password-1');
    expect(authenticator.readsBasicHeader).toBe(true);
    expect(authenticator.countsTowardReadiness).toBe(true);
    expect(authenticator.getFailureStatus?.(basicRequest('a', 'b'))).toBeUndefined();
    usersStore.updateUser(user.id, { disabled: true });
    expect(authenticator.readsBasicHeader).toBe(false);
  });

  test('signs a stored user in and reports a basic principal with the users.local identity', async () => {
    await seed('Alice', 'a-long-password-1', 'operator');
    const principal = await authenticator.authenticate(basicRequest('Alice', 'a-long-password-1'));
    expect(principal).toMatchObject({
      kind: 'basic',
      username: 'Alice',
      identity: {
        subjectId: storedUserSubjectId('Alice'),
        providerId: 'users.local',
        assurance: 'password',
      },
    });
  });

  test('declines a wrong password, an unknown name and a missing header', async () => {
    await seed('alice', 'a-long-password-1');
    await expect(authenticator.authenticate(basicRequest('alice', 'nope-nope-nope'))).resolves.toBe(
      undefined,
    );
    await expect(
      authenticator.authenticate(basicRequest('bob', 'a-long-password-1')),
    ).resolves.toBe(undefined);
    await expect(authenticator.authenticate({ headers: {} } as AuthRequest)).resolves.toBe(
      undefined,
    );
  });

  test('matches the username exactly', async () => {
    await seed('Alice', 'a-long-password-1');
    await expect(
      authenticator.authenticate(basicRequest('alice', 'a-long-password-1')),
    ).resolves.toBe(undefined);
  });

  test('an unknown name still costs one verification', async () => {
    await seed('alice', 'a-long-password-1');
    const passwordHash = await import('../authentications/providers/basic/password-hash.js');
    const spy = vi.spyOn(passwordHash, 'verifyPassword');
    await authenticator.authenticate(basicRequest('ghost', 'whatever-whatever'));
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  test('refuses a disabled user', async () => {
    const user = await seed('alice', 'a-long-password-1');
    usersStore.updateUser(user.id, { disabled: true });
    await expect(
      authenticator.authenticate(basicRequest('alice', 'a-long-password-1')),
    ).resolves.toBe(undefined);
  });

  test('an env Basic user of the same name, in any case, wins', async () => {
    await seed('Alice', 'a-long-password-1');
    envBasic('alice', 'viewer');
    expect(findEnvBasicUserByName('ALICE')).toMatchObject({ username: 'alice', role: 'viewer' });
    await expect(
      authenticator.authenticate(basicRequest('Alice', 'a-long-password-1')),
    ).resolves.toBe(undefined);
    expect(authenticator.grantsAdminRole?.()).toBe(false);
  });

  test('declines on the header path when a second factor is due, answers on the login path', async () => {
    await seed('alice', 'a-long-password-1');
    enrollFactor(STORED_USERS_PROVIDER_ID, 'alice', keyringOf({ k1: OLD_KEY }, 'k1'));
    const req = basicRequest('alice', 'a-long-password-1');
    await expect(authenticator.authenticate(req)).resolves.toBeUndefined();
    expect(wereVerifiedCredentialsDeclined(req)).toBe(true);
    await expect(authenticator.authenticateForLogin?.(req)).resolves.toMatchObject({
      kind: 'basic',
      username: 'alice',
    });
  });

  test('owns its subjects and reads roles live', async () => {
    const user = await seed('alice', 'a-long-password-1', 'viewer');
    const subjectId = storedUserSubjectId('alice');
    expect(authenticator.ownsLocalSubject?.(subjectId)).toBe(true);
    expect(authenticator.ownsLocalSubject?.('other')).toBe(false);
    expect(authenticator.roleForLocalSubject?.(subjectId)).toBe('viewer');
    usersStore.updateUser(user.id, { role: 'admin' });
    expect(authenticator.roleForLocalSubject?.(subjectId)).toBe('admin');
    expect(authenticator.grantsAdminRole?.()).toBe(true);
    usersStore.updateUser(user.id, { disabled: true });
    expect(authenticator.roleForLocalSubject?.(subjectId)).toBe('viewer');
    expect(authenticator.grantsAdminRole?.()).toBe(false);
    expect(authenticator.roleForLocalSubject?.('unknown')).toBe('viewer');
    expect(authenticator.rolesInUse?.()).toBe(true);
  });

  test('re-checks a password for TOTP enrollment', async () => {
    await seed('alice', 'a-long-password-1');
    await expect(authenticator.verifyPasswordForUser?.('alice', 'a-long-password-1')).resolves.toBe(
      true,
    );
    await expect(authenticator.verifyPasswordForUser?.('alice', 'wrong-wrong-wrong')).resolves.toBe(
      false,
    );
    await expect(authenticator.verifyPasswordForUser?.('ghost', 'a-long-password-1')).resolves.toBe(
      false,
    );
  });

  test('with no enabled user it answers before parsing the header or hashing anything', async () => {
    const passwordHash = await import('../authentications/providers/basic/password-hash.js');
    const spy = vi.spyOn(passwordHash, 'verifyPassword');
    const garbled = {
      headers: { authorization: 'Basic !!!not-base64!!!' },
    } as unknown as AuthRequest;
    await expect(authenticator.authenticate(garbled)).resolves.toBe(undefined);
    await expect(authenticator.authenticateForLogin?.(basicRequest('ghost', 'x'))).resolves.toBe(
      undefined,
    );
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('lists env Basic users, skipping other components and basic ones without a user', () => {
    envBasic('root');
    mockRegistryState.authentication.oidc = {
      getStrategyDescription: () => ({ type: 'oidc', name: 'SSO' }),
    };
    mockRegistryState.authentication['basic.empty'] = {
      getStrategyDescription: () => ({ type: 'basic', name: 'Login' }),
      configuration: {},
    };
    mockRegistryState.authentication['basic.bare'] = {
      getStrategyDescription: () => ({ type: 'basic', name: 'Login' }),
      configuration: { user: 'bare' },
    };
    expect(listEnvBasicUsers().map((user) => [user.username, user.role])).toStrictEqual([
      ['root', 'admin'],
      ['bare', 'admin'],
    ]);
  });
});

describe('whether a stored admin can actually sign in', () => {
  test('counts an enabled, unshadowed admin among other accounts', async () => {
    await seed('vera', 'a-long-password-1', 'viewer');
    await seed('root', 'a-long-password-1', 'admin');

    expect(authenticator.grantsAdminRole?.()).toBe(true);
  });

  test('does not count an admin the environment shadows, whoever else is enabled', async () => {
    await seed('Root', 'a-long-password-1', 'admin');
    await seed('vera', 'a-long-password-1', 'viewer');
    await seed('olly', 'a-long-password-1', 'operator');
    envBasic('root');

    expect(authenticator.grantsAdminRole?.()).toBe(false);
  });

  test('does not count a disabled admin beside a shadowed one', async () => {
    const off = await seed('off', 'a-long-password-1', 'admin');
    usersStore.updateUser(off.id, { disabled: true });
    await seed('root', 'a-long-password-1', 'admin');
    envBasic('root');

    expect(authenticator.grantsAdminRole?.()).toBe(false);
  });
});

describe('what counts as an env Basic user', () => {
  test('ignores other strategies, components that describe none, and an empty name', () => {
    mockRegistryState.authentication['oidc.sso'] = {
      getStrategyDescription: () => ({ type: 'oidc', name: 'SSO' }),
      configuration: { user: 'sso-user' },
    };
    mockRegistryState.authentication.bare = { configuration: { user: 'bare-user' } };
    mockRegistryState.authentication['basic.blank'] = {
      getStrategyDescription: () => ({ type: 'basic', name: 'Login' }),
      configuration: { user: '' },
    };

    expect(listEnvBasicUsers()).toStrictEqual([]);
  });

  test('reports whether the role was set in configuration', () => {
    envBasic('root');
    envBasic('vera', 'viewer');

    expect(listEnvBasicUsers()).toStrictEqual([
      { providerId: 'basic.root', username: 'root', role: 'admin', explicitRole: false },
      { providerId: 'basic.vera', username: 'vera', role: 'viewer', explicitRole: true },
    ]);
  });
});

describe('requests and passwords of the wrong shape', () => {
  test('a request with no headers is declined without a failure status', async () => {
    await seed('alice', 'a-long-password-1');
    const headerless = {} as AuthRequest;

    await expect(authenticator.authenticate(headerless)).resolves.toBeUndefined();
    expect(authenticator.getFailureStatus?.(headerless)).toBeUndefined();
  });

  test('a broken Basic header names a 400 once a user can sign in', async () => {
    await seed('alice', 'a-long-password-1');
    const garbled = { headers: { authorization: 'Basic' } } as unknown as AuthRequest;

    expect(authenticator.getFailureStatus?.(garbled)).toBe(400);
  });

  test('only a string is accepted as a password, even with the right bytes', async () => {
    await seed('alice', 'a-long-password-1');

    await expect(
      authenticator.verifyPasswordForUser?.('alice', Buffer.from('a-long-password-1') as never),
    ).resolves.toBe(false);
  });
});
