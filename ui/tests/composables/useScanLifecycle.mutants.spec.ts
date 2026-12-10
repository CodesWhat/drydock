import { watch } from 'vue';
import { _resetScanLifecycleStateForTests, useScanLifecycle } from '@/composables/useScanLifecycle';

function dispatchStarted(detail: unknown) {
  globalThis.dispatchEvent(new CustomEvent('dd:sse-scan-started', { detail }));
}

function dispatchCompleted(detail: unknown) {
  globalThis.dispatchEvent(new CustomEvent('dd:sse-scan-completed', { detail }));
}

describe('useScanLifecycle (mutation pins)', () => {
  beforeEach(() => {
    _resetScanLifecycleStateForTests();
    vi.useFakeTimers();
  });

  afterEach(() => {
    _resetScanLifecycleStateForTests();
    vi.useRealTimers();
  });

  it('does not replace the in-flight set when a scan that is already running starts again', () => {
    const { scansInFlight, markScanStarted } = useScanLifecycle();
    markScanStarted('c1');
    const changes = vi.fn();
    const stop = watch(scansInFlight, changes, { flush: 'sync' });

    markScanStarted('c1');

    expect(changes).not.toHaveBeenCalled();
    expect(scansInFlight.value.size).toBe(1);
    stop();
  });

  it('does not replace the in-flight set when completing a scan that is not running', () => {
    const { scansInFlight, markScanStarted, markScanCompleted } = useScanLifecycle();
    markScanStarted('c1');
    const changes = vi.fn();
    const stop = watch(scansInFlight, changes, { flush: 'sync' });

    markScanCompleted('other');

    expect(changes).not.toHaveBeenCalled();
    expect(scansInFlight.value.has('c1')).toBe(true);
    stop();
  });

  it('replaces the in-flight set when a scan really starts and completes', () => {
    const { scansInFlight, markScanStarted, markScanCompleted } = useScanLifecycle();
    const changes = vi.fn();
    const stop = watch(scansInFlight, changes, { flush: 'sync' });

    markScanStarted('c1');
    expect(changes).toHaveBeenCalledTimes(1);
    markScanCompleted('c1');
    expect(changes).toHaveBeenCalledTimes(2);
    expect(scansInFlight.value.size).toBe(0);
    stop();
  });

  it('ignores scan events whose container id is not a string', () => {
    const { scansInFlight, isScanInFlight } = useScanLifecycle();

    dispatchStarted({ containerId: 42 });
    dispatchStarted({ containerId: { id: 'c1' } });
    dispatchStarted({ containerId: true });

    expect(scansInFlight.value.size).toBe(0);
    expect(isScanInFlight(42 as unknown as string)).toBe(false);
  });

  it('ignores scan events without a usable detail payload and does not throw from the listener', () => {
    const { scansInFlight } = useScanLifecycle();
    const onError = vi.fn((event: ErrorEvent) => event.preventDefault());
    globalThis.addEventListener('error', onError);

    dispatchStarted(null);
    dispatchStarted(undefined);
    dispatchStarted('c1');
    dispatchCompleted(null);
    dispatchStarted({ containerId: '' });

    globalThis.removeEventListener('error', onError);
    expect(onError).not.toHaveBeenCalled();
    expect(scansInFlight.value.size).toBe(0);
  });

  it('the test reset hook cancels pending timeouts so they cannot complete a later scan', () => {
    const { isScanInFlight, markScanStarted } = useScanLifecycle();
    markScanStarted('c1');
    vi.advanceTimersByTime(60_000);

    _resetScanLifecycleStateForTests();
    expect(isScanInFlight('c1')).toBe(false);
    markScanStarted('c1');
    vi.advanceTimersByTime(60_000);

    // The first scan's 120s timer would fire here if the reset left it pending.
    expect(isScanInFlight('c1')).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(isScanInFlight('c1')).toBe(false);
  });
});
