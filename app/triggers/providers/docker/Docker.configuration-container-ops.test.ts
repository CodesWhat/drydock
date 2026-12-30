import { PassThrough } from 'node:stream';
import joi from 'joi';
import log from '../../../log/index.js';
import { createPullStream, openPullStream } from '../../../test/pull-stream.js';
import { getUpdateLockSnapshot, withContainerUpdateLocks } from '../../../updates/update-locks.js';
import { getCreatedContainerCandidate } from './created-container-candidate.js';
import {
  configurationValid,
  createMockLog,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';

const { mockGetState } = getDockerTestMocks();
const { mockGetTrivyDatabaseStatus, mockGetSchedulerScanIntervalMs } = getDockerTestMocks();
const {
  mockGetStoreConfiguration,
  mockIsMemoryStore,
  mockOffloadSbomDocuments,
  mockCreateSbomStorage,
  mockSbomStorage,
  mockResolveConfiguredPath,
} = getDockerTestMocks();

registerCommonDockerBeforeEach();

// --- Configuration validation ---

test('validateConfiguration should return validated configuration when valid', async () => {
  const validatedConfiguration = docker.validateConfiguration(configurationValid);
  expect(validatedConfiguration).toStrictEqual(configurationValid);
});

test('validateConfiguration should throw error when invalid', async () => {
  const configuration = {
    url: 'git://xxx.com',
  };
  expect(() => {
    docker.validateConfiguration(configuration);
  }).toThrowError(joi.ValidationError);
});

test('validateConfiguration should default the pull deadline to ten minutes', () => {
  const validatedConfiguration = docker.validateConfiguration({
    ...configurationValid,
    pulltimeout: undefined,
  });

  expect(validatedConfiguration.pulltimeout).toBe(600_000);
});

test('validateConfiguration should reject a non-positive pull deadline', () => {
  expect(() =>
    docker.validateConfiguration({
      ...configurationValid,
      pulltimeout: 0,
    }),
  ).toThrowError(joi.ValidationError);
});

test('validateConfiguration should reject pull deadlines above the Node timer ceiling', () => {
  expect(() =>
    docker.validateConfiguration({
      ...configurationValid,
      pulltimeout: 2_147_483_648,
    }),
  ).toThrowError(joi.ValidationError);
});

test('validateConfiguration should default the helper completion deadline to ten minutes', () => {
  const validatedConfiguration = docker.validateConfiguration({
    ...configurationValid,
    helpercompletiontimeout: undefined,
  });

  expect(validatedConfiguration.helpercompletiontimeout).toBe(600_000);
});

test.each([0, 2_147_483_648])(
  'validateConfiguration should reject unsafe helper completion deadline %s',
  (helpercompletiontimeout) => {
    expect(() =>
      docker.validateConfiguration({
        ...configurationValid,
        helpercompletiontimeout,
      }),
    ).toThrowError(joi.ValidationError);
  },
);

// --- getWatcher ---

test('getWatcher should return watcher responsible for a container', async () => {
  expect(
    docker
      .getWatcher({
        watcher: 'test',
      })
      .getId(),
  ).toEqual('docker.test');
});

test('getWatcher should throw when the watcher reference does not exist', async () => {
  expect(() =>
    docker.getWatcher({
      id: 'missing-id',
      watcher: 'missing',
    }),
  ).toThrowError('No watcher found for container');
});

test('getWatcher should resolve agent-prefixed watcher ids', async () => {
  mockGetState.mockReturnValue({
    watcher: {
      'edge-agent.docker.test': {
        getId: () => 'edge-agent.docker.test',
        dockerApi: {},
      },
    },
  });

  expect(
    docker.getWatcher({
      agent: 'edge-agent',
      watcher: 'test',
    }),
  ).toMatchObject({
    getId: expect.any(Function),
  });
  expect(docker.getWatcher({ agent: 'edge-agent', watcher: 'test' }).getId()).toBe(
    'edge-agent.docker.test',
  );
  expect(mockGetState).toHaveBeenCalled();
});

test('getWatcher should include container name when id is missing', async () => {
  mockGetState.mockReturnValue({ watcher: {} });

  expect(() =>
    docker.getWatcher({
      name: 'named-only',
      watcher: 'missing',
    }),
  ).toThrowError('No watcher found for container named-only (docker.missing)');
});

test('getWatcher should fall back to unknown when id and name are absent', async () => {
  mockGetState.mockReturnValue({ watcher: {} });

  expect(() => docker.getWatcher({ watcher: 'missing' })).toThrowError(
    'No watcher found for container unknown (docker.missing)',
  );
});

// --- getCurrentContainer ---

test('getCurrentContainer should return container from dockerApi', async () => {
  await expect(
    docker.getCurrentContainer(docker.getWatcher({ watcher: 'test' }).dockerApi, {
      id: '123456789',
    }),
  ).resolves.not.toBeUndefined();
});

test('getCurrentContainer should throw error when error occurs', async () => {
  await expect(
    docker.getCurrentContainer(docker.getWatcher({ watcher: 'test' }).dockerApi, { id: 'unknown' }),
  ).rejects.toThrowError('Error when getting container');
});

// --- inspectContainer ---

test('inspectContainer should return container details from dockerApi', async () => {
  await expect(
    docker.inspectContainer({ inspect: () => Promise.resolve({}) }, log),
  ).resolves.toEqual({});
});

test('inspectContainer should throw error when error occurs', async () => {
  await expect(
    docker.inspectContainer({ inspect: () => Promise.reject(new Error('No container')) }, log),
  ).rejects.toThrowError('No container');
});

// --- Container operations: stop, remove, wait, start (parametric) ---

describe.each([
  {
    method: 'stopContainer',
    action: 'stop',
    args: (stub) => [stub, 'name', 'id', log],
  },
  {
    method: 'removeContainer',
    action: 'remove',
    args: (stub) => [stub, 'name', 'id', log],
  },
  {
    method: 'waitContainerRemoved',
    action: 'wait',
    args: (stub) => [stub, 'name', 'id', log],
  },
  {
    method: 'startContainer',
    action: 'start',
    args: (stub) => [stub, 'name', log],
  },
])('$method', ({ method, action, args }) => {
  test('should resolve when successful', async () => {
    const stub = { [action]: () => Promise.resolve() };
    await expect(docker[method](...args(stub))).resolves.toBeUndefined();
  });

  test('should throw error when error occurs', async () => {
    const stub = { [action]: () => Promise.reject(new Error('No container')) };
    await expect(docker[method](...args(stub))).rejects.toThrowError('No container');
  });
});

describe('stopContainer stop timeout', () => {
  test('passes the inspected StopTimeout as t', async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    await docker.stopContainer({ stop }, 'name', 'id', log, { Config: { StopTimeout: 90 } });
    expect(stop).toHaveBeenCalledWith({ t: 90 });
  });

  test('sends no argument without a StopTimeout or an inspection', async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    await docker.stopContainer({ stop }, 'name', 'id', log, { Config: {} });
    expect(stop).toHaveBeenLastCalledWith();
    await docker.stopContainer({ stop }, 'name', 'id', log);
    expect(stop).toHaveBeenLastCalledWith();
  });
});

