import * as updateOperationStore from '../../../store/update-operation.js';
import Portainer, {
  testable_extractPinnedTagValue,
  testable_extractTagVariable,
  testable_getComposeProjectPaths,
  testable_getServiceImage,
  testable_getServiceKey,
  testable_getTargetTag,
  testable_isMatchingServiceContainer,
  testable_isTargetServiceContainer,
  testable_normalizeImageReference,
  testable_normalizeImageRepository,
  testable_normalizeImplicitLatest,
  testable_validateComposePullPolicy,
} from './Portainer.js';

vi.mock('../../../registry/index.js', () => ({
  getState: vi.fn(() => ({
    registry: {
      hub: {
        getImageFullName: (image, tag) => `${image.name}:${tag}`,
      },
    },
  })),
}));

function makeTrigger() {
  const trigger = new Portainer();
  trigger.postStartLivenessGraceMs = 0;
  trigger.configuration = {
    url: 'https://portainer.lan',
    apikey: 'secret',
    allowHttp: false,
    updateMode: 'auto',
    versionVarLabel: 'dd.portainer.version-var',
    updateModeLabel: 'dd.portainer.update-mode',
    pruneStack: false,
    redeployTimeout: 300000,
    dryrun: false,
  } as never;
  trigger.log = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as never;
  return trigger;
}

function makeContainer(labels: Record<string, string> = {}) {
  return {
    id: 'container-id',
    name: 'pihole',
    watcher: 'local',
    labels: {
      'com.docker.compose.project': 'pihole',
      'com.docker.compose.project.working_dir': '/data/compose/12',
      'com.docker.compose.project.config_files': 'docker-compose.yml',
      'com.docker.compose.service': 'pihole',
      ...labels,
    },
    image: {
      name: 'pihole/pihole',
      registry: { name: 'hub' },
      tag: { value: '2026.05.0' },
    },
    updateKind: {
      kind: 'tag',
      localValue: '2026.05.0',
      remoteValue: '2026.07.2',
    },
  };
}

function makeRecoveryDescriptor(overrides: Record<string, unknown> = {}) {
  return {
    stackId: 12,
    endpointId: 1,
    service: 'pihole',
    mode: 'compose',
    field: 'compose:pihole.image',
    originalValue: 'pihole/pihole:2026.05.0',
    targetValue: 'pihole/pihole:2026.07.2',
    originalImage: 'pihole/pihole:2026.05.0',
    originalImageId: 'sha256:old',
    targetImage: 'pihole/pihole:2026.07.2',
    targetImageId: 'sha256:new',
    runningReplicas: 1,
    ...overrides,
  };
}

function mockPendingRecoveryOperation(
  portainerRecovery: Record<string, unknown>,
  phase = 'portainer-target',
) {
  vi.spyOn(updateOperationStore, 'getInProgressOperationByContainerId').mockReturnValue({
    id: 'portainer-operation',
    status: 'in-progress',
    phase,
    containerName: 'pihole',
    containerId: 'container-id',
    portainerRecovery,
  } as never);
}

const STACK = {
  Id: 12,
  Type: 2,
  Name: 'pihole',
  EndpointId: 1,
  ProjectPath: '/data/compose/12',
};

