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

registerCommonDockerBeforeEach();
const {
  mockAuditCounterInc,
  mockGetRollbackCounter,
  mockInsertAudit,
  mockRollbackCounterInc,
  mockSyncComposeFileTag,
} = getDockerTestMocks();

const logs = () => createMockLog('info', 'warn', 'debug');

afterEach(() => {
  vi.useRealTimers();
  docker.configuration = { ...configurationValid };
  docker.type = undefined as never;
  docker.name = undefined as never;
});

describe('configuration defaults', () => {
  test('pruning and dry-run are off unless asked for', () => {
    const { error, value } = docker.getConfigurationSchema().validate({});
    expect(error).toBeUndefined();
    expect(value.prune).toBe(false);
    expect(value.dryrun).toBe(false);
  });
});

describe('error classification', () => {
  test('a 404 status or a no-such-container message means the container is gone', () => {
    expect(docker.isContainerNotFoundError({ statusCode: 404 })).toBe(true);
    expect(docker.isContainerNotFoundError({ status: 404 })).toBe(true);
    expect(docker.isContainerNotFoundError({ statusCode: 500 })).toBe(false);
    expect(docker.isContainerNotFoundError({ message: 'No such container: abc' })).toBe(true);
    expect(docker.isContainerNotFoundError({ reason: 'no such container' })).toBe(true);
    expect(docker.isContainerNotFoundError({ json: { message: 'No Such Container' } })).toBe(true);
    expect(docker.isContainerNotFoundError({ json: { message: 5 } })).toBe(false);
    expect(docker.isContainerNotFoundError({ message: 'boom' })).toBe(false);
    expect(docker.isContainerNotFoundError(null)).toBe(false);
    expect(docker.isContainerNotFoundError('no such container')).toBe(false);
  });

  test('only plain objects are read for status, message and json', () => {
    const withStatus = Object.assign(() => undefined, { statusCode: 404 });
    const withMessage = Object.assign(() => undefined, { message: 'no such container' });
    const withJson = Object.assign(() => undefined, { json: { message: 'no such container' } });
    const jsonIsFunction = {
      json: Object.assign(() => undefined, { message: 'no such container' }),
    };
    expect(docker.isContainerNotFoundError(withStatus)).toBe(false);
    expect(docker.isContainerNotFoundError(withMessage)).toBe(false);
    expect(docker.isContainerNotFoundError(withJson)).toBe(false);
    expect(docker.isContainerNotFoundError(jsonIsFunction)).toBe(false);
  });
});

describe('watcher lookup', () => {
  test('names the container and watcher id when none is registered', () => {
    expect(() => docker.getWatcher({ id: 'abc', name: 'web', watcher: 'ghost' })).toThrow(
      'No watcher found for container abc (docker.ghost)',
    );
    expect(() => docker.getWatcher({ name: 'web', watcher: 'ghost', agent: 'edge' })).toThrow(
      'No watcher found for container web (edge.docker.ghost)',
    );
    expect(() => docker.getWatcher({ watcher: 'ghost' })).toThrow(
      'No watcher found for container unknown (docker.ghost)',
    );
  });

  test('a missing container is not a watcher error', () => {
    expect(() => docker.getWatcher(undefined)).toThrow(/watcher/);
  });
});

