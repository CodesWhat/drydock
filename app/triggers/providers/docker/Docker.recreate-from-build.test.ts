import {
  configurationValid,
  createMockLog,
  createPruneContainer,
  createPruneDockerApi,
  createPruneRegistry,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';

const backupStore = await import('../../../store/backup.js');

registerCommonDockerBeforeEach();
const {
  mockGetOperationById,
  mockIsOperationCancelRequested,
  mockMarkOperationTerminal,
  mockUpdateOperation,
} = getDockerTestMocks();

const IMAGE = `sha256:${'a'.repeat(64)}`;
const PREVIOUS = `sha256:${'b'.repeat(64)}`;

function createContainer(image: Record<string, unknown> = {}) {
  return {
    id: '123456789',
    name: 'web',
    watcher: 'local',
    image: {
      id: PREVIOUS,
      name: 'library/web',
      registry: { name: 'hub', url: 'registry' },
      tag: { value: '1.0.0' },
      digest: { repo: 'sha256:previous' },
      ...image,
    },
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
    result: { tag: '2.0.0' },
  };
}

const plan = {
  buildId: 'build-1',
  hostId: 'docker.local',
  tag: 'me/web:stable',
  imageId: IMAGE,
  targets: [{ id: '123456789', name: 'web', previousImageId: PREVIOUS }],
};

function createHarness() {
  const log = createMockLog('info', 'warn', 'debug', 'error');
  docker.log = { ...log, child: () => log } as never;
  const get = vi.fn().mockResolvedValue('archive');
  const dockerApi = { getImage: vi.fn(() => ({ get })) };
  const registry = { id: 'registry' };
  const calls: string[] = [];
  const record =
    <T>(name: string, value?: T) =>
    async () => {
      calls.push(name);
      return value as T;
    };

  vi.spyOn(docker, 'getWatcher').mockReturnValue({ dockerApi } as never);
  const execute = vi
    .spyOn(docker.containerUpdateExecutor, 'executeBuiltImage')
    .mockImplementation(async (_dockerApi, _container, _log, request) => {
      await request.recheck();
      await request.verifyAndPrepare('op-1', IMAGE);
      await request.recheck();
      calls.push('replace');
      await request.afterReplace('replacement-id');
      calls.push('unlock');
      return true;
    });
  const resolveRegistry = vi
    .spyOn(docker, 'resolveRegistryManager')
    .mockReturnValue(registry as never);
  const hookConfig = { hookPreAbort: true };
  const buildHookConfig = vi
    .spyOn(docker, 'buildHookConfig')
    .mockImplementation(record('hook-config', hookConfig) as never);
  vi.spyOn(docker, 'recordHookConfigurationAudit').mockImplementation(() => {});
  const verify = vi
    .spyOn(docker, 'verifySignaturePreUpdate')
    .mockImplementation(record('signature'));
  const scan = vi.spyOn(docker, 'scanAndGatePostPull').mockImplementation(record('scan'));
  const preHook = vi.spyOn(docker, 'runPreUpdateHook').mockImplementation(record('pre-hook'));
  const prune = vi.spyOn(docker, 'pruneImages').mockImplementation(record('prune'));
  const backup = vi.spyOn(docker, 'insertContainerImageBackup').mockImplementation(() => {
    calls.push('backup');
  });
  const postHook = vi.spyOn(docker, 'runPostUpdateHook').mockImplementation(record('post-hook'));
  const rollbackConfig = { autoRollback: true };
  vi.spyOn(docker, 'getRollbackConfig').mockReturnValue(rollbackConfig as never);
  const monitor = vi
    .spyOn(docker, 'maybeStartAutoRollbackMonitor')
    .mockImplementation(record('monitor'));
  vi.mocked(backupStore.pruneOldBackups).mockImplementation(() => {
    calls.push('old-backups');
    return 0;
  });
  const validate = vi.fn();
  const recheck = vi.fn().mockResolvedValue(false);
  const container = createContainer();
  const run = (target = container, runtimeContext: unknown = { operationId: 'op-1' }) =>
    docker.recreateFromBuild(target as never, { plan, validate, recheck }, runtimeContext);

  return {
    log,
    get,
    dockerApi,
    registry,
    calls,
    execute,
    resolveRegistry,
    hookConfig,
    buildHookConfig,
    verify,
    scan,
    preHook,
    prune,
    backup,
    postHook,
    rollbackConfig,
    monitor,
    validate,
    recheck,
    container,
    run,
  };
}

beforeEach(() => {
  docker.configuration = { ...configurationValid, prune: true };
});

afterEach(() => vi.restoreAllMocks());

describe('recreateFromBuild', () => {
  test('gates the pinned image, prepares, replaces and finishes like a normal update', async () => {
    const harness = createHarness();

    await harness.run();

    expect(harness.calls).toStrictEqual([
      'hook-config',
      'signature',
      'scan',
      'pre-hook',
      'prune',
      'backup',
      'replace',
      'post-hook',
      'monitor',
      'old-backups',
      'unlock',
    ]);
    expect(harness.execute).toHaveBeenCalledWith(
      harness.dockerApi,
      harness.container,
      expect.anything(),
      {
        plan,
        validate: harness.validate,
        recheck: expect.any(Function),
        verifyAndPrepare: expect.any(Function),
        afterReplace: expect.any(Function),
      },
      { operationId: 'op-1' },
    );
    const securityContext = harness.scan.mock.calls[0][0];
    expect(securityContext).toStrictEqual({
      dockerApi: harness.dockerApi,
      newImage: 'me/web:stable',
      auth: undefined,
      localImage: { imageId: IMAGE, exportImage: expect.any(Function) },
    });
    expect(harness.verify.mock.calls[0][0]).toBe(securityContext);
    await expect(securityContext.localImage.exportImage()).resolves.toBe('archive');
    expect(harness.dockerApi.getImage).toHaveBeenCalledWith(IMAGE);
    expect(harness.prune).toHaveBeenCalledWith(
      harness.dockerApi,
      harness.registry,
      harness.container,
      expect.anything(),
      [IMAGE, PREVIOUS],
    );
    expect(harness.backup).toHaveBeenCalledWith(
      expect.objectContaining({ registry: harness.registry }),
      harness.container,
    );
  });

  test.each([true, false])(
    'holds the scan to what the recheck decided under the lock (%s)',
    async (scanRequired) => {
      const harness = createHarness();
      harness.recheck.mockResolvedValue(scanRequired);
      harness.scan.mockImplementation(async (_context, _container, _log, options) => {
        options.builtImage.onScanPassed();
      });

      await harness.run();

      expect(harness.scan.mock.calls[0][3]).toStrictEqual({
        operationId: expect.any(String),
        setPhase: expect.any(Function),
        builtImage: { scanRequired, onScanPassed: expect.any(Function) },
      });
    },
  );

  test('refuses when the late recheck newly requires a scan that did not run', async () => {
    const harness = createHarness();
    harness.recheck.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await expect(harness.run()).rejects.toThrow(
      'The built image has to be scanned now, and it has not passed a scan',
    );
    expect(harness.calls).not.toContain('replace');
  });

  test.each([
    ['newly requires a scan that already passed', false, true],
    ['no longer requires the scan that ran', true, false],
  ])('goes on when the late recheck %s', async (_name, first, late) => {
    const harness = createHarness();
    harness.recheck.mockResolvedValueOnce(first).mockResolvedValueOnce(late);
    harness.scan.mockImplementation(async (_context, _container, _log, options) => {
      options.builtImage.onScanPassed();
    });

    await harness.run();

    expect(harness.calls).toContain('replace');
  });

  test('stays successful when rollback monitoring cannot be started', async () => {
    const harness = createHarness();
    harness.monitor.mockRejectedValue(new Error('Inspect did not answer within 30000ms'));

    await expect(harness.run()).resolves.toBeUndefined();

    expect(harness.log.warn).toHaveBeenCalledWith(
      'Unable to start rollback monitoring for web: Inspect did not answer within 30000ms',
    );
    expect(backupStore.pruneOldBackups).toHaveBeenCalledOnce();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('describes the image change, not the registry candidate, to hooks and the monitor', async () => {
    const harness = createHarness();

    await harness.run();

    const view = {
      ...harness.container,
      result: undefined,
      updateKind: { kind: 'unknown', localValue: PREVIOUS, remoteValue: IMAGE },
    };
    expect(harness.buildHookConfig).toHaveBeenCalledWith(view, { dockerApi: harness.dockerApi });
    expect(harness.preHook).toHaveBeenCalledWith(view, harness.hookConfig, expect.anything());
    expect(harness.postHook).toHaveBeenCalledWith(view, harness.hookConfig, expect.anything());
    expect(harness.monitor).toHaveBeenCalledWith(
      harness.dockerApi,
      view,
      harness.rollbackConfig,
      expect.anything(),
      'replacement-id',
    );
  });

  test('records the scan phases on the operation', async () => {
    const harness = createHarness();
    harness.scan.mockImplementation(async (_context, _container, _log, options) => {
      options.setPhase('scanning');
    });

    await harness.run();

    expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', { phase: 'scanning' });
  });

  test.each([
    ['a local previous image', { isLocalImage: true }],
    ['a previous image with no repository digest', { digest: {} }],
  ])('writes no backup row for %s and starts no rollback monitor', async (_name, image) => {
    const harness = createHarness();

    await harness.run(createContainer(image) as never);

    expect(harness.resolveRegistry).not.toHaveBeenCalled();
    expect(harness.prune).not.toHaveBeenCalled();
    expect(harness.backup).not.toHaveBeenCalled();
    expect(harness.monitor).not.toHaveBeenCalled();
    expect(harness.calls).toContain('post-hook');
  });

  test('keeps the backup but prunes nothing when pruning is off', async () => {
    docker.configuration = { ...configurationValid, prune: false };
    const harness = createHarness();

    await harness.run();

    expect(harness.prune).not.toHaveBeenCalled();
    expect(harness.backup).toHaveBeenCalledOnce();
  });

  test('a rejected image runs no hook or backup and fails the operation', async () => {
    const harness = createHarness();
    harness.scan.mockRejectedValue(new Error('Security scan blocked update'));
    mockGetOperationById.mockReturnValue({ id: 'op-1', status: 'in-progress', kind: 'x' });

    await expect(harness.run()).rejects.toThrow('Security scan blocked update');

    expect(harness.preHook).not.toHaveBeenCalled();
    expect(harness.backup).not.toHaveBeenCalled();
    expect(harness.postHook).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledExactlyOnceWith('op-1', {
      status: 'failed',
      phase: 'failed',
      lastError: 'Security scan blocked update',
    });
    expect(harness.calls).toContain('old-backups');
  });

  test('fails a still-queued operation when the recreation is refused before it starts', async () => {
    const harness = createHarness();
    harness.execute.mockRejectedValue(new Error('The build tag moved'));
    mockGetOperationById.mockReturnValue({ id: 'op-1', status: 'queued' });

    await expect(harness.run()).rejects.toThrow('The build tag moved');

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({ status: 'failed', lastError: 'The build tag moved' }),
    );
  });

  test.each([
    ['a row an inner handler already closed', { id: 'op-1', status: 'rolled-back' }],
    ['a deferred rollback', { id: 'op-1', status: 'in-progress', phase: 'rollback-deferred' }],
    ['a missing row', undefined],
  ])('does not terminalize %s again', async (_name, operation) => {
    const harness = createHarness();
    harness.execute.mockRejectedValue(new Error('failed'));
    mockGetOperationById.mockReturnValue(operation);

    await expect(harness.run()).rejects.toThrow('failed');

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('rethrows the failure when no operation was requested', async () => {
    const harness = createHarness();
    harness.execute.mockRejectedValue(new Error('failed'));

    await expect(harness.run(harness.container, null)).rejects.toThrow('failed');

    expect(mockGetOperationById).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('keeps the update failure when pruning old backups also fails', async () => {
    const harness = createHarness();
    harness.execute.mockRejectedValue(new Error('replace failed'));
    vi.mocked(backupStore.pruneOldBackups).mockImplementation(() => {
      throw new Error('store locked');
    });

    await expect(harness.run()).rejects.toThrow('replace failed');

    expect(harness.log.warn).toHaveBeenCalledWith(expect.stringContaining('store locked'));
  });

  test('runs nothing after a dry run or a cancelled replacement', async () => {
    const harness = createHarness();
    harness.execute.mockResolvedValue(false);

    await harness.run();

    expect(harness.postHook).not.toHaveBeenCalled();
    expect(harness.monitor).not.toHaveBeenCalled();
    expect(backupStore.pruneOldBackups).not.toHaveBeenCalled();
  });

  test('gives back the permit when the operation was cancelled while waiting', async () => {
    docker.configuration = { ...configurationValid, concurrency: 1 };
    const harness = createHarness();
    mockIsOperationCancelRequested.mockReturnValueOnce(true);

    await harness.run();
    expect(harness.execute).not.toHaveBeenCalled();

    await harness.run();
    expect(harness.execute).toHaveBeenCalledOnce();
  });
});

test('answers whether updates are gated from the gate that runs them', async () => {
  const container = createContainer();
  const active = vi.fn().mockResolvedValue(false);
  vi.spyOn(docker, 'getSecurityGate').mockReturnValue({ isScanGateActive: active } as never);

  await expect(docker.isScanGateActive(container as never)).resolves.toBe(false);

  expect(active).toHaveBeenCalledExactlyOnceWith(container, docker.log);
});

describe('pruneImages', () => {
  test('never removes an image it was told to keep', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const dockerApi = createPruneDockerApi(
      [
        { Id: IMAGE, RepoTags: ['ecr.example.com/repo:built'] },
        { Id: 'sha256:stale', RepoTags: ['ecr.example.com/repo:stale'] },
      ],
      remove,
    );
    await docker.pruneImages(
      dockerApi,
      createPruneRegistry(),
      createPruneContainer(),
      createMockLog('info', 'warn'),
      [IMAGE],
    );

    expect(dockerApi.getImage).toHaveBeenCalledExactlyOnceWith('ecr.example.com/repo:stale');
  });
});
