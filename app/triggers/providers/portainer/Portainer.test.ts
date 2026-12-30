import * as store from '../../../store/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import DockerBase from '../docker/Docker.js';
import Portainer, {
  testable_extractPinnedTagValue,
  testable_extractTagVariable,
  testable_getComposeConfigFiles,
  testable_getComposeProjectPaths,
  testable_getServiceImage,
  testable_getServiceKey,
  testable_getTargetTag,
  testable_isMatchingServiceContainer,
  testable_isTargetServiceContainer,
  testable_normalizeImageReference,
  testable_normalizeImageRepository,
  testable_normalizeImplicitLatest,
  testable_normalizePath,
  testable_upsertStackEnv,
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

// Image A is what the pull put on disk and what the gate scans. Image B is what
// the mutable tag resolves to after it moves.
const IMAGE_A_DIGEST = `sha256:${'a'.repeat(64)}`;
const IMAGE_A_ID = `sha256:${'b'.repeat(64)}`;
const IMAGE_B_DIGEST = `sha256:${'d'.repeat(64)}`;
const IMAGE_B_ID = `sha256:${'c'.repeat(64)}`;
const ORIGINAL_IMAGE_ID = `sha256:${'e'.repeat(64)}`;

function createSecurityConfiguration(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    scanner: 'trivy',
    blockSeverities: ['CRITICAL', 'HIGH'],
    trivy: { server: '', command: 'trivy', timeout: 120000 },
    signature: {
      verify: false,
      cosign: { command: 'cosign', timeout: 60000, key: '', identity: '', issuer: '' },
    },
    sbom: { enabled: false, formats: ['spdx-json'] },
    ...overrides,
  };
}

function makeTrigger(options: { skipEndpointVerification?: boolean } = {}) {
  // Security is off unless a test opts in, so the inherited identity binding
  // reports policy `disabled` and leaves the rest of these tests untouched.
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

// A stack Portainer still reports as the watched container's standalone, file-backed stack.
const BOUND_RECOVERY_STACK = {
  Id: 12,
  Type: 2,
  Name: 'pihole',
  EndpointId: 1,
  ProjectPath: '/data/compose/12',
};

function makeRunningSummaries() {
  return [
    {
      Id: 'container-id',
      State: 'running',
      ImageID: 'sha256:old',
      Image: 'pihole/pihole:2026.05.0',
      Labels: {
        'com.docker.compose.project': 'pihole',
        'com.docker.compose.service': 'pihole',
      },
    },
  ];
}

function makeContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'container-id',
    name: 'pihole',
    watcher: 'local',
    labels: {
      'com.docker.compose.project': 'pihole',
      'com.docker.compose.project.working_dir': '/data/compose/12',
      'com.docker.compose.project.config_files': 'docker-compose.yml',
      'com.docker.compose.service': 'pihole',
    },
    image: {
      name: 'pihole/pihole',
      registry: { name: 'hub' },
      tag: { value: '2026.05.0' },
    },
    result: {
      tag: '2026.07.2',
    },
    updateKind: {
      kind: 'tag',
      localValue: '2026.05.0',
      remoteValue: '2026.07.2',
    },
    ...overrides,
  };
}

test('extractTagVariable detects a compose tag variable with fallback', () => {
  expect(testable_extractTagVariable('pihole/pihole:${PIHOLE_TAG:-2026.05.0}')).toBe('PIHOLE_TAG');
  expect(testable_extractTagVariable('registry:5000/app:${APP_TAG}')).toBe('APP_TAG');
  expect(testable_extractTagVariable('pihole/pihole:2026.05.0')).toBeUndefined();
  expect(testable_extractTagVariable(undefined)).toBeUndefined();
  expect(testable_extractTagVariable('pihole/pihole@sha256:abc')).toBeUndefined();
  expect(testable_extractTagVariable('pihole/pihole')).toBeUndefined();
});

test('extractPinnedTagValue reduces a bound identity to the tag half of an env-mode image', () => {
  expect(testable_extractPinnedTagValue(`pihole/pihole:2026.07.2@${IMAGE_A_DIGEST}`)).toBe(
    `2026.07.2@${IMAGE_A_DIGEST}`,
  );
  expect(testable_extractPinnedTagValue(`registry:5000/app:1.2.3@${IMAGE_A_DIGEST}`)).toBe(
    `1.2.3@${IMAGE_A_DIGEST}`,
  );
  // A bare RepoDigest carries no tag of its own, so there is nothing an env
  // variable that renders the tag could be set to.
  expect(testable_extractPinnedTagValue(`pihole/pihole@${IMAGE_A_DIGEST}`)).toBeUndefined();
  expect(testable_extractPinnedTagValue(`@${IMAGE_A_DIGEST}`)).toBeUndefined();
  expect(testable_extractPinnedTagValue('pihole/pihole:2026.07.2@')).toBeUndefined();
});

test('Portainer defaults to HTTPS and normalizes the allowHttp alias', () => {
  const trigger = new Portainer();
  const secure = trigger.validateConfiguration({ url: 'https://portainer.lan', apikey: 'secret' });
  expect(secure.allowHttp).toBe(false);
  expect(() =>
    trigger.validateConfiguration({ url: 'http://portainer.lan', apikey: 'secret' }),
  ).toThrow();
  const internal = trigger.validateConfiguration({
    url: 'http://portainer.lan',
    apikey: 'secret',
    allowhttp: true,
  });
  expect(internal.allowHttp).toBe(true);
  expect(secure).not.toHaveProperty('pullImage');
  expect(() =>
    trigger.validateConfiguration({
      url: 'https://portainer.lan',
      apikey: 'secret',
      pullimage: true,
    }),
  ).toThrow();
});

test.each(['allowHttp', 'allowhttp'])('%s accepts environment-style HTTP opt-in', (key) => {
  const trigger = new Portainer();
  const configuration = trigger.validateConfiguration({
    url: 'http://portainer.lan:9000',
    apikey: 'secret',
    [key]: 'true',
  });
  expect(configuration.allowHttp).toBe(true);
  trigger.configuration = configuration;
  expect(trigger.getPortainerUrl()).toBe('http://portainer.lan:9000');
});

test.each(['allowHttp', 'allowhttp'])('%s keeps HTTP opt-in explicit', (key) => {
  const trigger = new Portainer();
  for (const value of [false, 'false', undefined, '', 'invalid']) {
    expect(() =>
      trigger.validateConfiguration({
        url: 'http://portainer.lan:9000',
        apikey: 'secret',
        [key]: value,
      }),
    ).toThrow();
  }
  const secure = trigger.validateConfiguration({
    url: 'https://portainer.lan:9443',
    apikey: 'secret',
    [key]: 'false',
  });
  expect(secure.allowHttp).toBe(false);
});

test('Portainer rejects malformed endpoint labels and direct HTTP use', async () => {
  const trigger = makeTrigger();
  await expect(
    trigger.resolvePortainerStack(
      makeContainer({ labels: { ...makeContainer().labels, 'dd.portainer.endpoint-id': 'abc' } }),
    ),
  ).rejects.toThrow('positive integer');
  trigger.configuration.allowHttp = false;
  expect(() => trigger.getPortainerUrl()).toThrow('allowHttp');
  trigger.configuration.redeployTimeout = 0;
  await expect(
    trigger.waitForPortainerRedeploy(
      { listContainers: vi.fn() },
      makeContainer(),
      makeResolvedUpdate(),
      trigger.log,
    ),
  ).rejects.toThrow('positive timeout');
});

test('getComposeProjectPaths resolves relative compose config files from working dir', () => {
  expect([
    ...testable_getComposeProjectPaths({
      'com.docker.compose.project.working_dir': '/data/compose/12',
      'com.docker.compose.project.config_files': 'docker-compose.yml,override.yml',
    }),
  ]).toEqual(['/data/compose/12']);
});

test('compose path helpers handle absent, absolute, and relative labels', () => {
  expect(testable_normalizePath(undefined)).toBeNull();
  expect(testable_normalizePath('   ')).toBeNull();
  expect(testable_normalizePath('/data/compose/../stack')).toBe('/data/stack');
  expect(testable_getComposeConfigFiles()).toEqual([]);
  expect(
    testable_getComposeConfigFiles({
      'com.docker.compose.project.config_files': '/tmp/compose.yml, override.yml',
    }),
  ).toEqual(['/tmp/compose.yml', 'override.yml']);
  expect(
    testable_getComposeConfigFiles({
      'com.docker.compose.project.config_files': 'one.yml,, two.yml',
    }),
  ).toEqual(['one.yml', 'two.yml']);
  expect(
    testable_getComposeProjectPaths({
      'com.docker.compose.project.config_files': '/tmp/compose.yml',
    }),
  ).toEqual(new Set(['/tmp']));
});

test('image and service helpers reject ambiguous or incomplete identity', () => {
  expect(testable_normalizeImplicitLatest(undefined)).toBeUndefined();
  expect(testable_normalizeImplicitLatest('repo/image@sha256:abc')).toBe('repo/image@sha256:abc');
  expect(testable_normalizeImplicitLatest('repo/image:stable')).toBe('repo/image:stable');
  expect(testable_normalizeImplicitLatest('repo/image')).toBe('repo/image:latest');
  expect(testable_normalizeImplicitLatest('/')).toBe('/:latest');
  const compose = { services: { app: { image: 'repo/image' }, empty: {}, scalar: 'bad' } };
  expect(
    testable_getServiceKey(compose, {
      labels: { 'com.docker.compose.project': 'demo', 'com.docker.compose.service': 'app' },
    }),
  ).toBe('app');
  expect(
    testable_getServiceKey(compose, {
      labels: { 'com.docker.compose.service': 'app' },
    }),
  ).toBeUndefined();
  expect(
    testable_getServiceKey(compose, {
      labels: { 'com.docker.compose.project': 'demo', 'com.docker.compose.service': 'missing' },
    }),
  ).toBeUndefined();
  expect(testable_getServiceImage(compose, 'empty')).toBeUndefined();
  expect(testable_getServiceImage(compose, 'scalar')).toBeUndefined();
  expect(testable_getServiceImage({ services: { app: { image: 3 } } }, 'app')).toBeUndefined();
  expect(testable_normalizeImageRepository(undefined)).toBeUndefined();
  expect(testable_normalizeImageRepository('/')).toBeUndefined();
  expect(testable_normalizeImageRepository('registry:5000/team/app:1')).toBe(
    'registry:5000/team/app',
  );
  expect(testable_normalizeImageRepository('docker.io/library/nginx:1')).toBe(
    'docker.io/library/nginx',
  );
  expect(testable_normalizeImageRepository('nginx:1')).toBe('docker.io/library/nginx');
  expect(testable_normalizeImageRepository('library/nginx:1')).toBe('docker.io/library/nginx');
  expect(testable_normalizeImageRepository('index.docker.io/nginx:1')).toBe(
    'docker.io/library/nginx',
  );
  expect(testable_normalizeImageRepository('registry-1.docker.io/library/nginx:1')).toBe(
    'docker.io/library/nginx',
  );
  expect(testable_normalizeImageRepository('ghcr.io/library/nginx:1')).toBe(
    'ghcr.io/library/nginx',
  );
  expect(testable_normalizeImageRepository('quay.io/library/nginx:1')).toBe(
    'quay.io/library/nginx',
  );
  expect(testable_normalizeImageRepository('localhost/library/nginx:1')).toBe(
    'localhost/library/nginx',
  );
  expect(testable_normalizeImageRepository('${REPO}/app:1')).toBeUndefined();
  expect(testable_normalizeImageReference(undefined)).toBeUndefined();
  expect(testable_normalizeImageReference('/')).toBeUndefined();
  // A digest is ignored rather than folded into the identity, so a pinned
  // `repo:tag@sha256:...` reference and its plain `repo:tag` name the same
  // original image across an update cycle.
  expect(testable_normalizeImageReference('repo/image@sha256:ABC')).toBe(
    'docker.io/repo/image:latest',
  );
  expect(testable_normalizeImageReference('repo/image:1@sha256:ABC')).toBe(
    testable_normalizeImageReference('repo/image:1'),
  );
  expect(testable_normalizeImageReference('repo/image@')).toBeUndefined();
  expect(testable_normalizeImageReference('repo/image')).toBe('docker.io/repo/image:latest');
  expect(testable_normalizeImageReference('repo/image:$TAG')).toBeUndefined();
  expect(
    testable_validateComposePullPolicy({ services: { scalar: 'bad' } }, 'scalar', 'repo/image:1'),
  ).toBeUndefined();
  expect(() =>
    testable_validateComposePullPolicy(
      { services: { app: { image: 'repo/image:latest', pull_policy: 'missing' } } },
      'app',
      'repo/image:latest',
    ),
  ).toThrow('pull_policy');
});

test('replica identity requires exact project, service, running state, and image', () => {
  const resolved = { ...makeContainer(), service: 'app', targetImage: 'repo/app:latest' } as any;
  const container = { labels: { 'com.docker.compose.project': 'demo' } };
  expect(testable_isMatchingServiceContainer({ Labels: {} }, container, resolved)).toBe(false);
  expect(testable_isMatchingServiceContainer({}, container, resolved)).toBe(false);
  expect(testable_isTargetServiceContainer({}, container, resolved)).toBe(false);
  expect(
    testable_isTargetServiceContainer(
      {
        State: 'running',
        Image: 'repo/app:latest',
        ImageID: 'sha256:wrong',
        Labels: { 'com.docker.compose.project': 'demo', 'com.docker.compose.service': 'app' },
      },
      container,
      { ...resolved, targetImageId: 'sha256:right' },
    ),
  ).toBe(false);
  expect(
    testable_isTargetServiceContainer(
      {
        State: 'running',
        Image: 'repo/app:latest',
        ImageID: 'sha256:right',
        Labels: { 'com.docker.compose.project': 'demo', 'com.docker.compose.service': 'app' },
      },
      container,
      { ...resolved, targetImageId: 'sha256:right' },
    ),
  ).toBe(true);
  expect(
    testable_isTargetServiceContainer(
      {
        State: 'running',
        Image: 'repo/app:latest',
        Labels: { 'com.docker.compose.service': 'other' },
      },
      container,
      resolved,
    ),
  ).toBe(false);
  expect(
    testable_isTargetServiceContainer(
      {
        State: 'running',
        Image: 'repo/app:latest',
        Labels: { 'com.docker.compose.project': 'other', 'com.docker.compose.service': 'app' },
      },
      container,
      resolved,
    ),
  ).toBe(false);
  expect(
    testable_isTargetServiceContainer(
      {
        State: 'exited',
        Image: 'repo/app:latest',
        Labels: { 'com.docker.compose.project': 'demo', 'com.docker.compose.service': 'app' },
      },
      container,
      resolved,
    ),
  ).toBe(false);
});

test('upsertStackEnv replaces the configured version variable', () => {
  expect(
    testable_upsertStackEnv(
      [
        { name: 'APP_TAG', value: '1.0.0' },
        { name: 'OTHER', value: 'stable' },
      ],
      'APP_TAG',
      '1.1.0',
    ),
  ).toEqual([
    { name: 'OTHER', value: 'stable' },
    { name: 'APP_TAG', value: '1.1.0' },
  ]);
});

test('target tag helper prefers remote tags and rejects blank values', () => {
  expect(testable_getTargetTag({ updateKind: { remoteValue: '2.0.0' } })).toBe('2.0.0');
  expect(
    testable_getTargetTag({ updateKind: { remoteValue: ' ' }, result: { tag: '1.0.0' } }),
  ).toBe('1.0.0');
  expect(
    testable_getTargetTag({ updateKind: { remoteValue: '' }, result: { tag: ' ' } }),
  ).toBeUndefined();
  expect(testable_upsertStackEnv(undefined, 'APP_TAG', '1.0.0')).toEqual([
    { name: 'APP_TAG', value: '1.0.0' },
  ]);
});

test('resolvePortainerUpdate auto mode updates stack env when image tag uses a variable', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    {
      Id: 12,
      Type: 2,
      Name: 'pihole',
      EndpointId: 1,
      ProjectPath: '/data/compose/12',
    },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 1,
    ProjectPath: '/data/compose/12',
    Env: [{ name: 'PIHOLE_TAG', value: '2026.05.0' }],
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    [
      'services:',
      '  pihole:',
      '    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}',
      '    command: echo $$PIHOLE_TAG',
      '    healthcheck: ${OTHER_TAG:-$$PIHOLE_TAG}',
      '',
    ].join('\n'),
  );

  const update = await trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2026.07.2');

  expect(update.mode).toBe('env');
  expect(update.versionVar).toBe('PIHOLE_TAG');
  expect(update.updatedStackFileContent).toContain('${PIHOLE_TAG:-2026.05.0}');
  expect(update.updatedEnv).toEqual([{ name: 'PIHOLE_TAG', value: '2026.07.2' }]);
});