describe('registry manager resolution', () => {
  test('image normalisation is required only when pruning a non-self update', () => {
    const resolver = vi
      .spyOn(docker.registryResolver, 'resolveRegistryManager')
      .mockReturnValue({} as never);
    const container = createTriggerContainer();
    const selfUpdate = vi.spyOn(docker, 'isSelfUpdate').mockReturnValue(false);

    docker.configuration = { ...configurationValid, prune: true };
    docker.resolveRegistryManager(container, logs(), { allowAnonymousFallback: true });
    expect(resolver.mock.calls[0][3]).toEqual({
      allowAnonymousFallback: true,
      requireNormalizeImage: true,
      registryName: 'hub',
    });

    docker.configuration = { ...configurationValid, prune: false };
    docker.resolveRegistryManager(container, logs());
    expect(resolver.mock.calls[1][3].requireNormalizeImage).toBe(false);

    docker.configuration = { ...configurationValid, prune: true };
    selfUpdate.mockReturnValue(true);
    docker.resolveRegistryManager(container, logs());
    expect(resolver.mock.calls[2][3].requireNormalizeImage).toBe(false);
  });

  test('a missing container still resolves without a registry name', () => {
    const resolver = vi
      .spyOn(docker.registryResolver, 'resolveRegistryManager')
      .mockReturnValue({} as never);
    vi.spyOn(docker, 'isSelfUpdate').mockReturnValue(false);
    docker.resolveRegistryManager(undefined, logs());
    expect(resolver.mock.calls[0][3].registryName).toBeUndefined();
  });

  test('a container with no image still resolves without a registry name', () => {
    const resolver = vi
      .spyOn(docker.registryResolver, 'resolveRegistryManager')
      .mockReturnValue({} as never);
    vi.spyOn(docker, 'isSelfUpdate').mockReturnValue(false);
    docker.resolveRegistryManager({}, logs());
    docker.resolveRegistryManager({ image: {} }, logs());
    expect(resolver.mock.calls[0][3].registryName).toBeUndefined();
    expect(resolver.mock.calls[1][3].registryName).toBeUndefined();
  });

  test('a credential withheld from a foreign host is reported even without a registry on the image', async () => {
    const warn = vi.fn();
    const getAuthPull = vi.fn();
    const auth = await docker.getPullAuthForReference(
      { getAuthPull },
      { image: { name: 'x' } },
      'ghcr.io/acme/x:1',
      { warn },
    );
    expect(auth).toBeUndefined();
    expect(getAuthPull).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('does not serve the host of ghcr.io/acme/x:1');
  });
});

describe('remote workloads', () => {
  test('are recognised by the container agent or by this trigger agent', () => {
    expect(docker.isRemoteWorkload(undefined)).toBe(false);
    expect(docker.isRemoteWorkload(null)).toBe(false);
    expect(docker.isRemoteWorkload({})).toBe(false);
    expect(docker.isRemoteWorkload({ agent: '  ' })).toBe(false);
    expect(docker.isRemoteWorkload({ agent: 'edge' })).toBe(true);
    (docker as { agent?: unknown }).agent = 'edge';
    expect(docker.isRemoteWorkload({})).toBe(true);
    delete (docker as { agent?: unknown }).agent;
  });
});

