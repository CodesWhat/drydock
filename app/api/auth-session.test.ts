const {
  mockLog,
  enforceConcurrentSessionLimitMock,
  mockGetStoredSessionSecret,
  mockSetStoredSessionSecret,
  mockDdEnvVars,
  mockSleep,
} = vi.hoisted(() => ({
  mockLog: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  enforceConcurrentSessionLimitMock: vi.fn().mockResolvedValue(undefined),
  mockGetStoredSessionSecret: vi.fn(() => null as string | null),
  mockSetStoredSessionSecret: vi.fn(),
  mockDdEnvVars: {} as Record<string, string | undefined>,
  mockSleep: {
    // util/sleep uses node:timers/promises with a signal; use the global
    // setTimeout here so the wait deadline stays controllable.
    failWith: undefined as Error | undefined,
    impl(ms: number, signal?: AbortSignal) {
      if (this.failWith) {
        throw this.failWith;
      }
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    },
  },
}));

vi.mock('../log/index.js', () => ({
  default: mockLog,
}));

vi.mock('../configuration/index.js', () => ({
  ddEnvVars: mockDdEnvVars,
}));

vi.mock('../util/session-limit.js', () => ({
  enforceConcurrentSessionLimit: enforceConcurrentSessionLimitMock,
}));

vi.mock('../util/sleep.js', () => ({
  sleep: (ms: number, signal?: AbortSignal) => mockSleep.impl(ms, signal),
}));

vi.mock('../store/secrets.js', () => ({
  getStoredSessionSecret: mockGetStoredSessionSecret,
  setStoredSessionSecret: mockSetStoredSessionSecret,
}));

import log from '../log/index.js';
import { enforceConcurrentSessionLimit } from '../util/session-limit.js';
import {
  configureSessionLimits,
  DEFAULT_SESSION_DAYS,
  enforceSessionLimitBeforeLogin,
  getCookieMaxAge,
  getSessionSecretKey,
  REMEMBER_ME_DAYS,
  testable_basicSessionLocks,
  testable_withBasicSessionLock,
} from './auth-session.js';

describe('getCookieMaxAge', () => {
  test('computes cookie max age for default session days', () => {
    const result = getCookieMaxAge(DEFAULT_SESSION_DAYS);
    // 7 days in milliseconds: 3600 * 1000 * 24 * 7
    expect(result).toBe(3600 * 1000 * 24 * DEFAULT_SESSION_DAYS);
  });

  test('computes cookie max age for remember-me days', () => {
    const result = getCookieMaxAge(REMEMBER_ME_DAYS);
    expect(result).toBe(3600 * 1000 * 24 * REMEMBER_ME_DAYS);
  });

  test('returns a larger value for remember-me than default session', () => {
    expect(getCookieMaxAge(REMEMBER_ME_DAYS)).toBeGreaterThan(
      getCookieMaxAge(DEFAULT_SESSION_DAYS),
    );
  });
});

describe('configureSessionLimits + enforceSessionLimitBeforeLogin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testable_basicSessionLocks.clear();
  });

  afterEach(() => {
    testable_basicSessionLocks.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
    // Reset to default after each test
    configureSessionLimits({});
  });

  test('valid maxconcurrentsessions is passed through to enforceConcurrentSessionLimit', async () => {
    configureSessionLimits({ session: { maxconcurrentsessions: 3 } });
    const onSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const req = {
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
      sessionID: 'sess-1',
    } as any;

    enforceSessionLimitBeforeLogin(req, 'alice', onSuccess, onFailure);

    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(enforceConcurrentSessionLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ maxConcurrentSessions: 3 }),
    );
  });

  test('maxconcurrentsessions of 0 falls back to default (configuredMaxSessions < 1 guard)', async () => {
    // With mutant (< 1 → false): 0 would be used as the limit instead of DEFAULT (5).
    // This test checks that the default is used when 0 is configured.
    configureSessionLimits({ session: { maxconcurrentsessions: 0 } });
    const onSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const req = {
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
      sessionID: 'sess-1',
    } as any;

    enforceSessionLimitBeforeLogin(req, 'alice', onSuccess, onFailure);

    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(enforceConcurrentSessionLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ maxConcurrentSessions: 5 }), // DEFAULT_MAX_CONCURRENT_SESSIONS_PER_USER
    );
  });

  test('non-integer maxconcurrentsessions falls back to default', async () => {
    configureSessionLimits({ session: { maxconcurrentsessions: 1.5 } });
    const onSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const req = {
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
      sessionID: 'sess-1',
    } as any;

    enforceSessionLimitBeforeLogin(req, 'alice', onSuccess, onFailure);

    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(enforceConcurrentSessionLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ maxConcurrentSessions: 5 }),
    );
  });
});

