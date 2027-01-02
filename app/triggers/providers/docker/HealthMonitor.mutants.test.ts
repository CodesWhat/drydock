import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { dockerHostKey } from '../../../updates/docker-host-activity.js';
import { buildContainerLockKey } from '../../../updates/update-locks.js';
import { startHealthMonitor } from './HealthMonitor.js';
import {
  cancelRollbackMonitor,
  isRollbackMonitorActive,
  registerRollbackMonitor,
} from './rollback-monitor-registry.js';

const {
  mockInsertAudit,
  mockGetBackups,
  mockAuditCounterInc,
  mockGetAuditCounter,
  mockWithLocks,
  mockStartOperation,
  mockRecordDependentFailures,
  mockFinishOperation,
} = vi.hoisted(() => ({
  mockInsertAudit: vi.fn(),
  mockGetBackups: vi.fn(),
  mockAuditCounterInc: vi.fn(),
  mockGetAuditCounter: vi.fn(),
  mockWithLocks: vi.fn(),
  mockStartOperation: vi.fn(),
  mockRecordDependentFailures: vi.fn(),
  mockFinishOperation: vi.fn(),
}));

vi.mock('../../../registry/index.js', () => ({ getState: vi.fn(() => ({ registry: {} })) }));
vi.mock('../../../store/audit.js', () => ({ insertAudit: mockInsertAudit }));
vi.mock('../../../store/backup.js', () => ({
  getBackupsForContainer: mockGetBackups,
  pruneOldBackups: vi.fn(),
}));
vi.mock('../../../prometheus/audit.js', () => ({ getAuditCounter: mockGetAuditCounter }));
vi.mock('./rollback-operation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./rollback-operation.js')>()),
  startRollbackOperation: mockStartOperation,
  finishRollbackOperation: mockFinishOperation,
  recordDependentFailures: mockRecordDependentFailures,
}));
vi.mock('../../../updates/update-locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../updates/update-locks.js')>();
  return { ...actual, withContainerUpdateLocks: mockWithLocks };
});

const BACKUP = {
  id: 'backup-1',
  containerId: 'container-123',
  containerName: 'web',
  imageName: 'registry/web',
  imageTag: '1.0.0',
  imageDigest: 'sha256:kept',
  timestamp: '2026-01-01T00:00:00.000Z',
  triggerName: 'docker.update',
};

function createLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

function createMonitored() {
  return {
    id: 'container-000',
    name: 'web',
    watcher: 'local',
    labels: {},
    image: { registry: { name: 'hub' }, name: 'web', tag: { value: '2.0.0' } },
    updateKind: { kind: 'tag', remoteValue: '2.0.0' },
  };
}

function createTrigger(overrides: Record<string, unknown> = {}) {
  return {
    pullRollbackImage: vi.fn().mockResolvedValue(undefined),
    getCurrentContainer: vi.fn().mockResolvedValue({ id: 'current' }),
    inspectContainer: vi.fn().mockResolvedValue({ Id: 'container-123', State: { Running: true } }),
    stopAndRemoveContainer: vi.fn().mockResolvedValue(undefined),
    recreateContainer: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createDockerApi(inspect: ReturnType<typeof vi.fn>) {
  return { getContainer: vi.fn().mockReturnValue({ inspect }) };
}

function start(options: {
  inspect: ReturnType<typeof vi.fn>;
  mode?: 'health' | 'liveness';
  trigger?: ReturnType<typeof createTrigger>;
  log?: ReturnType<typeof createLog>;
  wasRunning?: boolean;
  window?: number;
}) {
  const log = options.log ?? createLog();
  const triggerInstance = options.trigger ?? createTrigger();
  const abortController = startHealthMonitor({
    dockerApi: createDockerApi(options.inspect),
    container: createMonitored(),
    containerId: 'container-123',
    containerName: 'web',
    backupImageTag: '2.0.0',
    backupScope: { containerName: 'web' },
    window: options.window ?? 60_000,
    interval: 10_000,
    mode: options.mode,
    wasRunning: options.wasRunning,
    triggerInstance,
    log,
  });
  return { log, triggerInstance, abortController };
}

const UNHEALTHY = { State: { Running: true, Health: { Status: 'unhealthy' } } };

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mockGetAuditCounter.mockReturnValue({ inc: mockAuditCounterInc });
  mockGetBackups.mockReturnValue([BACKUP]);
  mockStartOperation.mockReturnValue('op-1');
  mockWithLocks.mockImplementation(async (_keys: string[], task: () => Promise<unknown>) => task());
});

