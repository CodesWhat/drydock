import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  executeSelfUpdateTransition,
  findDockerSocketBind,
  SELF_UPDATE_HELPER_MAX_RESTARTS,
} from './SelfUpdateTransitionShared.js';
import {
  runSelfUpdateController,
  runSelfUpdateControllerEntrypoint,
} from './self-update-controller.js';

/**
 * Self-update close-out matrix (roadmap 9.3).
 *
 * Part A: the helper controller re-run after an interruption at each state
 *   (STOP_OLD, WAIT_OLD_STOPPED, START_NEW, WAIT_NEW_RUNNING, HEALTH_GATE, COMMIT)
 *   resumes to completion, and the old container is only removed after the
 *   health gate has passed.
 * Part B: a controller that cannot pass the gate fails safe. The old container
 *   is restarted and never removed.
 * Part C: the orchestrator side of the transition (pull, rename, create,
 *   helper spawn) never stops, starts or removes the old container, whatever
 *   state it is interrupted in.
 */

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
  DD_SELF_UPDATE_OP_ID: 'op-matrix',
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

function setControllerEnv(overrides: Record<string, string> = {}) {
  for (const [key, value] of Object.entries({ ...CONTROLLER_ENV, ...overrides })) {
    process.env[key] = value;
  }
}

function clearControllerEnv() {
  for (const key of Object.keys(CONTROLLER_ENV)) {
    delete process.env[key];
  }
}

function createExec() {
  const stream = {
    once: vi.fn((event: string, callback: (error?: unknown) => void) => {
      if (event === 'end' || event === 'close') {
        queueMicrotask(() => callback());
      }
    }),
    removeListener: vi.fn(),
    resume: vi.fn(),
  };
  const handle = {
    start: vi.fn().mockResolvedValue(stream),
    inspect: vi.fn().mockResolvedValue({ ExitCode: 0 }),
  };
  return vi.fn().mockResolvedValue(handle);
}

function createOldContainer(overrides: Record<string, unknown> = {}) {
  return {
    stop: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock' }),
    start: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    exec: createExec(),
    ...overrides,
  };
}

function createNewContainer(overrides: Record<string, unknown> = {}) {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
    remove: vi.fn().mockResolvedValue(undefined),
    exec: createExec(),
    ...overrides,
  };
}

/** Each call returns the next state; the last state repeats. */
function inspectSequence(states: unknown[]) {
  let index = 0;
  return vi.fn().mockImplementation(() => {
    const state = states[Math.min(index, states.length - 1)];
    index += 1;
    return Promise.resolve(state);
  });
}

function mockDocker(oldContainer: unknown, newContainer: unknown, helperContainer?: unknown) {
  const getContainer = vi.fn((id: string) => {
    if (id === 'old-container-id') {
      return oldContainer;
    }
    if (id === 'new-container-id') {
      return newContainer;
    }
    if (id === 'helper-container-name' && helperContainer) {
      return helperContainer;
    }
    throw new Error(`unexpected container id ${id}`);
  });
  mockDockerodeCtor.mockImplementation(function DockerodeMock() {
    return { getContainer };
  });
  return getContainer;
}

