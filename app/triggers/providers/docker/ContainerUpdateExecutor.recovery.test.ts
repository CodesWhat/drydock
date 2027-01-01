import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const {
  mockGetInProgressOperationByContainerId,
  mockGetInProgressOperationByContainerIdentity,
  mockInsertOperation,
  mockUpdateOperation,
  mockMarkOperationTerminal,
  mockAnnounceRollbackOutcome,
  mockStartHealthGateHeartbeat,
  mockCancelHeartbeat,
  mockGetOperationById,
  mockIsOperationCancelRequested,
} = vi.hoisted(() => ({
  mockIsOperationCancelRequested: vi.fn(),
  mockGetInProgressOperationByContainerId: vi.fn(),
  mockGetInProgressOperationByContainerIdentity: vi.fn(),
  mockInsertOperation: vi.fn(),
  mockUpdateOperation: vi.fn(),
  mockMarkOperationTerminal: vi.fn(),
  mockAnnounceRollbackOutcome: vi.fn(),
  mockStartHealthGateHeartbeat: vi.fn(),
  mockCancelHeartbeat: vi.fn(),
  mockGetOperationById: vi.fn(),
}));

vi.mock('../../../store/update-operation.js', () => ({
  getInProgressOperationByContainerId: mockGetInProgressOperationByContainerId,
  getInProgressOperationByContainerIdentity: mockGetInProgressOperationByContainerIdentity,
  getOperationById: mockGetOperationById,
  insertOperation: mockInsertOperation,
  updateOperation: mockUpdateOperation,
  markOperationTerminal: mockMarkOperationTerminal,
  isOperationCancelRequested: mockIsOperationCancelRequested,
  getRecentTerminalSucceededOperationByContainerIdentity: vi.fn(),
  hasOtherActiveOperationByContainerIdentity: vi.fn(() => false),
  OperationCancelledError: class OperationCancelledError extends Error {},
}));

vi.mock('./rollback-events.js', () => ({
  announceRollbackOutcome: mockAnnounceRollbackOutcome,
}));

vi.mock('../../../updates/health-gate-heartbeat.js', () => ({
  startHealthGateHeartbeat: mockStartHealthGateHeartbeat,
}));

import ContainerUpdateExecutor from './ContainerUpdateExecutor.js';
import { HealthGateUnansweredError } from './docker-read-deadline.js';

type State = {
  Status: string;
  Running: boolean;
  Restarting?: boolean;
  StartedAt?: string;
  Health?: { Status: string };
};

type Operation = 'inspect' | 'stop' | 'remove' | 'rename' | 'start';

type FakeContainer = {
  id: string;
  name: string;
  image: string;
  labels?: Record<string, string>;
  state: State;
  restarts?: number;
  stopTimeout?: number;
  /** Errors thrown by the next calls of an operation, in order; `undefined` lets one through. */
  errors: Partial<Record<Operation, unknown[]>>;
  /** Errors thrown after the daemon applied the operation: the response was lost. */
  lost?: Partial<Record<Operation, unknown[]>>;
};

const running = (health?: string): State => ({
  Status: 'running',
  Running: true,
  ...(health ? { Health: { Status: health } } : {}),
});
const exited = (): State => ({ Status: 'exited', Running: false });
const created = (): State => ({ Status: 'created', Running: false });

const notFound = () => Object.assign(new Error('no such container'), { statusCode: 404 });
const serverError = () => Object.assign(new Error('server error'), { statusCode: 500 });

function createDaemon(...containers: FakeContainer[]) {
  const all = new Map(containers.map((container) => [container.id, container]));
  const calls: string[] = [];
  const find = (ref: string) =>
    all.get(ref) ?? [...all.values()].find((container) => container.name === ref);
  const act = (ref: string, operation: Operation) => {
    const target = find(ref);
    if (!target) {
      throw notFound();
    }
    if (operation !== 'inspect') {
      calls.push(`${operation} ${target.id}`);
    }
    const error = target.errors[operation]?.shift();
    if (error) {
      throw error;
    }
    return target;
  };
  const respond = (target: FakeContainer, operation: Operation) => {
    const error = target.lost?.[operation]?.shift();
    if (error) {
      throw error;
    }
  };
  return {
    calls,
    find,
    all,
    getContainer: (ref: string) => ({
      inspect: async () => {
        const target = act(ref, 'inspect');
        return {
          Id: target.id,
          Image: target.image,
          Name: `/${target.name}`,
          Config: { Image: target.image, StopTimeout: target.stopTimeout, Labels: target.labels },
          State: { ...target.state },
          RestartCount: target.restarts ?? 0,
        };
      },
      stop: async () => {
        const target = act(ref, 'stop');
        target.state = exited();
        respond(target, 'stop');
      },
      remove: async () => {
        all.delete(act(ref, 'remove').id);
      },
      rename: async ({ name }: { name: string }) => {
        act(ref, 'rename').name = name;
      },
      start: async () => {
        const target = act(ref, 'start');
        target.state = running();
        respond(target, 'start');
      },
      getArchive: vi.fn(),
      putArchive: vi.fn(),
    }),
  };
}

function oldContainer(overrides: Partial<FakeContainer> = {}): FakeContainer {
  return {
    id: 'old-id',
    name: 'web-old-1',
    image: 'ghcr.io/acme/web:1.0.0',
    state: exited(),
    errors: {},
    ...overrides,
  };
}

function replacement(overrides: Partial<FakeContainer> = {}): FakeContainer {
  return {
    id: 'new-id',
    name: 'web',
    image: 'ghcr.io/acme/web:1.0.1',
    state: running(),
    errors: {},
    ...overrides,
  };
}

function pendingOperation(overrides = {}) {
  return {
    id: 'op-1',
    phase: 'new-started',
    oldName: 'web',
    tempName: 'web-old-1',
    oldContainerId: 'old-id',
    newContainerId: 'new-id',
    oldContainerWasRunning: true,
    oldContainerStopped: true,
    targetImage: 'ghcr.io/acme/web:1.0.1',
    fromVersion: '1.0.0',
    toVersion: '1.0.1',
    ...overrides,
  };
}

const container = {
  id: 'store-id',
  name: 'web',
  image: { name: 'ghcr.io/acme/web', tag: { value: '1.0.0' } },
  updateKind: { localValue: '1.0.0', remoteValue: '1.0.1' },
};

const createLog = () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() });

function createExecutor(overrides = {}) {
  const executor = new ContainerUpdateExecutor({
    getConfiguration: () => ({ dryrun: false }),
    getTriggerId: () => 'docker.update',
    getRollbackConfig: () => ({ autoRollback: true, rollbackWindow: 45_000 }),
    stopContainer: vi.fn(async (handle) => handle.stop()),
    waitContainerRemoved: vi.fn(),
    removeContainer: vi.fn(),
    createContainer: vi.fn(),
    startContainer: vi.fn(async (handle) => handle.start()),
    pullImage: vi.fn(),
    cloneContainer: vi.fn(),
    getCloneRuntimeConfigOptions: vi.fn(),
    isContainerNotFoundError: (error: unknown) =>
      (error as { statusCode?: number }).statusCode === 404,
    recordRollbackTelemetry: vi.fn(),
    buildRuntimeConfigCompatibilityError: vi.fn(() => undefined),
    hasHealthcheckConfigured: (spec) => Boolean(spec.State?.Health),
    waitForContainerHealthy: vi.fn(),
    scheduleDeferredReconciliation: vi.fn(),
    persistRollbackState: vi.fn(),
    ...overrides,
  });
  executor.postStartLivenessGraceMs = 100;
  executor.sleep = vi.fn().mockResolvedValue(undefined);
  return executor;
}

async function reconcile(
  daemon: ReturnType<typeof createDaemon>,
  pending = pendingOperation(),
  executor = createExecutor(),
) {
  mockGetInProgressOperationByContainerId.mockReturnValue(pending);
  const log = createLog();
  const outcome = await executor.reconcileInProgressContainerUpdateOperation(
    daemon,
    container,
    log,
  );
  return { executor, outcome, log };
}

const terminalPatch = () => mockMarkOperationTerminal.mock.calls[0][1];

