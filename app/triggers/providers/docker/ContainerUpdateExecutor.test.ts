import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createPullStream } from '../../../test/pull-stream.js';
import {
  buildContainerLockKey,
  getUpdateLockSnapshot,
  withContainerUpdateLocks,
} from '../../../updates/update-locks.js';
import { attachCreatedContainerCandidate } from './created-container-candidate.js';
import Docker from './Docker.js';
import { cancelRollbackMonitor, registerRollbackMonitor } from './rollback-monitor-registry.js';
import { assertNoSharedNamespaceDependents } from './SharedNamespaceDependents.js';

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
  const mockStartHealthGateHeartbeat = vi.fn(() => mockCancelHeartbeat);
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
    mockIsOperationCancelRequested: vi.fn(() => false),
    mockGetRecentTerminalSucceededOperationByContainerIdentity: vi.fn(() => undefined),
    mockHasOtherActiveOperationByContainerIdentity: vi.fn(() => false),
    MockOperationCancelledError,
    mockStartHealthGateHeartbeat,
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
import { HealthGateUnansweredError } from './docker-read-deadline.js';

function createContainer(overrides = {}) {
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

function createCurrentContainerSpec(overrides = {}) {
  return {
    Name: '/web',
    Id: 'old-container-id',
    State: {
      Running: false,
    },
    HostConfig: {
      AutoRemove: false,
    },
    Config: {
      Image: 'ghcr.io/acme/web:1.0.0',
    },
    ...overrides,
  };
}

function createContext(overrides = {}) {
  const currentContainer = {
    rename: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
  };
  const newContainer = {
    inspect: vi.fn().mockResolvedValue({ Id: 'new-container-id', State: { Running: true } }),
    stop: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const dockerApi = {
    getContainer: vi.fn(),
  };

  return {
    dockerApi,
    auth: { username: 'bot', password: 'token' },
    newImage: 'ghcr.io/acme/web:1.0.1',
    currentContainer,
    currentContainerSpec: createCurrentContainerSpec(),
    newContainer,
    ...overrides,
  };
}

function createLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
  };
}

function createExecutor(overrides = {}) {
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
  });
  executor.postStartLivenessGraceMs = 0;
  executor.sleep = vi.fn().mockResolvedValue(undefined);
  return executor;
}

const BUILD_IMAGE = `sha256:${'a'.repeat(64)}`;
const PREVIOUS_IMAGE = `sha256:${'b'.repeat(64)}`;

function builtImageFixture(runtimeOverrides = {}, containerOverrides = {}, executorOverrides = {}) {
  const container = createContainer({ watcher: 'local', ...containerOverrides });
  const context = createContext();
  context.dockerApi.listContainers = vi.fn().mockResolvedValue([]);
  const inspect = createCurrentContainerSpec({
    State: { Running: true },
    Id: container.id,
    Name: `/${container.name}`,
    Image: PREVIOUS_IMAGE,
    ...runtimeOverrides,
  });
  context.currentContainer.inspect.mockResolvedValue(inspect);
  context.dockerApi.getContainer.mockReturnValue(context.currentContainer);
  context.newContainer.inspect.mockResolvedValue({
    Id: 'new-container-id',
    Image: BUILD_IMAGE,
    Config: { Image: BUILD_IMAGE },
    State: { Running: true },
  });
  const executor = createExecutor({
    bindPulledImageIdentity: vi.fn(),
    createContainer: vi.fn().mockResolvedValue(context.newContainer),
    cloneContainer: vi.fn((_current, image) => ({ Image: image, Labels: { service: 'web' } })),
    ...executorOverrides,
  });
  const plan = {
    hostId: 'docker.local',
    buildId: 'build-1',
    tag: 'me/web:stable',
    imageId: BUILD_IMAGE,
    targets: [{ id: container.id, name: container.name, previousImageId: PREVIOUS_IMAGE }],
  };
  const request = {
    plan,
    validate: vi.fn().mockResolvedValue(plan),
    verifyAndPrepare: vi.fn().mockResolvedValue(undefined),
    recheck: vi.fn().mockResolvedValue(undefined),
    afterReplace: vi.fn().mockResolvedValue(undefined),
  };
  return {
    container,
    context,
    inspect,
    executor,
    request,
    execute: () =>
      executor.executeBuiltImage(context.dockerApi, container as never, createLog(), request),
  };
}

/** What recovery finds when both containers of an interrupted update are still there. */
const dockerWithRunningContainers = {
  getContainer: () => ({ inspect: async () => ({ State: { Running: true } }) }),
};

function foundReplacement(Id = 'new-container-id') {
  return {
    container: {},
    inspection: { Id, Config: { Image: 'ghcr.io/acme/web:1.0.1' }, State: { Running: true } },
  };
}

const foundRenamedOld = {
  container: {},
  inspection: { Id: 'old-id', State: { Running: false } },
};

/** A Docker API whose only container is up, for a lone replacement that gets checked again. */
const runningDockerApi = () => ({
  getContainer: vi.fn(() => ({
    inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
  })),
});

