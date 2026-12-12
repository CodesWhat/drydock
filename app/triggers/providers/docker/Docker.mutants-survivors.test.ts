import {
  configurationValid,
  createMockLog,
  createTriggerContainer,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';
import { resetPullPacing } from './pull-pacing.js';

// The helper registers the store mocks, so these must load after it.
const backupStore = await import('../../../store/backup.js');

registerCommonDockerBeforeEach();
const { mockGetOperationById, mockMarkOperationTerminal } = getDockerTestMocks();

const logs = () => createMockLog('info', 'warn', 'debug');
const asAny = docker as unknown as Record<string, (...args: unknown[]) => unknown>;

const originalExecutor = docker.updateLifecycleExecutor;

afterEach(() => {
  vi.useRealTimers();
  resetPullPacing();
  docker.updateLifecycleExecutor = originalExecutor;
  docker.configuration = { ...configurationValid };
});

describe('terminal state of a failed update', () => {
  const runtimeContext = { operationId: 'op-1' };

  function failWith(thrown: unknown) {
    docker.updateLifecycleExecutor = {
      run: vi.fn(async () => {
        throw thrown;
      }),
    } as never;
    mockGetOperationById.mockReturnValue({ id: 'op-1', kind: 'update', status: 'in-progress' });
    return docker.runContainerUpdateLifecycle(createTriggerContainer(), runtimeContext, {
      selfUpdateClassification: 'none',
    } as never);
  }

  test.each([
    ['null', null],
    ['undefined', undefined],
  ])(
    'a thrown %s is rethrown as it is and the operation is marked failed',
    async (_name, thrown) => {
      await expect(failWith(thrown)).rejects.toBe(thrown);
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'failed', phase: 'failed' }),
      );
    },
  );

  test('an error that carries no compose rollback outcome keeps its own message', async () => {
    const error = new Error('plain boom');
    await expect(failWith(error)).rejects.toBe(error);
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'failed',
      phase: 'failed',
      lastError: 'plain boom',
    });
  });

  test.each([
    ['null', null],
    ['a string', 'rolled-back'],
    ['a number', 7],
  ])('a compose rollback outcome that is %s is not a rollback', async (_name, outcome) => {
    const error = Object.assign(new Error('compose boom'), { composeRollbackOutcome: outcome });
    await expect(failWith(error)).rejects.toBe(error);
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'failed',
      phase: 'failed',
      lastError: 'compose boom',
    });
  });
});

describe('pull completion', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetPullPacing();
    (docker.pullImage as unknown as { mockRestore?: () => void }).mockRestore?.();
  });

  test('a finished pull that reports no output at all still completes', async () => {
    const callbacks: { done?: (error: unknown, output?: unknown) => void } = {};
    const dockerApi = {
      pull: vi.fn().mockResolvedValue({ destroy: vi.fn() }),
      modem: {
        followProgress: vi.fn((_stream, done) => {
          callbacks.done = done;
        }),
      },
    };
    const logContainer = logs();
    const pull = docker.pullImage(dockerApi, undefined, 'a/b:1', logContainer);
    await vi.advanceTimersByTimeAsync(0);
    expect(() => callbacks.done?.(null, undefined)).not.toThrow();
    await expect(pull).resolves.toBeUndefined();
    expect(logContainer.debug).not.toHaveBeenCalled();
    expect(logContainer.info).toHaveBeenCalledWith('Image a/b:1 pulled with success');
  });
});

