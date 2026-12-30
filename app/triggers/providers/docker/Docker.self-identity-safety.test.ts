import {
  createTriggerContainer,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
  stubTriggerFlow,
} from './Docker.test.helpers.js';
import {
  probeSelfContainerIdentity,
  resolveSelfContainerIdentity,
} from './SelfContainerIdentity.js';

registerCommonDockerBeforeEach();

function createDrydockCandidate() {
  return createTriggerContainer({
    id: 'peer-container-id',
    name: 'drydock-peer',
    image: {
      name: 'codeswhat/drydock',
      registry: { name: 'hub', url: 'my-registry' },
      tag: { value: '1.0.0' },
    },
  });
}

function createInspectingDockerApi(inspections: Record<string, unknown>) {
  return {
    listContainers: vi
      .fn()
      .mockResolvedValue(Object.keys(inspections).map((id) => ({ Id: id, Names: [`/${id}`] }))),
    getContainer: vi.fn((id) => ({
      inspect: vi.fn().mockResolvedValue(inspections[id]),
    })),
  };
}

function createDirectWatcher(dockerApi: unknown, socket = '/var/run/docker.sock') {
  return {
    type: 'docker',
    dockerApi,
    configuration: { socket },
  };
}

function tcpWatcher(dockerApi: unknown, host = 'docker-socket-proxy') {
  return {
    type: 'docker',
    dockerApi,
    configuration: { host, port: 2375, protocol: 'http' },
  };
}

