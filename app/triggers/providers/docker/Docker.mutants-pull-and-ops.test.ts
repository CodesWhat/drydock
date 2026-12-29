import { openPullStream } from '../../../test/pull-stream.js';
import {
  configurationValid,
  createMockLog,
  createPruneContainer,
  createPruneDockerApi,
  createPruneRegistry,
  docker,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';
import { reportPullThrottle, resetPullPacing } from './pull-pacing.js';

registerCommonDockerBeforeEach();

afterEach(() => {
  vi.useRealTimers();
  resetPullPacing();
  docker.configuration = { ...configurationValid };
});

const logs = () => createMockLog('info', 'warn', 'debug');

describe('formatPullProgress', () => {
  test('tolerates a missing event', () => {
    expect(docker.formatPullProgress(undefined)).toBeUndefined();
    expect(docker.formatPullProgress(null)).toBeUndefined();
  });

  test('falls back to the progress string when the detail is incomplete', () => {
    expect(docker.formatPullProgress({ progressDetail: { current: 5 }, progress: 'p' })).toBe('p');
    expect(docker.formatPullProgress({ progressDetail: { total: 5 }, progress: 'p' })).toBe('p');
    expect(
      docker.formatPullProgress({ progressDetail: { current: 5, total: 0 }, progress: 'p' }),
    ).toBe('p');
    expect(docker.formatPullProgress({ progressDetail: { current: 5 } })).toBeUndefined();
    expect(docker.formatPullProgress({ progressDetail: { total: 5 } })).toBeUndefined();
    expect(
      docker.formatPullProgress({ progressDetail: { current: '5', total: 10 } }),
    ).toBeUndefined();
    expect(
      docker.formatPullProgress({ progressDetail: { current: 5, total: '10' } }),
    ).toBeUndefined();
    expect(docker.formatPullProgress({ progressDetail: { current: 5, total: 0 } })).toBeUndefined();
  });

  test('ignores blank or non-string progress text', () => {
    expect(docker.formatPullProgress({ progress: '   ' })).toBeUndefined();
    expect(docker.formatPullProgress({ progress: '' })).toBeUndefined();
    expect(docker.formatPullProgress({ progress: 5 })).toBeUndefined();
  });
});

describe('createPullProgressLogger throttling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  test('does not require a debug logger', () => {
    const logger = docker.createPullProgressLogger({}, 'img:1');
    expect(() => logger.onProgress({ status: 'Downloading' })).not.toThrow();
    expect(() => logger.onDone({ status: 'Done' })).not.toThrow();
  });

  test('names the layer and progress in the message', () => {
    const logContainer = logs();
    const logger = docker.createPullProgressLogger(logContainer, 'img:1');
    logger.onProgress({
      status: 'Downloading',
      id: 'abc',
      progressDetail: { current: 50, total: 100 },
    });
    expect(logContainer.debug).toHaveBeenCalledWith(
      'Pull progress for img:1: Downloading layer=abc 50/100 (50%)',
    );
    logger.onDone({ status: 'Done' });
    expect(logContainer.debug).toHaveBeenLastCalledWith('Pull progress for img:1: Done');
  });

  test('onDone always logs, even for the snapshot just logged', () => {
    const logContainer = logs();
    const logger = docker.createPullProgressLogger(logContainer, 'img:1');
    logger.onProgress({ status: 'Pulling' });
    logger.onDone({ status: 'Pulling' });
    expect(logContainer.debug).toHaveBeenCalledTimes(2);
  });

  test('repeats an identical snapshot once the interval has passed', () => {
    const logContainer = logs();
    const logger = docker.createPullProgressLogger(logContainer, 'img:1');
    logger.onProgress({ status: 'Pulling' });
    vi.setSystemTime(Date.now() + 5000);
    logger.onProgress({ status: 'Pulling' });
    expect(logContainer.debug).toHaveBeenCalledTimes(2);
  });

  test('logs again exactly at the interval boundary', () => {
    const logContainer = logs();
    const logger = docker.createPullProgressLogger(logContainer, 'img:1');
    logger.onProgress({ status: 'Pulling' });
    vi.setSystemTime(Date.now() + 2000);
    logger.onProgress({ status: 'Pulling' });
    expect(logContainer.debug).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 2000);
    logger.onProgress({ status: 'Extracting' });
    expect(logContainer.debug).toHaveBeenCalledTimes(3);
  });

  test('still suppresses events just inside the interval', () => {
    const logContainer = logs();
    const logger = docker.createPullProgressLogger(logContainer, 'img:1');
    logger.onProgress({ status: 'Pulling' });
    vi.setSystemTime(Date.now() + 1999);
    logger.onProgress({ status: 'Extracting' });
    logger.onProgress({ status: 'Pulling' });
    expect(logContainer.debug).toHaveBeenCalledTimes(1);
  });
});

