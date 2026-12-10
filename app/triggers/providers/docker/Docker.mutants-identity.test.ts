import {
  createMockLog,
  createTriggerContainer,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';

// The helper registers the store mocks, so these must load after it.
const storeContainer = await import('../../../store/container.js');
const updateOperationStore = await import('../../../store/update-operation.js');

registerCommonDockerBeforeEach();
const { mockGetState, mockMarkOperationTerminal } = getDockerTestMocks();

const logs = () => createMockLog('info', 'warn', 'debug');
const asAny = docker as unknown as Record<string, (...args: unknown[]) => unknown>;

function useWatchers(watchers: Record<string, unknown>) {
  mockGetState.mockReturnValue({ watcher: watchers, registry: {} });
}

const localApi = (id = 'local') => ({ id, createContainer: vi.fn(), getContainer: vi.fn() });
const direct = (dockerApi: unknown = localApi(), socket = '/var/run/docker.sock') => ({
  dockerApi,
  configuration: { socket },
});
const tcp = (dockerApi: unknown = { id: 'tcp' }) => ({
  dockerApi,
  configuration: { host: 'proxy', port: 2375 },
});

function setIdentity(identity: unknown) {
  docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi.fn().mockResolvedValue(identity);
}

describe('classifySelfUpdate', () => {
  const drydock = (extra = {}) =>
    createTriggerContainer({
      name: 'drydock',
      image: { name: 'codeswhat/drydock', registry: { name: 'hub' }, tag: { value: '1' } },
      ...extra,
    });

  let peer: ReturnType<typeof vi.fn>;
  let authoritative: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    peer = vi.fn();
    authoritative = vi.fn();
    vi.spyOn(docker.selfUpdateOrchestrator, 'classifySelfUpdate').mockImplementation(
      async (...args: unknown[]) => {
        (args[2] === 'peer' ? peer : authoritative)(...args);
        return args[2] as never;
      },
    );
  });

  test.each([
    ['a container with no image', {}],
    ['an image with no name', { image: {} }],
    ['another image', { image: { name: 'nginx' } }],
    ['a name that only contains drydock', { image: { name: 'drydockish' } }],
  ])('%s is a peer', async (_name, container) => {
    await expect(docker.classifySelfUpdate(container)).resolves.toBe('peer');
    expect(peer).toHaveBeenCalledWith(container, undefined, 'peer');
  });

  test('a bare drydock image name is checked against the local runtime', async () => {
    useWatchers({ 'docker.test': direct() });
    setIdentity({ id: 'self-id', name: 'drydock' });
    const fromIdentity = vi
      .spyOn(docker.selfUpdateOrchestrator, 'classifySelfUpdateFromIdentity')
      .mockReturnValue('current');
    const container = drydock({ image: { name: 'drydock' } });
    await expect(docker.classifySelfUpdate(container)).resolves.toBe('current');
    expect(fromIdentity).toHaveBeenCalledWith(container, { id: 'self-id', name: 'drydock' });
  });

  test('an unknown watcher is classified authoritatively', async () => {
    useWatchers({});
    const container = drydock();
    await expect(docker.classifySelfUpdate(container)).resolves.toBe('authoritative');
    expect(authoritative).toHaveBeenCalledWith(container, undefined, 'authoritative');
  });

  test('a TCP watcher is classified over its own api', async () => {
    const api = { id: 'tcp-api' };
    useWatchers({ 'docker.test': tcp(api) });
    const over = vi
      .spyOn(docker.selfUpdateOrchestrator, 'classifySelfUpdateOverWatcherApi')
      .mockResolvedValue('peer');
    const container = drydock();
    await docker.classifySelfUpdate(container);
    expect(over).toHaveBeenCalledWith(container, api);
  });

  test.each([
    ['an agent-owned watcher', { agent: 'edge', dockerApi: {}, configuration: { host: 'h' } }],
    ['a watcher with no docker api and no host', {}],
    ['a watcher with no docker api', { configuration: {} }],
  ])('%s is a peer', async (_name, watcher) => {
    useWatchers({ 'docker.test': watcher });
    const over = vi.spyOn(docker.selfUpdateOrchestrator, 'classifySelfUpdateOverWatcherApi');
    const container = drydock();
    await docker.classifySelfUpdate(container);
    expect(over).not.toHaveBeenCalled();
    expect(peer).toHaveBeenCalledWith(container, undefined, 'peer');
  });

  test('a function is not a watcher even when it carries watcher fields', async () => {
    const fn = Object.assign(() => undefined, { configuration: { host: 'proxy' } });
    useWatchers({ 'docker.test': fn });
    const over = vi.spyOn(docker.selfUpdateOrchestrator, 'classifySelfUpdateOverWatcherApi');
    const container = drydock();
    await docker.classifySelfUpdate(container);
    expect(over).not.toHaveBeenCalled();
    expect(peer).toHaveBeenCalledWith(container, undefined, 'peer');
  });

  test('a missing container is a peer', async () => {
    await expect(docker.classifySelfUpdate(undefined)).resolves.toBe('peer');
    expect(peer).toHaveBeenCalledWith(undefined, undefined, 'peer');
  });

  test('an agent container is never matched to a local watcher id', async () => {
    useWatchers({ 'edge.docker.test': tcp(), 'docker.test': tcp() });
    const over = vi.spyOn(docker.selfUpdateOrchestrator, 'classifySelfUpdateOverWatcherApi');
    vi.spyOn(docker, 'getWatcher').mockReturnValue(tcp() as never);
    const container = drydock({ agent: 'edge' });
    await docker.classifySelfUpdate(container);
    expect(over).not.toHaveBeenCalled();
    expect(peer).toHaveBeenCalledWith(container, undefined, 'peer');
  });

  test('an unresolved local runtime is indeterminate and a different source is a peer', async () => {
    useWatchers({ 'docker.test': direct() });
    setIdentity(undefined);
    const indeterminate = vi
      .spyOn(docker.selfUpdateOrchestrator, 'classifySelfUpdateAsIndeterminate')
      .mockReturnValue('indeterminate');
    const container = drydock();
    await expect(docker.classifySelfUpdate(container)).resolves.toBe('indeterminate');
    expect(indeterminate).toHaveBeenCalledWith(container);

    const other = direct(localApi('other'), '/other.sock');
    useWatchers({ 'docker.test': other, 'docker.one': direct() });
    vi.spyOn(docker, 'resolveAuthoritativeLocalDockerRuntime').mockResolvedValue({
      dockerApi: {},
      identity: { id: 'x', name: 'y' },
      sourceKey: 'agent:|socket:/somewhere/else.sock',
    });
    await expect(docker.classifySelfUpdate(container)).resolves.toBe('peer');
  });
});