function mockStacks(trigger: Portainer, stacks: Record<string, unknown>[]) {
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue(stacks as never);
  vi.spyOn(trigger, 'getPortainerStack').mockImplementation(
    async (id) => stacks.find((stack) => stack.Id === id) as never,
  );
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue('services: {}\n');
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('configuration', () => {
  const required = { url: 'https://portainer.lan', apikey: 'secret' };

  test('applies the documented defaults', () => {
    expect(new Portainer().validateConfiguration(required as never)).toMatchObject({
      allowHttp: false,
      updateMode: 'auto',
      versionVarLabel: 'dd.portainer.version-var',
      updateModeLabel: 'dd.portainer.update-mode',
      pruneStack: false,
      redeployTimeout: 300000,
      digestPinning: false,
    });
  });

  test.each([
    ['updatemode', 'updateMode', 'env', 'env', 'compose'],
    ['versionvarlabel', 'versionVarLabel', 'my.version', 'my.version', 'other.version'],
    ['updatemodelabel', 'updateModeLabel', 'my.mode', 'my.mode', 'other.mode'],
    ['prunestack', 'pruneStack', 'true', true, false],
    ['redeploytimeout', 'redeployTimeout', '60000', 60000, 1000],
    ['digestpinning', 'digestPinning', 'true', true, false],
    ['allowhttp', 'allowHttp', 'true', true, false],
  ])('accepts the environment key %s as %s', (alias, key, input, expected, other) => {
    const validate = (configuration: Record<string, unknown>) =>
      new Portainer().validateConfiguration({ ...required, ...configuration } as never);

    const fromAlias = validate({ [alias]: input });
    expect(fromAlias).toHaveProperty(key, expected);
    expect(fromAlias).not.toHaveProperty(alias);
    expect(validate({ [key]: other, [alias]: input })).toHaveProperty(key, expected);
  });

  test.each(['auto', 'env', 'compose'])('accepts update mode %s', (updatemode) => {
    expect(
      new Portainer().validateConfiguration({ ...required, updatemode } as never),
    ).toHaveProperty('updateMode', updatemode);
  });

  test.each([
    [{ updatemode: 'manual' }],
    [{ redeploytimeout: 0 }],
    [{ url: 'ftp://portainer.lan', allowhttp: true }],
  ])('rejects %o', (overrides) => {
    expect(() =>
      new Portainer().validateConfiguration({ ...required, ...overrides } as never),
    ).toThrow();
  });

  test('masks the API key', () => {
    expect(makeTrigger().maskConfiguration()).toMatchObject({
      url: 'https://portainer.lan',
      apikey: '[REDACTED]',
    });
  });
});

describe('Portainer API requests', () => {
  const headers = { 'Content-Type': 'application/json', 'X-API-Key': 'secret' };

  function mockFetch(body: unknown) {
    return vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, status: 200, json: async () => body } as never);
  }

  test.each(['https://portainer.lan', 'https://portainer.lan/', 'https://portainer.lan//'])(
    'strips trailing slashes from %s',
    (url) => {
      const trigger = makeTrigger();
      trigger.configuration.url = url;

      expect(trigger.getPortainerUrl()).toBe('https://portainer.lan');
    },
  );

  test.each([
    ['the stack list', (t: Portainer) => t.getPortainerStacks(), '/api/stacks', []],
    ['a stack', (t: Portainer) => t.getPortainerStack(12), '/api/stacks/12', STACK],
    [
      'a stack file',
      (t: Portainer) => t.getPortainerStackFile(12),
      '/api/stacks/12/file',
      { StackFileContent: 'services: {}' },
    ],
  ])('reads %s from its path', async (_name, call, pathname, body) => {
    const fetchSpy = mockFetch(body);

    await call(makeTrigger());

    expect(fetchSpy).toHaveBeenCalledWith(
      `https://portainer.lan${pathname}`,
      expect.objectContaining({ headers, redirect: 'error' }),
    );
  });

  test('adds caller headers to the authentication headers', async () => {
    const fetchSpy = mockFetch({});

    await makeTrigger().portainerFetch('/api/status', { headers: { 'X-Request-Id': '7' } });

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://portainer.lan/api/status',
      expect.objectContaining({ headers: { ...headers, 'X-Request-Id': '7' } }),
    );
  });
});

