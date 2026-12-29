import * as store from '../../../store/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import DockerBase from '../docker/Docker.js';
import Portainer from './Portainer.js';

vi.mock('../../../registry/index.js', () => ({
  getState: vi.fn(() => ({
    registry: {
      hub: {
        getImageFullName: (image, tag) => `${image.name}:${tag}`,
      },
    },
  })),
}));

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
vi.mock('../../../configuration/index.js', async () => {
  const actual = await vi.importActual<typeof import('../../../configuration/index.js')>(
    '../../../configuration/index.js',
  );
  return {
    ...actual,
    getSecurityConfiguration: () => mockGetSecurityConfiguration(),
  };
});

const PROJECT = 'com.docker.compose.project';
const SERVICE = 'com.docker.compose.service';
const WORKING_DIR = 'com.docker.compose.project.working_dir';
const ORIGINAL = 'pihole/pihole:2026.05.0';
const TARGET = 'pihole/pihole:2026.07.2';
const PINNED = `${TARGET}@sha256:${'a'.repeat(64)}`;
const TAG_ONLY = 'Portainer provider only supports tag updates';

afterEach(() => {
  vi.restoreAllMocks();
});

function makeTrigger(options: { skipEndpointVerification?: boolean } = {}) {
  mockGetSecurityConfiguration.mockReset();
  const trigger = new Portainer();
  trigger.postStartLivenessGraceMs = 0;
  trigger.configuration = {
    url: 'http://portainer.lan',
    apikey: 'secret',
    allowHttp: true,
    updateMode: 'auto',
    versionVarLabel: 'dd.portainer.version-var',
    updateModeLabel: 'dd.portainer.update-mode',
    pruneStack: false,
    redeployTimeout: 300000,
    dryrun: false,
    prune: false,
    autoremovetimeout: 10000,
    backupcount: 3,
  };
  trigger.log = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnThis(),
  };
  if (options.skipEndpointVerification) {
    vi.spyOn(trigger, 'verifyPortainerEndpoint').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'verifyRecoveryEndpointIdentity').mockResolvedValue(undefined);
  }
  return trigger;
}

function makeContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'container-id',
    name: 'pihole',
    watcher: 'local',
    labels: {
      [PROJECT]: 'pihole',
      [WORKING_DIR]: '/data/compose/12',
      'com.docker.compose.project.config_files': 'docker-compose.yml',
      [SERVICE]: 'pihole',
    },
    image: {
      name: 'pihole/pihole',
      registry: { name: 'hub' },
      tag: { value: '2026.05.0' },
    },
    result: { tag: '2026.07.2' },
    updateKind: { kind: 'tag', localValue: '2026.05.0', remoteValue: '2026.07.2' },
    ...overrides,
  };
}

function withLabels(labels: Record<string, string>) {
  return makeContainer({ labels: { ...makeContainer().labels, ...labels } });
}

function makeStack(overrides: Record<string, unknown> = {}) {
  return {
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 1,
    ProjectPath: '/data/compose/12',
    ...overrides,
  };
}

function composeFile(image: string) {
  return `services:\n  pihole:\n    image: ${image}\n`;
}

function makeReplica(overrides: Record<string, unknown> = {}) {
  return {
    Id: 'container-id',
    State: 'running',
    ImageID: 'sha256:old',
    Image: ORIGINAL,
    Labels: { [PROJECT]: 'pihole', [SERVICE]: 'pihole' },
    ...overrides,
  };
}

function targetReplica(overrides: Record<string, unknown> = {}) {
  return makeReplica({ ImageID: 'sha256:new', Image: TARGET, ...overrides });
}

function makeInspect(overrides: Record<string, unknown> = {}) {
  return {
    Id: 'container-id',
    Image: 'sha256:old',
    Config: { Image: ORIGINAL },
    State: { Running: true, Status: 'running' },
    ...overrides,
  };
}

const PADDED_INSPECT = makeInspect({
  Id: ' container-id ',
  Image: ' sha256:old ',
  State: { Running: true, Status: ' running ' },
});

describe('pulled image identity', () => {
  function capture(inspected: Record<string, unknown>) {
    const dockerApi = {
      listContainers: vi.fn(),
      getImage: () => ({ inspect: vi.fn().mockResolvedValue(inspected) }),
    };
    return makeTrigger().capturePulledImageId(dockerApi, TARGET);
  }

  test.each(['', '   '])('refuses the blank image ID %j', async (id) => {
    await expect(capture({ Id: id, id })).rejects.toHaveProperty(
      'message',
      'Unable to verify pulled image because its image ID is unavailable',
    );
  });

  test('returns the image ID without padding', async () => {
    await expect(capture({ Id: ' sha256:new ' })).resolves.toBe('sha256:new');
  });
});

