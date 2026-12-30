import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const {
  mockGetInProgressOperationByContainerIdentity,
  mockGetInProgressOperationByContainerId,
  mockGetOperationById,
  mockInsertOperation,
  mockReopenTerminalOperation,
  mockUpdateOperation,
  mockMarkOperationTerminal,
  mockGetActiveOperationByContainerIdentity,
  mockGetActiveOperationByContainerId,
  mockIsOperationCancelRequested,
  mockGetRecentTerminalSucceededOperationByContainerIdentity,
  mockHasOtherActiveOperationByContainerIdentity,
  MockOperationCancelledError,
  mockStartHealthGateHeartbeat,
  mockCancelHeartbeat,
} = vi.hoisted(() => {
  class MockOperationCancelledError extends Error {
    readonly operationId: string;

    constructor(operationId: string) {
      super('Cancelled by operator');
      this.name = 'OperationCancelledError';
      this.operationId = operationId;
    }
  }
  const mockCancelHeartbeat = vi.fn();
  return {
    mockGetInProgressOperationByContainerIdentity: vi.fn(),
    mockGetInProgressOperationByContainerId: vi.fn(),
    mockGetOperationById: vi.fn(),
    mockInsertOperation: vi.fn(),
    mockReopenTerminalOperation: vi.fn(),
    mockUpdateOperation: vi.fn(),
    mockMarkOperationTerminal: vi.fn(),
    mockGetActiveOperationByContainerIdentity: vi.fn(),
    mockGetActiveOperationByContainerId: vi.fn(),
    mockIsOperationCancelRequested: vi.fn(),
    mockGetRecentTerminalSucceededOperationByContainerIdentity: vi.fn(),
    mockHasOtherActiveOperationByContainerIdentity: vi.fn(),
    MockOperationCancelledError,
    mockStartHealthGateHeartbeat: vi.fn(),
    mockCancelHeartbeat,
  };
});

vi.mock('../../../store/update-operation.js', () => ({
  getInProgressOperationByContainerIdentity: mockGetInProgressOperationByContainerIdentity,
  getInProgressOperationByContainerId: mockGetInProgressOperationByContainerId,
  getOperationById: mockGetOperationById,
  insertOperation: mockInsertOperation,
  reopenTerminalOperation: mockReopenTerminalOperation,
  updateOperation: mockUpdateOperation,
  markOperationTerminal: mockMarkOperationTerminal,
  getActiveOperationByContainerIdentity: mockGetActiveOperationByContainerIdentity,
  getActiveOperationByContainerId: mockGetActiveOperationByContainerId,
  isOperationCancelRequested: mockIsOperationCancelRequested,
  getRecentTerminalSucceededOperationByContainerIdentity:
    mockGetRecentTerminalSucceededOperationByContainerIdentity,
  hasOtherActiveOperationByContainerIdentity: mockHasOtherActiveOperationByContainerIdentity,
  OperationCancelledError: MockOperationCancelledError,
}));

vi.mock('../../../updates/health-gate-heartbeat.js', () => ({
  startHealthGateHeartbeat: mockStartHealthGateHeartbeat,
  HEALTH_GATE_HEARTBEAT_MS: 10_000,
}));

import ContainerUpdateExecutor from './ContainerUpdateExecutor.js';

const FROZEN_NOW = 1_700_000_000_000;
const TEMP_NAME = `web-old-${FROZEN_NOW}`;

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'container-id',
    name: 'web',
    image: {
      name: 'ghcr.io/acme/web',
      tag: { value: '1.0.0' },
    },
    updateKind: {
      localValue: '1.0.0',
      remoteValue: '1.0.1',
    },
    ...overrides,
  };
}

function createSpec(overrides: Record<string, unknown> = {}) {
  return {
    Name: '/web',
    Id: 'old-container-id',
    State: { Running: false },
    HostConfig: { AutoRemove: false },
    Config: { Image: 'ghcr.io/acme/web:1.0.0' },
    ...overrides,
  };
}