// --- createContainer ---

test('createContainer should stop container from dockerApi', async () => {
  await expect(
    docker.createContainer(
      docker.getWatcher({ watcher: 'test' }).dockerApi,
      { name: 'container-name' },
      'name',
      log,
    ),
  ).resolves.not.toBeUndefined();
});

test('createContainer should throw error when error occurs', async () => {
  await expect(
    docker.createContainer(
      docker.getWatcher({ watcher: 'test' }).dockerApi,
      { name: 'ko' },
      'name',
      log,
    ),
  ).rejects.toThrowError('Error when creating container');
});

test('createContainer should stringify non-object errors in warning logs', async () => {
  const dockerApi = {
    createContainer: vi.fn().mockRejectedValue(Symbol('create failed')),
    getNetwork: vi.fn(),
  };
  const logContainer = createMockLog('info', 'warn');

  await expect(
    docker.createContainer(dockerApi as any, { name: 'ko' }, 'name', logContainer as any),
  ).rejects.toBeTypeOf('symbol');

  expect(logContainer.warn).toHaveBeenCalledWith(
    'Error when creating container name (Symbol(create failed))',
  );
});

test('createContainer should connect additional networks after create', async () => {
  const connect = vi.fn().mockResolvedValue(undefined);
  const getNetwork = vi.fn().mockReturnValue({ connect });
  const createContainer = vi.fn().mockResolvedValue({
    start: () => Promise.resolve(),
  });
  const logContainer = createMockLog('info', 'warn');

  const containerToCreate = {
    name: 'container-name',
    HostConfig: {
      NetworkMode: 'cloud_default',
    },
    NetworkingConfig: {
      EndpointsConfig: {
        cloud_default: { Aliases: ['container-name'] },
        postgres_default: { Aliases: ['container-name'] },
        valkey_default: { Aliases: ['container-name'] },
      },
    },
  };

  await docker.createContainer(
    { createContainer, getNetwork },
    containerToCreate,
    'container-name',
    logContainer,
  );

  expect(createContainer).toHaveBeenCalledWith({
    name: 'container-name',
    HostConfig: {
      NetworkMode: 'cloud_default',
    },
    NetworkingConfig: {
      EndpointsConfig: {
        cloud_default: { Aliases: ['container-name'] },
      },
    },
  });
  expect(getNetwork).toHaveBeenCalledTimes(2);
  expect(getNetwork).toHaveBeenCalledWith('postgres_default');
  expect(getNetwork).toHaveBeenCalledWith('valkey_default');
  expect(connect).toHaveBeenCalledTimes(2);
  expect(connect).toHaveBeenCalledWith({
    Container: 'container-name',
    EndpointConfig: { Aliases: ['container-name'] },
  });
});