test('resolvePortainerUpdate env mode allows a selected image variable with a nested fallback', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 1,
    ProjectPath: '/data/compose/12',
    Env: [{ name: 'PIHOLE_TAG', value: '2026.05.0' }],
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-${DEFAULT_TAG:-2026.05.0}}',
  );

  const update = await trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2026.07.2');

  expect(update.mode).toBe('env');
  expect(update.versionVar).toBe('PIHOLE_TAG');
});

test.each([
  [
    'a sibling service image',
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n  other:\n    image: other/image:${PIHOLE_TAG}',
  ],
  [
    'a nested sibling service image fallback',
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n  other:\n    image: other/image:${OTHER_TAG:-${PIHOLE_TAG}}',
  ],
  [
    'a deeply nested sibling service image replacement',
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n  other:\n    image: other/image:${OTHER_TAG:+${OTHER_DEFAULT?${PIHOLE_TAG}}}',
  ],
  [
    'a nested sibling service image with a bare fallback reference',
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n  other:\n    image: other/image:${OTHER_TAG:-$PIHOLE_TAG}',
  ],
  [
    'a malformed nested sibling service image interpolation',
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n  other:\n    image: other/image:${OTHER_TAG:-${PIHOLE_TAG}',
  ],
  [
    'an invalid nested sibling service image interpolation',
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n  other:\n    image: other/image:${OTHER_TAG:-${}}',
  ],
  [
    'an unsupported nested sibling service image operator',
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n  other:\n    image: other/image:${OTHER_TAG:$PIHOLE_TAG}',
  ],
  [
    'a non-image service value',
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n    command:\n      - echo\n      - $PIHOLE_TAG\n    deploy:\n      replicas: 1',
  ],
  [
    'a top-level value',
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\nx-version: ${PIHOLE_TAG}\nx-other: ${OTHER}',
  ],
  [
    'a nested non-image service value',
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n    command:\n      - ${OTHER_TAG:-${PIHOLE_TAG}}\n      - ${OTHER_TAG:-$}\n      - $PIHOLE_TAG\n      - $OTHER_DEFAULT\n      - $',
  ],
])(
  'resolvePortainerUpdate env mode rejects a variable also referenced by %s',
  async (_label, stackFile) => {
    const trigger = makeTrigger();
    vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
      { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
    ]);
    vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
      Id: 12,
      Type: 2,
      Name: 'pihole',
      EndpointId: 1,
      ProjectPath: '/data/compose/12',
      Env: [{ name: 'PIHOLE_TAG', value: '2026.05.0' }],
    });
    vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(stackFile);

    await expect(
      trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2026.07.2'),
    ).rejects.toThrow('must be referenced only by the selected service image tag');
  },
);

test('resolvePortainerUpdate env mode rejects a label variable that is not the selected image tag variable', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 1,
    ProjectPath: '/data/compose/12',
    Env: [{ name: 'PIHOLE_TAG', value: '2026.05.0' }],
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:2026.05.0',
  );
  await expect(
    trigger.resolvePortainerUpdate(
      makeContainer({
        labels: {
          ...makeContainer().labels,
          'dd.portainer.update-mode': 'env',
          'dd.portainer.version-var': 'PIHOLE_TAG',
        },
      }),
      'pihole/pihole:2026.07.2',
    ),
  ).rejects.toThrow('must be referenced only by the selected service image tag');
});

test('resolvePortainerUpdate auto mode patches stack file when image tag is hardcoded', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    {
      Id: 13,
      Type: 2,
      Name: 'gitlab',
      EndpointId: 1,
      ProjectPath: '/data/compose/13',
    },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 13,
    Type: 2,
    Name: 'gitlab',
    EndpointId: 1,
    ProjectPath: '/data/compose/13',
    Env: [],
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    ['services:', '  runner:', '    image: gitlab/gitlab-runner:v19.0.0', ''].join('\n'),
  );

  const update = await trigger.resolvePortainerUpdate(
    makeContainer({
      name: 'gitlab-runner',
      labels: {
        'com.docker.compose.project': 'gitlab',
        'com.docker.compose.project.working_dir': '/data/compose/13',
        'com.docker.compose.project.config_files': 'docker-compose.yml',
        'com.docker.compose.service': 'runner',
      },
      image: {
        name: 'gitlab/gitlab-runner',
        registry: { name: 'hub' },
        tag: { value: 'v19.0.0' },
      },
      updateKind: {
        kind: 'tag',
        localValue: 'v19.0.0',
        remoteValue: 'v19.3.1',
      },
    }),
    'gitlab/gitlab-runner:v19.3.1',
  );

  expect(update.mode).toBe('compose');
  expect(update.updatedStackFileContent).toContain('image: gitlab/gitlab-runner:v19.3.1');
});

test('redeployPortainerStack sends the Portainer stack update payload', async () => {
  const trigger = makeTrigger();
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: vi.fn().mockResolvedValue({}),
  });
  vi.stubGlobal('fetch', fetchMock);

  await trigger.redeployPortainerStack({ Id: 12, Name: 'pihole', EndpointId: 1 }, 'services: {}', [
    { name: 'PIHOLE_TAG', value: '2026.07.2' },
  ]);

  expect(fetchMock).toHaveBeenCalledWith('http://portainer.lan/api/stacks/12?endpointId=1', {
    method: 'PUT',
    redirect: 'error',
    signal: expect.any(AbortSignal),
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': 'secret',
    },
    body: JSON.stringify({
      stackFileContent: 'services: {}',
      env: [{ name: 'PIHOLE_TAG', value: '2026.07.2' }],
      prune: false,
      pullImage: false,
    }),
  });

  vi.unstubAllGlobals();
});

test('waitForPortainerRedeploy resolves when the compose service reaches the target image', async () => {
  const trigger = makeTrigger();
  const dockerApi = {
    listContainers: vi
      .fn()
      .mockResolvedValueOnce([
        {
          Image: 'homeassistant/home-assistant:2026.7.1',
          Labels: {
            'com.docker.compose.project': 'openhab',
            'com.docker.compose.service': 'homeassistant',
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          Id: 'new-container-id',
          Names: ['/homeassistant'],
          State: 'running',
          ImageID: 'sha256:target',
          Image: 'homeassistant/home-assistant:2026.8.3',
          Labels: {
            'com.docker.compose.project': 'openhab',
            'com.docker.compose.service': 'homeassistant',
          },
        },
      ]),
  };
  const container = makeContainer({
    name: 'homeassistant',
    labels: {
      'com.docker.compose.project': 'openhab',
      'com.docker.compose.service': 'homeassistant',
    },
  });

  await trigger.waitForPortainerRedeploy(
    dockerApi,
    container,
    {
      mode: 'compose',
      stack: { Id: 2, Name: 'openhab', EndpointId: 1 },
      stackFileContent: '',
      service: 'homeassistant',
      targetImage: 'homeassistant/home-assistant:2026.8.3',
      targetImageId: 'sha256:target',
      updatedStackFileContent: '',
      updatedEnv: [],
    },
    trigger.log,
  );

  expect(dockerApi.listContainers).toHaveBeenCalledTimes(2);
});

test('waitForPortainerRedeploy rejects when Portainer never recreates the service', async () => {
  vi.useFakeTimers();
  const trigger = makeTrigger();
  trigger.configuration.redeployTimeout = 1;
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        Image: 'homeassistant/home-assistant:2026.7.1',
        Labels: {
          'com.docker.compose.project': 'openhab',
          'com.docker.compose.service': 'homeassistant',
        },
      },
    ]),
  };
  const container = makeContainer({
    name: 'homeassistant',
    labels: {
      'com.docker.compose.project': 'openhab',
      'com.docker.compose.service': 'homeassistant',
    },
  });

  const waitPromise = expect(
    trigger.waitForPortainerRedeploy(
      dockerApi,
      container,
      {
        mode: 'compose',
        stack: { Id: 2, Name: 'openhab', EndpointId: 1 },
        stackFileContent: '',
        service: 'homeassistant',
        targetImage: 'homeassistant/home-assistant:2026.8.3',
        updatedStackFileContent: '',
        updatedEnv: [],
      },
      trigger.log,
    ),
  ).rejects.toThrow(
    'Timed out waiting for Portainer stack openhab service homeassistant to use homeassistant/home-assistant:2026.8.3',
  );
  await vi.advanceTimersByTimeAsync(2000);
  await waitPromise;

  vi.useRealTimers();
});

test('resolvePortainerUpdate rejects digest updates before contacting Portainer', async () => {
  const trigger = makeTrigger();
  const container = makeContainer({ updateKind: { kind: 'digest' } });
  await expect(
    trigger.resolvePortainerUpdate(container, 'pihole/pihole:2026.07.2'),
  ).rejects.toThrow('Portainer provider only supports tag updates');
});

test('resolvePortainerUpdate requires compose project and service labels', async () => {
  const trigger = makeTrigger();
  await expect(
    trigger.resolvePortainerUpdate(
      makeContainer({
        labels: { 'com.docker.compose.project': 'pihole' },
      }),
      'pihole/pihole:2026.07.2',
    ),
  ).rejects.toThrow('compose project and service identity labels');
});

test('resolvePortainerStack filters endpoint and rejects ambiguous path matches', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
    { Id: 13, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
    { Id: 14, Type: 2, Name: 'pihole', EndpointId: 2, ProjectPath: '/data/compose/12' },
  ]);
  await expect(
    trigger.resolvePortainerStack(
      makeContainer({
        labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
          'com.docker.compose.project.working_dir': '/data/compose/12',
          'dd.portainer.endpoint-id': '1',
        },
      }),
    ),
  ).rejects.toThrow('unambiguous');
});

test('resolvePortainerStack rejects invalid and mismatched endpoint labels', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 2, ProjectPath: '/data/compose/12' },
  ]);
  const labels = {
    'com.docker.compose.project': 'pihole',
    'com.docker.compose.service': 'pihole',
    'com.docker.compose.project.working_dir': '/data/compose/12',
  };
  await expect(
    trigger.resolvePortainerStack(
      makeContainer({ labels: { ...labels, 'dd.portainer.endpoint-id': '0' } }),
    ),
  ).rejects.toThrow('positive integer');
  await expect(
    trigger.resolvePortainerStack(
      makeContainer({ labels: { ...labels, 'dd.portainer.endpoint-id': '1' } }),
    ),
  ).rejects.toThrow('Unable to resolve Portainer stack');
});

test('resolvePortainerStack never overwrites the stack endpoint', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 2, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 2,
    ProjectPath: '/data/compose/12',
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue('services: {}');
  const resolved = await trigger.resolvePortainerStack(
    makeContainer({
      labels: {
        'com.docker.compose.project': 'pihole',
        'com.docker.compose.service': 'pihole',
        'com.docker.compose.project.working_dir': '/data/compose/12',
        'dd.portainer.endpoint-id': '2',
      },
    }),
  );
  expect(resolved.stack.EndpointId).toBe(2);
});

test('resolvePortainerStack rejects explicit endpoint mismatch and falls back from a missing stack id', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 2, ProjectPath: '/data/compose/12' },
  ]);
  const baseLabels = {
    'com.docker.compose.project': 'pihole',
    'com.docker.compose.service': 'pihole',
    'com.docker.compose.project.working_dir': '/data/compose/12',
  };
  await expect(
    trigger.resolvePortainerStack(
      makeContainer({
        labels: { ...baseLabels, 'dd.portainer.stack-id': '12', 'dd.portainer.endpoint-id': '1' },
      }),
    ),
  ).rejects.toThrow('does not belong to endpoint 1');
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 2,
    ProjectPath: '/data/compose/12',
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue('services: {}');
  await expect(
    trigger.resolvePortainerStack(
      makeContainer({ labels: { ...baseLabels, 'dd.portainer.stack-id': '99' } }),
    ),
  ).resolves.toMatchObject({ stack: { Id: 12 } });
});

test('resolvePortainerStack uses an explicit stack id only after project and path binding', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 2, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 2,
    ProjectPath: '/data/compose/12',
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue('services: {}');
  await expect(
    trigger.resolvePortainerStack(
      makeContainer({
        labels: {
          ...makeContainer().labels,
          'dd.portainer.stack-id': '12',
        },
      }),
    ),
  ).resolves.toMatchObject({ stack: { Id: 12 } });
});

test.each([
  ['project name', { Name: 'other', ProjectPath: '/data/compose/12' }],
  ['project path', { Name: 'pihole', ProjectPath: '/data/compose/other' }],
])('resolvePortainerStack rejects explicit stack ids without %s binding', async (_label, stack) => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, EndpointId: 1, ...stack },
  ]);
  await expect(
    trigger.resolvePortainerStack(
      makeContainer({ labels: { ...makeContainer().labels, 'dd.portainer.stack-id': '12' } }),
    ),
  ).rejects.toThrow('Unable to resolve Portainer stack');
});

test('resolvePortainerStack safely falls back to the sole bound stack when an explicit id is stale', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 1,
    ProjectPath: '/data/compose/12',
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue('services: {}');
  await expect(
    trigger.resolvePortainerStack(
      makeContainer({ labels: { ...makeContainer().labels, 'dd.portainer.stack-id': '99' } }),
    ),
  ).resolves.toMatchObject({ stack: { Id: 12 } });
});

test.each([
  ['a Swarm stack', 1],
  ['a Kubernetes stack', 3],
  ['a stack with no declared type', undefined],
])('resolvePortainerStack refuses %s before fetching the stack file', async (_label, stackType) => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    {
      Id: 12,
      Name: 'pihole',
      EndpointId: 1,
      ProjectPath: '/data/compose/12',
      ...(stackType === undefined ? {} : { Type: stackType }),
    },
  ]);
  const details = vi
    .spyOn(trigger, 'getPortainerStack')
    .mockResolvedValue({ Id: 12, Type: 2, Name: 'pihole', EndpointId: 1 });
  const stackFile = vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue('services: {}');

  await expect(trigger.resolvePortainerStack(makeContainer())).rejects.toThrow(
    'is not a standalone Compose stack',
  );
  expect(details).not.toHaveBeenCalled();
  expect(stackFile).not.toHaveBeenCalled();
});

test.each([
  ['reports a Swarm type', { Type: 1 }],
  ['omits the type the stack list reported', {}],
])(
  'resolvePortainerStack refuses a stack whose detail response %s',
  async (_label, detailOverrides) => {
    const trigger = makeTrigger();
    vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
      { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
    ]);
    vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
      Id: 12,
      Name: 'pihole',
      EndpointId: 1,
      ProjectPath: '/data/compose/12',
      ...detailOverrides,
    });
    const stackFile = vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue('services: {}');

    await expect(trigger.resolvePortainerStack(makeContainer())).rejects.toThrow(
      'is not a standalone Compose stack',
    );
    expect(stackFile).not.toHaveBeenCalled();
  },
);

test.each([
  ['WorkflowID', { WorkflowID: 42 }],
  ['GitConfig', { GitConfig: {} }],
  ['legacy AutoUpdate', { AutoUpdate: { RepositoryURL: 'https://git.example/stack.git' } }],
  [
    'current deployment source',
    { CurrentDeploymentInfo: { RepositoryURL: 'https://git.example/stack.git' } },
  ],
])(
  'resolvePortainerStack rejects Git-backed stacks marked by %s before fetching the stack file',
  async (_label, marker) => {
    const trigger = makeTrigger();
    vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
      { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
    ]);
    vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
      Id: 12,
      Type: 2,
      Name: 'pihole',
      EndpointId: 1,
      ProjectPath: '/data/compose/12',
      ...marker,
    });
    const stackFile = vi.spyOn(trigger, 'getPortainerStackFile');
    await expect(trigger.resolvePortainerStack(makeContainer())).rejects.toThrow(
      'Git-backed Portainer stacks cannot be updated',
    );
    expect(stackFile).not.toHaveBeenCalled();
  },
);

test('resolvePortainerStack rejects endpoint mismatch returned by stack details', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ Id: 12, Type: 2, EndpointId: 2 });
  await expect(
    trigger.resolvePortainerStack(
      makeContainer({ labels: { ...makeContainer().labels, 'dd.portainer.endpoint-id': '1' } }),
    ),
  ).rejects.toThrow('does not belong to endpoint 1');
});

test('resolvePortainerStack rejects project binding changes returned by stack details', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'other',
    EndpointId: 1,
    ProjectPath: '/data/compose/12',
  });
  await expect(trigger.resolvePortainerStack(makeContainer())).rejects.toThrow(
    'Unable to resolve Portainer stack',
  );
});

test('resolvePortainerUpdate rejects unavailable env targets', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    EndpointId: 1,
    Env: [],
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-1.0.0}',
  );
  const container = makeContainer({
    labels: {
      'com.docker.compose.project': 'pihole',
      'com.docker.compose.service': 'pihole',
      'dd.portainer.update-mode': 'env',
      'dd.portainer.version-var': 'PIHOLE_TAG',
      'com.docker.compose.project.working_dir': '/data/compose/12',
    },
    updateKind: { kind: 'tag', remoteValue: '' },
    result: { tag: '' },
  });
  await expect(trigger.resolvePortainerUpdate(container, 'pihole/pihole:2.0.0')).rejects.toThrow(
    'requires a tag update target',
  );
});

