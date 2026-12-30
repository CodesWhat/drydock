import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { disableSocketRedirects } from '../../../watchers/providers/docker/disable-socket-redirects.js';
import { probeSocketApiVersion } from '../../../watchers/providers/docker/socket-version-probe.js';
import {
  runSelfUpdateController,
  runSelfUpdateControllerEntrypoint,
} from './self-update-controller.js';

const mockDockerodeCtor = vi.hoisted(() => vi.fn());
const mockFinalizeSelfUpdateOperation = vi.hoisted(() => vi.fn());

vi.mock('dockerode', () => ({
  default: mockDockerodeCtor,
}));
vi.mock('../../../watchers/providers/docker/disable-socket-redirects.js', () => ({
  disableSocketRedirects: vi.fn(),
}));
vi.mock('../../../watchers/providers/docker/socket-version-probe.js', () => ({
  probeSocketApiVersion: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./self-update-finalize-client.js', () => ({
  finalizeSelfUpdateOperation: (...args: unknown[]) => mockFinalizeSelfUpdateOperation(...args),
}));

const CONTROLLER_ENV: Record<string, string> = {
  DD_SELF_UPDATE_OP_ID: 'op-mut',
  DD_SELF_UPDATE_OLD_CONTAINER_ID: 'old-container-id',
  DD_SELF_UPDATE_OLD_CONTAINER_NAME: 'drydock',
  DD_SELF_UPDATE_NEW_CONTAINER_ID: 'new-container-id',
  DD_SELF_UPDATE_FINALIZE_URL: 'http://127.0.0.1:3000/api/v1/internal/self-update/finalize',
  DD_SELF_UPDATE_FINALIZE_SECRET: 'finalize-secret-for-tests',
  DD_SELF_UPDATE_COMPLETION_MODE: 'target-callback',
  DD_SELF_UPDATE_START_TIMEOUT_MS: '1000',
  DD_SELF_UPDATE_HEALTH_TIMEOUT_MS: '1000',
  DD_SELF_UPDATE_POLL_INTERVAL_MS: '1',
  DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS: '1000',
  DD_SELF_UPDATE_POST_START_LIVENESS_GRACE_MS: '0',
};

const OPTIONAL_ENV = [
  'DD_SELF_UPDATE_DOCKER_HOST',
  'DD_SELF_UPDATE_DOCKER_PORT',
  'DD_SELF_UPDATE_DOCKER_PROTOCOL',
  'DD_SELF_UPDATE_HELPER_NAME',
];

function setControllerEnv(overrides: Record<string, string> = {}) {
  for (const [key, value] of Object.entries({ ...CONTROLLER_ENV, ...overrides })) {
    process.env[key] = value;
  }
}

function clearControllerEnv() {
  for (const key of [...Object.keys(CONTROLLER_ENV), ...OPTIONAL_ENV]) {
    delete process.env[key];
  }
}

function createExecHarness(streamOverrides: Record<string, unknown> = {}) {
  const startStream = {
    once: vi.fn((event: string, callback: (error?: unknown) => void) => {
      if (event === 'end' || event === 'close') {
        queueMicrotask(() => callback());
      }
    }),
    removeListener: vi.fn(),
    resume: vi.fn(),
    ...streamOverrides,
  };
  const mockExec = {
    start: vi.fn().mockResolvedValue(startStream),
    inspect: vi.fn().mockResolvedValue({ ExitCode: 0 }),
  };
  return { mockExec, startStream, exec: vi.fn().mockResolvedValue(mockExec) };
}

function createOldContainer(overrides: Record<string, unknown> = {}) {
  const { exec, mockExec, startStream } = createExecHarness();
  return {
    stop: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock' }),
    start: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    exec,
    _mockExec: mockExec,
    _stream: startStream,
    ...overrides,
  };
}

function createNewContainer(overrides: Record<string, unknown> = {}) {
  const { exec, mockExec, startStream } = createExecHarness();
  return {
    start: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
    remove: vi.fn().mockResolvedValue(undefined),
    exec,
    _mockExec: mockExec,
    _stream: startStream,
    ...overrides,
  };
}

