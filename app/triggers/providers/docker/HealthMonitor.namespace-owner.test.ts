import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { startHealthMonitor } from './HealthMonitor.js';

const { mockInsertAudit, mockGetBackups, mockRollbackFailed, mockRolledBack } = vi.hoisted(() => ({
  mockInsertAudit: vi.fn(),
  mockGetBackups: vi.fn(),
  mockRollbackFailed: vi.fn(),
  mockRolledBack: vi.fn(),
}));

vi.mock('../../../registry/index.js', () => ({ getState: vi.fn(() => ({ registry: {} })) }));
vi.mock('../../../store/audit.js', () => ({ insertAudit: mockInsertAudit }));
vi.mock('../../../store/backup.js', () => ({ getBackupsForContainer: mockGetBackups }));
vi.mock('../../../prometheus/audit.js', () => ({ getAuditCounter: () => ({ inc: vi.fn() }) }));
vi.mock('./rollback-events.js', () => ({
  announceRollbackOutcome: (outcome: string, details: unknown) =>
    outcome === 'failed' ? mockRollbackFailed(details) : mockRolledBack(details),
}));
vi.mock('./rollback-operation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./rollback-operation.js')>()),
  startRollbackOperation: vi.fn(() => 'op-1'),
  finishRollbackOperation: vi.fn(),
  recordDependentFailures: vi.fn(),
}));
vi.mock('./rollback-state.js', () => ({
  getRollbackCandidateTarget: vi.fn(() => ({})),
  recordUpdateRollback: vi.fn(),
}));

const OWNER_ID = 'a'.repeat(64);
const EARLIER = '2026-01-01T00:00:00Z';
const STARTED = '2026-01-02T00:00:00Z';
const LATER = '2026-01-03T00:00:00Z';

type Mode = 'health' | 'liveness';

const createLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });

/** A monitored `web` that joins the PID namespace of `db`, and the state of both. */
function createStack(mode: Mode) {
  const web = {
    Running: mode === 'health',
    ExitCode: 137,
    StartedAt: STARTED,
    Health: mode === 'health' ? { Status: 'unhealthy' } : undefined,
  };
  const stack = {
    web,
    restartCount: 0,
    owner: { Running: false, StartedAt: EARLIER } as
      | { Running: boolean; StartedAt: string }
      | Error,
    ownerGone: false,
    spec: () => ({
      Id: 'web-1',
      Name: '/web',
      State: { ...web },
      RestartCount: stack.restartCount,
      HostConfig: { PidMode: `container:${OWNER_ID}` },
    }),
  };
  const dockerApi = {
    getContainer: vi.fn((id: string) => ({
      inspect: async () => {
        if (id !== OWNER_ID) {
          return stack.spec();
        }
        if (stack.ownerGone) {
          throw Object.assign(new Error('no such container'), { statusCode: 404 });
        }
        if (stack.owner instanceof Error) {
          throw stack.owner;
        }
        return { Id: OWNER_ID, Name: '/db', State: stack.owner };
      },
    })),
  };
  return { stack, dockerApi };
}

function createTriggerInstance(spec: () => unknown) {
  return {
    pullRollbackImage: vi.fn(async () => undefined),
    getCurrentContainer: vi.fn(async () => ({
      inspect: async () => ({ State: { Running: true } }),
    })),
    inspectContainer: vi.fn(async (): Promise<unknown> => spec()),
    stopAndRemoveContainer: vi.fn(async () => undefined),
    recreateContainer: vi.fn(async () => undefined),
  };
}

function start(mode: Mode = 'health') {
  const { stack, dockerApi } = createStack(mode);
  const triggerInstance = createTriggerInstance(stack.spec);
  const log = createLog();
  const controller = startHealthMonitor({
    dockerApi,
    container: {
      name: 'web',
      watcher: 'local',
      labels: {},
      image: { registry: { name: 'hub' }, tag: { value: '1.0.0' } },
    },
    containerId: 'web-1',
    containerName: 'web',
    backupImageTag: '2.0.0',
    backupScope: { containerName: 'web' } as never,
    window: 10_000,
    interval: 1_000,
    mode,
    // A rollback here leaves the restored container stopped, so none is watched.
    wasRunning: false,
    triggerInstance,
    log,
  });
  return { stack, dockerApi, triggerInstance, log, controller };
}