test('createContainer attaches the created container as a candidate when a network connect fails', async () => {
  const createdContainer = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const connectError = new Error('connect EACCES: denied by socket proxy');
  const connect = vi.fn().mockRejectedValue(connectError);
  const getNetwork = vi.fn().mockReturnValue({ connect });
  const createContainer = vi.fn().mockResolvedValue(createdContainer);
  const logContainer = createMockLog('info', 'warn');

  const containerToCreate = {
    name: 'container-name',
    NetworkingConfig: {
      EndpointsConfig: {
        cloud_default: { Aliases: ['container-name'] },
        macvlan_default: { Aliases: ['container-name'] },
      },
    },
  };

  const thrown = await docker
    .createContainer(
      { createContainer, getNetwork },
      containerToCreate,
      'container-name',
      logContainer,
    )
    .catch((e) => e);

  expect(thrown).toBe(connectError);
  expect(getCreatedContainerCandidate(thrown)).toBe(createdContainer);
});

test('createContainer does not attach a candidate when create itself fails', async () => {
  const thrown = await docker
    .createContainer(docker.getWatcher({ watcher: 'test' }).dockerApi, { name: 'ko' }, 'name', log)
    .catch((e) => e);

  expect(getCreatedContainerCandidate(thrown)).toBeUndefined();
});

test('getSecurityGate should provide trivy database and scan interval callbacks', async () => {
  mockGetTrivyDatabaseStatus.mockResolvedValueOnce({
    updatedAt: '2026-04-01T00:00:00.000Z',
  });
  mockGetSchedulerScanIntervalMs.mockReturnValueOnce(123_456);
  (docker as any).securityGate = undefined;

  const gate = docker.getSecurityGate();

  await expect(gate.scanCache.getTrivyDbUpdatedAt?.()).resolves.toBe('2026-04-01T00:00:00.000Z');
  expect(gate.scanCache.getScanIntervalMs?.()).toBe(123_456);
});

test('getSecurityGate should tolerate missing trivy database status and prune image failures', async () => {
  mockGetTrivyDatabaseStatus.mockResolvedValueOnce(undefined);
  const remove = vi.fn().mockRejectedValue(new Error('remove failed'));
  const dockerApi = {
    getImage: vi.fn(() => ({ remove })),
  };
  (docker as any).securityGate = undefined;

  const gate = docker.getSecurityGate();

  await expect(gate.scanCache.getTrivyDbUpdatedAt?.()).resolves.toBeUndefined();
  await expect(gate.scanCache.pruneImage?.('ghcr.io/acme/web:2.0.0', dockerApi)).resolves.toBe(
    undefined,
  );
  expect(dockerApi.getImage).toHaveBeenCalledWith('ghcr.io/acme/web:2.0.0');
  expect(remove).toHaveBeenCalled();
});

test('getSecurityGate should keep inline SBOMs for memory-only stores', async () => {
  const sbom = {
    image: 'ghcr.io/acme/web:2.0.0',
    formats: ['spdx-json'],
    documents: { 'spdx-json': { SPDXID: 'SPDXRef-DOCUMENT' } },
  };
  mockIsMemoryStore.mockReturnValue(true);
  (docker as any).securityGate = undefined;

  const gate = docker.getSecurityGate();

  await expect(gate.offloadSbom(sbom as any, 'sha256:abc123')).resolves.toBe(sbom);
  expect(mockOffloadSbomDocuments).not.toHaveBeenCalled();
  expect(mockCreateSbomStorage).not.toHaveBeenCalled();
});

test.each([
  [{ path: '/custom/store' }, '/custom/store'],
  [{}, '/store'],
])(
  'getSecurityGate should offload SBOMs for persistent store configuration %j',
  async (config, rootDir) => {
    const sbom = {
      image: 'ghcr.io/acme/web:2.0.0',
      formats: ['spdx-json'],
      documents: { 'spdx-json': { SPDXID: 'SPDXRef-DOCUMENT' } },
    };
    const offloadedSbom = {
      ...sbom,
      documents: undefined,
      documentRefs: { 'spdx-json': { key: 'ref' } },
    };
    mockIsMemoryStore.mockReturnValue(false);
    mockGetStoreConfiguration.mockReturnValue(config);
    mockResolveConfiguredPath.mockImplementation((value: string) => value);
    mockOffloadSbomDocuments.mockResolvedValue(offloadedSbom);
    (docker as any).securityGate = undefined;

    const gate = docker.getSecurityGate();

    await expect(gate.offloadSbom(sbom as any, 'sha256:abc123')).resolves.toBe(offloadedSbom);
    expect(mockResolveConfiguredPath).toHaveBeenCalledWith(rootDir, { label: 'DD_STORE_PATH' });
    expect(mockCreateSbomStorage).toHaveBeenCalledWith({ rootDir });
    expect(mockOffloadSbomDocuments).toHaveBeenCalledWith({
      sbom,
      subjectDigest: 'sha256:abc123',
      storage: mockSbomStorage,
    });
  },
);