describe('pullImage', () => {
  function pullApi() {
    const stream = openPullStream();
    // A stubbed destroy lets events keep arriving after a timeout.
    vi.spyOn(stream, 'destroy').mockReturnValue(stream);
    const dockerApi = {
      pull: vi.fn().mockResolvedValue(stream),
    };
    const send = (...events: unknown[]) => {
      for (const event of events) {
        stream.write(`${JSON.stringify(event)}\n`);
      }
    };
    return { dockerApi, stream, send };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    resetPullPacing();
    (docker.pullImage as unknown as { mockRestore?: () => void }).mockRestore?.();
  });

  test('does not announce a wait when nothing is queued', async () => {
    const { dockerApi, stream } = pullApi();
    const logContainer = logs();
    const pull = docker.pullImage(dockerApi, undefined, 'a/b:1', logContainer);
    await vi.advanceTimersByTimeAsync(0);
    stream.end();
    await pull;
    expect(logContainer.info).not.toHaveBeenCalledWith(expect.stringContaining('waiting for'));
    expect(logContainer.info).toHaveBeenCalledWith('Pull image a/b:1');
    expect(logContainer.info).toHaveBeenCalledWith('Image a/b:1 pulled with success');
  });

  test('announces the wait while the registry is backing off', async () => {
    const { dockerApi, stream } = pullApi();
    const logContainer = logs();
    reportPullThrottle('ghcr.io', 1000);
    const pull = docker.pullImage(dockerApi, undefined, 'ghcr.io/a/b:1', logContainer);
    await vi.advanceTimersByTimeAsync(0);
    expect(logContainer.info).toHaveBeenCalledWith(
      'Pull image ghcr.io/a/b:1 is waiting for a ghcr.io pull slot',
    );
    await vi.advanceTimersByTimeAsync(1500);
    stream.end();
    await pull;
  });

  test('logs the final progress event of a finished pull and rethrows stream errors', async () => {
    const { dockerApi, stream, send } = pullApi();
    const logContainer = logs();
    const pull = docker.pullImage(dockerApi, undefined, 'a/b:1', logContainer);
    await vi.advanceTimersByTimeAsync(0);
    send({ status: 'first' }, { status: 'last' });
    stream.end();
    await pull;
    // The first event as progress, then the last one again as the forced final line.
    expect(logContainer.debug.mock.calls).toEqual([
      ['Pull progress for a/b:1: first'],
      ['Pull progress for a/b:1: last'],
    ]);
  });

  test('a single final event is logged', async () => {
    const { dockerApi, stream, send } = pullApi();
    const logContainer = logs();
    const pull = docker.pullImage(dockerApi, undefined, 'a/b:1', logContainer);
    await vi.advanceTimersByTimeAsync(0);
    send({ status: 'only' });
    stream.end();
    await pull;
    expect(logContainer.debug).toHaveBeenCalledWith('Pull progress for a/b:1: only');
  });

  test('an empty output does not log and a missing output does not break the failure path', async () => {
    const { dockerApi, stream } = pullApi();
    const logContainer = logs();
    const pull = docker.pullImage(dockerApi, undefined, 'a/b:1', logContainer);
    const rejected = expect(pull).rejects.toThrow('stream failed');
    await vi.advanceTimersByTimeAsync(0);
    stream.emit('error', new Error('stream failed'));
    await rejected;
    expect(logContainer.debug).not.toHaveBeenCalled();
    expect(logContainer.warn).toHaveBeenCalledWith(
      'Error when pulling image a/b:1 (stream failed)',
    );
  });

  test('progress events reach the debug log until the pull settles', async () => {
    const { dockerApi, stream, send } = pullApi();
    const logContainer = logs();
    docker.configuration = { ...configurationValid, pulltimeout: 1000 };
    const pull = docker.pullImage(dockerApi, undefined, 'a/b:1', logContainer);
    const rejected = expect(pull).rejects.toThrow('timed out after 1000ms');
    await vi.advanceTimersByTimeAsync(0);
    send({ status: 'Downloading' });
    await vi.advanceTimersByTimeAsync(0);
    expect(logContainer.debug).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    await rejected;
    vi.setSystemTime(Date.now() + 10_000);
    send({ status: 'Late progress' });
    stream.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(logContainer.debug).toHaveBeenCalledTimes(1);
  });

  test('a stream that arrives after the timeout is destroyed and never followed', async () => {
    const lateStream = openPullStream();
    const destroy = vi.spyOn(lateStream, 'destroy');
    let resolvePull: (stream: unknown) => void = () => undefined;
    const dockerApi = {
      pull: vi.fn(
        () =>
          new Promise((resolve) => {
            resolvePull = resolve;
          }),
      ),
    };
    docker.configuration = { ...configurationValid, pulltimeout: 500 };
    const pull = docker.pullImage(dockerApi, undefined, 'a/b:1', logs());
    const rejected = expect(pull).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(500);
    await rejected;
    resolvePull(lateStream);
    await vi.advanceTimersByTimeAsync(0);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(lateStream.listenerCount('data')).toBe(0);
  });

  test('a timeout destroys a stream that has already started', async () => {
    const stream = openPullStream();
    const destroy = vi.spyOn(stream, 'destroy');
    const dockerApi = {
      pull: vi.fn().mockResolvedValue(stream),
    };
    docker.configuration = { ...configurationValid, pulltimeout: 500 };
    const pull = docker.pullImage(dockerApi, undefined, 'a/b:1', logs());
    const rejected = expect(pull).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(500);
    await rejected;
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});

describe('pruneImages', () => {
  test('skips untagged images without raising a warning', async () => {
    const dockerApi = createPruneDockerApi([
      { Id: 'untagged', RepoTags: null },
      { Id: 'empty', RepoTags: [] },
      { Id: 'old', RepoTags: ['ecr.example.com/repo:0.9.0'] },
    ]);
    const logContainer = logs();
    await docker.pruneImages(
      dockerApi,
      createPruneRegistry(),
      createPruneContainer(),
      logContainer,
    );
    expect(logContainer.warn).not.toHaveBeenCalled();
    expect(dockerApi.getImage).toHaveBeenCalledTimes(1);
    expect(dockerApi.getImage).toHaveBeenCalledWith('ecr.example.com/repo:0.9.0');
  });

  test('announces the prune and each image it removes', async () => {
    const removeSpy = vi.fn().mockResolvedValue(undefined);
    const dockerApi = createPruneDockerApi(
      [{ Id: 'old', RepoTags: ['ecr.example.com/repo:0.9.0'] }],
      removeSpy,
    );
    const logContainer = logs();
    await docker.pruneImages(
      dockerApi,
      createPruneRegistry(),
      createPruneContainer(),
      logContainer,
    );
    expect(logContainer.info).toHaveBeenCalledWith('Pruning previous tags');
    expect(logContainer.info).toHaveBeenCalledWith('Prune image ecr.example.com/repo:0.9.0');
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  test('treats a 409 from an image still used by another container as a skip (WUD 25cf990d)', async () => {
    const inUse = Object.assign(
      new Error('conflict: unable to delete abc (must be forced) - image is being used'),
      { statusCode: 409 },
    );
    const removeSpy = vi.fn().mockRejectedValueOnce(inUse).mockResolvedValue(undefined);
    const dockerApi = createPruneDockerApi(
      [
        { Id: 'shared', RepoTags: ['ecr.example.com/repo:0.8.0'] },
        { Id: 'old', RepoTags: ['ecr.example.com/repo:0.9.0'] },
      ],
      removeSpy,
    );
    const logContainer = logs();
    await expect(
      docker.pruneImages(dockerApi, createPruneRegistry(), createPruneContainer(), logContainer),
    ).resolves.toBeUndefined();
    expect(removeSpy).toHaveBeenCalledTimes(2);
    expect(logContainer.warn).toHaveBeenCalledWith(expect.stringContaining('image is being used'));
  });

  test('keeps the tag a digest update is currently running', async () => {
    const dockerApi = createPruneDockerApi([
      { Id: 'running', RepoTags: ['ecr.example.com/repo:stable'] },
      { Id: 'older', RepoTags: ['ecr.example.com/repo:old'] },
    ]);
    await docker.pruneImages(
      dockerApi,
      createPruneRegistry(),
      createPruneContainer({
        image: {
          registry: { name: 'custom.ecr', url: 'ecr.example.com' },
          name: 'repo',
          tag: { value: 'stable' },
        },
        updateKind: { kind: 'digest', localValue: 'sha256:a', remoteValue: 'sha256:b' },
      }),
      logs(),
    );
    expect(dockerApi.getImage).toHaveBeenCalledTimes(1);
    expect(dockerApi.getImage).toHaveBeenCalledWith('ecr.example.com/repo:old');
  });

  test('keeps the running tag of a tag update when it differs from the local value', async () => {
    const dockerApi = createPruneDockerApi([
      { Id: 'running', RepoTags: ['ecr.example.com/repo:stable'] },
    ]);
    await docker.pruneImages(
      dockerApi,
      createPruneRegistry(),
      createPruneContainer({
        image: {
          registry: { name: 'custom.ecr', url: 'ecr.example.com' },
          name: 'repo',
          tag: { value: 'stable' },
        },
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
      }),
      logs(),
    );
    expect(dockerApi.getImage).not.toHaveBeenCalled();
  });
});

describe('container operations', () => {
  const handle = () => ({
    stop: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue(undefined),
    wait: vi.fn().mockResolvedValue(undefined),
  });

  test('stopContainer logs progress and rethrows a stop failure', async () => {
    const container = handle();
    const logContainer = logs();
    await docker.stopContainer(container, 'web', 'id1', logContainer);
    expect(logContainer.info).toHaveBeenCalledWith('Stop container web with id id1');
    expect(logContainer.info).toHaveBeenCalledWith(
      'Container web with id id1 stopped with success',
    );

    const failing = handle();
    const boom = new Error('boom');
    failing.stop.mockRejectedValue(boom);
    await expect(docker.stopContainer(failing, 'web', 'id1', logContainer)).rejects.toBe(boom);
    expect(logContainer.warn).toHaveBeenCalledWith('Error when stopping container web with id id1');
  });

  test('removeContainer logs progress and rethrows a remove failure', async () => {
    const container = handle();
    const logContainer = logs();
    await docker.removeContainer(container, 'web', 'id1', logContainer);
    expect(logContainer.info).toHaveBeenCalledWith('Remove container web with id id1');
    expect(logContainer.info).toHaveBeenCalledWith(
      'Container web with id id1 removed with success',
    );

    const failing = handle();
    const boom = new Error('boom');
    failing.remove.mockRejectedValue(boom);
    await expect(docker.removeContainer(failing, 'web', 'id1', logContainer)).rejects.toBe(boom);
    expect(logContainer.warn).toHaveBeenCalledWith('Error when removing container web with id id1');
  });

  test('waitContainerRemoved waits for the removed condition with a timeout signal', async () => {
    const container = handle();
    const logContainer = logs();
    await docker.waitContainerRemoved(container, 'web', 'id1', logContainer);
    expect(container.wait).toHaveBeenCalledWith({
      condition: 'removed',
      abortSignal: expect.any(AbortSignal),
    });
    expect(logContainer.info).toHaveBeenCalledWith('Wait container web with id id1');
    expect(logContainer.info).toHaveBeenCalledWith(
      'Container web with id id1 auto-removed successfully',
    );

    const failing = handle();
    const boom = new Error('boom');
    failing.wait.mockRejectedValue(boom);
    await expect(docker.waitContainerRemoved(failing, 'web', 'id1', logContainer)).rejects.toBe(
      boom,
    );
    expect(logContainer.warn).toHaveBeenCalledWith(
      boom,
      'Error while waiting for container web with id id1',
    );
  });

  test('startContainer logs progress and rethrows a start failure', async () => {
    const container = handle();
    const logContainer = logs();
    await docker.startContainer(container, 'web', logContainer);
    expect(logContainer.info).toHaveBeenCalledWith('Start container web');
    expect(logContainer.info).toHaveBeenCalledWith('Container web started with success');

    const failing = handle();
    const boom = new Error('boom');
    failing.start.mockRejectedValue(boom);
    await expect(docker.startContainer(failing, 'web', logContainer)).rejects.toBe(boom);
    expect(logContainer.warn).toHaveBeenCalledWith('Error when starting container web');
  });

  test('removeImage logs progress and rethrows a remove failure', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const dockerApi = { getImage: vi.fn().mockReturnValue({ remove }) };
    const logContainer = logs();
    await docker.removeImage(dockerApi, 'img:1', logContainer);
    expect(dockerApi.getImage).toHaveBeenCalledWith('img:1');
    expect(logContainer.info).toHaveBeenCalledWith('Remove image img:1');
    expect(logContainer.info).toHaveBeenCalledWith('Image img:1 removed with success');

    const boom = new Error('boom');
    remove.mockRejectedValue(boom);
    await expect(docker.removeImage(dockerApi, 'img:1', logContainer)).rejects.toBe(boom);
    expect(logContainer.warn).toHaveBeenCalledWith('Error when removing image img:1');
  });

  test('isImageOnHost and isRollbackTag answer for a missing backup list', async () => {
    const backupStore = await import('../../../store/backup.js');
    vi.mocked(backupStore.getBackupsForContainer).mockReturnValue(undefined as never);
    expect(docker.isRollbackTag({ name: 'web', watcher: 'test' }, undefined)).toBe(false);
    vi.mocked(backupStore.getBackupsForContainer).mockReturnValue([{ imageTag: '1.0.0' }] as never);
    expect(docker.isRollbackTag({ name: 'web', watcher: 'test' }, '1.0.0')).toBe(true);
    expect(docker.isRollbackTag({ name: 'web', watcher: 'test' }, '2.0.0')).toBe(false);
  });
});

describe('createContainer networks', () => {
  function endpoint(extra = {}) {
    return { Aliases: ['x'], ...extra };
  }

  function dockerApiFor() {
    const connect = vi.fn().mockResolvedValue(undefined);
    return {
      connect,
      api: {
        createContainer: vi.fn().mockResolvedValue({ id: 'new' }),
        getNetwork: vi.fn().mockReturnValue({ connect }),
      },
    };
  }

  test('a single network is created as given, with no primary lookup', async () => {
    const { api, connect } = dockerApiFor();
    const spy = vi.spyOn(docker.runtimeConfigManager, 'getPrimaryNetworkName');
    const spec = {
      name: 'web',
      NetworkingConfig: { EndpointsConfig: { only: endpoint() }, Other: true },
    };
    await docker.createContainer(api, spec, 'web', logs());
    expect(spy).not.toHaveBeenCalled();
    expect(api.createContainer.mock.calls[0][0]).toBe(spec);
    expect(connect).not.toHaveBeenCalled();
  });

  test('a container with no networking config is created as given', async () => {
    const { api } = dockerApiFor();
    const spec = { name: 'web' };
    const spy = vi.spyOn(docker.runtimeConfigManager, 'getPrimaryNetworkName');
    await docker.createContainer(api, spec, 'web', logs());
    expect(spy).not.toHaveBeenCalled();
    expect(api.createContainer.mock.calls[0][0]).toBe(spec);
  });

  test('secondary networks are connected afterwards when none pins a MAC', async () => {
    const { api, connect } = dockerApiFor();
    const logContainer = logs();
    const spec = {
      name: 'web',
      HostConfig: { NetworkMode: 'a' },
      NetworkingConfig: {
        EndpointsConfig: { a: endpoint(), b: endpoint({ Aliases: ['b'] }), c: undefined },
      },
    };
    await docker.createContainer(api, spec, 'web', logContainer);
    expect(logContainer.info).toHaveBeenCalledWith('Create container web');
    expect(api.createContainer).toHaveBeenCalledWith({
      ...spec,
      NetworkingConfig: { EndpointsConfig: { a: spec.NetworkingConfig.EndpointsConfig.a } },
    });
    expect(api.getNetwork).toHaveBeenCalledWith('b');
    expect(api.getNetwork).toHaveBeenCalledWith('c');
    expect(connect).toHaveBeenCalledWith({
      Container: 'web',
      EndpointConfig: spec.NetworkingConfig.EndpointsConfig.b,
    });
    expect(connect).toHaveBeenCalledWith({ Container: 'web', EndpointConfig: undefined });
    expect(logContainer.info).toHaveBeenCalledWith('Connect container web to network b');
    expect(logContainer.info).toHaveBeenCalledWith(
      'Container web connected to network b with success',
    );
    expect(logContainer.info).toHaveBeenCalledWith(
      'Container web recreated on new image with success',
    );
  });

  test('one pinned secondary MAC makes every endpoint go in at create time', async () => {
    const { api, connect } = dockerApiFor();
    const spec = {
      name: 'web',
      HostConfig: { NetworkMode: 'a' },
      NetworkingConfig: {
        EndpointsConfig: {
          a: endpoint(),
          b: endpoint({ MacAddress: '02:42:ac:11:00:02' }),
          c: endpoint(),
        },
      },
    };
    await docker.createContainer(api, spec, 'web', logs());
    expect(api.createContainer.mock.calls[0][0]).toBe(spec);
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('rollback image pull', () => {
  test('resolves the registry with anonymous fallback and keeps the cause of a failed pull', async () => {
    const dockerApi = {
      getImage: vi.fn().mockReturnValue({ inspect: vi.fn().mockRejectedValue(new Error('404')) }),
    };
    const resolve = vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({} as never);
    vi.spyOn(docker, 'getPullAuthForReference').mockResolvedValue(undefined);
    const cause = new Error('registry down');
    vi.spyOn(docker, 'pullImage').mockRejectedValue(cause);
    const container = { name: 'web', watcher: 'test', image: { registry: { name: 'hub' } } };
    const failure = await docker
      .pullRollbackImage(dockerApi, 'img:1', container, logs())
      .catch((error) => error);
    expect(resolve).toHaveBeenCalledWith(container, expect.anything(), {
      allowAnonymousFallback: true,
    });
    expect(failure.message).toBe(
      'Backup image img:1 is neither on the host nor pullable: registry down',
    );
    expect(failure.cause).toBe(cause);
  });
});