function mockDocker(oldContainer: unknown, newContainer: unknown) {
  const getContainer = vi.fn((id: string) => {
    if (id === 'old-container-id') {
      return oldContainer;
    }
    if (id === 'new-container-id') {
      return newContainer;
    }
    throw new Error(`unexpected container id ${id}`);
  });
  mockDockerodeCtor.mockImplementation(function DockerodeMock() {
    return { getContainer };
  });
  return getContainer;
}

function execEnv(container: { exec: ReturnType<typeof vi.fn> }): string[] {
  return container.exec.mock.calls[0][0].Env;
}

function loggedLines(): string[] {
  return (console.log as unknown as ReturnType<typeof vi.fn>).mock.calls.map(([line]) =>
    String(line),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  setControllerEnv();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  mockFinalizeSelfUpdateOperation.mockResolvedValue(undefined);
});

afterEach(() => {
  clearControllerEnv();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('status-code driven tolerance of already-stopped and already-started containers', () => {
  test('a 304 on stop with an unrelated message is treated as already stopped', async () => {
    const oldContainer = createOldContainer({
      stop: vi.fn().mockRejectedValue(Object.assign(new Error('zzz'), { statusCode: 304 })),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(newContainer.start).toHaveBeenCalledOnce();
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
  });

  test('a 304 on start with an unrelated message is treated as already started', async () => {
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue(Object.assign(new Error('zzz'), { statusCode: 304 })),
    });
    const oldContainer = createOldContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
  });

  test('a 304 on the rollback restart of the old container still reports the rollback', async () => {
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue(new Error('new failed to start')),
    });
    const oldContainer = createOldContainer({
      start: vi.fn().mockRejectedValue(Object.assign(new Error('zzz'), { statusCode: 304 })),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('new failed to start');

    expect(execEnv(oldContainer)).toContain('DD_SELF_UPDATE_STATUS=rolled-back');
  });
});

describe('old container removal classification', () => {
  test('a 404 with an unrelated message counts as already removed', async () => {
    const oldContainer = createOldContainer({
      remove: vi.fn().mockRejectedValue(Object.assign(new Error('boom'), { statusCode: 404 })),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(
      execEnv(newContainer).some((entry) => entry.startsWith('DD_SELF_UPDATE_LAST_ERROR=')),
    ).toBe(false);
  });

  test('a null rejection is reported as a cleanup failure instead of crashing the classifier', async () => {
    const oldContainer = createOldContainer({ remove: vi.fn().mockRejectedValue(null) });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(execEnv(newContainer)).toContain('DD_SELF_UPDATE_LAST_ERROR=cleanup_old_failed: null');
  });

  test('only string fields count toward the no-such-container match', async () => {
    const oldContainer = createOldContainer({
      remove: vi.fn().mockRejectedValue({
        message: 'removal blocked',
        json: { message: ['no such container'] },
      }),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(execEnv(newContainer)).toContain(
      'DD_SELF_UPDATE_LAST_ERROR=cleanup_old_failed: removal blocked',
    );
  });

  test('message and reason are matched as one space-joined string', async () => {
    const oldContainer = createOldContainer({
      remove: vi.fn().mockRejectedValue({ message: 'no such', reason: 'container' }),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(
      execEnv(newContainer).some((entry) => entry.startsWith('DD_SELF_UPDATE_LAST_ERROR=')),
    ).toBe(false);
  });
});

describe('inspect results with missing fields', () => {
  test.each([
    ['undefined', undefined],
    ['an empty object', {}],
  ])('an old container inspect of %s counts as stopped', async (_name, inspected) => {
    const oldContainer = createOldContainer({ inspect: vi.fn().mockResolvedValue(inspected) });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(oldContainer.inspect).toHaveBeenCalledOnce();
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
  });

  test('a new container inspect without State keeps polling until it runs, then skips the missing healthcheck', async () => {
    const inspect = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ State: { Running: true } })
      .mockResolvedValueOnce({});
    const newContainer = createNewContainer({ inspect });
    const oldContainer = createOldContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(inspect).toHaveBeenCalledTimes(4);
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
  });

  test('health polling tolerates inspects with a missing State, Health or Status', async () => {
    const inspect = vi
      .fn()
      .mockResolvedValueOnce({ State: { Running: true } })
      .mockResolvedValueOnce({ State: { Running: true, Health: { Status: 'starting' } } })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ State: {} })
      .mockResolvedValueOnce({ State: { Health: {} } })
      .mockResolvedValueOnce({ State: { Health: { Status: 'healthy' } } });
    const newContainer = createNewContainer({ inspect });
    const oldContainer = createOldContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(inspect).toHaveBeenCalledTimes(7);
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
  });
});

describe('wait deadline', () => {
  test('stops checking once the elapsed time reaches the timeout exactly', async () => {
    vi.useFakeTimers();
    setControllerEnv({
      DD_SELF_UPDATE_START_TIMEOUT_MS: '50',
      DD_SELF_UPDATE_POLL_INTERVAL_MS: '50',
    });
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: true }, Name: '/drydock' }),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    const run = runSelfUpdateController();
    const outcome = expect(run).rejects.toThrow(
      'Timed out waiting for old container old-container-id to stop',
    );
    await vi.advanceTimersByTimeAsync(500);
    await outcome;

    // One wait check, one existence check and one name-restore inspect during rollback.
    expect(oldContainer.inspect).toHaveBeenCalledTimes(3);
    expect(newContainer.start).not.toHaveBeenCalled();
  });
});

describe('finalize callback exec', () => {
  test('success finalize passes the exact env list and exec options', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(newContainer.exec).toHaveBeenCalledWith({
      AttachStdout: true,
      AttachStderr: true,
      Cmd: ['node', 'dist/triggers/providers/docker/self-update-finalize-entrypoint.js'],
      Env: [
        'DD_SELF_UPDATE_FINALIZE_URL=http://127.0.0.1:3000/api/v1/internal/self-update/finalize',
        'DD_SELF_UPDATE_FINALIZE_SECRET=finalize-secret-for-tests',
        'DD_SELF_UPDATE_OPERATION_ID=op-mut',
        'DD_SELF_UPDATE_STATUS=succeeded',
        'DD_SELF_UPDATE_PHASE=succeeded',
      ],
    });
    expect(newContainer._mockExec.start).toHaveBeenCalledWith({ Detach: false, Tty: false });
    expect(newContainer._stream.resume).toHaveBeenCalledOnce();
  });

  test('a cleanup failure adds the last-error entry after the phase entry', async () => {
    const oldContainer = createOldContainer({
      remove: vi.fn().mockRejectedValue(new Error('in use')),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(execEnv(newContainer).slice(-2)).toEqual([
      'DD_SELF_UPDATE_PHASE=succeeded',
      'DD_SELF_UPDATE_LAST_ERROR=cleanup_old_failed: in use',
    ]);
  });

  test('an exec stream without resume still completes the callback', async () => {
    const harness = createExecHarness({ resume: undefined });
    const newContainer = createNewContainer({ exec: harness.exec });
    const oldContainer = createOldContainer();
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(harness.mockExec.inspect).toHaveBeenCalledOnce();
    expect(loggedLines().some((line) => line.includes('FINALIZE_FAILED'))).toBe(false);
  });
});

describe('rollback', () => {
  const startFailure = () => vi.fn().mockRejectedValue(new Error('new failed to start'));

  test.each([
    ['an undefined inspect', undefined],
    ['an inspect without a name', { State: { Running: false } }],
    ['the unprefixed configured name', { State: { Running: false }, Name: 'drydock' }],
    ['the slash-prefixed configured name', { State: { Running: false }, Name: '/drydock' }],
  ])('does not rename the old container when it has %s', async (_name, inspected) => {
    const oldContainer = createOldContainer({ inspect: vi.fn().mockResolvedValue(inspected) });
    const newContainer = createNewContainer({ start: startFailure() });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('new failed to start');

    expect(oldContainer.rename).not.toHaveBeenCalled();
    expect(oldContainer.start).toHaveBeenCalledOnce();
    expect(execEnv(oldContainer)).toContain('DD_SELF_UPDATE_STATUS=rolled-back');
  });

  test('renames a differently named old container back, stripping the leading slash', async () => {
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock-old-1' }),
    });
    const newContainer = createNewContainer({ start: startFailure() });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('new failed to start');

    expect(oldContainer.rename).toHaveBeenCalledWith({ name: 'drydock' });
    expect(loggedLines().some((line) => line.includes('drydock-old-1 -> drydock'))).toBe(true);
    expect(execEnv(oldContainer)).toContain('DD_SELF_UPDATE_STATUS=rolled-back');
  });

  test('a failed rename still restarts the old container but does not report a completed rollback', async () => {
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock-old-1' }),
      rename: vi.fn().mockRejectedValue(new Error('rename conflict')),
    });
    const newContainer = createNewContainer({ start: startFailure() });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('new failed to start');

    expect(oldContainer.start).toHaveBeenCalledOnce();
    expect(oldContainer.exec).not.toHaveBeenCalled();
  });

  test('a failed restart does not report a completed rollback', async () => {
    const oldContainer = createOldContainer({
      start: vi.fn().mockRejectedValue(new Error('cannot restart')),
    });
    const newContainer = createNewContainer({ start: startFailure() });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('new failed to start');

    expect(oldContainer.exec).not.toHaveBeenCalled();
    expect(mockFinalizeSelfUpdateOperation).not.toHaveBeenCalled();
  });

  test('observer mode does not report a completed rollback when the restart fails', async () => {
    setControllerEnv({ DD_SELF_UPDATE_COMPLETION_MODE: 'observer' });
    const oldContainer = createOldContainer({
      start: vi.fn().mockRejectedValue(new Error('cannot restart')),
    });
    const newContainer = createNewContainer({ start: startFailure() });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('new failed to start');

    expect(mockFinalizeSelfUpdateOperation).not.toHaveBeenCalled();
  });

  test('observer mode does not report a completed rollback when the rename fails', async () => {
    setControllerEnv({ DD_SELF_UPDATE_COMPLETION_MODE: 'observer' });
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock-old-1' }),
      rename: vi.fn().mockRejectedValue(new Error('rename conflict')),
    });
    const newContainer = createNewContainer({ start: startFailure() });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('new failed to start');

    expect(oldContainer.start).toHaveBeenCalledOnce();
    expect(mockFinalizeSelfUpdateOperation).not.toHaveBeenCalled();
  });
});