test('maybeScanAndGateUpdate should delegate to the security gate', async () => {
  (docker as any).securityGate = undefined;
  const gate = docker.getSecurityGate();
  const maybeScanAndGateUpdate = vi
    .spyOn(gate, 'maybeScanAndGateUpdate')
    .mockResolvedValue(undefined);
  const context = { newImage: 'ghcr.io/acme/web:2.0.0' };
  const container = { id: 'container-id', watcher: 'docker.local', name: 'web' };
  const logContainer = createMockLog('info', 'warn');

  await docker.maybeScanAndGateUpdate(context, container, logContainer);

  expect(maybeScanAndGateUpdate).toHaveBeenCalledWith(context, container, logContainer);
});

// --- pullImage ---

test('pull should pull image from dockerApi', async () => {
  await expect(
    docker.pullImage(
      docker.getWatcher({ watcher: 'test' }).dockerApi,
      undefined,
      'test/test:1.2.3',
      log,
    ),
  ).resolves.toBeUndefined();
});

test('pull should throw error when error occurs', async () => {
  await expect(
    docker.pullImage(
      docker.getWatcher({ watcher: 'test' }).dockerApi,
      undefined,
      'test/test:unknown',
      log,
    ),
  ).rejects.toThrowError('Error when pulling image');
});

test('pull should emit progress logs from pull progress events', async () => {
  const dockerApi = {
    pull: vi.fn(async () =>
      createPullStream(
        { id: 'layer-1', status: 'Downloading', progressDetail: { current: 50, total: 100 } },
        { id: 'layer-1', status: 'Download complete' },
      ),
    ),
  };
  const logContainer = createMockLog('info', 'warn', 'debug');

  await docker.pullImage(dockerApi, undefined, 'test/test:1.2.3', logContainer);

  expect(logContainer.debug).toHaveBeenCalledWith(
    expect.stringContaining('Pull progress for test/test:1.2.3'),
  );
  expect(logContainer.info).toHaveBeenCalledWith('Image test/test:1.2.3 pulled with success');
});

test('pull should throw error when the pull stream fails', async () => {
  const dockerApi = {
    pull: vi.fn(async () => {
      const stream = openPullStream();
      setImmediate(() => stream.destroy(new Error('Pull progress failed')));
      return stream;
    }),
  };
  const logContainer = createMockLog('info', 'warn', 'debug');

  await expect(
    docker.pullImage(dockerApi, undefined, 'test/test:1.2.3', logContainer),
  ).rejects.toThrowError('Pull progress failed');
});

