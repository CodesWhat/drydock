import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { computeUpdateEligibility } from '../../../model/update-eligibility.js';
import { withContainerUpdateLocks } from '../../../updates/update-locks.js';
import { isDrydockInitiatedStateChange } from '../../../watchers/providers/docker/container-state-alerts.js';
import Docker from './Docker.js';
import { startHealthMonitor } from './HealthMonitor.js';
import { cancelRollbackMonitor, registerRollbackMonitor } from './rollback-monitor-registry.js';

const {
  mockInsertAudit,
  mockGetBackups,
  mockGetContainer,
  mockUpdateContainer,
  mockGetContainers,
  operations,
} = vi.hoisted(() => ({
  mockInsertAudit: vi.fn(),
  mockGetBackups: vi.fn(),
  mockGetContainer: vi.fn(),
  mockUpdateContainer: vi.fn(),
  mockGetContainers: vi.fn(),
  operations: [] as Array<Record<string, unknown>>,
}));

// An in-memory operation store: enough of the real one for the state-alert
// suppression to read what the rollback wrote.
vi.mock('../../../store/update-operation.js', () => ({
  insertOperation: vi.fn((operation: Record<string, unknown>) => {
    const saved = { ...operation, id: `op-${operations.length + 1}` };
    operations.push(saved);
    return saved;
  }),
  getOperationById: vi.fn(),
  markOperationTerminal: vi.fn((id: string, patch: Record<string, unknown>) => {
    const operation = operations.find((candidate) => candidate.id === id);
    Object.assign(operation ?? {}, patch, { completedAt: new Date().toISOString() });
    return operation;
  }),
  getOperationsByContainerId: vi.fn((containerId: string) =>
    operations.filter((operation) => operation.containerId === containerId),
  ),
}));

vi.mock('../../../registry/index.js', () => ({ getState: vi.fn(() => ({ registry: {} })) }));
vi.mock('../../../store/audit.js', () => ({ insertAudit: mockInsertAudit }));
vi.mock('../../../store/backup.js', () => ({
  getBackupsForContainer: mockGetBackups,
  pruneOldBackups: vi.fn(),
}));
vi.mock('../../../prometheus/audit.js', () => ({ getAuditCounter: () => ({ inc: vi.fn() }) }));
vi.mock('../../../store/container.js', () => ({
  getContainer: mockGetContainer,
  getContainers: mockGetContainers,
  updateContainer: mockUpdateContainer,
  retainUpdateRollback: vi.fn(),
}));

function createLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

const BACKUP = {
  id: 'backup-1',
  containerId: 'old-id',
  containerName: 'web',
  imageName: 'library/nginx',
  imageTag: '1.0.0',
  imageDigest: 'sha256:kept',
  timestamp: new Date().toISOString(),
  triggerName: 'docker.update',
};

/**
 * A docker api double that tracks one container named `web` the way the
 * daemon does: a dead replacement the monitor found, and the container
 * `createContainer` makes, which only runs once `start()` was called on it.
 */
function createDockerApi(
  options: {
    startWorks?: boolean;
    replacementRunning?: boolean;
    unhealthy?: boolean;
    image?: string;
    imageId?: string | null;
  } = {},
) {
  const {
    startWorks = true,
    replacementRunning = false,
    unhealthy = false,
    image = 'library/nginx:2.0.0',
    imageId = 'sha256:running',
  } = options;
  const state = {
    current: { id: 'replacement-1', running: replacementRunning, removed: false },
    created: undefined as undefined | { id: string; running: boolean },
  };
  const start = vi.fn(async () => {
    if (startWorks && state.created) {
      state.created.running = true;
    }
  });
  const handle = (entry: { id: string; running: boolean }) => ({
    id: entry.id,
    inspect: async () => ({
      Name: '/web',
      Id: entry.id,
      Image: imageId,
      State: {
        Running: entry.running,
        ExitCode: 1,
        ...(unhealthy && entry === state.current ? { Health: { Status: 'unhealthy' } } : {}),
      },
      Config: { Image: image, Labels: {} },
      HostConfig: {},
      NetworkSettings: { Networks: {} },
      Mounts: [],
    }),
    stop: vi.fn(async () => {
      entry.running = false;
    }),
    remove: vi.fn(async () => {
      state.current.removed = true;
    }),
    start,
  });
  const dockerApi = {
    listContainers: async () => [],
    getContainer: vi.fn((idOrName: string) => {
      if (idOrName === 'web' || idOrName === 'replacement-1') {
        return state.created && state.current.removed
          ? handle(state.created)
          : handle(state.current);
      }
      return handle(state.created ?? state.current);
    }),
    createContainer: vi.fn(async () => {
      state.created = { id: 'restored-1', running: false };
      return handle(state.created);
    }),
    getImage: vi.fn(() => ({ inspect: async () => ({ Id: 'sha256:abc' }) })),
  };
  return { dockerApi, state, start };
}

