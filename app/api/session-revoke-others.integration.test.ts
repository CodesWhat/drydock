/**
 * Integration test for POST /auth/sessions/revoke-others on a local (Basic)
 * account, over the real session store, real login routes and the real
 * concurrent-session limiter. The unit tests mock the store, which is how an
 * under-count went unseen: the limiter inside the session replace destroys the
 * now-stale sessions before the route's own sweep can count them.
 */
import { argon2Sync, createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import express, { type Application } from 'express';
import session from 'express-session';

const { auditEvents } = vi.hoisted(() => ({
  auditEvents: [] as Array<Record<string, unknown>>,
}));

vi.mock('./audit-events.js', () => ({
  recordAuditEvent: (event: Record<string, unknown>) => {
    auditEvents.push(event);
  },
}));

vi.mock('../log/index.js', () => {
  const logger: object = new Proxy(
    {},
    { get: (_target, property) => (property === 'child' ? () => logger : () => undefined) },
  );
  return { default: logger };
});

import Basic from '../authentications/providers/basic/Basic.js';
import * as registry from '../registry/index.js';
import * as apiKeyStore from '../store/api-key.js';
import * as sessionModel from '../store/session.js';
import * as totpStore from '../store/totp.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { registerLoginRoutes, requireAuthentication } from './auth.js';
import { resetLoginLockoutStateForTests } from './auth-lockout.js';
import { configureSessionLimits } from './auth-session.js';
import { clearAuthenticators, registerAuthenticator } from './authenticator-chain.js';
import { requireSameOriginForMutations } from './csrf.js';
import { restoreSessionPrincipal, sessionAuthenticator } from './session-principal.js';
import { revokeOtherSessions } from './session-revocation.js';
import { SessionStore } from './session-store.js';
import { deriveSubjectId } from './totp-identity.js';

const USER = 'wud-card';
const PASSWORD = 'correct-horse-battery-staple';
const PROVIDER = 'basic.default';
const SECRET = 'test-secret'; // gitleaks:allow — fixed throwaway signing secret for a test-only session store
const SUBJECT_ID = deriveSubjectId(PROVIDER, USER);

function hashPassword(password: string): string {
  const salt = randomBytes(32);
  const derived = argon2Sync('argon2id', {
    message: password,
    nonce: salt,
    memory: 19456,
    passes: 2,
    parallelism: 4,
    tagLength: 64,
  });
  return `argon2id$19456$2$4$${salt.toString('base64')}$${derived.toString('base64')}`;
}

interface Harness {
  db: ReturnType<typeof createMigratedMemoryDatabase>;
  store: SessionStore;
  server: http.Server;
  port: number;
}

async function start(): Promise<Harness> {
  const db = createMigratedMemoryDatabase();
  sessionModel.createCollections(db);
  totpStore.createCollections(db);
  apiKeyStore.createCollections(db);
  const store = new SessionStore({ ttlMs: 3_600_000 });

  const basic = new Basic();
  await basic.register('authentication', 'basic', 'default', {
    user: USER,
    hash: hashPassword(PASSWORD),
  });
  (registry.getState() as { authentication: Record<string, unknown> }).authentication = {
    [PROVIDER]: basic,
  };
  clearAuthenticators();
  registerAuthenticator(basic.getAuthenticator());
  registerAuthenticator(sessionAuthenticator);

  const app: Application = express();
  app.set('trust proxy', 1);
  app.use(
    session({
      name: 'dd.sid.test',
      secret: SECRET,
      resave: false,
      saveUninitialized: false,
      store,
      cookie: { httpOnly: true, secure: 'auto' },
    }),
  );
  app.use(restoreSessionPrincipal);
  const authRouter = express.Router();
  authRouter.use(express.json({ limit: '64kb' }));
  registerLoginRoutes(authRouter);
  app.use('/auth', authRouter);
  const api = express.Router();
  api.use(requireAuthentication);
  api.use(requireSameOriginForMutations);
  api.post('/auth/sessions/revoke-others', revokeOtherSessions);
  api.get('/protected', (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.use('/api/v1', api);

  const server = http.createServer(app);
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
  return { db, store, server, port };
}

const url = (h: Harness, path: string) => `http://127.0.0.1:${h.port}${path}`;

async function login(h: Harness): Promise<string> {
  const response = await fetch(url(h, '/auth/login'), {
    method: 'POST',
    headers: {
      'X-Forwarded-Proto': 'https',
      'Content-Type': 'application/json',
      Authorization: `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`,
    },
    body: '{}',
  });
  expect(response.status).toBe(200);
  return (response.headers.get('set-cookie') as string).split(';')[0];
}

async function plant(h: Harness, user: unknown): Promise<string> {
  const sid = randomBytes(18).toString('base64url');
  const data = {
    cookie: { originalMaxAge: null, httpOnly: true, secure: true },
    passport: { user },
  } as unknown as session.SessionData;
  await new Promise<void>((resolve, reject) => {
    h.store.set(sid, data, (error) => (error ? reject(error) : resolve()));
  });
  const signature = createHmac('sha256', SECRET).update(sid).digest('base64').replace(/=+$/, '');
  return `dd.sid.test=${encodeURIComponent(`s:${sid}.${signature}`)}`;
}

async function protectedStatus(h: Harness, cookie: string): Promise<number> {
  const response = await fetch(url(h, '/api/v1/protected'), {
    headers: { 'X-Forwarded-Proto': 'https', Cookie: cookie },
  });
  return response.status;
}

describe('POST /auth/sessions/revoke-others (local account, real store)', () => {
  let h: Harness | undefined;

  beforeEach(() => {
    auditEvents.length = 0;
    configureSessionLimits({});
  });

  afterEach(async () => {
    if (h) {
      await new Promise<void>((resolve) => h?.server.close(() => resolve()));
      h.store.stop();
      h.db.close();
      h = undefined;
    }
    clearAuthenticators();
    resetLoginLockoutStateForTests();
  });

  test('counts every other session, ends them all, keeps the caller and audits once', async () => {
    h = await start();
    // Sessions that predate this process: one v2 local session of the subject
    // and one legacy session, neither in the limiter's index yet.
    const plantedLocal = await plant(
      h,
      JSON.stringify({
        v: 2,
        kind: 'local',
        username: USER,
        subjectId: SUBJECT_ID,
        providerId: PROVIDER,
        assurance: 'password',
        factorVersion: 0,
        issuedAt: Date.now() - 1_000,
      }),
    );
    const plantedLegacy = await plant(h, JSON.stringify({ username: USER }));
    const other = await login(h);
    const caller = await login(h);
    expect(await protectedStatus(h, caller)).toBe(200);

    const response = await fetch(url(h, '/api/v1/auth/sessions/revoke-others'), {
      method: 'POST',
      headers: {
        'X-Forwarded-Proto': 'https',
        Origin: `https://127.0.0.1:${h.port}`,
        Cookie: caller,
      },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: 3 });
    for (const cookie of [plantedLocal, plantedLegacy, other, caller]) {
      expect(await protectedStatus(h, cookie)).toBe(401);
    }
    const fresh = (response.headers.get('set-cookie') as string).split(';')[0];
    expect(await protectedStatus(h, fresh)).toBe(200);
    const revoked = auditEvents.filter((event) => event.action === 'auth-sessions-revoked');
    expect(revoked).toHaveLength(1);
    expect(revoked[0]).toMatchObject({
      status: 'success',
      actor: USER,
      details: `reason=user-request; user=${USER}; sessions=3`,
    });
  });
});
