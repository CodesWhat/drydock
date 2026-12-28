import type { ContainerReport } from '../../../model/container.js';
import { isScanIncomplete } from '../../watch-outcome.js';
import type { CronWatchOrchestrationWatcher } from './docker-cron-watch.js';
import {
  getCronIntervalMs,
  resetCronWatchState,
  watchFromCronOrchestration,
} from './docker-cron-watch.js';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createWatcher(
  overrides: Partial<CronWatchOrchestrationWatcher> = {},
): CronWatchOrchestrationWatcher {
  return {
    type: 'docker',
    name: 'test',
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    },
    configuration: {
      cron: '0 * * * *',
    },
    isCronWatchInProgress: false,
    isWatcherDeregistered: false,
    scanGeneration: 0,
    cronRunGeneration: 0,
    maintenanceWindowWatchQueued: false,
    cronWatchInFlight: undefined,
    cronWatchRescanRequested: false,
    cronWatchRescanReason: undefined,
    cronWatchRescanIgnoreMaintenanceWindow: false,
    cronWatchPendingDiscoveryRequested: false,
    hasSettledPendingDiscoveries: vi.fn().mockReturnValue(true),
    ensureLogger: vi.fn(),
    isMaintenanceWindowOpen: vi.fn().mockReturnValue(true),
    queueMaintenanceWindowWatch: vi.fn(),
    clearMaintenanceWindowQueue: vi.fn(),
    announceMaintenanceWindowOpened: vi.fn().mockResolvedValue(undefined),
    watch: vi.fn().mockResolvedValue([]),
    getNextScheduledRunDate: vi.fn().mockReturnValue(undefined),
    ...overrides,
  };
}