test('resolvePortainerUpdate reports missing service and version configuration', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    EndpointId: 1,
    Env: [],
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue('services:\n  other: {}');
  await expect(
    trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2.0.0'),
  ).rejects.toThrow('Unable to resolve Portainer stack service');
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:1.0.0',
  );
  const envContainer = makeContainer({
    labels: { ...makeContainer().labels, 'dd.portainer.update-mode': 'env' },
  });
  await expect(trigger.resolvePortainerUpdate(envContainer, 'pihole/pihole:2.0.0')).rejects.toThrow(
    'requires dd.portainer.version-var',
  );
});

test('resolvePortainerUpdate defaults compose env when stack details omit it', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ Id: 12, Type: 2, EndpointId: 1 });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:1.0.0',
  );
  const resolved = await trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2.0.0');
  expect(resolved.updatedEnv).toEqual([]);
});

test('resolvePortainerUpdate rejects a service without an image', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ Id: 12, Type: 2, EndpointId: 1 });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue('services:\n  pihole: {}');
  await expect(
    trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2.0.0'),
  ).rejects.toThrow('has no image repository');
});

test('portainerFetch rejects redirects and omits response bodies from errors', async () => {
  const trigger = makeTrigger();
  const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 403, text: vi.fn() });
  vi.stubGlobal('fetch', fetchMock);
  await expect(trigger.portainerFetch('/api/stacks')).rejects.toThrow(
    'Portainer API request /api/stacks failed with HTTP 403',
  );
  expect(fetchMock.mock.calls[0][1]).toEqual(
    expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) }),
  );
  vi.unstubAllGlobals();
});

test('Portainer API helpers handle JSON and no-content responses', async () => {
  const trigger = makeTrigger();
  expect(trigger.maskConfiguration()).toEqual(expect.any(Object));
  const json = vi.fn().mockResolvedValue({ Id: 12 });
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json });
  vi.stubGlobal('fetch', fetchMock);
  await expect(trigger.getPortainerStacks()).resolves.toEqual({ Id: 12 });
  await expect(trigger.getPortainerStack(12)).resolves.toEqual({ Id: 12 });
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: vi.fn().mockResolvedValue({ StackFileContent: 'services: {}' }),
  });
  await expect(trigger.getPortainerStackFile(12)).resolves.toBe('services: {}');
  fetchMock.mockResolvedValueOnce({ ok: true, status: 204, json });
  await expect(trigger.portainerFetch('/api/stacks')).resolves.toBeUndefined();
  vi.unstubAllGlobals();
});

test.each([
  ['mismatched container identity', { Id: 'different-container-id' }],
  ['unavailable endpoint proxy', undefined],
])('performContainerUpdate fails closed on %s', async (_label, proxyResponse) => {
  const trigger = makeTrigger();
  trigger.configuration.dryrun = true;
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  const pull = vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'portainerFetch').mockImplementation(async () => {
    if (proxyResponse === undefined) {
      throw new Error('endpoint proxy unavailable');
    }
    return {
      Id: 'different-container-id',
      Image: 'sha256:old',
      Config: { Image: 'pihole/pihole:2026.05.0' },
      State: { Running: true, Status: 'running' },
      ...proxyResponse,
    } as never;
  });
  await expect(
    trigger.performContainerUpdate(
      {
        dockerApi: {
          getImage: vi.fn().mockReturnValue({
            inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
          }),
        },
        currentContainerSpec: {
          Id: 'container-id',
          Image: 'sha256:old',
          Config: { Image: 'pihole/pihole:2026.05.0' },
          State: { Running: true, Status: 'running' },
        },
        newImage: resolved.targetImage,
      },
      makeContainer(),
      trigger.log,
    ),
  ).rejects.toThrow('Portainer endpoint');
  expect(pull).not.toHaveBeenCalled();
});

test('performContainerUpdate queries the selected Portainer endpoint proxy before pulling', async () => {
  const trigger = makeTrigger();
  trigger.configuration.dryrun = true;
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  const portainerFetch = vi.spyOn(trigger, 'portainerFetch').mockResolvedValue({
    Id: 'container-id',
    Image: 'sha256:old',
    Config: { Image: 'pihole/pihole:2026.05.0' },
    State: { Running: true, Status: 'running' },
  } as never);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
  };
  await trigger.performContainerUpdate(
    {
      dockerApi,
      currentContainerSpec: {
        Id: 'container-id',
        Image: 'sha256:old',
        Config: { Image: 'pihole/pihole:2026.05.0' },
        State: { Running: true, Status: 'running' },
      },
      newImage: resolved.targetImage,
    },
    makeContainer(),
    trigger.log,
  );
  expect(portainerFetch).toHaveBeenCalledWith(
    '/api/endpoints/1/docker/containers/container-id/json',
  );
});

test('Portainer never asks Portainer to pull a second time', async () => {
  const trigger = makeTrigger();
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: vi.fn() });
  vi.stubGlobal('fetch', fetchMock);
  await trigger.redeployPortainerStack({ Id: 12, EndpointId: 1 }, 'services: {}', []);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).pullImage).toBe(false);
  vi.unstubAllGlobals();
});

test('capturePulledImageId accepts Docker image IDs and fallback id casing', async () => {
  const trigger = makeTrigger();
  await expect(
    trigger.capturePulledImageId(
      {
        getImage: vi
          .fn()
          .mockReturnValue({ inspect: vi.fn().mockResolvedValue({ id: 'sha256:old' }) }),
      },
      'pihole/pihole:1.0.0',
    ),
  ).resolves.toBe('sha256:old');
});

test('capturePulledImageId fails closed when Docker inspect is unavailable or has no ID', async () => {
  const trigger = makeTrigger();
  await expect(trigger.capturePulledImageId(undefined, 'pihole/pihole:2.0.0')).rejects.toThrow(
    'getImage is unavailable',
  );
  await expect(
    trigger.capturePulledImageId(
      { getImage: vi.fn().mockReturnValue({ inspect: vi.fn().mockResolvedValue({}) }) },
      'pihole/pihole:2.0.0',
    ),
  ).rejects.toThrow('image ID is unavailable');
});

test('Portainer rejects a service mapped to a different image repository', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 1,
    ProjectPath: '/data/compose/12',
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: other/image:latest',
  );
  await expect(
    trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2026.07.2'),
  ).rejects.toThrow('image repository');
});

test('Portainer rejects same-path services from different registries', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 1,
    ProjectPath: '/data/compose/12',
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: ghcr.io/pihole/pihole:latest',
  );
  await expect(
    trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2026.07.2'),
  ).rejects.toThrow('image repository');
});

test.each(['always', 'every_1h', 'build'])(
  'Portainer rejects Compose pull_policy %s before update',
  async (pullPolicy) => {
    const trigger = makeTrigger();
    vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
      { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
    ]);
    vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
      Id: 12,
      Type: 2,
      Name: 'pihole',
      EndpointId: 1,
      ProjectPath: '/data/compose/12',
    });
    vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
      `services:\n  pihole:\n    image: pihole/pihole:latest\n    pull_policy: ${pullPolicy}`,
    );
    await expect(
      trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2026.07.2'),
    ).rejects.toThrow('pull_policy');
  },
);

test.each([undefined, 'missing', 'never', 'if_not_present'])(
  'Portainer allows safe Compose pull_policy %s',
  async (pullPolicy) => {
    const trigger = makeTrigger();
    vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
      { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
    ]);
    vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
      Id: 12,
      Type: 2,
      Name: 'pihole',
      EndpointId: 1,
      ProjectPath: '/data/compose/12',
    });
    const policy = pullPolicy ? `\n    pull_policy: ${pullPolicy}` : '';
    vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
      `services:\n  pihole:\n    image: pihole/pihole:stable${policy}`,
    );
    await expect(
      trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2026.07.2'),
    ).resolves.toMatchObject({ service: 'pihole' });
  },
);

test.each([
  ['bare interpolation', '$TAG'],
  ['$TAG', 'pihole/pihole:$TAG'],
  ['default interpolation', 'pihole/pihole:${TAG-default}'],
  ['error interpolation', 'pihole/pihole:${TAG?error}'],
  ['repository interpolation', '${REPO}/pihole:${TAG}'],
])('Portainer rejects unsupported Compose interpolation (%s)', async (_name, image) => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'pihole', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    Id: 12,
    Type: 2,
    Name: 'pihole',
    EndpointId: 1,
    ProjectPath: '/data/compose/12',
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    `services:\n  pihole:\n    image: ${image}`,
  );
  await expect(
    trigger.resolvePortainerUpdate(makeContainer(), 'pihole/pihole:2026.07.2'),
  ).rejects.toThrow('interpolation');
});

test('Portainer requires exact stack name when inferring by compose project path', async () => {
  const trigger = makeTrigger();
  vi.spyOn(trigger, 'getPortainerStacks').mockResolvedValue([
    { Id: 12, Type: 2, Name: 'different', EndpointId: 1, ProjectPath: '/data/compose/12' },
  ]);
  await expect(trigger.resolvePortainerStack(makeContainer())).rejects.toThrow(
    'Unable to resolve Portainer stack',
  );
});

test('Portainer lifecycle rejects non-tag updates before inherited preparation', async () => {
  const trigger = makeTrigger();
  const container = makeContainer({ updateKind: { kind: 'digest' } });
  await expect(trigger.runContainerUpdateLifecycle(container)).rejects.toThrow(
    'Portainer provider only supports tag updates',
  );
});

test('Portainer pre-runtime lifecycle rejects non-tag updates before backup or prune', async () => {
  const trigger = makeTrigger();
  await expect(
    trigger.runPreRuntimeUpdateLifecycle(
      {},
      makeContainer({ updateKind: { kind: 'digest' } }),
      trigger.log,
    ),
  ).rejects.toThrow('Portainer provider only supports tag updates');
});

test('Portainer delegates tag lifecycle calls to the inherited implementation', async () => {
  const trigger = makeTrigger();
  const inherited = vi
    .spyOn(DockerBase.prototype, 'runContainerUpdateLifecycle')
    .mockResolvedValue('updated' as never);
  await expect(trigger.runContainerUpdateLifecycle(makeContainer())).resolves.toBe('updated');
  expect(inherited).toHaveBeenCalledOnce();
  inherited.mockRestore();
});

test('redeployPortainerStack validates endpoint and honors dry-run', async () => {
  const trigger = makeTrigger();
  await expect(trigger.redeployPortainerStack({ Id: 12 }, 'services: {}', [])).rejects.toThrow(
    'has no EndpointId',
  );
  trigger.configuration.dryrun = true;
  await expect(
    trigger.redeployPortainerStack({ Id: 12, EndpointId: 1 }, 'services: {}', []),
  ).resolves.toBeUndefined();
});

test('performContainerUpdate pulls and runs the post-pull hook before a dry-run skip', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  trigger.configuration.dryrun = true;
  const order: string[] = [];
  const inspect = vi.fn().mockResolvedValue({ Id: 'sha256:new' });
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue({
    mode: 'compose',
    stack: { Id: 12, Name: 'pihole', EndpointId: 1 },
    stackFileContent: 'services: {}',
    service: 'pihole',
    originalImage: 'pihole/pihole:2026.05.0',
    targetImage: 'pihole/pihole:2026.07.2',
    updatedStackFileContent: 'services: {}',
    updatedEnv: [],
  });
  vi.spyOn(trigger, 'pullImage').mockImplementation(async () => {
    order.push('pull');
  });
  const dockerApi = { getImage: vi.fn().mockReturnValue({ inspect }) };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockImplementation(async () => {
    order.push('put');
  });
  const wait = vi.spyOn(trigger, 'waitForPortainerRedeploy');
  const hook = vi.fn().mockImplementation(async () => {
    order.push('hook');
  });
  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: 'pihole/pihole:2026.07.2' },
    makeContainer(),
    trigger.log,
    undefined,
    hook,
  );
  expect(result).toBe(false);
  expect(order).toEqual(['pull', 'hook']);
  expect(inspect).toHaveBeenCalledTimes(3);
  expect(redeploy).not.toHaveBeenCalled();
  expect(wait).not.toHaveBeenCalled();
});

test('getRollbackConfig preserves settings while disabling auto rollback', () => {
  const trigger = makeTrigger();
  const result = trigger.getRollbackConfig({
    labels: { 'dd.rollback.auto': 'true', 'dd.rollback.window': '1234' },
  });
  expect(result).toEqual({
    autoRollback: false,
    rollbackWindow: 1234,
    rollbackInterval: 10000,
    livenessWindow: 0,
  });
});

test('getRollbackConfig forces the liveness watch off and warns when it was requested', () => {
  const trigger = makeTrigger();
  const warn = vi.fn();
  trigger.log = { warn } as never;
  const fromLabel = trigger.getRollbackConfig(
    makeContainer({ labels: { 'dd.rollback.liveness': '30000' } }),
  );
  expect(fromLabel.livenessWindow).toBe(0);
  expect(fromLabel.autoRollback).toBe(false);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('not supported by Portainer'));

  warn.mockClear();
  expect(trigger.getRollbackConfig(makeContainer({ labels: {} })).livenessWindow).toBe(0);
  expect(warn).not.toHaveBeenCalled();
});

test('the liveness action option is rejected for Portainer', () => {
  const trigger = new Portainer();
  expect(() =>
    trigger.validateConfiguration({
      url: 'https://portainer.lan',
      apikey: 'secret',
      livenesswindow: 30000,
    }),
  ).toThrow(/LIVENESSWINDOW is not supported by Portainer/);
});

test('getUpdateLockKeys includes normalized Portainer stack scope', () => {
  const trigger = makeTrigger();
  const keys = trigger.getUpdateLockKeys(
    makeContainer({
      labels: {
        'com.docker.compose.project': 'pihole',
        'com.docker.compose.service': 'pihole',
        'dd.portainer.endpoint-id': '1',
        'dd.portainer.stack-id': '12',
      },
    }),
  );
  expect(keys).toContain('portainer:http://portainer.lan:stack:12:endpoint:1');
});

test('getUpdateLockKeys falls back to project and unknown endpoint scope', () => {
  const trigger = makeTrigger();
  const keys = trigger.getUpdateLockKeys(
    makeContainer({ labels: { 'com.docker.compose.service': 'pihole' } }),
  );
  expect(keys).toContain(
    'portainer:http://portainer.lan:project:unknown:endpoint:unknown-endpoint',
  );
});

function makeResolvedUpdate() {
  return {
    mode: 'compose' as const,
    stack: { Id: 12, Name: 'pihole', EndpointId: 1 },
    stackFileContent: 'services:\n  pihole:\n    image: pihole/pihole:2026.05.0\n',
    service: 'pihole',
    originalImage: 'pihole/pihole:2026.05.0',
    targetImage: 'pihole/pihole:2026.07.2',
    updatedStackFileContent: 'services:\n  pihole:\n    image: pihole/pihole:2026.07.2\n',
    updatedEnv: [],
  };
}

test('performContainerUpdate captures running replicas before PUT and verifies the redeploy', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  resolved.stack.Name = undefined;
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:old',
        Image: 'pihole/pihole:2026.05.0',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  const wait = vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: 'pihole/pihole:2026.07.2' },
    makeContainer(),
    trigger.log,
  );
  expect(result).toBe(true);
  expect(resolved.prePutRunningReplicas).toBe(1);
  expect(redeploy).toHaveBeenCalledOnce();
  expect(wait).toHaveBeenCalledOnce();
});

test('runContainerUpdateLifecycle creates a durable operation before automatic work without a runtime operation id', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const order: string[] = [];
  const insert = vi
    .spyOn(updateOperationStore, 'insertOperation')
    .mockImplementation((operation) => {
      order.push('insert');
      return operation as never;
    });
  const save = vi.spyOn(store, 'save').mockResolvedValue(undefined);
  const inherited = vi
    .spyOn(DockerBase.prototype, 'runContainerUpdateLifecycle')
    .mockImplementation(async (_container, runtimeContext) => {
      order.push('lifecycle');
      expect(runtimeContext).toEqual({ operationId: expect.any(String) });
      return true;
    });

  await trigger.runContainerUpdateLifecycle(makeContainer());

  expect(insert).toHaveBeenCalledWith(
    expect.objectContaining({
      containerId: 'container-id',
      containerName: 'pihole',
      triggerName: trigger.getId(),
      status: 'queued',
      phase: 'queued',
    }),
  );
  expect(order[0]).toBe('insert');
  expect(order.indexOf('insert')).toBeLessThan(order.indexOf('lifecycle'));
  expect(save).toHaveBeenCalledOnce();
  inherited.mockRestore();
});

