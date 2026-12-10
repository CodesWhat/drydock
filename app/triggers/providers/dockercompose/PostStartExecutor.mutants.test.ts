import { EventEmitter } from 'node:events';
import PostStartExecutor, { normalizePostStartEnvironmentValue } from './PostStartExecutor.js';

function createExecMocks(options: { exitCode?: number; stream?: unknown } = {}) {
  const stream =
    'stream' in options ? options.stream : Object.assign(new EventEmitter(), { resume: vi.fn() });
  const exec = {
    start: vi.fn().mockImplementation(async () => {
      if (stream instanceof EventEmitter) {
        setImmediate(() => stream.emit('close'));
      }
      return stream;
    }),
    inspect: vi.fn().mockResolvedValue({ ExitCode: options.exitCode ?? 0 }),
  };
  const dockerContainer = {
    inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
    exec: vi.fn().mockResolvedValue(exec),
  };
  const dockerApi = { getContainer: vi.fn().mockReturnValue(dockerContainer) };
  return { stream, exec, dockerContainer, dockerApi };
}

function createExecutor(
  dockerApi: unknown,
  extra: Record<string, unknown> = {},
): PostStartExecutor {
  return new PostStartExecutor({
    getWatcher: vi.fn().mockReturnValue({ dockerApi }),
    ...extra,
  } as never);
}

function createLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

describe('PostStartExecutor construction', () => {
  test('rejects a missing options object with the dependency message', () => {
    expect(() => new PostStartExecutor(undefined as never)).toThrow(
      'PostStartExecutor requires dependency "getWatcher"',
    );
  });

  test('defaults to a real run: the default dry-run check answers false', () => {
    const executor = createExecutor({});
    expect((executor as unknown as { isDryRun: () => boolean }).isDryRun()).toBe(false);
  });
});

describe('PostStartExecutor default Docker API lookup', () => {
  test('ignores a watcher that is a function even when it carries a dockerApi', async () => {
    const { dockerApi } = createExecMocks();
    const watcher = Object.assign(() => undefined, { dockerApi });
    const executor = new PostStartExecutor({ getWatcher: () => watcher });

    await expect(
      executor.resolvePostStartHooksContainer({ name: 'web' }, 'svc'),
    ).resolves.toBeNull();
    expect(dockerApi.getContainer).not.toHaveBeenCalled();
  });

  test('ignores a Docker API that is a function even when it has getContainer', async () => {
    const { dockerContainer } = createExecMocks();
    const getContainer = vi.fn().mockReturnValue(dockerContainer);
    const dockerApi = Object.assign(() => undefined, { getContainer });
    const executor = new PostStartExecutor({ getWatcher: () => ({ dockerApi }) });

    await expect(
      executor.resolvePostStartHooksContainer({ name: 'web' }, 'svc'),
    ).resolves.toBeNull();
    expect(getContainer).not.toHaveBeenCalled();
  });
});

describe('PostStartExecutor container resolution', () => {
  test('does not consult the Docker API lookup when the watcher cannot be resolved', async () => {
    const getDockerApiFromWatcher = vi.fn().mockReturnValue(createExecMocks().dockerApi);
    const log = createLog();
    const executor = new PostStartExecutor({
      getWatcher: () => {
        throw new Error('no watcher');
      },
      getDockerApiFromWatcher,
      getLog: () => log,
    });

    await expect(
      executor.resolvePostStartHooksContainer({ name: 'web' }, 'svc'),
    ).resolves.toBeNull();
    expect(getDockerApiFromWatcher).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Skip compose post_start hooks for web (svc) because watcher Docker API is unavailable',
    );
  });

  test.each([
    ['no logger at all', () => undefined],
    ['a logger without warn or info', () => ({})],
  ])('skips quietly when the watcher throws and there is %s', async (_label, getLog) => {
    const executor = new PostStartExecutor({
      getWatcher: () => {
        throw new Error('no watcher');
      },
      getLog: getLog as never,
    });
    await expect(
      executor.resolvePostStartHooksContainer({ name: 'web' }, 'svc'),
    ).resolves.toBeNull();
  });

  test.each([
    ['no logger at all', () => undefined],
    ['a logger without warn or info', () => ({})],
  ])('skips quietly when the Docker API is missing and there is %s', async (_label, getLog) => {
    const executor = new PostStartExecutor({
      getWatcher: () => ({}),
      getLog: getLog as never,
    });
    await expect(
      executor.resolvePostStartHooksContainer({ name: 'web' }, 'svc'),
    ).resolves.toBeNull();
  });

  test('warns when the Docker API is missing', async () => {
    const log = createLog();
    const executor = new PostStartExecutor({ getWatcher: () => ({}), getLog: () => log });
    await executor.resolvePostStartHooksContainer({ name: 'web' }, 'svc');
    expect(log.warn).toHaveBeenCalledWith(
      'Skip compose post_start hooks for web (svc) because watcher Docker API is unavailable',
    );
  });

  test('looks the container up by its name', async () => {
    const { dockerApi } = createExecMocks();
    const executor = createExecutor(dockerApi);
    await executor.resolvePostStartHooksContainer({ name: 'web' }, 'svc');
    expect(dockerApi.getContainer).toHaveBeenCalledWith('web');
  });

  test.each([
    ['no inspection result', undefined],
    ['an inspection without State', {}],
    ['a stopped container', { State: { Running: false } }],
  ])('skips hooks for %s', async (_label, inspection) => {
    const { dockerApi, dockerContainer } = createExecMocks();
    dockerContainer.inspect.mockResolvedValue(inspection);
    const log = createLog();
    const executor = createExecutor(dockerApi, { getLog: () => log });

    await expect(
      executor.resolvePostStartHooksContainer({ name: 'web' }, 'svc'),
    ).resolves.toBeNull();
    expect(log.info).toHaveBeenCalledWith(
      'Skip compose post_start hooks for web (svc) because container is not running',
    );
  });

  test.each([
    ['no logger at all', () => undefined],
    ['a logger without warn or info', () => ({})],
  ])('skips quietly when the container is not running and there is %s', async (_label, getLog) => {
    const { dockerApi, dockerContainer } = createExecMocks();
    dockerContainer.inspect.mockResolvedValue({ State: { Running: false } });
    const executor = createExecutor(dockerApi, { getLog: getLog as never });
    await expect(
      executor.resolvePostStartHooksContainer({ name: 'web' }, 'svc'),
    ).resolves.toBeNull();
  });
});