describe('endpoint identity before an update', () => {
  function verify(local, remote, containerId = 'container-id', endpointId: number | undefined = 1) {
    const trigger = makeTrigger();
    const fetchRemote = vi.spyOn(trigger, 'portainerFetch').mockResolvedValue(remote as never);
    const result = trigger.verifyPortainerEndpoint(endpointId, { id: containerId }, local);
    return { fetchRemote, result };
  }

  test.each([0, -1, 1.5])('refuses endpoint %s without calling Portainer', async (endpointId) => {
    const { fetchRemote, result } = verify(
      makeInspect(),
      makeInspect(),
      'container-id',
      endpointId,
    );
    await expect(result).rejects.toHaveProperty(
      'message',
      'Portainer endpoint identity verification requires a valid endpoint',
    );
    expect(fetchRemote).not.toHaveBeenCalled();
  });

  test('accepts padded identity values from both daemons', async () => {
    const { fetchRemote, result } = verify(PADDED_INSPECT, PADDED_INSPECT, ' container-id ');
    await expect(result).resolves.toBeUndefined();
    expect(fetchRemote).toHaveBeenCalledWith(
      '/api/endpoints/1/docker/containers/container-id/json',
    );
  });

  test.each([
    ['inspect response', undefined],
    ['container ID', makeInspect({ Id: undefined })],
    ['image ID', makeInspect({ Image: undefined })],
    ['image reference', makeInspect({ Config: undefined })],
    ['state', makeInspect({ State: undefined })],
    ['running flag', makeInspect({ State: { Status: 'running' } })],
    ['status', makeInspect({ State: { Running: true } })],
  ])('refuses a local runtime missing its %s', async (_part, local) => {
    const { fetchRemote, result } = verify(local, local);
    await expect(result).rejects.toHaveProperty(
      'message',
      'Portainer endpoint identity verification data is unavailable',
    );
    expect(fetchRemote).not.toHaveBeenCalled();
  });

  test.each([
    ['is empty', undefined],
    ['has no container ID', makeInspect({ Id: undefined })],
    ['has no image ID', makeInspect({ Image: undefined })],
    ['has no config', makeInspect({ Config: undefined })],
    ['has no state', makeInspect({ State: undefined })],
    ['has no status', makeInspect({ State: { Running: true } })],
    ['names another container', makeInspect({ Id: 'someone-else' })],
    ['names another image ID', makeInspect({ Image: 'sha256:other' })],
    ['names another image reference', makeInspect({ Config: { Image: TARGET } })],
    ['is stopped', makeInspect({ State: { Running: false, Status: 'running' } })],
    ['has another status', makeInspect({ State: { Running: true, Status: 'paused' } })],
  ])('refuses when the Portainer response %s', async (_difference, remote) => {
    const { result } = verify(makeInspect(), remote);
    await expect(result).rejects.toHaveProperty(
      'message',
      'Portainer endpoint does not match the watched Docker runtime',
    );
  });

  test('reports why the Portainer inspect failed', async () => {
    const trigger = makeTrigger();
    vi.spyOn(trigger, 'portainerFetch').mockRejectedValue(new Error('socket hang up'));
    await expect(
      trigger.verifyPortainerEndpoint(1, makeContainer(), makeInspect()),
    ).rejects.toHaveProperty('message', 'Portainer endpoint verification failed: socket hang up');
  });
});

describe('endpoint identity during recovery', () => {
  const refusal = 'Refusing Portainer recovery for operation op-1: stack ownership changed';

  function verify(local, remote, summaryId: string | undefined = 'container-id', endpointId = 1) {
    const trigger = makeTrigger();
    const fetchRemote = vi.spyOn(trigger, 'portainerFetch').mockResolvedValue(remote as never);
    const dockerApi = {
      getContainer: vi.fn(() => ({ inspect: vi.fn().mockResolvedValue(local) })),
    };
    const result = trigger.verifyRecoveryEndpointIdentity(
      dockerApi,
      endpointId,
      { Id: summaryId },
      'op-1',
    );
    return { dockerApi, fetchRemote, result };
  }

  test.each([
    ['endpoint 0', 'container-id', 0],
    ['a negative endpoint', 'container-id', -1],
    ['a fractional endpoint', 'container-id', 1.5],
    ['a blank container ID', '  ', 1],
  ])('refuses %s without inspecting anything', async (_label, summaryId, endpointId) => {
    const { dockerApi, result } = verify(makeInspect(), makeInspect(), summaryId, endpointId);
    await expect(result).rejects.toHaveProperty(
      'message',
      `${refusal} (endpoint identity cannot be verified)`,
    );
    expect(dockerApi.getContainer).not.toHaveBeenCalled();
  });

  test('accepts padded identity values from both daemons', async () => {
    const { dockerApi, fetchRemote, result } = verify(
      PADDED_INSPECT,
      makeInspect(),
      ' container-id ',
    );
    await expect(result).resolves.toBeUndefined();
    expect(dockerApi.getContainer).toHaveBeenCalledWith('container-id');
    expect(fetchRemote).toHaveBeenCalledWith(
      '/api/endpoints/1/docker/containers/container-id/json',
    );
  });

  test('accepts padded identity values from Portainer alone', async () => {
    const { result } = verify(makeInspect(), PADDED_INSPECT);
    await expect(result).resolves.toBeUndefined();
  });

  test.each([
    ['local response is empty', undefined, makeInspect()],
    ['local ID is missing', makeInspect({ Id: undefined }), makeInspect()],
    ['local image ID is missing', makeInspect({ Image: undefined }), makeInspect()],
    ['local config is missing', makeInspect({ Config: undefined }), makeInspect()],
    ['remote response is empty', makeInspect(), undefined],
    ['remote ID is missing', makeInspect(), makeInspect({ Id: undefined })],
    ['remote image ID is missing', makeInspect(), makeInspect({ Image: undefined })],
    ['remote config is missing', makeInspect(), makeInspect({ Config: undefined })],
    ['container ID differs', makeInspect(), makeInspect({ Id: 'someone-else' })],
    ['image ID differs', makeInspect(), makeInspect({ Image: 'sha256:other' })],
    ['image reference differs', makeInspect(), makeInspect({ Config: { Image: TARGET } })],
  ])('refuses when the %s', async (_difference, local, remote) => {
    const { result } = verify(local, remote);
    await expect(result).rejects.toHaveProperty(
      'message',
      `${refusal} (endpoint does not match the watched Docker runtime)`,
    );
  });

  test('stays unresolved and says why when the Portainer inspect fails', async () => {
    const { fetchRemote, result } = verify(makeInspect(), makeInspect());
    fetchRemote.mockRejectedValue(new Error('ECONNRESET'));
    await expect(result).rejects.toMatchObject({
      message: 'Portainer endpoint verification is unavailable for operation op-1: ECONNRESET',
      recoveryUnresolved: true,
    });
  });
});

