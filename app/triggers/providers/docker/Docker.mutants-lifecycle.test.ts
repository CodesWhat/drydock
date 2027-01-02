import {
  dockerHostKey,
  tryAcquireDockerHostCleanup,
} from '../../../updates/docker-host-activity.js';
import {
  buildContainerLockKey,
  getUpdateLockSnapshot,
  releaseRetainedSelfUpdateLifecycle,
} from '../../../updates/update-locks.js';
import {
  createTriggerContainer,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';
import { RetainSelfUpdateLifecycleError } from './SelfUpdateTransitionShared.js';

registerCommonDockerBeforeEach();
const { mockGetOperationById, mockMarkOperationTerminal, mockIsOperationCancelRequested } =
  getDockerTestMocks();

const originalExecutor = docker.updateLifecycleExecutor;
const originalPersistRollbackState = docker.containerUpdateExecutor.persistRollbackState;

afterEach(() => {
  docker.updateLifecycleExecutor = originalExecutor;
  docker.containerUpdateExecutor.persistRollbackState = originalPersistRollbackState;
});

function useRun(run: (container: { name: string }) => unknown) {
  const runner = vi.fn(async (container) => run(container));
  docker.updateLifecycleExecutor = { run: runner } as never;
  return runner;
}

const lifecycle = (container, options?, runtimeContext?) =>
  docker.runContainerUpdateLifecycle(container, runtimeContext, {
    selfUpdateClassification: 'none',
    ...options,
  } as never);

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('cleanup coordination', () => {
  test('waits for the same host before running the update pipeline', async () => {
    const target = createTriggerContainer({ name: 'target', agent: 'edge' });
    const peer = createTriggerContainer({ name: 'peer', watcher: 'another' });
    const finishCleanup = tryAcquireDockerHostCleanup(dockerHostKey(target.watcher, 'edge'))!;
    const classification = vi.spyOn(docker, 'classifySelfUpdate').mockResolvedValue('peer');
    const run = useRun(() => true);
    const pending = docker.trigger(target);
    try {
      await settle();
      expect(getUpdateLockSnapshot().held).not.toContain(buildContainerLockKey(target));
      expect(run).not.toHaveBeenCalled();
      await expect(docker.trigger(peer)).resolves.toBeUndefined();
      expect(run.mock.calls.map(([container]) => container.name)).toEqual(['peer']);
    } finally {
      finishCleanup();
      await pending;
      classification.mockRestore();
    }
    expect(run.mock.calls.map(([container]) => container.name)).toEqual(['peer', 'target']);
  });

  test('keeps cleanup out until the update pipeline is done handling failure', async () => {
    const target = createTriggerContainer();
    const key = dockerHostKey(target.watcher);
    const end = Promise.withResolvers<void>();
    const error = new Error('Update rolled back');
    const run = useRun(async () => {
      await end.promise;
      throw error;
    });
    const pending = expect(lifecycle(target)).rejects.toBe(error);
    try {
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(tryAcquireDockerHostCleanup(key)).toBeUndefined();
    } finally {
      end.resolve();
      await pending;
    }
    const finishCleanup = tryAcquireDockerHostCleanup(key);
    expect(finishCleanup).toBeTypeOf('function');
    finishCleanup?.();
  });
});

describe('lifecycle result handling', () => {
  test.each([
    ['a plain value', true, true],
    ['false', false, false],
    ['undefined', undefined, undefined],
    ['null', null, null],
    [
      'a non-boolean updated flag',
      { updated: 'yes', operationId: 'x' },
      { updated: 'yes', operationId: 'x' },
    ],
    ['a missing operation id', { updated: true }, { updated: true }],
    [
      'a numeric operation id',
      { updated: true, operationId: 5 },
      { updated: true, operationId: 5 },
    ],
  ])('%s passes through unchanged', async (_name, ran, expected) => {
    useRun(() => ran);
    await expect(lifecycle(createTriggerContainer())).resolves.toEqual(expected);
  });

  test('a self-update result reports its operation and resolves to the updated flag', async () => {
    useRun(() => ({ updated: true, operationId: 'peer-op' }));
    const onSelfUpdateOperationId = vi.fn();
    await expect(lifecycle(createTriggerContainer(), { onSelfUpdateOperationId })).resolves.toBe(
      true,
    );
    expect(onSelfUpdateOperationId).toHaveBeenCalledWith('peer-op', true);
    await expect(lifecycle(createTriggerContainer())).resolves.toBe(true);
  });

  test('a retained self-update failure reports its operation, with or without a callback', async () => {
    const failure = new RetainSelfUpdateLifecycleError('retained-op', 'save failed');
    useRun(() => {
      throw failure;
    });
    const onSelfUpdateOperationId = vi.fn();
    try {
      await expect(
        lifecycle(createTriggerContainer(), {
          selfUpdateClassification: 'current',
          onSelfUpdateOperationId,
        }),
      ).rejects.toBe(failure);
      expect(onSelfUpdateOperationId).toHaveBeenCalledWith('retained-op', true);
    } finally {
      releaseRetainedSelfUpdateLifecycle('retained-op');
    }

    try {
      await expect(
        lifecycle(createTriggerContainer(), { selfUpdateClassification: 'current' }),
      ).rejects.toBe(failure);
    } finally {
      releaseRetainedSelfUpdateLifecycle('retained-op');
    }

    vi.spyOn(docker, 'classifySelfUpdate').mockResolvedValue('current' as never);
    try {
      await expect(docker.runContainerUpdateLifecycle(createTriggerContainer())).rejects.toBe(
        failure,
      );
    } finally {
      releaseRetainedSelfUpdateLifecycle('retained-op');
    }
  });

  test('the classification is cleared afterwards, even when the update fails', async () => {
    const clear = vi.spyOn(docker.selfUpdateOrchestrator, 'clearSelfUpdateClassification');
    const container = createTriggerContainer();
    useRun(() => true);
    await lifecycle(container);
    expect(clear).toHaveBeenCalledWith(container);
    clear.mockClear();
    useRun(() => {
      throw new Error('boom');
    });
    await expect(lifecycle(container)).rejects.toThrow('boom');
    expect(clear).toHaveBeenCalledWith(container);
  });
});

describe('requested operation bookkeeping', () => {
  const runtimeContext = { operationId: 'op-1' };
  const run = (ran: unknown, container = createTriggerContainer()) => {
    useRun(() => ran);
    return lifecycle(container, undefined, runtimeContext);
  };

  test('a finished update closes its queued or in-progress operation', async () => {
    mockGetOperationById.mockReturnValue({ id: 'op-1', kind: 'update', status: 'queued' });
    await run(true);
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'succeeded',
      phase: 'succeeded',
    });
    mockMarkOperationTerminal.mockClear();
    mockGetOperationById.mockReturnValue({ id: 'op-1', kind: 'update', status: 'in-progress' });
    await run(undefined);
    expect(mockMarkOperationTerminal).toHaveBeenCalledTimes(1);
  });

  test('a declined update, a missing operation or a settled one is left alone', async () => {
    mockGetOperationById.mockReturnValue({ id: 'op-1', kind: 'update', status: 'in-progress' });
    await run(false);
    mockGetOperationById.mockReturnValue(undefined);
    await run(true);
    mockGetOperationById.mockReturnValue({
      id: 'op-1',
      kind: 'self-update',
      status: 'in-progress',
    });
    await run(true);
    mockGetOperationById.mockReturnValue({ id: 'op-1', kind: 'update', status: 'succeeded' });
    await run(true);
    mockGetOperationById.mockReturnValue({ id: 'op-1', kind: 'update', status: 'failed' });
    await run(true);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    // And with nothing requested there is nothing to look up.
    mockGetOperationById.mockClear();
    useRun(() => true);
    await lifecycle(createTriggerContainer());
    expect(mockGetOperationById).not.toHaveBeenCalled();
  });

  test('a rolled-back compose update records the rollback against the container that was updated', async () => {
    const persist = vi.fn();
    docker.containerUpdateExecutor.persistRollbackState = persist;
    const rollbackError = Object.assign(new Error('compose failed'), {
      composeRollbackOutcome: {
        status: 'rolled-back',
        rollbackReason: 'health',
        lastError: 'unhealthy',
      },
    });
    useRun(() => {
      throw rollbackError;
    });
    mockGetOperationById.mockReturnValue({
      id: 'op-1',
      kind: 'update',
      status: 'in-progress',
      containerId: '  ',
      container: { id: 'from-operation' },
    });
    await expect(
      lifecycle(createTriggerContainer({ id: 'from-container' }), undefined, runtimeContext),
    ).rejects.toBe(rollbackError);
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'rolled-back',
      phase: 'rolled-back',
      rollbackReason: 'health',
      lastError: 'unhealthy',
    });
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'from-operation' }),
      'rolled-back',
      {
        reason: 'health',
        lastError: 'unhealthy',
        attempted: expect.objectContaining({ id: 'from-container' }),
      },
    );

    persist.mockClear();
    mockGetOperationById.mockReturnValue({
      id: 'op-1',
      kind: 'update',
      status: 'in-progress',
      containerId: 7,
    });
    await expect(
      lifecycle(createTriggerContainer({ id: 'from-container' }), undefined, runtimeContext),
    ).rejects.toBe(rollbackError);
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'from-container' }),
      'rolled-back',
      expect.anything(),
    );

    persist.mockClear();
    const reasonless = Object.assign(new Error('compose failed'), {
      composeRollbackOutcome: { status: 'rolled-back' },
    });
    useRun(() => {
      throw reasonless;
    });
    mockGetOperationById.mockReturnValue({ id: 'op-1', kind: 'update', status: 'in-progress' });
    await expect(
      lifecycle(createTriggerContainer({ id: 'from-container' }), undefined, runtimeContext),
    ).rejects.toBe(reasonless);
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'from-container' }),
      'rolled-back',
      {
        reason: '',
        lastError: 'compose failed',
        attempted: expect.objectContaining({ id: 'from-container' }),
      },
    );
  });

  test('a failure that is not an error object is still recorded against the operation', async () => {
    useRun(() => {
      throw 'plain failure';
    });
    mockGetOperationById.mockReturnValue({ id: 'op-1', kind: 'update', status: 'in-progress' });
    await expect(lifecycle(createTriggerContainer(), undefined, runtimeContext)).rejects.toBe(
      'plain failure',
    );
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({ status: 'failed', phase: 'failed' }),
    );
  });

  test('nothing is persisted when no container id can be found for the rollback', async () => {
    const persist = vi.fn();
    docker.containerUpdateExecutor.persistRollbackState = persist;
    const rollbackError = Object.assign(new Error('compose failed'), {
      composeRollbackOutcome: { status: 'rolled-back' },
    });
    useRun(() => {
      throw rollbackError;
    });
    mockGetOperationById.mockReturnValue({ id: 'op-1', kind: 'update', status: 'in-progress' });
    await expect(
      lifecycle(createTriggerContainer({ id: undefined }), undefined, runtimeContext),
    ).rejects.toBe(rollbackError);
    expect(persist).not.toHaveBeenCalled();
  });
});