test('runContainerUpdateLifecycle reuses an existing active operation without a runtime operation id', async () => {
  vi.restoreAllMocks();
  const trigger = makeTrigger();
  const insert = vi.spyOn(updateOperationStore, 'insertOperation');
  const existing = {
    id: 'existing-operation',
    status: 'in-progress',
    phase: 'pulling',
    containerId: 'container-id',
    containerName: 'pihole',
  } as never;
  vi.spyOn(updateOperationStore, 'getActiveOperationByContainerId').mockReturnValue(existing);
  const inherited = vi
    .spyOn(DockerBase.prototype, 'runContainerUpdateLifecycle')
    .mockImplementation(async (_container, runtimeContext) => {
      expect(runtimeContext).toEqual({ operationId: 'existing-operation' });
      return true;
    });

  await trigger.runContainerUpdateLifecycle(makeContainer());

  expect(insert).not.toHaveBeenCalled();
  inherited.mockRestore();
});

test('runContainerUpdateLifecycle delegates directly when the runtime already carries a requested operation id', async () => {
  const trigger = makeTrigger();
  const active = vi.spyOn(updateOperationStore, 'getActiveOperationByContainerId');
  active.mockClear();
  const inherited = vi
    .spyOn(DockerBase.prototype, 'runContainerUpdateLifecycle')
    .mockResolvedValue('updated' as never);

  await expect(
    trigger.runContainerUpdateLifecycle(makeContainer(), { operationId: 'already-requested' }),
  ).resolves.toBe('updated');

  expect(inherited).toHaveBeenCalledWith(expect.anything(), { operationId: 'already-requested' });
  expect(active).not.toHaveBeenCalled();
  inherited.mockRestore();
});

test('performContainerUpdate persists Portainer recovery state before target PUT', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const save = vi.spyOn(store, 'save').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:old',
        Image: resolved.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    { operationId: 'portainer-operation' },
  );

  expect(updateOperationStore.updateOperation).toHaveBeenCalledWith(
    'portainer-operation',
    expect.objectContaining({
      phase: 'portainer-target',
      portainerRecovery: expect.objectContaining({
        mode: 'compose',
        service: 'pihole',
        originalImage: resolved.originalImage,
        targetImage: resolved.targetImage,
        originalImageId: 'sha256:old',
        targetImageId: 'sha256:new',
        runningReplicas: 1,
      }),
    }),
  );
  expect(updateOperationStore.updateOperation).toHaveBeenNthCalledWith(
    1,
    'portainer-operation',
    expect.objectContaining({ status: 'in-progress', phase: 'pulling' }),
  );
  expect(save).toHaveBeenCalled();
  expect(redeploy).toHaveBeenCalledOnce();
});

test('performContainerUpdate captures a null originalValue when the env var was absent at capture', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedEnvUpdate({
    stack: { Id: 12, Name: 'pihole', EndpointId: 1, Env: [] },
  });
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  vi.spyOn(store, 'save').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
  };
  vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    { operationId: 'portainer-operation' },
  );

  expect(updateOperationStore.updateOperation).toHaveBeenCalledWith(
    'portainer-operation',
    expect.objectContaining({
      phase: 'portainer-target',
      portainerRecovery: expect.objectContaining({ originalValue: null }),
    }),
  );
});

test('performContainerUpdate falls back to defaults when optional resolved fields are absent', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedEnvUpdate({
    stack: { Id: 12, Name: 'pihole', Env: [] },
    versionVar: undefined,
    targetTag: undefined,
  });
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'capturePulledImageId').mockResolvedValue('');
  const updateOperation = vi
    .spyOn(updateOperationStore, 'updateOperation')
    .mockReturnValue(undefined);
  updateOperation.mockClear();
  vi.spyOn(store, 'save').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
  };
  vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    { operationId: 'portainer-operation' },
  );

  const call = (
    updateOperation as unknown as {
      mock: { calls: [string, Record<string, unknown>][] };
    }
  ).mock.calls.find(([, patch]) => patch.phase === 'portainer-target');
  const recovery = call?.[1].portainerRecovery as Record<string, unknown>;
  expect(recovery.field).toBe('env:');
  expect(recovery.targetValue).toBe('');
  expect(recovery.targetImageId).toBe('');
  expect(recovery.endpointId).toBeUndefined();
  expect(Object.hasOwn(recovery, 'endpointId')).toBe(false);
});

test('performContainerUpdate persists restore phase before restore PUT', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const updates: unknown[] = [];
  vi.spyOn(updateOperationStore, 'updateOperation').mockImplementation((_id, patch) => {
    updates.push(patch);
    return undefined;
  });
  const save = vi.spyOn(store, 'save').mockResolvedValue(undefined);
  save.mockClear();
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:old',
        Image: resolved.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy')
    .mockRejectedValueOnce(new Error('target failed'))
    .mockResolvedValueOnce(undefined);

  await expect(
    trigger.performContainerUpdate(
      { dockerApi, auth: undefined, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
      { operationId: 'portainer-operation' },
    ),
  ).rejects.toThrow('target failed');

  expect(updates).toHaveLength(3);
  expect(updates[2]).toEqual(
    expect.objectContaining({
      phase: 'portainer-restore',
      portainerRecovery: expect.any(Object),
    }),
  );
  expect(save).toHaveBeenCalledTimes(3);
});

test('reconcileInProgressContainerUpdateOperation reissues target only from original state', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  vi.spyOn(updateOperationStore, 'getInProgressOperationByContainerId').mockReturnValue({
    id: 'portainer-operation',
    status: 'in-progress',
    phase: 'portainer-target',
    containerName: container.name,
    containerId: container.id,
    portainerRecovery: {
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
    },
  } as never);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:2026.05.0\n',
  );
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const terminal = vi
    .spyOn(updateOperationStore, 'markOperationTerminal')
    .mockReturnValue(undefined);
  const wait = vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:old',
        Image: 'pihole/pihole:2026.05.0',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log);

  expect(redeploy).toHaveBeenCalledOnce();
  expect(redeploy.mock.calls[0][1]).toContain('pihole/pihole:2026.07.2');
  expect(wait).toHaveBeenCalledOnce();
  expect(terminal).toHaveBeenCalledWith('portainer-operation', {
    status: 'succeeded',
    phase: 'succeeded',
  });
});

test('reconcileInProgressContainerUpdateOperation rejects an unversioned descriptor before remote calls', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  vi.spyOn(updateOperationStore, 'getInProgressOperationByContainerId').mockReturnValue({
    id: 'portainer-invalid',
    status: 'in-progress',
    phase: 'portainer-target',
    containerName: container.name,
    containerId: container.id,
    portainerRecovery: { stackId: 12 },
  } as never);
  const getStack = vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ Id: 12 });

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation({}, container, trigger.log),
  ).rejects.toThrow('descriptor is invalid');
  expect(getStack).not.toHaveBeenCalled();
});

function makeRecoveryDescriptor(overrides: Record<string, unknown> = {}) {
  return {
    stackId: 12,
    endpointId: 1,
    service: 'pihole',
    mode: 'compose' as const,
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
  container: ReturnType<typeof makeContainer>,
  overrides: Record<string, unknown> = {},
) {
  vi.spyOn(updateOperationStore, 'getInProgressOperationByContainerId').mockReturnValue({
    id: 'portainer-operation',
    status: 'in-progress',
    phase: 'portainer-target',
    containerName: container.name,
    containerId: container.id,
    portainerRecovery: makeRecoveryDescriptor(),
    ...overrides,
  } as never);
}

test('reconcileInProgressContainerUpdateOperation returns when there is no pending operation', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  vi.spyOn(updateOperationStore, 'getInProgressOperationByContainerId').mockReturnValue(
    undefined as never,
  );
  vi.spyOn(updateOperationStore, 'getInProgressOperationByContainerIdentity').mockReturnValue(
    undefined as never,
  );
  const getStack = vi.spyOn(trigger, 'getPortainerStack');

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation({}, container, trigger.log),
  ).resolves.toBeUndefined();
  expect(getStack).not.toHaveBeenCalled();
});

test('reconcileInProgressContainerUpdateOperation rejects a completely missing descriptor', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  mockPendingRecoveryOperation(container, { portainerRecovery: undefined });

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation({}, container, trigger.log),
  ).rejects.toThrow('descriptor is missing');
});

test('reconcileInProgressContainerUpdateOperation refuses an agent-owned operation', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer({ agent: 'remote-agent' });
  mockPendingRecoveryOperation(container);

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation({}, container, trigger.log),
  ).rejects.toThrow('is agent-owned and cannot be recovered');
});

test('reconcileInProgressContainerUpdateOperation reports every missing or malformed descriptor field by name', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  mockPendingRecoveryOperation(container, { portainerRecovery: {} });

  let caught: unknown;
  try {
    await trigger.reconcileInProgressContainerUpdateOperation({}, container, trigger.log);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  const message = (caught as Error).message;
  for (const field of [
    'stackId',
    'mode',
    'service',
    'field',
    'originalValue',
    'targetValue',
    'originalImage',
    'originalImageId',
    'targetImage',
    'targetImageId',
    'runningReplicas',
  ]) {
    expect(message).toContain(field);
  }
});

test('reconcileInProgressContainerUpdateOperation rejects a descriptor whose field does not match its mode', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const badDescriptors = [
    makeRecoveryDescriptor({ mode: 'env', field: 'oops' }),
    makeRecoveryDescriptor({ mode: 'env', field: 'env:' }),
    makeRecoveryDescriptor({ mode: 'compose', field: 'oops' }),
  ];

  for (const portainerRecovery of badDescriptors) {
    mockPendingRecoveryOperation(container, { portainerRecovery });
    await expect(
      trigger.reconcileInProgressContainerUpdateOperation({}, container, trigger.log),
    ).rejects.toThrow(/missing or malformed[\s\S]*field/);
  }
});

test('reconcileInProgressContainerUpdateOperation refuses when the Docker runtime is unavailable', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  mockPendingRecoveryOperation(container);
  const getStack = vi.spyOn(trigger, 'getPortainerStack');

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation({}, container, trigger.log),
  ).rejects.toThrow('Docker runtime is unavailable');
  expect(getStack).not.toHaveBeenCalled();
});

test('reconcileInProgressContainerUpdateOperation treats a boot-time stack read failure as recoverable, not failed', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  mockPendingRecoveryOperation(container);
  vi.spyOn(trigger, 'getPortainerStack').mockRejectedValue(new Error('ECONNREFUSED'));
  const dockerApi = { listContainers: vi.fn() };

  let caught: unknown;
  try {
    await trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log);
  } catch (error) {
    caught = error;
  }
  expect((caught as Error).message).toContain('Portainer API is unavailable');
  expect((caught as { recoveryUnresolved?: boolean }).recoveryUnresolved).toBe(true);
  expect(dockerApi.listContainers).not.toHaveBeenCalled();
});

test('reconcileInProgressContainerUpdateOperation refuses recovery when the stack endpoint changed', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  mockPendingRecoveryOperation(container, {
    portainerRecovery: makeRecoveryDescriptor({ endpointId: 1 }),
  });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    ...BOUND_RECOVERY_STACK,
    EndpointId: 2,
  });
  const getStackFile = vi.spyOn(trigger, 'getPortainerStackFile');

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation(
      { listContainers: vi.fn() },
      container,
      trigger.log,
    ),
  ).rejects.toThrow('stack endpoint changed');
  expect(getStackFile).not.toHaveBeenCalled();
});