describe('audit and rollback telemetry', () => {
  test('audit rows are written with an empty id for the store to assign', () => {
    docker.recordAudit('container-update', createTriggerContainer(), 'success', 'done');
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: '',
        action: 'container-update',
        containerImage: 'test/test',
        status: 'success',
        details: 'done',
      }),
    );
    expect(mockAuditCounterInc).toHaveBeenCalledWith({ action: 'container-update' });
    docker.recordRollbackAudit(createTriggerContainer(), 'info', 'rolled', '1.0.0', '2.0.0');
    expect(mockInsertAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: '',
        action: 'rollback',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
      }),
    );
    expect(mockAuditCounterInc).toHaveBeenLastCalledWith({ action: 'rollback' });
  });

  test('the audit counter is optional', async () => {
    const auditCounter = await import('../../../prometheus/audit.js');
    const counter = vi.spyOn(auditCounter, 'getAuditCounter').mockReturnValue(undefined as never);
    expect(() => {
      docker.recordAudit('container-update', createTriggerContainer(), 'success', 'done');
      docker.recordRollbackAudit(createTriggerContainer(), 'info', 'rolled');
    }).not.toThrow();
    expect(mockInsertAudit).toHaveBeenCalledTimes(2);
    expect(mockAuditCounterInc).not.toHaveBeenCalled();
    counter.mockRestore();
  });

  test('the rollback counter label is a clean, bounded, lower-case token', () => {
    const container = createTriggerContainer();
    docker.recordRollbackTelemetry({
      container,
      outcome: 'success',
      reason: '  Health   check -- FAILED!! ',
      details: 'd',
    } as never);
    expect(mockRollbackCounterInc).toHaveBeenLastCalledWith({
      type: 'docker',
      name: 'update',
      outcome: 'success',
      reason: 'health_check_failed',
    });

    docker.recordRollbackTelemetry({
      container,
      outcome: 'error',
      reason: 'a  b',
      details: 'd',
    } as never);
    expect(mockRollbackCounterInc.mock.lastCall?.[0].reason).toBe('a_b');

    docker.recordRollbackTelemetry({
      container,
      outcome: 'error',
      reason: 'x'.repeat(100),
      details: 'd',
    } as never);
    expect(mockRollbackCounterInc.mock.lastCall?.[0].reason).toBe('x'.repeat(63));

    docker.recordRollbackTelemetry({
      container,
      outcome: 'error',
      reason: '!!!',
      details: 'd',
    } as never);
    expect(mockRollbackCounterInc.mock.lastCall?.[0].reason).toBe('unspecified');
    docker.recordRollbackTelemetry({ container, outcome: 'error', details: 'd' } as never);
    expect(mockRollbackCounterInc.mock.lastCall?.[0].reason).toBe('unspecified');
  });

  test('the counter is labelled with this trigger when it has a type and name', () => {
    docker.type = 'docker' as never;
    docker.name = 'prod' as never;
    docker.recordRollbackTelemetry({
      container: createTriggerContainer(),
      outcome: 'info',
      reason: 'r',
      details: 'd',
    } as never);
    expect(mockRollbackCounterInc).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'docker', name: 'prod', outcome: 'info' }),
    );
    expect(mockInsertAudit).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'info' }));
  });

  test('telemetry is optional: a missing counter does not stop the audit row', () => {
    mockGetRollbackCounter.mockReturnValue(undefined);
    expect(() =>
      docker.recordRollbackTelemetry({
        container: createTriggerContainer(),
        outcome: 'error',
        reason: 'r',
        details: 'd',
      } as never),
    ).not.toThrow();
    expect(mockInsertAudit).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
  });
});

describe('hook configuration audit', () => {
  test('nothing is recorded when no hook is configured', () => {
    docker.recordHookConfigurationAudit(createTriggerContainer(), {});
    expect(mockInsertAudit).not.toHaveBeenCalled();
  });

  test('either hook alone is recorded', () => {
    docker.recordHookConfigurationAudit(createTriggerContainer(), {
      hookPre: 'a',
      hookPreAbort: true,
      hookTimeout: 5,
    });
    expect(mockInsertAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'hook-configured',
        details: expect.stringContaining('pre=true, post=false, preAbort=true, timeout=5ms'),
      }),
    );
    docker.recordHookConfigurationAudit(createTriggerContainer(), { hookPost: 'b' });
    expect(mockInsertAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ details: expect.stringContaining('pre=false, post=true') }),
    );
  });
});

describe('health gate', () => {
  test('a container with no health state yet is waited on, even with a minimal logger', async () => {
    vi.useFakeTimers();
    const inspect = vi
      .fn()
      .mockResolvedValueOnce({ State: {} })
      .mockResolvedValueOnce({ State: { Health: { Status: 'healthy' } } });
    const info = vi.fn();
    const waiting = docker.waitForContainerHealthy({ inspect }, 'web', { info });
    await vi.advanceTimersByTimeAsync(1000);
    await waiting;
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledWith('Container web passed health gate');
  });

  test('a longer timeout stretches the gate and a short one never shrinks it', async () => {
    vi.useFakeTimers();
    const inspect = vi.fn().mockResolvedValue({ State: { Health: { Status: 'starting' } } });
    const stretched = docker.waitForContainerHealthy({ inspect }, 'web', logs(), 300_000);
    const assertion = expect(stretched).rejects.toThrow('Health gate timed out after 300000ms');
    await vi.advanceTimersByTimeAsync(300_000);
    await assertion;

    const shrunk = docker.waitForContainerHealthy({ inspect }, 'web', logs(), -5);
    const shrunkAssertion = expect(shrunk).rejects.toThrow('Health gate timed out after 120000ms');
    await vi.advanceTimersByTimeAsync(120_000);
    await shrunkAssertion;

    const shorter = docker.waitForContainerHealthy({ inspect }, 'web', logs(), 5000);
    const shorterAssertion = expect(shorter).rejects.toThrow(
      'Health gate timed out after 120000ms',
    );
    await vi.advanceTimersByTimeAsync(120_000);
    await shorterAssertion;
  });

  test('an unhealthy container fails the gate at once', async () => {
    const inspect = vi.fn().mockResolvedValue({ State: { Health: { Status: 'unhealthy' } } });
    await expect(docker.waitForContainerHealthy({ inspect }, 'web', logs())).rejects.toThrow(
      'Health gate failed: container web reported unhealthy',
    );
  });
});

