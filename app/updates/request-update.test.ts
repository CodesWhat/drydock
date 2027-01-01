import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const {
  mockGetOperationById,
  mockGetActiveOperationByContainerId,
  mockGetActiveOperationByContainerIdentity,
  mockGetRecentTerminalSucceededOperationByContainerIdentity,
  mockHasOtherActiveOperationByContainerIdentity,
  mockInsertOperation,
  mockMarkOperationTerminal,
  mockGetState,
  mockLogWarn,
  mockStatSync,
  mockGetUpdateMode,
  mockGetAgent,
  mockRestartDependentContainer,
  mockInsertAudit,
  agentFixture,
} = vi.hoisted(() => {
  const agentFixture = {
    name: 'edge-2',
    isRegisteringComponents: false,
    hasControllerDockerTransport: vi.fn(() => true),
  };
  return {
    mockGetOperationById: vi.fn(),
    mockGetActiveOperationByContainerId: vi.fn(),
    mockGetActiveOperationByContainerIdentity: vi.fn(),
    mockGetRecentTerminalSucceededOperationByContainerIdentity: vi.fn(() => undefined),
    mockHasOtherActiveOperationByContainerIdentity: vi.fn(() => false),
    mockInsertOperation: vi.fn(),
    mockMarkOperationTerminal: vi.fn(),
    mockGetState: vi.fn(() => ({ trigger: {}, watcher: {} })),
    mockLogWarn: vi.fn(),
    mockStatSync: vi.fn(() => ({ isSocket: () => false })),
    mockGetUpdateMode: vi.fn(() => 'auto' as const),
    mockGetAgent: vi.fn(),
    mockRestartDependentContainer: vi.fn(),
    mockInsertAudit: vi.fn(),
    agentFixture,
  };
});

vi.mock('../agent/manager.js', () => ({
  getAgent: mockGetAgent,
}));

vi.mock('../store/audit.js', () => ({
  insertAudit: mockInsertAudit,
}));

vi.mock('../store/settings.js', () => ({
  getUpdateMode: mockGetUpdateMode,
}));

vi.mock('../store/update-operation.js', () => ({
  getOperationById: mockGetOperationById,
  getActiveOperationByContainerId: mockGetActiveOperationByContainerId,
  getActiveOperationByContainerIdentity: mockGetActiveOperationByContainerIdentity,
  getRecentTerminalSucceededOperationByContainerIdentity:
    mockGetRecentTerminalSucceededOperationByContainerIdentity,
  hasOtherActiveOperationByContainerIdentity: mockHasOtherActiveOperationByContainerIdentity,
  insertOperation: mockInsertOperation,
  markOperationTerminal: mockMarkOperationTerminal,
  getUpdateOperationActiveTtlMs: () => 1_800_000,
}));

// Real waiter (driven by real update-operation-changed events), wrapped so the
// tests can assert whether the dispatcher called it.
vi.mock('./operation-terminal-wait.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./operation-terminal-wait.js')>();
  return { awaitOperationTerminal: vi.fn(actual.awaitOperationTerminal) };
});

vi.mock('../registry/index.js', () => ({
  getState: mockGetState,
}));

vi.mock('../log/index.js', () => ({
  default: { child: vi.fn(() => ({ info: vi.fn(), warn: mockLogWarn, debug: vi.fn() })) },
}));

vi.mock('node:fs', () => ({
  default: {
    statSync: mockStatSync,
  },
}));

vi.mock('./dependency-restart.js', () => ({
  restartDependentContainer: mockRestartDependentContainer,
}));

import { listInFlightRemoteOperationIds } from '../agent/inflight-operations.js';
import * as configuration from '../configuration/index.js';
import * as event from '../event/index.js';
import type { Container } from '../model/container.js';
import * as groupPolicyStore from '../store/group-policy.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { awaitOperationTerminal } from './operation-terminal-wait.js';
import {
  buildAcceptedUpdateRuntimeContext,
  dispatchAccepted,
  dispatchAcceptedGroups,
  enqueueContainerUpdate,
  enqueueContainerUpdates,
  isUpdateModeAdmissionRejection,
  requestContainerUpdate,
  requestContainerUpdates,
  runAcceptedContainerUpdates,
  type UpdateRequestError,
} from './request-update.js';

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    name: 'nginx',
    image: { name: 'nginx' },
    updateAvailable: true,
    ...overrides,
  };
}