describe('local runtime resolution', () => {
  test('a watcher counts only when it is a direct local docker watcher', async () => {
    const api = localApi('the-one');
    setIdentity({ id: 'self', name: 'drydock' });
    useWatchers({
      'docker.main': direct(api),
      'docker.alias': direct(api),
      'docker.remote': tcp(),
      'docker.agent': { agent: 'edge', dockerApi: {}, configuration: {} },
      'docker.no-api': { configuration: {} },
      'edge.docker.main': direct(localApi('mis-keyed')),
      other: direct(localApi('not-docker')),
      'docker.null': null,
      'docker.text': 'text',
      'docker.fn': Object.assign(() => undefined, { dockerApi: {} }),
    });
    const runtime = await docker.resolveAuthoritativeLocalDockerRuntime();
    expect(runtime).toMatchObject({ dockerApi: api, identity: { id: 'self', name: 'drydock' } });
    expect(runtime?.sourceKey).toBe('agent:|socket:/var/run/docker.sock');
  });

  test('two distinct local sources, or none, give no authoritative runtime', async () => {
    setIdentity({ id: 'self', name: 'drydock' });
    useWatchers({
      'docker.a': direct(localApi('a'), '/a.sock'),
      'docker.b': direct(localApi('b'), '/b.sock'),
    });
    await expect(docker.resolveAuthoritativeLocalDockerRuntime()).resolves.toBeNull();
    useWatchers({});
    await expect(docker.resolveAuthoritativeLocalDockerRuntime()).resolves.toBeNull();
  });

  test('an identity that cannot be resolved, or is partial, gives none', async () => {
    useWatchers({ 'docker.a': direct() });
    docker.selfUpdateOrchestrator.resolveSelfContainerIdentity = vi
      .fn()
      .mockRejectedValue(new Error('daemon down'));
    await expect(docker.resolveAuthoritativeLocalDockerRuntime()).resolves.toBeNull();
    setIdentity(null);
    await expect(docker.resolveAuthoritativeLocalDockerRuntime()).resolves.toBeNull();
    setIdentity({ id: '', name: 'drydock' });
    await expect(docker.resolveAuthoritativeLocalDockerRuntime()).resolves.toBeNull();
    setIdentity({ id: 'self', name: '' });
    await expect(docker.resolveAuthoritativeLocalDockerRuntime()).resolves.toBeNull();
  });

  test('the observer joins the network of the local drydock container', async () => {
    useWatchers({ 'docker.a': direct(), 'docker.remote': tcp() });
    setIdentity({ id: 'self-id', name: 'drydock' });
    await expect(docker.resolveObserverNetworkMode()).resolves.toBe('container:self-id');
    setIdentity(null);
    await expect(docker.resolveObserverNetworkMode()).rejects.toThrow(
      'could not resolve the local Drydock container',
    );
  });

  test('the observer needs a direct local watcher, not just any watcher', async () => {
    useWatchers({ 'docker.remote': tcp(), 'edge.docker.x': direct() });
    await expect(docker.resolveObserverNetworkMode()).rejects.toThrow(
      'requires an authoritative local Docker watcher',
    );
  });
});

