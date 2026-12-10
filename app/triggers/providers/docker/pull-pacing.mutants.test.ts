import {
  acquirePullSlot,
  detectPullThrottle,
  getPullPacingState,
  PULL_BACKOFF_BASE_MS,
  parseRetryAfterMs,
  reportPullSuccess,
  reportPullThrottle,
  resetPullPacing,
} from './pull-pacing.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-18T00:00:00Z'));
  resetPullPacing();
});

afterEach(() => {
  resetPullPacing();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('release', () => {
  test('releasing twice frees one permit, not two', async () => {
    const first = await acquirePullSlot('a.io', { limit: 2 });
    const second = await acquirePullSlot('a.io', { limit: 2 });
    first();
    first();
    expect(getPullPacingState('a.io').active).toBe(1);

    // The doubled release must not have opened a third slot.
    const third = await acquirePullSlot('a.io', { limit: 2 });
    const fourth = vi.fn();
    void acquirePullSlot('a.io', { limit: 2 }).then(fourth);
    await vi.advanceTimersByTimeAsync(0);
    expect(fourth).not.toHaveBeenCalled();
    expect(getPullPacingState('a.io')).toMatchObject({ active: 2, queued: 1 });
    second();
    third();
    await vi.advanceTimersByTimeAsync(0);
    fourth.mock.calls[0][0]();
  });
});

describe('idle pruning', () => {
  test('a waiter that can never be granted keeps the registry state alive', async () => {
    void acquirePullSlot('a.io', { limit: 0 });
    expect(getPullPacingState('a.io').queued).toBe(1);
    reportPullSuccess('a.io');
    expect(getPullPacingState('a.io').queued).toBe(1);
  });

  test('an active backoff survives an idle success report', () => {
    reportPullThrottle('a.io', 60_000);
    reportPullSuccess('a.io');
    expect(getPullPacingState('a.io').blockedUntil).toBe(Date.now() + 60_000);
  });

  test('escalation survives a release after the block expired', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    expect(reportPullThrottle('a.io', undefined)).toBe(PULL_BACKOFF_BASE_MS);
    vi.setSystemTime(Date.now() + PULL_BACKOFF_BASE_MS + 1);

    const release = await acquirePullSlot('a.io', { limit: 1 });
    release();

    expect(reportPullThrottle('a.io', undefined)).toBe(PULL_BACKOFF_BASE_MS * 2);
  });

  test('success clears the escalation so the next throttle starts at the base', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    reportPullThrottle('a.io', undefined);
    reportPullSuccess('a.io');
    vi.setSystemTime(Date.now() + PULL_BACKOFF_BASE_MS + 1);
    expect(reportPullThrottle('a.io', undefined)).toBe(PULL_BACKOFF_BASE_MS);
  });
});

describe('abort listeners', () => {
  test('a late abort of a granted waiter does not evict a queued waiter', async () => {
    const controller = new AbortController();
    const holder = await acquirePullSlot('a.io', { limit: 1, signal: controller.signal });
    const behind = vi.fn();
    void acquirePullSlot('a.io', { limit: 1 }).then(behind);

    controller.abort(new Error('late'));
    expect(getPullPacingState('a.io').queued).toBe(1);

    holder();
    await vi.advanceTimersByTimeAsync(0);
    expect(behind).toHaveBeenCalledTimes(1);
    behind.mock.calls[0][0]();
  });

  test('a granted waiter detaches its abort listener', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const release = await acquirePullSlot('a.io', { limit: 1, signal: controller.signal });
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    release();
  });
});

describe('backoff timer', () => {
  test('extending the backoff replaces the pending timer instead of stacking one', async () => {
    reportPullThrottle('a.io', 60_000);
    void acquirePullSlot('a.io');
    expect(vi.getTimerCount()).toBe(1);

    reportPullThrottle('a.io', 90_000);
    expect(vi.getTimerCount()).toBe(1);
  });
});

describe('throttle logging', () => {
  test('reports the delay in whole seconds', () => {
    const log = { warn: vi.fn() };
    reportPullThrottle('a.io', 30_000, log);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('for 30s (Retry-After)'));
  });
});

describe('state snapshot', () => {
  test('reports no block for a live registry that was never throttled', async () => {
    const release = await acquirePullSlot('a.io', { limit: 1 });
    expect(getPullPacingState('a.io').blockedUntil).toBeUndefined();
    release();
  });

  test('a block that expires exactly now is no longer reported', async () => {
    const release = await acquirePullSlot('a.io', { limit: 1 });
    reportPullThrottle('a.io', 10_000);
    expect(getPullPacingState('a.io').blockedUntil).toBe(Date.now() + 10_000);
    vi.setSystemTime(Date.now() + 10_000);
    expect(getPullPacingState('a.io').blockedUntil).toBeUndefined();
    release();
  });
});

describe('Retry-After parsing', () => {
  test('zero seconds is a valid delay', () => {
    expect(parseRetryAfterMs(0)).toBe(0);
    expect(detectPullThrottle({ statusCode: 429, headers: { 'retry-after': 0 } })).toEqual({
      retryAfterMs: 0,
    });
  });

  test.each(['12abc', 'x12', '12 34'])('%s is neither seconds nor a date', (value) => {
    expect(parseRetryAfterMs(value)).toBeUndefined();
  });

  test('a null headers object is ignored', () => {
    expect(detectPullThrottle({ statusCode: 429, headers: null, message: 'x' })).toEqual({
      retryAfterMs: undefined,
    });
  });

  test('a non-object headers value is ignored even when it carries the header', () => {
    const headers = Object.assign(() => undefined, { 'retry-after': '9' });
    expect(detectPullThrottle({ statusCode: 429, headers, message: 'x' })).toEqual({
      retryAfterMs: undefined,
    });
  });

  test('message form without a colon', () => {
    expect(detectPullThrottle(new Error('429 retry after 15 seconds'))).toEqual({
      retryAfterMs: 15_000,
    });
  });

  test('message form without whitespace after the colon', () => {
    expect(detectPullThrottle(new Error('429 Retry-After:15'))).toEqual({ retryAfterMs: 15_000 });
  });

  test('message form with a space after the colon', () => {
    expect(detectPullThrottle(new Error('429 Retry-After: 15'))).toEqual({ retryAfterMs: 15_000 });
  });
});
