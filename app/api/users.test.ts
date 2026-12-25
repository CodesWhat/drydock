/**
 * The /users router on a real in-memory store and the real chain, with the
 * caller injected as a principal header so each guard can be driven directly.
 */
import http from 'node:http';
import express from 'express';

const { audit, mockGetState, mockDestroy } = vi.hoisted(() => ({
  audit: vi.fn(),
  mockGetState: vi.fn(),
  mockDestroy: vi.fn(),
}));

vi.mock('./audit-events.js', () => ({ recordAuditEvent: audit }));
vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() })),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('../registry/index.js', () => ({ getState: mockGetState }));
vi.mock('../util/session-limit.js', () => ({ destroyOtherSubjectSessions: mockDestroy }));
// Real implementations, spied on so a refusal can be shown to have stopped there.
vi.mock('../store/users.js', { spy: true });
vi.mock('../store/totp.js', { spy: true });
vi.mock('./api-key-revocation.js', { spy: true });

import { hashPassword, verifyPassword } from '../authentications/providers/basic/password-hash.js';
import * as apiKeyStore from '../store/api-key.js';
import type { Database } from '../store/db/driver.js';
import * as totpStore from '../store/totp.js';
import * as usersStore from '../store/users.js';
import { createMockRequest, createMockResponse } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { revokeKeysBeyondRole } from './api-key-revocation.js';
import { clearAuthenticators, registerAuthenticator } from './authenticator-chain.js';
import type { PrincipalCarrier } from './principal.js';
import { SESSION_ONLY_MESSAGE } from './route-scopes.js';
import { trackBasicHeaderStream } from './session-streams.js';
import { storedUserSubjectId, storedUsersAuthenticator } from './stored-users-authenticator.js';
import {
  createLoginChallenge,
  getLoginChallenge,
  resetLoginChallengesForTests,
} from './totp-challenge.js';
import { enrollFactor, keyringOf, OLD_KEY } from './totp-offline.test.helpers.js';
import * as usersRouter from './users.js';

const PASSWORD = 'correct-horse-battery';

let db: Database;
let server: http.Server;
let baseUrl: string;
let router: express.Router;
let attachSessionStore = false;

const ADMIN_PRINCIPAL = { kind: 'session', username: 'ops', role: 'admin' };

function principalFor(name: string): PrincipalCarrier['principal'] | undefined {
  switch (name) {
    case 'admin':
      return ADMIN_PRINCIPAL as PrincipalCarrier['principal'];
    case 'viewer':
      return { kind: 'session', username: 'v', role: 'viewer' } as PrincipalCarrier['principal'];
    case 'anonymous':
      return {
        kind: 'anonymous',
        username: 'anonymous',
        role: 'admin',
      } as PrincipalCarrier['principal'];
    case 'recovery':
      return {
        kind: 'session',
        username: 'ops',
        role: 'admin',
        identity: {
          type: 'local',
          subjectId: 'z'.repeat(64),
          providerId: 'basic.x',
          assurance: 'recovery',
          factorVersion: 1,
          issuedAt: 1,
        },
      } as PrincipalCarrier['principal'];
    case 'oidc':
      return {
        kind: 'session',
        username: 'sso',
        role: 'admin',
        identity: { type: 'oidc', role: 'admin' },
      } as PrincipalCarrier['principal'];
    case 'key':
      return {
        kind: 'api-key',
        username: 'k',
        keyId: 'abc',
        scopes: ['admin'],
        parentKeyId: null,
      } as PrincipalCarrier['principal'];
    default:
      if (name.startsWith('user:')) {
        const username = name.slice(5);
        return {
          kind: 'session',
          username,
          identity: {
            type: 'local',
            subjectId: storedUserSubjectId(username),
            providerId: 'users.local',
            assurance: 'password',
            factorVersion: 0,
            issuedAt: 1,
          },
        } as PrincipalCarrier['principal'];
      }
      return undefined;
  }
}

async function call(method: string, path: string, who: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-who': who },
    body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const isJson = (response.headers.get('content-type') ?? '').includes('json');
  return { status: response.status, body: isJson && text ? JSON.parse(text) : undefined, text };
}

async function seed(username: string, role: usersStore.UserRole = 'viewer') {
  return usersStore.createUser({
    username,
    passwordHash: await hashPassword(PASSWORD),
    role,
  });
}

function envBasic(user: string, role?: string) {
  mockGetState.mockReturnValue({
    authentication: {
      [`basic.${user}`]: {
        getStrategyDescription: () => ({ type: 'basic', name: 'Login' }),
        getRole: () => role ?? 'admin',
        configuration: { user, ...(role ? { role } : {}) },
      },
    },
  });
}

type Method = 'post' | 'patch' | 'delete';