describe('docker connection setup', () => {
  test('an empty TCP host falls back to the socket and disables socket redirects', async () => {
    process.env.DD_SELF_UPDATE_DOCKER_HOST = '';
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(probeSocketApiVersion).toHaveBeenCalledWith('/var/run/docker.sock');
    expect(mockDockerodeCtor).toHaveBeenCalledWith({ socketPath: '/var/run/docker.sock' });
    expect(disableSocketRedirects).toHaveBeenCalledOnce();
  });

  test('a probed API version is passed to the socket client', async () => {
    vi.mocked(probeSocketApiVersion).mockResolvedValue('1.43');
    mockDocker(createOldContainer(), createNewContainer());

    await runSelfUpdateController();

    expect(mockDockerodeCtor).toHaveBeenCalledWith({
      socketPath: '/var/run/docker.sock',
      version: 'v1.43',
    });
  });

  test('a TCP host connects over TCP and leaves socket redirects alone', async () => {
    process.env.DD_SELF_UPDATE_DOCKER_HOST = 'docker-proxy';
    mockDocker(createOldContainer(), createNewContainer());

    await runSelfUpdateController();

    expect(probeSocketApiVersion).not.toHaveBeenCalled();
    expect(mockDockerodeCtor).toHaveBeenCalledWith({
      host: 'docker-proxy',
      port: 2375,
      protocol: 'http',
    });
    expect(disableSocketRedirects).not.toHaveBeenCalled();
  });
});

