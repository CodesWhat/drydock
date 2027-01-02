import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as agents from '../../../agent/manager.js';
import { computeUpdateEligibility } from '../../../model/update-eligibility.js';
import { insertOperation, updateOperation } from '../../../store/update-operation.js';
import { withContainerUpdateLocks } from '../../../updates/update-locks.js';
import { isDrydockInitiatedStateChange } from '../../../watchers/providers/docker/container-state-alerts.js';
import { attachCreatedContainerCandidate } from './created-container-candidate.js';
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
  getOperationById: vi.fn((id: string) => operations.find((operation) => operation.id === id)),
  updateOperation: vi.fn((id: string, patch: Record<string, unknown>) => {
    const operation = operations.find((candidate) => candidate.id === id);
    Object.assign(operation!, patch);
    return operation;
  }),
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
  discardUpdateRollback: vi.fn(),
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
    autoRemove?: boolean;
    backupHealth?: string;
    failRestoreRename?: boolean;
  } = {},
) {
  const {
    startWorks = true,
    replacementRunning = false,
    unhealthy = false,
    image = 'library/nginx:2.0.0',
    imageId = 'sha256:running',
  } = options;
  const calls: string[] = [];
  type Entry = {
    id: string;
    name: string;
    running: boolean;
    removed: boolean;
    imageId: string | null;
  };
  const state = {
    current: {
      id: 'replacement-1',
      name: 'web',
      running: replacementRunning,
      removed: false,
      imageId,
    },
    created: undefined as Entry | undefined,
  };
  const start = vi.fn(async () => {
    if (startWorks && state.created) {
      state.created.running = true;
    }
  });
  const handle = (entry: Entry | undefined, id: string) => ({
    id,
    inspect: async () => {
      if (!entry || entry.removed) {
        throw Object.assign(new Error('No such container'), { statusCode: 404 });
      }
      return {
        Name: `/${entry.name}`,
        Id: entry.id,
        Image: entry.imageId,
        State: {
          Running: entry.running,
          Status: entry.running ? 'running' : 'created',
          ExitCode: 1,
          ...(unhealthy && entry === state.current ? { Health: { Status: 'unhealthy' } } : {}),
          ...(options.backupHealth && entry === state.created && entry.running
            ? { Health: { Status: options.backupHealth } }
            : {}),
        },
        Config: { Image: image, Labels: {} },
        HostConfig: options.autoRemove ? { AutoRemove: true } : {},
        NetworkSettings: { Networks: {} },
        Mounts: [],
      };
    },
    rename: vi.fn(async ({ name }: { name: string }) => {
      calls.push(`rename ${id} ${name}`);
      if (name === 'web' && options.failRestoreRename) {
        throw new Error('restore rename refused');
      }
      entry!.name = name;
    }),
    stop: vi.fn(async () => {
      calls.push(`stop ${id}`);
      entry!.running = false;
      if (options.autoRemove && entry === state.current) {
        entry.removed = true;
      }
    }),
    remove: vi.fn(async (args?: unknown) => {
      expect((args as { v?: boolean } | undefined)?.v).not.toBe(true);
      calls.push(`remove ${id}`);
      entry!.removed = true;
    }),
    wait: vi.fn(async () => {
      calls.push(`wait ${id}`);
      entry!.removed = true;
    }),
    start: async () => {
      calls.push(`start ${id}`);
      if (entry === state.current) {
        entry.running = true;
      } else {
        await start();
      }
    },
  });
  const dockerApi = {
    listContainers: async () => [],
    getContainer: vi.fn((idOrName: string) => {
      const entry = [state.current, state.created].find(
        (entry) => entry && (entry.id === idOrName || (!entry.removed && entry.name === idOrName)),
      );
      return handle(entry, entry?.id ?? idOrName);
    }),
    createContainer: vi.fn(async (payload: { Image: string }) => {
      calls.push('create restored-1');
      state.created = {
        id: 'restored-1',
        name: 'web',
        running: false,
        removed: false,
        imageId: payload.Image.includes('@') ? 'sha256:abc' : payload.Image,
      };
      return handle(state.created, state.created.id);
    }),
    getImage: vi.fn(() => ({ inspect: async () => ({ Id: 'sha256:abc' }) })),
  };
  return { dockerApi, state, start, calls };
}

