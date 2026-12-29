import { beforeEach, describe, expect, test, vi } from 'vitest';

const {
  mockGetInProgressOperationByContainerId,
  mockGetInProgressOperationByContainerIdentity,
  mockMarkOperationTerminal,
  mockAnnounceRollbackOutcome,
} = vi.hoisted(() => ({
  mockGetInProgressOperationByContainerId: vi.fn(),
  mockGetInProgressOperationByContainerIdentity: vi.fn(),
  mockMarkOperationTerminal: vi.fn(),
  mockAnnounceRollbackOutcome: vi.fn(),
}));

vi.mock('../../../store/update-operation.js', () => ({
  getInProgressOperationByContainerId: mockGetInProgressOperationByContainerId,
  getInProgressOperationByContainerIdentity: mockGetInProgressOperationByContainerIdentity,
  markOperationTerminal: mockMarkOperationTerminal,
  isOperationCancelRequested: () => false,
  OperationCancelledError: class OperationCancelledError extends Error {},
}));

vi.mock('./rollback-events.js', () => ({
  announceRollbackOutcome: mockAnnounceRollbackOutcome,
}));

import ContainerUpdateExecutor from './ContainerUpdateExecutor.js';

function createContainer() {
  return {
    id: 'container-id',
    name: 'web',
    watcher: 'local',
    image: { name: 'ghcr.io/acme/web', tag: { value: '1.0.0' } },
    updateKind: { localValue: '1.0.0', remoteValue: '1.0.1' },
  };
}

function createLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

const restoredContainer = () => ({
  inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
  start: vi.fn().mockResolvedValue(undefined),
});

function createExecutor() {
  const executor = new ContainerUpdateExecutor({
    getConfiguration: () => ({ dryrun: false }),
    getTriggerId: vi.fn(() => 'docker.update'),
    getRollbackConfig: vi.fn(() => ({ autoRollback: false })),
    stopContainer: vi.fn(),
    waitContainerRemoved: vi.fn(),
    removeContainer: vi.fn(),
    createContainer: vi.fn(),
    startContainer: vi.fn(),
    pullImage: vi.fn(),
    cloneContainer: vi.fn(),
    getCloneRuntimeConfigOptions: vi.fn(),
    isContainerNotFoundError: vi.fn(() => false),
    recordRollbackTelemetry: vi.fn(),
    buildRuntimeConfigCompatibilityError: vi.fn(() => undefined),
    hasHealthcheckConfigured: vi.fn(() => false),
    waitForContainerHealthy: vi.fn(),
  });
  executor.sleep = vi.fn().mockResolvedValue(undefined);
  return executor;
}

function createPending(overrides = {}) {
  return {
    id: 'op-1',
    phase: 'rollback-deferred',
    rollbackReason: 'health_gate_failed',
    lastError: 'Health gate failed: container web reported unhealthy',
    oldName: 'web',
    tempName: 'web-old-1',
    oldContainerWasRunning: true,
    oldContainerStopped: true,
    fromVersion: '1.0.0',
    toVersion: '1.0.1',
    ...overrides,
  };
}

describe('deferred health-gate restore announcements', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetInProgressOperationByContainerId.mockReturnValue(undefined);
  });

  test('announces a rolled-back outcome when the deferred restore completes', async () => {
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(createPending());
    const tempContainer = { rename: vi.fn().mockResolvedValue(undefined) };
    const restored = restoredContainer();
    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ container: tempContainer, inspection: { Id: 'old-id' } });

    await executor.reconcileInProgressContainerUpdateOperation(
      { getContainer: vi.fn(() => ({ ...tempContainer, ...restored })) },
      createContainer(),
      createLog(),
    );

    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledTimes(1);
    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledWith('rolled-back', {
      container: expect.objectContaining({ name: 'web' }),
      trigger: 'health-gate',
      restoredVersion: '1.0.0',
      attemptedVersion: '1.0.1',
      reason:
        'Health gate failed: container web reported unhealthy; the previous container was restored after the Docker API came back',
    });
  });

  test('announces a failed outcome when the deferred restore fails', async () => {
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(createPending());
    const tempContainer = { rename: vi.fn().mockRejectedValue(new Error('rename failed')) };
    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ container: tempContainer, inspection: { Id: 'old-id' } });

    await executor.reconcileInProgressContainerUpdateOperation(
      { getContainer: vi.fn(() => tempContainer) },
      createContainer(),
      createLog(),
    );

    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledTimes(1);
    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledWith(
      'failed',
      expect.objectContaining({
        trigger: 'health-gate',
        restoredVersion: '1.0.0',
        attemptedVersion: '1.0.1',
        reason:
          'Health gate failed: container web reported unhealthy; the deferred restore of the previous container failed: rename failed',
      }),
    );
  });

  test('announces a failed outcome when no container is left to restore', async () => {
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(createPending());
    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier').mockResolvedValue(undefined);

    await executor.reconcileInProgressContainerUpdateOperation({}, createContainer(), createLog());

    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledWith(
      'failed',
      expect.objectContaining({
        reason:
          'Health gate failed: container web reported unhealthy; the deferred restore found no container to put back',
      }),
    );
  });

  test('uses the bare detail and empty versions when the operation recorded neither', async () => {
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(
      createPending({ lastError: undefined, fromVersion: undefined, toVersion: undefined }),
    );
    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier').mockResolvedValue(undefined);

    await executor.reconcileInProgressContainerUpdateOperation({}, createContainer(), createLog());

    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledWith('failed', {
      container: expect.objectContaining({ name: 'web' }),
      trigger: 'health-gate',
      restoredVersion: '',
      attemptedVersion: '',
      reason: 'the deferred restore found no container to put back',
    });
  });

  test.each([
    ['an operation that was not deferred', { phase: 'rollback-started' }],
    ['a deferral that did not come from the health gate', { rollbackReason: 'start_failed' }],
  ])('stays quiet for %s', async (_name, overrides) => {
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(createPending(overrides));
    const tempContainer = { rename: vi.fn().mockResolvedValue(undefined) };
    const executor = createExecutor();
    const inspect = vi.spyOn(executor, 'inspectContainerByIdentifier');
    inspect
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ container: tempContainer, inspection: { Id: 'old-id' } });
    await executor.reconcileInProgressContainerUpdateOperation(
      { getContainer: vi.fn(restoredContainer) },
      createContainer(),
      createLog(),
    );

    inspect.mockResolvedValue(undefined);
    await executor.reconcileInProgressContainerUpdateOperation({}, createContainer(), createLog());

    expect(mockAnnounceRollbackOutcome).not.toHaveBeenCalled();
  });
});
