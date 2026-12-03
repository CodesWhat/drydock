/**
 * An admin creates a viewer through /api/v1/users, the viewer signs in with the
 * password just set, and is held to viewer routes. Real SQLite store, real
 * argon2id, real authenticator chain, real sessions, real `scoped()` routes.
 */
import http from 'node:http';
import express, { type Application, type Response as ExpressResponse, type Request } from 'express';
import session from 'express-session';

const { mockGetState } = vi.hoisted(() => ({ mockGetState: vi.fn() }));

vi.mock('./audit-events.js', () => ({ recordAuditEvent: vi.fn() }));
vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() })),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('../registry/index.js', () => ({
  getState: mockGetState,
  getAuthenticationRegistrationErrors: vi.fn(() => []),
}));

import { hashPassword } from '../authentications/providers/basic/password-hash.js';
import * as sessionModel from '../store/session.js';
import * as totpStore from '../store/totp.js';
import * as usersStore from '../store/users.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { requireAuthentication } from './auth.js';
import { registerAuthenticators } from './auth-strategies.js';
import type { AuthRequest } from './auth-types.js';
import { authenticateRequest } from './authenticator-chain.js';
import { ROLE_DENIED_MESSAGE, scoped } from './route-scopes.js';
import { restoreSessionPrincipal, writeSessionPrincipal } from './session-principal.js';
import { SessionStore } from './session-store.js';
import * as usersRouter from './users.js';

const ADMIN_PASSWORD = 'admin-password-long-enough';
const VIEWER_PASSWORD = 'viewer-password-long-enough';

function basic(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

function ok(_req: Request, res: ExpressResponse): void {
  res.status(200).json({ ok: true });
}

describe('database users through the real stack', () => {
  let server: http.Server;
  let baseUrl: string;

  function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
    });
  }

  async function login(username: string, password: string): Promise<string> {
    const response = await call('POST', '/login', { authorization: basic(username, password) });
    expect(response.status).toBe(200);
    return response.headers.get('set-cookie')?.split(';')[0] ?? '';
  }

  beforeAll(async () => {
    const db = createMigratedMemoryDatabase();
    sessionModel.createCollections(db);
    totpStore.createCollections(db);
    usersStore.createCollections(db);
    mockGetState.mockReturnValue({ authentication: {} });
    registerAuthenticators({} as Application);
    usersStore.createUser({
      username: 'root',
      passwordHash: await hashPassword(ADMIN_PASSWORD),
      role: 'admin',
    });

    const store = new SessionStore({ ttlMs: 60_000 });
    const app = express();
    app.use(express.json());
    app.use(
      // Test-only session middleware over plain HTTP; no real credentials.
      session({
        name: 'dd.sid.test',
        secret: 'test-secret',
        resave: false,
        saveUninitialized: false,
        store,
      }),
    );
    app.use((req, _res, next) => {
      (req as AuthRequest).sessionStore = store as unknown as AuthRequest['sessionStore'];
      next();
    });
    app.use(restoreSessionPrincipal);
    app.post('/login', (req: Request, res: ExpressResponse) => {
      void authenticateRequest(req as AuthRequest).then((outcome) => {
        if (outcome === undefined || 'rejected' in outcome) {
          res.status(401).json({ error: 'invalid credentials' });
          return;
        }
        req.session.regenerate(() => {
          writeSessionPrincipal(req as AuthRequest, outcome);
          res.status(200).json({ username: outcome.username });
        });
      });
    });
    app.use(requireAuthentication);
    app.get('/containers', scoped('read', ok));
    app.post('/containers/:id/update', scoped('containers:update', ok));
    app.use('/users', usersRouter.init());
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('an admin creates a viewer who signs in and is held to viewer routes', async () => {
    const admin = await login('root', ADMIN_PASSWORD);
    const created = await call(
      'POST',
      '/users',
      { cookie: admin },
      { username: 'vera', password: VIEWER_PASSWORD, role: 'viewer' },
    );
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const viewer = await login('vera', VIEWER_PASSWORD);
    expect((await call('GET', '/containers', { cookie: viewer })).status).toBe(200);
    const denied = await call('POST', '/containers/c1/update', { cookie: viewer });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toBe(ROLE_DENIED_MESSAGE);
    expect((await call('GET', '/users', { cookie: viewer })).status).toBe(403);

    // The role is read per request: promote and the same session may update.
    await call('PATCH', `/users/${id}`, { cookie: admin }, { role: 'operator' });
    expect((await call('POST', '/containers/c1/update', { cookie: viewer })).status).toBe(200);

    // Disabling ends the session on its next request.
    await call('PATCH', `/users/${id}`, { cookie: admin }, { disabled: true });
    expect((await call('GET', '/containers', { cookie: viewer })).status).toBe(401);
    const refused = await call('POST', '/login', {
      authorization: basic('vera', VIEWER_PASSWORD),
    });
    expect(refused.status).toBe(401);
  });

  test('the header path works for a stored user, and a wrong password is refused', async () => {
    expect(
      (await call('GET', '/containers', { authorization: basic('root', ADMIN_PASSWORD) })).status,
    ).toBe(200);
    expect(
      (await call('GET', '/containers', { authorization: basic('root', 'wrong-password-x') }))
        .status,
    ).toBe(401);
  });
});