function createHelperContainer(restartCount: number, overrides: Record<string, unknown> = {}) {
  return {
    inspect: vi.fn().mockResolvedValue({ RestartCount: restartCount }),
    remove: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function firstOrder(fn: ReturnType<typeof vi.fn>): number {
  return fn.mock.invocationCallOrder[0];
}

function lastOrder(fn: ReturnType<typeof vi.fn>): number {
  return fn.mock.invocationCallOrder.at(-1) as number;
}

function execEnv(container: { exec: ReturnType<typeof vi.fn> }): string[] {
  return container.exec.mock.calls[0][0].Env;
}

const RUNNING = { State: { Running: true } };
const STARTING = { State: { Running: true, Health: { Status: 'starting' } } };
const HEALTHY = { State: { Running: true, Health: { Status: 'healthy' } } };
const UNHEALTHY = { State: { Running: true, Health: { Status: 'unhealthy' } } };

describe('self-update controller resumed after an interruption at each state', () => {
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

  const resumePoints: Array<{
    name: string;
    old: () => Record<string, unknown>;
    next: () => Record<string, unknown>;
  }> = [
    {
      name: 'STOP_OLD (the old container was already stopped)',
      old: () => ({
        stop: vi.fn().mockRejectedValue({ statusCode: 304, message: 'container already stopped' }),
      }),
      next: () => ({}),
    },
    {
      name: 'WAIT_OLD_STOPPED (the old container is not running)',
      old: () => ({
        stop: vi.fn().mockRejectedValue(new Error('Container is not running')),
      }),
      next: () => ({}),
    },
    {
      name: 'START_NEW (the new container was already started)',
      old: () => ({}),
      next: () => ({
        start: vi.fn().mockRejectedValue(new Error('container already started')),
        inspect: inspectSequence([RUNNING]),
      }),
    },
    {
      name: 'WAIT_NEW_RUNNING and HEALTH_GATE (the new container is running and still starting)',
      old: () => ({}),
      next: () => ({
        start: vi.fn().mockRejectedValue({ statusCode: 304, message: 'not modified' }),
        inspect: inspectSequence([RUNNING, STARTING, STARTING, HEALTHY]),
      }),
    },
    {
      name: 'COMMIT (removing the old container returns 404, so the remove is tolerated)',
      old: () => ({
        remove: vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error('No such container: old-container-id'), { statusCode: 404 }),
          ),
      }),
      next: () => ({
        start: vi.fn().mockRejectedValue(new Error('container already started')),
        inspect: inspectSequence([RUNNING, HEALTHY]),
      }),
    },
  ];

  test.each(resumePoints)('resumes from $name and completes', async ({ old, next }) => {
    const oldContainer = createOldContainer(old());
    const newContainer = createNewContainer(next());
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(oldContainer.remove).toHaveBeenCalledTimes(1);
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.rename).not.toHaveBeenCalled();
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(execEnv(newContainer)).toEqual(
      expect.arrayContaining([
        'DD_SELF_UPDATE_OPERATION_ID=op-matrix',
        'DD_SELF_UPDATE_STATUS=succeeded',
        'DD_SELF_UPDATE_PHASE=succeeded',
      ]),
    );
    expect(newContainer.exec).toHaveBeenCalledTimes(1);
    expect(oldContainer.exec).not.toHaveBeenCalled();
  });

  test.each(resumePoints)(
    'removes the old container only after the gate passes when resumed from $name',
    async ({ old, next }) => {
      const oldContainer = createOldContainer(old());
      const newContainer = createNewContainer(next());
      mockDocker(oldContainer, newContainer);

      await runSelfUpdateController();

      // Every inspect of the new container (running check, health polling) precedes the removal.
      expect(lastOrder(newContainer.inspect)).toBeLessThan(firstOrder(oldContainer.remove));
      const lastInspect = await newContainer.inspect.mock.results.at(-1)?.value;
      expect(lastInspect?.State?.Running).toBe(true);
      expect(lastInspect?.State?.Health?.Status ?? 'healthy').toBe('healthy');
      // The success finalize callback runs after the commit, never before the gate.
      expect(firstOrder(newContainer.exec)).toBeGreaterThan(firstOrder(oldContainer.remove));
    },
  );

  // A helper re-run after COMMIT already removed the old container: inspect, stop and remove
  // all return 404 for it, and the new container is running and healthy.
  function createRemovedOldContainer() {
    const notFound = () =>
      Object.assign(new Error('No such container: old-container-id'), { statusCode: 404 });
    return createOldContainer({
      stop: vi.fn().mockRejectedValue(notFound()),
      inspect: vi.fn().mockRejectedValue(notFound()),
      remove: vi.fn().mockRejectedValue(notFound()),
    });
  }

  // A missing old container counts as already stopped, so the run goes on to the health gate
  // and commit and finalizes success on the new container.
  test('resumes to success when the old container is already removed (inspect, stop and remove all 404)', async () => {
    const oldContainer = createRemovedOldContainer();
    const newContainer = createNewContainer({
      start: vi.fn().mockRejectedValue(new Error('container already started')),
      inspect: inspectSequence([RUNNING, HEALTHY]),
    });
    mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    // The healthy new container is never torn down and no restart of the missing old one is tried.
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.rename).not.toHaveBeenCalled();
    expect(oldContainer.exec).not.toHaveBeenCalled();
    // The operation is marked done through the new container.
    expect(newContainer.exec).toHaveBeenCalledTimes(1);
    expect(execEnv(newContainer)).toEqual(
      expect.arrayContaining([
        'DD_SELF_UPDATE_OPERATION_ID=op-matrix',
        'DD_SELF_UPDATE_STATUS=succeeded',
        'DD_SELF_UPDATE_PHASE=succeeded',
      ]),
    );
  });
});