describe('controller helper container', () => {
  const row = (id: string, name: string, extra = {}) => ({ id, image: { name }, ...extra });

  const find = async (rows: unknown[], selfId?: string | Error) => {
    vi.mocked(storeContainer.getContainers).mockReturnValue(rows as never);
    vi.spyOn(docker, 'resolveAuthoritativeLocalDockerRuntime').mockImplementation(async () => {
      if (selfId instanceof Error) {
        throw selfId;
      }
      return selfId === undefined ? null : ({ identity: { id: selfId, name: 'drydock' } } as never);
    });
    return docker.findControllerHelperContainer();
  };

  test('with no known self id a single local drydock row is accepted', async () => {
    const only = row('a', 'codeswhat/drydock');
    await expect(find([row('x', 'nginx'), only])).resolves.toBe(only);
    await expect(
      find([row('x', 'nginx'), { id: 'noimage' }, { id: 'noname', image: {} }, only]),
    ).resolves.toBe(only);
    await expect(find([only, row('b', 'drydock')])).resolves.toBeUndefined();
    await expect(find([row('x', 'nginx')])).resolves.toBeUndefined();
    await expect(find([only], new Error('daemon down'))).resolves.toBe(only);
    await expect(find([only, row('b', 'drydock')], '   ')).resolves.toBeUndefined();
  });

  test('agent rows are never the helper source', async () => {
    await expect(find([row('a', 'drydock', { agent: 'edge' })])).resolves.toBeUndefined();
  });

  test('the row is matched by container id, ignoring padding in the resolved id', async () => {
    const mine = row('0123456789abcdef', 'drydock');
    const other = row('fedcba9876543210', 'drydock');
    await expect(find([other, mine], '  0123456789abcdef  ')).resolves.toBe(mine);
    await expect(find([other], '0123456789abcdef')).resolves.toBeUndefined();
  });

  test('ids match when equal, or when one is a prefix of the other and both look like ids', async () => {
    const full = `0123456789ab${'cd'.repeat(26)}`;
    const short = full.slice(0, 12);
    const rows = [row(full, 'drydock'), row('ffffffffffff', 'drydock')];
    await expect(find(rows, short)).resolves.toBe(rows[0]);
    await expect(
      find([row(short, 'drydock'), row('ffffffffffff', 'drydock')], full),
    ).resolves.toEqual(row(short, 'drydock'));
    // Short names equal to each other match even though they are not ids.
    const named = row('self', 'drydock');
    await expect(find([named, row('other', 'drydock')], 'self')).resolves.toBe(named);
    // Not a prefix in either direction.
    await expect(
      find([row('abcdef123456', 'drydock'), row('ffffffffffff', 'drydock')], 'abcdef654321'),
    ).resolves.toBeUndefined();
  });

  test('an id with something other than hex around it is not a prefix match', async () => {
    const a = row('zzabcdef123456', 'drydock');
    const b = row('ffffffffffff', 'drydock');
    await expect(find([a, b], 'zzabcdef12345678')).resolves.toBeUndefined();
    await expect(
      find([row('abcdef123456zz', 'drydock'), b], 'abcdef123456zzyy'),
    ).resolves.toBeUndefined();
    await expect(
      find([row('abcdef123456', 'drydock'), b], 'abcdef123456zz'),
    ).resolves.toBeUndefined();
    await expect(
      find([row('abcdef123456zz', 'drydock'), b], 'abcdef123456'),
    ).resolves.toBeUndefined();
    await expect(
      find([row('ABCDEF123456', 'drydock'), b], 'ABCDEF1234567890'),
    ).resolves.toMatchObject({
      id: 'ABCDEF123456',
    });
    await expect(
      find([row(undefined as never, 'drydock'), b], 'abcdef123456'),
    ).resolves.toBeUndefined();
    await expect(
      find([row('abcdef123456zzabcdef123456', 'drydock'), b], 'abcdef123456'),
    ).resolves.toBeUndefined();
    await expect(
      find([row('abcdef123456', 'drydock'), b], 'abcdef123456zzabcdef123456'),
    ).resolves.toBeUndefined();
  });
});