describe('preview', () => {
  test('describes the container, its image change and its networks', async () => {
    const child = vi.fn().mockReturnValue(logs());
    docker.log = { child } as never;
    const resolve = vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({
      getImageFullName: (_image, tag) => `reg/test/test:${tag}`,
    } as never);
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue({} as never);
    vi.spyOn(docker, 'inspectContainer').mockResolvedValue({
      State: { Running: true },
      NetworkSettings: { Networks: { a: {}, b: {} } },
    });
    const container = createTriggerContainer();
    await expect(docker.preview(container)).resolves.toEqual({
      containerName: 'container-name',
      currentImage: 'hub/test/test:1.0.0',
      newImage: 'reg/test/test:4.5.6',
      updateKind: container.updateKind,
      isRunning: true,
      networks: ['a', 'b'],
    });
    expect(child).toHaveBeenCalledWith({ container: 'test_container-name' });
    expect(resolve).toHaveBeenCalledWith(container, expect.anything(), {
      allowAnonymousFallback: true,
    });

    vi.mocked(docker.inspectContainer).mockResolvedValue({ State: { Running: false } });
    await expect(docker.preview(container)).resolves.toMatchObject({ networks: [] });
  });

  test('reports a container that is gone', async () => {
    docker.log = { child: vi.fn().mockReturnValue(logs()) } as never;
    vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({
      getImageFullName: () => 'x',
    } as never);
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue(undefined as never);
    await expect(docker.preview(createTriggerContainer())).resolves.toEqual({
      error: 'Container not found in Docker',
    });
  });
});