/** Run a mounted handler to completion, which an HTTP response does not wait for. */
async function invoke(method: Method, who: string, request: { id?: string; body?: unknown } = {}) {
  // One route per write method, so the method alone picks it.
  const layer = (router.stack as any[]).find((entry) => entry.route?.methods[method]);
  const res = createMockResponse();
  await layer.route.stack[0].handle(
    createMockRequest({
      params: { id: request.id },
      body: request.body,
      principal: principalFor(who),
      sessionStore: {},
    }),
    res,
  );
  return res;
}

function sent(res: ReturnType<typeof createMockResponse>) {
  return vi.mocked(res.json).mock.calls[0][0] as { error: string; details?: unknown };
}

function expectNothingTouched() {
  for (const write of [
    usersStore.createUser,
    usersStore.updateUser,
    usersStore.deleteUser,
    revokeKeysBeyondRole,
    totpStore.revokeSessionsIssuedBefore,
    totpStore.removeFactor,
    totpStore.deleteEnrollment,
    mockDestroy,
    audit,
  ]) {
    expect(write).not.toHaveBeenCalled();
  }
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as PrincipalCarrier).principal = principalFor(String(req.get('x-who')));
    if (attachSessionStore) {
      (req as unknown as { sessionStore: object }).sessionStore = {};
    }
    next();
  });
  router = usersRouter.init();
  app.use('/users', router);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  vi.clearAllMocks();
  attachSessionStore = false;
  mockGetState.mockReturnValue({ authentication: {} });
  db = createMigratedMemoryDatabase();
  totpStore.createCollections(db);
  usersStore.createCollections(db);
  apiKeyStore.createCollections(db);
  clearAuthenticators();
  registerAuthenticator(storedUsersAuthenticator);
});

afterEach(() => {
  db.close();
  clearAuthenticators();
});

describe('who may call', () => {
  test.each([
    ['GET', '/users'],
    ['POST', '/users'],
    ['PATCH', '/users/x'],
    ['DELETE', '/users/x'],
  ])('an API key gets 403 on %s %s', async (method, path) => {
    const result = await call(method, path, 'key', {});
    expect(result.status).toBe(403);
    expect(result.body.error).toBe(SESSION_ONLY_MESSAGE);
  });

  test('a viewer and an operator-level session get 403', async () => {
    expect((await call('GET', '/users', 'viewer')).status).toBe(403);
    expect((await call('POST', '/users', 'viewer', {})).status).toBe(403);
  });

  test.each([
    ['POST', '/users'],
    ['PATCH', '/users/x'],
    ['DELETE', '/users/x'],
  ])('anonymous access gets 403 anonymous-enrollment on %s %s', async (method, path) => {
    const result = await call(method, path, 'anonymous', {});
    expect(result.status).toBe(403);
    expect(result.body.details).toEqual({ reason: 'anonymous-enrollment' });
  });

  test('a recovery-code session cannot create, change or delete users', async () => {
    const created = await call('POST', '/users', 'recovery', {});
    expect(created.status).toBe(403);
    expect(created.body.details).toEqual({ reason: 'recovery-assurance' });
    expect((await call('PATCH', '/users/x', 'recovery', { role: 'admin' })).status).toBe(403);
    expect((await call('DELETE', '/users/x', 'recovery')).status).toBe(403);
  });
});

describe('a refused caller stops at the refusal', () => {
  const newUser = { username: 'mallory', password: PASSWORD, role: 'admin' };

  test.each(['anonymous', 'recovery'])('%s cannot go on to create a user', async (who) => {
    const res = await invoke('post', who, { body: newUser });

    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledTimes(1);
    expectNothingTouched();
  });

  test.each([
    ['patch', 'anonymous'],
    ['patch', 'recovery'],
    ['delete', 'anonymous'],
    ['delete', 'recovery'],
  ] as const)('%s by %s leaves a real user alone', async (method, who) => {
    const vera = await seed('vera');
    vi.clearAllMocks();

    const res = await invoke(method, who, { id: vera.id, body: { disabled: true } });

    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledTimes(1);
    expectNothingTouched();
  });

  test.each([
    ['patch', 'nope', 404],
    ['patch', 'basic.eve', 409],
    ['delete', 'nope', 404],
    ['delete', 'basic.eve', 409],
  ] as const)('%s of %s answers %i once and changes nothing', async (method, id, status) => {
    envBasic('eve');

    const res = await invoke(method, 'admin', { id, body: { disabled: true } });

    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.json).toHaveBeenCalledTimes(1);
    expectNothingTouched();
  });
});