describe('startup recovery of a native rollback', () => {
  const image = `sha256:${'b'.repeat(64)}`;
  test.each([
    ['before rename', 'prepare', 'web', 'running', undefined, false],
    ['after rename, before create', 'renamed', 'web-old-1', 'running', undefined, false],
    ['after create, before stop', 'new-created', 'web-old-1', 'running', 'created', true],
    [
      'after stop, before recording the stop',
      'new-created',
      'web-old-1',
      'exited',
      'created',
      true,
    ],
    ['after stop, before start', 'old-stopped', 'web-old-1', 'exited', 'created', true],
    [
      'after start, before recording the start',
      'old-stopped',
      'web-old-1',
      'exited',
      'running',
      true,
    ],
    ['after start, before verification', 'new-started', 'web-old-1', 'exited', 'running', true],
    [
      'after verification, before removal',
      'health-gate-passed',
      'web-old-1',
      'exited',
      'running',
      true,
    ],
    [
      'after removal, before terminal write',
      'health-gate-passed',
      undefined,
      undefined,
      'running',
      true,
    ],
  ] as const)('%s', async (_point, phase, oldName, oldStatus, newStatus, recordedId) => {
    const old = oldName
      ? [
          oldContainer({
            name: oldName,
            state: oldStatus === 'running' ? running() : exited(),
          }),
        ]
      : [];
    const candidate = newStatus
      ? [
          replacement({
            image,
            state: newStatus === 'running' ? running() : created(),
          }),
        ]
      : [];
    const daemon = createDaemon(...old, ...candidate);
    const restartSharedNamespaceSharers = vi.fn(async () => {
      expect(daemon.find('web')).toMatchObject({ id: 'old-id', state: running() });
      return [];
    });
    const executor = createExecutor({
      removeContainer: vi.fn(async (handle) => handle.remove()),
      restartSharedNamespaceSharers,
    });
    executor.postStartLivenessGraceMs = 0;
    const pending = pendingOperation({
      kind: 'rollback',
      phase,
      targetImage: image,
      newContainerId: recordedId ? 'new-id' : undefined,
      rollbackRecovery: { shouldRun: true },
      oldContainerStopped:
        phase === 'old-stopped' || phase === 'new-started' || phase === 'health-gate-passed',
    });
    const first = await reconcile(daemon, pending, executor);
    if (phase === 'new-created' && oldStatus === 'running') {
      expect(first.outcome).toBe('deferred');
      expect(daemon.calls).toEqual([]);
      await reconcile(daemon, pending, executor);
    }

    expect(restartSharedNamespaceSharers).toHaveBeenCalledTimes(
      oldStatus === 'exited' && phase !== 'health-gate-passed' ? 1 : 0,
    );
    if (phase === 'health-gate-passed') {
      expect(daemon.find('old-id')).toBeUndefined();
      expect(daemon.find('web')?.id).toBe('new-id');
      expect(terminalPatch()).toMatchObject({ status: 'rolled-back', phase: 'rolled-back' });
    } else {
      expect(daemon.find('web')).toMatchObject({ id: 'old-id', state: { Running: true } });
      expect(daemon.find('new-id')).toBeUndefined();
      expect(terminalPatch()).toMatchObject({
        status: 'failed',
        lastError: expect.stringContaining('prior container web'),
      });
    }
  });

  test('keeps the verified stopped backup and completes its gate, sharers, and resync', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ image, state: created() }));
    const resyncRecoveredRollback = vi.fn();
    const recreateSharedNamespaceDependents = vi.fn().mockResolvedValue(['vpn failed']);
    mockGetOperationById.mockReturnValue({ lastError: 'cleanup_old_failed: timed out earlier' });
    const executor = createExecutor({
      removeContainer: vi.fn(async (handle) => handle.remove()),
      resyncRecoveredRollback,
      recreateSharedNamespaceDependents,
    });

    await reconcile(
      daemon,
      pendingOperation({
        kind: 'rollback',
        phase: 'health-gate-passed',
        oldContainerWasRunning: false,
        targetImage: image,
        rollbackRecovery: { shouldRun: false, gate: { targetDigest: 'sha256:bad' } },
      }),
      executor,
    );

    expect(daemon.find('new-id')?.state.Running).toBe(false);
    expect(daemon.calls).toEqual(['remove old-id']);
    expect(recreateSharedNamespaceDependents).toHaveBeenCalledWith(
      daemon,
      'old-id',
      'web',
      expect.anything(),
      { container, restored: true },
    );
    expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', {
      lastError: 'cleanup_old_failed: timed out earlier; dependents_recreate_failed: vpn failed',
    });
    expect(resyncRecoveredRollback).toHaveBeenCalledWith(container);
    expect(terminalPatch()).toMatchObject({ status: 'rolled-back' });
  });

  test('puts back an originally stopped container without starting it before commit', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ image, state: running() }));
    const restartSharedNamespaceSharers = vi.fn();
    await reconcile(
      daemon,
      pendingOperation({
        kind: 'rollback',
        oldContainerWasRunning: false,
        targetImage: image,
        rollbackRecovery: { shouldRun: true },
      }),
      createExecutor({ restartSharedNamespaceSharers }),
    );
    expect(restartSharedNamespaceSharers).not.toHaveBeenCalled();
    expect(daemon.calls).toEqual(['stop new-id', 'remove new-id', 'rename old-id']);
    expect(daemon.find('web')).toMatchObject({ id: 'old-id', state: { Running: false } });
  });

  test('restarts an original whose name was restored just before restart', async () => {
    const daemon = createDaemon(oldContainer({ name: 'web' }));
    const executor = createExecutor();
    executor.postStartLivenessGraceMs = 0;
    await reconcile(
      daemon,
      pendingOperation({
        kind: 'rollback',
        phase: 'rollback-started',
        targetImage: image,
        rollbackRecovery: { shouldRun: true },
      }),
      executor,
    );
    expect(daemon.calls).toEqual(['start old-id']);
    expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'rollback-failed' });
  });

  test('repairs borrowers if interrupted after starting the restored original', async () => {
    const daemon = createDaemon(
      oldContainer({
        name: 'web',
        state: { ...running(), StartedAt: '2026-12-28T00:00:10.000Z' },
      }),
    );
    const restartSharedNamespaceSharers = vi.fn().mockResolvedValue(['borrower still stopped']);

    await reconcile(
      daemon,
      pendingOperation({
        kind: 'rollback',
        phase: 'renamed',
        newContainerId: undefined,
        oldContainerStopped: false,
        createdAt: '2026-12-28T00:00:00.000Z',
        targetImage: image,
        rollbackRecovery: { shouldRun: true },
      }),
      createExecutor({ restartSharedNamespaceSharers }),
    );

    expect(daemon.calls).toEqual([]);
    expect(restartSharedNamespaceSharers).toHaveBeenCalledWith(
      daemon,
      'old-id',
      'web',
      expect.anything(),
      { container, record: undefined },
    );
    expect(terminalPatch().lastError).toContain('borrower still stopped');
  });

  test('waits for a stop sent before retrying a refused rollback create', async () => {
    const daemon = createDaemon(oldContainer({ state: running(), stopTimeout: 30 }));
    const restartSharedNamespaceSharers = vi.fn().mockResolvedValue([]);
    const executor = createExecutor({ restartSharedNamespaceSharers });
    const pending = pendingOperation({
      kind: 'rollback',
      phase: 'renamed',
      newContainerId: undefined,
      oldContainerStopped: false,
      targetImage: image,
      rollbackRecovery: { shouldRun: true, stopBeforeCreateRetry: true },
    });

    const first = await reconcile(daemon, pending, executor);

    expect(first.outcome).toBe('deferred');
    expect(executor.scheduleDeferredReconciliation).toHaveBeenCalledWith('web', 'op-1', 40_000);
    expect(daemon.calls).toEqual([]);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();

    daemon.find('old-id')!.state = exited();
    await reconcile(daemon, pending, executor);

    expect(daemon.calls).toEqual(['rename old-id', 'start old-id']);
    expect(restartSharedNamespaceSharers).toHaveBeenCalledOnce();
  });

  test('repairs borrowers if the stop lands while recovery removes the candidate', async () => {
    const original = oldContainer({ state: running() });
    const daemon = createDaemon(original, replacement({ image, state: created() }));
    const restartSharedNamespaceSharers = vi.fn().mockResolvedValue([]);
    const getContainer = daemon.getContainer;
    vi.spyOn(daemon, 'getContainer').mockImplementation((ref) => {
      const handle = getContainer(ref);
      return {
        ...handle,
        remove: async () => {
          await handle.remove();
          original.state = exited();
        },
      };
    });
    const executor = createExecutor({ restartSharedNamespaceSharers });
    const pending = pendingOperation({
      kind: 'rollback',
      phase: 'new-created',
      oldContainerStopped: false,
      targetImage: image,
      rollbackRecovery: { shouldRun: true },
    });

    expect((await reconcile(daemon, pending, executor)).outcome).toBe('deferred');
    await reconcile(daemon, pending, executor);

    expect(daemon.calls).toEqual(['remove new-id', 'rename old-id', 'start old-id']);
    expect(restartSharedNamespaceSharers).toHaveBeenCalledOnce();
  });

  test('defers removing an uncommitted replacement when Docker lost its answer', async () => {
    const error = Object.assign(new Error('remove did not answer'), { statusCode: 504 });
    const daemon = createDaemon(
      oldContainer(),
      replacement({ image, errors: { remove: [error] } }),
    );
    const result = await reconcile(
      daemon,
      pendingOperation({
        kind: 'rollback',
        targetImage: image,
        rollbackRecovery: { shouldRun: true },
      }),
    );
    expect(result.outcome).toBe('deferred');
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('leaves both containers alone when the rollback journal lacks the target image', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ image }));
    await reconcile(
      daemon,
      pendingOperation({
        kind: 'rollback',
        targetImage: undefined,
        rollbackRecovery: { shouldRun: true },
      }),
    );
    expect(daemon.calls).toEqual([]);
    expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'recovery-failed' });
  });

  test('leaves an unrelated container under the original name untouched', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ id: 'foreign-id', image }));
    await reconcile(
      daemon,
      pendingOperation({
        kind: 'rollback',
        targetImage: image,
        rollbackRecovery: { shouldRun: true },
      }),
    );
    expect(daemon.calls).toEqual([]);
    expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'recovery-failed' });
  });

  test('restores the original after create returned but its container ID was never recorded', async () => {
    const recreateId = 'c1d71c4f-1210-4b02-bcd8-be244827e95a';
    const daemon = createDaemon(
      oldContainer({ state: running() }),
      replacement({ image, state: created(), labels: { 'dd.runtime.recreate-id': recreateId } }),
    );

    await reconcile(
      daemon,
      pendingOperation({
        kind: 'rollback',
        phase: 'renamed',
        newContainerId: undefined,
        oldContainerStopped: false,
        targetImage: image,
        rollbackRecovery: { shouldRun: true, recreateId },
      }),
    );

    expect(daemon.calls).toEqual(['remove new-id', 'rename old-id']);
    expect(daemon.find('web')).toMatchObject({ id: 'old-id', state: running() });
    expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'rollback-failed' });
  });

  test.each([
    ['same image without a label', image, undefined, undefined],
    ['same image with an older attempt label', image, 'older-attempt', undefined],
    ['copy of the attempt label on a different image', 'sha256:wrong', 'this-attempt', undefined],
    ['copy of the attempt label after the Docker ID was recorded', image, 'this-attempt', 'new-id'],
  ])('leaves a user-recreated container with the %s untouched', async (_case, tag, marker, id) => {
    const daemon = createDaemon(
      oldContainer({ state: running() }),
      replacement({
        id: 'user-id',
        image: tag,
        state: created(),
        labels: marker === undefined ? undefined : { 'dd.runtime.recreate-id': marker },
      }),
    );

    await reconcile(
      daemon,
      pendingOperation({
        kind: 'rollback',
        phase: 'renamed',
        newContainerId: id,
        targetImage: image,
        rollbackRecovery: { shouldRun: true, recreateId: 'this-attempt' },
      }),
    );

    expect(daemon.calls).toEqual([]);
    expect(daemon.find('web')).toMatchObject({ id: 'user-id', state: created() });
    expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'recovery-failed' });
  });

  test.each([
    [
      'recreated from the same image with a different id',
      'new-id',
      [oldContainer()],
      'user-id',
      'web',
    ],
    ['recreated before Drydock recorded an id', undefined, [oldContainer()], 'user-id', 'web'],
    ['created before Drydock recorded its id', undefined, [oldContainer()], 'new-id', 'web'],
    ['recreated after the original was removed', 'new-id', [], 'user-id', 'web'],
    [
      'matched by id instead of its renamed Docker name',
      'web',
      [oldContainer()],
      'web',
      'user-renamed',
    ],
  ] as const)(
    'leaves a replacement %s untouched',
    async (_case, newContainerId, originals, id, name) => {
      const daemon = createDaemon(...originals, replacement({ id, name, image, state: created() }));

      await reconcile(
        daemon,
        pendingOperation({
          kind: 'rollback',
          phase: 'renamed',
          newContainerId,
          targetImage: image,
          rollbackRecovery: { shouldRun: true },
        }),
      );

      expect(daemon.calls).toEqual([]);
      expect(daemon.find(id)).toMatchObject({ name, state: created() });
      expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'recovery-failed' });
    },
  );

  test.each([
    ['user-id', 'web-old-1'],
    ['web-old-1', 'user-renamed'],
  ])(
    'leaves a different or renamed container in the old slot untouched (%s, %s)',
    async (id, name) => {
      const daemon = createDaemon(oldContainer({ id, name }), replacement({ image }));
      await reconcile(
        daemon,
        pendingOperation({
          kind: 'rollback',
          phase: 'health-gate-passed',
          oldContainerId: 'web-old-1',
          targetImage: image,
          rollbackRecovery: { shouldRun: true },
        }),
      );
      expect(daemon.calls).toEqual([]);
      expect(daemon.find(id)).toMatchObject({ name });
      expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'recovery-failed' });
    },
  );

  test.each([500, 504])(
    'reports or defers an original-name restore refusal (%s)',
    async (statusCode) => {
      const error = Object.assign(new Error('rename refused'), { statusCode });
      const daemon = createDaemon(
        oldContainer({ errors: { rename: [error] } }),
        replacement({ image }),
      );
      const executor = createExecutor();
      executor.postStartLivenessGraceMs = 0;
      const result = await reconcile(
        daemon,
        pendingOperation({
          kind: 'rollback',
          targetImage: image,
          rollbackRecovery: { shouldRun: true },
        }),
        executor,
      );
      if (statusCode === 504) {
        expect(result.outcome).toBe('deferred');
        expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
      } else {
        expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'recovery-failed' });
      }
    },
  );

  test.each([undefined, 500, 504])(
    'checks a committed backup that is stopped at startup (%s)',
    async (statusCode) => {
      const daemon = createDaemon(
        replacement({
          image,
          state: exited(),
          errors: statusCode
            ? { start: [Object.assign(new Error('start refused'), { statusCode })] }
            : {},
        }),
      );
      const executor = createExecutor();
      executor.postStartLivenessGraceMs = 0;
      const result = await reconcile(
        daemon,
        pendingOperation({
          kind: 'rollback',
          phase: 'health-gate-passed',
          targetImage: image,
          rollbackRecovery: { shouldRun: true },
        }),
        executor,
      );
      expect(daemon.calls).toEqual(['start new-id']);
      if (statusCode === 504) {
        expect(result.outcome).toBe('deferred');
      } else {
        expect(terminalPatch()).toMatchObject({ status: statusCode ? 'failed' : 'rolled-back' });
      }
    },
  );
});

