import {
  CONNECTIVITY_PROBE_INTERVAL_MS,
  GatewayUnavailableError,
  installConnectivityMonitor,
  useConnectivity,
} from '@/composables/useConnectivity';
import { readLastKnown, saveLastKnown } from '@/utils/last-known';

function setOnline(value: boolean) {
  Object.defineProperty(globalThis.navigator, 'onLine', { value, configurable: true });
}

function proxyError(status: number): Response {
  return new Response('<html>bad gateway</html>', {
    status,
    headers: { 'content-type': 'text/html' },
  });
}

describe('useConnectivity mutants', () => {
  let uninstall: (() => void) | undefined;
  let baseFetch: ReturnType<typeof vi.fn>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-15T00:00:00Z'));
    localStorage.clear();
    baseFetch = vi.fn().mockResolvedValue({ status: 200 });
    globalThis.fetch = baseFetch as unknown as typeof fetch;
    setOnline(true);
    uninstall = installConnectivityMonitor();
    const c = useConnectivity();
    c.markServerReachable();
    globalThis.dispatchEvent(new Event('online'));
    baseFetch.mockClear();
  });

  afterEach(() => {
    uninstall?.();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    setOnline(true);
  });

  it('GatewayUnavailableError carries the status in its message and name', () => {
    const error = new GatewayUnavailableError(503);
    expect(error.message).toBe('Server unavailable (503)');
    expect(error.name).toBe('GatewayUnavailableError');
    expect(error.status).toBe(503);
    expect(error).toBeInstanceOf(TypeError);
  });

  it('keeps the oldest last-known timestamp', () => {
    const c = useConnectivity();
    expect(c.lastKnownAt.value).toBeNull();
    c.noteLastKnownServed(200);
    expect(c.lastKnownAt.value).toBe(200);
    c.noteLastKnownServed(300);
    expect(c.lastKnownAt.value).toBe(200);
    c.noteLastKnownServed(100);
    expect(c.lastKnownAt.value).toBe(100);
  });

  it('passes through a request whose url cannot be parsed', async () => {
    const response = { status: 200 };
    baseFetch.mockResolvedValueOnce(response);
    await expect(globalThis.fetch('http://[')).resolves.toBe(response);
    expect(baseFetch).toHaveBeenCalledWith('http://[', undefined);
  });

  it('confirms a gateway failure with a credentialed probe request', async () => {
    baseFetch.mockResolvedValueOnce(proxyError(503)).mockResolvedValueOnce(proxyError(503));
    await expect(globalThis.fetch('/api/v1/containers')).rejects.toBeInstanceOf(
      GatewayUnavailableError,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(baseFetch).toHaveBeenNthCalledWith(2, '/api/v1/auth/status', {
      credentials: 'include',
    });
    expect(useConnectivity().status.value).toBe('server-unreachable');
  });

  it('marks the server unreachable when the confirming request throws', async () => {
    baseFetch
      .mockResolvedValueOnce(proxyError(502))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(globalThis.fetch('/api/v1/containers')).rejects.toBeInstanceOf(
      GatewayUnavailableError,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(useConnectivity().status.value).toBe('server-unreachable');
  });

  it('allows a new confirmation after the previous one finished', async () => {
    baseFetch
      .mockResolvedValueOnce(proxyError(502))
      .mockRejectedValueOnce(new TypeError('down'))
      .mockResolvedValueOnce(proxyError(502))
      .mockRejectedValueOnce(new TypeError('down'));
    await expect(globalThis.fetch('/api/v1/a')).rejects.toBeInstanceOf(GatewayUnavailableError);
    await vi.advanceTimersByTimeAsync(0);
    await expect(globalThis.fetch('/api/v1/b')).rejects.toBeInstanceOf(GatewayUnavailableError);
    await vi.advanceTimersByTimeAsync(0);
    expect(baseFetch).toHaveBeenCalledTimes(4);
    expect(baseFetch).toHaveBeenNthCalledWith(4, '/api/v1/auth/status', {
      credentials: 'include',
    });
  });

  it('only wipes the last-known store on a 401', async () => {
    saveLastKnown('containers', [{ id: 'a' }]);
    baseFetch.mockResolvedValueOnce({ status: 200 });
    await globalThis.fetch('/api/v1/containers');
    expect(readLastKnown('containers')).toBeDefined();
    baseFetch.mockResolvedValueOnce({ status: 401 });
    await globalThis.fetch('/api/v1/containers');
    expect(readLastKnown('containers')).toBeUndefined();
  });

  it('probes on the interval with credentials and not while the timer is stopped', async () => {
    const c = useConnectivity();
    c.markServerUnreachable();
    await vi.advanceTimersByTimeAsync(CONNECTIVITY_PROBE_INTERVAL_MS - 1);
    expect(baseFetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(baseFetch).toHaveBeenCalledWith('/api/v1/auth/status', { credentials: 'include' });

    c.markServerReachable();
    baseFetch.mockClear();
    await vi.advanceTimersByTimeAsync(CONNECTIVITY_PROBE_INTERVAL_MS * 3);
    expect(baseFetch).not.toHaveBeenCalled();
  });

  it('does not start a second probe timer when the status changes again while probing', async () => {
    const c = useConnectivity();
    baseFetch.mockRejectedValue(new TypeError('down'));
    c.markServerUnreachable();
    globalThis.dispatchEvent(new Event('offline'));
    expect(c.status.value).toBe('offline');
    globalThis.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(c.status.value).toBe('server-unreachable');
    baseFetch.mockClear();
    await vi.advanceTimersByTimeAsync(CONNECTIVITY_PROBE_INTERVAL_MS);
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it('dispatches the resync event synchronously on recovery, with its detail', () => {
    const c = useConnectivity();
    c.markServerUnreachable();
    const listener = vi.fn();
    globalThis.addEventListener('dd:sse-resync-required', listener);
    try {
      c.noteLastKnownServed(5);
      c.markServerReachable();
      expect(listener).toHaveBeenCalledTimes(1);
      expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({ reason: 'reconnect' });
      expect(c.lastKnownAt.value).toBeNull();
    } finally {
      globalThis.removeEventListener('dd:sse-resync-required', listener);
    }
  });

  it('starts probing synchronously when the server becomes unreachable', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    useConnectivity().markServerUnreachable();
    expect(setIntervalSpy).toHaveBeenCalledWith(
      expect.any(Function),
      CONNECTIVITY_PROBE_INTERVAL_MS,
    );
    setIntervalSpy.mockRestore();
  });

  it('stops listening to browser events and restores fetch on uninstall', () => {
    const c = useConnectivity();
    const wrapped = globalThis.fetch;
    expect(wrapped).not.toBe(baseFetch);
    uninstall?.();
    uninstall = undefined;
    expect(globalThis.fetch).toBe(baseFetch);

    globalThis.dispatchEvent(new Event('offline'));
    expect(c.status.value).toBe('online');

    // Put the singleton back into a known state for the next test.
    uninstall = installConnectivityMonitor();
    globalThis.dispatchEvent(new Event('offline'));
    uninstall();
    uninstall = undefined;
    globalThis.dispatchEvent(new Event('online'));
    expect(c.status.value).toBe('offline');

    uninstall = installConnectivityMonitor();
    globalThis.dispatchEvent(new Event('online'));
    expect(c.status.value).toBe('online');
  });

  describe('initial module state', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    async function freshStatus() {
      vi.resetModules();
      const mod = await import('@/composables/useConnectivity');
      return mod.useConnectivity().status.value;
    }

    it('starts online and reachable when the browser reports online', async () => {
      setOnline(true);
      expect(await freshStatus()).toBe('online');
    });

    it('starts offline when the browser reports offline', async () => {
      setOnline(false);
      expect(await freshStatus()).toBe('offline');
    });

    it('starts online when there is no navigator at all', async () => {
      vi.stubGlobal('navigator', undefined);
      expect(await freshStatus()).toBe('online');
    });
  });
});