describe('PostStartExecutor hook configuration', () => {
  test('warns by container name and service when a hook has no command', () => {
    const log = createLog();
    const executor = createExecutor({}, { getLog: () => log });

    expect(executor.normalizePostStartHookConfiguration({ user: 'root' }, 'web', 'svc')).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      'Skip invalid compose post_start hook for web (svc) because command is missing',
    );
  });

  test.each([
    ['no logger at all', () => undefined],
    ['a logger without warn', () => ({})],
  ])('drops a hook without a command quietly when there is %s', (_label, getLog) => {
    const executor = createExecutor({}, { getLog: getLog as never });
    expect(executor.normalizePostStartHookConfiguration({}, 'web', 'svc')).toBeNull();
  });
});

describe('PostStartExecutor environment normalisation', () => {
  test.each([
    [undefined, ''],
    [null, ''],
    [0, '0'],
    [false, 'false'],
  ])('renders %s as %j', (value, expected) => {
    expect(normalizePostStartEnvironmentValue(value)).toBe(expected);
  });

  test('rejects an array entry whose key has a trailing invalid character', () => {
    const executor = createExecutor({});
    expect(() =>
      executor.buildPostStartHookExecOptions({ command: 'true', environment: ['A-'] }),
    ).toThrow('Invalid compose post_start environment variable key "A-"');
  });

  test('rejects an array entry that starts with the separator, naming an empty key', () => {
    const executor = createExecutor({});
    expect(() =>
      executor.buildPostStartHookExecOptions({ command: 'true', environment: ['=value'] }),
    ).toThrow('Invalid compose post_start environment variable key ""');
  });

  test.each([['1LEAD'], ['MY KEY'], ['-LEAD']])(
    'rejects the key %j that only a floating match would accept',
    (key) => {
      const executor = createExecutor({});
      expect(() =>
        executor.buildPostStartHookExecOptions({ command: 'true', environment: { [key]: 'x' } }),
      ).toThrow(`Invalid compose post_start environment variable key "${key}"`);
    },
  );

  test('keeps array entries with and without a value as written', () => {
    const executor = createExecutor({});
    expect(
      executor.buildPostStartHookExecOptions({
        command: 'true',
        environment: ['FOO=bar=baz', 'BARE'],
      }).Env,
    ).toEqual(['FOO=bar=baz', 'BARE']);
  });
});