// DD-11: unchanged numeric IDs do not prove the stack is still the watched container's.
describe('recovery re-checks stack ownership with unchanged numeric IDs', () => {
  const originalStackFile = 'services:\n  pihole:\n    image: pihole/pihole:2026.05.0\n';
  const matchingInspect = {
    Id: 'live-replica-id',
    Image: 'sha256:old',
    Config: { Image: 'pihole/pihole:2026.05.0' },
  };

  function setup(stackOverrides: Record<string, unknown> = {}, remote?: Record<string, unknown>) {
    const trigger = makeTrigger();
    const container = makeContainer();
    mockPendingRecoveryOperation(container);
    vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
      ...BOUND_RECOVERY_STACK,
      ...stackOverrides,
    } as never);
    const getStackFile = vi
      .spyOn(trigger, 'getPortainerStackFile')
      .mockResolvedValue(originalStackFile);
    const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
    vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
    const terminal = vi
      .spyOn(updateOperationStore, 'markOperationTerminal')
      .mockReturnValue(undefined);
    terminal.mockClear();
    const fetchRemote = vi
      .spyOn(trigger as never, 'portainerFetch')
      .mockResolvedValue((remote ?? matchingInspect) as never);
    const dockerApi = {
      // The live replica's id differs from the watched container's stored id on purpose.
      listContainers: vi
        .fn()
        .mockResolvedValue(makeRunningSummaries().map((s) => ({ ...s, Id: 'live-replica-id' }))),
      getContainer: vi
        .fn()
        .mockReturnValue({ inspect: vi.fn().mockResolvedValue(matchingInspect) }),
    };
    return { trigger, container, getStackFile, redeploy, terminal, fetchRemote, dockerApi };
  }

  async function expectRefusedBeforeAnyWrite(scenario: ReturnType<typeof setup>, message: RegExp) {
    await expect(
      scenario.trigger.reconcileInProgressContainerUpdateOperation(
        scenario.dockerApi,
        scenario.container,
        scenario.trigger.log,
      ),
    ).rejects.toThrow(message);
    expect(scenario.getStackFile).not.toHaveBeenCalled();
    expect(scenario.redeploy).not.toHaveBeenCalled();
    expect(scenario.terminal).not.toHaveBeenCalled();
  }

  test('an unchanged binding still recovers', async () => {
    const scenario = setup();
    await scenario.trigger.reconcileInProgressContainerUpdateOperation(
      scenario.dockerApi,
      scenario.container,
      scenario.trigger.log,
    );
    expect(scenario.dockerApi.getContainer).toHaveBeenCalledWith('live-replica-id');
    expect(scenario.dockerApi.getContainer).not.toHaveBeenCalledWith('container-id');
    expect(scenario.fetchRemote).toHaveBeenCalledWith(
      '/api/endpoints/1/docker/containers/live-replica-id/json',
    );
    expect(scenario.redeploy).toHaveBeenCalledOnce();
  });

  test('reselects a replica when the first one is replaced before the inspect', async () => {
    const scenario = setup();
    const replica = (id: string) => ({ ...makeRunningSummaries()[0], Id: id });
    scenario.dockerApi.listContainers
      .mockResolvedValueOnce([replica('gone-replica')])
      .mockResolvedValue([replica('live-replica-id')]);
    scenario.dockerApi.getContainer.mockImplementation((id: string) => ({
      inspect:
        id === 'gone-replica'
          ? vi.fn().mockRejectedValue(new Error('no such container'))
          : vi.fn().mockResolvedValue(matchingInspect),
    }));
    await scenario.trigger.reconcileInProgressContainerUpdateOperation(
      scenario.dockerApi,
      scenario.container,
      scenario.trigger.log,
    );
    expect(scenario.dockerApi.getContainer).toHaveBeenLastCalledWith('live-replica-id');
    expect(scenario.redeploy).toHaveBeenCalledOnce();
  });

  test('stays unresolved when the replacement replica is also gone', async () => {
    const scenario = setup();
    scenario.dockerApi.getContainer.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(new Error('no such container')),
    });
    await expect(
      scenario.trigger.reconcileInProgressContainerUpdateOperation(
        scenario.dockerApi,
        scenario.container,
        scenario.trigger.log,
      ),
    ).rejects.toMatchObject({ recoveryUnresolved: true });
    expect(scenario.dockerApi.listContainers).toHaveBeenCalledTimes(2);
    expect(scenario.redeploy).not.toHaveBeenCalled();
  });

  test('stays unresolved when no replica is running after the stack file read', async () => {
    const scenario = setup();
    scenario.dockerApi.listContainers
      .mockResolvedValueOnce(makeRunningSummaries().map((s) => ({ ...s, Id: 'live-replica-id' })))
      .mockResolvedValue([]);
    await expect(
      scenario.trigger.reconcileInProgressContainerUpdateOperation(
        scenario.dockerApi,
        scenario.container,
        scenario.trigger.log,
      ),
    ).rejects.toMatchObject({ recoveryUnresolved: true });
    expect(scenario.terminal).not.toHaveBeenCalled();
    expect(scenario.redeploy).not.toHaveBeenCalled();
  });

  test('re-verifies the endpoint when the replica changed during the stack file read', async () => {
    const scenario = setup();
    const replica = (id: string) => ({ ...makeRunningSummaries()[0], Id: id });
    scenario.dockerApi.listContainers
      .mockResolvedValueOnce([replica('live-replica-id')])
      .mockResolvedValue([replica('newer-replica')]);
    scenario.dockerApi.getContainer.mockImplementation((id: string) => ({
      inspect: vi.fn().mockResolvedValue({ ...matchingInspect, Id: id }),
    }));
    scenario.fetchRemote.mockImplementation((async (url: string) => ({
      ...matchingInspect,
      Id: url.includes('newer-replica') ? 'newer-replica' : 'live-replica-id',
    })) as never);
    await scenario.trigger.reconcileInProgressContainerUpdateOperation(
      scenario.dockerApi,
      scenario.container,
      scenario.trigger.log,
    );
    expect(scenario.dockerApi.getContainer).toHaveBeenLastCalledWith('newer-replica');
    expect(scenario.redeploy).toHaveBeenCalledOnce();
  });

  test('refuses when the watched container has no compose project label', async () => {
    const scenario = setup();
    scenario.container.labels = {};
    scenario.dockerApi.listContainers.mockResolvedValue([
      {
        ...makeRunningSummaries()[0],
        Id: 'live-replica-id',
        Labels: { 'com.docker.compose.service': 'pihole' },
      },
    ]);
    await expectRefusedBeforeAnyWrite(scenario, /stack no longer binds/);
  });

  test('refuses when the live replicas come from a different project directory', async () => {
    const scenario = setup();
    scenario.dockerApi.listContainers.mockResolvedValue([
      {
        ...makeRunningSummaries()[0],
        Id: 'live-replica-id',
        Labels: {
          ...makeRunningSummaries()[0].Labels,
          'com.docker.compose.project.working_dir': '/srv/elsewhere',
        },
      },
    ]);
    await expectRefusedBeforeAnyWrite(scenario, /stack no longer binds/);
  });

  test('refuses when the stack name no longer binds to the compose project', async () => {
    await expectRefusedBeforeAnyWrite(setup({ Name: 'other' }), /stack ownership changed/);
  });

  test('refuses when the stack project path no longer binds to the config files', async () => {
    await expectRefusedBeforeAnyWrite(
      setup({ ProjectPath: '/data/compose/99' }),
      /stack ownership changed/,
    );
  });

  test('binds through the running summary labels when the watched container has none', async () => {
    const scenario = setup();
    scenario.container.labels = {};
    scenario.dockerApi.listContainers.mockResolvedValue([
      {
        ...makeRunningSummaries()[0],
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
          'com.docker.compose.project.working_dir': '/data/compose/12',
        },
      },
    ]);
    // isMatchingServiceContainer compares the project label to the watched container's.
    scenario.container.labels = { 'com.docker.compose.project': 'pihole' };
    await scenario.trigger.reconcileInProgressContainerUpdateOperation(
      scenario.dockerApi,
      scenario.container,
      scenario.trigger.log,
    );
    expect(scenario.redeploy).toHaveBeenCalledOnce();
  });

  test('refuses when the running summary has no container id', async () => {
    const scenario = setup();
    const { Id: _omitted, ...withoutId } = makeRunningSummaries()[0];
    scenario.dockerApi.listContainers.mockResolvedValue([withoutId]);
    await expectRefusedBeforeAnyWrite(scenario, /stack ownership changed/);
  });

  test('refuses a stack that is no longer a standalone Compose stack', async () => {
    await expectRefusedBeforeAnyWrite(setup({ Type: 1 }), /not a standalone Compose stack/);
  });

  test('refuses a stack that became Git-backed', async () => {
    await expectRefusedBeforeAnyWrite(
      setup({ GitConfig: { URL: 'https://example.invalid/repo.git' } }),
      /Git-backed/,
    );
  });

  test('refuses when the endpoint proxy inspect does not match the local daemon', async () => {
    await expectRefusedBeforeAnyWrite(
      setup({}, { ...matchingInspect, Id: 'someone-else' }),
      /stack ownership changed/,
    );
  });

  test('refuses when the endpoint proxy reports a different image', async () => {
    await expectRefusedBeforeAnyWrite(
      setup({}, { ...matchingInspect, Image: 'sha256:other' }),
      /stack ownership changed/,
    );
  });

  test('leaves the operation unresolved when the Portainer inspect fails', async () => {
    const scenario = setup();
    scenario.fetchRemote.mockRejectedValue(new Error('ECONNRESET'));
    await expect(
      scenario.trigger.reconcileInProgressContainerUpdateOperation(
        scenario.dockerApi,
        scenario.container,
        scenario.trigger.log,
      ),
    ).rejects.toMatchObject({ recoveryUnresolved: true });
    expect(scenario.getStackFile).not.toHaveBeenCalled();
    expect(scenario.redeploy).not.toHaveBeenCalled();
  });

  test('leaves the operation unresolved when the local inspect fails', async () => {
    const scenario = setup();
    scenario.dockerApi.getContainer.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(new Error('no such container')),
    });
    await expect(
      scenario.trigger.reconcileInProgressContainerUpdateOperation(
        scenario.dockerApi,
        scenario.container,
        scenario.trigger.log,
      ),
    ).rejects.toMatchObject({ recoveryUnresolved: true });
    expect(scenario.redeploy).not.toHaveBeenCalled();
  });

  test('leaves the operation unresolved when the Docker list fails', async () => {
    const scenario = setup();
    scenario.dockerApi.listContainers.mockRejectedValue(new Error('socket closed'));
    await expect(
      scenario.trigger.reconcileInProgressContainerUpdateOperation(
        scenario.dockerApi,
        scenario.container,
        scenario.trigger.log,
      ),
    ).rejects.toMatchObject({ recoveryUnresolved: true });
  });

  test('refuses an endpoint identity that cannot be checked', async () => {
    const scenario = setup({ EndpointId: undefined });
    mockPendingRecoveryOperation(scenario.container, {
      portainerRecovery: makeRecoveryDescriptor({ endpointId: undefined }),
    });
    await expectRefusedBeforeAnyWrite(scenario, /stack ownership changed/);
  });
});

test('reconcileInProgressContainerUpdateOperation treats a boot-time stack file read failure as recoverable, not failed', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  mockPendingRecoveryOperation(container);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockRejectedValue(new Error('timeout'));

  let caught: unknown;
  try {
    await trigger.reconcileInProgressContainerUpdateOperation(
      { listContainers: vi.fn().mockResolvedValue(makeRunningSummaries()) },
      container,
      trigger.log,
    );
  } catch (error) {
    caught = error;
  }
  expect((caught as Error).message).toContain('Portainer API is unavailable');
  expect((caught as { recoveryUnresolved?: boolean }).recoveryUnresolved).toBe(true);
});

test('reconcileInProgressContainerUpdateOperation refuses when the stack service image cannot be resolved', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  mockPendingRecoveryOperation(container);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG}\n',
  );
  const dockerApi = { listContainers: vi.fn().mockResolvedValue(makeRunningSummaries()) };

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log),
  ).rejects.toThrow('cannot be resolved to a concrete reference');
});

test('reconcileInProgressContainerUpdateOperation matches an absent env var against a null captured original value', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor({
    mode: 'env',
    field: 'env:PIHOLE_TAG',
    originalValue: null,
    targetValue: '2026.07.2',
  });
  mockPendingRecoveryOperation(container, { portainerRecovery: recovery });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK, Env: [] });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG}\n',
  );
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  vi.spyOn(updateOperationStore, 'markOperationTerminal').mockReturnValue(undefined);
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: recovery.originalImageId,
        Image: recovery.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log);

  // definition resolves to 'original' (the absent var matches the null
  // capture) and phase is still 'portainer-target', so this reissues the
  // target value rather than short-circuiting.
  expect(redeploy).toHaveBeenCalledOnce();
  const [, , env] = redeploy.mock.calls[0];
  expect(env).toContainEqual({ name: 'PIHOLE_TAG', value: '2026.07.2' });
});

test('reconcileInProgressContainerUpdateOperation removes an absent env var instead of writing it back empty on restore', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor({
    mode: 'env',
    field: 'env:PIHOLE_TAG',
    originalValue: null,
    targetValue: '2026.07.2',
  });
  mockPendingRecoveryOperation(container, {
    phase: 'portainer-restore',
    portainerRecovery: recovery,
  });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
    ...BOUND_RECOVERY_STACK,
    Env: [{ name: 'PIHOLE_TAG', value: '2026.07.2' }],
  });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG}\n',
  );
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const terminal = vi
    .spyOn(updateOperationStore, 'markOperationTerminal')
    .mockReturnValue(undefined);
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: recovery.targetImageId,
        Image: recovery.targetImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log);

  expect(redeploy).toHaveBeenCalledOnce();
  const [, , env] = redeploy.mock.calls[0];
  expect(env).not.toContainEqual(expect.objectContaining({ name: 'PIHOLE_TAG' }));
  expect(terminal).toHaveBeenCalledWith('portainer-operation', {
    status: 'rolled-back',
    phase: 'rolled-back',
    rollbackReason: 'Portainer restore completed during recovery',
  });
});

test('reconcileInProgressContainerUpdateOperation removes an absent env var from a stack with no captured env array', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor({
    mode: 'env',
    field: 'env:PIHOLE_TAG',
    originalValue: null,
    targetValue: '2026.07.2',
  });
  mockPendingRecoveryOperation(container, {
    phase: 'portainer-restore',
    portainerRecovery: recovery,
  });
  // No `Env` property at all on the fetched stack -- `removeStackEnv` must
  // still fall back to an empty array rather than dereferencing it.
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG}\n',
  );
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const terminal = vi
    .spyOn(updateOperationStore, 'markOperationTerminal')
    .mockReturnValue(undefined);
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: recovery.targetImageId,
        Image: recovery.targetImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log);

  expect(redeploy).toHaveBeenCalledOnce();
  const [, , env] = redeploy.mock.calls[0];
  expect(env).toEqual([]);
  expect(terminal).toHaveBeenCalledWith('portainer-operation', {
    status: 'rolled-back',
    phase: 'rolled-back',
    rollbackReason: 'Portainer restore completed during recovery',
  });
});

test('reconcileInProgressContainerUpdateOperation falls back to the captured original image for a compose descriptor with no original value', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor({ originalValue: null });
  mockPendingRecoveryOperation(container, {
    phase: 'portainer-restore',
    portainerRecovery: recovery,
  });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    `services:\n  pihole:\n    image: ${recovery.targetImage}\n`,
  );
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const terminal = vi
    .spyOn(updateOperationStore, 'markOperationTerminal')
    .mockReturnValue(undefined);
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: recovery.targetImageId,
        Image: recovery.targetImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log);

  // A compose descriptor never legitimately captures a null originalValue
  // (see PortainerRecoveryDescriptor.originalValue); this proves the
  // defensive fallback to `originalImage` works rather than writing `null`
  // into the stack file.
  expect(redeploy).toHaveBeenCalledOnce();
  expect(redeploy.mock.calls[0][1]).toContain(recovery.originalImage);
  expect(terminal).toHaveBeenCalledWith('portainer-operation', {
    status: 'rolled-back',
    phase: 'rolled-back',
    rollbackReason: 'Portainer restore completed during recovery',
  });
});

test('reconcileInProgressContainerUpdateOperation short-circuits to succeeded when the stack and runtime already match the target', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor();
  mockPendingRecoveryOperation(container, { portainerRecovery: recovery });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    `services:\n  pihole:\n    image: ${recovery.targetImage}\n`,
  );
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  const terminal = vi
    .spyOn(updateOperationStore, 'markOperationTerminal')
    .mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: recovery.targetImageId,
        Image: recovery.targetImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log);

  expect(redeploy).not.toHaveBeenCalled();
  expect(terminal).toHaveBeenCalledWith('portainer-operation', {
    status: 'succeeded',
    phase: 'succeeded',
  });
});

test('reconcileInProgressContainerUpdateOperation short-circuits to rolled-back when the stack and runtime already match the original', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor();
  mockPendingRecoveryOperation(container, {
    phase: 'portainer-restore',
    portainerRecovery: recovery,
  });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    `services:\n  pihole:\n    image: ${recovery.originalImage}\n`,
  );
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  const terminal = vi
    .spyOn(updateOperationStore, 'markOperationTerminal')
    .mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: recovery.originalImageId,
        Image: recovery.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log);

  expect(redeploy).not.toHaveBeenCalled();
  expect(terminal).toHaveBeenCalledWith('portainer-operation', {
    status: 'rolled-back',
    phase: 'rolled-back',
    rollbackReason: 'Portainer restore completed during recovery',
  });
});

test('reconcileInProgressContainerUpdateOperation refuses when the stack definition matches neither original nor target', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  mockPendingRecoveryOperation(container);
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    'services:\n  pihole:\n    image: pihole/pihole:9.9.9\n',
  );
  const dockerApi = { listContainers: vi.fn().mockResolvedValue(makeRunningSummaries()) };

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log),
  ).rejects.toThrow('stack definition is neither original nor target');
});

test('reconcileInProgressContainerUpdateOperation refuses when no replicas are running', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor();
  mockPendingRecoveryOperation(container, { portainerRecovery: recovery });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    `services:\n  pihole:\n    image: ${recovery.originalImage}\n`,
  );
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'exited',
        ImageID: recovery.originalImageId,
        Image: recovery.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  let caught: unknown;
  try {
    await trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log);
  } catch (error) {
    caught = error;
  }
  expect((caught as Error).message).toContain('Portainer runtime is unavailable');
  expect((caught as { recoveryUnresolved?: boolean }).recoveryUnresolved).toBe(true);
});

test('reconcileInProgressContainerUpdateOperation refuses when the running replica matches neither original nor target', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor();
  mockPendingRecoveryOperation(container, { portainerRecovery: recovery });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    `services:\n  pihole:\n    image: ${recovery.originalImage}\n`,
  );
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:mystery',
        Image: 'pihole/pihole:9.9.9',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log),
  ).rejects.toThrow('runtime is neither original nor target');
});

test('reconcileInProgressContainerUpdateOperation restores the pre-reissue stack when the reissue redeploy fails', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor();
  mockPendingRecoveryOperation(container, { portainerRecovery: recovery });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    `services:\n  pihole:\n    image: ${recovery.originalImage}\n`,
  );
  const redeploy = vi
    .spyOn(trigger, 'redeployPortainerStack')
    .mockRejectedValueOnce(new Error('reissue put failed'))
    .mockResolvedValue(undefined);
  const wait = vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const terminal = vi
    .spyOn(updateOperationStore, 'markOperationTerminal')
    .mockReturnValue(undefined);
  terminal.mockClear();
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: recovery.originalImageId,
        Image: recovery.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log),
  ).rejects.toThrow(
    'Portainer recovery reissue failed for operation portainer-operation: reissue put failed',
  );

  expect(redeploy).toHaveBeenCalledTimes(2);
  expect(redeploy.mock.calls[1][1]).toBe(
    `services:\n  pihole:\n    image: ${recovery.originalImage}\n`,
  );
  expect(wait).toHaveBeenCalledOnce();
  expect(terminal).not.toHaveBeenCalled();
});

test('reconcileInProgressContainerUpdateOperation restores the pre-reissue stack when the reissue wait fails', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor();
  mockPendingRecoveryOperation(container, { portainerRecovery: recovery });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    `services:\n  pihole:\n    image: ${recovery.originalImage}\n`,
  );
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  const wait = vi
    .spyOn(trigger, 'waitForPortainerRedeploy')
    .mockRejectedValueOnce(new Error('reissue wait timed out'))
    .mockResolvedValue(undefined);
  const terminal = vi
    .spyOn(updateOperationStore, 'markOperationTerminal')
    .mockReturnValue(undefined);
  terminal.mockClear();
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: recovery.originalImageId,
        Image: recovery.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log),
  ).rejects.toThrow('reissue wait timed out');

  expect(redeploy).toHaveBeenCalledTimes(2);
  expect(wait).toHaveBeenCalledTimes(2);
  expect(terminal).not.toHaveBeenCalled();
});

test('reconcileInProgressContainerUpdateOperation reports a combined error when the restore-on-failure redeploy also fails', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor();
  mockPendingRecoveryOperation(container, { portainerRecovery: recovery });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    `services:\n  pihole:\n    image: ${recovery.originalImage}\n`,
  );
  vi.spyOn(trigger, 'redeployPortainerStack')
    .mockRejectedValueOnce(new Error('reissue put failed'))
    .mockRejectedValueOnce(new Error('restore put failed'));
  const wait = vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  vi.spyOn(updateOperationStore, 'markOperationTerminal').mockReturnValue(undefined);
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: recovery.originalImageId,
        Image: recovery.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log),
  ).rejects.toThrow(
    'Portainer recovery reissue failed for operation portainer-operation: reissue put failed (Portainer recovery restore failed: restore put failed)',
  );
  expect(wait).not.toHaveBeenCalled();
  expect(trigger.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('Portainer recovery restore failed'),
  );
});