describe('watchFromCronOrchestration', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('runs a scan and reports stats', async () => {
    const watcher = createWatcher({
      watch: vi
        .fn()
        .mockResolvedValue([
          { container: { updateAvailable: true, error: undefined } },
          { container: { updateAvailable: false, error: { message: 'x' } } },
        ] as unknown as ContainerReport[]),
    });

    const result = await watchFromCronOrchestration(watcher, { reason: 'schedule' });

    expect(result).toHaveLength(2);
    expect(watcher.log?.info).toHaveBeenCalledWith(
      expect.stringContaining('Cron started (0 * * * *, reason: schedule)'),
    );
    expect(watcher.log?.info).toHaveBeenCalledWith(
      expect.stringContaining('2 containers watched, 1 errors, 1 available updates'),
    );
  });

  test('resets isCronWatchInProgress after a normal scan settles', async () => {
    const watcher = createWatcher();

    await watchFromCronOrchestration(watcher);

    expect(watcher.isCronWatchInProgress).toBe(false);
  });

  // DR-72: a scan already inside watch() when the watcher is deregistered
  // must not resurrect isCronWatchInProgress on the torn-down watcher once it
  // settles. deregisterComponent() always bumps scanGeneration and sets
  // isWatcherDeregistered together (see Docker.ts); this simulates both, the
  // same way the real deregistration path does, by having the mocked watch()
  // do both before resolving (review finding #3's second required test).
  test('leaves isCronWatchInProgress untouched when the watcher is deregistered while watch() is in flight', async () => {
    const watcher = createWatcher({
      watch: vi.fn().mockImplementation(async () => {
        watcher.scanGeneration++;
        watcher.isWatcherDeregistered = true;
        return [];
      }),
    });

    await watchFromCronOrchestration(watcher);

    expect(watcher.isCronWatchInProgress).toBe(true);
  });

  test('returns an empty result and skips watch() when the logger is unavailable', async () => {
    const watcher = createWatcher({ log: {} });

    const result = await watchFromCronOrchestration(watcher);

    expect(result).toEqual([]);
    expect(watcher.watch).not.toHaveBeenCalled();
  });

  test('skips the scan and queues a watch outside the window under maintenancewindowscope=scan', async () => {
    const watcher = createWatcher({
      configuration: {
        cron: '0 * * * *',
        maintenancewindow: '0 2 * * *',
        maintenancewindowscope: 'scan',
      },
      isMaintenanceWindowOpen: vi.fn().mockReturnValue(false),
    });

    const result = await watchFromCronOrchestration(watcher);

    expect(result).toEqual([]);
    expect(watcher.queueMaintenanceWindowWatch).toHaveBeenCalled();
    expect(watcher.watch).not.toHaveBeenCalled();
  });

  test('runs the scan outside the window under maintenancewindowscope=install', async () => {
    const watcher = createWatcher({
      configuration: {
        cron: '0 * * * *',
        maintenancewindow: '0 2 * * *',
        maintenancewindowscope: 'install',
      },
      isMaintenanceWindowOpen: vi.fn().mockReturnValue(false),
    });

    await watchFromCronOrchestration(watcher);

    expect(watcher.watch).toHaveBeenCalled();
    expect(watcher.queueMaintenanceWindowWatch).not.toHaveBeenCalled();
    // The tick ran while the window was closed, so it cannot deliver a queued catch-up and
    // must not throw one away either.
    expect(watcher.clearMaintenanceWindowQueue).not.toHaveBeenCalled();
  });

  // #946 finding 2: under the install scope the only arming site is the trigger deferral,
  // which fires from paths outside watch() (a digest flush, a webhook, a manual
  // single-container scan). An ordinary tick used to clear the queue unconditionally, so a
  // digest-mode action trigger's arm was destroyed by the next scan and the install never
  // landed.
  test('an ordinary tick outside the window leaves a queued catch-up armed', async () => {
    const watcher = createWatcher({
      configuration: {
        cron: '0 */6 * * *',
        maintenancewindow: '* 2-3 * * *',
        maintenancewindowscope: 'install',
      },
      isMaintenanceWindowOpen: vi.fn().mockReturnValue(false),
    });

    // Armed by Trigger.deferAutoUpdateForMaintenanceWindow from a digest flush at 08:00,
    // long after the scan that produced the reports had returned.
    watcher.queueMaintenanceWindowWatch();
    vi.mocked(watcher.queueMaintenanceWindowWatch).mockClear();

    await watchFromCronOrchestration(watcher, { reason: 'schedule' });

    expect(watcher.watch).toHaveBeenCalled();
    expect(watcher.clearMaintenanceWindowQueue).not.toHaveBeenCalled();
    // Nothing was consumed, so there is nothing to announce; the poll still owns this arm.
    expect(watcher.announceMaintenanceWindowOpened).not.toHaveBeenCalled();
  });

  // DR-72 review finding #1: a stale scan (the watcher was deregistered while
  // watch() was still running) must not announce a maintenance-window
  // opening it never actually delivered, even when the queue had been armed
  // and would otherwise have been consumed.
  test('a stale scan does not announce the maintenance window opening or log a finished summary', async () => {
    const watcher = createWatcher({
      configuration: {
        cron: '0 */6 * * *',
        maintenancewindow: '* 2-3 * * *',
        maintenancewindowscope: 'install',
      },
      maintenanceWindowWatchQueued: true,
      isMaintenanceWindowOpen: vi.fn().mockReturnValue(true),
      watch: vi.fn().mockImplementation(async () => {
        // Simulates deregisterComponent() landing while this scan's own
        // watch() was still in flight.
        watcher.scanGeneration++;
        watcher.isWatcherDeregistered = true;
        return [];
      }),
    });

    const result = await watchFromCronOrchestration(watcher, {
      ignoreMaintenanceWindow: true,
      reason: 'maintenance-window',
    });

    expect(result).toEqual([]);
    expect(watcher.announceMaintenanceWindowOpened).not.toHaveBeenCalled();
    expect(watcher.log?.info).not.toHaveBeenCalledWith(expect.stringContaining('Cron finished'));
    expect(watcher.log?.debug).toHaveBeenCalledWith(
      expect.stringContaining('Discarding this cron run'),
    );
  });

  // Same stale-scan path, but with no debug logger available (a log shape that
  // never grew one, or one stripped between the two ensureLogger() calls in
  // this function) - the discard must not throw trying to call it.
  test('a stale scan discards cleanly when the logger has no debug method', async () => {
    const watcher = createWatcher({
      log: { info: vi.fn(), warn: vi.fn() },
      watch: vi.fn().mockImplementation(async () => {
        watcher.scanGeneration++;
        watcher.isWatcherDeregistered = true;
        return [];
      }),
    });

    const result = await watchFromCronOrchestration(watcher);

    expect(result).toEqual([]);
    expect(watcher.log?.info).not.toHaveBeenCalledWith(expect.stringContaining('Cron finished'));
  });

  test('the catch-up scan clears the queue it was armed by and announces the opening', async () => {
    const watcher = createWatcher({
      configuration: {
        cron: '0 */6 * * *',
        maintenancewindow: '* 2-3 * * *',
        maintenancewindowscope: 'install',
      },
      maintenanceWindowWatchQueued: true,
      // The catch-up runs at the moment the window opens, but it passes
      // ignoreMaintenanceWindow anyway, so a window that closes underneath it still clears.
      isMaintenanceWindowOpen: vi.fn().mockReturnValue(false),
    });

    await watchFromCronOrchestration(watcher, {
      ignoreMaintenanceWindow: true,
      reason: 'maintenance-window',
    });

    expect(watcher.clearMaintenanceWindowQueue).toHaveBeenCalled();
    expect(watcher.announceMaintenanceWindowOpened).toHaveBeenCalledTimes(1);
  });

  // #946 D1: clearing the queue also cancels the once-a-minute poll, so the scan that
  // clears it is the only thing left that can say the window opened. An ordinary cron tick
  // gets there first whenever the cron matches inside the window, which is the common case:
  // CRON=0 * * * * with a 02:00-03:59 window fires at 02:00:00, a full minute before the
  // poll would have.
  test('an ordinary tick that consumes an armed catch-up announces after the scan', async () => {
    const order: string[] = [];
    const watcher = createWatcher({
      configuration: {
        cron: '0 * * * *',
        maintenancewindow: '* 2-3 * * *',
        maintenancewindowscope: 'install',
      },
      maintenanceWindowWatchQueued: true,
      isMaintenanceWindowOpen: vi.fn().mockReturnValue(true),
      watch: vi.fn().mockImplementation(async () => {
        order.push('watch');
        return [];
      }),
      announceMaintenanceWindowOpened: vi.fn().mockImplementation(async () => {
        order.push('announce');
      }),
    });

    await watchFromCronOrchestration(watcher, { reason: 'schedule' });

    expect(watcher.clearMaintenanceWindowQueue).toHaveBeenCalled();
    expect(order).toEqual(['watch', 'announce']);
  });

  test('a tick inside an open window with no catch-up armed announces nothing', async () => {
    const watcher = createWatcher({
      configuration: {
        cron: '0 */6 * * *',
        maintenancewindow: '* 2-3 * * *',
        maintenancewindowscope: 'install',
      },
      isMaintenanceWindowOpen: vi.fn().mockReturnValue(true),
    });

    await watchFromCronOrchestration(watcher, { reason: 'schedule' });

    expect(watcher.clearMaintenanceWindowQueue).toHaveBeenCalled();
    expect(watcher.announceMaintenanceWindowOpened).not.toHaveBeenCalled();
  });

  test('a tick on a watcher with no window configured clears the queue', async () => {
    const watcher = createWatcher({
      isMaintenanceWindowOpen: vi.fn().mockReturnValue(false),
    });

    await watchFromCronOrchestration(watcher, { reason: 'schedule' });

    expect(watcher.clearMaintenanceWindowQueue).toHaveBeenCalled();
  });

  test('runs the scan outside the window when no scope is configured at all', async () => {
    const watcher = createWatcher({
      configuration: { cron: '0 * * * *', maintenancewindow: '0 2 * * *' },
      isMaintenanceWindowOpen: vi.fn().mockReturnValue(false),
    });

    await watchFromCronOrchestration(watcher);

    expect(watcher.watch).toHaveBeenCalled();
    expect(watcher.queueMaintenanceWindowWatch).not.toHaveBeenCalled();
  });

  test('ignoreMaintenanceWindow bypasses a closed maintenance window', async () => {
    const watcher = createWatcher({
      configuration: {
        cron: '0 * * * *',
        maintenancewindow: '0 2 * * *',
        maintenancewindowscope: 'scan',
      },
      isMaintenanceWindowOpen: vi.fn().mockReturnValue(false),
    });

    await watchFromCronOrchestration(watcher, { ignoreMaintenanceWindow: true });

    expect(watcher.watch).toHaveBeenCalled();
    expect(watcher.clearMaintenanceWindowQueue).toHaveBeenCalled();
  });

  test('coalesces a request while a scan is running and logs the reason', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watcher = createWatcher({ watch: vi.fn().mockReturnValue(deferred.promise) });

    const call1 = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    await Promise.resolve();
    const call2 = watchFromCronOrchestration(watcher, { reason: 'docker-event' });

    expect(watcher.cronWatchRescanRequested).toBe(true);
    expect(watcher.cronWatchRescanReason).toBe('docker-event');
    expect(watcher.cronWatchRescanIgnoreMaintenanceWindow).toBe(false);
    expect(watcher.log?.info).toHaveBeenCalledWith(
      expect.stringContaining('Cron scan requested (docker-event) while one is already running'),
    );

    deferred.resolve([]);
    const [result1, result2] = await Promise.all([call1, call2]);
    expect(result1).toBe(result2);
  });

  test('coalesces silently when no logger is available', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watcher = createWatcher({ log: {}, watch: vi.fn().mockReturnValue(deferred.promise) });

    const call1 = watchFromCronOrchestration(watcher);
    await Promise.resolve();
    const call2 = watchFromCronOrchestration(watcher);

    deferred.resolve([]);
    await expect(Promise.all([call1, call2])).resolves.toBeDefined();
  });

  test('runs exactly one coalesced follow-up scan after the running scan settles', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock });

    const call1 = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    await Promise.resolve();
    const call2 = watchFromCronOrchestration(watcher, { reason: 'docker-event' });
    const call3 = watchFromCronOrchestration(watcher, { reason: 'discovery-settle' });

    deferred.resolve([]);
    await Promise.all([call1, call2, call3]);

    await vi.waitFor(() => expect(watchMock).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(watchMock).toHaveBeenCalledTimes(2);
  });

  test('carries ignoreMaintenanceWindow into the follow-up when a coalesced request set it', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const isMaintenanceWindowOpen = vi.fn().mockReturnValue(true);
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({
      configuration: {
        cron: '0 * * * *',
        maintenancewindow: '0 2 * * *',
        maintenancewindowscope: 'scan',
      },
      isMaintenanceWindowOpen,
      watch: watchMock,
    });

    const call1 = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    await Promise.resolve();

    // The window closes while call1 is still running; the maintenance-window
    // catch-up coalesces into call1's follow-up.
    isMaintenanceWindowOpen.mockReturnValue(false);
    const call2 = watchFromCronOrchestration(watcher, {
      reason: 'maintenance-window',
      ignoreMaintenanceWindow: true,
    });
    expect(watcher.cronWatchRescanIgnoreMaintenanceWindow).toBe(true);

    deferred.resolve([]);
    await Promise.all([call1, call2]);

    // The follow-up bypasses the still-closed window instead of queuing yet
    // another maintenance-window watch.
    await vi.waitFor(() => expect(watchMock).toHaveBeenCalledTimes(2));
    expect(watcher.queueMaintenanceWindowWatch).not.toHaveBeenCalled();
  });

  test('keeps a monthly scan pending instead of overflowing the real deadline timer', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watcher = createWatcher({
      watch: vi.fn().mockReturnValue(deferred.promise),
      getNextScheduledRunDate: vi.fn((fromDate?: Date) =>
        fromDate ? new Date('2026-02-01T00:00:00Z') : new Date('2026-01-01T00:00:00Z'),
      ),
    });
    const call = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(watcher.log?.warn).not.toHaveBeenCalled();
      expect(watcher.cronWatchInFlight).toBeDefined();
    } finally {
      deferred.resolve([]);
      await call;
      resetCronWatchState(watcher);
    }
  });

  test.each([
    {
      label: 'no interval is available',
      intervalMs: undefined,
      expectedDeadlineMs: 10 * 60 * 1000,
    },
    {
      label: 'the interval is non-positive',
      intervalMs: -100,
      expectedDeadlineMs: 10 * 60 * 1000,
    },
    {
      label: "the interval's multiple is below the floor",
      intervalMs: 60 * 1000,
      expectedDeadlineMs: 10 * 60 * 1000,
    },
    {
      label: "the interval's multiple exceeds the floor",
      intervalMs: 20 * 60 * 1000,
      expectedDeadlineMs: 40 * 60 * 1000,
    },
    {
      label: "the interval's multiple is below Node's timer ceiling",
      intervalMs: 1073741823,
      expectedDeadlineMs: 2147483646,
    },
    {
      label: "the interval's multiple exceeds Node's timer ceiling",
      intervalMs: 1073741824,
      expectedDeadlineMs: 2147483647,
    },
    {
      label: 'the interval spans a month',
      intervalMs: 31 * 24 * 60 * 60 * 1000,
      expectedDeadlineMs: 2147483647,
    },
  ])('sizes the in-flight deadline when $label', async ({ intervalMs, expectedDeadlineMs }) => {
    vi.useFakeTimers();
    try {
      const stallingWatch = vi.fn().mockReturnValue(new Promise<ContainerReport[]>(() => {}));
      const firstRun = new Date('2026-01-01T00:00:00.000Z');
      const watcher = createWatcher({
        watch: stallingWatch,
        getNextScheduledRunDate:
          intervalMs === undefined
            ? vi.fn().mockReturnValue(undefined)
            : vi
                .fn()
                .mockImplementation((fromDate?: Date) =>
                  fromDate === undefined ? firstRun : new Date(firstRun.getTime() + intervalMs),
                ),
      });

      const call = watchFromCronOrchestration(watcher, { reason: 'schedule' });
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(expectedDeadlineMs - 1);
      expect(watcher.log?.warn).not.toHaveBeenCalled();
      expect(watcher.cronWatchInFlight).toBeDefined();

      await vi.advanceTimersByTimeAsync(1);
      await expect(call).resolves.toEqual([]);
      expect(isScanIncomplete(await call)).toBe(true);
      expect(watcher.log?.warn).toHaveBeenCalledWith(
        expect.stringContaining(`exceeded its ${expectedDeadlineMs}ms deadline`),
      );
      expect(watcher.cronWatchInFlight).toBeUndefined();
      expect(watcher.cronWatchRescanRequested).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('starts a fresh scan on the next tick once a stalled scan crosses its deadline', async () => {
    vi.useFakeTimers();
    try {
      const stallingWatch = vi.fn().mockReturnValue(new Promise<ContainerReport[]>(() => {}));
      const watcher = createWatcher({ watch: stallingWatch });

      void watchFromCronOrchestration(watcher, { reason: 'schedule' });
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(stallingWatch).toHaveBeenCalledTimes(1);

      void watchFromCronOrchestration(watcher, { reason: 'schedule' });
      await Promise.resolve();
      expect(stallingWatch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('clears the deadline state without throwing when warn logging is unavailable', async () => {
    vi.useFakeTimers();
    try {
      const stallingWatch = vi.fn().mockReturnValue(new Promise<ContainerReport[]>(() => {}));
      const watcher = createWatcher({ watch: stallingWatch, log: { info: vi.fn() } });

      const call = watchFromCronOrchestration(watcher, { reason: 'schedule' });
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      await expect(call).resolves.toEqual([]);
      expect(watcher.cronWatchInFlight).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test('resolves every coalesced caller with the deadline result, not just the initiator', async () => {
    vi.useFakeTimers();
    try {
      const stallingWatch = vi.fn().mockReturnValue(new Promise<ContainerReport[]>(() => {}));
      const watcher = createWatcher({ watch: stallingWatch });

      const initiator = watchFromCronOrchestration(watcher, { reason: 'schedule' });
      await Promise.resolve();

      // Arrives while the scan above is in flight, so it coalesces into it
      // instead of starting a second scan.
      const coalesced = watchFromCronOrchestration(watcher, { reason: 'docker-event' });
      expect(watcher.cronWatchRescanRequested).toBe(true);

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

      // Before the fix, the coalesced caller held the raw (unbounded) scan
      // promise, so it never observed the deadline and stayed pending
      // forever, only the initiator resolved.
      await expect(initiator).resolves.toEqual([]);
      await expect(coalesced).resolves.toEqual([]);
      expect(stallingWatch).toHaveBeenCalledTimes(1);
      expect(watcher.cronWatchInFlight).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a stale scan settling after its deadline does not clobber a newer in-flight scan', async () => {
    vi.useFakeTimers();
    try {
      const staleDeferred = createDeferred<ContainerReport[]>();
      const freshDeferred = createDeferred<ContainerReport[]>();
      const watchMock = vi
        .fn()
        .mockReturnValueOnce(staleDeferred.promise)
        .mockReturnValueOnce(freshDeferred.promise)
        .mockResolvedValue([]);
      const watcher = createWatcher({ watch: watchMock });

      const staleCall = watchFromCronOrchestration(watcher, { reason: 'schedule' });
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      await expect(staleCall).resolves.toEqual([]);
      expect(watcher.cronWatchInFlight).toBeUndefined();
      expect(watchMock).toHaveBeenCalledTimes(1);

      const freshCall = watchFromCronOrchestration(watcher, { reason: 'schedule' });
      await Promise.resolve();
      expect(watchMock).toHaveBeenCalledTimes(2);
      const freshInFlight = watcher.cronWatchInFlight;
      expect(freshInFlight).toBeDefined();

      // A caller coalesces into the fresh scan, requesting a follow-up.
      const coalesced = watchFromCronOrchestration(watcher, { reason: 'docker-event' });
      expect(watcher.cronWatchRescanRequested).toBe(true);

      // The stale scan's watch() call finally settles. Its settlement must
      // not clear the fresh scan's single-flight state or drop its rescan
      // request.
      staleDeferred.resolve([]);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(watcher.cronWatchInFlight).toBe(freshInFlight);
      expect(watcher.cronWatchRescanRequested).toBe(true);

      freshDeferred.resolve([]);
      // Both the initiating and the coalesced caller share the fresh scan's
      // result - the stale scan's late settlement must not have redirected
      // either of them.
      await expect(freshCall).resolves.toEqual([]);
      await expect(coalesced).resolves.toEqual([]);
      await vi.waitFor(() => expect(watchMock).toHaveBeenCalledTimes(3));
    } finally {
      vi.useRealTimers();
    }
  });

  test('drops the coalesced follow-up and logs a debug line when the watcher was deregistered while the scan ran', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock });

    const call1 = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    await Promise.resolve();
    const call2 = watchFromCronOrchestration(watcher, { reason: 'docker-event' });
    expect(watcher.cronWatchRescanRequested).toBe(true);

    watcher.isWatcherDeregistered = true;
    deferred.resolve([]);
    await Promise.all([call1, call2]);
    await Promise.resolve();
    await Promise.resolve();

    expect(watchMock).toHaveBeenCalledTimes(1);
    expect(watcher.cronWatchRescanRequested).toBe(false);
    expect(watcher.log?.debug).toHaveBeenCalledWith(
      expect.stringContaining('Dropping the coalesced follow-up scan (docker-event)'),
    );
  });

  test('drops the coalesced follow-up and falls back to "manual" in the debug line when no reason was given', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock });

    const call1 = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    await Promise.resolve();
    const call2 = watchFromCronOrchestration(watcher);
    expect(watcher.cronWatchRescanRequested).toBe(true);

    watcher.isWatcherDeregistered = true;
    deferred.resolve([]);
    await Promise.all([call1, call2]);
    await Promise.resolve();
    await Promise.resolve();

    expect(watchMock).toHaveBeenCalledTimes(1);
    expect(watcher.log?.debug).toHaveBeenCalledWith(
      expect.stringContaining('Dropping the coalesced follow-up scan (manual)'),
    );
  });

  test('drops the coalesced follow-up silently when the logger has no debug method', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock, log: { info: vi.fn() } });

    const call1 = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    await Promise.resolve();
    const call2 = watchFromCronOrchestration(watcher, { reason: 'docker-event' });

    watcher.isWatcherDeregistered = true;
    deferred.resolve([]);
    await Promise.all([call1, call2]);
    await Promise.resolve();
    await Promise.resolve();

    expect(watchMock).toHaveBeenCalledTimes(1);
  });

  test('drops the coalesced follow-up without throwing when the logger disappears entirely', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock });

    // Scan starts with a logger present (runCronWatch requires one), then
    // the logger is cleared before the coalesced request and the settlement
    // that follows, exercising the falsy-logger branch of the drop guard.
    const call1 = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    await Promise.resolve();
    watcher.log = undefined;
    const call2 = watchFromCronOrchestration(watcher, { reason: 'docker-event' });

    watcher.isWatcherDeregistered = true;
    deferred.resolve([]);
    await Promise.all([call1, call2]);
    await Promise.resolve();
    await Promise.resolve();

    expect(watchMock).toHaveBeenCalledTimes(1);
  });

  test('settles the in-flight scan and clears the deadline timer when the watcher deregisters mid-scan', async () => {
    vi.useFakeTimers();
    try {
      const stalled = createDeferred<ContainerReport[]>();
      const watchMock = vi.fn().mockReturnValue(stalled.promise);
      const watcher = createWatcher({ watch: watchMock });

      const call = watchFromCronOrchestration(watcher, { reason: 'schedule' });
      await Promise.resolve();
      expect(watcher.cronWatchDeadlineHandle).toBeDefined();
      expect(vi.getTimerCount()).toBe(1);

      resetCronWatchState(watcher);

      // Before the fix the deadline timer stayed ref'ed and the caller stayed
      // pending on the stalled watch(), so the torn-down watcher warned about
      // its own deadline minutes later.
      await expect(call).resolves.toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      expect(watcher.cronWatchDeadlineHandle).toBeUndefined();
      expect(watcher.cronWatchInFlight).toBeUndefined();

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(watcher.log?.warn).not.toHaveBeenCalled();

      // The stalled scan settling afterwards is a no-op, not a follow-up.
      stalled.resolve([]);
      await Promise.resolve();
      await Promise.resolve();
      expect(watchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('settles coalesced callers too when the watcher deregisters mid-scan', async () => {
    const stalled = createDeferred<ContainerReport[]>();
    const watchMock = vi.fn().mockReturnValue(stalled.promise);
    const watcher = createWatcher({ watch: watchMock });

    const initiator = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    await Promise.resolve();
    const coalesced = watchFromCronOrchestration(watcher, { reason: 'docker-event' });
    expect(watcher.cronWatchRescanRequested).toBe(true);

    watcher.isWatcherDeregistered = true;
    resetCronWatchState(watcher);

    // Coalesced callers hold the same bounded promise, so cancelling the race
    // has to settle them as well - otherwise deregistering leaves them pending
    // on a watch() that may never return.
    await expect(initiator).resolves.toEqual([]);
    await expect(coalesced).resolves.toEqual([]);
    expect(watcher.cronWatchRescanRequested).toBe(false);
    expect(watcher.log?.warn).not.toHaveBeenCalled();

    stalled.resolve([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(watchMock).toHaveBeenCalledTimes(1);
  });

  test('refuses to start a scan once the watcher is deregistered', async () => {
    vi.useFakeTimers();
    try {
      const watchMock = vi.fn().mockResolvedValue([]);
      const watcher = createWatcher({ watch: watchMock });

      // Teardown order: deregisterComponent() sets the flag, then resets state.
      watcher.isWatcherDeregistered = true;
      resetCronWatchState(watcher);

      // A timer captured before teardown (the docker-events debounce, the
      // startup delay, the discovery-settle timer) still fires afterwards.
      await expect(
        watchFromCronOrchestration(watcher, { reason: 'docker-event' }),
      ).resolves.toEqual([]);

      expect(watchMock).not.toHaveBeenCalled();
      expect(watcher.cronWatchInFlight).toBeUndefined();
      // No deadline handle published, so nothing is left for the reset that
      // already ran to clean up.
      expect(watcher.cronWatchDeadlineHandle).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a settling stale scan does not clear a newer scan deadline handle', async () => {
    const staleDeferred = createDeferred<ContainerReport[]>();
    const freshDeferred = createDeferred<ContainerReport[]>();
    const watchMock = vi
      .fn()
      .mockReturnValueOnce(staleDeferred.promise)
      .mockReturnValueOnce(freshDeferred.promise)
      .mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock });

    const staleCall = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    await Promise.resolve();
    const staleHandle = watcher.cronWatchDeadlineHandle;
    expect(staleHandle).toBeDefined();

    // Deregister, then re-register and start a fresh scan before the stale
    // scan's cleanup has run.
    resetCronWatchState(watcher);
    const freshCall = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    const freshHandle = watcher.cronWatchDeadlineHandle;
    expect(freshHandle).toBeDefined();
    expect(freshHandle).not.toBe(staleHandle);

    await expect(staleCall).resolves.toEqual([]);
    expect(watcher.cronWatchDeadlineHandle).toBe(freshHandle);

    freshDeferred.resolve([]);
    await expect(freshCall).resolves.toEqual([]);
    expect(watcher.cronWatchDeadlineHandle).toBeUndefined();

    staleDeferred.resolve([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(watchMock).toHaveBeenCalledTimes(2);
  });
});

// #1946: the discovery-settle timer used to ask for a full scan, which coalesced into a full
// follow-up and sent every registry request a second time right after the startup scan.
describe('watchFromCronOrchestration pending-discoveries scope (#1946)', () => {
  const settleRequest = { reason: 'discovery-settle', scope: 'pending-discoveries' } as const;

  afterEach(() => {
    vi.useRealTimers();
  });

  test('checks only the settled pending discoveries when no scan is running', async () => {
    const watcher = createWatcher();

    await watchFromCronOrchestration(watcher, settleRequest);

    expect(watcher.watch).toHaveBeenCalledTimes(1);
    expect(watcher.watch).toHaveBeenCalledWith({ pendingDiscoveriesOnly: true });
    expect(watcher.log?.info).toHaveBeenCalledWith(
      expect.stringContaining('Cron started (0 * * * *, reason: discovery-settle)'),
    );
  });

  test('runs nothing when no pending discovery has settled', async () => {
    const watcher = createWatcher({ hasSettledPendingDiscoveries: vi.fn().mockReturnValue(false) });

    const result = await watchFromCronOrchestration(watcher, settleRequest);

    expect(result).toEqual([]);
    expect(watcher.watch).not.toHaveBeenCalled();
    expect(watcher.log?.info).not.toHaveBeenCalled();
    expect(watcher.cronWatchInFlight).toBeUndefined();
  });

  test('does not consume an armed maintenance-window catch-up, which needs a full scan', async () => {
    const watcher = createWatcher({
      maintenanceWindowWatchQueued: true,
      configuration: { cron: '0 * * * *', maintenancewindow: '0 2 * * *' },
    });

    await watchFromCronOrchestration(watcher, settleRequest);

    expect(watcher.watch).toHaveBeenCalledTimes(1);
    expect(watcher.clearMaintenanceWindowQueue).not.toHaveBeenCalled();
    expect(watcher.announceMaintenanceWindowOpened).not.toHaveBeenCalled();
  });

  test('is parked behind a running scan instead of being coalesced into a full follow-up', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const hasSettledPendingDiscoveries = vi.fn().mockReturnValue(true);
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock, hasSettledPendingDiscoveries });

    const startup = watchFromCronOrchestration(watcher, { reason: 'startup' });
    await Promise.resolve();
    const settle = watchFromCronOrchestration(watcher, settleRequest);

    expect(watcher.cronWatchRescanRequested).toBe(false);
    expect(watcher.cronWatchPendingDiscoveryRequested).toBe(true);
    expect(watcher.log?.info).toHaveBeenCalledWith(
      expect.stringContaining(
        'Cron scan requested (discovery-settle) while one is already running - checking only the containers it did not cover once it finishes',
      ),
    );
    expect(watcher.log?.info).not.toHaveBeenCalledWith(
      expect.stringContaining('coalescing into a single follow-up scan'),
    );
    // Nothing is checked until the running scan has settled.
    expect(hasSettledPendingDiscoveries).not.toHaveBeenCalled();

    deferred.resolve([]);
    await Promise.all([startup, settle]);

    // A new container the startup scan did not cover: a follow-up for it alone.
    await vi.waitFor(() => expect(watchMock).toHaveBeenCalledTimes(2));
    expect(watchMock).toHaveBeenNthCalledWith(1);
    expect(watchMock).toHaveBeenNthCalledWith(2, { pendingDiscoveriesOnly: true });
    expect(watcher.cronWatchPendingDiscoveryRequested).toBe(false);
  });

  test('runs no follow-up when the running scan already covered every pending container', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const hasSettledPendingDiscoveries = vi.fn().mockReturnValue(false);
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock, hasSettledPendingDiscoveries });

    const startup = watchFromCronOrchestration(watcher, { reason: 'startup' });
    await Promise.resolve();
    const settle = watchFromCronOrchestration(watcher, settleRequest);
    deferred.resolve([]);
    await Promise.all([startup, settle]);

    await vi.waitFor(() => expect(hasSettledPendingDiscoveries).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    await Promise.resolve();
    expect(watchMock).toHaveBeenCalledTimes(1);
    expect(watcher.cronWatchInFlight).toBeUndefined();
  });

  test('a full follow-up asked for by a cron request covers the parked discovery check', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const hasSettledPendingDiscoveries = vi.fn().mockReturnValue(true);
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock, hasSettledPendingDiscoveries });

    const startup = watchFromCronOrchestration(watcher, { reason: 'startup' });
    await Promise.resolve();
    const settle = watchFromCronOrchestration(watcher, settleRequest);
    const cronTick = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    deferred.resolve([]);
    await Promise.all([startup, settle, cronTick]);

    await vi.waitFor(() => expect(watchMock).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(watchMock).toHaveBeenCalledTimes(2);
    expect(watchMock).toHaveBeenNthCalledWith(2);
    expect(hasSettledPendingDiscoveries).not.toHaveBeenCalled();
    expect(watcher.cronWatchPendingDiscoveryRequested).toBe(false);
  });

  test('a cron or manual request while a scan runs still coalesces into one full follow-up', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock });

    const startup = watchFromCronOrchestration(watcher, { reason: 'startup' });
    await Promise.resolve();
    const cronTick = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    const manual = watchFromCronOrchestration(watcher);

    expect(watcher.cronWatchRescanRequested).toBe(true);
    expect(watcher.cronWatchPendingDiscoveryRequested).toBe(false);
    expect(watcher.log?.info).toHaveBeenCalledWith(
      expect.stringContaining(
        'Cron scan requested (schedule) while one is already running - coalescing into a single follow-up scan',
      ),
    );
    expect(watcher.log?.info).toHaveBeenCalledWith(
      expect.stringContaining(
        'Cron scan requested (manual) while one is already running - coalescing into a single follow-up scan',
      ),
    );

    deferred.resolve([]);
    await Promise.all([startup, cronTick, manual]);

    await vi.waitFor(() => expect(watchMock).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(watchMock).toHaveBeenCalledTimes(2);
    expect(watchMock).toHaveBeenNthCalledWith(2);
    expect(watcher.hasSettledPendingDiscoveries).not.toHaveBeenCalled();
  });

  test('parks silently and defaults the reason to manual when no logger method is available', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watcher = createWatcher({
      watch: vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]),
    });

    const startup = watchFromCronOrchestration(watcher);
    await Promise.resolve();
    watcher.log = {};
    const settle = watchFromCronOrchestration(watcher, { scope: 'pending-discoveries' });

    expect(watcher.cronWatchPendingDiscoveryRequested).toBe(true);
    deferred.resolve([]);
    await expect(Promise.all([startup, settle])).resolves.toBeDefined();
  });

  test('parks with the reason defaulted to manual in the log line', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watcher = createWatcher({
      watch: vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]),
    });

    const startup = watchFromCronOrchestration(watcher);
    await Promise.resolve();
    const settle = watchFromCronOrchestration(watcher, { scope: 'pending-discoveries' });

    expect(watcher.log?.info).toHaveBeenCalledWith(
      expect.stringContaining('Cron scan requested (manual) while one is already running'),
    );
    deferred.resolve([]);
    await Promise.all([startup, settle]);
  });

  test('drops the parked check when the watcher was deregistered while the scan ran', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watchMock = vi.fn().mockReturnValueOnce(deferred.promise).mockResolvedValue([]);
    const watcher = createWatcher({ watch: watchMock });

    const startup = watchFromCronOrchestration(watcher, { reason: 'startup' });
    await Promise.resolve();
    const settle = watchFromCronOrchestration(watcher, settleRequest);
    watcher.isWatcherDeregistered = true;
    deferred.resolve([]);
    await Promise.all([startup, settle]);

    await Promise.resolve();
    await Promise.resolve();
    expect(watchMock).toHaveBeenCalledTimes(1);
    expect(watcher.hasSettledPendingDiscoveries).not.toHaveBeenCalled();
  });

  test('swallows a failure of the targeted follow-up', async () => {
    const deferred = createDeferred<ContainerReport[]>();
    const watchMock = vi
      .fn()
      .mockReturnValueOnce(deferred.promise)
      .mockRejectedValue(new Error('registry down'));
    const watcher = createWatcher({ watch: watchMock });

    const startup = watchFromCronOrchestration(watcher, { reason: 'startup' });
    await Promise.resolve();
    const settle = watchFromCronOrchestration(watcher, settleRequest);
    deferred.resolve([]);
    await Promise.all([startup, settle]);

    // An unhandled rejection from the fire-and-forget follow-up would fail this test.
    await vi.waitFor(() => expect(watchMock).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
  });

  test('forgets the parked check when the scan crosses its deadline', async () => {
    vi.useFakeTimers();
    const watcher = createWatcher({
      watch: vi.fn().mockReturnValue(new Promise<ContainerReport[]>(() => {})),
    });

    void watchFromCronOrchestration(watcher, { reason: 'startup' });
    await Promise.resolve();
    void watchFromCronOrchestration(watcher, settleRequest);
    expect(watcher.cronWatchPendingDiscoveryRequested).toBe(true);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(watcher.cronWatchPendingDiscoveryRequested).toBe(false);
    expect(watcher.cronWatchInFlight).toBeUndefined();
  });
});