function makeStackTrigger(
  stacks: Record<string, unknown>[],
  stackFile = composeFile(ORIGINAL),
  details?: Record<string, unknown>,
) {
  const trigger = makeTrigger();
  const list = vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue(stacks as never);
  vi.spyOn(trigger, 'getPortainerStack').mockImplementation(
    async (id) => (details ?? stacks.find((stack) => stack.Id === id)) as never,
  );
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(stackFile);
  return { trigger, list };
}

describe('choosing the stack', () => {
  test.each([
    ['there are no labels', undefined],
    ['the project label is missing', { [SERVICE]: 'pihole' }],
    ['the service label is missing', { [PROJECT]: 'pihole' }],
    ['the service label is blank', { [PROJECT]: 'pihole', [SERVICE]: '   ' }],
  ])('refuses before listing stacks when %s', async (_label, labels) => {
    const { trigger, list } = makeStackTrigger([makeStack()]);
    await expect(trigger.resolvePortainerStack(makeContainer({ labels }))).rejects.toHaveProperty(
      'message',
      'Portainer updates require compose project and service identity labels for container pihole',
    );
    expect(list).not.toHaveBeenCalled();
  });

  test('matches a padded compose project label to its stack', async () => {
    const { trigger } = makeStackTrigger([makeStack()]);
    await expect(
      trigger.resolvePortainerStack(withLabels({ [PROJECT]: ' pihole ' })),
    ).resolves.toMatchObject({ stack: { Id: 12 } });
  });

  test('takes the configured stack id when two stacks are bound', async () => {
    const { trigger } = makeStackTrigger([makeStack(), makeStack({ Id: 13 })]);
    await expect(
      trigger.resolvePortainerStack(withLabels({ 'dd.portainer.stack-id': '13' })),
    ).resolves.toMatchObject({ stack: { Id: 13 } });
  });

  test('checks the endpoint of the configured stack, not of the first one listed', async () => {
    const { trigger } = makeStackTrigger([
      makeStack({ Id: 5, Name: 'other', EndpointId: 2 }),
      makeStack({ Id: 13 }),
    ]);
    await expect(
      trigger.resolvePortainerStack(
        withLabels({ 'dd.portainer.stack-id': '13', 'dd.portainer.endpoint-id': '1' }),
      ),
    ).resolves.toMatchObject({ stack: { Id: 13 } });
  });

  test('refuses a stale stack id when two stacks are bound', async () => {
    const { trigger } = makeStackTrigger([makeStack(), makeStack({ Id: 13 })]);
    await expect(
      trigger.resolvePortainerStack(withLabels({ 'dd.portainer.stack-id': '99' })),
    ).rejects.toHaveProperty('message', 'Unable to resolve Portainer stack for container pihole');
  });

  test.each([
    ['the Portainer stack list', [makeStack({ Type: 1 })], makeStack()],
    ['the Portainer stack detail response', [makeStack()], makeStack({ Type: 1 })],
  ])('names %s when it reports a Swarm stack', async (source, stacks, details) => {
    const { trigger } = makeStackTrigger(stacks, composeFile(ORIGINAL), details);
    await expect(trigger.resolvePortainerStack(makeContainer())).rejects.toHaveProperty(
      'message',
      `Portainer stack 12 is not a standalone Compose stack: ${source} reports type 1. Swarm and Kubernetes stacks are not supported because their nodes pull the image themselves.`,
    );
  });
});

describe('update mode', () => {
  test.each([
    ['auto', 'compose', 'auto'],
    ['env', 'compose', 'env'],
    ['compose', 'env', 'compose'],
    ['', 'env', 'env'],
    ['bogus', 'compose', 'compose'],
    [undefined, 'env', 'env'],
  ] as const)('label %j with configured %s resolves to %s', (label, configured, expected) => {
    const trigger = makeTrigger();
    trigger.configuration.updateMode = configured;
    expect(
      trigger.resolveConfiguredUpdateMode({ labels: { 'dd.portainer.update-mode': label } }),
    ).toBe(expected);
  });

  test('compose mode rewrites the image even when the tag is a variable', async () => {
    const { trigger } = makeStackTrigger([makeStack()], composeFile('pihole/pihole:${TAG}'));
    await expect(
      trigger.resolvePortainerUpdate(withLabels({ 'dd.portainer.update-mode': 'compose' }), TARGET),
    ).resolves.toMatchObject({ mode: 'compose', updatedStackFileContent: composeFile(TARGET) });
  });
});