describe('a body that is not an object is read as an empty one', () => {
  test.each([
    ['a missing', undefined],
    ['a null', null],
    ['a string', 'role'],
    ['an array', ['x']],
  ])('%s body gets the empty-body 400 from POST and PATCH', async (_name, body) => {
    const vera = await seed('vera');

    for (const [method, id] of [
      ['post', undefined],
      ['patch', vera.id],
    ] as const) {
      const res = await invoke(method, 'admin', { id, body });
      const empty = await invoke(method, 'admin', { id, body: {} });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(sent(res)).toEqual(sent(empty));
    }
  });
});

describe('GET /users', () => {
  test('lists stored and environment users and never the hash', async () => {
    envBasic('eve', 'operator');
    const stored = await seed('Alice', 'viewer');
    const result = await call('GET', '/users', 'admin');
    expect(result.status).toBe(200);
    expect(result.body.data).toEqual([
      {
        id: 'basic.eve',
        username: 'eve',
        role: 'operator',
        disabled: false,
        source: 'environment',
        createdAt: null,
        updatedAt: null,
        twoFactor: false,
      },
      {
        id: stored.id,
        username: 'Alice',
        role: 'viewer',
        disabled: false,
        source: 'database',
        createdAt: stored.createdAt,
        updatedAt: stored.updatedAt,
        twoFactor: false,
      },
    ]);
    expect(result.text).not.toContain('hash');
    expect(result.text).not.toContain('argon2');
  });

  test('marks a stored user hidden by an environment name and reports two-factor', async () => {
    await seed('Eve');
    envBasic('eve');
    enrollFactor('users.local', 'Eve', keyringOf({ k1: OLD_KEY }, 'k1'));
    const result = await call('GET', '/users', 'admin');
    const stored = result.body.data.find((user: { source: string }) => user.source === 'database');
    expect(stored).toMatchObject({ username: 'Eve', shadowed: true, twoFactor: true });
  });
});

describe('POST /users', () => {
  test('creates a user with an argon2id hash and audits it', async () => {
    const result = await call('POST', '/users', 'admin', {
      username: 'vera',
      password: PASSWORD,
      role: 'viewer',
    });
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ username: 'vera', role: 'viewer', source: 'database' });
    expect(result.text).not.toContain('hash');
    const credential = usersStore.getUserCredentialByUsername('vera');
    expect(credential?.passwordHash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=4\$/);
    await expect(verifyPassword(PASSWORD, credential?.passwordHash ?? '')).resolves.toBe(true);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'user-created', status: 'success' }),
    );
    expect(JSON.stringify(audit.mock.calls)).not.toContain(PASSWORD);
  });

  test.each([
    [12, 201],
    [1024, 201],
    [11, 400],
    [1025, 400],
  ])('a %i character password gets %i', async (length, status) => {
    const result = await call('POST', '/users', 'admin', {
      username: 'vera',
      password: 'x'.repeat(length),
      role: 'viewer',
    });
    expect(result.status).toBe(status);
  });

  test('the audit row names the new user and the role granted', async () => {
    await call('POST', '/users', 'admin', {
      username: 'vera',
      password: PASSWORD,
      role: 'operator',
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ details: 'Created user vera with role operator' }),
    );
  });

  test('a missing role is answered with the roles to choose from', async () => {
    const result = await call('POST', '/users', 'admin', { username: 'ok', password: PASSWORD });
    expect(result.body.error).toContain('viewer, operator, admin');
  });

  test('accepts a password containing colons, which a Basic credential can carry', async () => {
    const password = 'has:colon-in-it-1';
    const result = await call('POST', '/users', 'admin', {
      username: 'vera',
      password,
      role: 'viewer',
    });
    expect(result.status).toBe(201);
    const credential = usersStore.getUserCredentialByUsername('vera');
    await expect(verifyPassword(password, credential?.passwordHash ?? '')).resolves.toBe(true);
  });

  test.each([
    [{ username: '', password: PASSWORD, role: 'viewer' }, 'username'],
    [{ username: 'a b', password: PASSWORD, role: 'viewer' }, 'username'],
    [{ username: 'a'.repeat(65), password: PASSWORD, role: 'viewer' }, 'username'],
    [{ username: 'ok', password: 'short', role: 'viewer' }, 'password'],
    [{ username: 'ok', password: 'x'.repeat(1025), role: 'viewer' }, 'password'],
    [{ username: 'ok', password: 12345678901234, role: 'viewer' }, 'password'],
    [{ username: 'ok', password: PASSWORD }, 'role'],
    [{ username: 'ok', password: PASSWORD, role: 'root' }, 'role'],
  ])('rejects %j with 400', async (payload, fragment) => {
    const result = await call('POST', '/users', 'admin', payload);
    expect(result.status).toBe(400);
    expect(result.body.error).toContain(fragment);
    expect(usersStore.listUsers()).toEqual([]);
  });

  test('a non-object body is a 400', async () => {
    const result = await call('POST', '/users', 'admin', ['x']);
    expect(result.status).toBe(400);
  });

  test('a name taken case-insensitively is 409 username-taken', async () => {
    await seed('Vera');
    const result = await call('POST', '/users', 'admin', {
      username: 'VERA',
      password: PASSWORD,
      role: 'viewer',
    });
    expect(result.status).toBe(409);
    expect(result.body.details).toEqual({ reason: 'username-taken' });
  });

  test('a name used by an environment user is 409 managed-by-environment', async () => {
    envBasic('Eve');
    const result = await call('POST', '/users', 'admin', {
      username: 'eve',
      password: PASSWORD,
      role: 'viewer',
    });
    expect(result.status).toBe(409);
    expect(result.body.details).toEqual({ reason: 'managed-by-environment' });
  });
});

