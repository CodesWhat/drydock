import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope, nextTick, ref } from 'vue';
import { useEventStreamStore } from '@/stores/eventStream';
import { useDashboardOperationsHistory } from '@/views/dashboard/useDashboardOperationsHistory';

const mocks = vi.hoisted(() => ({ getOperationsSummary: vi.fn() }));

vi.mock('@/services/operations', () => ({ getOperationsSummary: mocks.getOperationsSummary }));

function summary(range: string) {
  return {
    range,
    from: '2026-12-09T00:00:00.000Z',
    to: '2026-12-15T10:00:00.000Z',
    days: [],
    totals: { applied: 1, failed: 0, rolledBack: 0 },
  };
}

function setup(enabled = true) {
  const flag = ref(enabled);
  const scope = effectScope();
  const state = scope.run(() => useDashboardOperationsHistory({ enabled: flag }))!;
  return { flag, scope, state };
}

describe('useDashboardOperationsHistory', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    vi.resetAllMocks();
    mocks.getOperationsSummary.mockImplementation(async (range: string) => summary(range));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not fetch while the widget is hidden', async () => {
    const { scope } = setup(false);
    await flushPromises();

    expect(mocks.getOperationsSummary).not.toHaveBeenCalled();
    scope.stop();
  });

  it('fetches the 30d window once enabled', async () => {
    const { flag, scope, state } = setup(false);

    flag.value = true;
    await nextTick();
    await flushPromises();

    expect(mocks.getOperationsSummary).toHaveBeenCalledWith('30d');
    expect(state.summary.value?.range).toBe('30d');
    expect(state.error.value).toBeNull();
    scope.stop();
  });

  it('refetches when the range changes', async () => {
    const { scope, state } = setup();
    await flushPromises();

    state.range.value = '7d';
    await nextTick();
    await flushPromises();

    expect(mocks.getOperationsSummary).toHaveBeenLastCalledWith('7d');
    expect(state.summary.value?.range).toBe('7d');
    scope.stop();
  });

  it('refreshes after an update finishes, debounced', async () => {
    const { scope } = setup();
    await flushPromises();
    mocks.getOperationsSummary.mockClear();

    useEventStreamStore().publish('update-applied');
    useEventStreamStore().publish('update-failed');
    await vi.advanceTimersByTimeAsync(1_100);

    expect(mocks.getOperationsSummary).toHaveBeenCalledTimes(1);
    scope.stop();
  });

  it('surfaces a load failure and stops listening when disabled', async () => {
    mocks.getOperationsSummary.mockRejectedValue(new Error('nope'));
    const { flag, scope, state } = setup();
    await flushPromises();

    expect(state.error.value).toBe('nope');
    expect(state.loading.value).toBe(false);

    flag.value = false;
    await nextTick();
    mocks.getOperationsSummary.mockClear();
    window.dispatchEvent(new Event('dd:sse-connected'));
    await vi.advanceTimersByTimeAsync(1_100);

    expect(mocks.getOperationsSummary).not.toHaveBeenCalled();
    scope.stop();
  });
});
