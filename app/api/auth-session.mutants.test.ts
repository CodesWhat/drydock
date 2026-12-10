const { mockLog, enforceConcurrentSessionLimitMock, mockDdEnvVars } = vi.hoisted(() => ({
  mockLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  enforceConcurrentSessionLimitMock: vi.fn().mockResolvedValue(undefined),
  mockDdEnvVars: {} as Record<string, string | undefined>,
}));

vi.mock('../log/index.js', () => ({ default: mockLog }));
vi.mock('../configuration/index.js', () => ({ ddEnvVars: mockDdEnvVars }));
vi.mock('../util/session-limit.js', () => ({
  enforceConcurrentSessionLimit: enforceConcurrentSessionLimitMock,
}));
vi.mock('../util/sleep.js', () => ({
  // Never settles on its own; the lock wait is won by the previous lock and aborts this.
  sleep: (_ms: number, signal?: AbortSignal) =>
    new Promise<void>((_resolve, reject) => {
      signal?.addEventListener('abort', () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
      );
    }),
}));
vi.mock('../store/secrets.js', () => ({
  getStoredSessionSecret: vi.fn(() => null),
  setStoredSessionSecret: vi.fn(),
}));

import {
  configureSessionLimits,
  enforceSessionLimitBeforeLogin,
  testable_basicSessionLocks,
  testable_withBasicSessionLock,
} from './auth-session.js';

async function enforceWithLimit(session: unknown) {
  configureSessionLimits({ session });
  const onSuccess = vi.fn().mockResolvedValue(undefined);
  const onFailure = vi.fn();
  enforceSessionLimitBeforeLogin(
    { sessionStore: { all: vi.fn(), destroy: vi.fn() }, sessionID: 'sess-1' } as never,
    'alice',
    onSuccess,
    onFailure,
  );
  await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
  expect(onFailure).not.toHaveBeenCalled();
  return enforceConcurrentSessionLimitMock.mock.calls.at(-1)?.[0];
}

describe('auth-session mutants', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testable_basicSessionLocks.clear();
  });

  afterEach(() => {
    testable_basicSessionLocks.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
    configureSessionLimits({});
  });

  describe('concurrent session limit', () => {
    test('a limit of exactly one session is honoured, not widened to the default', async () => {
      const call = await enforceWithLimit({ maxconcurrentsessions: 1 });
      expect(call.maxConcurrentSessions).toBe(1);
    });

    test.each([
      ['zero', 0],
      ['negative', -2],
      ['fractional', 1.5],
      ['a string', '3'],
      ['NaN', Number.NaN],
    ])('%s falls back to the default of five', async (_label, value) => {
      const call = await enforceWithLimit({ maxconcurrentsessions: value });
      expect(call.maxConcurrentSessions).toBe(5);
    });

    test('a missing session block falls back to the default of five', async () => {
      const call = await enforceWithLimit(undefined);
      expect(call.maxConcurrentSessions).toBe(5);
    });

    test('enforcement is keyed on the trimmed username and the current session', async () => {
      configureSessionLimits({});
      const store = { all: vi.fn(), destroy: vi.fn() };
      const onSuccess = vi.fn().mockResolvedValue(undefined);
      enforceSessionLimitBeforeLogin(
        { sessionStore: store, sessionID: 'sess-9' } as never,
        '  alice  ',
        onSuccess,
        vi.fn(),
      );
      await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
      expect(enforceConcurrentSessionLimitMock).toHaveBeenCalledWith({
        username: 'alice',
        maxConcurrentSessions: 5,
        sessionStore: store,
        currentSessionId: 'sess-9',
      });
    });
  });

  describe('basic session lock', () => {
    test('works when the runtime timer handle has no unref method', async () => {
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, ms?: number) =>
        Number(realSetTimeout(handler, ms))) as never);
      const operation = vi.fn().mockResolvedValue('done');
      await expect(testable_withBasicSessionLock('alice', operation)).resolves.toBe('done');
      expect(operation).toHaveBeenCalledTimes(1);
      expect(testable_basicSessionLocks.has('alice')).toBe(false);
    });

    test('a failing operation rejects with its own error and still releases the lock', async () => {
      const failure = new Error('boom');
      await expect(
        testable_withBasicSessionLock('alice', () => Promise.reject(failure)),
      ).rejects.toBe(failure);
      expect(testable_basicSessionLocks.has('alice')).toBe(false);
      await expect(testable_withBasicSessionLock('alice', async () => 'next')).resolves.toBe(
        'next',
      );
    });

    test('operations on one key run strictly one after the other', async () => {
      const events: string[] = [];
      let releaseFirst: () => void = () => undefined;
      const first = testable_withBasicSessionLock('alice', async () => {
        events.push('first:start');
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        events.push('first:end');
      });
      const second = testable_withBasicSessionLock('alice', async () => {
        events.push('second:start');
      });
      await vi.waitFor(() => expect(events).toStrictEqual(['first:start']));
      releaseFirst();
      await Promise.all([first, second]);
      expect(events).toStrictEqual(['first:start', 'first:end', 'second:start']);
    });
  });
});