afterEach(() => {
  vi.useRealTimers();
});

describe('HealthMonitor inspection shapes', () => {
  test('a non-object inspection counts as no HEALTHCHECK, not as an inspect error', async () => {
    const { log, abortController } = start({ inspect: vi.fn().mockResolvedValue(null) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('has no HEALTHCHECK defined'));
    abortController.abort();
  });

  test('an inspection without State counts as no HEALTHCHECK, not as an inspect error', async () => {
    const { log, abortController } = start({ inspect: vi.fn().mockResolvedValue({}) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('has no HEALTHCHECK defined'));
    abortController.abort();
  });

  test('a non-object Health value counts as no HEALTHCHECK and stops the polling', async () => {
    const inspect = vi.fn().mockResolvedValue({ State: { Running: true, Health: 'unexpected' } });
    const { log, abortController } = start({ inspect });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('has no HEALTHCHECK defined'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(inspect).toHaveBeenCalledTimes(1);
    abortController.abort();
  });

  test('liveness mode treats a non-object inspection as still up, not as an inspect error', async () => {
    const { log, abortController } = start({
      inspect: vi.fn().mockResolvedValue(null),
      mode: 'liveness',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log.info).toHaveBeenCalledWith(
      'Liveness watch window expired for container web — container stayed up',
    );
    expect(log.warn).not.toHaveBeenCalled();
    abortController.abort();
  });

  test('liveness mode treats an inspection without State as still up, not as an inspect error', async () => {
    const { log, triggerInstance, abortController } = start({
      inspect: vi.fn().mockResolvedValue({ RestartCount: 0 }),
      mode: 'liveness',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log.info).toHaveBeenCalledWith(
      'Liveness watch window expired for container web — container stayed up',
    );
    expect(log.warn).not.toHaveBeenCalled();
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    abortController.abort();
  });
});

describe('HealthMonitor window expiry messages', () => {
  test('health mode names the monitoring window and the last health status', async () => {
    const { log, abortController } = start({
      inspect: vi.fn().mockResolvedValue({ State: { Health: { Status: 'healthy' } } }),
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log.info).toHaveBeenCalledWith(
      'Health monitoring window expired for container web — container is healthy',
    );
    abortController.abort();
  });

  test('liveness mode names the liveness watch and reports that the container stayed up', async () => {
    const { log, abortController } = start({
      inspect: vi.fn().mockResolvedValue({ State: { Running: true }, RestartCount: 0 }),
      mode: 'liveness',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log.info).toHaveBeenCalledWith(
      'Liveness watch window expired for container web — container stayed up',
    );
    abortController.abort();
  });

  test('liveness mode ignores a leftover health status when the window ends', async () => {
    const { log, abortController } = start({
      inspect: vi
        .fn()
        .mockResolvedValue({ State: { Running: true, Health: { Status: 'healthy' } } }),
      mode: 'liveness',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log.info).toHaveBeenCalledWith(
      'Liveness watch window expired for container web — container stayed up',
    );
    abortController.abort();
  });
});

describe('HealthMonitor timer cleanup', () => {
  test('cleans up each timer once, and a repeated cleanup clears nothing', async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const { abortController } = start({ inspect: vi.fn().mockResolvedValue(UNHEALTHY) });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    // The poll's read limit, then the window timer.
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(2);

    // The abort listener runs cleanup again on already-cleared timers.
    abortController.abort();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(2);
    expect(clearIntervalSpy).not.toHaveBeenCalledWith(undefined);
    expect(clearTimeoutSpy).not.toHaveBeenCalledWith(undefined);
  });
});

describe('HealthMonitor rollback locking', () => {
  test('falls back to the plain per-container lock key and bypasses the global cap', async () => {
    const { abortController } = start({ inspect: vi.fn().mockResolvedValue(UNHEALTHY) });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockWithLocks).toHaveBeenCalledTimes(1);
    const expectedKey = buildContainerLockKey({ watcher: 'local', name: 'web' } as never);
    expect(mockWithLocks).toHaveBeenCalledWith([expectedKey], expect.any(Function), {
      bypassGlobalCap: true,
      dockerHostKeys: [dockerHostKey('local')],
    });
    abortController.abort();
  });

  test('takes the lock keys the trigger names instead of the per-container key', async () => {
    const getUpdateLockKeys = vi.fn().mockReturnValue(['compose:project', 'container:web']);
    const { abortController } = start({
      inspect: vi.fn().mockResolvedValue(UNHEALTHY),
      trigger: createTrigger({ getUpdateLockKeys }),
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(getUpdateLockKeys).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-123', name: 'web' }),
    );
    expect(mockWithLocks).toHaveBeenCalledWith(
      ['compose:project', 'container:web'],
      expect.any(Function),
      { bypassGlobalCap: true, dockerHostKeys: [dockerHostKey('local')] },
    );
    abortController.abort();
  });
});

describe('HealthMonitor rollback outcome records', () => {
  test('a successful rollback writes an empty-id audit and leaves no error record', async () => {
    mockGetAuditCounter.mockReturnValue(undefined);
    const { log, abortController } = start({ inspect: vi.fn().mockResolvedValue(UNHEALTHY) });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: '',
        action: 'auto-rollback',
        containerName: 'web',
        fromVersion: '2.0.0',
        toVersion: '1.0.0',
        status: 'success',
        details: 'Automatic rollback triggered by health check failure',
      }),
    );
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('Error inspecting'));
    abortController.abort();
  });

  test('a failed rollback writes an empty-id error audit without breaking the poll handler', async () => {
    mockGetAuditCounter.mockReturnValue(undefined);
    const trigger = createTrigger({
      stopAndRemoveContainer: vi.fn().mockRejectedValue(new Error('stop failed')),
    });
    const { log, abortController } = start({
      inspect: vi.fn().mockResolvedValue(UNHEALTHY),
      trigger,
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: '',
        action: 'auto-rollback',
        containerName: 'web',
        status: 'error',
        details: 'Auto-rollback failed: stop failed',
      }),
    );
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('Error inspecting'));
    abortController.abort();
  });

  test('counts a successful rollback once when the counter exists', async () => {
    const { abortController } = start({ inspect: vi.fn().mockResolvedValue(UNHEALTHY) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockAuditCounterInc).toHaveBeenCalledTimes(1);
    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'auto-rollback' });
    abortController.abort();
  });

  test('counts a failed rollback once when the counter exists', async () => {
    const trigger = createTrigger({
      stopAndRemoveContainer: vi.fn().mockRejectedValue(new Error('stop failed')),
    });
    const { abortController } = start({
      inspect: vi.fn().mockResolvedValue(UNHEALTHY),
      trigger,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockAuditCounterInc).toHaveBeenCalledTimes(1);
    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'auto-rollback' });
    abortController.abort();
  });
});

