import {
  createMockLog,
  createTriggerContainer,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';

const mockRecreateDependents = vi.hoisted(() => vi.fn());
const mockRestartSharers = vi.hoisted(() => vi.fn());
vi.mock('./SharedNamespaceDependents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./SharedNamespaceDependents.js')>()),
  recreateSharedNamespaceDependents: (...args: unknown[]) => mockRecreateDependents(...args),
  restartSharedNamespaceSharers: (...args: unknown[]) => mockRestartSharers(...args),
}));

registerCommonDockerBeforeEach();
const { mockInsertAudit } = getDockerTestMocks();

const logs = () => createMockLog('info', 'warn', 'debug');

describe('recreateSharedNamespaceDependents', () => {
  test('failures are recorded against the owner and returned', async () => {
    mockRecreateDependents.mockResolvedValue({
      failures: ['db: boom', 'cache: bust'],
      unchecked: [],
    });
    const container = createTriggerContainer();
    await expect(
      docker.recreateSharedNamespaceDependents({}, 'old-id', 'web', logs(), { container }),
    ).resolves.toEqual(['db: boom', 'cache: bust']);
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'container-update',
        status: 'error',
        details:
          'Updated web, but containers sharing its namespace or volumes were not all recreated: db: boom; cache: bust',
      }),
    );
  });

  test('after a restore it says restored', async () => {
    mockRecreateDependents.mockResolvedValue({ failures: ['db: boom'], unchecked: [] });

    await docker.recreateSharedNamespaceDependents({}, 'old-id', 'web', logs(), {
      container: createTriggerContainer(),
      restored: true,
    });

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.stringMatching(/^Restored web, but containers sharing its namespace/),
      }),
    );
  });

  test('a container that could not be checked is not called a failed recreate', async () => {
    mockRecreateDependents.mockResolvedValue({ failures: [], unchecked: ['x: unread'] });
    await expect(
      docker.recreateSharedNamespaceDependents({}, 'old-id', 'web', logs(), {
        container: createTriggerContainer(),
      }),
    ).resolves.toEqual(['x: unread']);
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        details:
          'Updated web, but not every container could be checked for a shared namespace or volumes: x: unread',
      }),
    );
  });

  test('both problems are recorded together', async () => {
    mockRecreateDependents.mockResolvedValue({ failures: ['db: boom'], unchecked: ['x: unread'] });
    await docker.recreateSharedNamespaceDependents({}, 'old-id', 'web', logs(), {
      container: createTriggerContainer(),
    });
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        details:
          'Updated web, but containers sharing its namespace or volumes were not all recreated: db: boom. Also, not every container could be checked for a shared namespace or volumes: x: unread',
      }),
    );
  });

  test('nothing is recorded when every dependent followed, or the owner is unknown', async () => {
    mockRecreateDependents.mockResolvedValue({ failures: [], unchecked: [] });
    await docker.recreateSharedNamespaceDependents({}, 'old-id', 'web', logs(), {
      container: createTriggerContainer(),
    });
    mockRecreateDependents.mockResolvedValue({ failures: ['db: boom'], unchecked: [] });
    await docker.recreateSharedNamespaceDependents({}, 'old-id', 'web', logs(), {
      container: undefined,
    });
    await docker.recreateSharedNamespaceDependents({}, 'old-id', 'web', logs(), { container: {} });
    expect(mockInsertAudit).not.toHaveBeenCalled();
  });

  test('the dependent callback recreates through this trigger', async () => {
    mockRecreateDependents.mockResolvedValue({ failures: [], unchecked: [] });
    const dockerApi = { id: 'api' };
    const logContainer = logs();
    await docker.recreateSharedNamespaceDependents(dockerApi, 'old-id', 'web', logContainer);
    const arg = mockRecreateDependents.mock.calls[0][0];
    expect(arg).toMatchObject({ dockerApi, previousContainerId: 'old-id', containerName: 'web' });
    const recreate = vi.spyOn(docker, 'recreateSharedNamespaceDependent').mockResolvedValue();
    await arg.recreateDependent({ Id: 'dep' }, { NetworkMode: 'x' });
    expect(recreate).toHaveBeenCalledWith(
      dockerApi,
      { Id: 'dep' },
      { NetworkMode: 'x' },
      logContainer,
    );
  });
});

