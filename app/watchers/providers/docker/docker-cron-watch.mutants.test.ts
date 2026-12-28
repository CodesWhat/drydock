import type { ContainerReport } from '../../../model/container.js';
import type { CronWatchOrchestrationWatcher } from './docker-cron-watch.js';
import { watchFromCronOrchestration } from './docker-cron-watch.js';

const { inc, labels } = vi.hoisted(() => {
  const inc = vi.fn();
  return { inc, labels: vi.fn(() => ({ inc })) };
});

vi.mock('../../../prometheus/watcher.js', () => ({
  getMaintenanceSkipCounter: () => ({ labels }),
}));

function createWatcher(
  overrides: Partial<CronWatchOrchestrationWatcher> = {},
): CronWatchOrchestrationWatcher {
  return {
    type: 'docker',
    name: 'nas',
    log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    configuration: {
      cron: '0 * * * *',
      maintenancewindow: '0 2 * * *',
      maintenancewindowscope: 'scan',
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

function createPendingWatch() {
  let settle!: (reports: ContainerReport[]) => void;
  const pending = new Promise<ContainerReport[]>((resolve) => {
    settle = resolve;
  });
  return { pending, settle };
}

describe('cron watch gaps found by mutation testing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('a scan skipped by the maintenance window is counted against its own watcher', async () => {
    const watcher = createWatcher({ isMaintenanceWindowOpen: vi.fn().mockReturnValue(false) });

    await watchFromCronOrchestration(watcher);

    expect(labels).toHaveBeenCalledWith({ type: 'docker', name: 'nas' });
    expect(inc).toHaveBeenCalledTimes(1);
    expect(watcher.log?.info).toHaveBeenCalledWith(
      'Skipping update check - outside maintenance window',
    );
  });

  test('the window override is used up by the follow-up scan that carried it', async () => {
    const { pending, settle } = createPendingWatch();
    const watch = vi.fn().mockReturnValueOnce(pending).mockResolvedValue([]);
    const watcher = createWatcher({ watch });

    const first = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    void watchFromCronOrchestration(watcher, {
      reason: 'maintenance-window',
      ignoreMaintenanceWindow: true,
    });
    settle([]);
    await first;
    await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));

    expect(watcher.cronWatchRescanIgnoreMaintenanceWindow).toBe(false);
  });

  test('the window override is dropped when the running scan hits its deadline', async () => {
    vi.useFakeTimers();
    const watcher = createWatcher({ watch: vi.fn().mockReturnValue(new Promise(() => {})) });

    const first = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    void watchFromCronOrchestration(watcher, {
      reason: 'maintenance-window',
      ignoreMaintenanceWindow: true,
    });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

    await expect(first).resolves.toEqual([]);
    expect(watcher.cronWatchRescanIgnoreMaintenanceWindow).toBe(false);
  });

  test('a run replaced by a newer one leaves the in-progress flag to the newer run', async () => {
    const watcher = createWatcher();
    watcher.watch = vi.fn().mockImplementation(async () => {
      watcher.cronRunGeneration++;
      return [];
    });

    await watchFromCronOrchestration(watcher);

    expect(watcher.isCronWatchInProgress).toBe(true);
  });

  test('the summary counts only the containers that failed', async () => {
    const watcher = createWatcher({
      watch: vi
        .fn()
        .mockResolvedValue([
          { container: { updateAvailable: false } },
          { container: { updateAvailable: false } },
          { container: { updateAvailable: false, error: { message: 'registry down' } } },
        ] as unknown as ContainerReport[]),
    });

    await watchFromCronOrchestration(watcher);

    expect(watcher.log?.info).toHaveBeenCalledWith(
      'Cron finished (3 containers watched, 1 errors, 0 available updates)',
    );
  });

  test('a parked discovery check names itself in the log', async () => {
    const { pending, settle } = createPendingWatch();
    const watch = vi.fn().mockReturnValueOnce(pending).mockResolvedValue([]);
    const watcher = createWatcher({ watch });

    const first = watchFromCronOrchestration(watcher, { reason: 'schedule' });
    void watchFromCronOrchestration(watcher, { scope: 'pending-discoveries' });
    settle([]);
    await first;
    await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));

    expect(watcher.log?.info).toHaveBeenCalledWith(
      'Cron started (0 * * * *, reason: discovery-settle)',
    );
  });
});
