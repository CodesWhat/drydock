import { setupDockerWatcherContainerSuite } from './Docker.containers.test.helpers.js';

// #1946: the settle timer used to ask for a full scan, which coalesced into a full follow-up and
// sent every registry request a second time right after the startup scan. These drive the real
// single-flight orchestration (no watchFromCron mock) and assert what actually gets checked.
describe('Docker Watcher discovery-settle follow-up scope (#1946)', () => {
  let docker;
  let mockDockerApi;
  let hStoreContainer: any;
  let hEvent: any;
  let hPrometheus: any;

  setupDockerWatcherContainerSuite((state) => {
    docker = state.docker;
    mockDockerApi = state.mockDockerApi;
  });

  const known = { Id: 'known', Labels: { 'dd.watch': 'true' }, Names: ['/known'] };
  const summary = (id: string) => ({ Id: id, Labels: { 'dd.watch': 'true' }, Names: [`/${id}`] });
  const settleRequest = { reason: 'discovery-settle', scope: 'pending-discoveries' } as const;

  const watchedIds = () =>
    docker.watchContainer.mock.calls.map(([container]: [{ id: string }]) => container.id);

  // Lets the fire-and-forget follow-up that runs once a scan settles run to completion.
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
  };

  // Holds the first watchContainer() call open so the startup scan stays in flight.
  let releaseScan: () => void;

  beforeEach(async () => {
    hStoreContainer = await import('../../../store/container.js');
    hEvent = await import('../../../event/index.js');
    hPrometheus = await import('../../../prometheus/watcher.js');
    vi.useFakeTimers();
    hStoreContainer.getContainers.mockReturnValue([
      { id: 'known', name: 'known', watcher: 'test' },
    ]);
    docker.addImageDetailsToContainer = vi
      .fn()
      .mockImplementation((container) =>
        Promise.resolve({ id: container.Id, name: container.Names?.[0]?.replace(/^\//, '') }),
      );
    const gate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    let firstCall = true;
    docker.watchContainer = vi.fn().mockImplementation(async (container) => {
      if (firstCall) {
        firstCall = false;
        await gate;
      }
      return { container, changed: false };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function registerWatcher(extraConfiguration: Record<string, unknown> = {}) {
    await docker.register('watcher', 'docker', 'test', {
      discoverysettlems: 30_000,
      watchevents: false,
      ...extraConfiguration,
    });
    clearTimeout(docker.watchCronTimeout);
    // init() seeds the controller-local ids with a listContainers() call of its own.
    mockDockerApi.listContainers.mockClear();
    docker.log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  }

  test('a new container the startup scan held back gets a follow-up for it alone, not a full rescan', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();

    const startup = docker.watchFromCron({ reason: 'startup' });
    await flush();
    expect(docker.pendingDiscoveries.has('new-a')).toBe(true);
    expect(docker.pendingDiscoverySettleTimeout).toBeDefined();

    // The settle timer fires while the startup scan is still checking the fleet.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(docker.log.info).toHaveBeenCalledWith(
      expect.stringContaining(
        'Cron scan requested (discovery-settle) while one is already running - checking only the containers it did not cover once it finishes',
      ),
    );
    expect(docker.cronWatchRescanRequested).toBe(false);

    releaseScan();
    await startup;
    await flush();

    // known is checked once (by the startup scan); new-a once (by the targeted follow-up).
    expect(watchedIds()).toEqual(['known', 'new-a']);
    expect(mockDockerApi.listContainers).toHaveBeenCalledTimes(2);
    expect(docker.addImageDetailsToContainer).toHaveBeenCalledTimes(2);
    expect(docker.pendingDiscoveries.size).toBe(0);
    expect(docker.cronWatchInFlight).toBeUndefined();
  });

  test('the targeted follow-up neither prunes the store nor emits the authoritative snapshot', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();
    docker.lastScanIncomplete = false;

    const startup = docker.watchFromCron({ reason: 'startup' });
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    releaseScan();
    await startup;
    await flush();

    expect(watchedIds()).toContain('new-a');
    // The startup scan emitted its snapshot and set the gauge once; the follow-up added neither.
    expect(hEvent.emitWatcherSnapshot).toHaveBeenCalledTimes(1);
    expect(hPrometheus.getWatchContainerGauge().set).toHaveBeenCalledTimes(1);
    expect(hStoreContainer.deleteContainer).not.toHaveBeenCalled();
    expect(docker.lastScanIncomplete).toBe(false);
    // Its reports still go out, for the new container only.
    expect(hEvent.emitContainerReports).toHaveBeenLastCalledWith([
      expect.objectContaining({ container: expect.objectContaining({ id: 'new-a' }) }),
    ]);
  });

  test('several new containers get one targeted follow-up for exactly those', async () => {
    mockDockerApi.listContainers.mockResolvedValue([
      known,
      summary('new-a'),
      summary('new-b'),
      summary('new-c'),
    ]);
    await registerWatcher();

    const startup = docker.watchFromCron({ reason: 'startup' });
    await flush();
    expect([...docker.pendingDiscoveries.keys()].sort()).toEqual(['new-a', 'new-b', 'new-c']);
    await vi.advanceTimersByTimeAsync(30_000);
    releaseScan();
    await startup;
    await flush();

    expect(watchedIds()).toEqual(['known', 'new-a', 'new-b', 'new-c']);
    expect(mockDockerApi.listContainers).toHaveBeenCalledTimes(2);
    expect(docker.addImageDetailsToContainer.mock.calls.map(([c]) => c.Id)).toEqual([
      'known',
      'new-a',
      'new-b',
      'new-c',
    ]);
  });

  test('a container the running scan already registered is not checked again', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();

    // new-a is first seen, then the scan that starts after its window registers it.
    await docker.getContainers();
    expect(docker.pendingDiscoveries.has('new-a')).toBe(true);
    clearTimeout(docker.pendingDiscoverySettleTimeout);
    await vi.advanceTimersByTimeAsync(31_000);
    mockDockerApi.listContainers.mockClear();
    docker.addImageDetailsToContainer.mockClear();

    const startup = docker.watchFromCron({ reason: 'startup' });
    await flush();
    expect(docker.pendingDiscoveries.size).toBe(0);

    // A settle request from before the scan began lands while it is still running.
    void docker.watchFromCron(settleRequest);
    expect(docker.cronWatchPendingDiscoveryRequested).toBe(true);

    releaseScan();
    await startup;
    await flush();

    expect(watchedIds()).toEqual(['known', 'new-a']);
    expect(mockDockerApi.listContainers).toHaveBeenCalledTimes(1);
    expect(docker.addImageDetailsToContainer).toHaveBeenCalledTimes(2);
    expect(docker.cronWatchPendingDiscoveryRequested).toBe(false);
    expect(docker.cronWatchInFlight).toBeUndefined();
  });

  test('runs nothing when a settle request finds nothing left to check', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known]);
    await registerWatcher();

    const result = await docker.watchFromCron(settleRequest);

    expect(result).toEqual([]);
    expect(mockDockerApi.listContainers).not.toHaveBeenCalled();
    expect(docker.watchContainer).not.toHaveBeenCalled();
    expect(docker.log.info).not.toHaveBeenCalledWith(expect.stringContaining('Cron started'));
  });

  test('still checks the new containers when a settle request finds no scan running', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();
    releaseScan();

    await docker.getContainers();
    await vi.advanceTimersByTimeAsync(30_000);
    await flush();

    // The settle timer ran the scan itself: new-a alone, with known left out.
    expect(watchedIds()).toEqual(['new-a']);
    expect(docker.log.info).toHaveBeenCalledWith(
      expect.stringContaining('reason: discovery-settle'),
    );
    expect(docker.pendingDiscoveries.size).toBe(0);
  });

  test('a container first seen by the targeted pass goes through its own settling window', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();

    const startup = docker.watchFromCron({ reason: 'startup' });
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a'), summary('late')]);
    releaseScan();
    await startup;
    await flush();

    expect(watchedIds()).toEqual(['known', 'new-a']);
    expect(docker.pendingDiscoveries.has('late')).toBe(true);
    expect(docker.pendingDiscoverySettleTimeout).toBeDefined();

    // Its own window elapses and it is checked alone, still without a full rescan.
    hStoreContainer.getContainers.mockReturnValue([
      { id: 'known', name: 'known', watcher: 'test' },
      { id: 'new-a', name: 'new-a', watcher: 'test' },
    ]);
    await vi.advanceTimersByTimeAsync(30_000);
    await flush();
    expect(watchedIds()).toEqual(['known', 'new-a', 'late']);
    expect(docker.pendingDiscoveries.size).toBe(0);
  });

  test('re-arms the settle timer when a check finds the pending containers still inside their window', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();
    releaseScan();
    vi.spyOn(docker, 'watchFromCron').mockResolvedValue([]);
    await docker.getContainers();
    clearTimeout(docker.pendingDiscoverySettleTimeout);
    delete docker.pendingDiscoverySettleTimeout;

    expect(docker.hasSettledPendingDiscoveries()).toBe(false);
    expect(docker.pendingDiscoverySettleTimeout).toBeDefined();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(docker.hasSettledPendingDiscoveries()).toBe(true);
  });

  test('a cron request while a scan runs is still coalesced into one full follow-up', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();

    const startup = docker.watchFromCron({ reason: 'startup' });
    await flush();
    void docker.watchFromCron({ reason: 'schedule' });
    expect(docker.log.info).toHaveBeenCalledWith(
      expect.stringContaining(
        'Cron scan requested (schedule) while one is already running - coalescing into a single follow-up scan',
      ),
    );
    expect(docker.cronWatchRescanRequested).toBe(true);

    releaseScan();
    await startup;
    await flush();

    // Full rescan: the known container is checked again.
    expect(watchedIds().filter((id: string) => id === 'known')).toHaveLength(2);
    expect(mockDockerApi.listContainers).toHaveBeenCalledTimes(2);
  });

  test('behaves the same when docker events are enabled', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();
    const debounced = vi.fn();
    docker.watchCronDebounced = debounced;

    const startup = docker.watchFromCron({ reason: 'startup' });
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    releaseScan();
    await startup;
    await flush();

    expect(debounced).not.toHaveBeenCalled();
    expect(watchedIds()).toEqual(['known', 'new-a']);
  });

  test('watch() with pendingDiscoveriesOnly returns nothing and starts no scan when none has settled', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();
    releaseScan();
    await docker.getContainers();
    expect(docker.pendingDiscoveries.has('new-a')).toBe(true);

    const result = await docker.watch({ pendingDiscoveriesOnly: true });

    expect(result).toEqual([]);
    expect(hEvent.emitWatcherStart).not.toHaveBeenCalled();
    expect(docker.watchContainer).not.toHaveBeenCalled();
  });

  test('getContainers() with onlyContainerIds returns just those and skips the prune and the gauge', async () => {
    // ghost is in the store but not in Docker: a full pass inspects it to prune it.
    hStoreContainer.getContainers.mockReturnValue([
      { id: 'known', name: 'known', watcher: 'test' },
      { id: 'ghost', name: 'ghost', watcher: 'test' },
    ]);
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();
    releaseScan();

    const scoped = await docker.getContainers(undefined, {
      onlyContainerIds: new Set(['known']),
    });

    expect(scoped.map((container: { id: string }) => container.id)).toEqual(['known']);
    expect(mockDockerApi.getContainer).not.toHaveBeenCalled();
    expect(hPrometheus.getWatchContainerGauge().set).not.toHaveBeenCalled();

    await docker.getContainers();
    expect(mockDockerApi.getContainer).toHaveBeenCalledWith('ghost');
    expect(hPrometheus.getWatchContainerGauge().set).toHaveBeenCalledTimes(1);
  });

  test('a failed enumeration in the targeted pass does not flip lastScanIncomplete', async () => {
    mockDockerApi.listContainers.mockResolvedValue([known, summary('new-a')]);
    await registerWatcher();
    releaseScan();
    vi.spyOn(docker, 'watchFromCron').mockResolvedValue([]);
    await docker.getContainers();
    await vi.advanceTimersByTimeAsync(30_000);
    docker.lastScanIncomplete = false;
    mockDockerApi.listContainers.mockRejectedValue(new Error('socket hang up'));

    await docker.watch({ pendingDiscoveriesOnly: true });

    expect(docker.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Error when trying to get the list of the containers to watch'),
    );
    expect(docker.lastScanIncomplete).toBe(false);
    expect(hEvent.emitWatcherSnapshot).not.toHaveBeenCalled();
  });
});
