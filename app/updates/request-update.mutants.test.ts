import { beforeEach, describe, expect, test, vi } from 'vitest';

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
} = vi.hoisted(() => {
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

import {
  buildAcceptedUpdateRuntimeContext,
  dispatchAcceptedGroups,
  enqueueContainerUpdate,
  enqueueContainerUpdates,
  isUpdateModeAdmissionRejection,
  requestContainerUpdates,
  runAcceptedContainerUpdates,
  UpdateRequestError,
} from './request-update.js';

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    name: 'nginx',
    watcher: 'local',
    image: { name: 'nginx' },
    updateAvailable: true,
    ...overrides,
  } as never;
}

function labelled(id: string, dependsOn: string[], overrides: Record<string, unknown> = {}) {
  return createContainer({ id, name: id, dependsOn, dependsOnSource: 'label', ...overrides });
}

function restartOnly(id: string, dependsOn: string[], overrides: Record<string, unknown> = {}) {
  return labelled(id, dependsOn, {
    updateAvailable: false,
    dependsOnAction: 'restart',
    ...overrides,
  });
}

const createTrigger = (run = vi.fn().mockResolvedValue(undefined)) => ({
  type: 'docker',
  trigger: run,
  getId: () => 'docker.update',
});

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  vi.clearAllMocks();
  mockGetState.mockReturnValue({ trigger: {}, watcher: {} });
  mockGetOperationById.mockReturnValue(undefined);
  mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue(undefined);
  mockInsertOperation.mockImplementation((operation) => operation);
});

describe('admission rejections', () => {
  test.each([
    [409, 'Update mode is notify; Drydock will not apply updates', true],
    [409, "Group policy 'db' allows notifications only", true],
    [409, "Refused: Group policy 'db' allows notifications only", false],
    [409, "Group policy 'db' allows manual updates only, and more", false],
    [400, 'Update mode is notify; Drydock will not apply updates', false],
  ])('status %i "%s" is an update mode rejection: %s', (statusCode, message, expected) => {
    expect(isUpdateModeAdmissionRejection({ statusCode, message })).toBe(expected);
  });

  test('errors are named UpdateRequestError', () => {
    expect(new UpdateRequestError(409, 'no').name).toBe('UpdateRequestError');
  });

  test.each([
    ['a function', Object.assign(() => {}, { type: 'docker', getId: () => 'docker.update' })],
    ['missing getId', { type: 'docker', trigger: vi.fn() }],
    ['carrying a non-string type', { type: 5, getId: () => 'docker.update' }],
  ])('refuses a provided trigger that is %s', async (_label, trigger) => {
    await expect(
      enqueueContainerUpdate(createContainer(), { trigger: trigger as never }),
    ).rejects.toMatchObject({ statusCode: 500, message: 'Invalid update trigger' });
  });

  test('a locally built restart-only dependent is admitted, since a restart never pulls', async () => {
    const result = await enqueueContainerUpdates(
      [
        createContainer({ id: 'db', name: 'db' }),
        restartOnly('web', ['db'], { image: { name: 'web', isLocalImage: true } }),
      ],
      { trigger: createTrigger(), source: 'manual' },
    );

    expect(result.rejected).toEqual([]);
    expect(result.accepted.map((entry) => entry.container.id)).toEqual(['db', 'web']);
  });

  test('a restart-only dependent is kept only when its own upstream updates', async () => {
    const result = await enqueueContainerUpdates(
      [
        createContainer({ id: 'db', name: 'db' }),
        restartOnly('web', ['db']),
        createContainer({ id: 'redis', name: 'redis', updateAvailable: false }),
        restartOnly('worker', ['redis']),
      ],
      { trigger: createTrigger(), source: 'manual' },
    );

    expect(result.accepted.map((entry) => entry.container.id)).toEqual(['db', 'web']);
    expect(result.rejected.at(-1)).toMatchObject({
      container: { id: 'worker' },
      message: 'No upstream dependency update to restart this container for',
      statusCode: 409,
    });
  });

  test('a single accepted container gets no batch metadata', async () => {
    await enqueueContainerUpdates([createContainer()], {
      trigger: createTrigger(),
      source: 'manual',
    });

    const operation = mockInsertOperation.mock.calls[0][0];
    expect(operation).not.toHaveProperty('batchId');
    expect(operation).not.toHaveProperty('queuePosition');
  });

  test('a bulk request applies a snoozed update the user asked for', async () => {
    const snoozed = createContainer({
      image: { name: 'nginx', tag: { value: '1.0.0' }, digest: { watch: false } },
      result: { tag: '1.0.1' },
      updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.0.1', semverDiff: 'patch' },
      updatePolicy: { snoozeUntil: '2999-01-01T00:00:00.000Z' },
      updateAvailable: false,
    });
    const trigger = createTrigger();
    mockGetState.mockReturnValue({ trigger: { 'docker.update': trigger }, watcher: {} });

    const result = await requestContainerUpdates([snoozed], { trigger });

    expect(result.rejected).toEqual([]);
    expect(result.accepted).toHaveLength(1);
  });

  test('runtime context omits entries without a string container id', () => {
    const entry = (id: unknown, operationId: string) =>
      ({ container: { id }, operationId }) as never;

    expect(
      buildAcceptedUpdateRuntimeContext([entry('a', 'op-a'), entry(undefined, 'op-b')]),
    ).toStrictEqual({ operationIds: { a: 'op-a' } });
  });
});