function createRealDocker(log: ReturnType<typeof createLog>) {
  const docker = new Docker();
  docker.postStartLivenessGraceMs = 0;
  docker.log = log as never;
  docker.configuration = { autoremovetimeout: 1000 } as never;
  vi.spyOn(docker.runtimeConfigManager, 'getCloneRuntimeConfigOptions').mockResolvedValue({});
  vi.spyOn(docker, 'getRollbackIdentityBindingPolicy').mockReturnValue('disabled');
  return docker;
}

function createMonitored(overrides = {}) {
  return {
    id: 'old-id',
    name: 'web',
    watcher: 'local',
    labels: {},
    image: { registry: { name: 'hub' }, name: 'library/nginx', tag: { value: '1.0.0' } },
    updateKind: { kind: 'tag', remoteValue: '2.0.0' },
    result: { tag: '2.0.0', digest: 'sha256:bad' },
    ...overrides,
  };
}

function arm(
  dockerApi: unknown,
  triggerInstance: unknown,
  log: ReturnType<typeof createLog>,
  extra: Record<string, unknown> = {},
) {
  return startHealthMonitor({
    dockerApi,
    container: createMonitored(),
    containerId: 'replacement-1',
    containerName: 'web',
    backupImageTag: '2.0.0',
    backupScope: { containerName: 'web' },
    window: 300_000,
    interval: 10_000,
    mode: 'liveness',
    triggerInstance,
    log,
    ...extra,
  });
}

