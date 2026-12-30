import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { disableSocketRedirects } from '../../../watchers/providers/docker/disable-socket-redirects.js';
import { probeSocketApiVersion } from '../../../watchers/providers/docker/socket-version-probe.js';
import {
  runSelfUpdateController,
  runSelfUpdateControllerEntrypoint,
  SELF_UPDATE_HELPER_ROLLED_BACK_EXIT_CODE,
  testable_getRequiredEnv,
  testable_parsePositiveInt,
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

const DEFAULT_CONTROLLER_ENV = {
  DD_SELF_UPDATE_OP_ID: 'op-123',
  DD_SELF_UPDATE_OLD_CONTAINER_ID: 'old-container-id',
  DD_SELF_UPDATE_OLD_CONTAINER_NAME: 'drydock',
  DD_SELF_UPDATE_NEW_CONTAINER_ID: 'new-container-id',
  DD_SELF_UPDATE_FINALIZE_URL: 'http://127.0.0.1:3000/api/v1/internal/self-update/finalize',
  DD_SELF_UPDATE_FINALIZE_SECRET: 'self-update-finalize-secret',
  DD_SELF_UPDATE_COMPLETION_MODE: 'target-callback',
  DD_SELF_UPDATE_START_TIMEOUT_MS: '1000',
  DD_SELF_UPDATE_HEALTH_TIMEOUT_MS: '1000',
  DD_SELF_UPDATE_POLL_INTERVAL_MS: '1',
  DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS: '1000',
  DD_SELF_UPDATE_POST_START_LIVENESS_GRACE_MS: '0',
} as const;

type ControllerEnvName = keyof typeof DEFAULT_CONTROLLER_ENV;

function setControllerEnv(overrides: Partial<Record<ControllerEnvName, string | undefined>> = {}) {
  const envValues = {
    ...DEFAULT_CONTROLLER_ENV,
    ...overrides,
  };
  for (const [key, value] of Object.entries(envValues)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function clearControllerEnv() {
  for (const key of Object.keys(DEFAULT_CONTROLLER_ENV)) {
    delete process.env[key];
  }
}

function createExecHarness({ exitCode = 0 } = {}) {
  const startStream = {
    once: vi.fn((event: string, callback: (error?: unknown) => void) => {
      if (event === 'end' || event === 'close') {
        queueMicrotask(() => callback());
      }
    }),
    removeListener: vi.fn(),
    resume: vi.fn(),
  };
  const mockExec = {
    start: vi.fn().mockResolvedValue(startStream),
    inspect: vi.fn().mockResolvedValue({ ExitCode: exitCode }),
  };

  return {
    mockExec,
    exec: vi.fn().mockResolvedValue(mockExec),
  };
}

function createOldContainer(overrides = {}) {
  const { exec, mockExec } = createExecHarness();
  return {
    stop: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock' }),
    start: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    exec,
    _mockExec: mockExec,
    ...overrides,
  };
}

function createNewContainer(overrides = {}) {
  const { exec, mockExec } = createExecHarness();
  return {
    start: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
    remove: vi.fn().mockResolvedValue(undefined),
    exec,
    _mockExec: mockExec,
    ...overrides,
  };
}

function createThirdPartyOldContainer(overrides = {}) {
  return {
    stop: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/socket-proxy' }),
    start: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createThirdPartyNewContainer(overrides = {}) {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
    remove: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function mockDocker(oldContainer: any, newContainer: any) {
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
}

function getLoggedStates(): string[] {
  return (console.log as unknown as ReturnType<typeof vi.fn>).mock.calls.map(([message]) =>
    String(message),
  );
}

describe('self-update-controller helpers', () => {
  beforeEach(() => {
    clearControllerEnv();
  });

  afterEach(() => {
    clearControllerEnv();
  });

  test('parsePositiveInt returns fallback for undefined, non-positive, and malformed inputs', () => {
    expect(testable_parsePositiveInt(undefined, 99)).toBe(99);
    expect(testable_parsePositiveInt('', 99)).toBe(99);
    expect(testable_parsePositiveInt('0', 99)).toBe(99);
    expect(testable_parsePositiveInt('-5', 99)).toBe(99);
    expect(testable_parsePositiveInt('abc', 99)).toBe(99);
    expect(testable_parsePositiveInt('10ms', 99)).toBe(99);
  });

  test('parsePositiveInt parses valid positive integers', () => {
    expect(testable_parsePositiveInt('42', 99)).toBe(42);
    expect(testable_parsePositiveInt(' 7 ', 99)).toBe(7);
  });

  test('getRequiredEnv throws on missing or whitespace-only env', () => {
    delete process.env.DD_SELF_UPDATE_OLD_CONTAINER_ID;
    process.env.DD_SELF_UPDATE_NEW_CONTAINER_ID = '   ';

    expect(() => testable_getRequiredEnv('DD_SELF_UPDATE_OLD_CONTAINER_ID')).toThrow(
      'Missing required environment variable: DD_SELF_UPDATE_OLD_CONTAINER_ID',
    );
    expect(() => testable_getRequiredEnv('DD_SELF_UPDATE_NEW_CONTAINER_ID')).toThrow(
      'Missing required environment variable: DD_SELF_UPDATE_NEW_CONTAINER_ID',
    );
  });
});

describe('self-update-controller orchestration', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setControllerEnv();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockFinalizeSelfUpdateOperation.mockResolvedValue(undefined);
  });

  afterEach(() => {
    clearControllerEnv();
    vi.restoreAllMocks();
  });

  test('runs success path and commits by removing old container', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(oldContainer.stop).toHaveBeenCalledTimes(1);
    expect(newContainer.start).toHaveBeenCalledTimes(1);
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.rename).not.toHaveBeenCalled();
    expect(newContainer.exec).toHaveBeenCalledWith(
      expect.objectContaining({
        Cmd: ['node', 'dist/triggers/providers/docker/self-update-finalize-entrypoint.js'],
        Env: expect.arrayContaining([
          'DD_SELF_UPDATE_FINALIZE_URL=http://127.0.0.1:3000/api/v1/internal/self-update/finalize',
          'DD_SELF_UPDATE_FINALIZE_SECRET=self-update-finalize-secret',
          'DD_SELF_UPDATE_OPERATION_ID=op-123',
          'DD_SELF_UPDATE_STATUS=succeeded',
          'DD_SELF_UPDATE_PHASE=succeeded',
        ]),
      }),
    );
  });

  test('observer mode completes a third-party target without target-side Node or scripts', async () => {
    setControllerEnv({
      DD_SELF_UPDATE_COMPLETION_MODE: 'observer',
    });
    const oldContainer = createThirdPartyOldContainer();
    const newContainer = createThirdPartyNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(newContainer).not.toHaveProperty('exec');
    expect(mockFinalizeSelfUpdateOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: 'op-123',
        status: 'succeeded',
        phase: 'succeeded',
      }),
    );
    expect(getLoggedStates().some((line) => line.includes('FINALIZE_FAILED'))).toBe(false);
  });

  test('observer mode reports a completed third-party rollback through the helper exit status', async () => {
    setControllerEnv({
      DD_SELF_UPDATE_COMPLETION_MODE: 'observer',
    });
    const oldContainer = createThirdPartyOldContainer({
      inspect: vi
        .fn()
        .mockResolvedValue({ State: { Running: false }, Name: '/socket-proxy-old-123' }),
    });
    const newContainer = createThirdPartyNewContainer({
      start: vi.fn().mockRejectedValue(new Error('proxy failed to start')),
    });
    mockDocker(oldContainer, newContainer);
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await runSelfUpdateControllerEntrypoint();

      expect(process.exitCode).toBe(SELF_UPDATE_HELPER_ROLLED_BACK_EXIT_CODE);
      expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
      expect(oldContainer.rename).toHaveBeenCalledWith({ name: 'drydock' });
      expect(oldContainer.start).toHaveBeenCalledOnce();
      expect(oldContainer).not.toHaveProperty('exec');
      expect(mockFinalizeSelfUpdateOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          operationId: 'op-123',
          status: 'rolled-back',
          phase: 'rolled-back',
          lastError: 'proxy failed to start',
        }),
      );
    } finally {
      process.exitCode = originalExitCode;
    }
  });

  test('treats old container removal 404 as already removed and completes successfully', async () => {
    const oldContainer = createOldContainer({
      remove: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('No such container: old-container-id'), { statusCode: 404 }),
        ),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.rename).not.toHaveBeenCalled();
    expect(newContainer.exec).toHaveBeenCalledWith(
      expect.objectContaining({
        Env: expect.not.arrayContaining([expect.stringMatching(/^DD_SELF_UPDATE_LAST_ERROR=/)]),
      }),
    );
  });

  test.each([
    ['message-only', { message: 'No such container: old-container-id' }],
    ['reason-only', { reason: 'No such container: old-container-id' }],
    ['json.message', { json: { message: 'No such container: old-container-id' } }],
  ])(
    'treats old container removal with %s not-found details as already removed',
    async (_, error) => {
      const oldContainer = createOldContainer({
        remove: vi.fn().mockRejectedValue(error),
      });
      const newContainer = createNewContainer();
      mockDocker(oldContainer, newContainer);

      await expect(runSelfUpdateController()).resolves.toBeUndefined();

      expect(newContainer.remove).not.toHaveBeenCalled();
      expect(newContainer.exec).toHaveBeenCalledWith(
        expect.objectContaining({
          Env: expect.not.arrayContaining([expect.stringMatching(/^DD_SELF_UPDATE_LAST_ERROR=/)]),
        }),
      );
    },
  );

  test('does not classify a primitive no-such-container rejection as already removed', async () => {
    const oldContainer = createOldContainer({
      remove: vi.fn().mockRejectedValue('No such container: old-container-id'),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(newContainer.exec).toHaveBeenCalledWith(
      expect.objectContaining({
        Env: expect.arrayContaining([
          'DD_SELF_UPDATE_LAST_ERROR=cleanup_old_failed: No such container: old-container-id',
        ]),
      }),
    );
  });

  test('keeps the verified new container when old container removal conflicts', async () => {
    const oldContainer = createOldContainer({
      remove: vi.fn().mockRejectedValue(
        Object.assign(new Error('removal of container old-container-id is already in progress'), {
          statusCode: 409,
        }),
      ),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.rename).not.toHaveBeenCalled();
    expect(newContainer.exec).toHaveBeenCalledWith(
      expect.objectContaining({
        Env: expect.arrayContaining([
          'DD_SELF_UPDATE_LAST_ERROR=cleanup_old_failed: removal of container old-container-id is already in progress',
        ]),
      }),
    );
  });

  test('keeps the verified new container when old container removal times out', async () => {
    const timeoutError = new Error('The operation was aborted due to timeout');
    timeoutError.name = 'TimeoutError';
    const oldContainer = createOldContainer({
      remove: vi.fn().mockRejectedValue(timeoutError),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.rename).not.toHaveBeenCalled();
    expect(newContainer.exec).toHaveBeenCalledWith(
      expect.objectContaining({
        Env: expect.arrayContaining([
          'DD_SELF_UPDATE_LAST_ERROR=cleanup_old_failed: The operation was aborted due to timeout',
        ]),
      }),
    );
  });

  test('observer mode reports a cleanup failure through the helper finalize payload', async () => {
    setControllerEnv({
      DD_SELF_UPDATE_COMPLETION_MODE: 'observer',
    });
    const oldContainer = createThirdPartyOldContainer({
      remove: vi.fn().mockRejectedValue(
        Object.assign(new Error('removal of container old-container-id is already in progress'), {
          statusCode: 409,
        }),
      ),
    });
    const newContainer = createThirdPartyNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(mockFinalizeSelfUpdateOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: 'op-123',
        status: 'succeeded',
        phase: 'succeeded',
        lastError:
          'cleanup_old_failed: removal of container old-container-id is already in progress',
      }),
    );
  });

  test('uses default op id and old container name when optional env vars are unset', async () => {
    setControllerEnv({
      DD_SELF_UPDATE_OP_ID: undefined,
      DD_SELF_UPDATE_OLD_CONTAINER_NAME: undefined,
    });
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(getLoggedStates()).toContain(
      '[self-update:unknown] PREPARE - old=drydock(old-container-id), new=new-container-id',
    );
  });

  test('pins Dockerode to the probed socket API version when available', async () => {
    vi.mocked(probeSocketApiVersion).mockResolvedValue('1.44');
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(mockDockerodeCtor).toHaveBeenCalledWith({
      socketPath: '/var/run/docker.sock',
      version: 'v1.44',
    });
  });

  test('handles healthcheck transition from starting to healthy', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({
      inspect: vi
        .fn()
        .mockResolvedValueOnce({ State: { Running: true } })
        .mockResolvedValueOnce({ State: { Running: true, Health: { Status: 'starting' } } })
        .mockResolvedValueOnce({ State: { Running: true, Health: { Status: 'starting' } } })
        .mockResolvedValueOnce({ State: { Running: true, Health: { Status: 'healthy' } } }),
    });
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(newContainer.inspect).toHaveBeenCalledTimes(4);
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(getLoggedStates()).toContain('[self-update:op-123] HEALTH_GATE');
  });

  test('handles healthcheck transition from missing status to healthy', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({
      inspect: vi
        .fn()
        .mockResolvedValueOnce({ State: { Running: true, Health: {} } })
        .mockResolvedValueOnce({ State: { Running: true, Health: {} } })
        .mockResolvedValueOnce({ State: { Running: true, Health: {} } })
        .mockResolvedValueOnce({ State: { Running: true, Health: { Status: 'healthy' } } }),
    });
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(newContainer.inspect).toHaveBeenCalledTimes(4);
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
  });

  test('rolls back when healthcheck transitions to unhealthy', async () => {
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock-old-1' }),
    });
    const newContainer = createNewContainer({
      inspect: vi
        .fn()
        .mockResolvedValueOnce({ State: { Running: true } })
        .mockResolvedValueOnce({ State: { Running: true, Health: { Status: 'starting' } } })
        .mockResolvedValueOnce({ State: { Running: true, Health: { Status: 'unhealthy' } } }),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow(
      'New container became unhealthy (new-container-id)',
    );

    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
    expect(oldContainer.exec).toHaveBeenCalledWith(
      expect.objectContaining({
        Cmd: ['node', 'dist/triggers/providers/docker/self-update-finalize-entrypoint.js'],
        Env: expect.arrayContaining([
          'DD_SELF_UPDATE_FINALIZE_URL=http://127.0.0.1:3000/api/v1/internal/self-update/finalize',
          'DD_SELF_UPDATE_FINALIZE_SECRET=self-update-finalize-secret',
          'DD_SELF_UPDATE_OPERATION_ID=op-123',
          'DD_SELF_UPDATE_STATUS=rolled-back',
          'DD_SELF_UPDATE_PHASE=rolled-back',
          'DD_SELF_UPDATE_LAST_ERROR=New container became unhealthy (new-container-id)',
        ]),
      }),
    );
  });

  test('does not attempt rollback when success finalization callback fails after commit', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({
      exec: vi.fn().mockRejectedValue(new Error('finalize unavailable')),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).resolves.toBeUndefined();

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(getLoggedStates()).toContain(
      '[self-update:op-123] FINALIZE_FAILED - finalize unavailable',
    );
  });

  test('treats finalize exec streams without once handlers as immediate success', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({
      exec: vi.fn().mockResolvedValue({
        start: vi.fn().mockResolvedValue({
          resume: vi.fn(),
          removeListener: vi.fn(),
        }),
        inspect: vi.fn().mockResolvedValue({ ExitCode: 0 }),
      }),
    });
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(getLoggedStates().some((line) => line.includes('FINALIZE_FAILED'))).toBe(false);
  });

  test('logs finalize callback stream errors and keeps the controller moving', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({
      exec: vi.fn().mockResolvedValue({
        start: vi.fn().mockResolvedValue({
          once: vi.fn((event: string, callback: (error?: unknown) => void) => {
            if (event === 'error') {
              queueMicrotask(() => callback(new Error('stream exploded')));
            }
          }),
          removeListener: vi.fn(),
          resume: vi.fn(),
        }),
        inspect: vi.fn(),
      }),
    });
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(getLoggedStates()).toContain('[self-update:op-123] FINALIZE_FAILED - stream exploded');
  });

  test('logs finalize callback exit code failures and keeps the controller moving', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({
      exec: vi.fn().mockResolvedValue({
        start: vi.fn().mockResolvedValue({
          once: vi.fn((event: string, callback: () => void) => {
            if (event === 'end' || event === 'close') {
              queueMicrotask(() => callback());
            }
          }),
          removeListener: vi.fn(),
          resume: vi.fn(),
        }),
        inspect: vi.fn().mockResolvedValue({ ExitCode: 1 }),
      }),
    });
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(getLoggedStates()).toContain(
      '[self-update:op-123] FINALIZE_FAILED - Self-update finalize callback failed for op-123 with exit code 1',
    );
  });

  test('times out waiting for old container to stop and rolls back', async () => {
    setControllerEnv({
      DD_SELF_UPDATE_START_TIMEOUT_MS: '3',
      DD_SELF_UPDATE_POLL_INTERVAL_MS: '1',
    });
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: true }, Name: '/drydock' }),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow(
      'Timed out waiting for old container old-container-id to stop',
    );

    expect(newContainer.start).not.toHaveBeenCalled();
    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
  });

  test('times out waiting for new container to enter running state and rolls back', async () => {
    setControllerEnv({
      DD_SELF_UPDATE_START_TIMEOUT_MS: '3',
      DD_SELF_UPDATE_POLL_INTERVAL_MS: '1',
    });
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false } }),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow(
      'Timed out waiting for new container new-container-id to enter running state',
    );

    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
  });

  test('times out waiting for new container health and rolls back', async () => {
    setControllerEnv({
      DD_SELF_UPDATE_HEALTH_TIMEOUT_MS: '3',
      DD_SELF_UPDATE_POLL_INTERVAL_MS: '1',
    });
    const oldContainer = createOldContainer();
    let inspectCallCount = 0;
    const newContainer = createNewContainer({
      inspect: vi.fn().mockImplementation(() => {
        inspectCallCount += 1;
        if (inspectCallCount === 1) {
          return Promise.resolve({ State: { Running: true } });
        }
        return Promise.resolve({ State: { Running: true, Health: { Status: 'starting' } } });
      }),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow(
      'Timed out waiting for new container new-container-id to become healthy',
    );

    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
  });

  test('handles rollback partial failures without masking original error', async () => {
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock-old-123' }),
      rename: vi.fn().mockRejectedValue(new Error('rename failed')),
      start: vi.fn().mockRejectedValue(new Error('restart failed')),
    });
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue(new Error('start failed')),
      remove: vi.fn().mockRejectedValue(new Error('candidate remove failed')),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('start failed');

    const logs = getLoggedStates();
    expect(logs).toContain('[self-update:op-123] CLEANUP_CANDIDATE');
    expect(logs).toContain(
      '[self-update:op-123] CLEANUP_CANDIDATE_FAILED - candidate remove failed',
    );
    expect(logs).toContain('[self-update:op-123] ROLLBACK_RESTORE_NAME_FAILED - rename failed');
    expect(logs).toContain('[self-update:op-123] ROLLBACK_START_OLD_FAILED - restart failed');
    expect(logs).toContain('[self-update:op-123] FAILED_WITH_ROLLBACK - start failed');
  });

  test('treats Docker 304 responses as already-stopped/already-started in forward path', async () => {
    const oldContainer = createOldContainer({
      stop: vi.fn().mockRejectedValue({ statusCode: 304, message: 'already stopped' }),
    });
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue({ status: 304, message: 'already started' }),
    });
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
  });

  test('treats message-only already-stopped and already-started errors as benign', async () => {
    const oldContainer = createOldContainer({
      stop: vi.fn().mockRejectedValue(new Error('Container is not running')),
    });
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue(new Error('already started by another process')),
    });
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(newContainer.remove).not.toHaveBeenCalled();
  });

  test('throws when old container stop fails with non-benign error', async () => {
    const oldContainer = createOldContainer({
      stop: vi.fn().mockRejectedValue(new Error('stop failed hard')),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('stop failed hard');

    expect(newContainer.start).not.toHaveBeenCalled();
    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
  });

  test('fails the wait and still rolls back when old container inspect fails with a non-404 error', async () => {
    const oldContainer = createOldContainer({
      inspect: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('inspect exploded'), { statusCode: 500 }))
        .mockResolvedValue({ State: { Running: false }, Name: '/drydock-old-123' }),
    });
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('inspect exploded');

    expect(newContainer.start).not.toHaveBeenCalled();
    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
    expect(getLoggedStates().some((line) => line.includes('ROLLBACK_SKIPPED_OLD_MISSING'))).toBe(
      false,
    );
  });

  test('continues the rollback when the old container existence check fails with a non-404 error', async () => {
    const oldContainer = createOldContainer({
      inspect: vi
        .fn()
        .mockResolvedValueOnce({ State: { Running: false }, Name: '/drydock' })
        .mockRejectedValue(new Error('docker daemon busy')),
    });
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue(new Error('start failed')),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('start failed');

    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
    expect(getLoggedStates().some((line) => line.includes('ROLLBACK_SKIPPED_OLD_MISSING'))).toBe(
      false,
    );
  });

  test('keeps old container name unchanged when inspect name is missing during rollback', async () => {
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false } }),
    });
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue(new Error('start failed')),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('start failed');

    expect(oldContainer.rename).not.toHaveBeenCalled();
  });

  test('restores old container name when inspect name is present without leading slash', async () => {
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: 'drydock-old-123' }),
    });
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue(new Error('start failed')),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('start failed');

    expect(oldContainer.rename).toHaveBeenCalledWith({ name: 'drydock' });
  });

  test('does not log rollback-start failure when old container start returns 304', async () => {
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock' }),
      start: vi.fn().mockRejectedValue({ statusCode: 304, message: 'already started' }),
    });
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue(new Error('start failed')),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('start failed');

    expect(getLoggedStates().some((line) => line.includes('ROLLBACK_START_OLD_FAILED'))).toBe(
      false,
    );
  });

  test('does not log rollback-start failure when old container start rejects with already-started string', async () => {
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock' }),
      start: vi.fn().mockRejectedValue('already started by another process'),
    });
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue(new Error('start failed')),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow('start failed');

    expect(getLoggedStates().some((line) => line.includes('ROLLBACK_START_OLD_FAILED'))).toBe(
      false,
    );
  });

  test('fails early when required env is missing', async () => {
    clearControllerEnv();
    process.env.DD_SELF_UPDATE_NEW_CONTAINER_ID = 'new-container-id';

    await expect(runSelfUpdateController()).rejects.toThrow(
      'Missing required environment variable: DD_SELF_UPDATE_OLD_CONTAINER_ID',
    );
  });

  test('entrypoint should log failures and set process exitCode', async () => {
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    await runSelfUpdateControllerEntrypoint(async () => {
      throw new Error('entrypoint boom');
    });

    expect(console.error).toHaveBeenCalledWith('[self-update] controller failed: entrypoint boom');
    expect(process.exitCode).toBe(1);
    process.exitCode = originalExitCode;
  });

  test('observer helper hard deadline terminates a controller stalled in Docker', async () => {
    vi.useFakeTimers();
    setControllerEnv({
      DD_SELF_UPDATE_COMPLETION_MODE: 'observer',
      DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS: '25',
    });
    let finishRunner: () => void = () => {};
    const runner = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRunner = resolve;
        }),
    );
    const terminate = vi.fn(() => undefined as never);

    const entrypoint = runSelfUpdateControllerEntrypoint(runner, terminate);
    await vi.advanceTimersByTimeAsync(25);

    expect(terminate).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(
      '[self-update] helper hard deadline reached after 25ms',
    );
    finishRunner();
    await entrypoint;
    vi.useRealTimers();
  });

  test('tcp branch: logs resolved host at INFO level', async () => {
    process.env.DD_SELF_UPDATE_DOCKER_HOST = 'docker-proxy';
    process.env.DD_SELF_UPDATE_DOCKER_PORT = '2376';
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(console.log).toHaveBeenCalledWith(
      '[self-update] connecting to Docker via TCP: docker-proxy:2376',
    );

    delete process.env.DD_SELF_UPDATE_DOCKER_HOST;
    delete process.env.DD_SELF_UPDATE_DOCKER_PORT;
  });

  test('tcp branch: throws and aborts when DD_SELF_UPDATE_DOCKER_HOST contains a scheme prefix', async () => {
    process.env.DD_SELF_UPDATE_DOCKER_HOST = 'tcp://docker-proxy';
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow(
      'must be a bare hostname or IP, not a URL',
    );

    expect(mockDockerodeCtor).not.toHaveBeenCalled();

    delete process.env.DD_SELF_UPDATE_DOCKER_HOST;
  });

  test('tcp branch: throws and aborts when DD_SELF_UPDATE_DOCKER_HOST contains @', async () => {
    process.env.DD_SELF_UPDATE_DOCKER_HOST = 'user@docker-proxy';
    mockDocker(createOldContainer(), createNewContainer());

    await expect(runSelfUpdateController()).rejects.toThrow(
      'must be a bare hostname or IP, not a userinfo string',
    );

    expect(mockDockerodeCtor).not.toHaveBeenCalled();

    delete process.env.DD_SELF_UPDATE_DOCKER_HOST;
  });

  test('tcp branch: throws and aborts when DD_SELF_UPDATE_DOCKER_HOST contains whitespace', async () => {
    process.env.DD_SELF_UPDATE_DOCKER_HOST = 'docker proxy';
    mockDocker(createOldContainer(), createNewContainer());

    await expect(runSelfUpdateController()).rejects.toThrow(
      'must be a bare hostname or IP without whitespace',
    );

    expect(mockDockerodeCtor).not.toHaveBeenCalled();

    delete process.env.DD_SELF_UPDATE_DOCKER_HOST;
  });

  test('tcp branch: throws and aborts when DD_SELF_UPDATE_DOCKER_HOST contains a path separator', async () => {
    process.env.DD_SELF_UPDATE_DOCKER_HOST = '/var/run/docker.sock';
    mockDocker(createOldContainer(), createNewContainer());

    await expect(runSelfUpdateController()).rejects.toThrow(
      'must be a bare hostname or IP without path separators',
    );

    expect(mockDockerodeCtor).not.toHaveBeenCalled();

    delete process.env.DD_SELF_UPDATE_DOCKER_HOST;
  });

  test('tcp branch: builds Dockerode with host/port/protocol and skips probe and socket redirect', async () => {
    process.env.DD_SELF_UPDATE_DOCKER_HOST = 'docker-proxy';
    process.env.DD_SELF_UPDATE_DOCKER_PORT = '2376';
    process.env.DD_SELF_UPDATE_DOCKER_PROTOCOL = 'https';
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(mockDockerodeCtor).toHaveBeenCalledWith({
      host: 'docker-proxy',
      port: 2376,
      protocol: 'https',
    });
    expect(probeSocketApiVersion).not.toHaveBeenCalled();
    expect(vi.mocked(disableSocketRedirects)).not.toHaveBeenCalled();
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });

    delete process.env.DD_SELF_UPDATE_DOCKER_HOST;
    delete process.env.DD_SELF_UPDATE_DOCKER_PORT;
    delete process.env.DD_SELF_UPDATE_DOCKER_PROTOCOL;
  });

  test('tcp branch: defaults port to 2375 and protocol to http when env vars absent', async () => {
    process.env.DD_SELF_UPDATE_DOCKER_HOST = 'docker-proxy';
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer();
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(mockDockerodeCtor).toHaveBeenCalledWith({
      host: 'docker-proxy',
      port: 2375,
      protocol: 'http',
    });

    delete process.env.DD_SELF_UPDATE_DOCKER_HOST;
  });
});