describe('update scheduling', () => {
  function blockingRun() {
    const started: string[] = [];
    const gates: Array<() => void> = [];
    useRun(
      (container) =>
        new Promise<void>((resolve) => {
          started.push(container.name);
          gates.push(resolve);
        }),
    );
    return { started, release: () => gates.splice(0).forEach((gate) => gate()) };
  }

  test('updates of different containers share the lifecycle and run together', async () => {
    const { started, release } = blockingRun();
    const first = lifecycle(createTriggerContainer({ name: 'a' }));
    const second = lifecycle(createTriggerContainer({ name: 'b' }));
    await settle();
    expect(started).toEqual(['a', 'b']);
    release();
    await Promise.all([first, second]);
  });

  test('updates of the same container run one after the other', async () => {
    const { started, release } = blockingRun();
    const first = lifecycle(createTriggerContainer({ name: 'a' }));
    const second = lifecycle(createTriggerContainer({ name: 'a' }));
    await settle();
    expect(started).toEqual(['a']);
    release();
    await settle();
    expect(started).toEqual(['a', 'a']);
    release();
    await Promise.all([first, second]);
  });

  test('a caller that already holds the lifecycle is not blocked by it', async () => {
    const { started, release } = blockingRun();
    const first = lifecycle(createTriggerContainer({ name: 'a' }));
    const second = lifecycle(createTriggerContainer({ name: 'a' }), {
      lifecycleAlreadyAcquired: true,
    });
    await settle();
    expect(started).toEqual(['a', 'a']);
    release();
    await Promise.all([first, second]);
  });

  test('an update cancelled while it waited for a permit never runs', async () => {
    const runner = useRun(() => true);
    mockIsOperationCancelRequested.mockReturnValue(true);
    await docker.trigger(createTriggerContainer(), { operationId: 'op-1' });
    expect(runner).not.toHaveBeenCalled();
    mockIsOperationCancelRequested.mockReturnValue(false);
    await docker.trigger(createTriggerContainer(), { operationId: 'op-1' });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  test('a batch passes its runtime context to every container only when it has one', async () => {
    const trigger = vi.spyOn(docker, 'trigger').mockResolvedValue(undefined as never);
    const a = createTriggerContainer({ name: 'a' });
    const b = createTriggerContainer({ name: 'b' });
    await docker.triggerBatch([a, b]);
    expect(trigger.mock.calls).toEqual([[a], [b]]);
    trigger.mockClear();
    const context = { operationId: 'op-1' };
    await docker.triggerBatch([a], context);
    expect(trigger.mock.calls).toEqual([[a, context]]);
  });
});