describe('HealthMonitor rollback reason', () => {
  test('health mode opens the rollback operation with the health-check reason', async () => {
    const { abortController } = start({ inspect: vi.fn().mockResolvedValue(UNHEALTHY) });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockStartOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-123', name: 'web' }),
      { fromVersion: '2.0.0', toVersion: '1.0.0', reason: 'health-check-failure' },
    );
    abortController.abort();
  });

  test('liveness mode opens the rollback operation with the liveness reason', async () => {
    const { abortController } = start({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false, ExitCode: 1 } }),
      mode: 'liveness',
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockStartOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-123', name: 'web' }),
      { fromVersion: '2.0.0', toVersion: '1.0.0', reason: 'liveness-failure' },
    );
    abortController.abort();
  });
});

describe('HealthMonitor restored-container check', () => {
  test('reports the restored container as not running when it cannot be found again', async () => {
    const trigger = createTrigger({
      getCurrentContainer: vi
        .fn()
        .mockResolvedValueOnce({ id: 'current' })
        .mockResolvedValueOnce(undefined),
    });
    const { abortController } = start({
      inspect: vi.fn().mockResolvedValue(UNHEALTHY),
      trigger,
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        details: 'Auto-rollback failed: restored container web is not running after the rollback',
      }),
    );
    abortController.abort();
  });

  test('reports the restored container as not running when its inspection has no State', async () => {
    const trigger = createTrigger({
      inspectContainer: vi
        .fn()
        .mockResolvedValueOnce({ Id: 'container-123', State: { Running: false } })
        .mockResolvedValueOnce({}),
    });
    const { abortController } = start({
      inspect: vi.fn().mockResolvedValue(UNHEALTHY),
      trigger,
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        details: 'Auto-rollback failed: restored container web is not running after the rollback',
      }),
    );
    abortController.abort();
  });
});