test('timed-out pull aborts and destroys the stream, then releases lifecycle access', async () => {
  vi.useFakeTimers();
  const originalConfiguration = docker.configuration;
  const pullStream = openPullStream();
  const destroy = vi.spyOn(pullStream, 'destroy').mockReturnValue(pullStream);
  const dockerApi = {
    pull: vi.fn().mockResolvedValue(pullStream),
  };
  const logContainer = createMockLog('info', 'warn', 'debug');
  let pullError: unknown;
  let exclusiveStarted = false;
  docker.configuration = { ...configurationValid, pulltimeout: 25 };
  const pullLifecycle = withContainerUpdateLocks(['container:test:never-ending-pull'], () =>
    docker.pullImage(dockerApi, undefined, 'test/test:never-ending', logContainer),
  ).catch((error) => {
    pullError = error;
  });
  const exclusiveLifecycle = withContainerUpdateLocks(
    ['container:test:exclusive-after-pull'],
    async () => {
      exclusiveStarted = true;
    },
    { bypassGlobalCap: true, exclusive: true },
  );

  try {
    await vi.advanceTimersByTimeAsync(25);

    expect(pullError).toEqual(new Error('Pull image test/test:never-ending timed out after 25ms'));
    expect(destroy).toHaveBeenCalledOnce();
    const pullOptions = dockerApi.pull.mock.calls[0]?.[1];
    expect(pullOptions.abortSignal).toBeInstanceOf(AbortSignal);
    expect(pullOptions.abortSignal.aborted).toBe(true);
    pullStream.write('{"status":"late progress"}\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(logContainer.debug).not.toHaveBeenCalled();
    await exclusiveLifecycle;
    expect(exclusiveStarted).toBe(true);
    expect(getUpdateLockSnapshot().lifecycle).toBeUndefined();
  } finally {
    pullStream.end();
    await Promise.allSettled([pullLifecycle, exclusiveLifecycle]);
    docker.configuration = originalConfiguration;
    vi.useRealTimers();
  }
});

test.each([
  ['without destroy support', Object.assign(openPullStream(), { destroy: undefined }), false],
  [
    'when destroy throws',
    Object.assign(openPullStream(), {
      destroy: vi.fn(() => {
        throw new Error('destroy failed');
      }),
    }),
    true,
  ],
])('pull deadline remains authoritative %s', async (_name, pullStream, expectDestroy) => {
  vi.useFakeTimers();
  const originalConfiguration = docker.configuration;
  const dockerApi = {
    pull: vi.fn().mockResolvedValue(pullStream),
  };
  docker.configuration = { ...configurationValid, pulltimeout: 25 };
  const pull = docker.pullImage(dockerApi, undefined, 'test/test:cleanup-edge', log);

  try {
    const rejection = expect(pull).rejects.toThrow(
      'Pull image test/test:cleanup-edge timed out after 25ms',
    );
    await vi.advanceTimersByTimeAsync(25);
    await rejection;
    if (expectDestroy) {
      expect((pullStream as { destroy: ReturnType<typeof vi.fn> }).destroy).toHaveBeenCalledOnce();
    }
  } finally {
    await pull.catch(() => undefined);
    docker.configuration = originalConfiguration;
    vi.useRealTimers();
  }
});

test('destroys a pull stream that resolves after the deadline', async () => {
  vi.useFakeTimers();
  const originalConfiguration = docker.configuration;
  let resolvePull: ((stream: ReturnType<typeof openPullStream>) => void) | undefined;
  const lateStream = openPullStream();
  const destroy = vi.spyOn(lateStream, 'destroy');
  const dockerApi = {
    pull: vi.fn(
      () =>
        new Promise<ReturnType<typeof openPullStream>>((resolve) => {
          resolvePull = resolve;
        }),
    ),
  };
  docker.configuration = { ...configurationValid, pulltimeout: 25 };
  const pull = docker.pullImage(dockerApi, undefined, 'test/test:late-stream', log);

  try {
    const rejection = expect(pull).rejects.toThrow(
      'Pull image test/test:late-stream timed out after 25ms',
    );
    await vi.advanceTimersByTimeAsync(25);
    await rejection;

    resolvePull?.(lateStream);
    await Promise.resolve();
    await Promise.resolve();
    expect(destroy).toHaveBeenCalledOnce();
    expect(lateStream.listenerCount('data')).toBe(0);
  } finally {
    resolvePull?.(lateStream);
    await pull.catch(() => undefined);
    docker.configuration = originalConfiguration;
    vi.useRealTimers();
  }
});

test('keeps the deadline error when abort also rejects the pending Docker request', async () => {
  vi.useFakeTimers();
  const originalConfiguration = docker.configuration;
  const dockerApi = {
    pull: vi.fn((_image, options) => {
      return new Promise((_resolve, reject) => {
        options.abortSignal.addEventListener('abort', () => {
          reject(new Error('Docker request aborted'));
        });
      });
    }),
  };
  docker.configuration = { ...configurationValid, pulltimeout: 25 };
  const pull = docker.pullImage(dockerApi, undefined, 'test/test:abort-race', log);

  try {
    const rejection = expect(pull).rejects.toThrow(
      'Pull image test/test:abort-race timed out after 25ms',
    );
    await vi.advanceTimersByTimeAsync(25);
    await rejection;
  } finally {
    await pull.catch(() => undefined);
    docker.configuration = originalConfiguration;
    vi.useRealTimers();
  }
});

test('pull rejects when the progress stream cannot be read', async () => {
  const failure = new Error('progress stream setup failed');
  const dockerApi = {
    pull: vi.fn().mockResolvedValue({
      on: () => {
        throw failure;
      },
    }),
  };

  await expect(docker.pullImage(dockerApi, undefined, 'test/test:setup-failure', log)).rejects.toBe(
    failure,
  );
});

test('pull falls back to the ten-minute deadline for directly assigned legacy configuration', async () => {
  vi.useFakeTimers();
  const originalConfiguration = docker.configuration;
  const dockerApi = {
    pull: vi.fn(async () => createPullStream()),
  };
  docker.configuration = { ...configurationValid, pulltimeout: undefined } as never;

  try {
    await expect(
      docker.pullImage(dockerApi, undefined, 'test/test:legacy-config', log),
    ).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    docker.configuration = originalConfiguration;
    vi.useRealTimers();
  }
});

test('successful pull clears its deadline without aborting or destroying the stream', async () => {
  vi.useFakeTimers();
  const originalConfiguration = docker.configuration;
  // Without autoDestroy the only destroy calls are the trigger's own.
  const pullStream = new PassThrough({ autoDestroy: false });
  pullStream.end();
  const destroy = vi.spyOn(pullStream, 'destroy');
  const dockerApi = {
    pull: vi.fn().mockResolvedValue(pullStream),
  };
  docker.configuration = { ...configurationValid, pulltimeout: 25 };

  try {
    await expect(
      docker.pullImage(dockerApi, undefined, 'test/test:complete', log),
    ).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(25);

    expect(destroy).not.toHaveBeenCalled();
    const pullOptions = dockerApi.pull.mock.calls[0]?.[1];
    expect(pullOptions.abortSignal.aborted).toBe(false);
  } finally {
    docker.configuration = originalConfiguration;
    vi.useRealTimers();
  }
});

// --- removeImage ---

test('removeImage should pull image from dockerApi', async () => {
  await expect(
    docker.removeImage(docker.getWatcher({ watcher: 'test' }).dockerApi, 'test/test:1.2.3', log),
  ).resolves.toBeUndefined();
});

test('removeImage should throw error when error occurs', async () => {
  await expect(
    docker.removeImage(docker.getWatcher({ watcher: 'test' }).dockerApi, 'test/test:unknown', log),
  ).rejects.toThrowError('Error when removing image');
});

// --- cloneContainer ---

test('clone should clone an existing container spec', async () => {
  const clone = docker.cloneContainer(
    {
      Name: '/test',
      Id: '123456789',
      HostConfig: { a: 'a', b: 'b' },
      Config: { configA: 'a', configB: 'b' },
      NetworkSettings: {
        Networks: {
          test: { Aliases: ['9708fc7b44f2', 'test'] },
        },
      },
    },
    'test/test:2.0.0',
  );
  expect(clone).toEqual({
    HostConfig: { a: 'a', b: 'b' },
    Image: 'test/test:2.0.0',
    configA: 'a',
    configB: 'b',
    name: 'test',
    NetworkingConfig: {
      EndpointsConfig: {
        test: { Aliases: ['9708fc7b44f2', 'test'] },
      },
    },
  });
});

test('clone should remove dynamic network endpoint fields and stale aliases', async () => {
  const clone = docker.cloneContainer(
    {
      Name: '/test',
      Id: '123456789abcdef',
      HostConfig: { NetworkMode: 'cloud_default' },
      Config: { configA: 'a' },
      NetworkSettings: {
        Networks: {
          cloud_default: {
            Aliases: ['123456789abc', 'nextcloud'],
            NetworkID: 'network-id',
            EndpointID: 'endpoint-id',
            Gateway: '172.18.0.1',
            IPAddress: '172.18.0.2',
            DriverOpts: { test: 'value' },
          },
        },
      },
    },
    'test/test:2.0.0',
  );

  expect(clone.NetworkingConfig.EndpointsConfig).toEqual({
    cloud_default: {
      Aliases: ['nextcloud'],
      DriverOpts: { test: 'value' },
    },
  });
});

test('cloneContainer should remove Hostname and ExposedPorts when NetworkMode starts with container:', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/sidecar',
      Id: 'abc123',
      HostConfig: { NetworkMode: 'container:mainapp' },
      Config: {
        Hostname: 'sidecar-host',
        ExposedPorts: { '80/tcp': {} },
        configA: 'a',
      },
      NetworkSettings: { Networks: {} },
    },
    'test/test:2.0.0',
  );
  expect(clone.Hostname).toBeUndefined();
  expect(clone.ExposedPorts).toBeUndefined();
  expect(clone.HostConfig.NetworkMode).toBe('container:mainapp');
});

