import { ddEnvVars } from '../../../configuration/index.js';
import type { Container } from '../../../model/container.js';
import { getUpdateMode } from '../../../store/settings.js';
import { resetImagePreloads, setImagePreload } from '../../../updates/image-preload-state.js';
import type { CrudHandlerContext } from '../crud-context.js';
import { toApiContainer } from '../shared.js';
import {
  attachInProgressUpdateOperation,
  attachUpdateEligibility,
  buildContainerListResponse,
  createGetContainersHandler,
} from './list.js';

const { mockGetNotificationRule } = vi.hoisted(() => ({
  mockGetNotificationRule: vi.fn(() => ({ enabled: true })),
}));

vi.mock('../../../store/settings.js', () => ({ getUpdateMode: vi.fn(() => 'auto') }));
vi.mock('../../../store/notification.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../store/notification.js')>()),
  getNotificationRule: mockGetNotificationRule,
}));

function createMockContext(operation?: unknown): CrudHandlerContext {
  return {
    getContainersFromStore: vi.fn(),
    getContainersRawFromStore: vi.fn(() => []),
    getContainerCountFromStore: vi.fn(),
    storeContainer: { getContainer: vi.fn(), deleteContainer: vi.fn() },
    updateOperationStore: {
      getOperationsByContainerIdentity: vi.fn(),
      getOperationsByContainerId: vi.fn(() => []),
      getInProgressOperationByContainerIdentity: vi.fn().mockReturnValue(operation),
      getInProgressOperationByContainerId: vi.fn(),
      getActiveOperationByContainerIdentity: vi.fn().mockReturnValue(operation),
      getActiveOperationByContainerId: vi.fn(),
    },
    getServerConfiguration: vi.fn(),
    getAgent: vi.fn(),
    getWatchers: vi.fn(),
    getErrorMessage: vi.fn((error: unknown) => String(error)),
    getErrorStatusCode: vi.fn(),
    redactContainerRuntimeEnv: vi.fn(),
    redactContainersRuntimeEnv: vi.fn(),
  };
}

function createContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'container-1',
    name: 'web',
    displayName: 'web',
    displayIcon: 'mdi:docker',
    status: 'running',
    watcher: 'local',
    image: {
      id: 'image-1',
      registry: {
        name: 'dockerhub',
        url: 'https://registry-1.docker.io',
      },
      name: 'nginx',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
      },
      architecture: 'amd64',
      os: 'linux',
    },
    updateAvailable: false,
    updateKind: {
      kind: 'unknown',
    },
    ...overrides,
  };
}

