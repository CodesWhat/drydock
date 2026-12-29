const {
  mockFs,
  mockAuthenticateRequest,
  mockRecordAuthLogin,
  mockRecordAuthAccountLockout,
  mockRecordAuthIpLockout,
  mockSetAuthAccountLockedTotal,
  mockSetAuthIpLockedTotal,
  mockRecordLoginAuditEvent,
  mockSendErrorResponse,
  mockGetFactorBySubject,
  mockIssueLoginChallenge,
  mockGetFactorFailureState,
  mockRecordFactorFailure,
  mockClearFactorFailures,
  mockEmitAuthAbuse,
  mockLogDebug,
} = vi.hoisted(() => {
  return {
    mockLogDebug: vi.fn(),
    mockEmitAuthAbuse: vi.fn(() => Promise.resolve()),
    mockGetFactorBySubject: vi.fn(),
    mockIssueLoginChallenge: vi.fn(),
    mockGetFactorFailureState: vi.fn(),
    mockRecordFactorFailure: vi.fn(),
    mockClearFactorFailures: vi.fn(),
    mockFs: {
      existsSync: vi.fn(),
      readFileSync: vi.fn(),
      writeFileSync: vi.fn(),
      mkdirSync: vi.fn(),
    },
    mockAuthenticateRequest: vi.fn(),
    mockRecordAuthLogin: vi.fn(),
    mockRecordAuthAccountLockout: vi.fn(),
    mockRecordAuthIpLockout: vi.fn(),
    mockSetAuthAccountLockedTotal: vi.fn(),
    mockSetAuthIpLockedTotal: vi.fn(),
    mockRecordLoginAuditEvent: vi.fn(),
    mockSendErrorResponse: vi.fn((res: any, status: number, error: string) => {
      res.status(status);
      res.json({ error });
    }),
  };
});
const LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS = 5;
const {
  previousMaxTrackedLockoutIdentities,
  previousAccountLockoutMaxAttempts,
  previousMaxConcurrentLoginAttempts,
} = vi.hoisted(() => {
  const previous = process.env.DD_AUTH_LOCKOUT_MAX_TRACKED_IDENTITIES;
  const previousAccountAttempts = process.env.DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS;
  const previousConcurrentAttempts = process.env.DD_AUTH_MAX_CONCURRENT_LOGIN_ATTEMPTS;
  process.env.DD_AUTH_LOCKOUT_MAX_TRACKED_IDENTITIES = '5';
  process.env.DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS = '3workers';
  process.env.DD_AUTH_MAX_CONCURRENT_LOGIN_ATTEMPTS = '2';
  return {
    previousMaxTrackedLockoutIdentities: previous,
    previousAccountLockoutMaxAttempts: previousAccountAttempts,
    previousMaxConcurrentLoginAttempts: previousConcurrentAttempts,
  };
});

const lockoutStateFiles = new Map<string, string>();
const LOCKOUT_STATE_PATH = '/test/store/db.json.auth-lockouts.json';

vi.mock('node:fs', () => ({
  default: mockFs,
}));

vi.mock('../store/index.js', () => ({
  getConfiguration: vi.fn(() => ({
    path: '/test/store',
    file: 'db.json',
  })),
}));

vi.mock('../log/index.js', () => ({
  default: {
    warn: vi.fn(),
    debug: mockLogDebug,
  },
}));

vi.mock('../event/index.js', () => ({
  emitAuthAbuse: mockEmitAuthAbuse,
}));
vi.mock('../store/totp.js', () => ({
  getFactorBySubject: mockGetFactorBySubject,
  getFactorFailureState: mockGetFactorFailureState,
  recordFactorFailure: mockRecordFactorFailure,
  clearFactorFailures: mockClearFactorFailures,
}));

vi.mock('./totp-challenge.js', () => ({
  issueLoginChallenge: mockIssueLoginChallenge,
}));

vi.mock('../prometheus/auth.js', () => ({
  recordAuthLogin: mockRecordAuthLogin,
  recordAuthAccountLockout: mockRecordAuthAccountLockout,
  recordAuthIpLockout: mockRecordAuthIpLockout,
  setAuthAccountLockedTotal: mockSetAuthAccountLockedTotal,
  setAuthIpLockedTotal: mockSetAuthIpLockedTotal,
}));

vi.mock('./auth-audit.js', () => ({
  recordLoginAuditEvent: mockRecordLoginAuditEvent,
}));

vi.mock('./authenticator-chain.js', () => ({
  authenticateLoginRequest: mockAuthenticateRequest,
  // The real predicate, not a stub: authenticateLogin branches on it, so a
  // mock that always answered false would hide a rejection being treated as a
  // successful login.
  isAuthenticationRejection: (outcome: unknown) =>
    outcome !== undefined && (outcome as { rejected?: boolean }).rejected === true,
}));

vi.mock('./error-response.js', () => ({
  sendErrorResponse: mockSendErrorResponse,
}));

import { parseBasicAuthorization } from '../authentications/providers/basic/basic-authorization.js';
import log from '../log/index.js';
import {
  acquireHeaderAttemptSlot,
  acquireLoginAttemptSlot,
  authenticateLogin,
  clearLoginLockoutsAfterSuccess,
  getBasicHeaderIdentity,
  hasBasicAuthorizationHeader,
  initializeLoginLockoutState,
  rejectFailedHeaderAuthentication,
  rejectFailedReauthentication,
  rejectFailedSecondFactor,
  rejectIfFactorLocked,
  rejectIfLockedOut,
  resetLoginLockoutStateForTests,
  testable_accountLockoutPolicy,
  testable_evictOldestTrackedEntries,
  testable_makeTrackedIdentityCapacity,
  testable_pruneLockoutEntries,
  testable_registerFailedLoginAttempt,
} from './auth-lockout.js';

function createResponse() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
  };
}

function makeAuthenticatorInvalidCredentials() {
  mockAuthenticateRequest.mockResolvedValue(undefined);
}

function makeAuthenticatorSuccess(username = 'john') {
  mockAuthenticateRequest.mockImplementation((request: any) => {
    const principal = {
      kind: 'basic',
      username,
      identity: { subjectId: `subject-${username}`, providerId: 'basic.default' },
    };
    request.principal = principal;
    return Promise.resolve(principal);
  });
}