test('reconcileInProgressContainerUpdateOperation reports a combined error when the restore-on-failure wait also fails', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const container = makeContainer();
  const recovery = makeRecoveryDescriptor();
  mockPendingRecoveryOperation(container, { portainerRecovery: recovery });
  vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({ ...BOUND_RECOVERY_STACK });
  vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(
    `services:\n  pihole:\n    image: ${recovery.originalImage}\n`,
  );
  vi.spyOn(trigger, 'redeployPortainerStack')
    .mockRejectedValueOnce(new Error('reissue put failed'))
    .mockResolvedValue(undefined);
  const wait = vi
    .spyOn(trigger, 'waitForPortainerRedeploy')
    .mockRejectedValue(new Error('restore wait timed out'));
  vi.spyOn(updateOperationStore, 'markOperationTerminal').mockReturnValue(undefined);
  vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: recovery.originalImageId,
        Image: recovery.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };

  await expect(
    trigger.reconcileInProgressContainerUpdateOperation(dockerApi, container, trigger.log),
  ).rejects.toThrow(
    'Portainer recovery reissue failed for operation portainer-operation: reissue put failed (Portainer recovery restore failed: restore wait timed out)',
  );
  expect(wait).toHaveBeenCalledOnce();
});

test('performContainerUpdate captures the local image identity for convergence', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({ inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }) }),
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:old',
        Image: 'pihole/pihole:2026.05.0',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  const wait = vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const hook = vi.fn();
  await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    hook,
  );
  expect(resolved.targetImageId).toBe('sha256:new');
  expect(dockerApi.getImage).toHaveBeenCalledTimes(3);
  expect(hook).toHaveBeenCalledOnce();
  expect(wait).toHaveBeenCalledWith(
    dockerApi,
    expect.anything(),
    expect.objectContaining({
      targetImageId: 'sha256:new',
    }),
    trigger.log,
  );
});

function makeRunningReplica(overrides: Record<string, unknown> = {}) {
  return {
    State: 'running',
    ImageID: 'sha256:old',
    Image: 'pihole/pihole:2026.05.0',
    Labels: {
      'com.docker.compose.project': 'pihole',
      'com.docker.compose.service': 'pihole',
    },
    ...overrides,
  };
}

test('performContainerUpdate pins the post-pull gate to the digest that was pulled', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({
        Id: 'sha256:new',
        RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`],
      }),
    }),
    listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const hook = vi.fn().mockResolvedValue(undefined);

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    hook,
  );

  const pinnedReference = `pihole/pihole:2026.07.2@${IMAGE_A_DIGEST}`;
  expect(result).toBe(true);
  expect(hook).toHaveBeenCalledWith('', pinnedReference, { skipSecurityGate: false });
  // The stack content sent in the PUT pins the service image to the bound
  // digest instead of carrying the mutable tag, under binding policy
  // `required` (the default here, since availabilityPolicy is not `warn`).
  expect(redeploy).toHaveBeenCalledWith(
    resolved.stack,
    `services:\n  pihole:\n    image: ${pinnedReference}\n`,
    resolved.updatedEnv,
  );
  expect(resolved.updatedStackFileContent).toBe(
    `services:\n  pihole:\n    image: ${pinnedReference}\n`,
  );
});

test('performContainerUpdate refuses to redeploy the mutable tag when required binding produced no identity', async () => {
  // bindPulledImageIdentity already throws under policy `required` whenever it
  // cannot capture an identity, so this exercises the pinning code's own
  // defensive refusal rather than relying on that upstream throw, which would
  // otherwise leave this branch unreachable by any real binding outcome.
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  // Unset so the error message falls back to the stack id, covering both
  // halves of that fallback.
  resolved.stack.Name = undefined;
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  vi.spyOn(trigger as any, 'getPostPullIdentityBindingPolicy').mockReturnValue('required');
  vi.spyOn(trigger, 'bindPulledImageIdentity').mockResolvedValue({});
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn(),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);

  await expect(
    trigger.performContainerUpdate(
      { dockerApi, auth: undefined, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
    ),
  ).rejects.toThrow(
    'Unable to pin Portainer stack 12 service pihole to the bound image digest: no immutable image identity was captured',
  );
  expect(redeploy).not.toHaveBeenCalled();
  expect(dockerApi.listContainers).not.toHaveBeenCalled();
});

test('performContainerUpdate leaves the stack content unpinned under an optional policy when digest pinning is off', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({ availabilityPolicy: 'warn' }),
  );
  vi.spyOn(trigger, 'recordSecurityAudit').mockReturnValue(undefined);
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    vi.fn().mockResolvedValue(undefined),
  );

  expect(result).toBe(true);
  expect(redeploy).toHaveBeenCalledWith(
    resolved.stack,
    resolved.updatedStackFileContent,
    resolved.updatedEnv,
  );
  expect(resolved.updatedStackFileContent).toBe(
    'services:\n  pihole:\n    image: pihole/pihole:2026.07.2\n',
  );
});

test('performContainerUpdate pins the stack content under an optional policy when the operator enables digest pinning', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  trigger.configuration.digestPinning = true;
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({ availabilityPolicy: 'warn' }),
  );
  vi.spyOn(trigger, 'recordSecurityAudit').mockReturnValue(undefined);
  const resolved = makeResolvedUpdate();
  // Unset so the pin log message falls back to the stack id, covering both
  // halves of that fallback.
  resolved.stack.Name = undefined;
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({
        Id: 'sha256:new',
        RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`],
      }),
    }),
    listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    vi.fn().mockResolvedValue(undefined),
  );

  const pinnedReference = `pihole/pihole:2026.07.2@${IMAGE_A_DIGEST}`;
  expect(result).toBe(true);
  expect(redeploy).toHaveBeenCalledWith(
    resolved.stack,
    `services:\n  pihole:\n    image: ${pinnedReference}\n`,
    resolved.updatedEnv,
  );
});

// applyPortainerDigestPin used to rewrite the stack file's image using the
// identity binder's normalised repository, which drops an explicit `docker.io/`
// prefix the operator wrote literally: `docker.io/library/nginx:1.27` came
// back as `library/nginx:1.27@sha256:...`. It now reuses the same
// preserveExplicitDockerIoPrefix helper the Docker/Dockercompose path uses, so
// the two cases below — an explicit `docker.io/` reference and a bare one —
// both come out matching what the stack file already named (DR-65).
test('performContainerUpdate preserves an explicit docker.io/ prefix when pinning the stack content', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  trigger.configuration.digestPinning = true;
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({ availabilityPolicy: 'warn' }),
  );
  vi.spyOn(trigger, 'recordSecurityAudit').mockReturnValue(undefined);
  const resolved = makeResolvedUpdate();
  resolved.serviceImage = 'docker.io/library/nginx:1.27';
  resolved.stackFileContent = 'services:\n  pihole:\n    image: docker.io/library/nginx:1.27\n';
  resolved.originalImage = 'docker.io/library/nginx:1.27';
  resolved.targetImage = 'docker.io/library/nginx:1.28';
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({
        Id: 'sha256:new',
        // The daemon records the pulled Hub image's RepoDigests under the
        // path it was pulled with, `library/nginx`, without the `docker.io/`
        // host that only the stack file spells out.
        RepoDigests: [`library/nginx@${IMAGE_A_DIGEST}`],
      }),
    }),
    listContainers: vi
      .fn()
      .mockResolvedValue([makeRunningReplica({ Image: 'docker.io/library/nginx:1.27' })]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    vi.fn().mockResolvedValue(undefined),
  );

  expect(result).toBe(true);
  expect(redeploy).toHaveBeenCalledWith(
    resolved.stack,
    `services:\n  pihole:\n    image: docker.io/library/nginx:1.28@${IMAGE_A_DIGEST}\n`,
    resolved.updatedEnv,
  );
});

test('performContainerUpdate pins a bare reference without inventing a docker.io/ prefix', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  trigger.configuration.digestPinning = true;
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({ availabilityPolicy: 'warn' }),
  );
  vi.spyOn(trigger, 'recordSecurityAudit').mockReturnValue(undefined);
  const resolved = makeResolvedUpdate();
  resolved.serviceImage = 'pihole/pihole:2026.05.0';
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({
        Id: 'sha256:new',
        RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`],
      }),
    }),
    listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    vi.fn().mockResolvedValue(undefined),
  );

  const pinnedReference = `pihole/pihole:2026.07.2@${IMAGE_A_DIGEST}`;
  expect(result).toBe(true);
  expect(redeploy).toHaveBeenCalledWith(
    resolved.stack,
    `services:\n  pihole:\n    image: ${pinnedReference}\n`,
    resolved.updatedEnv,
  );
});

test('performContainerUpdate leaves the stack content unpinned when digest pinning is enabled but no identity could be bound under a non-required policy', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  trigger.configuration.digestPinning = true;
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({ availabilityPolicy: 'warn' }),
  );
  vi.spyOn(trigger, 'recordSecurityAudit').mockReturnValue(undefined);
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    // No RepoDigests entry matches the pulled reference, so binding cannot
    // produce an identity; under `optional` this warns and continues instead
    // of throwing.
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    vi.fn().mockResolvedValue(undefined),
  );

  expect(result).toBe(true);
  expect(redeploy).toHaveBeenCalledWith(
    resolved.stack,
    resolved.updatedStackFileContent,
    resolved.updatedEnv,
  );
  expect(resolved.updatedStackFileContent).toBe(
    'services:\n  pihole:\n    image: pihole/pihole:2026.07.2\n',
  );
  expect(trigger.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('redeploying without a pinned image reference'),
  );
});

// An env-mode stack's `image:` line is a template the operator owns: the tag is
// a stack env variable and the update is that variable's value. Pinning has to
// go through the variable, because rewriting the image line would delete the
// `${VAR}` reference, leave `updatedEnv` writing a variable nothing reads, and
// silently move the stack to compose mode on the next `auto` cycle.
function makeResolvedEnvUpdate(overrides: Record<string, unknown> = {}) {
  const template = 'services:\n  pihole:\n    image: pihole/pihole:${PIHOLE_TAG:-2026.05.0}\n';
  return {
    mode: 'env' as const,
    stack: {
      Id: 12,
      Name: 'pihole',
      EndpointId: 1,
      Env: [{ name: 'PIHOLE_TAG', value: '2026.05.0' }],
    },
    stackFileContent: template,
    service: 'pihole',
    serviceImage: 'pihole/pihole:${PIHOLE_TAG:-2026.05.0}',
    versionVar: 'PIHOLE_TAG',
    originalImage: 'pihole/pihole:2026.05.0',
    targetImage: 'pihole/pihole:2026.07.2',
    targetTag: '2026.07.2',
    updatedStackFileContent: template,
    updatedEnv: [{ name: 'PIHOLE_TAG', value: '2026.07.2' }],
    ...overrides,
  };
}

test('performContainerUpdate pins an env-mode stack through the version variable and leaves the template alone', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  const resolved = makeResolvedEnvUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({
        Id: 'sha256:new',
        RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`],
      }),
    }),
    listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    vi.fn().mockResolvedValue(undefined),
  );

  expect(result).toBe(true);
  // The rendered reference is the bound identity, the stack text is untouched,
  // and the `${PIHOLE_TAG}` reference survives for the next cycle.
  expect(redeploy).toHaveBeenCalledWith(resolved.stack, resolved.stackFileContent, [
    { name: 'PIHOLE_TAG', value: `2026.07.2@${IMAGE_A_DIGEST}` },
  ]);
  expect(redeploy.mock.calls[0][1]).toContain('${PIHOLE_TAG:-2026.05.0}');
  expect(resolved.updatedStackFileContent).toBe(resolved.stackFileContent);
});

test('performContainerUpdate refuses an env-mode pin the version variable cannot express under a required policy', async () => {
  // `resolvePortainerUpdate` already refuses an env-mode stack whose variable
  // is not the whole image tag, so this exercises the pin block's own refusal
  // rather than depending on that upstream validation staying where it is.
  const trigger = makeTrigger({ skipEndpointVerification: true });
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  const resolved = makeResolvedEnvUpdate({ serviceImage: 'pihole/pihole:v${PIHOLE_TAG}' });
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({
        Id: 'sha256:new',
        RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`],
      }),
    }),
    listContainers: vi.fn(),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);

  await expect(
    trigger.performContainerUpdate(
      { dockerApi, auth: undefined, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
      undefined,
      vi.fn().mockResolvedValue(undefined),
    ),
  ).rejects.toThrow(
    `Unable to pin Portainer stack pihole service pihole to the bound image digest in env mode: pihole/pihole:2026.07.2@${IMAGE_A_DIGEST} cannot be expressed as the value of a version env variable that renders the whole image tag`,
  );
  expect(redeploy).not.toHaveBeenCalled();
  expect(dockerApi.listContainers).not.toHaveBeenCalled();
});

// The stack holds the pinned value from the moment it is redeployed, so the
// saved recovery record has to name that value. With the plain tag, recovery
// after a restart refused the env-mode stack Drydock had just written, and a
// reissued redeploy lost the pin.
describe('recovery of a pinned update after a restart', () => {
  const pinnedTag = `2026.07.2@${IMAGE_A_DIGEST}`;
  const targetReplica = makeRunningReplica({
    ImageID: 'sha256:new',
    Image: `pihole/pihole:${pinnedTag}`,
  });

  // Runs a pinned update and returns what it sent to Portainer and the record it saved.
  async function runPinnedUpdate(resolved: ReturnType<typeof makeResolvedEnvUpdate>) {
    const trigger = makeTrigger({ skipEndpointVerification: true });
    trigger.configuration.digestPinning = true;
    mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
    vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
    vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
    const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
    const save = vi
      .spyOn(updateOperationStore, 'updateOperation')
      .mockReturnValue(undefined as never);
    const dockerApi = {
      getImage: vi.fn().mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          Id: 'sha256:new',
          RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`],
        }),
      }),
      listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
    };
    await trigger.performContainerUpdate(
      { dockerApi, auth: undefined, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
      { operationId: 'portainer-operation' },
      vi.fn().mockResolvedValue(undefined),
    );
    const [, stackFile, env] = redeploy.mock.calls[0];
    const portainerRecovery = save.mock.calls
      .map(([, patch]) => (patch as { portainerRecovery?: unknown }).portainerRecovery)
      .find(Boolean);
    redeploy.mockClear();
    return { trigger, redeploy, stackFile, env, portainerRecovery };
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    ['env', () => makeResolvedEnvUpdate()],
    ['compose', () => makeResolvedUpdate()],
  ])('finishes a landed %s-mode update without another redeploy', async (_mode, resolve) => {
    const { trigger, redeploy, stackFile, env, portainerRecovery } = await runPinnedUpdate(
      resolve() as never,
    );
    const container = makeContainer();
    mockPendingRecoveryOperation(container, { portainerRecovery });
    vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
      ...BOUND_RECOVERY_STACK,
      Env: env,
    } as never);
    vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(stackFile);
    const markTerminal = vi
      .spyOn(updateOperationStore, 'markOperationTerminal')
      .mockReturnValue(undefined as never);

    await trigger.reconcileInProgressContainerUpdateOperation(
      { listContainers: vi.fn().mockResolvedValue([targetReplica]) },
      container,
      trigger.log,
    );

    expect(redeploy).not.toHaveBeenCalled();
    expect(markTerminal).toHaveBeenCalledWith('portainer-operation', {
      status: 'succeeded',
      phase: 'succeeded',
    });
  });

  test.each([
    ['env', () => makeResolvedEnvUpdate()],
    ['compose', () => makeResolvedUpdate()],
  ])('keeps the pin when it reissues a %s-mode redeploy', async (_mode, resolve) => {
    const resolved = resolve();
    const { trigger, redeploy, stackFile, env, portainerRecovery } = await runPinnedUpdate(
      resolved as never,
    );
    const container = makeContainer();
    mockPendingRecoveryOperation(container, { portainerRecovery });
    vi.spyOn(trigger, 'getPortainerStack').mockResolvedValue({
      ...BOUND_RECOVERY_STACK,
      Env: resolved.stack.Env,
    } as never);
    vi.spyOn(trigger, 'getPortainerStackFile').mockResolvedValue(resolved.stackFileContent);
    vi.spyOn(updateOperationStore, 'markOperationTerminal').mockReturnValue(undefined as never);

    await trigger.reconcileInProgressContainerUpdateOperation(
      { listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]) },
      container,
      trigger.log,
    );

    expect(redeploy).toHaveBeenCalledTimes(1);
    expect(redeploy).toHaveBeenCalledWith(expect.anything(), stackFile, env);
    expect(JSON.stringify([stackFile, env])).toContain(pinnedTag);
  });
});

