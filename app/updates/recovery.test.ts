import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const {
  mockListActiveOperations,
  mockGetOperationById,
  mockMarkOperationTerminal,
  mockGetOperationsByContainerId,
  mockGetOperationsByContainerIdentity,
  mockGetContainer,
  mockGetContainers,
  mockGetState,
  mockFindDockerTriggerForContainer,
  mockIsTriggerCompatibleWithContainer,
  mockDispatchAcceptedGroups,
} = vi.hoisted(() => ({
  mockListActiveOperations: vi.fn(),
  mockGetOperationById: vi.fn(),
  mockMarkOperationTerminal: vi.fn(),
  mockGetOperationsByContainerId: vi.fn(() => []),
  mockGetOperationsByContainerIdentity: vi.fn(() => []),
  mockGetContainer: vi.fn(),
  mockGetContainers: vi.fn(),
  mockGetState: vi.fn(),
  mockFindDockerTriggerForContainer: vi.fn(),
  mockIsTriggerCompatibleWithContainer: vi.fn(() => true),
  mockDispatchAcceptedGroups: vi.fn(),
}));

vi.mock('../store/update-operation.js', () => ({
  listActiveOperations: mockListActiveOperations,
  getOperationById: mockGetOperationById,
  markOperationTerminal: mockMarkOperationTerminal,
  getOperationsByContainerId: mockGetOperationsByContainerId,
  getOperationsByContainerIdentity: mockGetOperationsByContainerIdentity,
}));

vi.mock('../store/container.js', () => ({
  getContainer: mockGetContainer,
  getContainers: mockGetContainers,
}));

vi.mock('../registry/index.js', () => ({
  getState: mockGetState,
}));

vi.mock('../api/docker-trigger.js', () => ({
  findDockerTriggerForContainer: mockFindDockerTriggerForContainer,
  isTriggerCompatibleWithContainer: mockIsTriggerCompatibleWithContainer,
}));

vi.mock('./request-update.js', () => ({
  dispatchAcceptedGroups: mockDispatchAcceptedGroups,
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    })),
  },
}));

import * as configuration from '../configuration/index.js';
import {
  findRecoveryUpdateTrigger,
  parseRecoveryBootConcurrency,
  recoverInProgressOperationsOnStartup,
  recoverQueuedOperationsOnStartup,
} from './recovery.js';
import { withContainerUpdateLocks } from './update-locks.js';

describe('agent recovery trigger selection', () => {
  const container = { id: 'web-id', name: 'web', watcher: 'local' };
  const trigger = {
    type: 'docker',
    getWatcher: vi.fn(),
    reconcileInProgressContainerUpdateOperation: vi.fn(),
  };

  beforeEach(() => vi.clearAllMocks());

  test.each([
    { container: { ...container, agent: 'another-host' }, trigger },
    { container: { ...container, watcher: undefined }, trigger },
    { container, trigger, triggerName: undefined },
    { container, trigger: { ...trigger, agent: 'another-host' } },
    { container, trigger: { ...trigger, type: 'portainer' } },
  ])('does not recover with an unqualified local selection %#', async (entry) => {
    mockListActiveOperations.mockReturnValue([
      {
        id: 'interrupted',
        status: 'in-progress',
        phase: 'renamed',
        recoveredAt: '2026-12-30T12:00:00Z',
        triggerName: 'docker.local',
        ...entry,
      },
    ]);
    mockGetState.mockReturnValue({ trigger: { 'docker.local': entry.trigger } });

    await expect(recoverInProgressOperationsOnStartup({ agent: true })).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(trigger.getWatcher).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'interrupted',
      expect.objectContaining({ status: 'expired' }),
    );
  });

  test('does not pick up an update that began during registry initialization', async () => {
    mockListActiveOperations.mockReturnValue([
      {
        id: 'just-started',
        status: 'in-progress',
        phase: 'prepare',
        triggerName: 'docker.local',
        container,
      },
    ]);
    await expect(recoverInProgressOperationsOnStartup({ agent: true })).resolves.toEqual({
      reconciled: 0,
      abandoned: 0,
    });
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    expect(mockGetState).not.toHaveBeenCalled();
  });
});