describe('createTriggerContext', () => {
  function setup(spec) {
    const container = createTriggerContainer();
    const resolve = vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({
      getImageFullName: (_image, tag) => `reg/test/test:${tag}`,
    } as never);
    vi.spyOn(docker, 'getPullAuthForReference').mockResolvedValue({ auth: 'x' } as never);
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue({ id: 'current' } as never);
    vi.spyOn(docker, 'inspectContainer').mockResolvedValue(spec);
    const labels = vi.spyOn(docker, 'inspectImageLabels').mockResolvedValue({ l: '1' });
    return { container, resolve, labels };
  }

  test('reads image labels from the image id, then from the config image', async () => {
    const first = setup({ Image: 'sha256:aaa', Config: { Image: 'cfg:1' } });
    const logContainer = logs();
    const context = await docker.createTriggerContext(first.container, logContainer);
    expect(first.labels).toHaveBeenCalledWith(expect.anything(), 'sha256:aaa', logContainer, false);
    expect(context).toMatchObject({ newImage: 'reg/test/test:4.5.6', auth: { auth: 'x' } });
    expect(first.resolve).toHaveBeenCalledWith(first.container, logContainer, {
      allowAnonymousFallback: true,
    });
    expect(logContainer.debug).toHaveBeenCalledWith('Get hub registry manager');
    expect(logContainer.debug).toHaveBeenCalledWith('Get hub registry credentials');

    const second = setup({ Config: { Image: 'cfg:1' } });
    await docker.createTriggerContext(second.container, logs());
    expect(second.labels).toHaveBeenCalledWith(
      expect.anything(),
      'cfg:1',
      expect.anything(),
      false,
    );

    const third = setup({});
    await docker.createTriggerContext(third.container, logs());
    expect(third.labels).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.anything(),
      false,
    );

    const fourth = setup(undefined);
    await docker.createTriggerContext(fourth.container, logs());
    expect(fourth.labels).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.anything(),
      false,
    );
  });

  test('refuses quietly when the container no longer exists', async () => {
    const { container } = setup({});
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue(undefined as never);
    const logContainer = logs();
    await expect(docker.createTriggerContext(container, logContainer)).resolves.toBeUndefined();
    expect(logContainer.warn).toHaveBeenCalledWith(
      'Unable to update the container because it does not exist',
    );
  });

  test('image labels fall back to nothing when the image cannot be inspected', async () => {
    const logContainer = logs();
    await expect(docker.inspectImageLabels({}, undefined, logContainer)).resolves.toBeUndefined();
    const inspect = vi.fn().mockResolvedValue(undefined);
    const dockerApi = { getImage: vi.fn().mockReturnValue({ inspect }) };
    await expect(docker.inspectImageLabels(dockerApi, 'img', logContainer)).resolves.toEqual({});
    inspect.mockResolvedValue({ Config: {} });
    await expect(docker.inspectImageLabels(dockerApi, 'img', logContainer)).resolves.toEqual({});
    inspect.mockResolvedValue({});
    await expect(docker.inspectImageLabels(dockerApi, 'img', logContainer)).resolves.toEqual({});
    inspect.mockResolvedValue({ Config: { Labels: { a: '1' } } });
    await expect(docker.inspectImageLabels(dockerApi, 'img', logContainer)).resolves.toEqual({
      a: '1',
    });
    inspect.mockRejectedValue(new Error('gone'));
    await expect(
      docker.inspectImageLabels(dockerApi, 'img', logContainer),
    ).resolves.toBeUndefined();
    expect(logContainer.debug).toHaveBeenCalledWith(
      'Unable to inspect image img for compose label provenance (gone)',
    );
  });
});

describe('getNewImageFullName', () => {
  const registry = { getImageFullName: (_image, ref) => `reg/x:${ref}` };
  const digestA = `sha256:${'a'.repeat(64)}`;
  const digestB = `sha256:${'b'.repeat(64)}`;

  const make = (tag, updateKind, extra = {}) => ({
    image: { name: 'x', tag: { value: tag } },
    updateKind,
    ...extra,
  });

  test('a lagged digest update pulls the tag at the older digest', () => {
    const lagged = { channelMaturity: { lag: true } };
    expect(
      docker.getNewImageFullName(
        registry,
        make('1.0', { kind: 'digest', remoteValue: digestB }, { result: lagged }),
      ),
    ).toBe(`reg/x:1.0@${digestB}`);
  });

  test('lag only applies to a digest update that names a digest', () => {
    const lagged = { channelMaturity: { lag: true } };
    expect(
      docker.getNewImageFullName(
        registry,
        make('1.0', { kind: 'tag', remoteValue: '2.0' }, { result: lagged }),
      ),
    ).toBe('reg/x:2.0');
    expect(
      docker.getNewImageFullName(
        registry,
        make('1.0', { kind: 'digest', remoteValue: undefined }, { result: lagged }),
      ),
    ).toBe('reg/x:1.0');
    expect(
      docker.getNewImageFullName(
        registry,
        make('1.0', { kind: 'digest', remoteValue: digestB }, { result: { channelMaturity: {} } }),
      ),
    ).toBe('reg/x:1.0');
  });

  test('a lagged update with no usable tag, or a pinned one, pulls the digest alone', () => {
    const lagged = { channelMaturity: { lag: true } };
    expect(
      docker.getNewImageFullName(
        registry,
        make('', { kind: 'digest', remoteValue: digestB }, { result: lagged }),
      ),
    ).toBe(`reg/x:${digestB}`);
    expect(
      docker.getNewImageFullName(
        registry,
        make(undefined, { kind: 'digest', remoteValue: digestB }, { result: lagged }),
      ),
    ).toBe(`reg/x:${digestB}`);
    expect(
      docker.getNewImageFullName(
        registry,
        make(digestA, { kind: 'digest', remoteValue: digestB }, { result: lagged }),
      ),
    ).toBe(`reg/x:${digestB}`);
  });

  test('a digest update keeps the tag unless the tag is itself a pinned digest', () => {
    expect(
      docker.getNewImageFullName(registry, make('1.0', { kind: 'digest', remoteValue: digestB })),
    ).toBe('reg/x:1.0');
    expect(
      docker.getNewImageFullName(registry, make(digestA, { kind: 'digest', remoteValue: digestB })),
    ).toBe(`reg/x:${digestB}`);
    expect(
      docker.getNewImageFullName(
        registry,
        make(undefined, { kind: 'digest', remoteValue: digestB }),
      ),
    ).toBe('reg/x:undefined');
  });
});