const poll = (times = 1) => vi.advanceTimersByTimeAsync(times * 1_000);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mockGetBackups.mockReturnValue([
    { imageName: 'library/nginx', imageTag: '1.0.0', imageDigest: 'sha256:kept' },
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(['health', 'liveness'] as const)('a failure in %s mode', (mode) => {
  test.each([
    ['is stopped', "isn't running"],
    ['is gone', 'no longer exists'],
    ['was restarted', 'was restarted after it'],
  ])('is not blamed on the version while its owner %s', async (state, reason) => {
    const { stack, triggerInstance, log } = start(mode);
    if (state === 'is gone') stack.ownerGone = true;
    if (state === 'was restarted') stack.owner = { Running: true, StartedAt: LATER };

    await poll(10);

    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(triggerInstance.pullRollbackImage).not.toHaveBeenCalled();
    const skipped = log.info.mock.calls.filter(([message]) =>
      String(message).includes('not rolling back'),
    );
    expect(skipped).toHaveLength(1);
    expect(skipped[0][0]).toContain(reason);
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining('window expired for container web — container was left alone'),
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('rolls back when the owner was up all along', async () => {
    const { stack, triggerInstance } = start(mode);
    stack.owner = { Running: true, StartedAt: EARLIER };

    await poll();

    expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
  });

  test('tries again when the owner can not be read', async () => {
    const { stack, triggerInstance, log } = start(mode);
    stack.owner = new Error('daemon unavailable');

    await poll();

    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Error inspecting container web during health monitoring: daemon unavailable',
    );

    stack.owner = { Running: true, StartedAt: EARLIER };
    await poll();

    expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
  });
});

describe('a restart that came with the owner', () => {
  test('is not counted once the container is back up', async () => {
    const { stack, triggerInstance, log } = start('liveness');
    stack.restartCount = 1;

    await poll();
    stack.owner = { Running: true, StartedAt: EARLIER };
    stack.web.Running = true;
    await poll(9);

    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      'Liveness watch window expired for container web — container stayed up',
    );
  });

  test('does not hide a restart the failure inspect carried no count for', async () => {
    const { stack, triggerInstance } = start('liveness');
    stack.restartCount = undefined as never;

    await poll();
    stack.owner = { Running: true, StartedAt: EARLIER };
    stack.web.Running = true;
    stack.restartCount = 1;
    await poll();

    expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
  });
});

describe('the check before the rollback starts', () => {
  /** The owner is fine while the monitor polls and changes before the lock is held. */
  async function rollBackWithOwner(change: (stack: ReturnType<typeof start>['stack']) => void) {
    const started = start();
    started.stack.owner = { Running: true, StartedAt: EARLIER };
    started.triggerInstance.pullRollbackImage.mockImplementation(async () => {
      change(started.stack);
    });
    await poll();
    return started;
  }

  test.each([
    [
      "isn't running",
      (stack) => {
        stack.owner = { Running: false, StartedAt: EARLIER };
      },
    ],
    [
      'no longer exists',
      (stack) => {
        stack.ownerGone = true;
      },
    ],
  ])('refuses without touching the container when the owner %s', async (reason, change) => {
    const { triggerInstance, log } = await rollBackWithOwner(change);
    const owner = reason === "isn't running" ? 'db' : OWNER_ID.slice(0, 12);
    const expected = `${owner}, which it joins, ${reason}, so the old version could not be started`;

    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(`Cannot auto-rollback container web: ${expected}`);
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', details: `Auto-rollback failed: ${expected}` }),
    );
    expect(mockRollbackFailed).toHaveBeenCalledWith(expect.objectContaining({ reason: expected }));
  });

  test('keeps watching when the owner was restarted', async () => {
    const { triggerInstance, log, controller } = await rollBackWithOwner((stack) => {
      stack.owner = { Running: true, StartedAt: LATER };
    });

    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      'Auto-rollback of container web skipped: db, which it joins, was restarted after it',
    );
    expect(controller.signal.aborted).toBe(false);
    expect(mockRollbackFailed).not.toHaveBeenCalled();
    expect(mockInsertAudit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(2);
  });

  const stopOwner = (stack: ReturnType<typeof start>['stack']) => {
    stack.owner = { Running: false, StartedAt: EARLIER };
  };

  test('polls for the rest of the window, and rolls back once the owner is up', async () => {
    const { stack, triggerInstance, log } = await rollBackWithOwner(stopOwner);
    expect(vi.getTimerCount()).toBe(2);

    await poll(3);
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('not rolling back'));
    stack.owner = { Running: true, StartedAt: EARLIER };
    triggerInstance.pullRollbackImage.mockImplementation(async () => {});
    await poll();

    expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('ends with the window it started with', async () => {
    const { triggerInstance, log } = await rollBackWithOwner(stopOwner);

    await poll(8);
    expect(vi.getTimerCount()).toBe(2);
    await poll();

    expect(vi.getTimerCount()).toBe(0);
    expect(triggerInstance.pullRollbackImage).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining('window expired for container web — container was left alone'),
    );
  });

  test('says at once that the window is over when the rollback outlasted it', async () => {
    const { triggerInstance, log } = await rollBackWithOwner((stack) => {
      stopOwner(stack);
      vi.setSystemTime(Date.now() + 20_000);
    });

    expect(vi.getTimerCount()).toBe(0);
    await poll(3);
    expect(triggerInstance.pullRollbackImage).toHaveBeenCalledTimes(1);
    expect(
      log.info.mock.calls.filter(([message]) =>
        String(message).includes('window expired for container web — container was left alone'),
      ),
    ).toHaveLength(1);
  });

  test('leaves no timer behind when it is cancelled during the deferred rollback', async () => {
    const started = start();
    started.stack.owner = { Running: true, StartedAt: EARLIER };
    started.triggerInstance.pullRollbackImage.mockImplementation(async () => {
      stopOwner(started.stack);
    });
    Object.assign(started.dockerApi, {
      // The Drydock check and the sharer record list, both after the pull.
      listContainers: async () => {
        started.controller.abort();
        return [];
      },
    });

    await poll();

    expect(started.triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('refuses when the owner stops while the sharers are recorded', async () => {
    const { stack, dockerApi, triggerInstance, log } = start();
    stack.owner = { Running: true, StartedAt: EARLIER };
    let listings = 0;
    Object.assign(dockerApi, {
      // The Drydock check lists first, then the sharer record.
      listContainers: async () => {
        listings += 1;
        if (listings === 2) {
          stack.owner = { Running: false, StartedAt: EARLIER };
        }
        return [];
      },
    });

    await poll();

    expect(listings).toBe(2);
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      "Cannot auto-rollback container web: db, which it joins, isn't running, so the old version could not be started",
    );
  });

  test('refuses a rollback that would kill a Drydock sharing the PID namespace', async () => {
    const { stack, dockerApi, triggerInstance } = start();
    stack.owner = { Running: true, StartedAt: EARLIER };
    const drydock = {
      Id: 'd'.repeat(64),
      Name: '/drydock',
      State: { Running: true },
      HostConfig: { PidMode: 'container:web' },
      Config: { Image: 'codeswhat/drydock:1.0.0' },
    };
    const getContainer = dockerApi.getContainer.getMockImplementation()!;
    dockerApi.getContainer.mockImplementation((id: string) =>
      id === drydock.Id ? ({ inspect: async () => drydock } as never) : getContainer(id),
    );
    Object.assign(dockerApi, {
      listContainers: async () => [{ Id: 'web-1' }, { Id: drydock.Id }],
    });

    await poll();

    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(mockRollbackFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: expect.stringContaining('because drydock shares its PID namespace'),
      }),
    );
  });
});