describe('stack selection', () => {
  const resolve = (trigger: Portainer, labels: Record<string, string> = {}) =>
    trigger.resolvePortainerStack(makeContainer(labels));

  test.each([
    ['', 1],
    ['   ', 1],
    [' 1 ', 1],
    ['12', 12],
  ])('accepts endpoint label "%s"', async (label, endpointId) => {
    const trigger = makeTrigger();
    mockStacks(trigger, [{ ...STACK, EndpointId: endpointId }]);

    await expect(resolve(trigger, { 'dd.portainer.endpoint-id': label })).resolves.toMatchObject({
      stack: { Id: 12, EndpointId: endpointId },
    });
  });

  test.each(['0x1', '1e0', '0'])('rejects endpoint label "%s"', async (label) => {
    const trigger = makeTrigger();
    mockStacks(trigger, [STACK]);

    await expect(resolve(trigger, { 'dd.portainer.endpoint-id': label })).rejects.toThrow(
      'Portainer endpoint label dd.portainer.endpoint-id must be a positive integer',
    );
  });

  test.each([
    [1, 'reports type 1'],
    [undefined, 'reports type unknown'],
  ])('names the type of a stack with type %s', async (type, reported) => {
    const trigger = makeTrigger();
    mockStacks(trigger, [{ ...STACK, Type: type }]);

    await expect(resolve(trigger)).rejects.toThrow(
      `Portainer stack 12 is not a standalone Compose stack: the Portainer stack list ${reported}. Swarm and Kubernetes stacks are not supported because their nodes pull the image themselves.`,
    );
  });

  test.each([
    { WorkflowID: 0 },
    { GitConfig: null },
    { AutoUpdate: null },
    { CurrentDeploymentInfo: null },
  ])('treats %o as a file-backed stack', async (fields) => {
    const trigger = makeTrigger();
    mockStacks(trigger, [{ ...STACK, ...fields }]);

    await expect(resolve(trigger)).resolves.toMatchObject({ stack: { Id: 12 } });
  });

  test.each([
    { WorkflowID: 3 },
    { GitConfig: {} },
    { AutoUpdate: {} },
    { CurrentDeploymentInfo: {} },
  ])('treats %o as a Git-backed stack', async (fields) => {
    const trigger = makeTrigger();
    mockStacks(trigger, [{ ...STACK, ...fields }]);

    await expect(resolve(trigger)).rejects.toThrow(
      'Git-backed Portainer stacks cannot be updated through the file-stack API',
    );
  });
});

describe('image normalizing', () => {
  test.each([
    ['nginx', 'docker.io/library/nginx'],
    [' nginx:1 ', 'docker.io/library/nginx'],
    ['my.image:1', 'docker.io/library/my.image'],
    ['ghcr.io/app:1', 'ghcr.io/app'],
  ])('reads the repository of "%s"', (image, repository) => {
    expect(testable_normalizeImageRepository(image)).toBe(repository);
  });

  test.each([
    ['nginx', 'docker.io/library/nginx:latest'],
    ['repo/image:1', 'docker.io/repo/image:1'],
    ['repo/image:1 @sha256:abc', 'docker.io/repo/image:1'],
    ['repo/image:1@ @sha256:abc', undefined],
  ])('reads the reference of "%s"', (image, reference) => {
    expect(testable_normalizeImageReference(image)).toBe(reference);
  });

  test('adds the implicit tag after a registry port', () => {
    expect(testable_normalizeImplicitLatest('registry:5000/app')).toBe('registry:5000/app:latest');
  });

  test.each([
    ['app:1.2', undefined],
    ['app:1@   ', undefined],
    ['app@sha256:abc', undefined],
    ['app:1 @sha256:abc', '1@sha256:abc'],
  ])('reads the pinned tag value of "%s"', (identity, value) => {
    expect(testable_extractPinnedTagValue(identity)).toBe(value);
  });
});

describe('Compose tag variable', () => {
  test.each([
    ['app:${TAG} ', 'TAG'],
    ['app:${1TAG}', undefined],
    ['app:${TAG!}', undefined],
    ['app:${TAG.-1}', undefined],
    ['app:${TAG:-${A!}}', undefined],
    ['app:${TAG:-1', undefined],
    ['app:${TAG}-alpine', undefined],
    ['app:xxTAG}', undefined],
    ['${IMAGE}', undefined],
  ])('reads "%s"', (image, variable) => {
    expect(testable_extractTagVariable(image)).toBe(variable);
  });
});