describe('non-tag updates', () => {
  const untyped = () => makeContainer({ updateKind: undefined });

  test.each([
    ['resolvePortainerUpdate', (t: Portainer) => t.resolvePortainerUpdate(untyped(), TARGET)],
    [
      'runPreRuntimeUpdateLifecycle',
      (t: Portainer) => t.runPreRuntimeUpdateLifecycle({}, untyped(), t.log),
    ],
    ['runContainerUpdateLifecycle', (t: Portainer) => t.runContainerUpdateLifecycle(untyped())],
    ['performContainerUpdate', (t: Portainer) => t.performContainerUpdate({}, untyped(), t.log)],
  ])('%s refuses a container with no update kind', async (_method, call) => {
    await expect(call(makeTrigger())).rejects.toHaveProperty('message', TAG_ONLY);
  });

  test('performContainerUpdate leaves the operation untouched for a digest update', async () => {
    const trigger = makeTrigger();
    const update = vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
    vi.spyOn(store, 'save').mockResolvedValue(undefined);
    await expect(
      trigger.performContainerUpdate(
        {},
        makeContainer({ updateKind: { kind: 'digest' } }),
        trigger.log,
        { operationId: 'op-1' },
      ),
    ).rejects.toHaveProperty('message', TAG_ONLY);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('preview', () => {
  test.each([
    ['compose', 'update-portainer-stack-compose-service-image', ORIGINAL, undefined, false],
    ['compose', 'update-portainer-stack-compose-service-image', ORIGINAL, undefined, true],
    ['env', 'update-portainer-stack-env', 'pihole/pihole:${TAG}', 'TAG', false],
  ])('describes a %s mutation as %s', async (mode, intent, image, versionVar, dryrun) => {
    const { trigger } = makeStackTrigger([makeStack()], composeFile(image));
    trigger.configuration.dryrun = dryrun;
    vi.spyOn(DockerBase.prototype, 'preview').mockResolvedValue({ newImage: TARGET } as never);
    await expect(trigger.preview(makeContainer())).resolves.toStrictEqual({
      newImage: TARGET,
      portainer: {
        stackId: 12,
        stackName: 'pihole',
        endpointId: 1,
        service: 'pihole',
        mode,
        versionVar,
        mutation: { intent, dryRun: dryrun, willWrite: !dryrun },
      },
    });
  });
});

function makeResolved(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'compose' as 'compose' | 'env',
    stack: { Id: 12, Name: 'pihole', EndpointId: 1 },
    stackFileContent: composeFile(ORIGINAL),
    service: 'pihole',
    originalImage: ORIGINAL,
    targetImage: TARGET,
    updatedStackFileContent: composeFile(TARGET),
    updatedEnv: [],
    ...overrides,
  };
}

function makeEnvResolved(env: { name: string; value: string }[] | undefined) {
  return makeResolved({
    mode: 'env',
    stack: { Id: 12, Name: 'pihole', EndpointId: 1, Env: env },
    versionVar: 'TAG',
    targetTag: '2026.07.2',
    serviceImage: 'pihole/pihole:${TAG}',
  });
}

function makeUpdateRun(resolved = makeResolved(), replicas = [makeReplica()]) {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved as never);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const update = vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const save = vi.spyOn(store, 'save').mockResolvedValue(undefined);
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  const wait = vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: () => ({ inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }) }),
    listContainers: vi.fn().mockResolvedValue(replicas),
  };
  const run = (runtimeContext?: unknown) =>
    trigger.performContainerUpdate(
      { dockerApi, newImage: TARGET },
      makeContainer(),
      trigger.log,
      runtimeContext,
    );
  const storedRecovery = () =>
    update.mock.calls.map(([, patch]) => patch).find((patch) => patch.phase === 'portainer-target')
      ?.portainerRecovery;
  return { trigger, run, update, save, redeploy, wait, dockerApi, storedRecovery };
}

const COMPOSE_RECORD = {
  stackId: 12,
  endpointId: 1,
  service: 'pihole',
  mode: 'compose',
  field: 'compose:pihole.image',
  originalValue: ORIGINAL,
  targetValue: TARGET,
  originalImage: ORIGINAL,
  originalImageId: 'sha256:old',
  targetImage: TARGET,
  targetImageId: 'sha256:new',
  runningReplicas: 1,
};

const ENV_RECORD = {
  ...COMPOSE_RECORD,
  mode: 'env',
  field: 'env:TAG',
  originalValue: '2026.05.0',
  targetValue: '2026.07.2',
};