function createNewContainer(overrides: Record<string, unknown> = {}) {
  return {
    inspect: vi.fn().mockResolvedValue({ Id: 'new-container-id', State: { Running: true } }),
    stop: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createContext(specOverrides: Record<string, unknown> = {}) {
  return {
    dockerApi: { getContainer: vi.fn() },
    auth: { username: 'bot', password: 'placeholder' },
    newImage: 'ghcr.io/acme/web:1.0.1',
    currentContainer: {
      rename: vi.fn().mockResolvedValue(undefined),
      // Stopped when the rollback looks, running once it has been started again.
      inspect: vi
        .fn()
        .mockResolvedValueOnce({ State: { Running: false } })
        .mockResolvedValue({ State: { Running: true } }),
    },
    currentContainerSpec: createSpec(specOverrides),
  };
}

function createLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

function createExecutor(overrides: Record<string, unknown> = {}) {
  const executor = new ContainerUpdateExecutor({
    getConfiguration: () => ({ dryrun: false }),
    getTriggerId: vi.fn(() => 'docker.update'),
    getRollbackConfig: vi.fn(() => ({ autoRollback: false })),
    stopContainer: vi.fn().mockResolvedValue(undefined),
    waitContainerRemoved: vi.fn().mockResolvedValue(undefined),
    removeContainer: vi.fn().mockResolvedValue(undefined),
    createContainer: vi.fn(),
    startContainer: vi.fn().mockResolvedValue(undefined),
    pullImage: vi.fn().mockResolvedValue(undefined),
    cloneContainer: vi.fn(() => ({ cloned: true })),
    getCloneRuntimeConfigOptions: vi.fn().mockResolvedValue({ runtime: true }),
    isContainerNotFoundError: vi.fn(() => false),
    recordRollbackTelemetry: vi.fn(),
    buildRuntimeConfigCompatibilityError: vi.fn(() => undefined),
    hasHealthcheckConfigured: vi.fn(() => false),
    waitForContainerHealthy: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as never) as any;
  executor.postStartLivenessGraceMs = 0;
  executor.sleep = vi.fn().mockResolvedValue(undefined);
  return executor;
}

/** A running container whose replacement is created by a stubbed createContainer. */
function setupRunning(
  specOverrides: Record<string, unknown> = {},
  deps: Record<string, unknown> = {},
  newContainerOverrides: Record<string, unknown> = {},
) {
  const context = createContext({ State: { Running: true }, ...specOverrides });
  const newContainer = createNewContainer(newContainerOverrides);
  const executor = createExecutor({
    createContainer: vi.fn().mockResolvedValue(newContainer),
    ...deps,
  });
  return { context, newContainer, executor, log: createLog() };
}

function phasePatches(): unknown[] {
  return mockUpdateOperation.mock.calls.map(([, patch]) => patch);
}

function terminalPayload(): Record<string, unknown> {
  const calls = mockMarkOperationTerminal.mock.calls;
  return calls[calls.length - 1][1];
}

beforeEach(() => {
  vi.resetAllMocks();
  mockInsertOperation.mockReturnValue({ id: 'op-1' });
  mockReopenTerminalOperation.mockReturnValue({ id: 'op-1' });
  mockIsOperationCancelRequested.mockReturnValue(false);
  mockStartHealthGateHeartbeat.mockReturnValue(mockCancelHeartbeat);
  mockHasOtherActiveOperationByContainerIdentity.mockReturnValue(false);
  vi.spyOn(Date, 'now').mockReturnValue(FROZEN_NOW);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('inspectContainerByIdentifier without a logger', () => {
  test('a failing inspect of a live container reports it as unknown instead of throwing', async () => {
    const executor = createExecutor();
    const dockerApi = {
      getContainer: vi.fn(() => ({ inspect: vi.fn().mockRejectedValue(new Error('boom')) })),
    };

    await expect(executor.inspectContainerByIdentifier(dockerApi, 'web')).resolves.toEqual({
      unknownError: 'boom',
    });
  });
});

describe('stopAndRemoveContainerBestEffort', () => {
  test('a missing container is reported as not removed without any warning', async () => {
    const executor = createExecutor();
    const log = createLog();
    vi.spyOn(executor, 'inspectContainerByIdentifier').mockResolvedValueOnce(undefined);

    await expect(executor.stopAndRemoveContainerBestEffort({}, 'temp', log)).resolves.toBe(false);

    expect(log.warn).not.toHaveBeenCalled();
  });

  test.each([
    ['a stopped container', { State: { Running: false } }],
    ['no inspection at all', undefined],
    ['an inspection without State', {}],
  ])('does not stop %s but still removes it', async (_name, inspection) => {
    const executor = createExecutor();
    const log = createLog();
    const container = {
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(executor, 'inspectContainerByIdentifier').mockResolvedValueOnce({
      container,
      inspection,
    });

    await expect(executor.stopAndRemoveContainerBestEffort({}, 'temp', log)).resolves.toBe(true);

    expect(container.stop).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true });
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('reconcile: identity-matched in-progress operations', () => {
  function pendingOperation(overrides: Record<string, unknown> = {}) {
    return {
      id: 'op-r',
      containerId: 'stale-container-id',
      oldName: 'web',
      tempName: 'web-old-1',
      oldContainerId: 'old-container-id',
      newContainerId: 'new-container-id',
      targetImage: 'ghcr.io/acme/web:1.0.1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
      oldContainerWasRunning: true,
      oldContainerStopped: true,
      ...overrides,
    };
  }

  async function reconcileByIdentity(pending: unknown, container: unknown) {
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);
    const executor = createExecutor({ isContainerNotFoundError: vi.fn(() => true) });
    const dockerApi = {
      getContainer: vi.fn(() => ({ inspect: vi.fn().mockRejectedValue(new Error('gone')) })),
    };
    await executor.reconcileInProgressContainerUpdateOperation(dockerApi, container, createLog());
  }

  test.each([
    ['the exact target image', { name: 'ghcr.io/acme/web', tag: { value: '1.0.1' } }],
    [
      'the target image pinned to a digest',
      { name: 'ghcr.io/acme/web', tag: { value: '1.0.1@sha256:abcdef' } },
    ],
  ])('accepts a different-id match running %s as our own replacement', async (_name, image) => {
    await reconcileByIdentity(pendingOperation(), createContainer({ id: 'fresh-id', image }));

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-r',
      expect.objectContaining({ phase: 'recovery-missing-containers' }),
    );
  });

  test.each([
    ['another image', { image: { name: 'ghcr.io/acme/web', tag: { value: '9.9.9' } } }],
    ['no image at all', { image: undefined }],
    ['an image without a tag', { image: { name: 'ghcr.io/acme/web' } }],
  ])('rejects a different-id match with %s as a collision', async (_name, overrides) => {
    await reconcileByIdentity(
      pendingOperation(),
      createContainer({ id: 'fresh-id', ...overrides }),
    );

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('rejects an image without a tag even when the target literally ends in :undefined', async () => {
    await reconcileByIdentity(
      pendingOperation({ targetImage: 'ghcr.io/acme/web:undefined' }),
      createContainer({ id: 'fresh-id', image: { name: 'ghcr.io/acme/web' } }),
    );

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('rejects an image without a name even when the target literally starts with undefined:', async () => {
    await reconcileByIdentity(
      pendingOperation({ targetImage: 'undefined:1.0.1' }),
      createContainer({ id: 'fresh-id', image: { tag: { value: '1.0.1' } } }),
    );

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('rejects a different-id match when the operation recorded no target image', async () => {
    await reconcileByIdentity(
      pendingOperation({ targetImage: undefined }),
      createContainer({ id: 'fresh-id' }),
    );

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('accepts an identity match with the same container id without needing a target image', async () => {
    await reconcileByIdentity(
      pendingOperation({ containerId: 'container-id', targetImage: undefined }),
      createContainer({ id: 'container-id' }),
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-r',
      expect.objectContaining({ phase: 'recovery-missing-containers' }),
    );
  });
});

describe('reconcile: recovery outcomes', () => {
  function pending(overrides: Record<string, unknown> = {}) {
    return {
      id: 'op-r',
      containerId: 'container-id',
      oldName: 'web',
      tempName: 'web-old-1',
      oldContainerId: 'old-container-id',
      newContainerId: 'new-container-id',
      targetImage: 'ghcr.io/acme/web:1.0.1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
      oldContainerWasRunning: true,
      oldContainerStopped: true,
      ...overrides,
    };
  }

  function telemetry(outcome: string, reason: string, details: string) {
    return {
      container: expect.objectContaining({ id: 'container-id' }),
      outcome,
      reason,
      details,
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
  }

  function handle(inspection: unknown, overrides: Record<string, unknown> = {}) {
    return {
      id: (inspection as { Id?: string } | undefined)?.Id,
      inspect: vi.fn().mockResolvedValue(inspection),
      rename: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  async function reconcile(
    pendingOperation: unknown,
    handles: Record<string, ReturnType<typeof handle>>,
  ) {
    mockGetInProgressOperationByContainerId.mockReturnValue(pendingOperation);
    const executor = createExecutor({ isContainerNotFoundError: vi.fn(() => true) });
    const dockerApi = {
      getContainer: vi.fn(
        (ref: string) =>
          handles[ref] ??
          Object.values(handles).find((candidate) => candidate.id === ref) ?? {
            inspect: vi.fn().mockRejectedValue(new Error('no such container')),
          },
      ),
    };
    await executor.reconcileInProgressContainerUpdateOperation(
      dockerApi,
      createContainer(),
      createLog(),
    );
    return executor;
  }

  test('active and temp containers with a failed temp removal report an incomplete cleanup', async () => {
    const tempHandle = handle(
      { Id: 'old-container-id', State: { Running: false } },
      { remove: vi.fn().mockRejectedValue(new Error('busy')) },
    );
    const replacement = handle({ Id: 'new-container-id', State: { Running: true } });
    const executor = await reconcile(pending({ phase: 'health-gate-passed' }), {
      web: replacement,
      'web-old-1': tempHandle,
    });

    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      telemetry(
        'info',
        'startup_reconcile_cleanup_temp',
        'Detected stale renamed container web-old-1, cleanup incomplete',
      ),
    );
  });

  test('a temp-only recovery restores the name, restarts the old container and reports it', async () => {
    const stopped = { Id: 'old-container-id', State: { Running: false } };
    const tempHandle = handle(stopped, {
      // Stopped when found and after the rename, running once started.
      inspect: vi
        .fn()
        .mockResolvedValueOnce(stopped)
        .mockResolvedValueOnce(stopped)
        .mockResolvedValue({ State: { Running: true } }),
    });
    tempHandle.id = 'old-container-id';
    const executor = await reconcile(pending({ rollbackReason: 'why', lastError: 'oops' }), {
      'web-old-1': tempHandle,
    });

    expect(tempHandle.rename).toHaveBeenCalledWith({ name: 'web' });
    expect(tempHandle.start).toHaveBeenCalledOnce();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-r', {
      status: 'rolled-back',
      phase: 'recovered-rollback',
      recoveredAt: expect.any(String),
    });
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      telemetry(
        'success',
        'startup_reconcile_restore_old',
        'Recovered interrupted update by restoring container name web',
      ),
    );
  });

  test('a temp-only recovery whose rename fails is recorded as failed with the error', async () => {
    const tempHandle = handle(
      { Id: 'old-container-id', State: { Running: false } },
      { rename: vi.fn().mockRejectedValue(new Error('name taken')) },
    );
    const executor = await reconcile(pending(), { 'web-old-1': tempHandle });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-r', {
      status: 'failed',
      phase: 'recovery-failed',
      lastError: 'name taken',
      recoveredAt: expect.any(String),
    });
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      telemetry(
        'error',
        'startup_reconcile_restore_failed',
        'Failed to recover interrupted update: name taken',
      ),
    );
  });

  test('an untouched original is reported as a failed recovery', async () => {
    const executor = await reconcile(pending(), {
      web: handle({ Id: 'old-container-id', Config: { Image: 'ghcr.io/acme/web:1.0.0' } }),
    });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-r', {
      status: 'failed',
      phase: 'recovery-failed',
      rollbackReason: 'original_container_intact',
      lastError: 'Original container web is still active; update did not reach replacement',
      recoveredAt: expect.any(String),
    });
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      telemetry(
        'error',
        'startup_reconcile_original_untouched',
        'Recovered interrupted update operation op-r without replacing original container web',
      ),
    );
  });

  test('an original that is also the recorded replacement id counts as the replacement', async () => {
    const executor = await reconcile(
      pending({ oldContainerId: 'same-id', newContainerId: 'same-id' }),
      {
        web: handle({
          Id: 'same-id',
          State: { Running: true },
          Config: { Image: 'ghcr.io/acme/web:1.0.1' },
        }),
      },
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-r',
      expect.objectContaining({ status: 'succeeded', phase: 'recovered-active' }),
    );
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      telemetry(
        'info',
        'startup_reconcile_active_only',
        'Recovered interrupted update operation op-r with active container web',
      ),
    );
  });

  test('an active container is not an untouched original when no old id was recorded', async () => {
    await reconcile(pending({ oldContainerId: undefined }), {
      web: handle({ Id: 'new-container-id', State: { Running: true } }),
    });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-r',
      expect.objectContaining({ status: 'succeeded', phase: 'recovered-active' }),
    );
  });

  test('an active container with an id but no Config recovers without reading an image', async () => {
    await reconcile(pending(), { web: handle({ Id: 'some-other-id', State: { Running: true } }) });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-r',
      expect.objectContaining({ status: 'succeeded', phase: 'recovered-active' }),
    );
  });

  test('a persisted replacement is accepted even when its image differs from the target', async () => {
    await reconcile(pending(), {
      web: handle({
        Id: 'new-container-id',
        State: { Running: true },
        Config: { Image: 'ghcr.io/acme/web:other' },
      }),
    });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-r',
      expect.objectContaining({ status: 'succeeded', phase: 'recovered-active' }),
    );
  });

  test('an unpersisted replacement running a different image is flagged as a mismatch', async () => {
    const executor = await reconcile(pending({ newContainerId: undefined }), {
      web: handle({
        Id: 'third-party-id',
        State: { Running: true },
        Config: { Image: 'ghcr.io/acme/web:other' },
      }),
    });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-r', {
      status: 'failed',
      phase: 'recovery-failed',
      lastError:
        'Container found under original name web is running image ghcr.io/acme/web:other, not the target image ghcr.io/acme/web:1.0.1; a different recreate likely occurred during the outage',
      recoveredAt: expect.any(String),
    });
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      telemetry(
        'error',
        'startup_reconcile_active_image_mismatch',
        'Recovered interrupted update operation op-r: container web is running unexpected image ghcr.io/acme/web:other (expected ghcr.io/acme/web:1.0.1)',
      ),
    );
  });

  test('an active container is accepted when the operation recorded no target image', async () => {
    await reconcile(pending({ newContainerId: undefined, targetImage: undefined }), {
      web: handle({
        Id: 'third-party-id',
        State: { Running: true },
        Config: { Image: 'ghcr.io/acme/web:other' },
      }),
    });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-r',
      expect.objectContaining({ status: 'succeeded', phase: 'recovered-active' }),
    );
  });

  test('an active container with no image is accepted when a target image was recorded', async () => {
    await reconcile(pending({ newContainerId: undefined }), {
      web: handle({ Id: 'third-party-id', State: { Running: true }, Config: {} }),
    });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-r',
      expect.objectContaining({ status: 'succeeded', phase: 'recovered-active' }),
    );
  });

  test('a digest-pinned active image still matches the unpinned target', async () => {
    await reconcile(pending({ newContainerId: undefined }), {
      web: handle({
        Id: 'third-party-id',
        State: { Running: true },
        Config: { Image: 'ghcr.io/acme/web:1.0.1@sha256:abcdef' },
      }),
    });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-r',
      expect.objectContaining({ status: 'succeeded', phase: 'recovered-active' }),
    );
  });

  test('missing containers are recorded as a failed recovery', async () => {
    const executor = await reconcile(pending(), {});

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-r', {
      status: 'failed',
      phase: 'recovery-missing-containers',
      lastError: 'No active or temporary container found during update-operation recovery',
      recoveredAt: expect.any(String),
    });
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      telemetry(
        'error',
        'startup_reconcile_missing_containers',
        'Failed to recover interrupted update operation op-r: no containers found',
      ),
    );
  });
});

