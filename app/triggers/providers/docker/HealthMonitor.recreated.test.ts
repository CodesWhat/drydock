import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { startHealthMonitor } from './HealthMonitor.js';
import { markContainerRecreating, notifyContainerRecreated } from './rollback-monitor-registry.js';
import { finishRollbackOperation, startRollbackOperation } from './rollback-operation.js';

const { mockInsertAudit, mockGetBackups, mockRollbackFailed, mockRolledBack, afterOwnerLookup } =
  vi.hoisted(() => ({
    afterOwnerLookup: { run: undefined as (() => void) | undefined },
    mockInsertAudit: vi.fn(),
    mockGetBackups: vi.fn(),
    mockRollbackFailed: vi.fn(),
    mockRolledBack: vi.fn(),
  }));

vi.mock('./SharedNamespaceDependents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SharedNamespaceDependents.js')>();
  return {
    ...actual,
    findNamespaceOwnerOutage: (...args: Parameters<typeof actual.findNamespaceOwnerOutage>) => {
      const found = actual.findNamespaceOwnerOutage(...args);
      const run = afterOwnerLookup.run;
      afterOwnerLookup.run = undefined;
      // Runs after the monitor has resumed from the lookup, before its caller has.
      if (run) void found.then(() => queueMicrotask(run));
      return found;
    },
  };
});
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

type Mode = 'health' | 'liveness';

interface FakeState {
  Running: boolean;
  Health?: { Status: string };
}

const createLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });

const FOLLOWING =
  'Container web was recreated, still watching the new container for the rest of the window';

const stops: AbortController[] = [];

/** A monitored `web`, and the containers that have carried that name. */
function start(mode: Mode = 'health') {
  const state = (): FakeState => ({
    Running: true,
    Health: mode === 'health' ? { Status: 'healthy' } : undefined,
  });
  const containers = new Map([['web-1', { State: state(), RestartCount: 0 }]]);
  let current = 'web-1';
  const spec = (id: string) => {
    const container = containers.get(id);
    if (!container) {
      throw new Error(`no such container ${id}`);
    }
    return { Id: id, Name: '/web', ...structuredClone(container), HostConfig: {} };
  };
  const dockerApi = {
    getContainer: vi.fn((id: string) => ({ inspect: vi.fn(async () => spec(id)) })),
  };
  const triggerInstance = {
    pullRollbackImage: vi.fn(async (..._args: unknown[]) => undefined),
    getCurrentContainer: vi.fn(async () => ({ inspect: async () => spec(current) })),
    inspectContainer: vi.fn(async (): Promise<unknown> => spec(current)),
    stopAndRemoveContainer: vi.fn(async (..._args: unknown[]) => undefined),
    recreateContainer: vi.fn(async () => undefined),
  };
  const log = createLog();
  const controller = startHealthMonitor({
    dockerApi,
    container: {
      name: 'web',
      watcher: 'local',
      labels: { 'com.example': 'kept' },
      image: { registry: { name: 'hub' }, tag: { value: '1.0.0' } },
    },
    containerId: 'web-1',
    containerName: 'web',
    backupImageTag: '2.0.0',
    backupScope: { containerName: 'web' } as never,
    window: 10_000,
    interval: 1_000,
    mode,
    baselineRestartCount: mode === 'liveness' ? 3 : 0,
    // A rollback here leaves the restored container stopped, so none is watched.
    wasRunning: false,
    triggerInstance,
    log,
  });
  stops.push(controller);
  containers.get('web-1')!.RestartCount = mode === 'liveness' ? 3 : 0;

  /** Swap the current container for a new one, as a recreate does. */
  const recreate = (newId: string, notify = true) => {
    const previous = current;
    containers.delete(previous);
    containers.set(newId, { State: state(), RestartCount: 0 });
    current = newId;
    if (notify) {
      notifyContainerRecreated(previous, newId);
    }
  };
  const goBad = () => {
    const container = containers.get(current)!;
    if (mode === 'health') {
      container.State.Health = { Status: 'unhealthy' };
    } else {
      container.RestartCount += 1;
    }
  };
  return { containers, dockerApi, triggerInstance, log, controller, recreate, goBad, spec };
}

const poll = (times = 1) => vi.advanceTimersByTimeAsync(times * 1_000);