describe('recoverQueuedOperationsOnStartup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsTriggerCompatibleWithContainer.mockReturnValue(true);
    delete process.env.DD_UPDATE_RECOVERY_BOOT_CONCURRENCY;
    mockGetState.mockReturnValue({ trigger: { 'docker.local': {} } });
    mockGetContainers.mockReturnValue([]);
    mockGetOperationById.mockReturnValue({ status: 'succeeded' });
  });

  test('returns zeros and dispatches nothing when there are no active operations', () => {
    mockListActiveOperations.mockReturnValue([]);
    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 0 });
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
  });

  test('fails a queued recreation from a build instead of replaying it as an update', () => {
    const container = {
      id: 'c1',
      name: 'web',
      buildRecreate: { buildId: 'build-1', imageId: `sha256:${'a'.repeat(64)}`, tag: 'me/web:1' },
    };
    mockListActiveOperations.mockReturnValue([
      { id: 'op-recreate', status: 'queued', containerId: 'c1', container },
    ]);
    mockGetContainer.mockReturnValue({ id: 'c1', name: 'web' });

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 1 });

    expect(mockMarkOperationTerminal).toHaveBeenCalledExactlyOnceWith('op-recreate', {
      status: 'failed',
      phase: 'failed',
      lastError:
        'Recovery abandoned: a recreation from a build does not continue after a restart. Recreate the container from the build again.',
    });
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
  });

  test('returns no persisted trigger when the trigger registry is undefined', () => {
    mockGetState.mockReturnValue({ trigger: undefined });

    expect(findRecoveryUpdateTrigger({ id: 'c-1', name: 'web' } as any, 'portainer.update')).toBe(
      undefined,
    );
    expect(mockFindDockerTriggerForContainer).not.toHaveBeenCalled();
  });

  test('leaves a legacy rollback with no recovery fields to the TTL sweep', async () => {
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-rollback',
        kind: 'rollback',
        status: 'in-progress',
        phase: 'rollback-started',
        containerName: 'web',
      },
    ]);

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 0,
    });
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    'dispatches a native rollback for recovery (agent: %s)',
    async (agent) => {
      const container = { id: 'old', name: 'web', watcher: 'local' };
      const dockerApi = {};
      const reconcile = vi.fn().mockResolvedValue(undefined);
      mockGetContainer.mockReturnValue(container);
      mockGetState.mockReturnValue({
        trigger: {
          'docker.local': {
            type: 'docker',
            getWatcher: () => ({ dockerApi }),
            reconcileInProgressContainerUpdateOperation: reconcile,
          },
        },
      });
      mockListActiveOperations.mockReturnValue([
        {
          id: 'op-rollback',
          kind: 'rollback',
          status: 'in-progress',
          phase: 'renamed',
          triggerName: 'docker.local',
          containerId: 'old',
          container,
          rollbackRecovery: { shouldRun: true },
          recoveredAt: '2026-12-30T00:00:00Z',
        },
      ]);
      await expect(recoverInProgressOperationsOnStartup({ agent })).resolves.toEqual({
        reconciled: 1,
        abandoned: 0,
      });
      expect(reconcile).toHaveBeenCalledWith(
        dockerApi,
        container,
        expect.anything(),
        'op-rollback',
      );
    },
  );

  test('skips self-update operations entirely', () => {
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-self',
        status: 'queued',
        kind: 'self-update',
        containerId: 'self-c',
        containerName: 'drydock',
      },
    ]);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 0 });
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('skips non-queued active operations (in-progress phases like pulling)', () => {
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-pulling',
        status: 'in-progress',
        phase: 'pulling',
        containerId: 'c-1',
        containerName: 'web',
      },
    ]);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 0 });
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('marks an operation failed when its container is not resolvable', () => {
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-1',
        status: 'queued',
        containerId: 'missing-c',
        containerName: 'gone',
      },
    ]);
    mockGetContainer.mockReturnValue(undefined);

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 0, abandoned: 1 });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'failed',
        lastError: expect.stringContaining('container'),
      }),
    );
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
  });

  test('marks an operation failed when its container has no containerId on record', () => {
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-noid',
        status: 'queued',
        containerName: 'web',
      },
    ]);

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 0, abandoned: 1 });
    expect(mockGetContainer).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-noid',
      expect.objectContaining({ status: 'failed' }),
    );
  });

  test('marks an operation with an empty-string containerId failed without resolving a container', () => {
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-empty-id',
        status: 'queued',
        containerId: '',
        containerName: 'web',
      },
    ]);

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 0, abandoned: 1 });
    expect(mockGetContainer).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-empty-id',
      expect.objectContaining({
        status: 'failed',
        phase: 'failed',
        lastError: expect.stringContaining('web'),
      }),
    );
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
  });

  test('marks an operation failed when no compatible trigger is found', () => {
    const container = { id: 'c-1', name: 'web', watcher: 'local' };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-2',
        status: 'queued',
        containerId: 'c-1',
        containerName: 'web',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockFindDockerTriggerForContainer.mockReturnValue(undefined);

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 0, abandoned: 1 });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-2',
      expect.objectContaining({
        status: 'failed',
        lastError: expect.stringContaining('trigger'),
      }),
    );
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
  });

  test('dispatches a queued operation when both container and trigger resolve', () => {
    const container = { id: 'c-1', name: 'web', watcher: 'local' };
    const trigger = { type: 'docker', trigger: vi.fn() };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-go',
        status: 'queued',
        containerId: 'c-1',
        containerName: 'web',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 1, abandoned: 0 });
    expect(mockDispatchAcceptedGroups).toHaveBeenCalledWith(
      [{ accepted: [{ container, operationId: 'op-go', trigger }], dependencyContext: [] }],
      { concurrency: 4 },
    );
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('restores the digest an operator approved onto the recovered dispatch', () => {
    const container = { id: 'c-1', name: 'web', watcher: 'local' };
    const approvedDigest = {
      digest: `sha256:${'a'.repeat(64)}`,
      indexDigest: `sha256:${'b'.repeat(64)}`,
    };
    const trigger = { type: 'docker', trigger: vi.fn() };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-approved',
        status: 'queued',
        containerId: 'c-1',
        containerName: 'web',
        container: { ...container, approvedDigest },
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });

    expect(mockDispatchAcceptedGroups).toHaveBeenCalledWith(
      [
        {
          accepted: [
            { container: { ...container, approvedDigest }, operationId: 'op-approved', trigger },
          ],
          dependencyContext: [],
        },
      ],
      { concurrency: 4 },
    );
    // The stored container record itself is never given the transient digest.
    expect(container).not.toHaveProperty('approvedDigest');
  });

  test('restores the digest the controller dispatched onto the recovered dispatch', () => {
    const container = { id: 'c-1', name: 'web', watcher: 'local' };
    const dispatchedDigest = {
      digest: `sha256:${'a'.repeat(64)}`,
      indexDigest: `sha256:${'b'.repeat(64)}`,
    };
    const trigger = { type: 'docker', trigger: vi.fn() };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-dispatched',
        status: 'queued',
        containerId: 'c-1',
        containerName: 'web',
        container: { ...container, dispatchedDigest },
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });

    expect(mockDispatchAcceptedGroups).toHaveBeenCalledWith(
      [
        {
          accepted: [
            {
              container: { ...container, dispatchedDigest },
              operationId: 'op-dispatched',
              trigger,
            },
          ],
          dependencyContext: [],
        },
      ],
      { concurrency: 4 },
    );
    expect(container).not.toHaveProperty('dispatchedDigest');
  });

  test('queued recovery does not fall back when the persisted provider is missing', () => {
    const container = { id: 'c-1', name: 'web', watcher: 'local' };
    const dockerTrigger = { type: 'docker', getId: () => 'docker.update', trigger: vi.fn() };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-portainer',
        status: 'queued',
        containerId: 'c-1',
        containerName: 'web',
        triggerName: 'portainer.update',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockGetState.mockReturnValue({ trigger: { 'docker.update': dockerTrigger } });
    mockFindDockerTriggerForContainer.mockReturnValue(dockerTrigger);

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 0, abandoned: 1 });
    expect(mockFindDockerTriggerForContainer).not.toHaveBeenCalled();
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-portainer',
      expect.objectContaining({ status: 'failed', lastError: expect.stringContaining('trigger') }),
    );
  });

  test('queued recovery resolves an exact agent-qualified provider id', () => {
    const container = { id: 'c-1', name: 'web', watcher: 'local', agent: 'edge-1' };
    const trigger = {
      type: 'docker',
      agent: 'edge-1',
      getId: () => 'edge-1.docker.update',
      trigger: vi.fn(),
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-agent',
        status: 'queued',
        containerId: 'c-1',
        containerName: 'web',
        triggerName: 'edge-1.docker.update',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockGetState.mockReturnValue({ trigger: { 'edge-1.docker.update': trigger } });

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 1, abandoned: 0 });
    expect(mockFindDockerTriggerForContainer).not.toHaveBeenCalled();
    expect(mockDispatchAcceptedGroups).toHaveBeenCalledWith(
      [{ accepted: [{ container, operationId: 'op-agent', trigger }], dependencyContext: [] }],
      { concurrency: 4 },
    );
  });

  test('queued recovery does not fall back when the persisted provider is incompatible', () => {
    const container = { id: 'c-1', name: 'web', watcher: 'local' };
    const portainerTrigger = {
      type: 'portainer',
      getId: () => 'portainer.update',
      trigger: vi.fn(),
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-incompatible',
        status: 'queued',
        containerId: 'c-1',
        containerName: 'web',
        triggerName: 'portainer.update',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockGetState.mockReturnValue({ trigger: { 'portainer.update': portainerTrigger } });
    mockIsTriggerCompatibleWithContainer.mockReturnValue(false);
    mockFindDockerTriggerForContainer.mockReturnValue({
      type: 'docker',
      trigger: vi.fn(),
    });

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 0, abandoned: 1 });
    expect(mockFindDockerTriggerForContainer).not.toHaveBeenCalled();
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-incompatible',
      expect.objectContaining({ status: 'failed' }),
    );
  });

  test('queued recovery dispatches through the persisted Portainer provider', () => {
    const container = {
      id: 'c-portainer',
      name: 'web',
      watcher: 'local',
      labels: {
        'com.docker.compose.project': 'demo',
        'com.docker.compose.service': 'web',
      },
      updateKind: { kind: 'tag' },
    };
    const portainerTrigger = {
      type: 'portainer',
      getId: () => 'portainer.update',
      trigger: vi.fn(),
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-portainer',
        status: 'queued',
        containerId: 'c-portainer',
        containerName: 'web',
        triggerName: 'portainer.update',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockGetState.mockReturnValue({ trigger: { 'portainer.update': portainerTrigger } });

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 1, abandoned: 0 });
    expect(mockDispatchAcceptedGroups).toHaveBeenCalledWith(
      [
        {
          accepted: [{ container, operationId: 'op-portainer', trigger: portainerTrigger }],
          dependencyContext: [],
        },
      ],
      { concurrency: 4 },
    );
  });

  test('dispatches recovered operations with the default boot concurrency cap', () => {
    const trigger = { type: 'docker', trigger: vi.fn() };
    const operations = Array.from({ length: 5 }, (_, index) => ({
      id: `op-${index + 1}`,
      status: 'queued',
      containerId: `c-${index + 1}`,
      containerName: `app-${index + 1}`,
    }));
    mockListActiveOperations.mockReturnValue(operations);
    mockGetContainer.mockImplementation((id: string) => ({
      id,
      name: `app-${id.slice(2)}`,
      watcher: 'local',
    }));
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 5, abandoned: 0 });
    expect(mockDispatchAcceptedGroups).toHaveBeenCalledWith(expect.any(Array), { concurrency: 4 });
  });

  test('uses DD_UPDATE_RECOVERY_BOOT_CONCURRENCY for startup redispatch', () => {
    const previous = process.env.DD_UPDATE_RECOVERY_BOOT_CONCURRENCY;
    process.env.DD_UPDATE_RECOVERY_BOOT_CONCURRENCY = '2';
    const container = { id: 'c-1', name: 'web', watcher: 'local' };
    const trigger = { type: 'docker', trigger: vi.fn() };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-env-cap',
        status: 'queued',
        containerId: 'c-1',
        containerName: 'web',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);

    try {
      const result = recoverQueuedOperationsOnStartup();

      expect(result).toEqual({ resumed: 1, abandoned: 0 });
      expect(mockDispatchAcceptedGroups).toHaveBeenCalledWith(expect.any(Array), {
        concurrency: 2,
      });
    } finally {
      if (previous === undefined) {
        delete process.env.DD_UPDATE_RECOVERY_BOOT_CONCURRENCY;
      } else {
        process.env.DD_UPDATE_RECOVERY_BOOT_CONCURRENCY = previous;
      }
    }
  });

  test('does not run Docker recovery for a Portainer in-progress operation', async () => {
    const container = { id: 'c-portainer', name: 'web', watcher: 'local' };
    const reconcile = vi.fn().mockResolvedValue(undefined);
    const portainerTrigger = {
      type: 'portainer',
      getId: () => 'portainer.update',
      getWatcher: vi.fn(() => ({ dockerApi: {} })),
      reconcileInProgressContainerUpdateOperation: reconcile,
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-portainer-in-progress',
        status: 'in-progress',
        phase: 'renamed',
        containerName: 'web',
        container,
        triggerName: 'portainer.update',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockGetState.mockReturnValue({ trigger: { 'portainer.update': portainerTrigger } });

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(portainerTrigger.getWatcher).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-portainer-in-progress',
      expect.objectContaining({ status: 'expired', phase: 'expired' }),
    );
  });

  test('expires an agent-owned Portainer in-progress operation instead of recovering it', async () => {
    const container = { id: 'c-portainer-agent', name: 'web', watcher: 'local', agent: 'edge-1' };
    const reconcile = vi.fn().mockResolvedValue(undefined);
    const portainerTrigger = {
      type: 'portainer',
      getId: () => 'portainer.update',
      getWatcher: vi.fn(() => ({ dockerApi: {} })),
      reconcileInProgressContainerUpdateOperation: reconcile,
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-portainer-agent',
        status: 'in-progress',
        phase: 'portainer-target',
        containerName: 'web',
        container,
        triggerName: 'portainer.update',
        portainerRecovery: { stackId: 12 },
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockGetState.mockReturnValue({ trigger: { 'portainer.update': portainerTrigger } });

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(portainerTrigger.getWatcher).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-portainer-agent',
      expect.objectContaining({ status: 'expired', phase: 'expired' }),
    );
  });

  test('expires an agent-owned in-progress operation: recovery never re-attaches a cross-host wait to it (COMM-219 S3)', async () => {
    const container = { id: 'c-db', name: 'db', watcher: 'local', agent: 'edge-1' };
    // An agent-routed update trigger only forwards to the agent; it has no
    // local Docker reconciliation to run, so recovery cannot resume the wait.
    const agentTrigger = { type: 'docker', getId: () => 'edge-1.docker.update', agent: 'edge-1' };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-db',
        status: 'in-progress',
        phase: 'prepare',
        containerName: 'db',
        container,
        triggerName: 'edge-1.docker.update',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockGetState.mockReturnValue({ trigger: { 'edge-1.docker.update': agentTrigger } });

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-db',
      expect.objectContaining({
        status: 'expired',
        phase: 'expired',
        lastError: expect.stringContaining('no compatible recovery trigger'),
      }),
    );
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
  });

  test('legacy in-progress recovery skips a Portainer trigger instead of invoking Docker recovery', async () => {
    const container = { id: 'c-portainer-legacy', name: 'web', watcher: 'local' };
    const reconcile = vi.fn().mockResolvedValue(undefined);
    const portainerTrigger = {
      type: 'portainer',
      getWatcher: vi.fn(() => ({ dockerApi: {} })),
      reconcileInProgressContainerUpdateOperation: reconcile,
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-portainer-legacy',
        status: 'in-progress',
        phase: 'renamed',
        containerName: 'web',
        container,
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockFindDockerTriggerForContainer.mockReturnValue(portainerTrigger);

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(portainerTrigger.getWatcher).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-portainer-legacy',
      expect.objectContaining({ status: 'expired', phase: 'expired' }),
    );
  });

  test('reconciles a Portainer operation carrying a persisted recovery descriptor', async () => {
    const container = { id: 'c-portainer-recover', name: 'web', watcher: 'local' };
    const reconcile = vi.fn().mockResolvedValue(undefined);
    const portainerTrigger = {
      type: 'portainer',
      getId: () => 'portainer.update',
      getWatcher: vi.fn(() => ({ dockerApi: {} })),
      reconcileInProgressContainerUpdateOperation: reconcile,
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-portainer-recover',
        status: 'in-progress',
        phase: 'portainer-target',
        containerName: 'web',
        container,
        triggerName: 'portainer.update',
        portainerRecovery: { stackId: 12 },
      },
    ]);
    mockGetState.mockReturnValue({ trigger: { 'portainer.update': portainerTrigger } });
    mockGetOperationById.mockReturnValue({ status: 'succeeded' });

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 1,
      abandoned: 0,
    });
    expect(portainerTrigger.getWatcher).toHaveBeenCalledOnce();
    expect(reconcile).toHaveBeenCalledWith(
      {},
      container,
      expect.any(Object),
      'op-portainer-recover',
    );
  });

  test('expires a Portainer operation when runtime recovery is unavailable', async () => {
    const container = { id: 'c-portainer-unavailable', name: 'web', watcher: 'local' };
    const unavailable = Object.assign(new Error('runtime missing'), {
      recoveryUnresolved: true,
    });
    const portainerTrigger = {
      type: 'portainer',
      getId: () => 'portainer.update',
      getWatcher: vi.fn(() => ({ dockerApi: {} })),
      reconcileInProgressContainerUpdateOperation: vi.fn().mockRejectedValue(unavailable),
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-portainer-unavailable',
        status: 'in-progress',
        phase: 'portainer-target',
        containerName: 'web',
        container,
        triggerName: 'portainer.update',
        portainerRecovery: { stackId: 12 },
      },
    ]);
    mockGetState.mockReturnValue({ trigger: { 'portainer.update': portainerTrigger } });

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-portainer-unavailable',
      expect.objectContaining({ status: 'expired', phase: 'expired' }),
    );
  });

  test('rejects zero DD_UPDATE_RECOVERY_BOOT_CONCURRENCY values', () => {
    expect(() => parseRecoveryBootConcurrency('0')).toThrow(
      'DD_UPDATE_RECOVERY_BOOT_CONCURRENCY must be at least 1 (got "0")',
    );
  });

  test('returns zeros when there are no in-progress Docker operations', async () => {
    mockListActiveOperations.mockReturnValue([]);

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 0,
    });
  });

  test('resolves an in-progress operation through its replacement container id', async () => {
    const replacement = { id: 'c-new', name: 'web', watcher: 'local' };
    const dockerApi = {};
    const reconcile = vi.fn().mockResolvedValue(undefined);
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-replacement-only',
        status: 'in-progress',
        phase: 'old-stopped',
        containerName: 'web',
        newContainerId: 'c-new',
      },
    ]);
    mockGetContainer.mockImplementation((id: string) => (id === 'c-new' ? replacement : undefined));
    mockFindDockerTriggerForContainer.mockReturnValue({
      getWatcher: vi.fn(() => ({ dockerApi })),
      reconcileInProgressContainerUpdateOperation: reconcile,
    });

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 1,
      abandoned: 0,
    });
    expect(reconcile).toHaveBeenCalledWith(
      dockerApi,
      replacement,
      expect.any(Object),
      'op-replacement-only',
    );
  });

  test.each([
    ['missing container', undefined, undefined, 'not found'],
    ['incompatible trigger', { id: 'c-old', name: 'web', watcher: 'local' }, {}, 'no compatible'],
  ])(
    'expires (not fails) recovery for %s, since it never reached a runtime check',
    async (_label, container, trigger, message) => {
      mockListActiveOperations.mockReturnValue([
        {
          id: `op-${_label}`,
          status: 'in-progress',
          phase: 'pulling',
          containerName: 'web',
          container,
        },
      ]);
      mockGetContainer.mockReturnValue(container);
      mockFindDockerTriggerForContainer.mockReturnValue(trigger);

      await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
        reconciled: 0,
        abandoned: 1,
      });
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        `op-${_label}`,
        expect.objectContaining({
          status: 'expired',
          phase: 'expired',
          lastError: expect.stringContaining(message),
        }),
      );
    },
  );

  test('marks recovery failed (not expired) when the watcher has no Docker API, since a runtime check was reached', async () => {
    const container = { id: 'c-old', name: 'web', watcher: 'local' };
    const trigger = {
      getWatcher: vi.fn(() => ({})),
      reconcileInProgressContainerUpdateOperation: vi.fn(),
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-no-docker-api',
        status: 'in-progress',
        phase: 'pulling',
        containerName: 'web',
        container,
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-no-docker-api',
      expect.objectContaining({
        status: 'failed',
        phase: 'failed',
        lastError: expect.stringContaining('has no Docker API'),
      }),
    );
  });

  test.each(['renamed', 'old-stopped'])(
    'reconciles a persisted %s operation through its saved container and watcher',
    async (phase) => {
      const persistedContainer = { id: 'c-old', name: 'web', watcher: 'local' };
      const replacementContainer = { id: 'c-new', name: 'web', watcher: 'local' };
      const dockerApi = { getContainer: vi.fn() };
      const reconcile = vi.fn().mockResolvedValue(undefined);
      const trigger = {
        type: 'docker',
        trigger: vi.fn(),
        getWatcher: vi.fn(() => ({ dockerApi })),
        reconcileInProgressContainerUpdateOperation: reconcile,
      };
      mockListActiveOperations.mockReturnValue([
        {
          id: `op-${phase}`,
          status: 'in-progress',
          phase,
          containerId: 'c-old',
          containerName: 'web',
          oldContainerId: 'c-old',
          tempName: 'web-drydock-update',
          newContainerId: 'c-new',
          container: persistedContainer,
        },
      ]);
      mockGetContainer.mockImplementation((id: string) =>
        phase === 'old-stopped' && id === 'c-new' ? replacementContainer : undefined,
      );
      mockFindDockerTriggerForContainer.mockReturnValue(trigger);

      await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
        reconciled: 1,
        abandoned: 0,
      });

      expect(trigger.getWatcher).toHaveBeenCalledWith(persistedContainer);
      expect(reconcile).toHaveBeenCalledWith(
        dockerApi,
        persistedContainer,
        expect.any(Object),
        `op-${phase}`,
      );
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    },
  );

  test('marks an in-progress operation failed only after runtime resolution fails', async () => {
    const container = { id: 'c-old', name: 'web', watcher: 'local' };
    const trigger = {
      type: 'docker',
      trigger: vi.fn(),
      getWatcher: vi.fn(() => {
        throw new Error('watcher missing');
      }),
      reconcileInProgressContainerUpdateOperation: vi.fn(),
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-runtime-failure',
        status: 'in-progress',
        phase: 'new-created',
        containerId: 'c-old',
        containerName: 'web',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-runtime-failure',
      expect.objectContaining({
        status: 'failed',
        phase: 'failed',
        lastError: expect.stringContaining('watcher missing'),
      }),
    );
  });

  test('marks reconciliation failed when the Docker recovery hook leaves the row active', async () => {
    const container = { id: 'c-old', name: 'web', watcher: 'local' };
    const trigger = {
      type: 'docker',
      trigger: vi.fn(),
      getWatcher: vi.fn(() => ({ dockerApi: {} })),
      reconcileInProgressContainerUpdateOperation: vi.fn().mockResolvedValue(undefined),
    };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-still-active',
        status: 'in-progress',
        phase: 'renamed',
        containerId: 'c-old',
        containerName: 'web',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);
    mockGetOperationById.mockReturnValue({ id: 'op-still-active', status: 'in-progress' });

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-still-active',
      expect.objectContaining({ lastError: expect.stringContaining('left operation') }),
    );
  });

  test('leaves an operation in progress when Docker could not be read', async () => {
    const container = { id: 'c-old', name: 'web', watcher: 'local' };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-deferred',
        status: 'in-progress',
        phase: 'new-started',
        containerId: 'c-old',
        containerName: 'web',
      },
    ]);
    mockGetContainer.mockReturnValue(container);
    mockFindDockerTriggerForContainer.mockReturnValue({
      getWatcher: vi.fn(() => ({ dockerApi: {} })),
      reconcileInProgressContainerUpdateOperation: vi.fn().mockResolvedValue('deferred'),
    });
    mockGetOperationById.mockReturnValue({ id: 'op-deferred', status: 'in-progress' });
    mockMarkOperationTerminal.mockClear();

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 0,
    });
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test.each([
    ['the default container key', undefined, 'container:local:web'],
    ['the keys of the trigger', () => ['compose:local:demo'], 'compose:local:demo'],
  ])('reconciles only once %s is free', async (_name, getUpdateLockKeys, key) => {
    const container = { id: 'c-old', name: 'web', watcher: 'local' };
    const reconcile = vi.fn().mockResolvedValue(undefined);
    mockListActiveOperations.mockReturnValue([
      { id: 'op-locked', status: 'in-progress', phase: 'renamed', containerName: 'web', container },
    ]);
    mockGetContainer.mockReturnValue(undefined);
    mockFindDockerTriggerForContainer.mockReturnValue({
      getWatcher: vi.fn(() => ({ dockerApi: {} })),
      reconcileInProgressContainerUpdateOperation: reconcile,
      ...(getUpdateLockKeys ? { getUpdateLockKeys } : {}),
    });
    mockGetOperationById.mockReturnValue({ id: 'op-locked', status: 'rolled-back' });
    let release!: () => void;
    const held = withContainerUpdateLocks(
      [key],
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await vi.waitFor(() => expect(release).toBeDefined());

    const recovery = recoverInProgressOperationsOnStartup();
    await new Promise((resolve) => setImmediate(resolve));
    expect(reconcile).not.toHaveBeenCalled();

    release();
    await held;
    await expect(recovery).resolves.toEqual({ reconciled: 1, abandoned: 0 });
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  test('does not wait for a self-update that needs the API to end', async () => {
    const container = { id: 'c-old', name: 'web', watcher: 'local' };
    mockListActiveOperations.mockReturnValue([
      { id: 'op-gate', status: 'in-progress', phase: 'renamed', containerName: 'web', container },
    ]);
    mockGetContainer.mockReturnValue(undefined);
    mockFindDockerTriggerForContainer.mockReturnValue({
      getWatcher: vi.fn(() => ({ dockerApi: {} })),
      reconcileInProgressContainerUpdateOperation: vi.fn().mockResolvedValue(undefined),
    });
    mockGetOperationById.mockReturnValue({ id: 'op-gate', status: 'rolled-back' });
    let release!: () => void;
    const selfUpdate = withContainerUpdateLocks(
      ['container:local:drydock'],
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      { exclusive: true },
    );
    await vi.waitFor(() => expect(release).toBeDefined());

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 1,
      abandoned: 0,
    });

    release();
    await selfUpdate;
  });

  test('groups queued recovery by batch and supplies live dependency context', () => {
    const upstream = { id: 'db', name: 'db', watcher: 'local', updateAvailable: false };
    const dependent = {
      id: 'api',
      name: 'api',
      watcher: 'local',
      updateAvailable: false,
      dependsOn: ['db'],
      dependsOnAction: 'restart',
    };
    const other = { id: 'worker', name: 'worker', watcher: 'local' };
    const liveContainers = [upstream, dependent, other];
    const trigger = { type: 'docker', trigger: vi.fn() };
    mockGetContainers.mockReturnValue(liveContainers);
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-api',
        status: 'queued',
        containerId: 'api',
        containerName: 'api',
        batchId: 'batch-a',
      },
      {
        id: 'op-worker',
        status: 'queued',
        containerId: 'worker',
        containerName: 'worker',
        batchId: 'batch-b',
      },
    ]);
    mockGetContainer.mockImplementation((id: string) =>
      liveContainers.find((container) => container.id === id),
    );
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 2, abandoned: 0 });

    expect(mockDispatchAcceptedGroups).toHaveBeenCalledWith(
      [
        {
          accepted: [{ container: dependent, operationId: 'op-api', trigger }],
          dependencyContext: liveContainers,
        },
        {
          accepted: [{ container: other, operationId: 'op-worker', trigger }],
          dependencyContext: liveContainers,
        },
      ],
      { concurrency: 4 },
    );
  });

  test('logs plural-form messages when more than one operation is resumed or abandoned', () => {
    const containerA = { id: 'c-a', name: 'web', watcher: 'local' };
    const containerB = { id: 'c-b', name: 'api', watcher: 'local' };
    const trigger = { type: 'docker', trigger: vi.fn() };
    mockListActiveOperations.mockReturnValue([
      { id: 'op-a', status: 'queued', containerId: 'c-a', containerName: 'web' },
      { id: 'op-b', status: 'queued', containerId: 'c-b', containerName: 'api' },
      { id: 'op-x', status: 'queued', containerId: 'missing-1', containerName: 'gone-1' },
      { id: 'op-y', status: 'queued', containerId: 'missing-2', containerName: 'gone-2' },
    ]);
    mockGetContainer.mockImplementation((id: string) => {
      if (id === 'c-a') return containerA;
      if (id === 'c-b') return containerB;
      return undefined;
    });
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);

    const result = recoverQueuedOperationsOnStartup();
    expect(result).toEqual({ resumed: 2, abandoned: 2 });
    expect(mockDispatchAcceptedGroups).toHaveBeenCalledWith(
      [
        {
          accepted: [
            { container: containerA, operationId: 'op-a', trigger },
            { container: containerB, operationId: 'op-b', trigger },
          ],
          dependencyContext: [],
        },
      ],
      { concurrency: 4 },
    );
  });

  test('handles a mix of resumable and abandoned operations in one sweep', () => {
    const container = { id: 'c-1', name: 'web', watcher: 'local' };
    const trigger = { type: 'docker', trigger: vi.fn() };
    mockListActiveOperations.mockReturnValue([
      {
        id: 'op-good',
        status: 'queued',
        containerId: 'c-1',
        containerName: 'web',
      },
      {
        id: 'op-bad',
        status: 'queued',
        containerId: 'missing',
        containerName: 'gone',
      },
    ]);
    mockGetContainer.mockImplementation((id: string) => (id === 'c-1' ? container : undefined));
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);

    const result = recoverQueuedOperationsOnStartup();

    expect(result).toEqual({ resumed: 1, abandoned: 1 });
    expect(mockDispatchAcceptedGroups).toHaveBeenCalledWith(
      [{ accepted: [{ container, operationId: 'op-good', trigger }], dependencyContext: [] }],
      { concurrency: 4 },
    );
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-bad',
      expect.objectContaining({ status: 'failed' }),
    );
  });
});