describe('getCronIntervalMs', () => {
  test('returns undefined when no scheduled run can be computed', () => {
    const watcher = { getNextScheduledRunDate: vi.fn().mockReturnValue(undefined) };

    expect(getCronIntervalMs(watcher)).toBeUndefined();
  });

  test('returns undefined when a second scheduled run cannot be computed', () => {
    const firstRun = new Date('2026-04-09T12:05:00.000Z');
    const watcher = {
      getNextScheduledRunDate: vi
        .fn()
        .mockImplementation((fromDate?: Date) => (fromDate === undefined ? firstRun : undefined)),
    };

    expect(getCronIntervalMs(watcher)).toBeUndefined();
  });

  test('returns the interval between two consecutive scheduled runs', () => {
    const firstRun = new Date('2026-04-09T12:00:00.000Z');
    const secondRun = new Date('2026-04-09T13:00:00.000Z');
    const watcher = {
      getNextScheduledRunDate: vi
        .fn()
        .mockImplementation((fromDate?: Date) => (fromDate === undefined ? firstRun : secondRun)),
    };

    expect(getCronIntervalMs(watcher)).toBe(60 * 60 * 1000);
  });
});

describe('resetCronWatchState', () => {
  test('clears the single-flight state', () => {
    const watcher = createWatcher({
      cronWatchInFlight: Promise.resolve([]),
      cronWatchRescanRequested: true,
      cronWatchRescanReason: 'docker-event',
      cronWatchRescanIgnoreMaintenanceWindow: true,
      cronWatchPendingDiscoveryRequested: true,
    });

    resetCronWatchState(watcher);

    expect(watcher.cronWatchInFlight).toBeUndefined();
    expect(watcher.cronWatchRescanRequested).toBe(false);
    expect(watcher.cronWatchRescanReason).toBeUndefined();
    expect(watcher.cronWatchRescanIgnoreMaintenanceWindow).toBe(false);
    expect(watcher.cronWatchPendingDiscoveryRequested).toBe(false);
  });

  test('clears and cancels the per-scan deadline handle when one is held', () => {
    const cancel = vi.fn();
    const timer = setTimeout(() => undefined, 60_000);
    const watcher = createWatcher({ cronWatchDeadlineHandle: { timer, cancel } });

    resetCronWatchState(watcher);

    expect(watcher.cronWatchDeadlineHandle).toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
    clearTimeout(timer);
  });
});