describe('attachInProgressUpdateOperation', () => {
  test.each([
    ['id', { status: 'in-progress', phase: 'old-stopped', updatedAt: '2026-04-01T12:00:00.000Z' }],
    ['status', { id: 'op-1', phase: 'old-stopped', updatedAt: '2026-04-01T12:00:00.000Z' }],
    ['phase', { id: 'op-1', status: 'in-progress', updatedAt: '2026-04-01T12:00:00.000Z' }],
    ['updatedAt', { id: 'op-1', status: 'in-progress', phase: 'old-stopped' }],
  ])('ignores malformed operations missing %s', (_field, operation) => {
    const container = createContainer();
    const context = createMockContext(operation);

    const result = attachInProgressUpdateOperation(context, container);

    expect(result).toBe(container);
  });

  test('keeps only optional string metadata from valid in-progress operations', () => {
    const container = createContainer();
    const context = createMockContext({
      id: 'op-1',
      status: 'in-progress',
      phase: 'health-gate',
      updatedAt: '2026-04-01T12:00:00.000Z',
      fromVersion: 123,
      toVersion: null,
      targetImage: 'nginx:1.1.0',
    });

    expect(attachInProgressUpdateOperation(context, container)).toEqual({
      ...container,
      updateOperation: {
        id: 'op-1',
        status: 'in-progress',
        phase: 'health-gate',
        updatedAt: '2026-04-01T12:00:00.000Z',
        targetImage: 'nginx:1.1.0',
      },
    });
  });

  test('ignores terminal operations on live container payloads', () => {
    const container = createContainer();
    const context = createMockContext({
      id: 'op-recovered',
      status: 'rolled-back',
      phase: 'recovered-rollback',
      updatedAt: '2026-04-01T12:00:00.000Z',
      fromVersion: '1.0.1',
      toVersion: '1.0.0',
    });

    expect(attachInProgressUpdateOperation(context, container)).toBe(container);
  });

  test('keeps valid batch queue metadata from active operations', () => {
    const container = createContainer();
    const context = createMockContext({
      id: 'op-1',
      status: 'queued',
      phase: 'queued',
      updatedAt: '2026-04-01T12:00:00.000Z',
      batchId: 'batch-1',
      queuePosition: 2,
      queueTotal: 4,
    });

    expect(attachInProgressUpdateOperation(context, container)).toEqual({
      ...container,
      updateOperation: {
        id: 'op-1',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 2,
        queueTotal: 4,
      },
    });
  });

  test('keeps optional metadata from rich active operations', () => {
    const container = createContainer();
    const context = createMockContext({
      id: 'op-1',
      kind: 'self-update',
      status: 'in-progress',
      phase: 'new-started',
      updatedAt: '2026-04-01T12:00:00.000Z',
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      targetImage: 'nginx:1.1.0',
      batchId: 'batch-1',
      queuePosition: 1,
      queueTotal: 2,
    });

    expect(attachInProgressUpdateOperation(context, container)).toEqual({
      ...container,
      updateOperation: {
        id: 'op-1',
        kind: 'self-update',
        status: 'in-progress',
        phase: 'new-started',
        updatedAt: '2026-04-01T12:00:00.000Z',
        fromVersion: '1.0.0',
        toVersion: '1.1.0',
        targetImage: 'nginx:1.1.0',
        batchId: 'batch-1',
        queuePosition: 1,
        queueTotal: 2,
      },
    });
  });

  test('drops invalid batch queue metadata when queue position exceeds total', () => {
    const container = createContainer();
    const context = createMockContext({
      id: 'op-1',
      status: 'queued',
      phase: 'queued',
      updatedAt: '2026-04-01T12:00:00.000Z',
      batchId: 'batch-1',
      queuePosition: 4,
      queueTotal: 3,
    });

    expect(attachInProgressUpdateOperation(context, container)).toEqual({
      ...container,
      updateOperation: {
        id: 'op-1',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
  });

  test('parses string batch queue metadata from active operations', () => {
    const container = createContainer();
    const context = createMockContext({
      id: 'op-1',
      status: 'queued',
      phase: 'queued',
      updatedAt: '2026-04-01T12:00:00.000Z',
      batchId: 'batch-1',
      queuePosition: '2',
      queueTotal: '4',
    });

    expect(attachInProgressUpdateOperation(context, container)).toEqual({
      ...container,
      updateOperation: {
        id: 'op-1',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 2,
        queueTotal: 4,
      },
    });
  });

  test('ignores zero numeric batch queue metadata from active operations', () => {
    const container = createContainer();
    const context = createMockContext({
      id: 'op-1',
      status: 'queued',
      phase: 'queued',
      updatedAt: '2026-04-01T12:00:00.000Z',
      batchId: 'batch-1',
      queuePosition: 0,
      queueTotal: 4,
    });

    expect(attachInProgressUpdateOperation(context, container)).toEqual({
      ...container,
      updateOperation: {
        id: 'op-1',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
  });

  test('ignores zero string batch queue metadata from active operations', () => {
    const container = createContainer();
    const context = createMockContext({
      id: 'op-1',
      status: 'queued',
      phase: 'queued',
      updatedAt: '2026-04-01T12:00:00.000Z',
      batchId: 'batch-1',
      queuePosition: '0',
      queueTotal: '4',
    });

    expect(attachInProgressUpdateOperation(context, container)).toEqual({
      ...container,
      updateOperation: {
        id: 'op-1',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
  });

  test('prefers container-ID lookup over identity-based lookup', () => {
    const container = createContainer({ id: 'c1', name: 'portainer_agent' });
    const byIdResult = {
      id: 'op-by-id',
      containerId: 'c1',
      status: 'in-progress',
      phase: 'pulling',
      updatedAt: '2026-04-01T12:00:00.000Z',
    };
    const byIdentityResult = {
      id: 'op-by-identity',
      containerId: 'c2',
      status: 'in-progress',
      phase: 'pulling',
      updatedAt: '2026-04-01T12:00:00.000Z',
    };
    const context = createMockContext();
    (
      context.updateOperationStore.getActiveOperationByContainerId as ReturnType<typeof vi.fn>
    ).mockReturnValue(byIdResult);
    (
      context.updateOperationStore.getActiveOperationByContainerIdentity as ReturnType<typeof vi.fn>
    ).mockReturnValue(byIdentityResult);

    const result = attachInProgressUpdateOperation(context, container);

    expect(result.updateOperation?.id).toBe('op-by-id');
    expect(context.updateOperationStore.getActiveOperationByContainerId).toHaveBeenCalledWith('c1');
    expect(
      context.updateOperationStore.getActiveOperationByContainerIdentity,
    ).not.toHaveBeenCalled();
  });

  test('does not attach identity-matched operation that belongs to a different agent+watcher (#411)', () => {
    // After #411 (and the 7-STORE slice 10 identity cut): cross-agent filtering is done via a
    // single identityKey argument to getActiveOperationByContainerIdentity. The scoped call
    // returns undefined for containerB's identity.
    const containerA = createContainer({
      id: 'host1-abc',
      name: 'portainer_agent',
      agent: 'agent-A',
      watcher: 'local',
      identityKey: 'agent-A::local::portainer_agent',
    });
    const containerB = createContainer({
      id: 'host2-def',
      name: 'portainer_agent',
      agent: 'agent-B',
      watcher: 'local',
      identityKey: 'agent-B::local::portainer_agent',
    });
    const operationForA = {
      id: 'op-1',
      containerId: 'host1-abc',
      containerName: 'portainer_agent',
      status: 'in-progress',
      phase: 'pulling',
      updatedAt: '2026-04-01T12:00:00.000Z',
    };
    const context = createMockContext();
    (
      context.updateOperationStore.getActiveOperationByContainerId as ReturnType<typeof vi.fn>
    ).mockImplementation((id: string) => (id === 'host1-abc' ? operationForA : undefined));
    // Scoped call: returns the op for agent-A's identity, undefined for agent-B's.
    (
      context.updateOperationStore.getActiveOperationByContainerIdentity as ReturnType<typeof vi.fn>
    ).mockImplementation((identityKey?: string) =>
      identityKey === 'agent-A::local::portainer_agent' ? operationForA : undefined,
    );

    const resultA = attachInProgressUpdateOperation(context, containerA);
    const resultB = attachInProgressUpdateOperation(context, containerB);

    expect(resultA.updateOperation?.id).toBe('op-1');
    expect(resultB.updateOperation).toBeUndefined();
  });

  test('falls back to identity-based lookup for legacy operations without containerId', () => {
    const container = createContainer({ id: 'c1', name: 'web' });
    const legacyOperation = {
      id: 'op-legacy',
      containerName: 'web',
      status: 'in-progress',
      phase: 'pulling',
      updatedAt: '2026-04-01T12:00:00.000Z',
    };
    const context = createMockContext();
    (
      context.updateOperationStore.getActiveOperationByContainerId as ReturnType<typeof vi.fn>
    ).mockReturnValue(undefined);
    (
      context.updateOperationStore.getActiveOperationByContainerIdentity as ReturnType<typeof vi.fn>
    ).mockReturnValue(legacyOperation);

    const result = attachInProgressUpdateOperation(context, container);

    expect(result.updateOperation?.id).toBe('op-legacy');
  });
});

describe('attachInProgressUpdateOperation cross-agent scoping (issue #411)', () => {
  test('op from agent-B is not attached to agent-A container when scoped call returns undefined', () => {
    // The scoped getActiveOperationByContainerIdentity returns undefined for agent-A's request
    // because the in-store op belongs to agent-B.
    const container = createContainer({
      id: 'c-a1',
      name: 'drydock-agent',
      agent: 'agent-A',
      watcher: 'local',
    });
    const context: CrudHandlerContext = {
      ...createMockContext(),
      updateOperationStore: {
        ...createMockContext().updateOperationStore,
        getActiveOperationByContainerId: vi.fn().mockReturnValue(undefined),
        getActiveOperationByContainerIdentity: vi.fn().mockReturnValue(undefined), // scoped → no match
      },
    };

    const result = attachInProgressUpdateOperation(context, container);

    expect(result).toBe(container);
    expect((result as any).updateOperation).toBeUndefined();
  });

  test('op from same agent+watcher is attached', () => {
    const container = createContainer({
      id: 'c-a1',
      name: 'drydock-agent',
      agent: 'agent-A',
      watcher: 'local',
    });
    const op = {
      id: 'op-a1',
      status: 'in-progress',
      phase: 'pulling',
      updatedAt: '2026-05-01T00:00:00Z',
    };
    const context: CrudHandlerContext = {
      ...createMockContext(),
      updateOperationStore: {
        ...createMockContext().updateOperationStore,
        getActiveOperationByContainerId: vi.fn().mockReturnValue(undefined),
        getActiveOperationByContainerIdentity: vi.fn().mockReturnValue(op), // scoped → match
      },
    };

    const result = attachInProgressUpdateOperation(context, container);

    expect((result as any).updateOperation?.id).toBe('op-a1');
  });
});

describe('buildContainerListResponse dependency badge counts (#219)', () => {
  test('attaches dependencyCount/dependentCount computed over the whole fleet, not just the page', () => {
    const db = createContainer({ id: 'db', name: 'db', displayName: 'db', watcher: 'local' });
    const api = createContainer({
      id: 'api',
      name: 'api',
      displayName: 'api',
      watcher: 'local',
      dependsOn: ['db'],
    } as any);
    const proxy = createContainer({
      id: 'proxy',
      name: 'proxy',
      displayName: 'proxy',
      watcher: 'local',
      dependsOn: ['api'],
    } as any);
    // Only `db` is on this page — its dependent `api` lives outside it, so the
    // count must come from the unpaginated fleet-wide lookup, not the page.
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => [db]),
      getContainersRawFromStore: vi.fn(() => [db, api, proxy]),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]).toEqual(
      expect.objectContaining({ id: 'db', dependencyCount: 0, dependentCount: 1 }),
    );
    expect(context.getContainersRawFromStore).toHaveBeenCalledWith({
      excludeRollbackContainers: true,
    });
  });

  test('defaults both counts to 0 for a container with no dependency edges', () => {
    const lonely = createContainer({
      id: 'lonely',
      name: 'lonely',
      displayName: 'lonely',
      watcher: 'local',
    });
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => [lonely]),
      getContainersRawFromStore: vi.fn(() => [lonely]),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]).toEqual(
      expect.objectContaining({ dependencyCount: 0, dependentCount: 0 }),
    );
  });
});

describe('buildContainerListResponse', () => {
  test('issues no per-container operation lookups when no operation is active', () => {
    const containers = [
      createContainer({ id: 'c1', name: 'web', displayName: 'web' }),
      createContainer({ id: 'c2', name: 'worker', displayName: 'worker' }),
      createContainer({ id: 'c3', name: 'db', displayName: 'db' }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => containers.length),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };
    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => []);

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data).toHaveLength(3);
    expect(context.updateOperationStore.getActiveOperationByContainerId).not.toHaveBeenCalled();
    expect(
      context.updateOperationStore.getActiveOperationByContainerIdentity,
    ).not.toHaveBeenCalled();
    expect(response.data[0]?.updateOperation).toBeUndefined();
  });

  test('eligibility makes no operation lookups for an updatable container when none is active', () => {
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => [
        createContainer({
          result: { tag: '1.1.0' },
          updateKind: {
            kind: 'tag',
            localValue: '1.0.0',
            remoteValue: '1.1.0',
            semverDiff: 'minor',
          },
        }),
      ]),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };
    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => []);

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect((response.data[0] as any).updateEligibility).toBeDefined();
    expect(context.updateOperationStore.getActiveOperationByContainerId).not.toHaveBeenCalled();
    expect(
      context.updateOperationStore.getActiveOperationByContainerIdentity,
    ).not.toHaveBeenCalled();
  });

  test('preloads active operations once for the full container list response', () => {
    const containers = [
      createContainer({ id: 'c1', name: 'web', displayName: 'web' }),
      createContainer({ id: 'c2', name: 'worker', displayName: 'worker' }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => containers.length),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => [
      {
        id: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    ]);
    (
      context.updateOperationStore.getActiveOperationByContainerId as ReturnType<typeof vi.fn>
    ).mockImplementation(() => {
      throw new Error('per-container ID lookup should not be used');
    });
    (
      context.updateOperationStore.getActiveOperationByContainerIdentity as ReturnType<typeof vi.fn>
    ).mockImplementation(() => {
      throw new Error('per-container identity lookup should not be used');
    });

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect((context.updateOperationStore as any).listActiveOperations).toHaveBeenCalledTimes(1);
    expect(context.updateOperationStore.getActiveOperationByContainerId).not.toHaveBeenCalled();
    expect(
      context.updateOperationStore.getActiveOperationByContainerIdentity,
    ).not.toHaveBeenCalled();
    expect(response.data[0]?.updateOperation).toEqual({
      id: 'op-1',
      status: 'in-progress',
      phase: 'pulling',
      updatedAt: '2026-04-01T12:00:00.000Z',
    });
    expect(response.data[1]?.updateOperation).toBeUndefined();
  });

  test('preloaded operations map replacement container ids and expose projected descriptors', () => {
    const containers = [
      createContainer({
        id: 'new-c1',
        name: 'web',
        displayName: 'web',
        security: {
          status: 'healthy',
          scan: {
            status: 'healthy',
            vulnerabilities: [{ id: 'v1' }] as any,
          } as any,
        } as any,
      }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => [
      {
        id: 'op-1',
        containerId: 'old-c1',
        newContainerId: 'new-c1',
        containerName: 'web',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    ]);

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.updateOperation?.id).toBe('op-1');
    expect(Object.getOwnPropertyDescriptor(response.data[0]!, 'updateOperation')).toEqual({
      configurable: true,
      enumerable: true,
      writable: true,
      value: {
        id: 'op-1',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
    expect(Object.getOwnPropertyDescriptor(response.data[0]!, 'security')).toMatchObject({
      configurable: true,
      enumerable: true,
      writable: true,
    });
  });

  test('preloaded operations fall back to scoped container identity when container ids are stale', () => {
    const containers = [
      createContainer({
        id: 'current-a',
        name: 'web',
        displayName: 'web',
        agent: 'agent-a',
        watcher: 'prod',
      }),
      createContainer({
        id: 'current-b',
        name: 'web',
        displayName: 'web',
        agent: 'agent-b',
        watcher: 'prod',
      }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => containers.length),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => [
      {
        id: 'op-agent-a',
        containerId: 'stale-a',
        containerName: 'web',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
        container: {
          id: 'stale-a',
          name: 'web',
          agent: 'agent-a',
          watcher: 'prod',
        },
      },
    ]);

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.updateOperation?.id).toBe('op-agent-a');
    expect(response.data[1]?.updateOperation).toBeUndefined();
    expect(context.updateOperationStore.getActiveOperationByContainerId).not.toHaveBeenCalled();
    expect(
      context.updateOperationStore.getActiveOperationByContainerIdentity,
    ).not.toHaveBeenCalled();
  });

  test('preloaded operations use top-level scoped identity for agent-originated rows', () => {
    const containers = [
      createContainer({
        id: 'current-a',
        name: 'web',
        displayName: 'web',
        agent: 'agent-a',
        watcher: 'prod',
      }),
      createContainer({
        id: 'current-b',
        name: 'web',
        displayName: 'web',
        agent: 'agent-b',
        watcher: 'prod',
      }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => containers.length),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => [
      {
        id: 'op-agent-a',
        containerId: 'stale-a',
        containerName: 'web',
        agent: 'agent-a',
        watcher: 'prod',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    ]);

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.updateOperation?.id).toBe('op-agent-a');
    expect(response.data[1]?.updateOperation).toBeUndefined();
    expect(context.updateOperationStore.getActiveOperationByContainerId).not.toHaveBeenCalled();
    expect(
      context.updateOperationStore.getActiveOperationByContainerIdentity,
    ).not.toHaveBeenCalled();
  });

  test('preloaded operation projections expose compatible descriptors for overridden non-writable properties', () => {
    const container = createContainer({ id: 'c1', name: 'web', displayName: 'web' });
    Object.defineProperty(container, 'updateOperation', {
      configurable: true,
      enumerable: false,
      writable: false,
      value: {
        id: 'stale-op',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T11:59:00.000Z',
      },
    });
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => [container]),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => [
      {
        id: 'op-1',
        containerId: 'c1',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    ]);

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(Object.getOwnPropertyDescriptor(response.data[0]!, 'updateOperation')).toEqual({
      configurable: true,
      enumerable: false,
      writable: true,
      value: {
        id: 'op-1',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
  });

  test('preloaded operations fall back to legacy container names when ids are unavailable', () => {
    const containers = [createContainer({ id: 'c1', name: 'web', displayName: 'web' })];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => [
      {
        id: 'op-legacy',
        containerName: 'web',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    ]);

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.updateOperation?.id).toBe('op-legacy');
  });

  test('preloaded operations keep the newest timestamp and treat invalid timestamps as oldest', () => {
    const containers = [createContainer({ id: 'c1', name: 'web', displayName: 'web' })];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => [
      {
        id: 'op-invalid',
        containerId: 'c1',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: 'not-a-date',
      },
      {
        id: 'op-latest',
        containerId: 'c1',
        status: 'in-progress',
        phase: 'health-gate',
        updatedAt: '2026-04-01T12:01:00.000Z',
      },
      {
        id: 'op-older',
        containerId: 'c1',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T11:59:00.000Z',
      },
    ]);

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.updateOperation).toEqual({
      id: 'op-latest',
      status: 'in-progress',
      phase: 'health-gate',
      updatedAt: '2026-04-01T12:01:00.000Z',
    });
  });

  test('preloaded operations keep an existing newer timestamp when a later duplicate is older', () => {
    const containers = [createContainer({ id: 'c1', name: 'web', displayName: 'web' })];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => [
      {
        id: 'op-latest',
        containerId: 'c1',
        status: 'in-progress',
        phase: 'health-gate',
        updatedAt: '2026-04-01T12:01:00.000Z',
      },
      {
        id: 'op-older',
        containerId: 'c1',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    ]);

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.updateOperation).toEqual({
      id: 'op-latest',
      status: 'in-progress',
      phase: 'health-gate',
      updatedAt: '2026-04-01T12:01:00.000Z',
    });
  });

  test('falls back to per-container lookups when the preloaded operation list has no usable keys', () => {
    const containers = [createContainer({ id: 'c1', name: 'web', displayName: 'web' })];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    (context.updateOperationStore as any).listActiveOperations = vi.fn(() => [
      null,
      { id: 'bad-op', status: 'queued', phase: 'queued' },
      {
        id: 'also-bad',
        containerName: '',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    ]);
    (
      context.updateOperationStore.getActiveOperationByContainerId as ReturnType<typeof vi.fn>
    ).mockReturnValue({
      id: 'op-fallback',
      containerId: 'c1',
      status: 'in-progress',
      phase: 'pulling',
      updatedAt: '2026-04-01T12:00:00.000Z',
    });

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(context.updateOperationStore.getActiveOperationByContainerId).toHaveBeenCalledWith('c1');
    expect(response.data[0]?.updateOperation?.id).toBe('op-fallback');
  });

  test('preserves store-level rollback filtering after downstream transforms', () => {
    const containers = [
      createContainer({ id: 'c1', name: 'service', displayName: 'service' }),
      createContainer({ id: 'c2', name: 'worker', displayName: 'worker' }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 2),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => [
        items[0]!,
        {
          ...items[1]!,
          name: 'worker-old-1773933154786',
          displayName: 'worker-old-1773933154786',
        },
      ]),
    };

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(context.getContainersFromStore).toHaveBeenCalledWith(
      {
        excludeRollbackContainers: true,
      },
      { limit: 10, offset: 0, sort: 'name' },
    );
    expect(response.total).toBe(2);
    expect(response.data).toHaveLength(2);
    expect(response.hasMore).toBe(false);
    expect(response._links).toEqual({
      self: '/api/v1/containers?limit=10&offset=0',
    });
  });

  test('strips vulnerability arrays from security payloads when includeVulnerabilities is false', () => {
    const containers = [
      createContainer({
        id: 'c1',
        name: 'service',
        security: {
          scan: {
            vulnerabilities: ['v1'],
          },
          updateScan: {
            vulnerabilities: ['v2'],
          },
        },
      }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.security?.scan?.vulnerabilities).toEqual([]);
    expect(response.data[0]?.security?.updateScan?.vulnerabilities).toEqual([]);
  });

  test('preserves vulnerability arrays when includeVulnerabilities is true', () => {
    const containers = [
      createContainer({
        id: 'c1',
        name: 'service',
        security: {
          scan: {
            vulnerabilities: ['v1'],
          },
          updateScan: {
            vulnerabilities: ['v2'],
          },
        },
      }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { includeVulnerabilities: 'true', limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.security?.scan?.vulnerabilities).toEqual(['v1']);
    expect(response.data[0]?.security?.updateScan?.vulnerabilities).toEqual(['v2']);
  });

  test('preserves partial security payloads without inventing missing scan arrays', () => {
    const containers = [
      createContainer({
        id: 'c1',
        name: 'scan-only',
        security: {
          scan: {
            vulnerabilities: ['v1'],
          },
        },
      }),
      createContainer({
        id: 'c2',
        name: 'update-only',
        security: {
          updateScan: {
            vulnerabilities: ['v2'],
          },
        },
      }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 2),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.security?.scan?.vulnerabilities).toEqual([]);
    expect(response.data[0]?.security?.updateScan).toBeUndefined();
    expect(response.data[1]?.security?.scan).toBeUndefined();
    expect(response.data[1]?.security?.updateScan?.vulnerabilities).toEqual([]);
  });

  test('strips vulnerabilities without eagerly reading unrelated enumerable properties', () => {
    const container = createContainer({
      id: 'c1',
      name: 'service',
      security: {
        scan: {
          vulnerabilities: ['v1'],
        },
      },
    });
    const expensiveGetter = vi.fn(() => {
      throw new Error('unexpected eager property read');
    });
    Object.defineProperty(container, 'expensive', {
      enumerable: true,
      get: expensiveGetter,
    });

    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => [container]),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.id).toBe('c1');
    expect(response.data[0]?.security?.scan?.vulnerabilities).toEqual([]);
    expect(expensiveGetter).not.toHaveBeenCalled();
  });

  test('pushes watched-kind all through the filter pipeline without forcing full collection', () => {
    const containers = [
      createContainer({
        id: 'c1',
        name: 'watched',
        labels: {
          'dd.watch': 'true',
        },
      }),
      createContainer({
        id: 'c2',
        name: 'unwatched',
      }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => containers.length),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { kind: 'all', limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(context.getContainersFromStore).toHaveBeenCalledWith(
      { excludeRollbackContainers: true },
      { limit: 10, offset: 0, sort: 'name' },
    );
    expect(context.getContainerCountFromStore).toHaveBeenCalledWith({
      excludeRollbackContainers: true,
    });
    expect(response.total).toBe(2);
    expect(response.data).toHaveLength(2);
  });

  test('pushes status and watcher filters into the store query', () => {
    const containers = [createContainer({ id: 'c1', name: 'service' })];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    buildContainerListResponse(
      context,
      { status: 'update-available', watcher: 'local', limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );
    buildContainerListResponse(
      context,
      { status: 'running', limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(context.getContainersFromStore).toHaveBeenNthCalledWith(
      1,
      { watcher: 'local', updateAvailable: true, excludeRollbackContainers: true },
      { limit: 10, offset: 0, sort: 'name' },
    );
    expect(context.getContainersFromStore).toHaveBeenNthCalledWith(
      2,
      { status: 'running', excludeRollbackContainers: true },
      { limit: 10, offset: 0, sort: 'name' },
    );
  });

  test('uses the default sort with zero limit without looking up counts', () => {
    const containers = [
      createContainer({ id: 'c1', name: 'beta' }),
      createContainer({ id: 'c2', name: 'alpha' }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { limit: '0', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(context.getContainersFromStore).toHaveBeenCalledWith(
      { excludeRollbackContainers: true },
      { limit: 0, offset: 0, sort: 'name' },
    );
    expect(context.getContainerCountFromStore).not.toHaveBeenCalled();
    expect(response.total).toBe(2);
    expect(response.data).toHaveLength(2);
    expect(response.hasMore).toBe(false);
  });

  test('pushes explicit sorting and pagination into the store', () => {
    const containers = [
      createContainer({ id: 'c1', name: 'beta' }),
      createContainer({ id: 'c2', name: 'alpha' }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => [containers[1]!]),
      getContainerCountFromStore: vi.fn(() => 2),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { sort: 'name', limit: '1', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(context.getContainersFromStore).toHaveBeenCalledWith(
      { excludeRollbackContainers: true },
      { limit: 1, offset: 0, sort: 'name' },
    );
    expect(context.getContainerCountFromStore).toHaveBeenCalledWith({
      excludeRollbackContainers: true,
    });
    expect(response.total).toBe(2);
    expect(response.data).toHaveLength(1);
    expect(response.data[0]?.name).toBe('alpha');
    expect(response.hasMore).toBe(true);
  });

  test('applies default name sorting before pagination across successive pages', () => {
    const containers = [
      createContainer({ id: 'c-zulu', name: 'zulu', watcher: 'a-watcher' }),
      createContainer({ id: 'c-alpha', name: 'alpha', watcher: 'b-watcher' }),
      createContainer({ id: 'c-mike', name: 'mike', watcher: 'c-watcher' }),
    ];
    const getContainersFromStore = vi.fn(
      (
        _query: Record<string, unknown>,
        options: { limit: number; offset: number; sort?: string },
      ) => {
        const ordered =
          options.sort === 'name'
            ? [...containers].sort((left, right) => left.name.localeCompare(right.name))
            : containers;
        return ordered.slice(options.offset, options.offset + options.limit);
      },
    );
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore,
      getContainerCountFromStore: vi.fn(() => containers.length),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const firstPage = buildContainerListResponse(
      context,
      { limit: '2', offset: '0' } as any,
      '/api/v1/containers',
    );
    const secondPage = buildContainerListResponse(
      context,
      { limit: '2', offset: '2' } as any,
      '/api/v1/containers',
    );

    expect([...firstPage.data, ...secondPage.data].map((container) => container.name)).toEqual([
      'alpha',
      'mike',
      'zulu',
    ]);
    expect(getContainersFromStore).toHaveBeenNthCalledWith(
      1,
      { excludeRollbackContainers: true },
      { limit: 2, offset: 0, sort: 'name' },
    );
    expect(getContainersFromStore).toHaveBeenNthCalledWith(
      2,
      { excludeRollbackContainers: true },
      { limit: 2, offset: 2, sort: 'name' },
    );
  });

  test('delegates sorting without count lookup when pagination is zeroed', () => {
    const containers = [
      createContainer({ id: 'c1', name: 'beta' }),
      createContainer({ id: 'c2', name: 'alpha' }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { sort: 'name', limit: '0', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(context.getContainersFromStore).toHaveBeenCalledWith(
      { excludeRollbackContainers: true },
      { limit: 0, offset: 0, sort: 'name' },
    );
    expect(context.getContainerCountFromStore).not.toHaveBeenCalled();
    expect(response.total).toBe(2);
    expect(response.data).toHaveLength(2);
    expect(response.hasMore).toBe(false);
  });

  test('strips sbom, updateSbom, signature, and updateSignature from security when includeVulnerabilities is false', () => {
    const sbomDoc = { generator: 'trivy', formats: ['spdx-json'], documents: { large: true } };
    const sigDoc = { verifier: 'cosign', status: 'verified', signatures: 1 };
    const containers = [
      createContainer({
        id: 'c1',
        name: 'service',
        security: {
          scan: {
            status: 'passed',
            summary: { unknown: 0, low: 1, medium: 0, high: 0, critical: 0 },
            vulnerabilities: [],
          },
          updateScan: { status: 'passed', vulnerabilities: [] },
          sbom: sbomDoc,
          updateSbom: sbomDoc,
          signature: sigDoc,
          updateSignature: sigDoc,
        } as any,
      }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.security?.sbom).toBeUndefined();
    expect(response.data[0]?.security?.updateSbom).toBeUndefined();
    expect(response.data[0]?.security?.signature).toBeUndefined();
    expect(response.data[0]?.security?.updateSignature).toBeUndefined();
    // scan and updateScan are still present (only vulnerabilities stripped)
    expect(response.data[0]?.security?.scan?.status).toBe('passed');
    expect(response.data[0]?.security?.scan?.summary).toEqual({
      unknown: 0,
      low: 1,
      medium: 0,
      high: 0,
      critical: 0,
    });
  });

  test('strips sbom, updateSbom, signature, and updateSignature from security even when includeVulnerabilities is true', () => {
    const sbomDoc = { generator: 'trivy', formats: ['spdx-json'], documents: { large: true } };
    const sigDoc = { verifier: 'cosign', status: 'verified', signatures: 1 };
    const containers = [
      createContainer({
        id: 'c1',
        name: 'service',
        security: {
          scan: { status: 'passed', vulnerabilities: ['v1'] },
          updateScan: { status: 'passed', vulnerabilities: ['v2'] },
          sbom: sbomDoc,
          updateSbom: sbomDoc,
          signature: sigDoc,
          updateSignature: sigDoc,
        } as any,
      }),
    ];
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => containers),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { includeVulnerabilities: 'true', limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    // Vulnerabilities are preserved when explicitly opted in
    expect(response.data[0]?.security?.scan?.vulnerabilities).toEqual(['v1']);
    expect(response.data[0]?.security?.updateScan?.vulnerabilities).toEqual(['v2']);
    // Detail-only fields are always stripped regardless of includeVulnerabilities
    expect(response.data[0]?.security?.sbom).toBeUndefined();
    expect(response.data[0]?.security?.updateSbom).toBeUndefined();
    expect(response.data[0]?.security?.signature).toBeUndefined();
    expect(response.data[0]?.security?.updateSignature).toBeUndefined();
  });

  test('returns container unchanged when security is absent', () => {
    const container = createContainer({ id: 'c1', name: 'no-security' });
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => [container]),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    const response = buildContainerListResponse(
      context,
      { limit: '10', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(response.data[0]?.security).toBeUndefined();
    expect(response.data[0]?.id).toBe('c1');
  });

  test('stripping detail-only security fields does not mutate the underlying store container', () => {
    const sbomDoc = { generator: 'trivy', formats: ['spdx-json'], documents: { large: true } };
    const container = createContainer({
      id: 'c1',
      name: 'service',
      security: {
        scan: { status: 'passed', vulnerabilities: ['v1'] },
        sbom: sbomDoc,
        signature: { verifier: 'cosign', status: 'verified', signatures: 1 },
      } as any,
    });
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => [container]),
      getContainerCountFromStore: vi.fn(() => 1),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };

    buildContainerListResponse(context, { limit: '10', offset: '0' } as any, '/api/v1/containers');

    // The underlying store container must not be mutated
    expect((container.security as any).sbom).toBe(sbomDoc);
    expect((container.security as any).signature).toBeDefined();
    expect((container.security as any).scan.vulnerabilities).toEqual(['v1']);
  });
});

describe('attachUpdateEligibility / buildEligibilityContext', () => {
  // Helper: container with a raw tag update so computeUpdateEligibility reaches getActiveOperation
  function createContainerWithUpdate(overrides: Partial<Container> = {}): Container {
    return createContainer({
      result: { tag: '1.1.0' },
      updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
      ...overrides,
    });
  }

  describe('image preload', () => {
    afterEach(() => {
      resetImagePreloads();
    });

    test('exposes preload state for the current candidate without internal keys', () => {
      const container = createContainerWithUpdate({ result: { tag: '1.1.0', digest: 'sha256:a' } });
      setImagePreload(container, {
        status: 'done',
        image: 'org/web@sha256:a',
        digest: 'sha256:a',
        candidate: 'sha256:a',
        host: 'local.local',
      });
      const result = attachUpdateEligibility(createMockContext(), container) as any;
      expect(result.imagePreload).toEqual({
        status: 'done',
        image: 'org/web@sha256:a',
        digest: 'sha256:a',
        updatedAt: expect.any(String),
      });
    });

    test('omits stale or missing preload state', () => {
      const container = createContainerWithUpdate({ result: { tag: '1.1.0', digest: 'sha256:b' } });
      expect((attachUpdateEligibility(createMockContext(), container) as any).imagePreload).toBe(
        undefined,
      );
      setImagePreload(container, {
        status: 'done',
        image: 'org/web@sha256:a',
        candidate: 'sha256:a',
        host: 'local.local',
      });
      expect((attachUpdateEligibility(createMockContext(), container) as any).imagePreload).toBe(
        undefined,
      );
    });
  });

  describe('effective auto-rollback', () => {
    afterEach(() => {
      delete ddEnvVars.DD_ROLLBACK_AUTO;
    });

    test.each([
      ['no label, global on', {}, 'true', true],
      ['no label, global off', {}, 'false', false],
      ['label false beats global on', { 'dd.rollback.auto': 'false' }, 'true', false],
      ['label true beats global off', { 'dd.rollback.auto': 'true' }, 'false', true],
    ])('%s', (_name, labels, globalDefault, expected) => {
      ddEnvVars.DD_ROLLBACK_AUTO = globalDefault;
      const result = attachUpdateEligibility(
        createMockContext(),
        createContainerWithUpdate({ labels }),
      ) as any;
      expect(result.effectiveRollback.auto).toBe(expected);
    });

    test('resolves window and interval from labels, then the global defaults', () => {
      ddEnvVars.DD_ROLLBACK_WINDOW = '120000';
      ddEnvVars.DD_ROLLBACK_INTERVAL = '5000';
      const result = attachUpdateEligibility(
        createMockContext(),
        createContainerWithUpdate({ labels: { 'dd.rollback.window': '90000' } }),
      ) as any;
      delete ddEnvVars.DD_ROLLBACK_WINDOW;
      delete ddEnvVars.DD_ROLLBACK_INTERVAL;
      expect(result.effectiveRollback).toEqual({ auto: false, window: 90000, interval: 5000 });
    });
  });

  test('supplies the global update mode and lets a stricter group policy lower it', () => {
    const context = createMockContext();
    expect(
      (attachUpdateEligibility(context, createContainerWithUpdate()) as any).updateEligibility
        .updateMode,
    ).toEqual({ value: 'auto', source: 'global' });

    const grouped = createContainerWithUpdate({
      groupPolicy: {
        id: 'policy-1',
        group: 'payments',
        revision: 1,
        updatePolicy: {},
        actions: { updateMode: 'manual' },
      },
    });
    expect((attachUpdateEligibility(context, grouped) as any).updateEligibility.updateMode).toEqual(
      { value: 'manual', source: 'group', group: 'payments' },
    );
    vi.mocked(getUpdateMode).mockReturnValueOnce('notify');
    expect((attachUpdateEligibility(context, grouped) as any).updateEligibility.updateMode).toEqual(
      { value: 'notify', source: 'global' },
    );
  });

  test('notification preferences do not block an otherwise eligible update', () => {
    const autoTrigger = {
      type: 'docker',
      agent: undefined,
      configuration: { threshold: 'all' },
      getId: () => 'docker.update',
    };
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getTriggers: vi.fn().mockReturnValue({ 'docker.update': autoTrigger }),
    };
    const reasonsFor = () =>
      (
        (attachUpdateEligibility(context, createContainerWithUpdate()) as any).updateEligibility
          .blockers as Array<{ reason: string }>
      ).map((blocker) => blocker.reason);

    expect(reasonsFor()).toEqual([]);

    mockGetNotificationRule.mockReturnValueOnce({ enabled: false });
    expect(reasonsFor()).toEqual([]);
  });

  test('calls getTriggers when it is defined on the context', () => {
    const getTriggers = vi.fn().mockReturnValue({});
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getTriggers,
    };
    const container = createContainerWithUpdate();
    attachUpdateEligibility(context, container);
    expect(getTriggers).toHaveBeenCalled();
  });

  test('reports a closed maintenance window from the owning watcher', () => {
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getWatchers: vi.fn().mockReturnValue({
        'docker.local': { isMaintenanceWindowOpen: vi.fn().mockReturnValue(false) },
      }),
    };

    const result = attachUpdateEligibility(context, createContainerWithUpdate());

    expect(
      (result as any).updateEligibility.blockers.find(
        (blocker: any) => blocker.reason === 'maintenance-window-closed',
      ),
    ).toBeDefined();
  });

  test('uses the agent-prefixed watcher id for maintenance-window state', () => {
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getWatchers: vi.fn().mockReturnValue({
        'edge.docker.local': { isMaintenanceWindowOpen: vi.fn().mockReturnValue(false) },
      }),
    };

    const result = attachUpdateEligibility(
      context,
      createContainerWithUpdate({ agent: 'edge', watcher: 'local' }),
    );

    expect(
      (result as any).updateEligibility.blockers.some(
        (blocker: any) => blocker.reason === 'maintenance-window-closed',
      ),
    ).toBe(true);
  });

  test('uses masked maintenance-window state from a remote agent watcher', () => {
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getWatchers: vi.fn().mockReturnValue({
        'edge.docker.local': { configuration: { maintenancewindowopen: false } },
      }),
    };

    const result = attachUpdateEligibility(
      context,
      createContainerWithUpdate({ agent: 'edge', watcher: 'local' }),
    );

    expect(
      (result as any).updateEligibility.blockers.some(
        (blocker: any) => blocker.reason === 'maintenance-window-closed',
      ),
    ).toBe(true);
  });

  test('prefers the live watcher method over masked configuration', () => {
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getWatchers: vi.fn().mockReturnValue({
        'docker.local': {
          configuration: { maintenancewindowopen: false },
          isMaintenanceWindowOpen: vi.fn().mockReturnValue(true),
        },
      }),
    };

    const result = attachUpdateEligibility(context, createContainerWithUpdate());

    expect(
      (result as any).updateEligibility.blockers.some(
        (blocker: any) => blocker.reason === 'maintenance-window-closed',
      ),
    ).toBe(false);
  });

  test.each([
    ['watcher is unavailable', {}],
    ['watcher method is unavailable', { 'docker.local': {} }],
  ])('fails open when the %s', (_scenario, watchers) => {
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getWatchers: vi.fn().mockReturnValue(watchers),
    };

    const result = attachUpdateEligibility(context, createContainerWithUpdate());

    expect(
      (result as any).updateEligibility.blockers.some(
        (blocker: any) => blocker.reason === 'maintenance-window-closed',
      ),
    ).toBe(false);
  });

  test('returns active-operation from legacy by-identity operation when byId is missing', () => {
    // byId=undefined, byIdentity has no containerId → isLegacyOp=true → matched=byIdentity
    const context: CrudHandlerContext = {
      ...createMockContext(),
      updateOperationStore: {
        ...createMockContext().updateOperationStore,
        getActiveOperationByContainerId: vi.fn().mockReturnValue(undefined),
        getActiveOperationByContainerIdentity: vi.fn().mockReturnValue({
          id: 'op-1',
          status: 'in-progress',
          updatedAt: '2026-04-23T12:00:00.000Z', // also tests updatedAt string branch
        }), // no containerId → isLegacyOp=true
      },
    };
    const container = createContainerWithUpdate();
    const result = attachUpdateEligibility(context, container);
    const blocker = (result as any).updateEligibility.blockers.find(
      (b: any) => b.reason === 'active-operation',
    );
    expect(blocker).toBeDefined();
    expect(blocker.details.operationId).toBe('op-1');
  });

  test('byId=undefined and scoped byIdentity returns an op → active-operation blocker is attached', () => {
    // After #411: identity scoping is done inside the store function, not via post-call guard.
    // If byIdentity returns a result, it belongs to the same agent+watcher, so it should be used.
    const context: CrudHandlerContext = {
      ...createMockContext(),
      updateOperationStore: {
        ...createMockContext().updateOperationStore,
        getActiveOperationByContainerId: vi.fn().mockReturnValue(undefined),
        getActiveOperationByContainerIdentity: vi.fn().mockReturnValue({
          id: 'op-1',
          status: 'in-progress',
          phase: 'pulling',
          updatedAt: '2026-05-01T00:00:00Z',
          containerId: 'c1',
        }),
      },
    };
    const container = createContainerWithUpdate();
    const result = attachUpdateEligibility(context, container);
    expect((result as any).updateEligibility).toBeDefined();
    expect(
      (result as any).updateEligibility.blockers.find((b: any) => b.reason === 'active-operation'),
    ).toBeDefined();
  });

  test('returns undefined from getActiveOperation when matched has no valid id', () => {
    // matched object exists but has non-string id → should return undefined (line 227)
    const context: CrudHandlerContext = {
      ...createMockContext(),
      updateOperationStore: {
        ...createMockContext().updateOperationStore,
        getActiveOperationByContainerId: vi.fn().mockReturnValue({ status: 'in-progress' }), // no id
        getActiveOperationByContainerIdentity: vi.fn().mockReturnValue(undefined),
      },
    };
    const container = createContainerWithUpdate();
    const result = attachUpdateEligibility(context, container);
    expect((result as any).updateEligibility).toBeDefined();
    expect(
      (result as any).updateEligibility.blockers.find((b: any) => b.reason === 'active-operation'),
    ).toBeUndefined();
  });

  test('returns undefined from getActiveOperation when matched has invalid status', () => {
    // matched object exists, has valid id but invalid status value (line 227)
    const context: CrudHandlerContext = {
      ...createMockContext(),
      updateOperationStore: {
        ...createMockContext().updateOperationStore,
        getActiveOperationByContainerId: vi
          .fn()
          .mockReturnValue({ id: 'op-1', status: 'completed' }), // not queued/in-progress
        getActiveOperationByContainerIdentity: vi.fn().mockReturnValue(undefined),
      },
    };
    const container = createContainerWithUpdate();
    const result = attachUpdateEligibility(context, container);
    expect(
      (result as any).updateEligibility.blockers.find((b: any) => b.reason === 'active-operation'),
    ).toBeUndefined();
  });

  test('returns active-operation blocker when operation has valid id and in-progress status', () => {
    const context: CrudHandlerContext = {
      ...createMockContext(),
      updateOperationStore: {
        ...createMockContext().updateOperationStore,
        getActiveOperationByContainerId: vi
          .fn()
          .mockReturnValue({ id: 'op-1', status: 'in-progress' }),
        getActiveOperationByContainerIdentity: vi.fn().mockReturnValue(undefined),
      },
    };
    const container = createContainerWithUpdate();
    const result = attachUpdateEligibility(context, container);
    const activeOpBlocker = (result as any).updateEligibility.blockers.find(
      (b: any) => b.reason === 'active-operation',
    );
    expect(activeOpBlocker).toBeDefined();
    expect(activeOpBlocker.details.status).toBe('in-progress');
  });
});

describe('buildEligibilityContext cross-agent scoping (issue #411)', () => {
  function createContainerWithUpdate(overrides: Partial<Container> = {}): Container {
    return createContainer({
      result: { tag: '1.1.0' },
      updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
      ...overrides,
    });
  }

  test('cross-agent: scoped byIdentity returns undefined → isUpdateInProgress is false', () => {
    const container = createContainerWithUpdate({
      id: 'c-a1',
      name: 'drydock-agent',
      agent: 'agent-A',
      watcher: 'local',
    });
    const context: CrudHandlerContext = {
      ...createMockContext(),
      updateOperationStore: {
        ...createMockContext().updateOperationStore,
        getActiveOperationByContainerId: vi.fn().mockReturnValue(undefined),
        getActiveOperationByContainerIdentity: vi.fn().mockReturnValue(undefined), // agent-B op filtered out
      },
    };

    const result = attachUpdateEligibility(context, container);

    expect(
      (result as any).updateEligibility.blockers.find((b: any) => b.reason === 'active-operation'),
    ).toBeUndefined();
  });

  test('same-agent: scoped byIdentity returns op → isUpdateInProgress is true', () => {
    const container = createContainerWithUpdate({
      id: 'c-a1',
      name: 'drydock-agent',
      agent: 'agent-A',
      watcher: 'local',
    });
    const context: CrudHandlerContext = {
      ...createMockContext(),
      updateOperationStore: {
        ...createMockContext().updateOperationStore,
        getActiveOperationByContainerId: vi.fn().mockReturnValue(undefined),
        getActiveOperationByContainerIdentity: vi.fn().mockReturnValue({
          id: 'op-a1',
          status: 'in-progress',
          updatedAt: '2026-05-01T00:00:00Z',
        }),
      },
    };

    const result = attachUpdateEligibility(context, container);

    expect(
      (result as any).updateEligibility.blockers.find((b: any) => b.reason === 'active-operation'),
    ).toBeDefined();
  });

  describe('agent-mismatch severity during registration window (#605)', () => {
    function mismatchedDockerTrigger() {
      return {
        type: 'docker',
        agent: 'agent-a',
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
    }

    test('downgrades to soft when the container agent is still completing registration', () => {
      const container = createContainerWithUpdate({ agent: 'agent-b' });
      const getAgent = vi.fn().mockReturnValue({ isRegisteringComponents: true });
      const context: CrudHandlerContext = {
        ...createMockContext(),
        getTriggers: vi
          .fn()
          .mockReturnValue({ 'docker.update': mismatchedDockerTrigger() } as never),
        getAgent,
      };

      const result = attachUpdateEligibility(context, container);

      const blocker = (result as any).updateEligibility.blockers.find(
        (b: any) => b.reason === 'agent-mismatch',
      );
      expect(blocker).toBeDefined();
      expect(blocker.severity).toBe('soft');
      expect(getAgent).toHaveBeenCalledWith('agent-b');
    });

    test('stays hard when the agent is not pending registration', () => {
      const container = createContainerWithUpdate({ agent: 'agent-b' });
      const context: CrudHandlerContext = {
        ...createMockContext(),
        getTriggers: vi
          .fn()
          .mockReturnValue({ 'docker.update': mismatchedDockerTrigger() } as never),
        getAgent: vi.fn().mockReturnValue(undefined),
      };

      const result = attachUpdateEligibility(context, container);

      const blocker = (result as any).updateEligibility.blockers.find(
        (b: any) => b.reason === 'agent-mismatch',
      );
      expect(blocker).toBeDefined();
      expect(blocker.severity).toBe('hard');
    });

    test('falls back to an empty agent name when the container has no agent', () => {
      const container = createContainerWithUpdate();
      const getAgent = vi.fn().mockReturnValue(undefined);
      const context: CrudHandlerContext = {
        ...createMockContext(),
        getTriggers: vi
          .fn()
          .mockReturnValue({ 'docker.update': mismatchedDockerTrigger() } as never),
        getAgent,
      };

      const result = attachUpdateEligibility(context, container);

      const blocker = (result as any).updateEligibility.blockers.find(
        (b: any) => b.reason === 'agent-mismatch',
      );
      expect(blocker).toBeDefined();
      expect(getAgent).toHaveBeenCalledWith('');
    });
  });
});

describe('createGetContainersHandler', () => {
  test('returns 400 when the list builder throws', () => {
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => {
        throw new Error('bad list query');
      }),
    };
    const handler = createGetContainersHandler(context);
    const req = { query: {} } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;

    handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'bad list query', code: 'bad-request' });
  });

  test('returns a generic invalid request message when the list builder throws a string', () => {
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => {
        throw 'bad list query';
      }),
    };
    const handler = createGetContainersHandler(context);
    const req = { query: {} } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;

    handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Invalid request', code: 'bad-request' });
  });
});

describe('a list for a key restricted to some containers', () => {
  const agentA1 = createContainer({ id: 'a1', name: 'alpha', agent: 'edge-a' });
  const agentA2 = createContainer({ id: 'a2', name: 'bravo', agent: 'edge-a' });
  const agentB1 = createContainer({ id: 'b1', name: 'charlie', agent: 'edge-b' });
  const local1 = createContainer({ id: 'l1', name: 'delta' });
  const fleet = [agentA1, agentB1, local1, agentA2];
  const inEdgeA = (container: Container) => container.agent === 'edge-a';

  function contextFor(everything: Container[]): CrudHandlerContext {
    return {
      ...createMockContext(),
      getContainersFromStore: vi.fn(() => everything),
      getContainersRawFromStore: vi.fn(() => everything),
      getContainerCountFromStore: vi.fn(() => everything.length),
      redactContainersRuntimeEnv: vi.fn((items: Container[]) => items),
    };
  }

  test('only returns containers inside the restrictions, and counts only those', () => {
    const response = buildContainerListResponse(
      contextFor(fleet),
      {} as any,
      '/api/v1/containers',
      inEdgeA,
    );

    expect(response.data.map((container) => container.id)).toEqual(['a1', 'a2']);
    expect(response.total).toBe(2);
    expect(response.hasMore).toBe(false);
  });

  test('filters before it pages, so totals and page boundaries describe the scoped list', () => {
    const context = contextFor(fleet);
    const first = buildContainerListResponse(
      context,
      { limit: '1', offset: '0' } as any,
      '/api/v1/containers',
      inEdgeA,
    );
    const second = buildContainerListResponse(
      context,
      { limit: '1', offset: '1' } as any,
      '/api/v1/containers',
      inEdgeA,
    );

    expect(first.data.map((container) => container.id)).toEqual(['a1']);
    expect(first.total).toBe(2);
    expect(first.hasMore).toBe(true);
    expect(second.data.map((container) => container.id)).toEqual(['a2']);
    expect(second.total).toBe(2);
    expect(second.hasMore).toBe(false);
    // Out-of-scope rows never reach the store's own counter, which would count the whole fleet.
    expect(context.getContainerCountFromStore).not.toHaveBeenCalled();
  });

  test('a list with nothing inside the restrictions is empty, not an error', () => {
    const response = buildContainerListResponse(
      contextFor([agentB1, local1]),
      {} as any,
      '/api/v1/containers',
      inEdgeA,
    );

    expect(response.data).toEqual([]);
    expect(response.total).toBe(0);
  });

  test('dependency badge counts only see edges between containers inside the restrictions', () => {
    const db = createContainer({ id: 'a1', name: 'db', agent: 'edge-a' });
    const inScopeDependent = createContainer({
      id: 'a2',
      name: 'api',
      agent: 'edge-a',
      dependsOn: ['db'],
    } as any);
    const outOfScopeDependent = createContainer({
      id: 'b1',
      name: 'other',
      agent: 'edge-b',
      dependsOn: ['db'],
    } as any);
    const context = contextFor([db, inScopeDependent, outOfScopeDependent]);

    const response = buildContainerListResponse(context, {} as any, '/api/v1/containers', inEdgeA);

    expect(response.data.find((container) => container.id === 'a1')).toEqual(
      expect.objectContaining({ dependentCount: 1 }),
    );
  });

  test('a maturity-filtered list is scoped when the key is restricted and whole when it is not', () => {
    const context = contextFor(fleet);
    const query = { maturity: 'hot' } as any;

    const scoped = buildContainerListResponse(context, query, '/api/v1/containers', inEdgeA);
    const unscoped = buildContainerListResponse(context, query, '/api/v1/containers');

    // No fixture has a mature update, so the maturity filter empties both. What
    // matters is that the full-collection path ran for each without a scope filter.
    expect(scoped.total).toBe(0);
    expect(unscoped.total).toBe(0);
    expect(context.getContainersFromStore).toHaveBeenCalledTimes(2);
  });

  test('an unrestricted list is untouched: the store still counts and pages', () => {
    const context = contextFor(fleet);

    const response = buildContainerListResponse(
      context,
      { limit: '2', offset: '0' } as any,
      '/api/v1/containers',
    );

    expect(context.getContainerCountFromStore).toHaveBeenCalled();
    expect(response.total).toBe(fleet.length);
  });

  describe('through the request handler', () => {
    function restrictedRequest(restrictions?: Record<string, string[]>) {
      return {
        query: {},
        principal: {
          kind: 'api-key',
          username: 'bot',
          keyId: 'abcdef012345',
          scopes: ['read'],
          parentKeyId: null,
          ...(restrictions ? { restrictions } : {}),
        },
      } as any;
    }

    test('applies the filter from the key on the request', () => {
      const handler = createGetContainersHandler(contextFor(fleet));
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;

      handler(restrictedRequest({ agents: ['edge-b', '@controller'] }), res);

      const body = res.json.mock.calls[0][0];
      expect(body.data.map((container: Container) => container.id)).toEqual(['b1', 'l1']);
      expect(body.total).toBe(2);
    });

    test('leaves an unrestricted key and a session with the whole fleet', () => {
      for (const req of [restrictedRequest(), { query: {} }]) {
        const handler = createGetContainersHandler(contextFor(fleet));
        const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;

        handler(req, res);

        expect(res.json.mock.calls[0][0].total).toBe(fleet.length);
      }
    });
  });
});

describe('eligibility on a container projected for the API', () => {
  test('still names the Drydock override that blocks the trigger', () => {
    const overridden = createContainer({
      result: { tag: '1.1.0' },
      updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
      actionTriggerInclude: 'other.trigger',
      labelOwned: {
        v: 1,
        declared: {},
        declaredSources: {},
        sources: { actionTriggerInclude: 'override' },
      },
    } as Partial<Container>);
    const context: CrudHandlerContext = {
      ...createMockContext(),
      getTriggers: () =>
        ({
          'docker.update': {
            type: 'docker',
            configuration: { auto: 'oninclude', threshold: 'all' },
            getId: () => 'docker.update',
          },
        }) as never,
    };

    const projected = toApiContainer(overridden);
    expect((projected as { labelOwned?: unknown }).labelOwned).toBeUndefined();
    const result = attachUpdateEligibility(context, projected) as any;

    expect(
      result.updateEligibility.blockers.find((b: any) => b.reason === 'trigger-not-included')
        ?.message,
    ).toBe("Trigger not matched by the Drydock override of dd.action.include='other.trigger'.");
  });
});