describe('getSessionSecretKey', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStoredSessionSecret.mockReturnValue(null);
    delete mockDdEnvVars.DD_SESSION_SECRET;
  });

  afterEach(() => {
    delete mockDdEnvVars.DD_SESSION_SECRET;
  });

  test('returns resolved-config value and logs env message when DD_SESSION_SECRET is set', () => {
    mockDdEnvVars.DD_SESSION_SECRET = 'my-env-secret';

    const secret = getSessionSecretKey();

    expect(secret).toBe('my-env-secret');
    expect(mockLog.info).toHaveBeenCalledWith(
      'Using session secret from DD_SESSION_SECRET environment variable',
    );
    expect(mockGetStoredSessionSecret).not.toHaveBeenCalled();
    expect(mockSetStoredSessionSecret).not.toHaveBeenCalled();
  });

  test('DD_SESSION_SECRET__FILE: file contents (post-resolution) are used as the session secret', () => {
    // replaceSecrets() in configuration/index.ts resolves DD_SESSION_SECRET__FILE by reading the
    // file and storing its contents as DD_SESSION_SECRET in ddEnvVars. Simulate that here.
    // Critically, process.env.DD_SESSION_SECRET is NOT set — only the resolved ddEnvVars entry is.
    mockDdEnvVars.DD_SESSION_SECRET = 'super-secret-from-file';

    const secret = getSessionSecretKey();

    expect(secret).toBe('super-secret-from-file');
    expect(mockLog.info).toHaveBeenCalledWith(
      'Using session secret from DD_SESSION_SECRET environment variable',
    );
    expect(mockGetStoredSessionSecret).not.toHaveBeenCalled();
  });

  test('direct DD_SESSION_SECRET in resolved config takes precedence over store', () => {
    mockDdEnvVars.DD_SESSION_SECRET = 'env-wins';
    mockGetStoredSessionSecret.mockReturnValue('stored-value');

    const secret = getSessionSecretKey();

    expect(secret).toBe('env-wins');
    expect(mockGetStoredSessionSecret).not.toHaveBeenCalled();
  });

  test('trims whitespace-only DD_SESSION_SECRET and falls through to store', () => {
    mockDdEnvVars.DD_SESSION_SECRET = '   ';
    mockGetStoredSessionSecret.mockReturnValue('stored-secret');

    const secret = getSessionSecretKey();

    expect(secret).toBe('stored-secret');
    expect(mockLog.info).toHaveBeenCalledWith('Using persisted session secret from store');
    expect(mockLog.info).not.toHaveBeenCalledWith(
      'Using session secret from DD_SESSION_SECRET environment variable',
    );
  });

  test('falls through to store when DD_SESSION_SECRET is undefined in resolved config', () => {
    delete mockDdEnvVars.DD_SESSION_SECRET;
    mockGetStoredSessionSecret.mockReturnValue('stored-secret');

    const secret = getSessionSecretKey();

    expect(secret).toBe('stored-secret');
    expect(mockLog.info).toHaveBeenCalledWith('Using persisted session secret from store');
    expect(mockSetStoredSessionSecret).not.toHaveBeenCalled();
  });

  test('falls through to store when DD_SESSION_SECRET is empty string in resolved config', () => {
    mockDdEnvVars.DD_SESSION_SECRET = '';
    mockGetStoredSessionSecret.mockReturnValue('stored-secret');

    const secret = getSessionSecretKey();

    expect(secret).toBe('stored-secret');
    expect(mockLog.info).toHaveBeenCalledWith('Using persisted session secret from store');
  });

  test('generates and persists new secret when resolved config has no secret and store empty', () => {
    delete mockDdEnvVars.DD_SESSION_SECRET;
    mockGetStoredSessionSecret.mockReturnValue(null);

    const secret = getSessionSecretKey();

    expect(secret).toMatch(/^[0-9a-f]{128}$/);
    expect(mockSetStoredSessionSecret).toHaveBeenCalledWith(secret);
    expect(mockLog.info).toHaveBeenCalledWith(
      'Generated and persisted a new session secret to the store',
    );
    expect(mockLog.info).not.toHaveBeenCalledWith(
      'Using session secret from DD_SESSION_SECRET environment variable',
    );
    expect(mockLog.info).not.toHaveBeenCalledWith('Using persisted session secret from store');
  });

  test('no warn is emitted when DD_SESSION_SECRET is set in resolved config', () => {
    mockDdEnvVars.DD_SESSION_SECRET = 'explicit-secret';

    getSessionSecretKey();

    expect(mockLog.warn).not.toHaveBeenCalled();
  });

  test('warn is emitted exactly once when DD_SESSION_SECRET is unset and stored secret exists', () => {
    delete mockDdEnvVars.DD_SESSION_SECRET;
    mockGetStoredSessionSecret.mockReturnValue('persisted-secret');

    const secret = getSessionSecretKey();

    expect(secret).toBe('persisted-secret');
    expect(mockLog.warn).toHaveBeenCalledTimes(1);
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('DD_SESSION_SECRET is not set'),
    );
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('/store/dd.json'));
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('ensure the store directory is not world-readable.'),
    );
  });

  test('warn is emitted exactly once when DD_SESSION_SECRET is unset and no stored secret exists', () => {
    delete mockDdEnvVars.DD_SESSION_SECRET;
    mockGetStoredSessionSecret.mockReturnValue(null);

    const secret = getSessionSecretKey();

    expect(secret).toMatch(/^[0-9a-f]{128}$/);
    expect(mockLog.warn).toHaveBeenCalledTimes(1);
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('DD_SESSION_SECRET is not set'),
    );
    expect(mockSetStoredSessionSecret).toHaveBeenCalledWith(secret);
  });
});

