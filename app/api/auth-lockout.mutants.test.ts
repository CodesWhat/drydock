const {
  mockFs,
  mockAuthenticateRequest,
  mockRecordAuthLogin,
  mockSetAuthAccountLockedTotal,
  mockSetAuthIpLockedTotal,
  mockRecordLoginAuditEvent,
  mockSendErrorResponse,
  mockGetFactorBySubject,
  mockGetFactorFailureState,
  mockRecordFactorFailure,
  mockClearFactorFailures,
} = vi.hoisted(() => ({
  mockGetFactorBySubject: vi.fn(),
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
  mockSetAuthAccountLockedTotal: vi.fn(),
  mockSetAuthIpLockedTotal: vi.fn(),
  mockRecordLoginAuditEvent: vi.fn(),
  mockSendErrorResponse: vi.fn((res: any, status: number, error: string) => {
    res.status(status);
    res.json({ error });
  }),
}));

const STATE_PATH = '/test/store/db.json.auth-lockouts.json';
const POLICY_ENV_NAMES = [
  'DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS',
  'DD_AUTH_IP_LOCKOUT_MAX_ATTEMPTS',
  'DD_AUTH_LOCKOUT_WINDOW_MS',
  'DD_AUTH_LOCKOUT_DURATION_MS',
  'DD_AUTH_LOCKOUT_PRUNE_INTERVAL_MS',
  'DD_AUTH_LOCKOUT_MAX_TRACKED_IDENTITIES',
  'DD_AUTH_MAX_CONCURRENT_LOGIN_ATTEMPTS',
  'DD_AUTH_MAX_CONCURRENT_HEADER_ATTEMPTS',
] as const;

vi.mock('node:fs', () => ({ default: mockFs }));
vi.mock('../store/index.js', () => ({
  getConfiguration: vi.fn(() => ({ path: '/test/store', file: 'db.json' })),
}));
vi.mock('../log/index.js', () => ({ default: { warn: vi.fn(), debug: vi.fn() } }));
vi.mock('../event/index.js', () => ({ emitAuthAbuse: vi.fn(() => Promise.resolve()) }));
vi.mock('../store/totp.js', () => ({
  getFactorBySubject: mockGetFactorBySubject,
  getFactorFailureState: mockGetFactorFailureState,
  recordFactorFailure: mockRecordFactorFailure,
  clearFactorFailures: mockClearFactorFailures,
}));
vi.mock('./totp-challenge.js', () => ({ issueLoginChallenge: vi.fn() }));
vi.mock('../prometheus/auth.js', () => ({
  recordAuthLogin: mockRecordAuthLogin,
  recordAuthAccountLockout: vi.fn(),
  recordAuthIpLockout: vi.fn(),
  setAuthAccountLockedTotal: mockSetAuthAccountLockedTotal,
  setAuthIpLockedTotal: mockSetAuthIpLockedTotal,
}));
vi.mock('./auth-audit.js', () => ({ recordLoginAuditEvent: mockRecordLoginAuditEvent }));
vi.mock('./authenticator-chain.js', () => ({
  authenticateLoginRequest: mockAuthenticateRequest,
  isAuthenticationRejection: (outcome: unknown) =>
    outcome !== undefined && (outcome as { rejected?: boolean }).rejected === true,
}));
vi.mock('./error-response.js', () => ({ sendErrorResponse: mockSendErrorResponse }));

type LockoutModule = typeof import('./auth-lockout.js');

const savedEnv = new Map<string, string | undefined>();

/** Import a fresh copy of the module so its env-derived policy and initial state are real. */
async function loadLockout(env: Partial<Record<(typeof POLICY_ENV_NAMES)[number], string>> = {}) {
  for (const name of POLICY_ENV_NAMES) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  Object.assign(process.env, env);
  vi.resetModules();
  try {
    return (await import('./auth-lockout.js')) as LockoutModule;
  } finally {
    for (const name of POLICY_ENV_NAMES) {
      const previous = savedEnv.get(name);
      if (previous === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous;
      }
    }
  }
}

function createResponse() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
  };
}