describe('operation row selection', () => {
  test('an in-progress pre-created row is updated in place, never reopened', async () => {
    mockGetOperationById.mockReturnValue({ id: 'op-x', status: 'in-progress' });
    mockUpdateOperation.mockReturnValue({ id: 'op-x' });
    const executor = createExecutor({ getConfiguration: () => ({ dryrun: true }) });

    await executor.execute(createContext(), createContainer(), createLog(), {
      operationId: 'op-x',
    });

    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-x',
      expect.objectContaining({ status: 'in-progress', phase: 'pulling' }),
    );
    expect(mockReopenTerminalOperation).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('a queued pre-created row is updated in place, never reopened', async () => {
    mockGetOperationById.mockReturnValue({ id: 'op-x', status: 'queued' });
    mockUpdateOperation.mockReturnValue({ id: 'op-x' });
    const executor = createExecutor({ getConfiguration: () => ({ dryrun: true }) });

    await executor.execute(createContext(), createContainer(), createLog(), {
      operationId: 'op-x',
    });

    expect(mockUpdateOperation).toHaveBeenCalledWith('op-x', expect.anything());
    expect(mockReopenTerminalOperation).not.toHaveBeenCalled();
  });

  test('an operator-cancelled terminal row stays cancelled and the update is skipped', async () => {
    mockGetOperationById.mockReturnValue({
      id: 'op-x',
      status: 'failed',
      cancelRequested: true,
    });
    const executor = createExecutor();
    const log = createLog();
    const context = createContext();

    await expect(
      executor.execute(context, createContainer(), log, { operationId: 'op-x' }),
    ).resolves.toBe(false);

    expect(log.info).toHaveBeenCalledWith(
      'Update for web was cancelled before it started; skipping without rollback',
    );
    expect(mockReopenTerminalOperation).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).not.toHaveBeenCalled();
  });

  test.each([
    ['/web', 'web'],
    ['team/web', 'team/web'],
  ])('derives the operation old name from %s', async (rawName, expectedName) => {
    const executor = createExecutor({ getConfiguration: () => ({ dryrun: true }) });

    await executor.execute(createContext({ Name: rawName }), createContainer(), createLog());

    expect(mockInsertOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        oldName: expectedName,
        tempName: `${expectedName}-old-${FROZEN_NOW}`,
      }),
    );
  });
});

