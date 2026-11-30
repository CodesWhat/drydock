import type { PreferencesSchema } from '@/preferences/schema';

const mocks = vi.hoisted(() => ({
  ConflictError: class PreferencesRevisionConflictError extends Error {},
  getPreferences: vi.fn(),
  updatePreferences: vi.fn(),
  migrate: vi.fn((value: unknown) => value),
  applyFontSize: vi.fn(),
  applyRadius: vi.fn(),
  setI18nLocale: vi.fn(),
  nextTick: vi.fn<() => Promise<void>>(),
  watchCallbacks: [] as Array<() => void>,
  listeners: new Map<string, EventListener>(),
}));

vi.mock('@/services/preferences', () => ({
  getPreferences: mocks.getPreferences,
  updatePreferences: mocks.updatePreferences,
  PreferencesRevisionConflictError: mocks.ConflictError,
}));
vi.mock('@/preferences/migrate', () => ({ migrate: mocks.migrate }));
vi.mock('@/preferences/font-size', () => ({ applyFontSize: mocks.applyFontSize }));
vi.mock('@/preferences/radius', () => ({ applyRadius: mocks.applyRadius }));
vi.mock('@/boot/i18n', () => ({ setI18nLocale: mocks.setI18nLocale }));
vi.mock('vue', () => ({
  nextTick: mocks.nextTick,
  watch: vi.fn((source: () => unknown, callback: () => void) => {
    source();
    mocks.watchCallbacks.push(callback);
  }),
}));

async function load(registerListeners = true) {
  vi.resetModules();
  mocks.watchCallbacks.length = 0;
  mocks.listeners.clear();
  if (registerListeners) {
    vi.spyOn(globalThis, 'addEventListener').mockImplementation((name, listener) => {
      mocks.listeners.set(name, listener as EventListener);
    });
  } else {
    vi.stubGlobal('addEventListener', undefined);
  }
  const schema = await import('@/preferences/schema');
  const preferences = structuredClone(schema.DEFAULTS);
  vi.doMock('@/preferences/store', () => ({
    preferences,
    DEEP_WATCH_SECTIONS: ['appearance', 'locale', 'sync'],
  }));
  const sync = await import('@/preferences/sync');
  return { sync, preferences, schema };
}