const inspected = (dockerApi: { getContainer: { mock: { calls: string[][] } } }) =>
  dockerApi.getContainer.mock.calls.map(([id]) => id);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mockGetBackups.mockReturnValue([
    { imageName: 'library/nginx', imageTag: '1.0.0', imageDigest: 'sha256:kept' },
  ]);
});

afterEach(() => {
  for (const controller of stops.splice(0)) controller.abort();
  vi.useRealTimers();
});

describe.each(['health', 'liveness'] as const)('a recreated container in %s mode', (mode) => {
  test('is watched for the rest of the original window, through a chain', async () => {
    const { dockerApi, log, recreate } = start(mode);

    await poll(3);
    recreate('web-2');
    await poll(3);
    recreate('web-3');
    await poll(4);

    expect(inspected(dockerApi).slice(3, 7)).toEqual(['web-2', 'web-2', 'web-2', 'web-3']);
    expect(log.info.mock.calls.filter(([message]) => message === FOLLOWING)).toHaveLength(2);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('window expired'));
    const polls = dockerApi.getContainer.mock.calls.length;
    await poll(5);
    expect(dockerApi.getContainer.mock.calls).toHaveLength(polls);
  });

  test('is rolled back under its new id when it goes bad', async () => {
    const { triggerInstance, recreate, goBad } = start(mode);

    recreate('web-2');
    goBad();
    await poll();

    expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
    expect(triggerInstance.stopAndRemoveContainer.mock.calls[0][2]).toMatchObject({
      id: 'web-2',
      name: 'web',
      labels: { 'com.example': 'kept' },
    });
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auto-rollback', status: 'success' }),
    );
    expect(mockRolledBack).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['aborted', 0],
    ['expired', 10],
  ])('does not revive an %s monitor', async (end, polls) => {
    const { dockerApi, log, controller, recreate } = start(mode);
    await poll(polls);
    if (end === 'aborted') controller.abort();
    const before = dockerApi.getContainer.mock.calls.length;

    recreate('web-2');
    await poll(3);

    expect(dockerApi.getContainer.mock.calls).toHaveLength(before);
    expect(log.info).not.toHaveBeenCalledWith(FOLLOWING);
  });

  test('is not followed for another container', async () => {
    const { dockerApi, log } = start(mode);

    notifyContainerRecreated('other-1', 'other-2');
    await poll();

    expect(inspected(dockerApi)).toEqual(['web-1']);
    expect(log.info).not.toHaveBeenCalledWith(FOLLOWING);
  });

  test('forgets what was read from the old one', async () => {
    const { containers, log, recreate } = start(mode);
    containers.delete('web-1');
    await poll(9);

    recreate('web-2');
    await poll(1);

    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining(mode === 'health' ? 'container is healthy' : 'container stayed up'),
    );
  });

  test.each(['answer', 'error'])('ignores a late %s from a poll of the old one', async (result) => {
    const { dockerApi, triggerInstance, log, recreate, spec } = start(mode);
    const bad = {
      ...spec('web-1'),
      State: { Running: false, Health: mode === 'health' ? { Status: 'unhealthy' } : undefined },
    };
    let settle = () => {};
    dockerApi.getContainer.mockImplementationOnce(() => ({
      inspect: vi.fn(
        () =>
          new Promise<typeof bad>((resolve, reject) => {
            settle = () => (result === 'answer' ? resolve(bad) : reject(new Error('404')));
          }),
      ),
    }));
    await poll();

    recreate('web-2');
    settle();
    await poll(9);

    expect(triggerInstance.pullRollbackImage).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(inspected(dockerApi)).toContain('web-2');
  });
});

test('a late owner lookup for the old one changes nothing', async () => {
  const { dockerApi, triggerInstance, log, recreate, spec } = start('liveness');
  const bad = {
    ...spec('web-1'),
    State: { Running: false },
    RestartCount: 7,
    HostConfig: { PidMode: 'container:db' },
  };
  let settle = () => {};
  dockerApi.getContainer
    .mockImplementationOnce(() => ({ inspect: vi.fn(async () => bad) }))
    .mockImplementationOnce(() => ({
      inspect: vi.fn(
        () =>
          new Promise<never>((_resolve, reject) => {
            settle = () => reject(Object.assign(new Error('gone'), { statusCode: 404 }));
          }),
      ),
    }));
  await poll();

  recreate('web-2');
  settle();
  await vi.advanceTimersByTimeAsync(0);
  await poll(9);

  expect(triggerInstance.pullRollbackImage).not.toHaveBeenCalled();
  expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining('not rolling back'));
  expect(log.info).toHaveBeenCalledWith(expect.stringContaining('container stayed up'));
});

