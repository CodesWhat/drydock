const { mockRouter, mockFs, mockDdEnvVars, mockEstablish, mockDestroyOtherSubjectSessions } =
  vi.hoisted(() => ({
    mockRouter: { use: vi.fn(), get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
    mockFs: {
      existsSync: vi.fn(() => false),
      readFileSync: vi.fn(),
      writeFileSync: vi.fn(),
      mkdirSync: vi.fn(),
    },
    mockDdEnvVars: {} as Record<string, string | undefined>,
    mockEstablish: { fn: undefined as undefined | ((...args: any[]) => Promise<boolean>) },
    mockDestroyOtherSubjectSessions: vi.fn(),
  }));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter), json: vi.fn(() => vi.fn()) },
}));
vi.mock('express-session', () => ({ default: vi.fn(() => 'session-middleware') }));
vi.mock('./session-store.js', () => ({
  SessionStore: vi.fn(function SessionStore() {
    return { stop: vi.fn() };
  }),
}));
vi.mock('node:fs', () => ({ default: mockFs }));
vi.mock('../store', () => ({
  getConfiguration: vi.fn(() => ({ path: '/test/store', file: 'db.json' })),
}));
vi.mock('../store/totp.js', () => ({
  getSubjectVersion: vi.fn(() => 0),
  getFactorBySubject: vi.fn(() => undefined),
  hasEnrolledUsername: vi.fn(() => false),
}));
vi.mock('../store/secrets.js', () => ({
  getStoredSessionSecret: vi.fn(() => null),
  setStoredSessionSecret: vi.fn(),
}));
vi.mock('../registry', () => ({
  getState: vi.fn(() => ({ authentication: {} })),
  getRegistrationWarnings: vi.fn(() => []),
  getAuthenticationRegistrationErrors: vi.fn(() => []),
}));
vi.mock('../log', () => ({
  default: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    child: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
  },
}));
vi.mock('../configuration', () => ({
  getVersion: vi.fn(() => '1.0.0'),
  getServerConfiguration: vi.fn(() => ({ cookie: {} })),
  ddEnvVars: mockDdEnvVars,
}));
vi.mock('./audit-events.js', () => ({ recordAuditEvent: vi.fn() }));
vi.mock('./openapi-contract.js', () => ({
  validateOpenApiJsonResponse: vi.fn(() => ({ valid: true, errors: [] })),
}));
vi.mock('../util/session-limit.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../util/session-limit.js')>()),
  destroyOtherSubjectSessions: mockDestroyOtherSubjectSessions,
}));
// Capture the session establisher the challenge route is handed, so a test can
// call it directly with the options only a recovery-code login passes.
vi.mock('./totp-challenge-routes.js', () => ({
  createLoginChallengeCompletion: (establish: (...args: any[]) => Promise<boolean>) => {
    mockEstablish.fn = establish;
    return vi.fn();
  },
  cancelLoginChallenge: vi.fn(),
}));

import log from '../log/index.js';
import * as registry from '../registry/index.js';
import * as auth from './auth.js';
import * as authSession from './auth-session.js';
import { requireSameOriginForMutations } from './csrf.js';

const BASIC_IDENTITY = {
  subjectId: 'a'.repeat(64),
  providerId: 'basic.default',
  assurance: 'password',
  factorVersion: 0,
} as const;

function createRes() {
  return {
    set: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    sendStatus: vi.fn(),
    end: vi.fn(),
  };
}

function initAuth() {
  (registry.getState as any).mockReturnValue({ authentication: {} });
  auth.init({ use: vi.fn(), get: vi.fn(), set: vi.fn() } as any);
}

/** The challenge route sets req.principal before it hands the request to the establisher. */
function establish(req: any, res: any, principal: any, ...rest: any[]): Promise<boolean> {
  initAuth();
  req.principal = principal;
  return mockEstablish.fn!(req, res, principal, ...rest);
}