function createRealDocker(log: ReturnType<typeof createLog>) {
  const docker = new Docker();
  docker.type = 'docker';
  docker.name = 'update';
  docker.postStartLivenessGraceMs = 0;
  docker.log = log as never;
  docker.configuration = { autoremovetimeout: 1000 } as never;
  vi.spyOn(docker.runtimeConfigManager, 'getCloneRuntimeConfigOptions').mockImplementation(
    async (_api, _spec, _image, _log, options) =>
      options?.pinTargetImage ? { targetImageId: 'sha256:abc' } : {},
  );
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
  test('keeps the current container when Docker definitively refuses the backup create', async () => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi({ replacementRunning: true, unhealthy: true });
    dockerApi.createContainer.mockRejectedValueOnce(
      Object.assign(new Error('create refused'), {
        statusCode: 400,
      }),
    );
    const controller = arm(dockerApi, createRealDocker(log), log, { mode: 'health' });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dockerApi.createContainer).toHaveBeenCalledOnce();
    expect(state.current).toMatchObject({ running: true, removed: false });
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        details: expect.stringContaining('previous container web was restored'),
      }),
    );
    controller.abort();
  });

  test('refuses to change the current container when recovery cannot be recorded', async () => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi({ replacementRunning: true, unhealthy: true });
    vi.mocked(insertOperation).mockImplementationOnce(() => {
      throw new Error('store offline');
    });
    const controller = arm(dockerApi, createRealDocker(log), log, { mode: 'health' });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dockerApi.createContainer).not.toHaveBeenCalled();
    expect(state.current).toMatchObject({ running: true, removed: false });
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        details: expect.stringContaining('record rollback'),
      }),
    );
    controller.abort();
  });

  test('does not rename or stop anything when onStop refuses', async () => {
    const log = createLog();
    const { dockerApi, calls } = createDockerApi({ replacementRunning: true });
    const docker = createRealDocker(log);
    const current = dockerApi.getContainer('replacement-1');
    const onStop = vi.fn(() => {
      expect(operations[0]).toMatchObject({
        containerId: 'replacement-1',
        oldContainerId: 'replacement-1',
        oldName: 'web',
        tempName: expect.stringMatching(/^web-old-\d+$/),
        oldContainerWasRunning: true,
        rollbackRecovery: { shouldRun: true },
        targetImage: 'sha256:abc',
        rollbackReason: 'manual-rollback',
      });
      throw new Error('onStop refused');
    });

    await expect(
      docker.rollbackNativeContainer(
        current,
        await current.inspect(),
        createMonitored({ id: current.id }),
        log,
        {
          dockerApi,
          image: 'library/nginx:1.0.0',
          shouldRun: true,
          reason: 'manual-rollback',
          onStop,
        },
      ),
    ).rejects.toThrow('onStop refused');
    expect(calls).toEqual([]);
    expect(onStop).toHaveBeenCalledOnce();
    expect(operations[0]).toMatchObject({ status: 'failed' });
  });

  test('keeps the original until the backup has been started and verified', async () => {
    const log = createLog();
    const { dockerApi, calls, state } = createDockerApi({
      replacementRunning: true,
      unhealthy: true,
    });
    const docker = createRealDocker(log);
    const followSharers = vi
      .spyOn(docker, 'recreateSharedNamespaceDependents')
      .mockResolvedValue(['vpn failed']);
    const controller = arm(dockerApi, docker, log, { mode: 'health' });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(calls).toEqual([
      expect.stringMatching(/^rename replacement-1 web-old-\d+$/),
      'create restored-1',
      'stop replacement-1',
      'start restored-1',
      'remove replacement-1',
    ]);
    expect(state.created).toMatchObject({ running: true });
    expect(followSharers).toHaveBeenCalledWith(
      dockerApi,
      'replacement-1',
      'web',
      log,
      expect.objectContaining({ restored: true }),
    );
    expect(operations[0]).toMatchObject({
      status: 'rolled-back',
      lastError: 'dependents_recreate_failed: vpn failed',
    });
    controller.abort();
  });

  test('records the UUID from the create payload before dispatching the native rollback create', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi();
    const docker = createRealDocker(log);
    const current = dockerApi.getContainer('replacement-1');
    const spec = await current.inspect();
    const create = dockerApi.createContainer.getMockImplementation()!;
    dockerApi.createContainer.mockImplementationOnce(async (payload) => {
      const labels = (payload as { Labels?: Record<string, string> }).Labels;
      const recreateId = labels?.['dd.runtime.recreate-id'];
      expect(recreateId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(labels).toMatchObject({ 'com.docker.compose.service': 'web' });
      expect(operations[0]).toMatchObject({
        phase: 'renamed',
        rollbackRecovery: { recreateId, shouldRun: false, gate: { targetDigest: 'sha256:bad' } },
      });
      expect(operations[0]).not.toHaveProperty('newContainerId');
      return create(payload);
    });

    await docker.rollbackNativeContainer(
      current,
      {
        ...spec,
        Config: {
          ...spec.Config,
          Labels: {
            'dd.runtime.recreate-id': 'previous-attempt',
            'com.docker.compose.service': 'web',
          },
        },
      },
      createMonitored({ id: current.id }),
      log,
      {
        dockerApi,
        image: `${BACKUP.imageName}:${BACKUP.imageTag}`,
        shouldRun: false,
        gate: { targetDigest: 'sha256:bad' },
        reason: 'manual-rollback',
        onStop: vi.fn(),
      },
    );

    expect(dockerApi.createContainer).toHaveBeenCalledOnce();
    expect(operations[0]).toMatchObject({ newContainerId: 'restored-1' });
  });

  test('restores the original without dispatching create if the create identity cannot be saved', async () => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi({ replacementRunning: true });
    const docker = createRealDocker(log);
    const current = dockerApi.getContainer('replacement-1');
    const write = vi.mocked(updateOperation).getMockImplementation()!;
    await vi.mocked(updateOperation).withImplementation(
      (id, patch) =>
        (patch?.rollbackRecovery as { recreateId?: string } | undefined)?.recreateId
          ? undefined
          : write(id, patch),
      async () => {
        await expect(
          docker.rollbackNativeContainer(
            current,
            await current.inspect(),
            createMonitored({ id: current.id }),
            log,
            {
              dockerApi,
              image: `${BACKUP.imageName}:${BACKUP.imageTag}`,
              shouldRun: true,
              reason: 'manual-rollback',
              onStop: vi.fn(),
            },
          ),
        ).rejects.toThrow('the previous container web was restored');
      },
    );
    expect(dockerApi.createContainer).not.toHaveBeenCalled();
    expect(state.current).toMatchObject({ name: 'web', running: true });
  });

  test('leaves a verified backup in place when removing the renamed container never answers', async () => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi({
      replacementRunning: true,
      unhealthy: true,
      backupHealth: 'healthy',
    });
    const docker = createRealDocker(log);
    const remove = vi
      .spyOn(docker, 'removeContainer')
      .mockImplementation(() => new Promise(() => {}));
    const controller = arm(dockerApi, docker, log, { mode: 'health', window: 900_000 });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(operations[0]).toMatchObject({ phase: 'health-gate-passed', status: 'in-progress' });
    await vi.advanceTimersByTimeAsync(300_000);

    expect(remove).toHaveBeenCalledOnce();
    expect(state.current).toMatchObject({ running: false, removed: false });
    expect(state.created).toMatchObject({ running: true, removed: false });
    expect(operations[0]).toMatchObject({
      status: 'rolled-back',
      lastError: expect.stringContaining('cleanup_old_failed: Removal of web-old-'),
    });
    controller.abort();
  });

  test('preserves the stopped manual target and its storage and network settings', async () => {
    const log = createLog();
    const { dockerApi, calls } = createDockerApi();
    const docker = createRealDocker(log);
    const current = dockerApi.getContainer('replacement-1');
    const original = await current.inspect();
    const PortBindings = { '80/tcp': [{ HostPort: '8080' }] };
    const IPAMConfig = { IPv4Address: '10.0.0.8' };
    const MacAddress = '02:42:0a:00:00:08';

    await docker.rollbackNativeContainer(
      current,
      {
        ...original,
        Config: { ...original.Config, MacAddress, Volumes: { '/data': {} } },
        HostConfig: { NetworkMode: 'custom', Binds: ['/host:/bind:ro'], PortBindings },
        NetworkSettings: { Networks: { custom: { IPAMConfig } } },
        Mounts: [{ Type: 'volume', Name: 'anonymous-volume', Destination: '/data', RW: true }],
      },
      createMonitored({ id: current.id, agent: 'remote' }),
      log,
      {
        dockerApi,
        image: 'library/nginx:1.0.0@sha256:kept',
        shouldRun: false,
        reason: 'manual-rollback',
        onStop: vi.fn(),
      },
    );

    expect(dockerApi.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Image: 'library/nginx:1.0.0@sha256:kept',
        HostConfig: expect.objectContaining({
          Binds: ['/host:/bind:ro', 'anonymous-volume:/data'],
          PortBindings,
        }),
        NetworkingConfig: { EndpointsConfig: { custom: { IPAMConfig, MacAddress } } },
      }),
    );
    expect(calls).toEqual([
      expect.stringMatching(/^rename replacement-1 web-old-/),
      'create restored-1',
      'remove replacement-1',
    ]);
  });

  test('restores the original if the commit checkpoint is missing', async () => {
    const log = createLog();
    const { dockerApi, state } = createDockerApi({ replacementRunning: true, unhealthy: true });
    const write = vi.mocked(updateOperation).getMockImplementation()!;
    const controller = arm(dockerApi, createRealDocker(log), log, { mode: 'health' });
    await vi.mocked(updateOperation).withImplementation(
      (id, patch) => (patch?.phase === 'health-gate-passed' ? undefined : write(id, patch)),
      () => vi.advanceTimersByTimeAsync(20_000),
    );
    expect(state.created).toMatchObject({ removed: true });
    expect(state.current).toMatchObject({ name: 'web', running: true, removed: false });
    expect(operations[0]).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('the recovery record is missing'),
    });
    controller.abort();
  });

  test('removes a candidate that does not use the verified backup image', async () => {
    const log = createLog();
    const { dockerApi, state, calls } = createDockerApi({
      replacementRunning: true,
      unhealthy: true,
    });
    const create = dockerApi.createContainer.getMockImplementation()!;
    dockerApi.createContainer.mockImplementationOnce(async (payload) => {
      const created = await create(payload);
      state.created!.imageId = 'sha256:wrong';
      return created;
    });
    const controller = arm(dockerApi, createRealDocker(log), log, { mode: 'health' });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(calls).not.toContain('stop replacement-1');
    expect(state.current).toMatchObject({ name: 'web', running: true, removed: false });
    expect(state.created).toMatchObject({ removed: true });
    expect(operations[0]).toMatchObject({
      lastError: expect.stringContaining('was not shown to be on rollback image'),
    });
    controller.abort();
  });

  test('restores after a stop applies but its answer is lost', async () => {
    const log = createLog();
    const { dockerApi, state, calls } = createDockerApi({
      replacementRunning: true,
      unhealthy: true,
    });
    const docker = createRealDocker(log);
    const stop = docker.stopContainer.bind(docker);
    vi.spyOn(docker, 'stopContainer').mockImplementationOnce(async (...args) => {
      await stop(...args);
      throw Object.assign(new Error('stop did not answer'), { statusCode: 504 });
    });
    const controller = arm(dockerApi, docker, log, { mode: 'health' });

    await vi.advanceTimersByTimeAsync(20_000);

    expect(state.current).toMatchObject({ name: 'web', running: true, removed: false });
    expect(state.created).toMatchObject({ removed: true });
    expect(calls).not.toContain('start restored-1');
    expect(operations[0]).toMatchObject({
      lastError: expect.stringContaining('stop did not answer'),
    });
    controller.abort();
  });

  test('rejects a candidate that exits during the liveness check', async () => {
    const log = createLog();
    const { dockerApi, state, start } = createDockerApi({
      replacementRunning: true,
      unhealthy: true,
      backupHealth: 'starting',
    });
    const docker = createRealDocker(log);
    docker.postStartLivenessGraceMs = 3_000;
    const startBackup = start.getMockImplementation()!;
    start.mockImplementationOnce(async () => {
      await startBackup();
      setTimeout(() => {
        state.created!.running = false;
      }, 500);
    });
    const controller = arm(dockerApi, docker, log, { mode: 'health' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(state.created).toMatchObject({ removed: true });
    expect(state.current).toMatchObject({ name: 'web', running: true });
    expect(operations[0]).toMatchObject({
      lastError: expect.stringContaining('exited within 3000ms of start'),
    });
    controller.abort();
  });

  test('checks the image labels before renaming a container that may have inline configs', async () => {
    const log = createLog();
    const { dockerApi, calls } = createDockerApi();
    const docker = createRealDocker(log);
    const current = dockerApi.getContainer('replacement-1');
    const spec = await current.inspect();
    const inspectLabels = vi
      .spyOn(docker, 'inspectImageLabels')
      .mockRejectedValue(new Error('image labels unavailable'));
    await expect(
      docker.rollbackNativeContainer(
        current,
        {
          ...spec,
          Config: {
            Labels: {
              'com.docker.compose.project.config_files': '/srv/compose.yml',
              'com.docker.compose.service': 'web',
            },
          },
        },
        createMonitored({ id: current.id }),
        log,
        {
          dockerApi,
          image: 'library/nginx:1.0.0',
          shouldRun: false,
          reason: 'manual-rollback',
          onStop: vi.fn(),
        },
      ),
    ).rejects.toThrow('image labels unavailable');
    expect(inspectLabels).toHaveBeenCalledWith(dockerApi, spec.Image, log, true);
    expect(calls).toEqual([]);
    expect(operations).toEqual([]);
  });

  test('resyncs the watcher on a restart after the committed original was removed', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi();
    const current = dockerApi.getContainer('replacement-1');
    const container = createMonitored({ id: current.id });
    const operationId = await createRealDocker(log).rollbackNativeContainer(
      current,
      await current.inspect(),
      container,
      log,
      {
        dockerApi,
        image: 'library/nginx:1.0.0',
        shouldRun: false,
        reason: 'manual-rollback',
        gate: { targetDigest: 'sha256:bad' },
        onStop: vi.fn(),
      },
    );
    const restarted = createRealDocker(log);
    const resyncRecreatedContainer = vi.fn();
    vi.spyOn(restarted, 'getWatcher').mockReturnValue({ resyncRecreatedContainer } as never);

    await restarted.reconcileInProgressContainerUpdateOperation(
      dockerApi,
      container,
      log,
      operationId,
    );

    expect(resyncRecreatedContainer).toHaveBeenCalledWith(container);
    expect(operations[0]).toMatchObject({ status: 'rolled-back' });
    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        updateRollback: expect.objectContaining({ targetDigest: 'sha256:bad' }),
      }),
    );
  });

  test.each([false, true])(
    'retries a definite network-address refusal once (candidate created: %s)',
    async (partial) => {
      const log = createLog();
      const { dockerApi, calls } = createDockerApi({ replacementRunning: true, unhealthy: true });
      const create = dockerApi.createContainer.getMockImplementation()!;
      dockerApi.createContainer.mockImplementationOnce(async (payload) => {
        const error = Object.assign(new Error('Address already in use'), { statusCode: 409 });
        if (partial) {
          attachCreatedContainerCandidate(error, await create(payload));
        }
        calls.push('refused network allocation');
        throw error;
      });
      const docker = createRealDocker(log);
      const stopContainer = docker.containerUpdateExecutor.stopContainer;
      vi.spyOn(docker.containerUpdateExecutor, 'stopContainer').mockImplementationOnce(
        (...args) => {
          expect(operations[0]).toMatchObject({
            phase: 'renamed',
            oldContainerStopped: false,
            rollbackRecovery: { stopBeforeCreateRetry: true },
          });
          return stopContainer(...args);
        },
      );
      const controller = arm(dockerApi, docker, log, { mode: 'health' });

      await vi.advanceTimersByTimeAsync(10_000);

      expect(dockerApi.createContainer).toHaveBeenCalledTimes(2);
      const [first, retry] = dockerApi.createContainer.mock.calls.map(
        ([payload]) =>
          (payload as { Labels: Record<string, string> }).Labels['dd.runtime.recreate-id'],
      );
      expect(retry).not.toBe(first);
      expect(operations[0]).toMatchObject({ rollbackRecovery: { recreateId: retry } });
      expect(calls.slice(partial ? 2 : 1)).toEqual([
        'refused network allocation',
        ...(partial ? ['remove restored-1'] : []),
        'stop replacement-1',
        'create restored-1',
        'start restored-1',
        'remove replacement-1',
      ]);
      expect(operations[0]).toMatchObject({ status: 'rolled-back' });
      controller.abort();
    },
  );

  test('leaves the original running if the stop before create retry cannot be recorded', async () => {
    const log = createLog();
    const { dockerApi, state, calls } = createDockerApi({
      replacementRunning: true,
      unhealthy: true,
    });
    dockerApi.createContainer.mockRejectedValueOnce(
      Object.assign(new Error('Address already in use'), { statusCode: 409 }),
    );
    const update = vi.mocked(updateOperation);
    const write = update.getMockImplementation()!;
    const controller = arm(dockerApi, createRealDocker(log), log, { mode: 'health' });

    await update.withImplementation(
      (id, patch) =>
        patch?.rollbackRecovery?.stopBeforeCreateRetry ? undefined : write(id, patch),
      () => vi.advanceTimersByTimeAsync(10_000),
    );

    expect(dockerApi.createContainer).toHaveBeenCalledOnce();
    expect(calls).not.toContain('stop replacement-1');
    expect(state.current).toMatchObject({ name: 'web', running: true });
    expect(operations[0]).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('Cannot record the rollback stop for web'),
    });
    controller.abort();
  });

  test('does not retry a network error when the daemon did not confirm a refusal', async () => {
    const log = createLog();
    const { dockerApi, calls } = createDockerApi({ replacementRunning: true, unhealthy: true });
    dockerApi.createContainer.mockRejectedValueOnce(
      Object.assign(new Error('Address already in use'), { statusCode: 504 }),
    );
    const controller = arm(dockerApi, createRealDocker(log), log, { mode: 'health' });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dockerApi.createContainer).toHaveBeenCalledOnce();
    expect(calls).toEqual([
      expect.stringMatching(/^rename replacement-1 web-old-/),
      'rename replacement-1 web',
    ]);
    controller.abort();
  });

  test.each([
    ['start refusal', false, 'start refused'],
    ['failed restoration', true, 'could not be restored'],
  ] as const)(
    'compensates for %s using the replacement id',
    async (_case, failRestoreRename, message) => {
      const log = createLog();
      const { dockerApi, state, calls, start } = createDockerApi({
        replacementRunning: true,
        unhealthy: true,
        failRestoreRename,
      });
      start.mockRejectedValueOnce(Object.assign(new Error('start refused'), { statusCode: 400 }));
      const controller = arm(dockerApi, createRealDocker(log), log, { mode: 'health' });

      await vi.advanceTimersByTimeAsync(20_000);

      expect(state.created?.removed).toBe(true);
      expect(state.current).toMatchObject({ running: true, removed: false });
      expect(calls).toContain('remove restored-1');
      expect(calls).not.toContain('remove replacement-1');
      expect(operations[0]).toMatchObject({
        status: 'failed',
        lastError: expect.stringContaining(message),
      });
      expect(state.current.name).toEqual(
        failRestoreRename ? expect.stringMatching(/^web-old-/) : 'web',
      );
      controller.abort();
    },
  );

  test.each(['unhealthy', 'starting'])(
    'keeps a running backup reporting %s',
    async (backupHealth) => {
      const log = createLog();
      const { dockerApi, state } = createDockerApi({
        replacementRunning: true,
        unhealthy: true,
        backupHealth,
      });
      const docker = createRealDocker(log);
      const healthGate = vi.spyOn(docker.containerUpdateExecutor, 'waitForContainerHealthy');
      const controller = arm(dockerApi, docker, log, { mode: 'health' });

      await vi.advanceTimersByTimeAsync(10_000);

      expect(state.created).toMatchObject({ running: true, removed: false });
      expect(state.current.removed).toBe(true);
      expect(healthGate).not.toHaveBeenCalled();
      expect(operations[0]).toMatchObject({ status: 'rolled-back', phase: 'rolled-back' });
      controller.abort();
    },
  );

  test.each([true, false])(
    'keeps stop and recreate for AutoRemove containers (was running: %s)',
    async (wasRunning) => {
      const log = createLog();
      const { dockerApi, calls } = createDockerApi({
        replacementRunning: wasRunning,
        unhealthy: true,
        autoRemove: true,
      });
      const controller = arm(dockerApi, createRealDocker(log), log, {
        mode: wasRunning ? 'health' : 'liveness',
        wasRunning,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toEqual([
        ...(wasRunning ? ['stop replacement-1'] : []),
        'wait replacement-1',
        'create restored-1',
        ...(wasRunning ? ['start restored-1'] : []),
      ]);
      expect(operations[0]).toMatchObject({ status: 'rolled-back' });
      expect(operations[0]).not.toHaveProperty('rollbackRecovery');
      controller.abort();
    },
  );

  test('keeps a deferred rename recovery operation open', async () => {
    const log = createLog();
    const { dockerApi } = createDockerApi();
    const docker = createRealDocker(log);
    const current = dockerApi.getContainer('replacement-1');
    vi.spyOn(docker.containerUpdateExecutor, 'renameForReplacement').mockImplementationOnce(
      async ({ operationId }) => {
        updateOperation(operationId!, { phase: 'rollback-deferred' });
        throw new Error('rename outcome could not be confirmed');
      },
    );

    await expect(
      docker.rollbackNativeContainer(
        current,
        await current.inspect(),
        createMonitored({ id: current.id }),
        log,
        {
          dockerApi,
          image: 'library/nginx:1.0.0',
          shouldRun: false,
          reason: 'manual-rollback',
          onStop: vi.fn(),
        },
      ),
    ).rejects.toThrow('rename outcome could not be confirmed');
    expect(operations[0]).toMatchObject({ status: 'in-progress', phase: 'rollback-deferred' });
  });

  test.each(['local', 'connected agent', 'disconnected agent', 'store failure'])(
    'handles an unanswered restore after a failed rollback (%s)',
    async (scenario) => {
      const log = createLog();
      const { dockerApi, state } = createDockerApi({ replacementRunning: true });
      const docker = createRealDocker(log);
      const current = dockerApi.getContainer('replacement-1');
      const rename = current.rename.getMockImplementation()!;
      current.rename
        .mockImplementationOnce(rename)
        .mockRejectedValueOnce(
          Object.assign(new Error('rename did not answer'), { statusCode: 504 }),
        );
      dockerApi.createContainer.mockRejectedValueOnce(
        Object.assign(new Error('backup create refused'), { statusCode: 400 }),
      );
      const getWatcher = vi.spyOn(docker, 'getWatcher').mockReturnValue({ dockerApi } as never);
      const remote = scenario.endsWith('agent');
      const container = createMonitored({ id: current.id, agent: remote ? 'remote' : undefined });
      mockGetContainer.mockReturnValue(container);
      vi.spyOn(agents, 'getAgent').mockReturnValue({
        isConnected: scenario === 'connected agent',
      } as never);
      const write = vi.mocked(updateOperation).getMockImplementation()!;
      await vi.mocked(updateOperation).withImplementation(
        (id, patch) => {
          if (scenario === 'store failure' && patch?.phase === 'rollback-deferred') {
            throw new Error('store refused recovery');
          }
          return write(id, patch);
        },
        async () => {
          await expect(
            docker.rollbackNativeContainer(current, await current.inspect(), container, log, {
              dockerApi,
              image: 'library/nginx:1.0.0',
              shouldRun: true,
              reason: 'manual-rollback',
              onStop: vi.fn(),
            }),
          ).rejects.toThrow(
            'backup create refused; Docker did not confirm restoration of web. Rollback recovery is pending.',
          );
        },
      );

      expect(state.current.name).toMatch(/^web-old-/);
      expect(operations[0]).toMatchObject({
        status: 'in-progress',
        phase: scenario === 'store failure' ? 'rollback-started' : 'rollback-deferred',
        rollbackReason: 'manual-rollback',
        lastError: 'backup create refused',
      });
      expect(operations[0]).not.toHaveProperty('completedAt');
      expect(isDrydockInitiatedStateChange(container as never)).toBe(true);

      if (scenario === 'store failure') return;

      await vi.runAllTimersAsync();

      if (scenario === 'disconnected agent') {
        expect(getWatcher).not.toHaveBeenCalled();
        expect(operations[0]).toMatchObject({ status: 'in-progress', phase: 'rollback-deferred' });
        return;
      }
      expect(state.current).toMatchObject({ name: 'web', running: true, removed: false });
      expect(operations[0]).toMatchObject({
        status: 'failed',
        phase: 'rollback-failed',
        lastError: 'Rollback interrupted; the prior container web was restored',
      });
    },
  );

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

  test('creates from the inspected backup image when its tag moves after rename', async () => {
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
    const rename = docker.containerUpdateExecutor.renameForReplacement.bind(
      docker.containerUpdateExecutor,
    );
    vi.spyOn(docker.containerUpdateExecutor, 'renameForReplacement').mockImplementation(
      async (...args) => {
        await rename(...args);
        tagImageId = movedId;
      },
    );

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
    const getContainer = dockerApi.getContainer.getMockImplementation()!;
    dockerApi.getContainer.mockImplementation((id) =>
      id === 'restored-1'
        ? {
            ...getContainer(id),
            inspect: async () => {
              throw new Error('replacement disappeared');
            },
          }
        : getContainer(id),
    );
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
    const { dockerApi } = createDockerApi({ replacementRunning: true, unhealthy: true });
    const docker = createRealDocker(log);
    const coveredDuringStop: boolean[] = [];
    const realStop = docker.stopContainer.bind(docker);
    vi.spyOn(docker, 'stopContainer').mockImplementation(async (...args) => {
      coveredDuringStop.push(isDrydockInitiatedStateChange({ id: 'replacement-1' } as never));
      return realStop(...args);
    });
    // Nothing covers the container before the rollback begins.
    expect(isDrydockInitiatedStateChange({ id: 'replacement-1' } as never)).toBe(false);
    const controller = arm(dockerApi, docker, log, { mode: 'health' });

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
      return {
        ...found,
        inspect: async () => {
          const spec = await found.inspect();
          return found.id === state.created?.id && state.created.running
            ? { ...spec, RestartCount: 3, State: { Running: true, Restarting: true, ExitCode: 1 } }
            : spec;
        },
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