async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  let reject!: Deferred<T>['reject'];
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('request-update', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetOperationById.mockReturnValue(undefined);
    mockGetActiveOperationByContainerId.mockReturnValue(undefined);
    mockGetActiveOperationByContainerIdentity.mockReturnValue(undefined);
    mockGetState.mockReturnValue({ trigger: {}, watcher: {} });
    mockStatSync.mockReturnValue({ isSocket: () => false });
    mockGetUpdateMode.mockReturnValue('auto');
    agentFixture.isRegisteringComponents = false;
    agentFixture.hasControllerDockerTransport.mockReturnValue(true);
    mockGetAgent.mockReturnValue(undefined);
    mockInsertOperation.mockImplementation((operation) => ({
      id: operation.id || 'op-1',
      ...operation,
    }));
  });

  test('notify mode rejects user-initiated updates before creating an operation', async () => {
    mockGetUpdateMode.mockReturnValue('notify');
    const trigger = { type: 'docker', trigger: vi.fn() };

    await expect(requestContainerUpdate(createContainer(), { trigger })).rejects.toMatchObject({
      statusCode: 409,
      message: 'Update mode is notify; Drydock will not apply updates',
    });
    expect(mockInsertOperation).not.toHaveBeenCalled();
    expect(trigger.trigger).not.toHaveBeenCalled();
  });

  test('active-operation rejection keeps precedence over update-mode rejection', async () => {
    mockGetUpdateMode.mockReturnValue('notify');
    mockGetActiveOperationByContainerId.mockReturnValue({ status: 'queued' });

    await expect(
      requestContainerUpdate(createContainer(), {
        trigger: { type: 'docker', trigger: vi.fn() },
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'Container update already queued',
    });
  });

  test('manual mode rejects automatic update admission but allows manual requests', async () => {
    mockGetUpdateMode.mockReturnValue('manual');
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };

    await expect(enqueueContainerUpdate(createContainer(), { trigger })).rejects.toMatchObject({
      statusCode: 409,
      message: 'Update mode is manual; automatic updates are disabled',
    });
    const accepted = await requestContainerUpdate(createContainer(), { trigger });
    expect(accepted.operationId).toEqual(expect.any(String));
  });

  describe('security fast lane audit', () => {
    const fastLane = {
      fixedIds: ['CVE-1', 'CVE-2'],
      fixedCount: 3,
      fixedCritical: 1,
      fixedHigh: 2,
    };
    const registered = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };
    const dockerTrigger = () => registered;
    beforeEach(() => {
      mockGetState.mockReturnValue({ trigger: { 'docker.update': registered }, watcher: {} });
    });
    const heldContainer = (overrides: Record<string, unknown> = {}) =>
      createContainer({
        image: { name: 'nginx', tag: { value: '1.0.0' }, digest: { watch: false } },
        result: { tag: '1.0.1' },
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.0.1', semverDiff: 'patch' },
        updatePolicy: { snoozeUntil: '2999-01-01T00:00:00.000Z' },
        securityFastLane: fastLane,
        ...overrides,
      });

    test('an automatic update that only got through the snooze records an audit entry', async () => {
      const trigger = dockerTrigger();
      await enqueueContainerUpdate(heldContainer() as never, { trigger, source: 'automatic' });

      expect(mockInsertAudit).toHaveBeenCalledTimes(1);
      expect(mockInsertAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'security-fast-lane',
          containerImage: 'nginx',
          fromVersion: '1.0.0',
          toVersion: '1.0.1',
          updateKind: 'tag',
          semverDiff: 'patch',
          triggerName: 'docker.update',
          status: 'info',
          details:
            'Security fast lane: fixes 1 critical and 2 high (CVE-1, CVE-2, +1 more); lifted snoozed',
        }),
      );
    });

    test('a closed maintenance window is named in the audit entry', async () => {
      mockGetState.mockReturnValue({
        trigger: { 'docker.update': registered },
        watcher: { 'docker.local': { isMaintenanceWindowOpen: () => false } },
      });
      await enqueueContainerUpdate(
        heldContainer({ watcher: 'local', updatePolicy: undefined }) as never,
        { trigger: dockerTrigger(), source: 'automatic' },
      );

      expect(mockInsertAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.stringContaining('lifted maintenance-window-closed'),
        }),
      );
    });

    test('lists every lifted hold without a "more" suffix when all IDs fit', async () => {
      mockGetState.mockReturnValue({
        trigger: { 'docker.update': registered },
        watcher: { 'docker.local': { isMaintenanceWindowOpen: () => false } },
      });
      await enqueueContainerUpdate(
        heldContainer({
          watcher: 'local',
          securityFastLane: { ...fastLane, fixedCount: 2 },
        }) as never,
        { trigger: dockerTrigger(), source: 'automatic' },
      );

      expect(mockInsertAudit.mock.calls[0][0].details).toBe(
        'Security fast lane: fixes 1 critical and 2 high (CVE-1, CVE-2); lifted snoozed, maintenance-window-closed',
      );
    });

    test('names the KEV fixes of the KEV policy in the audit entry', async () => {
      await enqueueContainerUpdate(
        heldContainer({
          securityFastLane: {
            fixedIds: ['CVE-2021-44228'],
            fixedCount: 1,
            fixedCritical: 0,
            fixedHigh: 0,
            fixedKev: 1,
          },
        }) as never,
        { trigger: dockerTrigger(), source: 'automatic' },
      );

      expect(mockInsertAudit.mock.calls[0][0].details).toBe(
        'Security fast lane: fixes 0 critical and 0 high and 1 other KEV (CVE-2021-44228); lifted snoozed',
      );
    });

    test('nothing is recorded when no hold was lifted', async () => {
      await enqueueContainerUpdate(heldContainer({ updatePolicy: undefined }) as never, {
        trigger: dockerTrigger(),
        source: 'automatic',
      });
      expect(mockInsertAudit).not.toHaveBeenCalled();
    });

    test('nothing is recorded for a manual request, which no hold applies to', async () => {
      await requestContainerUpdate(heldContainer() as never, { trigger: dockerTrigger() });
      expect(mockInsertAudit).not.toHaveBeenCalled();
    });

    test('nothing is recorded for a container that is not on the fast lane', async () => {
      await enqueueContainerUpdate(heldContainer({ securityFastLane: undefined }) as never, {
        trigger: dockerTrigger(),
        source: 'automatic',
      });
      expect(mockInsertAudit).not.toHaveBeenCalled();
    });

    test('an automatic request the fast lane cannot lift a control for is still rejected and unaudited', async () => {
      await expect(
        enqueueContainerUpdate(heldContainer({ actionTriggerExclude: 'docker.update' }) as never, {
          trigger: dockerTrigger(),
          source: 'automatic',
        }),
      ).rejects.toThrow(/excluded/);
      expect(mockInsertAudit).not.toHaveBeenCalled();
    });
  });

  test('auto mode allows automatic update admission', async () => {
    mockGetUpdateMode.mockReturnValue('auto');
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };

    const accepted = await enqueueContainerUpdate(createContainer(), {
      trigger,
      source: 'automatic',
    });

    expect(accepted.operationId).toEqual(expect.any(String));
  });

  // #946: the maintenance window scopes what drydock does on its own. A manual request is
  // never gated by it, whichever scope the owning watcher is configured with, because
  // admission passes no maintenanceWindowOpen into computeUpdateEligibility at all.
  test.each(['install', 'scan'] as const)(
    'a manual update outside a closed maintenance window is admitted under scope=%s',
    async (maintenancewindowscope) => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        getId: () => 'docker.update',
      };
      mockGetState.mockReturnValue({
        trigger: {},
        watcher: {
          'docker.local': {
            type: 'docker',
            name: 'local',
            configuration: {
              maintenancewindow: '* 2-3 * * *',
              maintenancewindowscope,
              maintenancewindowopen: false,
            },
            isMaintenanceWindowOpen: () => false,
          },
        },
      });

      const accepted = await requestContainerUpdate(createContainer({ watcher: 'local' }), {
        trigger,
      });

      expect(accepted.operationId).toEqual(expect.any(String));
    },
  );

  test('requestContainerUpdate enqueues an operation and runs the provided trigger with the operation id', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };

    const accepted = await requestContainerUpdate(createContainer(), { trigger });
    await flushAsyncWork();

    expect(mockInsertOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        containerId: 'c1',
        containerName: 'nginx',
        triggerName: 'docker.update',
        status: 'queued',
        phase: 'queued',
      }),
      expect.objectContaining({ skipChangeEvent: true }),
    );
    expect(trigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1', name: 'nginx' }),
      expect.objectContaining({ operationId: accepted.operationId }),
    );
  });

  test('requestContainerUpdate persists container snapshot on the operation so update-applied can carry it (issue #385)', async () => {
    // The container snapshot must be stored on the operation at enqueue time so
    // that buildTerminalLifecycleEventBase can attach it to the update-applied /
    // update-failed payload even after the old container is gone from the store
    // (compose recreate race, ~8 s gap).
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };
    const container = createContainer({ id: 'c42', name: 'myapp' });

    await requestContainerUpdate(container, { trigger });

    expect(mockInsertOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        containerId: 'c42',
        containerName: 'myapp',
        container: expect.objectContaining({ id: 'c42', name: 'myapp' }),
        status: 'queued',
        phase: 'queued',
      }),
      expect.any(Object),
    );
  });

  test('requestContainerUpdate marks a still-queued accepted operation as failed when trigger execution throws early', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockRejectedValue(new Error('pull failed')),
      getId: () => 'docker.update',
    };
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'queued',
      phase: 'queued',
    }));

    const accepted = await requestContainerUpdate(createContainer(), { trigger });
    await flushAsyncWork();

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(accepted.operationId, {
      status: 'failed',
      phase: 'failed',
      lastError: 'pull failed',
    });
  });

  test('requestContainerUpdate uses shared error-message handling for object trigger rejections', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockRejectedValue({ message: 'registry timeout' }),
      getId: () => 'docker.update',
    };
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'queued',
      phase: 'queued',
    }));

    const accepted = await requestContainerUpdate(createContainer(), { trigger });
    await flushAsyncWork();

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(accepted.operationId, {
      status: 'failed',
      phase: 'failed',
      lastError: 'registry timeout',
    });
  });

  test('requestContainerUpdate rejects when no update is available', async () => {
    await expect(
      requestContainerUpdate(createContainer({ updateAvailable: false }), {
        trigger: { type: 'docker', trigger: vi.fn() },
      }),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 400,
      message: 'No update available for this container',
    });
  });

  test('requestContainerUpdate refuses a locally built image base update with 409', async () => {
    const trigger = { type: 'docker', trigger: vi.fn() };
    const localBuild = createContainer({
      image: { ...(createContainer().image as object), isLocalImage: true },
    });

    await expect(requestContainerUpdate(localBuild, { trigger })).rejects.toMatchObject<
      Partial<UpdateRequestError>
    >({
      statusCode: 409,
      message: expect.stringContaining('locally built image'),
    });
    expect(trigger.trigger).not.toHaveBeenCalled();
  });

  test('requestContainerUpdate refuses a locally built image on the automatic path too', async () => {
    const trigger = { type: 'dockercompose', trigger: vi.fn() };
    const localBuild = createContainer({
      image: { ...(createContainer().image as object), isLocalImage: true },
    });

    await expect(
      requestContainerUpdate(localBuild, { trigger, source: 'automatic' }),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({ statusCode: 409 });
    expect(trigger.trigger).not.toHaveBeenCalled();
  });

  test.each([
    ['an agent container', 'agent-b'],
    ['a controller-local container', undefined],
  ])(
    'requestContainerUpdate scopes the active-operation id lookup to the container agent for %s',
    async (_label, agent) => {
      mockGetActiveOperationByContainerId.mockReturnValue(undefined);
      mockGetActiveOperationByContainerIdentity.mockReturnValue(undefined);

      await requestContainerUpdate(createContainer({ id: 'victim-id', agent }), {
        trigger: { type: 'docker', agent, trigger: vi.fn(), getId: () => 'docker.update' },
      });

      expect(mockGetActiveOperationByContainerId).toHaveBeenCalledWith('victim-id', { agent });
    },
  );

  test('requestContainerUpdate rejects with 409 when getActiveOperationByContainerId returns a queued operation', async () => {
    mockGetActiveOperationByContainerId.mockReturnValue({ id: 'op-existing', status: 'queued' });

    await expect(
      requestContainerUpdate(createContainer(), {
        trigger: { type: 'docker', trigger: vi.fn() },
      }),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 409,
      message: 'Container update already queued',
    });
  });

  test('requestContainerUpdate rejects with 409 (in progress) when getActiveOperationByContainerId returns a running operation', async () => {
    mockGetActiveOperationByContainerId.mockReturnValue({ id: 'op-running', status: 'running' });

    await expect(
      requestContainerUpdate(createContainer(), {
        trigger: { type: 'docker', trigger: vi.fn() },
      }),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 409,
      message: 'Container update already in progress',
    });
  });

  test('enqueueContainerUpdates assigns one backend-owned batch sequence across accepted containers', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };

    const result = await enqueueContainerUpdates(
      [createContainer({ id: 'c1', name: 'nginx' }), createContainer({ id: 'c2', name: 'redis' })],
      { trigger },
    );

    expect(result.rejected).toStrictEqual([]);
    expect(result.accepted).toHaveLength(2);
    expect(mockInsertOperation).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        containerId: 'c1',
        containerName: 'nginx',
        status: 'queued',
        phase: 'queued',
        batchId: expect.any(String),
        queuePosition: 1,
        queueTotal: 2,
      }),
      expect.objectContaining({ skipChangeEvent: true }),
    );
    expect(mockInsertOperation).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        containerId: 'c2',
        containerName: 'redis',
        status: 'queued',
        phase: 'queued',
        batchId: mockInsertOperation.mock.calls[0]?.[0]?.batchId,
        queuePosition: 2,
        queueTotal: 2,
      }),
      expect.objectContaining({ skipChangeEvent: true }),
    );
  });

  describe('manual Docker and Compose action choice', () => {
    const file = '/opt/drydock/test/stack.yml';
    const composeLabels = {
      'com.docker.compose.project': 'test',
      'com.docker.compose.service': 'nginx',
      'com.docker.compose.project.config_files': file,
    };

    function configureActions(configuredFile: string | undefined, agent?: string) {
      const docker = {
        type: 'docker',
        agent,
        configuration: { auto: false },
        getId: () => (agent ? `${agent}.docker.local` : 'docker.local'),
        trigger: vi.fn().mockResolvedValue(undefined),
      };
      const compose = {
        ...docker,
        type: 'dockercompose',
        configuration: { auto: false, file: configuredFile },
        getId: () => (agent ? `${agent}.dockercompose.local` : 'dockercompose.local'),
        getComposeFilesForContainer: agent
          ? undefined
          : ({ labels }: Pick<Container, 'labels'>) =>
              labels?.['com.docker.compose.project.config_files'] ? [file] : [],
        trigger: vi.fn().mockResolvedValue(undefined),
      };
      const otherHost = {
        ...docker,
        agent: undefined,
        getId: () => 'docker.local',
        trigger: vi.fn(),
      };
      mockGetState.mockReturnValue({
        trigger: {
          ...(agent ? { 'docker.controller': otherHost } : {}),
          'dockercompose.local': compose,
          'docker.local': docker,
        },
      });
      return { docker, compose, otherHost };
    }

    test('an explicitly named manual action wins for a Compose workload with an automatic default', async () => {
      const { docker, compose } = configureActions(file);
      compose.configuration.auto = true;
      const accepted = await requestContainerUpdate(
        createContainer({ labels: composeLabels, actionTriggerInclude: 'docker.local' }),
      );
      await flushAsyncWork();
      expect(accepted.trigger).toBe(docker);
      expect(compose.trigger).not.toHaveBeenCalled();
    });

    test.each([undefined, file])(
      'uses Docker for standalone containers with Compose FILE=%s',
      async (configuredFile) => {
        const { docker, compose } = configureActions(configuredFile);
        const accepted = await requestContainerUpdate(createContainer({ labels: {} }));
        await flushAsyncWork();

        expect(accepted.trigger).toBe(docker);
        expect(compose.trigger).not.toHaveBeenCalled();
      },
    );

    test.each([undefined, file])(
      'honors an explicit Docker include with Compose FILE=%s',
      async (configuredFile) => {
        const { docker, compose } = configureActions(configuredFile);
        const accepted = await requestContainerUpdate(
          createContainer({ labels: {}, actionTriggerInclude: 'docker.local' }),
        );
        await flushAsyncWork();

        expect(accepted.trigger).toBe(docker);
        expect(compose.trigger).not.toHaveBeenCalled();
      },
    );

    test.each([
      ['normally', undefined, 'compose'],
      ['with an explicit Docker include', 'docker.local', 'docker'],
    ] as const)('routes a Compose container %s', async (_name, actionTriggerInclude, expected) => {
      const actions = configureActions(file);
      const accepted = await requestContainerUpdate(
        createContainer({
          labels: composeLabels,
          actionTriggerInclude,
        }),
      );
      await flushAsyncWork();

      expect(accepted.trigger).toBe(actions[expected]);
    });

    test('keeps an explicitly named Compose file fallback available', async () => {
      const { compose } = configureActions(file);
      const accepted = await requestContainerUpdate(
        createContainer({
          labels: {},
          actionTriggerInclude: 'dockercompose.local',
        }),
      );
      await flushAsyncWork();

      expect(accepted.trigger).toBe(compose);
    });

    test('an exclude still blocks the chosen action', async () => {
      configureActions(undefined);
      await expect(
        requestContainerUpdate(
          createContainer({
            labels: {},
            image: { name: 'nginx', tag: { value: '1.0.0' } },
            result: { tag: '1.1.0' },
            actionTriggerInclude: 'docker.local',
            actionTriggerExclude: 'docker.local',
          }),
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
    });

    test.each([
      ['standalone', {}, 'docker.local', 'docker'],
      ['Compose', composeLabels, undefined, 'compose'],
      [
        'with config_files only',
        { 'com.docker.compose.project.config_files': file },
        undefined,
        'compose',
      ],
    ] as const)(
      'keeps %s manual choice on the owning agent',
      async (_name, labels, actionTriggerInclude, expected) => {
        const actions = configureActions(undefined, 'edge-node');
        const accepted = await requestContainerUpdate(
          createContainer({
            agent: 'edge-node',
            labels,
            actionTriggerInclude,
          }),
        );
        await flushAsyncWork();

        expect(accepted.trigger).toBe(actions[expected]);
        expect(actions.otherHost.trigger).not.toHaveBeenCalled();
      },
    );
  });

  test('requestContainerUpdate resolves an explicit dockercompose triggerTypes override', async () => {
    const trigger = {
      type: 'dockercompose',
      configuration: { file: '/opt/drydock/test/monitoring.yml' },
      getDefaultComposeFilePath: vi.fn(() => '/opt/drydock/test/monitoring.yml'),
      getComposeFilesForContainer: vi.fn(() => ['/opt/drydock/test/monitoring.yml']),
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'dockercompose.compose',
    };
    mockGetState.mockReturnValue({
      trigger: {
        'dockercompose.compose': trigger,
      },
    });
    const container = createContainer({
      labels: {
        'com.docker.compose.project.config_files': '/opt/drydock/test/monitoring.yml',
      },
    });
    mockGetState.mockReturnValue({
      trigger: {
        'dockercompose.compose': trigger,
      },
    });

    const accepted = await requestContainerUpdate(container, {
      triggerTypes: ['dockercompose'],
    });
    await flushAsyncWork();

    expect(accepted.operationId).toBeDefined();
    expect(trigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1', name: 'nginx' }),
      expect.objectContaining({ operationId: accepted.operationId }),
    );
  });

  test('options.triggerTypes is honored: a scoped auto-resolve never selects an excluded trigger type', async () => {
    // A compose file-matched trigger normally outranks a generic docker
    // trigger, but `triggerTypes: ['docker']` must exclude it from the
    // candidate pool entirely before ranking (action-policy.test.ts covers
    // the resolver-level behavior directly).
    const composeTrigger = {
      type: 'dockercompose',
      configuration: { auto: 'all' },
      getDefaultComposeFilePath: () => '/opt/drydock/test/monitoring.yml',
      getComposeFilesForContainer: () => ['/opt/drydock/test/monitoring.yml'],
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'dockercompose.compose',
    };
    const dockerTrigger = {
      type: 'docker',
      configuration: { auto: 'all' },
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.generic',
    };
    mockGetState.mockReturnValue({
      trigger: {
        'dockercompose.compose': composeTrigger,
        'docker.generic': dockerTrigger,
      },
    });
    const container = createContainer({
      labels: {
        'com.docker.compose.project.config_files': '/opt/drydock/test/monitoring.yml',
      },
    });

    const accepted = await requestContainerUpdate(container, {
      triggerTypes: ['docker'],
    });
    await flushAsyncWork();

    expect(accepted.trigger).toBe(dockerTrigger);
    expect(dockerTrigger.trigger).toHaveBeenCalled();
    expect(composeTrigger.trigger).not.toHaveBeenCalled();
  });

  test('enqueueContainerUpdate rejects invalid provided trigger shapes', async () => {
    await expect(
      enqueueContainerUpdate(createContainer(), {
        trigger: { type: 123, trigger: vi.fn() } as any,
      }),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 500,
      message: 'Invalid update trigger',
    });
  });

  test('enqueueContainerUpdate rejects non-container update trigger types', async () => {
    await expect(
      enqueueContainerUpdate(createContainer(), {
        trigger: { type: 'slack', trigger: vi.fn(), getId: () => 'slack.default' } as any,
      }),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 400,
      message: 'Trigger is not a container update trigger',
    });
  });

  test('requestContainerUpdate rejects a provided Portainer trigger without local Compose identity', async () => {
    const trigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
    };

    await expect(requestContainerUpdate(createContainer(), { trigger })).rejects.toMatchObject<
      Partial<UpdateRequestError>
    >({
      statusCode: 404,
      message: 'No docker trigger found for this container',
    });
    expect(trigger.trigger).not.toHaveBeenCalled();
  });

  test('requestContainerUpdate rejects a provided local Portainer trigger for an agent container', async () => {
    const trigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
    };

    await expect(
      requestContainerUpdate(
        createContainer({
          agent: 'remote-1',
          labels: {
            'com.docker.compose.project': 'demo',
            'com.docker.compose.service': 'web',
          },
        }),
        { trigger },
      ),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 404,
      message: 'No docker trigger found for this container',
    });
    expect(trigger.trigger).not.toHaveBeenCalled();
  });

  test('requestContainerUpdate rejects a provided Portainer trigger for digest updates before enqueue', async () => {
    const trigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
      configuration: { auto: 'all' },
    };

    await expect(
      requestContainerUpdate(
        createContainer({
          labels: {
            'com.docker.compose.project': 'demo',
            'com.docker.compose.service': 'web',
          },
          updateKind: { kind: 'digest', remoteValue: 'sha256:new' },
        }),
        { trigger },
      ),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 404,
      message: 'No docker trigger found for this container',
    });
    expect(trigger.trigger).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('requestContainerUpdate rejects a provided Portainer trigger for unknown updates before enqueue', async () => {
    const trigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
      configuration: { auto: 'all' },
    };

    await expect(
      requestContainerUpdate(
        createContainer({
          labels: {
            'com.docker.compose.project': 'demo',
            'com.docker.compose.service': 'web',
          },
          updateKind: { kind: 'unknown' },
        }),
        { trigger },
      ),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 404,
      message: 'No docker trigger found for this container',
    });
    expect(trigger.trigger).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('requestContainerUpdate rejects a provided Portainer trigger excluded by the container policy', async () => {
    const trigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
      configuration: { auto: 'oninclude' },
    };
    const dockerTrigger = {
      type: 'docker',
      trigger: vi.fn(),
      getId: () => 'docker.update',
      configuration: { auto: 'all' },
    };
    mockGetState.mockReturnValue({ trigger: { 'docker.update': dockerTrigger } });

    await expect(
      requestContainerUpdate(
        createContainer({
          labels: {
            'com.docker.compose.project': 'demo',
            'com.docker.compose.service': 'web',
          },
          actionTriggerExclude: 'portainer.update',
        }),
        { trigger },
      ),
    ).rejects.toThrow("Trigger excluded by container label dd.action.exclude='portainer.update'.");
    expect(trigger.trigger).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('requestContainerUpdate rejects a provided Portainer trigger not included by the container policy', async () => {
    const trigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
      configuration: { auto: 'oninclude' },
    };
    const dockerTrigger = {
      type: 'docker',
      trigger: vi.fn(),
      getId: () => 'docker.update',
      configuration: { auto: 'oninclude' },
    };
    mockGetState.mockReturnValue({ trigger: { 'docker.update': dockerTrigger } });

    await expect(
      requestContainerUpdate(
        createContainer({
          labels: {
            'com.docker.compose.project': 'demo',
            'com.docker.compose.service': 'web',
          },
          actionTriggerInclude: 'docker',
        }),
        { trigger },
      ),
    ).rejects.toThrow("Trigger not matched by container label dd.action.include='docker'.");
    expect(trigger.trigger).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('uses the generic not-included message when no include label is present', async () => {
    const trigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
      configuration: { auto: 'oninclude' },
    };

    await expect(
      requestContainerUpdate(
        createContainer({
          labels: {
            'com.docker.compose.project': 'demo',
            'com.docker.compose.service': 'web',
          },
        }),
        { trigger },
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'Trigger not matched by container label dd.action.include.',
    });
    expect(trigger.trigger).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('requestContainerUpdate rejects a provided Docker trigger when Portainer is explicitly included', async () => {
    const dockerTrigger = {
      type: 'docker',
      trigger: vi.fn(),
      getId: () => 'docker.update',
      configuration: { auto: 'oninclude' },
    };
    const portainerTrigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
      configuration: { auto: 'oninclude' },
    };
    mockGetState.mockReturnValue({
      trigger: {
        'docker.update': dockerTrigger,
        'portainer.update': portainerTrigger,
      },
    });

    await expect(
      requestContainerUpdate(createContainer({ actionTriggerInclude: 'portainer' }), {
        trigger: dockerTrigger,
      }),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 409,
      message: "Trigger not matched by container label dd.action.include='portainer'.",
    });
    expect(dockerTrigger.trigger).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('requestContainerUpdate rejects a provided Docker Compose trigger when Portainer is explicitly included', async () => {
    const dockerComposeTrigger = {
      type: 'dockercompose',
      trigger: vi.fn(),
      getId: () => 'dockercompose.update',
      configuration: { auto: 'oninclude' },
    };
    const portainerTrigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
      configuration: { auto: 'oninclude' },
    };
    mockGetState.mockReturnValue({
      trigger: {
        'dockercompose.update': dockerComposeTrigger,
        'portainer.update': portainerTrigger,
      },
    });

    await expect(
      requestContainerUpdate(createContainer({ actionTriggerInclude: 'portainer' }), {
        trigger: dockerComposeTrigger,
      }),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 409,
      message: "Trigger not matched by container label dd.action.include='portainer'.",
    });
    expect(dockerComposeTrigger.trigger).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('requestContainerUpdate rejects a provided Portainer trigger when Docker Compose is explicitly included', async () => {
    const portainerTrigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
      configuration: { auto: 'oninclude' },
    };
    const dockerComposeTrigger = {
      type: 'dockercompose',
      trigger: vi.fn(),
      getId: () => 'dockercompose.update',
      configuration: { auto: 'oninclude' },
    };
    mockGetState.mockReturnValue({
      trigger: {
        'portainer.update': portainerTrigger,
        'dockercompose.update': dockerComposeTrigger,
      },
    });

    await expect(
      requestContainerUpdate(
        createContainer({
          actionTriggerInclude: 'dockercompose',
          labels: {
            'com.docker.compose.project': 'demo',
            'com.docker.compose.service': 'web',
          },
        }),
        { trigger: portainerTrigger },
      ),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 409,
      message: "Trigger not matched by container label dd.action.include='dockercompose'.",
    });
    expect(portainerTrigger.trigger).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('enqueueContainerUpdate rejects an explicitly provided Portainer trigger excluded for automatic dispatch', async () => {
    const trigger = {
      type: 'portainer',
      trigger: vi.fn(),
      getId: () => 'portainer.update',
      configuration: { auto: 'all' },
    };

    await expect(
      enqueueContainerUpdate(
        createContainer({
          labels: {
            'com.docker.compose.project': 'demo',
            'com.docker.compose.service': 'web',
          },
          actionTriggerExclude: 'portainer.update',
        }),
        { trigger, source: 'automatic' },
      ),
    ).rejects.toThrow("Trigger excluded by container label dd.action.exclude='portainer.update'.");
    expect(trigger.trigger).not.toHaveBeenCalled();
    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('enqueueContainerUpdate rejects when no docker trigger is found', async () => {
    await expect(
      enqueueContainerUpdate(createContainer(), {
        triggerTypes: ['dockercompose'],
      }),
    ).rejects.toMatchObject<Partial<UpdateRequestError>>({
      statusCode: 404,
      message: 'No docker trigger found for this container',
    });
  });

  test('enqueueContainerUpdate uses provided operationId instead of generating a new one (#289)', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };
    const accepted = await enqueueContainerUpdate(createContainer(), {
      trigger,
      operationId: 'controller-op-uuid',
    });
    expect(accepted.operationId).toBe('controller-op-uuid');
    expect(mockInsertOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'controller-op-uuid' }),
      expect.any(Object),
    );
  });

  test('enqueueContainerUpdates uses provided operationId for single-container batches (#289)', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };
    const result = await enqueueContainerUpdates([createContainer({ id: 'c1', name: 'nginx' })], {
      trigger,
      operationId: 'controller-single-op',
    });
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].operationId).toBe('controller-single-op');
    expect(mockInsertOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'controller-single-op' }),
      expect.any(Object),
    );
  });

  test.each([
    ['an active', { id: 'caller-op-uuid', status: 'queued' }],
    ['a terminal', { id: 'caller-op-uuid', status: 'succeeded' }],
  ])(
    'enqueueContainerUpdate rejects a caller-supplied operationId that already names %s operation',
    async (_label, existingOperation) => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        getId: () => 'docker.update',
      };
      mockGetOperationById.mockImplementation((id: string) =>
        id === 'caller-op-uuid' ? existingOperation : undefined,
      );

      await expect(
        enqueueContainerUpdate(createContainer(), { trigger, operationId: 'caller-op-uuid' }),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: 'Update operation id already exists',
      });

      expect(mockInsertOperation).not.toHaveBeenCalled();
    },
  );

  test('enqueueContainerUpdates rejects an existing operationId on a single-container batch', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };
    mockGetOperationById.mockImplementation((id: string) =>
      id === 'caller-single-op' ? { id: 'caller-single-op', status: 'in-progress' } : undefined,
    );

    await expect(
      enqueueContainerUpdates([createContainer({ id: 'c1', name: 'nginx' })], {
        trigger,
        operationId: 'caller-single-op',
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'Update operation id already exists',
    });

    expect(mockInsertOperation).not.toHaveBeenCalled();
  });

  test('a generated operationId is not checked against the store', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };
    mockGetOperationById.mockReturnValue({ id: 'anything', status: 'queued' });

    const accepted = await enqueueContainerUpdate(createContainer(), { trigger });

    expect(accepted.operationId).toEqual(expect.any(String));
    expect(mockInsertOperation).toHaveBeenCalledTimes(1);
  });

  test('enqueueContainerUpdates ignores provided operationId for multi-container batches (#289)', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };
    const result = await enqueueContainerUpdates(
      [createContainer({ id: 'c1', name: 'nginx' }), createContainer({ id: 'c2', name: 'redis' })],
      { trigger, operationId: 'should-not-be-used' },
    );
    expect(result.accepted).toHaveLength(2);
    // Each container gets its own generated UUID — the provided operationId is ignored
    expect(result.accepted[0].operationId).not.toBe('should-not-be-used');
    expect(result.accepted[1].operationId).not.toBe('should-not-be-used');
  });

  test('enqueueContainerUpdates rethrows unexpected trigger resolution failures', async () => {
    const evilTrigger = {
      get type() {
        throw new Error('boom');
      },
      trigger: vi.fn(),
    } as any;

    await expect(
      enqueueContainerUpdates([createContainer()], {
        trigger: evilTrigger,
      }),
    ).rejects.toThrow('boom');
  });

  test('buildAcceptedUpdateRuntimeContext filters invalid container ids from bulk updates', () => {
    const accepted = [
      {
        container: createContainer({ id: 'c1' }),
        operationId: 'op-1',
        trigger: { type: 'docker', trigger: vi.fn() },
      },
      {
        container: createContainer({ id: '' }),
        operationId: 'op-2',
        trigger: { type: 'docker', trigger: vi.fn() },
      },
    ];

    expect(buildAcceptedUpdateRuntimeContext(accepted)).toEqual({
      operationIds: {
        c1: 'op-1',
      },
    });
  });

  test('buildAcceptedUpdateRuntimeContext returns a single operation id for one accepted update', () => {
    const accepted = [
      {
        container: createContainer({ id: 'c1' }),
        operationId: 'op-1',
        trigger: { type: 'docker', trigger: vi.fn() },
      },
    ];

    expect(buildAcceptedUpdateRuntimeContext(accepted)).toEqual({
      operationId: 'op-1',
    });
  });

  test('runAcceptedContainerUpdates handles empty accepted lists', async () => {
    await expect(runAcceptedContainerUpdates([])).resolves.toBeUndefined();
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('runAcceptedContainerUpdates rejects invalid concurrency limits', async () => {
    await expect(
      runAcceptedContainerUpdates(
        [
          {
            container: createContainer({ id: 'c1' }),
            operationId: 'op-1',
            trigger: { type: 'docker', trigger: vi.fn() },
          },
        ],
        { concurrency: 0 },
      ),
    ).rejects.toThrow('Accepted update dispatch concurrency must be a positive integer');
  });

  test('runAcceptedContainerUpdates dispatches all accepted updates by default so update locks own concurrency', async () => {
    const gates = Array.from({ length: 3 }, () => deferred());
    const started: string[] = [];
    const accepted = gates.map((gate, index) => {
      const operationId = `op-default-${index + 1}`;
      return {
        operationId,
        container: createContainer({ id: `c-default-${index + 1}`, name: `app-${index + 1}` }),
        trigger: {
          type: 'docker',
          trigger: vi.fn(async () => {
            started.push(operationId);
            await gate.promise;
          }),
        },
      };
    });

    const run = runAcceptedContainerUpdates(accepted);

    await flushAsyncWork();
    expect(started).toEqual(['op-default-1', 'op-default-2', 'op-default-3']);

    for (const gate of gates) {
      gate.resolve();
    }
    await expect(run).resolves.toBeUndefined();
  });

  test('runAcceptedContainerUpdates limits trigger concurrency when a cap is provided', async () => {
    const gates = Array.from({ length: 5 }, () => deferred());
    const started: string[] = [];
    const accepted = gates.map((gate, index) => {
      const operationId = `op-${index + 1}`;
      return {
        operationId,
        container: createContainer({ id: `c${index + 1}`, name: `app-${index + 1}` }),
        trigger: {
          type: 'docker',
          trigger: vi.fn(async () => {
            started.push(operationId);
            await gate.promise;
          }),
        },
      };
    });

    const run = runAcceptedContainerUpdates(accepted, { concurrency: 2 });

    await flushAsyncWork();
    expect(started).toEqual(['op-1', 'op-2']);

    gates[0].resolve();
    await flushAsyncWork();
    expect(started).toEqual(['op-1', 'op-2', 'op-3']);

    for (const gate of gates) {
      gate.resolve();
    }
    await expect(run).resolves.toBeUndefined();
  });

  test('dispatchAccepted runs triggers in the background and returns synchronously', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
    };
    const entry = {
      container: createContainer(),
      operationId: 'op-bg-1',
      trigger,
    };

    dispatchAccepted([entry]);

    await flushAsyncWork();
    expect(trigger.trigger).toHaveBeenCalledWith(entry.container, {
      operationId: 'op-bg-1',
    });
  });

  test('dispatchAcceptedGroups keeps one global concurrency lane and isolates group failures', async () => {
    const firstGate = deferred();
    const first = {
      container: createContainer({ id: 'c-first', name: 'first' }),
      operationId: 'op-first',
      trigger: {
        type: 'docker',
        trigger: vi.fn(async () => {
          await firstGate.promise;
          throw new Error('first failed');
        }),
      },
    };
    const second = {
      container: createContainer({ id: 'c-second', name: 'second' }),
      operationId: 'op-second',
      trigger: { type: 'docker', trigger: vi.fn().mockResolvedValue(undefined) },
    };
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'queued',
      phase: 'queued',
    }));

    dispatchAcceptedGroups(
      [
        { accepted: [first], dependencyContext: [first.container] },
        { accepted: [second], dependencyContext: [second.container] },
      ],
      { concurrency: 1 },
    );

    await flushAsyncWork();
    expect(first.trigger.trigger).toHaveBeenCalledOnce();
    expect(second.trigger.trigger).not.toHaveBeenCalled();

    firstGate.resolve();
    await vi.waitFor(() => expect(second.trigger.trigger).toHaveBeenCalledOnce());
  });

  test('dispatchAccepted does not call markOperationTerminal when operation is already past queued (e.g. running)', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockRejectedValue(new Error('late failure')),
    };
    // Return an operation with status 'running' — markAcceptedQueuedOperationFailed should
    // short-circuit and NOT call markOperationTerminal
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'running',
      phase: 'running',
    }));

    const entry = {
      container: createContainer(),
      operationId: 'op-late',
      trigger,
    };
    dispatchAccepted([entry]);
    await flushAsyncWork();

    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('dispatchAccepted swallows trigger rejection so it never escapes as an unhandled rejection', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockRejectedValue(new Error('explosion')),
    };
    const entry = {
      container: createContainer(),
      operationId: 'op-bg-2',
      trigger,
    };
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'queued',
      phase: 'queued',
    }));

    expect(() => dispatchAccepted([entry])).not.toThrow();

    await flushAsyncWork();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-bg-2', {
      status: 'failed',
      phase: 'failed',
      lastError: 'explosion',
    });
    await vi.waitFor(() =>
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Accepted update dispatch failed for nginx (operation op-bg-2): explosion',
      ),
    );
  });

  test('markAcceptedQueuedOperationFailed falls through to failed when containerName is empty string even for duplicate-style error', async () => {
    // Exercises the `operation.containerName &&` guard in markAcceptedQueuedOperationFailed:
    // when containerName is '' (falsy), the duplicate-style reclassification is skipped
    // and the operation is always marked failed regardless of error type.
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockRejectedValue({ statusCode: 404, message: 'No such container' }),
    };
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'queued',
      phase: 'queued',
      containerName: '',
    }));

    const entry = {
      container: createContainer(),
      operationId: 'op-empty-name',
      trigger,
    };
    dispatchAccepted([entry]);
    await flushAsyncWork();

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-empty-name', {
      status: 'failed',
      phase: 'failed',
      lastError: 'No such container',
    });
  });

  test('runAcceptedContainerUpdates leaves successful terminalization to the trigger lifecycle', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
    };
    const accepted = [
      {
        container: createContainer({ id: 'c1' }),
        operationId: 'op-1',
        trigger,
      },
    ];

    await runAcceptedContainerUpdates(accepted);

    expect(trigger.trigger).toHaveBeenCalledWith(accepted[0].container, {
      operationId: 'op-1',
    });
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('runAcceptedContainerUpdates isolates per-entry failures so one failure does not cascade to the rest', async () => {
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'queued',
      phase: 'queued',
    }));
    const triggerNginx = vi.fn().mockRejectedValue(new Error('pull denied'));
    const triggerRedis = vi.fn().mockResolvedValue(undefined);

    await expect(
      runAcceptedContainerUpdates([
        {
          operationId: 'op-1',
          container: createContainer({ id: 'c1', name: 'nginx' }),
          trigger: { type: 'docker', trigger: triggerNginx },
        },
        {
          operationId: 'op-2',
          container: createContainer({ id: 'c2', name: 'redis' }),
          trigger: { type: 'docker', trigger: triggerRedis },
        },
      ]),
    ).rejects.toThrow('pull denied');

    expect(triggerNginx).toHaveBeenCalled();
    expect(triggerRedis).toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'failed',
      phase: 'failed',
      lastError: 'pull denied',
    });
    expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith('op-2', expect.anything());
  });

  describe('runAcceptedContainerUpdates dependency-ordered wave dispatch (#219)', () => {
    function createDependentContainer(overrides: Record<string, unknown> = {}) {
      return createContainer({ watcher: 'local', ...overrides });
    }

    test('defers a dependent to a later wave than its dependency, regardless of accepted[] array order', async () => {
      const dbGate = deferred();
      const apiGate = deferred();
      const started: string[] = [];
      const dbTrigger = vi.fn(async () => {
        started.push('db');
        await dbGate.promise;
      });
      const apiTrigger = vi.fn(async () => {
        started.push('api');
        await apiGate.promise;
      });

      // api is listed FIRST in accepted[] but depends on db — wave order must
      // still dispatch db before api.
      const run = runAcceptedContainerUpdates([
        {
          operationId: 'op-api',
          container: createDependentContainer({
            id: 'c-api',
            name: 'api',
            dependsOn: ['db'],
            dependsOnSource: 'label',
          }),
          trigger: { type: 'docker', trigger: apiTrigger },
        },
        {
          operationId: 'op-db',
          container: createDependentContainer({ id: 'c-db', name: 'db' }),
          trigger: { type: 'docker', trigger: dbTrigger },
        },
      ]);

      await flushAsyncWork();
      expect(started).toEqual(['db']);
      expect(apiTrigger).not.toHaveBeenCalled();

      dbGate.resolve();
      await flushAsyncWork();
      await flushAsyncWork();
      expect(started).toEqual(['db', 'api']);

      apiGate.resolve();
      await expect(run).resolves.toBeUndefined();
    });

    test('a graph with no dd.depends_on edges dispatches as a single wave (no-op regression guard)', async () => {
      const gates = [deferred(), deferred()];
      const started: string[] = [];
      const accepted = gates.map((gate, index) => ({
        operationId: `op-${index}`,
        container: createDependentContainer({ id: `c-${index}`, name: `app-${index}` }),
        trigger: {
          type: 'docker',
          trigger: vi.fn(async () => {
            started.push(`op-${index}`);
            await gate.promise;
          }),
        },
      }));

      const run = runAcceptedContainerUpdates(accepted);
      await flushAsyncWork();
      // Both dispatch immediately together — no waiting for one another.
      expect(started).toEqual(['op-0', 'op-1']);

      for (const gate of gates) gate.resolve();
      await expect(run).resolves.toBeUndefined();
    });

    test('an upstream failure skips only its transitive dependents, leaving unrelated containers in the same batch unaffected', async () => {
      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        status: 'queued',
        phase: 'queued',
      }));
      const dbTrigger = vi.fn().mockRejectedValue(new Error('db pull denied'));
      const apiTrigger = vi.fn().mockResolvedValue(undefined);
      const unrelatedTrigger = vi.fn().mockResolvedValue(undefined);

      await expect(
        runAcceptedContainerUpdates([
          {
            operationId: 'op-db',
            container: createDependentContainer({ id: 'c-db', name: 'db' }),
            trigger: { type: 'docker', trigger: dbTrigger },
          },
          {
            operationId: 'op-api',
            container: createDependentContainer({
              id: 'c-api',
              name: 'api',
              dependsOn: ['db'],
              dependsOnSource: 'label',
            }),
            trigger: { type: 'docker', trigger: apiTrigger },
          },
          {
            operationId: 'op-unrelated',
            container: createDependentContainer({ id: 'c-unrelated', name: 'unrelated' }),
            trigger: { type: 'docker', trigger: unrelatedTrigger },
          },
        ]),
      ).rejects.toThrow('db pull denied');

      expect(dbTrigger).toHaveBeenCalled();
      expect(apiTrigger).not.toHaveBeenCalled();
      expect(unrelatedTrigger).toHaveBeenCalled();

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-api', {
        status: 'skipped-dependency',
        phase: 'skipped-dependency',
        skippedDependencyReason: 'upstream-failed',
        blockingContainerId: 'c-db',
        blockingOperationId: 'op-db',
        lastError: 'Skipped: upstream dependency c-db failed (operation op-db)',
      });
      expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith('op-unrelated', expect.anything());
    });

    test('skip propagates transitively across multiple wave levels (db -> api -> proxy)', async () => {
      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        status: 'queued',
        phase: 'queued',
      }));
      const dbTrigger = vi.fn().mockRejectedValue(new Error('db pull denied'));
      const apiTrigger = vi.fn();
      const proxyTrigger = vi.fn();

      await expect(
        runAcceptedContainerUpdates([
          {
            operationId: 'op-db',
            container: createDependentContainer({ id: 'c-db', name: 'db' }),
            trigger: { type: 'docker', trigger: dbTrigger },
          },
          {
            operationId: 'op-api',
            container: createDependentContainer({
              id: 'c-api',
              name: 'api',
              dependsOn: ['db'],
              dependsOnSource: 'label',
            }),
            trigger: { type: 'docker', trigger: apiTrigger },
          },
          {
            operationId: 'op-proxy',
            container: createDependentContainer({
              id: 'c-proxy',
              name: 'proxy',
              dependsOn: ['api'],
              dependsOnSource: 'label',
            }),
            trigger: { type: 'docker', trigger: proxyTrigger },
          },
        ]),
      ).rejects.toThrow('db pull denied');

      expect(apiTrigger).not.toHaveBeenCalled();
      expect(proxyTrigger).not.toHaveBeenCalled();
      // Both descendants attribute the skip to the ORIGINAL failure (db), not
      // to their immediate (also-skipped) parent.
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-api',
        expect.objectContaining({ blockingContainerId: 'c-db', blockingOperationId: 'op-db' }),
      );
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-proxy',
        expect.objectContaining({ blockingContainerId: 'c-db', blockingOperationId: 'op-db' }),
      );
    });

    test('dependsOnAction=restart dispatches via the dependency-chain restart primitive instead of trigger.trigger()', async () => {
      mockRestartDependentContainer.mockResolvedValue(undefined);
      const triggerFn = vi.fn().mockResolvedValue(undefined);

      await runAcceptedContainerUpdates([
        {
          operationId: 'op-tdarr',
          container: createDependentContainer({
            id: 'c-tdarr',
            name: 'tdarr-node',
            dependsOn: ['db'],
            dependsOnSource: 'label',
            dependsOnAction: 'restart',
            updateAvailable: false,
          }),
          trigger: { type: 'docker', trigger: triggerFn },
        },
        {
          operationId: 'op-db',
          container: createDependentContainer({ id: 'db', name: 'db' }),
          trigger: { type: 'docker', trigger: vi.fn().mockResolvedValue(undefined) },
        },
      ]);

      expect(mockRestartDependentContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c-tdarr' }),
      );
      expect(triggerFn).not.toHaveBeenCalled();
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-tdarr', {
        status: 'succeeded',
        phase: 'succeeded',
      });
    });

    test('preserves restart-only dispatch when an upstream dependency was rejected during admission', async () => {
      mockRestartDependentContainer.mockResolvedValue(undefined);
      const triggerFn = vi.fn().mockResolvedValue(undefined);
      const db = createDependentContainer({
        id: 'db',
        name: 'db',
        updateAvailable: false,
      });
      const sidecar = createDependentContainer({
        id: 'sidecar',
        name: 'sidecar',
        dependsOn: ['db'],
        dependsOnSource: 'label',
        dependsOnAction: 'restart',
        updateAvailable: false,
      });

      await runAcceptedContainerUpdates(
        [
          {
            operationId: 'op-sidecar',
            container: sidecar,
            trigger: { type: 'docker', trigger: triggerFn },
          },
        ],
        { dependencyContext: [db, sidecar] },
      );

      expect(mockRestartDependentContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'sidecar' }),
      );
      expect(triggerFn).not.toHaveBeenCalled();
    });

    test('skips a queued entry that was cancelled before dispatch without failing its dependents', async () => {
      mockGetOperationById.mockImplementation((id: string) =>
        id === 'op-db' ? { id, status: 'failed', cancelRequested: true } : undefined,
      );
      const dbTrigger = vi.fn().mockResolvedValue(undefined);
      const apiTrigger = vi.fn().mockResolvedValue(undefined);

      await runAcceptedContainerUpdates([
        {
          operationId: 'op-db',
          container: createDependentContainer({ id: 'db', name: 'db' }),
          trigger: { type: 'docker', trigger: dbTrigger },
        },
        {
          operationId: 'op-api',
          container: createDependentContainer({
            id: 'api',
            name: 'api',
            dependsOn: ['db'],
            dependsOnSource: 'label',
          }),
          trigger: { type: 'docker', trigger: apiTrigger },
        },
      ]);

      expect(dbTrigger).not.toHaveBeenCalled();
      expect(apiTrigger).toHaveBeenCalledTimes(1);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    describe('an upstream that replaced no container', () => {
      const phases = new Map<string, string>();

      beforeEach(() => {
        phases.clear();
        mockRestartDependentContainer.mockResolvedValue(undefined);
        mockGetOperationById.mockImplementation((id: string) =>
          phases.has(id) ? { id, status: 'succeeded', phase: phases.get(id) } : undefined,
        );
        mockMarkOperationTerminal.mockImplementation((id: string, patch: { phase: string }) => {
          phases.set(id, patch.phase);
        });
      });

      const upstream = (id: string, phase: string) => ({
        operationId: `op-${id}`,
        container: createDependentContainer({ id, name: id }),
        trigger: {
          type: 'docker',
          trigger: vi.fn(async () => {
            phases.set(`op-${id}`, phase);
          }),
        },
      });
      const restartOnly = (id: string, dependsOn: string[]) => ({
        operationId: `op-${id}`,
        container: createDependentContainer({
          id,
          name: id,
          dependsOn,
          dependsOnSource: 'label',
          dependsOnAction: 'restart',
          updateAvailable: false,
        }),
        trigger: { type: 'docker', trigger: vi.fn() },
      });

      test.each(['dryrun', 'staged'])(
        'does not restart restart-only dependents of a %s upstream',
        async (phase) => {
          await runAcceptedContainerUpdates([
            restartOnly('proxy', ['api']),
            restartOnly('api', ['db']),
            upstream('db', phase),
          ]);

          expect(mockRestartDependentContainer).not.toHaveBeenCalled();
          expect(mockMarkOperationTerminal.mock.calls).toEqual([
            ['op-api', { status: 'succeeded', phase }],
            ['op-proxy', { status: 'succeeded', phase }],
          ]);
        },
      );

      test('restarts a dependent when another of its upstreams was replaced', async () => {
        await runAcceptedContainerUpdates([
          restartOnly('api', ['db', 'redis']),
          upstream('db', 'dryrun'),
          upstream('redis', 'succeeded'),
        ]);

        expect(mockRestartDependentContainer).toHaveBeenCalledTimes(1);
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-api', {
          status: 'succeeded',
          phase: 'succeeded',
        });
      });

      test('still updates a dependent that has an update of its own', async () => {
        const api = upstream('api', 'succeeded');
        api.container = createDependentContainer({
          id: 'api',
          name: 'api',
          dependsOn: ['db'],
          dependsOnSource: 'label',
        });

        await runAcceptedContainerUpdates([api, upstream('db', 'dryrun')]);

        expect(api.trigger.trigger).toHaveBeenCalledTimes(1);
      });
    });

    describe('no-work and restart-only admission', () => {
      const trigger = () => ({
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        getId: () => 'docker.update',
      });
      const redis = () =>
        createDependentContainer({ id: 'redis', name: 'redis', updateAvailable: false });
      const db = () => createDependentContainer({ id: 'db', name: 'db' });
      const web = (overrides: Record<string, unknown> = {}) =>
        createDependentContainer({
          id: 'web',
          name: 'web',
          dependsOn: ['redis', 'db'],
          dependsOnSource: 'label',
          ...overrides,
        });

      test('a current upstream does not reject dependents that have other work', async () => {
        const result = await enqueueContainerUpdates([redis(), db(), web()], {
          trigger: trigger(),
          source: 'manual',
        });

        expect(result.accepted.map((entry) => entry.container.id)).toEqual(['db', 'web']);
        expect(result.rejected).toEqual([
          expect.objectContaining({
            container: expect.objectContaining({ id: 'redis' }),
            statusCode: 400,
          }),
        ]);
      });

      test('a restart-only dependent runs when another upstream has an update', async () => {
        const result = await enqueueContainerUpdates(
          [redis(), db(), web({ updateAvailable: false, dependsOnAction: 'restart' })],
          { trigger: trigger(), source: 'manual' },
        );

        expect(result.accepted.map((entry) => entry.container.id)).toEqual(['db', 'web']);
        expect(result.rejected.map((entry) => entry.container.id)).toEqual(['redis']);
      });

      test('a restart-only dependent chain activates through an updating upstream', async () => {
        const cache = createDependentContainer({
          id: 'cache',
          name: 'cache',
          dependsOn: ['db'],
          dependsOnSource: 'label',
          dependsOnAction: 'restart',
          updateAvailable: false,
        });
        const worker = createDependentContainer({
          id: 'worker',
          name: 'worker',
          dependsOn: ['cache'],
          dependsOnSource: 'label',
          dependsOnAction: 'restart',
          updateAvailable: false,
        });

        const result = await enqueueContainerUpdates([worker, cache, db()], {
          trigger: trigger(),
          source: 'manual',
        });

        expect(result.accepted.map((entry) => entry.container.id).sort()).toEqual([
          'cache',
          'db',
          'worker',
        ]);
        expect(result.rejected).toEqual([]);
      });

      test('rejects a restart-only dependent whose only upstream is current', async () => {
        const result = await enqueueContainerUpdates(
          [
            redis(),
            web({ dependsOn: ['redis'], updateAvailable: false, dependsOnAction: 'restart' }),
          ],
          { trigger: trigger(), source: 'manual' },
        );

        expect(result.accepted).toEqual([]);
        expect(result.rejected).toEqual([
          expect.objectContaining({ statusCode: 400 }),
          expect.objectContaining({ statusCode: 409 }),
        ]);
        expect(mockInsertOperation).not.toHaveBeenCalled();
      });

      test('rejects a restart-labelled container requested alone with no update', async () => {
        const dependent = web({
          dependsOn: ['db'],
          updateAvailable: false,
          dependsOnAction: 'restart',
        });
        const triggerFn = vi.fn().mockResolvedValue(undefined);

        await expect(
          requestContainerUpdate(dependent, {
            trigger: { type: 'docker', trigger: triggerFn, getId: () => 'docker.update' },
          }),
        ).rejects.toMatchObject({ statusCode: 400 });
        await flushAsyncWork();

        const batch = await requestContainerUpdates([dependent], {
          trigger: { type: 'docker', trigger: triggerFn, getId: () => 'docker.update' },
        });
        await flushAsyncWork();

        expect(batch.accepted).toEqual([]);
        expect(batch.rejected).toEqual([expect.objectContaining({ statusCode: 400 })]);
        expect(mockInsertOperation).not.toHaveBeenCalled();
        expect(triggerFn).not.toHaveBeenCalled();
        expect(mockRestartDependentContainer).not.toHaveBeenCalled();
      });

      test('a restart-labelled container with its own update stays admissible alone', async () => {
        const dependent = web({ dependsOn: ['db'], dependsOnAction: 'restart' });

        const result = await enqueueContainerUpdates([dependent], {
          trigger: trigger(),
          source: 'manual',
        });

        expect(result.accepted.map((entry) => entry.container.id)).toEqual(['web']);
      });
    });

    test('rejects every transitive dependent when an upstream operation is already active', async () => {
      mockGetActiveOperationByContainerId.mockImplementation((id: string) =>
        id === 'db' ? { status: 'in-progress' } : undefined,
      );
      const triggerFn = vi.fn().mockResolvedValue(undefined);
      const db = createDependentContainer({ id: 'db', name: 'db' });
      const api = createDependentContainer({
        id: 'api',
        name: 'api',
        dependsOn: ['db'],
        dependsOnSource: 'label',
      });
      const sidecar = createDependentContainer({
        id: 'sidecar',
        name: 'sidecar',
        dependsOn: ['api'],
        dependsOnSource: 'label',
        dependsOnAction: 'restart',
        updateAvailable: false,
      });

      const result = await requestContainerUpdates([db, api, sidecar], {
        trigger: {
          type: 'docker',
          trigger: triggerFn,
          getId: () => 'docker.update',
        },
      });
      await flushAsyncWork();

      expect(result.accepted).toEqual([]);
      expect(result.rejected).toEqual([
        expect.objectContaining({ container: db, statusCode: 409 }),
        expect.objectContaining({ container: api, statusCode: 409 }),
        expect.objectContaining({ container: sidecar, statusCode: 409 }),
      ]);
      expect(triggerFn).not.toHaveBeenCalled();
      expect(mockRestartDependentContainer).not.toHaveBeenCalled();
    });

    test('rejects an unsupported agent restart and its downstream dependent before creating operations', async () => {
      const legacyAgentTrigger = {
        type: 'docker',
        agent: 'edge-1',
        configuration: { auto: 'all' },
        trigger: vi.fn().mockResolvedValue(undefined),
        getId: () => 'docker.edge-1',
        getWatcher: vi.fn(() => {
          throw new Error('legacy AgentTrigger cannot provide a local watcher');
        }),
      };
      mockGetState.mockReturnValue({
        trigger: { 'docker.edge-1': legacyAgentTrigger },
        watcher: {},
      });
      mockGetAgent.mockReturnValue({ hasControllerDockerTransport: vi.fn(() => false) });
      const db = createDependentContainer({
        id: 'db',
        name: 'db',
        agent: 'edge-1',
        watcher: 'edge-1',
      });
      const sidecar = createDependentContainer({
        id: 'sidecar',
        name: 'sidecar',
        agent: 'edge-1',
        watcher: 'edge-1',
        dependsOn: ['db'],
        dependsOnSource: 'label',
        dependsOnAction: 'restart',
        updateAvailable: false,
      });
      const proxy = createDependentContainer({
        id: 'proxy',
        name: 'proxy',
        agent: 'edge-1',
        watcher: 'edge-1',
        dependsOn: ['sidecar'],
        dependsOnSource: 'label',
      });
      const independent = createDependentContainer({
        id: 'independent',
        name: 'independent',
        agent: 'edge-1',
        watcher: 'edge-1',
      });

      const result = await enqueueContainerUpdates([db, sidecar, proxy, independent], {
        trigger: legacyAgentTrigger,
        source: 'manual',
      });

      expect(result.accepted.map((entry) => entry.container.id)).toEqual(['db', 'independent']);
      expect(result.rejected).toEqual([
        {
          container: sidecar,
          message:
            "Lifecycle actions (start/stop/restart) are not supported over this container's agent connection, typically because the agent has not advertised the usesControllerDockerTransport capability.",
          statusCode: 501,
        },
        {
          container: proxy,
          message: 'Required upstream dependency sidecar was not admitted',
          statusCode: 409,
        },
      ]);
      expect(mockInsertOperation).toHaveBeenCalledTimes(2);
      expect(mockInsertOperation).not.toHaveBeenCalledWith(
        expect.objectContaining({ containerId: 'sidecar' }),
        expect.anything(),
      );
      expect(mockInsertOperation).not.toHaveBeenCalledWith(
        expect.objectContaining({ containerId: 'proxy' }),
        expect.anything(),
      );
    });

    test('dependsOnAction=restart with no resolved dependsOn edge dispatches through the normal trigger instead (PR #681 review #2)', async () => {
      const triggerFn = vi.fn().mockResolvedValue(undefined);

      await runAcceptedContainerUpdates([
        {
          operationId: 'op-orphan',
          container: createDependentContainer({
            id: 'c-orphan',
            name: 'orphan',
            dependsOnAction: 'restart',
            updateAvailable: false,
          }),
          trigger: { type: 'docker', trigger: triggerFn },
        },
      ]);

      expect(triggerFn).toHaveBeenCalledWith(expect.objectContaining({ id: 'c-orphan' }), {
        operationId: 'op-orphan',
      });
      expect(mockRestartDependentContainer).not.toHaveBeenCalled();
    });

    test('dependsOnAction=restart with its own pending update dispatches through the normal trigger instead of restarting (PR #681 review #3)', async () => {
      const dbTrigger = vi.fn().mockResolvedValue(undefined);
      const tdarrTrigger = vi.fn().mockResolvedValue(undefined);

      await runAcceptedContainerUpdates([
        {
          operationId: 'op-db',
          container: createDependentContainer({ id: 'db', name: 'db' }),
          trigger: { type: 'docker', trigger: dbTrigger },
        },
        {
          operationId: 'op-tdarr',
          container: createDependentContainer({
            id: 'c-tdarr',
            name: 'tdarr-node',
            dependsOn: ['db'],
            dependsOnSource: 'label',
            dependsOnAction: 'restart',
            updateAvailable: true,
          }),
          trigger: { type: 'docker', trigger: tdarrTrigger },
        },
      ]);

      expect(tdarrTrigger).toHaveBeenCalledWith(expect.objectContaining({ id: 'c-tdarr' }), {
        operationId: 'op-tdarr',
      });
      expect(mockRestartDependentContainer).not.toHaveBeenCalled();
    });

    test('a failed restart is classified through the normal failure path and still cascades to its dependents', async () => {
      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        status: 'queued',
        phase: 'queued',
      }));
      mockRestartDependentContainer.mockRejectedValue(new Error('restart failed'));
      const downstreamTrigger = vi.fn();

      await expect(
        runAcceptedContainerUpdates([
          {
            operationId: 'op-db',
            container: createDependentContainer({ id: 'db', name: 'db' }),
            trigger: { type: 'docker', trigger: vi.fn().mockResolvedValue(undefined) },
          },
          {
            operationId: 'op-tdarr',
            container: createDependentContainer({
              id: 'c-tdarr',
              name: 'tdarr-node',
              dependsOn: ['db'],
              dependsOnSource: 'label',
              dependsOnAction: 'restart',
              updateAvailable: false,
            }),
            trigger: { type: 'docker', trigger: vi.fn() },
          },
          {
            operationId: 'op-downstream',
            container: createDependentContainer({
              id: 'c-downstream',
              name: 'downstream',
              dependsOn: ['tdarr-node'],
              dependsOnSource: 'label',
            }),
            trigger: { type: 'docker', trigger: downstreamTrigger },
          },
        ]),
      ).rejects.toThrow('restart failed');

      expect(downstreamTrigger).not.toHaveBeenCalled();
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-tdarr', {
        status: 'failed',
        phase: 'failed',
        lastError: 'restart failed',
      });
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-downstream',
        expect.objectContaining({ blockingContainerId: 'c-tdarr' }),
      );
    });

    test('BFS descendant walk de-duplicates a diamond-shaped chain reached via two paths', async () => {
      // proxy depends on BOTH api1 and api2, which both depend on db. When db
      // fails, proxy is reachable via two BFS paths — it must still only be
      // skipped once (exercises the descendants.has() dedup guard).
      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        status: 'queued',
        phase: 'queued',
      }));
      const dbTrigger = vi.fn().mockRejectedValue(new Error('db pull denied'));

      await expect(
        runAcceptedContainerUpdates([
          {
            operationId: 'op-db',
            container: createDependentContainer({ id: 'c-db', name: 'db' }),
            trigger: { type: 'docker', trigger: dbTrigger },
          },
          {
            operationId: 'op-api1',
            container: createDependentContainer({
              id: 'c-api1',
              name: 'api1',
              dependsOn: ['db'],
              dependsOnSource: 'label',
            }),
            trigger: { type: 'docker', trigger: vi.fn() },
          },
          {
            operationId: 'op-api2',
            container: createDependentContainer({
              id: 'c-api2',
              name: 'api2',
              dependsOn: ['db'],
              dependsOnSource: 'label',
            }),
            trigger: { type: 'docker', trigger: vi.fn() },
          },
          {
            operationId: 'op-proxy',
            container: createDependentContainer({
              id: 'c-proxy',
              name: 'proxy',
              dependsOn: ['api1', 'api2'],
              dependsOnSource: 'label',
            }),
            trigger: { type: 'docker', trigger: vi.fn() },
          },
        ]),
      ).rejects.toThrow('db pull denied');

      const proxySkipCalls = mockMarkOperationTerminal.mock.calls.filter(
        (call) => call[0] === 'op-proxy',
      );
      expect(proxySkipCalls).toHaveLength(1);
      expect(proxySkipCalls[0][1]).toEqual(
        expect.objectContaining({ status: 'skipped-dependency', blockingContainerId: 'c-db' }),
      );
    });

    test('when two independent dependencies fail in the same wave, a shared dependent attributes the skip to whichever failed first', async () => {
      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        status: 'queued',
        phase: 'queued',
      }));
      const db1Trigger = vi.fn().mockRejectedValue(new Error('db1 pull denied'));
      const db2Trigger = vi.fn().mockRejectedValue(new Error('db2 pull denied'));

      await expect(
        runAcceptedContainerUpdates(
          [
            {
              operationId: 'op-db1',
              container: createDependentContainer({ id: 'c-db1', name: 'db1' }),
              trigger: { type: 'docker', trigger: db1Trigger },
            },
            {
              operationId: 'op-db2',
              container: createDependentContainer({ id: 'c-db2', name: 'db2' }),
              trigger: { type: 'docker', trigger: db2Trigger },
            },
            {
              operationId: 'op-api',
              container: createDependentContainer({
                id: 'c-api',
                name: 'api',
                dependsOn: ['db1', 'db2'],
                dependsOnSource: 'label',
              }),
              trigger: { type: 'docker', trigger: vi.fn() },
            },
          ],
          // concurrency: 1 forces strictly sequential dispatch within the wave,
          // so db1 always fails (and is recorded) before db2 even starts.
          { concurrency: 1 },
        ),
      ).rejects.toThrow('db1 pull denied');

      const apiSkipCalls = mockMarkOperationTerminal.mock.calls.filter(
        (call) => call[0] === 'op-api',
      );
      expect(apiSkipCalls).toHaveLength(1);
      expect(apiSkipCalls[0][1]).toEqual(
        expect.objectContaining({ blockingContainerId: 'c-db1', blockingOperationId: 'op-db1' }),
      );
    });

    test('logs a single warning when the batch dependency graph has unresolved or cross-host targets', async () => {
      await runAcceptedContainerUpdates([
        {
          operationId: 'op-api',
          container: createDependentContainer({
            id: 'c-api',
            name: 'api',
            dependsOn: ['ghost'],
            dependsOnSource: 'label',
          }),
          trigger: { type: 'docker', trigger: vi.fn().mockResolvedValue(undefined) },
        },
      ]);

      expect(mockLogWarn).toHaveBeenCalledWith(
        expect.stringContaining('1 unresolved target(s) and 0 cross-host edge(s) ignored'),
      );
    });
  });

  describe('cross-host remote wait between waves (COMM-219 S2)', () => {
    const orderingFlag = 'DD_UPDATE_CROSS_HOST_ORDERING';
    const timeoutVar = 'DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT';
    const opStatus = new Map<string, string>();

    beforeEach(() => {
      opStatus.clear();
      configuration.ddEnvVars[orderingFlag] = 'true';
      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        status: opStatus.get(id) ?? 'queued',
        phase: opStatus.get(id) ?? 'queued',
      }));
    });

    afterEach(() => {
      vi.useRealTimers();
      event.clearAllListenersForTests();
      delete configuration.ddEnvVars[orderingFlag];
      delete configuration.ddEnvVars[timeoutVar];
    });

    async function settle() {
      await new Promise((resolve) => setImmediate(resolve));
    }

    async function finishRemote(operationId: string, status: string) {
      opStatus.set(operationId, status);
      await event.emitUpdateOperationChanged({
        operationId,
        containerName: 'x',
        status,
        phase: status,
      });
      await settle();
    }

    function remoteDb(id = 'c-db', trigger = vi.fn().mockResolvedValue(undefined)) {
      return {
        operationId: `op-${id}`,
        container: createContainer({ id, name: id, watcher: 'local', agent: 'edge-1' }),
        trigger: { type: 'docker', trigger },
      };
    }

    function dependent(
      id: string,
      dependsOn: string[],
      options: { agent?: string; trigger?: ReturnType<typeof vi.fn> } = {},
    ) {
      return {
        operationId: `op-${id}`,
        container: createContainer({
          id,
          name: id,
          watcher: 'local',
          dependsOn,
          dependsOnSource: 'label',
          ...(options.agent ? { agent: options.agent } : {}),
        }),
        trigger: {
          type: 'docker',
          trigger: options.trigger ?? vi.fn().mockResolvedValue(undefined),
        },
      };
    }

    test('a remote upstream that was only previewed does not restart its dependent', async () => {
      const db = remoteDb();
      const api = dependent('c-api', ['edge-1:c-db']);
      api.container = createContainer({
        id: 'c-api',
        name: 'c-api',
        watcher: 'local',
        dependsOn: ['edge-1:c-db'],
        dependsOnSource: 'label',
        dependsOnAction: 'restart',
        updateAvailable: false,
      });
      mockRestartDependentContainer.mockResolvedValue(undefined);
      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        status: opStatus.get(id) ?? 'queued',
        phase: opStatus.get(id) === 'succeeded' ? 'dryrun' : 'queued',
      }));

      const run = runAcceptedContainerUpdates([api, db]);
      await settle();
      await finishRemote('op-c-db', 'succeeded');
      await run;

      expect(mockRestartDependentContainer).not.toHaveBeenCalled();
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-c-api', {
        status: 'succeeded',
        phase: 'dryrun',
      });
    });

    test('wave 2 does not start until the remote wave-1 row goes terminal', async () => {
      const db = remoteDb();
      const api = dependent('c-api', ['edge-1:c-db']);

      const run = runAcceptedContainerUpdates([api, db]);
      await settle();

      expect(db.trigger.trigger).toHaveBeenCalledTimes(1);
      expect(awaitOperationTerminal).toHaveBeenCalledWith('op-c-db', { timeoutMs: 1_800_000 });
      expect(api.trigger.trigger).not.toHaveBeenCalled();

      await finishRemote('op-c-db', 'succeeded');

      await expect(run).resolves.toBeUndefined();
      expect(api.trigger.trigger).toHaveBeenCalledTimes(1);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('starts wave 2 at once when the remote row is already terminal', async () => {
      opStatus.set('op-c-db', 'succeeded');
      const db = remoteDb();
      const api = dependent('c-api', ['edge-1:c-db']);

      await runAcceptedContainerUpdates([db, api]);

      expect(api.trigger.trigger).toHaveBeenCalledTimes(1);
    });

    test.each(['failed', 'rolled-back', 'expired', 'skipped-dependency'])(
      'a remote upstream that ends %s skips its dependents with blocking ids',
      async (status) => {
        const db = remoteDb();
        const api = dependent('c-api', ['edge-1:c-db']);
        const proxy = dependent('c-proxy', ['c-api']);

        const run = runAcceptedContainerUpdates([db, api, proxy]);
        await settle();
        await finishRemote('op-c-db', status);

        // The agent already recorded its own failure, so the batch does not rethrow.
        await expect(run).resolves.toBeUndefined();
        expect(api.trigger.trigger).not.toHaveBeenCalled();
        expect(proxy.trigger.trigger).not.toHaveBeenCalled();
        for (const operationId of ['op-c-api', 'op-c-proxy']) {
          expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
            operationId,
            expect.objectContaining({
              status: 'skipped-dependency',
              skippedDependencyReason: 'upstream-failed',
              blockingContainerId: 'c-db',
              blockingOperationId: 'op-c-db',
              lastError: expect.stringContaining('failed'),
            }),
          );
        }
      },
    );

    test('a timeout skips dependents as upstream-unconfirmed and logs it', async () => {
      vi.useFakeTimers();
      configuration.ddEnvVars[timeoutVar] = '1000';
      const db = remoteDb();
      const api = dependent('c-api', ['edge-1:c-db']);
      const proxy = dependent('c-proxy', ['c-api']);

      const run = runAcceptedContainerUpdates([db, api, proxy]);
      await vi.advanceTimersByTimeAsync(999);
      expect(api.trigger.trigger).not.toHaveBeenCalled();
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await expect(run).resolves.toBeUndefined();

      expect(awaitOperationTerminal).toHaveBeenCalledWith('op-c-db', { timeoutMs: 1000 });
      expect(api.trigger.trigger).not.toHaveBeenCalled();
      expect(proxy.trigger.trigger).not.toHaveBeenCalled();
      for (const operationId of ['op-c-api', 'op-c-proxy']) {
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          operationId,
          expect.objectContaining({
            status: 'skipped-dependency',
            skippedDependencyReason: 'upstream-unconfirmed',
            blockingContainerId: 'c-db',
            blockingOperationId: 'op-c-db',
            lastError: expect.stringContaining('did not report an outcome within 1000ms'),
          }),
        );
      }
      expect(mockLogWarn).toHaveBeenCalledWith(
        expect.stringContaining('reported no terminal outcome within 1000ms'),
      );
    });

    test('an invalid timeout setting falls back to the active-operation TTL', async () => {
      configuration.ddEnvVars[timeoutVar] = 'soon';
      const db = remoteDb();
      const api = dependent('c-api', ['edge-1:c-db']);
      opStatus.set('op-c-db', 'succeeded');

      await runAcceptedContainerUpdates([db, api]);

      expect(awaitOperationTerminal).toHaveBeenCalledWith('op-c-db', { timeoutMs: 1_800_000 });
    });

    test('a remote entry with no later dependent is not waited on', async () => {
      const lonely = remoteDb('c-lonely');
      const local = dependent('c-local', []);

      await runAcceptedContainerUpdates([lonely, local]);

      expect(lonely.trigger.trigger).toHaveBeenCalledTimes(1);
      expect(awaitOperationTerminal).not.toHaveBeenCalled();
    });

    test('a remote entry is waited on when only a transitive dependent was accepted (A -> B not accepted -> C)', async () => {
      const a = remoteDb('c-a');
      const b = dependent('c-b', ['edge-1:c-a']);
      const c = dependent('c-c', ['c-b']);

      const run = runAcceptedContainerUpdates([a, c], {
        dependencyContext: [a.container, b.container, c.container],
      });
      await settle();

      expect(awaitOperationTerminal).toHaveBeenCalledWith('op-c-a', { timeoutMs: 1_800_000 });
      expect(c.trigger.trigger).not.toHaveBeenCalled();

      await finishRemote('op-c-a', 'succeeded');
      await expect(run).resolves.toBeUndefined();
      expect(c.trigger.trigger).toHaveBeenCalledTimes(1);
    });

    test('a remote entry whose dependents were not accepted is not waited on', async () => {
      const db = remoteDb();
      const api = dependent('c-api', ['edge-1:c-db']);

      await runAcceptedContainerUpdates([db], {
        dependencyContext: [db.container, api.container],
      });

      expect(db.trigger.trigger).toHaveBeenCalledTimes(1);
      expect(awaitOperationTerminal).not.toHaveBeenCalled();
    });

    test('a local entry behaves as before and is not waited on', async () => {
      const db = {
        operationId: 'op-c-db',
        container: createContainer({ id: 'c-db', name: 'c-db', watcher: 'local' }),
        trigger: { type: 'docker', trigger: vi.fn().mockResolvedValue(undefined) },
      };
      const api = dependent('c-api', ['c-db']);

      await runAcceptedContainerUpdates([api, db]);

      expect(awaitOperationTerminal).not.toHaveBeenCalled();
      expect(db.trigger.trigger).toHaveBeenCalledTimes(1);
      expect(api.trigger.trigger).toHaveBeenCalledTimes(1);
    });

    test('a local upstream failure still skips dependents as upstream-failed', async () => {
      const db = {
        operationId: 'op-c-db',
        container: createContainer({ id: 'c-db', name: 'c-db', watcher: 'local' }),
        trigger: { type: 'docker', trigger: vi.fn().mockRejectedValue(new Error('pull denied')) },
      };
      const api = dependent('c-api', ['c-db']);

      await expect(runAcceptedContainerUpdates([db, api])).rejects.toThrow('pull denied');

      expect(awaitOperationTerminal).not.toHaveBeenCalled();
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-c-api',
        expect.objectContaining({
          skippedDependencyReason: 'upstream-failed',
          lastError: expect.stringContaining('failed'),
        }),
      );
    });

    test('a remote dispatch that throws is a failure and is not waited on', async () => {
      const db = remoteDb('c-db', vi.fn().mockRejectedValue(new Error('agent refused')));
      const api = dependent('c-api', ['edge-1:c-db']);

      await expect(runAcceptedContainerUpdates([db, api])).rejects.toThrow('agent refused');

      expect(awaitOperationTerminal).not.toHaveBeenCalled();
      expect(api.trigger.trigger).not.toHaveBeenCalled();
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        'op-c-api',
        expect.objectContaining({ skippedDependencyReason: 'upstream-failed' }),
      );
    });

    test('remote entries in one wave dispatch in parallel and the next wave waits for all of them', async () => {
      const dbA = remoteDb('c-a');
      const dbB = remoteDb('c-b');
      const api = dependent('c-api', ['edge-1:c-a', 'edge-1:c-b']);

      const run = runAcceptedContainerUpdates([dbA, dbB, api], { concurrency: 1 });
      await settle();

      // concurrency 1 serializes the dispatch calls, but waiting on the first
      // remote outcome must not hold the only worker slot.
      expect(dbA.trigger.trigger).toHaveBeenCalledTimes(1);
      expect(dbB.trigger.trigger).toHaveBeenCalledTimes(1);

      await finishRemote('op-c-a', 'succeeded');
      expect(api.trigger.trigger).not.toHaveBeenCalled();

      await finishRemote('op-c-b', 'succeeded');
      await expect(run).resolves.toBeUndefined();
      expect(api.trigger.trigger).toHaveBeenCalledTimes(1);
    });

    test('with the flag off a remote entry is dispatched exactly as before, with no waiter calls', async () => {
      delete configuration.ddEnvVars[orderingFlag];
      const db = remoteDb();
      const api = dependent('c-api', ['c-db'], { agent: 'edge-1' });

      await runAcceptedContainerUpdates([db, api]);

      expect(awaitOperationTerminal).not.toHaveBeenCalled();
      expect(db.trigger.trigger).toHaveBeenCalledTimes(1);
      expect(api.trigger.trigger).toHaveBeenCalledTimes(1);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });
  });

  describe('cross-host partial failure (COMM-219 S3)', () => {
    const orderingFlag = 'DD_UPDATE_CROSS_HOST_ORDERING';
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      agent: 'edge-1',
      configuration: { threshold: 'all' },
      getId: () => 'docker.update',
      isTriggerIncluded: () => true,
      isTriggerExcluded: () => false,
    };

    const localTrigger = {
      ...trigger,
      trigger: vi.fn().mockResolvedValue(undefined),
      agent: undefined,
      getId: () => 'docker.local',
    };

    beforeEach(() => {
      configuration.ddEnvVars[orderingFlag] = 'true';
      mockGetState.mockReturnValue({
        trigger: { 'docker.update': trigger, 'docker.local': localTrigger },
        watcher: {},
      });
    });

    afterEach(() => {
      event.clearAllListenersForTests();
      delete configuration.ddEnvVars[orderingFlag];
    });

    function remoteDb(overrides: Record<string, unknown> = {}) {
      return createContainer({
        id: 'c-db',
        name: 'db',
        watcher: 'local',
        agent: 'edge-1',
        image: { name: 'postgres', tag: { value: '1.0.0' } },
        result: { tag: '1.1.0' },
        ...overrides,
      });
    }

    function localApi(overrides: Record<string, unknown> = {}) {
      return createContainer({
        id: 'c-api',
        name: 'api',
        watcher: 'local',
        dependsOn: ['edge-1:db'],
        dependsOnSource: 'label',
        image: { name: 'api', tag: { value: '1.0.0' } },
        result: { tag: '1.1.0' },
        ...overrides,
      });
    }

    test('an entry on an offline agent is rejected with 503 and its dependents with 409; nothing starts', async () => {
      mockGetAgent.mockReturnValue({ name: 'edge-1', isConnected: false });

      const result = await enqueueContainerUpdates([remoteDb(), localApi()], {
        source: 'manual',
      });

      expect(result.accepted).toEqual([]);
      expect(result.rejected).toEqual([
        expect.objectContaining({
          container: expect.objectContaining({ id: 'c-db' }),
          statusCode: 503,
          message: expect.stringContaining('offline or unknown'),
        }),
        expect.objectContaining({
          container: expect.objectContaining({ id: 'c-api' }),
          statusCode: 409,
          message: 'Required upstream dependency c-db was not admitted',
        }),
      ]);
      expect(mockInsertOperation).not.toHaveBeenCalled();
      expect(trigger.trigger).not.toHaveBeenCalled();
    });

    test('an entry on an unknown agent is rejected with 503', async () => {
      mockGetAgent.mockReturnValue(undefined);

      const result = await enqueueContainerUpdates([remoteDb()], { trigger, source: 'manual' });

      expect(result.accepted).toEqual([]);
      expect(result.rejected).toEqual([
        expect.objectContaining({
          container: expect.objectContaining({ id: 'c-db' }),
          statusCode: 503,
        }),
      ]);
    });

    test('an entry on a connected agent is admitted', async () => {
      mockGetAgent.mockReturnValue({ name: 'edge-1', isConnected: true });

      const result = await enqueueContainerUpdates([remoteDb(), localApi()], {
        source: 'manual',
      });

      expect(result.rejected).toEqual([]);
      expect(result.accepted.map((entry) => entry.container.id).sort()).toEqual(['c-api', 'c-db']);
      expect(mockGetAgent).toHaveBeenCalledWith('edge-1');
    });

    test('flag off: an offline agent does not change admission', async () => {
      delete configuration.ddEnvVars[orderingFlag];
      mockGetAgent.mockReturnValue({ name: 'edge-1', isConnected: false });

      const result = await enqueueContainerUpdates([remoteDb()], { trigger, source: 'manual' });

      expect(result.rejected).toEqual([]);
      expect(result.accepted).toHaveLength(1);
      expect(mockGetAgent).not.toHaveBeenCalled();
    });

    describe('in-flight waited operations', () => {
      function entry(container: ReturnType<typeof remoteDb>, id: string) {
        return {
          operationId: `op-${id}`,
          container,
          trigger: { type: 'docker', trigger: vi.fn().mockResolvedValue(undefined) },
        };
      }

      test('the waited operation is tracked per agent while waiting and released when it settles', async () => {
        mockGetOperationById.mockImplementation((id: string) => ({
          id,
          status: 'in-progress',
          phase: 'in-progress',
        }));
        const db = entry(remoteDb(), 'db');
        const api = entry(localApi(), 'api');

        const run = runAcceptedContainerUpdates([db, api]);
        await new Promise((resolve) => setImmediate(resolve));
        expect(listInFlightRemoteOperationIds('edge-1')).toEqual(['op-db']);

        mockGetOperationById.mockImplementation((id: string) => ({
          id,
          status: 'succeeded',
          phase: 'succeeded',
        }));
        await event.emitUpdateOperationChanged({
          operationId: 'op-db',
          containerName: 'db',
          status: 'succeeded',
          phase: 'succeeded',
        });
        await run;

        expect(listInFlightRemoteOperationIds('edge-1')).toEqual([]);
        expect(api.trigger.trigger).toHaveBeenCalledTimes(1);
      });

      test('an agent-disconnected failure skips the dependents with the blocking ids', async () => {
        mockGetOperationById.mockImplementation((id: string) => ({
          id,
          status: 'in-progress',
          phase: 'in-progress',
        }));
        const db = entry(remoteDb(), 'db');
        const api = entry(localApi(), 'api');

        const run = runAcceptedContainerUpdates([db, api]);
        await new Promise((resolve) => setImmediate(resolve));

        mockGetOperationById.mockImplementation((id: string) => ({
          id,
          status: 'failed',
          phase: 'failed',
          lastError: 'agent-disconnected: agent edge-1 disconnected',
        }));
        await event.emitUpdateOperationChanged({
          operationId: 'op-db',
          containerName: 'db',
          status: 'failed',
          phase: 'failed',
        });
        await run;

        expect(api.trigger.trigger).not.toHaveBeenCalled();
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-api',
          expect.objectContaining({
            status: 'skipped-dependency',
            skippedDependencyReason: 'upstream-failed',
            blockingContainerId: 'c-db',
            blockingOperationId: 'op-db',
          }),
        );
      });
    });
  });

  describe('cross-host restart-only dependents (COMM-219 S4)', () => {
    const orderingFlag = 'DD_UPDATE_CROSS_HOST_ORDERING';
    const opStatus = new Map<string, string>();

    function makeTrigger(agent: string) {
      return {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        agent,
        configuration: { threshold: 'all' },
        getId: () => `docker.${agent}`,
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
    }

    function agentFixtures(overrides: Record<string, { transport: boolean }> = {}) {
      mockGetAgent.mockImplementation((name: string) => ({
        name,
        isConnected: true,
        hasControllerDockerTransport: vi.fn(() => overrides[name]?.transport ?? true),
      }));
    }

    beforeEach(() => {
      opStatus.clear();
      configuration.ddEnvVars[orderingFlag] = 'true';
      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        status: opStatus.get(id) ?? 'queued',
        phase: opStatus.get(id) ?? 'queued',
      }));
      mockRestartDependentContainer.mockResolvedValue(undefined);
      agentFixtures();
    });

    afterEach(() => {
      event.clearAllListenersForTests();
      delete configuration.ddEnvVars[orderingFlag];
    });

    async function settle() {
      await new Promise((resolve) => setImmediate(resolve));
    }

    async function finishRemote(operationId: string, status: string) {
      opStatus.set(operationId, status);
      await event.emitUpdateOperationChanged({
        operationId,
        containerName: 'x',
        status,
        phase: status,
      });
      await settle();
    }

    function remoteDb(overrides: Record<string, unknown> = {}) {
      return createContainer({
        id: 'c-db',
        name: 'db',
        watcher: 'local',
        agent: 'edge-1',
        image: { name: 'postgres', tag: { value: '1.0.0' } },
        result: { tag: '1.1.0' },
        ...overrides,
      });
    }

    function remoteNode(overrides: Record<string, unknown> = {}) {
      return createContainer({
        id: 'c-node',
        name: 'node',
        watcher: 'local',
        agent: 'edge-2',
        dependsOn: ['edge-1:db'],
        dependsOnSource: 'label',
        dependsOnAction: 'restart',
        updateAvailable: false,
        image: { name: 'tdarr-node', tag: { value: '1.0.0' } },
        ...overrides,
      });
    }

    function accepted(container: ReturnType<typeof createContainer>) {
      return {
        operationId: `op-${container.id}`,
        container,
        trigger: { type: 'docker', trigger: vi.fn().mockResolvedValue(undefined) },
      };
    }

    describe('dispatch', () => {
      test('restarts the remote dependent through the lifecycle restart only after its upstream succeeds', async () => {
        const db = accepted(remoteDb());
        const node = accepted(remoteNode());

        const run = runAcceptedContainerUpdates([node, db]);
        await settle();

        expect(db.trigger.trigger).toHaveBeenCalledTimes(1);
        expect(mockRestartDependentContainer).not.toHaveBeenCalled();

        await finishRemote('op-c-db', 'succeeded');
        await expect(run).resolves.toBeUndefined();

        expect(mockRestartDependentContainer).toHaveBeenCalledTimes(1);
        expect(mockRestartDependentContainer).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'c-node', agent: 'edge-2' }),
        );
        // The restart call is synchronous, so its result is the outcome and the
        // dependent's own row is terminalised without a remote wait.
        expect(node.trigger.trigger).not.toHaveBeenCalled();
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-c-node', {
          status: 'succeeded',
          phase: 'succeeded',
        });
        expect(awaitOperationTerminal).toHaveBeenCalledTimes(1);
        expect(awaitOperationTerminal).toHaveBeenCalledWith('op-c-db', { timeoutMs: 1_800_000 });
      });

      test.each(['failed', 'rolled-back'])(
        'skips the remote restart-only dependent when its upstream ends %s',
        async (status) => {
          const db = accepted(remoteDb());
          const node = accepted(remoteNode());

          const run = runAcceptedContainerUpdates([db, node]);
          await settle();
          await finishRemote('op-c-db', status);

          await expect(run).resolves.toBeUndefined();
          expect(mockRestartDependentContainer).not.toHaveBeenCalled();
          expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
            'op-c-node',
            expect.objectContaining({
              status: 'skipped-dependency',
              skippedDependencyReason: 'upstream-failed',
              blockingContainerId: 'c-db',
              blockingOperationId: 'op-c-db',
            }),
          );
        },
      );

      test('skips the remote restart-only dependent when its upstream is unconfirmed', async () => {
        vi.useFakeTimers();
        try {
          configuration.ddEnvVars.DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT = '1000';
          const db = accepted(remoteDb());
          const node = accepted(remoteNode());

          const run = runAcceptedContainerUpdates([db, node]);
          await vi.advanceTimersByTimeAsync(1000);
          await expect(run).resolves.toBeUndefined();

          expect(mockRestartDependentContainer).not.toHaveBeenCalled();
          expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
            'op-c-node',
            expect.objectContaining({
              status: 'skipped-dependency',
              skippedDependencyReason: 'upstream-unconfirmed',
            }),
          );
        } finally {
          vi.useRealTimers();
          delete configuration.ddEnvVars.DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT;
        }
      });

      test('a failed remote restart fails its row and skips the dependents of the restart', async () => {
        mockRestartDependentContainer.mockRejectedValue(new Error('agent restart refused'));
        opStatus.set('op-c-db', 'succeeded');
        const db = accepted(remoteDb());
        const node = accepted(remoteNode());
        const proxy = accepted(
          createContainer({
            id: 'c-proxy',
            name: 'proxy',
            watcher: 'local',
            dependsOn: ['edge-2:node'],
            dependsOnSource: 'label',
          }),
        );

        await expect(runAcceptedContainerUpdates([db, node, proxy])).rejects.toThrow(
          'agent restart refused',
        );

        expect(proxy.trigger.trigger).not.toHaveBeenCalled();
        expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
          'op-c-proxy',
          expect.objectContaining({
            status: 'skipped-dependency',
            skippedDependencyReason: 'upstream-failed',
            blockingContainerId: 'c-node',
          }),
        );
      });

      test('flag off: the cross-host restart-only edge is ignored and nothing is restarted', async () => {
        delete configuration.ddEnvVars[orderingFlag];
        const db = accepted(remoteDb());
        const node = accepted(remoteNode());

        await runAcceptedContainerUpdates([node, db]);

        expect(mockRestartDependentContainer).not.toHaveBeenCalled();
        expect(awaitOperationTerminal).not.toHaveBeenCalled();
        expect(db.trigger.trigger).toHaveBeenCalledTimes(1);
        expect(node.trigger.trigger).toHaveBeenCalledTimes(1);
        expect(mockLogWarn).toHaveBeenCalledWith(
          expect.stringContaining('1 cross-host edge(s) ignored'),
        );
      });
    });

    describe('admission', () => {
      beforeEach(() => {
        mockGetState.mockReturnValue({
          trigger: {
            'docker.edge-1': makeTrigger('edge-1'),
            'docker.edge-2': makeTrigger('edge-2'),
            'docker.local': { ...makeTrigger('local'), agent: undefined },
          },
          watcher: {},
        });
      });

      test('admits the chain when the dependent agent advertises controller Docker transport', async () => {
        const result = await enqueueContainerUpdates([remoteDb(), remoteNode()], {
          source: 'manual',
        });

        expect(result.rejected).toEqual([]);
        expect(result.accepted.map((entry) => entry.container.id).sort()).toEqual([
          'c-db',
          'c-node',
        ]);
      });

      test('rejects the restart-only dependent with 501 when its agent lacks the capability, and its dependents with 409', async () => {
        agentFixtures({ 'edge-2': { transport: false } });
        const proxy = createContainer({
          id: 'c-proxy',
          name: 'proxy',
          watcher: 'local',
          dependsOn: ['edge-2:node'],
          dependsOnSource: 'label',
          image: { name: 'proxy', tag: { value: '1.0.0' } },
          result: { tag: '1.1.0' },
        });

        const result = await enqueueContainerUpdates([remoteDb(), remoteNode(), proxy], {
          source: 'manual',
        });

        expect(result.rejected).toEqual([
          expect.objectContaining({
            container: expect.objectContaining({ id: 'c-node' }),
            statusCode: 501,
            message: expect.stringContaining('usesControllerDockerTransport'),
          }),
          expect.objectContaining({
            container: expect.objectContaining({ id: 'c-proxy' }),
            statusCode: 409,
            message: 'Required upstream dependency c-node was not admitted',
          }),
        ]);
        expect(mockInsertOperation).not.toHaveBeenCalledWith(
          expect.objectContaining({ containerId: 'c-node' }),
          expect.anything(),
        );
        expect(mockInsertOperation).not.toHaveBeenCalledWith(
          expect.objectContaining({ containerId: 'c-proxy' }),
          expect.anything(),
        );
      });

      test('flag off: a cross-host restart-only edge is not resolved, so no 501 is raised for it', async () => {
        delete configuration.ddEnvVars[orderingFlag];
        agentFixtures({ 'edge-2': { transport: false } });

        const result = await enqueueContainerUpdates([remoteDb(), remoteNode()], {
          source: 'manual',
        });

        expect(result.rejected.map((entry) => entry.statusCode)).not.toContain(501);
        expect(result.rejected).toEqual([
          expect.objectContaining({
            container: expect.objectContaining({ id: 'c-node' }),
            statusCode: 400,
          }),
        ]);
      });
    });
  });

  describe('cross-host qualified dependency references (COMM-219 S1)', () => {
    const flag = 'DD_UPDATE_CROSS_HOST_ORDERING';

    afterEach(() => {
      delete configuration.ddEnvVars[flag];
    });

    function entry(container: Record<string, unknown>) {
      return {
        operationId: `op-${container.name}`,
        container: createContainer({ watcher: 'local', ...container }),
        trigger: { type: 'docker', trigger: vi.fn().mockResolvedValue(undefined) },
      };
    }

    test('flag off: a qualified ref to another agent is an ignored cross-host edge', async () => {
      await runAcceptedContainerUpdates([
        entry({ id: 'c-api', name: 'api', dependsOn: ['edge-1:db'], dependsOnSource: 'label' }),
        entry({ id: 'c-db', name: 'db', agent: 'edge-1' }),
      ]);
      expect(mockLogWarn).toHaveBeenCalledWith(
        expect.stringContaining('0 unresolved target(s) and 1 cross-host edge(s) ignored'),
      );
    });

    test('flag on: the qualified ref orders the dependency into an earlier wave', async () => {
      configuration.ddEnvVars[flag] = 'true';
      // The remote db has a dependent, so the dispatcher waits for its row;
      // report it already succeeded (the wait itself is covered in the S2 block).
      mockGetOperationById.mockReturnValue({
        id: 'op-db',
        status: 'succeeded',
        phase: 'succeeded',
      });
      const started: string[] = [];
      const api = entry({
        id: 'c-api',
        name: 'api',
        dependsOn: ['edge-1:db'],
        dependsOnSource: 'label',
      });
      const db = entry({ id: 'c-db', name: 'db', agent: 'edge-1' });
      api.trigger.trigger = vi.fn(async () => {
        started.push('api');
      });
      db.trigger.trigger = vi.fn(async () => {
        started.push('db');
      });
      await runAcceptedContainerUpdates([api, db]);
      expect(started).toEqual(['db', 'api']);
      expect(mockLogWarn).not.toHaveBeenCalled();
    });

    test('flag on: an ambiguous ref is logged and the dependent still dispatches', async () => {
      configuration.ddEnvVars[flag] = 'true';
      const api = entry({
        id: 'c-api',
        name: 'api',
        dependsOn: ['edge-1:db'],
        dependsOnSource: 'label',
      });
      await runAcceptedContainerUpdates([api], {
        dependencyContext: [
          api.container,
          createContainer({ id: 'c-db1', name: 'db', agent: 'edge-1', watcher: 'a' }),
          createContainer({ id: 'c-db2', name: 'db', agent: 'edge-1', watcher: 'b' }),
        ],
      });
      expect(mockLogWarn).toHaveBeenCalledWith(
        expect.stringContaining('1 ambiguous qualified reference(s)'),
      );
      expect(api.trigger.trigger).toHaveBeenCalledTimes(1);
    });

    test('flag on: the ambiguous warning names every ambiguous ref with its candidates', async () => {
      configuration.ddEnvVars[flag] = 'true';
      const api = entry({
        id: 'c-api',
        name: 'api',
        dependsOn: ['edge-1:db', 'edge-1:cache'],
        dependsOnSource: 'label',
      });
      await runAcceptedContainerUpdates([api], {
        dependencyContext: [
          api.container,
          createContainer({ id: 'c-db1', name: 'db', agent: 'edge-1', watcher: 'a' }),
          createContainer({ id: 'c-db2', name: 'db', agent: 'edge-1', watcher: 'b' }),
          createContainer({ id: 'c-cache1', name: 'cache', agent: 'edge-1', watcher: 'a' }),
          createContainer({ id: 'c-cache2', name: 'cache', agent: 'edge-1', watcher: 'b' }),
        ],
      });
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Dependency graph for this update batch has 2 ambiguous qualified reference(s), each matching more than one container (edge-1:db: c-db1, c-db2; edge-1:cache: c-cache1, c-cache2); those edges were dropped and the dependents dispatch unordered relative to them',
      );
    });
  });

  describe('hard-blocker enforcement via update-eligibility', () => {
    // These tests need a container shape that satisfies eligibility's
    // hasRawTagOrDigestUpdate (image.tag.value differs from result.tag),
    // since eligibility short-circuits to no-update-available otherwise.
    function createContainerWithRawUpdate(overrides: Record<string, unknown> = {}) {
      return createContainer({
        image: { name: 'nginx', tag: { value: '1.0.0' } },
        result: { tag: '1.1.0' },
        ...overrides,
      });
    }

    test('rejects with 409 when container is a rollback artifact', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn(),
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      await expect(
        enqueueContainerUpdate(createContainerWithRawUpdate({ name: 'nginx-old-1700000000000' })),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message: 'This is a rollback container created during a previous update.',
      });
    });

    test('rejects with 409 when security update scan is blocked', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn(),
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      await expect(
        enqueueContainerUpdate(
          createContainerWithRawUpdate({
            security: { updateScan: { status: 'blocked' } },
          }),
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message: expect.stringContaining('Security scan is blocking this update'),
      });
    });

    test('rejects with 409 when last update rolled back and candidate digest matches', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn(),
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      await expect(
        enqueueContainerUpdate(
          createContainerWithRawUpdate({
            result: { tag: '1.1.0', digest: 'sha256:deadbeef' },
            updateRollback: {
              recordedAt: '2026-04-01T00:00:00.000Z',
              targetDigest: 'sha256:deadbeef',
              reason: 'start_new_failed',
              lastError: 'container exited with code 1',
            },
          }),
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message: expect.stringContaining('Last update attempt rolled back'),
      });
    });

    test('rejects with 409 when last update rolled back and candidate tag matches without digest', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn(),
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      await expect(
        enqueueContainerUpdate(
          createContainerWithRawUpdate({
            result: { tag: '1.1.0' },
            updateRollback: {
              recordedAt: '2026-04-01T00:00:00.000Z',
              targetDigest: '1.1.0',
              reason: 'start_new_failed',
              lastError: 'container exited with code 1',
            },
          }),
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message: expect.stringContaining('Last update attempt rolled back'),
      });
    });

    test('rejects with 404 when no docker trigger is configured at all', async () => {
      mockGetState.mockReturnValue({ trigger: {} });

      await expect(enqueueContainerUpdate(createContainerWithRawUpdate())).rejects.toMatchObject<
        Partial<UpdateRequestError>
      >({
        statusCode: 404,
        message: expect.stringContaining(
          'No docker, dockercompose, or portainer action trigger is configured',
        ),
      });
    });

    test('rejects with 404 with the agent-mismatch message when trigger is on the wrong agent', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn(),
        agent: 'edge-1',
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      await expect(
        enqueueContainerUpdate(createContainerWithRawUpdate({ agent: 'edge-2' })),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 404,
        message: expect.stringContaining("Update trigger runs on agent 'edge-1'"),
      });
    });

    test('stays a hard agent-mismatch rejection even when the agent is still completing registration (#605)', async () => {
      agentFixture.isRegisteringComponents = true;
      mockGetAgent.mockImplementation((name) =>
        name === agentFixture.name ? agentFixture : undefined,
      );
      const trigger = {
        type: 'docker',
        trigger: vi.fn(),
        agent: 'edge-1',
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      await expect(
        enqueueContainerUpdate(createContainerWithRawUpdate({ agent: 'edge-2' })),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 404,
        message: expect.stringContaining("Update trigger runs on agent 'edge-1'"),
      });
      expect(mockGetAgent).not.toHaveBeenCalled();
    });

    test('rejects with 409 when self-update-unavailable blocker fires (drydock self-container, socket absent)', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn(),
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      // Provide a watcher with dockerApi in socket mode (no TCP host)
      // and mock statSync to return non-socket → isSelfUpdateAvailable returns false
      mockGetState.mockReturnValue({
        trigger: { 'docker.update': trigger },
        watcher: {
          local: {
            dockerApi: {
              modem: { host: '' },
            },
          },
        },
      });
      mockStatSync.mockReturnValue({ isSocket: () => false });

      // Drydock self-container with a real tag update
      await expect(
        enqueueContainerUpdate(
          createContainerWithRawUpdate({
            watcher: 'local',
            image: { name: 'drydock', tag: { value: '1.5.0' } },
            result: { tag: '1.6.0' },
          }),
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message: expect.stringContaining('Self-update cannot run in this deployment'),
      });
    });

    test('allows update for self-container when self-update IS available (TCP mode)', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      // TCP watcher → isSelfUpdateAvailable returns true → no self-update-unavailable blocker
      mockGetState.mockReturnValue({
        trigger: { 'docker.update': trigger },
        watcher: {
          local: {
            dockerApi: {
              modem: { host: '10.0.0.1' },
            },
          },
        },
      });

      const accepted = await enqueueContainerUpdate(
        createContainerWithRawUpdate({
          watcher: 'local',
          image: { name: 'drydock', tag: { value: '1.5.0' } },
          result: { tag: '1.6.0' },
        }),
        {
          trigger: {
            type: 'docker',
            trigger: vi.fn().mockResolvedValue(undefined),
            getId: () => 'docker.other',
          },
        },
      );
      expect(accepted.operationId).toBeDefined();
      expect(mockInsertOperation).toHaveBeenCalled();
    });

    test('allows manual update when only soft blockers (snooze) are present', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      const accepted = await enqueueContainerUpdate(
        createContainerWithRawUpdate({
          updatePolicy: { snoozeUntil: '2099-01-01T00:00:00.000Z' },
        }),
        {
          trigger: {
            type: 'docker',
            trigger: vi.fn().mockResolvedValue(undefined),
            getId: () => 'docker.other',
          },
        },
      );
      expect(accepted.operationId).toBeDefined();
      expect(mockInsertOperation).toHaveBeenCalled();
    });

    test('allows manual Update Now for a raw candidate suppressed by the maturity gate', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      const maturitySuppressed = createContainerWithRawUpdate({
        updateAvailable: false,
        updateDetectedAt: '2026-07-12T12:00:00.000Z',
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 3 },
      });

      const accepted = await requestContainerUpdate(maturitySuppressed, {
        trigger: {
          type: 'docker',
          trigger: vi.fn().mockResolvedValue(undefined),
          getId: () => 'docker.other',
        },
      });

      expect(accepted.operationId).toBeDefined();
      expect(mockInsertOperation).toHaveBeenCalled();
    });

    test('keeps automatic enqueue blocked for a raw candidate suppressed by maturity', async () => {
      await expect(
        enqueueContainerUpdate(
          createContainerWithRawUpdate({
            updateAvailable: false,
            updateDetectedAt: '2026-07-12T12:00:00.000Z',
            updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 3 },
          }),
          { trigger: { type: 'docker', trigger: vi.fn().mockResolvedValue(undefined) } },
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 400,
        message: 'No update available for this container',
      });
    });

    test('rejects manual update with 409 when trigger-excluded blocker fires (hard flip, spec-6.0.1-action-policy.md slice 6)', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      // actionTriggerExclude (not the deprecated triggerExclude mirror) is the field
      // the action-policy resolver actually reads — see update-eligibility.test.ts's
      // "reads the action-scoped exclude, never the deprecated mirror (#494)".
      await expect(
        enqueueContainerUpdate(
          createContainerWithRawUpdate({ actionTriggerExclude: 'docker.update' }),
          {
            trigger: {
              type: 'docker',
              trigger: vi.fn().mockResolvedValue(undefined),
              getId: () => 'docker.other',
            },
          },
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message: "Trigger excluded by container label dd.action.exclude='docker.update'.",
      });
      expect(trigger.trigger).not.toHaveBeenCalled();
      expect(mockInsertOperation).not.toHaveBeenCalled();
    });

    test('names the Drydock override when the exclude or include that blocks it is an override', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        agent: undefined,
        configuration: { auto: 'oninclude', threshold: 'all' },
        getId: () => 'docker.update',
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });
      const labelOwned = (sources: Record<string, string>) => ({
        v: 1,
        declared: {},
        declaredSources: {},
        sources,
      });
      const provided = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        getId: () => 'docker.other',
      };

      await expect(
        enqueueContainerUpdate(
          createContainerWithRawUpdate({
            actionTriggerExclude: 'docker.update',
            labelOwned: labelOwned({ actionTriggerExclude: 'override' }),
          }),
          { trigger: provided },
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message: "Trigger excluded by the Drydock override of dd.action.exclude='docker.update'.",
      });
      await expect(
        enqueueContainerUpdate(
          createContainerWithRawUpdate({
            actionTriggerInclude: 'other-app',
            labelOwned: labelOwned({ actionTriggerInclude: 'override' }),
          }),
          { trigger: provided },
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message: "Trigger not matched by the Drydock override of dd.action.include='other-app'.",
      });
      expect(trigger.trigger).not.toHaveBeenCalled();
    });

    test('rejects manual update with 409 when trigger-not-included blocker fires (hard flip, spec-6.0.1-action-policy.md slice 6)', async () => {
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        agent: undefined,
        configuration: { auto: 'oninclude', threshold: 'all' },
        getId: () => 'docker.update',
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      await expect(
        enqueueContainerUpdate(
          createContainerWithRawUpdate({ actionTriggerInclude: 'other-app' }),
          {
            trigger: {
              type: 'docker',
              trigger: vi.fn().mockResolvedValue(undefined),
              getId: () => 'docker.other',
            },
          },
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message: "Trigger not matched by container label dd.action.include='other-app'.",
      });
      expect(trigger.trigger).not.toHaveBeenCalled();
      expect(mockInsertOperation).not.toHaveBeenCalled();
    });
  });

  describe('automatic-source admission guard (spec-6.0.1-action-policy.md slice 3)', () => {
    // These tests resolve the trigger via the auto-resolve path (no explicit
    // `options.trigger`) so both `resolveUpdateTrigger` and the automatic-source
    // guard exercise the same registry-backed trigger through
    // `selectActionTrigger`/`resolveForTrigger`.
    function createRegistryTrigger(overrides: Record<string, unknown> = {}) {
      return {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        agent: undefined,
        configuration: {},
        getId: () => 'docker.update',
        ...overrides,
      };
    }

    test('admits automatic dispatch when the resolved action policy state is auto (default AUTO=all)', async () => {
      const trigger = createRegistryTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      const accepted = await enqueueContainerUpdate(createContainer(), { source: 'automatic' });

      expect(accepted.operationId).toBeDefined();
    });

    test('rejects automatic dispatch with 409 when the resolved action policy state is manual (AUTO=none)', async () => {
      const trigger = createRegistryTrigger({ configuration: { auto: 'none' } });
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      await expect(
        enqueueContainerUpdate(createContainer(), { source: 'automatic' }),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message:
          'Action policy for this trigger does not permit automatic updates for this container',
      });
      expect(trigger.trigger).not.toHaveBeenCalled();
      expect(mockInsertOperation).not.toHaveBeenCalled();
    });

    test('rejects automatic dispatch with 409 for an explicit trigger (options.trigger) when the resolved action policy state is manual (AUTO=none)', async () => {
      // Same guard, but through the explicit-trigger path (`options.trigger`
      // provided directly, bypassing the registry-backed auto-resolve walk)
      // rather than the auto-resolve path the other tests in this describe
      // exercise — the automatic-source admission guard must apply
      // regardless of which path resolved the trigger.
      const trigger = createRegistryTrigger({ configuration: { auto: 'none' } });

      await expect(
        enqueueContainerUpdate(createContainer(), { trigger, source: 'automatic' }),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message:
          'Action policy for this trigger does not permit automatic updates for this container',
      });
      expect(trigger.trigger).not.toHaveBeenCalled();
      expect(mockInsertOperation).not.toHaveBeenCalled();
    });

    test('legacy AUTO=true boolean (~ all) admits automatic dispatch, matching the migration table', async () => {
      const trigger = createRegistryTrigger({ configuration: { auto: true } });
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      const accepted = await enqueueContainerUpdate(createContainer(), { source: 'automatic' });

      expect(accepted.operationId).toBeDefined();
    });

    test('legacy AUTO=false boolean (~ none) still admits manual/API requests exactly as today', async () => {
      // Pre-6.0.1, admission never consulted trigger auto mode at all — manual/API
      // requests admitted regardless. The automatic-source guard only applies when
      // source === 'automatic', so a manual-sourced request must keep admitting here
      // even though the resolved state is 'manual'.
      const trigger = createRegistryTrigger({ configuration: { auto: false } });
      mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger } });

      const accepted = await requestContainerUpdate(createContainer());
      await flushAsyncWork();

      expect(accepted.operationId).toBeDefined();
      expect(trigger.trigger).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1' }),
        expect.objectContaining({ operationId: accepted.operationId }),
      );
    });

    test('regression matrix #10: same-name containers on different agents resolve independently through admission', async () => {
      const triggerEdge1 = createRegistryTrigger({
        agent: 'edge-1',
        getId: () => 'edge-1.docker.update',
      });
      const triggerEdge2 = createRegistryTrigger({
        agent: 'edge-2',
        getId: () => 'edge-2.docker.update',
      });
      mockGetState.mockReturnValue({
        trigger: {
          'edge-1.docker.update': triggerEdge1,
          'edge-2.docker.update': triggerEdge2,
        },
        watcher: {},
      });

      const containerA = createContainer({
        id: 'c-edge1',
        name: 'web',
        agent: 'edge-1',
        watcher: 'w1',
      });
      const containerB = createContainer({
        id: 'c-edge2',
        name: 'web',
        agent: 'edge-2',
        watcher: 'w2',
      });

      const acceptedA = await requestContainerUpdate(containerA);
      await flushAsyncWork();
      const acceptedB = await requestContainerUpdate(containerB);
      await flushAsyncWork();

      expect(acceptedA.trigger).toBe(triggerEdge1);
      expect(acceptedB.trigger).toBe(triggerEdge2);
      expect(triggerEdge1.trigger).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c-edge1', agent: 'edge-1' }),
        expect.objectContaining({ operationId: acceptedA.operationId }),
      );
      expect(triggerEdge2.trigger).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c-edge2', agent: 'edge-2' }),
        expect.objectContaining({ operationId: acceptedB.operationId }),
      );
      expect(triggerEdge1.trigger).toHaveBeenCalledTimes(1);
      expect(triggerEdge2.trigger).toHaveBeenCalledTimes(1);
    });
  });

  test('dispatchAccepted logs bulk context when multiple accepted entries fail', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockRejectedValue(new Error('registry down')),
    };
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'queued',
      phase: 'queued',
    }));

    dispatchAccepted([
      { container: createContainer({ id: 'c1', name: 'nginx' }), operationId: 'op-1', trigger },
      { container: createContainer({ id: 'c2', name: 'redis' }), operationId: 'op-2', trigger },
    ]);

    await vi.waitFor(() =>
      expect(mockLogWarn).toHaveBeenCalledWith(expect.stringContaining('2 accepted updates')),
    );
  });

  test('dispatchAccepted formats multi-entry context with joined operation ids', async () => {
    // Exercises the multi-entry branch where operationIds is non-empty (joined result).
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockRejectedValue(new Error('boom')),
    };
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'queued',
      phase: 'queued',
    }));

    dispatchAccepted([
      { container: createContainer({ id: 'c1', name: 'nginx' }), operationId: 'op-a', trigger },
      { container: createContainer({ id: 'c2', name: 'redis' }), operationId: 'op-b', trigger },
    ]);

    await vi.waitFor(() =>
      expect(mockLogWarn).toHaveBeenCalledWith(
        expect.stringMatching(/2 accepted updates \(operations op-a, op-b\)/),
      ),
    );
  });

  test('dispatchAccepted formats multi-entry context without operation ids when all are empty', async () => {
    // Exercises the ternary `: ''` branch where all operationIds filter out to empty strings.
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockRejectedValue(new Error('boom')),
    };
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'queued',
      phase: 'queued',
    }));

    dispatchAccepted([
      { container: createContainer({ id: 'c1', name: 'nginx' }), operationId: '', trigger },
      { container: createContainer({ id: 'c2', name: 'redis' }), operationId: '', trigger },
    ]);

    await vi.waitFor(() => {
      expect(mockLogWarn).toHaveBeenCalledWith(
        expect.stringMatching(/^Accepted update dispatch failed for 2 accepted updates: boom$/),
      );
    });
  });

  test('dispatchAccepted formats single-entry context with <unknown> when container has no name or id', async () => {
    // Exercises the '<unknown>' fallback in the `||` chain for the single-entry branch.
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockRejectedValue(new Error('bang')),
    };
    mockGetOperationById.mockImplementation((id: string) => ({
      id,
      status: 'queued',
      phase: 'queued',
    }));

    dispatchAccepted([
      {
        container: createContainer({ id: '', name: '' }),
        operationId: 'op-x',
        trigger,
      },
    ]);

    await vi.waitFor(() =>
      expect(mockLogWarn).toHaveBeenCalledWith(
        expect.stringContaining('<unknown> (operation op-x)'),
      ),
    );
  });

  test('requestContainerUpdates enqueues all containers and dispatches accepted', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };

    const result = await requestContainerUpdates(
      [createContainer({ id: 'c1', name: 'nginx' }), createContainer({ id: 'c2', name: 'redis' })],
      { trigger },
    );

    await flushAsyncWork();

    expect(result.accepted).toHaveLength(2);
    expect(result.rejected).toHaveLength(0);
    expect(trigger.trigger).toHaveBeenCalledTimes(2);
  });

  test('enqueueContainerUpdates includes rejected containers when some fail eligibility', async () => {
    const trigger = {
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    };

    const result = await enqueueContainerUpdates(
      [
        createContainer({ id: 'c1', name: 'nginx', updateAvailable: true }),
        createContainer({ id: 'c2', name: 'redis', updateAvailable: false }),
      ],
      { trigger },
    );

    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].container.name).toBe('redis');
    expect(result.rejected[0].statusCode).toBe(400);
  });

  describe('getActiveUpdateOperationForContainer name-based dedup (issue #410 Part A)', () => {
    test('blocks duplicate enqueue when a modern (containerId-carrying) op exists for the same container name', async () => {
      // A modern op (has containerId) is active for container "nginx".
      // The NEW container has a different Docker ID (recreated), so by-id lookup misses.
      // The by-name lookup SHOULD block the enqueue because agent+watcher match.
      mockGetActiveOperationByContainerId.mockReturnValue(undefined); // new ID not found
      mockGetActiveOperationByContainerIdentity.mockReturnValue({
        id: 'op-existing',
        status: 'in-progress',
        containerId: 'old-container-id', // modern op: has containerId
        container: { agent: undefined, watcher: 'local' },
      });

      await expect(
        requestContainerUpdate(
          createContainer({ id: 'new-container-id', name: 'nginx', watcher: 'local' }),
          {
            trigger: { type: 'docker', trigger: vi.fn() },
          },
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
        message: 'Container update already in progress',
      });
    });

    test('allows fresh enqueue when the previously active op is terminal (succeeded)', async () => {
      // After Op1 completes successfully (terminal), Op2 for the same name should be allowed.
      mockGetActiveOperationByContainerId.mockReturnValue(undefined);
      mockGetActiveOperationByContainerIdentity.mockReturnValue(undefined); // no active op

      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        getId: () => 'docker.update',
      };
      const accepted = await requestContainerUpdate(createContainer({ name: 'nginx' }), {
        trigger,
      });
      expect(accepted.operationId).toBeDefined();
      expect(mockInsertOperation).toHaveBeenCalled();
    });

    test('cross-agent non-collision: agent-A does not get 409 when agent-B has active op for same name', async () => {
      // agent-B has an in-progress op for "drydock-agent", agent-A should NOT be blocked.
      mockGetActiveOperationByContainerId.mockReturnValue(undefined);
      mockGetActiveOperationByContainerIdentity.mockReturnValue(undefined); // scoped call returns undefined

      const trigger = {
        type: 'docker',
        agent: 'agent-A',
        trigger: vi.fn().mockResolvedValue(undefined),
        getId: () => 'docker.update',
      };
      const accepted = await requestContainerUpdate(
        createContainer({
          id: 'c-agent-a',
          name: 'drydock-agent',
          agent: 'agent-A',
          watcher: 'local',
        }),
        { trigger },
      );
      expect(accepted.operationId).toBeDefined();
      expect(mockInsertOperation).toHaveBeenCalled();
    });

    test('cross-watcher non-collision: different watcher does not block enqueue', async () => {
      // watcher-2 has an op for "web", watcher-1 should not be blocked.
      mockGetActiveOperationByContainerId.mockReturnValue(undefined);
      mockGetActiveOperationByContainerIdentity.mockReturnValue(undefined); // scoped call returns undefined

      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockResolvedValue(undefined),
        getId: () => 'docker.update',
      };
      const accepted = await requestContainerUpdate(
        createContainer({ id: 'c-w1', name: 'web', watcher: 'watcher-1' }),
        { trigger },
      );
      expect(accepted.operationId).toBeDefined();
      expect(mockInsertOperation).toHaveBeenCalled();
    });

    test('legacy op (no container snapshot) still blocks enqueue', async () => {
      // Legacy row without a container snapshot — backward-compatible block.
      mockGetActiveOperationByContainerId.mockReturnValue(undefined);
      mockGetActiveOperationByContainerIdentity.mockReturnValue({
        id: 'op-legacy',
        status: 'queued',
        // no container snapshot
      });

      await expect(
        requestContainerUpdate(
          createContainer({ id: 'c-new', name: 'nginx', agent: 'agent-A', watcher: 'local' }),
          {
            trigger: { type: 'docker', trigger: vi.fn() },
          },
        ),
      ).rejects.toMatchObject<Partial<UpdateRequestError>>({
        statusCode: 409,
      });
    });
  });

  describe('markAcceptedQueuedOperationFailed reclassification (issue #410 Part B)', () => {
    test('reclassifies a Docker 404 (container-not-found) to expired when a recent success exists for the same name', async () => {
      // The trigger throws with a Docker 404 error shape
      const docker404Error = Object.assign(new Error('No such container: nginx'), {
        statusCode: 404,
      });
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockRejectedValue(docker404Error),
        getId: () => 'docker.update',
      };

      // Operation is in queued state when we check
      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        containerName: 'nginx',
        status: 'queued',
        phase: 'queued',
      }));

      // A recent succeeded op for the same container name exists
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue({
        id: 'prev-op',
        containerName: 'nginx',
        status: 'succeeded',
      });

      const accepted = await requestContainerUpdate(createContainer({ name: 'nginx' }), {
        trigger,
      });
      await flushAsyncWork();

      // Should be marked expired, not failed
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        accepted.operationId,
        expect.objectContaining({ status: 'expired' }),
      );
      expect(mockMarkOperationTerminal).not.toHaveBeenCalledWith(
        accepted.operationId,
        expect.objectContaining({ status: 'failed' }),
      );
    });

    test('keeps failed status for Docker 404 when no recent success exists', async () => {
      const docker404Error = Object.assign(new Error('No such container: nginx'), {
        statusCode: 404,
      });
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockRejectedValue(docker404Error),
        getId: () => 'docker.update',
      };

      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        containerName: 'nginx',
        status: 'queued',
        phase: 'queued',
      }));

      // No recent success
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);

      const accepted = await requestContainerUpdate(createContainer({ name: 'nginx' }), {
        trigger,
      });
      await flushAsyncWork();

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        accepted.operationId,
        expect.objectContaining({ status: 'failed' }),
      );
    });

    test('keeps failed status for Docker 404 when only another agent has a recent same-name success', async () => {
      const docker404Error = Object.assign(new Error('No such container: web'), {
        statusCode: 404,
      });
      const trigger = {
        type: 'docker',
        agent: 'agent-A',
        trigger: vi.fn().mockRejectedValue(docker404Error),
        getId: () => 'docker.update',
      };

      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        containerName: 'web',
        status: 'queued',
        phase: 'queued',
        containerIdentityKey: 'agent-A::local::web',
      }));
      // The identity-scoped lookup naturally excludes agent-B's success — it's a
      // different identity key, not a filtered-out match.
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockImplementation(
        (identityKey: string | undefined) =>
          identityKey === 'agent-A::local::web'
            ? undefined
            : { id: 'prev-agent-b', containerName: 'web', status: 'succeeded' },
      );

      const accepted = await requestContainerUpdate(
        createContainer({ id: 'c-agent-a', name: 'web', watcher: 'local', agent: 'agent-A' }),
        { trigger },
      );
      await flushAsyncWork();

      expect(mockGetRecentTerminalSucceededOperationByContainerIdentity).toHaveBeenCalledWith(
        'agent-A::local::web',
        expect.any(Number),
      );
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        accepted.operationId,
        expect.objectContaining({ status: 'failed' }),
      );
    });

    test('reclassifies a 409 conflict error to expired when a recent success exists', async () => {
      // An agent 409 conflict (active-op on the agent side) with a prior success
      const conflict409Error = Object.assign(new Error('Container update already in progress'), {
        response: { status: 409 },
      });
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockRejectedValue(conflict409Error),
        getId: () => 'docker.update',
      };

      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        containerName: 'nginx',
        status: 'queued',
        phase: 'queued',
      }));

      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue({
        id: 'prev-op',
        containerName: 'nginx',
        status: 'succeeded',
      });

      const accepted = await requestContainerUpdate(createContainer({ name: 'nginx' }), {
        trigger,
      });
      await flushAsyncWork();

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        accepted.operationId,
        expect.objectContaining({ status: 'expired' }),
      );
    });

    test('keeps failed status for 409 conflict error when no recent success exists', async () => {
      const conflict409Error = Object.assign(new Error('Container update already in progress'), {
        response: { status: 409 },
      });
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockRejectedValue(conflict409Error),
        getId: () => 'docker.update',
      };

      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        containerName: 'nginx',
        status: 'queued',
        phase: 'queued',
      }));

      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);

      const accepted = await requestContainerUpdate(createContainer({ name: 'nginx' }), {
        trigger,
      });
      await flushAsyncWork();

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        accepted.operationId,
        expect.objectContaining({ status: 'failed' }),
      );
    });

    test('reclassifies a 409 conflict to expired when another active op exists for the same container+identity (issue #421 race)', async () => {
      // The winning update is still in-progress when the loser's 409 arrives,
      // so no succeeded row exists yet — but another active op proves the
      // conflict is benign.
      const conflict409Error = Object.assign(new Error('Container update already in progress'), {
        response: { status: 409 },
      });
      const trigger = {
        type: 'docker',
        agent: 'agent-A',
        trigger: vi.fn().mockRejectedValue(conflict409Error),
        getId: () => 'docker.update',
      };

      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        containerName: 'nginx',
        status: 'queued',
        phase: 'queued',
        containerIdentityKey: 'agent-A::local::nginx',
      }));

      // No recent success yet — the winner is still running
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
      // But another active op exists for the same container identity
      mockHasOtherActiveOperationByContainerIdentity.mockReturnValue(true);

      const accepted = await requestContainerUpdate(
        createContainer({ name: 'nginx', watcher: 'local', agent: 'agent-A' }),
        { trigger },
      );
      await flushAsyncWork();

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        accepted.operationId,
        expect.objectContaining({ status: 'expired' }),
      );
      // Confirm the operation's own id was forwarded as the exclusion id
      expect(mockHasOtherActiveOperationByContainerIdentity).toHaveBeenCalledWith(
        'agent-A::local::nginx',
        accepted.operationId,
      );
    });

    test('does not reclassify unrelated errors (e.g. pull failure) to expired', async () => {
      const pullError = new Error('pull denied');
      const trigger = {
        type: 'docker',
        trigger: vi.fn().mockRejectedValue(pullError),
        getId: () => 'docker.update',
      };

      mockGetOperationById.mockImplementation((id: string) => ({
        id,
        containerName: 'nginx',
        status: 'queued',
        phase: 'queued',
      }));

      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue({
        id: 'prev-op',
        containerName: 'nginx',
        status: 'succeeded',
      });

      const accepted = await requestContainerUpdate(createContainer({ name: 'nginx' }), {
        trigger,
      });
      await flushAsyncWork();

      // A plain pull failure is NOT a container-not-found or 409 error, so stays failed
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        accepted.operationId,
        expect.objectContaining({ status: 'failed' }),
      );
    });

    test('winner fails after loser was expired: one failed + one expired, update-failed fires exactly once', async () => {
      // Sequence:
      //   (1) Winner op is accepted and running (in-progress).
      //   (2) Loser op gets a 409 active-lock conflict while the winner is still
      //       in flight → classified as `expired` (no update-failed).
      //   (3) Winner's trigger subsequently fails → classified as `failed`
      //       (exactly ONE update-failed-worthy terminal transition).
      //
      // The test operates at the markOperationTerminal seam: we verify it is
      // called exactly twice — once with { status: 'expired' } for the loser,
      // once with { status: 'failed' } for the winner — proving the loser's
      // expiry cannot retroactively become a second failure event.
      const winnerPull = deferred();
      const loserConflict409 = Object.assign(new Error('Container update already in progress'), {
        response: { status: 409, data: { error: 'Container update already in progress' } },
      });

      const winnerTrigger = {
        type: 'docker',
        agent: 'agent-A',
        trigger: vi.fn(() => winnerPull.promise),
        getId: () => 'docker.update',
      };
      const loserTrigger = {
        type: 'docker',
        agent: 'agent-A',
        trigger: vi.fn().mockRejectedValue(loserConflict409),
        getId: () => 'docker.update',
      };

      // Winner op: queued with agent+watcher identity.
      let winnerOpId: string | undefined;
      mockInsertOperation.mockImplementationOnce(
        (operation: { id?: string; [k: string]: unknown }) => {
          const row = { id: operation.id || 'winner-op-id', ...operation };
          winnerOpId = row.id;
          return row;
        },
      );
      mockGetOperationById.mockImplementation((id: string) => {
        if (id === winnerOpId) {
          return {
            id: winnerOpId,
            containerName: 'nginx',
            status: 'queued',
            phase: 'queued',
            containerIdentityKey: 'agent-A::local::nginx',
          };
        }
        return {
          id,
          containerName: 'nginx',
          status: 'queued',
          phase: 'queued',
          // The loser's identity must be present for the has-other-active-op
          // branch (#421) to fire below.
          containerIdentityKey: 'agent-A::local::nginx',
        };
      });

      // (1) Enqueue winner — runs in background.
      const winnerAccepted = await requestContainerUpdate(
        createContainer({ name: 'nginx', watcher: 'local', agent: 'agent-A' }),
        { trigger: winnerTrigger },
      );
      // Winner is now in-flight (promise unresolved).

      // (2) Loser: active-lock 409 arrives while winner is in flight.
      // hasOtherActiveOperationByContainerIdentity returns true to classify as expired.
      mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
      mockHasOtherActiveOperationByContainerIdentity.mockReturnValue(true);
      mockGetActiveOperationByContainerId.mockReturnValue(undefined);
      mockGetActiveOperationByContainerIdentity.mockReturnValue(undefined);

      const loserAccepted = await requestContainerUpdate(
        createContainer({ name: 'nginx', watcher: 'local', agent: 'agent-A' }),
        { trigger: loserTrigger },
      );
      await flushAsyncWork();

      // Loser must be expired; winner is still running.
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        loserAccepted.operationId,
        expect.objectContaining({ status: 'expired' }),
      );
      const callsAfterLoser = mockMarkOperationTerminal.mock.calls.length;
      expect(callsAfterLoser).toBe(1);

      // (3) Winner now fails.
      winnerPull.reject(new Error('pull failed for winner'));
      await flushAsyncWork();

      // Final state: two markOperationTerminal calls total.
      expect(mockMarkOperationTerminal).toHaveBeenCalledTimes(2);
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
        winnerAccepted.operationId,
        expect.objectContaining({ status: 'failed' }),
      );
      // The loser's expired terminal status is unchanged — only one call used 'expired'.
      const expiredCalls = mockMarkOperationTerminal.mock.calls.filter(
        ([, patch]) => (patch as { status?: string }).status === 'expired',
      );
      const failedCalls = mockMarkOperationTerminal.mock.calls.filter(
        ([, patch]) => (patch as { status?: string }).status === 'failed',
      );
      expect(expiredCalls).toHaveLength(1);
      expect(failedCalls).toHaveLength(1);
    });
  });
  // Spec 7.3 slice 2a: a group policy's updateMode is a ceiling composed with the global mode.
  describe('group policy ceiling', () => {
    type Actions = { updateMode?: 'manual' | 'notify'; exclude?: string[] };
    const policy = (actions: Actions) => ({
      id: 'policy-1',
      group: 'payments',
      revision: 1,
      updatePolicy: {},
      actions,
    });
    const dockerTrigger = () => ({
      type: 'docker',
      trigger: vi.fn().mockResolvedValue(undefined),
      getId: () => 'docker.update',
    });
    const member = (actions: Actions, extra: Record<string, unknown> = {}) =>
      createContainer({ groupPolicy: policy(actions), ...extra });

    test('global auto with a manual group rejects automatic admission and names the group', async () => {
      const trigger = dockerTrigger();
      await expect(
        enqueueContainerUpdate(member({ updateMode: 'manual' }), { trigger, source: 'automatic' }),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: "Group policy 'payments' allows manual updates only",
      });
      expect(mockInsertOperation).not.toHaveBeenCalled();
      expect(trigger.trigger).not.toHaveBeenCalled();
    });

    test('a manual group still admits a manual request, so Update stays enabled', async () => {
      const accepted = await requestContainerUpdate(member({ updateMode: 'manual' }), {
        trigger: dockerTrigger(),
      });
      expect(accepted.operationId).toEqual(expect.any(String));
    });

    test('a member include or auto label cannot lift the group ceiling', async () => {
      const container = member(
        { updateMode: 'manual' },
        { actionTriggerInclude: 'docker.update', actionTriggerAuto: 'docker.update' },
      );
      await expect(
        enqueueContainerUpdate(container, { trigger: dockerTrigger(), source: 'automatic' }),
      ).rejects.toMatchObject({ statusCode: 409 });
    });

    test.each([
      ['auto', 'automatic'],
      ['auto', 'manual'],
      ['manual', 'automatic'],
      ['manual', 'manual'],
    ] as const)(
      'a notify group rejects every source (global %s, %s request) with the notifications message',
      async (globalMode, source) => {
        mockGetUpdateMode.mockReturnValue(globalMode);
        await expect(
          enqueueContainerUpdate(member({ updateMode: 'notify' }), {
            trigger: dockerTrigger(),
            source,
          }),
        ).rejects.toMatchObject({
          statusCode: 409,
          message: "Group policy 'payments' allows notifications only",
        });
        expect(mockInsertOperation).not.toHaveBeenCalled();
      },
    );

    test('a group cannot relax global: global notify stays notify and is attributed to global', async () => {
      mockGetUpdateMode.mockReturnValue('notify');
      await expect(
        requestContainerUpdate(member({ updateMode: 'manual' }), { trigger: dockerTrigger() }),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: 'Update mode is notify; Drydock will not apply updates',
      });
    });

    test('global manual with a manual group keeps the global automatic rejection message', async () => {
      mockGetUpdateMode.mockReturnValue('manual');
      await expect(
        enqueueContainerUpdate(member({ updateMode: 'manual' }), {
          trigger: dockerTrigger(),
          source: 'automatic',
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: 'Update mode is manual; automatic updates are disabled',
      });
    });

    test('an exclude-only group leaves admission under the global mode', async () => {
      const accepted = await enqueueContainerUpdate(member({ exclude: ['docker.other'] }), {
        trigger: dockerTrigger(),
        source: 'automatic',
      });
      expect(accepted.operationId).toEqual(expect.any(String));
    });

    test('a provided trigger excluded by the group is rejected and names the group', async () => {
      const other = {
        type: 'docker',
        trigger: vi.fn(),
        getId: () => 'docker.other',
        configuration: { auto: 'all' },
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': dockerTrigger() } });
      await expect(
        requestContainerUpdate(member({ exclude: ['docker.other:minor', 'other'] }), {
          trigger: other,
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: "Trigger excluded by group policy 'payments' (docker.other:minor,other).",
      });
      expect(other.trigger).not.toHaveBeenCalled();
    });

    test('a label exclusion keeps the attribution when the group excludes the same trigger', async () => {
      const other = {
        type: 'docker',
        trigger: vi.fn(),
        getId: () => 'docker.other',
        configuration: { auto: 'all' },
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': dockerTrigger() } });
      await expect(
        requestContainerUpdate(
          member({ exclude: ['docker.other'] }, { actionTriggerExclude: 'docker.other' }),
          { trigger: other },
        ),
      ).rejects.toMatchObject({
        message: "Trigger excluded by container label dd.action.exclude='docker.other'.",
      });
    });

    test('a group exclusion is a hard eligibility blocker for the resolved trigger too', async () => {
      const resolved = { ...dockerTrigger(), configuration: { auto: 'all', threshold: 'all' } };
      mockGetState.mockReturnValue({ trigger: { 'docker.update': resolved } });
      await expect(
        requestContainerUpdate(
          createContainer({
            image: { name: 'nginx', tag: { value: '1.0.0' } },
            result: { tag: '1.1.0' },
            groupPolicy: policy({ exclude: ['docker.update'] }),
          }),
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: "Trigger excluded by group policy 'payments' (docker.update).",
      });
    });

    test('isUpdateModeAdmissionRejection recognises a group mode rejection like a global one', () => {
      for (const message of [
        "Group policy 'payments' allows manual updates only",
        "Group policy 'payments' allows notifications only",
      ]) {
        expect(isUpdateModeAdmissionRejection({ statusCode: 409, message })).toBe(true);
        expect(isUpdateModeAdmissionRejection({ statusCode: 500, message })).toBe(false);
      }
      expect(
        isUpdateModeAdmissionRejection({
          statusCode: 409,
          message: "Trigger excluded by group policy 'payments' (docker.update).",
        }),
      ).toBe(false);
    });

    test('a container with no group policy is untouched', async () => {
      const accepted = await enqueueContainerUpdate(createContainer(), {
        trigger: dockerTrigger(),
        source: 'automatic',
      });
      expect(accepted.operationId).toEqual(expect.any(String));
    });

    // A scan builds the container, then a policy is saved, then the trigger enqueues it.
    describe('a policy saved after the container was built', () => {
      const labels = { 'com.docker.compose.project': 'payments' };
      let db: ReturnType<typeof createMigratedMemoryDatabase>;

      beforeEach(() => {
        db = createMigratedMemoryDatabase();
        groupPolicyStore.createCollections(db);
      });

      afterEach(() => {
        groupPolicyStore.clearCollectionForTesting();
        db.close();
      });

      test('rejects automatic admission under the current group ceiling', async () => {
        const stale = createContainer({ labels });
        groupPolicyStore.insertGroupPolicy('payments', { actions: { updateMode: 'manual' } }, 'u');

        await expect(
          enqueueContainerUpdate(stale, { trigger: dockerTrigger(), source: 'automatic' }),
        ).rejects.toMatchObject({
          statusCode: 409,
          message: "Group policy 'payments' allows manual updates only",
        });
        expect(mockInsertOperation).not.toHaveBeenCalled();
      });

      test('rejects an automatic trigger the current group excludes', async () => {
        const stale = createContainer({ labels });
        groupPolicyStore.insertGroupPolicy(
          'payments',
          { actions: { exclude: ['docker.update'] } },
          'u',
        );

        await expect(
          enqueueContainerUpdate(stale, { trigger: dockerTrigger(), source: 'automatic' }),
        ).rejects.toMatchObject({ statusCode: 409 });
      });

      // DD-06: a member projection write can fail after the group policy committed, so the
      // stored snapshot lags. A manual request reads the live policy like every other source.
      test('a manual request is refused under the live group ceiling and creates no operation', async () => {
        const stale = createContainer({ labels });
        groupPolicyStore.insertGroupPolicy('payments', { actions: { updateMode: 'notify' } }, 'u');
        const trigger = dockerTrigger();

        await expect(
          enqueueContainerUpdate(stale, { trigger, source: 'manual' }),
        ).rejects.toMatchObject({
          statusCode: 409,
          message: "Group policy 'payments' allows notifications only",
        });
        expect(mockInsertOperation).not.toHaveBeenCalled();
        expect(trigger.trigger).not.toHaveBeenCalled();
      });

      test('a manual request is refused for a trigger the live group excludes', async () => {
        const stale = createContainer({ labels });
        groupPolicyStore.insertGroupPolicy(
          'payments',
          { actions: { exclude: ['docker.update'] } },
          'u',
        );

        await expect(
          enqueueContainerUpdate(stale, { trigger: dockerTrigger(), source: 'manual' }),
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(mockInsertOperation).not.toHaveBeenCalled();
      });

      test('a manual request under a live manual ceiling is still admitted', async () => {
        const stale = createContainer({ labels });
        groupPolicyStore.insertGroupPolicy('payments', { actions: { updateMode: 'manual' } }, 'u');

        const accepted = await enqueueContainerUpdate(stale, {
          trigger: dockerTrigger(),
          source: 'manual',
        });

        expect(accepted.operationId).toEqual(expect.any(String));
      });

      test('a manual request for a member with no group policy is unchanged', async () => {
        const accepted = await enqueueContainerUpdate(createContainer({ labels }), {
          trigger: dockerTrigger(),
          source: 'manual',
        });

        expect(accepted.operationId).toEqual(expect.any(String));
      });
    });
  });
});