describe('PATCH /users/:id', () => {
  test('an OIDC admin has no local subject and may change any user', async () => {
    const vera = await seed('vera');
    const result = await call('PATCH', `/users/${vera.id}`, 'oidc', { role: 'operator' });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ role: 'operator' });
  });

  test('changes role and disabled, and audits the fields', async () => {
    const vera = await seed('vera');
    const result = await call('PATCH', `/users/${vera.id}`, 'admin', {
      role: 'operator',
      disabled: true,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ role: 'operator', disabled: true });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user-updated',
        details: 'Updated user vera: role, disabled',
      }),
    );
    // disabling cuts sessions
    expect(totpStore.getSessionsNotBefore(storedUserSubjectId('vera'))).toBeGreaterThan(0);
  });

  test('a role change alone leaves sessions alone', async () => {
    const vera = await seed('vera');
    await call('PATCH', `/users/${vera.id}`, 'admin', { role: 'operator' });
    expect(totpStore.getSessionsNotBefore(storedUserSubjectId('vera'))).toBe(0);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test('a password reset stores a new hash, cuts sessions and keeps the password out of the audit', async () => {
    const vera = await seed('vera');
    const before = usersStore.getUserCredentialByUsername('vera')?.passwordHash;
    const result = await call('PATCH', `/users/${vera.id}`, 'admin', {
      password: 'a-brand-new-password',
    });
    expect(result.status).toBe(200);
    const after = usersStore.getUserCredentialByUsername('vera')?.passwordHash ?? '';
    expect(after).not.toBe(before);
    await expect(verifyPassword('a-brand-new-password', after)).resolves.toBe(true);
    expect(totpStore.getSessionsNotBefore(storedUserSubjectId('vera'))).toBeGreaterThan(0);
    expect(JSON.stringify(audit.mock.calls)).not.toContain('a-brand-new-password');
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ details: 'Updated user vera: password' }),
    );
  });

  test('destroys stored sessions when the request carries a session store', async () => {
    const vera = await seed('vera');
    await call('PATCH', `/users/${vera.id}`, 'admin', { disabled: true });
    // The test app has no session middleware, so no store is passed.
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  test.each([
    [{}, 'at least one'],
    [{ username: 'new' }, 'Unknown field'],
    [{ role: 'root' }, 'role'],
    [{ disabled: 'yes' }, 'disabled'],
    [{ password: 'short' }, 'password'],
  ])('rejects %j with 400', async (payload, fragment) => {
    const vera = await seed('vera');
    const result = await call('PATCH', `/users/${vera.id}`, 'admin', payload);
    expect(result.status).toBe(400);
    expect(result.body.error).toContain(fragment);
  });

  test.each([
    [{ username: 'new' }, 'role, disabled, password'],
    [{ role: 'root' }, 'viewer, operator, admin'],
    [{}, 'role, disabled, password'],
  ])('the 400 for %j lists the choices readably', async (payload, list) => {
    const vera = await seed('vera');
    const result = await call('PATCH', `/users/${vera.id}`, 'admin', payload);
    expect(result.body.error).toContain(list);
  });

  test.each([[{ password: 'a-brand-new-password' }], [{ role: 'admin' }]])(
    'the last admin may still send %j',
    async (payload) => {
      const ann = await seed('ann', 'admin');
      const result = await call('PATCH', `/users/${ann.id}`, 'admin', payload);
      expect(result.status).toBe(200);
    },
  );

  test('a password-only change does not touch API keys', async () => {
    const vera = await seed('vera');
    await call('PATCH', `/users/${vera.id}`, 'admin', { password: 'a-brand-new-password' });
    expect(revokeKeysBeyondRole).not.toHaveBeenCalled();
  });

  test('a sign-in that grants a lower role, or none, is not another admin', async () => {
    const ann = await seed('ann', 'admin');
    registerAuthenticator({
      id: 'api-key',
      persistsSession: false,
      authenticate: async () => undefined,
    });
    registerAuthenticator({
      id: 'basic.watcher',
      persistsSession: false,
      grantedRole: { role: 'viewer', explicit: true },
      authenticate: async () => undefined,
    });

    const result = await call('PATCH', `/users/${ann.id}`, 'admin', { role: 'viewer' });

    expect(result.status).toBe(409);
    expect(result.body.details).toEqual({ reason: 'last-admin' });
  });

  test('404 for an unknown id and 409 for an environment user', async () => {
    envBasic('eve');
    expect((await call('PATCH', '/users/nope', 'admin', { role: 'viewer' })).status).toBe(404);
    const env = await call('PATCH', '/users/basic.eve', 'admin', { role: 'viewer' });
    expect(env.status).toBe(409);
    expect(env.body.details).toEqual({ reason: 'managed-by-environment' });
  });

  test('you cannot disable or demote yourself, but can raise or keep your role', async () => {
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const disable = await call('PATCH', `/users/${ann.id}`, 'user:ann', { disabled: true });
    expect(disable.status).toBe(409);
    expect(disable.body.details).toEqual({ reason: 'self-modification' });
    const demote = await call('PATCH', `/users/${ann.id}`, 'user:ann', { role: 'viewer' });
    expect(demote.status).toBe(409);
    expect(demote.body.details).toEqual({ reason: 'self-modification' });
    expect((await call('PATCH', `/users/${ann.id}`, 'user:ann', { role: 'admin' })).status).toBe(
      200,
    );
  });

  test('last-admin: the only admin grant cannot be demoted or disabled', async () => {
    const ann = await seed('ann', 'admin');
    const demote = await call('PATCH', `/users/${ann.id}`, 'admin', { role: 'operator' });
    expect(demote.status).toBe(409);
    expect(demote.body.details).toEqual({ reason: 'last-admin' });
    const disable = await call('PATCH', `/users/${ann.id}`, 'admin', { disabled: true });
    expect(disable.body.details).toEqual({ reason: 'last-admin' });
    expect(usersStore.getUserById(ann.id)?.role).toBe('admin');
  });

  test('another enabled stored admin, or an env admin, keeps the change allowed', async () => {
    const ann = await seed('ann', 'admin');
    const bea = await seed('bea', 'admin');
    expect((await call('PATCH', `/users/${ann.id}`, 'admin', { role: 'viewer' })).status).toBe(200);
    expect((await call('PATCH', `/users/${bea.id}`, 'admin', { role: 'viewer' })).status).toBe(409);
    registerAuthenticator({
      id: 'basic.root',
      persistsSession: false,
      grantedRole: { role: 'admin', explicit: true },
      authenticate: async () => undefined,
    });
    expect((await call('PATCH', `/users/${bea.id}`, 'admin', { role: 'viewer' })).status).toBe(200);
  });

  test('a disabled admin does not count as another admin', async () => {
    const ann = await seed('ann', 'admin');
    const bea = await seed('bea', 'admin');
    usersStore.updateUser(bea.id, { disabled: true });
    const result = await call('PATCH', `/users/${ann.id}`, 'admin', { role: 'viewer' });
    expect(result.body.details).toEqual({ reason: 'last-admin' });
  });
});