test('startup gives a verified update a cleanup budget even when removal never answers', async () => {
  vi.useFakeTimers();
  try {
    const daemon = createDaemon(oldContainer(), replacement());
    const getContainer = daemon.getContainer;
    const remove = vi.fn(() => new Promise<void>(() => {}));
    daemon.getContainer = (id) => {
      const handle = getContainer(id);
      return id === 'old-id' ? { ...handle, remove } : handle;
    };
    const executor = createExecutor();
    executor.postStartLivenessGraceMs = 0;
    const finished = vi.fn();
    const run = reconcile(daemon, pendingOperation(), executor).then(finished);

    await vi.advanceTimersByTimeAsync(299_999);
    expect(remove).toHaveBeenCalledOnce();
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toHaveBeenCalledOnce();
    await run;

    expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', {
      lastError: 'cleanup_old_failed: Removal of web-old-1 did not answer within 300000ms',
    });
    expect(daemon.find('old-id')).toBeDefined();
    expect(daemon.find('web')?.id).toBe('new-id');
    expect(terminalPatch()).toMatchObject({ status: 'succeeded', phase: 'recovered-cleanup-temp' });
  } finally {
    vi.useRealTimers();
  }
});

/** The old container was removed and the replacement kept. */
function expectWentForward(daemon: ReturnType<typeof createDaemon>) {
  expect(daemon.find('old-id')).toBeUndefined();
  expect(daemon.find('new-id')).toMatchObject({ name: 'web' });
  expect(mockMarkOperationTerminal).toHaveBeenCalledTimes(1);
  expect(terminalPatch()).toMatchObject({ status: 'succeeded', phase: 'recovered-cleanup-temp' });
}

/** The replacement was removed and the old container has its name back. */
function expectRestored(daemon: ReturnType<typeof createDaemon>, oldRunning = true) {
  expect(daemon.find('new-id')).toBeUndefined();
  expect(daemon.find('old-id')).toMatchObject({
    name: 'web',
    state: { Running: oldRunning },
  });
  expect(mockMarkOperationTerminal).toHaveBeenCalledTimes(1);
  expect(terminalPatch()).toMatchObject({ status: 'rolled-back', phase: 'recovered-rollback' });
}

function expectUntouched(daemon: ReturnType<typeof createDaemon>) {
  expect(daemon.calls).toEqual([]);
  expect(daemon.find('old-id')).toMatchObject({ name: 'web-old-1' });
  expect(daemon.find('new-id')).toMatchObject({ name: 'web' });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetInProgressOperationByContainerId.mockReset();
  mockGetInProgressOperationByContainerIdentity.mockReset();
  mockGetOperationById.mockReset();
  mockUpdateOperation.mockReset();
  mockIsOperationCancelRequested.mockReset().mockReturnValue(false);
  mockStartHealthGateHeartbeat.mockReturnValue(mockCancelHeartbeat);
  mockInsertOperation.mockReturnValue({ id: 'op-new' });
});

describe('recovery when Docker cannot be read', () => {
  test.each([
    [
      'the replacement',
      () => createDaemon(oldContainer(), replacement({ errors: { inspect: [serverError()] } })),
    ],
    [
      'the old container',
      () => createDaemon(oldContainer({ errors: { inspect: [serverError()] } }), replacement()),
    ],
    [
      'the only container found',
      () => createDaemon(oldContainer({ errors: { inspect: [serverError()] } })),
    ],
  ])('leaves the operation open and retries when %s cannot be inspected', async (_name, build) => {
    const daemon = build();

    const { executor, outcome, log } = await reconcile(daemon);

    expect(outcome).toBe('deferred');
    expect(daemon.calls).toEqual([]);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    expect(executor.scheduleDeferredReconciliation).toHaveBeenCalledWith('web', 'op-1', 10_000);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('leaving it in progress'));
  });

  test('names the network sharer when the replacement cannot be read during recovery', async () => {
    const daemon = {
      ...createDaemon(oldContainer(), replacement({ errors: { inspect: [serverError()] } })),
      listContainers: vi.fn().mockResolvedValue([
        {
          Id: 'sidecar-id',
          Names: ['/sidecar'],
          HostConfig: { NetworkMode: 'container:old-id' },
        },
      ]),
    };

    const { outcome, log } = await reconcile(daemon);

    expect(outcome).toBe('deferred');
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('containers still referencing the old network namespace: sidecar'),
    );
    expect(daemon.calls).toEqual([]);
  });

  test('stops rescheduling after a bounded number of attempts', async () => {
    const executor = createExecutor();
    const daemon = createDaemon(oldContainer(), replacement());
    daemon.getContainer = () => ({ inspect: vi.fn().mockRejectedValue(serverError()) }) as never;

    for (let attempt = 0; attempt < 182; attempt += 1) {
      await reconcile(daemon, pendingOperation(), executor);
    }

    expect(executor.scheduleDeferredReconciliation).toHaveBeenCalledTimes(180);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('an agent can update again after Docker answers a slow reconciliation retry', async () => {
    const originalArgv = process.argv;
    process.argv = [...originalArgv, '--agent'];
    vi.useFakeTimers();
    try {
      const pending = pendingOperation();
      const daemon = createDaemon(oldContainer(), replacement());
      const getContainer = daemon.getContainer;
      let dockerAvailable = false;
      const noAnswer = new Promise<never>(() => {});
      daemon.getContainer = (ref) => {
        const handle = getContainer(ref);
        return {
          ...handle,
          inspect: () => (dockerAvailable || ref !== 'web' ? handle.inspect() : noAnswer),
        };
      };
      const log = createLog();
      const schedule = vi.fn((_name, id: string, delay: number) => {
        setTimeout(() => runRecovery(id), delay);
      });
      const executor = createExecutor({
        scheduleDeferredReconciliation: schedule,
        createContainer: vi.fn(async () => {
          daemon.all.set('next-id', replacement({ id: 'next-id', state: created() }));
          return daemon.getContainer('next-id');
        }),
      });
      const runRecovery = (id?: string) =>
        executor.reconcileInProgressContainerUpdateOperation(daemon, container, log, id);
      const update = () =>
        executor.execute(
          {
            dockerApi: daemon,
            auth: {},
            newImage: 'ghcr.io/acme/web:1.0.2',
            currentContainer: daemon.getContainer('new-id'),
            currentContainerSpec: {
              Name: '/web',
              Id: 'new-id',
              Config: {},
              HostConfig: {},
              State: { Running: false },
            },
          },
          container,
          log,
        );
      mockGetInProgressOperationByContainerId.mockReturnValue(pending);
      mockGetOperationById.mockReturnValue({ ...pending, status: 'in-progress' });
      mockMarkOperationTerminal.mockImplementation((id) => {
        if (id === pending.id) {
          mockGetInProgressOperationByContainerId.mockReturnValue(undefined);
          mockGetOperationById.mockReturnValue(undefined);
        }
      });
      mockUpdateOperation.mockReturnValue({ id: 'op-new' });

      const initialRecovery = runRecovery();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await initialRecovery).toBe('deferred');
      await vi.advanceTimersByTimeAsync(179 * (10_000 + 30_000));
      expect(schedule).toHaveBeenCalledTimes(180);
      expect(schedule).toHaveBeenLastCalledWith('web', 'op-1', 10_000);
      await vi.advanceTimersByTimeAsync(10_000 + 30_000);
      await vi.advanceTimersByTimeAsync(2 * (300_000 + 30_000));
      await expect(update()).rejects.toThrow('Container update already in progress');
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();

      dockerAvailable = true;
      await vi.advanceTimersByTimeAsync(299_999);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expectWentForward(daemon);
      expect(schedule.mock.calls.slice(180)).toEqual(Array(3).fill(['web', 'op-1', 300_000]));
      expect(
        log.warn.mock.calls.filter(([message]) => message.includes('every 5 minutes')),
      ).toHaveLength(1);
      await expect(update()).resolves.toBe(true);
      expect(mockInsertOperation).toHaveBeenCalledWith(
        expect.objectContaining({ oldContainerId: 'new-id' }),
      );
    } finally {
      mockMarkOperationTerminal.mockReset();
      vi.useRealTimers();
      process.argv = originalArgv;
    }
  });

  test('stays in progress without a deferred scheduler', async () => {
    const daemon = createDaemon(
      oldContainer(),
      replacement({ errors: { inspect: [serverError()] } }),
    );

    const { outcome } = await reconcile(
      daemon,
      pendingOperation(),
      createExecutor({ scheduleDeferredReconciliation: undefined }),
    );

    expect(outcome).toBe('deferred');
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('does not start a new update while an earlier one cannot be checked', async () => {
    const daemon = createDaemon(
      oldContainer(),
      replacement({ errors: { inspect: [serverError()] } }),
    );
    mockGetInProgressOperationByContainerId.mockReturnValue(pendingOperation());
    const executor = createExecutor();

    await expect(
      executor.execute(
        {
          dockerApi: daemon,
          auth: {},
          newImage: 'ghcr.io/acme/web:1.0.2',
          currentContainer: daemon.getContainer('new-id'),
          currentContainerSpec: { Name: '/web', Id: 'new-id', State: { Running: true } },
        },
        container,
        createLog(),
      ),
    ).rejects.toThrow('An earlier update of web could not be checked');

    expect(mockInsertOperation).not.toHaveBeenCalled();
    expect(executor.pullImage).not.toHaveBeenCalled();
    expect(daemon.calls).toEqual([]);
  });
});

test.each([false, true])(
  'an agent reaches Docker rename only if the prepare checkpoint exists (%s)',
  async (recorded) => {
    const originalArgv = process.argv;
    process.argv = [...originalArgv, '--agent'];
    const daemon = createDaemon(oldContainer({ name: 'web' }));
    const source = daemon.getContainer('old-id');
    const rename = vi.spyOn(source, 'rename').mockRejectedValue(new Error('rename was reached'));
    const executor = createExecutor({ cloneContainer: vi.fn(() => ({ name: 'web' })) });
    mockUpdateOperation.mockImplementation((_id, patch) =>
      recorded && patch.phase === 'prepare' ? { id: 'op-new' } : undefined,
    );

    try {
      const result = executor.execute(
        {
          dockerApi: daemon,
          auth: {},
          newImage: 'ghcr.io/acme/web:1.0.2',
          currentContainer: source,
          currentContainerSpec: {
            Name: '/web',
            Id: 'old-id',
            Config: {},
            HostConfig: {},
            State: { Running: false },
          },
        },
        container,
        createLog(),
      );
      await expect(result).rejects.toThrow(
        recorded ? 'rename was reached' : 'Could not record the update before renaming web',
      );
      expect(rename).toHaveBeenCalledTimes(recorded ? 1 : 0);
      if (recorded) {
        expect(mockUpdateOperation).toHaveBeenCalledBefore(rename);
      }
    } finally {
      process.argv = originalArgv;
    }
  },
);

describe('recovery identity checks', () => {
  test.each([
    ['the renamed container is not the old one', {}, { id: 'other-old' }, {}],
    ['the container under the name is not the replacement', {}, {}, { id: 'other-new' }],
    [
      'no replacement id was recorded and the image differs',
      { newContainerId: undefined },
      {},
      { image: 'ghcr.io/acme/web:9.9.9' },
    ],
    [
      'no replacement id or target image was recorded',
      { newContainerId: undefined, targetImage: undefined },
      {},
      {},
    ],
    [
      'no replacement id was recorded and the container reports no image',
      { newContainerId: undefined },
      {},
      { image: undefined },
    ],
  ])('touches neither container when %s', async (_name, pending, old, active) => {
    const daemon = createDaemon(oldContainer(old), replacement(active));

    await reconcile(daemon, pendingOperation(pending));

    expect(daemon.calls).toEqual([]);
    expect(daemon.all.size).toBe(2);
    expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'recovery-failed' });
    expect(terminalPatch().lastError).toContain('web-old-1');
    expect(terminalPatch().lastError).toContain('neither was changed');
  });

  test('announces the failed deferred health-gate restore on a mismatch', async () => {
    const daemon = createDaemon(oldContainer({ id: 'other-old' }), replacement());

    await reconcile(
      daemon,
      pendingOperation({ phase: 'rollback-deferred', rollbackReason: 'health_gate_failed' }),
    );

    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledWith('failed', expect.any(Object));
  });

  test('accepts the target image, pinned by digest, when no replacement id was recorded', async () => {
    const daemon = createDaemon(
      oldContainer(),
      replacement({ image: `ghcr.io/acme/web:1.0.1@sha256:${'a'.repeat(64)}` }),
    );

    await reconcile(daemon, pendingOperation({ newContainerId: undefined }));

    expectWentForward(daemon);
  });

  test('accepts the renamed container when no old id was recorded', async () => {
    const daemon = createDaemon(oldContainer({ id: 'old-id' }), replacement());

    await reconcile(daemon, pendingOperation({ oldContainerId: undefined }));

    expectWentForward(daemon);
  });
});