describe('observed helper runtime', () => {
  const targetId = 'target-id';
  const targetName = '/target';
  const context = (extra = {}) => ({
    currentContainerSpec: { Id: targetId, Name: targetName, HostConfig: { Binds: [] }, ...extra },
  });

  function stable(inspected: unknown = { Id: targetId, Name: targetName }, extra = {}) {
    return {
      createContainer: vi.fn(),
      getContainer: vi.fn().mockReturnValue({ inspect: vi.fn().mockResolvedValue(inspected) }),
      ...extra,
    };
  }

  function wire(api: unknown, watcher: unknown = direct(api)) {
    useWatchers({ 'docker.local': direct(api) });
    vi.spyOn(docker, 'getWatcher').mockReturnValue(watcher as never);
    setIdentity({ id: 'self-id', name: 'drydock' });
  }

  const run = (ctx: unknown = context(), container: unknown = { watcher: 'local' }) =>
    docker.resolveObservedHelperRuntime(ctx, container);

  test('a proven local target resolves to the stable api and observer network', async () => {
    const api = stable();
    wire(api);
    await expect(run()).resolves.toEqual({ dockerApi: api, networkMode: 'container:self-id' });
    expect(api.getContainer).toHaveBeenCalledWith(targetId);
  });

  test('a watcher with no configuration is a local watcher', async () => {
    const api = stable();
    wire(api, { dockerApi: api });
    await expect(run()).resolves.toMatchObject({ dockerApi: api });
  });

  test('a missing container is a watcher failure, and agent ownership is refused', async () => {
    wire(stable());
    vi.mocked(docker.getWatcher).mockRestore();
    await expect(run(context(), null)).rejects.toThrow(
      'Infrastructure helper watcher is unavailable',
    );
    await expect(run(context(), { agent: 'edge' })).rejects.toThrow('agent-owned watchers');
    vi.restoreAllMocks();
    vi.spyOn(docker, 'getWatcher').mockReturnValue({ agent: 'edge' } as never);
    await expect(run()).rejects.toThrow('agent-owned watchers');
  });

  test('a remote watcher is refused unless the target mounts the docker socket', async () => {
    const api = stable();
    wire(api, { dockerApi: api, configuration: { host: 'remote' } });
    await expect(run()).rejects.toThrow('unsupported for remote Docker watchers');
    await expect(
      run(context({ HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] } })),
    ).resolves.toMatchObject({ dockerApi: api });
  });

  test('without one stable local runtime the helper cannot run', async () => {
    wire(stable());
    setIdentity(null);
    await expect(run()).rejects.toThrow('requires one direct local Docker watcher');
  });

  test('the stable api must be able to create and fetch containers', async () => {
    wire(stable(undefined, { createContainer: undefined }));
    await expect(run()).rejects.toThrow('requires stable local Docker control');
    wire(stable(undefined, { getContainer: undefined }));
    await expect(run()).rejects.toThrow('requires stable local Docker control');
  });

  test('the target must be reachable and inspectable on the local daemon', async () => {
    const api = stable();
    api.getContainer.mockReturnValue(undefined);
    wire(api);
    await expect(run()).rejects.toThrow(
      'Infrastructure target is not proven on the local Docker daemon: stable Docker target handle is not inspectable',
    );
    api.getContainer.mockReturnValue({});
    await expect(run()).rejects.toThrow('not inspectable');
    api.getContainer.mockReturnValue({ inspect: vi.fn().mockRejectedValue(new Error('gone')) });
    await expect(run()).rejects.toThrow('not proven on the local Docker daemon: gone');
  });

  test('the inspected id and name must match the target', async () => {
    wire(stable({ Id: 'other', Name: targetName }));
    await expect(run()).rejects.toThrow('identity does not match');
    wire(stable({ Id: targetId, Name: '/other' }));
    await expect(run()).rejects.toThrow('identity does not match');
    wire(stable({}));
    await expect(run({})).rejects.toThrow('identity does not match');
  });

  test('names are compared without their leading slash, and only that', async () => {
    wire(stable({ Id: targetId, Name: '/team/app' }));
    await expect(run(context({ Name: '/team/app' }))).resolves.toBeDefined();
    wire(stable({ Id: targetId, Name: '//app' }));
    await expect(run(context({ Name: '/app' }))).resolves.toBeDefined();
    wire(stable({ Id: targetId, Name: '/app' }));
    await expect(run(context({ Name: '//app' }))).resolves.toBeDefined();
    wire(stable({ Id: targetId, Name: '/ab' }));
    await expect(run(context({ Name: '/a/b' }))).rejects.toThrow('identity does not match');
    wire(stable({ Id: targetId, Name: '/a/b' }));
    await expect(run(context({ Name: '/ab' }))).rejects.toThrow('identity does not match');
  });

  test('a target spec with no name is rejected as a mismatch, not a crash', async () => {
    wire(stable({ Id: targetId }));
    await expect(run({ currentContainerSpec: { Id: targetId } })).rejects.toThrow(
      'identity does not match',
    );
  });

  test('only a leading slash is stripped from either name', async () => {
    wire(stable({ Id: targetId, Name: 'a/b' }));
    await expect(run(context({ Name: 'a/b' }))).resolves.toBeDefined();
    wire(stable({ Id: targetId, Name: 'a/b' }));
    await expect(run(context({ Name: '/a/b' }))).resolves.toBeDefined();
    wire(stable({ Id: targetId, Name: '/a/b' }));
    await expect(run(context({ Name: 'a/b' }))).resolves.toBeDefined();
  });

  test('a target with no name cannot be mistaken for a nameless inspect', async () => {
    wire(stable({ Id: targetId, Name: 7 }));
    await expect(run(context({ Name: '/' }))).resolves.toBeDefined();
  });
});