describe('security fast lane audit entry', () => {
  test('is recorded for a container without update details, leaving the id to the store', async () => {
    const trigger = createTrigger();
    mockGetState.mockReturnValue({
      trigger: { 'docker.update': trigger },
      watcher: { 'docker.local': { isMaintenanceWindowOpen: () => false } },
    });

    await enqueueContainerUpdate(
      createContainer({
        image: { name: 'nginx', tag: { value: '1.0.0' }, digest: { watch: false } },
        result: { tag: '1.0.1' },
        updateKind: undefined,
        securityFastLane: { fixedIds: ['CVE-1'], fixedCount: 1, fixedCritical: 1, fixedHigh: 0 },
      }),
      { trigger },
    );

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ id: '', containerImage: 'nginx', toVersion: undefined }),
    );
  });
});

describe('dispatch failures and dependency context', () => {
  const entry = (container: never, run = vi.fn().mockResolvedValue(undefined)) => {
    const { id } = container as { id: string };
    return { container, operationId: `op-${id}`, trigger: createTrigger(run) };
  };
  const queued = () =>
    mockGetOperationById.mockImplementation((id: string) => ({ id, status: 'queued' }));

  test('rethrows the trigger error when the operation row is already gone', async () => {
    const failure = new Error('pull failed');

    await expect(
      runAcceptedContainerUpdates([entry(createContainer(), vi.fn().mockRejectedValue(failure))]),
    ).rejects.toBe(failure);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('a duplicate-style failure with no container name is still a failure', async () => {
    mockGetOperationById.mockReturnValue({ status: 'queued', containerName: '' });
    mockGetRecentTerminalSucceededOperationByContainerIdentity.mockReturnValue({} as never);
    const failure = Object.assign(new Error('no such container'), { statusCode: 404 });

    await runAcceptedContainerUpdates([
      entry(createContainer(), vi.fn().mockRejectedValue(failure)),
    ]).catch(() => {});

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-c1', {
      status: 'failed',
      phase: 'failed',
      lastError: 'no such container',
    });
  });

  test('a grouped dispatch orders by the whole dependency context and logs the failure', async () => {
    queued();
    const db = createContainer({ id: 'db', name: 'db' });
    const cache = labelled('cache', ['db']);
    const api = labelled('api', ['cache']);
    const apiRun = vi.fn().mockResolvedValue(undefined);

    dispatchAcceptedGroups([
      {
        accepted: [entry(api, apiRun), entry(db, vi.fn().mockRejectedValue(new Error('boom')))],
        dependencyContext: [api, cache, db],
      },
    ]);
    await settle();

    expect(apiRun).not.toHaveBeenCalled();
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
      'op-api',
      expect.objectContaining({ status: 'skipped-dependency' }),
    );
    expect(mockLogWarn).toHaveBeenCalledWith(expect.stringMatching(/op-api, op-db.*boom/));
  });

  test('a bulk request orders dependents through a container that has nothing to apply', async () => {
    queued();
    const db = createContainer({ id: 'db', name: 'db' });
    const cache = labelled('cache', ['db'], { updateAvailable: false });
    const api = labelled('api', ['cache']);
    const run = vi.fn(async (container: { id: string }) => {
      if (container.id === 'db') {
        throw new Error('boom');
      }
    });

    await requestContainerUpdates([api, cache, db], { trigger: createTrigger(run) });
    await settle();

    expect(run.mock.calls.map(([container]) => container.id)).toEqual(['db']);
  });
});