describe('recovery with both containers', () => {
  test.each(['rollback-started', 'rollback-deferred'])(
    'restores the old container from phase %s even when the replacement is healthy',
    async (phase) => {
      const daemon = createDaemon(oldContainer(), replacement({ state: running('healthy') }));

      const { executor } = await reconcile(daemon, pendingOperation({ phase }));

      expectRestored(daemon);
      expect(daemon.calls).toEqual([
        'stop new-id',
        'remove new-id',
        'rename old-id',
        'start old-id',
      ]);
      expect(executor.sleep).toHaveBeenCalledWith(2_000);
      expect(executor.persistRollbackState).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'store-id' }),
        'rolled-back',
        {
          reason: '',
          lastError: 'the update had already failed',
        },
      );
      expect(terminalPatch().lastError).toBe('the update had already failed');
      expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'success', reason: 'startup_reconcile_restore_old' }),
      );
    },
  );

  test('keeps the recorded error of the update that had already failed', async () => {
    const daemon = createDaemon(oldContainer(), replacement());

    const { executor } = await reconcile(
      daemon,
      pendingOperation({
        phase: 'rollback-deferred',
        rollbackReason: 'health_gate_failed',
        lastError: 'unhealthy',
      }),
    );

    expectRestored(daemon);
    expect(terminalPatch()).not.toHaveProperty('lastError');
    expect(executor.persistRollbackState).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'store-id' }),
      'rolled-back',
      {
        reason: 'health_gate_failed',
        lastError: 'unhealthy',
      },
    );
    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledWith('rolled-back', expect.any(Object));
  });

  test('restores without starting an old container that was not running', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: created() }));

    await reconcile(
      daemon,
      pendingOperation({ phase: 'rollback-started', oldContainerWasRunning: false }),
    );

    expectRestored(daemon, false);
    expect(daemon.calls).toEqual(['remove new-id', 'rename old-id']);
  });

  test.each([
    ['created', created()],
    ['exited', exited()],
  ])('keeps a %s replacement of a container that was not running', async (_name, state) => {
    const daemon = createDaemon(oldContainer(), replacement({ state }));

    await reconcile(
      daemon,
      pendingOperation({ phase: 'new-created', oldContainerWasRunning: false }),
    );

    expectWentForward(daemon);
    expect(daemon.calls).toEqual(['remove old-id']);
  });

  test('judges a replacement somebody started although the old container was stopped', async () => {
    const daemon = createDaemon(oldContainer(), replacement());

    await reconcile(
      daemon,
      pendingOperation({ phase: 'new-created', oldContainerWasRunning: false }),
    );

    expectWentForward(daemon);
  });

  test.each(['renamed', 'new-created', 'old-stopped'])(
    'restores the old container from phase %s because the replacement was never started',
    async (phase) => {
      const daemon = createDaemon(oldContainer(), replacement({ state: created() }));

      await reconcile(daemon, pendingOperation({ phase }));

      expectRestored(daemon);
      expect(terminalPatch().lastError).toBe('the replacement was never started');
    },
  );

  test('keeps a running replacement that had passed the health gate', async () => {
    const daemon = createDaemon(oldContainer(), replacement());

    await reconcile(daemon, pendingOperation({ phase: 'health-gate-passed' }));

    expectWentForward(daemon);
    expect(daemon.calls).toEqual(['remove old-id']);
  });

  test('starts a verified replacement that a reboot left stopped', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: exited() }));

    const { executor } = await reconcile(daemon, pendingOperation({ phase: 'health-gate-passed' }));

    expectWentForward(daemon);
    expect(daemon.calls).toEqual(['start new-id', 'remove old-id']);
    expect(executor.sleep).toHaveBeenCalledWith(100);
  });

  test.each([
    ['a 304', Object.assign(new Error('not modified'), { statusCode: 304 })],
    ['an already started message', new Error('container already started')],
  ])('treats %s from starting the replacement as started', async (_name, error) => {
    const daemon = createDaemon(
      oldContainer(),
      replacement({
        state: { Status: 'restarting', Running: true, Restarting: true },
        errors: { start: [error] },
      }),
    );
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      const current = daemon.find('new-id')!;
      current.state = running();
    });

    await reconcile(daemon, pendingOperation({ phase: 'health-gate-passed' }), executor);

    expectWentForward(daemon);
  });

  test('restores when the verified replacement cannot be started', async () => {
    const daemon = createDaemon(
      oldContainer(),
      replacement({
        state: exited(),
        errors: { start: [Object.assign(new Error('port is taken'), { statusCode: 500 })] },
      }),
    );

    await reconcile(daemon, pendingOperation({ phase: 'health-gate-passed' }));

    expectRestored(daemon);
    expect(terminalPatch().lastError).toBe('the replacement could not be started (port is taken)');
  });

  test('decides nothing when the liveness check missed a sample', async () => {
    const daemon = createDaemon(
      oldContainer(),
      replacement({ errors: { inspect: [undefined, serverError()] } }),
    );

    const { outcome } = await reconcile(daemon);

    expect(outcome).toBe('deferred');
    expect(daemon.calls).toEqual([]);
  });

  test('restores when the replacement went down and the liveness check is turned off', async () => {
    const daemon = createDaemon(oldContainer(), replacement());
    const executor = createExecutor({
      hasHealthcheckConfigured: () => {
        daemon.find('new-id')!.state = exited();
        return false;
      },
    });
    executor.postStartLivenessGraceMs = 0;

    await reconcile(daemon, pendingOperation(), executor);

    expectRestored(daemon);
    expect(terminalPatch().lastError).toBe('the replacement is not running');
  });

  test.each(['health-gate-passed', 'old-stopped'])(
    'restores when a running replacement keeps restarting in %s',
    async (phase) => {
      const daemon = createDaemon(oldContainer(), replacement({ restarts: 5 }));
      const executor = createExecutor();
      executor.sleep = vi.fn(async () => {
        const current = daemon.find('new-id');
        if (current) {
          current.restarts! += 1;
        }
      });

      await reconcile(daemon, pendingOperation({ phase }), executor);

      expectRestored(daemon);
      expect(terminalPatch().lastError).toContain('is restarting repeatedly after start');
    },
  );

  test('keeps a replacement that was started just before the interruption', async () => {
    const daemon = createDaemon(oldContainer(), replacement());

    await reconcile(daemon, pendingOperation({ phase: 'old-stopped' }));

    expectWentForward(daemon);
  });

  test('restores a stopped container whose replacement was not finished', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: created() }));

    await reconcile(daemon, pendingOperation({ phase: 'renamed', oldContainerWasRunning: false }));

    expect(daemon.calls).toEqual(['remove new-id', 'rename old-id']);
    expect(terminalPatch()).toMatchObject({
      status: 'rolled-back',
      lastError: 'the replacement was not finished',
    });
  });

  test('restores when the verified replacement exits again', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: exited() }));
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      const current = daemon.find('new-id');
      if (current) {
        current.state = exited();
      }
    });
    daemon.find('old-id')!.state = running();

    await reconcile(daemon, pendingOperation({ phase: 'health-gate-passed' }), executor);

    expectRestored(daemon);
    expect(terminalPatch().lastError).toContain('exited within 100ms of start');
  });

  test.each([
    ['not running', exited(), 'the replacement is not running'],
    [
      'restarting',
      { Status: 'restarting', Running: true, Restarting: true },
      'the replacement is not running',
    ],
    ['unhealthy', running('unhealthy'), 'the replacement is unhealthy'],
  ])('restores when the replacement is %s', async (_name, state, reason) => {
    const daemon = createDaemon(oldContainer(), replacement({ state }));

    await reconcile(daemon);

    expectRestored(daemon);
    expect(terminalPatch().lastError).toBe(reason);
  });

  test('keeps a healthy replacement without waiting', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: running('healthy') }));

    const { executor } = await reconcile(daemon, pendingOperation({ phase: 'health-gate' }));

    expectWentForward(daemon);
    expect(executor.waitForContainerHealthy).not.toHaveBeenCalled();
  });

  test('keeps a replacement without a healthcheck that stays up through the liveness check', async () => {
    const daemon = createDaemon(oldContainer(), replacement());

    const { executor } = await reconcile(daemon);

    expectWentForward(daemon);
    expect(executor.sleep).toHaveBeenCalledWith(100);
  });

  test('keeps a running replacement when the liveness check is turned off', async () => {
    const daemon = createDaemon(oldContainer(), replacement());
    const executor = createExecutor();
    executor.postStartLivenessGraceMs = 0;

    await reconcile(daemon, pendingOperation(), executor);

    expectWentForward(daemon);
    expect(executor.sleep).not.toHaveBeenCalled();
  });

  test.each([
    ['restores a replacement that turns unhealthy', 'unhealthy', 'new-started'],
    [
      'restores one that had passed the gate and turns unhealthy',
      'unhealthy',
      'health-gate-passed',
    ],
    ['keeps a replacement whose health is starting again', 'starting', 'health-gate-passed'],
  ])('%s during the liveness check', async (_what, health, phase) => {
    const daemon = createDaemon(oldContainer(), replacement({ state: running('healthy') }));
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      const current = daemon.find('new-id');
      if (current) {
        current.state = running(health);
      }
    });

    await reconcile(daemon, pendingOperation({ phase }), executor);

    if (health === 'unhealthy') {
      expectRestored(daemon);
      expect(terminalPatch().lastError).toBe('the replacement is unhealthy');
    } else {
      expectWentForward(daemon);
    }
  });

  test('restores a replacement that exits during the liveness check', async () => {
    const daemon = createDaemon(oldContainer(), replacement());
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      const current = daemon.find('new-id');
      if (current) {
        current.state = exited();
      }
      daemon.find('old-id')!.state = running();
    });

    await reconcile(daemon, pendingOperation(), executor);

    expectRestored(daemon);
  });

  test('restores a replacement that is restarting after the liveness check', async () => {
    const daemon = createDaemon(oldContainer(), replacement());
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      const current = daemon.find('new-id');
      if (current) {
        current.state = { Status: 'restarting', Running: true, Restarting: true };
      }
    });
    daemon.find('old-id')!.state = running();

    await reconcile(daemon, pendingOperation(), executor);

    expectRestored(daemon);
  });

  test('restores when the replacement disappears during the liveness check', async () => {
    const daemon = createDaemon(oldContainer(), replacement());
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      daemon.all.delete('new-id');
    });

    await reconcile(daemon, pendingOperation(), executor);

    expectRestored(daemon);
    expect(terminalPatch().lastError).toBe('the replacement is gone');
  });

  test('decides nothing when the replacement cannot be inspected after the liveness wait', async () => {
    const daemon = createDaemon(
      oldContainer(),
      replacement({ errors: { inspect: [undefined, serverError(), serverError()] } }),
    );

    const { outcome } = await reconcile(daemon);

    expect(outcome).toBe('deferred');
    expectUntouched(daemon);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('decides nothing when the liveness wait itself fails', async () => {
    const daemon = createDaemon(oldContainer(), replacement());
    const executor = createExecutor();
    executor.sleep = vi.fn().mockRejectedValue(new Error('aborted'));

    const { outcome } = await reconcile(daemon, pendingOperation(), executor);

    expect(outcome).toBe('deferred');
    expectUntouched(daemon);
  });

  test('waits for a starting replacement with the health gate of the update', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: running('starting') }));
    const waitForContainerHealthy = vi.fn(async (handle) => {
      await handle.inspect();
    });

    await reconcile(daemon, pendingOperation(), createExecutor({ waitForContainerHealthy }));

    expectWentForward(daemon);
    expect(waitForContainerHealthy).toHaveBeenCalledWith(
      expect.any(Object),
      'web',
      expect.any(Object),
      45_000,
    );
    expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', { phase: 'health-gate' });
    mockUpdateOperation.mockClear();
    mockStartHealthGateHeartbeat.mock.calls[0][1]('op-1');
    expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', { phase: 'health-gate' });
    expect(mockCancelHeartbeat).toHaveBeenCalled();
  });

  test('restores when the health gate fails', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: running('starting') }));
    const executor = createExecutor({
      waitForContainerHealthy: vi.fn().mockRejectedValue(new Error('Health gate timed out')),
    });

    await reconcile(daemon, pendingOperation(), executor);

    expectRestored(daemon);
    expect(terminalPatch().lastError).toBe('Health gate timed out');
    expect(mockCancelHeartbeat).toHaveBeenCalled();
  });

  test.each([
    ['decides nothing when Docker fails during the health gate', serverError(), 'deferred'],
    ['restores when the replacement vanishes during the health gate', notFound(), 'restored'],
  ])('%s', async (_name, error, expected) => {
    const daemon = createDaemon(
      oldContainer(),
      replacement({ state: running('starting'), errors: { inspect: [undefined, error] } }),
    );
    const waitForContainerHealthy = vi.fn(async (handle) => {
      await handle.inspect();
    });

    const { outcome } = await reconcile(
      daemon,
      pendingOperation(),
      createExecutor({ waitForContainerHealthy }),
    );

    expect(outcome).toBe(expected);
    if (expected === 'deferred') {
      expectUntouched(daemon);
    } else {
      expectRestored(daemon);
    }
  });

  test.each([
    ['restores when a later poll says unhealthy after one went unanswered', 'restored'],
    ['decides nothing when the last poll went unanswered', 'deferred'],
  ])('%s', async (_name, expected) => {
    const answers = expected === 'restored' ? [serverError()] : [undefined, serverError()];
    const daemon = createDaemon(
      oldContainer(),
      replacement({ state: running('starting'), errors: { inspect: [undefined, ...answers] } }),
    );
    const waitForContainerHealthy = vi.fn(async (handle) => {
      await handle.inspect().catch(() => undefined);
      await handle.inspect().catch(() => undefined);
      throw new Error('Health gate failed: unhealthy');
    });

    const { outcome } = await reconcile(
      daemon,
      pendingOperation(),
      createExecutor({ waitForContainerHealthy }),
    );

    expect(outcome).toBe(expected);
    if (expected === 'deferred') {
      expectUntouched(daemon);
    } else {
      expectRestored(daemon);
      expect(terminalPatch().lastError).toBe('Health gate failed: unhealthy');
    }
  });

  test('decides nothing when the health gate says its last look went unanswered', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: running('starting') }));
    const executor = createExecutor({
      waitForContainerHealthy: vi.fn(async (handle) => {
        // The gate's own limit ended first, so this inspect answered or never failed.
        await handle.inspect();
        throw new HealthGateUnansweredError('Health gate timed out');
      }),
    });

    const { outcome } = await reconcile(daemon, pendingOperation(), executor);

    expect(outcome).toBe('deferred');
    expectUntouched(daemon);
  });

  test('a poll given up on earlier does not make a later answer look unanswered', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: running('starting') }));
    let failAbandoned!: (error: Error) => void;
    let reads = 0;
    const real = daemon.getContainer;
    daemon.getContainer = (ref: string) => {
      const handle = real(ref);
      if (ref !== 'new-id') {
        return handle;
      }
      return {
        ...handle,
        inspect: () => {
          reads += 1;
          return reads === 1
            ? new Promise<never>((_resolve, reject) => {
                failAbandoned = reject;
              })
            : handle.inspect();
        },
      };
    };
    const waitForContainerHealthy = vi.fn(async (handle) => {
      const abandoned = handle.inspect().catch(() => undefined);
      await handle.inspect();
      failAbandoned(serverError());
      await abandoned;
      throw new Error('Health gate timed out');
    });

    await reconcile(daemon, pendingOperation(), createExecutor({ waitForContainerHealthy }));

    expectRestored(daemon);
  });

  test('a poll given up on earlier that answers late does not hide the latest failure', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: running('starting') }));
    let answerAbandoned!: () => void;
    let reads = 0;
    const real = daemon.getContainer;
    daemon.getContainer = (ref: string) => {
      const handle = real(ref);
      if (ref !== 'new-id') {
        return handle;
      }
      return {
        ...handle,
        inspect: async () => {
          reads += 1;
          if (reads === 1) {
            await new Promise<void>((resolve) => {
              answerAbandoned = resolve;
            });
          } else if (reads === 2) {
            throw serverError();
          }
          return handle.inspect();
        },
      };
    };
    const waitForContainerHealthy = vi.fn(async (handle) => {
      const abandoned = handle.inspect();
      await handle.inspect().catch(() => undefined);
      answerAbandoned();
      await abandoned;
      throw new Error('Health gate timed out');
    });

    const { outcome } = await reconcile(
      daemon,
      pendingOperation(),
      createExecutor({ waitForContainerHealthy }),
    );

    expect(outcome).toBe('deferred');
    expectUntouched(daemon);
  });

  test('records the rollback of the container the operation was opened for', async () => {
    const attempted = { ...container, result: { tag: '1.0.1' } };
    const daemon = createDaemon(oldContainer(), replacement({ state: running('unhealthy') }));

    const { executor } = await reconcile(daemon, pendingOperation({ container: attempted }));

    expect(executor.persistRollbackState).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'store-id' }),
      'rolled-back',
      {
        reason: '',
        lastError: 'the replacement is unhealthy',
        attempted,
      },
    );
  });

  test('never removes a container that took the name while the health gate ran', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: running('starting') }));
    const executor = createExecutor({
      waitForContainerHealthy: vi.fn(async () => {
        daemon.all.delete('new-id');
        daemon.all.set('user-id', replacement({ id: 'user-id' }));
        throw new Error('Health gate failed');
      }),
    });

    await reconcile(daemon, pendingOperation(), executor);

    expect(daemon.find('user-id')).toMatchObject({ name: 'web', state: { Running: true } });
    expect(daemon.calls).not.toContain('remove user-id');
  });

  test('reports an incomplete cleanup when the old container cannot be removed', async () => {
    const daemon = createDaemon(
      oldContainer({ errors: { remove: [new Error('conflict')] } }),
      replacement(),
    );

    const { executor } = await reconcile(daemon);

    expect(terminalPatch()).toMatchObject({ status: 'succeeded' });
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        details: 'Detected stale renamed container web-old-1, cleanup incomplete',
      }),
    );
  });
});