describe('self-update helper post-start liveness', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockDockerodeCtor.mockReset();
    mockFinalizeSelfUpdateOperation.mockReset().mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    setControllerEnv({
      DD_SELF_UPDATE_POST_START_LIVENESS_GRACE_MS: undefined,
      DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS: '600000',
    });
  });

  afterEach(() => {
    clearControllerEnv();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const up = { State: { Running: true } };
  const crashLooping = { RestartCount: 2, State: { Running: true, Restarting: true, ExitCode: 1 } };

  // The first two inspects are the running wait and the healthcheck detection.
  function createNewContainerSeeing(...liveness: unknown[]) {
    const inspect = vi.fn().mockResolvedValueOnce(up).mockResolvedValueOnce(up);
    for (const inspection of liveness) {
      if (inspection instanceof Error) {
        inspect.mockRejectedValueOnce(inspection);
      } else {
        inspect.mockResolvedValueOnce(inspection);
      }
    }
    return createNewContainer({ inspect });
  }

  async function runToEnd() {
    const run = runSelfUpdateController().then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    await vi.runAllTimersAsync();
    return run;
  }

  test('waits the default grace period before removing the old container', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainerSeeing(up);
    mockDocker(oldContainer, newContainer);

    const run = runSelfUpdateController();
    await vi.advanceTimersByTimeAsync(1999);
    expect(oldContainer.remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await run;

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(newContainer.inspect).toHaveBeenCalledTimes(3);
  });

  test('rolls back a crash-looping container that has no healthcheck', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainerSeeing(crashLooping, crashLooping);
    mockDocker(oldContainer, newContainer);

    const failure = await runToEnd();

    expect(failure?.message).toBe(
      'Container drydock is restarting repeatedly after start (restart count 2) with exit code 1',
    );
    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).toHaveBeenCalled();
    expect(oldContainer.remove).not.toHaveBeenCalled();
  });

  test('rolls back when the container can never be inspected after start', async () => {
    const oldContainer = createOldContainer();
    const down = new Error('socket proxy down');
    mockDocker(oldContainer, createNewContainerSeeing(down, down, down));

    const failure = await runToEnd();

    expect(failure?.message).toBe(
      'Unable to verify post-start liveness for container drydock (socket proxy down)',
    );
    expect(oldContainer.start).toHaveBeenCalled();
    expect(oldContainer.remove).not.toHaveBeenCalled();
  });

  test('commits once a retried inspect answers, and logs the retry-free pass', async () => {
    const oldContainer = createOldContainer();
    mockDocker(oldContainer, createNewContainerSeeing(new Error('busy'), up));

    await expect(runToEnd()).resolves.toBeUndefined();

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
  });

  test('logs a restart and commits when the container settles', async () => {
    const oldContainer = createOldContainer();
    const once = { RestartCount: 1, State: { Running: true } };
    mockDocker(oldContainer, createNewContainerSeeing(once, once));

    await expect(runToEnd()).resolves.toBeUndefined();

    expect(getLoggedStates()).toContain(
      '[self-update:op-123] LIVENESS - Container drydock restarted after start, checking again in 5000ms',
    );
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
  });

  test('a grace period of 0 commits without the liveness inspect', async () => {
    setControllerEnv({
      DD_SELF_UPDATE_POST_START_LIVENESS_GRACE_MS: '0',
      DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS: '600000',
    });
    const oldContainer = createOldContainer();
    const newContainer = createNewContainerSeeing();
    mockDocker(oldContainer, newContainer);

    await expect(runToEnd()).resolves.toBeUndefined();

    expect(newContainer.inspect).toHaveBeenCalledTimes(2);
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
  });

  test('caps a long grace period at a quarter of the helper deadline', async () => {
    setControllerEnv({
      DD_SELF_UPDATE_POST_START_LIVENESS_GRACE_MS: '900000',
      DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS: '40000',
    });
    const oldContainer = createOldContainer();
    mockDocker(oldContainer, createNewContainerSeeing(up));

    const run = runSelfUpdateController();
    await vi.advanceTimersByTimeAsync(10_000);
    await run;

    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
  });
});

describe('self-update helper liveness inside a short deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockDockerodeCtor.mockReset();
    mockFinalizeSelfUpdateOperation.mockReset().mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    setControllerEnv({
      DD_SELF_UPDATE_POST_START_LIVENESS_GRACE_MS: undefined,
      DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS: '6000',
    });
  });

  afterEach(() => {
    clearControllerEnv();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('rolls back a crash loop with half of the deadline still left', async () => {
    const oldContainer = createOldContainer();
    const inspect = vi.fn().mockResolvedValue({
      RestartCount: 2,
      State: { Running: true, Restarting: true, ExitCode: 1 },
    });
    mockDocker(oldContainer, createNewContainer({ inspect }));
    const startedAt = Date.now();
    let restoredAfterMs: number | undefined;
    oldContainer.start.mockImplementation(async () => {
      restoredAfterMs = Date.now() - startedAt;
    });

    const run = runSelfUpdateController().catch((error: Error) => error);
    await vi.runAllTimersAsync();

    await expect(run).resolves.toMatchObject({
      message: expect.stringContaining('restarting repeatedly'),
    });
    expect(restoredAfterMs).toBe(3000);
    expect(oldContainer.remove).not.toHaveBeenCalled();
  });
});