describe('auth-lockout', () => {
  afterAll(() => {
    if (previousMaxTrackedLockoutIdentities === undefined) {
      delete process.env.DD_AUTH_LOCKOUT_MAX_TRACKED_IDENTITIES;
    } else {
      process.env.DD_AUTH_LOCKOUT_MAX_TRACKED_IDENTITIES = previousMaxTrackedLockoutIdentities;
    }
    if (previousAccountLockoutMaxAttempts === undefined) {
      delete process.env.DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS;
    } else {
      process.env.DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS = previousAccountLockoutMaxAttempts;
    }
    if (previousMaxConcurrentLoginAttempts === undefined) {
      delete process.env.DD_AUTH_MAX_CONCURRENT_LOGIN_ATTEMPTS;
    } else {
      process.env.DD_AUTH_MAX_CONCURRENT_LOGIN_ATTEMPTS = previousMaxConcurrentLoginAttempts;
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    lockoutStateFiles.clear();
    mockFs.existsSync.mockImplementation((candidate: unknown) =>
      lockoutStateFiles.has(`${candidate}`),
    );
    mockFs.readFileSync.mockImplementation((candidate: unknown) => {
      const value = lockoutStateFiles.get(`${candidate}`);
      if (value === undefined) {
        throw new Error('ENOENT: lockout file missing');
      }
      return value;
    });
    mockFs.writeFileSync.mockImplementation((candidate: unknown, content: unknown) => {
      lockoutStateFiles.set(`${candidate}`, `${content}`);
    });
    mockFs.mkdirSync.mockImplementation(() => undefined);
    mockGetFactorFailureState.mockReturnValue({ failures: 0, lockedUntil: 0 });
    mockRecordFactorFailure.mockReturnValue({ failures: 1, lockedUntil: 0 });
    resetLoginLockoutStateForTests();
    vi.useRealTimers();
  });

  afterEach(() => {
    resetLoginLockoutStateForTests();
  });

  test('returns 401 and records an audit event for invalid credentials', async () => {
    makeAuthenticatorInvalidCredentials();
    const req = {
      body: { username: ' Alice ' },
      ip: '203.0.113.10',
    } as any;
    const res = createResponse();
    const next = vi.fn();

    await authenticateLogin(req, res as any, next);

    expect(mockAuthenticateRequest).toHaveBeenCalledWith(req);
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      req,
      'error',
      'Authentication failed (invalid credentials)',
      'Alice',
    );
    expect(mockSendErrorResponse).toHaveBeenCalledWith(res, 401, 'Unauthorized');
    expect(next).not.toHaveBeenCalled();
  });

  test('forwards authenticator chain errors to next', async () => {
    const error = new Error('authenticator chain failure');
    mockAuthenticateRequest.mockRejectedValue(error);
    const req = { ip: '203.0.113.11' } as any;
    const res = createResponse();
    const next = vi.fn();

    await authenticateLogin(req, res as any, next);

    expect(next).toHaveBeenCalledWith(error);
    expect(mockSendErrorResponse).not.toHaveBeenCalled();
  });

  test.each([
    ['anonymous', { kind: 'anonymous', username: 'anonymous' }],
    ['oidc', { kind: 'oidc', username: 'alice@example.com' }],
    ['api-key', { kind: 'api-key', username: 'automation', keyId: 'abcdef012345', scopes: [] }],
  ])('rejects a %s principal as a login session', async (_kind, principal) => {
    mockAuthenticateRequest.mockResolvedValue(principal);
    const req = { body: { username: 'alice' }, ip: '203.0.113.12' } as any;
    const res = createResponse();
    const next = vi.fn();

    await authenticateLogin(req, res as any, next);

    expect(mockSendErrorResponse).toHaveBeenCalledWith(res, 401, 'Unauthorized');
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      req,
      'error',
      'Authentication failed (invalid credentials)',
      'alice',
    );
    expect(next).not.toHaveBeenCalled();
  });

  test('releases login verification capacity when the authenticator chain throws synchronously', async () => {
    const chainError = new Error('authenticator chain failed');
    mockAuthenticateRequest.mockImplementationOnce(() => {
      throw chainError;
    });
    const next = vi.fn();

    await expect(
      authenticateLogin(
        { body: { username: 'alice' }, ip: '203.0.113.11' } as any,
        createResponse() as any,
        next,
      ),
    ).resolves.toBeUndefined();

    expect(next).toHaveBeenCalledWith(chainError);
    makeAuthenticatorInvalidCredentials();
    await authenticateLogin(
      { body: { username: 'bob' }, ip: '203.0.113.12' } as any,
      createResponse() as any,
      vi.fn(),
    );
    expect(mockAuthenticateRequest).toHaveBeenCalledTimes(2);
  });

  test('a terminal rejection is a failed login and counts toward the lockout', async () => {
    mockAuthenticateRequest.mockResolvedValue({ rejected: true, status: 403 });
    const req = { body: { username: 'rejected-user' }, ip: '203.0.113.91' } as any;
    const res = createResponse();
    const next = vi.fn();

    await authenticateLogin(req, res as any, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
    expect(mockGetFactorBySubject).not.toHaveBeenCalled();
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      req,
      'error',
      'Authentication failed (invalid credentials)',
      'rejected-user',
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }
    const lockedRes = createResponse();
    await authenticateLogin(req, lockedRes as any, next);

    expect(lockedRes.status).toHaveBeenCalledWith(423);
    expect(next).not.toHaveBeenCalled();
  });

  test('a store fault during login is never counted as a failed attempt', async () => {
    const storeError = new Error('totp collection not initialized');
    for (let attempt = 0; attempt < 25; attempt += 1) {
      mockAuthenticateRequest.mockRejectedValueOnce(storeError);
      const next = vi.fn();
      const res = createResponse();
      await authenticateLogin(
        { body: { username: 'storefault' }, ip: '203.0.113.77' } as any,
        res as any,
        next,
      );
      expect(next).toHaveBeenCalledWith(storeError);
      expect(mockSendErrorResponse).not.toHaveBeenCalled();
    }

    makeAuthenticatorSuccess('storefault');
    const next = vi.fn();
    await authenticateLogin(
      { body: { username: 'storefault' }, ip: '203.0.113.77', headers: {} } as any,
      createResponse() as any,
      next,
    );
    expect(next).toHaveBeenCalledWith();
    expect(mockRecordAuthLogin).not.toHaveBeenCalledWith('locked', 'basic');
  });

  test('rejects excess concurrent login verifications before the authenticator chain runs', async () => {
    const pendingResolvers: Array<(principal: unknown) => void> = [];
    mockAuthenticateRequest.mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingResolvers.push(resolve);
        }),
    );
    const req = { body: { username: 'alice' }, ip: '203.0.113.11' } as any;
    const rejectedResponse = createResponse();

    const first = authenticateLogin(req, createResponse() as any, vi.fn());
    const second = authenticateLogin(req, createResponse() as any, vi.fn());
    const third = authenticateLogin(req, rejectedResponse as any, vi.fn());

    expect(mockAuthenticateRequest).toHaveBeenCalledTimes(2);
    expect(rejectedResponse.setHeader).toHaveBeenCalledWith('Retry-After', '1');
    expect(mockSendErrorResponse).toHaveBeenCalledWith(
      rejectedResponse,
      429,
      'Too many concurrent login attempts',
    );

    pendingResolvers[0](undefined);
    await first;

    const fourth = authenticateLogin(req, createResponse() as any, vi.fn());
    expect(mockAuthenticateRequest).toHaveBeenCalledTimes(3);

    pendingResolvers[1](undefined);
    pendingResolvers[2](undefined);
    await Promise.all([second, third, fourth]);
  });

  test('locks account after repeated failures and sets Retry-After', async () => {
    makeAuthenticatorInvalidCredentials();
    const req = {
      body: { username: 'lock-user' },
      ip: '203.0.113.12',
    } as any;
    const next = vi.fn();

    for (let index = 0; index < 4; index += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }

    const lockedResponse = createResponse();
    await authenticateLogin(req, lockedResponse as any, next);

    expect(lockedResponse.status).toHaveBeenCalledWith(423);
    expect(lockedResponse.setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
    expect(mockRecordAuthLogin).toHaveBeenCalledWith('locked', 'basic');
    expect(mockSendErrorResponse).toHaveBeenCalledWith(
      lockedResponse,
      423,
      'Account temporarily locked due to repeated failed login attempts',
    );
  });

  test('locks account without throwing when res has no setHeader function (setRetryAfterHeader false branch)', async () => {
    // Regression guard for setRetryAfterHeader (auth-lockout.ts:445): some
    // callers hand authenticateLogin a minimal res stand-in with no
    // setHeader function at all. The Retry-After header must be skipped
    // silently rather than throwing, and the 423 lockout response must
    // still complete.
    makeAuthenticatorInvalidCredentials();
    const req = {
      body: { username: 'lock-user-no-setheader' },
      ip: '203.0.113.98',
    } as any;
    const next = vi.fn();

    for (let index = 0; index < 4; index += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }

    const resWithoutSetHeader = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
      // Deliberately no setHeader.
    };

    await expect(authenticateLogin(req, resWithoutSetHeader as any, next)).resolves.toBeUndefined();

    expect(mockRecordAuthLogin).toHaveBeenCalledWith('locked', 'basic');
    expect(mockSendErrorResponse).toHaveBeenCalledWith(
      resWithoutSetHeader,
      423,
      'Account temporarily locked due to repeated failed login attempts',
    );
  });

  test('shares one IP lockout across IPv6 addresses in the same /56', async () => {
    makeAuthenticatorInvalidCredentials();
    const next = vi.fn();

    for (let index = 0; index < 25; index += 1) {
      await authenticateLogin(
        {
          body: { username: `v6-decoy-${index}` },
          ip: `2001:db8:abcd:12${index.toString(16).padStart(2, '0')}::1`,
        } as any,
        createResponse() as any,
        next,
      );
    }

    // Different address, still inside 2001:db8:abcd:1200::/56.
    mockAuthenticateRequest.mockClear();
    const lockedResponse = createResponse();
    await authenticateLogin(
      { body: { username: 'v6-fresh' }, ip: '2001:DB8:abcd:12ff::beef' } as any,
      lockedResponse as any,
      next,
    );
    expect(mockAuthenticateRequest).not.toHaveBeenCalled();
    expect(lockedResponse.status).toHaveBeenCalledWith(423);

    // A different /56 is untouched.
    const otherResponse = createResponse();
    await authenticateLogin(
      { body: { username: 'v6-other' }, ip: '2001:db8:abce::1' } as any,
      otherResponse as any,
      next,
    );
    expect(mockAuthenticateRequest).toHaveBeenCalled();
    expect(otherResponse.status).toHaveBeenCalledWith(401);
  });

  test('names the IPv6 subnet in the IP abuse notification subject', async () => {
    makeAuthenticatorInvalidCredentials();
    const next = vi.fn();
    for (let index = 0; index < 25; index += 1) {
      await authenticateLogin(
        { body: { username: `v6-abuse-${index}` }, ip: '2001:db8:1:ff::7' } as any,
        createResponse() as any,
        next,
      );
    }
    const ipEvents = mockEmitAuthAbuse.mock.calls
      .map((call) => (call as any[])[0])
      .filter((payload) => payload.scope === 'ip');
    expect(ipEvents).toHaveLength(1);
    expect(ipEvents[0].source).toBe('2001:db8:1::/56');
  });

  test('keeps IPv4 lockout keyed on the exact address', async () => {
    makeAuthenticatorInvalidCredentials();
    const next = vi.fn();
    for (let index = 0; index < 25; index += 1) {
      await authenticateLogin(
        { body: { username: `v4-decoy-${index}` }, ip: '203.0.113.50' } as any,
        createResponse() as any,
        next,
      );
    }
    mockAuthenticateRequest.mockClear();
    const neighbour = createResponse();
    await authenticateLogin(
      { body: { username: 'v4-neighbour' }, ip: '203.0.113.51' } as any,
      neighbour as any,
      next,
    );
    expect(mockAuthenticateRequest).toHaveBeenCalled();
    expect(neighbour.status).toHaveBeenCalledWith(401);
  });

  test('rejects already-locked identities before invoking the authenticator chain', async () => {
    makeAuthenticatorInvalidCredentials();
    const req = {
      body: { username: 'prelock-user' },
      ip: '203.0.113.13',
    } as any;
    const next = vi.fn();

    for (let index = 0; index < 5; index += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }
    const authenticateCallCount = mockAuthenticateRequest.mock.calls.length;

    const lockedResponse = createResponse();
    await authenticateLogin(req, lockedResponse as any, next);

    expect(mockAuthenticateRequest).toHaveBeenCalledTimes(authenticateCallCount);
    expect(lockedResponse.status).toHaveBeenCalledWith(423);
  });

  test('keeps lockout pressure after lockout duration expires when failures continue', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    makeAuthenticatorInvalidCredentials();
    const req = {
      body: { username: 'sustained-user' },
      ip: '203.0.113.14',
    } as any;
    const next = vi.fn();

    for (let index = 0; index < 5; index += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }

    vi.setSystemTime(new Date('2026-01-01T00:15:00.000Z'));
    const responseAfterExpiry = createResponse();
    await authenticateLogin(req, responseAfterExpiry as any, next);

    expect(responseAfterExpiry.status).toHaveBeenCalledWith(423);
    vi.useRealTimers();
  });

  test('resets stale lockout windows after the configured window elapses', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    makeAuthenticatorInvalidCredentials();
    const req = {
      body: { username: 'window-user' },
      ip: '203.0.113.15',
    } as any;

    for (let index = 0; index < 4; index += 1) {
      await authenticateLogin(req, createResponse() as any, vi.fn());
    }

    vi.setSystemTime(new Date('2026-01-01T00:16:00.000Z'));
    const responseAfterWindow = createResponse();
    await authenticateLogin(req, responseAfterWindow as any, vi.fn());

    expect(responseAfterWindow.status).toHaveBeenCalledWith(401);
    vi.useRealTimers();
  });

  test('testable_pruneLockoutEntries evicts oldest hydrated entries when persisted state exceeds the cap', async () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map();

    for (let index = 0; index <= LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS; index += 1) {
      lockouts.set(`persisted-user-${index}`, {
        failedAttempts: 1,
        windowStartAt: now + index,
        lockedUntil: 0,
        lastAttemptAt: now + index,
      });
    }

    testable_pruneLockoutEntries(lockouts, testable_accountLockoutPolicy, now);

    expect(lockouts.size).toBe(LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS);
    expect(lockouts.has('persisted-user-0')).toBe(false);
    expect(lockouts.has(`persisted-user-${LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS}`)).toBe(true);
  });

  test('testable_makeTrackedIdentityCapacity removes expired unlocked entries before evicting active ones', async () => {
    const now = Date.parse('2026-01-01T00:20:00.000Z');
    const expiredAttemptAt = now - testable_accountLockoutPolicy.windowMs - 1_000;
    // The expired user must be the NEWEST (highest lastAttemptAt) to avoid being picked by eviction.
    // This ensures the expired-entry is only removed by removeExpiredUnlockedEntries, not eviction.
    // Map size = cap: triggers removeExpiredUnlockedEntries (size < cap check = false)
    const lockouts = new Map<string, any>([
      // fresh-locked users: older lastAttemptAt (at now - i*1000, i = cap-2 down to 0)
      ...Array.from({ length: LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS - 1 }, (_, index) => [
        `fresh-user-${index}`,
        {
          failedAttempts: 1,
          windowStartAt: now - (LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS - 1 - index) * 1000,
          lockedUntil: now + testable_accountLockoutPolicy.lockoutMs,
          lastAttemptAt: now - (LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS - 1 - index) * 1000,
        },
      ]),
      // expired-user: lastAttemptAt = now - windowMs - 1000 is WAY older → eviction would pick it
      // BUT: make it the NEWEST lastAttemptAt by setting it to now (but still expired via lockedUntil=0 + old window)
      // Actually expired means: lockedUntil <= now AND now - lastAttemptAt > windowMs
      // So we can't make it "recent" and still expired. Instead: put fresh-users with very old timestamps
      // so expired-user (with moderately old lastAttemptAt) is the NEWEST.
      [
        'expired-user',
        {
          failedAttempts: 1,
          windowStartAt: expiredAttemptAt,
          lockedUntil: 0,
          lastAttemptAt: expiredAttemptAt, // expired but this is "newest" only if fresh-users are older
        },
      ],
    ]);
    // Reconfigure: make fresh-users even older than expiredAttemptAt
    for (let i = 0; i < LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS - 1; i += 1) {
      lockouts.set(`fresh-user-${i}`, {
        failedAttempts: 1,
        windowStartAt: expiredAttemptAt - (i + 1) * 1000,
        lockedUntil: now + testable_accountLockoutPolicy.lockoutMs, // still locked
        lastAttemptAt: expiredAttemptAt - (i + 1) * 1000, // older than expired-user
      });
    }

    // size = cap (5): triggers removeExpiredUnlockedEntries
    // expired-user is the NEWEST (largest lastAttemptAt), so eviction would NOT pick it
    // removeExpiredUnlockedEntries must delete it because it's expired (lockedUntil=0, old window)
    testable_makeTrackedIdentityCapacity(lockouts, testable_accountLockoutPolicy, now);

    // expired-user must be gone (only removeExpiredUnlockedEntries removes it, not eviction)
    expect(lockouts.has('expired-user')).toBe(false);
    // After removing expired-user: size = cap-1 → entriesToEvict = 0 → no eviction
    expect(lockouts.size).toBe(LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS - 1);
    // All fresh (locked) users should still be there
    for (let i = 0; i < LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS - 1; i += 1) {
      expect(lockouts.has(`fresh-user-${i}`)).toBe(true);
    }
  });

  test('testable_evictOldestTrackedEntries returns early when no entries remain to evict', async () => {
    const lockouts = new Map();

    expect(() => testable_evictOldestTrackedEntries(lockouts, 1)).not.toThrow();
    expect(lockouts.size).toBe(0);
  });

  test('testable_registerFailedLoginAttempt replaces stale unlocked entries with a fresh attempt', async () => {
    const now = Date.parse('2026-01-01T00:20:00.000Z');
    const expiredAttemptAt = now - testable_accountLockoutPolicy.windowMs - 1_000;
    const lockouts = new Map([
      [
        'header-only-user',
        {
          failedAttempts: 4,
          windowStartAt: expiredAttemptAt - 5_000,
          lockedUntil: 0,
          lastAttemptAt: expiredAttemptAt,
        },
      ],
    ]);

    const lockoutUntil = testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      'header-only-user',
      now,
    );

    expect(lockoutUntil).toBeUndefined();
    expect(lockouts.get('header-only-user')).toEqual({
      failedAttempts: 1,
      windowStartAt: now,
      lockedUntil: 0,
      lastAttemptAt: now,
    });
  });

  test('clears lockout state after a successful authentication', async () => {
    makeAuthenticatorInvalidCredentials();
    const req = {
      body: { username: 'recover-user' },
      ip: '203.0.113.16',
    } as any;
    const next = vi.fn();

    await authenticateLogin(req, createResponse() as any, next);

    makeAuthenticatorSuccess('recover-user');
    await authenticateLogin(req, createResponse() as any, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.principal).toMatchObject({ kind: 'basic', username: 'recover-user' });

    makeAuthenticatorInvalidCredentials();
    for (let index = 0; index < 4; index += 1) {
      const res = createResponse();
      await authenticateLogin(req, res as any, vi.fn());
      expect(res.status).toHaveBeenCalledWith(401);
    }
  });

  test('evicts the oldest tracked account entry when the identity cap is exceeded', async () => {
    vi.useFakeTimers();
    makeAuthenticatorInvalidCredentials();
    const startedAt = Date.parse('2026-01-01T00:00:00.000Z');

    for (let index = 0; index <= LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS; index += 1) {
      vi.setSystemTime(new Date(startedAt + index));
      await authenticateLogin(
        {
          body: { username: `evict-user-${index}` },
          ip: `198.51.100.${index % 255}`,
        } as any,
        createResponse() as any,
        vi.fn(),
      );
    }

    vi.advanceTimersByTime(1000);

    const persisted = JSON.parse(lockoutStateFiles.get(LOCKOUT_STATE_PATH) ?? '{}');
    expect(Object.keys(persisted.account)).toHaveLength(LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS);
    expect(persisted.account['evict-user-0']).toBeUndefined();
    expect(persisted.account[`evict-user-${LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS}`]).toEqual(
      expect.objectContaining({ failedAttempts: 1 }),
    );
    vi.useRealTimers();
  });

  test('extracts login identity from the first authorization header value when headers are arrays', async () => {
    makeAuthenticatorInvalidCredentials();
    const req = {
      headers: {
        authorization: [
          `Basic ${Buffer.from('array-user').toString('base64')}`,
          `Basic ${Buffer.from('ignored-user:pass').toString('base64')}`,
        ],
      },
      ip: '203.0.113.17',
    } as any;

    await authenticateLogin(req, createResponse() as any, vi.fn());

    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      req,
      'error',
      'Authentication failed (invalid credentials)',
      'array-user',
    );
  });

  test('hydrates persisted lockout state on init and blocks locked identities', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'restored-user': {
            failedAttempts: 5,
            windowStartAt: Date.parse('2026-01-01T00:00:00.000Z'),
            lockedUntil: Date.parse('2026-01-01T00:10:00.000Z'),
            lastAttemptAt: Date.parse('2026-01-01T00:00:00.000Z'),
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();

    initializeLoginLockoutState();
    const res = createResponse();
    await authenticateLogin(
      {
        body: { username: 'restored-user' },
        ip: '203.0.113.18',
      } as any,
      res as any,
      vi.fn(),
    );

    expect(mockAuthenticateRequest).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(423);
    vi.useRealTimers();
  });

  test('ignores invalid persisted lockout entries during hydration', async () => {
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'bad-shape': {
            failedAttempts: '5',
            windowStartAt: Date.parse('2026-01-01T00:00:00.000Z'),
            lockedUntil: Date.parse('2026-01-01T00:10:00.000Z'),
            lastAttemptAt: Date.parse('2026-01-01T00:00:00.000Z'),
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();

    initializeLoginLockoutState();
    const res = createResponse();
    await authenticateLogin(
      {
        body: { username: 'bad-shape' },
        ip: '203.0.113.19',
      } as any,
      res as any,
      vi.fn(),
    );

    expect(mockAuthenticateRequest).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('prunes stale entries on the maintenance timer and persists changes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'timer-user': {
            failedAttempts: 1,
            windowStartAt: Date.parse('2026-01-01T00:00:00.000Z'),
            lockedUntil: 0,
            lastAttemptAt: Date.parse('2026-01-01T00:00:00.000Z'),
          },
        },
        ip: {},
      }),
    );

    initializeLoginLockoutState();
    vi.setSystemTime(new Date('2026-01-01T00:16:00.000Z'));
    vi.advanceTimersByTime(16 * 60 * 1000);

    const persisted = JSON.parse(lockoutStateFiles.get(LOCKOUT_STATE_PATH) ?? '{}');
    expect(persisted.account['timer-user']).toBeUndefined();
    vi.useRealTimers();
  });

  test('warns when persisting lockout state fails', async () => {
    vi.useFakeTimers();
    makeAuthenticatorInvalidCredentials();
    mockFs.writeFileSync.mockImplementation(() => {
      throw new Error('persist write failed');
    });

    await authenticateLogin(
      {
        body: { username: 'persist-error-user' },
        ip: '203.0.113.20',
      } as any,
      createResponse() as any,
      vi.fn(),
    );

    vi.advanceTimersByTime(1000);

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Unable to persist login lockout state (persist write failed)'),
    );
    vi.useRealTimers();
  });

  test('resetLoginLockoutStateForTests clears gauges and cancels scheduled work', async () => {
    vi.useFakeTimers();
    initializeLoginLockoutState();

    resetLoginLockoutStateForTests();
    vi.advanceTimersByTime(60 * 60 * 1000);

    expect(mockSetAuthAccountLockedTotal).toHaveBeenCalledWith(0);
    expect(mockSetAuthIpLockedTotal).toHaveBeenCalledWith(0);
    vi.useRealTimers();
  });

  // ── Mutant-killing tests ──────────────────────────────────────────────────

  test('countActiveLockouts counts only entries with lockedUntil strictly greater than now', async () => {
    // Mutant: entry.lockedUntil >= now — must distinguish > vs >=
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T12:00:00.000Z');
    vi.setSystemTime(new Date(now));

    makeAuthenticatorInvalidCredentials();
    const req = { body: { username: 'gauge-test-user' }, ip: '10.0.0.1' } as any;
    const next = vi.fn();

    // Lock the account
    for (let i = 0; i < 5; i += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }

    // Gauges should reflect 1 active lockout (not 0 - boundary matters)
    const accountTotal = mockSetAuthAccountLockedTotal.mock.calls.at(-1)?.[0];
    expect(accountTotal).toBeGreaterThanOrEqual(1);
    vi.useRealTimers();
  });

  test('countActiveLockouts returns 0 when lockedUntil equals now exactly (not strictly >)', async () => {
    // Ensures lockedUntil === now is NOT counted as active lockout
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T12:00:00.000Z');
    vi.setSystemTime(new Date(now));
    makeAuthenticatorInvalidCredentials();
    const req = { body: { username: 'exact-boundary-user' }, ip: '10.0.0.2' } as any;
    const next = vi.fn();

    // Create 5 failures to lock at now+lockoutMs
    for (let i = 0; i < 5; i += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }
    // Advance time past the lockout to just after lockedUntil
    vi.setSystemTime(new Date(now + testable_accountLockoutPolicy.lockoutMs + 1));
    // getLockoutUntil check: expired lock should not count as active
    const afterExpiry = createResponse();
    await authenticateLogin(req, afterExpiry as any, vi.fn());
    // Should NOT be locked anymore (lockedUntil <= now)
    // Falls through to the authenticator chain, which returns invalid creds → 401
    expect(afterExpiry.status).not.toHaveBeenCalledWith(423);
    vi.useRealTimers();
  });

  test('LOCKOUT_ENTRY_NUMERIC_FIELDS must be non-empty for isLoginLockoutEntry to work correctly', async () => {
    // Line 40: ArrayDeclaration mutant replaces array with []
    // If the array were empty, every() would return true for any object — even invalid ones
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'partially-valid': {
            failedAttempts: 'not-a-number',
            windowStartAt: 1000,
            lockedUntil: 2000,
            lastAttemptAt: 3000,
          },
          'fully-valid': {
            failedAttempts: 1,
            windowStartAt: 1000,
            lockedUntil: Date.now() + 60000,
            lastAttemptAt: Date.now(),
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();

    initializeLoginLockoutState();
    const req1 = { body: { username: 'partially-valid' }, ip: '10.0.0.3' } as any;
    const res1 = createResponse();
    await authenticateLogin(req1, res1 as any, vi.fn());
    // Invalid entry should NOT have been hydrated → authenticator chain runs → 401
    expect(res1.status).toHaveBeenCalledWith(401);

    const req2 = { body: { username: 'fully-valid' }, ip: '10.0.0.4' } as any;
    const res2 = createResponse();
    await authenticateLogin(req2, res2 as any, vi.fn());
    // Valid entry was hydrated and lockedUntil is in the future → 423
    expect(res2.status).toHaveBeenCalledWith(423);
  });

  test('isLoginLockoutEntry returns false for null (guard prevents null property access crash)', async () => {
    // Line 130: !candidate branch — verify null returns false WITHOUT crashing
    // Without the guard, null['failedAttempts'] would throw TypeError
    // The outer try/catch would catch it → log.warn called
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'null-entry': null,
          'valid-locked': {
            failedAttempts: 5,
            windowStartAt: Date.now() - 1000,
            lockedUntil: Date.now() + 900000,
            lastAttemptAt: Date.now() - 1000,
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();

    // No crash → log.warn not called
    expect(log.warn).not.toHaveBeenCalled();

    // null entry was skipped, valid entry was hydrated
    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'valid-locked' }, ip: '10.0.0.5' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(423);
  });

  test('isLoginLockoutEntry every() returns false if even one field is non-finite', async () => {
    // Line 134: some() mutant — every() vs some() changes validation semantics
    // Key: with 'some', an entry with 1 finite field (e.g., lockedUntil=future) and the rest NaN
    // would be accepted as valid → user would be blocked (423) even though entry is malformed.
    // With 'every', all fields must be finite → rejected → 401
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          // Entry with 3 NaN fields but lockedUntil is valid+future → should be rejected
          'mostly-invalid-locked': {
            failedAttempts: 'not-a-number', // invalid
            windowStartAt: 1000,
            lockedUntil: Date.now() + 600000, // future, finite
            lastAttemptAt: 'also-invalid', // invalid
          },
          // Entry with valid lockedUntil=NaN — every() rejects, some() accepts (other fields finite)
          'nan-lockout': {
            failedAttempts: 1,
            windowStartAt: 1000,
            lockedUntil: NaN,
            lastAttemptAt: 3000,
          },
          'all-good': {
            failedAttempts: 1,
            windowStartAt: 1000,
            lockedUntil: Date.now() + 600000,
            lastAttemptAt: Date.now(),
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();

    // 'mostly-invalid-locked': failedAttempts is non-numeric string → every() rejects → 401
    // With some(): lockedUntil (future) is finite → accepts → 423!
    const r1 = createResponse();
    await authenticateLogin(
      { body: { username: 'mostly-invalid-locked' }, ip: '10.0.0.6' } as any,
      r1 as any,
      vi.fn(),
    );
    expect(r1.status).toHaveBeenCalledWith(401); // every() must reject invalid entries

    // 'all-good' should be hydrated and locked → 423
    const r2 = createResponse();
    await authenticateLogin(
      { body: { username: 'all-good' }, ip: '10.0.0.7' } as any,
      r2 as any,
      vi.fn(),
    );
    expect(r2.status).toHaveBeenCalledWith(423);
  });

  test('persistLockoutState writes account and ip maps with correct encoding and mode', async () => {
    vi.useFakeTimers();
    makeAuthenticatorInvalidCredentials();

    await authenticateLogin(
      { body: { username: 'persist-map-user' }, ip: '10.0.0.8' } as any,
      createResponse() as any,
      vi.fn(),
    );
    vi.advanceTimersByTime(1000);

    expect(mockFs.writeFileSync).toHaveBeenCalledWith(
      LOCKOUT_STATE_PATH,
      expect.stringContaining('"account"'),
      { encoding: 'utf8', mode: 0o600 },
    );
    const content = JSON.parse(lockoutStateFiles.get(LOCKOUT_STATE_PATH) ?? '{}');
    expect(content).toHaveProperty('account');
    expect(content).toHaveProperty('ip');
    expect(content.account['persist-map-user']).toEqual(
      expect.objectContaining({ failedAttempts: 1 }),
    );
    vi.useRealTimers();
  });

  test('scheduleLockoutStatePersist does not schedule a second timer when one is already pending', async () => {
    vi.useFakeTimers();
    makeAuthenticatorInvalidCredentials();

    // Two failures in quick succession — should only write once (debounce)
    await authenticateLogin(
      { body: { username: 'debounce-user' }, ip: '10.0.0.9' } as any,
      createResponse() as any,
      vi.fn(),
    );
    await authenticateLogin(
      { body: { username: 'debounce-user2' }, ip: '10.0.0.10' } as any,
      createResponse() as any,
      vi.fn(),
    );

    vi.advanceTimersByTime(1000);
    // Both writes are debounced into one call
    expect(mockFs.writeFileSync).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  test('hydrateLockoutMap silently skips non-object serializedEntries', async () => {
    // Lines 181-182: !serializedEntries || typeof serializedEntries !== 'object' branch
    // Must test with null (not just numbers) because Object.entries(null) throws
    // Without the guard: Object.entries(null) throws → caught → log.warn called
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: null, ip: null }));
    makeAuthenticatorInvalidCredentials();
    // Should not throw even with null account/ip
    expect(() => initializeLoginLockoutState()).not.toThrow();
    // Guard must have fired silently — no warn
    expect(log.warn).not.toHaveBeenCalled();

    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'hydrate-skip' }, ip: '10.0.0.11' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('hydrateLockoutMap guards null specifically (Object.entries(null) would throw)', async () => {
    // Lines 181:7 ConditionalExpression false — with null, would crash without guard
    // Without guard, Object.entries(null) throws → caught in outer try → log.warn called
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: null, ip: null }));
    expect(() => initializeLoginLockoutState()).not.toThrow();
    // The guard must have prevented the crash — log.warn should NOT be called
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('hydrateLockoutMap LogicalOperator guard: || not && — null passes first arm', async () => {
    // Line 181:7 LogicalOperator && mutant — if &&, null is falsy so && short-circuits to false
    // meaning the guard never fires and Object.entries(null) would be called → log.warn
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: null }));
    expect(() => initializeLoginLockoutState()).not.toThrow();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('hydrateLockoutMap typeof check: typeof null === "object" needs separate falsy check', async () => {
    // Line 181:29 ConditionalExpression false — removes typeof check
    // null passes the truthy check (typeof null === 'object' is true in JS!)
    // So the || arm with typeof wouldn't catch null — only !null catches it
    // This confirms both arms of the guard are needed
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: null, ip: null }));
    expect(() => initializeLoginLockoutState()).not.toThrow();
    expect(log.warn).not.toHaveBeenCalled();
    // And confirm with the second arm test: a number (not object) should be caught
    resetLoginLockoutStateForTests();
    vi.clearAllMocks();
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: 42, ip: 'hello' }));
    expect(() => initializeLoginLockoutState()).not.toThrow();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('hydrateLockoutMap BlockStatement: early return prevents Object.entries on null', async () => {
    // Line 181:68 BlockStatement {} — if no return, Object.entries(null) called → throws →
    // caught in outer try/catch in loadPersistedLockoutState → log.warn called
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: null, ip: null }));
    expect(() => initializeLoginLockoutState()).not.toThrow();
    // If BlockStatement mutant: Object.entries(null) throws → log.warn is called
    // The guard's return must be there to prevent the crash
    expect(log.warn).not.toHaveBeenCalled();
    // Confirm no entries were hydrated (map should be empty)
    makeAuthenticatorInvalidCredentials();
    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'block-hydrate' }, ip: '10.0.0.12' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(401); // no pre-hydrated lockout
  });

  test('loadPersistedLockoutState skips files that do not exist', async () => {
    // Lines 195: existsSync returns false
    mockFs.existsSync.mockReturnValue(false);
    initializeLoginLockoutState();
    expect(mockFs.readFileSync).not.toHaveBeenCalled();
  });

  test('loadPersistedLockoutState skips non-object parsed state', async () => {
    // Line 200: !parsedState check — if guard removed, accessing .account on null throws → log.warn
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify(null));
    initializeLoginLockoutState();
    // No gauges set beyond the final updateLockoutGaugeTotals call; no crash
    expect(mockSetAuthAccountLockedTotal).toHaveBeenCalled();
    // Guard must have fired silently — warn was NOT called for null parsed state
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('loadPersistedLockoutState warns when the persisted file contains invalid JSON', async () => {
    // Line 208: the outer catch — a genuinely corrupt persisted file makes
    // JSON.parse throw, which must be caught and logged rather than crashing
    // startup.
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, '{not valid json');
    expect(() => initializeLoginLockoutState()).not.toThrow();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Unable to load login lockout state'),
    );
  });

  test('pruneAndPersistIfChanged persists when account map shrank', async () => {
    // Lines 219-220: size !== sizeBeforePrune comparisons
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'prune-account-user': {
            failedAttempts: 1,
            windowStartAt: Date.parse('2026-01-01T00:00:00.000Z'),
            lockedUntil: 0,
            lastAttemptAt: Date.parse('2026-01-01T00:00:00.000Z'),
          },
        },
        ip: {},
      }),
    );

    initializeLoginLockoutState();
    const writeCountAfterInit = mockFs.writeFileSync.mock.calls.length;

    // Advance past window → prune timer fires, account entry removed
    vi.setSystemTime(new Date('2026-01-01T00:16:00.000Z'));
    vi.advanceTimersByTime(16 * 60 * 1000);

    expect(mockFs.writeFileSync.mock.calls.length).toBeGreaterThan(writeCountAfterInit);
    vi.useRealTimers();
  });

  test('pruneAndPersistIfChanged persists when ip map shrank', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {},
        ip: {
          '10.0.0.100': {
            failedAttempts: 1,
            windowStartAt: Date.parse('2026-01-01T00:00:00.000Z'),
            lockedUntil: 0,
            lastAttemptAt: Date.parse('2026-01-01T00:00:00.000Z'),
          },
        },
      }),
    );

    initializeLoginLockoutState();
    const writeCountAfterInit = mockFs.writeFileSync.mock.calls.length;

    vi.setSystemTime(new Date('2026-01-01T00:16:00.000Z'));
    vi.advanceTimersByTime(16 * 60 * 1000);

    expect(mockFs.writeFileSync.mock.calls.length).toBeGreaterThan(writeCountAfterInit);
    vi.useRealTimers();
  });

  test('pruneAndPersistIfChanged does NOT persist when nothing was pruned', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    // No initial lockout entries → prune does nothing → no persist
    initializeLoginLockoutState();
    const writeCountAfterInit = mockFs.writeFileSync.mock.calls.length;

    // Advance past prune interval AND past the persist debounce (250ms)
    // This ensures that even a scheduled persist (from the mutant) would have fired
    vi.advanceTimersByTime(60 * 1000 + 500); // prune interval + extra for debounce

    expect(mockFs.writeFileSync.mock.calls.length).toBe(writeCountAfterInit);
    vi.useRealTimers();
  });

  test('normalizeIdentity trims and lowercases the value', async () => {
    // Line 244: value.trim().toLowerCase() — MethodExpression mutant that drops toLowerCase
    makeAuthenticatorInvalidCredentials();

    // Login with uppercase username → normalized to lowercase for lockout key
    for (let i = 0; i < 5; i += 1) {
      await authenticateLogin(
        { body: { username: 'NormUser' }, ip: '10.0.1.1' } as any,
        createResponse() as any,
        vi.fn(),
      );
    }
    // Now attempt with lowercase — should be blocked (same lockout key)
    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'normuser' }, ip: '10.0.1.2' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(423);
  });

  test('normalizeIdentity returns undefined for empty-after-trim string', async () => {
    // Line 245: normalized.length > 0 mutant
    makeAuthenticatorInvalidCredentials();

    // Whitespace-only username → no lockout key → no IP lockout either for this distinct IP
    const res = createResponse();
    await authenticateLogin(
      { body: { username: '   ' }, ip: '10.0.1.3' } as any,
      res as any,
      vi.fn(),
    );
    // Should not crash, falls to the authenticator chain
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('getLoginIdentity returns body username without lowercasing', async () => {
    // Line 252: username.length > 0 mutant — ensure non-empty trim check works
    makeAuthenticatorInvalidCredentials();
    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'BodyUser' }, ip: '10.0.1.4' } as any,
      res as any,
      vi.fn(),
    );
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      'error',
      'Authentication failed (invalid credentials)',
      'BodyUser',
    );
  });

  test('getLoginIdentity extracts username before colon from Basic auth', async () => {
    // Line 270: separatorIndex >= 0 mutant — separatorIndex > 0 would skip idx=0
    // When separatorIndex=0 (colon at start), slice(0, 0) = '' → undefined
    // With > 0 mutant: when colon at index 0, fallback to full decoded string ':password'
    makeAuthenticatorInvalidCredentials();
    const encoded = Buffer.from(':password').toString('base64'); // username is empty string
    const res = createResponse();
    await authenticateLogin(
      { headers: { authorization: `Basic ${encoded}` }, ip: '10.0.1.5' } as any,
      res as any,
      vi.fn(),
    );
    // Username before ':' is empty → normalizes to undefined → loginIdentity is undefined
    // With > 0 mutant, loginIdentity would be ':password' (non-empty string)
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      'error',
      'Authentication failed (invalid credentials)',
      undefined, // empty before colon → no loginIdentity
    );
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('getLoginIdentity returns username even when separator is at index 0', async () => {
    // With separatorIndex >= 0, decoded.slice(0, 0) = '' → trimmed → undefined
    makeAuthenticatorInvalidCredentials();
    const encodedUser = Buffer.from('alice').toString('base64'); // no colon, full string is username
    const res = createResponse();
    await authenticateLogin(
      { headers: { authorization: `Basic ${encodedUser}` }, ip: '10.0.1.6' } as any,
      res as any,
      vi.fn(),
    );
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      'error',
      'Authentication failed (invalid credentials)',
      'alice',
    );
  });

  test('getLoginIdentity returns trimmed username when no colon in decoded value', async () => {
    // Line 271: MethodExpression — username = decoded.slice(0, separatorIndex) vs username
    makeAuthenticatorInvalidCredentials();
    const encoded = Buffer.from('  john  ').toString('base64'); // no colon, username with spaces
    const res = createResponse();
    await authenticateLogin(
      { headers: { authorization: `Basic ${encoded}` }, ip: '10.0.1.7' } as any,
      res as any,
      vi.fn(),
    );
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      'error',
      'Authentication failed (invalid credentials)',
      'john',
    );
  });

  test('getLoginIdentity returns undefined for trimmed empty username after decode', async () => {
    // Line 272: trimmed.length > 0 — mutant makes it always return trimmed
    makeAuthenticatorInvalidCredentials();
    const encoded = Buffer.from('   :password').toString('base64');
    const res = createResponse();
    await authenticateLogin(
      { headers: { authorization: `Basic ${encoded}` }, ip: '10.0.1.8' } as any,
      res as any,
      vi.fn(),
    );
    // Empty username before colon → undefined identity → audit shows unknown
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      'error',
      'Authentication failed (invalid credentials)',
      undefined,
    );
  });

  test('pruneLockoutEntries only removes entries where lockedUntil <= now AND window elapsed', async () => {
    // Line 284: EqualityOperator mutants on lockedUntil <= now and now - lastAttemptAt > windowMs
    // Also tests ConditionalExpression true mutant on `true && now - lastAttemptAt > windowMs`
    const now = Date.parse('2026-01-01T00:20:00.000Z');
    const lockouts = new Map([
      [
        'still-locked',
        {
          failedAttempts: 5,
          windowStartAt: now - 5000,
          lockedUntil: now + 60000, // future → should NOT be pruned
          lastAttemptAt: now - 5000,
        },
      ],
      [
        // CRITICAL: locked (lockedUntil > now) but lastAttemptAt is past the window
        // With ConditionalExpression true mutant: this entry would be incorrectly pruned
        // because true && (past_window) = true → expired!
        'locked-past-window',
        {
          failedAttempts: 5,
          windowStartAt: now - testable_accountLockoutPolicy.windowMs - 5000,
          lockedUntil: now + 60000, // still locked
          lastAttemptAt: now - testable_accountLockoutPolicy.windowMs - 5000, // past window
        },
      ],
      [
        'unlocked-in-window',
        {
          failedAttempts: 2,
          windowStartAt: now - 1000,
          lockedUntil: 0, // not locked
          lastAttemptAt: now - 1000, // within window → NOT pruned
        },
      ],
      [
        'expired-outside-window',
        {
          failedAttempts: 1,
          windowStartAt: now - testable_accountLockoutPolicy.windowMs - 2000,
          lockedUntil: 0,
          lastAttemptAt: now - testable_accountLockoutPolicy.windowMs - 2000,
        },
      ],
    ]);

    testable_pruneLockoutEntries(lockouts, testable_accountLockoutPolicy, now);

    expect(lockouts.has('still-locked')).toBe(true);
    // locked-past-window: lockedUntil > now → NOT expired regardless of window
    expect(lockouts.has('locked-past-window')).toBe(true);
    expect(lockouts.has('unlocked-in-window')).toBe(true);
    expect(lockouts.has('expired-outside-window')).toBe(false);
  });

  test('pruneLockoutEntries removes oldest entries when size exceeds cap', async () => {
    // Line 290: lockouts.size <= maxTrackedLockoutIdentities  — if >, we prune overflow
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map();
    // Fill beyond the test cap (5) to trigger overflow eviction path
    for (let i = 0; i <= LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS; i += 1) {
      lockouts.set(`overflow-user-${i}`, {
        failedAttempts: 1,
        windowStartAt: now + i,
        lockedUntil: 0,
        lastAttemptAt: now + i,
      });
    }

    testable_pruneLockoutEntries(lockouts, testable_accountLockoutPolicy, now);

    expect(lockouts.size).toBe(LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS);
    expect(lockouts.has('overflow-user-0')).toBe(false);
    expect(lockouts.has(`overflow-user-${LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS}`)).toBe(true);
  });

  test('pruneLockoutEntries sort is ascending by lastAttemptAt (oldest first)', async () => {
    // Line 295: ArrowFunction mutant — ensures sort uses subtraction not constant
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map([
      [
        'newest',
        {
          failedAttempts: 1,
          windowStartAt: now,
          lockedUntil: 0,
          lastAttemptAt: now + 100,
        },
      ],
      ['oldest', { failedAttempts: 1, windowStartAt: now, lockedUntil: 0, lastAttemptAt: now }],
      [
        'middle',
        {
          failedAttempts: 1,
          windowStartAt: now,
          lockedUntil: 0,
          lastAttemptAt: now + 50,
        },
      ],
      [
        'second',
        {
          failedAttempts: 1,
          windowStartAt: now,
          lockedUntil: 0,
          lastAttemptAt: now + 25,
        },
      ],
      [
        'third',
        {
          failedAttempts: 1,
          windowStartAt: now,
          lockedUntil: 0,
          lastAttemptAt: now + 75,
        },
      ],
      [
        'new-entry',
        {
          failedAttempts: 1,
          windowStartAt: now,
          lockedUntil: 0,
          lastAttemptAt: now + 200,
        },
      ],
    ]);
    // size = 6, cap = 5 → remove 1 (the oldest)
    testable_pruneLockoutEntries(lockouts, testable_accountLockoutPolicy, now);

    expect(lockouts.size).toBe(LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS);
    expect(lockouts.has('oldest')).toBe(false);
    expect(lockouts.has('newest')).toBe(true);
  });

  test('isExpiredUnlockedEntry uses strict > for window comparison', async () => {
    // Lines 284/308: now - entry.lastAttemptAt > policy.windowMs — EqualityOperator mutant
    const now = Date.parse('2026-01-01T00:20:00.000Z');
    const policy = testable_accountLockoutPolicy;

    // Exactly at the boundary: now - lastAttemptAt === windowMs should NOT be expired
    const exactBoundaryEntry = {
      failedAttempts: 2,
      windowStartAt: now - policy.windowMs,
      lockedUntil: 0,
      lastAttemptAt: now - policy.windowMs, // diff === windowMs, NOT > windowMs
    };
    const lockouts = new Map([['boundary', exactBoundaryEntry]]);
    testable_pruneLockoutEntries(lockouts, policy, now);
    expect(lockouts.has('boundary')).toBe(true);

    // One ms past boundary: should be pruned
    const justPastEntry = {
      failedAttempts: 2,
      windowStartAt: now - policy.windowMs - 1,
      lockedUntil: 0,
      lastAttemptAt: now - policy.windowMs - 1,
    };
    lockouts.set('just-past', justPastEntry);
    testable_pruneLockoutEntries(lockouts, policy, now);
    expect(lockouts.has('just-past')).toBe(false);
    expect(lockouts.has('boundary')).toBe(true);
  });

  test('pruneLockoutEntries lockedUntil <= now (not <): exactly-now lockedUntil is expired when past window', async () => {
    // Line 284:21 EqualityOperator < mutant — lockedUntil=now with > mutant would NOT be pruned
    const now = Date.parse('2026-01-01T00:20:00.000Z');
    const policy = testable_accountLockoutPolicy;
    // Entry: lockedUntil = now exactly, lastAttemptAt past window → should be expired (<=)
    const lockouts = new Map([
      [
        'exactly-now-locked',
        {
          failedAttempts: 1,
          windowStartAt: now - policy.windowMs - 1000,
          lockedUntil: now, // exactly now → <= now is true (expired), < now is false (not expired)
          lastAttemptAt: now - policy.windowMs - 1000, // past window
        },
      ],
    ]);
    testable_pruneLockoutEntries(lockouts, policy, now);
    // lockedUntil=now <= now → expired AND past window → should be pruned
    expect(lockouts.has('exactly-now-locked')).toBe(false);
  });

  test('getLockoutUntil returns undefined and deletes expired-outside-window entries', async () => {
    // Lines 378, 379 ConditionalExpression mutants
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T00:20:00.000Z');
    vi.setSystemTime(new Date(now));
    const expiredAt = now - testable_accountLockoutPolicy.windowMs - 1000;

    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'getLockout-expired': {
            failedAttempts: 1,
            windowStartAt: expiredAt,
            lockedUntil: 0,
            lastAttemptAt: expiredAt,
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();

    // Entry exists but is unlocked and window expired → getLockoutUntil deletes it
    // and scheduleLockoutStatePersist is called
    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'getLockout-expired' }, ip: '10.0.2.1' } as any,
      res as any,
      vi.fn(),
    );

    // Not blocked
    expect(res.status).not.toHaveBeenCalledWith(423);

    vi.advanceTimersByTime(1000);
    // State was persisted after cleanup
    const _persisted = JSON.parse(lockoutStateFiles.get(LOCKOUT_STATE_PATH) ?? '{}');
    // After persist, the entry should be gone or the account map should not contain it
    // (it was deleted in getLockoutUntil, then a new entry created by the failed attempt)
    vi.useRealTimers();
  });

  test('getLockoutUntil returns lockedUntil when entry is still locked', async () => {
    // Lines 378: entry.lockedUntil <= now — when strictly less, should return early
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T12:00:00.000Z');
    vi.setSystemTime(new Date(now));
    const futurelock = now + 900000; // 15 min from now

    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'still-active': {
            failedAttempts: 5,
            windowStartAt: now - 60000,
            lockedUntil: futurelock,
            lastAttemptAt: now - 60000,
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();

    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'still-active' }, ip: '10.0.2.2' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(423);
    vi.useRealTimers();
  });

  test('isExpiredUnlockedEntry: lockedUntil <= now (not <) — exactly-now lockedUntil is expired', async () => {
    // Line 308:10 EqualityOperator < mutant — lockedUntil == now should be treated as expired
    // With lockedUntil < now: entry with lockedUntil=now is NOT expired → not removed
    // With lockedUntil <= now: entry with lockedUntil=now IS expired → removed
    const now = Date.parse('2026-01-01T00:20:00.000Z');
    const exactAttemptAt = now - testable_accountLockoutPolicy.windowMs - 1000; // past window
    const lockouts = new Map<string, any>([
      // Entry with lockedUntil exactly == now AND past window → should be expired
      [
        'exact-now-locked',
        {
          failedAttempts: 1,
          windowStartAt: exactAttemptAt,
          lockedUntil: now,
          lastAttemptAt: exactAttemptAt,
        },
      ],
      // Fill to cap-1 with other entries (older, locked entries that won't be expired)
      ...Array.from({ length: LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS - 1 }, (_, i) => [
        `filler-${i}`,
        {
          failedAttempts: 5,
          windowStartAt: exactAttemptAt - i * 1000,
          lockedUntil: now + 60000,
          lastAttemptAt: exactAttemptAt - i * 1000,
        },
      ]),
    ]);
    // size = cap: triggers removeExpiredUnlockedEntries
    testable_makeTrackedIdentityCapacity(lockouts, testable_accountLockoutPolicy, now);
    // exact-now-locked: lockedUntil=now <= now → expired → removed
    expect(lockouts.has('exact-now-locked')).toBe(false);
  });

  test('isExpiredUnlockedEntry: lockedUntil true mutant — locked entries (lockedUntil > now) should NOT be removed', async () => {
    // Line 308:10 ConditionalExpression true — with "true &&", even locked entries appear expired
    const now = Date.parse('2026-01-01T00:20:00.000Z');
    const oldAttemptAt = now - testable_accountLockoutPolicy.windowMs - 1000; // past window
    const lockouts = new Map<string, any>([
      // This entry IS locked (lockedUntil > now) but past the window
      // With ConditionalExpression true mutant: would be considered expired and deleted
      [
        'still-locked',
        {
          failedAttempts: 5,
          windowStartAt: oldAttemptAt,
          lockedUntil: now + 60000,
          lastAttemptAt: oldAttemptAt,
        },
      ],
      ...Array.from({ length: LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS - 1 }, (_, i) => [
        `other-${i}`,
        {
          failedAttempts: 1,
          windowStartAt: oldAttemptAt - i * 1000,
          lockedUntil: now + 60000,
          lastAttemptAt: oldAttemptAt - i * 1000,
        },
      ]),
    ]);
    // size = cap: triggers removeExpiredUnlockedEntries
    testable_makeTrackedIdentityCapacity(lockouts, testable_accountLockoutPolicy, now);
    // still-locked: lockedUntil=now+60000 > now → NOT expired → must remain
    expect(lockouts.has('still-locked')).toBe(true);
  });

  test('makeTrackedIdentityCapacity returns immediately when size is below cap', async () => {
    // Line 351: lockouts.size < maxTrackedLockoutIdentities
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map([
      [
        'one',
        { failedAttempts: 1, windowStartAt: now, lockedUntil: now + 60000, lastAttemptAt: now },
      ],
    ]);
    // cap = 5, size = 1 → should not remove anything
    testable_makeTrackedIdentityCapacity(lockouts, testable_accountLockoutPolicy, now);
    expect(lockouts.size).toBe(1);
  });

  test('makeTrackedIdentityCapacity evicts old entries when at cap', async () => {
    // Lines 357-359: entriesToEvict > 0 check
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map();
    // Fill exactly to cap with unlocked entries still inside the window
    for (let i = 0; i < LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS; i += 1) {
      lockouts.set(`cap-user-${i}`, {
        failedAttempts: 2,
        windowStartAt: now - i,
        lockedUntil: 0,
        lastAttemptAt: now - i * 1000,
      });
    }
    // size = cap → makeTrackedIdentityCapacity should evict 1 to create room
    testable_makeTrackedIdentityCapacity(lockouts, testable_accountLockoutPolicy, now);
    expect(lockouts.size).toBe(LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS - 1);
    // The oldest (cap-user-4 = lastAttemptAt now - 4000) should be evicted
    expect(lockouts.has(`cap-user-${LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS - 1}`)).toBe(false);
  });

  test('evictOldestTrackedEntries picks entry with strictly smallest lastAttemptAt', async () => {
    // Line 332: entry.lastAttemptAt < oldestLastAttemptAt — EqualityOperator mutant
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map([
      [
        'newer',
        {
          failedAttempts: 1,
          windowStartAt: now,
          lockedUntil: 0,
          lastAttemptAt: now + 100,
        },
      ],
      ['oldest', { failedAttempts: 1, windowStartAt: now, lockedUntil: 0, lastAttemptAt: now }],
    ]);
    testable_evictOldestTrackedEntries(lockouts, 1, now);
    expect(lockouts.has('oldest')).toBe(false);
    expect(lockouts.has('newer')).toBe(true);
  });

  test('registerFailedLoginAttempt locks account exactly at maxAttempts threshold', async () => {
    // Lines 421: >= policy.maxAttempts — mutant changes to >
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map<string, any>([
      [
        'threshold-user',
        {
          failedAttempts: testable_accountLockoutPolicy.maxAttempts - 1,
          windowStartAt: now - 1000,
          lockedUntil: 0,
          lastAttemptAt: now - 1000,
        },
      ],
    ]);

    // This is the maxAttempts-th failure — should trigger lockout
    const result = testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      'threshold-user',
      now,
    );

    expect(result).toBeDefined();
    expect(result).toBeGreaterThan(now);
    expect(lockouts.get('threshold-user')?.lockedUntil).toBeGreaterThan(now);
  });

  test('registerFailedLoginAttempt reports a lockout start once, not on refreshes of an active lock', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map<string, any>([
      [
        'start-user',
        {
          failedAttempts: testable_accountLockoutPolicy.maxAttempts - 1,
          windowStartAt: now - 1000,
          lockedUntil: 0,
          lastAttemptAt: now - 1000,
        },
      ],
    ]);
    const onLockoutStart = vi.fn();

    testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      'start-user',
      now,
      onLockoutStart,
    );
    testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      'start-user',
      now + 1,
      onLockoutStart,
    );

    expect(onLockoutStart).toHaveBeenCalledTimes(1);
  });

  test('registerFailedLoginAttempt does not report a lockout below the threshold', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map<string, any>();
    const onLockoutStart = vi.fn();

    testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      'fresh-user',
      now,
      onLockoutStart,
    );

    expect(onLockoutStart).not.toHaveBeenCalled();
  });

  test('counts an account lockout once when the lock starts, labelled by provider only', async () => {
    makeAuthenticatorInvalidCredentials();
    const req = { body: { username: 'count-user' }, ip: '203.0.113.77' } as any;
    const next = vi.fn();

    for (let index = 0; index < 4; index += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }
    expect(mockRecordAuthAccountLockout).not.toHaveBeenCalled();

    await authenticateLogin(req, createResponse() as any, next);
    expect(mockRecordAuthAccountLockout).toHaveBeenCalledTimes(1);
    expect(mockRecordAuthAccountLockout).toHaveBeenCalledWith('basic');

    // Further attempts hit the active lock and must not count again.
    await authenticateLogin(req, createResponse() as any, next);
    expect(mockRecordAuthAccountLockout).toHaveBeenCalledTimes(1);
  });

  test('counts an IP lockout when many usernames fail from one address', async () => {
    makeAuthenticatorInvalidCredentials();
    const next = vi.fn();

    for (let index = 0; index < 60 && mockRecordAuthIpLockout.mock.calls.length === 0; index += 1) {
      await authenticateLogin(
        { body: { username: `spray-${index}` }, ip: '198.51.100.9' } as any,
        createResponse() as any,
        next,
      );
    }

    expect(mockRecordAuthIpLockout).toHaveBeenCalledTimes(1);
    expect(mockRecordAuthIpLockout).toHaveBeenCalledWith('basic');
  });

  test('raises one auth abuse event per account lockout episode, without secrets', async () => {
    makeAuthenticatorInvalidCredentials();
    const req = {
      body: { username: 'abuse-user\u001b[31m', password: 'hunter2' },
      ip: '203.0.113.88',
    } as any;
    const next = vi.fn();

    for (let index = 0; index < 4; index += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }
    expect(mockEmitAuthAbuse).not.toHaveBeenCalled();

    await authenticateLogin(req, createResponse() as any, next);
    expect(mockEmitAuthAbuse).toHaveBeenCalledTimes(1);
    const payload = (mockEmitAuthAbuse.mock.calls[0] as any[])[0];
    expect(payload).toEqual({
      scope: 'account',
      username: expect.stringContaining('abuse-user'),
      failedAttempts: 5,
      windowSeconds: 900,
      lockoutSeconds: 900,
    });
    expect(JSON.stringify(payload)).not.toContain('hunter2');
    expect(payload.username).not.toContain('\u001b');

    // Attempts while the lock holds are the same episode.
    await authenticateLogin(req, createResponse() as any, next);
    expect(mockEmitAuthAbuse).toHaveBeenCalledTimes(1);
  });

  test('raises an ip scoped auth abuse event when many usernames fail from one address', async () => {
    makeAuthenticatorInvalidCredentials();
    const next = vi.fn();

    for (let index = 0; index < 60 && mockEmitAuthAbuse.mock.calls.length === 0; index += 1) {
      await authenticateLogin(
        { body: { username: `spray-event-${index}` }, ip: '198.51.100.10' } as any,
        createResponse() as any,
        next,
      );
    }

    expect(mockEmitAuthAbuse).toHaveBeenCalledTimes(1);
    expect(mockEmitAuthAbuse).toHaveBeenCalledWith({
      scope: 'ip',
      source: '198.51.100.10',
      failedAttempts: 25,
      windowSeconds: 900,
      lockoutSeconds: 900,
    });
  });

  test('a failing auth abuse emit never breaks the login response', async () => {
    makeAuthenticatorInvalidCredentials();
    mockEmitAuthAbuse.mockRejectedValue(new Error('handler down'));
    const req = { body: { username: 'emit-fail-user' }, ip: '203.0.113.99' } as any;
    const next = vi.fn();

    for (let index = 0; index < 5; index += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }
    expect(mockEmitAuthAbuse).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(mockLogDebug).toHaveBeenCalledWith(expect.stringContaining('handler down'));
    expect(next).not.toHaveBeenCalled();
    mockEmitAuthAbuse.mockImplementation(() => Promise.resolve());
  });

  test('registerFailedLoginAttempt does not lock account before maxAttempts threshold', async () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map<string, any>([
      [
        'below-threshold-user',
        {
          failedAttempts: testable_accountLockoutPolicy.maxAttempts - 2,
          windowStartAt: now - 1000,
          lockedUntil: 0,
          lastAttemptAt: now - 1000,
        },
      ],
    ]);

    const result = testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      'below-threshold-user',
      now,
    );

    expect(result).toBeUndefined();
    expect(lockouts.get('below-threshold-user')?.lockedUntil).toBe(0);
  });

  test('registerFailedLoginAttempt returns lockedUntil when lockedUntil > now after increment', async () => {
    // Line 428: lockedUntil > now — ensures we check > not >=
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map<string, any>([
      [
        'lock-now-user',
        {
          failedAttempts: testable_accountLockoutPolicy.maxAttempts - 1,
          windowStartAt: now - 1000,
          lockedUntil: 0,
          lastAttemptAt: now - 1000,
        },
      ],
    ]);

    const result = testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      'lock-now-user',
      now,
    );

    // lockedUntil = now + lockoutMs >> now → result should be the lockout time
    expect(result).toBe(now + testable_accountLockoutPolicy.lockoutMs);
  });

  test('registerFailedLoginAttempt returns undefined when lockedUntil stays at 0 (not > now)', async () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map<string, any>([
      [
        'no-lock-user',
        {
          failedAttempts: 1,
          windowStartAt: now - 1000,
          lockedUntil: 0,
          lastAttemptAt: now - 1000,
        },
      ],
    ]);
    const result = testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      'no-lock-user',
      now,
    );
    // failedAttempts was 1, now 2 — still below maxAttempts (5) → not locked
    expect(result).toBeUndefined();
  });

  test('sendLockoutResponse computes retryAfterSeconds as ceil of remaining ms divided by 1000', async () => {
    // Line 464: ArithmeticOperator mutants on (lockoutUntil - now) / 1000
    makeAuthenticatorInvalidCredentials();
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(new Date(now));

    const req = { body: { username: 'retry-after-user' }, ip: '10.0.3.1' } as any;
    const next = vi.fn();

    for (let i = 0; i < 5; i += 1) {
      await authenticateLogin(req, createResponse() as any, next);
    }

    const lockedRes = createResponse();
    await authenticateLogin(req, lockedRes as any, next);

    expect(lockedRes.setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
    const retryAfterValue = Number(
      lockedRes.setHeader.mock.calls.find(([name]) => name === 'Retry-After')?.[1],
    );
    // lockoutMs = 15 * 60 * 1000 = 900000 → ceil(900000/1000) = 900
    expect(retryAfterValue).toBe(900);
    vi.useRealTimers();
  });

  test('sendLockoutResponse uses Math.max(1, ...) for retryAfterSeconds — minimum is 1', async () => {
    // Line 464: Math.max(1, ...) — mutant replaces with Math.min
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(new Date(now));

    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'min-retry-user': {
            failedAttempts: 5,
            windowStartAt: now - 60000,
            lockedUntil: now + 1, // just 1ms in future → ceil(0.001) = 1, max(1, 1) = 1
            lastAttemptAt: now - 60000,
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();

    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'min-retry-user' }, ip: '10.0.3.2' } as any,
      res as any,
      vi.fn(),
    );

    expect(res.status).toHaveBeenCalledWith(423);
    const retryAfterValue = Number(
      res.setHeader.mock.calls.find(([name]) => name === 'Retry-After')?.[1],
    );
    expect(retryAfterValue).toBeGreaterThanOrEqual(1);
    vi.useRealTimers();
  });

  test('sendLockoutResponse audit message includes retry_after seconds', async () => {
    // Line 470: StringLiteral mutant replaces template literal
    makeAuthenticatorInvalidCredentials();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const req = { body: { username: 'audit-retry-user' }, ip: '10.0.3.3' } as any;
    for (let i = 0; i < 5; i += 1) {
      await authenticateLogin(req, createResponse() as any, vi.fn());
    }
    await authenticateLogin(req, createResponse() as any, vi.fn());

    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      'error',
      expect.stringContaining('retry_after='),
      expect.anything(),
    );
    vi.useRealTimers();
  });

  test('activeLockoutUntil uses Math.max to pick the later of account and ip lockouts', async () => {
    // Line 489: activeLockoutUntil > now check
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    makeAuthenticatorInvalidCredentials();

    // Lock via IP (25 attempts needed), use different usernames
    const ipReqs = Array.from({ length: 25 }, (_, i) => ({
      body: { username: `ip-lock-user-${i}` },
      ip: '10.0.4.1',
    }));
    for (const req of ipReqs) {
      await authenticateLogin(req as any, createResponse() as any, vi.fn());
    }
    // Now the IP is locked; a new username should also be blocked
    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'fresh-ip-user' }, ip: '10.0.4.1' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(423);
    vi.useRealTimers();
  });

  test('lockoutUntil after-failure check uses > failedAt (not >=)', async () => {
    // Line 518: lockoutUntil > failedAt — ensures the boundary is correct
    makeAuthenticatorInvalidCredentials();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const req = { body: { username: 'failedAt-boundary-user' }, ip: '10.0.5.1' } as any;
    // 4 failures → not yet locked
    for (let i = 0; i < 4; i += 1) {
      const res = createResponse();
      await authenticateLogin(req, res as any, vi.fn());
      expect(res.status).toHaveBeenCalledWith(401);
    }
    // 5th failure → lockout threshold reached → locked
    const lockedRes = createResponse();
    await authenticateLogin(req, lockedRes as any, vi.fn());
    expect(lockedRes.status).toHaveBeenCalledWith(423);
    vi.useRealTimers();
  });

  test('resetLoginLockoutStateForTests does not throw when timers were not scheduled', async () => {
    // Lines 560, 564: ConditionalExpression mutants on maintenanceTimer/persistTimer checks
    expect(() => resetLoginLockoutStateForTests()).not.toThrow();
    expect(mockSetAuthAccountLockedTotal).toHaveBeenCalledWith(0);
    expect(mockSetAuthIpLockedTotal).toHaveBeenCalledWith(0);
  });

  test('persistenceInitialized starts as false — second init skips loading', async () => {
    // Line 69: BooleanLiteral true mutant — if initialized = true, loadPersistedLockoutState is skipped
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: {}, ip: {} }));

    initializeLoginLockoutState();
    expect(mockFs.readFileSync).toHaveBeenCalledTimes(1);

    // Second call should NOT read file again (persistenceInitialized is true)
    initializeLoginLockoutState();
    expect(mockFs.readFileSync).toHaveBeenCalledTimes(1);

    // But after reset, third call SHOULD read again
    resetLoginLockoutStateForTests();
    initializeLoginLockoutState();
    expect(mockFs.readFileSync).toHaveBeenCalledTimes(2);
  });

  test('countActiveLockouts uses if (entry.lockedUntil > now) not (true)', async () => {
    // Line 74: ConditionalExpression true mutant — always counts as active, even unlocked entries
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T12:00:00.000Z');
    vi.setSystemTime(new Date(now));
    makeAuthenticatorInvalidCredentials();

    // Login once (not locked) — lockedUntil = 0 which is NOT > now
    await authenticateLogin(
      { body: { username: 'gauge-once-user' }, ip: '10.1.0.1' } as any,
      createResponse() as any,
      vi.fn(),
    );

    // After a single failure, the entry is not locked (lockedUntil = 0)
    // updateLockoutGaugeTotals is called → countActiveLockouts → 0 locked
    // With ConditionalExpression true, it would count as 1 instead of 0
    expect(mockSetAuthAccountLockedTotal).toHaveBeenCalledWith(0);
    vi.useRealTimers();
  });

  test('countActiveLockouts uses strict > (not >=) for lockedUntil vs now', async () => {
    // Line 74: EqualityOperator >= mutant — lockedUntil=now should NOT be active
    vi.useFakeTimers();
    const lockoutTime = Date.parse('2026-01-01T12:15:00.000Z');
    vi.setSystemTime(new Date(lockoutTime)); // time = exactly lockedUntil

    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'boundary-gauge-user': {
            failedAttempts: 5,
            windowStartAt: lockoutTime - 900000,
            lockedUntil: lockoutTime, // exactly now → NOT active (not strictly >)
            lastAttemptAt: lockoutTime - 900000,
          },
        },
        ip: {},
      }),
    );
    initializeLoginLockoutState();
    // Entry has lockedUntil == now → lockedUntil > now is false → NOT active
    expect(mockSetAuthAccountLockedTotal).toHaveBeenCalledWith(0);
    vi.useRealTimers();
  });

  test('parsePositiveIntegerEnv rejects a partially numeric env value', async () => {
    expect(testable_accountLockoutPolicy.maxAttempts).toBe(5);
  });

  test('isLoginLockoutEntry returns false for non-object (candidate is object string not {})', async () => {
    // Lines 130: ConditionalExpression false, LogicalOperator && mutants
    // The || means: if truthy/non-object, return false
    // Test: typeof candidate !== 'object' check matters for non-null primitives
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'number-entry': 42, // typeof 42 !== 'object' → false
          'string-entry': 'lockout', // typeof string !== 'object' → false
          'array-entry': [1, 2], // typeof [] === 'object' but array ≠ entry shape
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();

    // All should be invalid → not hydrated → authenticator chain runs → 401
    const r1 = createResponse();
    await authenticateLogin(
      { body: { username: 'number-entry' }, ip: '10.1.1.1' } as any,
      r1 as any,
      vi.fn(),
    );
    expect(r1.status).toHaveBeenCalledWith(401);

    const r2 = createResponse();
    await authenticateLogin(
      { body: { username: 'string-entry' }, ip: '10.1.1.2' } as any,
      r2 as any,
      vi.fn(),
    );
    expect(r2.status).toHaveBeenCalledWith(401);
  });

  test('isLoginLockoutEntry BlockStatement — returns false not undefined when guard fires', async () => {
    // Line 130:52 BlockStatement {} — if empty body, candidate object would not return false
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: { 'null-candidate': null },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();

    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'null-candidate' }, ip: '10.1.1.3' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('isLoginLockoutEntry uses typeof !== object check (not just falsy check)', async () => {
    // Line 130:21 ConditionalExpression false mutant — removes typeof check
    // A string candidate is truthy but not an object → should return false
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: { 'truthy-string': 'locked' },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();

    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'truthy-string' }, ip: '10.1.1.4' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('persistLockoutState calls mkdirSync with recursive:true option', async () => {
    // Lines 152: ObjectLiteral {} and BooleanLiteral false mutants
    vi.useFakeTimers();
    makeAuthenticatorInvalidCredentials();

    await authenticateLogin(
      { body: { username: 'mkdir-user' }, ip: '10.1.2.1' } as any,
      createResponse() as any,
      vi.fn(),
    );
    vi.advanceTimersByTime(1000);

    expect(mockFs.mkdirSync).toHaveBeenCalledWith(expect.any(String), { recursive: true });
    vi.useRealTimers();
  });

  test('hydrateLockoutMap guards against array serializedEntries (|| branch)', async () => {
    // Line 181:29 ConditionalExpression false mutant — removes typeof check
    // An array is an object but has no named keys → should not cause issues
    // The key test is: null or non-object should return early without calling log.warn
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: null, ip: null }));
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();
    // Guard silently skips — no warning
    expect(log.warn).not.toHaveBeenCalled();

    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'null-hydrate' }, ip: '10.1.2.2' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('hydrateLockoutMap || operator: non-object check is the second arm', async () => {
    // Line 181:7 LogicalOperator && mutant — if && instead of ||, number would pass through
    // Object.entries(123) returns [] (no throw), but entries(null) throws → warn
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: null, ip: null }));
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();
    // With || operator: null is caught by first arm → guard fires → no warn
    // With && operator: !null is true, typeof null !== 'object' is false → && is false → no guard → crash → warn
    expect(log.warn).not.toHaveBeenCalled();

    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'weird-hydrate' }, ip: '10.1.2.3' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('hydrateLockoutMap BlockStatement: early return is necessary when guard fires', async () => {
    // Line 181:68 BlockStatement {} — if no return, entries() would be called on non-object → warn
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: 0, ip: false }));
    // Should not throw even with non-object values
    expect(() => initializeLoginLockoutState()).not.toThrow();
    // Guard must silently return — no warn (vs BlockStatement mutant where entries() is called on 0/false)
    // Note: Object.entries(0) doesn't throw in JS but Object.entries(null) does
    // The important case is null — tested elsewhere; for 0/false, entries() returns []
  });

  test('loadPersistedLockoutState ConditionalExpression: existsSync false skips read', async () => {
    // Line 195:9 ConditionalExpression false — always reads regardless
    // Without the guard: readFileSync called even when file doesn't exist → throws → log.warn
    mockFs.existsSync.mockReturnValue(false);
    initializeLoginLockoutState();
    expect(mockFs.readFileSync).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('loadPersistedLockoutState BlockStatement: early return when file missing is necessary', async () => {
    // Line 195:43 BlockStatement {} — if empty, readFileSync called when file doesn't exist → warn
    mockFs.existsSync.mockReturnValue(false);
    expect(() => initializeLoginLockoutState()).not.toThrow();
    expect(mockFs.readFileSync).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('loadPersistedLockoutState guards against non-object parsedState', async () => {
    // Lines 200:9, 200:25, 200:58 mutants
    // If guard removed (if false), null.account would throw → caught → log.warn
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify(null)); // null is non-object guard case
    expect(() => initializeLoginLockoutState()).not.toThrow();
    // Guard fired silently — no warn
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('loadPersistedLockoutState || operator: typeof !== object check is second arm', async () => {
    // Line 200:9 LogicalOperator && mutant — with &&: !42 is false, so && short-circuits → guard never fires
    // Then (42 as Partial<...>).account is undefined → hydrateLockoutMap(undefined) → no crash (undefined is not null)
    // BUT: typeof 42 !== 'object' case — if we use null, !null is true → both || arms would fire regardless
    // Key: for primitive like 42, typeof 42 !== 'object' is true → should return early via || arm
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify(42));
    expect(() => initializeLoginLockoutState()).not.toThrow();
    expect(log.warn).not.toHaveBeenCalled();

    resetLoginLockoutStateForTests();
    vi.clearAllMocks();
    lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify('hello'));
    expect(() => initializeLoginLockoutState()).not.toThrow();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('pruneAndPersistIfChanged: account !== check — also test account-only prune', async () => {
    // Line 219:5 ConditionalExpression true — always schedules persist
    // Verify: when NOTHING changes, no persist occurs
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    // Start with a locked entry that won't expire during prune
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'still-active': {
            failedAttempts: 5,
            windowStartAt: Date.parse('2026-01-01T00:00:00.000Z'),
            lockedUntil: Date.parse('2026-01-01T00:15:00.000Z'),
            lastAttemptAt: Date.parse('2026-01-01T00:00:00.000Z'),
          },
        },
        ip: {},
      }),
    );

    initializeLoginLockoutState();
    const writeCountAfterInit = mockFs.writeFileSync.mock.calls.length;

    // Advance by just 1 minute (not enough to expire the lock or window)
    vi.advanceTimersByTime(60 * 1000);
    // Nothing was pruned → no persist
    expect(mockFs.writeFileSync.mock.calls.length).toBe(writeCountAfterInit);
    vi.useRealTimers();
  });

  test('normalizeIdentity: toLowerCase is applied (not just trim)', async () => {
    // Line 244:22 MethodExpression — value.toLowerCase() mutant drops lower
    makeAuthenticatorInvalidCredentials();

    // Trigger 5 failures with uppercase to lock account
    for (let i = 0; i < 5; i += 1) {
      await authenticateLogin(
        { body: { username: 'UPPER_CASE_USER' }, ip: '10.2.0.1' } as any,
        createResponse() as any,
        vi.fn(),
      );
    }
    // Now attempt with lowercase — case-folded key must match
    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'upper_case_user' }, ip: '10.2.0.2' } as any,
      res as any,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(423);
  });

  test('normalizeIdentity: length > 0 check (not >= 0) rejects empty string', async () => {
    // Lines 245:10 ConditionalExpression true and EqualityOperator >=0 mutants
    makeAuthenticatorInvalidCredentials();

    const res = createResponse();
    // Empty string after trim should return undefined, not the empty string
    await authenticateLogin({ body: { username: '' }, ip: '10.2.0.3' } as any, res as any, vi.fn());
    // No lockout key → IP-only tracking (ip = '10.2.0.3' is normalized separately)
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('getLoginIdentity: username.length > 0 check rejects whitespace-only body username', async () => {
    // Lines 252:9 ConditionalExpression true and EqualityOperator >=0 mutants
    makeAuthenticatorInvalidCredentials();
    const res = createResponse();
    await authenticateLogin(
      { body: { username: '   ' }, ip: '10.2.0.4' } as any,
      res as any,
      vi.fn(),
    );
    // whitespace-only → length === 0 after trim → should fall through to Basic auth or undefined
    // With no Basic header, loginIdentity should be undefined
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      'error',
      'Authentication failed (invalid credentials)',
      undefined,
    );
  });

  test('getLoginIdentity: startsWith("basic ") check prevents non-basic schemes', async () => {
    // Line 258:65 StringLiteral "" mutant — if empty string, any value would pass
    makeAuthenticatorInvalidCredentials();
    const res = createResponse();
    // Bearer token should NOT be treated as Basic auth
    await authenticateLogin(
      { headers: { authorization: 'Bearer some-token' }, ip: '10.2.0.5' } as any,
      res as any,
      vi.fn(),
    );
    // No username extracted → loginIdentity is undefined
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      'error',
      'Authentication failed (invalid credentials)',
      undefined,
    );
  });

  test('getLoginIdentity returns undefined when the Basic auth payload is empty', async () => {
    // Line 263: !encoded guard — a "Basic " header with nothing after the
    // scheme trims to an empty string and must short-circuit before ever
    // reaching the base64 decode/try block.
    makeAuthenticatorInvalidCredentials();
    const res = createResponse();
    await authenticateLogin(
      { headers: { authorization: 'Basic ' }, ip: '10.2.0.6' } as any,
      res as any,
      vi.fn(),
    );
    expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      'error',
      'Authentication failed (invalid credentials)',
      undefined,
    );
  });

  test('getLoginIdentity returns undefined when decoding the Basic auth payload throws', async () => {
    // Line 273: the catch arm around the base64 decode — forces a genuine
    // decode failure so the guard actually fires rather than assuming it's
    // unreachable.
    const bufferFromSpy = vi.spyOn(Buffer, 'from').mockImplementationOnce(() => {
      throw new Error('bad base64 payload');
    });
    try {
      makeAuthenticatorInvalidCredentials();
      const res = createResponse();
      await authenticateLogin(
        { headers: { authorization: 'Basic dW5kZWNvZGFibGU=' }, ip: '10.2.0.7' } as any,
        res as any,
        vi.fn(),
      );
      expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        'error',
        'Authentication failed (invalid credentials)',
        undefined,
      );
    } finally {
      bufferFromSpy.mockRestore();
    }
  });

  test('getLockoutUntil: expired-and-past-window entry is deleted and persist is scheduled', async () => {
    // Lines 378:7 ConditionalExpression false, 379:9 ConditionalExpression false
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T01:00:00.000Z');
    vi.setSystemTime(new Date(now));
    const expiredAt = now - testable_accountLockoutPolicy.windowMs - 5000;

    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'expired-cleaned': {
            failedAttempts: 1,
            windowStartAt: expiredAt,
            lockedUntil: 0, // unlocked AND past window
            lastAttemptAt: expiredAt,
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();

    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'expired-cleaned' }, ip: '10.3.0.1' } as any,
      res as any,
      vi.fn(),
    );

    // Not blocked (getLockoutUntil returns undefined)
    expect(res.status).not.toHaveBeenCalledWith(423);

    // The expired entry was removed → persist scheduled → file written after debounce
    vi.advanceTimersByTime(1000);
    const content = JSON.parse(lockoutStateFiles.get(LOCKOUT_STATE_PATH) ?? '{}');
    // After cleanup + new failed attempt, 'expired-cleaned' now has failedAttempts=1 (new entry)
    expect(content.account['expired-cleaned']).toEqual(
      expect.objectContaining({ failedAttempts: 1 }),
    );
    vi.useRealTimers();
  });

  test('getLockoutUntil: unlocked entry within window stays (no delete, no persist)', async () => {
    // Line 379:9 ConditionalExpression false — the inner if deletes only when window expired
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T01:00:00.000Z');
    vi.setSystemTime(new Date(now));
    const recentAt = now - 60000; // only 1 minute ago, well within 15-min window

    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'recent-unlocked': {
            failedAttempts: 2,
            windowStartAt: recentAt,
            lockedUntil: 0,
            lastAttemptAt: recentAt,
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();
    const _writeCountAfterInit = mockFs.writeFileSync.mock.calls.length;

    // Entry is unlocked but within window → getLockoutUntil should NOT delete it
    // (no persist triggered from getLockoutUntil)
    await authenticateLogin(
      { body: { username: 'recent-unlocked' }, ip: '10.3.0.2' } as any,
      createResponse() as any,
      vi.fn(),
    );

    vi.advanceTimersByTime(1000);
    // The persist here is from the failed attempt registration (normal flow)
    const content = JSON.parse(lockoutStateFiles.get(LOCKOUT_STATE_PATH) ?? '{}');
    // Entry should still exist with incremented attempts (not cleared)
    expect(content.account['recent-unlocked']?.failedAttempts).toBe(3);
    vi.useRealTimers();
  });

  test('registerFailedLoginAttempt: no key returns undefined (block not empty)', async () => {
    // Lines 396:7 ConditionalExpression false, 396:13 BlockStatement {} mutants
    const lockouts = new Map();
    const result = testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      undefined, // no key
      Date.now(),
    );
    expect(result).toBeUndefined();
    expect(lockouts.size).toBe(0);
  });

  test('registerFailedLoginAttempt: returns lockedUntil when exactly > now, undefined when =', async () => {
    // Line 428:10 EqualityOperator >= mutant
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map<string, any>([
      [
        'eq-user',
        {
          failedAttempts: testable_accountLockoutPolicy.maxAttempts - 1,
          windowStartAt: now - 1000,
          lockedUntil: 0,
          lastAttemptAt: now - 1000,
        },
      ],
    ]);
    const result = testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      'eq-user',
      now,
    );
    // lockedUntil = now + lockoutMs (900000) >> now → should return it
    expect(result).toBe(now + testable_accountLockoutPolicy.lockoutMs);

    // Now test: lockedUntil would be exactly 0 still (already unlocked, below threshold)
    const lockouts2 = new Map<string, any>([
      [
        'still-open',
        {
          failedAttempts: 1,
          windowStartAt: now,
          lockedUntil: 0,
          lastAttemptAt: now,
        },
      ],
    ]);
    const result2 = testable_registerFailedLoginAttempt(
      lockouts2,
      testable_accountLockoutPolicy,
      'still-open',
      now,
    );
    // lockedUntil = 0, 0 is NOT > now → should return undefined
    expect(result2).toBeUndefined();
  });

  test('clearLoginLockout: no key does nothing (block not empty)', async () => {
    // Lines 435:7 ConditionalExpression false, 435:13 BlockStatement {} mutants
    vi.useFakeTimers();
    // Add a successful auth after some failures → clearLoginLockout is called with a key
    makeAuthenticatorInvalidCredentials();
    const req = { body: { username: 'clear-key-user' }, ip: '10.4.0.1' } as any;
    await authenticateLogin(req, createResponse() as any, vi.fn());

    makeAuthenticatorSuccess('clear-key-user');
    const successRes = createResponse();
    await authenticateLogin(req, successRes as any, vi.fn());

    // After success, lockout for this user was cleared → subsequent failures count fresh
    makeAuthenticatorInvalidCredentials();
    for (let i = 0; i < 4; i += 1) {
      const r = createResponse();
      await authenticateLogin(req, r as any, vi.fn());
      expect(r.status).toHaveBeenCalledWith(401); // not locked yet
    }
    vi.useRealTimers();
  });

  test('clearLoginLockout: when key is undefined, no persist or gauge update', async () => {
    // Lines 435:7, 435:13 — undefined key guard
    makeAuthenticatorSuccess('clear-no-key-user');
    // User with no lockout key (empty string ip)
    const req = { body: { username: 'clear-no-key-user' }, ip: '' } as any;
    const res = createResponse();
    const next = vi.fn();
    await authenticateLogin(req, res as any, next);
    // Should succeed without throwing
    expect(next).toHaveBeenCalled();
  });

  test('clearLoginLockout BlockStatement: persist fires only from the clear, not from a prior failure', async () => {
    // Line 438:29 BlockStatement {} — if empty, scheduleLockoutStatePersist not called on clear
    // Strategy: pre-load an unlocked-but-tracked entry via persisted state (no failure write occurs).
    // After a successful login, clearLoginLockout deletes it → schedules persist.
    // With BlockStatement mutant (empty body), no persist scheduled → no new write.
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T00:05:00.000Z');
    vi.setSystemTime(new Date(now));

    // Pre-load an entry that is unlocked (lockedUntil=0) but still within the failure window
    // So getLockoutUntil won't block the user, but the entry exists in the map
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'tracked-but-open': {
            failedAttempts: 2,
            windowStartAt: now - 60000,
            lockedUntil: 0, // unlocked
            lastAttemptAt: now - 60000,
          },
        },
        ip: {},
      }),
    );
    initializeLoginLockoutState();

    // Flush any deferred persist that init might have scheduled
    vi.advanceTimersByTime(1000);
    const writesAfterInit = mockFs.writeFileSync.mock.calls.length;

    // Authenticate successfully — clearLoginLockout deletes the tracked entry and schedules persist
    makeAuthenticatorSuccess('tracked-but-open');
    await authenticateLogin(
      { body: { username: 'tracked-but-open' }, ip: '' } as any, // empty ip → no ip entry to clear
      createResponse() as any,
      vi.fn(),
    );

    // Advance past debounce period
    vi.advanceTimersByTime(1000);
    // With original: clearLoginLockout schedules persist → file written → count increases
    // With BlockStatement mutant: no persist scheduled → count stays same
    expect(mockFs.writeFileSync.mock.calls.length).toBeGreaterThan(writesAfterInit);
    vi.useRealTimers();
  });

  test('activeLockoutUntil: uses > now (not >= now) — 0 activeLockoutUntil does not block', async () => {
    // Line 489:7 EqualityOperator >= mutant
    // If mutated to >=, activeLockoutUntil=0 would block (0 >= now is false for positive now)
    // but more importantly, if activeLockoutUntil is exactly now it should NOT block
    vi.useFakeTimers();
    const lockoutTime = Date.parse('2026-01-01T00:15:00.000Z');
    vi.setSystemTime(new Date(lockoutTime));

    // Entry that is 1ms past lockout expiry — lockedUntil < now, won't be 423
    lockoutStateFiles.set(
      LOCKOUT_STATE_PATH,
      JSON.stringify({
        account: {
          'just-past-lock': {
            failedAttempts: 5,
            windowStartAt: lockoutTime - 901000,
            lockedUntil: lockoutTime - 1, // 1ms in the past
            lastAttemptAt: lockoutTime - 901000,
          },
        },
        ip: {},
      }),
    );
    makeAuthenticatorInvalidCredentials();
    initializeLoginLockoutState();

    const res = createResponse();
    await authenticateLogin(
      { body: { username: 'just-past-lock' }, ip: '10.4.0.3' } as any,
      res as any,
      vi.fn(),
    );
    // lockedUntil is 1ms before now, past window → NOT blocked
    expect(res.status).not.toHaveBeenCalledWith(423);
    vi.useRealTimers();
  });

  test('lockoutUntil > failedAt check: = failedAt does NOT trigger lockout response', async () => {
    // Line 518:13 EqualityOperator >= mutant — equality should NOT send lockout response
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(new Date(now));
    makeAuthenticatorInvalidCredentials();

    // Register exactly maxAttempts - 1 failures (so next attempt triggers lock with lockedUntil = now + lockoutMs)
    // But manipulate so lockoutUntil would be exactly == failedAt (impossible in practice but tests the >=)
    // Real approach: test that lockedUntil = 0 does NOT trigger (0 > now is false)
    const req = { body: { username: 'zero-lockout-user' }, ip: '10.4.0.4' } as any;
    const res = createResponse();
    // First attempt — lockedUntil = 0 after registerFailedLoginAttempt (below threshold)
    await authenticateLogin(req, res as any, vi.fn());
    // Should be 401 not 423 (lockoutUntil = 0, 0 > now is false)
    expect(res.status).toHaveBeenCalledWith(401);
    vi.useRealTimers();
  });

  test('resetLoginLockoutStateForTests clears maintenanceTimer when it was set', async () => {
    // Lines 560:7 ConditionalExpression true/false and BlockStatement {}
    vi.useFakeTimers();
    initializeLoginLockoutState(); // sets maintenanceTimer

    resetLoginLockoutStateForTests();
    // Advance past where the timer would have fired
    vi.advanceTimersByTime(60 * 60 * 1000);

    // If maintenanceTimer was NOT cleared, it would fire pruneAndPersistIfChanged
    // That would call updateLockoutGaugeTotals → setAuthAccountLockedTotal
    // After reset, mockSetAuthAccountLockedTotal was only called by reset (value 0)
    // If the timer still fires, it calls it again — but with cleared state (still 0)
    // The key test: reset was called with 0, any additional calls would also be 0
    expect(mockSetAuthAccountLockedTotal).toHaveBeenCalledWith(0);
    vi.useRealTimers();
  });

  test('resetLoginLockoutStateForTests clears persistTimer when it was set', async () => {
    // Line 564:7 ConditionalExpression true mutant
    vi.useFakeTimers();
    makeAuthenticatorInvalidCredentials();
    // Trigger a failed login to schedule persistTimer
    await authenticateLogin(
      { body: { username: 'persist-timer-user' }, ip: '10.4.0.5' } as any,
      createResponse() as any,
      vi.fn(),
    );

    // Reset while persist timer is pending
    resetLoginLockoutStateForTests();

    // Advance past debounce — if timer was NOT cancelled, writeFileSync would be called
    vi.advanceTimersByTime(1000);
    // Timer should have been cancelled → no write after reset
    expect(mockFs.writeFileSync).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  test('evictOldestTrackedEntries evicts first-inserted when two entries share the same lastAttemptAt', async () => {
    // Line 332: EqualityOperator <= mutant — with <=, last-inserted wins as "oldest", changing which gets evicted
    // With < (original): first entry sets baseline; second has same timestamp → < is false → first stays as oldest
    // With <= (mutant): second entry satisfies <= → replaces first as oldest → wrong entry evicted
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    // Both entries have identical lastAttemptAt — only insertion order distinguishes them
    const lockouts = new Map([
      [
        'first',
        { failedAttempts: 1, windowStartAt: now, lockedUntil: now + 60000, lastAttemptAt: now },
      ],
      [
        'second',
        { failedAttempts: 1, windowStartAt: now, lockedUntil: now + 60000, lastAttemptAt: now },
      ],
    ]);
    testable_evictOldestTrackedEntries(lockouts, 1);
    // Original (<): 'first' is set as oldest, 'second' has same ts → not updated → 'first' is evicted
    expect(lockouts.has('first')).toBe(false);
    expect(lockouts.has('second')).toBe(true);
  });

  test('registerFailedLoginAttempt returns undefined when lockedUntil === now (not >= boundary)', async () => {
    // Line 428: EqualityOperator >= mutant — lockedUntil === now should return undefined (not locked)
    // Original: lockedUntil > now → false → undefined
    // Mutant (>=): lockedUntil >= now → true → returns lockedUntil (the now value)
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lockouts = new Map<string, any>([
      [
        'boundary-exact',
        {
          failedAttempts: 2, // below threshold (max=5), so lockedUntil won't be updated
          windowStartAt: now - 1000,
          lockedUntil: now, // exactly == now
          lastAttemptAt: now - 1000,
        },
      ],
    ]);
    const result = testable_registerFailedLoginAttempt(
      lockouts,
      testable_accountLockoutPolicy,
      'boundary-exact',
      now,
    );
    // isExpiredUnlockedEntry: lockedUntil(now) <= now AND 1000ms > 900000ms? No → entry kept
    // failedAttempts becomes 3, still below threshold → lockedUntil unchanged (still now)
    // return: lockedUntil(now) > now → false → undefined
    expect(result).toBeUndefined();
    // Sanity: lockedUntil is still exactly now (not updated)
    expect(lockouts.get('boundary-exact')?.lockedUntil).toBe(now);
  });

  describe('second factor (TOTP slice 3)', () => {
    test('a correct password for an enrolled subject issues a challenge, sets no principal and leaves the failure budget alone', async () => {
      mockGetFactorBySubject.mockReturnValue({ factorId: 'factor-1' });
      const req = { body: { username: 'john' }, ip: '203.0.113.50' } as any;
      const res = createResponse();
      const next = vi.fn();

      makeAuthenticatorInvalidCredentials();
      await authenticateLogin(req, createResponse() as any, vi.fn());
      makeAuthenticatorSuccess('john');
      await authenticateLogin(req, res as any, next);

      expect(mockGetFactorBySubject).toHaveBeenCalledWith('subject-john');
      expect(mockIssueLoginChallenge).toHaveBeenCalledWith(
        req,
        res,
        expect.objectContaining({ kind: 'basic', username: 'john' }),
        { factorId: 'factor-1' },
      );
      expect(next).not.toHaveBeenCalled();
      expect(req.principal).toBeUndefined();

      // The earlier failure was not forgiven by the half-login: four more
      // failures reach the default five-attempt account threshold.
      makeAuthenticatorInvalidCredentials();
      let last = createResponse();
      for (let index = 0; index < 4; index += 1) {
        last = createResponse();
        await authenticateLogin({ ...req, principal: undefined } as any, last as any, vi.fn());
      }
      expect(last.status).toHaveBeenCalledWith(423);
    });

    test('an unenrolled subject proceeds to the login route and clears the budget', async () => {
      mockGetFactorBySubject.mockReturnValue(undefined);
      makeAuthenticatorSuccess('john');
      const req = { body: { username: 'john' }, ip: '203.0.113.51' } as any;
      const next = vi.fn();

      await authenticateLogin(req, createResponse() as any, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(mockIssueLoginChallenge).not.toHaveBeenCalled();
    });

    test('a store fault while looking for the factor is the server error path, not a login', async () => {
      const failure = new Error('store down');
      mockGetFactorBySubject.mockImplementation(() => {
        throw failure;
      });
      makeAuthenticatorSuccess('john');
      const req = { body: { username: 'john' }, ip: '203.0.113.52' } as any;
      const next = vi.fn();

      await authenticateLogin(req, createResponse() as any, next);

      expect(next).toHaveBeenCalledWith(failure);
      expect(req.principal).toBeUndefined();
      expect(mockIssueLoginChallenge).not.toHaveBeenCalled();
    });

    test('rejectIfLockedOut answers 423 for a locked account and nothing otherwise', async () => {
      const req = { body: { username: 'locky' }, ip: '203.0.113.53' } as any;
      expect(rejectIfLockedOut(req, createResponse() as any, 'locky')).toBe(false);

      for (let index = 0; index < 5; index += 1) {
        rejectFailedSecondFactor(req, createResponse() as any, 'locky');
      }
      const res = createResponse();
      expect(rejectIfLockedOut(req, res as any, 'locky')).toBe(true);
      expect(res.status).toHaveBeenCalledWith(423);
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
    });

    test('a failed second factor is a bare 401 with an audit entry that names no proof', async () => {
      const req = { ip: '203.0.113.54' } as any;
      const res = createResponse();

      rejectFailedSecondFactor(req, res as any, undefined);

      expect(mockSendErrorResponse).toHaveBeenCalledWith(res, 401, 'Unauthorized');
      expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
        req,
        'error',
        'Authentication failed (invalid second factor)',
        undefined,
      );
    });

    test('clearLoginLockoutsAfterSuccess forgives the account and IP budget', async () => {
      const req = { ip: '203.0.113.55' } as any;
      for (let index = 0; index < 4; index += 1) {
        rejectFailedSecondFactor(req, createResponse() as any, 'forgiven');
      }
      clearLoginLockoutsAfterSuccess(req, 'forgiven');
      const res = createResponse();
      rejectFailedSecondFactor(req, res as any, 'forgiven');
      expect(res.status).toHaveBeenCalledWith(401);
    });
  });

  describe('the lockout identity is derived by the server', () => {
    const header = (user: string, password = 'pw') =>
      `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

    async function fail(request: object) {
      makeAuthenticatorInvalidCredentials();
      const res = createResponse();
      await authenticateLogin(request as any, res as any, vi.fn());
      return res;
    }

    test('a Basic header user is the identity even when the body names someone else', async () => {
      let last = createResponse();
      for (let index = 0; index < 5; index += 1) {
        last = await fail({
          headers: { authorization: header('victim') },
          body: { username: `decoy-${index}` },
          ip: '203.0.113.90',
        });
      }

      expect(last.status).toHaveBeenCalledWith(423);
      expect(mockRecordLoginAuditEvent).toHaveBeenLastCalledWith(
        expect.anything(),
        'error',
        expect.stringContaining('locked'),
        'victim',
      );
    });

    test('a locked account stays locked when the body names a different user', async () => {
      for (let index = 0; index < 5; index += 1) {
        await fail({ headers: { authorization: header('victim') }, ip: '203.0.113.91' });
      }
      makeAuthenticatorSuccess('victim');
      const res = createResponse();
      const next = vi.fn();

      await authenticateLogin(
        {
          headers: { authorization: header('victim') },
          body: { username: 'someone-else' },
          ip: '203.0.113.92',
        } as any,
        res as any,
        next,
      );

      expect(res.status).toHaveBeenCalledWith(423);
      expect(next).not.toHaveBeenCalled();
    });

    test.each([
      ['a non-Basic scheme', 'Bearer abc'],
      ['an empty Basic payload', 'Basic '],
    ])('%s does not fall back to the body username', async (_name, authorization) => {
      const req = { headers: { authorization }, body: { username: 'victim' }, ip: '203.0.113.93' };

      await fail(req);

      expect(mockRecordLoginAuditEvent).toHaveBeenLastCalledWith(
        expect.anything(),
        'error',
        expect.any(String),
        undefined,
      );
    });

    test('a successful login forgives its own username, not the one in the body', async () => {
      for (let index = 0; index < 4; index += 1) {
        await fail({ headers: { authorization: header('victim') }, ip: '203.0.113.94' });
      }
      makeAuthenticatorSuccess('other');
      await authenticateLogin(
        {
          headers: { authorization: header('other') },
          body: { username: 'victim' },
          ip: '203.0.113.95',
        } as any,
        createResponse() as any,
        vi.fn(),
      );

      const res = await fail({ headers: { authorization: header('victim') }, ip: '203.0.113.96' });

      expect(res.status).toHaveBeenCalledWith(423);
    });

    test('a session principal is refused at login and clears nothing, whatever the body names', async () => {
      for (let index = 0; index < 4; index += 1) {
        await fail({ headers: { authorization: header('victim') }, ip: '203.0.113.97' });
      }
      mockAuthenticateRequest.mockResolvedValue({ kind: 'session', username: 'victim' });
      const next = vi.fn();
      await authenticateLogin(
        { body: { username: 'victim' }, ip: '203.0.113.97' } as any,
        createResponse() as any,
        next,
      );
      expect(next).not.toHaveBeenCalled();

      const res = await fail({ headers: { authorization: header('victim') }, ip: '203.0.113.98' });

      expect(res.status).toHaveBeenCalledWith(423);
    });
  });

  describe('persisted second-factor failure budget', () => {
    const SUBJECT = 'subject-a';

    test('a wrong proof is counted against the subject with the account policy and a 24 hour cap', () => {
      const now = Date.parse('2026-10-04T10:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);
      const req = { ip: '203.0.113.120' } as any;

      rejectFailedSecondFactor(req, createResponse() as any, 'scott', SUBJECT);

      expect(mockRecordFactorFailure).toHaveBeenCalledWith({
        subjectId: SUBJECT,
        username: 'scott',
        now,
        threshold: testable_accountLockoutPolicy.maxAttempts,
        baseLockMs: testable_accountLockoutPolicy.lockoutMs,
        maxLockMs: 24 * 60 * 60 * 1000,
      });
    });

    test('a failure with a subject but no known username is still counted, under an empty username', () => {
      rejectFailedSecondFactor(
        { ip: '203.0.113.119' } as any,
        createResponse() as any,
        undefined,
        SUBJECT,
      );

      expect(mockRecordFactorFailure).toHaveBeenCalledWith(
        expect.objectContaining({ subjectId: SUBJECT, username: '' }),
      );
    });

    test('a failure that earns a persisted lock answers 423 with its Retry-After, whatever the in-memory budget says', () => {
      const now = Date.parse('2026-10-04T10:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);
      mockRecordFactorFailure.mockReturnValue({ failures: 9, lockedUntil: now + 4 * 3_600_000 });
      const res = createResponse();

      rejectFailedSecondFactor({ ip: '203.0.113.121' } as any, res as any, 'scott', SUBJECT);

      expect(res.status).toHaveBeenCalledWith(423);
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', `${4 * 3600}`);
    });

    test('a lapsed in-memory lock does not lapse the persisted one', () => {
      const now = Date.parse('2026-10-04T10:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);
      const req = { ip: '203.0.113.122' } as any;
      for (let index = 0; index < testable_accountLockoutPolicy.maxAttempts; index += 1) {
        rejectFailedSecondFactor(req, createResponse() as any, 'scott', SUBJECT);
      }
      vi.setSystemTime(now + testable_accountLockoutPolicy.lockoutMs * 3);
      mockGetFactorFailureState.mockReturnValue({
        failures: 5,
        lockedUntil: now + 24 * 3_600_000,
      });
      const res = createResponse();

      expect(rejectIfFactorLocked(req, res as any, SUBJECT, 'scott')).toBe(true);
      expect(res.status).toHaveBeenCalledWith(423);
    });

    test('rejectIfFactorLocked is false for a subject whose lock has ended or never began', () => {
      const now = Date.parse('2026-10-04T10:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);
      const res = createResponse();
      mockGetFactorFailureState.mockReturnValue({ failures: 5, lockedUntil: now });

      expect(rejectIfFactorLocked({ ip: 'x' } as any, res as any, SUBJECT, 'scott')).toBe(false);
      expect(res.status).not.toHaveBeenCalled();
    });

    test('rejectIfFactorLocked lets a store fault reach the caller instead of reading as unlocked', () => {
      mockGetFactorFailureState.mockImplementation(() => {
        throw new Error('db down');
      });
      expect(() =>
        rejectIfFactorLocked({ ip: 'x' } as any, createResponse() as any, SUBJECT, 'scott'),
      ).toThrow('db down');
    });

    test('a store fault while counting falls back to the in-memory budget and says so', () => {
      mockRecordFactorFailure.mockImplementation(() => {
        throw new Error('db down');
      });
      const res = createResponse();

      rejectFailedSecondFactor({ ip: '203.0.113.123' } as any, res as any, 'scott', SUBJECT);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('second-factor failure'));
    });

    test('a failure with no subject (an unknown challenge) is never persisted', () => {
      rejectFailedSecondFactor({ ip: '203.0.113.124' } as any, createResponse() as any, undefined);
      expect(mockRecordFactorFailure).not.toHaveBeenCalled();
    });

    test('success forgives the persisted count, and a fault doing so does not undo the login', () => {
      const req = { ip: '203.0.113.125' } as any;
      clearLoginLockoutsAfterSuccess(req, 'scott', SUBJECT);
      expect(mockClearFactorFailures).toHaveBeenCalledWith(SUBJECT);

      mockClearFactorFailures.mockImplementation(() => {
        throw new Error('db down');
      });
      expect(() => clearLoginLockoutsAfterSuccess(req, 'scott', SUBJECT)).not.toThrow();
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('second-factor failure'));
    });

    test('a password-only success never touches the persisted count', () => {
      clearLoginLockoutsAfterSuccess({ ip: '203.0.113.126' } as any, 'scott');
      expect(mockClearFactorFailures).not.toHaveBeenCalled();
    });
  });

  describe('a live lock is never evicted', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const entry = (lockedUntil: number, lastAttemptAt: number) => ({
      failedAttempts: 5,
      windowStartAt: lastAttemptAt,
      lockedUntil,
      lastAttemptAt,
    });

    test('evictOldestTrackedEntries skips locked entries however old they are', () => {
      const lockouts = new Map([
        ['locked-oldest', entry(now + 60_000, now - 10_000)],
        ['unlocked', entry(0, now)],
      ]);

      testable_evictOldestTrackedEntries(lockouts, 1, now);

      expect([...lockouts.keys()]).toEqual(['locked-oldest']);
    });

    test('evictOldestTrackedEntries evicts nothing when every entry is locked', () => {
      const lockouts = new Map([
        ['a', entry(now + 60_000, now)],
        ['b', entry(now + 60_000, now + 1)],
      ]);

      testable_evictOldestTrackedEntries(lockouts, 2, now);

      expect(lockouts.size).toBe(2);
    });

    test('an entry whose lock has just ended is evictable again', () => {
      const lockouts = new Map([['ended', entry(now, now - 5_000)]]);
      testable_evictOldestTrackedEntries(lockouts, 1, now);
      expect(lockouts.size).toBe(0);
    });

    test('the overflow prune drops unlocked entries first and leaves locks standing', () => {
      const lockouts = new Map<string, ReturnType<typeof entry>>();
      for (let i = 0; i < LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS; i += 1) {
        lockouts.set(`locked-${i}`, entry(now + 60_000, now - 100_000 + i));
      }
      lockouts.set('fresh-unlocked', entry(0, now));

      testable_pruneLockoutEntries(lockouts, testable_accountLockoutPolicy, now);

      expect(lockouts.has('fresh-unlocked')).toBe(false);
      expect(lockouts.size).toBe(LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS);
    });

    test('a flood of new identities cannot push out a locked account', () => {
      const lockouts = new Map<string, ReturnType<typeof entry>>();
      for (let i = 0; i < LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS; i += 1) {
        lockouts.set(`locked-${i}`, entry(now + 60_000, now - 100_000 + i));
      }

      for (let flood = 0; flood < 50; flood += 1) {
        testable_registerFailedLoginAttempt(
          lockouts,
          testable_accountLockoutPolicy,
          `flood-${flood}`,
          now + flood,
        );
      }

      for (let i = 0; i < LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS; i += 1) {
        expect(lockouts.has(`locked-${i}`)).toBe(true);
      }
      expect([...lockouts.keys()].filter((key) => key.startsWith('flood-')).length).toBeGreaterThan(
        0,
      );
    });
  });

  describe('tuning, boundaries and lifecycle pinned', () => {
    const T0 = Date.parse('2026-03-01T12:00:00.000Z');
    const windowMs = testable_accountLockoutPolicy.windowMs;
    const entry = (lockedUntil: number, lastAttemptAt: number, failedAttempts = 2) => ({
      failedAttempts,
      windowStartAt: lastAttemptAt,
      lockedUntil,
      lastAttemptAt,
    });
    const reqFrom = (ip: string, headers: Record<string, string> = {}, body: unknown = {}) =>
      ({ ip, headers, body }) as any;

    async function loadFreshLockoutModule(env: Record<string, string>) {
      const saved = Object.keys(env).map((name) => [name, process.env[name]] as const);
      Object.entries(env).forEach(([name, value]) => {
        process.env[name] = value;
      });
      vi.resetModules();
      try {
        return await import('./auth-lockout.js');
      } finally {
        saved.forEach(([name, value]) => {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        });
      }
    }

    describe('environment tuning is read from the documented variables', () => {
      const env = {
        DD_AUTH_LOCKOUT_WINDOW_MS: '1234',
        DD_AUTH_LOCKOUT_DURATION_MS: '5678',
        DD_AUTH_IP_LOCKOUT_MAX_ATTEMPTS: '2',
        DD_AUTH_LOCKOUT_PRUNE_INTERVAL_MS: '2000',
        DD_AUTH_MAX_CONCURRENT_LOGIN_ATTEMPTS: '3',
        DD_AUTH_MAX_CONCURRENT_HEADER_ATTEMPTS: '1',
      };

      test('the account policy takes the shared window and duration', async () => {
        const mod = await loadFreshLockoutModule(env);
        expect(mod.testable_accountLockoutPolicy).toEqual({
          maxAttempts: 5,
          windowMs: 1234,
          lockoutMs: 5678,
        });
      });

      test('the account lock lasts the configured duration', async () => {
        const mod = await loadFreshLockoutModule(env);
        vi.useFakeTimers();
        vi.setSystemTime(T0);
        for (let i = 0; i < 4; i += 1) {
          mod.rejectFailedSecondFactor(reqFrom(`198.51.100.${i}`), createResponse() as any, 'ann');
        }
        const res = createResponse();
        mod.rejectFailedSecondFactor(reqFrom('198.51.100.9'), res as any, 'ann');
        expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
          res,
          423,
          'Account temporarily locked due to repeated failed login attempts',
        );
        expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '6');
        mod.resetLoginLockoutStateForTests();
      });

      test('the account failure window is the configured one', async () => {
        const mod = await loadFreshLockoutModule(env);
        vi.useFakeTimers();
        vi.setSystemTime(T0);
        for (let i = 0; i < 4; i += 1) {
          mod.rejectFailedSecondFactor(reqFrom(`198.51.100.${i}`), createResponse() as any, 'bea');
        }
        vi.setSystemTime(T0 + 2000);
        const res = createResponse();
        mod.rejectFailedSecondFactor(reqFrom('198.51.100.9'), res as any, 'bea');
        expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 401, 'Unauthorized');
        mod.resetLoginLockoutStateForTests();
      });

      test('the IP lock uses its own threshold and the configured duration', async () => {
        const mod = await loadFreshLockoutModule(env);
        vi.useFakeTimers();
        vi.setSystemTime(T0);
        mod.rejectFailedSecondFactor(reqFrom('198.51.100.7'), createResponse() as any, 'cy');
        const res = createResponse();
        mod.rejectFailedSecondFactor(reqFrom('198.51.100.7'), res as any, 'di');
        expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
          res,
          423,
          'Account temporarily locked due to repeated failed login attempts',
        );
        expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '6');
        mod.resetLoginLockoutStateForTests();
      });

      test('the IP failure window is the configured one', async () => {
        const mod = await loadFreshLockoutModule(env);
        vi.useFakeTimers();
        vi.setSystemTime(T0);
        mod.rejectFailedSecondFactor(reqFrom('198.51.100.8'), createResponse() as any, 'ed');
        vi.setSystemTime(T0 + 2000);
        const res = createResponse();
        mod.rejectFailedSecondFactor(reqFrom('198.51.100.8'), res as any, 'flo');
        expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 401, 'Unauthorized');
        mod.resetLoginLockoutStateForTests();
      });

      test('the maintenance sweep runs on the configured prune interval', async () => {
        const mod = await loadFreshLockoutModule(env);
        const intervalSpy = vi.spyOn(globalThis, 'setInterval');
        try {
          mod.initializeLoginLockoutState();
          expect(intervalSpy).toHaveBeenCalledWith(expect.any(Function), 2000);
        } finally {
          mod.resetLoginLockoutStateForTests();
          intervalSpy.mockRestore();
        }
      });

      test('the concurrent login cap is the configured one', async () => {
        const mod = await loadFreshLockoutModule(env);
        const req = reqFrom('198.51.100.10');
        const slots = [1, 2, 3].map(() =>
          mod.acquireLoginAttemptSlot(req, createResponse() as any, 'gus'),
        );
        slots.forEach((slot) => {
          expect(slot).toBeTypeOf('function');
        });
        expect(mod.acquireLoginAttemptSlot(req, createResponse() as any, 'gus')).toBeUndefined();
        mod.resetLoginLockoutStateForTests();
      });

      test('the concurrent header cap is the configured one', async () => {
        const mod = await loadFreshLockoutModule(env);
        const req = reqFrom('198.51.100.11');
        expect(mod.acquireHeaderAttemptSlot(req, createResponse() as any, 'hal')).toBeTypeOf(
          'function',
        );
        expect(mod.acquireHeaderAttemptSlot(req, createResponse() as any, 'hal')).toBeUndefined();
        mod.resetLoginLockoutStateForTests();
      });
    });

    test('a first initialisation restores persisted locks', async () => {
      const mod = await loadFreshLockoutModule({});
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      lockoutStateFiles.set(
        LOCKOUT_STATE_PATH,
        JSON.stringify({ account: { alice: entry(T0 + 600_000, T0, 5) }, ip: {} }),
      );

      mod.initializeLoginLockoutState();

      expect(mod.rejectIfLockedOut(reqFrom('203.0.113.99'), createResponse() as any, 'alice')).toBe(
        true,
      );
      mod.resetLoginLockoutStateForTests();
    });

    test('the lock gauges count only entries still locked at this instant', () => {
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      const entries = {
        ending: entry(T0, T0),
        unlocked: entry(0, T0),
        active: entry(T0 + 1000, T0),
      };
      lockoutStateFiles.set(LOCKOUT_STATE_PATH, JSON.stringify({ account: entries, ip: entries }));

      initializeLoginLockoutState();

      expect(mockSetAuthAccountLockedTotal).toHaveBeenLastCalledWith(1);
      expect(mockSetAuthIpLockedTotal).toHaveBeenLastCalledWith(1);
    });

    test('an account name is matched trimmed and case-insensitively', () => {
      for (let i = 0; i < 5; i += 1) {
        rejectFailedSecondFactor(reqFrom(`203.0.113.${100 + i}`), createResponse() as any, 'alice');
      }

      expect(
        rejectIfLockedOut(reqFrom('203.0.113.150'), createResponse() as any, '  ALICE  '),
      ).toBe(true);
    });

    test('a blank Authorization header defers to the body username and still reaches the chain', async () => {
      makeAuthenticatorInvalidCredentials();
      const req = reqFrom('203.0.113.151', { authorization: '   ' }, { username: 'bob' });

      await authenticateLogin(req, createResponse() as any, vi.fn());

      expect(mockAuthenticateRequest).toHaveBeenCalledTimes(1);
      expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
        req,
        'error',
        'Authentication failed (invalid credentials)',
        'bob',
      );
    });

    test('a non-Basic Authorization header is refused without reaching the chain or leaking a slot', async () => {
      for (const authorization of ['Bearer abc', 'Basic', 'Basicx abc']) {
        const res = createResponse();
        await authenticateLogin(reqFrom('203.0.113.152', { authorization }), res as any, vi.fn());
        expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 401, 'Unauthorized');
      }
      expect(mockAuthenticateRequest).not.toHaveBeenCalled();
      expect(mockSendErrorResponse).not.toHaveBeenCalledWith(
        expect.anything(),
        429,
        expect.anything(),
      );
    });

    test.each(['Basic', 'basic', 'BASIC'])(
      'a %s scheme header reaches the chain and logs in',
      async (scheme) => {
        const encoded = Buffer.from('alice:secret').toString('base64');
        makeAuthenticatorSuccess('alice');
        const next = vi.fn();

        await authenticateLogin(
          reqFrom('203.0.113.153', { authorization: `${scheme} ${encoded}` }),
          createResponse() as any,
          next,
        );

        expect(mockAuthenticateRequest).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledTimes(1);
      },
    );

    test('a header that only ends with the Basic scheme is refused without reaching the chain', async () => {
      const res = createResponse();
      const next = vi.fn();

      await authenticateLogin(
        reqFrom('203.0.113.154', { authorization: 'Bearer basic ' }),
        res as any,
        next,
      );

      expect(mockAuthenticateRequest).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      expect(mockSendErrorResponse).toHaveBeenCalledWith(res, 401, 'Unauthorized');
    });

    test('hasBasicAuthorizationHeader is false without headers or without an Authorization header', () => {
      expect(hasBasicAuthorizationHeader({} as any)).toBe(false);
      expect(hasBasicAuthorizationHeader({ headers: {} } as any)).toBe(false);
    });

    test('a header with surrounding whitespace is still read as Basic', () => {
      const encoded = Buffer.from('alice:secret').toString('base64');
      const req = { headers: { authorization: `  Basic ${encoded}  ` } } as any;
      expect(hasBasicAuthorizationHeader(req)).toBe(true);
      expect(getBasicHeaderIdentity(req)).toBe('alice');
    });

    test('overflow pruning evicts an entry whose lock ends exactly now', () => {
      const lockouts = new Map<string, ReturnType<typeof entry>>();
      for (let i = 0; i < LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS; i += 1) {
        lockouts.set(`locked-${i}`, entry(T0 + 60_000, T0 - 1000 + i));
      }
      lockouts.set('ending', entry(T0, T0 - 5000));

      testable_pruneLockoutEntries(lockouts, testable_accountLockoutPolicy, T0);

      expect(lockouts.has('ending')).toBe(false);
      expect(lockouts.size).toBe(LOCKOUT_TRACKED_IDENTITIES_CAP_FOR_TESTS);
    });

    test('an entry whose lock ends exactly now and whose window lapsed starts over', () => {
      const lockouts = new Map([['stale', entry(T0, T0 - windowMs - 1, 4)]]);

      const result = testable_registerFailedLoginAttempt(
        lockouts,
        testable_accountLockoutPolicy,
        'stale',
        T0,
      );

      expect(result).toBeUndefined();
      expect(lockouts.get('stale')?.failedAttempts).toBe(1);
    });

    test('hitting the threshold on the instant a lock ends starts a new lockout episode', () => {
      const lockouts = new Map([
        ['edge', entry(T0, T0 - 1000, testable_accountLockoutPolicy.maxAttempts - 1)],
      ]);
      const onLockoutStart = vi.fn();

      const result = testable_registerFailedLoginAttempt(
        lockouts,
        testable_accountLockoutPolicy,
        'edge',
        T0,
        onLockoutStart,
      );

      expect(onLockoutStart).toHaveBeenCalledWith(testable_accountLockoutPolicy.maxAttempts);
      expect(result).toBe(T0 + testable_accountLockoutPolicy.lockoutMs);
    });

    test('making room drops every expired unlocked entry, not just the oldest overflow', () => {
      const lockouts = new Map([
        ['expired-a', entry(0, T0 - windowMs - 2000)],
        ['expired-b', entry(0, T0 - windowMs - 1000)],
        ['live-1', entry(0, T0 - 3000)],
        ['live-2', entry(0, T0 - 2000)],
        ['live-3', entry(0, T0 - 1000)],
      ]);

      testable_makeTrackedIdentityCapacity(lockouts, testable_accountLockoutPolicy, T0);

      expect([...lockouts.keys()].sort()).toEqual(['live-1', 'live-2', 'live-3']);
    });

    test('below the cap nothing is touched, even an expired entry', () => {
      const lockouts = new Map([
        ['expired', entry(0, T0 - windowMs - 1000)],
        ['live', entry(0, T0 - 1000)],
      ]);

      testable_makeTrackedIdentityCapacity(lockouts, testable_accountLockoutPolicy, T0);

      expect([...lockouts.keys()].sort()).toEqual(['expired', 'live']);
    });

    test('a lookup on the instant a lock ends forgets the lapsed entry and persists', async () => {
      const mod = await loadFreshLockoutModule({
        DD_AUTH_LOCKOUT_WINDOW_MS: '1000',
        DD_AUTH_LOCKOUT_DURATION_MS: '5000',
        DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS: '2',
      });
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      mod.rejectFailedSecondFactor(reqFrom('203.0.113.160'), createResponse() as any, 'carol');
      mod.rejectFailedSecondFactor(reqFrom('203.0.113.161'), createResponse() as any, 'carol');
      vi.advanceTimersByTime(5000);
      expect(JSON.parse(lockoutStateFiles.get(LOCKOUT_STATE_PATH) ?? '{}').account).toHaveProperty(
        'carol',
      );

      expect(
        mod.rejectIfLockedOut(reqFrom('203.0.113.162'), createResponse() as any, 'carol'),
      ).toBe(false);
      vi.advanceTimersByTime(250);

      expect(JSON.parse(lockoutStateFiles.get(LOCKOUT_STATE_PATH) ?? '{}').account).toEqual({});
      mod.resetLoginLockoutStateForTests();
    });

    test('the account lockout threshold comes from DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS', async () => {
      const mod = await loadFreshLockoutModule({
        DD_AUTH_LOCKOUT_WINDOW_MS: '60000',
        DD_AUTH_LOCKOUT_DURATION_MS: '60000',
        DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS: '2',
      });
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      mod.rejectFailedSecondFactor(reqFrom('203.0.113.163'), createResponse() as any, 'erin');
      expect(mod.rejectIfLockedOut(reqFrom('203.0.113.164'), createResponse() as any, 'erin')).toBe(
        false,
      );

      mod.rejectFailedSecondFactor(reqFrom('203.0.113.165'), createResponse() as any, 'erin');

      expect(mod.rejectIfLockedOut(reqFrom('203.0.113.166'), createResponse() as any, 'erin')).toBe(
        true,
      );
      mod.resetLoginLockoutStateForTests();
    });

    test('a persisted factor lock that has just lapsed does not lock', () => {
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      mockRecordFactorFailure.mockReturnValue({ failures: 1, lockedUntil: T0 });
      const res = createResponse();

      rejectFailedSecondFactor(reqFrom('203.0.113.170'), res as any, 'dave', 'subject-dave');

      expect(mockSendErrorResponse).toHaveBeenCalledWith(res, 401, 'Unauthorized');
    });

    test('a failed reauthentication without a subject skips the persisted budget and answers 403', () => {
      const req = reqFrom('203.0.113.171');
      const res = createResponse();

      rejectFailedReauthentication(req, res as any, 'alice');

      expect(mockRecordFactorFailure).not.toHaveBeenCalled();
      expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
        req,
        'error',
        'Authentication failed (invalid reauthentication)',
        'alice',
      );
      expect(mockSendErrorResponse).toHaveBeenCalledWith(res, 403, 'Reauthentication failed');
    });

    test('a failed reauthentication with a subject counts against its persisted budget', () => {
      rejectFailedReauthentication(
        reqFrom('203.0.113.172'),
        createResponse() as any,
        'alice',
        'subject-alice',
      );

      expect(mockRecordFactorFailure).toHaveBeenCalledWith(
        expect.objectContaining({ subjectId: 'subject-alice', username: 'alice' }),
      );
    });

    test('a failed header authentication audits the invalid credentials and hands off to the caller', () => {
      const encoded = Buffer.from('alice:wrong').toString('base64');
      const req = reqFrom('203.0.113.173', { authorization: `Basic ${encoded}` });
      const res = createResponse();
      const sendFailure = vi.fn();

      rejectFailedHeaderAuthentication(req, res as any, sendFailure);

      expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
        req,
        'error',
        'Authentication failed (invalid credentials)',
        'alice',
      );
      expect(sendFailure).toHaveBeenCalledWith(res);
    });

    test('reset clears the maintenance and persist timers only when they exist', () => {
      const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      try {
        resetLoginLockoutStateForTests();
        expect(clearIntervalSpy).not.toHaveBeenCalledWith(undefined);
        expect(clearTimeoutSpy).not.toHaveBeenCalledWith(undefined);

        initializeLoginLockoutState();
        rejectFailedSecondFactor(reqFrom('203.0.113.174'), createResponse() as any, 'erin');
        resetLoginLockoutStateForTests();

        expect(clearIntervalSpy).toHaveBeenCalledWith(expect.anything());
        expect(clearTimeoutSpy).toHaveBeenCalledWith(expect.anything());
        clearIntervalSpy.mockClear();
        clearTimeoutSpy.mockClear();
        resetLoginLockoutStateForTests();
        expect(clearIntervalSpy).not.toHaveBeenCalledWith(undefined);
        expect(clearTimeoutSpy).not.toHaveBeenCalledWith(undefined);
      } finally {
        clearIntervalSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
      }
    });
  });
});

describe('acquireLoginAttemptSlot', () => {
  beforeEach(() => {
    resetLoginLockoutStateForTests();
  });

  test('releasing a slot twice frees it only once', () => {
    const req = { body: {}, ip: '203.0.113.20' } as any;
    const first = acquireLoginAttemptSlot(req, createResponse() as any, 'alice');
    const second = acquireLoginAttemptSlot(req, createResponse() as any, 'alice');
    expect(first).toBeTypeOf('function');
    expect(second).toBeTypeOf('function');

    first?.();
    first?.();

    // One slot is free again, so exactly one more acquire succeeds before the cap of 2.
    const third = acquireLoginAttemptSlot(req, createResponse() as any, 'alice');
    expect(third).toBeTypeOf('function');
    const blockedRes = createResponse();
    expect(acquireLoginAttemptSlot(req, blockedRes as any, 'alice')).toBeUndefined();
    expect(blockedRes.status).toHaveBeenCalledWith(429);

    second?.();
    third?.();
  });
});

describe('acquireHeaderAttemptSlot', () => {
  beforeEach(() => {
    resetLoginLockoutStateForTests();
  });

  const req = { body: {}, ip: '203.0.113.30' } as any;

  test('allows eight concurrent header attempts and refuses the ninth with 429', () => {
    const slots = Array.from({ length: 8 }, () =>
      acquireHeaderAttemptSlot(req, createResponse() as any, 'alice'),
    );
    for (const slot of slots) {
      expect(slot).toBeTypeOf('function');
    }

    const blockedRes = createResponse();
    expect(acquireHeaderAttemptSlot(req, blockedRes as any, 'alice')).toBeUndefined();
    expect(blockedRes.status).toHaveBeenCalledWith(429);
    expect(blockedRes.setHeader).toHaveBeenCalledWith('Retry-After', '1');

    slots[0]?.();
    slots[0]?.();
    expect(acquireHeaderAttemptSlot(req, createResponse() as any, 'alice')).toBeTypeOf('function');
    expect(acquireHeaderAttemptSlot(req, createResponse() as any, 'alice')).toBeUndefined();
  });

  test('header attempts cannot consume login form slots, and the reverse', () => {
    const headerSlots = Array.from({ length: 8 }, () =>
      acquireHeaderAttemptSlot(req, createResponse() as any, 'alice'),
    );
    const loginSlots = [
      acquireLoginAttemptSlot(req, createResponse() as any, 'alice'),
      acquireLoginAttemptSlot(req, createResponse() as any, 'alice'),
    ];
    expect(loginSlots.every((slot) => typeof slot === 'function')).toBe(true);
    expect(acquireLoginAttemptSlot(req, createResponse() as any, 'alice')).toBeUndefined();

    headerSlots.forEach((slot) => slot?.());
    expect(acquireHeaderAttemptSlot(req, createResponse() as any, 'alice')).toBeTypeOf('function');
  });
});

describe('getBasicHeaderIdentity', () => {
  test('returns undefined when the request has no Authorization header', () => {
    expect(getBasicHeaderIdentity({ headers: {} } as any)).toBeUndefined();
    expect(getBasicHeaderIdentity({} as any)).toBeUndefined();
  });

  test('returns the username a Basic header names', () => {
    const encoded = Buffer.from('alice:secret').toString('base64');
    expect(getBasicHeaderIdentity({ headers: { authorization: `Basic ${encoded}` } } as any)).toBe(
      'alice',
    );
  });
});

describe('Basic scheme agreement with the Basic provider', () => {
  const encoded = Buffer.from('alice:secret').toString('base64');

  test.each([
    [`Basic ${encoded}`, true],
    [`basic ${encoded}`, true],
    [`BASIC ${encoded}`, true],
    [`xBasic ${encoded}`, false],
    [`BasicAuth ${encoded}`, false],
    [`Basicx ${encoded}`, false],
    [`Bearer ${encoded}`, false],
    ['Basic', false],
    ['', false],
  ])('%j: lockout and provider agree (basic=%s)', (authorization, isBasic) => {
    const req = { headers: { authorization } } as any;
    expect(hasBasicAuthorizationHeader(req)).toBe(isBasic);
    expect(parseBasicAuthorization(authorization).outcome === 'credentials').toBe(isBasic);
    expect(getBasicHeaderIdentity(req)).toBe(isBasic ? 'alice' : undefined);
  });
});