describe('replica identity before a redeploy', () => {
  test('counts only the running replicas of the updated service', async () => {
    const update = makeUpdateRun(makeResolved(), [
      makeReplica({ ImageID: ' sha256:old ' }),
      makeReplica({ State: 'exited', ImageID: 'sha256:older', Image: 'pihole/pihole:2026.04.0' }),
      makeReplica({ State: undefined, ImageID: 'sha256:older' }),
      makeReplica({
        ImageID: 'sha256:proxy',
        Image: 'nginx:1',
        Labels: { [PROJECT]: 'pihole', [SERVICE]: 'proxy' },
      }),
    ]);
    await expect(update.run({ operationId: 'op-1' })).resolves.toBe(true);
    expect(update.dockerApi.listContainers).toHaveBeenCalledWith({ all: true });
    expect(update.storedRecovery()).toStrictEqual(COMPOSE_RECORD);
  });

  test.each([
    ['have no image ID', [makeReplica({ ImageID: undefined })]],
    ['run another image than the stack names', [makeReplica({ Image: TARGET })]],
    ['mix image IDs', [makeReplica(), makeReplica({ ImageID: 'sha256:other' })]],
    ['mix image references', [makeReplica(), makeReplica({ Image: TARGET })]],
  ])('refuses when the running replicas %s', async (_label, replicas) => {
    const update = makeUpdateRun(makeResolved(), replicas);
    await expect(update.run()).rejects.toHaveProperty(
      'message',
      'Unable to update Portainer stack because running replicas do not share one original image identity',
    );
    expect(update.redeploy).not.toHaveBeenCalled();
  });
});

describe('stored recovery record', () => {
  const otherVar = { name: 'TZ', value: 'UTC' };

  test.each([
    ['compose mode', makeResolved(), COMPOSE_RECORD],
    [
      'compose mode with the image spelled out differently in the stack file',
      makeResolved({ serviceImage: `docker.io/${ORIGINAL}` }),
      { ...COMPOSE_RECORD, originalValue: `docker.io/${ORIGINAL}` },
    ],
    [
      'env mode with the variable set',
      makeEnvResolved([otherVar, { name: 'TAG', value: '2026.05.0' }]),
      ENV_RECORD,
    ],
    [
      'env mode with the variable unset',
      makeEnvResolved([otherVar]),
      { ...ENV_RECORD, originalValue: null },
    ],
    [
      'env mode on a stack with no env list',
      makeEnvResolved(undefined),
      { ...ENV_RECORD, originalValue: null },
    ],
  ])('records %s', async (_label, resolved, expected) => {
    const update = makeUpdateRun(resolved);
    await update.run({ operationId: 'op-1' });
    expect(update.storedRecovery()).toStrictEqual(expected);
  });

  test('omits the endpoint when the stack has none', async () => {
    const update = makeUpdateRun(makeResolved({ stack: { Id: 12, Name: 'pihole' } }));
    await update.run({ operationId: 'op-1' });
    const { endpointId: _omitted, ...expected } = COMPOSE_RECORD;
    expect(update.storedRecovery()).toStrictEqual(expected);
  });

  test('writes no operation state when there is no operation id', async () => {
    const update = makeUpdateRun();
    await expect(update.run()).resolves.toBe(true);
    expect(update.update).not.toHaveBeenCalled();
    expect(update.save).not.toHaveBeenCalled();
  });

  test('restores without writing operation state when there is no operation id', async () => {
    const update = makeUpdateRun();
    update.wait.mockRejectedValueOnce(new Error('target failed'));
    await expect(update.run()).rejects.toHaveProperty('message', 'target failed');
    expect(update.redeploy).toHaveBeenCalledTimes(2);
    expect(update.update).not.toHaveBeenCalled();
    expect(update.save).not.toHaveBeenCalled();
  });

  test('redeploys unpinned when neither digest pinning nor a required binding asks', async () => {
    const update = makeUpdateRun();
    vi.spyOn(update.trigger, 'getPostPullIdentityBindingPolicy').mockResolvedValue('optional');
    vi.spyOn(update.trigger, 'bindPulledImageIdentity').mockResolvedValue({
      imageIdentity: PINNED,
    });
    await update.run();
    expect(update.redeploy).toHaveBeenCalledWith(
      { Id: 12, Name: 'pihole', EndpointId: 1 },
      composeFile(TARGET),
      [],
    );
  });
});

function makeDescriptor(overrides: Record<string, unknown> = {}) {
  return { ...COMPOSE_RECORD, ...overrides };
}

function makeRecoveryRun(
  options: {
    recovery?: Record<string, unknown>;
    phase?: string;
    stack?: Record<string, unknown>;
    stackFile?: string;
    replicas?: Record<string, unknown>[];
    container?: ReturnType<typeof makeContainer>;
    realVerification?: boolean;
  } = {},
) {
  const trigger = makeTrigger({ skipEndpointVerification: !options.realVerification });
  const container = options.container ?? makeContainer();
  const recovery = options.recovery ?? makeDescriptor();
  const stack = options.stack ?? makeStack();
  vi.spyOn(updateOperationStore, 'getInProgressOperationByContainerId').mockReturnValue({
    id: 'op-1',
    status: 'in-progress',
    phase: options.phase ?? 'portainer-target',
    portainerRecovery: recovery,
  } as never);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue(stack as never);
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    options.stackFile ?? composeFile(ORIGINAL),
  );
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  const wait = vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const update = vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  vi.spyOn(store, 'save').mockResolvedValue(undefined);
  const terminal = vi
    .spyOn(updateOperationStore, 'markOperationTerminal')
    .mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue(options.replicas ?? [makeReplica()]),
    getContainer: vi.fn(() => ({ inspect: vi.fn().mockResolvedValue(makeInspect()) })),
  };
  const reconcile = () =>
    trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log);
  return { trigger, recovery, stack, redeploy, wait, update, terminal, dockerApi, reconcile };
}