beforeEach(() => {
  operations.length = 0;
  vi.useFakeTimers();
  mockGetBackups.mockReturnValue([BACKUP]);
  mockGetContainer.mockReturnValue({ id: 'old-id', name: 'web', watcher: 'local' });
  mockGetContainers.mockReturnValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('rollback restores the pre-update running state', () => {
  test('leaves the replacement running when the tag-only backup cannot be inspected', async () => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi({ replacementRunning: true, unhealthy: true });
    const docker = createRealDocker(log);
    vi.mocked(docker.runtimeConfigManager.getCloneRuntimeConfigOptions).mockRestore();
    const current = dockerApi.getContainer('web');
    const backupImage = 'library/nginx:1.0.0';
    dockerApi.getImage.mockImplementation(() => ({
      inspect: async () => {
        throw new Error('image unavailable');
      },
    }));

    await expect(
      docker.stopAndRemoveContainer(current, await current.inspect(), createMonitored(), log, {
        dockerApi,
        image: backupImage,
      }),
    ).rejects.toThrow(backupImage);

    expect(state.current.running).toBe(true);
    expect(state.current.removed).toBe(false);
  });

  test('checks the old image again before removing the replacement', async () => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi({ replacementRunning: true });
    const docker = createRealDocker(log);
    vi.mocked(docker.runtimeConfigManager.getCloneRuntimeConfigOptions).mockResolvedValue({
      targetImageId: 'sha256:running',
    });
    const current = dockerApi.getContainer('web');

    await expect(
      docker.stopAndRemoveContainer(current, await current.inspect(), createMonitored(), log, {
        dockerApi,
        image: 'library/nginx:latest',
        expectedImageId: 'sha256:previous',
      }),
    ).rejects.toThrow('the tag no longer points to the previous image');

    expect(state.current.running).toBe(true);
    expect(state.current.removed).toBe(false);
  });

  test('creates from the inspected backup image when its tag moves during stop', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi({ replacementRunning: true, unhealthy: true });
    const docker = createRealDocker(log);
    vi.mocked(docker.runtimeConfigManager.getCloneRuntimeConfigOptions).mockRestore();
    vi.spyOn(docker, 'bindPulledImageIdentity').mockResolvedValue({});
    mockGetBackups.mockReturnValue([{ ...BACKUP, imageDigest: undefined }]);

    const backupId = `sha256:${'a'.repeat(64)}`;
    const movedId = `sha256:${'b'.repeat(64)}`;
    let tagImageId = backupId;
    const getImage = (image: string) => ({
      inspect: async () => ({
        Id: image === 'library/nginx:1.0.0' ? tagImageId : image,
        Config: { Cmd: ['serve'] },
      }),
    });
    const stop = docker.stopContainer.bind(docker);
    vi.spyOn(docker, 'stopContainer').mockImplementation(async (...args) => {
      await stop(...args);
      tagImageId = movedId;
    });

    const controller = arm({ ...dockerApi, getImage }, docker, log, {
      mode: 'health',
      container: createMonitored({ image: { ...createMonitored().image, id: backupId } }),
    });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Image: backupId,
        Labels: expect.objectContaining({
          'dd.runtime.rollback.image': `${backupId} library/nginx:1.0.0`,
        }),
      }),
    );
    controller.abort();
  });

  test('a liveness rollback starts the restored container although the replacement was dead', async () => {
    const log = createLog();
    const { dockerApi, state, start } = createDockerApi({ replacementRunning: false });
    const controller = arm(dockerApi, createRealDocker(log), log);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dockerApi.createContainer).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(state.created?.running).toBe(true);
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auto-rollback', status: 'success' }),
    );
    controller.abort();
  });

  test('a container that was stopped before the update is restored stopped', async () => {
    const log = createLog();
    const { dockerApi, start } = createDockerApi({ replacementRunning: false });
    const controller = arm(dockerApi, createRealDocker(log), log, { wasRunning: false });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dockerApi.createContainer).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auto-rollback', status: 'success' }),
    );
    controller.abort();
  });

  test('records success only after the restored container is seen running', async () => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi({ startWorks: false });
    const controller = arm(dockerApi, createRealDocker(log), log);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(state.created?.running).toBe(false);
    expect(mockInsertAudit).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'success' }),
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-rollback',
        status: 'error',
        details: expect.stringContaining('is not running after the rollback'),
      }),
    );
    expect(mockUpdateContainer).not.toHaveBeenCalled();
    controller.abort();
  });

  test('records an error when the restored container cannot be found again', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi();
    const docker = createRealDocker(log);
    const realGetCurrent = docker.getCurrentContainer.bind(docker);
    let calls = 0;
    vi.spyOn(docker, 'getCurrentContainer').mockImplementation(async (api, ref) => {
      calls += 1;
      return calls === 1 ? realGetCurrent(api, ref) : undefined;
    });
    const controller = arm(dockerApi, docker, log);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockInsertAudit).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
    controller.abort();
  });
});

describe('rollbacks record updateRollback so the eligibility gate blocks the candidate', () => {
  test.each([
    ['liveness', 'liveness-failure'],
    ['health', 'health-check-failure'],
  ] as const)('a %s rollback records %s for the rolled-back candidate', async (mode, reason) => {
    const log = createLog();
    const { dockerApi } = createDockerApi({
      unhealthy: mode === 'health',
      replacementRunning: mode === 'health',
    });
    const docker = createRealDocker(log);
    const controller = arm(dockerApi, docker, log, { mode });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockUpdateContainer).toHaveBeenCalledTimes(1);
    const written = mockUpdateContainer.mock.calls[0][0];
    expect(written.updateRollback).toEqual({
      recordedAt: expect.any(String),
      targetDigest: 'sha256:bad',
      targetTag: '2.0.0',
      reason,
      lastError: '',
    });

    // The gate then blocks the same candidate on the next evaluation.
    const eligibility = computeUpdateEligibility(
      {
        ...written,
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
        image: { registry: { name: 'hub' }, name: 'library/nginx', tag: { value: '1.0.0' } },
        result: { tag: '2.0.0', digest: 'sha256:bad' },
      } as never,
      { triggers: undefined, getActiveOperation: () => undefined, now: Date.now() },
    );
    expect(eligibility.blockers.map((b) => b.reason)).toContain('last-update-rolled-back');
    controller.abort();
  });
});