test('performContainerUpdate warns and redeploys unpinned when an env-mode pin cannot be expressed under an optional policy', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  trigger.configuration.digestPinning = true;
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({ availabilityPolicy: 'warn' }),
  );
  vi.spyOn(trigger, 'recordSecurityAudit').mockReturnValue(undefined);
  const resolved = makeResolvedEnvUpdate({ serviceImage: 'pihole/pihole:v${PIHOLE_TAG}' });
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({
        Id: 'sha256:new',
        RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`],
      }),
    }),
    listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    vi.fn().mockResolvedValue(undefined),
  );

  expect(result).toBe(true);
  expect(trigger.log.warn).toHaveBeenCalledWith(expect.stringContaining('in env mode'));
  expect(redeploy).toHaveBeenCalledWith(resolved.stack, resolved.stackFileContent, [
    { name: 'PIHOLE_TAG', value: '2026.07.2' },
  ]);
});

test('performContainerUpdate treats a running replica pinned by a previous cycle as the same original image', async () => {
  // The prior redeploy under `required` left the running container's Image
  // field as `repo:tag@sha256:...`; the freshly resolved originalImage from
  // the registry is the plain `repo:tag`. The shared-identity guard has to
  // treat these as the same original image or every second cycle would refuse
  // to update a stack it had just pinned.
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:old',
        Image: `pihole/pihole:2026.05.0@${IMAGE_A_DIGEST}`,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
  );

  expect(result).toBe(true);
  expect(resolved.originalImageId).toBe('sha256:old');
  expect(redeploy).toHaveBeenCalledOnce();
});

test('performContainerUpdate never lets a retag after the PUT reach the container Portainer creates when the stack is pinned', async () => {
  // Demonstrates the fix directly: the mutable tag is retagged to a different
  // image after the PUT is issued (simulating a registry retag racing the
  // redeploy), but because the stack content carries the pinned digest rather
  // than the tag, the container Portainer creates still matches the image the
  // gate scanned and convergence succeeds. Contrast with
  // `makeSwapDuringRedeployScenario`, which reproduces the unpinned failure.
  const trigger = makeTrigger({ skipEndpointVerification: true });
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);

  const pinnedReference = `pihole/pihole:2026.07.2@${IMAGE_A_DIGEST}`;
  const labels = {
    'com.docker.compose.project': 'pihole',
    'com.docker.compose.service': 'pihole',
  };
  const previousReplica = {
    State: 'running',
    ImageID: ORIGINAL_IMAGE_ID,
    Image: 'pihole/pihole:2026.05.0',
    Labels: labels,
  };
  // What Portainer creates from the pinned stack content: the digest the gate
  // scanned, never whatever the mutable tag is retagged to afterward.
  const pinnedReplica = {
    State: 'running',
    ImageID: IMAGE_A_ID,
    Image: pinnedReference,
    Labels: labels,
  };
  let running = previousReplica;
  let tagRetagged = false;
  const dockerApi = {
    getImage: vi.fn((reference: string) => ({
      inspect: vi
        .fn()
        .mockResolvedValue(
          reference === 'pihole/pihole:2026.07.2' && tagRetagged
            ? { Id: IMAGE_B_ID, RepoDigests: [`pihole/pihole@${IMAGE_B_DIGEST}`] }
            : { Id: IMAGE_A_ID, RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`] },
        ),
    })),
    listContainers: vi.fn(async () => [running]),
  };
  const redeploy = vi
    .spyOn(trigger, 'redeployPortainerStack')
    .mockImplementation(async (_stack, stackFileContent) => {
      // The retag lands after the PUT, while Portainer is still resolving the
      // redeploy against the stack content already sent.
      tagRetagged = true;
      running = (stackFileContent as string).includes(pinnedReference)
        ? pinnedReplica
        : previousReplica;
    });

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    vi.fn().mockResolvedValue(undefined),
  );

  expect(result).toBe(true);
  expect(redeploy).toHaveBeenCalledOnce();
  expect((redeploy.mock.calls[0][1] as string).includes(pinnedReference)).toBe(true);
  expect(running).toBe(pinnedReplica);
  expect(running.ImageID).toBe(IMAGE_A_ID);
});

test('performContainerUpdate fails closed when the pulled image cannot be pinned', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn(),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  const hook = vi.fn().mockResolvedValue(undefined);

  await expect(
    trigger.performContainerUpdate(
      { dockerApi, auth: undefined, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
      undefined,
      hook,
    ),
  ).rejects.toThrow('Unable to bind security gate to the pulled image for pihole');
  expect(hook).not.toHaveBeenCalled();
  expect(redeploy).not.toHaveBeenCalled();
  expect(dockerApi.listContainers).not.toHaveBeenCalled();
});

test('performContainerUpdate records the skipped scan and keeps the deferred lifecycle under warn', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  mockGetSecurityConfiguration.mockReturnValue(
    createSecurityConfiguration({ availabilityPolicy: 'warn' }),
  );
  const audit = vi.spyOn(trigger, 'recordSecurityAudit').mockReturnValue(undefined);
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([makeRunningReplica()]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValue(undefined);
  const hook = vi.fn().mockResolvedValue(undefined);

  const result = await trigger.performContainerUpdate(
    { dockerApi, auth: undefined, newImage: resolved.targetImage },
    makeContainer(),
    trigger.log,
    undefined,
    hook,
  );

  expect(result).toBe(true);
  expect(hook).toHaveBeenCalledWith('', undefined, { skipSecurityGate: true });
  expect(audit).toHaveBeenCalledWith(
    'security-scan-skipped',
    expect.objectContaining({ name: 'pihole' }),
    'error',
    expect.stringContaining('DD_SECURITY_AVAILABILITY_POLICY=warn'),
  );
  expect(redeploy).toHaveBeenCalledOnce();
});

test('performContainerUpdate anchors the redeploy identity on the scanned digest', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const pinnedReference = `pihole/pihole:2026.07.2@${IMAGE_A_DIGEST}`;
  // Three inspections, in order: the tag at bind time, the digest that bind
  // produced, then the tag again just before the PUT. The identity the
  // convergence check uses comes from the second one, so the third compares the
  // tag against the image the gate scanned instead of against another reading
  // of the same mutable tag. That is what closes A -> B -> A: the tag is read
  // once, for the bind, and moving it back before the re-read can no longer
  // hide that it stopped resolving to the scanned image in between.
  const inspect = vi
    .fn()
    // Pull and bind: the tag resolves to image A.
    .mockResolvedValueOnce({ Id: IMAGE_A_ID, RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`] })
    // The pinned digest still resolves to image A, which is what the gate scans.
    .mockResolvedValueOnce({ Id: IMAGE_A_ID, RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`] })
    // Pre-PUT re-read: the tag now resolves to image B.
    .mockResolvedValueOnce({ Id: IMAGE_B_ID, RepoDigests: [`pihole/pihole@${IMAGE_B_DIGEST}`] });
  const dockerApi = {
    getImage: vi.fn((_reference: string) => ({ inspect })),
    listContainers: vi.fn(),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  const hook = vi.fn().mockResolvedValue(undefined);

  await expect(
    trigger.performContainerUpdate(
      { dockerApi, auth: undefined, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
      undefined,
      hook,
    ),
  ).rejects.toThrow('Pulled image identity changed during the post-pull hook');

  expect(dockerApi.getImage.mock.calls.map((call) => call[0])).toStrictEqual([
    'pihole/pihole:2026.07.2',
    pinnedReference,
    'pihole/pihole:2026.07.2',
  ]);
  expect(hook).toHaveBeenCalledWith('', pinnedReference, { skipSecurityGate: false });
  expect(resolved.targetImageId).toBe(IMAGE_A_ID);
  expect(redeploy).not.toHaveBeenCalled();
  expect(dockerApi.listContainers).not.toHaveBeenCalled();
});

function makeSwapDuringRedeployScenario(trigger) {
  const resolved = makeResolvedUpdate();
  resolved.updatedStackFileContent = 'services:\n  pihole:\n    image: pihole/pihole:2026.07.2';
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const labels = {
    'com.docker.compose.project': 'pihole',
    'com.docker.compose.service': 'pihole',
  };
  const previousReplica = {
    State: 'running',
    ImageID: ORIGINAL_IMAGE_ID,
    Image: 'pihole/pihole:2026.05.0',
    Labels: labels,
  };
  // Portainer resolved the tag itself while deploying and created image B, which
  // is not the image the gate scanned.
  const swappedReplica = {
    State: 'running',
    ImageID: IMAGE_B_ID,
    Image: 'pihole/pihole:2026.07.2',
    Labels: labels,
  };
  let running = previousReplica;
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({
        Id: IMAGE_A_ID,
        RepoDigests: [`pihole/pihole@${IMAGE_A_DIGEST}`],
      }),
    }),
    listContainers: vi.fn(async () => [running]),
  };
  const applyStackFile = (stackFileContent: string) => {
    running = stackFileContent === resolved.stackFileContent ? previousReplica : swappedReplica;
  };
  return { resolved, dockerApi, applyStackFile };
}

test('performContainerUpdate restores the previous stack when the redeploy lands on an unscanned image', async () => {
  vi.useFakeTimers();
  const trigger = makeTrigger({ skipEndpointVerification: true });
  trigger.configuration.redeployTimeout = 1;
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  const { resolved, dockerApi, applyStackFile } = makeSwapDuringRedeployScenario(trigger);
  const redeploy = vi
    .spyOn(trigger, 'redeployPortainerStack')
    .mockImplementation(async (_stack, stackFileContent) => {
      applyStackFile(stackFileContent);
    });

  const updatePromise = trigger
    .performContainerUpdate(
      { dockerApi, auth: undefined, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
      undefined,
      vi.fn().mockResolvedValue(undefined),
    )
    .catch((error: unknown) => error);
  for (let advance = 0; advance < 4; advance += 1) {
    await vi.advanceTimersByTimeAsync(2000);
  }
  const error = (await updatePromise) as Error;

  // The update failed on its own convergence, and only on that: the restore is
  // reported in the message whenever it does not land, so an unsuffixed message
  // is the assertion that the previous stack came back.
  expect(error.message).toBe(
    'Timed out waiting for Portainer stack pihole service pihole to use pihole/pihole:2026.07.2',
  );
  expect(error.message).not.toContain('Portainer restore failed');
  expect(trigger.log.info).toHaveBeenCalledWith(
    'Portainer redeploy verified: pihole now uses pihole/pihole:2026.05.0',
  );
  expect(redeploy).toHaveBeenCalledTimes(2);
  expect(redeploy.mock.calls[0][1]).toBe(resolved.updatedStackFileContent);
  expect(redeploy.mock.calls[1][1]).toBe(resolved.stackFileContent);
  vi.useRealTimers();
});

test('performContainerUpdate reports a restore that fails after an unscanned redeploy', async () => {
  vi.useFakeTimers();
  const trigger = makeTrigger({ skipEndpointVerification: true });
  trigger.configuration.redeployTimeout = 1;
  mockGetSecurityConfiguration.mockReturnValue(createSecurityConfiguration());
  const { resolved, dockerApi, applyStackFile } = makeSwapDuringRedeployScenario(trigger);
  const redeploy = vi
    .spyOn(trigger, 'redeployPortainerStack')
    .mockImplementationOnce(async (_stack, stackFileContent) => {
      applyStackFile(stackFileContent);
    })
    .mockRejectedValueOnce(new Error('Portainer rejected the restore PUT'));

  const updatePromise = trigger
    .performContainerUpdate(
      { dockerApi, auth: undefined, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
      undefined,
      vi.fn().mockResolvedValue(undefined),
    )
    .catch((error: unknown) => error);
  for (let advance = 0; advance < 4; advance += 1) {
    await vi.advanceTimersByTimeAsync(2000);
  }
  const error = (await updatePromise) as Error;

  expect(error.message).toBe(
    'Timed out waiting for Portainer stack pihole service pihole to use pihole/pihole:2026.07.2 (Portainer restore failed: Portainer rejected the restore PUT)',
  );
  expect(redeploy).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});

test.each([
  ['mixed image IDs', ['sha256:old', 'sha256:other']],
  ['missing image ID', ['sha256:old', undefined]],
])('performContainerUpdate rejects baselines with %s', async (_label, imageIds) => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue(
      imageIds.map((ImageID) => ({
        State: 'running',
        ImageID,
        Image: 'pihole/pihole:2026.05.0',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      })),
    ),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  await expect(
    trigger.performContainerUpdate(
      { dockerApi, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
    ),
  ).rejects.toThrow('one original image identity');
  expect(redeploy).not.toHaveBeenCalled();
});

test('waitForPortainerRedeploy canonicalizes Docker Hub aliases and tags', async () => {
  const trigger = makeTrigger();
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:target',
        Image: 'registry-1.docker.io/library/nginx:1',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  await expect(
    trigger.waitForPortainerRedeploy(
      dockerApi,
      makeContainer(),
      {
        ...makeResolvedUpdate(),
        targetImage: 'docker.io/library/nginx:1',
        targetImageId: 'sha256:target',
      },
      trigger.log,
    ),
  ).resolves.toBeUndefined();
});

test('performContainerUpdate waits for original convergence after an uncertain restore PUT', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:old',
        Image: resolved.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  const primary = new Error('target convergence failed');
  const redeploy = vi
    .spyOn(trigger, 'redeployPortainerStack')
    .mockRejectedValueOnce(new Error('target PUT uncertain'))
    .mockRejectedValueOnce(new Error('restore PUT uncertain'));
  const wait = vi
    .spyOn(trigger, 'waitForPortainerRedeploy')
    .mockRejectedValueOnce(primary)
    .mockResolvedValueOnce(undefined);
  await expect(
    trigger.performContainerUpdate(
      { dockerApi, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
    ),
  ).rejects.toThrow('target PUT uncertain (Portainer restore failed: restore PUT uncertain)');
  expect(redeploy).toHaveBeenCalledTimes(2);
  expect(wait).toHaveBeenCalledOnce();
});

test('performContainerUpdate aborts before Portainer PUT when the pulled image changes during the hook', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const inspect = vi
    .fn()
    .mockResolvedValueOnce({ Id: 'sha256:approved' })
    .mockResolvedValueOnce({ Id: 'sha256:approved' })
    .mockResolvedValueOnce({ Id: 'sha256:changed' });
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({ inspect }),
    listContainers: vi.fn(),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  await expect(
    trigger.performContainerUpdate(
      { dockerApi, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
      undefined,
      vi.fn().mockResolvedValue(undefined),
    ),
  ).rejects.toThrow('changed during the post-pull hook');
  expect(redeploy).not.toHaveBeenCalled();
  expect(dockerApi.listContainers).not.toHaveBeenCalled();
});

test('performContainerUpdate waits for target convergence after an uncertain PUT before restoring', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:old',
        Image: 'pihole/pihole:2026.05.0',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  const redeploy = vi
    .spyOn(trigger, 'redeployPortainerStack')
    .mockRejectedValueOnce(new Error('timeout'));
  const wait = vi.spyOn(trigger, 'waitForPortainerRedeploy').mockResolvedValueOnce(undefined);
  await expect(
    trigger.performContainerUpdate(
      { dockerApi, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
    ),
  ).resolves.toBe(true);
  expect(wait).toHaveBeenCalledOnce();
  expect(redeploy).toHaveBeenCalledOnce();
});

test('preview handles absent and errored base previews and enriches a valid preview', async () => {
  const trigger = makeTrigger();
  const basePreview = vi.spyOn(DockerBase.prototype, 'preview');
  basePreview.mockResolvedValueOnce(undefined);
  await expect(trigger.preview(makeContainer())).resolves.toBeUndefined();
  basePreview.mockResolvedValueOnce({ error: 'not eligible' });
  await expect(trigger.preview(makeContainer())).resolves.toEqual({ error: 'not eligible' });
  basePreview.mockResolvedValueOnce({ newImage: 'pihole/pihole:2026.07.2' });
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(makeResolvedUpdate());
  await expect(trigger.preview(makeContainer())).resolves.toMatchObject({
    portainer: { stackId: 12, service: 'pihole', mode: 'compose' },
  });
  basePreview.mockResolvedValueOnce({ newImage: 'pihole/pihole:2026.07.2' });
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue({
    ...makeResolvedUpdate(),
    mode: 'env',
    versionVar: 'PIHOLE_TAG',
  });
  await expect(trigger.preview(makeContainer())).resolves.toMatchObject({
    portainer: { mutation: { intent: 'update-portainer-stack-env' } },
  });
  basePreview.mockRestore();
});

test('runPreRuntimeUpdateLifecycle skips dry-run preparation and delegates otherwise', async () => {
  const trigger = makeTrigger();
  const baseLifecycle = vi.spyOn(DockerBase.prototype, 'runPreRuntimeUpdateLifecycle');
  const insertBackup = vi.spyOn(trigger, 'insertContainerImageBackup');
  trigger.configuration.dryrun = true;
  await expect(
    trigger.runPreRuntimeUpdateLifecycle({}, makeContainer(), trigger.log),
  ).resolves.toBeUndefined();
  expect(insertBackup).not.toHaveBeenCalled();
  baseLifecycle.mockClear();
  trigger.configuration.dryrun = false;
  baseLifecycle.mockResolvedValueOnce(undefined);
  await trigger.runPreRuntimeUpdateLifecycle({}, makeContainer(), trigger.log, {
    operationId: '1',
  });
  expect(baseLifecycle).toHaveBeenCalledOnce();
  baseLifecycle.mockRestore();
});

test('performContainerUpdate restores the original stack after a failed redeploy wait', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:old',
        Image: resolved.originalImage,
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  const redeploy = vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  const primary = new Error('target convergence failed');
  const restore = 'restore convergence failed';
  vi.spyOn(trigger, 'waitForPortainerRedeploy')
    .mockRejectedValueOnce(primary)
    .mockRejectedValueOnce(restore);
  await expect(
    trigger.performContainerUpdate(
      { dockerApi, auth: undefined, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
    ),
  ).rejects.toThrow(
    'target convergence failed (Portainer restore failed: restore convergence failed)',
  );
  expect(redeploy).toHaveBeenCalledTimes(2);
  expect(redeploy.mock.calls[1][1]).toBe(resolved.stackFileContent);
  expect(redeploy.mock.calls[1][2]).toEqual([]);
});

test('performContainerUpdate rejects digest updates and unavailable or stopped Docker replicas', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const digest = makeContainer({ updateKind: { kind: 'digest' } });
  await expect(
    trigger.performContainerUpdate(
      { dockerApi: {}, newImage: 'pihole/pihole@sha256:new' },
      digest,
      trigger.log,
    ),
  ).rejects.toThrow('only supports tag updates');
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  await expect(
    trigger.performContainerUpdate(
      {
        dockerApi: {
          getImage: vi.fn().mockReturnValue({
            inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
          }),
        },
        newImage: resolved.targetImage,
      },
      makeContainer(),
      trigger.log,
    ),
  ).rejects.toThrow('Docker listContainers is unavailable');
  await expect(
    trigger.performContainerUpdate(
      {
        dockerApi: {
          getImage: vi.fn().mockReturnValue({
            inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
          }),
          listContainers: vi.fn().mockResolvedValue([{ State: 'exited', Labels: {} }]),
        },
        newImage: resolved.targetImage,
      },
      makeContainer(),
      trigger.log,
    ),
  ).rejects.toThrow('no running replicas');
});

test('performContainerUpdate preserves the primary wait error when restoration succeeds', async () => {
  const trigger = makeTrigger({ skipEndpointVerification: true });
  const resolved = makeResolvedUpdate();
  vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue(resolved);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  const dockerApi = {
    getImage: vi.fn().mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:new' }),
    }),
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:old',
        Image: 'pihole/pihole:2026.05.0',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  vi.spyOn(trigger, 'redeployPortainerStack').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'waitForPortainerRedeploy')
    .mockRejectedValueOnce(new Error('primary wait error'))
    .mockResolvedValueOnce(undefined);
  await expect(
    trigger.performContainerUpdate(
      { dockerApi, newImage: resolved.targetImage },
      makeContainer(),
      trigger.log,
    ),
  ).rejects.toThrow('primary wait error');
});