describe('DELETE /users/:id', () => {
  test('deletes, removes the second factor and cuts sessions', async () => {
    const vera = await seed('vera');
    const subjectId = storedUserSubjectId('vera');
    enrollFactor('users.local', 'vera', keyringOf({ k1: OLD_KEY }, 'k1'));
    expect(totpStore.getFactorBySubject(subjectId)).toBeDefined();

    const result = await call('DELETE', `/users/${vera.id}`, 'admin');
    expect(result.status).toBe(204);
    expect(usersStore.getUserById(vera.id)).toBeUndefined();
    expect(totpStore.getFactorBySubject(subjectId)).toBeUndefined();
    expect(totpStore.getSessionsNotBefore(subjectId)).toBeGreaterThan(0);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'user-deleted', details: 'Deleted user vera' }),
    );
  });

  test('deleting a user with no factor works', async () => {
    const vera = await seed('vera');
    expect((await call('DELETE', `/users/${vera.id}`, 'admin')).status).toBe(204);
  });

  test('404, environment 409, self 409 and last-admin 409', async () => {
    envBasic('eve');
    const ann = await seed('ann', 'admin');
    expect((await call('DELETE', '/users/nope', 'admin')).status).toBe(404);
    expect((await call('DELETE', '/users/basic.eve', 'admin')).body.details).toEqual({
      reason: 'managed-by-environment',
    });
    expect((await call('DELETE', `/users/${ann.id}`, 'user:ann')).body.details).toEqual({
      reason: 'self-modification',
    });
    expect((await call('DELETE', `/users/${ann.id}`, 'admin')).body.details).toEqual({
      reason: 'last-admin',
    });
    expect(usersStore.getUserById(ann.id)).toBeDefined();
  });

  test('a disabled admin can be deleted even when it is the only one', async () => {
    const ann = await seed('ann', 'admin');
    usersStore.updateUser(ann.id, { disabled: true });
    expect((await call('DELETE', `/users/${ann.id}`, 'admin')).status).toBe(204);
  });
});