describe('compose file checks', () => {
  test('treats missing services as having nothing to update', () => {
    expect(testable_getServiceImage({}, 'app')).toBeUndefined();
    expect(testable_getServiceImage({ services: {} }, 'app')).toBeUndefined();
    expect(testable_getServiceKey({}, makeContainer())).toBeUndefined();
    expect(() => testable_validateComposePullPolicy({}, 'app', 'app:1')).not.toThrow();
  });

  test.each([
    ['no labels', undefined],
    ['only a project label', { 'com.docker.compose.project': 'p' }],
    ['a blank project', { 'com.docker.compose.project': ' ', 'com.docker.compose.service': 'app' }],
    ['a blank service', { 'com.docker.compose.project': 'p', 'com.docker.compose.service': '  ' }],
  ])('finds no service for a container with %s', (_name, labels) => {
    const compose = { services: { app: { image: 'app:1' }, '  ': { image: 'app:1' } } };

    expect(testable_getServiceKey(compose, { labels })).toBeUndefined();
  });

  test('refuses pull_policy always on a versioned tag', () => {
    const compose = { services: { app: { pull_policy: 'always' } } };

    expect(() => testable_validateComposePullPolicy(compose, 'app', 'repo/app:1.2')).toThrow(
      'Portainer service app has unsafe Compose pull_policy always',
    );
  });

  test('has no project paths without labels', () => {
    expect(testable_getComposeProjectPaths()).toEqual(new Set());
  });

  test('has no target tag without update or result data', () => {
    expect(testable_getTargetTag({})).toBeUndefined();
    expect(testable_getTargetTag({ updateKind: {}, result: {} })).toBeUndefined();
  });
});

describe('env mode variable ownership', () => {
  const ownershipError =
    'Portainer env variable PIHOLE_TAG must be referenced only by the selected service image tag';

  function resolveCompose(compose: unknown, labels: Record<string, string> = {}) {
    const trigger = makeTrigger();
    vi.spyOn(trigger, 'resolvePortainerStack').mockResolvedValue({
      stack: { Id: 12, Env: [] },
      stackFileContent: JSON.stringify(compose),
    } as never);
    return trigger.resolvePortainerUpdate(makeContainer(labels), 'pihole/pihole:2026.07.2');
  }

  function composeWith(extra: Record<string, unknown>, image = 'pihole/pihole:${PIHOLE_TAG}') {
    return { services: { pihole: { image, ...extra } } };
  }

  test.each([
    '${OTHER:+x}',
    '${OTHER:?x}',
    '${OTHER-x}',
    '${OTHER+x}',
    '${OTHER?x}',
    '${OTHER:-xPIHOLE_TAG}',
    '${OTHER:-pa$$}',
    '${OTHER:-$HOME}',
    '$OTHER',
  ])('allows the unrelated value %s', async (value) => {
    await expect(resolveCompose(composeWith({ hostname: value }))).resolves.toMatchObject({
      mode: 'env',
      versionVar: 'PIHOLE_TAG',
      updatedEnv: [{ name: 'PIHOLE_TAG', value: '2026.07.2' }],
    });
  });

  test.each(['${OTHER:-$PIHOLE_TAG}', '${OTHER:-$$$PIHOLE_TAG}', '$$$PIHOLE_TAG', '${OTHER!}'])(
    'refuses the value %s',
    async (value) => {
      await expect(resolveCompose(composeWith({ hostname: value }))).rejects.toThrow(
        ownershipError,
      );
    },
  );

  test('allows lists and empty entries elsewhere in the file', async () => {
    const compose = {
      ...composeWith({ command: ['serve', '--port'] }),
      volumes: { data: null },
    };

    await expect(resolveCompose(compose)).resolves.toMatchObject({ mode: 'env' });
  });

  test('refuses a labelled variable that only supplies a fallback for the tag', async () => {
    const compose = composeWith({}, 'pihole/pihole:${PIHOLE_TAG:-${FALLBACK_TAG}}');

    await expect(
      resolveCompose(compose, { 'dd.portainer.version-var': 'FALLBACK_TAG' }),
    ).rejects.toThrow(
      'Portainer env variable FALLBACK_TAG must be referenced only by the selected service image tag',
    );
  });

  test('names interpolation in the image repository as unsupported', async () => {
    const compose = composeWith({}, 'pihole/pihole${SUFFIX}:${PIHOLE_TAG}');

    await expect(resolveCompose(compose)).rejects.toThrow(
      'Portainer service image contains unsupported Compose interpolation',
    );
  });
});