describe('a container recreated to follow its owner', () => {
  test('is found under its new id by later lookups on the same Docker host', async () => {
    const getContainer = vi.fn((id: string) => ({ id }));
    const dockerApi = { getContainer };
    const otherHost = { getContainer: vi.fn((id: string) => ({ id })) };
    mockRecreateDependents.mockImplementation(async ({ onReplaced }) => {
      onReplaced('b-first', 'b-second');
      onReplaced('b-second', 'b-third');
      return { failures: [], unchecked: [] };
    });

    await docker.recreateSharedNamespaceDependents(dockerApi, 'old-id', 'web', logs());

    await expect(docker.getCurrentContainer(dockerApi, { id: 'b-first' })).resolves.toEqual({
      id: 'b-third',
    });
    await expect(docker.getCurrentContainer(dockerApi, { id: 'other' })).resolves.toEqual({
      id: 'other',
    });
    await expect(docker.getCurrentContainer(otherHost, { id: 'b-first' })).resolves.toEqual({
      id: 'b-first',
    });
  });
});

describe('restartSharedNamespaceSharers', () => {
  test('returns what did not restart and records it against the owner', async () => {
    mockRestartSharers.mockResolvedValue(['Unable to restart db (boom)']);
    const logContainer = logs();

    await expect(
      docker.restartSharedNamespaceSharers({}, 'old-id', 'web', logContainer, {
        container: createTriggerContainer(),
      }),
    ).resolves.toEqual(['Unable to restart db (boom)']);

    expect(mockRestartSharers).toHaveBeenCalledWith({
      graceMs: docker.postStartLivenessGraceMs,
      dockerApi: {},
      ownerId: 'old-id',
      containerName: 'web',
      logContainer,
    });
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'container-update',
        status: 'error',
        details:
          'Restored web, but containers sharing its namespace were not all restarted: Unable to restart db (boom)',
      }),
    );
  });

  test('records nothing when they all came back, or the owner is unknown', async () => {
    mockRestartSharers.mockResolvedValue([]);
    await docker.restartSharedNamespaceSharers({}, 'old-id', 'web', logs(), {
      container: createTriggerContainer(),
    });
    mockRestartSharers.mockResolvedValue(['x']);
    await docker.restartSharedNamespaceSharers({}, 'old-id', 'web', logs());

    expect(mockInsertAudit).not.toHaveBeenCalled();
  });
});