describe('self-update controller fails safe when the gate cannot pass', () => {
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

  const failurePoints: Array<{
    name: string;
    env?: Record<string, string>;
    old: () => Record<string, unknown>;
    next: () => Record<string, unknown>;
    error: string;
    newStarted: boolean;
  }> = [
    {
      name: 'STOP_OLD fails hard',
      old: () => ({ stop: vi.fn().mockRejectedValue(new Error('stop failed hard')) }),
      next: () => ({}),
      error: 'stop failed hard',
      newStarted: false,
    },
    {
      name: 'WAIT_OLD_STOPPED times out',
      env: { DD_SELF_UPDATE_START_TIMEOUT_MS: '3' },
      old: () => ({
        inspect: vi.fn().mockResolvedValue({ State: { Running: true }, Name: '/drydock-old-1' }),
      }),
      next: () => ({}),
      error: 'Timed out waiting for old container old-container-id to stop',
      newStarted: false,
    },
    {
      name: 'START_NEW fails',
      old: () => ({}),
      next: () => ({ start: vi.fn().mockRejectedValue(new Error('start failed')) }),
      error: 'start failed',
      newStarted: true,
    },
    {
      name: 'WAIT_NEW_RUNNING times out',
      env: { DD_SELF_UPDATE_START_TIMEOUT_MS: '3' },
      old: () => ({}),
      next: () => ({ inspect: vi.fn().mockResolvedValue({ State: { Running: false } }) }),
      error: 'Timed out waiting for new container new-container-id to enter running state',
      newStarted: true,
    },
    {
      name: 'HEALTH_GATE reports unhealthy',
      old: () => ({}),
      next: () => ({ inspect: inspectSequence([RUNNING, STARTING, UNHEALTHY]) }),
      error: 'New container became unhealthy (new-container-id)',
      newStarted: true,
    },
    {
      name: 'HEALTH_GATE times out',
      env: { DD_SELF_UPDATE_HEALTH_TIMEOUT_MS: '3' },
      old: () => ({}),
      next: () => ({ inspect: inspectSequence([RUNNING, STARTING]) }),
      error: 'Timed out waiting for new container new-container-id to become healthy',
      newStarted: true,
    },
  ];

  test.each(failurePoints)(
    'keeps the old container when $name',
    async ({ env, old, next, error, newStarted }) => {
      setControllerEnv(env);
      const oldContainer = createOldContainer(old());
      const newContainer = createNewContainer(next());
      mockDocker(oldContainer, newContainer);

      await expect(runSelfUpdateController()).rejects.toThrow(error);

      expect(oldContainer.remove).not.toHaveBeenCalled();
      expect(newContainer.start).toHaveBeenCalledTimes(newStarted ? 1 : 0);
      // Rollback: candidate removed, then the original restarted.
      expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
      expect(oldContainer.start).toHaveBeenCalledTimes(1);
      expect(firstOrder(newContainer.remove)).toBeLessThan(firstOrder(oldContainer.start));
      // The rolled-back outcome is reported through the original container, never a success.
      expect(execEnv(oldContainer)).toEqual(
        expect.arrayContaining([
          'DD_SELF_UPDATE_OPERATION_ID=op-matrix',
          'DD_SELF_UPDATE_STATUS=rolled-back',
          'DD_SELF_UPDATE_PHASE=rolled-back',
          `DD_SELF_UPDATE_LAST_ERROR=${error}`,
        ]),
      );
      expect(newContainer.exec).not.toHaveBeenCalled();
    },
  );

  test('observer mode keeps the old container and reports the rollback from the helper when the gate fails', async () => {
    setControllerEnv({ DD_SELF_UPDATE_COMPLETION_MODE: 'observer' });
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({
      inspect: inspectSequence([RUNNING, STARTING, UNHEALTHY]),
    });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow(
      'New container became unhealthy (new-container-id)',
    );

    expect(oldContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
    expect(mockFinalizeSelfUpdateOperation).toHaveBeenCalledTimes(1);
    expect(mockFinalizeSelfUpdateOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'op-matrix', status: 'rolled-back' }),
    );
  });

  test('keeps the new container when the gate fails and the old container no longer exists', async () => {
    const notFound = () =>
      Object.assign(new Error('No such container: old-container-id'), { statusCode: 404 });
    const oldContainer = createOldContainer({
      stop: vi.fn().mockRejectedValue(notFound()),
      inspect: vi.fn().mockRejectedValue(notFound()),
    });
    const newContainer = createNewContainer({ inspect: inspectSequence([RUNNING, UNHEALTHY]) });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow(
      'New container became unhealthy (new-container-id)',
    );

    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.rename).not.toHaveBeenCalled();
    expect(oldContainer.exec).not.toHaveBeenCalled();
    expect(newContainer.exec).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('ROLLBACK_SKIPPED_OLD_MISSING'),
    );
  });

  test('keeps the old container and reports no outcome when the rollback itself cannot restore it', async () => {
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock-old-9' }),
      rename: vi.fn().mockRejectedValue(new Error('rename failed')),
      start: vi.fn().mockRejectedValue(new Error('restart failed')),
    });
    const newContainer = createNewContainer({ inspect: inspectSequence([RUNNING, UNHEALTHY]) });
    mockDocker(oldContainer, newContainer);

    await expect(runSelfUpdateController()).rejects.toThrow(
      'New container became unhealthy (new-container-id)',
    );

    expect(oldContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.exec).not.toHaveBeenCalled();
    expect(newContainer.exec).not.toHaveBeenCalled();
  });
});