describe('ContainerUpdateExecutor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInsertOperation.mockReturnValue({ id: 'op-1' });
    mockReopenTerminalOperation.mockReturnValue({ id: 'op-1' });
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(undefined);
    mockGetInProgressOperationByContainerId.mockReturnValue(undefined);
    mockGetOperationById.mockReturnValue(undefined);
    mockIsOperationCancelRequested.mockReturnValue(false);
    mockStartHealthGateHeartbeat.mockReturnValue(mockCancelHeartbeat);
    mockHasOtherActiveOperationByContainerIdentity.mockReturnValue(false);
    mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
  });

  describe('local build recreation', () => {
    test('keeps the build marker of the queued row when it starts', async () => {
      const buildRecreate = { buildId: 'build-1', imageId: BUILD_IMAGE, tag: 't', actor: 'ann' };
      const { container, context, executor, request } = builtImageFixture();
      mockGetOperationById.mockReturnValue({
        id: 'op-1',
        status: 'queued',
        container: { ...container, buildRecreate },
      });
      mockUpdateOperation.mockReturnValue({ id: 'op-1' });

      await executor.executeBuiltImage(
        context.dockerApi,
        container as never,
        createLog(),
        request,
        { operationId: 'op-1' },
      );

      expect(mockUpdateOperation).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ container: { ...container, buildRecreate } }),
      );
    });

    test('holds the normal update lock and verifies the pinned image before stop and start', async () => {
      const harness = builtImageFixture({}, {}, { hasHealthcheckConfigured: vi.fn(() => true) });
      const { container, context, executor, request, execute } = harness;
      const lockKey = buildContainerLockKey(container);
      request.validate.mockImplementation(async () => {
        expect(getUpdateLockSnapshot().held).toContain(lockKey);
        return request.plan;
      });
      const outer = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const holding = withContainerUpdateLocks([lockKey], () => {
        held.resolve();
        return outer.promise;
      });
      await held.promise;
      const updating = execute();
      expect(request.validate).not.toHaveBeenCalled();
      outer.resolve();
      await holding;
      await expect(updating).resolves.toBe(true);

      expect(request.validate).toHaveBeenCalledTimes(2);
      expect(request.validate).toHaveBeenCalledWith('build-1', [container.id], context.dockerApi);
      expect(request.verifyAndPrepare).toHaveBeenCalledWith('op-1', BUILD_IMAGE);
      expect(executor.pullImage).not.toHaveBeenCalled();
      expect(executor.bindPulledImageIdentity).not.toHaveBeenCalled();
      expect(executor.getCloneRuntimeConfigOptions).toHaveBeenCalledWith(
        context.dockerApi,
        harness.inspect,
        BUILD_IMAGE,
        expect.anything(),
      );
      expect(executor.createContainer).toHaveBeenCalledWith(
        context.dockerApi,
        {
          Image: BUILD_IMAGE,
          Labels: { service: 'web', 'dd.runtime.build.image': `${BUILD_IMAGE} me/web:stable` },
        },
        container.name,
        expect.anything(),
      );
      expect(context.newContainer.inspect).toHaveBeenCalledBefore(executor.stopContainer as never);
      expect(executor.waitForContainerHealthy).toHaveBeenCalledOnce();
      expect(mockInsertOperation).toHaveBeenCalledWith(
        expect.objectContaining({ phase: 'prepare', targetImage: BUILD_IMAGE }),
      );
    });

    test.each([
      [{ approvedDigest: { digest: BUILD_IMAGE } }],
      [{ dispatchedDigest: { digest: BUILD_IMAGE } }],
      [{ securityFastLane: true }],
      [{ maturityAdmission: { digest: BUILD_IMAGE } }],
      [{ updatePolicy: { maturityMode: 'mature' } }],
    ])('refuses unverifiable registry digest policies (%j)', async (overrides) => {
      const { execute, request, context } = builtImageFixture({}, overrides);
      await expect(execute()).rejects.toThrow('cannot satisfy the required registry digest policy');
      expect(request.validate).not.toHaveBeenCalled();
      expect(context.currentContainer.rename).not.toHaveBeenCalled();
    });

    test.each([
      { Config: { Labels: { 'com.docker.compose.project': 'test' } } },
      { Config: { Labels: { 'com.docker.compose.service': 'web' } } },
      { Config: { Labels: { 'com.docker.swarm.service.name': 'stack_web' } } },
      { HostConfig: { AutoRemove: true } },
    ])('refuses unsupported Docker execution paths (%j)', async (overrides) => {
      const { execute, request, context } = builtImageFixture(overrides);
      await expect(execute()).rejects.toThrow('Compose, Swarm or auto-remove');
      expect(request.verifyAndPrepare).not.toHaveBeenCalled();
      expect(context.currentContainer.rename).not.toHaveBeenCalled();
    });

    test('refuses a non-native Docker trigger', async () => {
      const { execute, request } = builtImageFixture(
        {},
        {},
        { getTriggerId: () => 'dockercompose.update' },
      );
      await expect(execute()).rejects.toThrow('requires a native Docker action');
      expect(request.validate).not.toHaveBeenCalled();
    });

    test.each([
      { NetworkMode: 'container:container-id' },
      { VolumesFrom: ['web:ro'] },
      { PidMode: 'container:container-id' },
      { PidMode: 'container:web' },
      { IpcMode: 'container:container-id' },
      { IpcMode: 'container:web' },
    ])('refuses owners of unselected borrowers before any side effect (%j)', async (HostConfig) => {
      const { executor, execute, context, container, request } = builtImageFixture();
      context.dockerApi.listContainers.mockResolvedValue([{ Id: container.id }, { Id: 'sidecar' }]);
      context.dockerApi.getContainer.mockImplementation((id) =>
        id === 'sidecar'
          ? { inspect: async () => ({ Id: id, HostConfig }) }
          : context.currentContainer,
      );
      await expect(execute()).rejects.toThrow('shares this container');
      expect(request.verifyAndPrepare).not.toHaveBeenCalled();
      expect(mockInsertOperation).not.toHaveBeenCalled();
      expect(context.currentContainer.rename).not.toHaveBeenCalled();
      expect(executor.startContainer).not.toHaveBeenCalled();
    });

    test.each([
      { NetworkMode: 'container:gateway-id' },
      { PidMode: 'container:gateway-id' },
      { IpcMode: 'container:gateway-id' },
    ])('recreates a selected borrower into the same owner (%j)', async (HostConfig) => {
      const harness = builtImageFixture(
        { HostConfig },
        {},
        { cloneContainer: vi.fn((current, image) => ({ Image: image, ...current })) },
      );

      await expect(harness.execute()).resolves.toBe(true);

      expect(harness.executor.createContainer).toHaveBeenCalledWith(
        harness.context.dockerApi,
        expect.objectContaining({ HostConfig }),
        'web',
        expect.anything(),
      );
    });

    test('records the image it replaced and the image it built as the versions', async () => {
      const { execute } = builtImageFixture(
        {},
        { updateKind: { localValue: '1', remoteValue: '2' } },
      );

      await execute();

      expect(mockInsertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          fromVersion: `sha256:${'b'.repeat(12)}`,
          toVersion: `sha256:${'a'.repeat(12)}`,
          targetImage: BUILD_IMAGE,
        }),
      );
    });

    test('reports a rolled-back build by its images, not the registry candidate', async () => {
      const recordRollbackTelemetry = vi.fn();
      const harness = builtImageFixture(
        {},
        { updateKind: { localValue: '1', remoteValue: '2' } },
        { recordRollbackTelemetry },
      );
      harness.context.newContainer.inspect.mockResolvedValue({ Image: PREVIOUS_IMAGE });

      await expect(harness.execute()).rejects.toThrow('recorded build image');

      expect(recordRollbackTelemetry).toHaveBeenCalledWith(
        expect.objectContaining({
          fromVersion: `sha256:${'a'.repeat(12)}`,
          toVersion: `sha256:${'b'.repeat(12)}`,
        }),
      );
    });

    test('matches a borrower by an abbreviated ID and ignores other namespace modes', async () => {
      const id = 'f'.repeat(64);
      const owner = { Id: id, Name: '/web' };
      const borrower = (HostConfig: object) => ({
        listContainers: async () => [{ Id: 'sidecar' }],
        getContainer: () => ({ inspect: async () => ({ Id: 'sidecar', HostConfig }) }),
      });

      await expect(
        assertNoSharedNamespaceDependents(
          borrower({ PidMode: `container:${id.slice(0, 12)}` }),
          owner,
        ),
      ).rejects.toThrow('network, PID or IPC namespace');
      await expect(
        assertNoSharedNamespaceDependents(
          borrower({ PidMode: 'host', IpcMode: 'shareable', NetworkMode: 'bridge' }),
          owner,
        ),
      ).resolves.toBeUndefined();
    });

    test('keeps the late borrower check for one that appears while the image is gated', async () => {
      const { execute, request, context, executor, container } = builtImageFixture();
      context.dockerApi.getContainer.mockImplementation((id) =>
        id === 'sidecar'
          ? { inspect: async () => ({ Id: id, HostConfig: { IpcMode: 'container:web' } }) }
          : context.currentContainer,
      );
      request.verifyAndPrepare.mockImplementation(async () => {
        context.dockerApi.listContainers.mockResolvedValue([
          { Id: container.id },
          { Id: 'sidecar' },
        ]);
      });

      await expect(execute()).rejects.toThrow('shares this container');
      expect(context.currentContainer.rename).not.toHaveBeenCalled();
      expect(executor.stopContainer).not.toHaveBeenCalled();
    });

    const realHealthcheckDetection = {
      hasHealthcheckConfigured: (spec) =>
        Boolean(spec.State?.Health) || Boolean(spec.Config?.Healthcheck?.Test),
    };

    function replacementWith(harness, Config) {
      harness.context.newContainer.inspect.mockResolvedValue({
        Id: 'new-container-id',
        Image: BUILD_IMAGE,
        Config,
        State: { Running: true },
      });
    }

    test('health gates a healthcheck that only the new build declares', async () => {
      const harness = builtImageFixture(
        {},
        {},
        {
          ...realHealthcheckDetection,
          waitForContainerHealthy: vi.fn().mockRejectedValue(new Error('reported unhealthy')),
        },
      );
      replacementWith(harness, { Healthcheck: { Test: ['CMD', 'false'] } });

      await expect(harness.execute()).rejects.toThrow('reported unhealthy');

      expect(harness.executor.waitForContainerHealthy).toHaveBeenCalledWith(
        harness.context.newContainer,
        'web',
        expect.anything(),
        expect.any(Number),
      );
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'rolled-back' }),
      );
      expect(harness.request.afterReplace).not.toHaveBeenCalled();
    });

    test('does not wait for health when the new build drops the old healthcheck', async () => {
      const harness = builtImageFixture(
        { State: { Running: true, Health: { Status: 'healthy' } } },
        {},
        realHealthcheckDetection,
      );
      replacementWith(harness, {});

      await expect(harness.execute()).resolves.toBe(true);

      expect(harness.executor.waitForContainerHealthy).not.toHaveBeenCalled();
    });

    test.each([
      ['has no configuration', { Id: 'new-container-id', Image: BUILD_IMAGE }],
      ['cannot be inspected', new Error('inspect refused')],
    ])('keeps the old container running when the replacement %s', async (_name, result) => {
      const { execute, context, executor } = builtImageFixture();
      context.newContainer.inspect.mockImplementation(async () => {
        if (result instanceof Error) throw result;
        return result;
      });

      await expect(execute()).rejects.toThrow(
        result instanceof Error ? 'inspect refused' : 'configuration could not be read',
      );

      expect(executor.stopContainer).not.toHaveBeenCalled();
    });

    test('runs the follow-up work under the lock, bound to the replacement', async () => {
      const { execute, request, container } = builtImageFixture();
      const lockKey = buildContainerLockKey(container);
      request.afterReplace.mockImplementation(async () => {
        expect(getUpdateLockSnapshot().held).toContain(lockKey);
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-1',
          expect.objectContaining({ status: 'succeeded' }),
        );
      });

      await expect(execute()).resolves.toBe(true);

      expect(request.afterReplace).toHaveBeenCalledExactlyOnceWith('new-container-id');
      expect(getUpdateLockSnapshot().held).not.toContain(lockKey);
    });

    test('rechecks policy under the lock before anything is touched', async () => {
      const { execute, request, context, container } = builtImageFixture();
      request.recheck.mockImplementation(async () => {
        expect(getUpdateLockSnapshot().held).toContain(buildContainerLockKey(container));
        throw new Error('Updates are set to notify only');
      });

      await expect(execute()).rejects.toThrow('notify only');

      expect(request.validate).not.toHaveBeenCalled();
      expect(context.currentContainer.inspect).not.toHaveBeenCalled();
      expect(request.verifyAndPrepare).not.toHaveBeenCalled();
      expect(mockInsertOperation).not.toHaveBeenCalled();
      expect(mockUpdateOperation).not.toHaveBeenCalled();
      expect(context.currentContainer.rename).not.toHaveBeenCalled();
    });

    test('rechecks policy again after the gates, right before the old container is renamed', async () => {
      const { execute, request, context } = builtImageFixture();
      const calls: string[] = [];
      request.recheck.mockImplementation(async () => {
        calls.push('recheck');
      });
      request.verifyAndPrepare.mockImplementation(async () => {
        calls.push('gates');
      });
      context.currentContainer.rename.mockImplementation(async () => {
        calls.push('rename');
      });

      await execute();

      expect(calls).toStrictEqual(['recheck', 'gates', 'recheck', 'rename']);
    });

    test('leaves the old container alone when policy changed while the image was gated', async () => {
      const { execute, request, context, executor } = builtImageFixture();
      request.recheck
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('Updates are set to notify only'));

      await expect(execute()).rejects.toThrow('notify only');

      expect(context.currentContainer.rename).not.toHaveBeenCalled();
      expect(executor.stopContainer).not.toHaveBeenCalled();
      expect(executor.createContainer).not.toHaveBeenCalled();
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({
          status: 'failed',
          lastError: 'Updates are set to notify only',
        }),
      );
    });

    test('requires live inventory and does not cascade to other containers', async () => {
      const cascade = vi.fn();
      const { executor, execute, context, container } = builtImageFixture(
        {},
        {},
        {
          recreateSharedNamespaceDependents: cascade,
        },
      );
      const list = context.dockerApi.listContainers;
      context.dockerApi.listContainers = undefined;
      await expect(execute()).rejects.toThrow(
        'Unable to check whether another container depends on this one',
      );
      context.dockerApi.listContainers = list;
      list.mockResolvedValue([{ Id: container.id }, { Id: 'unrelated' }, { Id: 'removed' }]);
      context.dockerApi.getContainer.mockImplementation((id) => {
        if (id === 'removed')
          return {
            inspect: async () => {
              throw Object.assign(new Error('gone'), { statusCode: 404 });
            },
          };
        if (id === 'unrelated')
          return { inspect: async () => ({ Id: id, HostConfig: { NetworkMode: 'bridge' } }) };
        return context.currentContainer;
      });
      await expect(execute()).resolves.toBe(true);
      expect(cascade).not.toHaveBeenCalled();
      expect(executor.startContainer).toHaveBeenCalledOnce();
    });

    test.each([
      { inspection: { Id: 'sidecar' }, message: 'dependency information' },
      { inspection: { Id: 'different', HostConfig: {} }, message: 'dependency information' },
      { inspection: new Error('denied reading sidecar'), message: 'denied reading sidecar' },
    ])('refuses an uncheckable borrower (%s)', async ({ inspection, message }) => {
      const { executor, execute, context } = builtImageFixture();
      context.dockerApi.listContainers.mockResolvedValue([{ Id: 'sidecar' }]);
      context.dockerApi.getContainer.mockImplementation((id) =>
        id === 'sidecar'
          ? {
              inspect: async () => {
                if (inspection instanceof Error) throw inspection;
                return inspection;
              },
            }
          : context.currentContainer,
      );
      await expect(execute()).rejects.toThrow(message);
      expect(context.currentContainer.rename).not.toHaveBeenCalled();
      expect(executor.stopContainer).not.toHaveBeenCalled();
    });

    test.each([
      { replacement: BUILD_IMAGE, withOld: true, terminal: 'succeeded' },
      { replacement: PREVIOUS_IMAGE, withOld: true, terminal: 'failed' },
      { replacement: PREVIOUS_IMAGE, withOld: false, terminal: 'failed' },
    ])(
      'recovers only the recorded build image (%j)',
      async ({ replacement, withOld, terminal }) => {
        const recreateDependents = vi.fn();
        const executor = createExecutor({ recreateSharedNamespaceDependents: recreateDependents });
        mockGetInProgressOperationByContainerIdentity.mockReturnValue({
          id: 'built-update',
          containerId: 'old-id',
          oldContainerId: 'old-id',
          newContainerId: undefined,
          oldName: 'web',
          tempName: 'web-old-1',
          oldContainerWasRunning: true,
          targetImage: BUILD_IMAGE,
          phase: 'health-gate-passed',
        });
        const active = foundReplacement();
        vi.spyOn(executor, 'inspectContainerByIdentifier')
          .mockResolvedValueOnce({
            ...active,
            inspection: {
              ...active.inspection,
              Image: replacement,
              Config: { Image: replacement },
            },
          })
          .mockResolvedValueOnce(withOld ? foundRenamedOld : undefined);
        vi.spyOn(executor, 'stopAndRemoveContainerBestEffort').mockResolvedValue(true);

        await executor.reconcileInProgressContainerUpdateOperation(
          dockerWithRunningContainers,
          createContainer({
            id: 'new-container-id',
            identityKey: 'web',
            image: { id: BUILD_IMAGE },
          }),
          createLog(),
        );
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'built-update',
          expect.objectContaining({ status: terminal }),
        );
        expect(recreateDependents).not.toHaveBeenCalled();
      },
    );

    test.each(['unselected', 'name', 'agent'])(
      'refuses an unmatched selection (%s)',
      async (reason) => {
        const { execute, request } = builtImageFixture(
          {},
          reason === 'agent' ? { agent: 'remote' } : {},
        );
        if (reason === 'unselected') request.plan.targets = [];
        if (reason === 'name') request.plan.targets[0].name = 'other';
        await expect(execute()).rejects.toThrow('does not match the confirmed build recreation');
        expect(request.validate).not.toHaveBeenCalled();
      },
    );

    test.each([
      { buildId: 'different-build' },
      { hostId: 'docker.other' },
      { tag: 'me/web:other' },
      { imageId: PREVIOUS_IMAGE },
      { targets: [] },
      { targets: [{ id: 'container-id', name: 'other', previousImageId: PREVIOUS_IMAGE }] },
      { targets: [{ id: 'container-id', name: 'web', previousImageId: BUILD_IMAGE }] },
    ])('refuses a changed confirmation after the lifecycle hook (%j)', async (changes) => {
      const { execute, request, context, executor } = builtImageFixture();
      request.validate
        .mockResolvedValueOnce(request.plan)
        .mockResolvedValueOnce({ ...request.plan, ...changes });
      await expect(execute()).rejects.toThrow('changed after confirmation');
      expect(request.verifyAndPrepare).toHaveBeenCalledOnce();
      expect(context.currentContainer.rename).not.toHaveBeenCalled();
      expect(executor.stopContainer).not.toHaveBeenCalled();
    });

    test.each([
      { Id: 'different-container' },
      { Name: '/changed' },
      { State: { Running: false } },
      { Image: BUILD_IMAGE },
    ])('refuses a runtime change between preflight and inspect (%j)', async (change) => {
      const { execute, context } = builtImageFixture(change);
      await expect(execute()).rejects.toThrow('changed after confirmation');
      expect(context.currentContainer.rename).not.toHaveBeenCalled();
    });

    test('stops on a failed policy or unavailable signature before touching the running container', async () => {
      const { execute, request, context, executor, container } = builtImageFixture();
      const monitor = new AbortController();
      registerRollbackMonitor(container, monitor);
      try {
        request.verifyAndPrepare.mockRejectedValueOnce(
          new Error('Required signature is unavailable'),
        );
        await expect(execute()).rejects.toThrow('Required signature is unavailable');
        expect(monitor.signal.aborted).toBe(false);
        request.validate.mockRejectedValueOnce(new Error('Build result moved'));
        await expect(execute()).rejects.toThrow('Build result moved');
        expect(monitor.signal.aborted).toBe(false);
        context.currentContainer.rename.mockRejectedValueOnce(new Error('Rename failed'));
        await expect(execute()).rejects.toThrow('Rename failed');
        expect(monitor.signal.aborted).toBe(false);
        expect(executor.stopContainer).not.toHaveBeenCalled();
        await expect(execute()).resolves.toBe(true);
        expect(monitor.signal.aborted).toBe(true);
      } finally {
        cancelRollbackMonitor(container);
      }
    });

    test('dry run does not cancel the existing rollback monitor or replace the container', async () => {
      const { execute, executor, container, request } = builtImageFixture(
        {},
        {},
        {
          getConfiguration: () => ({ dryrun: true }),
        },
      );
      const monitor = new AbortController();
      registerRollbackMonitor(container, monitor);
      try {
        await expect(execute()).resolves.toBe(false);
        expect(monitor.signal.aborted).toBe(false);
        expect(executor.createContainer).not.toHaveBeenCalled();
        expect(request.afterReplace).not.toHaveBeenCalled();
      } finally {
        cancelRollbackMonitor(container);
      }
    });

    test.each([{ Id: 'unexpected', Image: PREVIOUS_IMAGE }, { Image: BUILD_IMAGE }])(
      'rolls back a replacement that cannot be confirmed before switching traffic (%j)',
      async (inspection) => {
        const { execute, context, executor } = builtImageFixture();
        context.newContainer.inspect.mockResolvedValue(inspection);
        await expect(execute()).rejects.toThrow(
          'replacement does not use the recorded build image',
        );
        expect(executor.stopContainer).not.toHaveBeenCalledWith(
          context.currentContainer,
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
        );
        expect(executor.startContainer).not.toHaveBeenCalledWith(
          context.newContainer,
          expect.anything(),
          expect.anything(),
        );
        expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'web' });
      },
    );
  });

  describe('local build recreation bookkeeping', () => {
    test('updates the queued operation it was handed instead of opening another', async () => {
      mockGetOperationById.mockReturnValue({ id: 'queued-1', status: 'queued' });
      mockUpdateOperation.mockReturnValue({ id: 'queued-1' });
      const { executor, context, container, request } = builtImageFixture();

      await expect(
        executor.executeBuiltImage(context.dockerApi, container as never, createLog(), request, {
          operationId: 'queued-1',
        }),
      ).resolves.toBe(true);

      expect(mockInsertOperation).not.toHaveBeenCalled();
      expect(mockUpdateOperation).toHaveBeenCalledWith(
        'queued-1',
        expect.objectContaining({ targetImage: BUILD_IMAGE, status: 'in-progress' }),
      );
      expect(request.verifyAndPrepare).toHaveBeenCalledWith('queued-1', BUILD_IMAGE);
    });

    test('leaves the registry candidate rollback record alone on success and on rollback', async () => {
      const persistRollbackState = vi.fn();
      const succeeded = builtImageFixture({}, {}, { persistRollbackState });
      await expect(succeeded.execute()).resolves.toBe(true);

      const failed = builtImageFixture({}, {}, { persistRollbackState });
      failed.context.newContainer.inspect.mockResolvedValue({ Image: PREVIOUS_IMAGE });
      await expect(failed.execute()).rejects.toThrow('recorded build image');

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'rolled-back' }),
      );
      expect(persistRollbackState).not.toHaveBeenCalled();
    });

    test('does not record a registry rollback when recovery restores an interrupted build', async () => {
      const persistRollbackState = vi.fn();
      const executor = createExecutor({
        persistRollbackState,
        isContainerNotFoundError: vi.fn(() => true),
      });
      mockGetInProgressOperationByContainerIdentity.mockReturnValue({
        id: 'built-update',
        status: 'in-progress',
        phase: 'renamed',
        containerName: 'web',
        oldName: 'web',
        tempName: 'web-old-1',
        oldContainerWasRunning: false,
        oldContainerStopped: false,
        targetImage: BUILD_IMAGE,
      });
      const restored = {
        inspect: vi.fn().mockResolvedValue({ State: { Running: false } }),
        rename: vi.fn().mockResolvedValue(undefined),
      };
      const dockerApi = {
        getContainer: vi.fn((name: string) =>
          name === 'web-old-1'
            ? restored
            : {
                inspect: vi.fn().mockRejectedValue(new Error('not found')),
                rename: vi.fn().mockResolvedValue(undefined),
              },
        ),
      };

      await executor.reconcileInProgressContainerUpdateOperation(
        dockerApi,
        createContainer(),
        createLog(),
      );

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'built-update',
        expect.objectContaining({ status: 'rolled-back' }),
      );
      expect(persistRollbackState).not.toHaveBeenCalled();
    });
  });

  test('constructor provides default configuration fallback', () => {
    const executor = new ContainerUpdateExecutor({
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
    expect(executor.getConfiguration()).toEqual({});
  });

  test('constructor should throw when required dependencies are missing', () => {
    expect(() => new ContainerUpdateExecutor({} as never)).toThrow(
      'ContainerUpdateExecutor requires dependency "getTriggerId"',
    );
  });

  test('inspectContainerByIdentifier returns inspection result or undefined when missing/failing', async () => {
    const inspect = vi.fn().mockResolvedValue({ State: { Running: true } });
    const dockerApi = {
      getContainer: vi.fn(() => ({ inspect })),
    };
    const executor = createExecutor();
    const log = createLog();

    await expect(
      executor.inspectContainerByIdentifier(dockerApi, undefined, log),
    ).resolves.toBeUndefined();
    await expect(
      executor.inspectContainerByIdentifier(dockerApi, 'container-id', log),
    ).resolves.toEqual({
      container: { inspect },
      inspection: { State: { Running: true } },
    });

    dockerApi.getContainer = vi.fn(() => ({
      inspect: vi.fn().mockRejectedValue(new Error('boom')),
    }));
    await expect(
      executor.inspectContainerByIdentifier(dockerApi, 'container-id', log),
    ).resolves.toEqual({ unknownError: 'boom' });
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to inspect container container-id during recovery (boom)',
    );
  });

  test('inspectContainerByIdentifier suppresses warning when error is a container-not-found error', async () => {
    const dockerApi = {
      getContainer: vi.fn(() => ({
        inspect: vi.fn().mockRejectedValue(new Error('no such container')),
      })),
    };
    const executor = createExecutor({
      isContainerNotFoundError: vi.fn(() => true),
    });
    const log = createLog();

    await expect(
      executor.inspectContainerByIdentifier(dockerApi, 'gone-container', log),
    ).resolves.toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('stopAndRemoveContainerBestEffort handles missing, stop failure, and remove failure cases', async () => {
    const log = createLog();
    const executor = createExecutor();

    vi.spyOn(executor, 'inspectContainerByIdentifier').mockResolvedValueOnce(undefined);
    await expect(executor.stopAndRemoveContainerBestEffort({}, 'temp', log)).resolves.toBe(false);

    const runningContainer = {
      stop: vi.fn().mockRejectedValue(new Error('stop failed')),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(executor, 'inspectContainerByIdentifier').mockResolvedValueOnce({
      container: runningContainer,
      inspection: { State: { Running: true } },
    });
    await expect(executor.stopAndRemoveContainerBestEffort({}, 'temp', log)).resolves.toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      'Failed to stop stale container temp during recovery (stop failed)',
    );

    const slowContainer = {
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(executor, 'inspectContainerByIdentifier').mockResolvedValueOnce({
      container: slowContainer,
      inspection: { State: { Running: true }, Config: { StopTimeout: 75 } },
    });
    await expect(executor.stopAndRemoveContainerBestEffort({}, 'temp', log)).resolves.toBe(true);
    expect(slowContainer.stop).toHaveBeenCalledWith({ t: 75 });

    const stoppedContainer = {
      stop: vi.fn(),
      remove: vi.fn().mockRejectedValue(new Error('remove failed')),
    };
    vi.spyOn(executor, 'inspectContainerByIdentifier').mockResolvedValueOnce({
      container: stoppedContainer,
      inspection: { State: { Running: false } },
    });
    await expect(executor.stopAndRemoveContainerBestEffort({}, 'temp', log)).resolves.toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      'Failed to remove stale container temp during recovery (remove failed)',
    );
  });

  test('reconcileInProgressContainerUpdateOperation no-ops when no pending operation exists', async () => {
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(undefined);
    const executor = createExecutor();

    await expect(
      executor.reconcileInProgressContainerUpdateOperation({}, createContainer(), createLog()),
    ).resolves.toBeUndefined();

    expect(mockUpdateOperation).not.toHaveBeenCalled();
  });

  test('reconcile ignores same-name in-progress operations for a different container id', async () => {
    mockGetInProgressOperationByContainerIdentity.mockReturnValue({
      id: 'other-host-op',
      containerId: 'other-host-container-id',
      oldName: 'docker-socket-proxy',
      tempName: 'docker-socket-proxy-old-1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    });
    const executor = createExecutor();
    const inspectSpy = vi.spyOn(executor, 'inspectContainerByIdentifier');

    await executor.reconcileInProgressContainerUpdateOperation(
      {},
      createContainer({ id: 'current-host-container-id', name: 'docker-socket-proxy' }),
      createLog(),
    );

    expect(mockGetInProgressOperationByContainerId).toHaveBeenCalledWith(
      'current-host-container-id',
    );
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('reconcile recovers a match found via new_container_id instead of discarding it as an identity mismatch (review finding 6)', async () => {
    // getInProgressOperationByContainerId matches on EITHER container_id or
    // new_container_id. Here the container we're reconciling IS the
    // operation's new_container_id (the post-update container), so the
    // operation's own `containerId` field still holds the pre-update id and
    // never equals container.id. That is the whole point of an id-based
    // match, not a stale-identity collision, so it must not be discarded by
    // the identity cross-check that exists for the identity-based fallback.
    const pending = {
      id: 'op-1',
      containerId: 'old-container-id',
      newContainerId: 'current-container-id',
      phase: 'health-gate-passed',
      oldName: 'web',
      tempName: 'web-old-1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerId.mockReturnValue(pending);

    const executor = createExecutor();
    executor.postStartLivenessGraceMs = 1;
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(foundReplacement('current-container-id'))
      .mockResolvedValueOnce(foundRenamedOld);
    vi.spyOn(executor, 'stopAndRemoveContainerBestEffort').mockResolvedValueOnce(false);
    const log = createLog();

    await executor.reconcileInProgressContainerUpdateOperation(
      dockerWithRunningContainers,
      createContainer({ id: 'current-container-id' }),
      log,
    );

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Found in-progress update operation op-1'),
    );
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'succeeded',
        phase: 'recovered-cleanup-temp',
      }),
    );
  });

  test('reconcile accepts a same-identity fallback match as the replacement when the target image confirms it (DR-122)', async () => {
    // getContainerIdBestEffort() never captured newContainerId, so the
    // operation is only found via the identity fallback and its own
    // containerId still holds the pre-update id — it can never equal the
    // replacement container's fresh id. The target image is the only
    // discriminator left to tell this apart from a real identity-key
    // collision, and it matches here, so the fallback must be accepted
    // rather than discarded.
    const pending = {
      id: 'op-replacement',
      containerId: 'old-container-id',
      newContainerId: undefined,
      phase: 'health-gate-passed',
      oldName: 'web',
      tempName: 'web-old-1',
      targetImage: 'ghcr.io/acme/web:1.0.1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerId.mockReturnValue(undefined);
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    executor.postStartLivenessGraceMs = 1;
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(foundReplacement('replacement-container-id'))
      .mockResolvedValueOnce(foundRenamedOld);
    vi.spyOn(executor, 'stopAndRemoveContainerBestEffort').mockResolvedValueOnce(false);
    const log = createLog();

    await executor.reconcileInProgressContainerUpdateOperation(
      dockerWithRunningContainers,
      createContainer({
        id: 'replacement-container-id',
        image: { name: 'ghcr.io/acme/web', tag: { value: '1.0.1' } },
      }),
      log,
    );

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Found in-progress update operation op-replacement'),
    );
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-replacement',
      expect.objectContaining({
        status: 'succeeded',
        phase: 'recovered-cleanup-temp',
      }),
    );
  });

  test('reconcile rejects a same-identity fallback match as a collision when the target image does not match (DR-122)', async () => {
    // Same shape as the accepted-replacement case above — no newContainerId,
    // a different id found by identity — but this time the running image
    // does not match what the operation was updating to, so it's a genuine
    // same-identity-key collision with an unrelated container, not our own
    // replacement, and must stay discarded.
    const pending = {
      id: 'op-collision',
      containerId: 'other-container-id',
      newContainerId: undefined,
      oldName: 'web',
      tempName: 'web-old-1',
      targetImage: 'ghcr.io/acme/web:1.0.1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerId.mockReturnValue(undefined);
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    const inspectSpy = vi.spyOn(executor, 'inspectContainerByIdentifier');

    await executor.reconcileInProgressContainerUpdateOperation(
      {},
      createContainer({
        id: 'unrelated-container-id',
        image: { name: 'ghcr.io/acme/web', tag: { value: '2.0.0' } },
      }),
      createLog(),
    );

    expect(inspectSpy).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('reconcile rejects a same-identity fallback match when the container has no image name to compare (DR-122)', async () => {
    // Same ambiguous shape again, but this time the container we're
    // reconciling has no image.name to build a comparable reference from —
    // the discriminator can't confirm a replacement, so it must not accept
    // the fallback on the strength of nothing.
    const pending = {
      id: 'op-no-image',
      containerId: 'other-container-id',
      newContainerId: undefined,
      oldName: 'web',
      tempName: 'web-old-1',
      targetImage: 'ghcr.io/acme/web:1.0.1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerId.mockReturnValue(undefined);
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    const inspectSpy = vi.spyOn(executor, 'inspectContainerByIdentifier');

    await executor.reconcileInProgressContainerUpdateOperation(
      {},
      createContainer({
        id: 'unrelated-container-id',
        image: { tag: { value: '1.0.1' } },
      }),
      createLog(),
    );

    expect(inspectSpy).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('reconcile ignores same-name in-progress operations from a different agent (issue #411)', async () => {
    // With the single durable identityKey signature there is no filter object
    // to short-circuit on; the store call is scoped by the container's own
    // identityKey and simply doesn't match agent-B's operation because the
    // identity keys differ.
    mockGetInProgressOperationByContainerId.mockReturnValue(undefined);
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(undefined); // scoped call filtered out agent-B op
    const executor = createExecutor();
    const log = createLog();

    await executor.reconcileInProgressContainerUpdateOperation(
      {},
      createContainer({
        id: 'c-agent-a',
        name: 'docker-socket-proxy',
        agent: 'agent-A',
        watcher: 'local',
        identityKey: 'agent-A::local::docker-socket-proxy',
      }),
      log,
    );

    expect(mockGetInProgressOperationByContainerIdentity).toHaveBeenCalledWith(
      'agent-A::local::docker-socket-proxy',
    );

    // No reconciliation warning should be emitted
    expect(log.warn).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('reconcile marks success when both active and temp containers exist', async () => {
    const pending = {
      id: 'op-1',
      phase: 'health-gate-passed',
      newContainerId: 'new-container-id',
      oldName: 'web',
      tempName: 'web-old-1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    executor.postStartLivenessGraceMs = 1;
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(foundReplacement())
      .mockResolvedValueOnce(foundRenamedOld);
    vi.spyOn(executor, 'stopAndRemoveContainerBestEffort').mockResolvedValueOnce(false);

    await executor.reconcileInProgressContainerUpdateOperation(
      dockerWithRunningContainers,
      createContainer(),
      createLog(),
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'succeeded',
        phase: 'recovered-cleanup-temp',
      }),
    );
  });

  test('reconcile records successful cleanup details when stale temp container is removed', async () => {
    const pending = {
      id: 'op-1',
      phase: 'health-gate-passed',
      newContainerId: 'new-container-id',
      oldName: 'web',
      tempName: 'web-old-1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    executor.postStartLivenessGraceMs = 1;
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(foundReplacement())
      .mockResolvedValueOnce(foundRenamedOld);
    vi.spyOn(executor, 'stopAndRemoveContainerBestEffort').mockResolvedValueOnce(true);

    await executor.reconcileInProgressContainerUpdateOperation(
      dockerWithRunningContainers,
      createContainer(),
      createLog(),
    );

    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'startup_reconcile_cleanup_temp',
        details: 'Recovered stale renamed container web-old-1',
      }),
    );
  });

  test('reconcile restores old name when only temp container exists and restart is needed', async () => {
    const pending = {
      id: 'op-1',
      oldName: 'web',
      tempName: 'web-old-1',
      oldContainerWasRunning: true,
      oldContainerStopped: true,
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const tempContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
    };
    const restored = {
      inspect: vi
        .fn()
        .mockResolvedValueOnce({ State: { Running: false } })
        .mockResolvedValue({ State: { Running: true } }),
      start: vi.fn().mockResolvedValue(undefined),
    };
    const dockerApi = {
      getContainer: vi.fn(() => ({ ...tempContainer, ...restored })),
    };

    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ container: tempContainer, inspection: { Id: 'old-id' } });

    await executor.reconcileInProgressContainerUpdateOperation(
      dockerApi,
      createContainer(),
      createLog(),
    );

    expect(tempContainer.rename).toHaveBeenCalledWith({ name: 'web' });
    expect(restored.start).toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'rolled-back',
        phase: 'recovered-rollback',
      }),
    );
  });

  test('reconcile persists empty rollback details when restored pending operation has no errors', async () => {
    const pending = {
      id: 'op-1',
      oldName: 'web',
      tempName: 'web-old-1',
      oldContainerWasRunning: false,
      oldContainerStopped: true,
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const tempContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
    };
    const persistRollbackState = vi.fn();
    const executor = createExecutor({ persistRollbackState });
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ container: tempContainer, inspection: { Id: 'old-id' } });

    await executor.reconcileInProgressContainerUpdateOperation(
      { getContainer: vi.fn(() => tempContainer) },
      createContainer(),
      createLog(),
    );

    expect(persistRollbackState).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-id' }),
      'rolled-back',
      {
        reason: '',
        lastError: '',
      },
    );
  });

  test('reconcile restores old name without restart when the old container is still running', async () => {
    const pending = {
      id: 'op-1',
      oldName: 'web',
      tempName: 'web-old-1',
      oldContainerWasRunning: true,
      oldContainerStopped: false,
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const tempContainer = {
      rename: vi.fn().mockResolvedValue(undefined),
    };
    const restored = {
      inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
      start: vi.fn(),
    };
    const dockerApi = {
      getContainer: vi.fn(() => ({ ...tempContainer, ...restored })),
    };

    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ container: tempContainer, inspection: { Id: 'old-id' } });

    await executor.reconcileInProgressContainerUpdateOperation(
      dockerApi,
      createContainer(),
      createLog(),
    );

    expect(tempContainer.rename).toHaveBeenCalledWith({ name: 'web' });
    expect(restored.start).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'rolled-back',
        phase: 'recovered-rollback',
      }),
    );
  });

  test('reconcile records failures when restoring from temp-only state fails', async () => {
    const pending = {
      id: 'op-1',
      oldName: 'web',
      tempName: 'web-old-1',
      oldContainerWasRunning: false,
      oldContainerStopped: false,
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const tempContainer = {
      rename: vi.fn().mockRejectedValue(new Error('rename failed')),
    };

    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ container: tempContainer, inspection: { Id: 'old-id' } });

    await executor.reconcileInProgressContainerUpdateOperation(
      { getContainer: vi.fn(() => tempContainer) },
      createContainer(),
      createLog(),
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'recovery-failed',
        lastError: 'rename failed',
      }),
    );
  });

  test('reconcile records string errors when restoring from temp-only state fails with non-Error', async () => {
    const pending = {
      id: 'op-1',
      oldName: 'web',
      tempName: 'web-old-1',
      oldContainerWasRunning: false,
      oldContainerStopped: false,
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const tempContainer = {
      rename: vi.fn().mockRejectedValue('rename failed as string'),
    };

    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ container: tempContainer, inspection: { Id: 'old-id' } });

    await executor.reconcileInProgressContainerUpdateOperation(
      { getContainer: vi.fn(() => tempContainer) },
      createContainer(),
      createLog(),
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'recovery-failed',
        lastError: 'rename failed as string',
      }),
    );
  });

  test('reconcile handles active-only and missing-container recovery states', async () => {
    const pending = {
      id: 'op-1',
      oldContainerId: 'old-container-id',
      newContainerId: 'new-container-id',
      oldName: 'web',
      tempName: 'web-old-1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    const inspectSpy = vi.spyOn(executor, 'inspectContainerByIdentifier');

    inspectSpy
      .mockResolvedValueOnce({
        container: {},
        inspection: { Id: 'new-container-id', State: { Running: true } },
      })
      .mockResolvedValueOnce(undefined);
    await executor.reconcileInProgressContainerUpdateOperation(
      runningDockerApi(),
      createContainer(),
      createLog(),
    );
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'succeeded',
        phase: 'recovered-active',
      }),
    );

    inspectSpy.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    await executor.reconcileInProgressContainerUpdateOperation(
      runningDockerApi(),
      createContainer(),
      createLog(),
    );
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'recovery-missing-containers',
      }),
    );
  });

  test('reconcile does not mark an untouched original container as a successful replacement', async () => {
    const pending = {
      id: 'op-prepare',
      phase: 'prepare',
      oldContainerId: 'old-container-id',
      oldName: 'web',
      tempName: 'web-old-1',
      fromVersion: '1.0.0',
      toVersion: '1.0.1',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce({ container: {}, inspection: { Id: 'old-container-id' } })
      .mockResolvedValueOnce(undefined);

    await executor.reconcileInProgressContainerUpdateOperation(
      runningDockerApi(),
      createContainer(),
      createLog(),
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-prepare',
      expect.objectContaining({
        status: 'failed',
        phase: 'recovery-failed',
      }),
    );
    expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
      'op-prepare',
      expect.objectContaining({ status: 'succeeded' }),
    );
  });

  test('reconcile does not mark a foreign container recovered-active when its image does not match the target', async () => {
    const pending = {
      id: 'op-foreign',
      oldContainerId: 'old-container-id',
      newContainerId: 'new-container-id',
      oldName: 'web',
      tempName: 'web-old-1',
      targetImage: 'app:2.0',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce({
        container: {},
        inspection: {
          Id: 'foreign-container-id',
          State: { Running: true },
          Config: { Image: 'app:1.0' },
        },
      })
      .mockResolvedValueOnce(undefined);

    await executor.reconcileInProgressContainerUpdateOperation(
      runningDockerApi(),
      createContainer(),
      createLog(),
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-foreign',
      expect.objectContaining({
        status: 'failed',
        phase: 'recovery-failed',
        lastError: expect.stringContaining('app:1.0'),
      }),
    );
    expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
      'op-foreign',
      expect.objectContaining({ status: 'succeeded' }),
    );
  });

  test('reconcile still marks a foreign container recovered-active when its image matches the target', async () => {
    const pending = {
      id: 'op-foreign-match',
      oldContainerId: 'old-container-id',
      newContainerId: 'new-container-id',
      oldName: 'web',
      tempName: 'web-old-1',
      targetImage: 'app:2.0',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce({
        container: {},
        inspection: {
          Id: 'foreign-container-id',
          State: { Running: true },
          Config: { Image: 'app:2.0' },
        },
      })
      .mockResolvedValueOnce(undefined);

    await executor.reconcileInProgressContainerUpdateOperation(
      runningDockerApi(),
      createContainer(),
      createLog(),
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-foreign-match',
      expect.objectContaining({
        status: 'succeeded',
        phase: 'recovered-active',
      }),
    );
  });

  test('reconcile still marks recovered-active on image match when newContainerId was never captured', async () => {
    const pending = {
      id: 'op-no-new-id',
      oldContainerId: 'old-container-id',
      newContainerId: undefined,
      oldName: 'web',
      tempName: 'web-old-1',
      targetImage: 'app:2.0',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce({
        container: {},
        inspection: {
          Id: 'some-container-id',
          State: { Running: true },
          Config: { Image: 'app:2.0' },
        },
      })
      .mockResolvedValueOnce(undefined);

    await executor.reconcileInProgressContainerUpdateOperation(
      runningDockerApi(),
      createContainer(),
      createLog(),
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-no-new-id',
      expect.objectContaining({
        status: 'succeeded',
        phase: 'recovered-active',
      }),
    );
  });

  test('reconcile still marks recovered-active when the active image is the recorded target pinned to a digest', async () => {
    // `bindPulledImageIdentity` pins the replacement container to
    // `repo:tag@sha256:...`, but the operation's `targetImage` stays
    // unpinned (it is a documented API field). Without `newContainerId` to
    // identify the replacement by id, the comparison must still treat the
    // pinned form as a match rather than a foreign recreate.
    const pending = {
      id: 'op-pinned-match',
      oldContainerId: 'old-container-id',
      newContainerId: undefined,
      oldName: 'web',
      tempName: 'web-old-1',
      targetImage: 'app:2.0',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce({
        container: {},
        inspection: {
          Id: 'some-container-id',
          State: { Running: true },
          Config: { Image: `app:2.0@sha256:${'a'.repeat(64)}` },
        },
      })
      .mockResolvedValueOnce(undefined);

    await executor.reconcileInProgressContainerUpdateOperation(
      runningDockerApi(),
      createContainer(),
      createLog(),
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-pinned-match',
      expect.objectContaining({
        status: 'succeeded',
        phase: 'recovered-active',
      }),
    );
  });

  test('reconcile still marks recovered-active when no target image was recorded to check against', async () => {
    const pending = {
      id: 'op-no-target-image',
      oldContainerId: 'old-container-id',
      newContainerId: 'new-container-id',
      oldName: 'web',
      tempName: 'web-old-1',
      targetImage: undefined,
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
    };
    mockGetInProgressOperationByContainerIdentity.mockReturnValue(pending);

    const executor = createExecutor();
    vi.spyOn(executor, 'inspectContainerByIdentifier')
      .mockResolvedValueOnce({
        container: {},
        inspection: {
          Id: 'foreign-container-id',
          State: { Running: true },
          Config: { Image: 'app:1.0' },
        },
      })
      .mockResolvedValueOnce(undefined);

    await executor.reconcileInProgressContainerUpdateOperation(
      runningDockerApi(),
      createContainer(),
      createLog(),
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-no-target-image',
      expect.objectContaining({
        status: 'succeeded',
        phase: 'recovered-active',
      }),
    );
  });

  test('execute fails cleanly without renaming or creating when the container is already a rollback-orphan name', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        Name: '/web-old-1781107685468',
      }),
    });
    const executor = createExecutor();

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      /web-old-1781107685468/,
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'failed',
        lastError: expect.stringContaining('web'),
      }),
    );
    expect(context.currentContainer.rename).not.toHaveBeenCalled();
    expect(executor.createContainer).not.toHaveBeenCalled();
    expect(executor.pullImage).not.toHaveBeenCalled();
  });

  test('execute resolves the true canonical name through a doubly-nested rollback rename', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        Name: '/web-old-1781107685468-old-1781107699999',
      }),
    });
    const executor = createExecutor();

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      /web-old-1781107685468-old-1781107699999/,
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'failed',
        lastError: expect.stringContaining('squatting web '),
      }),
    );
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        lastError: expect.not.stringContaining('squatting web-old-1781107685468 '),
      }),
    );
    expect(context.currentContainer.rename).not.toHaveBeenCalled();
    expect(executor.createContainer).not.toHaveBeenCalled();
    expect(executor.pullImage).not.toHaveBeenCalled();
  });

  test('execute returns false for dry-run mode after image pull', async () => {
    const pullImage = vi.fn().mockResolvedValue(undefined);
    const log = createLog();
    const executor = createExecutor({
      getConfiguration: () => ({ dryrun: true }),
      pullImage,
    });

    await expect(executor.execute(createContext(), createContainer(), log)).resolves.toBe(false);
    expect(pullImage).toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Do not replace the existing container because dry-run mode is enabled',
    );
    expect(log.info).not.toHaveBeenCalledWith(
      'Do not replace the existing container because dry-run mode is enabled',
    );
  });

  test('execute records pull failures before rethrowing the error', async () => {
    const pullImage = vi.fn().mockRejectedValue(new Error('pull failed'));
    const executor = createExecutor({ pullImage });

    await expect(executor.execute(createContext(), createContainer(), createLog())).rejects.toThrow(
      'pull failed',
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'pull-failed',
        lastError: 'pull failed',
      }),
    );
  });

  test('execute leaves the container untouched when the real pull reports an error', async () => {
    const docker = new Docker();
    docker.configuration = { pullconcurrency: 1, pulltimeout: 1000 } as never;
    const stopContainer = vi.fn();
    const removeContainer = vi.fn();
    const createReplacement = vi.fn();
    const executor = createExecutor({
      pullImage: docker.pullImage.bind(docker),
      stopContainer,
      removeContainer,
      createContainer: createReplacement,
    });
    const context = createContext();
    Object.assign(context.dockerApi, {
      pull: vi.fn(async () => createPullStream({ errorDetail: { message: 'manifest unknown' } })),
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'manifest unknown',
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'pull-failed',
        lastError: 'manifest unknown',
      }),
    );
    expect(context.currentContainer.rename).not.toHaveBeenCalled();
    expect(stopContainer).not.toHaveBeenCalled();
    expect(removeContainer).not.toHaveBeenCalled();
    expect(createReplacement).not.toHaveBeenCalled();
  });

  test('execute updates a pre-created queued operation when runtime context provides an operation id', async () => {
    mockGetOperationById.mockReturnValue({
      id: 'queued-op',
      status: 'queued',
    });
    mockUpdateOperation.mockReturnValue({ id: 'queued-op' });
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: false },
        HostConfig: { AutoRemove: false },
      }),
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(
      executor.execute(context, createContainer(), createLog(), { operationId: ' queued-op ' }),
    ).resolves.toBe(true);

    expect(mockGetOperationById).toHaveBeenCalledWith('queued-op');
    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'queued-op',
      expect.objectContaining({
        containerId: 'container-id',
        status: 'in-progress',
        phase: 'pulling',
      }),
    );
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('execute recreates shared-namespace dependents after the running owner was replaced', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    const recreateSharedNamespaceDependents = vi.fn().mockResolvedValue(undefined);
    const log = createLog();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue({ ...context.newContainer, start: vi.fn() }),
      recreateSharedNamespaceDependents,
    });

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(recreateSharedNamespaceDependents).toHaveBeenCalledWith(
      context.dockerApi,
      'old-container-id',
      'web',
      log,
      { container: expect.objectContaining({ id: 'container-id' }) },
    );
  });

  test('execute records dependents that could not be recreated on the operation without failing it', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue({ ...context.newContainer, start: vi.fn() }),
      recreateSharedNamespaceDependents: vi.fn().mockResolvedValue(['Unable to recreate app (x)']),
    });

    await expect(executor.execute(context, createContainer(), createLog())).resolves.toBe(true);

    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        lastError: 'dependents_recreate_failed: Unable to recreate app (x)',
      }),
    );
  });

  test('execute tolerates the operation row being closed while recording dependent failures', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue({ ...context.newContainer, start: vi.fn() }),
      recreateSharedNamespaceDependents: vi.fn().mockResolvedValue(['Unable to recreate app (x)']),
    });
    mockUpdateOperation.mockImplementation((_id, patch) => {
      if (patch && 'lastError' in patch) {
        throw new Error('row closed');
      }
      return { id: 'op-1' };
    });

    try {
      await expect(executor.execute(context, createContainer(), createLog())).resolves.toBe(true);
    } finally {
      mockUpdateOperation.mockReset();
    }
  });

  test('execute skips shared-namespace dependents when the owner was not running', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: false },
        HostConfig: { AutoRemove: false },
      }),
    });
    const recreateSharedNamespaceDependents = vi.fn().mockResolvedValue(undefined);
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      recreateSharedNamespaceDependents,
    });

    await expect(executor.execute(context, createContainer(), createLog())).resolves.toBe(true);

    expect(recreateSharedNamespaceDependents).not.toHaveBeenCalled();
  });

  test('execute keeps the update successful when recreating shared-namespace dependents throws', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    const log = createLog();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue({ ...context.newContainer, start: vi.fn() }),
      recreateSharedNamespaceDependents: vi.fn().mockRejectedValue(new Error('boom')),
    });

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('sharing the namespace of web (boom)'),
    );
  });

  test('execute performs successful update without runtime start when old container is stopped', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: false },
        HostConfig: { AutoRemove: false },
      }),
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(executor.execute(context, createContainer(), createLog())).resolves.toBe(true);

    expect(context.currentContainer.rename).toHaveBeenCalledWith({
      name: expect.stringMatching(/^web-old-/),
    });
    expect(executor.removeContainer).toHaveBeenCalled();
    expect(executor.stopContainer).not.toHaveBeenCalled();
    expect(executor.startContainer).not.toHaveBeenCalledWith(
      context.newContainer,
      'web',
      expect.anything(),
    );
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'succeeded',
        phase: 'succeeded',
      }),
    );
  });

  test('execute health-gates when healthcheck exists even if auto-rollback is disabled', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      getRollbackConfig: vi.fn(() => ({ autoRollback: false })),
      hasHealthcheckConfigured: vi.fn(() => true),
    });
    const log = createLog();

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(executor.startContainer).toHaveBeenCalledWith(context.newContainer, 'web', log);
    expect(executor.waitForContainerHealthy).toHaveBeenCalledWith(
      context.newContainer,
      'web',
      log,
      120_000,
    );
    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        phase: 'health-gate-passed',
      }),
    );
  });

  test('execute runs stop/start/health and auto-remove cleanup when old container was running', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: true },
      }),
    });
    context.newContainer.inspect.mockRejectedValueOnce(new Error('inspect unavailable'));
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      getRollbackConfig: vi.fn(() => ({ autoRollback: true })),
      hasHealthcheckConfigured: vi.fn(() => true),
      isContainerNotFoundError: vi.fn((error) => error?.message === 'gone'),
      waitContainerRemoved: vi.fn().mockRejectedValue(new Error('gone')),
    });
    const log = createLog();

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(executor.stopContainer).toHaveBeenCalledWith(
      context.currentContainer,
      expect.any(String),
      context.currentContainerSpec.Id,
      log,
      context.currentContainerSpec,
    );
    expect(executor.startContainer).toHaveBeenCalledWith(context.newContainer, 'web', log);
    expect(executor.waitForContainerHealthy).toHaveBeenCalledWith(
      context.newContainer,
      'web',
      log,
      120_000,
    );
    expect(executor.waitContainerRemoved).toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining('was already removed during cleanup'),
    );
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to inspect candidate container web after creation (inspect unavailable)',
    );
    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        phase: 'health-gate-passed',
      }),
    );
  });

  describe('containers sharing a namespace when the update is rolled back', () => {
    function setup(executorOverrides = {}) {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({ State: { Running: true } }),
      });
      context.dockerApi.listContainers = vi.fn().mockResolvedValue([]);
      const restartSharedNamespaceSharers = vi.fn().mockResolvedValue([]);
      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        hasHealthcheckConfigured: vi.fn(() => true),
        waitForContainerHealthy: vi.fn().mockRejectedValue(new Error('unhealthy')),
        restartSharedNamespaceSharers,
        ...executorOverrides,
      });
      context.currentContainer.start = vi.fn().mockResolvedValue(undefined);
      const log = createLog();
      return {
        context,
        executor,
        restart: restartSharedNamespaceSharers,
        execute: () => executor.execute(context, createContainer(), log),
      };
    }

    test('reads the sharers before the old container is touched', async () => {
      const harness = setup();

      await expect(harness.execute()).rejects.toThrow('unhealthy');

      expect(harness.context.dockerApi.listContainers.mock.invocationCallOrder[0]).toBeLessThan(
        harness.context.currentContainer.rename.mock.invocationCallOrder[0],
      );
    });

    test('restarts them once the old container is back, and records what failed', async () => {
      const harness = setup({
        restartSharedNamespaceSharers: vi.fn().mockResolvedValue(['Unable to restart app (x)']),
      });

      await expect(harness.execute()).rejects.toThrow('unhealthy');

      expect(harness.executor.restartSharedNamespaceSharers).toHaveBeenCalledWith(
        harness.context.dockerApi,
        'old-container-id',
        'web',
        expect.anything(),
        {
          container: expect.objectContaining({ name: 'web' }),
          record: expect.objectContaining({ sharers: expect.any(Map) }),
        },
      );
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({
          status: 'rolled-back',
          lastError: 'unhealthy; dependents_restart_failed: Unable to restart app (x)',
        }),
      );
    });

    test('keeps the rollback outcome when restarting them throws', async () => {
      const harness = setup({
        restartSharedNamespaceSharers: vi.fn().mockRejectedValue(new Error('boom')),
      });

      await expect(harness.execute()).rejects.toThrow('unhealthy');

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'rolled-back', lastError: 'unhealthy' }),
      );
    });

    test('leaves them alone when the old container was never stopped', async () => {
      const harness = setup({
        createContainer: vi.fn().mockRejectedValue(new Error('create failed')),
      });

      await expect(harness.execute()).rejects.toThrow('create failed');

      expect(harness.restart).not.toHaveBeenCalled();
    });
  });

  describe('an operation that ends while the last reads run', () => {
    function setup(whileReading: () => void) {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({ State: { Running: true } }),
      });
      context.dockerApi.listContainers = vi.fn(async () => {
        whileReading();
        return [];
      });
      const executor = createExecutor();
      return { context, execute: () => executor.execute(context, createContainer(), createLog()) };
    }

    test('does not rename once it has been cancelled', async () => {
      const harness = setup(() => mockIsOperationCancelRequested.mockReturnValue(true));

      await expect(harness.execute()).resolves.toBe(false);

      expect(harness.context.currentContainer.rename).not.toHaveBeenCalled();
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'failed', lastError: 'Cancelled by operator' }),
      );
    });

    test('does not rename once it has expired', async () => {
      const harness = setup(() =>
        mockUpdateOperation.mockImplementationOnce(() => {
          throw new Error('updateOperation cannot modify terminal operations');
        }),
      );

      await expect(harness.execute()).rejects.toThrow('cannot modify terminal operations');

      expect(harness.context.currentContainer.rename).not.toHaveBeenCalled();
    });
  });

  describe('health gate decided by the replacement', () => {
    function setup({ oldHealthcheck, replacement, running = true, executorOverrides = {} }) {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: running },
          Config: {
            Image: 'ghcr.io/acme/web:1.0.0',
            ...(oldHealthcheck ? { Healthcheck: { Test: ['CMD', 'true'] } } : {}),
          },
        }),
      });
      context.newContainer.inspect.mockResolvedValue({
        Id: 'new-container-id',
        State: { Running: true },
        ...replacement,
      });
      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        hasHealthcheckConfigured: Docker.prototype.hasHealthcheckConfigured,
        ...executorOverrides,
      });
      return {
        context,
        executor,
        execute: () => executor.execute(context, createContainer(), createLog()),
      };
    }

    test.each([
      ['the retry answers', 1, 0],
      ['only the start check gets an answer', 2, 10],
    ])('gates it when its first inspect stalls and %s', async (_name, stalls, graceMs) => {
      vi.useFakeTimers();
      try {
        const replacement = {
          Id: 'new-container-id',
          State: { Running: true },
          Config: { Healthcheck: { Test: ['CMD', 'false'] } },
        };
        const harness = setup({ oldHealthcheck: false, replacement });
        harness.executor.postStartLivenessGraceMs = graceMs;
        for (let stall = 0; stall < stalls; stall += 1) {
          harness.context.newContainer.inspect.mockImplementationOnce(() => new Promise(() => {}));
        }

        const run = harness.execute();
        await vi.advanceTimersByTimeAsync(70_000);

        await expect(run).resolves.toBe(true);
        expect(harness.executor.waitForContainerHealthy).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    test.each([
      ['CMD', ['CMD', 'false']],
      ['CMD-SHELL', ['CMD-SHELL', 'exit 1']],
    ])('gates a %s healthcheck that only the replacement has', async (_name, Test) => {
      const harness = setup({
        oldHealthcheck: false,
        replacement: { Config: { Healthcheck: { Test } } },
      });

      await expect(harness.execute()).resolves.toBe(true);

      // Counted first: formatting a matcher calls the handle's inspect() again.
      expect(harness.context.newContainer.inspect).toHaveBeenCalledTimes(2);
      expect(harness.executor.waitForContainerHealthy).toHaveBeenCalledWith(
        harness.context.newContainer,
        'web',
        expect.anything(),
        120_000,
      );
      expect(mockUpdateOperation).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ phase: 'health-gate-passed' }),
      );
    });

    test('keeps the old container when a newly added healthcheck fails', async () => {
      const harness = setup({
        oldHealthcheck: false,
        replacement: { Config: { Healthcheck: { Test: ['CMD', 'false'] } } },
        executorOverrides: {
          waitForContainerHealthy: vi.fn().mockRejectedValue(new Error('reported unhealthy')),
        },
      });

      await expect(harness.execute()).rejects.toThrow('reported unhealthy');

      expect(harness.executor.removeContainer).not.toHaveBeenCalled();
    });

    test('gives a newly added healthcheck the rollback window', async () => {
      const harness = setup({
        oldHealthcheck: false,
        replacement: { Config: { Healthcheck: { Test: ['CMD', 'true'] } } },
        executorOverrides: {
          getRollbackConfig: vi.fn(() => ({ autoRollback: true, rollbackWindow: 300_000 })),
        },
      });

      await harness.execute();

      expect(harness.executor.waitForContainerHealthy).toHaveBeenCalledWith(
        harness.context.newContainer,
        'web',
        expect.anything(),
        300_000,
      );
    });

    test.each([
      ['no healthcheck', {}],
      ['a disabled healthcheck', { Healthcheck: { Test: ['NONE'] } }],
      ['an empty healthcheck', { Healthcheck: { Test: [] } }],
    ])('does not gate a replacement with %s', async (_name, Config) => {
      const harness = setup({ oldHealthcheck: true, replacement: { Config } });

      await expect(harness.execute()).resolves.toBe(true);

      expect(harness.executor.waitForContainerHealthy).not.toHaveBeenCalled();
    });

    test.each([
      [true, 1],
      [false, 0],
    ])(
      'keeps the old answer (%s) when the replacement has no readable config',
      async (oldHealthcheck, gated) => {
        const harness = setup({ oldHealthcheck, replacement: {} });

        await expect(harness.execute()).resolves.toBe(true);

        expect(harness.executor.waitForContainerHealthy).toHaveBeenCalledTimes(gated);
      },
    );

    test('does not gate a stopped container', async () => {
      const harness = setup({
        oldHealthcheck: false,
        running: false,
        replacement: { Config: { Healthcheck: { Test: ['CMD', 'true'] } } },
      });

      await expect(harness.execute()).resolves.toBe(true);

      expect(harness.executor.waitForContainerHealthy).not.toHaveBeenCalled();
    });
  });

  test('execute passes rollback window to health gate when auto-rollback is enabled', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      getRollbackConfig: vi.fn(() => ({ autoRollback: true, rollbackWindow: 300_000 })),
      hasHealthcheckConfigured: vi.fn(() => true),
    });
    const log = createLog();

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(executor.waitForContainerHealthy).toHaveBeenCalledWith(
      context.newContainer,
      'web',
      log,
      300_000,
    );
  });

  test('execute rolls back when post-start liveness check sees new container exited', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    context.newContainer.inspect = vi
      .fn()
      .mockResolvedValueOnce({ Id: 'new-container-id' })
      .mockResolvedValue({
        Id: 'new-container-id',
        State: { Running: false, ExitCode: 127, Status: 'exited' },
      });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      getRollbackConfig: vi.fn(() => ({ autoRollback: false })),
      hasHealthcheckConfigured: vi.fn(() => false),
    });
    executor.postStartLivenessGraceMs = 10;

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      /exited within 10ms of start/,
    );

    expect(executor.startContainer).toHaveBeenCalledWith(
      context.newContainer,
      'web',
      expect.anything(),
    );
    expect(executor.waitForContainerHealthy).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        rollbackReason: 'start_new_failed',
        lastError: expect.stringContaining('exited within 10ms of start'),
      }),
    );
  });

  test('keeps the old container when inspection after starting the replacement stalls', async () => {
    vi.useFakeTimers();
    try {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({ State: { Running: true } }),
      });
      context.currentContainer.inspect
        .mockResolvedValueOnce({ State: { Running: false } })
        .mockResolvedValue({ State: { Running: true } });
      context.newContainer.inspect
        .mockResolvedValueOnce({ Id: 'new-container-id' })
        .mockImplementation(() => new Promise(() => {}));
      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
      });
      executor.postStartLivenessGraceMs = 10;
      const result = executor
        .execute(context, createContainer(), createLog())
        .catch((error) => error);

      await vi.advanceTimersByTimeAsync(120_000);

      expect(await result).toEqual(
        expect.objectContaining({
          message: expect.stringContaining('Unable to verify post-start liveness'),
        }),
      );
      expect(context.newContainer.inspect).toHaveBeenCalledTimes(4);
      expect(executor.removeContainer).not.toHaveBeenCalled();
      expect(executor.startContainer).toHaveBeenCalledWith(
        context.currentContainer,
        'web',
        expect.anything(),
      );
      expect(context.currentContainer.rename).toHaveBeenLastCalledWith({ name: 'web' });
    } finally {
      vi.useRealTimers();
    }
  });

  test('execute proceeds when post-start liveness check sees new container still running', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    context.newContainer.inspect = vi
      .fn()
      .mockResolvedValueOnce({ Id: 'new-container-id' })
      .mockResolvedValue({
        Id: 'new-container-id',
        State: { Running: true, ExitCode: 0 },
      });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });
    executor.postStartLivenessGraceMs = 10;

    await expect(executor.execute(context, createContainer(), createLog())).resolves.toBe(true);

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({ status: 'succeeded', phase: 'succeeded' }),
    );
  });

  test('execute confirms the replacement is running even when grace is 0', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    const inspectSpy = vi
      .fn()
      .mockResolvedValue({ Id: 'new-container-id', State: { Running: true } });
    context.newContainer.inspect = inspectSpy;
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(executor.execute(context, createContainer(), createLog())).resolves.toBe(true);

    expect(inspectSpy).toHaveBeenCalledTimes(2);
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({ status: 'succeeded', phase: 'succeeded' }),
    );
  });

  test('execute ignores non-string requested operation ids in runtime context', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: false },
        HostConfig: { AutoRemove: false },
      }),
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(
      executor.execute(context, createContainer(), createLog(), {
        operationId: 123,
      }),
    ).resolves.toBe(true);

    expect(mockInsertOperation.mock.calls.at(-1)?.[0]?.id).toBeUndefined();
  });

  test('execute ignores blank requested operation ids in runtime context', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: false },
        HostConfig: { AutoRemove: false },
      }),
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(
      executor.execute(context, createContainer(), createLog(), {
        operationId: '   ',
      }),
    ).resolves.toBe(true);

    expect(mockInsertOperation.mock.calls.at(-1)?.[0]?.id).toBeUndefined();
  });

  test('execute trims and reuses valid requested operation ids in runtime context', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: false },
        HostConfig: { AutoRemove: false },
      }),
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(
      executor.execute(context, createContainer(), createLog(), {
        operationId: ' custom-op ',
      }),
    ).resolves.toBe(true);

    expect(mockInsertOperation.mock.calls.at(-1)?.[0]?.id).toBe('custom-op');
  });

  test('execute reuses a per-container requested operation id from runtime context operationIds', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: false },
        HostConfig: { AutoRemove: false },
      }),
    });
    mockGetOperationById.mockReturnValue({
      id: 'op-from-map',
      status: 'queued',
    });
    mockUpdateOperation.mockReturnValue({ id: 'op-from-map' });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(
      executor.execute(context, createContainer(), createLog(), {
        operationIds: {
          'container-id': ' op-from-map ',
        },
      }),
    ).resolves.toBe(true);

    expect(mockGetOperationById).toHaveBeenCalledWith('op-from-map');
    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-from-map',
      expect.objectContaining({
        containerId: 'container-id',
        status: 'in-progress',
        phase: 'pulling',
      }),
    );
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('execute reuses a queued pre-created operation instead of inserting a new one', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: false },
        HostConfig: { AutoRemove: false },
      }),
    });
    mockGetOperationById.mockReturnValue({
      id: 'queued-op-1',
      status: 'queued',
    });
    mockUpdateOperation.mockReturnValue({ id: 'queued-op-1' });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(
      executor.execute(context, createContainer(), createLog(), {
        operationId: 'queued-op-1',
      }),
    ).resolves.toBe(true);

    expect(mockUpdateOperation.mock.calls[0]?.[0]).toBe('queued-op-1');
    expect(mockUpdateOperation.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        containerId: 'container-id',
        containerName: 'web',
        triggerName: 'docker.update',
        oldContainerId: 'old-container-id',
        oldName: 'web',
        tempName: expect.stringMatching(/^web-old-/),
        status: 'in-progress',
        phase: 'pulling',
      }),
    );
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('execute revives an expired pre-created operation instead of inserting a duplicate row', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: false },
        HostConfig: { AutoRemove: false },
      }),
    });
    const existingOperation = {
      id: 'queued-op-expired',
      containerId: 'container-id',
      containerName: 'web',
      status: 'failed',
      phase: 'queued',
      lastError: 'Marked failed after exceeding active update TTL',
      batchId: 'batch-1',
      queuePosition: 2,
      queueTotal: 3,
    };
    mockGetOperationById.mockImplementation(() => existingOperation);
    mockReopenTerminalOperation.mockImplementation((_id, patch) => {
      Object.assign(existingOperation, patch);
      return { ...existingOperation };
    });
    mockMarkOperationTerminal.mockImplementationOnce((_id, patch) => {
      Object.assign(existingOperation, patch);
      return { ...existingOperation };
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(
      executor.execute(context, createContainer(), createLog(), {
        operationId: 'queued-op-expired',
      }),
    ).resolves.toBe(true);

    expect(mockInsertOperation).not.toHaveBeenCalled();
    expect(mockReopenTerminalOperation.mock.calls[0]?.[0]).toBe('queued-op-expired');
    expect(mockReopenTerminalOperation.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        status: 'in-progress',
        phase: 'pulling',
        batchId: 'batch-1',
        queuePosition: 2,
        queueTotal: 3,
      }),
    );
    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'queued-op-expired',
      expect.objectContaining({
        phase: 'prepare',
      }),
    );
    expect(existingOperation.id).toBe('queued-op-expired');
    expect(existingOperation.status).toBe('succeeded');
    expect(mockGetOperationById('queued-op-expired')).toEqual(
      expect.objectContaining({
        id: 'queued-op-expired',
        status: 'succeeded',
        phase: 'succeeded',
      }),
    );
  });

  test('execute does not reopen an operator-cancelled operation', async () => {
    const context = createContext();
    mockGetOperationById.mockReturnValue({
      id: 'cancelled-op',
      containerId: 'container-id',
      containerName: 'web',
      status: 'failed',
      phase: 'failed',
      lastError: 'Cancelled by operator',
      cancelRequested: true,
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });
    const pullImage = vi.spyOn(executor as any, 'pullImage');

    await expect(
      executor.execute(context, createContainer(), createLog(), { operationId: 'cancelled-op' }),
    ).resolves.toBe(false);

    expect(mockReopenTerminalOperation).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
    expect(pullImage).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).not.toHaveBeenCalled();
    expect(executor.createContainer).not.toHaveBeenCalled();
  });

  test('execute rolls back and rethrows original error when rollback succeeds', async () => {
    const context = createContext();
    const createContainerError = new Error('create failed');
    const executor = createExecutor({
      createContainer: vi.fn().mockRejectedValue(createContainerError),
      buildRuntimeConfigCompatibilityError: vi.fn(() => undefined),
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'create failed',
    );

    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'web' });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'rolled-back',
        rollbackReason: 'create_new_failed',
      }),
    );
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        container: expect.anything(),
        outcome: 'success',
        reason: 'create_new_failed',
        details: expect.stringContaining('Rollback completed after create_new_failed'),
        fromVersion: '1.0.1',
        toVersion: '1.0.0',
      }),
    );
  });

  test('execute cleans up the orphaned candidate attached to a post-create network connect failure', async () => {
    const context = createContext();
    const orphanCandidate = {
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const connectError = new Error('connect EACCES: denied by socket proxy');
    attachCreatedContainerCandidate(connectError, orphanCandidate);
    const executor = createExecutor({
      // Simulates Docker.createContainer: the container was created, but the
      // additional-network connect failed, so createContainer itself rejects
      // with the candidate attached to the error (attemptState.newContainer
      // never gets assigned since createContainer never resolved).
      createContainer: vi.fn().mockRejectedValue(connectError),
      buildRuntimeConfigCompatibilityError: vi.fn(() => undefined),
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toBe(
      connectError,
    );

    expect(orphanCandidate.stop).toHaveBeenCalledTimes(1);
    expect(orphanCandidate.remove).toHaveBeenCalledWith({ force: true });
    // Orphan cleanup happens before the rename-back restores the original name.
    expect(orphanCandidate.remove.mock.invocationCallOrder[0]).toBeLessThan(
      context.currentContainer.rename.mock.invocationCallOrder[1],
    );
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'web' });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'rolled-back',
        rollbackReason: 'create_new_failed',
      }),
    );
  });

  test('execute warns and still rolls back when orphaned-candidate cleanup itself fails', async () => {
    const context = createContext();
    const orphanCandidate = {
      stop: vi.fn().mockRejectedValue(new Error('stop exploded')),
      remove: vi.fn().mockRejectedValue('remove exploded as string'),
    };
    const connectError = new Error('connect EACCES: denied by socket proxy');
    attachCreatedContainerCandidate(connectError, orphanCandidate);
    const executor = createExecutor({
      createContainer: vi.fn().mockRejectedValue(connectError),
      buildRuntimeConfigCompatibilityError: vi.fn(() => undefined),
    });
    const log = createLog();

    await expect(executor.execute(context, createContainer(), log)).rejects.toBe(connectError);

    expect(log.warn).toHaveBeenCalledWith(
      'Unable to stop failed candidate container web during rollback (stop exploded)',
    );
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to remove failed candidate container web during rollback (remove exploded as string)',
    );
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'web' });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'rolled-back',
        rollbackReason: 'create_new_failed',
      }),
    );
  });

  test('execute uses the shared fallback for object errors when message field is undefined', async () => {
    const context = createContext();
    const createContainerError = { message: undefined, detail: 'create failed' };
    const executor = createExecutor({
      createContainer: vi.fn().mockRejectedValue(createContainerError),
      buildRuntimeConfigCompatibilityError: vi.fn(() => undefined),
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toBe(
      createContainerError,
    );

    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        lastError: 'unknown error',
      }),
    );
  });

  test('execute logs best-effort rollback cleanup failures for failed candidate container', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: true },
      }),
    });
    context.newContainer.stop.mockRejectedValue(new Error('new stop failed'));
    context.newContainer.remove.mockRejectedValue('remove failed as string');
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      stopContainer: vi.fn().mockResolvedValue(undefined),
      startContainer: vi
        .fn()
        .mockRejectedValueOnce(new Error('new start failed'))
        .mockResolvedValue(undefined),
      hasHealthcheckConfigured: vi.fn(() => false),
      isContainerNotFoundError: vi.fn(() => false),
      buildRuntimeConfigCompatibilityError: vi.fn(() => undefined),
    });
    const log = createLog();

    await expect(executor.execute(context, createContainer(), log)).rejects.toThrow(
      'new start failed',
    );

    expect(log.warn).toHaveBeenCalledWith(
      'Unable to stop failed candidate container web during rollback (new stop failed)',
    );
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to remove failed candidate container web during rollback (remove failed as string)',
    );
  });

  test('execute rolls back on start failures and falls back to image tag versions when updateKind values are missing', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: true },
      }),
    });
    const container = createContainer({
      updateKind: {
        localValue: undefined,
        remoteValue: undefined,
      },
    });
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
      startContainer: vi
        .fn()
        .mockRejectedValueOnce(new Error('new start failed'))
        .mockResolvedValue(undefined),
      isContainerNotFoundError: vi.fn(() => false),
    });

    await expect(executor.execute(context, container, createLog())).rejects.toThrow(
      'new start failed',
    );

    expect(mockInsertOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        fromVersion: '1.0.0',
        toVersion: '1.0.0',
      }),
    );
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        container,
        outcome: 'success',
        reason: 'start_new_failed',
        details: expect.stringContaining('Rollback completed after start_new_failed'),
        fromVersion: '1.0.0',
        toVersion: '1.0.0',
      }),
    );
  });

  test('execute keeps the health-verified container when auto-remove cleanup of the old one times out', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: true },
      }),
    });
    const timeoutError = new Error('The operation was aborted due to timeout');
    timeoutError.name = 'TimeoutError';
    const persistRollbackState = vi.fn();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => true),
      waitContainerRemoved: vi.fn().mockRejectedValue(timeoutError),
      isContainerNotFoundError: vi.fn(() => false),
      persistRollbackState,
    });
    const log = createLog();

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(executor.waitForContainerHealthy).toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'succeeded',
      phase: 'succeeded',
    });
    expect(persistRollbackState).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-id' }),
      'succeeded',
    );
    expect(context.newContainer.stop).not.toHaveBeenCalled();
    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).not.toHaveBeenCalledWith({ name: 'web' });
    expect(executor.recordRollbackTelemetry).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('it is left stopped for manual removal or prune'),
    );
    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        lastError: 'cleanup_old_failed: The operation was aborted due to timeout',
      }),
    );
  });

  test('execute keeps the health-verified container when removing the old one conflicts', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    const conflictError = Object.assign(
      new Error('removal of container old-container-id is already in progress'),
      { statusCode: 409 },
    );
    const persistRollbackState = vi.fn();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => true),
      removeContainer: vi.fn().mockRejectedValue(conflictError),
      isContainerNotFoundError: vi.fn(() => false),
      persistRollbackState,
    });
    const log = createLog();

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

    expect(executor.waitContainerRemoved).not.toHaveBeenCalled();
    expect(executor.removeContainer).toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'succeeded',
      phase: 'succeeded',
    });
    expect(persistRollbackState).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-id' }),
      'succeeded',
    );
    expect(context.newContainer.stop).not.toHaveBeenCalled();
    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).not.toHaveBeenCalledWith({ name: 'web' });
    expect(executor.recordRollbackTelemetry).not.toHaveBeenCalled();
    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        lastError:
          'cleanup_old_failed: removal of container old-container-id is already in progress',
      }),
    );
  });

  test.each([true, false])('bounds unanswered committed removal (running: %s)', async (running) => {
    vi.useFakeTimers();
    try {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: running },
          HostConfig: { AutoRemove: false },
        }),
      });
      let completeRemoval!: () => void;
      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        removeContainer: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              completeRemoval = resolve;
            }),
        ),
      });
      const log = createLog();
      const finished = vi.fn();
      const update = executor.execute(context, createContainer(), log).then(finished);

      await vi.advanceTimersByTimeAsync(299_999);
      expect(executor.removeContainer).toHaveBeenCalledOnce();
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(finished).toHaveBeenCalledWith(true);
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Unable to remove previous container web-old-'),
      );
      expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', {
        lastError: expect.stringContaining('cleanup_old_failed:'),
      });
      completeRemoval();
      await update;
      expect(executor.removeContainer).toHaveBeenCalledOnce();
      expect(executor.recordRollbackTelemetry).not.toHaveBeenCalled();
      expect(context.newContainer.remove).not.toHaveBeenCalled();
      expect(mockMarkOperationTerminal).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps a verified replacement if writing the committed result fails', async () => {
    const context = createContext();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      removeContainer: vi.fn().mockRejectedValue(new Error('old container removal refused')),
    });
    mockMarkOperationTerminal.mockImplementationOnce(() => {
      throw new Error('operation store unavailable');
    });
    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'operation store unavailable',
    );
    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).not.toHaveBeenCalledWith({ name: 'web' });
    expect(executor.recordRollbackTelemetry).not.toHaveBeenCalled();
  });

  test('execute keeps the health-verified container when recording the cleanup failure is rejected', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    // The 30-minute active-TTL sweep can terminalise a long-running operation
    // mid-update, and updateOperation() throws on a terminal row. That throw must
    // not escape into the rollback this branch exists to avoid.
    mockUpdateOperation.mockImplementation((_id: string, patch: { lastError?: unknown }) => {
      if (
        typeof patch?.lastError === 'string' &&
        patch.lastError.startsWith('cleanup_old_failed')
      ) {
        throw new Error(
          'updateOperation cannot modify terminal operations; use reopenTerminalOperation() for an explicit restart',
        );
      }
      return undefined;
    });
    const persistRollbackState = vi.fn();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => true),
      removeContainer: vi.fn().mockRejectedValue(new Error('remove blew up')),
      isContainerNotFoundError: vi.fn(() => false),
      persistRollbackState,
    });
    const log = createLog();

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);
    mockUpdateOperation.mockReset();

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'succeeded',
      phase: 'succeeded',
    });
    expect(persistRollbackState).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'container-id' }),
      'succeeded',
    );
    expect(context.newContainer.stop).not.toHaveBeenCalled();
    expect(context.newContainer.remove).not.toHaveBeenCalled();
    expect(context.currentContainer.rename).not.toHaveBeenCalledWith({ name: 'web' });
    expect(executor.recordRollbackTelemetry).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Unable to record the failed cleanup of'),
    );
  });

  test('execute throws compatibility error when rollback is partially failed', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
      }),
    });

    const startContainer = vi
      .fn()
      .mockRejectedValueOnce(new Error('new start failed'))
      .mockRejectedValueOnce(new Error('old restart failed'));

    context.currentContainer.rename
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('rename rollback failed'));

    const compatibilityError = new Error('runtime compatibility error');
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      stopContainer: vi.fn().mockResolvedValue(undefined),
      startContainer,
      buildRuntimeConfigCompatibilityError: vi.fn(() => compatibilityError),
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'runtime compatibility error',
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'rollback-failed',
        rollbackReason: 'start_new_failed',
      }),
    );
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        container: expect.anything(),
        outcome: 'error',
        reason: 'start_new_failed_rollback_failed',
        details: expect.stringContaining('Rollback failed after start_new_failed'),
        fromVersion: '1.0.1',
        toVersion: '1.0.0',
      }),
    );
  });

  test('execute defers reconciliation when rollback fails due to connection error', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
      }),
    });

    const connectionError = new Error('connect ECONNREFUSED 127.0.0.1:2375');

    const startContainer = vi
      .fn()
      .mockRejectedValueOnce(connectionError)
      .mockRejectedValueOnce(connectionError);

    context.currentContainer.rename
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(connectionError);

    const scheduleDeferredReconciliation = vi.fn();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      stopContainer: vi.fn().mockResolvedValue(undefined),
      startContainer,
      scheduleDeferredReconciliation,
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'ECONNREFUSED',
    );

    expect(mockUpdateOperation).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'in-progress',
        phase: 'rollback-deferred',
      }),
    );
    expect(scheduleDeferredReconciliation).toHaveBeenCalledWith('web', 'op-1', 10_000);
    expect(executor.recordRollbackTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'start_new_failed_rollback_deferred',
        details: expect.stringContaining('Rollback deferred'),
      }),
    );
  });

  test('execute does not defer reconciliation for non-connection errors', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
      }),
    });

    const startContainer = vi
      .fn()
      .mockRejectedValueOnce(new Error('container not found'))
      .mockRejectedValueOnce(new Error('restart also failed'));

    context.currentContainer.rename
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('rename failed'));

    const scheduleDeferredReconciliation = vi.fn();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      stopContainer: vi.fn().mockResolvedValue(undefined),
      startContainer,
      scheduleDeferredReconciliation,
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'container not found',
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'rollback-failed',
      }),
    );
    expect(scheduleDeferredReconciliation).not.toHaveBeenCalled();
  });

  test('execute does not defer reconciliation when callback is not provided', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
      }),
    });

    const connectionError = new Error('connect ECONNREFUSED 127.0.0.1:2375');

    const startContainer = vi
      .fn()
      .mockRejectedValueOnce(connectionError)
      .mockRejectedValueOnce(connectionError);

    context.currentContainer.rename
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(connectionError);

    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      stopContainer: vi.fn().mockResolvedValue(undefined),
      startContainer,
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'ECONNREFUSED',
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'rollback-failed',
      }),
    );
  });

  test('execute aborts cleanly when cancellation is detected after pull but before rename', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: false },
        HostConfig: { AutoRemove: false },
      }),
    });
    mockIsOperationCancelRequested.mockReturnValue(true);
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });
    const log = createLog();

    await expect(executor.execute(context, createContainer(), log)).resolves.toBe(false);

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'failed',
        lastError: 'Cancelled by operator',
      }),
    );
    expect(context.currentContainer.rename).not.toHaveBeenCalled();
    expect(executor.createContainer).not.toHaveBeenCalled();
    expect(executor.stopContainer).not.toHaveBeenCalled();
  });

  test('execute rolls back with rollbackReason cancelled when cancel detected after rename (before createContainer)', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    // First call (before rename checkpoint) returns false, second call (inside createAndStartReplacementContainer) returns true
    mockIsOperationCancelRequested
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
      .mockReturnValue(false);

    const persistRollbackState = vi.fn();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
      persistRollbackState,
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'Cancelled by operator',
    );

    // Rename forward happened (preparing for update)
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: expect.stringMatching(/^web-old-/) }),
    );
    // Rename back happened (rollback)
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'web' });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'rolled-back',
        rollbackReason: 'cancelled',
      }),
    );
    // The operator stopped it, so the version did nothing wrong.
    expect(persistRollbackState).not.toHaveBeenCalled();
  });

  test('does not hold back a version when the cancel came too late to stop the failure', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    let cancelRequested = false;
    mockIsOperationCancelRequested.mockImplementation(() => cancelRequested);
    const persistRollbackState = vi.fn();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      startContainer: vi.fn(async () => {
        cancelRequested = true;
        throw new Error('port is already allocated');
      }),
      hasHealthcheckConfigured: vi.fn(() => false),
      persistRollbackState,
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'port is already allocated',
    );

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({ status: 'rolled-back', rollbackReason: 'start_new_failed' }),
    );
    expect(persistRollbackState).not.toHaveBeenCalled();
  });

  test('execute rolls back with rollbackReason cancelled when cancel detected before runReplacementContainerTransition', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    // First call (pre-rename): false; second call (createAndStartReplacementContainer entry): false; third call (runReplacementContainerTransition entry): true
    mockIsOperationCancelRequested
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
      .mockReturnValue(false);

    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'Cancelled by operator',
    );

    expect(executor.createContainer).toHaveBeenCalled();
    // Rename back happened (rollback)
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'web' });

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'rolled-back',
        rollbackReason: 'cancelled',
      }),
    );
  });

  test('execute rolls back when cancellation arrives after create checkpoint but before transition checkpoint', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    let cancelRequested = false;
    mockIsOperationCancelRequested.mockImplementation(() => cancelRequested);

    const executor = createExecutor({
      createContainer: vi.fn().mockImplementation(async () => {
        cancelRequested = true;
        return context.newContainer;
      }),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'Cancelled by operator',
    );

    expect(mockIsOperationCancelRequested).toHaveBeenCalledTimes(3);
    expect(executor.createContainer).toHaveBeenCalled();
    expect(executor.stopContainer).not.toHaveBeenCalled();
    expect(executor.startContainer).not.toHaveBeenCalled();
    expect(context.newContainer.stop).toHaveBeenCalledTimes(1);
    expect(context.newContainer.remove).toHaveBeenCalledTimes(1);
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'web' });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'rolled-back',
        rollbackReason: 'cancelled',
      }),
    );
  });

  test('execute treats repeated cancellation signals during rollback idempotently', async () => {
    const context = createContext({
      currentContainerSpec: createCurrentContainerSpec({
        State: { Running: true },
        HostConfig: { AutoRemove: false },
      }),
    });
    // False before rename and at the create checkpoint; repeated true values model
    // duplicate cancel requests arriving before/at the transition checkpoint.
    mockIsOperationCancelRequested
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);

    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
      hasHealthcheckConfigured: vi.fn(() => false),
    });

    await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
      'Cancelled by operator',
    );

    const terminalCalls = mockMarkOperationTerminal.mock.calls.filter(
      ([operationId]) => operationId === 'op-1',
    );
    expect(terminalCalls).toHaveLength(1);
    expect(terminalCalls[0][1]).toEqual(
      expect.objectContaining({
        status: 'rolled-back',
        phase: 'rolled-back',
        rollbackReason: 'cancelled',
      }),
    );
    expect(context.newContainer.stop).toHaveBeenCalledTimes(1);
    expect(context.newContainer.remove).toHaveBeenCalledTimes(1);
    expect(context.currentContainer.rename).toHaveBeenNthCalledWith(2, { name: 'web' });
    expect(executor.stopContainer).not.toHaveBeenCalled();
    expect(executor.startContainer).not.toHaveBeenCalled();
  });

  test('execute calls postPullHook after pull and before rename', async () => {
    const callOrder: string[] = [];
    const context = createContext();
    context.currentContainer.rename = vi.fn().mockImplementation(async () => {
      callOrder.push('rename');
    });
    const executor = createExecutor({
      pullImage: vi.fn().mockImplementation(async () => {
        callOrder.push('pull');
      }),
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });
    const postPullHook = vi.fn().mockImplementation(async () => {
      callOrder.push('postPullHook');
    });

    await executor.execute(context, createContainer(), createLog(), undefined, postPullHook);

    expect(callOrder.indexOf('pull')).toBeLessThan(callOrder.indexOf('postPullHook'));
    expect(callOrder.indexOf('postPullHook')).toBeLessThan(callOrder.indexOf('rename'));
  });

  test('execute terminates operation as failed when postPullHook throws', async () => {
    const context = createContext();
    const executor = createExecutor({
      createContainer: vi.fn().mockResolvedValue(context.newContainer),
    });
    const hookError = new Error('scan blocked: CVE-2025-0001');
    const postPullHook = vi.fn().mockRejectedValue(hookError);

    await expect(
      executor.execute(context, createContainer(), createLog(), undefined, postPullHook),
    ).rejects.toThrow('scan blocked: CVE-2025-0001');

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      expect.objectContaining({
        status: 'failed',
        phase: 'failed',
        lastError: 'scan blocked: CVE-2025-0001',
      }),
    );
  });

  describe('pulled image identity binding', () => {
    const mutableImage = 'ghcr.io/acme/web:1.0.1';
    const pulledDigest = `sha256:${'a'.repeat(64)}`;
    const retaggedDigest = `sha256:${'b'.repeat(64)}`;
    const pinnedImage = `${mutableImage}@${pulledDigest}`;

    test('pins the pulled digest for the gate, the config lookup, and the create', async () => {
      const context = createContext();
      // What `repo:tag` resolves to in the registry. It is repointed mid-flight
      // to model a retag landing between the pull and the replacement create.
      let registryDigest = pulledDigest;
      const bindPulledImageIdentity = vi.fn(async () => ({
        imageIdentity: `${mutableImage}@${registryDigest}`,
      }));
      const getCloneRuntimeConfigOptions = vi.fn(async () => {
        registryDigest = retaggedDigest;
        return { runtime: true };
      });
      const cloneContainer = vi.fn(() => ({ cloned: true }));
      const executor = createExecutor({
        bindPulledImageIdentity,
        getCloneRuntimeConfigOptions,
        cloneContainer,
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
      });
      const postPullHook = vi.fn().mockResolvedValue(undefined);
      const container = createContainer();

      await expect(
        executor.execute(context, container, createLog(), undefined, postPullHook),
      ).resolves.toBe(true);

      expect(bindPulledImageIdentity).toHaveBeenCalledTimes(1);
      expect(bindPulledImageIdentity).toHaveBeenCalledWith(
        context.dockerApi,
        mutableImage,
        container,
        expect.anything(),
      );
      expect(postPullHook).toHaveBeenCalledWith('op-1', pinnedImage, { skipSecurityGate: false });
      expect(getCloneRuntimeConfigOptions).toHaveBeenCalledWith(
        context.dockerApi,
        context.currentContainerSpec,
        pinnedImage,
        expect.anything(),
      );
      expect(cloneContainer).toHaveBeenCalledWith(context.currentContainerSpec, pinnedImage, {
        runtime: true,
      });
      // The operator-facing target stays the tag they configured.
      expect(mockInsertOperation).toHaveBeenCalledWith(
        expect.objectContaining({ targetImage: mutableImage }),
      );
    });

    test('terminalizes before rename or create when a required identity cannot be bound', async () => {
      const context = createContext();
      const bindingError = new Error(
        'Unable to bind security gate to the pulled image for web: manifest unavailable',
      );
      const createContainerSpy = vi.fn().mockResolvedValue(context.newContainer);
      const executor = createExecutor({
        bindPulledImageIdentity: vi.fn().mockRejectedValue(bindingError),
        createContainer: createContainerSpy,
      });
      const postPullHook = vi.fn().mockResolvedValue(undefined);

      await expect(
        executor.execute(context, createContainer(), createLog(), undefined, postPullHook),
      ).rejects.toThrow('Unable to bind security gate to the pulled image for web');

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({
          status: 'failed',
          phase: 'failed',
          lastError: bindingError.message,
        }),
      );
      expect(postPullHook).not.toHaveBeenCalled();
      expect(context.currentContainer.rename).not.toHaveBeenCalled();
      expect(createContainerSpy).not.toHaveBeenCalled();
    });

    test('flags the gate as skipped and keeps the mutable reference when binding only warns', async () => {
      const context = createContext();
      const cloneContainer = vi.fn(() => ({ cloned: true }));
      const getCloneRuntimeConfigOptions = vi.fn().mockResolvedValue({ runtime: true });
      const executor = createExecutor({
        bindPulledImageIdentity: vi.fn().mockResolvedValue({ skipSecurityGate: true }),
        cloneContainer,
        getCloneRuntimeConfigOptions,
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
      });
      const postPullHook = vi.fn().mockResolvedValue(undefined);

      await expect(
        executor.execute(context, createContainer(), createLog(), undefined, postPullHook),
      ).resolves.toBe(true);

      // The hook still runs — it also carries the deferred pre-update hook and
      // prune/backup step — but it is told not to gate a mutable reference.
      expect(postPullHook).toHaveBeenCalledWith('op-1', undefined, { skipSecurityGate: true });
      expect(getCloneRuntimeConfigOptions).toHaveBeenCalledWith(
        context.dockerApi,
        context.currentContainerSpec,
        mutableImage,
        expect.anything(),
      );
      expect(cloneContainer).toHaveBeenCalledWith(context.currentContainerSpec, mutableImage, {
        runtime: true,
      });
    });

    test('keeps the mutable reference when the binder resolves no identity', async () => {
      const context = createContext();
      const cloneContainer = vi.fn(() => ({ cloned: true }));
      const executor = createExecutor({
        bindPulledImageIdentity: vi.fn().mockResolvedValue({}),
        cloneContainer,
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
      });
      const postPullHook = vi.fn().mockResolvedValue(undefined);

      await executor.execute(context, createContainer(), createLog(), undefined, postPullHook);

      expect(postPullHook).toHaveBeenCalledWith('op-1', undefined, { skipSecurityGate: false });
      expect(cloneContainer).toHaveBeenCalledWith(context.currentContainerSpec, mutableImage, {
        runtime: true,
      });
    });
  });

  describe('persistRollbackState integration', () => {
    test('calls persistRollbackState with succeeded when update completes successfully', async () => {
      const persistRollbackState = vi.fn();
      const context = createContext();
      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        persistRollbackState,
      });

      await executor.execute(context, createContainer(), createLog());

      expect(persistRollbackState).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'container-id' }),
        'succeeded',
      );
    });

    test('calls persistRollbackState with rolled-back when rollback succeeds', async () => {
      const persistRollbackState = vi.fn();
      const context = createContext();
      context.currentContainer.rename = vi
        .fn()
        .mockResolvedValueOnce(undefined) // first rename (to temp) succeeds
        .mockResolvedValueOnce(undefined); // rollback rename succeeds
      const executor = createExecutor({
        createContainer: vi.fn().mockRejectedValue(new Error('start failed')),
        persistRollbackState,
      });

      await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
        'start failed',
      );

      expect(persistRollbackState).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'container-id' }),
        'rolled-back',
        expect.objectContaining({
          reason: expect.any(String),
          lastError: 'start failed',
        }),
      );
    });

    test('does NOT call persistRollbackState with rolled-back when rollback fails (status: failed)', async () => {
      const persistRollbackState = vi.fn();
      const context = createContext();
      context.currentContainer.rename = vi
        .fn()
        .mockResolvedValueOnce(undefined) // first rename (to temp) succeeds
        .mockRejectedValueOnce(new Error('rename back failed')); // rollback rename fails
      const executor = createExecutor({
        createContainer: vi.fn().mockRejectedValue(new Error('start failed')),
        persistRollbackState,
      });

      await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow();

      // persistRollbackState should NOT have been called with 'rolled-back' — the rollback itself failed
      expect(persistRollbackState).not.toHaveBeenCalledWith(
        expect.anything(),
        'rolled-back',
        expect.anything(),
      );
    });

    test('hands persistRollbackState the image that was pulled and pinned', async () => {
      const persistRollbackState = vi.fn();
      const pinned = 'ghcr.io/acme/web:1.0.1@sha256:abc';
      const executor = createExecutor({
        createContainer: vi.fn().mockRejectedValue(new Error('start failed')),
        bindPulledImageIdentity: vi.fn().mockResolvedValue({ imageIdentity: pinned }),
        persistRollbackState,
      });

      await expect(
        executor.execute(createContext(), createContainer(), createLog()),
      ).rejects.toThrow('start failed');

      expect(persistRollbackState).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'container-id' }),
        'rolled-back',
        expect.objectContaining({ pulledImage: pinned }),
      );
    });

    test('persistRollbackState is optional — execute works without it', async () => {
      const context = createContext();
      // No persistRollbackState provided
      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
      });

      await expect(executor.execute(context, createContainer(), createLog())).resolves.toBe(true);
    });

    test('health-gate heartbeat starts when health-gating and is cancelled after success', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: true },
          HostConfig: { AutoRemove: false },
        }),
      });
      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        getRollbackConfig: vi.fn(() => ({ autoRollback: false })),
        hasHealthcheckConfigured: vi.fn(() => true),
      });
      const log = createLog();

      await expect(executor.execute(context, createContainer(), log)).resolves.toBe(true);

      expect(mockStartHealthGateHeartbeat).toHaveBeenCalledWith('op-1', expect.any(Function));
      expect(mockCancelHeartbeat).toHaveBeenCalled();
      // health-gate-passed must still fire after the heartbeat is cancelled
      expect(mockUpdateOperation).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ phase: 'health-gate-passed' }),
      );
    });

    test('health-gate heartbeat is cancelled when health-gate fails (rollback path)', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: true },
          HostConfig: { AutoRemove: false },
        }),
      });
      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        getRollbackConfig: vi.fn(() => ({ autoRollback: false })),
        hasHealthcheckConfigured: vi.fn(() => true),
        waitForContainerHealthy: vi
          .fn()
          .mockRejectedValue(new Error('Health gate failed: unhealthy')),
      });
      const log = createLog();

      await expect(executor.execute(context, createContainer(), log)).rejects.toThrow(
        'Health gate failed: unhealthy',
      );

      expect(mockStartHealthGateHeartbeat).toHaveBeenCalledWith('op-1', expect.any(Function));
      // Cancel must be called even when the wait rejects
      expect(mockCancelHeartbeat).toHaveBeenCalled();
      // health-gate-passed must NOT fire
      expect(mockUpdateOperation).not.toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ phase: 'health-gate-passed' }),
      );
    });

    test('an unanswered last look still rolls the update back, recording what was attempted', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: true },
          HostConfig: { AutoRemove: false },
        }),
      });
      const persistRollbackState = vi.fn();
      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        hasHealthcheckConfigured: vi.fn(() => true),
        waitForContainerHealthy: vi
          .fn()
          .mockRejectedValue(new HealthGateUnansweredError('Health gate timed out')),
        persistRollbackState,
      });
      const container = createContainer();

      await expect(executor.execute(context, container, createLog())).rejects.toThrow(
        'Health gate timed out',
      );

      expect(persistRollbackState).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'container-id' }),
        'rolled-back',
        {
          reason: 'health_gate_failed',
          lastError: 'Health gate timed out',
          attempted: container,
          pulledImage: 'ghcr.io/acme/web:1.0.1',
        },
      );
    });

    test('heartbeat emitter calls updateOperation with phase: health-gate', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: true },
          HostConfig: { AutoRemove: false },
        }),
      });

      // Capture the emitter function passed to startHealthGateHeartbeat
      let capturedEmitter: ((operationId: string) => void) | undefined;
      mockStartHealthGateHeartbeat.mockImplementation(
        (operationId: string, emitter: (operationId: string) => void) => {
          capturedEmitter = emitter;
          return mockCancelHeartbeat;
        },
      );

      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        getRollbackConfig: vi.fn(() => ({ autoRollback: false })),
        hasHealthcheckConfigured: vi.fn(() => true),
      });

      await expect(executor.execute(context, createContainer(), createLog())).resolves.toBe(true);

      expect(capturedEmitter).toBeDefined();
      // Simulate a heartbeat tick
      capturedEmitter!('op-1');
      expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', { phase: 'health-gate' });
    });

    test('heartbeat does not start when health-gate is skipped (no healthcheck)', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: true },
          HostConfig: { AutoRemove: false },
        }),
      });
      const executor = createExecutor({
        createContainer: vi.fn().mockResolvedValue(context.newContainer),
        getRollbackConfig: vi.fn(() => ({ autoRollback: false })),
        hasHealthcheckConfigured: vi.fn(() => false),
      });

      await expect(executor.execute(context, createContainer(), createLog())).resolves.toBe(true);

      expect(mockStartHealthGateHeartbeat).not.toHaveBeenCalled();
    });

    test('reconcileWithTempContainerOnly calls persistRollbackState with rolled-back on successful recovery', async () => {
      const persistRollbackState = vi.fn();
      const container = createContainer();
      const pendingOperation = {
        id: 'pending-op-1',
        status: 'in-progress',
        phase: 'renamed',
        containerName: 'web',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        oldName: 'web',
        tempName: 'web-old-12345',
        oldContainerWasRunning: false,
        oldContainerStopped: true,
        rollbackReason: 'start_new_failed',
        lastError: 'container exited with code 1',
      };

      mockGetInProgressOperationByContainerIdentity.mockReturnValue(pendingOperation);
      mockMarkOperationTerminal.mockReturnValue({ ...pendingOperation, status: 'rolled-back' });

      // temp container found (rename succeeds) — no active container at original name
      const tempContainer = {
        inspect: vi.fn().mockResolvedValue({ State: { Running: false } }),
        rename: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      };

      const dockerApi = {
        getContainer: vi.fn().mockImplementation((name: string) => {
          if (name === 'web-old-12345') {
            return tempContainer;
          }
          // original name 'web' — not found (throws)
          return {
            inspect: vi.fn().mockRejectedValue(new Error('not found')),
            rename: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
            remove: vi.fn(),
          };
        }),
      };

      // isContainerNotFoundError returns true for the 'not found' error (original name lookup)
      const executor = createExecutor({
        persistRollbackState,
        isContainerNotFoundError: vi.fn(() => true),
      });

      await executor.reconcileInProgressContainerUpdateOperation(dockerApi, container, createLog());

      expect(persistRollbackState).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'container-id' }),
        'rolled-back',
        expect.objectContaining({
          reason: 'start_new_failed',
          lastError: 'container exited with code 1',
        }),
      );
    });
  });

  describe('FIX 1 — container snapshot included in fresh-insert operation rows', () => {
    test('fresh-insert operation (no requestedOperationId) carries container snapshot so terminal event has container', async () => {
      // No pre-existing operation — resolveOrCreateOperation does a fresh insertOperation.
      // After pull fails, markOperationTerminal is called; the inserted row must carry
      // the container snapshot so buildTerminalLifecycleEventBase can attach it.
      mockGetOperationById.mockReturnValue(undefined);
      const capturedInsertArgs: unknown[] = [];
      mockInsertOperation.mockImplementation((fields: unknown) => {
        capturedInsertArgs.push(fields);
        return { id: 'op-fresh' };
      });

      const container = createContainer();
      const pullError = new Error('manifest unknown');
      const executor = createExecutor({
        pullImage: vi.fn().mockRejectedValue(pullError),
      });

      await expect(executor.execute(createContext(), container, createLog())).rejects.toThrow(
        'manifest unknown',
      );

      // The fields passed to insertOperation must include the container snapshot.
      expect(capturedInsertArgs[0]).toEqual(
        expect.objectContaining({
          container: expect.objectContaining({ id: 'container-id', name: 'web' }),
        }),
      );
    });

    test('fresh-insert with explicit requestedOperationId not yet in store carries container snapshot', async () => {
      // requestedOperationId is provided but getOperationById returns undefined →
      // resolveOrCreateOperation falls into the second fresh-insert branch.
      mockGetOperationById.mockReturnValue(undefined);
      const capturedInsertArgs: unknown[] = [];
      mockInsertOperation.mockImplementation((fields: unknown) => {
        capturedInsertArgs.push(fields);
        return { id: 'op-agent-fresh' };
      });

      const container = createContainer();
      const pullError = new Error('pull failed on agent');
      const executor = createExecutor({
        pullImage: vi.fn().mockRejectedValue(pullError),
      });

      await expect(
        executor.execute(createContext(), container, createLog(), {
          operationId: 'op-agent-fresh',
        }),
      ).rejects.toThrow('pull failed on agent');

      // Both insert calls (if any) must have container; we care about the one with the id.
      const insertWithId = capturedInsertArgs.find(
        (a) => (a as { id?: unknown }).id === 'op-agent-fresh',
      );
      expect(insertWithId).toEqual(
        expect.objectContaining({
          container: expect.objectContaining({ id: 'container-id', name: 'web' }),
        }),
      );
    });
  });

  describe('FIX 2 — post-pull tail errors mark operation terminal', () => {
    test('operation is marked terminal (failed) when getCloneRuntimeConfigOptions throws after pull', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: false },
          HostConfig: { AutoRemove: false },
        }),
      });
      const runtimeConfigError = new Error('runtime config exploded');
      const executor = createExecutor({
        getCloneRuntimeConfigOptions: vi.fn().mockRejectedValue(runtimeConfigError),
      });

      await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
        'runtime config exploded',
      );

      // Operation must be marked terminal — not left in-progress.
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({
          status: 'failed',
          phase: 'failed',
          lastError: 'runtime config exploded',
        }),
      );
    });

    test('leaves the operation open when a rename cannot be settled', async () => {
      const context = createContext();
      const lost = new Error('socket hang up');
      let name = 'web';
      context.currentContainer.rename = vi.fn(async (options: { name: string }) => {
        if (name !== 'web') {
          throw new Error('daemon is busy');
        }
        name = options.name;
        throw lost;
      });
      context.currentContainer.inspect = vi.fn(async () => ({ Name: `/${name}` }));
      let phase: string | undefined;
      mockUpdateOperation.mockImplementation((_id, patch) => {
        phase = patch.phase ?? phase;
      });
      mockGetOperationById.mockImplementation(() => (phase ? { phase } : undefined));
      const scheduleDeferredReconciliation = vi.fn();
      const executor = createExecutor({ scheduleDeferredReconciliation });

      await expect(executor.execute(context, createContainer(), createLog())).rejects.toBe(lost);

      expect(scheduleDeferredReconciliation).toHaveBeenCalledWith('web', 'op-1', 10_000);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('operation is marked terminal (failed) when currentContainer.rename throws in post-pull tail', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: false },
          HostConfig: { AutoRemove: false },
        }),
      });
      // rename throws after getCloneRuntimeConfigOptions succeeds.
      context.currentContainer.rename = vi.fn().mockRejectedValue(new Error('rename exploded'));

      const executor = createExecutor();

      await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
        'rename exploded',
      );

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({
          status: 'failed',
          phase: 'failed',
          lastError: 'rename exploded',
        }),
      );
    });

    test('operation is marked terminal (expired) when rename throws a Docker 404 and a recent success exists for the container name (issue #410)', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: false },
          HostConfig: { AutoRemove: false },
        }),
      });

      // Docker 404 "no such container" during rename
      const docker404 = Object.assign(new Error('No such container: web'), { statusCode: 404 });
      context.currentContainer.rename = vi.fn().mockRejectedValue(docker404);

      // The executor's isContainerNotFoundError should recognise this
      const executor = createExecutor({
        isContainerNotFoundError: vi.fn((err) => err?.statusCode === 404),
      });

      // A recent succeeded op for "web" exists
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue({
        id: 'prev-op',
        containerName: 'web',
        status: 'succeeded',
      });

      await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
        'No such container: web',
      );

      // Should be expired, not failed — no ghost notification
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({
          status: 'expired',
          phase: 'expired',
        }),
      );
      expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'failed' }),
      );
    });

    test('operation stays failed when rename 404 only has another agent recent success', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: false },
          HostConfig: { AutoRemove: false },
        }),
      });

      const docker404 = Object.assign(new Error('No such container: web'), { statusCode: 404 });
      context.currentContainer.rename = vi.fn().mockRejectedValue(docker404);

      const executor = createExecutor({
        isContainerNotFoundError: vi.fn((err) => err?.statusCode === 404),
      });
      // With the single identityKey signature there is no filter object to branch
      // on inside the store call; the mock instead does exact identityKey equality,
      // the way the real SQL lookup does. A recent success recorded under agent-A's
      // identity must not match a lookup keyed by agent-B's identity.
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockImplementation(
        (identityKey) =>
          identityKey === 'agent-B::local::web'
            ? undefined
            : { id: 'prev-agent-a', containerName: 'web', status: 'succeeded' },
      );
      mockHasOtherActiveOperationByContainerIdentity.mockReturnValue(false);

      await expect(
        executor.execute(
          context,
          createContainer({
            agent: 'agent-B',
            watcher: 'local',
            identityKey: 'agent-B::local::web',
          }),
          createLog(),
        ),
      ).rejects.toThrow('No such container: web');

      expect(mockGetRecentTerminalSucceededOperationByContainerIdentity).toHaveBeenCalledWith(
        'agent-B::local::web',
        expect.any(Number),
      );
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'failed' }),
      );
      expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'expired' }),
      );
    });

    test('operation is still marked failed when rename throws a Docker 404 but no recent success exists', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: false },
          HostConfig: { AutoRemove: false },
        }),
      });

      const docker404 = Object.assign(new Error('No such container: web'), { statusCode: 404 });
      context.currentContainer.rename = vi.fn().mockRejectedValue(docker404);

      const executor = createExecutor({
        isContainerNotFoundError: vi.fn((err) => err?.statusCode === 404),
      });

      // No recent success
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);

      await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
        'No such container: web',
      );

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({
          status: 'failed',
          phase: 'failed',
        }),
      );
    });

    test('operation is marked expired when rename throws a Docker 404, no recent success, but another active op exists for the same container (issue #421 race)', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: false },
          HostConfig: { AutoRemove: false },
        }),
      });

      const docker404 = Object.assign(new Error('No such container: web'), { statusCode: 404 });
      context.currentContainer.rename = vi.fn().mockRejectedValue(docker404);

      const executor = createExecutor({
        isContainerNotFoundError: vi.fn((err) => err?.statusCode === 404),
      });

      // No recent success, but the winning op is still in flight.
      // identityKey must be present (path-3 guard is `excludeOperationId && identityKey`)
      // for the other-active-op lookup to fire at all.
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
      mockHasOtherActiveOperationByContainerIdentity.mockReturnValue(true);

      await expect(
        executor.execute(
          context,
          createContainer({ watcher: 'local', identityKey: '::local::web' }),
          createLog(),
        ),
      ).rejects.toThrow('No such container: web');

      // Should be expired — winner still active, conflict is benign
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({
          status: 'expired',
          phase: 'expired',
        }),
      );
      expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'failed' }),
      );
    });

    test('operation is marked failed when rename throws a Docker 404, no recent success, and no other active op (no false silence)', async () => {
      const context = createContext({
        currentContainerSpec: createCurrentContainerSpec({
          State: { Running: false },
          HostConfig: { AutoRemove: false },
        }),
      });

      const docker404 = Object.assign(new Error('No such container: web'), { statusCode: 404 });
      context.currentContainer.rename = vi.fn().mockRejectedValue(docker404);

      const executor = createExecutor({
        isContainerNotFoundError: vi.fn((err) => err?.statusCode === 404),
      });

      // No recent success and no other active op — genuine failure
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
      mockHasOtherActiveOperationByContainerIdentity.mockReturnValue(false);

      await expect(executor.execute(context, createContainer(), createLog())).rejects.toThrow(
        'No such container: web',
      );

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({
          status: 'failed',
          phase: 'failed',
        }),
      );
      expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'expired' }),
      );
    });
  });
});