describe('self-update operation bookkeeping', () => {
  test('a skipped self-update expires its operation with the reason', async () => {
    await docker.markSelfUpdateOperationSkipped('op-9', 'skipped because');
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-9', {
      status: 'expired',
      lastError: 'skipped because',
    });
    expect(updateOperationStore.markOperationTerminal).toBeDefined();
  });

  test('the finalize url is built from a valid server port', async () => {
    const configuration = await import('../../../configuration/index.js');
    const server = vi.spyOn(configuration, 'getServerConfiguration');
    server.mockReturnValue({ port: 8123 } as never);
    expect(docker.getSelfUpdateFinalizeUrl()).toBe(
      'http://127.0.0.1:8123/api/v1/internal/self-update/finalize',
    );
    for (const invalid of [
      undefined,
      null,
      {},
      { port: '80' },
      { port: 1.5 },
      { port: 0 },
      { port: -1 },
    ]) {
      server.mockReturnValue(invalid as never);
      expect(() => docker.getSelfUpdateFinalizeUrl()).toThrow(
        `Self-update finalize URL requires a valid server port; got ${String((invalid as { port?: unknown } | null | undefined)?.port)}`,
      );
    }
    server.mockRestore();
  });
});

describe('post-pull binding policy', () => {
  const policyFor = (gate: unknown) => {
    docker.securityGate = gate as never;
    return docker.getRollbackIdentityBindingPolicy(createTriggerContainer());
  };
  const gateWith = (configuration: unknown, extra = {}) => ({
    securityConfig: { getSecurityConfiguration: () => configuration },
    ...extra,
  });

  afterEach(() => {
    docker.securityGate = undefined;
  });

  test('is disabled when there is no configuration to read', async () => {
    await expect(policyFor({})).resolves.toBe('disabled');
    await expect(policyFor({ securityConfig: {} })).resolves.toBe('disabled');
    await expect(policyFor(gateWith(undefined))).resolves.toBe('disabled');
    await expect(policyFor(gateWith({ enabled: false }))).resolves.toBe('disabled');
  });

  test('follows the gate, signature verification, gate mode and availability policy', async () => {
    await expect(
      policyFor(gateWith({ enabled: true }, { shouldRunSecurityGate: () => false })),
    ).resolves.toBe('disabled');
    await expect(policyFor(gateWith({ enabled: true, signature: { verify: true } }))).resolves.toBe(
      'required',
    );
    await expect(
      policyFor(
        gateWith({ enabled: true, signature: { verify: true }, availabilityPolicy: 'warn' }),
      ),
    ).resolves.toBe('required');
    await expect(
      policyFor(
        gateWith({ enabled: true, signature: { verify: false }, availabilityPolicy: 'warn' }),
      ),
    ).resolves.toBe('optional');
    await expect(
      policyFor(gateWith({ enabled: true }, { getEffectiveGateMode: async () => 'off' })),
    ).resolves.toBe('disabled');
    await expect(
      policyFor(gateWith({ enabled: true }, { getEffectiveGateMode: async () => 'block' })),
    ).resolves.toBe('required');
    await expect(policyFor(gateWith({ enabled: true, availabilityPolicy: 'warn' }))).resolves.toBe(
      'optional',
    );
    await expect(policyFor(gateWith({ enabled: true, availabilityPolicy: 'block' }))).resolves.toBe(
      'required',
    );
  });
});