describe('a rollback decided on the container that was then recreated', () => {
  type Stage = 'before it starts' | 'during the image pull' | 'during its last reads';

  test.each(['before it starts', 'during the image pull', 'during its last reads'] as Stage[])(
    'stands down when recreated %s and keeps watching',
    async (stage) => {
      const { dockerApi, triggerInstance, log, recreate, goBad, spec } = start();
      if (stage === 'before it starts') {
        // Recreated between the failure inspect and the rollback taking the lock.
        (triggerInstance as { getUpdateLockKeys?: () => string[] }).getUpdateLockKeys = () => {
          recreate('web-2');
          return ['recreated-before-start'];
        };
      } else if (stage === 'during the image pull') {
        triggerInstance.pullRollbackImage.mockImplementationOnce(async () => recreate('web-2'));
      } else {
        triggerInstance.inspectContainer.mockImplementationOnce(async () => {
          const found = spec('web-1');
          recreate('web-2');
          return found;
        });
      }
      goBad();
      await poll();

      expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
      expect(mockInsertAudit).not.toHaveBeenCalled();
      expect(mockRollbackFailed).not.toHaveBeenCalled();
      expect(log.info).toHaveBeenCalledWith(
        'Auto-rollback of container web skipped: the failure was in the container it replaced; watching the recreated container',
      );

      await poll();
      expect(inspected(dockerApi).at(-1)).toBe('web-2');

      goBad();
      await poll();
      expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
      expect(triggerInstance.stopAndRemoveContainer.mock.calls[0][2]).toMatchObject({
        id: 'web-2',
      });
    },
  );

  test('stands down when the lookup already returns the replacement it follows', async () => {
    const { triggerInstance, log, controller, recreate, goBad, spec } = start();
    triggerInstance.inspectContainer.mockImplementationOnce(async () => {
      recreate('web-2');
      return spec('web-2');
    });
    goBad();
    await poll();

    expect(controller.signal.aborted).toBe(false);
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      'Auto-rollback of container web skipped: the failure was in the container it replaced; watching the recreated container',
    );
  });

  test('ends the monitor when something else recreated it', async () => {
    const { triggerInstance, log, controller, recreate, goBad } = start();
    triggerInstance.pullRollbackImage.mockImplementationOnce(async () => recreate('web-2', false));
    goBad();
    await poll();

    expect(controller.signal.aborted).toBe(true);
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      'Auto-rollback of container web skipped: it has been recreated since it was monitored',
    );
  });
});

test('a monitor that finished its rollback follows nothing more', async () => {
  const { log, recreate, goBad } = start();
  goBad();
  await poll();

  recreate('web-2');

  expect(log.info).not.toHaveBeenCalledWith(FOLLOWING);
});

test('a monitor stopped for want of a healthcheck follows nothing more', async () => {
  const { containers, log, recreate } = start();
  containers.get('web-1')!.State.Health = undefined;
  await poll();

  recreate('web-2');

  expect(log.info).not.toHaveBeenCalledWith(FOLLOWING);
});

const PUT_OFF = 'Auto-rollback of container web put off: it is being recreated, still watching';