describe('service containers', () => {
  const labels = {
    'com.docker.compose.project': 'pihole',
    'com.docker.compose.service': 'pihole',
  };
  const resolved = {
    service: 'pihole',
    targetImage: 'pihole/pihole:2026.07.2',
    targetImageId: 'sha256:new',
  } as never;
  const item = {
    State: 'running',
    Image: 'pihole/pihole:2026.07.2',
    ImageID: 'sha256:new',
    Labels: labels,
  };

  test.each([
    ['on the target image', {}, true],
    ['of another service', { Labels: { ...labels, 'com.docker.compose.service': 'db' } }, false],
    ['of another project', { Labels: { ...labels, 'com.docker.compose.project': 'db' } }, false],
    ['without a state', { State: undefined }, false],
    ['that exited', { State: 'exited' }, false],
    ['on another image reference', { Image: 'pihole/pihole:2026.05.0' }, false],
    ['on another image ID', { ImageID: 'sha256:old' }, false],
  ])('verifies a container %s', (_name, overrides, expected) => {
    expect(testable_isTargetServiceContainer({ ...item, ...overrides }, { labels }, resolved)).toBe(
      expected,
    );
  });

  test('verifies by service alone when the watched container has no labels', () => {
    expect(testable_isTargetServiceContainer(item, {}, resolved)).toBe(true);
  });

  test.each([
    ['another service', { ...labels, 'com.docker.compose.service': 'db' }, { labels }],
    ['another project', { ...labels, 'com.docker.compose.project': 'db' }, { labels }],
    ['a watched container without labels', labels, {}],
  ])('does not match %s', (_name, itemLabels, container) => {
    expect(testable_isMatchingServiceContainer({ Labels: itemLabels }, container, resolved)).toBe(
      false,
    );
  });
});

describe('redeploy verification', () => {
  const resolved = {
    mode: 'compose',
    stack: { Id: 12, Name: 'pihole' },
    service: 'pihole',
    targetImage: 'pihole/pihole:2026.07.2',
    targetImageId: 'sha256:new',
  } as never;
  const timeoutMessage =
    'Timed out waiting for Portainer stack pihole service pihole to use pihole/pihole:2026.07.2';

  function summary(overrides: Record<string, unknown> = {}) {
    return {
      State: 'running',
      Image: 'pihole/pihole:2026.07.2',
      ImageID: 'sha256:new',
      Labels: {
        'com.docker.compose.project': 'pihole',
        'com.docker.compose.service': 'pihole',
      },
      ...overrides,
    };
  }

  function wait(dockerApi: unknown, redeployTimeout = 2000) {
    const trigger = makeTrigger();
    trigger.configuration.redeployTimeout = redeployTimeout;
    return trigger.waitForPortainerRedeploy(
      dockerApi as never,
      makeContainer(),
      resolved,
      trigger.log,
    );
  }

  async function expectTimeout(dockerApi: unknown) {
    vi.useFakeTimers();
    const rejected = expect(wait(dockerApi)).rejects.toThrow(timeoutMessage);
    await vi.advanceTimersByTimeAsync(2000);
    await rejected;
  }

  test('lists all containers once per interval and stops at the deadline', async () => {
    const listContainers = vi.fn().mockResolvedValue([]);

    await expectTimeout({ listContainers });

    expect(listContainers.mock.calls).toEqual([[{ all: true }]]);
  });

  test('waits while any running replica is still on the old image', async () => {
    const old = summary({ Image: 'pihole/pihole:2026.05.0', ImageID: 'sha256:old' });

    await expectTimeout({ listContainers: vi.fn().mockResolvedValue([summary(), old]) });
  });

  test('accepts a replica that Docker reports without a name', async () => {
    const listContainers = vi.fn().mockResolvedValue([summary({ Names: [] })]);

    await expect(wait({ listContainers })).resolves.toBeUndefined();
  });

  test('needs a Docker client that can list containers', async () => {
    await expect(wait({})).rejects.toThrow(
      'Unable to verify Portainer redeploy because Docker listContainers is unavailable',
    );
  });

  test('needs a Docker client that can inspect images', async () => {
    await expect(makeTrigger().capturePulledImageId({} as never, 'app:1')).rejects.toThrow(
      'Unable to verify pulled image because Docker getImage is unavailable',
    );
  });
});