describe('pulled image identity', () => {
  const HEX = 'a'.repeat(64);
  const DIGEST = `sha256:${HEX}`;
  const OTHER = `sha256:${'b'.repeat(64)}`;

  const apiFor = (inspected: unknown) => ({
    getImage: vi.fn().mockReturnValue({ inspect: vi.fn().mockResolvedValue(inspected) }),
  });

  const capture = (
    api,
    reference,
    container = createTriggerContainer(),
    options?,
    policy = 'optional',
  ) =>
    asAny.capturePulledImageIdentity(
      api,
      reference,
      container,
      logs(),
      options,
      policy,
    ) as Promise<{
      imageIdentity?: string;
      unboundWarn?: boolean;
      reason?: string;
      localImageId?: string;
    }>;

  const NO_ID = 'Docker image inspection returned no local ID and matching manifest digest';

  test('reports no local id and matching digest for an empty or id-less inspection', async () => {
    await expect(capture(apiFor(undefined), 'nginx:1')).resolves.toMatchObject({
      unboundWarn: true,
      reason: NO_ID,
    });
    await expect(
      capture(apiFor({ RepoDigests: [`nginx@${DIGEST}`] }), 'nginx:1'),
    ).resolves.toMatchObject({ unboundWarn: true, reason: NO_ID, localImageId: undefined });
    await expect(capture(apiFor({ Id: '  sha256:id  ' }), 'nginx:1')).resolves.toMatchObject({
      reason: NO_ID,
      localImageId: 'sha256:id',
    });
  });

  test('trims the local id it reports', async () => {
    const logContainer = logs();
    const outcome = await (asAny.capturePulledImageIdentity(
      apiFor({ Id: ' sha256:id ', RepoDigests: [`nginx@${DIGEST}`] }),
      'nginx:1',
      createTriggerContainer(),
      logContainer,
      undefined,
      'optional',
    ) as Promise<{ imageIdentity: string }>);
    expect(outcome.imageIdentity).toBe(`nginx:1@${DIGEST}`);
    expect(logContainer.info).toHaveBeenCalledWith(
      `Pinned pulled image nginx:1 (local sha256:id) to nginx:1@${DIGEST}`,
    );
  });

  test('only well-formed sha256 repo digests are candidates', async () => {
    for (const bad of [
      `nginx@${DIGEST}!`,
      `nginx@x${DIGEST}`,
      `nginx@${DIGEST}-x`,
      `nginx@sha256:`,
      `@${DIGEST}`,
      'nginx',
    ]) {
      await expect(
        capture(apiFor({ Id: 'sha256:id', RepoDigests: [bad] }), 'nginx:1'),
      ).resolves.toMatchObject({ unboundWarn: true, reason: NO_ID });
    }
  });

  test('a digest-pinned reference binds to its repo digest even without a tag', async () => {
    await expect(
      capture(apiFor({ Id: 'sha256:id', RepoDigests: [`nginx@${DIGEST}`] }), `nginx@${DIGEST}`),
    ).resolves.toEqual({ imageIdentity: `nginx@${DIGEST}`, unboundWarn: false });
  });

  test('an untagged, undigested reference is not bound just because a repo digest exists', async () => {
    await expect(
      capture(apiFor({ Id: 'sha256:id', RepoDigests: [`nginx@${DIGEST}`] }), 'nginx'),
    ).resolves.toMatchObject({ unboundWarn: true, reason: NO_ID });
    await expect(
      capture(apiFor({ Id: 'sha256:id', RepoDigests: [] }), `nginx@${DIGEST}`),
    ).resolves.toMatchObject({ unboundWarn: true, reason: NO_ID });
    await expect(
      capture(apiFor({ Id: '', RepoDigests: [`nginx@${DIGEST}`] }), `nginx@${DIGEST}`),
    ).resolves.toMatchObject({ unboundWarn: true, reason: NO_ID });
  });

  test('an inspection failure is reported with its own message', async () => {
    const api = {
      getImage: vi
        .fn()
        .mockReturnValue({ inspect: vi.fn().mockRejectedValue(new Error('daemon down')) }),
    };
    await expect(capture(api, 'nginx:1')).resolves.toEqual({
      unboundWarn: true,
      reason: 'daemon down',
    });
    await expect(capture({}, 'nginx:1')).resolves.toEqual({
      unboundWarn: true,
      reason: 'Docker image inspection is unavailable',
    });
  });

  test('guards that apply to updates are skipped when the caller named the image', async () => {
    const container = createTriggerContainer({
      maturityAdmission: { digest: DIGEST },
      approvedDigest: { digest: DIGEST },
    });
    const api = () => apiFor({ Id: 'sha256:id', RepoDigests: [`nginx@${OTHER}`] });
    await expect(capture(api(), 'nginx:1', container, undefined)).rejects.toThrow();
    await expect(capture(api(), 'nginx:1', container, {})).resolves.toMatchObject({
      imageIdentity: `nginx:1@${OTHER}`,
    });
    const approvedOnly = createTriggerContainer({ approvedDigest: { digest: DIGEST } });
    await expect(capture(api(), 'nginx:1', approvedOnly, undefined)).rejects.toThrow(/approved/i);
    await expect(capture(api(), 'nginx:1', approvedOnly, {})).resolves.toMatchObject({
      imageIdentity: `nginx:1@${OTHER}`,
    });
  });

  test('an unknown container still binds from the pulled image', async () => {
    await expect(
      capture(apiFor({ Id: 'sha256:id', RepoDigests: [`nginx@${DIGEST}`] }), 'nginx:1', null),
    ).resolves.toMatchObject({ imageIdentity: `nginx:1@${DIGEST}` });
  });
});

