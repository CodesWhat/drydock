import { effectScope, nextTick } from 'vue';
import {
  LOG_AUTO_FETCH_INTERVALS,
  useAutoFetchLogs,
  useLogViewport,
} from '@/composables/useLogViewerBehavior';

function scrolled(scrollTop: number) {
  return { scrollTop, scrollHeight: 500, clientHeight: 200 } as unknown as HTMLElement;
}

describe('useLogViewport mutant kills', () => {
  it('stays blocked when exactly 30px from the bottom', () => {
    const { logContainer, scrollBlocked, handleLogScroll } = useLogViewport();
    logContainer.value = scrolled(270);
    handleLogScroll();
    expect(scrollBlocked.value).toBe(true);
  });

  it('unblocks when 29px from the bottom', () => {
    const { logContainer, scrollBlocked, handleLogScroll } = useLogViewport();
    logContainer.value = scrolled(271);
    handleLogScroll();
    expect(scrollBlocked.value).toBe(false);
  });
});

describe('LOG_AUTO_FETCH_INTERVALS mutant kills', () => {
  it('lists the interval options in order', () => {
    expect(LOG_AUTO_FETCH_INTERVALS).toEqual([
      { label: 'Off', value: 0 },
      { label: '2s', value: 2000 },
      { label: '5s', value: 5000 },
      { label: '10s', value: 10000 },
      { label: '30s', value: 30000 },
    ]);
  });
});

describe('useAutoFetchLogs mutant kills', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup() {
    const fetchFn = vi.fn().mockResolvedValue(undefined);
    const scrollToBottom = vi.fn();
    const scrollBlocked = { value: false } as never;
    const scope = effectScope();
    const result = scope.run(() => useAutoFetchLogs({ fetchFn, scrollToBottom, scrollBlocked }))!;
    return { fetchFn, scrollToBottom, scope, ...result };
  }

  it('only clears a previous timer when one exists', async () => {
    const { autoFetchInterval, scope } = setup();
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');

    autoFetchInterval.value = 2000;
    await nextTick();
    expect(clearSpy).not.toHaveBeenCalled();

    autoFetchInterval.value = 5000;
    await nextTick();
    expect(clearSpy).toHaveBeenCalledTimes(1);

    scope.stop();
  });

  it('only clears the timer on stop when one exists', async () => {
    const { autoFetchInterval, scope } = setup();
    autoFetchInterval.value = 2000;
    await nextTick();
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');

    autoFetchInterval.value = 0;
    await nextTick();
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // Already stopped: disposing must not clear again.
    scope.stop();
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });

  it('stops polling when the scope is disposed', async () => {
    const { autoFetchInterval, fetchFn, scope } = setup();
    autoFetchInterval.value = 2000;
    await nextTick();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    scope.stop();
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