/**
 * Part D: the helper is killed after STOP_OLD (OOM, daemon restart, a crash or its hard
 * deadline). Docker restarts it under its bounded on-failure policy, and the restarted run
 * inspects what the dead one left behind. It restores the old container unless the new one
 * is already running, in which case the health gate decides.
 */
describe('self-update helper restarted by Docker after dying past STOP_OLD', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setControllerEnv({ DD_SELF_UPDATE_HELPER_NAME: 'helper-container-name' });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockFinalizeSelfUpdateOperation.mockResolvedValue(undefined);
  });

  afterEach(() => {
    clearControllerEnv();
    delete process.env.DD_SELF_UPDATE_HELPER_NAME;
    vi.restoreAllMocks();
  });

  const notFound = (id: string) =>
    Object.assign(new Error(`No such container: ${id}`), { statusCode: 404 });
  const INTERRUPTED =
    'Self-update helper was interrupted after the old container stopped and new container new-container-id is not running';

  // The old container as the dead helper left it: stopped and still carrying the -old- name.
  function createStoppedRenamedOld(overrides: Record<string, unknown> = {}) {
    return createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false }, Name: '/drydock-old-1' }),
      stop: vi.fn().mockRejectedValue({ statusCode: 304, message: 'container already stopped' }),
      ...overrides,
    });
  }

  function expectRestoredAndReported(
    oldContainer: ReturnType<typeof createOldContainer>,
    newContainer: ReturnType<typeof createNewContainer>,
  ) {
    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(oldContainer.rename).toHaveBeenCalledWith({ name: 'drydock' });
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
    expect(firstOrder(newContainer.remove)).toBeLessThan(firstOrder(oldContainer.start));
    expect(oldContainer.remove).not.toHaveBeenCalled();
    expect(newContainer.start).not.toHaveBeenCalled();
    expect(newContainer.exec).not.toHaveBeenCalled();
    expect(execEnv(oldContainer)).toEqual(
      expect.arrayContaining([
        'DD_SELF_UPDATE_OPERATION_ID=op-matrix',
        'DD_SELF_UPDATE_STATUS=rolled-back',
        'DD_SELF_UPDATE_PHASE=rolled-back',
        `DD_SELF_UPDATE_LAST_ERROR=${INTERRUPTED}`,
      ]),
    );
  }

  test('restores and restarts the old container when the new container is missing', async () => {
    const oldContainer = createStoppedRenamedOld();
    const newContainer = createNewContainer({
      inspect: vi.fn().mockRejectedValue(notFound('new-container-id')),
      remove: vi.fn().mockRejectedValue(notFound('new-container-id')),
    });
    const helper = createHelperContainer(1);
    mockDocker(oldContainer, newContainer, helper);

    await expect(runSelfUpdateController()).rejects.toThrow(INTERRUPTED);

    expectRestoredAndReported(oldContainer, newContainer);
    // The update is settled, so the helper removes itself and Docker cannot restart it again.
    expect(helper.remove).toHaveBeenCalledWith({ force: true });
  });

  test('removes a created but never started new container and restores the old one', async () => {
    const oldContainer = createStoppedRenamedOld();
    const newContainer = createNewContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false } }),
    });
    const helper = createHelperContainer(2);
    mockDocker(oldContainer, newContainer, helper);

    await expect(runSelfUpdateController()).rejects.toThrow(INTERRUPTED);

    expectRestoredAndReported(oldContainer, newContainer);
    expect(helper.remove).toHaveBeenCalledWith({ force: true });
  });

  test('does not restore the old container when the new one is running and healthy', async () => {
    const oldContainer = createStoppedRenamedOld();
    const newContainer = createNewContainer({ inspect: inspectSequence([HEALTHY]) });
    const helper = createHelperContainer(1);
    mockDocker(oldContainer, newContainer, helper);

    await runSelfUpdateController();

    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.rename).not.toHaveBeenCalled();
    expect(newContainer.remove).not.toHaveBeenCalled();
    // The gate passed, so the old container is committed away and success is reported.
    expect(oldContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(lastOrder(newContainer.inspect)).toBeLessThan(firstOrder(oldContainer.remove));
    expect(execEnv(newContainer)).toEqual(
      expect.arrayContaining(['DD_SELF_UPDATE_STATUS=succeeded', 'DD_SELF_UPDATE_PHASE=succeeded']),
    );
    expect(oldContainer.exec).not.toHaveBeenCalled();
    expect(helper.remove).toHaveBeenCalledWith({ force: true });
  });

  test('still runs the health gate when the new container is running but not healthy yet', async () => {
    const oldContainer = createStoppedRenamedOld();
    const newContainer = createNewContainer({
      inspect: inspectSequence([RUNNING, STARTING, UNHEALTHY]),
    });
    mockDocker(oldContainer, newContainer, createHelperContainer(1));

    await expect(runSelfUpdateController()).rejects.toThrow(
      'New container became unhealthy (new-container-id)',
    );

    // The gate, not the interruption, decides: an unhealthy new container is rolled back.
    expect(oldContainer.remove).not.toHaveBeenCalled();
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
  });

  test('logs and finishes forward when the old container is already gone (404)', async () => {
    const oldContainer = createOldContainer({
      stop: vi.fn().mockRejectedValue(notFound('old-container-id')),
      inspect: vi.fn().mockRejectedValue(notFound('old-container-id')),
      remove: vi.fn().mockRejectedValue(notFound('old-container-id')),
    });
    const newContainer = createNewContainer({ inspect: inspectSequence([HEALTHY]) });
    const helper = createHelperContainer(1);
    mockDocker(oldContainer, newContainer, helper);

    await runSelfUpdateController();

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('RESUME_OLD_MISSING'));
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.rename).not.toHaveBeenCalled();
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(execEnv(newContainer)).toEqual(
      expect.arrayContaining(['DD_SELF_UPDATE_STATUS=succeeded']),
    );
    expect(helper.remove).toHaveBeenCalledWith({ force: true });
  });

  test('does not stop an old container an earlier run already restored', async () => {
    const oldContainer = createOldContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: true }, Name: '/drydock' }),
    });
    const newContainer = createNewContainer({
      inspect: vi.fn().mockRejectedValue(notFound('new-container-id')),
    });
    const helper = createHelperContainer(1);
    mockDocker(oldContainer, newContainer, helper);

    await runSelfUpdateController();

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('RESUME_OLD_ALREADY_RESTORED'),
    );
    expect(oldContainer.stop).not.toHaveBeenCalled();
    expect(oldContainer.start).not.toHaveBeenCalled();
    expect(oldContainer.remove).not.toHaveBeenCalled();
    expect(newContainer.start).not.toHaveBeenCalled();
    expect(newContainer.remove).not.toHaveBeenCalled();
    expect(mockFinalizeSelfUpdateOperation).not.toHaveBeenCalled();
    expect(helper.remove).toHaveBeenCalledWith({ force: true });
  });

  test('carries on normally when the dead run never got to stop the old container', async () => {
    // The recovery inspection sees it running under the -old- name, then the stop lands.
    const oldContainer = createOldContainer({
      inspect: inspectSequence([
        { State: { Running: true }, Name: '/drydock-old-1' },
        { State: { Running: false }, Name: '/drydock-old-1' },
      ]),
    });
    const newContainer = createNewContainer({ inspect: inspectSequence([HEALTHY]) });
    mockDocker(oldContainer, newContainer, createHelperContainer(1));

    await runSelfUpdateController();

    expect(oldContainer.stop).toHaveBeenCalledTimes(1);
    expect(newContainer.start).toHaveBeenCalledTimes(1);
    expect(oldContainer.remove).toHaveBeenCalledTimes(1);
  });

  test('a first run (no restarts) does not run the recovery inspection', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({ inspect: inspectSequence([HEALTHY]) });
    const helper = createHelperContainer(0);
    mockDocker(oldContainer, newContainer, helper);

    await runSelfUpdateController();

    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('RESUME_AFTER_RESTART'));
    expect(oldContainer.stop).toHaveBeenCalledTimes(1);
    expect(helper.remove).toHaveBeenCalledWith({ force: true });
  });

  test('treats a helper inspect that reports no RestartCount as a first run', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({ inspect: inspectSequence([HEALTHY]) });
    mockDocker(
      oldContainer,
      newContainer,
      createHelperContainer(0, { inspect: vi.fn().mockResolvedValue({}) }),
    );

    await runSelfUpdateController();

    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('RESUME_AFTER_RESTART'));
  });

  test('falls back to a first run, logged, when the helper cannot inspect itself', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({ inspect: inspectSequence([HEALTHY]) });
    mockDocker(
      oldContainer,
      newContainer,
      createHelperContainer(0, {
        inspect: vi.fn().mockRejectedValue(new Error('daemon unavailable')),
      }),
    );

    await runSelfUpdateController();

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('RESUME_HELPER_INSPECT_FAILED - daemon unavailable'),
    );
    expect(oldContainer.stop).toHaveBeenCalledTimes(1);
  });

  test('never inspects itself when it carries no helper name (observer and legacy helpers)', async () => {
    delete process.env.DD_SELF_UPDATE_HELPER_NAME;
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({ inspect: inspectSequence([HEALTHY]) });
    const getContainer = mockDocker(oldContainer, newContainer);

    await runSelfUpdateController();

    expect(getContainer).not.toHaveBeenCalledWith('helper-container-name');
  });

  test('rolls back, and keeps the helper for another restart, when the old container cannot be inspected', async () => {
    const oldContainer = createOldContainer({
      inspect: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('daemon busy'), { statusCode: 500 })),
      rename: vi.fn().mockRejectedValue(new Error('rename failed')),
      start: vi.fn().mockRejectedValue(new Error('restart failed')),
    });
    const newContainer = createNewContainer();
    const helper = createHelperContainer(1);
    mockDocker(oldContainer, newContainer, helper);

    await expect(runSelfUpdateController()).rejects.toThrow('daemon busy');

    // The rollback could not restore the old container, so this is not a settled outcome:
    // the helper stays and exits non-zero, and Docker restarts it until the retry bound.
    expect(helper.remove).not.toHaveBeenCalled();
  });

  test('rolls back when the new container cannot be inspected for a reason other than 404', async () => {
    const oldContainer = createStoppedRenamedOld();
    const newContainer = createNewContainer({
      inspect: vi.fn().mockRejectedValue(new Error('inspect exploded')),
    });
    const helper = createHelperContainer(1);
    mockDocker(oldContainer, newContainer, helper);

    await expect(runSelfUpdateController()).rejects.toThrow('inspect exploded');

    expect(oldContainer.rename).toHaveBeenCalledWith({ name: 'drydock' });
    expect(oldContainer.start).toHaveBeenCalledTimes(1);
  });

  test('keeps the helper (no self-removal) while the old container is not restored', async () => {
    const oldContainer = createStoppedRenamedOld({
      rename: vi.fn().mockRejectedValue(new Error('rename failed')),
      start: vi.fn().mockRejectedValue(new Error('restart failed')),
    });
    const newContainer = createNewContainer({
      inspect: vi.fn().mockResolvedValue({ State: { Running: false } }),
    });
    const helper = createHelperContainer(1);
    mockDocker(oldContainer, newContainer, helper);

    await expect(runSelfUpdateController()).rejects.toThrow(INTERRUPTED);

    expect(oldContainer.exec).not.toHaveBeenCalled();
    expect(helper.remove).not.toHaveBeenCalled();
  });

  test('a failed self-removal is logged and never fails the settled run', async () => {
    const oldContainer = createOldContainer();
    const newContainer = createNewContainer({ inspect: inspectSequence([HEALTHY]) });
    const helper = createHelperContainer(0, {
      remove: vi.fn().mockRejectedValue(new Error('removal in progress')),
    });
    mockDocker(oldContainer, newContainer, helper);

    await runSelfUpdateController();

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('REMOVE_HELPER_FAILED - removal in progress'),
    );
  });
});