const SUCCEEDED = { status: 'succeeded', phase: 'succeeded' };
const ROLLED_BACK = {
  status: 'rolled-back',
  phase: 'rolled-back',
  rollbackReason: 'Portainer restore completed during recovery',
};
const BINDING_REFUSAL =
  'Refusing Portainer recovery for operation op-1: stack ownership changed (stack no longer binds to the watched container)';

describe('recovery preconditions', () => {
  test('lists every bad descriptor field', async () => {
    const run = makeRecoveryRun({ recovery: makeDescriptor({ stackId: '12', service: '' }) });
    await expect(run.reconcile()).rejects.toHaveProperty(
      'message',
      'Portainer recovery descriptor is invalid for operation op-1: missing or malformed stackId, service',
    );
  });

  test('recovers a descriptor that predates the stored endpoint', async () => {
    const run = makeRecoveryRun({
      recovery: makeDescriptor({ endpointId: undefined }),
      stackFile: composeFile(TARGET),
      replicas: [targetReplica()],
    });
    await run.reconcile();
    expect(run.terminal).toHaveBeenCalledWith('op-1', SUCCEEDED);
  });

  test('says the detail response is why a Swarm stack is refused', async () => {
    const run = makeRecoveryRun({ stack: makeStack({ Type: 1 }) });
    await expect(run.reconcile()).rejects.toThrow(
      'the Portainer stack detail response reports type 1.',
    );
  });

  test('stays unresolved and says why when Docker cannot list containers', async () => {
    const run = makeRecoveryRun();
    run.dockerApi.listContainers.mockRejectedValue(new Error('socket closed'));
    await expect(run.reconcile()).rejects.toMatchObject({
      message: 'Portainer runtime is unavailable for operation op-1: socket closed',
      recoveryUnresolved: true,
    });
  });

  test('ignores replicas that are stopped or report no state', async () => {
    const run = makeRecoveryRun({
      stackFile: composeFile(TARGET),
      replicas: [
        makeReplica({ State: undefined }),
        makeReplica({ State: 'exited' }),
        targetReplica(),
      ],
    });
    await run.reconcile();
    expect(run.dockerApi.listContainers).toHaveBeenCalledWith({ all: true });
    expect(run.terminal).toHaveBeenCalledWith('op-1', SUCCEEDED);
  });

  test('binds a padded compose project label', async () => {
    const labels = { [PROJECT]: ' pihole ', [SERVICE]: 'pihole' };
    const run = makeRecoveryRun({
      container: withLabels(labels),
      stackFile: composeFile(TARGET),
      replicas: [targetReplica({ Labels: labels })],
    });
    await run.reconcile();
    expect(run.terminal).toHaveBeenCalledWith('op-1', SUCCEEDED);
  });

  test('refuses to bind a container that has no labels', async () => {
    const run = makeRecoveryRun({
      container: makeContainer({ labels: undefined }),
      replicas: [makeReplica({ Labels: { [SERVICE]: 'pihole' } })],
    });
    await expect(run.reconcile()).rejects.toHaveProperty('message', BINDING_REFUSAL);
  });

  test('refuses when any live replica was deployed from another directory', async () => {
    const at = (directory: string) =>
      makeReplica({
        Labels: { [PROJECT]: 'pihole', [SERVICE]: 'pihole', [WORKING_DIR]: directory },
      });
    const run = makeRecoveryRun({
      recovery: makeDescriptor({ runningReplicas: 2 }),
      replicas: [at('/data/compose/12'), at('/srv/elsewhere')],
    });
    await expect(run.reconcile()).rejects.toHaveProperty('message', BINDING_REFUSAL);
  });

  test('does not retry an endpoint mismatch on another replica', async () => {
    const run = makeRecoveryRun({ realVerification: true });
    vi.spyOn(run.trigger, 'portainerFetch')
      .mockResolvedValueOnce(makeInspect({ Id: 'someone-else' }) as never)
      .mockResolvedValue(makeInspect() as never);
    await expect(run.reconcile()).rejects.toThrow(
      'endpoint does not match the watched Docker runtime',
    );
    expect(run.dockerApi.listContainers).toHaveBeenCalledOnce();
    expect(run.redeploy).not.toHaveBeenCalled();
  });

  test('inspects an unchanged replica only once', async () => {
    const run = makeRecoveryRun({ realVerification: true });
    vi.spyOn(run.trigger, 'portainerFetch').mockResolvedValue(makeInspect() as never);
    await run.reconcile();
    expect(run.dockerApi.getContainer).toHaveBeenCalledOnce();
  });
});

describe('recovery reading the stack definition in env mode', () => {
  const stackWith = (value?: string) =>
    makeStack({
      Env: [{ name: 'TZ', value: 'UTC' }, ...(value === undefined ? [] : [{ name: 'TAG', value }])],
    });

  test.each([
    ['target', '2026.07.2', 'portainer-target', targetReplica(), SUCCEEDED],
    ['original', '2026.05.0', 'portainer-restore', makeReplica(), ROLLED_BACK],
  ])('treats the %s value as already applied', async (_label, value, phase, replica, outcome) => {
    const run = makeRecoveryRun({
      recovery: { ...ENV_RECORD },
      phase,
      stack: stackWith(value),
      replicas: [replica],
    });
    await run.reconcile();
    expect(run.redeploy).not.toHaveBeenCalled();
    expect(run.terminal).toHaveBeenCalledWith('op-1', outcome);
  });

  test.each([
    ['set to a third value', '2026.06.0'],
    ['removed although it had a value', undefined],
  ])('refuses a variable %s', async (_label, value) => {
    const run = makeRecoveryRun({ recovery: { ...ENV_RECORD }, stack: stackWith(value) });
    await expect(run.reconcile()).rejects.toHaveProperty(
      'message',
      'Refusing Portainer recovery for operation op-1: stack definition is neither original nor target',
    );
    expect(run.redeploy).not.toHaveBeenCalled();
  });
});