describe('pre-rename steps', () => {
  test('the post-pull hook gets a false skipSecurityGate when no identity binding is configured', async () => {
    const hook = vi.fn().mockResolvedValue(undefined);
    const executor = createExecutor({ getConfiguration: () => ({ dryrun: true }) });

    await executor.execute(createContext(), createContainer(), createLog(), undefined, hook);

    expect(hook).toHaveBeenCalledWith('op-1', undefined, { skipSecurityGate: false });
  });

  test('a cancellation requested before the rename aborts cleanly and says so', async () => {
    mockIsOperationCancelRequested.mockReturnValue(true);
    const executor = createExecutor();
    const log = createLog();
    const context = createContext();

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(false);

    expect(log.info).toHaveBeenCalledWith(
      'Cancellation requested for web before rename; aborting cleanly without rollback',
    );
    expect(terminalPayload()).toEqual({
      status: 'failed',
      phase: 'failed',
      lastError: 'Cancelled by operator',
    });
    expect(context.currentContainer.rename).not.toHaveBeenCalled();
  });

  test('the old container is renamed to its temp name with a log line before the replacement is built', async () => {
    const { context, executor, log } = setupRunning({ State: { Running: false } });

    await executor.execute(context, createContainer(), log);

    expect(log.info).toHaveBeenCalledWith(`Rename container web to ${TEMP_NAME}`);
    expect(context.currentContainer.rename).toHaveBeenCalledWith({ name: TEMP_NAME });
  });
});