test('waitForPortainerRedeploy ignores exited historical replicas', async () => {
  const trigger = makeTrigger();
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:target',
        Image: 'pihole/pihole:2026.07.2',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
      {
        State: 'exited',
        ImageID: 'sha256:old',
        Image: 'pihole/pihole:2026.05.0',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  await expect(
    trigger.waitForPortainerRedeploy(
      dockerApi,
      makeContainer(),
      { ...makeResolvedUpdate(), targetImageId: 'sha256:target', prePutRunningReplicas: 1 },
      trigger.log,
    ),
  ).resolves.toBeUndefined();
});

test('waitForPortainerRedeploy uses safe service fallback names and times out without an image', async () => {
  vi.useFakeTimers();
  const trigger = makeTrigger();
  trigger.configuration.redeployTimeout = 1;
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'exited',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  const waitPromise = expect(
    trigger.waitForPortainerRedeploy(
      dockerApi,
      makeContainer(),
      { ...makeResolvedUpdate(), stack: { Id: 12 }, prePutRunningReplicas: 1 },
      trigger.log,
    ),
  ).rejects.toThrow('Timed out waiting for Portainer stack 12 service pihole');
  await vi.advanceTimersByTimeAsync(2000);
  await waitPromise;
  vi.useRealTimers();
});

test('waitForPortainerRedeploy identifies a target without a name or id', async () => {
  const trigger = makeTrigger();
  const dockerApi = {
    listContainers: vi.fn().mockResolvedValue([
      {
        State: 'running',
        ImageID: 'sha256:target',
        Image: 'pihole/pihole:2026.07.2',
        Labels: {
          'com.docker.compose.project': 'pihole',
          'com.docker.compose.service': 'pihole',
        },
      },
    ]),
  };
  await expect(
    trigger.waitForPortainerRedeploy(
      dockerApi,
      makeContainer(),
      { ...makeResolvedUpdate(), targetImageId: 'sha256:target' },
      trigger.log,
    ),
  ).resolves.toBeUndefined();
});

test('waitForPortainerRedeploy fails when Docker verification is unavailable', async () => {
  const trigger = makeTrigger();
  await expect(
    trigger.waitForPortainerRedeploy(undefined, makeContainer(), makeResolvedUpdate(), trigger.log),
  ).rejects.toThrow('Docker listContainers is unavailable');
});

test('verifyPortainerEndpoint fails closed when identity inputs are invalid', async () => {
  const trigger = makeTrigger();
  const container = makeContainer();
  await expect(trigger.verifyPortainerEndpoint(undefined, container, undefined)).rejects.toThrow(
    'valid endpoint',
  );
  await expect(trigger.verifyPortainerEndpoint(1, container, {})).rejects.toThrow(
    'data is unavailable',
  );
  await expect(
    trigger.verifyPortainerEndpoint(
      1,
      { id: undefined },
      {
        Id: 'container-id',
        Image: 'sha256:old',
        Config: { Image: 'pihole/pihole:2026.05.0' },
        State: { Running: true, Status: 'running' },
      },
    ),
  ).rejects.toThrow('data is unavailable');
  await expect(
    trigger.verifyPortainerEndpoint(1, container, {
      Id: 'different-container',
      Image: 'sha256:old',
      Config: { Image: 'pihole/pihole:2026.05.0' },
      State: { Running: true, Status: 'running' },
    }),
  ).rejects.toThrow('watched Docker container');
});

describe('Portainer redeploy stays up past the first running sighting', () => {
  const replica = (overrides: Record<string, unknown> = {}) => ({
    Id: 'new-id',
    State: 'running',
    ImageID: 'sha256:target',
    Image: 'pihole/pihole:2026.07.2',
    Labels: {
      'com.docker.compose.project': 'pihole',
      'com.docker.compose.service': 'pihole',
    },
    ...overrides,
  });
  const up = (restartCount = 0) => ({
    RestartCount: restartCount,
    State: { Running: true, Restarting: false, ExitCode: 0 },
  });
  const resolved = () => ({ ...makeResolvedUpdate(), targetImageId: 'sha256:target' });
  const timedOut =
    'Timed out waiting for Portainer stack pihole service pihole to use pihole/pihole:2026.07.2';

  function setup({ listings = [[replica()]], inspections = [up()] as unknown[] } = {}) {
    const listContainers = vi.fn();
    for (const listing of listings) {
      listContainers.mockResolvedValueOnce(listing);
    }
    listContainers.mockResolvedValue(listings.at(-1));
    let inspected = 0;
    const inspect = vi.fn(async () => {
      const inspection = inspections[Math.min(inspected++, inspections.length - 1)];
      if (inspection instanceof Error) {
        throw inspection;
      }
      return inspection;
    });
    const getContainer = vi.fn(() => ({ inspect }));
    const trigger = makeTrigger();
    trigger.postStartLivenessGraceMs = 2000;
    trigger.configuration.redeployTimeout = 20000;
    return { trigger, inspect, dockerApi: { listContainers, getContainer } };
  }

  async function waitFor(trigger, dockerApi) {
    const outcome = trigger
      .waitForPortainerRedeploy(dockerApi, makeContainer(), resolved(), trigger.log)
      .then(
        () => 'verified',
        (error: Error) => error.message,
      );
    await vi.runAllTimersAsync();
    return outcome;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('lists again after the grace period before reporting success', async () => {
    const { trigger, dockerApi } = setup();
    let done = false;
    const wait = trigger
      .waitForPortainerRedeploy(dockerApi, makeContainer(), resolved(), trigger.log)
      .then(() => {
        done = true;
      });

    await vi.advanceTimersByTimeAsync(1999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;

    expect(dockerApi.listContainers).toHaveBeenCalledTimes(2);
    expect(dockerApi.getContainer).toHaveBeenCalledWith('new-id');
  });

  test('a grace period of 0 accepts the first running sighting', async () => {
    const { trigger, dockerApi } = setup();
    trigger.postStartLivenessGraceMs = 0;

    await expect(waitFor(trigger, dockerApi)).resolves.toBe('verified');

    expect(dockerApi.listContainers).toHaveBeenCalledTimes(1);
    expect(dockerApi.getContainer).not.toHaveBeenCalled();
  });

  test('times out a service whose restart count keeps rising', async () => {
    let restarts = 0;
    const { trigger, dockerApi } = setup();
    dockerApi.getContainer.mockImplementation(() => ({
      inspect: vi.fn(async () => up(restarts++)),
    }));

    await expect(waitFor(trigger, dockerApi)).resolves.toBe(
      `${timedOut}: the container is restarting repeatedly after start`,
    );
  });

  test('reports the exit code of a replica the listing shows restarting', async () => {
    const { trigger, dockerApi } = setup({
      listings: [[replica({ State: 'restarting' })]],
      inspections: [{ RestartCount: 6, State: { Running: true, Restarting: true, ExitCode: 2 } }],
    });

    await expect(waitFor(trigger, dockerApi)).resolves.toBe(
      `${timedOut}: the container is restarting repeatedly after start with exit code 2`,
    );
  });

  test('accepts a single restart that has settled, after a longer window', async () => {
    const { trigger, dockerApi } = setup({ inspections: [up(1)] });
    let done = false;
    const wait = trigger
      .waitForPortainerRedeploy(dockerApi, makeContainer(), resolved(), trigger.log)
      .then(() => {
        done = true;
      });

    await vi.advanceTimersByTimeAsync(4999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;
  });

  test('observes again when the first restart happens during the window', async () => {
    const { trigger, dockerApi } = setup({ inspections: [up(0), up(1)] });

    await expect(waitFor(trigger, dockerApi)).resolves.toBe('verified');

    expect(dockerApi.listContainers).toHaveBeenCalledTimes(4);
  });

  test('keeps polling while replicas are still being replaced', async () => {
    const { trigger, dockerApi } = setup({
      listings: [[replica({ Id: 'first-id' })], [replica()]],
    });

    await expect(waitFor(trigger, dockerApi)).resolves.toBe('verified');

    expect(dockerApi.listContainers).toHaveBeenCalledTimes(4);
  });

  test('compares replicas by id, not by listing order', async () => {
    const a = replica({ Id: 'a' });
    const b = replica({ Id: 'b' });
    const { trigger, dockerApi } = setup({
      listings: [
        [a, b],
        [b, a],
      ],
    });

    await expect(waitFor(trigger, dockerApi)).resolves.toBe('verified');

    expect(dockerApi.listContainers).toHaveBeenCalledTimes(2);
  });

  test('does not report success for a replica that exits during the window', async () => {
    const { trigger, dockerApi } = setup({
      listings: [[replica()], [replica({ State: 'exited' })]],
    });

    await expect(waitFor(trigger, dockerApi)).resolves.toBe(timedOut);
  });

  test.each([
    ['is down', { State: { Running: false, ExitCode: 1 } }],
    ['is restarting', { State: { Running: true, Restarting: true, ExitCode: 1 } }],
  ])('observes again when inspect says the replica %s', async (_label, inspection) => {
    const { trigger, dockerApi } = setup({ inspections: [up(), inspection, up()] });

    await expect(waitFor(trigger, dockerApi)).resolves.toBe('verified');

    expect(dockerApi.listContainers).toHaveBeenCalledTimes(4);
  });

  test.each([
    ['a failing inspect', { inspections: [new Error('proxy denied')] }],
    ['an inspection without fields', { inspections: [{}] }],
    ['a replica without an id', { listings: [[replica({ Id: undefined })]] }],
  ])('treats %s as no evidence', async (_label, options) => {
    const { trigger, dockerApi } = setup(options);

    await expect(waitFor(trigger, dockerApi)).resolves.toBe('verified');
  });

  test('relies on the listing when the client cannot inspect', async () => {
    const { trigger, dockerApi } = setup();

    await expect(waitFor(trigger, { listContainers: dockerApi.listContainers })).resolves.toBe(
      'verified',
    );
  });
});

describe('Portainer redeploy verification keeps to one deadline', () => {
  const replica = (overrides: Record<string, unknown> = {}) => ({
    Id: 'new-id',
    State: 'running',
    ImageID: 'sha256:target',
    Image: 'pihole/pihole:2026.07.2',
    Labels: {
      'com.docker.compose.project': 'pihole',
      'com.docker.compose.service': 'pihole',
    },
    ...overrides,
  });
  const up = (restartCount = 0) => ({ RestartCount: restartCount, State: { Running: true } });
  const timedOut =
    'Timed out waiting for Portainer stack pihole service pihole to use pihole/pihole:2026.07.2';

  function setup({ timeoutMs = 3000, graceMs = 2000 } = {}) {
    const listContainers = vi.fn().mockResolvedValue([replica()]);
    const inspect = vi.fn().mockResolvedValue(up());
    const getContainer = vi.fn(() => ({ inspect }));
    const trigger = makeTrigger();
    trigger.postStartLivenessGraceMs = graceMs;
    trigger.configuration.redeployTimeout = timeoutMs;
    return { trigger, listContainers, inspect, getContainer };
  }

  async function waitFor({ trigger, listContainers, getContainer }) {
    const startedAt = Date.now();
    let elapsedMs = 0;
    const outcome = trigger
      .waitForPortainerRedeploy(
        { listContainers, getContainer },
        makeContainer(),
        { ...makeResolvedUpdate(), targetImageId: 'sha256:target' },
        trigger.log,
      )
      .then(
        () => 'verified',
        (error: Error) => error.message,
      )
      .finally(() => {
        elapsedMs = Date.now() - startedAt;
      });
    await vi.runAllTimersAsync();
    const result = await outcome;
    return { result, elapsedMs };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('shortens the window of a late first match so it ends at the deadline', async () => {
    const run = setup();
    run.listContainers.mockResolvedValueOnce([]);

    await expect(waitFor(run)).resolves.toEqual({ result: 'verified', elapsedMs: 3000 });
  });

  test('never accepts a shortened window once a replica has looked unstable', async () => {
    const run = setup({ timeoutMs: 5000 });
    run.listContainers
      .mockResolvedValueOnce([replica()])
      .mockResolvedValueOnce([replica({ State: 'exited' })])
      .mockResolvedValue([replica()]);

    await expect(waitFor(run)).resolves.toEqual({ result: timedOut, elapsedMs: 5000 });
  });

  test('does not shorten the window for a replica that has already restarted', async () => {
    const run = setup({ timeoutMs: 3000 });
    run.inspect.mockResolvedValue(up(1));

    await expect(waitFor(run)).resolves.toEqual({ result: timedOut, elapsedMs: 3000 });
  });

  test('gives up on an inspect that never answers', async () => {
    const run = setup({ timeoutMs: 10_000 });
    run.inspect.mockReturnValueOnce(new Promise(() => undefined));

    const { result, elapsedMs } = await waitFor(run);

    expect(result).toBe('verified');
    expect(elapsedMs).toBeLessThanOrEqual(12_000);
    expect(run.trigger.log.debug).toHaveBeenCalledWith(
      'Unable to inspect replica new-id (Docker did not answer within 10000ms)',
    );
  });

  test('gives up on a listing that never answers', async () => {
    const run = setup();
    run.listContainers.mockReturnValue(new Promise(() => undefined));

    await expect(waitFor(run)).resolves.toEqual({
      result: `${timedOut}: unable to list containers (Docker did not answer within 3000ms)`,
      elapsedMs: 3000,
    });
  });

  test('asks again when the second listing fails', async () => {
    const run = setup({ timeoutMs: 20_000 });
    run.listContainers
      .mockResolvedValueOnce([replica()])
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValue([replica()]);

    await expect(waitFor(run)).resolves.toMatchObject({ result: 'verified' });
  });

  test('a grace period of 0 never inspects, even for a restarting replica', async () => {
    const run = setup({ graceMs: 0 });
    run.listContainers.mockResolvedValue([replica({ State: 'restarting' })]);

    await expect(waitFor(run)).resolves.toMatchObject({ result: timedOut });
    expect(run.getContainer).not.toHaveBeenCalled();
  });
});