function response(
  preferences: PreferencesSchema | Record<string, unknown> | null,
  schemaVersion = 11,
  revision = 1,
) {
  return {
    apiVersion: 1,
    username: 'alice',
    schemaVersion,
    preferences,
    updatedAt: 'now',
    revision,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('preference sync engine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.getPreferences.mockReset();
    mocks.updatePreferences.mockReset();
    mocks.updatePreferences.mockResolvedValue({ revision: 1 });
    mocks.migrate.mockReset();
    mocks.nextTick.mockReset();
    mocks.migrate.mockImplementation((value) => value);
    mocks.nextTick.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does nothing for a missing server blob', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    const before = structuredClone(preferences);
    await sync.hydrateFromServer('alice');
    expect(preferences).toEqual(before);
    expect(mocks.applyFontSize).not.toHaveBeenCalled();
  });

  it('loads without registering SSE handlers when event listeners are unavailable', async () => {
    await expect(load(false)).resolves.toBeDefined();
    expect(mocks.listeners.size).toBe(0);
  });

  it('does not apply a server blob whose own sync flag is disabled', async () => {
    const { sync, preferences } = await load();
    const server = structuredClone(preferences);
    server.sync.enabled = false;
    server.appearance.fontSize = 1.2;
    mocks.getPreferences.mockResolvedValue(response(server));
    await sync.hydrateFromServer('alice');
    expect(preferences.appearance.fontSize).not.toBe(1.2);
    expect(mocks.applyFontSize).not.toHaveBeenCalled();
  });

  it('migrates and applies enabled server values and only updates changed CSS', async () => {
    const { sync, preferences } = await load();
    const raw = { schemaVersion: 10 };
    const migrated = structuredClone(preferences);
    migrated.sync.enabled = true;
    migrated.appearance.fontSize = 1.2;
    migrated.appearance.radius = 'modern';
    migrated.locale.language = 'es';
    mocks.getPreferences.mockResolvedValue(response(raw, 10));
    mocks.migrate.mockReturnValue(migrated);
    await sync.hydrateFromServer('alice');
    expect(mocks.migrate).toHaveBeenCalledWith(raw);
    expect(preferences).toEqual(migrated);
    expect(mocks.applyFontSize).toHaveBeenCalledWith(1.2);
    expect(mocks.applyRadius).toHaveBeenCalledWith('modern');
    expect(mocks.setI18nLocale).toHaveBeenCalledWith('es');
    expect(mocks.updatePreferences).not.toHaveBeenCalled();
  });

  it('merges other changes without reapplying unchanged CSS-critical values', async () => {
    const { sync, preferences } = await load();
    const server = structuredClone(preferences);
    server.sync.enabled = true;
    server.layout.sidebarCollapsed = true;
    mocks.getPreferences.mockResolvedValue(response(server));
    await sync.hydrateFromServer('alice');
    expect(preferences.layout.sidebarCollapsed).toBe(true);
    expect(mocks.applyFontSize).not.toHaveBeenCalled();
    expect(mocks.applyRadius).not.toHaveBeenCalled();
    expect(mocks.setI18nLocale).not.toHaveBeenCalled();
  });

  it('swallows network failures and only hydrates once', async () => {
    const { sync, preferences } = await load();
    const before = structuredClone(preferences);
    mocks.getPreferences.mockRejectedValue(new Error('offline'));
    await expect(sync.hydrateFromServer('alice')).resolves.toBeUndefined();
    await sync.hydrateFromServer('alice');
    expect(mocks.getPreferences).toHaveBeenCalledTimes(1);
    expect(preferences).toEqual(before);
  });

  it('suppresses deep-watch callbacks during a server merge but schedules them afterward', async () => {
    const { sync, preferences } = await load();
    const server = structuredClone(preferences);
    server.sync.enabled = true;
    server.layout.sidebarCollapsed = true;
    mocks.getPreferences.mockResolvedValue(response(server));
    mocks.nextTick.mockImplementation(async () => {
      for (const callback of mocks.watchCallbacks) callback();
    });

    await sync.hydrateFromServer('alice');

    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.updatePreferences).not.toHaveBeenCalled();

    mocks.watchCallbacks[0]();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
  });

  it('skips anonymous hydration and pushes', async () => {
    const { sync } = await load();
    await sync.hydrateFromServer('anonymous');
    await sync.pushInitialSync('anonymous');
    expect(mocks.getPreferences).not.toHaveBeenCalled();
    expect(mocks.updatePreferences).not.toHaveBeenCalled();
  });

  it('pushes the full current blob immediately for either toggle state', async () => {
    const { sync, preferences } = await load();
    for (const enabled of [true, false]) {
      preferences.sync.enabled = enabled;
      await sync.pushInitialSync('alice');
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        enabled ? 0 : 1,
      );
    }
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(2);
  });

  it('debounces enabled local mutations and writes once per debounce', async () => {
    const { preferences } = await load();
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    mocks.watchCallbacks[0]();
    await vi.advanceTimersByTimeAsync(2999);
    expect(mocks.updatePreferences).not.toHaveBeenCalled();
    mocks.updatePreferences.mockRejectedValue(new Error('offline'));
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed write pending so a reconnect fetch cannot overwrite it, then retries', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    mocks.getPreferences.mockClear();
    preferences.sync.enabled = true;
    preferences.layout.sidebarCollapsed = true;
    mocks.watchCallbacks[0]();
    mocks.updatePreferences.mockRejectedValueOnce(new Error('offline'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);

    const stale = structuredClone(preferences);
    stale.layout.sidebarCollapsed = false;
    mocks.getPreferences.mockResolvedValue(response(stale));
    mocks.listeners.get('dd:sse-connected')!(new Event('x'));
    await Promise.resolve();
    expect(mocks.getPreferences).not.toHaveBeenCalled();
    expect(preferences.layout.sidebarCollapsed).toBe(true);

    mocks.updatePreferences.mockResolvedValue({});
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(2);

    mocks.listeners.get('dd:sse-connected')!(new Event('x'));
    await vi.waitFor(() => expect(mocks.getPreferences).toHaveBeenCalledTimes(1));
  });

  it('stops retrying after the cap but keeps the edit pending until the next edit', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    mocks.getPreferences.mockClear();
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    mocks.updatePreferences.mockRejectedValue(new Error('offline'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(4);

    mocks.updatePreferences.mockResolvedValue({});
    mocks.watchCallbacks[0]();
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(5);
  });

  it('retries an exhausted pending write on reconnect, then merges newer server state', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    mocks.getPreferences.mockClear();
    preferences.sync.enabled = true;
    preferences.layout.sidebarCollapsed = true;
    mocks.watchCallbacks[0]();
    mocks.updatePreferences.mockRejectedValue(new Error('offline'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(4);

    mocks.updatePreferences.mockResolvedValue({});
    mocks.listeners.get('dd:sse-connected')!(new Event('x'));
    await Promise.resolve();
    expect(mocks.getPreferences).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(5);
    expect(mocks.updatePreferences.mock.calls[4][1].layout.sidebarCollapsed).toBe(true);

    mocks.listeners.get('dd:sse-connected')!(new Event('x'));
    await vi.waitFor(() => expect(mocks.getPreferences).toHaveBeenCalledTimes(1));
  });

  it('drops the previous user pending edit when another user signs in without hydrating', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    mocks.getPreferences.mockClear();
    preferences.sync.enabled = true;
    preferences.layout.sidebarCollapsed = true;
    mocks.watchCallbacks[0]();
    mocks.updatePreferences.mockRejectedValue(new Error('offline'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(4);

    sync.syncAuthenticatedUser('anonymous');
    sync.syncAuthenticatedUser('bob');
    mocks.updatePreferences.mockClear();
    mocks.updatePreferences.mockResolvedValue({});
    mocks.listeners.get('dd:sse-connected')!(new Event('x'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.updatePreferences).not.toHaveBeenCalled();
    expect(mocks.getPreferences).not.toHaveBeenCalled();

    // Bob's own hydration starts clean.
    await sync.hydrateFromServer('bob');
    expect(mocks.getPreferences).toHaveBeenCalledTimes(1);
  });

  it('tracks the owner across repeated sign-in switches without hydrating', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    preferences.sync.enabled = true;
    preferences.layout.sidebarCollapsed = true;
    mocks.watchCallbacks[0]();

    // alice -> bob via the API-key review redirect (no hydrate).
    sync.syncAuthenticatedUser('bob');
    // bob edits and the write fails, leaving the edit pending.
    preferences.layout.sidebarCollapsed = false;
    mocks.watchCallbacks[0]();
    mocks.updatePreferences.mockRejectedValue(new Error('offline'));
    await vi.advanceTimersByTimeAsync(30_000);
    const bobWrites = mocks.updatePreferences.mock.calls.length;

    // bob -> charlie before bob hydrates: bob's pending edit must be dropped.
    sync.syncAuthenticatedUser('charlie');
    mocks.updatePreferences.mockClear();
    mocks.updatePreferences.mockResolvedValue({});
    mocks.getPreferences.mockClear();
    await sync.hydrateFromServer('charlie');
    expect(mocks.getPreferences).toHaveBeenCalledTimes(1);
    mocks.listeners.get('dd:sse-connected')!(new Event('x'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bobWrites).toBeGreaterThan(0);
    expect(mocks.updatePreferences).not.toHaveBeenCalled();
  });

  it('drops a pending edit of unknown owner when a user signs in', async () => {
    const { sync, preferences } = await load();
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    sync.syncAuthenticatedUser('dave');
    mocks.updatePreferences.mockResolvedValue({});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.updatePreferences).not.toHaveBeenCalled();
  });

  it('keeps the pending edit when the same user is re-confirmed', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    sync.syncAuthenticatedUser('alice');
    mocks.updatePreferences.mockResolvedValue({});
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
  });

  it('does not stack a second flush when a reconnect lands during an in-flight write', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    mocks.getPreferences.mockClear();
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    const write = deferred<unknown>();
    mocks.updatePreferences.mockReturnValue(write.promise);
    await vi.advanceTimersByTimeAsync(3000);
    mocks.listeners.get('dd:sse-connected')!(new Event('x'));
    await Promise.resolve();
    expect(mocks.getPreferences).not.toHaveBeenCalled();
    write.resolve({});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
  });

  it('does not re-mark a failed write when sync was turned off meanwhile', async () => {
    const { preferences } = await load();
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    const write = deferred<unknown>();
    mocks.updatePreferences.mockReturnValue(write.promise);
    await vi.advanceTimersByTimeAsync(3000);
    preferences.sync.enabled = false;
    write.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
  });

  it('does not re-mark a failed write after the user changed', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    const write = deferred<unknown>();
    mocks.updatePreferences.mockReturnValue(write.promise);
    await vi.advanceTimersByTimeAsync(3000);
    await sync.hydrateFromServer('bob');
    write.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
  });

  it('does not replay a stale write failure after an alice, bob, alice switch', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    const write = deferred<unknown>();
    mocks.updatePreferences.mockReturnValue(write.promise);
    await vi.advanceTimersByTimeAsync(3000);
    await sync.hydrateFromServer('bob');
    await sync.hydrateFromServer('alice');
    write.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
  });

  it('discards a stale hydration completion after an alice, bob, alice switch', async () => {
    const { sync, preferences } = await load();
    const firstFetch = deferred<ReturnType<typeof response>>();
    mocks.getPreferences.mockReturnValueOnce(firstFetch.promise).mockResolvedValue(response(null));
    const firstHydration = sync.hydrateFromServer('alice');
    await sync.hydrateFromServer('bob');
    await sync.hydrateFromServer('alice');
    const stale = structuredClone(preferences);
    stale.sync.enabled = true;
    stale.appearance.fontSize = 1.3;

    firstFetch.resolve(response(stale));
    await firstHydration;

    expect(preferences.appearance.fontSize).not.toBe(1.3);
  });

  it('does not merge a fetched blob over an edit that became pending during the fetch', async () => {
    const { sync, preferences } = await load();
    const fetch = deferred<ReturnType<typeof response>>();
    mocks.getPreferences.mockReturnValueOnce(fetch.promise);
    const hydration = sync.hydrateFromServer('alice');
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    const server = structuredClone(preferences);
    server.appearance.fontSize = 1.3;

    fetch.resolve(response(server));
    await hydration;

    expect(preferences.appearance.fontSize).not.toBe(1.3);
    expect(mocks.applyFontSize).not.toHaveBeenCalled();
  });

  it('does not schedule writes while disabled', async () => {
    const { preferences } = await load();
    preferences.sync.enabled = false;
    mocks.watchCallbacks[0]();
    await vi.runAllTimersAsync();
    expect(mocks.updatePreferences).not.toHaveBeenCalled();
  });

  it('drops a dirty write if sync is disabled before the timer fires', async () => {
    const { preferences } = await load();
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    preferences.sync.enabled = false;
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.updatePreferences).not.toHaveBeenCalled();
  });

  it('makes a stale timer callback harmless after the dirty write is flushed', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const { preferences } = await load();
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    const timerCallback = setTimeoutSpy.mock.calls.at(-1)?.[0] as () => void;

    timerCallback();
    await Promise.resolve();
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);

    timerCallback();
    await Promise.resolve();
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
  });

  it('refetches on an empty preference invalidation and gates a disabled blob', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    mocks.getPreferences.mockClear();
    const localFontSize = preferences.appearance.fontSize;
    const disabled = structuredClone(preferences);
    disabled.sync.enabled = false;
    disabled.appearance.fontSize = 1.3;
    mocks.getPreferences.mockResolvedValue(response(disabled));
    mocks.listeners.get('dd:sse-preferences-updated')!(new CustomEvent('x', { detail: {} }));
    await vi.waitFor(() => expect(mocks.getPreferences).toHaveBeenCalledTimes(1));
    expect(preferences.sync.enabled).toBe(false);
    expect(preferences.appearance.fontSize).toBe(localFontSize);
  });

  it('ignores preference invalidations before any user hydrates', async () => {
    await load();
    mocks.listeners.get('dd:sse-preferences-updated')!(new CustomEvent('x', { detail: {} }));
    expect(mocks.getPreferences).not.toHaveBeenCalled();
  });

  it('protects a pending local edit from SSE and allows refetch after its flush', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    mocks.getPreferences.mockClear();

    preferences.sync.enabled = true;
    preferences.layout.sidebarCollapsed = true;
    mocks.watchCallbacks[0]();
    mocks.listeners.get('dd:sse-preferences-updated')!(
      new CustomEvent('x', { detail: { username: 'alice' } }),
    );
    expect(mocks.getPreferences).not.toHaveBeenCalled();
    expect(preferences.layout.sidebarCollapsed).toBe(true);

    await vi.advanceTimersByTimeAsync(3000);
    const server = structuredClone(preferences);
    server.layout.sidebarCollapsed = false;
    mocks.getPreferences.mockResolvedValue(response(server));
    mocks.listeners.get('dd:sse-preferences-updated')!(
      new CustomEvent('x', { detail: { username: 'alice' } }),
    );
    await vi.waitFor(() => expect(mocks.getPreferences).toHaveBeenCalledTimes(1));
    expect(preferences.layout.sidebarCollapsed).toBe(false);
  });

  it('refetches on reconnect only when enabled and a current user exists', async () => {
    const { sync, preferences } = await load();
    mocks.listeners.get('dd:sse-connected')!(new Event('x'));
    expect(mocks.getPreferences).not.toHaveBeenCalled();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    mocks.getPreferences.mockClear();
    preferences.sync.enabled = true;
    mocks.listeners.get('dd:sse-connected')!(new Event('x'));
    await vi.waitFor(() => expect(mocks.getPreferences).toHaveBeenCalled());
  });

  it.each(['resolve', 'reject'] as const)(
    'blocks SSE refetch during an in-flight debounced write, then resumes after %s',
    async (outcome) => {
      const { sync, preferences } = await load();
      mocks.getPreferences.mockResolvedValue(response(null));
      await sync.hydrateFromServer('alice');
      mocks.getPreferences.mockClear();
      const write = deferred<ReturnType<typeof response>>();
      mocks.updatePreferences.mockReturnValue(write.promise);
      preferences.sync.enabled = true;
      mocks.watchCallbacks[0]();
      await vi.advanceTimersByTimeAsync(3000);

      mocks.listeners.get('dd:sse-preferences-updated')!(new CustomEvent('x', { detail: {} }));
      expect(mocks.getPreferences).not.toHaveBeenCalled();

      if (outcome === 'resolve') write.resolve(response(preferences));
      else write.reject(new Error('write failed'));
      await Promise.resolve();
      await Promise.resolve();
      if (outcome === 'reject') {
        // The failed edit is still pending, so fetches stay blocked until the retry lands.
        mocks.listeners.get('dd:sse-preferences-updated')!(new CustomEvent('x', { detail: {} }));
        expect(mocks.getPreferences).not.toHaveBeenCalled();
        mocks.updatePreferences.mockResolvedValue(response(preferences));
        await vi.advanceTimersByTimeAsync(3000);
      }
      mocks.listeners.get('dd:sse-preferences-updated')!(new CustomEvent('x', { detail: {} }));
      await vi.waitFor(() => expect(mocks.getPreferences).toHaveBeenCalledTimes(1));
    },
  );

  it.each(['resolve', 'reject'] as const)(
    'blocks SSE refetch during an explicit push, then resumes after %s',
    async (outcome) => {
      const { sync, preferences } = await load();
      mocks.getPreferences.mockResolvedValue(response(null));
      await sync.hydrateFromServer('alice');
      mocks.getPreferences.mockClear();
      const write = deferred<ReturnType<typeof response>>();
      mocks.updatePreferences.mockReturnValue(write.promise);
      const push = sync.pushInitialSync('alice');

      mocks.listeners.get('dd:sse-preferences-updated')!(new CustomEvent('x', { detail: {} }));
      expect(mocks.getPreferences).not.toHaveBeenCalled();

      if (outcome === 'resolve') {
        write.resolve(response(preferences));
        await push;
      } else {
        write.reject(new Error('push failed'));
        await expect(push).rejects.toThrow('push failed');
      }
      mocks.listeners.get('dd:sse-preferences-updated')!(new CustomEvent('x', { detail: {} }));
      await vi.waitFor(() => expect(mocks.getPreferences).toHaveBeenCalledTimes(1));
    },
  );

  it('cancels the previous user debounce and hydrates a switched user', async () => {
    const { sync, preferences } = await load();
    mocks.getPreferences.mockResolvedValue(response(null));
    await sync.hydrateFromServer('alice');
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    expect(vi.getTimerCount()).toBe(1);
    mocks.getPreferences.mockClear();

    await sync.hydrateFromServer('bob');

    expect(mocks.getPreferences).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.updatePreferences).not.toHaveBeenCalled();
  });

  it('discards a stale hydration completion after switching users', async () => {
    const { sync, preferences } = await load();
    const aliceFetch = deferred<ReturnType<typeof response>>();
    mocks.getPreferences
      .mockReturnValueOnce(aliceFetch.promise)
      .mockResolvedValueOnce(response(null));
    const aliceHydration = sync.hydrateFromServer('alice');
    await sync.hydrateFromServer('bob');
    const aliceServer = structuredClone(preferences);
    aliceServer.sync.enabled = true;
    aliceServer.appearance.fontSize = 1.3;

    aliceFetch.resolve(response(aliceServer));
    await aliceHydration;

    expect(preferences.appearance.fontSize).not.toBe(1.3);
    expect(mocks.applyFontSize).not.toHaveBeenCalled();
  });

  it('consumes the ambient debounce after a successful explicit push', async () => {
    const { sync, preferences } = await load();
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    await sync.pushInitialSync('alice');
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
  });

  it('preserves the ambient debounce when an explicit push rejects', async () => {
    const { sync, preferences } = await load();
    preferences.sync.enabled = true;
    mocks.watchCallbacks[0]();
    mocks.updatePreferences.mockRejectedValueOnce(new Error('push failed')).mockResolvedValue({});

    await expect(sync.pushInitialSync('alice')).rejects.toThrow('push failed');
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(2);
  });

  describe('revision handling', () => {
    async function hydrated(revision = 1) {
      const loaded = await load();
      const server = structuredClone(loaded.preferences);
      server.sync.enabled = true;
      mocks.getPreferences.mockResolvedValue(response(server, 11, revision));
      await loaded.sync.hydrateFromServer('alice');
      mocks.getPreferences.mockClear();
      return { ...loaded, server };
    }

    function edit(preferences: PreferencesSchema, mutate: (value: PreferencesSchema) => void) {
      mutate(preferences);
      mocks.watchCallbacks[0]();
    }

    it('sends the hydrated revision and then the one each write returns', async () => {
      const { preferences } = await hydrated(7);
      mocks.updatePreferences.mockResolvedValue({ revision: 8 });
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        7,
      );
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = false;
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        8,
      );
    });

    it('keeps the revision when a write response carries none', async () => {
      const { preferences } = await hydrated(4);
      mocks.updatePreferences.mockResolvedValue({});
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = false;
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        4,
      );
    });

    it('treats a server envelope without a revision as revision 0', async () => {
      const { sync, preferences } = await load();
      preferences.sync.enabled = true;
      const server = structuredClone(preferences);
      mocks.getPreferences.mockResolvedValue({ ...response(server), revision: undefined });
      await sync.hydrateFromServer('alice');
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        0,
      );
    });

    it('survives a lost-response PATCH followed by an edit on a second device', async () => {
      const { preferences, server } = await hydrated(1);
      // Device A edits the layout. The server commits it (revision 2), but the
      // response is lost, so A still holds revision 1. Device B then changes
      // the appearance (revision 3). A's retry finds the document has moved
      // and is answered with a stale-revision conflict.
      const onServer = structuredClone(server);
      onServer.layout.sidebarCollapsed = true;
      onServer.appearance.fontSize = 1.3;
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockResolvedValue(response(onServer, 11, 3));

      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = true;
      });
      await vi.advanceTimersByTimeAsync(3000);

      expect(mocks.getPreferences).toHaveBeenCalledTimes(1);
      expect(preferences.appearance.fontSize).toBe(1.3);
      expect(preferences.layout.sidebarCollapsed).toBe(true);
      expect(mocks.applyFontSize).toHaveBeenCalledWith(1.3);
      // Nothing is left to push: the server already has both edits.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
    });

    it('re-sends an unsaved local edit against the fresh revision after merging', async () => {
      const { preferences, server } = await hydrated(1);
      const onServer = structuredClone(server);
      onServer.appearance.fontSize = 1.3;
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockResolvedValue(response(onServer, 11, 2));

      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(preferences.appearance.fontSize).toBe(1.3);
      expect(preferences.layout.sidebarCollapsed).toBe(true);

      mocks.updatePreferences.mockResolvedValue({ revision: 3 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenCalledTimes(2);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        2,
      );
      expect(preferences.appearance.fontSize).toBe(1.3);
    });

    it('lets the server win a section both devices changed', async () => {
      const { preferences, server } = await hydrated(1);
      const onServer = structuredClone(server);
      onServer.appearance.fontSize = 1.3;
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockResolvedValue(response(onServer, 11, 2));

      edit(preferences, (value) => {
        value.appearance.fontSize = 1.1;
      });
      await vi.advanceTimersByTimeAsync(3000);

      expect(preferences.appearance).toEqual(onServer.appearance);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
    });

    it('keeps both edits when two devices changed different fields of the same section', async () => {
      const { preferences, server } = await hydrated(1);
      const onServer = structuredClone(server);
      onServer.appearance.fontSize = 1.3;
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockResolvedValue(response(onServer, 11, 2));

      edit(preferences, (value) => {
        value.appearance.radius = 'round';
      });
      await vi.advanceTimersByTimeAsync(3000);

      expect(preferences.appearance.fontSize).toBe(1.3);
      expect(preferences.appearance.radius).toBe('round');
      // The server lacks the local radius edit, so it goes out against the new revision.
      mocks.updatePreferences.mockResolvedValue({ revision: 3 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenCalledTimes(2);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        2,
      );
      expect(preferences.appearance.fontSize).toBe(1.3);
      expect(preferences.appearance.radius).toBe('round');
    });

    it('never leaves both grouping layouts on after a merge', async () => {
      const { preferences, server } = await hydrated(1);
      const onServer = structuredClone(server);
      onServer.containers.groupByStack = false;
      onServer.containers.groupByDependency = true;
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockResolvedValue(response(onServer, 11, 2));

      edit(preferences, (value) => {
        value.containers.groupByStack = true;
      });
      await vi.advanceTimersByTimeAsync(3000);

      expect(preferences.containers.groupByDependency).toBe(true);
      expect(preferences.containers.groupByStack).toBe(false);
    });

    it('keeps the local edit and re-sends it when no base was ever recorded', async () => {
      const { sync, preferences } = await load();
      mocks.getPreferences.mockResolvedValue(response(null, 11, 0));
      await sync.hydrateFromServer('alice');
      preferences.sync.enabled = true;
      const onServer = structuredClone(preferences);
      onServer.appearance.fontSize = 1.3;
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockResolvedValue(response(onServer, 11, 4));

      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = !onServer.layout.sidebarCollapsed;
      });
      await vi.advanceTimersByTimeAsync(3000);

      // Nothing ties a server section to this device, so the edit the user just
      // made is the one thing known to be wanted: it must not be reverted.
      expect(preferences.layout.sidebarCollapsed).toBe(!onServer.layout.sidebarCollapsed);
      mocks.updatePreferences.mockResolvedValue({ revision: 5 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenCalledTimes(2);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        4,
      );
    });

    it('keeps an edit made while hydration was still in flight', async () => {
      const { sync, preferences } = await load();
      preferences.sync.enabled = true;
      const onServer = structuredClone(preferences);
      onServer.appearance.fontSize = 1.3;
      let resolveHydration: (value: unknown) => void = () => undefined;
      mocks.getPreferences.mockImplementationOnce(
        () => new Promise((resolve) => (resolveHydration = resolve)),
      );
      const hydration = sync.hydrateFromServer('alice');
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = !onServer.layout.sidebarCollapsed;
      });
      resolveHydration(response(onServer, 11, 7));
      await hydration;

      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockResolvedValue(response(onServer, 11, 7));
      await vi.advanceTimersByTimeAsync(3000);
      expect(preferences.layout.sidebarCollapsed).toBe(!onServer.layout.sidebarCollapsed);

      mocks.updatePreferences.mockResolvedValue({ revision: 8 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        7,
      );
    });

    it('re-sends the local blob when the server holds nothing', async () => {
      const { preferences } = await hydrated(1);
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockResolvedValue(response(null, 11, 5));
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      mocks.updatePreferences.mockResolvedValue({ revision: 6 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        5,
      );
      expect(preferences.layout.sidebarCollapsed).toBe(true);
    });

    it('falls back to revision 0 when the conflict re-fetch carries no revision', async () => {
      const { preferences } = await hydrated(3);
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockResolvedValue({ ...response(null), revision: undefined });
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        0,
      );
    });

    it('keeps the local blob when the server copy has sync switched off', async () => {
      const { preferences, server } = await hydrated(1);
      const onServer = structuredClone(server);
      onServer.sync.enabled = false;
      onServer.appearance.fontSize = 1.3;
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockResolvedValue(response(onServer, 11, 6));
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(preferences.appearance.fontSize).not.toBe(1.3);
      mocks.updatePreferences.mockResolvedValue({ revision: 7 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        6,
      );
    });

    it('keeps the edit pending when the re-fetch after a conflict fails', async () => {
      const { preferences } = await hydrated(1);
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockRejectedValueOnce(new Error('offline'));
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.getPreferences).toHaveBeenCalledTimes(1);
      mocks.updatePreferences.mockResolvedValue({ revision: 2 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.updatePreferences).toHaveBeenCalledTimes(2);
    });

    it('discards a conflict resolution that finishes after the user changed', async () => {
      const { sync, preferences, server } = await hydrated(1);
      const refetch = deferred<ReturnType<typeof response>>();
      mocks.updatePreferences.mockRejectedValueOnce(new mocks.ConflictError('stale'));
      mocks.getPreferences.mockReturnValue(refetch.promise);
      edit(preferences, (value) => {
        value.layout.sidebarCollapsed = true;
      });
      await vi.advanceTimersByTimeAsync(3000);

      sync.syncAuthenticatedUser('bob');
      const onServer = structuredClone(server);
      onServer.appearance.fontSize = 1.3;
      refetch.resolve(response(onServer, 11, 9));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(preferences.appearance.fontSize).not.toBe(1.3);
      expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
    });

    it('lets an explicit push overwrite after a stale revision', async () => {
      const { sync, preferences } = await load();
      preferences.sync.enabled = true;
      mocks.updatePreferences
        .mockRejectedValueOnce(new mocks.ConflictError('stale'))
        .mockResolvedValueOnce({ revision: 6 });
      mocks.getPreferences.mockResolvedValue(response(null, 11, 5));
      await sync.pushInitialSync('alice');
      expect(mocks.updatePreferences).toHaveBeenCalledTimes(2);
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        5,
      );
    });

    it('treats a refetch envelope without a revision as revision 0 during an explicit push', async () => {
      const { sync, preferences } = await load();
      preferences.sync.enabled = true;
      mocks.updatePreferences
        .mockRejectedValueOnce(new mocks.ConflictError('stale'))
        .mockResolvedValueOnce({ revision: 1 });
      mocks.getPreferences.mockResolvedValue({ ...response(null), revision: undefined });
      await sync.pushInitialSync('alice');
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        0,
      );
    });

    it('forgets the revision and base when the signed-in user changes', async () => {
      const { sync, preferences } = await hydrated(9);
      sync.syncAuthenticatedUser('bob');
      preferences.sync.enabled = true;
      await sync.pushInitialSync('bob');
      expect(mocks.updatePreferences).toHaveBeenLastCalledWith(
        preferences.schemaVersion,
        preferences,
        0,
      );
    });
  });
});