describe('health gate timeout', () => {
  test.each([
    ['a positive window', 30_000, 30_000],
    ['a zero window', 0, 120_000],
    ['a negative window', -1, 120_000],
    ['NaN', Number.NaN, 120_000],
    ['an infinite window', Number.POSITIVE_INFINITY, 120_000],
    ['no window', undefined, 120_000],
  ])('uses the right timeout for %s', async (_name, rollbackWindow, expected) => {
    const { context, executor, log } = setupRunning(
      {},
      {
        getRollbackConfig: vi.fn(() => ({ rollbackWindow })),
        hasHealthcheckConfigured: vi.fn(() => true),
      },
    );

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(executor.waitForContainerHealthy).toHaveBeenCalledWith(
      expect.anything(),
      'web',
      log,
      expected,
    );
  });
});

describe('update sequence and operation phases', () => {
  test('a running container with a health gate walks every phase in order and cleans up the old one', async () => {
    const { context, newContainer, executor, log } = setupRunning(
      {},
      { hasHealthcheckConfigured: vi.fn(() => true) },
    );

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(phasePatches()).toEqual([
      { phase: 'prepare' },
      { phase: 'renamed' },
      { phase: 'new-created', newContainerId: 'new-container-id' },
      { phase: 'old-stopped', oldContainerStopped: true },
      { phase: 'new-started' },
      { phase: 'health-gate' },
      { phase: 'health-gate-passed' },
    ]);
    expect(executor.stopContainer).toHaveBeenCalledWith(
      context.currentContainer,
      TEMP_NAME,
      'old-container-id',
      log,
      context.currentContainerSpec,
    );
    expect(executor.startContainer).toHaveBeenCalledWith(newContainer, 'web', log);
    expect(executor.removeContainer).toHaveBeenCalledWith(
      context.currentContainer,
      TEMP_NAME,
      'old-container-id',
      log,
    );
    expect(terminalPayload()).toEqual({ status: 'succeeded', phase: 'succeeded' });
    expect(mockCancelHeartbeat).toHaveBeenCalledOnce();
  });

  test('the health-gate heartbeat keeps the operation in the health-gate phase', async () => {
    let heartbeat: ((operationId: string) => void) | undefined;
    mockStartHealthGateHeartbeat.mockImplementation((_operationId, callback) => {
      heartbeat = callback;
      return mockCancelHeartbeat;
    });
    const { context, executor, log } = setupRunning(
      {},
      { hasHealthcheckConfigured: vi.fn(() => true) },
    );

    await executor.execute(context, createContainer(), log);
    mockUpdateOperation.mockClear();
    heartbeat?.('hb-op');

    expect(mockUpdateOperation).toHaveBeenCalledWith('hb-op', { phase: 'health-gate' });
  });

  test('a replacement whose inspect returns nothing records no id and warns about nothing', async () => {
    const { context, executor, log } = setupRunning(
      {},
      {},
      {
        inspect: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValue({ State: { Running: true } }),
      },
    );

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(phasePatches()).toContainEqual({ phase: 'new-created', newContainerId: undefined });
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('a replacement whose inspect rejects still records the phase and warns', async () => {
    const { context, executor, log } = setupRunning(
      {},
      {},
      {
        inspect: vi
          .fn()
          .mockRejectedValueOnce(new Error('inspect broke'))
          .mockResolvedValue({ State: { Running: true } }),
      },
    );

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(phasePatches()).toContainEqual({ phase: 'new-created', newContainerId: undefined });
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to inspect candidate container web after creation (inspect broke)',
    );
  });
});

describe('old container cleanup', () => {
  test('a running container without HostConfig is removed normally, not awaited as auto-removed', async () => {
    const { context, executor, log } = setupRunning({ HostConfig: undefined });

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(executor.removeContainer).toHaveBeenCalledOnce();
    expect(executor.waitContainerRemoved).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('shared-namespace dependents', () => {
  test.each([
    ['no failures', undefined],
    ['an empty failure list', []],
  ])('records nothing and warns about nothing for %s', async (_name, failures) => {
    const { context, executor, log } = setupRunning(
      {},
      { recreateSharedNamespaceDependents: vi.fn().mockResolvedValue(failures) },
    );

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(phasePatches().some((patch) => patch && 'lastError' in (patch as object))).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('several failures are recorded joined by a semicolon and space', async () => {
    const { context, executor, log } = setupRunning(
      {},
      { recreateSharedNamespaceDependents: vi.fn().mockResolvedValue(['first', 'second']) },
    );

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', {
      lastError: 'dependents_recreate_failed: first; second',
    });
  });
});

describe('rollback after a failed update', () => {
  function failureCase(stage: string) {
    const startContainer = vi.fn().mockResolvedValue(undefined);
    const deps: Record<string, unknown> = {
      startContainer,
      hasHealthcheckConfigured: vi.fn(() => stage === 'health'),
    };
    if (stage === 'create') {
      deps.createContainer = vi.fn().mockRejectedValue(new Error('create boom'));
    }
    if (stage === 'stop') {
      deps.stopContainer = vi.fn().mockRejectedValue(new Error('stop boom'));
    }
    if (stage === 'start') {
      startContainer.mockRejectedValueOnce(new Error('start boom'));
    }
    if (stage === 'health') {
      deps.waitForContainerHealthy = vi.fn().mockRejectedValue(new Error('health boom'));
    }
    return { ...setupRunning({}, deps), startContainer };
  }

  test.each([
    ['create', 'create_new_failed', false],
    ['stop', 'stop_old_failed', false],
    ['start', 'start_new_failed', true],
    ['health', 'health_gate_failed', true],
  ])('a %s failure rolls back with reason %s', async (stage, reason, oldStopped) => {
    const { context, executor, log } = failureCase(stage);

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow(
      `${stage} boom`,
    );

    expect(terminalPayload()).toEqual({
      status: 'rolled-back',
      phase: 'rolled-back',
      oldContainerStopped: oldStopped,
      rollbackReason: reason,
      lastError: `${stage} boom`,
    });
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith({
      container: expect.anything(),
      outcome: 'success',
      reason,
      details: `Rollback completed after ${reason} during container update`,
      fromVersion: '1.0.1',
      toVersion: '1.0.0',
      // Only the health gate is a health-check rollback worth announcing.
      ...(stage === 'health' ? { notify: { trigger: 'health-gate', reason: 'health boom' } } : {}),
    });
    expect(log.warn).toHaveBeenCalledWith(
      `Container update failed for web, attempting rollback (${stage} boom)`,
    );
    expect(phasePatches()).toContainEqual({
      phase: 'rollback-started',
      lastError: `${stage} boom`,
    });
  });

  test('a creation failure puts the original name back and restarts nothing', async () => {
    const { context, executor, log, startContainer } = failureCase('create');

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow('create boom');

    expect(context.currentContainer.rename.mock.calls).toEqual([
      [{ name: TEMP_NAME }],
      [{ name: 'web' }],
    ]);
    expect(startContainer).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('Unable to stop failed'));
  });

  test('a start failure removes the candidate, restores the name and restarts the old container', async () => {
    const { context, newContainer, executor, log, startContainer } = failureCase('start');

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow('start boom');

    expect(newContainer.stop).toHaveBeenCalledOnce();
    expect(newContainer.remove).toHaveBeenCalledWith({ force: true });
    expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'web' });
    expect(startContainer).toHaveBeenLastCalledWith(context.currentContainer, 'web', log);
  });

  test('a failed restart of the old container is reported as a failed rollback', async () => {
    const { context, executor, log } = setupRunning(
      {},
      {
        startContainer: vi
          .fn()
          .mockRejectedValueOnce(new Error('start boom'))
          .mockRejectedValueOnce(new Error('restart boom')),
      },
    );

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow('start boom');

    expect(terminalPayload()).toEqual({
      status: 'failed',
      phase: 'rollback-failed',
      oldContainerStopped: true,
      rollbackReason: 'start_new_failed',
      lastError: 'start boom',
    });
    expect(executor.persistRollbackState).toBeUndefined();
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'error',
        reason: 'start_new_failed_rollback_failed',
        details: 'Rollback failed after start_new_failed: start boom',
      }),
    );
    expect(log.warn).toHaveBeenCalledWith(
      'Rollback failed to restart previous container web (restart boom)',
    );
  });

  test('a failed restore after the health gate asks for a failure notification', async () => {
    const { context, executor, log } = setupRunning(
      {},
      {
        hasHealthcheckConfigured: vi.fn(() => true),
        waitForContainerHealthy: vi.fn().mockRejectedValue(new Error('health boom')),
        startContainer: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error('restart boom')),
      },
    );

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow('health boom');

    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'error',
        reason: 'health_gate_failed_rollback_failed',
        notify: {
          trigger: 'health-gate',
          reason: 'health boom; the previous container could not be restored',
        },
      }),
    );
  });

  test('a deferred restore keeps what it read about sharers', async () => {
    const connectionError = new Error('connect ECONNREFUSED 127.0.0.1:2375');
    const { context, executor, log } = setupRunning(
      {},
      {
        startContainer: vi.fn().mockRejectedValue(connectionError),
        scheduleDeferredReconciliation: vi.fn(),
      },
    );
    context.dockerApi.listContainers = vi.fn().mockResolvedValue([]);

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow('ECONNREFUSED');

    expect(
      (executor as unknown as { deferredSharerRecords: Map<string, unknown> }).deferredSharerRecords
        .size,
    ).toBe(1);
  });

  test('a deferred restore after the health gate asks for a failure notification', async () => {
    const connectionError = new Error('connect ECONNREFUSED 127.0.0.1:2375');
    const scheduleDeferredReconciliation = vi.fn();
    const { context, executor, log } = setupRunning(
      {},
      {
        hasHealthcheckConfigured: vi.fn(() => true),
        waitForContainerHealthy: vi.fn().mockRejectedValue(connectionError),
        startContainer: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(connectionError),
        scheduleDeferredReconciliation,
      },
    );

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow('ECONNREFUSED');

    expect(scheduleDeferredReconciliation).toHaveBeenCalled();
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'error',
        reason: 'health_gate_failed_rollback_deferred',
        notify: {
          trigger: 'health-gate',
          reason:
            'connect ECONNREFUSED 127.0.0.1:2375; the Docker API was unavailable, so the rollback is deferred to a scheduled reconciliation',
        },
      }),
    );
  });

  test('a failed rename-back restarts the old container under its temp name and reports failure', async () => {
    const { context, executor, log } = setupRunning(
      {},
      { startContainer: vi.fn().mockRejectedValueOnce(new Error('start boom')) },
    );
    context.currentContainer.rename
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('rename back failed'));

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow('start boom');

    expect(executor.startContainer).toHaveBeenLastCalledWith(
      context.currentContainer,
      TEMP_NAME,
      log,
    );
    expect(terminalPayload()).toEqual(
      expect.objectContaining({ status: 'failed', phase: 'rollback-failed' }),
    );
    expect(log.warn).toHaveBeenCalledWith(
      `Rollback failed to restore container name from ${TEMP_NAME} to web (rename back failed)`,
    );
  });

  test('a failed restart under the temp name names the temp container in the warning', async () => {
    const { context, executor, log } = setupRunning(
      {},
      {
        startContainer: vi
          .fn()
          .mockRejectedValueOnce(new Error('start boom'))
          .mockRejectedValueOnce(new Error('restart boom')),
      },
    );
    context.currentContainer.rename
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('rename back failed'));

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow('start boom');

    expect(log.warn).toHaveBeenCalledWith(
      `Rollback failed to restart previous container ${TEMP_NAME} (restart boom)`,
    );
  });

  test('a failure that is not a cancellation before the first step keeps the runtime-failed reason', async () => {
    mockIsOperationCancelRequested.mockReturnValueOnce(false).mockImplementationOnce(() => {
      throw new Error('cancel lookup failed');
    });
    const { context, executor, log } = setupRunning();

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow(
      'cancel lookup failed',
    );

    expect(terminalPayload()).toEqual(
      expect.objectContaining({ status: 'rolled-back', rollbackReason: 'update_runtime_failed' }),
    );
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'update_runtime_failed' }),
    );
  });
});