describe('repo digest selection', () => {
  const D1 = `sha256:${'1'.repeat(64)}`;
  const D2 = `sha256:${'2'.repeat(64)}`;
  const D3 = `sha256:${'3'.repeat(64)}`;
  const parsed = { domain: 'registry.example', path: 'acme/web', tag: '1.0' };
  const pulled = (reference = 'registry.example/acme/web:1.0') => ({
    reference,
    parsedImage: parsed,
    tag: '1.0',
  });
  const candidates = [`registry.example/acme/web@${D1}`, `registry.example/acme/web@${D2}`];
  const select = (
    list: string[],
    container: unknown,
    log,
    ref = pulled(),
    tieBreak = { preferredDigest: undefined, callerPinned: false } as Record<string, unknown>,
  ) =>
    asAny.selectPulledRepoDigest(list, container, log, ref, tieBreak) as Promise<
      string | undefined
    >;

  test('one candidate is the answer, even for a caller that pinned the image', async () => {
    await expect(
      select([candidates[0]], createTriggerContainer(), logs(), pulled(), {
        callerPinned: true,
      }),
    ).resolves.toBe(candidates[0]);
    await expect(select([], createTriggerContainer(), logs())).resolves.toBeUndefined();
  });

  test('a digest-pinned reference outranks everything else', async () => {
    await expect(
      select(
        candidates,
        createTriggerContainer(),
        logs(),
        pulled(`registry.example/acme/web@${D2}`),
        {
          preferredDigest: D1,
        },
      ),
    ).resolves.toBe(candidates[1]);
  });

  test('the preferred digest breaks a tie', async () => {
    await expect(
      select(candidates, createTriggerContainer(), logs(), pulled(), { preferredDigest: D2 }),
    ).resolves.toBe(candidates[1]);
  });

  test('the registry manifest lookup breaks a tie, resolved with anonymous fallback', async () => {
    const getImageManifestDigest = vi.fn().mockResolvedValue({ digest: D2 });
    const resolve = vi
      .spyOn(docker, 'resolveRegistryManager')
      .mockReturnValue({ getImageManifestDigest } as never);
    const container = createTriggerContainer();
    await expect(select(candidates, container, logs())).resolves.toBe(candidates[1]);
    expect(resolve).toHaveBeenCalledWith(container, expect.anything(), {
      allowAnonymousFallback: true,
    });
    expect(getImageManifestDigest).toHaveBeenCalledTimes(1);
  });

  test('a lookup that fails or names no candidate falls through to the pick', async () => {
    const logContainer = logs();
    vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({
      getImageManifestDigest: vi.fn().mockResolvedValue({ digest: D3 }),
    } as never);
    await expect(select(candidates, createTriggerContainer(), logContainer)).resolves.toBe(
      candidates[0],
    );
    expect(logContainer.warn).toHaveBeenCalledWith(
      `Multiple manifest digests match the pulled image repository for container-name: [${candidates.join(', ')}]; picked ${candidates[0]}`,
    );
    vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({} as never);
    await expect(select(candidates, createTriggerContainer(), logs())).resolves.toBe(candidates[0]);
    vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({
      getImageManifestDigest: vi.fn().mockResolvedValue({ digest: 7 }),
    } as never);
    await expect(select(candidates, createTriggerContainer(), logs())).resolves.toBe(candidates[0]);
    vi.spyOn(docker, 'resolveRegistryManager').mockImplementation(() => {
      throw new Error('no registry');
    });
    await expect(select(candidates, createTriggerContainer(), logs())).resolves.toBe(candidates[0]);
  });

  test('a caller that pinned the image gets nothing rather than a guess', async () => {
    const logContainer = logs();
    vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({} as never);
    await expect(
      select(candidates, createTriggerContainer(), logContainer, pulled(), { callerPinned: true }),
    ).resolves.toBeUndefined();
    expect(logContainer.warn).toHaveBeenCalledWith(
      expect.stringContaining('leaving the image unbound'),
    );
  });

  test('the ambiguity message copes with a missing container', async () => {
    const logContainer = logs();
    await expect(select(candidates, undefined, logContainer)).resolves.toBe(candidates[0]);
    expect(logContainer.warn).toHaveBeenCalledWith(
      expect.stringContaining('repository for undefined'),
    );
  });

  test('the manifest lookup describes the pulled tag under the container registry', () => {
    const container = createTriggerContainer({
      image: {
        name: 'old/name',
        registry: { name: 'hub', url: 'https://registry.example/v2' },
        tag: { value: '0.9', semver: true },
      },
    });
    const build = (c, p) => asAny.buildPulledManifestLookupImage(c, p) as Record<string, unknown>;
    expect(build(container, pulled())).toMatchObject({
      name: 'acme/web',
      tag: { value: '1.0', semver: true },
    });
    expect(
      build(container, { reference: 'x', parsedImage: { path: 'acme/web' }, tag: '1.0' }),
    ).toMatchObject({ name: 'old/name' });
    expect(
      build(container, {
        reference: 'x',
        parsedImage: { domain: 'elsewhere.example', path: 'acme/web' },
        tag: '1.0',
      }),
    ).toMatchObject({ name: 'old/name' });
    expect(
      build(container, {
        reference: 'x',
        parsedImage: { domain: 'prefix.registry.example', path: 'registry.example/acme/web' },
        tag: '1.0',
      }),
    ).toMatchObject({ name: 'old/name' });
    expect(
      build(container, { reference: 'x', parsedImage: parsed, tag: undefined }),
    ).toBeUndefined();
    const noRegistryUrl = createTriggerContainer({
      image: { name: 'old/name', registry: { name: 'hub', url: '' }, tag: { value: '0.9' } },
    });
    expect(
      build(noRegistryUrl, { reference: 'x', parsedImage: { path: 'acme/web' }, tag: '1.0' }),
    ).toMatchObject({ name: 'old/name' });
  });

  test('repository candidates cover the Docker Hub spellings of an image', () => {
    const candidatesFor = (parsedImage) =>
      asAny.getPulledImageRepositoryCandidates(parsedImage) as string[];
    const hub = (path: string, library: string) => [
      path,
      library,
      `docker.io/${path}`,
      `docker.io/${library}`,
      `registry-1.docker.io/${path}`,
      `registry-1.docker.io/${library}`,
    ];
    expect(candidatesFor({ path: 'library/nginx' })).toEqual(hub('library/nginx', 'nginx'));
    expect(candidatesFor({ domain: 'docker.io', path: 'acme/web' })).toEqual(
      hub('acme/web', 'acme/web'),
    );
    expect(candidatesFor({ domain: 'index.docker.io', path: 'Library/NGINX' })).toEqual(
      hub('library/nginx', 'nginx'),
    );
    expect(candidatesFor({ domain: 'registry-1.docker.io', path: 'acme/web' })).toEqual(
      hub('acme/web', 'acme/web'),
    );
    expect(candidatesFor({ domain: '  ', path: 'acme/web' })).toEqual(hub('acme/web', 'acme/web'));
    expect(candidatesFor({ domain: 'GHCR.io', path: 'Acme/Web' })).toEqual(['ghcr.io/acme/web']);
    expect(candidatesFor({ domain: 'ghcr.io', path: '  ' })).toEqual([]);
    expect(candidatesFor({ domain: 'ghcr.io' })).toEqual([]);
  });
});