describe('restoring during recovery', () => {
  const restoring = () => pendingOperation({ phase: 'rollback-started' });

  test('carries on when the replacement cannot be stopped but can be removed', async () => {
    const daemon = createDaemon(
      oldContainer(),
      replacement({ errors: { stop: [new Error('stop failed')] } }),
    );

    const { log } = await reconcile(daemon, restoring());

    expectRestored(daemon);
    expect(log.warn).toHaveBeenCalledWith(
      'Failed to stop replacement container web during recovery (stop failed)',
    );
  });

  test('carries on when the replacement is already gone at removal', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ errors: { remove: [notFound()] } }));
    const executor = createExecutor();
    const getContainer = daemon.getContainer;
    daemon.getContainer = (ref: string) => {
      const handle = getContainer(ref);
      return {
        ...handle,
        remove: async () => {
          daemon.all.delete('new-id');
          throw notFound();
        },
      };
    };

    await reconcile(daemon, restoring(), executor);

    expectRestored(daemon);
  });

  test.each([
    ['the replacement cannot be removed', {}, { errors: { remove: [new Error('busy')] } }, 'busy'],
    ['the old name cannot be restored', { errors: { rename: [new Error('taken')] } }, {}, 'taken'],
    ['the old container cannot be started', { errors: { start: [new Error('no')] } }, {}, 'no'],
  ])('fails the recovery when %s', async (_name, old, active, message) => {
    const daemon = createDaemon(oldContainer(old), replacement(active));

    const { executor } = await reconcile(daemon, restoring());

    expect(daemon.find('old-id')).toBeDefined();
    expect(mockMarkOperationTerminal).toHaveBeenCalledTimes(1);
    expect(terminalPatch()).toMatchObject({
      status: 'failed',
      phase: 'recovery-failed',
      lastError: message,
    });
    expect(executor.persistRollbackState).not.toHaveBeenCalled();
  });

  test('accepts an old container that was already started', async () => {
    const daemon = createDaemon(
      oldContainer({
        errors: { start: [Object.assign(new Error('not modified'), { statusCode: 304 })] },
      }),
      replacement(),
    );
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      daemon.find('old-id')!.state = running();
    });

    await reconcile(daemon, restoring(), executor);

    expectRestored(daemon);
  });

  test('fails the recovery when a stop still in flight lands after the start', async () => {
    const daemon = createDaemon(oldContainer({ state: running() }), replacement());
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      daemon.find('old-id')!.state = exited();
    });

    await reconcile(daemon, restoring(), executor);

    expect(terminalPatch()).toMatchObject({
      status: 'failed',
      lastError: 'Container web exited within 2000ms of start (status: exited)',
    });
  });

  test('starts the old container again when a stop still in flight takes it down', async () => {
    const daemon = createDaemon(oldContainer({ state: running() }), replacement());
    const executor = createExecutor();
    executor.sleep = vi.fn().mockImplementationOnce(async () => {
      daemon.find('old-id')!.state = exited();
    });

    await reconcile(daemon, restoring(), executor);

    expectRestored(daemon);
    expect(daemon.calls).toContain('start old-id');
  });

  test('decides nothing when the liveness check of the old container went unanswered', async () => {
    const daemon = createDaemon(
      oldContainer({
        errors: {
          inspect: [
            undefined,
            undefined,
            undefined,
            Object.assign(new Error('gateway timeout'), { statusCode: 504 }),
          ],
        },
      }),
      replacement(),
    );

    const { outcome } = await reconcile(daemon, restoring());

    expect(outcome).toBe('deferred');
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('fails the recovery when the old container keeps restarting', async () => {
    const daemon = createDaemon(oldContainer({ restarts: 3 }), replacement());
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      daemon.find('old-id')!.restarts! += 1;
    });

    await reconcile(daemon, restoring(), executor);

    expect(terminalPatch()).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('is restarting repeatedly after start'),
    });
  });

  test('does not hold earlier restarts against the old container', async () => {
    const daemon = createDaemon(oldContainer({ restarts: 3 }), replacement());

    const { executor } = await reconcile(daemon, restoring());

    expectRestored(daemon);
    expect(executor.sleep).toHaveBeenCalledTimes(1);
  });

  test('fails the recovery when the old container is between restarts at the last look', async () => {
    const daemon = createDaemon(
      // Only the inspect after the wait fails, which the liveness check tolerates.
      oldContainer({ errors: { inspect: [undefined, undefined, undefined, serverError()] } }),
      replacement(),
    );
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      daemon.find('old-id')!.state = { Status: 'restarting', Running: true, Restarting: true };
    });

    await reconcile(daemon, restoring(), executor);

    expect(terminalPatch()).toMatchObject({
      status: 'failed',
      lastError: 'Previous container web is not running after the rollback',
    });
  });

  test('only waits for a stop in flight when the liveness check is turned off', async () => {
    const daemon = createDaemon(oldContainer({ restarts: 3 }), replacement());
    const executor = createExecutor();
    executor.postStartLivenessGraceMs = 0;
    executor.sleep = vi.fn(async () => {
      daemon.find('old-id')!.restarts! += 1;
    });

    await reconcile(daemon, restoring(), executor);

    expectRestored(daemon);
    expect(executor.sleep).toHaveBeenCalledExactlyOnceWith(2_000);
  });
});