describe('entrypoint hard deadline timer', () => {
  test('is armed only in observer mode and is cleared once the runner finishes', async () => {
    vi.useFakeTimers();
    const timersWhileRunning: number[] = [];
    const runner = vi.fn(async () => {
      timersWhileRunning.push(vi.getTimerCount());
    });
    const terminate = vi.fn() as unknown as (exitCode: number) => never;

    process.env.DD_SELF_UPDATE_COMPLETION_MODE = 'target-callback';
    await runSelfUpdateControllerEntrypoint(runner, terminate);
    process.env.DD_SELF_UPDATE_COMPLETION_MODE = 'observer';
    await runSelfUpdateControllerEntrypoint(runner, terminate);

    expect(timersWhileRunning).toEqual([0, 1]);
    expect(vi.getTimerCount()).toBe(0);
    expect(terminate).not.toHaveBeenCalled();
  });

  test('a failing runner in observer mode also clears the timer', async () => {
    vi.useFakeTimers();
    process.env.DD_SELF_UPDATE_COMPLETION_MODE = 'observer';
    const originalExitCode = process.exitCode;
    try {
      await runSelfUpdateControllerEntrypoint(
        async () => {
          throw new Error('runner failed');
        },
        vi.fn() as unknown as (exitCode: number) => never,
      );

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.exitCode = originalExitCode;
    }
  });
});