describe('recovery reading the running replicas', () => {
  test.each([
    ['one target replica of two', [targetReplica()]],
    ['one original replica of two', [makeReplica()]],
    ['a mix of target and original', [targetReplica(), makeReplica()]],
    ['the target tag on another image', [targetReplica(), targetReplica({ ImageID: 'sha256:x' })]],
    ['the target image under another tag', [targetReplica(), targetReplica({ Image: 'a/b:1' })]],
    ['the original tag on another image', [makeReplica(), makeReplica({ ImageID: 'sha256:x' })]],
    ['the original image under another tag', [makeReplica(), makeReplica({ Image: 'a/b:1' })]],
  ])('refuses %s', async (_label, replicas) => {
    const run = makeRecoveryRun({
      recovery: makeDescriptor({ runningReplicas: 2 }),
      replicas,
    });
    await expect(run.reconcile()).rejects.toHaveProperty(
      'message',
      'Refusing Portainer recovery for operation op-1: runtime is neither original nor target',
    );
    expect(run.redeploy).not.toHaveBeenCalled();
    expect(run.terminal).not.toHaveBeenCalled();
  });
});

describe('recovery reissuing a redeploy', () => {
  const env = [{ name: 'TZ', value: 'UTC' }];

  test.each([
    [
      'the target over an original definition',
      { phase: 'portainer-target', definition: ORIGINAL, replica: targetReplica(), env },
      { image: TARGET, imageId: 'sha256:new', outcome: SUCCEEDED },
    ],
    [
      'the target over an original runtime',
      { phase: 'portainer-target', definition: TARGET, replica: makeReplica(), env: undefined },
      { image: TARGET, imageId: 'sha256:new', outcome: SUCCEEDED },
    ],
    [
      'the original over a target definition',
      { phase: 'portainer-restore', definition: TARGET, replica: makeReplica(), env },
      { image: ORIGINAL, imageId: 'sha256:old', outcome: ROLLED_BACK },
    ],
  ])('sends %s', async (_label, state, expected) => {
    const run = makeRecoveryRun({
      phase: state.phase,
      stack: makeStack({ Env: state.env }),
      stackFile: composeFile(state.definition),
      replicas: [state.replica],
    });
    await run.reconcile();
    expect(run.redeploy.mock.calls).toStrictEqual([
      [run.stack, composeFile(expected.image), state.env ?? []],
    ]);
    expect(run.update.mock.calls).toStrictEqual([
      ['op-1', { phase: state.phase, portainerRecovery: run.recovery }],
    ]);
    expect(run.wait.mock.calls[0][2]).toMatchObject({
      targetImage: expected.image,
      targetImageId: expected.imageId,
      prePutRunningReplicas: 1,
    });
    expect(run.terminal).toHaveBeenCalledWith('op-1', expected.outcome);
  });

  test('changes only the version variable in env mode', async () => {
    const stackFile = composeFile('pihole/pihole:${TAG}');
    const run = makeRecoveryRun({
      recovery: { ...ENV_RECORD },
      stack: makeStack({ Env: [...env, { name: 'TAG', value: '2026.05.0' }] }),
      stackFile,
    });
    await run.reconcile();
    expect(run.redeploy.mock.calls).toStrictEqual([
      [run.stack, stackFile, [...env, { name: 'TAG', value: '2026.07.2' }]],
    ]);
  });

  test.each([
    ['original', ORIGINAL, env, 'sha256:old'],
    ['original', ORIGINAL, undefined, 'sha256:old'],
    ['target', TARGET, env, 'sha256:new'],
    ['target', TARGET, undefined, 'sha256:new'],
  ])(
    'puts the %s definition back when the reissue fails (env %j)',
    async (_label, image, stackEnv, imageId) => {
      const run = makeRecoveryRun({
        stack: makeStack({ Env: stackEnv }),
        stackFile: composeFile(image),
      });
      run.wait.mockRejectedValueOnce(new Error('did not converge'));
      await expect(run.reconcile()).rejects.toHaveProperty(
        'message',
        'Portainer recovery reissue failed for operation op-1: did not converge',
      );
      expect(run.redeploy).toHaveBeenCalledTimes(2);
      expect(run.redeploy.mock.calls[1]).toStrictEqual([
        run.stack,
        composeFile(image),
        stackEnv ?? [],
      ]);
      expect(run.wait.mock.calls[1][2]).toMatchObject({
        targetImage: image,
        targetImageId: imageId,
      });
      expect(run.terminal).not.toHaveBeenCalled();
    },
  );
});