describe('PostStartExecutor exec', () => {
  test('builds the exec options from the hook without touching container metadata', async () => {
    const { dockerApi, dockerContainer } = createExecMocks();
    const executor = createExecutor(dockerApi);
    const container = { name: 'web; touch /tmp/pwned' };

    await executor.runServicePostStartHooks(container, 'svc"; id #', {
      post_start: [
        {
          command: 'echo hello',
          user: 'app',
          working_dir: '/srv',
          privileged: true,
          environment: { MODE: 'prod' },
        },
        { command: ['node', 'job.js', 7 as never] },
      ],
    });

    expect(dockerContainer.exec).toHaveBeenNthCalledWith(1, {
      AttachStdout: true,
      AttachStderr: true,
      Cmd: ['sh', '-c', 'echo hello'],
      User: 'app',
      WorkingDir: '/srv',
      Privileged: true,
      Env: ['MODE=prod'],
    });
    expect(dockerContainer.exec).toHaveBeenNthCalledWith(2, {
      AttachStdout: true,
      AttachStderr: true,
      Cmd: ['node', 'job.js', '7'],
      User: undefined,
      WorkingDir: undefined,
      Privileged: undefined,
      Env: undefined,
    });
    expect(JSON.stringify(dockerContainer.exec.mock.calls)).not.toContain('pwned');
    expect(JSON.stringify(dockerContainer.exec.mock.calls)).not.toContain('id #');
  });

  test('starts the exec attached and without a tty, resumes the stream, then checks the result', async () => {
    const { dockerApi, exec, stream } = createExecMocks();
    const log = createLog();
    const executor = createExecutor(dockerApi, { getLog: () => log });

    await executor.runServicePostStartHooks({ name: 'web' }, 'svc', { post_start: 'true' });

    expect(exec.start).toHaveBeenCalledWith({ Detach: false, Tty: false });
    expect((stream as { resume: ReturnType<typeof vi.fn> }).resume).toHaveBeenCalledOnce();
    expect(exec.inspect).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledWith('Run compose post_start hook for web (svc)');
  });

  test('copes with a start call that resolves no stream', async () => {
    const { dockerApi, exec } = createExecMocks({ stream: undefined });
    const executor = createExecutor(dockerApi);

    await expect(
      executor.runServicePostStartHooks({ name: 'web' }, 'svc', { post_start: 'true' }),
    ).resolves.toBeUndefined();
    expect(exec.inspect).toHaveBeenCalledOnce();
  });

  test('runs without a logger', async () => {
    const { dockerApi, exec } = createExecMocks();
    const executor = createExecutor(dockerApi, { getLog: () => undefined });

    await executor.runServicePostStartHooks({ name: 'web' }, 'svc', { post_start: 'true' });
    expect(exec.inspect).toHaveBeenCalledOnce();
  });

  test('runs with a logger that has no info method', async () => {
    const { dockerApi, exec } = createExecMocks();
    const executor = createExecutor(dockerApi, { getLog: () => ({}) });

    await executor.runServicePostStartHooks({ name: 'web' }, 'svc', { post_start: 'true' });
    expect(exec.inspect).toHaveBeenCalledOnce();
  });

  test('a non-zero exit fails the hook with the container, service and exit code', async () => {
    const { dockerApi } = createExecMocks({ exitCode: 3 });
    const executor = createExecutor(dockerApi);

    await expect(
      executor.runServicePostStartHooks({ name: 'web' }, 'svc', { post_start: 'false' }),
    ).rejects.toThrow('Compose post_start hook failed for web (svc) with exit code 3');
  });

  test('a failed hook stops the hooks after it', async () => {
    const { dockerApi, dockerContainer } = createExecMocks({ exitCode: 1 });
    const executor = createExecutor(dockerApi);

    await expect(
      executor.runServicePostStartHooks({ name: 'web' }, 'svc', { post_start: ['a', 'b'] }),
    ).rejects.toThrow('exit code 1');
    expect(dockerContainer.exec).toHaveBeenCalledOnce();
  });

  test('names the container and service when it skips a hook without a command', async () => {
    const { dockerApi } = createExecMocks();
    const log = createLog();
    const executor = createExecutor(dockerApi, { getLog: () => log });

    await executor.runServicePostStartHooks({ name: 'web' }, 'svc', { post_start: [{}] });
    expect(log.warn).toHaveBeenCalledWith(
      'Skip invalid compose post_start hook for web (svc) because command is missing',
    );
  });

  test('skips a hook without a command and still runs the next one', async () => {
    const { dockerApi, dockerContainer } = createExecMocks();
    const executor = createExecutor(dockerApi);

    await executor.runServicePostStartHooks({ name: 'web' }, 'svc', {
      post_start: [{ user: 'root' }, 'true'],
    });
    expect(dockerContainer.exec).toHaveBeenCalledOnce();
  });
});

describe('PostStartExecutor service hooks', () => {
  test.each([
    ['null', null],
    ['undefined', undefined],
    ['a service without post_start', {}],
  ])('does nothing for %s', async (_label, service) => {
    const { dockerApi } = createExecMocks();
    const executor = createExecutor(dockerApi);

    await expect(
      executor.runServicePostStartHooks({ name: 'web' }, 'svc', service as never),
    ).resolves.toBeUndefined();
    expect(dockerApi.getContainer).not.toHaveBeenCalled();
  });
});