describe('a container recreated while its rollback waited', () => {
  test('is left alone, with no operation opened', async () => {
    const trigger = createTrigger({
      inspectContainer: vi.fn().mockResolvedValue({ Id: 'recreated', State: { Running: true } }),
    });
    const log = createLog();
    const { abortController } = start({
      inspect: vi.fn().mockResolvedValue(UNHEALTHY),
      trigger,
      log,
    });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(trigger.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(trigger.recreateContainer).not.toHaveBeenCalled();
    expect(mockStartOperation).not.toHaveBeenCalled();
    expect(mockInsertAudit).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      'Auto-rollback of container web skipped: it has been recreated since it was monitored',
    );
    abortController.abort();
  });
});

describe('the monitor of a container recreated while its rollback waited', () => {
  const ref = { name: 'web', watcher: 'local' };

  test('stops counting as active', async () => {
    const trigger = createTrigger({
      inspectContainer: vi.fn().mockResolvedValue({ Id: 'recreated', State: { Running: true } }),
    });
    const { abortController } = start({ inspect: vi.fn().mockResolvedValue(UNHEALTHY), trigger });
    registerRollbackMonitor(ref, abortController);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(abortController.signal.aborted).toBe(true);
    expect(isRollbackMonitorActive(ref)).toBe(false);
  });

  test('leaves a newer monitor for the same container active', async () => {
    const newer = new AbortController();
    const trigger = createTrigger({
      inspectContainer: vi.fn(async () => {
        registerRollbackMonitor(ref, newer);
        return { Id: 'recreated', State: { Running: true } };
      }),
    });
    const { abortController } = start({ inspect: vi.fn().mockResolvedValue(UNHEALTHY), trigger });
    registerRollbackMonitor(ref, abortController);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(newer.signal.aborted).toBe(false);
    expect(isRollbackMonitorActive(ref)).toBe(true);
    cancelRollbackMonitor(ref);
  });
});

describe('sharers that did not follow a rollback', () => {
  test('are recorded on its operation', async () => {
    const trigger = createTrigger({
      recreateSharedNamespaceDependents: vi.fn().mockResolvedValue(['Unable to recreate db (x)']),
    });
    const { abortController } = start({ inspect: vi.fn().mockResolvedValue(UNHEALTHY), trigger });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockRecordDependentFailures).toHaveBeenCalledWith('op-1', ['Unable to recreate db (x)']);
    expect(mockFinishOperation).toHaveBeenCalledWith('op-1', {});
    abortController.abort();
  });
});