describe('Drydock self identity safety boundary', () => {
  const { mockGetState } = getDockerTestMocks();
  const originalResolver = docker.selfUpdateOrchestrator.resolveSelfContainerIdentity;
  const originalProbe = docker.selfUpdateOrchestrator.probeSelfContainerIdentity;

  beforeEach(() => {
    docker.selfUpdateOrchestrator.probeSelfContainerIdentity = (dockerApi) =>
      probeSelfContainerIdentity(dockerApi as never, 'current-host');
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = (dockerApi) =>
      resolveSelfContainerIdentity(dockerApi as never, 'current-host');
  });

  afterEach(() => {
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = originalResolver;
    docker.selfUpdateOrchestrator.probeSelfContainerIdentity = originalProbe;
    vi.restoreAllMocks();
  });

  test.each([
    [
      'container listing fails',
      () => ({
        listContainers: vi.fn().mockRejectedValue(new Error('list unavailable')),
        getContainer: vi.fn(),
      }),
    ],
    [
      'container inspection fails',
      () => {
        const selfInspect = {
          Id: 'self-container-id',
          Name: '/drydock-current',
          Config: { Hostname: 'current-host' },
        };
        return {
          listContainers: vi
            .fn()
            .mockResolvedValue([{ Id: 'self-container-id' }, { Id: 'broken-container-id' }]),
          getContainer: vi.fn((id) => ({
            inspect:
              id === 'self-container-id'
                ? vi.fn().mockResolvedValue(selfInspect)
                : vi.fn().mockRejectedValue(new Error('inspect unavailable')),
          })),
        };
      },
    ],
    [
      'container identity evidence is malformed',
      () =>
        createInspectingDockerApi({
          'self-container-id': {
            Id: 'self-container-id',
            Name: '/drydock-current',
            Config: { Hostname: 'current-host' },
          },
          'malformed-container-id': { Id: 'malformed-container-id' },
        }),
    ],
    [
      'container identity evidence is ambiguous',
      () =>
        createInspectingDockerApi({
          'self-container-a': {
            Id: 'self-container-a',
            Name: '/drydock-a',
            Config: { Hostname: 'current-host' },
          },
          'self-container-b': {
            Id: 'self-container-b',
            Name: '/drydock-b',
            Config: { Hostname: 'current-host' },
          },
        }),
    ],
  ])('aborts before normal stop/recreate when %s', async (_description, createDockerApi) => {
    const dockerApi = createDockerApi();
    const state = mockGetState();
    const localWatcher = {
      dockerApi,
      configuration: { socket: '/var/run/docker.sock' },
    };
    mockGetState.mockReturnValue({
      ...state,
      watcher: { ...state.watcher, 'docker.local': localWatcher },
    });
    stubTriggerFlow({ running: true });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(localWatcher as never);

    await expect(docker.trigger(createDrydockCandidate())).rejects.toThrow(
      'Drydock container identity is indeterminate',
    );

    expect(docker.stopContainer).not.toHaveBeenCalled();
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  test('allows the normal stop/recreate path for a proven peer Drydock container', async () => {
    const localDockerApi = createInspectingDockerApi({
      'current-container-id': {
        Id: 'current-container-id',
        Name: '/drydock-current',
        Config: { Hostname: 'current-host' },
      },
    });
    const remoteDockerApi = createInspectingDockerApi({
      'peer-container-id': {
        Id: 'peer-container-id',
        Name: '/drydock-peer',
        Config: { Hostname: 'peer-host' },
      },
    });
    const state = mockGetState();
    const remoteWatcher = {
      dockerApi: remoteDockerApi,
      configuration: { host: 'remote-daemon', port: 2375, protocol: 'http' },
    };
    mockGetState.mockReturnValue({
      ...state,
      watcher: {
        ...state.watcher,
        'docker.local': {
          dockerApi: localDockerApi,
          configuration: { socket: '/var/run/docker.sock' },
        },
        'docker.test': remoteWatcher,
      },
    });
    stubTriggerFlow({ running: true });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(remoteWatcher as never);

    await expect(docker.trigger(createDrydockCandidate())).resolves.toBeUndefined();

    expect(remoteDockerApi.listContainers).toHaveBeenCalled();
    expect(docker.stopContainer).toHaveBeenCalledOnce();
    expect(docker.createContainer).toHaveBeenCalledOnce();
  });

  test('refuses a TCP host-UTS self candidate without stopping or recreating it', async () => {
    const ownApi = createInspectingDockerApi({
      'peer-container-id': {
        Id: 'peer-container-id',
        Name: '/drydock-peer',
        Config: { Hostname: 'old-hostname' },
        HostConfig: { UTSMode: 'host' },
      },
    });
    const watcher = tcpWatcher(ownApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.test': watcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(watcher as never);
    stubTriggerFlow({ running: true });

    await expect(docker.trigger(createDrydockCandidate())).rejects.toThrow(
      'Drydock container identity is indeterminate',
    );
    expect(docker.stopContainer).not.toHaveBeenCalled();
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  test('refuses a TCP peer sharing the runtime custom hostname without stopping it', async () => {
    const peerApi = createInspectingDockerApi({
      'peer-container-id': {
        Id: 'peer-container-id',
        Name: '/drydock-peer',
        Config: { Hostname: 'current-host' },
      },
    });
    const watcher = tcpWatcher(peerApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.test': watcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(watcher as never);
    stubTriggerFlow({ running: true });
    await expect(docker.trigger(createDrydockCandidate())).rejects.toThrow(
      'Drydock container identity is indeterminate',
    );
    expect(docker.stopContainer).not.toHaveBeenCalled();
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  test('treats a TCP watcher daemon that holds this container as the current Drydock', async () => {
    docker.selfUpdateOrchestrator.probeSelfContainerIdentity = (api) =>
      probeSelfContainerIdentity(api as never, 'aaaaaaaaaaaa');
    const ownDockerApi = createInspectingDockerApi({
      aaaaaaaaaaaa1111: {
        Id: 'aaaaaaaaaaaa1111',
        Name: '/drydock-peer',
        Config: { Hostname: 'current-host' },
      },
    });
    const proxyWatcher = tcpWatcher(ownDockerApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.test': proxyWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(proxyWatcher as never);

    await expect(
      docker.classifySelfUpdate({ ...createDrydockCandidate(), id: 'aaaaaaaaaaaa1111' }),
    ).resolves.toBe('current');
  });

  test('runs the helper handoff instead of stopping the running container for a TCP self candidate', async () => {
    docker.selfUpdateOrchestrator.probeSelfContainerIdentity = (api) =>
      probeSelfContainerIdentity(api as never, 'aaaaaaaaaaaa');
    const ownDockerApi = createInspectingDockerApi({
      aaaaaaaaaaaa1111: {
        Id: 'aaaaaaaaaaaa1111',
        Name: '/drydock-peer',
        Config: { Hostname: 'current-host' },
      },
    });
    const proxyWatcher = tcpWatcher(ownDockerApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.test': proxyWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(proxyWatcher as never);
    stubTriggerFlow({ running: true });
    const executeSelfUpdate = vi
      .spyOn(docker.selfUpdateOrchestrator, 'execute')
      .mockResolvedValue(true);

    await docker.trigger({ ...createDrydockCandidate(), id: 'aaaaaaaaaaaa1111' });

    expect(executeSelfUpdate).toHaveBeenCalledOnce();
    expect(docker.stopContainer).not.toHaveBeenCalled();
  });

  test('classifies a same-daemon Drydock container with a different id as a peer', async () => {
    docker.selfUpdateOrchestrator.probeSelfContainerIdentity = (api) =>
      probeSelfContainerIdentity(api as never, 'aaaaaaaaaaaa');
    const dockerApi = createInspectingDockerApi({
      aaaaaaaaaaaa1111: {
        Id: 'aaaaaaaaaaaa1111',
        Name: '/drydock-current',
        Config: { Hostname: 'current-host' },
      },
    });
    const proxyWatcher = tcpWatcher(dockerApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.test': proxyWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(proxyWatcher as never);

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe('peer');
  });

  test.each([
    ['inspection returns a 500', () => Object.assign(new Error('boom'), { statusCode: 500 })],
    [
      'the daemon refuses the connection',
      () => Object.assign(new Error('x'), { code: 'ECONNREFUSED' }),
    ],
  ])(
    'refuses a TCP watcher update without stopping the container when %s',
    async (_d, makeError) => {
      const dockerApi = {
        listContainers: vi.fn().mockResolvedValue([{ Id: 'some-container-id', Names: ['/x'] }]),
        getContainer: vi.fn(() => ({ inspect: vi.fn().mockRejectedValue(makeError()) })),
      };
      const proxyWatcher = tcpWatcher(dockerApi);
      const state = mockGetState();
      mockGetState.mockReturnValue({ ...state, watcher: { 'docker.test': proxyWatcher } });
      vi.spyOn(docker, 'getWatcher').mockReturnValue(proxyWatcher as never);
      stubTriggerFlow({ running: true });

      await expect(docker.trigger(createDrydockCandidate())).rejects.toThrow(
        'Drydock container identity is indeterminate',
      );

      expect(docker.stopContainer).not.toHaveBeenCalled();
      expect(docker.createContainer).not.toHaveBeenCalled();
    },
  );

  test('refuses a TCP watcher update when the listing fails', async () => {
    const proxyWatcher = tcpWatcher({
      listContainers: vi.fn().mockRejectedValue(new Error('proxy denied')),
      getContainer: vi.fn(),
    });
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.test': proxyWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(proxyWatcher as never);
    stubTriggerFlow({ running: true });

    await expect(docker.trigger(createDrydockCandidate())).rejects.toThrow(
      'Drydock container identity is indeterminate',
    );
    expect(docker.stopContainer).not.toHaveBeenCalled();
  });

  test('refuses a TCP watcher update when this container identity is unknown', async () => {
    const dockerApi = createInspectingDockerApi({});
    const proxyWatcher = tcpWatcher(dockerApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.test': proxyWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(proxyWatcher as never);
    docker.selfUpdateOrchestrator.probeSelfContainerIdentity = (api) =>
      probeSelfContainerIdentity(api as never, '');
    stubTriggerFlow({ running: true });

    await expect(docker.trigger(createDrydockCandidate())).rejects.toThrow(
      'Drydock container identity is indeterminate',
    );
    expect(docker.stopContainer).not.toHaveBeenCalled();
  });

  test('returns indeterminate when the identity probe itself rejects', async () => {
    const proxyWatcher = tcpWatcher(createInspectingDockerApi({}));
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.test': proxyWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(proxyWatcher as never);
    docker.selfUpdateOrchestrator.probeSelfContainerIdentity = vi
      .fn()
      .mockRejectedValue(new Error('probe crashed'));

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe(
      'indeterminate',
    );
  });

  test('returns indeterminate for a TCP watcher without a Docker API', async () => {
    const proxyWatcher = tcpWatcher(undefined);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.test': proxyWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(proxyWatcher as never);

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe(
      'indeterminate',
    );
  });

  test('resolves observer network mode only from authoritative local runtime evidence', async () => {
    const localDockerApi = createInspectingDockerApi({});
    const state = mockGetState();
    mockGetState.mockReturnValue({
      ...state,
      watcher: {
        ...state.watcher,
        'docker.local': {
          dockerApi: localDockerApi,
          configuration: { socket: '/var/run/docker.sock' },
        },
      },
    });
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValueOnce({ id: 'local-self-id', name: 'drydock-local' });

    await expect(docker.selfUpdateOrchestrator.resolveObserverNetworkMode()).resolves.toBe(
      'container:local-self-id',
    );
    expect(docker.selfUpdateOrchestrator.resolveSelfContainerIdentity).toHaveBeenCalledWith(
      localDockerApi,
    );
  });

  test('rejects observer network mode without unambiguous local runtime evidence', async () => {
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: {} });
    await expect(docker.resolveObserverNetworkMode()).rejects.toThrow(
      'authoritative local Docker watcher',
    );

    mockGetState.mockReturnValue({
      ...state,
      watcher: { 'docker.local': { dockerApi: createInspectingDockerApi({}) } },
    });
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi.fn().mockResolvedValue(null);
    await expect(docker.resolveObserverNetworkMode()).rejects.toThrow(
      'could not resolve the local Drydock container',
    );
  });

  test('identifies the current container through a direct watcher named prod', async () => {
    const localDockerApi = createInspectingDockerApi({});
    const state = mockGetState();
    const prodWatcher = createDirectWatcher(localDockerApi);
    mockGetState.mockReturnValue({
      ...state,
      watcher: { 'docker.prod': prodWatcher },
    });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'peer-container-id', name: 'drydock-peer' });

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe('current');
    expect(docker.selfUpdateOrchestrator.resolveSelfContainerIdentity).toHaveBeenCalledWith(
      localDockerApi,
    );
  });

  test('identifies the exact drydock image through a direct watcher', async () => {
    const localDockerApi = createInspectingDockerApi({});
    const state = mockGetState();
    const prodWatcher = createDirectWatcher(localDockerApi);
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.prod': prodWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'peer-container-id', name: 'drydock-peer' });

    await expect(
      docker.classifySelfUpdate(
        createTriggerContainer({
          id: 'peer-container-id',
          name: 'drydock-peer',
          watcher: 'prod',
          image: { name: 'drydock' },
        }),
      ),
    ).resolves.toBe('current');
  });

  test('ignores a remote docker.local alias when prod proves the current container', async () => {
    const localDockerApi = createInspectingDockerApi({});
    const remoteDockerApi = createInspectingDockerApi({});
    const state = mockGetState();
    const prodWatcher = createDirectWatcher(localDockerApi);
    mockGetState.mockReturnValue({
      ...state,
      watcher: {
        'docker.local': {
          type: 'docker',
          dockerApi: remoteDockerApi,
          configuration: { host: 'remote-daemon', port: 2375, protocol: 'http' },
        },
        'docker.prod': prodWatcher,
      },
    });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'peer-container-id', name: 'drydock-peer' });

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe('current');
    expect(docker.selfUpdateOrchestrator.resolveSelfContainerIdentity).toHaveBeenCalledWith(
      localDockerApi,
    );
    expect(docker.selfUpdateOrchestrator.resolveSelfContainerIdentity).not.toHaveBeenCalledWith(
      remoteDockerApi,
    );
  });

  test('deduplicates same-daemon direct watcher aliases', async () => {
    const localDockerApi = createInspectingDockerApi({});
    const state = mockGetState();
    const prodWatcher = createDirectWatcher(localDockerApi);
    const aliasWatcher = createDirectWatcher(localDockerApi);
    mockGetState.mockReturnValue({
      ...state,
      watcher: {
        'docker.local': aliasWatcher,
        'docker.prod': prodWatcher,
      },
    });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'peer-container-id', name: 'drydock-peer' });

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe('current');
    expect(docker.selfUpdateOrchestrator.resolveSelfContainerIdentity).toHaveBeenCalledOnce();
  });

  test('fails closed when distinct direct local daemon sources are configured', async () => {
    const firstDockerApi = createInspectingDockerApi({});
    const secondDockerApi = createInspectingDockerApi({});
    const state = mockGetState();
    const firstWatcher = createDirectWatcher(firstDockerApi, '/var/run/docker.sock');
    const secondWatcher = createDirectWatcher(secondDockerApi, '/run/alternate/docker.sock');
    mockGetState.mockReturnValue({
      ...state,
      watcher: {
        'docker.first': firstWatcher,
        'docker.second': secondWatcher,
      },
    });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(firstWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'peer-container-id', name: 'drydock-peer' });

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe(
      'indeterminate',
    );
    expect(docker.selfUpdateOrchestrator.resolveSelfContainerIdentity).not.toHaveBeenCalled();
  });

  test('returns indeterminate when the unique direct local identity probe rejects', async () => {
    const localDockerApi = createInspectingDockerApi({});
    const state = mockGetState();
    const prodWatcher = createDirectWatcher(localDockerApi);
    mockGetState.mockReturnValue({
      ...state,
      watcher: { 'docker.prod': prodWatcher },
    });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockRejectedValue(new Error('local socket disappeared'));

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe(
      'indeterminate',
    );
  });

  test('returns indeterminate when the Drydock candidate watcher disappears', async () => {
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: {} });
    vi.spyOn(docker, 'getWatcher').mockImplementation(() => {
      throw new Error('watcher disappeared');
    });
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi.fn().mockResolvedValue(null);

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe(
      'indeterminate',
    );
  });

  test('does not bind a direct candidate to a different local socket source', async () => {
    const state = mockGetState();
    const localDockerApi = createInspectingDockerApi({});
    const candidateWatcher = createDirectWatcher(
      createInspectingDockerApi({}),
      '/run/candidate/docker.sock',
    );
    mockGetState.mockReturnValue({
      ...state,
      watcher: { 'docker.prod': createDirectWatcher(localDockerApi) },
    });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(candidateWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'peer-container-id', name: 'drydock-peer' });

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe('peer');
  });

  test('excludes malformed and agent-owned entries from direct local identity evidence', async () => {
    const localDockerApi = createInspectingDockerApi({});
    const state = mockGetState();
    const prodWatcher = createDirectWatcher(localDockerApi);
    mockGetState.mockReturnValue({
      ...state,
      watcher: {
        'docker.invalid': null,
        'docker.edge': { ...createDirectWatcher(createInspectingDockerApi({})), agent: 'edge' },
        'docker.empty': {
          ...createDirectWatcher(localDockerApi),
          agent: '',
          configuration: { socket: '/var/run/docker.sock', host: '' },
        },
        'edge.docker.remote': createDirectWatcher(createInspectingDockerApi({})),
        'docker.prod': prodWatcher,
      },
    });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'peer-container-id', name: 'drydock-peer' });

    await expect(docker.classifySelfUpdate(createDrydockCandidate())).resolves.toBe('current');
  });

  test('classifies an agent-owned Drydock candidate as a peer', async () => {
    const agentWatcher = {
      agent: 'edge',
      configuration: { socket: '/var/run/docker.sock' },
      dockerApi: createInspectingDockerApi({}),
    };
    vi.spyOn(docker, 'getWatcher').mockReturnValue(agentWatcher as never);

    await expect(
      docker.classifySelfUpdate(
        createTriggerContainer({
          agent: 'edge',
          watcher: 'local',
          image: { name: 'codeswhat/drydock' },
        }),
      ),
    ).resolves.toBe('peer');
  });

  test('rejects a remote infrastructure helper before using a local container namespace', async () => {
    const targetId = 'remote-target-id';
    const targetName = '/remote-proxy';
    const stableDockerApi = {
      ...createInspectingDockerApi({}),
      createContainer: vi.fn(),
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockResolvedValue({ Id: targetId, Name: targetName }),
      }),
    };
    const remoteWatcher = {
      type: 'docker',
      dockerApi: { modem: { host: 'remote-daemon', port: 2375, protocol: 'http' } },
      configuration: { host: 'remote-daemon', port: 2375, protocol: 'http' },
    };
    const state = mockGetState();
    mockGetState.mockReturnValue({
      ...state,
      watcher: {
        'docker.prod': createDirectWatcher(stableDockerApi),
        'docker.remote': remoteWatcher,
      },
    });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(remoteWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'local-drydock-id', name: 'drydock' });

    await expect(
      docker.resolveObservedHelperRuntime(
        {
          currentContainerSpec: {
            Id: targetId,
            Name: targetName,
            HostConfig: { Binds: [] },
          },
        },
        { watcher: 'remote' },
      ),
    ).rejects.toThrow('unsupported for remote Docker watchers');
    expect(stableDockerApi.getContainer).not.toHaveBeenCalled();
  });

  test('rejects Portwing-owned infrastructure helpers before daemon inspection', async () => {
    const stableDockerApi = {
      ...createInspectingDockerApi({}),
      createContainer: vi.fn(),
      getContainer: vi.fn(),
    };
    const state = mockGetState();
    mockGetState.mockReturnValue({
      ...state,
      watcher: { 'docker.prod': createDirectWatcher(stableDockerApi) },
    });

    await expect(
      docker.resolveObservedHelperRuntime(
        {
          currentContainerSpec: {
            Id: 'agent-target-id',
            Name: '/agent-target',
            HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] },
          },
        },
        { agent: 'edge', watcher: 'local' },
      ),
    ).rejects.toThrow('unsupported for agent-owned watchers');
    expect(stableDockerApi.getContainer).not.toHaveBeenCalled();
  });

  test('rejects infrastructure helper resolution when its watcher disappears', async () => {
    vi.spyOn(docker, 'getWatcher').mockImplementation(() => {
      throw new Error('watcher removed');
    });

    await expect(
      docker.resolveObservedHelperRuntime(
        { currentContainerSpec: { Id: 'target-id', Name: '/target', HostConfig: {} } },
        { watcher: 'missing' },
      ),
    ).rejects.toThrow('Infrastructure helper watcher is unavailable: watcher removed');
  });

  test('rejects an agent-owned watcher even when the container omits its agent', async () => {
    vi.spyOn(docker, 'getWatcher').mockReturnValue({
      agent: 'edge',
      configuration: { socket: '/var/run/docker.sock' },
    } as never);

    await expect(
      docker.resolveObservedHelperRuntime(
        { currentContainerSpec: { Id: 'target-id', Name: '/target', HostConfig: {} } },
        { watcher: 'local' },
      ),
    ).rejects.toThrow('unsupported for agent-owned watchers');
  });

  describe('infrastructure helper through a socket proxy only', () => {
    const selfHostname = 'abcdef123456';
    const selfId = `${selfHostname}${'0'.repeat(52)}`;
    const target = {
      Id: 'proxy-container-id',
      Name: '/socket-proxy',
      Config: { Hostname: 'proxy-host' },
    };
    const socketBind = { Binds: ['/var/run/docker.sock:/var/run/docker.sock:ro'] };
    const self = {
      Id: selfId,
      Name: '/drydock',
      Image: 'sha256:controller',
      Config: { Image: 'codeswhat/drydock:1.10.0' },
    };
    const notFound =
      'could not find the running Drydock container on the Docker host behind this watcher';

    function useProxyOnly(inspections: Record<string, unknown>, host?: string) {
      const dockerApi = { ...createInspectingDockerApi(inspections), createContainer: vi.fn() };
      const watcher = tcpWatcher(dockerApi, host);
      const state = mockGetState();
      mockGetState.mockReturnValue({ ...state, watcher: { 'docker.local': watcher } });
      vi.spyOn(docker, 'getWatcher').mockReturnValue(watcher as never);
      docker.selfUpdateOrchestrator.probeSelfContainerIdentity = (api) =>
        probeSelfContainerIdentity(api as never, selfHostname);
      return dockerApi;
    }

    const resolve = (spec: Record<string, unknown> = {}) =>
      docker.resolveObservedHelperRuntime(
        { currentContainerSpec: { ...target, HostConfig: socketBind, ...spec } },
        { watcher: 'local' },
      );

    test('uses the proxy connection when Drydock itself runs on that daemon (#2015)', async () => {
      const dockerApi = useProxyOnly({ [selfId]: self, [target.Id]: target });

      await expect(resolve()).resolves.toEqual({
        dockerApi,
        networkMode: `container:${selfId}`,
        helperImage: 'sha256:controller',
      });
    });

    test('refuses a daemon that Drydock does not run on', async () => {
      const dockerApi = useProxyOnly({ [target.Id]: target });

      await expect(resolve()).rejects.toThrow('unsupported for remote Docker watchers');
      expect(dockerApi.createContainer).not.toHaveBeenCalled();
    });

    test('refuses when Drydock cannot tell whether it runs on that daemon', async () => {
      const dockerApi = useProxyOnly({
        [target.Id]: target,
        renamed: { Id: 'renamed', Name: '/drydock', Config: { Hostname: selfHostname } },
      });

      await expect(resolve()).rejects.toThrow('Remove any custom hostname');
      expect(dockerApi.createContainer).not.toHaveBeenCalled();
    });

    test('refuses when the identity probe throws', async () => {
      useProxyOnly({ [target.Id]: target });
      docker.selfUpdateOrchestrator.probeSelfContainerIdentity = vi
        .fn()
        .mockRejectedValue(new Error('proxy down'));

      await expect(resolve()).rejects.toThrow('could not find the running Drydock container');
    });

    test('still checks that the target is the container on that daemon', async () => {
      useProxyOnly({ [selfId]: self, [target.Id]: { ...target, Name: '/something-else' } });

      await expect(resolve()).rejects.toThrow('does not match the local Docker daemon');
    });

    test('still needs the target to mount the Docker socket', async () => {
      useProxyOnly({ [selfId]: self, [target.Id]: target });

      await expect(resolve({ HostConfig: { Binds: [] } })).rejects.toThrow(
        'unsupported for remote Docker watchers',
      );
    });

    test('carries only the access settings of the controller to the helper', async () => {
      useProxyOnly({
        [selfId]: {
          ...self,
          Config: {
            ...self.Config,
            Env: ['DD_RUN_AS_ROOT=true', 'SECRET=hunter2', 'DD_ALLOW_INSECURE_ROOT=true'],
          },
          HostConfig: { GroupAdd: ['999'] },
        },
        [target.Id]: target,
      });

      await expect(resolve()).resolves.toMatchObject({
        controllerSpec: {
          Config: { Env: ['DD_RUN_AS_ROOT=true', 'DD_ALLOW_INSECURE_ROOT=true'] },
          HostConfig: { GroupAdd: ['999'] },
        },
      });
      await expect(resolve()).resolves.not.toHaveProperty('controllerSpec.Config.Env.2');
    });

    test('inspects the controller once', async () => {
      const dockerApi = useProxyOnly({ [selfId]: self, [target.Id]: target });

      await resolve();

      expect(dockerApi.getContainer.mock.calls.filter(([id]) => id === selfId)).toHaveLength(1);
    });

    test.each([
      'drydock',
      'ghcr.io/codeswhat/drydock',
      'registry.example.com:5000/mirror/drydock:1.10.0',
      `codeswhat/drydock:1.10.0@sha256:${'a'.repeat(64)}`,
    ])('accepts a controller running %s', async (image) => {
      useProxyOnly({ [selfId]: { ...self, Config: { Image: image } }, [target.Id]: target });

      await expect(resolve()).resolves.toMatchObject({ networkMode: `container:${selfId}` });
    });

    test.each(['lscr.io/linuxserver/socket-proxy:latest', 'codeswhat/notdrydock:1.0.0'])(
      'explains why the controller image %s is not recognized',
      async (image) => {
        const dockerApi = useProxyOnly({
          [selfId]: { ...self, Config: { Image: image } },
          [target.Id]: target,
        });

        await expect(resolve()).rejects.toThrow(
          "could not recognize its own container because the image repository isn't named drydock",
        );
        expect(dockerApi.createContainer).not.toHaveBeenCalled();
      },
    );

    test.each([
      ['a bare image ID', `sha256:${'b'.repeat(64)}`],
      ['no image reference', undefined],
      ['an invalid image reference', 'not an image reference'],
    ])('refuses when the probe finds %s', async (_description, image) => {
      const dockerApi = useProxyOnly({
        [selfId]: { ...self, Config: { Image: image } },
        [target.Id]: target,
      });

      await expect(resolve()).rejects.toThrow(notFound);
      expect(dockerApi.createContainer).not.toHaveBeenCalled();
    });

    test('refuses when the controller cannot be inspected', async () => {
      const dockerApi = useProxyOnly({ [selfId]: self, [target.Id]: target });
      dockerApi.getContainer.mockImplementation(() => ({
        inspect: vi.fn().mockRejectedValue(new Error('proxy down')),
      }));

      await expect(resolve()).rejects.toThrow(notFound);
      expect(dockerApi.createContainer).not.toHaveBeenCalled();
    });

    const namedHost = { ...target, Name: '/docker-socket-proxy' };
    const resolveNamedHost = () => resolve({ Name: '/docker-socket-proxy' });

    test.each([
      ['has no networks', undefined],
      ['has no aliases', { Networks: { proxy: {} } }],
      ['has other aliases', { Networks: { proxy: { Aliases: ['socket-proxy'] } } }],
      [
        'has the alias only on a network Drydock is not on',
        { Networks: { proxy: {}, back: { Aliases: ['docker-socket-proxy'] } } },
      ],
    ])(
      'refuses a watcher host that is only the container name when the target %s',
      async (_description, networkSettings) => {
        const dockerApi = useProxyOnly({
          [selfId]: { ...self, NetworkSettings: { Networks: { proxy: {} } } },
          [target.Id]: { ...namedHost, NetworkSettings: networkSettings },
        });

        await expect(resolveNamedHost()).rejects.toThrow(
          'Infrastructure helper update would cut Drydock off, because the watcher host "docker-socket-proxy" is only the container\'s name. Add it as a network alias on that container, on a network Drydock is also on, or connect through its Docker Compose service name',
        );
        expect(dockerApi.createContainer).not.toHaveBeenCalled();
      },
    );

    test('refuses a container name host when the networks of Drydock are unknown', async () => {
      useProxyOnly({
        [selfId]: self,
        [target.Id]: {
          ...namedHost,
          NetworkSettings: { Networks: { proxy: { Aliases: ['docker-socket-proxy'] } } },
        },
      });

      await expect(resolveNamedHost()).rejects.toThrow('would cut Drydock off');
    });

    test.each(['DOCKER-SOCKET-PROXY', 'docker-socket-proxy.'])(
      'compares the watcher host %s the way Docker DNS does',
      async (host) => {
        const useAliases = (aliases: string[]) =>
          useProxyOnly(
            {
              [selfId]: { ...self, NetworkSettings: { Networks: { proxy: {} } } },
              [target.Id]: {
                ...namedHost,
                NetworkSettings: { Networks: { proxy: { Aliases: aliases } } },
              },
            },
            host,
          );

        useAliases([]);
        await expect(resolveNamedHost()).rejects.toThrow('would cut Drydock off');

        useAliases(['Docker-Socket-Proxy']);
        await expect(resolveNamedHost()).resolves.toMatchObject({
          networkMode: `container:${selfId}`,
        });
      },
    );

    test('accepts a watcher host that is also an alias on a shared network', async () => {
      useProxyOnly({
        [selfId]: { ...self, NetworkSettings: { Networks: { proxy: {} } } },
        [target.Id]: {
          ...namedHost,
          NetworkSettings: {
            Networks: { front: {}, proxy: { Aliases: ['docker-socket-proxy'] } },
          },
        },
      });

      await expect(resolveNamedHost()).resolves.toMatchObject({
        networkMode: `container:${selfId}`,
      });
    });
  });

  test('rejects a direct local daemon without stable helper control methods', async () => {
    const incompleteDockerApi = createInspectingDockerApi({});
    const prodWatcher = createDirectWatcher(incompleteDockerApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.prod': prodWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'local-drydock-id', name: 'drydock' });

    await expect(
      docker.resolveObservedHelperRuntime(
        { currentContainerSpec: { Id: 'target-id', Name: '/target', HostConfig: {} } },
        { watcher: 'prod' },
      ),
    ).rejects.toThrow('requires stable local Docker control');
  });

  test.each([
    [
      'an uninspectable target handle',
      () => ({}),
      'stable Docker target handle is not inspectable',
    ],
    [
      'a failed target inspection',
      () => ({ inspect: vi.fn().mockRejectedValue(new Error('inspect failed')) }),
      'inspect failed',
    ],
  ])('rejects %s on the stable local daemon', async (_description, createTarget, errorMessage) => {
    const stableDockerApi = {
      ...createInspectingDockerApi({}),
      createContainer: vi.fn(),
      getContainer: vi.fn().mockReturnValue(createTarget()),
    };
    const prodWatcher = createDirectWatcher(stableDockerApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.prod': prodWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'local-drydock-id', name: 'drydock' });

    await expect(
      docker.resolveObservedHelperRuntime(
        { currentContainerSpec: { Id: 'target-id', Name: '/target', HostConfig: {} } },
        { watcher: 'prod' },
      ),
    ).rejects.toThrow(errorMessage);
  });

  test.each([
    [{ Id: 'other-id', Name: '/target' }, 'target id mismatch'],
    [{ Id: 'target-id', Name: 42 }, 'malformed target name'],
  ])('rejects mismatched local infrastructure identity: %s', async (targetInspect) => {
    const stableDockerApi = {
      ...createInspectingDockerApi({}),
      createContainer: vi.fn(),
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockResolvedValue(targetInspect),
      }),
    };
    const prodWatcher = createDirectWatcher(stableDockerApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.prod': prodWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'local-drydock-id', name: 'drydock' });

    await expect(
      docker.resolveObservedHelperRuntime(
        { currentContainerSpec: { Id: 'target-id', Name: '/target', HostConfig: {} } },
        { watcher: 'prod' },
      ),
    ).rejects.toThrow('identity does not match');
  });

  test('returns stable helper control only after proving the target on the local daemon', async () => {
    const targetInspect = { Id: 'target-id', Name: '/target' };
    const stableDockerApi = {
      ...createInspectingDockerApi({}),
      createContainer: vi.fn(),
      getContainer: vi.fn().mockReturnValue({
        inspect: vi.fn().mockResolvedValue(targetInspect),
      }),
    };
    const prodWatcher = createDirectWatcher(stableDockerApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.prod': prodWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'local-drydock-id', name: 'drydock' });

    await expect(
      docker.resolveObservedHelperRuntime(
        { currentContainerSpec: { ...targetInspect, HostConfig: {} } },
        { watcher: 'prod' },
      ),
    ).resolves.toEqual({
      dockerApi: stableDockerApi,
      networkMode: 'container:local-drydock-id',
    });
  });

  test.each([
    [
      'the image ID the controller runs',
      () => Promise.resolve({ Image: 'sha256:controller' }),
      { helperImage: 'sha256:controller' },
    ],
    ['no image ID when the controller inspect has none', () => Promise.resolve({}), {}],
    [
      'no image ID when the controller cannot be inspected',
      () => Promise.reject(new Error('proxy denied')),
      {},
    ],
  ])('hands the helper %s', async (_label, inspectController, expected) => {
    const targetInspect = { Id: 'target-id', Name: '/target' };
    const stableDockerApi = {
      ...createInspectingDockerApi({}),
      createContainer: vi.fn(),
      getContainer: vi.fn((id: string) => ({
        inspect: id === 'local-drydock-id' ? inspectController : async () => targetInspect,
      })),
    };
    const prodWatcher = createDirectWatcher(stableDockerApi);
    const state = mockGetState();
    mockGetState.mockReturnValue({ ...state, watcher: { 'docker.prod': prodWatcher } });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(prodWatcher as never);
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockResolvedValue({ id: 'local-drydock-id', name: 'drydock' });

    await expect(
      docker.resolveObservedHelperRuntime(
        { currentContainerSpec: { ...targetInspect, HostConfig: {} } },
        { watcher: 'prod' },
      ),
    ).resolves.toEqual({
      dockerApi: stableDockerApi,
      networkMode: 'container:local-drydock-id',
      ...expected,
    });
  });

  test('wires the orchestrator stable-runtime callback to the Docker trigger', async () => {
    const runtime = {
      dockerApi: { createContainer: vi.fn() },
      networkMode: 'container:local-drydock-id',
    };
    const resolver = vi.spyOn(docker, 'resolveObservedHelperRuntime').mockResolvedValue(runtime);
    const context = { currentContainerSpec: { Id: 'target-id', Name: '/target' } };
    const container = { watcher: 'prod' };

    await expect(
      docker.selfUpdateOrchestrator.resolveObservedHelperRuntime(context as never, container),
    ).resolves.toBe(runtime);
    expect(resolver).toHaveBeenCalledWith(context, container);
  });
});