describe('auth-session', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    testable_basicSessionLocks.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  test('enforceSessionLimitBeforeLogin should serialize concurrent logins for the same username', async () => {
    let releaseFirst = () => undefined;
    const firstOnSuccess = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const secondOnSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();

    enforceSessionLimitBeforeLogin({} as any, 'alice', firstOnSuccess, onFailure);
    enforceSessionLimitBeforeLogin({} as any, 'alice', secondOnSuccess, onFailure);

    await vi.waitFor(() => {
      expect(firstOnSuccess).toHaveBeenCalledTimes(1);
    });
    expect(secondOnSuccess).not.toHaveBeenCalled();

    releaseFirst();

    await vi.waitFor(() => {
      expect(secondOnSuccess).toHaveBeenCalledTimes(1);
    });
    expect(onFailure).not.toHaveBeenCalled();
    expect(enforceConcurrentSessionLimit).not.toHaveBeenCalled();
  });

  test('enforceSessionLimitBeforeLogin should clear stale in-memory lock entries', async () => {
    const nativeSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (timeout === 60_000) {
        return nativeSetTimeout(handler, 0, ...args);
      }
      return nativeSetTimeout(handler, timeout, ...args);
    }) as typeof setTimeout);

    let releaseFirst = () => undefined;
    const firstOnSuccess = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const secondOnSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();

    enforceSessionLimitBeforeLogin({} as any, 'alice', firstOnSuccess, onFailure);
    await vi.waitFor(() => {
      expect(firstOnSuccess).toHaveBeenCalledTimes(1);
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    enforceSessionLimitBeforeLogin({} as any, 'alice', secondOnSuccess, onFailure);
    await vi.waitFor(() => {
      expect(secondOnSuccess).toHaveBeenCalledTimes(1);
    });

    expect(onFailure).not.toHaveBeenCalled();

    releaseFirst();
    await Promise.resolve();
    setTimeoutSpy.mockRestore();
  });

  test('enforceSessionLimitBeforeLogin should report blank-username success-handler failures', async () => {
    const onSuccess = vi.fn().mockRejectedValue(new Error('blank username failure'));
    const onFailure = vi.fn();

    enforceSessionLimitBeforeLogin({} as any, '   ', onSuccess, onFailure);

    await vi.waitFor(() => {
      expect(onFailure).toHaveBeenCalledWith(
        'Unable to enforce session limit before login (blank username failure)',
      );
    });
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to enforce session limit before login (blank username failure)',
    );
    expect(enforceConcurrentSessionLimit).not.toHaveBeenCalled();
  });

  test('testable_withBasicSessionLock should execute immediately when lock key is blank', async () => {
    const operation = vi.fn().mockResolvedValue('ok');

    const result = await testable_withBasicSessionLock('', operation);

    expect(result).toBe('ok');
    expect(operation).toHaveBeenCalledTimes(1);
    // Blank key should NOT set any entry in the lock map (bypasses lock path entirely)
    expect(testable_basicSessionLocks.has('')).toBe(false);
  });

  test('testable_withBasicSessionLock does not serialize operations that share a blank key', async () => {
    let releaseFirst = () => undefined;
    const firstOperation = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const secondOperation = vi.fn().mockResolvedValue('second-result');

    const firstPromise = testable_withBasicSessionLock('', firstOperation);
    const secondPromise = testable_withBasicSessionLock('', secondOperation);

    await expect(secondPromise).resolves.toBe('second-result');
    expect(firstOperation).toHaveBeenCalledTimes(1);
    expect(testable_basicSessionLocks.size).toBe(0);

    releaseFirst();
    await expect(firstPromise).resolves.toBeUndefined();
  });

  test('testable_withBasicSessionLock keeps the newer lock registered when an older operation finishes', async () => {
    let releaseFirst = () => undefined;
    let releaseSecond = () => undefined;
    const firstOperation = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const secondOperation = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseSecond = resolve;
        }),
    );

    const firstPromise = testable_withBasicSessionLock('alice', firstOperation);
    const secondPromise = testable_withBasicSessionLock('alice', secondOperation);
    await vi.waitFor(() => expect(firstOperation).toHaveBeenCalledTimes(1));

    releaseFirst();
    await firstPromise;
    await vi.waitFor(() => expect(secondOperation).toHaveBeenCalledTimes(1));

    // The second login still holds the lock, so a third one must queue behind it.
    expect(testable_basicSessionLocks.has('alice')).toBe(true);
    const thirdOperation = vi.fn().mockResolvedValue('third-result');
    const thirdPromise = testable_withBasicSessionLock('alice', thirdOperation);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(thirdOperation).not.toHaveBeenCalled();

    releaseSecond();
    await secondPromise;
    await expect(thirdPromise).resolves.toBe('third-result');
    expect(testable_basicSessionLocks.has('alice')).toBe(false);
  });

  test('testable_withBasicSessionLock should handle rejected previous lock promises', async () => {
    const previousLockError = new Error('previous lock failed');
    const previousLock = Promise.reject(previousLockError);
    void previousLock.catch(() => undefined);
    testable_basicSessionLocks.set('alice', previousLock);

    const operation = vi.fn().mockResolvedValue(undefined);

    await expect(testable_withBasicSessionLock('alice', operation)).resolves.toBeUndefined();

    expect(operation).toHaveBeenCalledTimes(1);
  });

  test('testable_withBasicSessionLock should not let stale cleanup from an older lock delete a newer lock', async () => {
    const nativeSetTimeout = globalThis.setTimeout;
    let acceleratedStaleCleanupTimers = 0;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (timeout === 60_000 && acceleratedStaleCleanupTimers === 0) {
        acceleratedStaleCleanupTimers += 1;
        return nativeSetTimeout(handler, 0, ...args);
      }
      return nativeSetTimeout(handler, timeout, ...args);
    }) as typeof setTimeout);

    try {
      let releaseFirst = () => undefined;
      const firstOperation = vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            releaseFirst = resolve;
          }),
      );
      const secondOperation = vi.fn().mockResolvedValue('second-result');

      const firstPromise = testable_withBasicSessionLock('alice', firstOperation);
      const secondPromise = testable_withBasicSessionLock('alice', secondOperation);

      await vi.waitFor(() => {
        expect(firstOperation).toHaveBeenCalledTimes(1);
      });

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(testable_basicSessionLocks.has('alice')).toBe(true);
      expect(secondOperation).not.toHaveBeenCalled();

      releaseFirst();

      await expect(firstPromise).resolves.toBeUndefined();
      await expect(secondPromise).resolves.toBe('second-result');
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  test('testable_withBasicSessionLock should release bookkeeping when wait timer setup throws', async () => {
    mockSleep.failWith = new Error('wait timer unavailable');

    try {
      const operation = vi.fn().mockResolvedValue('ok');
      await expect(testable_withBasicSessionLock('alice', operation)).rejects.toThrow(
        'wait timer unavailable',
      );
      expect(testable_basicSessionLocks.has('alice')).toBe(false);
      expect(operation).not.toHaveBeenCalled();
    } finally {
      mockSleep.failWith = undefined;
    }
  });

  test('testable_withBasicSessionLock cleans up lock map entry after successful operation', async () => {
    const operation = vi.fn().mockResolvedValue('result');

    const result = await testable_withBasicSessionLock('bob', operation);

    expect(result).toBe('result');
    expect(testable_basicSessionLocks.has('bob')).toBe(false);
  });

  test('testable_withBasicSessionLock cleans up lock map entry after failed operation', async () => {
    const operation = vi.fn().mockRejectedValue(new Error('operation failed'));

    await expect(testable_withBasicSessionLock('bob', operation)).rejects.toThrow(
      'operation failed',
    );
    expect(testable_basicSessionLocks.has('bob')).toBe(false);
  });

  test('testable_withBasicSessionLock: previousLockWaitTimer is cleared in finally block', async () => {
    // This test ensures the clearTimeout(previousLockWaitTimer) branch runs when the timer was set.
    // We verify indirectly: the operation completes (previous lock resolves immediately) so
    // the wait timer must be cleaned up without side-effects.
    const operation = vi.fn().mockResolvedValue('cleanup-verify');

    const result = await testable_withBasicSessionLock('charlie', operation);
    expect(result).toBe('cleanup-verify');
    expect(testable_basicSessionLocks.has('charlie')).toBe(false);
  });

  test('enforceSessionLimitBeforeLogin bypasses session store when sessionStore.all is not a function', async () => {
    const onSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const req = {
      sessionStore: { all: 'not-a-function', destroy: vi.fn() },
      sessionID: 'sess-123',
    } as any;

    enforceSessionLimitBeforeLogin(req, 'alice', onSuccess, onFailure);

    await vi.waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
    expect(onFailure).not.toHaveBeenCalled();
    expect(enforceConcurrentSessionLimitMock).not.toHaveBeenCalled();
  });

  test('enforceSessionLimitBeforeLogin bypasses session store when sessionStore.destroy is not a function', async () => {
    const onSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const req = {
      sessionStore: { all: vi.fn(), destroy: 'not-a-function' },
      sessionID: 'sess-123',
    } as any;

    enforceSessionLimitBeforeLogin(req, 'alice', onSuccess, onFailure);

    await vi.waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
    expect(onFailure).not.toHaveBeenCalled();
    expect(enforceConcurrentSessionLimitMock).not.toHaveBeenCalled();
  });

  test('enforceSessionLimitBeforeLogin bypasses session store when sessionStore is absent', async () => {
    const onSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const req = { sessionID: 'sess-123' } as any;

    enforceSessionLimitBeforeLogin(req, 'alice', onSuccess, onFailure);

    await vi.waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
    expect(onFailure).not.toHaveBeenCalled();
    expect(enforceConcurrentSessionLimitMock).not.toHaveBeenCalled();
  });

  test('enforceSessionLimitBeforeLogin trims username before using it', async () => {
    const onSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const req = {
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
      sessionID: 'sess-123',
    } as any;

    // Username with whitespace — after trim it is non-empty so it should go through the lock path
    enforceSessionLimitBeforeLogin(req, '  alice  ', onSuccess, onFailure);

    await vi.waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
    expect(onFailure).not.toHaveBeenCalled();
    // enforceConcurrentSessionLimit should have been called with the trimmed username
    expect(enforceConcurrentSessionLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'alice' }),
    );
  });

  test('enforceSessionLimitBeforeLogin skips session limit enforcement for blank username even with full session store', async () => {
    // With if(false) mutant on line 157, blank username goes through the lock path.
    // With a full session store, this would call enforceConcurrentSessionLimit.
    // This test verifies that blank username bypasses the limit enforcement entirely.
    const onSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const req = {
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
      sessionID: 'sess-abc',
    } as any;

    enforceSessionLimitBeforeLogin(req, '   ', onSuccess, onFailure);

    await vi.waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
    expect(onFailure).not.toHaveBeenCalled();
    expect(enforceConcurrentSessionLimitMock).not.toHaveBeenCalled();
  });

  test('enforceSessionLimitBeforeLogin calls onFailure when enforceConcurrentSessionLimit throws', async () => {
    enforceConcurrentSessionLimitMock.mockRejectedValueOnce(new Error('limit error'));
    const onSuccess = vi.fn().mockResolvedValue(undefined);
    const onFailure = vi.fn();
    const req = {
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
      sessionID: 'sess-123',
    } as any;

    enforceSessionLimitBeforeLogin(req, 'alice', onSuccess, onFailure);

    await vi.waitFor(() => {
      expect(onFailure).toHaveBeenCalledWith(
        'Unable to enforce session limit before login (limit error)',
      );
    });
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to enforce session limit before login (limit error)',
    );
  });

  test('enforceSessionLimitBeforeLogin calls onFailure when onSuccess throws (non-blank username)', async () => {
    enforceConcurrentSessionLimitMock.mockResolvedValueOnce(undefined);
    const onSuccess = vi.fn().mockRejectedValue(new Error('success handler fail'));
    const onFailure = vi.fn();
    const req = {
      sessionStore: { all: vi.fn(), destroy: vi.fn() },
      sessionID: 'sess-123',
    } as any;

    enforceSessionLimitBeforeLogin(req, 'alice', onSuccess, onFailure);

    await vi.waitFor(() => {
      expect(onFailure).toHaveBeenCalledWith(
        'Unable to enforce session limit before login (success handler fail)',
      );
    });
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to enforce session limit before login (success handler fail)',
    );
  });
});