describe('self-update helper hard deadline when Docker supervises the helper', () => {
  afterEach(() => {
    clearControllerEnv();
    delete process.env.DD_SELF_UPDATE_HELPER_NAME;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('a target-callback helper stalled in Docker is terminated so Docker restarts it', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    setControllerEnv({
      DD_SELF_UPDATE_HELPER_NAME: 'helper-container-name',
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
  });
});

describe('self-update transition spawns a restart-supervised helper', () => {
  const log = () => ({ info: vi.fn(), warn: vi.fn() });
  const container = { name: 'drydock', image: { tag: { value: '1.0.0' } } } as any;

  function createContext(helperContainer: Record<string, unknown>) {
    const newContainer = {
      inspect: vi.fn().mockResolvedValue({ Id: 'new-container-id' }),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    return {
      dockerApi: { createContainer: vi.fn().mockResolvedValue(helperContainer) },
      auth: undefined,
      newImage: 'ghcr.io/acme/drydock:2.0.0',
      currentContainer: { rename: vi.fn().mockResolvedValue(undefined) },
      currentContainerSpec: {
        Name: '/drydock',
        Id: 'old-container-id',
        HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] },
      },
      newContainer,
    } as any;
  }

  function createDependencies(context: any) {
    return {
      getConfiguration: () => ({ dryrun: false }),
      findDockerSocketBind,
      insertContainerImageBackup: vi.fn(),
      pullImage: vi.fn().mockResolvedValue(undefined),
      getCloneRuntimeConfigOptions: vi.fn().mockResolvedValue({}),
      cloneContainer: vi.fn(() => ({ cloned: true })),
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      createOperationId: vi.fn(() => 'op-matrix'),
      resolveFinalizeUrl: vi.fn(() => 'http://127.0.0.1:3000/api/v1/internal/self-update/finalize'),
      resolveFinalizeSecret: vi.fn(() => 'finalize-secret-for-tests'),
      helperExitCheckDelayMs: 0,
    } as any;
  }

  test('creates the helper with a bounded on-failure restart policy and no AutoRemove', async () => {
    const context = createContext({ start: vi.fn().mockResolvedValue(undefined) });

    await executeSelfUpdateTransition(createDependencies(context), context, container, log());

    const [created] = context.dockerApi.createContainer.mock.calls[0];
    // Docker rejects AutoRemove together with a restart policy, so only the policy is set.
    expect(created.HostConfig.AutoRemove).toBeUndefined();
    expect(created.HostConfig.RestartPolicy).toEqual({
      Name: 'on-failure',
      MaximumRetryCount: SELF_UPDATE_HELPER_MAX_RESTARTS,
    });
    expect(SELF_UPDATE_HELPER_MAX_RESTARTS).toBeGreaterThan(0);
    expect(SELF_UPDATE_HELPER_MAX_RESTARTS).toBeLessThanOrEqual(5);
    // The helper gets its own name so it can inspect and remove itself.
    expect(created.Env).toContain(`DD_SELF_UPDATE_HELPER_NAME=${created.name}`);
  });

  test('removes the dead helper when it exits early so Docker stops restarting it', async () => {
    const helper = {
      start: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn().mockResolvedValue({ State: { Running: false, ExitCode: 1 } }),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const context = createContext(helper);

    await expect(
      executeSelfUpdateTransition(createDependencies(context), context, container, log()),
    ).rejects.toThrow('Self-update helper container exited with code 1');

    expect(helper.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'drydock' });
  });

  test('still rolls back when removing the dead helper fails', async () => {
    const helper = {
      start: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn().mockResolvedValue({ State: { Running: false, ExitCode: 1 } }),
      remove: vi.fn().mockRejectedValue(new Error('removal in progress')),
    };
    const context = createContext(helper);

    await expect(
      executeSelfUpdateTransition(createDependencies(context), context, container, log()),
    ).rejects.toThrow('Self-update helper container exited with code 1');

    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'drydock' });
  });
});