function lastPersistedState() {
  const calls = mockFs.writeFileSync.mock.calls.filter(([target]) => target === STATE_PATH);
  expect(calls.length).toBeGreaterThan(0);
  return JSON.parse(calls[calls.length - 1][1] as string) as {
    account: Record<string, unknown>;
    ip: Record<string, unknown>;
  };
}

const T0 = Date.parse('2026-03-01T00:00:00.000Z');

describe('auth-lockout mutation guards', () => {
  let lockout: LockoutModule;
  let stateFile: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    stateFile = undefined;
    mockFs.existsSync.mockImplementation((target: unknown) => target === STATE_PATH && !!stateFile);
    mockFs.readFileSync.mockImplementation(() => stateFile);
    mockFs.writeFileSync.mockImplementation(() => undefined);
    mockFs.mkdirSync.mockImplementation(() => undefined);
    mockGetFactorFailureState.mockReturnValue({ failures: 0, lockedUntil: 0 });
    mockRecordFactorFailure.mockReturnValue({ failures: 1, lockedUntil: 0 });
    mockGetFactorBySubject.mockReturnValue(undefined);
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    lockout?.resetLoginLockoutStateForTests();
    vi.useRealTimers();
  });

  describe('environment wiring', () => {
    test('the account threshold and lock duration come from their env names', async () => {
      lockout = await loadLockout({
        DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS: '2',
        DD_AUTH_LOCKOUT_DURATION_MS: '5000',
      });
      const first = createResponse();
      lockout.rejectFailedSecondFactor({ ip: '198.51.100.1' } as any, first as any, 'envuser');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(first, 401, 'Unauthorized');

      const second = createResponse();
      lockout.rejectFailedSecondFactor({ ip: '198.51.100.2' } as any, second as any, 'envuser');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        second,
        423,
        'Account temporarily locked due to repeated failed login attempts',
      );
      expect(second.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    });

    test('the IP threshold and lock duration come from their env names', async () => {
      lockout = await loadLockout({
        DD_AUTH_IP_LOCKOUT_MAX_ATTEMPTS: '3',
        DD_AUTH_LOCKOUT_DURATION_MS: '5000',
      });
      const req = { ip: '198.51.100.9' } as any;
      for (const user of ['ip-a', 'ip-b']) {
        const res = createResponse();
        lockout.rejectFailedSecondFactor(req, res as any, user);
        expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 401, 'Unauthorized');
      }
      const locked = createResponse();
      lockout.rejectFailedSecondFactor(req, locked as any, 'ip-c');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        locked,
        423,
        'Account temporarily locked due to repeated failed login attempts',
      );
      expect(locked.setHeader).toHaveBeenCalledWith('Retry-After', '5');
      // The IP lock holds for a caller who has never failed as this username.
      const probe = createResponse();
      expect(lockout.rejectIfLockedOut(req, probe as any, 'fresh-name')).toBe(true);
    });

    test('the account failure window comes from its env name', async () => {
      lockout = await loadLockout({
        DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS: '2',
        DD_AUTH_LOCKOUT_WINDOW_MS: '1000',
      });
      lockout.rejectFailedSecondFactor({ ip: '198.51.100.1' } as any, createResponse() as any, 'w');
      vi.setSystemTime(T0 + 1001);
      const res = createResponse();
      lockout.rejectFailedSecondFactor({ ip: '198.51.100.2' } as any, res as any, 'w');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 401, 'Unauthorized');
    });

    test('the IP failure window comes from its env name', async () => {
      lockout = await loadLockout({
        DD_AUTH_IP_LOCKOUT_MAX_ATTEMPTS: '3',
        DD_AUTH_LOCKOUT_WINDOW_MS: '1000',
      });
      const req = { ip: '198.51.100.9' } as any;
      lockout.rejectFailedSecondFactor(req, createResponse() as any, 'win-a');
      vi.setSystemTime(T0 + 600);
      lockout.rejectFailedSecondFactor(req, createResponse() as any, 'win-b');
      vi.setSystemTime(T0 + 1700);
      const res = createResponse();
      lockout.rejectFailedSecondFactor(req, res as any, 'win-c');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 401, 'Unauthorized');
    });

    test('the maintenance prune interval comes from its env name', async () => {
      lockout = await loadLockout({
        DD_AUTH_LOCKOUT_WINDOW_MS: '1000',
        DD_AUTH_LOCKOUT_PRUNE_INTERVAL_MS: '100',
      });
      lockout.initializeLoginLockoutState();
      lockout.rejectFailedSecondFactor({ ip: '198.51.100.1' } as any, createResponse() as any, 'p');
      // The failure's own debounced write lands with the entry in it.
      vi.advanceTimersByTime(300);
      expect(Object.keys(lastPersistedState().account)).toEqual(['p']);

      // 1500ms on, the entry is outside the window and the 100ms sweep drops it.
      vi.advanceTimersByTime(1500);
      vi.advanceTimersByTime(300);
      expect(lastPersistedState()).toEqual({ account: {}, ip: {} });
    });

    test('the concurrent login cap comes from its env name', async () => {
      lockout = await loadLockout({ DD_AUTH_MAX_CONCURRENT_LOGIN_ATTEMPTS: '1' });
      const req = { ip: '198.51.100.1' } as any;
      expect(lockout.acquireLoginAttemptSlot(req, createResponse() as any, 'a')).toBeInstanceOf(
        Function,
      );
      const refused = createResponse();
      expect(lockout.acquireLoginAttemptSlot(req, refused as any, 'a')).toBeUndefined();
      expect(refused.setHeader).toHaveBeenCalledWith('Retry-After', '1');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        refused,
        429,
        'Too many concurrent login attempts',
      );
      // The header pool is separate and keeps its own larger default.
      for (let index = 0; index < 8; index += 1) {
        expect(lockout.acquireHeaderAttemptSlot(req, createResponse() as any, 'a')).toBeDefined();
      }
    });

    test('the concurrent header cap comes from its env name', async () => {
      lockout = await loadLockout({ DD_AUTH_MAX_CONCURRENT_HEADER_ATTEMPTS: '1' });
      const req = { ip: '198.51.100.1' } as any;
      expect(lockout.acquireHeaderAttemptSlot(req, createResponse() as any, 'a')).toBeDefined();
      expect(lockout.acquireHeaderAttemptSlot(req, createResponse() as any, 'a')).toBeUndefined();
      // The login pool keeps its own default of two.
      expect(lockout.acquireLoginAttemptSlot(req, createResponse() as any, 'a')).toBeDefined();
      expect(lockout.acquireLoginAttemptSlot(req, createResponse() as any, 'a')).toBeDefined();
      expect(lockout.acquireLoginAttemptSlot(req, createResponse() as any, 'a')).toBeUndefined();
    });
  });

  describe('first start and lock gauges', () => {
    test('the first init loads the persisted state and counts only entries still locked', async () => {
      lockout = await loadLockout();
      const entry = (lockedUntil: number) => ({
        failedAttempts: 5,
        windowStartAt: T0 - 1000,
        lockedUntil,
        lastAttemptAt: T0,
      });
      stateFile = JSON.stringify({
        account: {
          locked: entry(T0 + 1),
          'lock-ends-now': entry(T0),
          'never-locked': entry(0),
        },
        ip: { '203.0.113.5': entry(T0 + 5000), '203.0.113.6': entry(T0) },
      });

      lockout.initializeLoginLockoutState();

      expect(mockSetAuthAccountLockedTotal).toHaveBeenLastCalledWith(1);
      expect(mockSetAuthIpLockedTotal).toHaveBeenLastCalledWith(1);
      expect(
        lockout.rejectIfLockedOut({ ip: '198.51.100.1' } as any, createResponse() as any, 'locked'),
      ).toBe(true);
      expect(
        lockout.rejectIfLockedOut(
          { ip: '198.51.100.1' } as any,
          createResponse() as any,
          'lock-ends-now',
        ),
      ).toBe(false);
    });

    test('a second init does not reload the state file', async () => {
      lockout = await loadLockout();
      lockout.initializeLoginLockoutState();
      mockFs.readFileSync.mockClear();
      lockout.initializeLoginLockoutState();
      expect(mockFs.readFileSync).not.toHaveBeenCalled();
    });

    test('reset cancels the maintenance interval', async () => {
      lockout = await loadLockout();
      lockout.initializeLoginLockoutState();
      expect(vi.getTimerCount()).toBe(1);
      lockout.resetLoginLockoutStateForTests();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('loading a damaged persisted state', () => {
    const lockedEntry = () => ({
      failedAttempts: 5,
      windowStartAt: T0 - 1000,
      lockedUntil: T0 + 60_000,
      lastAttemptAt: T0,
    });
    const isLocked = (identity: string, ip: string) =>
      lockout.rejectIfLockedOut({ ip } as any, createResponse() as any, identity);

    test('a null entry is skipped and the locks stored after it still apply', async () => {
      lockout = await loadLockout();
      const { default: log } = await import('../log/index.js');
      stateFile = JSON.stringify({
        account: { broken: null, 'still-locked': lockedEntry() },
        ip: { '203.0.113.9': lockedEntry() },
      });

      lockout.initializeLoginLockoutState();

      expect(isLocked('still-locked', '198.51.100.1')).toBe(true);
      expect(isLocked('someone-else', '203.0.113.9')).toBe(true);
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('a missing or null account section does not stop the ip locks from loading', async () => {
      lockout = await loadLockout();
      const { default: log } = await import('../log/index.js');
      stateFile = JSON.stringify({ account: null, ip: { '203.0.113.9': lockedEntry() } });

      lockout.initializeLoginLockoutState();

      expect(isLocked('someone-else', '203.0.113.9')).toBe(true);
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('a missing ip section does not stop the account locks from loading', async () => {
      lockout = await loadLockout();
      const { default: log } = await import('../log/index.js');
      stateFile = JSON.stringify({ account: { 'still-locked': lockedEntry() } });

      lockout.initializeLoginLockoutState();

      expect(isLocked('still-locked', '198.51.100.1')).toBe(true);
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('a state file holding a bare null is ignored without a load warning', async () => {
      lockout = await loadLockout();
      const { default: log } = await import('../log/index.js');
      stateFile = 'null';

      lockout.initializeLoginLockoutState();

      expect(log.warn).not.toHaveBeenCalled();
      expect(isLocked('anyone', '198.51.100.1')).toBe(false);
    });
  });

  describe('lockout thresholds and expiry (defaults)', () => {
    test('the fifth failure locks the account for 15 minutes and the lock lifts exactly then', async () => {
      lockout = await loadLockout();
      const ips = ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4', '198.51.100.5'];
      for (const ip of ips.slice(0, 4)) {
        const res = createResponse();
        lockout.rejectFailedSecondFactor({ ip } as any, res as any, 'Boundary');
        expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 401, 'Unauthorized');
      }
      const locked = createResponse();
      lockout.rejectFailedSecondFactor({ ip: ips[4] } as any, locked as any, 'Boundary');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        locked,
        423,
        'Account temporarily locked due to repeated failed login attempts',
      );
      expect(locked.setHeader).toHaveBeenCalledWith('Retry-After', '900');

      const probeIp = { ip: '198.51.100.99' } as any;
      vi.setSystemTime(T0 + 15 * 60 * 1000 - 1);
      expect(lockout.rejectIfLockedOut(probeIp, createResponse() as any, 'boundary')).toBe(true);
      vi.setSystemTime(T0 + 15 * 60 * 1000);
      expect(lockout.rejectIfLockedOut(probeIp, createResponse() as any, 'boundary')).toBe(false);
    });

    test('an IP is locked by the 25th failure across different accounts, not the 24th', async () => {
      lockout = await loadLockout();
      const req = { ip: '203.0.113.50' } as any;
      for (let index = 0; index < 24; index += 1) {
        const res = createResponse();
        lockout.rejectFailedSecondFactor(req, res as any, `spray-${index}`);
        expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 401, 'Unauthorized');
      }
      const locked = createResponse();
      lockout.rejectFailedSecondFactor(req, locked as any, 'spray-24');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        locked,
        423,
        'Account temporarily locked due to repeated failed login attempts',
      );
      expect(locked.setHeader).toHaveBeenCalledWith('Retry-After', '900');
    });

    test('failures spread across variants of one identity share a single budget', async () => {
      lockout = await loadLockout();
      const variants = [' ALICE ', 'alice', ' Alice', 'ALICE', 'aLiCe '];
      let last = createResponse();
      variants.forEach((identity, index) => {
        last = createResponse();
        lockout.rejectFailedSecondFactor(
          { ip: `198.51.100.${index + 1}` } as any,
          last as any,
          identity,
        );
      });
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        last,
        423,
        'Account temporarily locked due to repeated failed login attempts',
      );
    });

    test('failures from variants of one IP address share a single budget', async () => {
      lockout = await loadLockout({ DD_AUTH_IP_LOCKOUT_MAX_ATTEMPTS: '3' });
      const variants = [' 203.0.113.9 ', '203.0.113.9', ' 203.0.113.9'];
      let last = createResponse();
      variants.forEach((ip, index) => {
        last = createResponse();
        lockout.rejectFailedSecondFactor({ ip } as any, last as any, `variant-${index}`);
      });
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        last,
        423,
        'Account temporarily locked due to repeated failed login attempts',
      );
    });

    test('a request with no IP is still counted against its account', async () => {
      lockout = await loadLockout({ DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS: '2' });
      lockout.rejectFailedSecondFactor({} as any, createResponse() as any, 'noip');
      const res = createResponse();
      lockout.rejectFailedSecondFactor({} as any, res as any, 'noip');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        res,
        423,
        'Account temporarily locked due to repeated failed login attempts',
      );
    });

    test('a lockout can begin at the epoch and an empty table never reads as locked', async () => {
      lockout = await loadLockout();
      vi.setSystemTime(0);
      expect(
        lockout.rejectIfLockedOut({ ip: '198.51.100.1' } as any, createResponse() as any, 'epoch'),
      ).toBe(false);
      const res = createResponse();
      lockout.rejectFailedSecondFactor({ ip: '198.51.100.1' } as any, res as any, 'epoch');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 401, 'Unauthorized');
      expect(res.setHeader).not.toHaveBeenCalled();
    });

    test('a stale entry is dropped and persisted when the lock check reads it past the window', async () => {
      lockout = await loadLockout({
        DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS: '2',
        DD_AUTH_LOCKOUT_WINDOW_MS: '500',
        DD_AUTH_LOCKOUT_DURATION_MS: '1000',
      });
      lockout.rejectFailedSecondFactor(
        { ip: '198.51.100.1' } as any,
        createResponse() as any,
        'stale',
      );
      lockout.rejectFailedSecondFactor(
        { ip: '198.51.100.2' } as any,
        createResponse() as any,
        'stale',
      );
      vi.advanceTimersByTime(300);
      expect(Object.keys(lastPersistedState().account)).toEqual(['stale']);
      mockSetAuthAccountLockedTotal.mockClear();

      // The lock ends at T0+1000 and the last failure is 1000ms old, past the 500ms window.
      vi.setSystemTime(T0 + 1000);
      expect(
        lockout.rejectIfLockedOut({ ip: '198.51.100.3' } as any, createResponse() as any, 'stale'),
      ).toBe(false);
      expect(mockSetAuthAccountLockedTotal).toHaveBeenCalledWith(0);
      vi.advanceTimersByTime(300);
      expect(lastPersistedState().account).toEqual({});
    });

    test('a lapsed lock whose last failure is still inside the window is kept', async () => {
      lockout = await loadLockout({
        DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS: '2',
        DD_AUTH_LOCKOUT_WINDOW_MS: '5000',
        DD_AUTH_LOCKOUT_DURATION_MS: '1000',
      });
      lockout.rejectFailedSecondFactor(
        { ip: '198.51.100.1' } as any,
        createResponse() as any,
        'kept',
      );
      lockout.rejectFailedSecondFactor(
        { ip: '198.51.100.2' } as any,
        createResponse() as any,
        'kept',
      );
      vi.advanceTimersByTime(300);
      mockFs.writeFileSync.mockClear();

      vi.setSystemTime(T0 + 1500);
      expect(
        lockout.rejectIfLockedOut({ ip: '198.51.100.3' } as any, createResponse() as any, 'kept'),
      ).toBe(false);
      vi.advanceTimersByTime(300);
      expect(mockFs.writeFileSync).not.toHaveBeenCalled();
      // The pressure persists: the next failure inside the window locks again at once.
      const res = createResponse();
      lockout.rejectFailedSecondFactor({ ip: '198.51.100.4' } as any, res as any, 'kept');
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        res,
        423,
        'Account temporarily locked due to repeated failed login attempts',
      );
    });
  });

  describe('table maintenance', () => {
    const entry = (lastAttemptAt: number, lockedUntil = 0) => ({
      failedAttempts: 1,
      windowStartAt: lastAttemptAt,
      lockedUntil,
      lastAttemptAt,
    });

    test('an entry whose lock ends exactly now is evictable and evicted oldest first', async () => {
      lockout = await loadLockout({ DD_AUTH_LOCKOUT_MAX_TRACKED_IDENTITIES: '2' });
      const lockouts = new Map([
        ['ends-now', entry(T0 - 10, T0)],
        ['idle', entry(T0 - 5)],
        ['still-locked', entry(T0 - 1, T0 + 1000)],
      ]);
      lockout.testable_pruneLockoutEntries(lockouts, lockout.testable_accountLockoutPolicy, T0);
      expect([...lockouts.keys()].sort()).toEqual(['idle', 'still-locked']);
    });

    test('an entry whose lock ends exactly now and whose window lapsed is replaced, not incremented', async () => {
      lockout = await loadLockout();
      const policy = lockout.testable_accountLockoutPolicy;
      const lockouts = new Map([
        [
          'edge',
          {
            failedAttempts: 4,
            windowStartAt: 0,
            lockedUntil: T0,
            lastAttemptAt: T0 - policy.windowMs - 1,
          },
        ],
      ]);
      const onLockoutStart = vi.fn();
      expect(
        lockout.testable_registerFailedLoginAttempt(lockouts, policy, 'edge', T0, onLockoutStart),
      ).toBeUndefined();
      expect(lockouts.get('edge')).toEqual({
        failedAttempts: 1,
        windowStartAt: T0,
        lockedUntil: 0,
        lastAttemptAt: T0,
      });
      expect(onLockoutStart).not.toHaveBeenCalled();
    });

    test('a failure that lands exactly when a lock ends starts a new lock episode', async () => {
      lockout = await loadLockout();
      const policy = lockout.testable_accountLockoutPolicy;
      const lockouts = new Map([
        [
          'renew',
          { failedAttempts: 4, windowStartAt: T0 - 5, lockedUntil: T0, lastAttemptAt: T0 - 1 },
        ],
      ]);
      const onLockoutStart = vi.fn();
      expect(
        lockout.testable_registerFailedLoginAttempt(lockouts, policy, 'renew', T0, onLockoutStart),
      ).toBe(T0 + policy.lockoutMs);
      expect(onLockoutStart).toHaveBeenCalledWith(5);
    });

    test('a failure during a running lock extends it without announcing a new episode', async () => {
      lockout = await loadLockout();
      const policy = lockout.testable_accountLockoutPolicy;
      const lockouts = new Map([
        [
          'running',
          { failedAttempts: 5, windowStartAt: T0 - 5, lockedUntil: T0 + 1, lastAttemptAt: T0 - 1 },
        ],
      ]);
      const onLockoutStart = vi.fn();
      expect(
        lockout.testable_registerFailedLoginAttempt(
          lockouts,
          policy,
          'running',
          T0,
          onLockoutStart,
        ),
      ).toBe(T0 + policy.lockoutMs);
      expect(onLockoutStart).not.toHaveBeenCalled();
    });

    test('making room clears every expired unlocked entry, not just enough to fit', async () => {
      lockout = await loadLockout({ DD_AUTH_LOCKOUT_MAX_TRACKED_IDENTITIES: '5' });
      const policy = lockout.testable_accountLockoutPolicy;
      const stale = T0 - policy.windowMs - 1000;
      const lockouts = new Map([
        ['expired-1', entry(stale)],
        ['expired-2', entry(stale + 1)],
        ['fresh-1', entry(T0 - 3)],
        ['fresh-2', entry(T0 - 2)],
        ['locked', entry(T0 - 1, T0 + 5000)],
      ]);
      lockout.testable_makeTrackedIdentityCapacity(lockouts, policy, T0);
      expect([...lockouts.keys()].sort()).toEqual(['fresh-1', 'fresh-2', 'locked']);
    });

    test('making room below the cap leaves the table untouched', async () => {
      lockout = await loadLockout({ DD_AUTH_LOCKOUT_MAX_TRACKED_IDENTITIES: '5' });
      const policy = lockout.testable_accountLockoutPolicy;
      const lockouts = new Map([
        ['expired', entry(T0 - policy.windowMs - 1000)],
        ['fresh', entry(T0 - 1)],
      ]);
      lockout.testable_makeTrackedIdentityCapacity(lockouts, policy, T0);
      expect([...lockouts.keys()].sort()).toEqual(['expired', 'fresh']);
    });
  });

  describe('login route header handling', () => {
    function failLogin() {
      mockAuthenticateRequest.mockResolvedValue(undefined);
    }

    test('a blank Authorization header is no header: the body names the account and the chain runs', async () => {
      lockout = await loadLockout();
      failLogin();
      let last = createResponse();
      for (let index = 0; index < 5; index += 1) {
        last = createResponse();
        await lockout.authenticateLogin(
          {
            headers: { authorization: '   ' },
            body: { username: 'blank-hdr' },
            ip: '198.51.100.7',
          } as any,
          last as any,
          vi.fn(),
        );
      }
      expect(mockAuthenticateRequest).toHaveBeenCalledTimes(5);
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        last,
        423,
        'Account temporarily locked due to repeated failed login attempts',
      );
    });

    test.each([
      ['a Bearer header', 'Bearer abc123'],
      ['a scheme with no separator', 'basic'],
      ['a lookalike scheme', 'basicfoo Zm9v'],
      ['a Digest header', 'Digest username="a"'],
    ])('%s is a failed login that never reaches the credential check', async (_label, header) => {
      lockout = await loadLockout();
      mockAuthenticateRequest.mockImplementation((req: any) => {
        req.principal = { kind: 'basic', username: 'x' };
        return Promise.resolve(req.principal);
      });
      for (let index = 0; index < 6; index += 1) {
        const res = createResponse();
        const next = vi.fn();
        await lockout.authenticateLogin(
          {
            headers: { authorization: header },
            body: { username: 'x' },
            ip: '198.51.100.8',
          } as any,
          res as any,
          next,
        );
        expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 401, 'Unauthorized');
        expect(next).not.toHaveBeenCalled();
      }
      expect(mockAuthenticateRequest).not.toHaveBeenCalled();
      expect(mockRecordLoginAuditEvent).toHaveBeenLastCalledWith(
        expect.anything(),
        'error',
        'Authentication failed (invalid credentials)',
        undefined,
      );
    });

    test('the Basic scheme is accepted in any letter case', async () => {
      lockout = await loadLockout();
      mockAuthenticateRequest.mockImplementation((req: any) => {
        req.principal = { kind: 'basic', username: 'foo', identity: { subjectId: 's' } };
        return Promise.resolve(req.principal);
      });
      const next = vi.fn();
      await lockout.authenticateLogin(
        { headers: { authorization: 'BASIC Zm9vOmJhcg==' }, ip: '198.51.100.8' } as any,
        createResponse() as any,
        next,
      );
      expect(mockAuthenticateRequest).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith();
    });

    test('a Basic header names the account even when the body names another', async () => {
      lockout = await loadLockout({ DD_AUTH_ACCOUNT_LOCKOUT_MAX_ATTEMPTS: '2' });
      failLogin();
      const header = `Basic ${Buffer.from('victim:guess').toString('base64')}`;
      let last = createResponse();
      for (const bodyName of ['decoy-1', 'decoy-2']) {
        last = createResponse();
        await lockout.authenticateLogin(
          {
            headers: { authorization: header },
            body: { username: bodyName },
            ip: '198.51.100.9',
          } as any,
          last as any,
          vi.fn(),
        );
      }
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(
        last,
        423,
        'Account temporarily locked due to repeated failed login attempts',
      );
      expect(
        lockout.rejectIfLockedOut(
          { ip: '198.51.100.10' } as any,
          createResponse() as any,
          'decoy-1',
        ),
      ).toBe(false);
    });

    test('Basic header helpers read the header through surrounding whitespace', () => {
      return loadLockout().then((module) => {
        lockout = module;
        const padded = {
          headers: { authorization: ` Basic ${Buffer.from('foo:bar').toString('base64')} ` },
        } as any;
        expect(lockout.hasBasicAuthorizationHeader(padded)).toBe(true);
        expect(lockout.getBasicHeaderIdentity(padded)).toBe('foo');
        expect(lockout.hasBasicAuthorizationHeader({ headers: {} } as any)).toBe(false);
        expect(lockout.getBasicHeaderIdentity({ headers: {} } as any)).toBeUndefined();
      });
    });

    test('a failed Basic header off the login route is audited and answered by the caller', async () => {
      lockout = await loadLockout();
      const sendFailure = vi.fn();
      const req = {
        headers: { authorization: `Basic ${Buffer.from('foo:bar').toString('base64')}` },
        ip: '198.51.100.11',
      } as any;
      const res = createResponse();
      lockout.rejectFailedHeaderAuthentication(req, res as any, sendFailure);
      expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
        req,
        'error',
        'Authentication failed (invalid credentials)',
        'foo',
      );
      expect(sendFailure).toHaveBeenCalledWith(res);
    });
  });

  describe('second factor and reauthentication budgets', () => {
    test('a failed reauthentication without a subject records no persisted factor failure', async () => {
      lockout = await loadLockout();
      const req = { ip: '198.51.100.12' } as any;
      const res = createResponse();
      lockout.rejectFailedReauthentication(req, res as any, 'alice');
      expect(mockRecordFactorFailure).not.toHaveBeenCalled();
      expect(mockRecordLoginAuditEvent).toHaveBeenCalledWith(
        req,
        'error',
        'Authentication failed (invalid reauthentication)',
        'alice',
      );
      expect(mockSendErrorResponse).toHaveBeenLastCalledWith(res, 403, 'Reauthentication failed');
    });

    test('a failed reauthentication with a subject draws on the persisted budget with the account policy', async () => {
      lockout = await loadLockout();
      lockout.rejectFailedReauthentication(
        { ip: '198.51.100.12' } as any,
        createResponse() as any,
        'alice',
        'subject-1',
      );
      expect(mockRecordFactorFailure).toHaveBeenCalledWith({
        subjectId: 'subject-1',
        username: 'alice',
        now: T0,
        threshold: 5,
        baseLockMs: 15 * 60 * 1000,
        maxLockMs: 24 * 60 * 60 * 1000,
      });
    });

    test('a failed second factor without a subject records no persisted factor failure', async () => {
      lockout = await loadLockout();
      lockout.rejectFailedSecondFactor(
        { ip: '198.51.100.13' } as any,
        createResponse() as any,
        'alice',
      );
      expect(mockRecordFactorFailure).not.toHaveBeenCalled();
    });

    test('a persisted factor lock that has run out does not answer 423', async () => {
      lockout = await loadLockout();
      mockGetFactorFailureState.mockReturnValue({ failures: 7, lockedUntil: T0 });
      const res = createResponse();
      expect(
        lockout.rejectIfFactorLocked({ ip: '198.51.100.14' } as any, res as any, 's', 'alice'),
      ).toBe(false);
      mockGetFactorFailureState.mockReturnValue({ failures: 7, lockedUntil: T0 + 1500 });
      expect(
        lockout.rejectIfFactorLocked({ ip: '198.51.100.14' } as any, res as any, 's', 'alice'),
      ).toBe(true);
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '2');
    });
  });
});