describe('stopAndRemoveContainer', () => {
  test('removes a container whose spec has no host config', async () => {
    const remove = vi.spyOn(docker, 'removeContainer').mockResolvedValue(undefined);
    const wait = vi.spyOn(docker, 'waitContainerRemoved').mockResolvedValue(undefined);
    vi.spyOn(docker, 'stopContainer').mockResolvedValue(undefined);
    const current = {};
    await docker.stopAndRemoveContainer(
      current,
      { State: { Running: false } },
      { name: 'web', id: 'i' },
      logs(),
    );
    expect(remove).toHaveBeenCalledWith(current, 'web', 'i', expect.anything());
    expect(wait).not.toHaveBeenCalled();
  });
});

describe('cleanupOldImages', () => {
  const registry = { getImageFullName: (_image, ref) => `reg/x:${ref}` };
  const base = (updateKind, extra = {}) => ({
    name: 'web',
    watcher: 'test',
    image: { name: 'x', tag: { value: '1.0' }, digest: { repo: 'sha256:old' } },
    updateKind,
    ...extra,
  });

  test('nothing is removed unless pruning is on', async () => {
    docker.configuration = { ...configurationValid, prune: false };
    const remove = vi.spyOn(docker, 'removeImage').mockResolvedValue(undefined);
    await docker.cleanupOldImages({}, registry, base({ kind: 'tag' }), logs());
    expect(remove).not.toHaveBeenCalled();
  });

  test('the previous tag image is removed unless a backup retains it', async () => {
    docker.configuration = { ...configurationValid, prune: true };
    const remove = vi.spyOn(docker, 'removeImage').mockResolvedValue(undefined);
    vi.mocked(backupStore.getBackupsForContainer).mockReturnValue(undefined as never);
    const container = base({ kind: 'tag' }, { image: { name: 'x', tag: { value: undefined } } });
    await docker.cleanupOldImages({}, registry, container, logs());
    expect(remove).not.toHaveBeenCalled();

    await docker.cleanupOldImages({}, registry, base({ kind: 'tag' }), logs());
    expect(remove).toHaveBeenCalledExactlyOnceWith({}, 'reg/x:1.0', expect.anything());

    remove.mockClear();
    vi.mocked(backupStore.getBackupsForContainer).mockReturnValue([{ imageTag: '1.0' }] as never);
    const logContainer = logs();
    await docker.cleanupOldImages({}, registry, base({ kind: 'tag' }), logContainer);
    expect(remove).not.toHaveBeenCalled();
    expect(logContainer.info).toHaveBeenCalledWith('Skipping prune of 1.0 — retained for rollback');
  });

  test('a digest image is kept when a backup holds that digest, whatever its repo prefix', async () => {
    docker.configuration = { ...configurationValid, prune: true };
    const remove = vi.spyOn(docker, 'removeImage').mockResolvedValue(undefined);
    vi.mocked(backupStore.getBackupsForContainer).mockReturnValue([
      { imageTag: 'other', imageDigest: 'x/y@sha256:old' },
      { imageTag: 'other2', imageDigest: '' },
      { imageTag: 'other3' },
    ] as never);
    const logContainer = logs();
    await docker.cleanupOldImages({}, registry, base({ kind: 'digest' }), logContainer);
    expect(remove).not.toHaveBeenCalled();
    expect(logContainer.info).toHaveBeenCalledWith(
      'Skipping prune of digest sha256:old — retained for rollback',
    );
  });

  test('a digest image with no retained backup is removed, and other update kinds leave images alone', async () => {
    docker.configuration = { ...configurationValid, prune: true };
    const remove = vi.spyOn(docker, 'removeImage').mockResolvedValue(undefined);
    vi.mocked(backupStore.getBackupsForContainer).mockReturnValue([]);
    await docker.cleanupOldImages({}, registry, base({ kind: 'digest' }), logs());
    expect(remove).toHaveBeenCalledWith({}, 'reg/x:sha256:old', expect.anything());
    remove.mockClear();
    await docker.cleanupOldImages({}, registry, base({ kind: 'unknown' }), logs());
    expect(remove).not.toHaveBeenCalled();
  });

  test('a failed removal is only a warning', async () => {
    docker.configuration = { ...configurationValid, prune: true };
    vi.spyOn(docker, 'removeImage').mockRejectedValue(new Error('busy'));
    vi.mocked(backupStore.getBackupsForContainer).mockReturnValue([]);
    const logContainer = logs();
    await docker.cleanupOldImages({}, registry, base({ kind: 'tag' }), logContainer);
    expect(logContainer.warn).toHaveBeenCalledWith('Unable to remove previous tag image (busy)');
    await docker.cleanupOldImages({}, registry, base({ kind: 'digest' }), logContainer);
    expect(logContainer.warn).toHaveBeenCalledWith('Unable to remove previous digest image (busy)');
  });
});