describe('recreateSharedNamespaceDependent', () => {
  const dockerPrototype = Object.getPrototypeOf(docker) as {
    recreateContainer: (...args: unknown[]) => Promise<void>;
  };

  function setup(specOverrides: Record<string, unknown> = {}) {
    // Each scenario in a test needs its own spies, not the previous one's calls.
    vi.restoreAllMocks();
    const oldContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
    };
    const inspect = vi.fn().mockResolvedValue({ Id: 'sha256:running' });
    const dockerApi = {
      getContainer: vi.fn().mockReturnValue(oldContainer),
      getImage: vi.fn().mockReturnValue({ inspect }),
    };
    const dependentSpec = {
      Id: 'dep-id',
      Name: '/dep',
      Image: 'sha256:running',
      Config: { Image: 'dep:1' },
      HostConfig: { Binds: ['old'] },
      State: { Running: true },
      ...specOverrides,
    };
    const recreate = vi.spyOn(dockerPrototype, 'recreateContainer').mockResolvedValue(undefined);
    const stop = vi.spyOn(docker, 'stopContainer').mockResolvedValue(undefined);
    const remove = vi.spyOn(docker, 'removeContainer').mockResolvedValue(undefined);
    return { oldContainer, inspect, dockerApi, dependentSpec, recreate, stop, remove };
  }

  test('refuses an AutoRemove dependent before touching it', async () => {
    const { dockerApi, dependentSpec, oldContainer } = setup({ HostConfig: { AutoRemove: true } });
    await expect(
      docker.recreateSharedNamespaceDependent(dockerApi, dependentSpec, {}, logs()),
    ).rejects.toThrow('dep has AutoRemove set');
    expect(oldContainer.rename).not.toHaveBeenCalled();
  });

  test('replaces a running dependent: rename aside, stop, recreate under the old name, remove', async () => {
    const { dockerApi, dependentSpec, oldContainer, recreate, stop, remove } = setup();
    vi.spyOn(Date, 'now').mockReturnValue(1234);
    const logContainer = logs();
    const hostConfig = { NetworkMode: 'container:new' };
    await docker.recreateSharedNamespaceDependent(
      dockerApi,
      dependentSpec,
      hostConfig,
      logContainer,
    );
    expect(logContainer.info).toHaveBeenCalledWith('Rename container dep to dep-old-1234');
    expect(oldContainer.rename).toHaveBeenCalledWith({ name: 'dep-old-1234' });
    expect(stop).toHaveBeenCalledWith(
      oldContainer,
      'dep-old-1234',
      'dep-id',
      logContainer,
      dependentSpec,
    );
    expect(recreate).toHaveBeenCalledWith(
      dockerApi,
      { ...dependentSpec, HostConfig: hostConfig },
      'dep:1',
      { name: 'dep' },
      logContainer,
    );
    expect(recreate.mock.contexts[0]).toBe(docker);
    expect(remove).toHaveBeenCalledWith(oldContainer, 'dep-old-1234', 'dep-id', logContainer);
  });

  test('returns what was created', async () => {
    const { dockerApi, dependentSpec, recreate } = setup();
    recreate.mockResolvedValue({ id: 'created-id' } as never);

    await expect(
      docker.recreateSharedNamespaceDependent(dockerApi, dependentSpec, {}, logs()),
    ).resolves.toEqual({ id: 'created-id' });
  });

  test('counts as recreated when only the old one could not be removed', async () => {
    const { dockerApi, dependentSpec, oldContainer, recreate, remove } = setup();
    vi.spyOn(Date, 'now').mockReturnValue(1234);
    recreate.mockResolvedValue({ id: 'created-id' } as never);
    remove.mockRejectedValue(new Error('removal in progress'));
    const logContainer = logs();

    await expect(
      docker.recreateSharedNamespaceDependent(dockerApi, dependentSpec, {}, logContainer),
    ).resolves.toEqual({ id: 'created-id' });

    expect(oldContainer.rename).toHaveBeenCalledTimes(1);
    expect(logContainer.warn).toHaveBeenCalledWith(
      'dep was recreated, but the old container is left as dep-old-1234 (removal in progress)',
    );
  });

  test('a dependent that stopped since it was read is still recreated and started', async () => {
    const { dockerApi, dependentSpec, recreate, stop } = setup();
    stop.mockRejectedValue(Object.assign(new Error('already stopped'), { statusCode: 304 }));

    await docker.recreateSharedNamespaceDependent(dockerApi, dependentSpec, {}, logs());

    expect(recreate).toHaveBeenCalledWith(
      dockerApi,
      expect.objectContaining({ State: { Running: true } }),
      'dep:1',
      { name: 'dep' },
      expect.anything(),
    );
  });

  test('a dependent that cannot be stopped is not recreated', async () => {
    const { dockerApi, dependentSpec, recreate, stop } = setup();
    stop.mockRejectedValue(Object.assign(new Error('busy'), { statusCode: 500 }));

    await expect(
      docker.recreateSharedNamespaceDependent(dockerApi, dependentSpec, {}, logs()),
    ).rejects.toThrow('busy');
    expect(recreate).not.toHaveBeenCalled();
  });

  test('a stopped dependent, or one with no state or host config, is not stopped', async () => {
    const stopped = setup({ State: { Running: false } });
    await docker.recreateSharedNamespaceDependent(
      stopped.dockerApi,
      stopped.dependentSpec,
      {},
      logs(),
    );
    expect(stopped.stop).not.toHaveBeenCalled();

    const bare = setup({ State: undefined, HostConfig: undefined });
    await docker.recreateSharedNamespaceDependent(bare.dockerApi, bare.dependentSpec, {}, logs());
    expect(bare.stop).not.toHaveBeenCalled();
    expect(bare.recreate).toHaveBeenCalledTimes(1);
  });

  test('the running image id is used when the tag was repointed, or when there is no tag', async () => {
    const repointed = setup();
    repointed.inspect.mockResolvedValue({ Id: 'sha256:other' });
    await docker.recreateSharedNamespaceDependent(
      repointed.dockerApi,
      repointed.dependentSpec,
      {},
      logs(),
    );
    expect(repointed.recreate.mock.calls[0][2]).toBe('sha256:running');

    const gone = setup();
    gone.inspect.mockRejectedValue(new Error('no such image'));
    await docker.recreateSharedNamespaceDependent(gone.dockerApi, gone.dependentSpec, {}, logs());
    expect(gone.recreate.mock.calls[0][2]).toBe('sha256:running');

    const untagged = setup({ Config: undefined });
    await docker.recreateSharedNamespaceDependent(
      untagged.dockerApi,
      untagged.dependentSpec,
      {},
      logs(),
    );
    expect(untagged.dockerApi.getImage).not.toHaveBeenCalled();
    expect(untagged.recreate.mock.calls[0][2]).toBe('sha256:running');

    const noImage = setup({ Image: undefined });
    await docker.recreateSharedNamespaceDependent(
      noImage.dockerApi,
      noImage.dependentSpec,
      {},
      logs(),
    );
    expect(noImage.recreate.mock.calls[0][2]).toBe('dep:1');
  });

  test('a failed recreate puts the old container back and starts it if it was running', async () => {
    const running = setup();
    running.recreate.mockRejectedValue(new Error('create failed'));
    await expect(
      docker.recreateSharedNamespaceDependent(running.dockerApi, running.dependentSpec, {}, logs()),
    ).rejects.toThrow('create failed');
    expect(running.oldContainer.rename).toHaveBeenLastCalledWith({ name: 'dep' });
    expect(running.oldContainer.start).toHaveBeenCalledTimes(1);
    expect(running.remove).not.toHaveBeenCalled();

    const stopped = setup({ State: { Running: false } });
    stopped.recreate.mockRejectedValue(new Error('create failed'));
    await expect(
      docker.recreateSharedNamespaceDependent(stopped.dockerApi, stopped.dependentSpec, {}, logs()),
    ).rejects.toThrow('create failed');
    expect(stopped.oldContainer.rename).toHaveBeenLastCalledWith({ name: 'dep' });
    expect(stopped.oldContainer.start).not.toHaveBeenCalled();
  });

  test('a restore that fails too is logged and the original error still surfaces', async () => {
    const { dockerApi, dependentSpec, oldContainer, recreate } = setup();
    recreate.mockRejectedValue(new Error('create failed'));
    oldContainer.rename
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('rename failed'));
    const logContainer = logs();
    await expect(
      docker.recreateSharedNamespaceDependent(dockerApi, dependentSpec, {}, logContainer),
    ).rejects.toThrow('create failed');
    expect(logContainer.warn).toHaveBeenCalledWith(
      'Unable to restore dep after a failed recreate (rename failed)',
    );
    expect(oldContainer.start).not.toHaveBeenCalled();
  });

  test('starts an exited sharer that was running before, without stopping it again', async () => {
    const { dockerApi, dependentSpec, oldContainer } = setup({ State: { Running: false } });
    const stop = vi.spyOn(docker, 'stopContainer').mockResolvedValue(undefined);
    const recreate = vi.spyOn(dockerPrototype, 'recreateContainer').mockResolvedValue();
    vi.spyOn(docker, 'removeContainer').mockResolvedValue(undefined);

    await docker.recreateSharedNamespaceDependent(
      dockerApi,
      { ...dependentSpec, startAfterRecreate: true },
      {},
      logs(),
    );

    expect(stop).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(recreate).toHaveBeenCalledWith(
      dockerApi,
      expect.objectContaining({ State: { Running: true } }),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });
});