describe('pull concurrency default', () => {
  test('without a configured limit the third simultaneous pull on a host waits', async () => {
    vi.useFakeTimers();
    resetPullPacing();
    (docker.pullImage as unknown as { mockRestore?: () => void }).mockRestore?.();
    docker.configuration = { ...configurationValid, pullconcurrency: undefined } as never;
    const finish: Array<() => void> = [];
    const dockerApi = {
      pull: vi.fn().mockResolvedValue({ destroy: vi.fn() }),
      modem: {
        followProgress: vi.fn((_stream, done) => {
          finish.push(() => done(null, []));
        }),
      },
    };
    const logContainer = logs();
    const waitMessage = 'Pull image a/b:3 is waiting for a docker.io pull slot';
    const pulls = [1, 2].map((n) =>
      docker.pullImage(dockerApi, undefined, `a/b:${n}`, logContainer),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(finish).toHaveLength(2);
    expect(logContainer.info).not.toHaveBeenCalledWith(expect.stringContaining('waiting for'));

    const third = docker.pullImage(dockerApi, undefined, 'a/b:3', logContainer);
    await vi.advanceTimersByTimeAsync(0);
    expect(logContainer.info).toHaveBeenCalledWith(waitMessage);
    expect(finish).toHaveLength(2);

    finish[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(finish).toHaveLength(3);
    finish[1]();
    finish[2]();
    await Promise.all([...pulls, third]);
  });
});

describe('shared namespace dependent naming', () => {
  test('only a leading slash is stripped from the dependent name', async () => {
    vi.restoreAllMocks();
    const dockerPrototype = Object.getPrototypeOf(docker) as {
      recreateContainer: (...args: unknown[]) => Promise<void>;
    };
    const oldContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
    };
    const dockerApi = {
      getContainer: vi.fn().mockReturnValue(oldContainer),
      getImage: vi.fn().mockReturnValue({
        inspect: vi.fn().mockResolvedValue({ Id: 'sha256:running' }),
      }),
    };
    const recreate = vi.spyOn(dockerPrototype, 'recreateContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'stopContainer').mockResolvedValue(undefined);
    vi.spyOn(docker, 'removeContainer').mockResolvedValue(undefined);
    await docker.recreateSharedNamespaceDependent(
      dockerApi,
      {
        Id: 'dep-id',
        Name: 'stack/dep',
        Image: 'sha256:running',
        Config: { Image: 'dep:1' },
        HostConfig: {},
        State: { Running: false },
      },
      {},
      logs(),
    );
    expect(recreate.mock.calls[0][3]).toEqual({ name: 'stack/dep' });
  });
});

describe('repo digest tie-break input', () => {
  const D1 = `sha256:${'1'.repeat(64)}`;
  const D2 = `sha256:${'2'.repeat(64)}`;
  const repo = 'registry.example/acme/web';
  const parsed = { domain: 'registry.example', path: 'acme/web', tag: '1.0' };
  const reference = `${repo}:1.0`;
  const select = (
    candidates: string[],
    preferredDigest: unknown,
    pulledReference = reference,
    log = logs(),
  ) =>
    asAny.selectPulledRepoDigest(
      candidates,
      createTriggerContainer(),
      log,
      { reference: pulledReference, parsedImage: parsed, tag: '1.0' },
      { preferredDigest, callerPinned: false },
    ) as Promise<string | undefined>;

  beforeEach(() => {
    vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({} as never);
  });

  test.each([
    ['a value that is not a sha256 digest', 'zzz'],
    ['a value with a prefix in front of the digest', `x${D2}`],
    ['a value with trailing characters after the digest', `${D2}zz`],
  ])('a preferred digest that is %s is not trusted', async (_name, preferred) => {
    const first = `${repo}@${D1}`;
    const odd = `${repo}@${preferred}`;
    await expect(select([odd, first], preferred)).resolves.toBe(first);
  });

  test('a well-formed preferred digest still wins over the sort order', async () => {
    const first = `${repo}@${D1}`;
    const second = `${repo}@${D2}`;
    await expect(select([first, second], D2)).resolves.toBe(second);
  });

  test('a reference that starts with its digest names the manifest', async () => {
    const first = `${repo}@${D1}`;
    const second = `${repo}@${D2}`;
    await expect(select([first, second], D1, `@${D2}`)).resolves.toBe(second);
  });
});

describe('backup image name', () => {
  test('only the trailing tag placeholder is removed from the stored image name', () => {
    vi.mocked(backupStore.insertBackup).mockClear();
    docker.insertContainerImageBackup(
      {
        registry: {
          getImageFullName: vi.fn((_image, tag) => `reg:${tag}/web:${tag}`),
        },
      },
      {
        id: 'old-container-id',
        name: 'web-1',
        watcher: 'local',
        labels: {},
        image: { name: 'web', tag: { value: '1.0' }, digest: {} },
      },
    );
    expect(backupStore.insertBackup).toHaveBeenCalledWith(
      expect.objectContaining({ imageName: 'reg:__TAG__/web', imageTag: '1.0' }),
    );
  });
});