describe.each(['health', 'liveness'] as const)('during a recreate in %s mode', (mode) => {
  /** What Drydock's stop of the old container looks like to the monitor. */
  const stopOld = (containers: Map<string, { State: FakeState }>) => {
    containers.get('web-1')!.State =
      mode === 'health' ? { Running: false, Health: { Status: 'unhealthy' } } : { Running: false };
  };

  test('a failure read for the old one starts no rollback', async () => {
    const { containers, dockerApi, triggerInstance, log, recreate } = start(mode);
    const done = markContainerRecreating('web-1');
    stopOld(containers);
    await poll(3);
    recreate('web-2');
    done();
    await poll();

    expect(triggerInstance.pullRollbackImage).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(inspected(dockerApi).at(-1)).toBe('web-2');
  });

  test('a read begun during a recreate that then failed is dropped', async () => {
    const { containers, dockerApi, triggerInstance, spec } = start(mode);
    const done = markContainerRecreating('web-1');
    stopOld(containers);
    const stale = spec('web-1');
    let settle = () => {};
    dockerApi.getContainer.mockImplementationOnce(() => ({
      inspect: vi.fn(
        () =>
          new Promise<typeof stale>((resolve) => {
            settle = () => resolve(stale);
          }),
      ),
    }));
    await poll();
    done();
    settle();
    await vi.advanceTimersByTimeAsync(0);

    expect(triggerInstance.pullRollbackImage).not.toHaveBeenCalled();
  });

  test('a recreate that begins during the owner lookup starts no rollback', async () => {
    const { containers, dockerApi, triggerInstance, goBad, spec } = start(mode);
    goBad();
    const bad = { ...spec('web-1'), HostConfig: { PidMode: 'container:db' } };
    let done = () => {};
    dockerApi.getContainer
      .mockImplementationOnce(() => ({ inspect: vi.fn(async () => bad) }))
      .mockImplementationOnce(() => ({
        inspect: vi.fn(async () => {
          done = markContainerRecreating('web-1');
          return { Id: 'db', Name: '/db', State: { Running: true } } as never;
        }),
      }));
    await poll();
    done();

    expect(containers.has('web-1')).toBe(true);
    expect(triggerInstance.pullRollbackImage).not.toHaveBeenCalled();
  });

  test('the monitor acts once a failed recreate left the old one bad', async () => {
    const { containers, triggerInstance, goBad } = start(mode);
    const done = markContainerRecreating('web-1');
    if (mode === 'health') {
      goBad();
    } else {
      containers.get('web-1')!.State.Running = false;
    }
    await poll(2);
    expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();

    done();
    await poll();

    expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
  });
});

describe('a rollback that got the lock during a recreate', () => {
  type Stage = 'before it starts' | 'during the image pull' | 'during its last reads';

  test.each(['before it starts', 'during the image pull', 'during its last reads'] as Stage[])(
    'is put off when the recreate begins %s',
    async (stage) => {
      const { triggerInstance, log, controller, goBad, spec } = start();
      let done = () => {};
      const begin = () => {
        done = markContainerRecreating('web-1');
      };
      if (stage === 'before it starts') {
        (triggerInstance as { getUpdateLockKeys?: () => string[] }).getUpdateLockKeys = () => {
          begin();
          return ['recreating-before-start'];
        };
      } else if (stage === 'during the image pull') {
        triggerInstance.pullRollbackImage.mockImplementationOnce(async () => begin());
      } else {
        triggerInstance.inspectContainer.mockImplementationOnce(async () => {
          begin();
          return spec('web-1');
        });
      }
      goBad();
      await poll();

      expect(triggerInstance.stopAndRemoveContainer).not.toHaveBeenCalled();
      expect(mockInsertAudit).not.toHaveBeenCalled();
      expect(mockRollbackFailed).not.toHaveBeenCalled();
      expect(log.info).toHaveBeenCalledWith(PUT_OFF);
      expect(controller.signal.aborted).toBe(false);

      // The recreate failed and left the old one as it was, so it is acted on.
      delete (triggerInstance as { getUpdateLockKeys?: unknown }).getUpdateLockKeys;
      done();
      await poll();

      expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
    },
  );
});

test.each(['health', 'liveness'] as const)(
  'a recreate that completes right after the %s owner check starts no rollback',
  async (mode) => {
    const { dockerApi, triggerInstance, recreate, goBad } = start(mode);
    goBad();
    afterOwnerLookup.run = () => {
      const done = markContainerRecreating('web-1');
      recreate('web-2');
      done();
    };
    await poll();

    expect(triggerInstance.pullRollbackImage).not.toHaveBeenCalled();
    await poll();
    expect(inspected(dockerApi).at(-1)).toBe('web-2');
  },
);