function basicPrincipal(username: string | undefined) {
  return { kind: 'basic', username, identity: BASIC_IDENTITY } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDdEnvVars.DD_SESSION_SECRET = 'test-suite-session-secret';
  mockRouter.use.mockClear();
  mockRouter.get.mockClear();
  mockRouter.post.mockClear();
  mockRouter.put.mockClear();
  mockRouter.delete.mockClear();
  auth._resetAuthenticatorsForTests();
  auth._resetLoginLockoutStateForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('session limit enforcement during login', () => {
  test('a blank username skips the limit and still completes the login', async () => {
    const enforce = vi.spyOn(authSession, 'enforceSessionLimitBeforeLogin');
    const req: any = {
      session: { cookie: {}, regenerate: vi.fn((done) => done()) },
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
    };
    const res = createRes();

    await expect(establish(req, res, basicPrincipal('   '), false)).resolves.toBe(true);

    expect(enforce).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('the username handed to the limit is trimmed', async () => {
    const enforce = vi
      .spyOn(authSession, 'enforceSessionLimitBeforeLogin')
      .mockImplementation((_req, _username, onSuccess) => {
        void onSuccess();
      });
    const req: any = {
      session: { cookie: {}, regenerate: vi.fn((done) => done()) },
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
    };

    await establish(req, createRes(), basicPrincipal('  john  '), false);

    expect(enforce).toHaveBeenCalledTimes(1);
    expect(enforce.mock.calls[0][1]).toBe('john');
  });

  test('a failure revoking the other sessions of a blank-username login is warned once and refused', async () => {
    mockDestroyOtherSubjectSessions.mockRejectedValue(new Error('store down'));
    const enforce = vi.spyOn(authSession, 'enforceSessionLimitBeforeLogin');
    const req: any = {
      session: { cookie: {}, regenerate: vi.fn((done) => done()) },
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
      sessionID: 'sid-1',
    };
    const res = createRes();

    const established = await establish(req, res, basicPrincipal('   '), false, {
      revokeOtherSessions: true,
    });

    expect(established).toBe(false);
    expect(enforce).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to enforce session limit before login (store down)',
    );
    expect(res.status).toHaveBeenCalledWith(500);
  });

  test('a recovery-code login revokes the subject other sessions with the current session kept', async () => {
    mockDestroyOtherSubjectSessions.mockResolvedValue(undefined);
    const req: any = {
      session: { cookie: {}, regenerate: vi.fn((done) => done()) },
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
      sessionID: 'sid-2',
    };

    await establish(req, createRes(), basicPrincipal('   '), false, { revokeOtherSessions: true });

    expect(mockDestroyOtherSubjectSessions).toHaveBeenCalledWith({
      subjectId: BASIC_IDENTITY.subjectId,
      username: '   ',
      sessionStore: req.sessionStore,
      currentSessionId: 'sid-2',
    });
  });
});

describe('login outcome', () => {
  test('a refused login settles false and leaves no principal in the session', async () => {
    const req: any = {
      session: { cookie: {}, regenerate: vi.fn((done) => done(new Error('regen failed'))) },
    };
    const res = createRes();

    await expect(establish(req, res, basicPrincipal('john'), false)).resolves.toBe(false);

    expect(res.status).toHaveBeenCalledWith(500);
  });

  test('a fault after the principal was written takes the principal back out of the session', async () => {
    const req: any = {
      session: { cookie: {}, regenerate: vi.fn((done) => done()) },
    };
    const res = createRes();
    res.set.mockImplementation(() => {
      throw new Error('headers already sent');
    });

    await expect(establish(req, res, basicPrincipal('john'), false)).resolves.toBe(false);

    expect(req.session.passport?.user).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(500);
  });

  test('a successful login settles true', async () => {
    const req: any = {
      session: { cookie: {}, regenerate: vi.fn((done) => done()) },
    };

    await expect(establish(req, createRes(), basicPrincipal('john'), false)).resolves.toBe(true);
    expect(req.session.passport).toBeDefined();
  });
});

describe('pre-auth login routes', () => {
  test('registers the login, challenge completion, challenge cancel and remember routes by path', () => {
    const router = { post: vi.fn(), put: vi.fn(), delete: vi.fn() };

    auth.registerLoginRoutes(router as any);

    expect(router.post.mock.calls.map((call) => call[0])).toEqual(['/login', '/remember']);
    expect(router.put.mock.calls.map((call) => call[0])).toEqual(['/login-challenges/:id']);
    expect(router.delete.mock.calls.map((call) => call[0])).toEqual(['/login-challenges/:id']);
    expect(router.put.mock.calls[0][1]).toBe(requireSameOriginForMutations);
    expect(router.delete.mock.calls[0][1]).toBe(requireSameOriginForMutations);
  });
});