describe('performContainerUpdate and rollback config', () => {
  const context = {
    dockerApi: { id: 'api' },
    currentContainerSpec: { Config: { Labels: { a: '1' } } },
    currentImageLabels: { b: '2' },
    newImage: 'img:2',
  };

  test('a tag update syncs the compose file, a digest or failed update does not', async () => {
    const execute = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true as never);
    const container = createTriggerContainer({ updateKind: { kind: 'tag', remoteValue: '2' } });
    const logContainer = logs();
    await docker.performContainerUpdate(context, container, logContainer);
    expect(mockSyncComposeFileTag).toHaveBeenCalledWith({
      dockerApi: context.dockerApi,
      labels: { a: '1' },
      imageLabels: { b: '2' },
      newImage: 'img:2',
      logContainer,
    });

    mockSyncComposeFileTag.mockClear();
    await docker.performContainerUpdate(
      { ...context, currentContainerSpec: {} },
      container,
      logContainer,
    );
    expect(mockSyncComposeFileTag).toHaveBeenCalledWith(
      expect.objectContaining({ labels: undefined }),
    );

    mockSyncComposeFileTag.mockClear();
    await docker.performContainerUpdate(
      context,
      createTriggerContainer({ updateKind: { kind: 'digest' } }),
      logContainer,
    );
    execute.mockResolvedValue(false as never);
    await docker.performContainerUpdate(context, container, logContainer);
    expect(mockSyncComposeFileTag).not.toHaveBeenCalled();
  });

  test('a remote workload never touches a controller compose file', async () => {
    const execute = vi.spyOn(docker, 'executeContainerUpdate').mockResolvedValue(true as never);
    const remote = createTriggerContainer({
      agent: 'edge',
      updateKind: { kind: 'tag', remoteValue: '2' },
    });
    const logContainer = logs();
    await docker.performContainerUpdate(context, remote, logContainer);
    expect(mockSyncComposeFileTag).not.toHaveBeenCalled();
    expect(logContainer.debug).toHaveBeenCalledWith(
      expect.stringContaining('Skipping compose file sync for a remote workload'),
    );

    logContainer.debug.mockClear();
    execute.mockResolvedValue(false as never);
    await docker.performContainerUpdate(context, remote, logContainer);
    const digestRemote = createTriggerContainer({
      agent: 'edge',
      updateKind: { kind: 'digest' },
    });
    execute.mockResolvedValue(true as never);
    await docker.performContainerUpdate(context, digestRemote, logContainer);
    expect(logContainer.debug).not.toHaveBeenCalled();
  });

  test('the liveness window comes from the trigger configuration when there is one', () => {
    const getConfig = vi.spyOn(docker.rollbackMonitor, 'getConfig').mockReturnValue({} as never);
    const container = createTriggerContainer();
    docker.configuration = { ...configurationValid, livenesswindow: 45 } as never;
    docker.getRollbackConfig(container);
    expect(getConfig).toHaveBeenLastCalledWith(container, 45);
    docker.configuration = undefined as never;
    docker.getRollbackConfig(container);
    expect(getConfig).toHaveBeenLastCalledWith(container, undefined);
  });
});