describe('update lock keys', () => {
  const scope = 'portainer:http://portainer.lan';

  test.each([
    ['no labels', undefined, [`${scope}:project:unknown:endpoint:unknown-endpoint`]],
    [
      'a compose project',
      { [PROJECT]: 'pihole' },
      ['compose:local:pihole', `${scope}:project:pihole:endpoint:unknown-endpoint`],
    ],
    [
      'a stack and endpoint',
      { 'dd.portainer.stack-id': '12', 'dd.portainer.endpoint-id': '1' },
      [`${scope}:stack:12:endpoint:1`],
    ],
  ])('adds keys for %s', (_label, labels, added) => {
    const keys = makeTrigger().getUpdateLockKeys({ name: 'pihole', watcher: 'local', labels });
    expect(keys.slice(1)).toStrictEqual(added);
  });
});

describe('recovery confirms the stack stays up before a terminal status', () => {
  function reached(
    phase: 'portainer-target' | 'portainer-restore',
    overrides: { recovery?: Record<string, unknown>; stack?: Record<string, unknown> } = {},
  ) {
    const onTarget = phase === 'portainer-target';
    const run = makeRecoveryRun({
      phase,
      stackFile: composeFile(onTarget ? TARGET : ORIGINAL),
      replicas: [onTarget ? targetReplica() : makeReplica()],
      ...overrides,
    });
    run.trigger.postStartLivenessGraceMs = 2000;
    return run;
  }

  test.each([
    ['portainer-target', TARGET, 'sha256:new', SUCCEEDED],
    ['portainer-restore', ORIGINAL, 'sha256:old', ROLLED_BACK],
  ] as const)('%s waits for the running service to stay up', async (phase, image, id, outcome) => {
    const run = reached(phase);

    await run.reconcile();

    expect(run.wait.mock.calls[0][2]).toMatchObject({ targetImage: image, targetImageId: id });
    expect(run.redeploy).not.toHaveBeenCalled();
    expect(run.terminal).toHaveBeenCalledWith('op-1', outcome);
  });

  test('restores the original stack when the target does not stay up', async () => {
    const run = reached('portainer-target');
    run.wait.mockRejectedValueOnce(new Error('did not converge'));

    await expect(run.reconcile()).rejects.toThrow(
      'Portainer recovery found the updated service unstable for operation op-1: did not converge (restored the original stack)',
    );

    expect(run.update.mock.calls).toStrictEqual([
      ['op-1', { phase: 'portainer-restore', portainerRecovery: run.recovery }],
    ]);
    expect(run.redeploy.mock.calls).toStrictEqual([[run.stack, composeFile(ORIGINAL), []]]);
    expect(run.wait.mock.calls[1][2]).toMatchObject({
      targetImage: ORIGINAL,
      targetImageId: 'sha256:old',
    });
    expect(run.terminal).not.toHaveBeenCalled();
  });

  test('says so when the restore of an unstable target also fails', async () => {
    const run = reached('portainer-target');
    run.wait.mockRejectedValueOnce(new Error('did not converge'));
    run.redeploy.mockRejectedValue(new Error('put refused'));

    await expect(run.reconcile()).rejects.toThrow(
      '(Portainer recovery restore failed: put refused)',
    );
    expect(run.redeploy).toHaveBeenCalledTimes(1);
  });

  test('records nothing when the restored service does not stay up', async () => {
    const run = reached('portainer-restore');
    run.wait.mockRejectedValueOnce(new Error('still restarting'));

    await expect(run.reconcile()).rejects.toThrow('still restarting');

    expect(run.redeploy).not.toHaveBeenCalled();
    expect(run.terminal).not.toHaveBeenCalled();
  });
});

describe('Docker reads that never answer', () => {
  const stalled = () => new Promise<never>(() => {});

  async function expectStalled(run: Promise<unknown>) {
    const refused = expect(run).rejects.toThrow('did not answer within 30000ms');
    await vi.advanceTimersByTimeAsync(30_000);
    await refused;
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('fails the update before the stack is redeployed when containers cannot be listed', async () => {
    const update = makeUpdateRun();
    update.dockerApi.listContainers.mockImplementation(stalled);

    await expectStalled(update.run());

    expect(update.redeploy).not.toHaveBeenCalled();
  });

  test('fails the update before the stack is redeployed when the pulled image cannot be read', async () => {
    const update = makeUpdateRun();
    update.dockerApi.getImage = () => ({ inspect: stalled }) as never;
    const refused = expect(update.run()).rejects.toThrow('did not answer within 30000ms');

    // With security off the identity read is only a warning; the image ID read is needed.
    await vi.advanceTimersByTimeAsync(60_000);

    await refused;
    expect(update.redeploy).not.toHaveBeenCalled();
  });

  test('leaves a recovery unresolved when containers cannot be listed', async () => {
    const recovery = makeRecoveryRun();
    recovery.dockerApi.listContainers.mockImplementation(stalled);

    await expectStalled(recovery.reconcile());

    expect(recovery.redeploy).not.toHaveBeenCalled();
  });

  test('leaves a recovery unresolved when the running replica cannot be inspected', async () => {
    const recovery = makeRecoveryRun({ realVerification: true });
    recovery.dockerApi.getContainer.mockReturnValue({ inspect: stalled } as never);
    const refused = expect(recovery.reconcile()).rejects.toThrow('did not answer within 30000ms');

    // Recovery reselects a replica once, so it waits out two inspects.
    await vi.advanceTimersByTimeAsync(60_000);

    await refused;
    expect(recovery.redeploy).not.toHaveBeenCalled();
  });
});
