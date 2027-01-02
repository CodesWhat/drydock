import { resolveRollbackImageReference } from '../../../util/backup.js';
import {
  configurationValid,
  createSecurityConfiguration,
  createTriggerContainer,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';
import {
  DockerReadTimeoutError,
  readWithDeadline,
  retryStalledRead,
} from './docker-read-deadline.js';

registerCommonDockerBeforeEach();
const { mockGetSecurityConfiguration, mockInsertOperation, mockNoteCommittedImageCleanupFailure } =
  getDockerTestMocks();

const IMAGE = `sha256:${'a'.repeat(64)}`;
const PREVIOUS = `sha256:${'b'.repeat(64)}`;
const STALLED = 'did not answer within 30000ms';

const stalled = () => new Promise<never>(() => {});
const answerAfter = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => {
    setTimeout(() => resolve(value), ms);
  });
const logger = () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() });

/** Attach the handler before the clock moves, so the rejection is never unhandled. */
async function expectStalled(run: Promise<unknown>, message = STALLED) {
  const refused = expect(run).rejects.toThrow(message);
  await vi.advanceTimersByTimeAsync(30_000);
  await refused;
}

async function settleAfter<T>(run: Promise<T>, ms = 30_000): Promise<T> {
  await vi.advanceTimersByTimeAsync(ms);
  return run;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('readWithDeadline', () => {
  test('rejects a stalled read as an unanswered one', async () => {
    const read = readWithDeadline(stalled(), 'Inspect of web');
    const refused = expect(read).rejects.toMatchObject({
      message: `Inspect of web ${STALLED}`,
      statusCode: 504,
    });
    const typed = expect(read).rejects.toBeInstanceOf(DockerReadTimeoutError);
    await vi.advanceTimersByTimeAsync(30_000);
    await refused;
    await typed;
  });

  test('accepts a read that answers after 29 seconds and leaves no timer', async () => {
    const read = readWithDeadline(answerAfter(29_000, 'answer'), 'Inspect of web');

    await expect(settleAfter(read, 29_000)).resolves.toBe('answer');
    expect(vi.getTimerCount()).toBe(0);
  });

  test('takes its own limit', async () => {
    const read = readWithDeadline(stalled(), 'Export', 120_000);
    const refused = expect(read).rejects.toThrow('Export did not answer within 120000ms');
    await vi.advanceTimersByTimeAsync(120_000);
    await refused;
  });
});

describe('reads of an ordinary update', () => {
  test('optional image cleanup releases the lock and permit after five minutes', async () => {
    docker.configuration = { ...configurationValid, prune: true, concurrency: 1 };
    vi.spyOn(docker, 'pruneImages').mockResolvedValue(undefined);
    const remove = vi.spyOn(docker, 'removeImage').mockImplementationOnce(stalled);
    const done = vi.fn();
    const run = docker.trigger(createTriggerContainer()).then(done);

    await vi.advanceTimersByTimeAsync(docker.containerUpdateExecutor.postStartLivenessGraceMs);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(remove).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledOnce();
    await run;
    expect(mockNoteCommittedImageCleanupFailure).toHaveBeenCalledWith(
      'op-1',
      expect.stringMatching(/Removal of image .* did not answer within 300000ms/),
    );
    await expect(
      settleAfter(docker.trigger(createTriggerContainer()), 30_000),
    ).resolves.toBeUndefined();
  });

  test('a late digest cleanup and a rejected warning write leave the committed update alone', async () => {
    docker.configuration = { ...configurationValid, prune: true };
    const log = logger();
    const container = createTriggerContainer({
      updateKind: { kind: 'digest' },
      image: {
        ...createTriggerContainer().image,
        digest: { repo: PREVIOUS },
      },
    });
    const remove = vi
      .spyOn(docker, 'removeImage')
      .mockImplementation(() => answerAfter(301_000, undefined));
    mockNoteCommittedImageCleanupFailure.mockImplementationOnce(() => {
      throw new Error('store offline');
    });

    const cleanup = docker.cleanupOldImages(
      {},
      { getImageFullName: (_image, digest) => `web@${digest}` },
      container,
      log,
      'op-digest',
    );
    await expect(settleAfter(cleanup, 300_000)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining(`Removal of image web@${PREVIOUS}`),
    );
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to record image cleanup on operation op-digest (store offline)',
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(remove).toHaveBeenCalledOnce();
    expect(mockNoteCommittedImageCleanupFailure).toHaveBeenCalledOnce();
  });

  test('a stalled container inspect frees the lock and the permit', async () => {
    docker.configuration = { ...configurationValid, concurrency: 1 };
    const getCurrentContainer = vi
      .spyOn(docker, 'getCurrentContainer')
      .mockResolvedValueOnce({ inspect: stalled } as never);

    await expectStalled(docker.trigger(createTriggerContainer()));

    await expect(settleAfter(docker.trigger(createTriggerContainer()), 60_000)).resolves.toBe(
      undefined,
    );
    expect(getCurrentContainer.mock.calls.length).toBeGreaterThan(1);
  });

  test('a container inspect that answers after 29 seconds still updates', async () => {
    const real = await docker.getCurrentContainer(
      docker.getWatcher(createTriggerContainer()).dockerApi,
      createTriggerContainer(),
    );
    const spec = await real.inspect();
    const rename = vi.spyOn(real, 'rename');
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue({
      ...real,
      inspect: () => answerAfter(29_000, spec),
    } as never);

    await settleAfter(docker.trigger(createTriggerContainer()), 90_000);

    expect(mockInsertOperation).toHaveBeenCalled();
    expect(rename).toHaveBeenCalledOnce();
  });

  test('a stalled replacement inspect gives up on the rollback monitor', async () => {
    const dockerApi = { getContainer: () => ({ inspect: stalled }) };

    await expectStalled(
      docker.maybeStartAutoRollbackMonitor(
        dockerApi,
        createTriggerContainer(),
        { autoRollback: true, rollbackWindow: 1000, rollbackInterval: 100 },
        logger(),
      ),
    );
  });

  const stalledImages = { getImage: () => ({ inspect: stalled }) };

  test('a stalled image label read fails where inline configs depend on it', async () => {
    await expectStalled(docker.inspectImageLabels(stalledImages, 'app:1', logger(), true));
  });

  test('a stalled image label read is only a warning otherwise', async () => {
    const log = logger();

    await expect(
      settleAfter(docker.inspectImageLabels(stalledImages, 'app:1', log)),
    ).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(`Inspect of image app:1 ${STALLED}`);
  });

  test.each([
    ['a compose service', true],
    ['a plain container', false],
  ])('the labels read is required for %s (%s)', async (_name, required) => {
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue({
      inspect: () =>
        Promise.resolve({
          Config: {
            Labels: required
              ? {
                  'com.docker.compose.project.config_files': '/srv/compose.yml',
                  'com.docker.compose.service': 'web',
                }
              : {},
          },
        }),
    } as never);
    const read = vi.spyOn(docker, 'inspectImageLabels').mockResolvedValue({});

    await docker.createTriggerContext(createTriggerContainer(), logger());

    expect(read.mock.calls[0][3]).toBe(required);
  });

  test('a refused image label read is still tolerated', async () => {
    const dockerApi = { getImage: () => ({ inspect: () => Promise.reject(new Error('nope')) }) };

    await expect(docker.inspectImageLabels(dockerApi, 'app:1', logger())).resolves.toBeUndefined();
  });

  const bind = (
    override?: 'optional',
    options?: { preferredDigest: null },
    container = createTriggerContainer(),
    replicas?: unknown[],
  ) =>
    docker.capturePulledImageIdentity(
      stalledImages as never,
      'app:1',
      container,
      logger(),
      options,
      override,
      replicas as never,
    );
  const securityWarns = () =>
    mockGetSecurityConfiguration.mockReturnValue(
      createSecurityConfiguration({ availabilityPolicy: 'warn' }),
    );

  test.each([
    ['one container', undefined],
    ['a shared compose preflight', 'optional' as const],
  ])('a stalled identity read for %s fails rather than skip the gate', async (_name, override) => {
    securityWarns();

    await expectStalled(bind(override));
  });

  test.each([
    ['one container', undefined],
    ['a shared compose preflight', 'optional' as const],
  ])('with security off a stalled identity read for %s goes on', async (_name, override) => {
    await expect(settleAfter(bind(override))).resolves.toBeDefined();
  });

  test.each([
    ['security off', () => {}],
    ['a policy that only warns', securityWarns],
  ])('a stalled identity read stops a rollback with %s', async (_name, arrange) => {
    arrange();

    await expectStalled(bind(undefined, { preferredDigest: null }));
  });

  // Each of these admits one digest, which an unread pull cannot be held to.
  const held: [string, Record<string, unknown>][] = [
    ['an approved digest', { approvedDigest: { digest: IMAGE } }],
    ['a dispatched digest', { dispatchedDigest: { digest: IMAGE } }],
    ['a maturity policy', { updatePolicy: { maturityMode: 'mature' }, result: { digest: IMAGE } }],
    ['a maturity admission', { maturityAdmission: { digest: IMAGE } }],
    ['the security fast lane', { securityFastLane: { fixedCount: 1 }, result: { digest: IMAGE } }],
  ];

  test.each(held)('a stalled identity read fails an update held to %s', async (_name, fields) => {
    await expectStalled(bind(undefined, undefined, createTriggerContainer(fields)));
  });

  test.each(held)('a shared preflight fails when a later replica has %s', async (_name, fields) => {
    const first = createTriggerContainer();

    await expectStalled(
      bind('optional', undefined, first, [first, createTriggerContainer(fields)]),
    );
  });

  test('a rollback without a recorded digest does not fall back to the tag', async () => {
    const inspect = vi.fn(stalled).mockResolvedValueOnce({ Id: 'sha256:retained' } as never);

    await expectStalled(
      resolveRollbackImageReference(
        docker,
        { getImage: () => ({ inspect }) },
        createTriggerContainer(),
        { imageName: 'app', imageTag: '1' },
        logger(),
      ),
    );
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  test('a stalled image listing skips pruning and lets the update go on', async () => {
    const log = logger();
    const pruned = docker.pruneImages({ listImages: stalled }, {}, createTriggerContainer(), log);

    await expect(settleAfter(pruned)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(`Image listing ${STALLED}`));
  });

  test('a stalled container listing skips pruning and lets the update go on', async () => {
    const log = logger();
    const api = {
      listImages: vi.fn().mockResolvedValue([]),
      listContainers: stalled,
      getImage: vi.fn(),
    };
    const pruned = docker.pruneImages(api, {}, createTriggerContainer(), log);

    await expect(settleAfter(pruned)).resolves.toBeUndefined();
    expect(api.getImage).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining(`Container listing for image pruning ${STALLED}`),
    );
  });

  test('a stalled presence check for a backup tag does not fall through to a pull', async () => {
    const pull = vi.spyOn(docker, 'pullImage');

    await expectStalled(
      docker.pullRollbackImage(stalledImages, 'app:1', createTriggerContainer(), logger()),
    );
    expect(pull).not.toHaveBeenCalled();
  });

  test.each([
    ['a preload', 'app:1'],
    ['a digest reference', `app:1@${IMAGE}`],
  ])('a stalled presence check for %s leaves the pull to happen', async (_name, reference) => {
    const present = docker.isImageOnHost(stalledImages, reference);

    await expect(settleAfter(present)).resolves.toBe(false);
  });

  test('a stalled rollback monitor does not fail a finished update', async () => {
    const monitor = vi
      .spyOn(docker, 'maybeStartAutoRollbackMonitor')
      .mockImplementation(() => readWithDeadline(stalled(), 'Inspect of recreated container'));

    await expect(
      settleAfter(docker.trigger(createTriggerContainer()), 60_000),
    ).resolves.toBeUndefined();
    expect(monitor).toHaveBeenCalled();
  });

  test('a refused local lookup still resolves a rollback to the backup tag', async () => {
    const refused = { getImage: () => ({ inspect: () => Promise.reject(new Error('nope')) }) };

    await expect(
      resolveRollbackImageReference(
        docker,
        refused,
        createTriggerContainer(),
        { imageName: 'app', imageTag: '1' },
        logger(),
      ),
    ).resolves.toBe('app:1');
  });

  test('a rollback monitor that fails without an Error is still only a warning', async () => {
    vi.spyOn(docker, 'maybeStartAutoRollbackMonitor').mockRejectedValue('no monitor');

    await expect(
      settleAfter(docker.trigger(createTriggerContainer()), 60_000),
    ).resolves.toBeUndefined();
  });

  test('a stalled local lookup refuses a rollback rather than guess its image', async () => {
    await expectStalled(
      resolveRollbackImageReference(
        docker,
        stalledImages,
        createTriggerContainer(),
        { imageName: 'app', imageTag: '1' },
        logger(),
      ),
    );
  });
});

describe('clone preparation reads', () => {
  const spec = { Image: PREVIOUS, Config: { Image: 'app:1' } };
  const options = (dockerApi: unknown, tolerateReadTimeout?: boolean) =>
    docker.runtimeConfigManager.getCloneRuntimeConfigOptions(
      dockerApi as never,
      spec,
      'app:2',
      logger(),
      { tolerateReadTimeout },
    );
  const answering = () => Promise.resolve({ Config: {} });

  test('a stalled image inspect fails the preparation', async () => {
    await expectStalled(
      options({ getImage: () => ({ inspect: stalled }), info: () => Promise.resolve({}) }),
    );
  });

  test('a stalled daemon info leaves the runtime of the clone as it is', async () => {
    const result = options({ getImage: () => ({ inspect: answering }), info: stalled });

    await expect(settleAfter(result)).resolves.toMatchObject({ defaultRuntime: undefined });
  });

  test('after the old container is gone a stalled read reads like any unanswered one', async () => {
    const result = options({ getImage: () => ({ inspect: stalled }), info: stalled }, true);

    await expect(settleAfter(result)).resolves.toMatchObject({
      sourceImageConfig: undefined,
      defaultRuntime: undefined,
    });
  });

  test('a recreate reads its own options tolerantly', async () => {
    const create = vi
      .spyOn(docker, 'createContainer')
      .mockResolvedValue({ start: vi.fn() } as never);
    vi.spyOn(docker, 'cloneContainer').mockReturnValue({} as never);

    await settleAfter(
      docker.recreateContainer(
        { getImage: () => ({ inspect: stalled }), info: stalled },
        { ...spec, State: { Running: false } },
        'app:2',
        createTriggerContainer(),
        logger(),
      ),
    );

    expect(create).toHaveBeenCalled();
  });

  test('a stalled clone preparation frees the lock and the permit', async () => {
    docker.configuration = { ...configurationValid, concurrency: 1 };
    const read = docker.containerUpdateExecutor.getCloneRuntimeConfigOptions;
    const prepare = vi.spyOn(docker.containerUpdateExecutor, 'getCloneRuntimeConfigOptions');
    // The real preparation, against a daemon that never answers its image inspects.
    prepare.mockImplementationOnce((dockerApi, ...rest) =>
      read({ ...dockerApi, getImage: () => ({ inspect: stalled }) }, ...rest),
    );
    const rename = vi.fn().mockResolvedValue(undefined);
    const current = {
      inspect: () =>
        Promise.resolve({
          Id: '123',
          Name: '/container-name',
          State: { Running: false },
          Config: {},
          HostConfig: {},
          NetworkSettings: { Networks: {} },
        }),
      rename,
      remove: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue(current as never);

    await expectStalled(docker.trigger(createTriggerContainer()));
    expect(rename).not.toHaveBeenCalled();

    await settleAfter(docker.trigger(createTriggerContainer()), 60_000);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(rename).toHaveBeenCalledOnce();
  });
});

describe('security reads fail closed', () => {
  const current = (image = PREVIOUS) => ({ inspect: () => Promise.resolve({ Image: image }) });
  const stallImageReads = () => {
    vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue(current() as never);
    vi.spyOn(docker, 'getWatcher').mockReturnValue({
      dockerApi: { getImage: () => ({ inspect: stalled }) },
    } as never);
  };

  test('the gate stays on when the image behind a gate=off label cannot be read', async () => {
    stallImageReads();
    const container = createTriggerContainer({ labels: { 'dd.security.gate': 'off' } });

    const mode = docker.getSecurityGate().resolveGateModeOverride(container as never, logger());

    await expect(settleAfter(mode)).resolves.toBeUndefined();
  });

  test('a cosign trust label is refused when its image cannot be read', async () => {
    stallImageReads();
    const container = createTriggerContainer({
      labels: { 'dd.security.cosign.identity': 'me@example.com' },
    });

    const decision = docker
      .getSecurityGate()
      .resolveCosignDecision(container as never, createSecurityConfiguration() as never);

    await expect(settleAfter(decision)).resolves.toMatchObject({ action: 'error' });
  });

  test('a command hook stops the update when its provenance cannot be read', async () => {
    vi.stubEnv('DD_HOOKS_ENABLED', 'true');
    stallImageReads();
    const container = createTriggerContainer({ labels: { 'dd.hook.pre': 'echo hi' } });
    try {
      await expectStalled(
        docker.buildHookConfig(container, {
          dockerApi: docker.getWatcher(container).dockerApi,
          currentContainerSpec: { Image: PREVIOUS },
        }),
        'hook provenance could not be established',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('a stalled inspect leaves the SBOM to do without the platform', async () => {
    const gate = docker.getSecurityGate();
    const log = logger();
    const generate = vi
      .fn()
      .mockResolvedValue({ status: 'generated', formats: ['spdx-json'], documents: {} });
    Object.assign((gate as never as { scanners: object }).scanners, {
      generateImageSbom: generate,
    });
    const run = gate.maybeGenerateSbomForUpdate(
      { dockerApi: { getImage: () => ({ inspect: stalled }) }, newImage: 'app:1' } as never,
      createTriggerContainer() as never,
      log,
      createSecurityConfiguration({ sbom: { enabled: true, formats: ['spdx-json'] } }) as never,
    );

    await settleAfter(run);

    expect(generate).toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(`Inspect of image app:1 ${STALLED}`);
  });

  test('a stalled inspect of the pulled image fails the scan step', async () => {
    const dockerApi = { getImage: () => ({ inspect: stalled }) };

    await expectStalled(docker.getSecurityGate().inspectImage('app:1', dockerApi as never));
  });

  test('a refused inspect of the pulled image is still tolerated', async () => {
    const dockerApi = { getImage: () => ({ inspect: () => Promise.reject(new Error('nope')) }) };

    await expect(
      docker.getSecurityGate().inspectImage('app:1', dockerApi as never),
    ).resolves.toBeUndefined();
  });
});

describe('reads of a build recreation', () => {
  const plan = {
    buildId: 'build-1',
    hostId: 'docker.local',
    tag: 'me/web:stable',
    imageId: IMAGE,
    targets: [{ id: '123456789', name: 'web', previousImageId: PREVIOUS }],
  };
  const container = {
    id: '123456789',
    name: 'web',
    watcher: 'local',
    image: {
      id: PREVIOUS,
      name: 'library/web',
      registry: { name: 'hub', url: 'registry' },
      tag: { value: '1.0.0' },
      digest: {},
    },
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
  };

  test('a stalled image read before the rename frees the lock and the permit', async () => {
    docker.configuration = { ...configurationValid, prune: false, concurrency: 1 };
    const rename = vi.fn();
    const imageInspect = vi.fn(stalled);
    const dockerApi = {
      listContainers: () => Promise.resolve([{ Id: '123456789' }]),
      info: () => Promise.resolve({}),
      getImage: () => ({ inspect: imageInspect }),
      getContainer: () => ({
        rename,
        inspect: () =>
          Promise.resolve({
            Id: '123456789',
            Name: '/web',
            Image: PREVIOUS,
            State: { Running: true },
            Config: {},
            HostConfig: {},
          }),
      }),
    };
    vi.spyOn(docker, 'getWatcher').mockReturnValue({ dockerApi } as never);
    vi.spyOn(docker.containerUpdateExecutor, 'getTriggerId').mockReturnValue('docker.update');
    vi.spyOn(docker, 'verifySignaturePreUpdate').mockResolvedValue();
    vi.spyOn(docker, 'scanAndGatePostPull').mockResolvedValue();
    const run = () =>
      docker.recreateFromBuild(
        container as never,
        { plan, validate: vi.fn().mockResolvedValue(plan), recheck: vi.fn() },
        { operationId: 'op-1' },
      );

    await expectStalled(run());
    await expectStalled(run());

    expect(imageInspect.mock.calls.length).toBeGreaterThan(1);
    expect(rename).not.toHaveBeenCalled();
  });
});

describe('reads of an infrastructure or dependent update', () => {
  const dockerApi = { getContainer: () => ({ inspect: stalled }) };
  const internals = () => docker as unknown as Record<string, (...args: unknown[]) => Promise<any>>;

  test('a stalled controller inspect stops the update instead of using the image tag', async () => {
    await expectStalled(internals().resolveControllerHelperSettings(dockerApi, 'drydock'));
  });

  test('a stalled target inspect leaves the target unproven', async () => {
    await expectStalled(
      internals().inspectInfrastructureTarget(dockerApi, 'target'),
      'Infrastructure target is not proven on the local Docker daemon',
    );
  });

  test('a stalled tag inspect recreates a dependent from its running image', async () => {
    const image = internals().resolveRunningImageReference(
      { getImage: () => ({ inspect: stalled }) },
      { Config: { Image: 'app:1' }, Image: PREVIOUS },
    );

    await expect(settleAfter(image)).resolves.toBe(PREVIOUS);
  });

  test('a stalled candidate inspect only loses its ID', async () => {
    const id = (
      docker.containerUpdateExecutor as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >
    ).getContainerIdBestEffort({ inspect: stalled }, 'web', logger());

    await expect(settleAfter(id, 60_000)).resolves.toBeUndefined();
  });
});

describe('retryStalledRead', () => {
  test('asks once more after a read that never answers', async () => {
    const read = vi.fn(async () => 'answer').mockImplementationOnce(stalled);

    await expect(settleAfter(retryStalledRead(read, 'Inspect of web'))).resolves.toBe('answer');
    expect(read).toHaveBeenCalledTimes(2);
  });

  test('gives up after its attempts', async () => {
    const read = vi.fn(stalled);
    const refused = expect(retryStalledRead(read, 'Inspect of web', 3)).rejects.toThrow(
      `Inspect of web ${STALLED}`,
    );

    await vi.advanceTimersByTimeAsync(90_000);

    await refused;
    expect(read).toHaveBeenCalledTimes(3);
  });

  test('does not repeat a read that was refused', async () => {
    const read = vi.fn(async () => {
      throw new Error('denied');
    });

    await expect(retryStalledRead(read, 'Inspect of web')).rejects.toThrow('denied');
    expect(read).toHaveBeenCalledOnce();
  });

  test('stops when the caller has no time left, after one short wait', async () => {
    const read = vi.fn(stalled);

    await expectStalled(
      retryStalledRead(read, 'Inspect of web', 3, () => 0),
      'did not answer within 1000ms',
    );
    expect(read).toHaveBeenCalledOnce();
  });
});

describe('health gate', () => {
  const healthy = { State: { Health: { Status: 'healthy' } } };
  const gate = (inspect: () => Promise<unknown>, log = logger()) =>
    docker.waitForContainerHealthy({ inspect }, 'web', log);

  test('a stall shorter than the gate does not fail it', async () => {
    const log = logger();
    const inspect = vi.fn(async (): Promise<unknown> => healthy).mockImplementationOnce(stalled);

    await expect(settleAfter(gate(inspect, log))).resolves.toBeUndefined();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith(`Inspect of container web ${STALLED}`);
  });

  test('does not ask again while an inspect is within its limit', async () => {
    const inspect = vi.fn(async (): Promise<unknown> => healthy).mockImplementationOnce(stalled);
    const run = gate(inspect);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(inspect).toHaveBeenCalledOnce();

    await settleAfter(run, 1);
  });

  test('times out as usual when no inspect ever answers, after one last look', async () => {
    const inspect = vi.fn(stalled);
    const refused = expect(gate(inspect)).rejects.toThrow(
      'Health gate timed out after 120000ms for container web',
    );

    await vi.advanceTimersByTimeAsync(150_000);

    await refused;
    expect(inspect).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  const starting = { State: { Health: { Status: 'starting' } } };

  test('a poll that hangs near the end does not cost a container that became healthy', async () => {
    const from = Date.now();
    let hung = false;
    const inspect = vi.fn(async (): Promise<unknown> => {
      const elapsed = Date.now() - from;
      if (elapsed >= 100_000 && !hung) {
        hung = true;
        return stalled();
      }
      return elapsed > 100_000 ? healthy : starting;
    });
    const run = expect(gate(inspect)).resolves.toBeUndefined();

    await vi.advanceTimersByTimeAsync(150_000);

    await run;
  });

  test('looks once more before failing', async () => {
    const from = Date.now();
    const inspect = vi.fn(
      async (): Promise<unknown> => (Date.now() - from >= 120_000 ? healthy : starting),
    );
    const run = expect(gate(inspect)).resolves.toBeUndefined();

    await vi.advanceTimersByTimeAsync(121_000);

    await run;
  });

  test('says so when the last look went unanswered', async () => {
    const from = Date.now();
    const inspect = vi.fn(async (): Promise<unknown> => {
      const elapsed = Date.now() - from;
      return elapsed === 0 || elapsed >= 120_000 ? stalled() : starting;
    });
    const refused = expect(gate(inspect)).rejects.toMatchObject({
      name: 'HealthGateUnansweredError',
      message: 'Health gate timed out after 120000ms for container web',
    });

    await vi.advanceTimersByTimeAsync(150_000);

    await refused;
  });

  test('a last look that answered and was not healthy is a plain timeout', async () => {
    const inspect = vi.fn(async (): Promise<unknown> => starting);
    const refused = expect(gate(inspect)).rejects.toMatchObject({ name: 'Error' });

    await vi.advanceTimersByTimeAsync(121_000);

    await refused;
  });

  test('a refused inspect still fails the gate at once', async () => {
    const inspect = vi.fn(async () => {
      throw new Error('denied');
    });

    await expect(gate(inspect)).rejects.toThrow('denied');
    expect(inspect).toHaveBeenCalledOnce();
  });
});