describe('resuming after Docker restarts the helper', () => {
  function mockDockerWithHelper(oldContainer: unknown, newContainer: unknown, helper: unknown) {
    const containers: Record<string, unknown> = {
      'old-container-id': oldContainer,
      'new-container-id': newContainer,
      'helper-name': helper,
    };
    mockDockerodeCtor.mockImplementation(function DockerodeMock() {
      return { getContainer: vi.fn((id: string) => containers[id]) };
    });
  }

  test('a helper without a name never looks itself up or removes itself', async () => {
    const getContainer = mockDocker(createOldContainer(), createNewContainer());

    await runSelfUpdateController();

    expect(new Set(getContainer.mock.calls.map(([id]) => id))).toEqual(
      new Set(['old-container-id', 'new-container-id']),
    );
    expect(loggedLines().join('\n')).not.toMatch(/REMOVE_HELPER|RESUME_/u);
  });

  test('a helper that cannot inspect itself runs the update instead of assuming a restart', async () => {
    let running = true;
    const oldContainer = createOldContainer({
      inspect: vi.fn(async () => ({ State: { Running: running }, Name: '/drydock' })),
      stop: vi.fn(async () => {
        running = false;
      }),
    });
    const newContainer = createNewContainer();
    setControllerEnv({ DD_SELF_UPDATE_HELPER_NAME: 'helper-name' });
    mockDockerWithHelper(oldContainer, newContainer, {
      inspect: vi.fn().mockRejectedValue(new Error('inspect failed')),
      remove: vi.fn().mockResolvedValue(undefined),
    });

    await runSelfUpdateController();

    expect(oldContainer.stop).toHaveBeenCalledOnce();
    expect(newContainer.start).toHaveBeenCalledOnce();
  });

  test('a restarted helper rolls back when the old container cannot be inspected', async () => {
    const oldContainer = createOldContainer({
      inspect: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('daemon error'), { statusCode: 500 }))
        .mockResolvedValue({ State: { Running: false }, Name: '/drydock' }),
    });
    const newContainer = createNewContainer();
    setControllerEnv({ DD_SELF_UPDATE_HELPER_NAME: 'helper-name' });
    mockDockerWithHelper(oldContainer, newContainer, {
      inspect: vi.fn().mockResolvedValue({ RestartCount: 1 }),
      remove: vi.fn().mockResolvedValue(undefined),
    });

    await expect(runSelfUpdateController()).rejects.toThrow('daemon error');

    expect(oldContainer.stop).not.toHaveBeenCalled();
    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).toHaveBeenCalledOnce();
  });
});