test('cloneContainer should drop the default hostname equal to the source container id prefix', () => {
  const id = 'abcdef0123456789abcdef0123456789';
  const clone = docker.cloneContainer(
    {
      Name: '/web',
      Id: id,
      HostConfig: { NetworkMode: 'bridge' },
      Config: { Hostname: id.slice(0, 12) },
      NetworkSettings: { Networks: {} },
    },
    'test/test:2.0.0',
  );
  expect(clone.Hostname).toBeUndefined();
});

test('cloneContainer should keep an explicitly configured hostname', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/web',
      Id: 'abcdef0123456789abcdef0123456789',
      HostConfig: { NetworkMode: 'bridge' },
      Config: { Hostname: 'my-host' },
      NetworkSettings: { Networks: {} },
    },
    'test/test:2.0.0',
  );
  expect(clone.Hostname).toBe('my-host');
});

test('cloneContainer should handle missing NetworkSettings by using empty endpoint config', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/no-network',
      Id: 'abc123',
      HostConfig: {},
      Config: { configA: 'a' },
    },
    'test/test:2.0.0',
  );

  expect(clone.NetworkingConfig).toEqual({ EndpointsConfig: {} });
});

test('cloneContainer should drop HostConfig.Runtime when it equals the daemon default runtime', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/svc',
      Id: 'abc123',
      HostConfig: { NetworkMode: 'bridge', Runtime: 'runc' },
      Config: { configA: 'a' },
      NetworkSettings: { Networks: {} },
    },
    'test/test:2.0.0',
    { defaultRuntime: 'runc' },
  );

  expect(clone.HostConfig.Runtime).toBeUndefined();
  expect(clone.HostConfig.NetworkMode).toBe('bridge');
});