describe('queued recovery with cross-host upstreams lost to a restart (COMM-219 S3)', () => {
  const flag = 'DD_UPDATE_CROSS_HOST_ORDERING';
  const db = { id: 'c-db', name: 'db', watcher: 'local', agent: 'edge-1' };
  const api = {
    id: 'c-api',
    name: 'api',
    watcher: 'local',
    dependsOn: ['edge-1:db'],
    dependsOnSource: 'label',
  };
  const proxy = {
    id: 'c-proxy',
    name: 'proxy',
    watcher: 'local',
    dependsOn: ['api'],
    dependsOnSource: 'label',
  };
  const trigger = { type: 'docker', trigger: vi.fn(), getId: () => 'docker.local' };

  function queued(id: string, containerId: string, batchId = 'batch-1') {
    return { id, status: 'queued', containerId, containerName: containerId, batchId };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    configuration.ddEnvVars[flag] = 'true';
    mockIsTriggerCompatibleWithContainer.mockReturnValue(true);
    mockGetState.mockReturnValue({ trigger: { 'docker.local': trigger } });
    mockGetContainers.mockReturnValue([db, api, proxy]);
    mockGetContainer.mockImplementation((id: string) =>
      [db, api, proxy].find((container) => container.id === id),
    );
    mockFindDockerTriggerForContainer.mockReturnValue(trigger);
    mockGetOperationsByContainerId.mockReturnValue([]);
    mockGetOperationsByContainerIdentity.mockReturnValue([]);
  });

  afterEach(() => {
    delete configuration.ddEnvVars[flag];
  });

  test('an expired upstream in the batch skips its dependents as upstream-unconfirmed', () => {
    mockListActiveOperations.mockReturnValue([
      queued('op-api', 'c-api'),
      queued('op-proxy', 'c-proxy'),
    ]);
    mockGetOperationsByContainerId.mockImplementation((id: string) =>
      id === 'c-db'
        ? [
            { id: 'op-other', status: 'expired', batchId: 'batch-0' },
            { id: 'op-db', status: 'expired', batchId: 'batch-1' },
          ]
        : [],
    );

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 2 });

    for (const operationId of ['op-api', 'op-proxy']) {
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        operationId,
        expect.objectContaining({
          status: 'skipped-dependency',
          phase: 'skipped-dependency',
          skippedDependencyReason: 'upstream-unconfirmed',
          blockingContainerId: 'c-db',
          blockingOperationId: 'op-db',
          lastError: expect.stringContaining('lost to a restart'),
        }),
      );
    }
    expect(mockDispatchAcceptedGroups).not.toHaveBeenCalled();
  });

  test('a failed upstream in the batch skips its dependents as upstream-failed', () => {
    mockListActiveOperations.mockReturnValue([queued('op-api', 'c-api')]);
    mockGetOperationsByContainerId.mockImplementation((id: string) =>
      id === 'c-db' ? [{ id: 'op-db', status: 'failed', batchId: 'batch-1' }] : [],
    );

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 1 });

    expect(mockGetOperationsByContainerIdentity).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-api',
      expect.objectContaining({
        status: 'skipped-dependency',
        skippedDependencyReason: 'upstream-failed',
        blockingContainerId: 'c-db',
        blockingOperationId: 'op-db',
        lastError: expect.stringContaining('failed'),
      }),
    );
  });

  test('a succeeded upstream lets its dependents proceed', () => {
    mockListActiveOperations.mockReturnValue([queued('op-api', 'c-api')]);
    mockGetOperationsByContainerId.mockImplementation((id: string) =>
      id === 'c-db' ? [{ id: 'op-db', status: 'succeeded', batchId: 'batch-1' }] : [],
    );

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    expect(mockDispatchAcceptedGroups).toHaveBeenCalledTimes(1);
  });

  test('a succeeded upstream found through its stored identity lets its dependents proceed', () => {
    const identityKey = 'edge-1::local::db';
    mockGetContainers.mockReturnValue([{ ...db, identityKey }, api, proxy]);
    mockListActiveOperations.mockReturnValue([queued('op-api', 'c-api')]);
    mockGetOperationsByContainerIdentity.mockReturnValue([
      { id: 'op-db', containerName: db.name, status: 'succeeded', batchId: 'batch-1' },
    ]);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });

    expect(mockGetOperationsByContainerIdentity).toHaveBeenCalledWith(identityKey);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    expect(mockDispatchAcceptedGroups).toHaveBeenCalledTimes(1);
  });

  test('an entry with no batch id is not checked', () => {
    mockListActiveOperations.mockReturnValue([
      { id: 'op-api', status: 'queued', containerId: 'c-api', containerName: 'api' },
    ]);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });

    expect(mockGetOperationsByContainerId).not.toHaveBeenCalled();
  });

  test('an unrelated edge elsewhere in the graph does not block an entry', () => {
    const cache = { id: 'c-cache', name: 'cache', watcher: 'local', agent: 'edge-1' };
    const other = {
      id: 'c-other',
      name: 'other',
      watcher: 'local',
      dependsOn: ['edge-1:cache'],
      dependsOnSource: 'label',
    };
    const everything = [db, api, cache, other];
    mockGetContainers.mockReturnValue(everything);
    mockListActiveOperations.mockReturnValue([queued('op-api', 'c-api')]);
    mockGetOperationsByContainerId.mockImplementation((id: string) =>
      id === 'c-cache' ? [{ id: 'op-cache', status: 'expired', batchId: 'batch-1' }] : [],
    );

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('a dependency cycle does not make an entry its own blocker', () => {
    const x = {
      id: 'c-x',
      name: 'x',
      watcher: 'local',
      dependsOn: ['y'],
      dependsOnSource: 'label',
    };
    const y = {
      id: 'c-y',
      name: 'y',
      watcher: 'local',
      dependsOn: ['x'],
      dependsOnSource: 'label',
    };
    mockGetContainers.mockReturnValue([x, y]);
    mockGetContainer.mockImplementation((id: string) => [x, y].find((c) => c.id === id));
    mockListActiveOperations.mockReturnValue([queued('op-x', 'c-x')]);
    mockGetOperationsByContainerId.mockImplementation((id: string) =>
      id === 'c-x' ? [{ id: 'op-x-earlier', status: 'failed', batchId: 'batch-1' }] : [],
    );

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('nothing accepted: the dependency graph is not built', () => {
    mockListActiveOperations.mockReturnValue([queued('op-gone', 'c-gone')]);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 1 });

    expect(mockGetContainers).not.toHaveBeenCalled();
  });

  test('flag off: a qualified remote upstream does not change recovery', () => {
    delete configuration.ddEnvVars[flag];
    mockListActiveOperations.mockReturnValue([queued('op-api', 'c-api')]);
    mockGetOperationsByContainerId.mockReturnValue([
      { id: 'op-db', status: 'expired', batchId: 'batch-1' },
    ]);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });

    expect(mockGetOperationsByContainerId).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });
});