describe('a rollback of a replacement pinned to what was pulled', () => {
  test.each([
    ['the tag points at the failed image', 'sha256:old', 'sha256:running', 'sha256:running'],
    ['the previous image is unknown', undefined, 'sha256:running', 'sha256:old'],
    ['the failed image is unknown', 'sha256:old', null, 'sha256:old'],
    ['the failed image ID is empty', 'sha256:old', '', 'sha256:old'],
    ['both image IDs are the same', 'sha256:old', 'sha256:old', 'sha256:old'],
  ])('leaves the replacement intact when %s', async (_scenario, previousId, imageId, tagId) => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi({ image: 'library/nginx:latest', imageId });
    dockerApi.getImage.mockReturnValue({ inspect: async () => ({ Id: tagId }) });
    const docker = createRealDocker(log);
    const bind = vi.spyOn(docker, 'bindPulledImageIdentity').mockResolvedValue({
      imageIdentity: 'library/nginx:latest@sha256:bad',
    });
    mockGetBackups.mockReturnValue([{ ...BACKUP, imageTag: 'latest', imageDigest: undefined }]);

    const controller = arm(dockerApi, docker, log, {
      container: createMonitored({
        image: {
          id: previousId,
          registry: { name: 'hub' },
          tag: { value: 'latest' },
        },
      }),
      backupImageTag: 'latest',
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(bind).not.toHaveBeenCalled();
    expect(state.current.removed).toBe(false);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('previous image'));
    controller.abort();
  });

  test('leaves the replacement intact when the old tag changes during pull', async () => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi();
    let imageId = 'sha256:old';
    dockerApi.getImage.mockReturnValue({ inspect: async () => ({ Id: imageId }) });
    const docker = createRealDocker(log);
    vi.spyOn(docker, 'bindPulledImageIdentity').mockResolvedValue({});
    vi.mocked(docker.runtimeConfigManager.getCloneRuntimeConfigOptions).mockRestore();
    vi.spyOn(docker, 'pullRollbackImage').mockImplementation(async () => {
      imageId = 'sha256:running';
    });
    mockGetBackups.mockReturnValue([{ ...BACKUP, imageDigest: undefined }]);

    const controller = arm(dockerApi, docker, log, {
      container: createMonitored({
        image: { ...createMonitored().image, id: 'sha256:old' },
      }),
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(state.current.removed).toBe(false);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('previous image'));
    controller.abort();
  });

  test('records the pulled digest, not the one found at discovery', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi({
      image: 'library/nginx:2.0.0@sha256:0ddba11',
    });
    const docker = createRealDocker(log);
    const resyncRecreatedContainer = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(docker, 'getWatcher').mockReturnValue({ resyncRecreatedContainer });
    const controller = arm(dockerApi, docker, log);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(resyncRecreatedContainer).toHaveBeenCalledWith(expect.objectContaining({ name: 'web' }));
    expect(mockUpdateContainer.mock.calls[0][0].updateRollback).toMatchObject({
      targetDigest: 'sha256:0ddba11',
      targetTag: '2.0.0',
    });
    controller.abort();
  });
});