describe('a read before the rollback stop that fails', () => {
  const READS = [
    'pullRollbackImage',
    'getCurrentContainer',
    'inspectContainer',
    'finding nothing',
  ] as const;

  function failRead(
    read: (typeof READS)[number],
    triggerInstance: ReturnType<typeof start>['triggerInstance'],
    during: () => void,
  ) {
    if (read === 'finding nothing') {
      triggerInstance.getCurrentContainer.mockImplementationOnce(async () => {
        during();
        return undefined as never;
      });
      return;
    }
    triggerInstance[read].mockImplementationOnce(async () => {
      during();
      throw new Error('no such container web-1');
    });
  }

  test.each(READS)('in %s because it was recreated keeps watching', async (read) => {
    const { dockerApi, triggerInstance, log, controller, recreate, goBad } = start();
    failRead(read, triggerInstance, () => recreate('web-2'));
    goBad();
    await poll();

    expect(controller.signal.aborted).toBe(false);
    expect(startRollbackOperation).not.toHaveBeenCalled();
    expect(mockInsertAudit).not.toHaveBeenCalled();
    expect(mockRollbackFailed).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    await poll();
    expect(inspected(dockerApi).at(-1)).toBe('web-2');
  });

  test.each(READS)('in %s during a recreate is tried again', async (read) => {
    const { triggerInstance, controller, goBad } = start();
    let done = () => {};
    failRead(read, triggerInstance, () => {
      done = markContainerRecreating('web-1');
    });
    goBad();
    await poll();

    expect(controller.signal.aborted).toBe(false);
    expect(mockRollbackFailed).not.toHaveBeenCalled();
    done();
    await poll();
    expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalledTimes(1);
  });

  test.each(READS)('in %s for another reason is a failed rollback', async (read) => {
    const { triggerInstance, goBad } = start();
    failRead(read, triggerInstance, () => {});
    goBad();
    await poll();

    expect(mockRollbackFailed).toHaveBeenCalledTimes(1);
  });
});

test('a stop that fails during a recreate is still a failed rollback', async () => {
  const { triggerInstance, goBad } = start();
  let done = () => {};
  triggerInstance.stopAndRemoveContainer.mockImplementationOnce(async (...args) => {
    (args[4] as { onStop: () => void }).onStop();
    done = markContainerRecreating('web-1');
    throw new Error('stop failed');
  });
  goBad();
  await poll();
  done();

  expect(finishRollbackOperation).toHaveBeenCalledWith('op-1', { error: 'stop failed' });
  expect(mockRollbackFailed).toHaveBeenCalledTimes(1);
});

describe('a recreate while the trigger reads what it recreates from', () => {
  type Rollback = { onStop: () => void };

  test('that is done by the stop moves the watch to the new container', async () => {
    const { dockerApi, triggerInstance, controller, recreate, goBad } = start();
    triggerInstance.stopAndRemoveContainer.mockImplementationOnce(async (...args) => {
      recreate('web-2');
      (args[4] as Rollback).onStop();
    });
    goBad();
    await poll();

    expect(triggerInstance.recreateContainer).not.toHaveBeenCalled();
    expect(startRollbackOperation).not.toHaveBeenCalled();
    expect(mockRollbackFailed).not.toHaveBeenCalled();
    expect(controller.signal.aborted).toBe(false);
    await poll();
    expect(inspected(dockerApi).at(-1)).toBe('web-2');
  });

  test('is a failed rollback when compose could not undo what it had changed', async () => {
    const { triggerInstance, recreate, goBad } = start();
    triggerInstance.stopAndRemoveContainer.mockImplementationOnce(async (...args) => {
      recreate('web-2');
      try {
        (args[4] as Rollback).onStop();
      } catch (error) {
        throw Object.assign(error as Error, {
          composeRollbackOutcome: { status: 'rollback-failed' },
        });
      }
    });
    goBad();
    await poll();

    expect(finishRollbackOperation).toHaveBeenCalledWith('op-1', {
      error: 'the container was recreated before the rollback could stop it',
    });
    expect(mockRollbackFailed).toHaveBeenCalledTimes(1);
  });

  test('that fails before the rollback has backed out leaves it to a later poll', async () => {
    const { triggerInstance, controller, goBad } = start();
    triggerInstance.stopAndRemoveContainer.mockImplementationOnce(async (...args) => {
      const done = markContainerRecreating('web-1');
      try {
        (args[4] as Rollback).onStop();
      } finally {
        done();
      }
    });
    goBad();
    await poll();

    expect(mockRollbackFailed).not.toHaveBeenCalled();
    expect(controller.signal.aborted).toBe(false);
    await poll();
    expect(triggerInstance.stopAndRemoveContainer).toHaveBeenCalledTimes(2);
  });
});

test('a rollback refused before the stop is recorded as failed', async () => {
  const { triggerInstance, goBad } = start();
  triggerInstance.stopAndRemoveContainer.mockRejectedValueOnce(new Error('hidden settings'));
  goBad();
  await poll();

  expect(startRollbackOperation).toHaveBeenCalledTimes(1);
  expect(finishRollbackOperation).toHaveBeenCalledWith('op-1', { error: 'hidden settings' });
  expect(mockRollbackFailed).toHaveBeenCalledTimes(1);
});