describe('container lookups', () => {
  test('getCurrentContainer and inspectContainer log what they look up and rethrow failures', async () => {
    const logContainer = logs();
    const handle = { inspect: vi.fn().mockResolvedValue({ Id: 'abc' }) };
    const dockerApi = { getContainer: vi.fn().mockResolvedValue(handle) };
    const debug = vi.spyOn(docker.log, 'debug').mockImplementation(() => undefined);
    const warn = vi.spyOn(docker.log, 'warn').mockImplementation(() => undefined);
    await expect(docker.getCurrentContainer(dockerApi, { id: 'abc' })).resolves.toBe(handle);
    expect(debug).toHaveBeenCalledWith('Get container abc');
    const boom = new Error('gone');
    dockerApi.getContainer.mockRejectedValue(boom);
    await expect(docker.getCurrentContainer(dockerApi, { id: 'abc' })).rejects.toBe(boom);
    expect(warn).toHaveBeenCalledWith('Error when getting container abc');

    const inspectable = { ...handle, id: 'abc' };
    await expect(docker.inspectContainer(inspectable, logContainer)).resolves.toEqual({
      Id: 'abc',
    });
    expect(debug).toHaveBeenCalledWith('Inspect container abc');
    handle.inspect.mockRejectedValue(boom);
    await expect(docker.inspectContainer(inspectable, logContainer)).rejects.toBe(boom);
    expect(logContainer.warn).toHaveBeenCalledWith('Error when inspecting container abc');
  });

  test('isImageOnHost answers false for any inspect failure', async () => {
    const inspect = vi.fn().mockResolvedValue({});
    const dockerApi = { getImage: vi.fn().mockReturnValue({ inspect }) };
    await expect(docker.isImageOnHost(dockerApi, 'img:1')).resolves.toBe(true);
    inspect.mockRejectedValue(new Error('404'));
    await expect(docker.isImageOnHost(dockerApi, 'img:1')).resolves.toBe(false);
    await expect(docker.isImageOnHost({}, 'img:1')).resolves.toBe(false);
  });

  test('the running image labels come from the image the container was created from', async () => {
    vi.spyOn(docker, 'getWatcher').mockReturnValue({ dockerApi: { id: 'api' } } as never);
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue({} as never);
    const inspectSpec = vi.spyOn(docker, 'inspectContainer');
    const inspectImage = vi.spyOn(docker.runtimeConfigManager, 'inspectImageConfig');
    inspectSpec.mockResolvedValue({ Image: 'sha256:img' });
    inspectImage.mockResolvedValue({ Labels: { a: '1' } } as never);
    await expect(docker.readRunningImageLabels({})).resolves.toEqual({ a: '1' });
    expect(inspectImage).toHaveBeenCalledWith({ id: 'api' }, 'sha256:img', docker.log);
    inspectImage.mockResolvedValue({} as never);
    await expect(docker.readRunningImageLabels({})).resolves.toEqual({});
    inspectImage.mockResolvedValue(undefined as never);
    await expect(docker.readRunningImageLabels({})).resolves.toBeUndefined();
    inspectSpec.mockResolvedValue(undefined as never);
    await expect(docker.readRunningImageLabels({})).resolves.toBeUndefined();
    inspectSpec.mockRejectedValue(new Error('gone'));
    await expect(docker.readRunningImageLabels({})).resolves.toBeUndefined();
  });

  test('agent-scoped triggers only act on their own agent', () => {
    expect(docker.strictAgentMatch).toBe(true);
  });
});
