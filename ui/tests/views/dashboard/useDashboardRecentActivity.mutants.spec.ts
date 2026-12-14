import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope, ref } from 'vue';
import { useEventStreamStore } from '@/stores/eventStream';
import { useDashboardRecentActivity } from '@/views/dashboard/useDashboardRecentActivity';

const mocks = vi.hoisted(() => ({ getAuditLog: vi.fn() }));

vi.mock('@/services/audit', () => ({ getAuditLog: mocks.getAuditLog }));

function entry(id: string) {
  return {
    id,
    timestamp: '2026-10-22T10:00:00.000Z',
    action: 'update-applied',
    containerName: `container-${id}`,
    status: 'success',
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(enabled = true) {
  const flag = ref(enabled);
  const scope = effectScope();
  const state = scope.run(() => useDashboardRecentActivity({ enabled: flag }))!;
  return { flag, scope, state };
}

describe('useDashboardRecentActivity (mutation pins)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-22T10:00:00.000Z'));
    vi.resetAllMocks();
    mocks.getAuditLog.mockResolvedValue({ entries: [entry('1')] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('starts idle and does not tear down listeners that were never attached', async () => {
    const remove = vi.spyOn(globalThis, 'removeEventListener');
    const clear = vi.spyOn(globalThis, 'clearInterval');
    const { state, scope } = setup(false);
    await flushPromises();

    expect(state.loading.value).toBe(false);
    expect(state.entries.value).toEqual([]);
    expect(remove.mock.calls.filter(([name]) => String(name).startsWith('dd:sse-'))).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
    scope.stop();
    expect(remove.mock.calls.filter(([name]) => String(name).startsWith('dd:sse-'))).toEqual([]);
  });

  it('detaches each listener exactly once when disabled and then disposed', async () => {
    const remove = vi.spyOn(globalThis, 'removeEventListener');
    const { flag, scope } = setup(true);
    await flushPromises();

    flag.value = false;
    await flushPromises();
    const afterDisable = remove.mock.calls.filter(([name]) => String(name).startsWith('dd:sse-'));
    expect(afterDisable).toHaveLength(4);

    scope.stop();
    const afterDispose = remove.mock.calls.filter(([name]) => String(name).startsWith('dd:sse-'));
    expect(afterDispose).toHaveLength(4);
  });

  it('drops its event stream subscriptions once, when disabled', async () => {
    const stream = useEventStreamStore();
    const unsubscribed: string[] = [];
    const subscribe = stream.subscribe;
    vi.spyOn(stream, 'subscribe').mockImplementation((event, subscriber, options) => {
      const unsubscribe = subscribe(event, subscriber, options);
      return () => {
        unsubscribed.push(event);
        unsubscribe();
      };
    });
    const { flag, scope } = setup(true);
    await flushPromises();

    flag.value = false;
    await flushPromises();
    expect(unsubscribed).toEqual(['update-applied', 'update-failed', 'batch-update-completed']);

    scope.stop();
    expect(unsubscribed).toHaveLength(3);
  });

  it('shows loading only while there is nothing to show yet', async () => {
    const first = deferred<{ entries: unknown[] }>();
    mocks.getAuditLog.mockReturnValueOnce(first.promise);
    const { state, scope } = setup(true);

    expect(state.loading.value).toBe(true);
    first.resolve({ entries: [entry('1')] });
    await flushPromises();
    expect(state.loading.value).toBe(false);
    expect(state.entries.value).toHaveLength(1);

    const second = deferred<{ entries: unknown[] }>();
    mocks.getAuditLog.mockReturnValueOnce(second.promise);
    const pending = state.refresh();
    expect(state.loading.value).toBe(false);
    second.resolve({ entries: [entry('2')] });
    await pending;
    expect(state.entries.value[0]).toMatchObject({ id: '2' });
    scope.stop();
  });

  it('shows loading again when a refresh starts with an empty list', async () => {
    mocks.getAuditLog.mockResolvedValue({ entries: [] });
    const { state, scope } = setup(true);
    await flushPromises();
    expect(state.entries.value).toEqual([]);
    expect(state.loading.value).toBe(false);

    const pending = deferred<{ entries: unknown[] }>();
    mocks.getAuditLog.mockReturnValueOnce(pending.promise);
    const refreshed = state.refresh();
    expect(state.loading.value).toBe(true);
    pending.resolve({ entries: [] });
    await refreshed;
    expect(state.loading.value).toBe(false);
    scope.stop();
  });

  it('falls back to the localized message when the failure carries no message', async () => {
    mocks.getAuditLog.mockRejectedValue({ status: 500 });
    const { state, scope } = setup(true);
    await flushPromises();

    expect(state.error.value).toBe('Failed to load recent activity');
    scope.stop();
  });

  it('keeps loading while a newer request is pending when an older one settles', async () => {
    const older = deferred<{ entries: unknown[] }>();
    const newer = deferred<{ entries: unknown[] }>();
    mocks.getAuditLog.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const { state, scope } = setup(true);

    const refreshed = state.refresh();
    older.resolve({ entries: [entry('old')] });
    await flushPromises();

    expect(state.loading.value).toBe(true);
    expect(state.entries.value).toEqual([]);

    newer.resolve({ entries: [entry('new')] });
    await refreshed;
    expect(state.loading.value).toBe(false);
    expect(state.entries.value[0]).toMatchObject({ id: 'new' });
    scope.stop();
  });

  it('keeps a failed older request from clearing loading for a newer one', async () => {
    const older = deferred<{ entries: unknown[] }>();
    const newer = deferred<{ entries: unknown[] }>();
    mocks.getAuditLog.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const { state, scope } = setup(true);

    const refreshed = state.refresh();
    older.reject(new Error('stale failure'));
    await flushPromises();

    expect(state.error.value).toBeNull();
    expect(state.loading.value).toBe(true);
    newer.resolve({ entries: [entry('new')] });
    await refreshed;
    scope.stop();
  });

  it('drops a response that was in flight before the widget was disabled and re-enabled', async () => {
    const stale = deferred<{ entries: unknown[] }>();
    const fresh = deferred<{ entries: unknown[] }>();
    mocks.getAuditLog.mockReset();
    mocks.getAuditLog.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
    const { flag, state, scope } = setup(true);

    flag.value = false;
    await flushPromises();
    flag.value = true;
    await flushPromises();
    expect(mocks.getAuditLog).toHaveBeenCalledTimes(2);

    stale.resolve({ entries: [entry('stale')] });
    await flushPromises();
    expect(state.entries.value).toEqual([]);
    expect(state.loading.value).toBe(true);

    fresh.resolve({ entries: [entry('fresh')] });
    await flushPromises();
    expect(state.entries.value[0]).toMatchObject({ id: 'fresh' });
    expect(state.loading.value).toBe(false);
    scope.stop();
  });

  it('drops a response that lands after the widget was disabled', async () => {
    const stale = deferred<{ entries: unknown[] }>();
    mocks.getAuditLog.mockReset();
    mocks.getAuditLog.mockReturnValueOnce(stale.promise);
    const { flag, state, scope } = setup(true);

    flag.value = false;
    await flushPromises();
    stale.resolve({ entries: [entry('stale')] });
    await flushPromises();

    expect(state.entries.value).toEqual([]);
    scope.stop();
  });
});
