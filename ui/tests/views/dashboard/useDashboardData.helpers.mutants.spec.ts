import { computed, ref } from 'vue';
import {
  createMaintenanceCountdownController,
  createRealtimeRefreshScheduler,
} from '@/views/dashboard/useDashboardData.helpers';

function makeScheduler() {
  const refreshSummary = vi.fn();
  const refreshFullLive = vi.fn();
  const refreshFull = vi.fn();
  const scheduler = createRealtimeRefreshScheduler({
    debounceMs: 100,
    refreshSummary,
    refreshFullLive,
    refreshFull,
  });
  return { scheduler, refreshSummary, refreshFullLive, refreshFull };
}

describe('createRealtimeRefreshScheduler mutants', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('runs only the summary refresh for summary requests', () => {
    const { scheduler, refreshSummary, refreshFullLive, refreshFull } = makeScheduler();
    scheduler.schedule('summary');
    vi.advanceTimersByTime(99);
    expect(refreshSummary).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refreshSummary).toHaveBeenCalledTimes(1);
    expect(refreshFullLive).not.toHaveBeenCalled();
    expect(refreshFull).not.toHaveBeenCalled();
  });

  it('escalates summary -> full-live -> full and never downgrades', () => {
    const a = makeScheduler();
    a.scheduler.schedule('summary');
    a.scheduler.schedule('full-live');
    vi.advanceTimersByTime(100);
    expect(a.refreshFullLive).toHaveBeenCalledTimes(1);
    expect(a.refreshSummary).not.toHaveBeenCalled();
    expect(a.refreshFull).not.toHaveBeenCalled();

    const b = makeScheduler();
    b.scheduler.schedule('full-live');
    b.scheduler.schedule('summary');
    vi.advanceTimersByTime(100);
    expect(b.refreshFullLive).toHaveBeenCalledTimes(1);
    expect(b.refreshSummary).not.toHaveBeenCalled();

    const c = makeScheduler();
    c.scheduler.schedule('full');
    c.scheduler.schedule('summary');
    c.scheduler.schedule('full-live');
    vi.advanceTimersByTime(100);
    expect(c.refreshFull).toHaveBeenCalledTimes(1);
    expect(c.refreshFullLive).not.toHaveBeenCalled();
    expect(c.refreshSummary).not.toHaveBeenCalled();

    const d = makeScheduler();
    d.scheduler.schedule('summary');
    d.scheduler.schedule('full');
    vi.advanceTimersByTime(100);
    expect(d.refreshFull).toHaveBeenCalledTimes(1);
    expect(d.refreshFullLive).not.toHaveBeenCalled();
  });

  it('falls back to refreshFull for full-live when no live refresh is given', () => {
    const refreshFull = vi.fn();
    const scheduler = createRealtimeRefreshScheduler({ debounceMs: 10, refreshFull });
    scheduler.schedule('full-live');
    vi.advanceTimersByTime(10);
    expect(refreshFull).toHaveBeenCalledTimes(1);
  });

  it('tolerates a missing summary refresh', () => {
    const refreshFull = vi.fn();
    const scheduler = createRealtimeRefreshScheduler({ debounceMs: 10, refreshFull });
    scheduler.schedule('summary');
    expect(() => vi.advanceTimersByTime(10)).not.toThrow();
    expect(refreshFull).not.toHaveBeenCalled();
  });

  it('debounces: a second schedule cancels the first timer and restarts the wait', () => {
    const { scheduler, refreshSummary } = makeScheduler();
    scheduler.schedule('summary');
    vi.advanceTimersByTime(60);
    scheduler.schedule('summary');
    vi.advanceTimersByTime(60);
    expect(refreshSummary).not.toHaveBeenCalled();
    vi.advanceTimersByTime(40);
    expect(refreshSummary).toHaveBeenCalledTimes(1);
  });

  it('clears the previous timer via the injected clearTimeoutFn only when one is pending', () => {
    const setTimeoutFn = vi.fn(() => 7 as unknown as ReturnType<typeof setTimeout>);
    const clearTimeoutFn = vi.fn();
    const scheduler = createRealtimeRefreshScheduler({
      debounceMs: 5,
      refreshFull: vi.fn(),
      setTimeoutFn: setTimeoutFn as unknown as typeof setTimeout,
      clearTimeoutFn,
    });
    scheduler.schedule('summary');
    expect(clearTimeoutFn).not.toHaveBeenCalled();
    scheduler.schedule('summary');
    expect(clearTimeoutFn).toHaveBeenCalledTimes(1);
    expect(clearTimeoutFn).toHaveBeenCalledWith(7);
  });

  it('resets the scheduled mode after firing so the next run starts at summary', () => {
    const { scheduler, refreshSummary, refreshFull } = makeScheduler();
    scheduler.schedule('full');
    vi.advanceTimersByTime(100);
    expect(refreshFull).toHaveBeenCalledTimes(1);
    scheduler.schedule('summary');
    vi.advanceTimersByTime(100);
    expect(refreshSummary).toHaveBeenCalledTimes(1);
    expect(refreshFull).toHaveBeenCalledTimes(1);
  });

  it('dispose cancels the pending timer and forgets the mode', () => {
    const { scheduler, refreshSummary, refreshFull } = makeScheduler();
    scheduler.schedule('full');
    scheduler.dispose();
    vi.advanceTimersByTime(500);
    expect(refreshFull).not.toHaveBeenCalled();

    scheduler.schedule('summary');
    vi.advanceTimersByTime(100);
    expect(refreshSummary).toHaveBeenCalledTimes(1);
    expect(refreshFull).not.toHaveBeenCalled();
  });

  it('dispose without a pending timer does not call clearTimeoutFn', () => {
    const clearTimeoutFn = vi.fn();
    const scheduler = createRealtimeRefreshScheduler({
      debounceMs: 5,
      refreshFull: vi.fn(),
      clearTimeoutFn,
    });
    scheduler.dispose();
    expect(clearTimeoutFn).not.toHaveBeenCalled();
  });

  it('dispose after the timer fired does not clear again', () => {
    const clearTimeoutFn = vi.fn();
    const scheduler = createRealtimeRefreshScheduler({
      debounceMs: 5,
      refreshFull: vi.fn(),
      refreshSummary: vi.fn(),
      clearTimeoutFn,
    });
    scheduler.schedule('summary');
    vi.advanceTimersByTime(5);
    scheduler.dispose();
    expect(clearTimeoutFn).not.toHaveBeenCalled();
  });
});