describe('recovery with only the renamed container', () => {
  test('starts the old container although its stop was never confirmed', async () => {
    const daemon = createDaemon(oldContainer());

    await reconcile(daemon, pendingOperation({ phase: 'new-created', oldContainerStopped: false }));

    expect(daemon.calls).toEqual(['rename old-id', 'start old-id']);
    expect(terminalPatch()).toMatchObject({ status: 'rolled-back' });
  });

  test('does not start an old container that is still running', async () => {
    const daemon = createDaemon(oldContainer({ state: running() }));

    const { executor } = await reconcile(daemon, pendingOperation({ phase: 'renamed' }));

    expect(daemon.calls).toEqual(['rename old-id']);
    expect(executor.sleep).toHaveBeenCalledWith(2_000);
    expect(terminalPatch()).toMatchObject({ status: 'rolled-back' });
  });

  test('is not rolled back when the old container is not running afterwards', async () => {
    const daemon = createDaemon(oldContainer());
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      daemon.find('old-id')!.state = exited();
    });

    await reconcile(daemon, pendingOperation({ phase: 'old-stopped' }), executor);

    expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'recovery-failed' });
  });
});

describe('recovery with only the old container back under its name', () => {
  const restored = (overrides = {}) => createDaemon(oldContainer({ name: 'web', ...overrides }));

  test('starts it when a failed rollback left it stopped', async () => {
    const daemon = restored();

    await reconcile(daemon, pendingOperation({ phase: 'rollback-deferred' }));

    expect(daemon.calls).toEqual(['start old-id']);
    expect(terminalPatch()).toMatchObject({ status: 'rolled-back', phase: 'recovered-rollback' });
  });

  test('fails when it cannot be started', async () => {
    const daemon = restored({ errors: { start: [new Error('no')] } });

    await reconcile(daemon, pendingOperation({ phase: 'rollback-started' }));

    expect(terminalPatch()).toMatchObject({ status: 'failed', lastError: 'no' });
  });

  test('reports a rollback of a stopped container without starting it', async () => {
    const daemon = restored();

    await reconcile(
      daemon,
      pendingOperation({ phase: 'rollback-started', oldContainerWasRunning: false }),
    );

    expect(daemon.calls).toEqual([]);
    expect(terminalPatch()).toMatchObject({ status: 'rolled-back' });
  });

  test.each([
    ['is running', { state: running() }],
    ['is stopped', {}],
  ])('leaves an original the update never stopped alone when it %s', async (_name, old) => {
    const daemon = restored(old);

    await reconcile(daemon, pendingOperation({ phase: 'prepare' }));

    expect(daemon.calls).toEqual([]);
    expect(terminalPatch()).toMatchObject({ rollbackReason: 'original_container_intact' });
  });
});

describe('rollback after the stop of the old container was attempted', () => {
  function setup(
    old: Partial<FakeContainer> = {},
    stopContainer = vi.fn(async (handle) => {
      // The daemon stops the container; the response is lost.
      await handle.stop();
      throw new Error('socket hang up');
    }),
  ) {
    const daemon = createDaemon(oldContainer({ name: 'web', state: running(), ...old }));
    const createContainer = vi.fn(async () => {
      daemon.all.set('new-id', replacement({ state: created() }));
      return daemon.getContainer('new-id');
    });
    const executor = createExecutor({
      stopContainer,
      createContainer,
      getCloneRuntimeConfigOptions: vi.fn(),
      scheduleDeferredReconciliation: undefined,
    });
    const run = (wasRunning = true) =>
      executor.execute(
        {
          dockerApi: daemon,
          auth: {},
          newImage: 'ghcr.io/acme/web:1.0.1',
          currentContainer: daemon.getContainer('old-id'),
          currentContainerSpec: { Name: '/web', Id: 'old-id', State: { Running: wasRunning } },
        },
        container,
        createLog(),
      );
    return { daemon, executor, run };
  }

  const expectOutcome = (status: string) =>
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-new',
      expect.objectContaining({ status }),
    );

  test('starts the old container before reporting it rolled back', async () => {
    const { daemon, executor, run } = setup();

    await expect(run()).rejects.toThrow('socket hang up');

    expect(daemon.find('old-id')).toMatchObject({ name: 'web', state: { Running: true } });
    expect(daemon.calls.at(-1)).toBe('start old-id');
    expect(executor.sleep).toHaveBeenCalledWith(2_000);
    expectOutcome('rolled-back');
  });

  test('does not start an old container the stop never reached', async () => {
    const { daemon, run } = setup({}, vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')));

    await expect(run()).rejects.toThrow('ECONNREFUSED');

    expect(daemon.calls).not.toContain('start old-id');
    expectOutcome('rolled-back');
  });

  test('fails the rollback when the old container stops after the start', async () => {
    const { daemon, executor, run } = setup();
    executor.sleep = vi.fn(async () => {
      daemon.find('old-id')!.state = exited();
    });

    await expect(run()).rejects.toThrow('socket hang up');

    expectOutcome('failed');
  });

  test('accepts an already started answer to the restart', async () => {
    const { daemon, run } = setup(
      {
        errors: {
          inspect: [serverError()],
          start: [Object.assign(new Error('not modified'), { statusCode: 304 })],
        },
      },
      vi.fn().mockRejectedValue(new Error('timeout')),
    );

    await expect(run()).rejects.toThrow('timeout');

    expect(daemon.calls).toContain('start old-id');
    expectOutcome('rolled-back');
  });

  test('fails the rollback when the old container cannot be inspected at all', async () => {
    const { run } = setup({ errors: { inspect: Array.from({ length: 4 }, serverError) } });

    await expect(run()).rejects.toThrow('socket hang up');

    expectOutcome('failed');
  });

  test('leaves a container that was not running stopped', async () => {
    const { daemon, executor, run } = setup({ state: exited() });
    executor.createContainer = vi.fn().mockRejectedValue(new Error('create failed'));

    await expect(run(false)).rejects.toThrow('create failed');

    expect(daemon.calls).not.toContain('start old-id');
    expectOutcome('rolled-back');
  });
});

const lostResponse = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
const bridgeTimeout = () =>
  Object.assign(new Error('Portwing Docker transport failed'), { statusCode: 504 });

describe('an unanswered start of the replacement', () => {
  const stoppedAfterGate = (overrides: Partial<FakeContainer>) =>
    createDaemon(oldContainer(), replacement({ state: exited(), ...overrides }));
  const gatePassed = () => pendingOperation({ phase: 'health-gate-passed' });

  test('keeps the replacement the daemon did start', async () => {
    const daemon = stoppedAfterGate({ lost: { start: [lostResponse()] } });

    await reconcile(daemon, gatePassed());

    expectWentForward(daemon);
    expect(daemon.calls).not.toContain('remove new-id');
  });

  test.each([
    ['the connection dropped', lostResponse()],
    ['the agent bridge timed out', bridgeTimeout()],
  ])('decides nothing when %s and it is not running', async (_name, error) => {
    const daemon = stoppedAfterGate({ errors: { start: [error] } });

    const { outcome } = await reconcile(daemon, gatePassed());

    expect(outcome).toBe('deferred');
    expect(daemon.calls).toEqual(['start new-id']);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('decides nothing when it cannot be inspected afterwards', async () => {
    const daemon = stoppedAfterGate({
      errors: { start: [serverError()], inspect: [undefined, serverError()] },
    });

    const { outcome } = await reconcile(daemon, gatePassed());

    expect(outcome).toBe('deferred');
    expect(daemon.calls).toEqual(['start new-id']);
  });

  test('restores when it is gone afterwards', async () => {
    const daemon = stoppedAfterGate({
      errors: { start: [lostResponse()], inspect: [undefined, notFound()] },
    });

    await reconcile(daemon, gatePassed());

    expect(terminalPatch()).toMatchObject({ status: 'rolled-back' });
  });
});

describe('recovery acts only on the containers it checked', () => {
  test('leaves a container that took the temporary name during the liveness wait', async () => {
    const daemon = createDaemon(oldContainer(), replacement());
    const executor = createExecutor();
    executor.sleep = vi.fn(async () => {
      daemon.find('old-id')!.name = 'moved-aside';
      daemon.all.set('intruder-id', oldContainer({ id: 'intruder-id', state: running() }));
    });

    await reconcile(daemon, pendingOperation(), executor);

    expect(daemon.calls).toEqual(['remove old-id']);
    expect(daemon.find('intruder-id')).toMatchObject({ name: 'web-old-1' });
  });

  test('touches nothing when only a stranger holds the temporary name', async () => {
    const daemon = createDaemon(oldContainer({ id: 'stranger-id' }));

    await reconcile(daemon, pendingOperation());

    expect(daemon.calls).toEqual([]);
    expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'recovery-failed' });
    expect(terminalPatch().lastError).toContain('stranger-id');
  });

  test.each([
    ['renamed', running()],
    ['new-created', running()],
    ['renamed', exited()],
  ])(
    'does not take a container somebody started for its own unrecorded replacement (%s)',
    async (phase, state) => {
      const daemon = createDaemon(oldContainer({ state: running() }), replacement({ state }));

      await reconcile(daemon, pendingOperation({ phase, newContainerId: undefined }));

      expect(daemon.calls).toEqual([]);
      expect(terminalPatch().lastError).toContain('neither was changed');
    },
  );

  test('still restores over an unrecorded replacement that was never started', async () => {
    const daemon = createDaemon(
      oldContainer({ state: running() }),
      replacement({ state: created() }),
    );

    await reconcile(daemon, pendingOperation({ phase: 'renamed', newContainerId: undefined }));

    expectRestored(daemon);
  });

  test('accepts a started unrecorded replacement of a container that was stopped', async () => {
    const daemon = createDaemon(oldContainer(), replacement());

    await reconcile(
      daemon,
      pendingOperation({
        phase: 'new-created',
        newContainerId: undefined,
        oldContainerWasRunning: false,
      }),
    );

    expectWentForward(daemon);
  });
});

describe('reconciliation scheduled for one operation', () => {
  const reconcileById = async (daemon: ReturnType<typeof createDaemon>) => {
    const executor = createExecutor();
    await executor.reconcileInProgressContainerUpdateOperation(
      daemon,
      container,
      createLog(),
      'op-1',
    );
    return executor;
  };

  test.each([
    ['is gone', undefined],
    ['has ended', { ...pendingOperation(), status: 'expired' }],
  ])('does nothing when the operation %s', async (_name, operation) => {
    const daemon = createDaemon(oldContainer(), replacement({ state: created() }));
    mockGetOperationById.mockReturnValue(operation);
    // A newer update of the same container is in flight.
    mockGetInProgressOperationByContainerId.mockReturnValue(
      pendingOperation({ id: 'op-2', phase: 'new-created' }),
    );

    await reconcileById(daemon);

    expect(daemon.calls).toEqual([]);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    expect(mockGetInProgressOperationByContainerId).not.toHaveBeenCalled();
  });

  test('reconciles that operation and no other', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: running('healthy') }));
    mockGetOperationById.mockReturnValue({ ...pendingOperation(), status: 'in-progress' });

    await reconcileById(daemon);

    expect(mockGetOperationById).toHaveBeenCalledWith('op-1');
    expectWentForward(daemon);
  });
});