describe('rollbacks serialise with updates and can be cancelled', () => {
  test('a rollback waits for an update holding the container lock', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi();
    const controller = arm(dockerApi, createRealDocker(log), log);
    let releaseUpdate: () => void = () => {};
    const updateHolds = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    const update = withContainerUpdateLocks(['container:local:web'], () => updateHolds);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(dockerApi.createContainer).not.toHaveBeenCalled();

    releaseUpdate();
    await update;
    await vi.advanceTimersByTimeAsync(0);

    expect(dockerApi.createContainer).toHaveBeenCalledTimes(1);
    controller.abort();
  });

  test('a monitor cancelled while its rollback was queued stands down', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi();
    const controller = arm(dockerApi, createRealDocker(log), log);
    registerRollbackMonitor({ name: 'web', watcher: 'local' }, controller);
    let releaseUpdate: () => void = () => {};
    const updateHolds = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    const update = withContainerUpdateLocks(['container:local:web'], () => updateHolds);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(cancelRollbackMonitor({ name: 'web', watcher: 'local' })).toBe(true);
    releaseUpdate();
    await update;
    await vi.advanceTimersByTimeAsync(0);

    expect(dockerApi.createContainer).not.toHaveBeenCalled();
    expect(mockInsertAudit).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('monitoring was cancelled'));
  });

  test('uses the trigger lock keys when it provides them', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi();
    const docker = createRealDocker(log);
    const keys = vi.spyOn(docker, 'getUpdateLockKeys').mockReturnValue(['compose:local:stack']);
    const controller = arm(dockerApi, docker, log);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(keys).toHaveBeenCalled();
    controller.abort();
  });
});

describe('rollbacks are recorded as operations so state alerts stay quiet', () => {
  test('the container being stopped is covered while the rollback stops it, and the record closes as rolled-back', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi();
    const docker = createRealDocker(log);
    const coveredDuringStop: boolean[] = [];
    const realStop = docker.stopAndRemoveContainer.bind(docker);
    vi.spyOn(docker, 'stopAndRemoveContainer').mockImplementation(
      async (current, spec, container, logContainer, rollback) =>
        realStop(current, spec, container, logContainer, {
          ...rollback!,
          onStop: () => {
            rollback!.onStop!();
            coveredDuringStop.push(isDrydockInitiatedStateChange({ id: 'replacement-1' } as never));
          },
        }),
    );
    // Nothing covers the container before the rollback begins.
    expect(isDrydockInitiatedStateChange({ id: 'replacement-1' } as never)).toBe(false);
    const controller = arm(dockerApi, docker, log);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(coveredDuringStop).toEqual([true]);
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({
      kind: 'rollback',
      containerId: 'replacement-1',
      containerName: 'web',
      fromVersion: '2.0.0',
      toVersion: '1.0.0',
      status: 'rolled-back',
      phase: 'rolled-back',
    });
    // Still covered in the grace window after the operation closed.
    expect(isDrydockInitiatedStateChange({ id: 'replacement-1' } as never)).toBe(true);
    controller.abort();
  });

  test('a rollback that fails closes its operation as failed', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi({ startWorks: false });
    const controller = arm(dockerApi, createRealDocker(log), log);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(operations[0]).toMatchObject({
      kind: 'rollback',
      status: 'failed',
      phase: 'rollback-failed',
      lastError: expect.stringContaining('is not running after the rollback'),
    });
    controller.abort();
  });
});

describe('rollback waits to see the restored container stay up', () => {
  test('records an error when the restored container crash-loops', async () => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi();
    const getContainer = dockerApi.getContainer.getMockImplementation()!;
    dockerApi.getContainer.mockImplementation((idOrName: string) => {
      const found = getContainer(idOrName);
      if (!state.created?.running) {
        return found;
      }
      return {
        ...found,
        inspect: async () => ({
          ...(await found.inspect()),
          RestartCount: 3,
          State: { Running: true, Restarting: true, ExitCode: 1 },
        }),
      };
    });
    const docker = createRealDocker(log);
    docker.postStartLivenessGraceMs = 100;
    const controller = arm(dockerApi, docker, log);

    await vi.advanceTimersByTimeAsync(20_000);

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-rollback',
        status: 'error',
        details: expect.stringContaining('is restarting repeatedly after start'),
      }),
    );
    expect(mockInsertAudit).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auto-rollback', status: 'success' }),
    );
    controller.abort();
  });
});