test('cloneContainer should preserve an explicitly-selected non-default HostConfig.Runtime', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/svc',
      Id: 'abc123',
      HostConfig: { Runtime: 'nvidia' },
      Config: { configA: 'a' },
      NetworkSettings: { Networks: {} },
    },
    'test/test:2.0.0',
    { defaultRuntime: 'runc' },
  );

  expect(clone.HostConfig.Runtime).toBe('nvidia');
});

test('cloneContainer should preserve HostConfig.Runtime when the daemon default is unknown', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/svc',
      Id: 'abc123',
      HostConfig: { Runtime: 'runc' },
      Config: { configA: 'a' },
      NetworkSettings: { Networks: {} },
    },
    'test/test:2.0.0',
    {},
  );

  expect(clone.HostConfig.Runtime).toBe('runc');
});

test('cloneContainer should not mutate the source HostConfig when dropping Runtime', () => {
  const sourceHostConfig = { NetworkMode: 'bridge', Runtime: 'runc' };
  const clone = docker.cloneContainer(
    {
      Name: '/svc',
      Id: 'abc123',
      HostConfig: sourceHostConfig,
      Config: { configA: 'a' },
      NetworkSettings: { Networks: {} },
    },
    'test/test:2.0.0',
    { defaultRuntime: 'runc' },
  );

  expect(clone.HostConfig.Runtime).toBeUndefined();
  expect(sourceHostConfig.Runtime).toBe('runc');
});