describe('recovery descriptor', () => {
  test.each([
    ['an empty service', { service: '' }, 'service'],
    ['an empty field under an unknown mode', { mode: 'other', field: '' }, 'mode, field'],
    ['a short field under an unknown mode', { mode: 'other', field: 'abc' }, 'mode'],
    ['an env field without its prefix', { mode: 'env', field: 'PIHOLE_TAG' }, 'field'],
    ['no original image', { originalImage: undefined }, 'originalImage'],
    ['an empty original image', { originalImage: '' }, 'originalImage'],
    ['an empty original image ID', { originalImageId: '' }, 'originalImageId'],
    ['no target image', { targetImage: undefined }, 'targetImage'],
    ['an empty target image', { targetImage: '' }, 'targetImage'],
    ['an empty target image ID', { targetImageId: '' }, 'targetImageId'],
    ['a fractional replica count', { runningReplicas: 1.5 }, 'runningReplicas'],
    ['no replicas', { runningReplicas: 0 }, 'runningReplicas'],
  ])('is refused with %s', async (_name, overrides, fields) => {
    const trigger = makeTrigger();
    mockPendingRecoveryOperation(makeRecoveryDescriptor(overrides));

    await expect(
      trigger.reconcileInProgressContainerUpdateOperation({}, makeContainer(), trigger.log),
    ).rejects.toMatchObject({
      message: `Portainer recovery descriptor is invalid for operation portainer-operation: missing or malformed ${fields}`,
      recoveryUnresolved: true,
    });
  });

  test('removes only the variable that was absent before the update when restoring', async () => {
    const trigger = makeTrigger();
    mockPendingRecoveryOperation(
      makeRecoveryDescriptor({
        mode: 'env',
        field: 'env:PIHOLE_TAG',
        originalValue: null,
        targetValue: '2026.07.2',
      }),
      'portainer-restore',
    );
    const stack = {
      ...STACK,
      Env: [
        { name: 'TZ', value: 'UTC' },
        { name: 'PIHOLE_TAG', value: '2026.07.2' },
      ],
    };
    const stackFile = 'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n';
    vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue(stack as never);
    vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(stackFile);
    vi.spyOn(trigger, 'verifyRecoveryEndpointIdentity').mockResolvedValue(undefined);
    const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
    vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
    vi.spyOn(updateOperationStore, 'markOperationTerminal').mockReturnValue(undefined);
    const dockerApi = {
      listContainers: vi.fn().mockResolvedValue([
        {
          Id: 'container-id',
          State: 'running',
          Image: 'pihole/pihole:2026.05.0',
          ImageID: 'sha256:old',
          Labels: makeContainer().labels,
        },
      ]),
    };

    await trigger.reconcileInProgressContainerUpdateOperation(
      dockerApi,
      makeContainer(),
      trigger.log,
    );

    expect(redeploy.mock.calls).toEqual([[stack, stackFile, [{ name: 'TZ', value: 'UTC' }]]]);
  });
});