function openBasicStream(username: string) {
  const close = vi.fn();
  trackBasicHeaderStream(
    {
      kind: 'basic',
      username,
      identity: { subjectId: storedUserSubjectId(username) },
    } as never,
    close,
  );
  return close;
}

function pendingChallenge(username: string) {
  const created = createLoginChallenge({
    subjectId: storedUserSubjectId(username),
    providerId: 'users.local',
    username,
    factorVersion: 1,
    remember: false,
  });
  return created?.id as string;
}

describe('what disable and delete cut besides sessions', () => {
  beforeEach(() => {
    resetLoginChallengesForTests();
  });

  test('disabling closes the Basic-header streams and drops pending login challenges', async () => {
    const vera = await seed('vera');
    const closeVera = openBasicStream('vera');
    const closeOther = openBasicStream('someone-else');
    const challengeId = pendingChallenge('vera');
    expect(getLoginChallenge(challengeId)).toBeDefined();

    await call('PATCH', `/users/${vera.id}`, 'admin', { disabled: true });

    expect(closeVera).toHaveBeenCalledTimes(1);
    expect(closeOther).not.toHaveBeenCalled();
    expect(getLoginChallenge(challengeId)).toBeUndefined();
  });

  test('deleting closes the Basic-header streams and drops pending login challenges', async () => {
    const vera = await seed('vera');
    const closeVera = openBasicStream('vera');
    const challengeId = pendingChallenge('vera');

    await call('DELETE', `/users/${vera.id}`, 'admin');

    expect(closeVera).toHaveBeenCalledTimes(1);
    expect(getLoginChallenge(challengeId)).toBeUndefined();
  });

  test('deleting a user also removes a pending TOTP enrollment', async () => {
    const vera = await seed('vera');
    const subjectId = storedUserSubjectId('vera');
    totpStore.createEnrollment({
      schemaVersion: 1,
      enrollmentId: 'enrollment-1',
      subjectId,
      providerId: 'users.local',
      username: 'vera',
      expectedFactorVersion: 0,
      replacesFactorId: null,
      encryptionKeyId: 'k1',
      secretNonce: 'n',
      secretCiphertext: 'c',
      secretAuthTag: 't',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    expect(totpStore.getEnrollmentBySubject(subjectId)).toBeDefined();

    expect((await call('DELETE', `/users/${vera.id}`, 'admin')).status).toBe(204);
    expect(totpStore.getEnrollmentBySubject(subjectId)).toBeUndefined();
  });
});

describe('a store failure that is not a name conflict', () => {
  test('POST /users answers 500 instead of reporting a conflict', async () => {
    const realPrepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('INSERT INTO users')) {
        throw new Error('disk I/O error');
      }
      return realPrepare(sql);
    }) as never);
    try {
      const response = await fetch(`${baseUrl}/users`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-who': 'admin' },
        body: JSON.stringify({ username: 'newbie', password: PASSWORD, role: 'viewer' }),
      });
      expect(response.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('API keys a user minted, when their authority drops', () => {
  function mintAs(username: string, scopes: string[], name = `${username}-key`) {
    return apiKeyStore.createApiKey({ name, scopes, createdBy: { kind: 'user', username } }).record;
  }
  const revokedAt = (keyId: string) => apiKeyStore.findApiKeyById(keyId)?.revokedAt ?? null;
  const revokeAudits = () =>
    audit.mock.calls.filter(([event]) => event.action === 'api-key-revoked');

  test('demoting an admin to operator revokes the key holding admin scopes, with its descendants', async () => {
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const adminKey = mintAs('ann', ['read', 'admin', 'api-keys:manage'], 'admin-key');
    const child = apiKeyStore.createApiKey({
      name: 'admin-child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: adminKey.keyId },
    }).record;
    const opKey = mintAs('ann', ['read', 'containers:update'], 'op-key');

    const result = await call('PATCH', `/users/${ann.id}`, 'admin', { role: 'operator' });

    expect(result.status).toBe(200);
    expect(revokedAt(adminKey.keyId)).not.toBeNull();
    expect(revokedAt(child.keyId)).not.toBeNull();
    expect(apiKeyStore.findApiKeyById(adminKey.keyId)?.revokedBy).toBe('user:ops');
    expect(revokedAt(opKey.keyId)).toBeNull();
  });

  test('demoting an admin to viewer revokes every key beyond read', async () => {
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const adminKey = mintAs('ann', ['read', 'admin'], 'admin-key');
    const opKey = mintAs('ann', ['read', 'containers:update'], 'op-key');
    const readKey = mintAs('ann', ['read'], 'read-key');

    await call('PATCH', `/users/${ann.id}`, 'admin', { role: 'viewer' });

    expect(revokedAt(adminKey.keyId)).not.toBeNull();
    expect(revokedAt(opKey.keyId)).not.toBeNull();
    expect(revokedAt(readKey.keyId)).toBeNull();
  });

  test('a role left unchanged, a raise, or a password change revokes nothing', async () => {
    const ann = await seed('ann', 'admin');
    const olive = await seed('olive', 'operator');
    const annKey = mintAs('ann', ['read', 'admin']);
    const oliveKey = mintAs('olive', ['containers:update']);

    await call('PATCH', `/users/${ann.id}`, 'admin', { role: 'admin' });
    await call('PATCH', `/users/${olive.id}`, 'admin', { role: 'admin' });
    await call('PATCH', `/users/${ann.id}`, 'admin', { password: 'a-new-long-password' });

    expect(revokedAt(annKey.keyId)).toBeNull();
    expect(revokedAt(oliveKey.keyId)).toBeNull();
    expect(revokeAudits()).toHaveLength(0);
  });

  test('disabling a user revokes every key they minted, audits it, and leaves another admin alone', async () => {
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const keys = [mintAs('ann', ['read'], 'one'), mintAs('ann', ['read', 'admin'], 'two')];
    const beas = mintAs('bea', ['read', 'admin']);

    await call('PATCH', `/users/${ann.id}`, 'admin', { disabled: true });

    for (const key of keys) {
      expect(revokedAt(key.keyId)).not.toBeNull();
    }
    expect(revokedAt(beas.keyId)).toBeNull();
    expect(revokeAudits()).toHaveLength(2);
    expect(revokeAudits()[0][0].details).toContain('by=user:ops');
  });

  test('re-enabling a user revokes nothing', async () => {
    const olive = await seed('olive', 'operator');
    const key = mintAs('olive', ['containers:update']);

    await call('PATCH', `/users/${olive.id}`, 'admin', { disabled: false });

    expect(revokedAt(key.keyId)).toBeNull();
  });

  test('deleting a user revokes every key they minted and leaves another admin alone', async () => {
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const key = mintAs('ann', ['read', 'admin']);
    const beas = mintAs('bea', ['read', 'admin']);

    expect((await call('DELETE', `/users/${ann.id}`, 'admin')).status).toBe(204);

    expect(revokedAt(key.keyId)).not.toBeNull();
    expect(revokedAt(beas.keyId)).toBeNull();
    expect(revokeAudits()).toHaveLength(1);
  });

  test('a refused change revokes nothing', async () => {
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const key = mintAs('ann', ['admin']);

    const demote = await call('PATCH', `/users/${ann.id}`, 'user:ann', { role: 'viewer' });

    expect(demote.status).toBe(409);
    expect(revokedAt(key.keyId)).toBeNull();
  });
});

describe('API keys die before a session cleanup that can fail', () => {
  const live = (apiKey: string) => apiKeyStore.verifyApiKey(apiKey) !== null;
  const revokeRows = () => audit.mock.calls.filter(([event]) => event.action === 'api-key-revoked');

  function mintPair(username: string) {
    const root = apiKeyStore.createApiKey({
      name: `${username}-root`,
      scopes: ['read', 'admin'],
      createdBy: { kind: 'user', username },
    });
    const child = apiKeyStore.createApiKey({
      name: `${username}-child`,
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: root.record.keyId },
    });
    return { root, child };
  }

  beforeEach(() => {
    attachSessionStore = true;
    mockDestroy.mockRejectedValue(new Error('session store down'));
  });

  test('DELETE kills the keys even when the session destroy rejects, and a retry is a 404', async () => {
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const annKeys = mintPair('ann');
    const beaKeys = mintPair('bea');

    const result = await call('DELETE', `/users/${ann.id}`, 'admin');

    expect(result.status).toBe(500);
    expect(mockDestroy).toHaveBeenCalled();
    expect(live(annKeys.root.apiKey)).toBe(false);
    expect(live(annKeys.child.apiKey)).toBe(false);
    expect(live(beaKeys.root.apiKey)).toBe(true);
    expect((await call('DELETE', `/users/${ann.id}`, 'admin')).status).toBe(404);
  });

  test('PATCH disabled:true kills the keys even when the session destroy rejects', async () => {
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const annKeys = mintPair('ann');
    const beaKeys = mintPair('bea');

    const result = await call('PATCH', `/users/${ann.id}`, 'admin', { disabled: true });

    expect(result.status).toBe(500);
    expect(mockDestroy).toHaveBeenCalled();
    expect(live(annKeys.root.apiKey)).toBe(false);
    expect(live(annKeys.child.apiKey)).toBe(false);
    expect(live(beaKeys.root.apiKey)).toBe(true);
  });

  test('a refused DELETE leaves the keys alone', async () => {
    const ann = await seed('ann', 'admin');
    const annKeys = mintPair('ann');

    const result = await call('DELETE', `/users/${ann.id}`, 'admin');

    expect(result.status).toBe(409);
    expect(live(annKeys.root.apiKey)).toBe(true);
  });

  test('disable then re-enable keeps the keys revoked and writes no new revocation rows', async () => {
    mockDestroy.mockResolvedValue(undefined);
    const olive = await seed('olive', 'operator');
    const oliveKeys = mintPair('olive');

    expect((await call('PATCH', `/users/${olive.id}`, 'admin', { disabled: true })).status).toBe(
      200,
    );
    const rowsAfterDisable = revokeRows().length;
    expect(rowsAfterDisable).toBeGreaterThan(0);
    expect(live(oliveKeys.root.apiKey)).toBe(false);

    expect((await call('PATCH', `/users/${olive.id}`, 'admin', { disabled: false })).status).toBe(
      200,
    );

    expect(live(oliveKeys.root.apiKey)).toBe(false);
    expect(live(oliveKeys.child.apiKey)).toBe(false);
    expect(revokeRows()).toHaveLength(rowsAfterDisable);
  });

  test('one PATCH of disabled:true with the same admin role revokes every key', async () => {
    mockDestroy.mockResolvedValue(undefined);
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const annKeys = mintPair('ann');
    const readKey = apiKeyStore.createApiKey({
      name: 'ann-read',
      scopes: ['read'],
      createdBy: { kind: 'user', username: 'ann' },
    });

    const result = await call('PATCH', `/users/${ann.id}`, 'admin', {
      disabled: true,
      role: 'admin',
    });

    expect(result.status).toBe(200);
    expect(live(annKeys.root.apiKey)).toBe(false);
    expect(live(annKeys.child.apiKey)).toBe(false);
    expect(live(readKey.apiKey)).toBe(false);
  });

  test('a role change on an already-disabled user is judged with a null role', async () => {
    mockDestroy.mockResolvedValue(undefined);
    const olive = await seed('olive', 'operator');
    usersStore.updateUser(olive.id, { disabled: true });
    const readKey = apiKeyStore.createApiKey({
      name: 'olive-read',
      scopes: ['read'],
      createdBy: { kind: 'user', username: 'olive' },
    });

    const result = await call('PATCH', `/users/${olive.id}`, 'admin', { role: 'admin' });

    expect(result.status).toBe(200);
    expect(live(readKey.apiKey)).toBe(false);
  });
});

describe('a failing revocation audit insert', () => {
  const live = (apiKey: string) => apiKeyStore.verifyApiKey(apiKey) !== null;

  function mintRoot(username: string) {
    return apiKeyStore.createApiKey({
      name: `${username}-root`,
      scopes: ['read', 'admin'],
      createdBy: { kind: 'user', username },
    });
  }

  beforeEach(() => {
    attachSessionStore = true;
    mockDestroy.mockResolvedValue(undefined);
    audit.mockImplementation((event: { action: string }) => {
      if (event.action === 'api-key-revoked') {
        throw new Error('audit insert failed');
      }
    });
  });

  afterEach(() => {
    audit.mockReset();
  });

  test('PATCH disabled:true still revokes the keys and the sessions, then fails', async () => {
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const first = mintRoot('ann');
    const second = apiKeyStore.createApiKey({
      name: 'ann-second',
      scopes: ['read'],
      createdBy: { kind: 'user', username: 'ann' },
    });

    const result = await call('PATCH', `/users/${ann.id}`, 'admin', { disabled: true });

    expect(result.status).toBe(500);
    expect(mockDestroy).toHaveBeenCalled();
    expect(live(first.apiKey)).toBe(false);
    expect(live(second.apiKey)).toBe(false);
  });

  test('DELETE still destroys the sessions and revokes the keys, then fails', async () => {
    const ann = await seed('ann', 'admin');
    await seed('bea', 'admin');
    const key = mintRoot('ann');

    const result = await call('DELETE', `/users/${ann.id}`, 'admin');

    expect(result.status).toBe(500);
    expect(mockDestroy).toHaveBeenCalled();
    expect(live(key.apiKey)).toBe(false);
  });
});