describe('self-update transition never touches the old container beyond a reversible rename', () => {
  function createTransitionContext(overrides: Record<string, unknown> = {}) {
    const currentContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
    };
    const newContainer = {
      inspect: vi.fn().mockResolvedValue({ Id: 'new-container-id' }),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const helperContainer = {
      start: vi.fn().mockResolvedValue(undefined),
    };
    return {
      dockerApi: { createContainer: vi.fn().mockResolvedValue(helperContainer) },
      auth: undefined,
      newImage: 'ghcr.io/acme/drydock:2.0.0',
      currentContainer,
      currentContainerSpec: {
        Name: '/drydock',
        Id: 'old-container-id',
        HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] },
      },
      newContainer,
      helperContainer,
      ...overrides,
    } as any;
  }

  function createTransitionDependencies(context: any, overrides: Record<string, unknown> = {}) {
    return {
      getConfiguration: () => ({ dryrun: false }),
      findDockerSocketBind,
      insertContainerImageBackup: vi.fn(),
      pullImage: vi.fn().mockResolvedValue(undefined),
      getCloneRuntimeConfigOptions: vi.fn().mockResolvedValue({}),
      cloneContainer: vi.fn(() => ({ cloned: true })),
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      createOperationId: vi.fn(() => 'op-matrix'),
      resolveFinalizeUrl: vi.fn(() => 'http://127.0.0.1:3000/api/v1/internal/self-update/finalize'),
      resolveFinalizeSecret: vi.fn(() => 'finalize-secret-for-tests'),
      helperExitCheckDelayMs: 0,
      ...overrides,
    } as any;
  }

  const log = () => ({ info: vi.fn(), warn: vi.fn() });
  const container = { name: 'drydock', image: { tag: { value: '1.0.0' } } } as any;

  function expectOldContainerOnlyRenamed(context: any) {
    expect(context.currentContainer.stop).not.toHaveBeenCalled();
    expect(context.currentContainer.start).not.toHaveBeenCalled();
    expect(context.currentContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.kill).not.toHaveBeenCalled();
    for (const [arg] of context.currentContainer.rename.mock.calls) {
      expect(arg.name).toMatch(/^drydock(-old-\d+)?$/);
    }
  }

  const interruptedStates: Array<{
    name: string;
    setup: (context: any) => Record<string, unknown>;
    contextOverrides?: (context: any) => Record<string, unknown>;
    renamedAway: boolean;
  }> = [
    {
      name: 'pulling the new image fails',
      setup: () => ({ pullImage: vi.fn().mockRejectedValue(new Error('pull failed')) }),
      renamedAway: false,
    },
    {
      name: 'resolving the clone runtime config fails',
      setup: () => ({
        getCloneRuntimeConfigOptions: vi.fn().mockRejectedValue(new Error('runtime config failed')),
      }),
      renamedAway: false,
    },
    {
      name: 'creating the new container fails',
      setup: () => ({ createContainer: vi.fn().mockRejectedValue(new Error('create failed')) }),
      renamedAway: true,
    },
    {
      name: 'inspecting the new container fails',
      setup: (context) => {
        context.newContainer.inspect.mockRejectedValue(new Error('inspect failed'));
        return {};
      },
      renamedAway: true,
    },
    {
      name: 'creating the helper fails',
      setup: () => ({}),
      contextOverrides: () => ({
        dockerApi: { createContainer: vi.fn().mockRejectedValue(new Error('helper failed')) },
      }),
      renamedAway: true,
    },
    {
      name: 'starting the helper fails',
      setup: () => ({}),
      contextOverrides: () => ({
        dockerApi: {
          createContainer: vi.fn().mockResolvedValue({
            start: vi.fn().mockRejectedValue(new Error('helper start failed')),
          }),
        },
      }),
      renamedAway: true,
    },
    {
      name: 'the helper exits before it can stop the old container',
      setup: () => ({}),
      contextOverrides: () => ({
        dockerApi: {
          createContainer: vi.fn().mockResolvedValue({
            start: vi.fn().mockResolvedValue(undefined),
            inspect: vi.fn().mockResolvedValue({ State: { Running: false, ExitCode: 1 } }),
          }),
        },
      }),
      renamedAway: true,
    },
  ];

  test.each(interruptedStates)(
    'restores the original name and never stops or removes the old container when $name',
    async ({ setup, contextOverrides, renamedAway }) => {
      const context = createTransitionContext();
      Object.assign(context, contextOverrides?.(context) ?? {});
      const dependencies = createTransitionDependencies(context, setup(context));

      await expect(
        executeSelfUpdateTransition(dependencies, context, container, log()),
      ).rejects.toThrow();

      expectOldContainerOnlyRenamed(context);
      if (renamedAway) {
        expect(context.currentContainer.rename).toHaveBeenCalledTimes(2);
        expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'drydock' });
      } else {
        expect(context.currentContainer.rename).not.toHaveBeenCalled();
      }
    },
  );

  test('leaves the old container renamed but intact for the helper once the helper is running', async () => {
    const context = createTransitionContext();
    const dependencies = createTransitionDependencies(context);

    await expect(
      executeSelfUpdateTransition(dependencies, context, container, log()),
    ).resolves.toBe(true);

    expectOldContainerOnlyRenamed(context);
    expect(context.currentContainer.rename).toHaveBeenCalledTimes(1);
    expect(context.currentContainer.rename.mock.calls[0][0].name).toMatch(/^drydock-old-\d+$/);
    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.helperContainer.start).toHaveBeenCalledTimes(1);
  });
});