describe('recovery with only the replacement', () => {
  const alone = (overrides: Partial<FakeContainer> = {}) => createDaemon(replacement(overrides));

  const expectKept = (daemon: ReturnType<typeof createDaemon>, reason: string) => {
    expect(daemon.find('new-id')).toMatchObject({ name: 'web' });
    expect(daemon.calls).not.toContain('remove new-id');
    expect(terminalPatch()).toMatchObject({ status: 'failed', phase: 'recovery-failed' });
    expect(terminalPatch().lastError).toContain(reason);
  };

  const expectAccepted = () =>
    expect(terminalPatch()).toMatchObject({ status: 'succeeded', phase: 'recovered-active' });

  test.each(['new-created', 'old-stopped', 'health-gate-passed'])(
    'starts a prepared replacement left stopped in phase %s',
    async (phase) => {
      const daemon = alone({ state: created() });

      await reconcile(daemon, pendingOperation({ phase }));

      expect(daemon.calls).toEqual(['start new-id']);
      expectAccepted();
    },
  );

  test('waits for the health gate after starting an unverified replacement', async () => {
    const daemon = alone({ state: { ...created(), Health: { Status: 'starting' } } });
    const executor = createExecutor({ hasHealthcheckConfigured: () => true });

    await reconcile(daemon, pendingOperation({ phase: 'old-stopped' }), executor);

    expect(executor.waitForContainerHealthy).toHaveBeenCalled();
    expectAccepted();
  });

  test('decides nothing when the started replacement cannot be inspected', async () => {
    const daemon = alone({
      state: created(),
      errors: { inspect: [undefined, serverError()] },
    });

    const { outcome } = await reconcile(daemon, pendingOperation({ phase: 'old-stopped' }));

    expect(outcome).toBe('deferred');
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('fails when the started replacement is gone', async () => {
    const daemon = alone({ state: created(), errors: { inspect: [undefined, notFound()] } });

    await reconcile(daemon, pendingOperation({ phase: 'old-stopped' }));

    expectKept(daemon, 'gone');
  });

  test('decides nothing when the start went unanswered', async () => {
    const daemon = alone({ state: created(), errors: { start: [lostResponse()] } });

    const { outcome } = await reconcile(daemon, pendingOperation({ phase: 'old-stopped' }));

    expect(outcome).toBe('deferred');
  });

  test('fails when the daemon refuses to start it', async () => {
    const daemon = alone({ state: created(), errors: { start: [serverError()] } });

    await reconcile(daemon, pendingOperation({ phase: 'old-stopped' }));

    expectKept(daemon, 'could not be started');
  });

  test.each([
    ['renamed', created()],
    ['new-started', exited()],
    ['health-gate', exited()],
  ])('does not report success for a replacement down in phase %s', async (phase, state) => {
    const daemon = alone({ state });

    await reconcile(daemon, pendingOperation({ phase }));

    expect(daemon.calls).toEqual([]);
    expectKept(daemon, 'not running');
  });

  test('fails an unhealthy replacement', async () => {
    const daemon = alone({ state: running('unhealthy') });

    await reconcile(daemon, pendingOperation({ phase: 'health-gate' }));

    expectKept(daemon, 'unhealthy');
  });

  test('names each network sharer left behind with an unhealthy replacement', async () => {
    const oldId = 'a'.repeat(64);
    const daemon = alone({ state: running('unhealthy') });
    const listContainers = vi.fn().mockResolvedValue([
      { Id: 'sidecar-id', Names: ['/sidecar'], HostConfig: { NetworkMode: `container:${oldId}` } },
      {
        Id: 'metrics-id',
        Names: ['/metrics'],
        HostConfig: { NetworkMode: `container:${oldId.slice(0, 12)}` },
      },
      { Id: 'logger-id', Names: ['/logger'], HostConfig: { PidMode: `container:${oldId}` } },
      { Id: 'worker-id', Names: ['/worker'], HostConfig: { NetworkMode: 'container:new-id' } },
      { Id: 'unknown-id', Names: ['/unknown'] },
      { Id: 'b'.repeat(64), HostConfig: { NetworkMode: `container:${oldId}` } },
      { Id: 'c'.repeat(64), Names: [], HostConfig: { NetworkMode: `container:${oldId}` } },
    ]);
    const dockerApi = { ...daemon, listContainers };

    await reconcile(dockerApi, pendingOperation({ phase: 'health-gate', oldContainerId: oldId }));

    expectKept(daemon, 'unhealthy');
    expect(daemon.calls).toEqual([]);
    expect(terminalPatch().lastError).toMatch(
      /containers still referencing the old network namespace: sidecar, metrics, bbbbbbbbbbbb, cccccccccccc$/,
    );
    expect(listContainers).toHaveBeenCalledWith({ all: true });
  });

  test('does not look for network sharers without an old container ID', async () => {
    const daemon = alone({ state: running('unhealthy') });
    const listContainers = vi.fn();

    await reconcile(
      { ...daemon, listContainers },
      pendingOperation({ phase: 'health-gate', oldContainerId: undefined }),
    );

    expectKept(daemon, 'unhealthy');
    expect(listContainers).not.toHaveBeenCalled();
  });

  test('reports the unhealthy replacement when a network sharer listing stalls', async () => {
    const daemon = alone({ state: running('unhealthy') });
    const listContainers = vi.fn(() => new Promise<never>(() => {}));
    vi.useFakeTimers();
    try {
      const recovering = reconcile({ ...daemon, listContainers });
      await vi.advanceTimersByTimeAsync(30_000);
      await recovering;

      expectKept(daemon, 'unhealthy');
      expect(terminalPatch().lastError).not.toContain('old network namespace');
    } finally {
      vi.useRealTimers();
    }
  });

  test.each(['rollback-started', 'rollback-deferred'])(
    'does not report success for a failed update in phase %s',
    async (phase) => {
      const daemon = alone();

      const { executor } = await reconcile(
        daemon,
        pendingOperation({ phase, rollbackReason: 'health_gate_failed' }),
      );

      expectKept(daemon, 'the update had already failed');
      expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'error',
          reason: 'startup_reconcile_replacement_rejected',
        }),
      );
      expect(mockAnnounceRollbackOutcome).toHaveBeenCalledTimes(
        phase === 'rollback-deferred' ? 1 : 0,
      );
    },
  );

  test('accepts somebody else running the target image', async () => {
    const daemon = alone({ id: 'other-id' });

    await reconcile(daemon);

    expectAccepted();
  });

  test('never starts somebody else’s stopped container', async () => {
    const daemon = alone({ id: 'other-id', state: created() });

    await reconcile(daemon, pendingOperation({ phase: 'old-stopped' }));

    expect(daemon.calls).toEqual([]);
    expect(terminalPatch()).toMatchObject({ status: 'failed' });
  });

  test('keeps a created replacement of a container that was stopped', async () => {
    const daemon = alone({ state: created() });

    await reconcile(
      daemon,
      pendingOperation({ phase: 'new-created', oldContainerWasRunning: false }),
    );

    expect(daemon.calls).toEqual([]);
    expectAccepted();
  });
});

describe('a rollback result that is not known', () => {
  test('verifies a restarted old container after a crash during rollback', async () => {
    const daemon = createDaemon(oldContainer({ name: 'web', state: running() }));

    const { executor } = await reconcile(daemon, pendingOperation({ phase: 'rollback-started' }));

    expect(daemon.calls).toEqual([]);
    expect(executor.sleep).toHaveBeenCalledWith(2_000);
    expect(terminalPatch()).toMatchObject({ status: 'rolled-back', phase: 'recovered-rollback' });
  });

  test('records the rollback before changing anything', async () => {
    const daemon = createDaemon(oldContainer());

    await reconcile(daemon, pendingOperation({ phase: 'new-created' }));

    expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', { phase: 'rollback-started' });
  });

  test('still restores when the row can no longer be written', async () => {
    const daemon = createDaemon(oldContainer());
    mockUpdateOperation.mockImplementation(() => {
      throw new Error('terminal');
    });

    await reconcile(daemon, pendingOperation({ phase: 'new-created' }));

    expect(daemon.calls).toEqual(['rename old-id', 'start old-id']);
  });

  test('tries again when the restore goes unanswered', async () => {
    const daemon = createDaemon(oldContainer({ errors: { start: [bridgeTimeout()] } }));

    const { executor, outcome } = await reconcile(daemon, pendingOperation({ phase: 'renamed' }));

    expect(outcome).toBe('deferred');
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    expect(executor.scheduleDeferredReconciliation).toHaveBeenCalledWith('web', 'op-1', 10_000);
  });

  function failingStop(error: Error, old: Partial<FakeContainer> = {}, spec = {}) {
    const daemon = createDaemon(oldContainer({ name: 'web', state: running(), ...old }));
    const executor = createExecutor({
      // The request reaches the daemon, which is still shutting the container down.
      stopContainer: vi.fn().mockRejectedValue(error),
      createContainer: vi.fn(async () => {
        daemon.all.set('new-id', replacement({ state: created() }));
        return daemon.getContainer('new-id');
      }),
    });
    const run = () =>
      executor.execute(
        {
          dockerApi: daemon,
          auth: {},
          newImage: 'ghcr.io/acme/web:1.0.1',
          currentContainer: daemon.getContainer('old-id'),
          currentContainerSpec: {
            Name: '/web',
            Id: 'old-id',
            State: { Running: true },
            ...spec,
          },
        },
        container,
        createLog(),
      );
    return { daemon, executor, run };
  }

  test.each([
    ['a dropped connection', lostResponse, undefined, 20_000],
    ['an agent bridge timeout', bridgeTimeout, 60, 70_000],
    ['an unlimited grace period', bridgeTimeout, -1, 20_000],
  ])('keeps the rollback open after %s on the stop', async (_name, error, grace, delay) => {
    const { executor, run } = failingStop(
      error(),
      {},
      grace === undefined ? {} : { Config: { StopTimeout: grace } },
    );

    await expect(run()).rejects.toThrow();

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-new',
      expect.objectContaining({ status: 'in-progress', phase: 'rollback-deferred' }),
    );
    expect(executor.scheduleDeferredReconciliation).toHaveBeenCalledWith('web', 'op-new', delay);
    expect(executor.persistRollbackState).not.toHaveBeenCalled();
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'stop_old_failed_rollback_deferred' }),
    );
  });

  test('reports a refused stop as rolled back at once', async () => {
    const { run } = failingStop(serverError());

    await expect(run()).rejects.toThrow('server error');

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-new',
      expect.objectContaining({ status: 'rolled-back' }),
    );
  });

  test.each([
    ['rename', { rename: [undefined, bridgeTimeout()] }],
    ['start', { start: [bridgeTimeout()] }],
  ])('keeps the rollback open when the %s goes unanswered', async (_name, errors) => {
    const { daemon, run } = failingStop(serverError(), { errors });
    daemon.find('old-id')!.state = exited();

    await expect(run()).rejects.toThrow('server error');

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-new',
      expect.objectContaining({ phase: 'rollback-deferred' }),
    );
  });

  test('keeps the rollback open when a later step fails after an unanswered one', async () => {
    const { daemon, run } = failingStop(serverError(), {
      errors: { rename: [undefined, bridgeTimeout()], start: [serverError()] },
    });
    daemon.find('old-id')!.state = exited();

    await expect(run()).rejects.toThrow('server error');

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });
});

describe('a Docker API that stops answering', () => {
  const hang = () => new Promise<never>(() => {});

  afterEach(() => {
    vi.useRealTimers();
  });

  test('defers when the first lookup never answers', async () => {
    vi.useFakeTimers();
    const daemon = createDaemon(oldContainer(), replacement());
    daemon.getContainer = () => ({ inspect: hang }) as never;

    const result = reconcile(daemon);
    await vi.advanceTimersByTimeAsync(60_000);

    expect((await result).outcome).toBe('deferred');
  });

  test('defers when a health poll never answers', async () => {
    vi.useFakeTimers();
    const daemon = createDaemon(oldContainer(), replacement({ state: running('starting') }));
    const real = daemon.getContainer;
    let polls = 0;
    daemon.getContainer = (ref: string) => {
      const handle = real(ref);
      if (ref !== 'new-id') {
        return handle;
      }
      return {
        ...handle,
        inspect: () => {
          polls += 1;
          return hang();
        },
      };
    };
    const executor = createExecutor({
      hasHealthcheckConfigured: () => true,
      waitForContainerHealthy: vi.fn(async (handle) => {
        await handle.inspect();
      }),
    });

    const result = reconcile(daemon, pendingOperation({ phase: 'health-gate' }), executor);
    await vi.advanceTimersByTimeAsync(30_000);

    expect((await result).outcome).toBe('deferred');
    expect(polls).toBe(1);
    expect(daemon.calls).toEqual([]);
  });
});