test('cloneContainer should drop stale Entrypoint and Cmd inherited from source image defaults', () => {
  const logContainer = createMockLog('info');
  const clone = docker.cloneContainer(
    {
      Name: '/hub_nginx_120',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      NetworkSettings: { Networks: {} },
    },
    'nginx:1.10-alpine',
    {
      sourceImageConfig: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      targetImageConfig: {
        Entrypoint: null,
        Cmd: ['nginx'],
      },
      runtimeFieldOrigins: {
        Entrypoint: 'inherited',
        Cmd: 'inherited',
      },
      logContainer,
    },
  );

  expect(clone.Entrypoint).toBeUndefined();
  expect(clone.Cmd).toBeUndefined();
  expect(clone.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
  expect(clone.Labels['dd.runtime.cmd.origin']).toBe('inherited');
  expect(logContainer.info).toHaveBeenCalledWith(
    expect.stringContaining('Dropping stale Entrypoint'),
  );
  expect(logContainer.info).toHaveBeenCalledWith(expect.stringContaining('Dropping stale Cmd'));
});

test('cloneContainer should drop Cmd/Entrypoint when runtime origin is unknown but values match source image', () => {
  const logContainer = createMockLog('debug', 'info');
  const clone = docker.cloneContainer(
    {
      Name: '/hub_nginx_pinned',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      NetworkSettings: { Networks: {} },
    },
    'nginx:1.10-alpine',
    {
      sourceImageConfig: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      targetImageConfig: {
        Entrypoint: null,
        Cmd: ['nginx'],
      },
      runtimeFieldOrigins: {
        Entrypoint: 'unknown',
        Cmd: 'unknown',
      },
      logContainer,
    },
  );

  // UNKNOWN + matches source + source known → treat as inherited and drop
  expect(clone.Entrypoint).toBeUndefined();
  expect(clone.Cmd).toBeUndefined();
  expect(clone.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
  expect(clone.Labels['dd.runtime.cmd.origin']).toBe('inherited');
  expect(logContainer.debug).toHaveBeenCalledWith(
    expect.stringContaining('Treating Entrypoint as inherited'),
  );
});

test('cloneContainer should drop both Entrypoint (inherited) and Cmd (unknown+matching-source) when source is known', () => {
  const logContainer = createMockLog('info', 'debug');
  const clone = docker.cloneContainer(
    {
      Name: '/hub_nginx_cmd_pin',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      NetworkSettings: { Networks: {} },
    },
    'nginx:1.10-alpine',
    {
      sourceImageConfig: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      targetImageConfig: {
        Entrypoint: null,
        Cmd: ['nginx'],
      },
      runtimeFieldOrigins: {
        Entrypoint: 'inherited',
        Cmd: 'unknown',
      },
      logContainer,
    },
  );

  expect(clone.Entrypoint).toBeUndefined();
  expect(clone.Cmd).toBeUndefined();
  expect(clone.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
  expect(clone.Labels['dd.runtime.cmd.origin']).toBe('inherited');
  expect(logContainer.info).toHaveBeenCalledWith(
    expect.stringContaining('Dropping stale Entrypoint'),
  );
  expect(logContainer.info).toHaveBeenCalledWith(expect.stringContaining('Dropping stale Cmd'));
});

test('cloneContainer should drop both Entrypoint (unknown+matching-source) and Cmd (inherited) when source is known', () => {
  const logContainer = createMockLog('info', 'debug');
  const clone = docker.cloneContainer(
    {
      Name: '/hub_nginx_entrypoint_pin',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      NetworkSettings: { Networks: {} },
    },
    'nginx:1.10-alpine',
    {
      sourceImageConfig: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      targetImageConfig: {
        Entrypoint: null,
        Cmd: ['nginx'],
      },
      runtimeFieldOrigins: {
        Entrypoint: 'unknown',
        Cmd: 'inherited',
      },
      logContainer,
    },
  );

  expect(clone.Entrypoint).toBeUndefined();
  expect(clone.Cmd).toBeUndefined();
  expect(clone.Labels['dd.runtime.entrypoint.origin']).toBe('inherited');
  expect(clone.Labels['dd.runtime.cmd.origin']).toBe('inherited');
  expect(logContainer.info).toHaveBeenCalledWith(
    expect.stringContaining('Dropping stale Entrypoint'),
  );
  expect(logContainer.info).toHaveBeenCalledWith(expect.stringContaining('Dropping stale Cmd'));
});

test('cloneContainer should preserve explicit Entrypoint/Cmd overrides', () => {
  const clone = docker.cloneContainer(
    {
      Name: '/hub_nginx_custom',
      Id: 'abc123',
      HostConfig: {},
      Config: {
        Entrypoint: ['/custom-entrypoint.sh'],
        Cmd: ['echo', 'healthy'],
      },
      NetworkSettings: { Networks: {} },
    },
    'nginx:1.10-alpine',
    {
      sourceImageConfig: {
        Entrypoint: ['/docker-entrypoint.sh'],
        Cmd: ['nginx', '-g', 'daemon off;'],
      },
      targetImageConfig: {
        Entrypoint: null,
        Cmd: ['nginx'],
      },
    },
  );

  expect(clone.Entrypoint).toEqual(['/custom-entrypoint.sh']);
  expect(clone.Cmd).toEqual(['echo', 'healthy']);
});

describe('stop timeout from the inspected spec', () => {
  test('stopAndRemoveContainer sends the spec StopTimeout as t', async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    const remove = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(docker, 'waitContainerRemoved').mockResolvedValue(undefined);
    await docker.stopAndRemoveContainer(
      { stop, remove },
      {
        State: { Running: true },
        HostConfig: { AutoRemove: false },
        Config: { StopTimeout: 100 },
      },
      { name: 'name', id: 'id' },
      log,
    );
    expect(stop).toHaveBeenCalledWith({ t: 100 });
  });

  test('recreateSharedNamespaceDependent sends the dependent StopTimeout as t', async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    const oldContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
      stop,
      remove: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(docker, 'resolveRunningImageReference').mockResolvedValue('img:1');
    vi.spyOn(Object.getPrototypeOf(docker), 'recreateContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'removeContainer').mockResolvedValue(undefined);
    await docker.recreateSharedNamespaceDependent(
      { getContainer: () => oldContainer },
      {
        Id: 'dep',
        Name: '/dep',
        State: { Running: true },
        HostConfig: {},
        Config: { StopTimeout: 45 },
      },
      {},
      log,
    );
    expect(stop).toHaveBeenCalledWith({ t: 45 });
  });
});

test('getSecurityGate should keep a waiting update operation alive through the store', async () => {
  // Imported here, after the helpers have registered their store mock.
  const updateOperationStore = await import('../../../store/update-operation.js');
  (docker as any).securityGate = undefined;

  docker.getSecurityGate().touchOperation('op-1');

  expect(updateOperationStore.refreshActiveOperation).toHaveBeenCalledWith('op-1');
});

test('describeComposeFileLeftover should have nothing to report without a compose file', async () => {
  await expect(
    docker.describeComposeFileLeftover({ name: 'nginx' }, 'nginx:2', 'nginx:1'),
  ).resolves.toBeUndefined();
});