describe('createMaintenanceCountdownController mutants', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(initialHasWindows = true, initialVisible = true) {
    const has = ref(initialHasWindows);
    const now = ref(0);
    let visible = initialVisible;
    let clock = 1000;
    const controller = createMaintenanceCountdownController({
      hasMaintenanceWindows: computed(() => has.value),
      maintenanceCountdownNow: now,
      isPageVisible: () => visible,
      nowFn: () => clock,
    });
    return {
      controller,
      has,
      now,
      setVisible: (v: boolean) => {
        visible = v;
      },
      setClock: (v: number) => {
        clock = v;
      },
    };
  }

  it('sets the clock immediately and refreshes it every 30 seconds', () => {
    const { controller, now, setClock } = setup();
    controller.sync();
    expect(now.value).toBe(1000);

    setClock(2000);
    vi.advanceTimersByTime(29_999);
    expect(now.value).toBe(1000);
    vi.advanceTimersByTime(1);
    expect(now.value).toBe(2000);

    setClock(3000);
    vi.advanceTimersByTime(30_000);
    expect(now.value).toBe(3000);
    controller.dispose();
  });

  it('does not start a second interval when already running, but still refreshes the clock', () => {
    const setIntervalFn = vi.fn(() => 1 as unknown as ReturnType<typeof setInterval>);
    const clearIntervalFn = vi.fn();
    const now = ref(0);
    let clock = 5;
    const controller = createMaintenanceCountdownController({
      hasMaintenanceWindows: computed(() => true),
      maintenanceCountdownNow: now,
      isPageVisible: () => true,
      nowFn: () => clock,
      setIntervalFn: setIntervalFn as unknown as typeof setInterval,
      clearIntervalFn,
    });
    controller.sync();
    clock = 9;
    controller.sync();
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
    expect(now.value).toBe(9);
  });

  it('stops when windows disappear or the page is hidden, and restarts after', () => {
    const { controller, has, now, setVisible, setClock } = setup();
    controller.sync();
    has.value = false;
    controller.sync();
    setClock(5000);
    vi.advanceTimersByTime(60_000);
    expect(now.value).toBe(1000);

    has.value = true;
    setVisible(false);
    controller.sync();
    vi.advanceTimersByTime(60_000);
    expect(now.value).toBe(1000);

    setVisible(true);
    controller.sync();
    expect(now.value).toBe(5000);
    setClock(6000);
    vi.advanceTimersByTime(30_000);
    expect(now.value).toBe(6000);
    controller.dispose();
  });

  it('never starts the timer or touches the clock when sync is not allowed', () => {
    const setIntervalFn = vi.fn();
    const now = ref(-1);
    const controller = createMaintenanceCountdownController({
      hasMaintenanceWindows: computed(() => false),
      maintenanceCountdownNow: now,
      isPageVisible: () => true,
      nowFn: () => 42,
      setIntervalFn: setIntervalFn as unknown as typeof setInterval,
    });
    controller.sync();
    expect(setIntervalFn).not.toHaveBeenCalled();
    expect(now.value).toBe(-1);
  });

  it('dispose clears the running interval exactly once', () => {
    const clearIntervalFn = vi.fn();
    const handle = 3 as unknown as ReturnType<typeof setInterval>;
    const controller = createMaintenanceCountdownController({
      hasMaintenanceWindows: computed(() => true),
      maintenanceCountdownNow: ref(0),
      isPageVisible: () => true,
      nowFn: () => 1,
      setIntervalFn: (() => handle) as unknown as typeof setInterval,
      clearIntervalFn,
    });
    controller.dispose();
    expect(clearIntervalFn).not.toHaveBeenCalled();
    controller.sync();
    controller.dispose();
    expect(clearIntervalFn).toHaveBeenCalledTimes(1);
    expect(clearIntervalFn).toHaveBeenCalledWith(handle);
    controller.dispose();
    expect(clearIntervalFn).toHaveBeenCalledTimes(1);
  });

  it('the interval callback uses the injected clock', () => {
    const { controller, now, setClock } = setup();
    controller.sync();
    setClock(777);
    vi.advanceTimersByTime(30_000);
    expect(now.value).toBe(777);
    controller.dispose();
  });
});