describe('a new update after recovery restored the old container', () => {
  test('is built on the restored container', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: created() }));
    mockGetInProgressOperationByContainerId.mockReturnValue(
      pendingOperation({ phase: 'new-created' }),
    );
    const executor = createExecutor({
      createContainer: vi.fn(async () => {
        daemon.all.set('next-id', replacement({ id: 'next-id', state: created() }));
        return daemon.getContainer('next-id');
      }),
    });

    const updated = await executor.execute(
      {
        dockerApi: daemon,
        auth: {},
        newImage: 'ghcr.io/acme/web:1.0.1',
        currentContainer: daemon.getContainer('new-id'),
        currentContainerSpec: { Name: '/web', Id: 'new-id', State: { Running: false } },
      },
      container,
      createLog(),
    );

    expect(updated).toBe(true);
    expect(daemon.calls).toContain('stop old-id');
    expect(mockInsertOperation).toHaveBeenCalledWith(
      expect.objectContaining({ oldContainerId: 'old-id', oldContainerWasRunning: true }),
    );
  });
});

describe('a restored container that cannot be read back', () => {
  afterEach(() => vi.useRealTimers());

  test('fails the new update before anything is renamed', async () => {
    vi.useFakeTimers();
    const executor = createExecutor();
    vi.spyOn(executor, 'reconcileInProgressContainerUpdateOperation').mockResolvedValue('restored');
    const rename = vi.fn();

    const updated = executor.execute(
      {
        dockerApi: {
          getContainer: () => ({ inspect: () => new Promise<never>(() => {}), rename }),
        } as never,
        auth: {},
        newImage: 'ghcr.io/acme/web:1.0.1',
        currentContainer: { rename } as never,
        currentContainerSpec: { Name: '/web', Id: 'new-id', State: { Running: false } },
      },
      container,
      createLog(),
    );
    const refused = expect(updated).rejects.toThrow('did not answer within 30000ms');
    await vi.advanceTimersByTimeAsync(30_000);

    await refused;
    expect(rename).not.toHaveBeenCalled();
  });
});

describe('forward recovery and containers sharing the namespace', () => {
  const repairing = (result: string[] | Error = []) =>
    createExecutor({
      recreateSharedNamespaceDependents:
        result instanceof Error
          ? vi.fn().mockRejectedValue(result)
          : vi.fn().mockResolvedValue(result),
    });

  test.each([
    ['with the old container still there', [oldContainer(), replacement()]],
    ['with only the replacement left', [replacement()]],
  ])('recreates them %s', async (_name, containers) => {
    const daemon = createDaemon(...containers);
    const executor = repairing();

    await reconcile(daemon, pendingOperation({ phase: 'health-gate-passed' }), executor);

    expect(executor.recreateSharedNamespaceDependents).toHaveBeenCalledWith(
      daemon,
      'old-id',
      'web',
      expect.anything(),
      { container },
    );
    expect(terminalPatch()).toMatchObject({ status: 'succeeded' });
    expect(terminalPatch()).not.toHaveProperty('lastError');
  });

  test.each([
    ['with the old container still there', [oldContainer(), replacement()]],
    ['with only the replacement left', [replacement()]],
  ])('records the ones that failed %s', async (_name, containers) => {
    await reconcile(
      createDaemon(...containers),
      pendingOperation({ phase: 'health-gate-passed' }),
      repairing(['db: boom', 'cache: bust']),
    );

    expect(terminalPatch().lastError).toBe('dependents_recreate_failed: db: boom; cache: bust');
  });

  test('records the borrower failure when the old container cannot be removed', async () => {
    const daemon = createDaemon(
      oldContainer({ errors: { remove: [new Error('busy')] } }),
      replacement(),
    );

    await reconcile(
      daemon,
      pendingOperation({ phase: 'health-gate-passed' }),
      repairing(['db: boom']),
    );

    expect(terminalPatch().lastError).toBe('dependents_recreate_failed: db: boom');
  });

  test('still succeeds when the repair itself throws', async () => {
    await reconcile(
      createDaemon(oldContainer(), replacement()),
      pendingOperation({ phase: 'health-gate-passed' }),
      repairing(new Error('boom')),
    );

    expect(terminalPatch()).toMatchObject({ status: 'succeeded' });
  });

  test.each([
    ['the container was stopped', { oldContainerWasRunning: false }],
    ['no old id was recorded', { oldContainerId: undefined }],
  ])('skips the repair when %s', async (_name, pending) => {
    const executor = repairing();

    await reconcile(
      createDaemon(oldContainer(), replacement()),
      pendingOperation({ phase: 'health-gate-passed', ...pending }),
      executor,
    );

    expect(executor.recreateSharedNamespaceDependents).not.toHaveBeenCalled();
  });
});

describe('a restore during recovery and containers sharing the namespace', () => {
  const restoring = (failures: string[] = []) =>
    createExecutor({
      restartSharedNamespaceSharers: vi.fn().mockResolvedValue(failures),
    });
  const onlyTheOldContainer = () => createDaemon(oldContainer());

  test('restarts them once the previous container is back', async () => {
    const daemon = onlyTheOldContainer();
    const executor = restoring();

    await reconcile(daemon, pendingOperation({ phase: 'old-stopped' }), executor);

    expect(executor.restartSharedNamespaceSharers).toHaveBeenCalledWith(
      daemon,
      'old-id',
      'web',
      expect.anything(),
      { container },
    );
    expect(terminalPatch()).toMatchObject({ status: 'rolled-back' });
    expect(terminalPatch()).not.toHaveProperty('lastError');
  });

  test('records the ones that did not restart', async () => {
    await reconcile(
      onlyTheOldContainer(),
      pendingOperation({ phase: 'old-stopped', lastError: 'unhealthy' }),
      restoring(['Unable to restart app (x)']),
    );

    expect(terminalPatch()).toMatchObject({
      status: 'rolled-back',
      lastError: 'unhealthy; dependents_restart_failed: Unable to restart app (x)',
    });
  });

  test('records them alone when the update left no error of its own', async () => {
    await reconcile(
      onlyTheOldContainer(),
      pendingOperation({ phase: 'old-stopped' }),
      restoring(['Unable to restart app (x)']),
    );

    expect(terminalPatch().lastError).toBe('dependents_restart_failed: Unable to restart app (x)');
  });

  test.each([
    ['the container was stopped', { oldContainerWasRunning: false }],
    ['the target was a local build', { targetImage: `sha256:${'a'.repeat(64)}` }],
  ])('does not restart them when %s', async (_name, pending) => {
    const executor = restoring();

    await reconcile(
      onlyTheOldContainer(),
      pendingOperation({ phase: 'old-stopped', ...pending }),
      executor,
    );

    expect(executor.restartSharedNamespaceSharers).not.toHaveBeenCalled();
  });
});

describe('what recovery in the same process knows about sharers', () => {
  const record = { ownerStartedAt: 'then', sharers: new Map(), unrelated: new Set<string>() };
  const records = (executor: unknown) =>
    (executor as { deferredSharerRecords: Map<string, unknown> }).deferredSharerRecords;

  test.each([
    ['a restore', [oldContainer()], 'old-stopped', 'restartSharedNamespaceSharers'],
    [
      'a finished replacement',
      [oldContainer(), replacement()],
      'health-gate-passed',
      'recreateSharedNamespaceDependents',
    ],
  ])('hands it to %s and drops it', async (_name, containers, phase, method) => {
    const step = vi.fn().mockResolvedValue([]);
    const executor = createExecutor({ [method]: step });
    records(executor).set('op-1', record);

    await reconcile(createDaemon(...containers), pendingOperation({ phase }), executor);

    expect(step).toHaveBeenCalledWith(expect.anything(), 'old-id', 'web', expect.anything(), {
      container,
      record,
    });
    expect(records(executor).size).toBe(0);
  });
});

describe('recovery when the stop of the old container was never confirmed', () => {
  const unconfirmed = (phase = 'new-created') =>
    pendingOperation({ phase, oldContainerStopped: false });
  const stillRunning = (overrides: Partial<FakeContainer> = {}) =>
    createDaemon(
      oldContainer({ state: running(), ...overrides }),
      replacement({ state: created() }),
    );

  test.each(['new-created', 'rollback-started', 'rollback-deferred'])(
    'waits out the stop grace time once before settling a running container, phase %s',
    async (phase) => {
      const daemon = stillRunning();
      const pending = unconfirmed(phase);

      const { executor, outcome } = await reconcile(daemon, pending);

      expect(outcome).toBe('deferred');
      expect(daemon.calls).toEqual([]);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
      expect(executor.scheduleDeferredReconciliation).toHaveBeenCalledWith('web', 'op-1', 20_000);

      // The stop Docker was still carrying out.
      daemon.find('old-id')!.state = exited();
      await reconcile(daemon, pending, executor);

      expectRestored(daemon);
      expect(daemon.calls).toContain('start old-id');
      expect(executor.scheduleDeferredReconciliation).toHaveBeenCalledTimes(1);
    },
  );

  test('settles on the next look a container that is still running then', async () => {
    const daemon = stillRunning();
    const pending = unconfirmed();
    const { executor } = await reconcile(daemon, pending);

    await reconcile(daemon, pending, executor);

    expectRestored(daemon);
    expect(executor.scheduleDeferredReconciliation).toHaveBeenCalledTimes(1);
  });

  test('waits for the container’s own stop timeout', async () => {
    const { executor } = await reconcile(stillRunning({ stopTimeout: 120 }), unconfirmed());

    expect(executor.scheduleDeferredReconciliation).toHaveBeenCalledWith('web', 'op-1', 130_000);
  });

  test('goes on at once when the old container is not running', async () => {
    const daemon = stillRunning({ state: exited() });

    const { executor } = await reconcile(daemon, unconfirmed());

    expectRestored(daemon);
    expect(executor.scheduleDeferredReconciliation).not.toHaveBeenCalled();
  });

  test.each([
    ['no container', () => createDaemon()],
    ['only the replacement', () => createDaemon(replacement())],
  ])('goes on at once when it finds %s', async (_found, build) => {
    const { executor, outcome } = await reconcile(build(), unconfirmed());

    expect(outcome).not.toBe('deferred');
    expect(executor.scheduleDeferredReconciliation).not.toHaveBeenCalled();
  });

  test('settles at once with nothing to schedule a later look', async () => {
    const daemon = stillRunning();

    await reconcile(
      daemon,
      unconfirmed(),
      createExecutor({ scheduleDeferredReconciliation: undefined }),
    );

    expectRestored(daemon);
  });
});

describe('what a restore says about the new version', () => {
  test('does not block a cancelled update’s version', async () => {
    mockIsOperationCancelRequested.mockReturnValue(true);
    const daemon = createDaemon(oldContainer(), replacement());

    const { executor } = await reconcile(
      daemon,
      pendingOperation({ phase: 'rollback-started', rollbackReason: 'cancelled' }),
    );

    expectRestored(daemon);
    expect(executor.persistRollbackState).not.toHaveBeenCalled();
  });

  test('remembers a replacement that never started when the restore is put off', async () => {
    const daemon = createDaemon(
      oldContainer({
        errors: {
          start: [Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
        },
      }),
      replacement({ state: created() }),
    );
    const pending = pendingOperation({ phase: 'old-stopped' });
    // The row as the store holds it, patched by what recovery writes.
    mockUpdateOperation.mockImplementation((_id, patch) => Object.assign(pending, patch));
    const { outcome } = await reconcile(daemon, pending);
    expect(outcome).toBe('deferred');

    // A Drydock restart: nothing is left but the row.
    const { executor } = await reconcile(daemon, pending, createExecutor());

    expect(terminalPatch()).toMatchObject({ status: 'rolled-back' });
    expect(executor.persistRollbackState).not.toHaveBeenCalled();
  });

  test('records that the replacement never started before removing it', async () => {
    const daemon = createDaemon(oldContainer(), replacement({ state: created() }));
    mockUpdateOperation.mockImplementation(() => {
      daemon.calls.push('row written');
    });

    await reconcile(daemon, pendingOperation({ phase: 'old-stopped' }));

    expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', {
      phase: 'rollback-started',
      replacementNeverStarted: true,
    });
    expect(daemon.calls.indexOf('row written')).toBeLessThan(daemon.calls.indexOf('remove new-id'));
  });
});
