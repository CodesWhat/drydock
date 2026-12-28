import {
  configurationValid,
  createMockLog,
  createTriggerContainer,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';

// The helper registers the store mocks, so these must load after it.
const backupStore = await import('../../../store/backup.js');
const storeContainer = await import('../../../store/container.js');

registerCommonDockerBeforeEach();
const { mockGetOperationById, mockMarkOperationTerminal, mockUpdateOperation } =
  getDockerTestMocks();

const originalLog = docker.log;
const originalConfiguration = docker.configuration;

afterEach(() => {
  vi.useRealTimers();
  docker.log = originalLog;
  docker.configuration = originalConfiguration;
  delete (docker as { agent?: unknown }).agent;
});

describe('component wiring', () => {
  test('every component reads the trigger logger lazily', () => {
    const sentinel = createMockLog('info', 'warn', 'debug');
    docker.log = sentinel as never;
    expect(docker.runtimeConfigManager.getLogger()).toBe(sentinel);
    expect(docker.hookExecutor.getLogger()).toBe(sentinel);
    expect(docker.rollbackMonitor.getLogger()).toBe(sentinel);
    expect(docker.updateLifecycleExecutor.logger.getLogger()).toBe(sentinel);
  });

  test('the self-update helper asks the trigger for its finalize endpoint and secret', () => {
    vi.spyOn(docker, 'getSelfUpdateFinalizeUrl').mockReturnValue('http://finalize.test/x');
    vi.spyOn(docker, 'getSelfUpdateFinalizeSecret').mockImplementation(
      (operationId: string) => `secret-for-${operationId}`,
    );
    expect(docker.selfUpdateOrchestrator.resolveFinalizeUrl()).toBe('http://finalize.test/x');
    expect(docker.selfUpdateOrchestrator.resolveFinalizeSecret('op-9')).toBe('secret-for-op-9');
  });

  test('the executor, rollback monitor and lifecycle see this trigger', () => {
    vi.spyOn(docker, 'getId').mockReturnValue('docker.wired');
    expect(docker.containerUpdateExecutor.getTriggerId()).toBe('docker.wired');
    expect(docker.rollbackMonitor.getTriggerInstance()).toBe(docker);
    const container = createTriggerContainer();
    expect(docker.rollbackMonitor.resolveContainerBackupScope(container)).toEqual(
      docker.resolveContainerBackupScope(container),
    );
  });

  test('backups are pruned to the configured count in the container scope', () => {
    const container = createTriggerContainer();
    docker.configuration = { ...configurationValid, backupcount: 7 };
    expect(docker.updateLifecycleExecutor.postUpdate.getBackupCount()).toBe(7);
    docker.updateLifecycleExecutor.postUpdate.pruneOldBackups(container, 7);
    expect(backupStore.pruneOldBackups).toHaveBeenCalledWith(
      docker.resolveContainerBackupScope(container),
      7,
    );
    docker.configuration = undefined as never;
    expect(docker.updateLifecycleExecutor.postUpdate.getBackupCount()).toBeUndefined();
  });

  test('scan phases are recorded on the update operation', () => {
    docker.updateLifecycleExecutor.runtimeUpdate.setOperationPhase('op-1', 'sbom-generating');
    expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', { phase: 'sbom-generating' });
  });

  test('the security gate reads containers from the store', async () => {
    const stored = { id: 'c1' };
    vi.mocked(storeContainer.getContainer).mockReturnValue(stored as never);
    const gate = docker.getSecurityGate() as unknown as {
      stateStore: { getContainer: (id: string) => unknown };
    };
    expect(gate.stateStore.getContainer('c1')).toBe(stored);
    expect(storeContainer.getContainer).toHaveBeenCalledWith('c1');
  });

  test('pruning an image through the gate tolerates a missing docker api', async () => {
    const gate = (
      docker.getSecurityGate() as unknown as {
        scanCache: { pruneImage: (image: string, dockerApi: unknown) => Promise<void> };
      }
    ).scanCache;
    await expect(gate.pruneImage('img:1', undefined)).resolves.toBeUndefined();
    const remove = vi.fn().mockResolvedValue(undefined);
    const getImage = vi.fn().mockReturnValue({ remove });
    await gate.pruneImage('img:1', { getImage });
    expect(getImage).toHaveBeenCalledWith('img:1');
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe('helper image reference', () => {
  const resolveHelperImage = (container) =>
    (
      docker.selfUpdateOrchestrator as unknown as {
        resolveHelperImage: (c: unknown) => Promise<string | undefined>;
      }
    ).resolveHelperImage(container);

  function helperRow(image) {
    vi.spyOn(docker, 'findControllerHelperContainer').mockResolvedValue({
      name: 'drydock',
      image,
    } as never);
  }

  test('no helper row, or one without a name or tag, gives no reference', async () => {
    vi.spyOn(docker, 'isSelfUpdate').mockReturnValue(false);
    vi.spyOn(docker, 'findControllerHelperContainer').mockResolvedValue(undefined);
    await expect(resolveHelperImage({})).resolves.toBeUndefined();
    helperRow(undefined);
    await expect(resolveHelperImage({})).resolves.toBeUndefined();
    helperRow({ name: 'drydock' });
    await expect(resolveHelperImage({})).resolves.toBeUndefined();
    helperRow({ name: 'drydock', tag: {} });
    await expect(resolveHelperImage({})).resolves.toBeUndefined();
    helperRow({ tag: { value: '1.0.0' } });
    await expect(resolveHelperImage({})).resolves.toBeUndefined();
  });

  test('a self-update never resolves a helper image', async () => {
    vi.spyOn(docker, 'isSelfUpdate').mockReturnValue(true);
    const find = vi.spyOn(docker, 'findControllerHelperContainer');
    await expect(resolveHelperImage({})).resolves.toBeUndefined();
    expect(find).not.toHaveBeenCalled();
  });

  test('the resolved registry names the image when there is one', async () => {
    vi.spyOn(docker, 'isSelfUpdate').mockReturnValue(false);
    helperRow({ name: 'drydock', tag: { value: '1.0.0' }, registry: { url: 'x' } });
    const getImageFullName = vi.fn().mockReturnValue('daemon/drydock:1.0.0');
    vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({ getImageFullName } as never);
    await expect(resolveHelperImage({})).resolves.toBe('daemon/drydock:1.0.0');
    expect(getImageFullName).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'drydock' }),
      '1.0.0',
    );
  });

  test('without a usable registry manager the reference is built by hand', async () => {
    vi.spyOn(docker, 'isSelfUpdate').mockReturnValue(false);
    vi.spyOn(docker, 'resolveRegistryManager').mockImplementation(() => {
      throw new Error('no manager');
    });
    helperRow({ name: 'drydock', tag: { value: '1.0.0' } });
    await expect(resolveHelperImage({})).resolves.toBe('drydock:1.0.0');
    helperRow({
      name: 'codeswhat/drydock',
      tag: { value: '1.0.0' },
      registry: { url: 'https://ghcr.io/v2' },
    });
    await expect(resolveHelperImage({})).resolves.toBe('ghcr.io/codeswhat/drydock:1.0.0');
    helperRow({
      name: 'library/drydock',
      tag: { value: '1.0.0' },
      registry: { url: 'https://registry-1.docker.io/v2' },
    });
    await expect(resolveHelperImage({})).resolves.toBe('library/drydock:1.0.0');
  });

  test('only a leading Docker Hub host is stripped from the built reference', async () => {
    vi.spyOn(docker, 'isSelfUpdate').mockReturnValue(false);
    vi.spyOn(docker, 'resolveRegistryManager').mockImplementation(() => {
      throw new Error('no manager');
    });
    helperRow({
      name: 'mirror/docker.io/drydock',
      tag: { value: '1.0.0' },
      registry: { url: 'https://ghcr.io/v2' },
    });
    await expect(resolveHelperImage({})).resolves.toBe('ghcr.io/mirror/docker.io/drydock:1.0.0');
  });
});

describe('deferred reconciliation', () => {
  const schedule = (name = 'web', operationId = 'op-1', delay = 1000) =>
    docker.containerUpdateExecutor.scheduleDeferredReconciliation(name, operationId, delay);

  let reconcile: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    reconcile = vi
      .spyOn(docker.containerUpdateExecutor, 'reconcileInProgressContainerUpdateOperation')
      .mockResolvedValue(undefined as never) as never;
    vi.spyOn(docker, 'getWatcher').mockReturnValue({ dockerApi: { id: 'api' } } as never);
    mockGetOperationById.mockReturnValue(undefined);
  });

  test('does nothing when the container is no longer known', async () => {
    const warn = vi.fn();
    docker.log = { warn, child: vi.fn() } as never;
    vi.mocked(storeContainer.getContainers).mockReturnValue([]);
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reconcile).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  test('prefers the container named by the operation', async () => {
    const byOperation = { id: 'by-op', name: 'web' };
    mockGetOperationById.mockReturnValue({ containerId: 'by-op' });
    vi.mocked(storeContainer.getContainer).mockReturnValue(byOperation as never);
    vi.mocked(storeContainer.getContainers).mockReturnValue([
      { id: 'other', name: 'web' },
    ] as never);
    docker.log = { child: vi.fn().mockReturnValue('child-log') } as never;
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(storeContainer.getContainer).toHaveBeenCalledWith('by-op');
    expect(reconcile).toHaveBeenCalledWith({ id: 'api' }, byOperation, 'child-log', 'op-1');
  });

  test('falls back to the name match on this trigger agent only', async () => {
    const local = { id: 'local', name: 'web' };
    vi.mocked(storeContainer.getContainers).mockReturnValue([
      { id: 'edge', name: 'web', agent: 'edge' },
      { id: 'other-name', name: 'db' },
      local,
    ] as never);
    const child = vi.fn().mockReturnValue('child-log');
    docker.log = { child } as never;
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(child).toHaveBeenCalledWith({ container: 'web' });
    expect(reconcile).toHaveBeenCalledWith({ id: 'api' }, local, 'child-log', 'op-1');

    reconcile.mockClear();
    (docker as { agent?: unknown }).agent = 'edge';
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reconcile).toHaveBeenCalledWith(
      { id: 'api' },
      expect.objectContaining({ id: 'edge' }),
      'child-log',
      'op-1',
    );
  });

  test('a trigger with no logger at all still reconciles', async () => {
    vi.mocked(storeContainer.getContainers).mockReturnValue([
      { id: 'local', name: 'web' },
    ] as never);
    docker.log = undefined as never;
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(typeof reconcile.mock.calls[0][2].info).toBe('function');
  });

  test('a logger without child gets a silent stand-in', async () => {
    vi.mocked(storeContainer.getContainers).mockReturnValue([
      { id: 'local', name: 'web' },
    ] as never);
    docker.log = { warn: vi.fn() } as never;
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    const logContainer = reconcile.mock.calls[0][2];
    expect(Object.keys(logContainer).sort()).toEqual(['debug', 'info', 'warn']);
    expect(() => {
      logContainer.info();
      logContainer.warn();
      logContainer.debug();
    }).not.toThrow();
  });

  test('a failed reconciliation fails the operation unless it is already settled or a self-update', async () => {
    vi.mocked(storeContainer.getContainers).mockReturnValue([
      { id: 'local', name: 'web' },
    ] as never);
    const warn = vi.fn();
    docker.log = { warn, child: vi.fn().mockReturnValue({}) } as never;
    reconcile.mockRejectedValue(new Error('daemon gone'));

    mockGetOperationById.mockReturnValue({ kind: 'update', status: 'in-progress' });
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(warn).toHaveBeenCalledWith('Deferred reconciliation failed for web: daemon gone');
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'failed',
      phase: 'failed',
      lastError: 'daemon gone',
    });

    mockMarkOperationTerminal.mockClear();
    mockGetOperationById.mockReturnValue({ kind: 'self-update', status: 'in-progress' });
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    mockGetOperationById.mockReturnValue({ kind: 'update', status: 'succeeded' });
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('a rejection without an error object and a logger without warn do not escape', async () => {
    vi.mocked(storeContainer.getContainers).mockReturnValue([
      { id: 'local', name: 'web' },
    ] as never);
    docker.log = { child: vi.fn().mockReturnValue({}) } as never;
    reconcile.mockRejectedValue(undefined);
    mockGetOperationById.mockReturnValue({ kind: 'update', status: 'queued' });
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockMarkOperationTerminal).toHaveBeenCalledTimes(1);

    docker.log = { child: vi.fn().mockReturnValue({}), warn: vi.fn() } as never;
    reconcile.mockRejectedValue(null);
    const warn = (docker.log as { warn: ReturnType<typeof vi.fn> }).warn;
    schedule();
    await vi.advanceTimersByTimeAsync(1000);
    expect(warn).toHaveBeenCalledWith('Deferred reconciliation failed for web: null');
  });
});
