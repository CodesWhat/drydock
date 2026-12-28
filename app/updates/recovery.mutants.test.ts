import { beforeEach, describe, expect, test, vi } from 'vitest';

// Unlike recovery.test.ts, this spec keeps the real trigger selection from
// api/docker-trigger so the choice of update trigger is observable.
const mocks = vi.hoisted(() => ({
  listActiveOperations: vi.fn(),
  getOperationById: vi.fn(),
  markOperationTerminal: vi.fn(),
  getContainer: vi.fn(),
  getState: vi.fn(),
  dispatchAcceptedGroups: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../store/update-operation.js', () => ({
  listActiveOperations: mocks.listActiveOperations,
  getOperationById: mocks.getOperationById,
  markOperationTerminal: mocks.markOperationTerminal,
  getOperationsByContainerId: vi.fn(() => []),
}));

vi.mock('../store/container.js', () => ({
  getContainer: mocks.getContainer,
  getContainers: vi.fn(() => []),
}));

vi.mock('../registry/index.js', () => ({
  getState: mocks.getState,
}));

vi.mock('./request-update.js', () => ({
  dispatchAcceptedGroups: mocks.dispatchAcceptedGroups,
}));

vi.mock('../log/index.js', () => {
  const logger = {
    info: vi.fn(),
    warn: mocks.warn,
    debug: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return { default: logger };
});

import {
  findRecoveryUpdateTrigger,
  recoverInProgressOperationsOnStartup,
  recoverQueuedOperationsOnStartup,
} from './recovery.js';

const composeLabels = {
  'com.docker.compose.project': 'demo',
  'com.docker.compose.service': 'web',
};

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c-1',
    name: 'web',
    watcher: 'local',
    labels: composeLabels,
    updateKind: { kind: 'tag' },
    ...overrides,
  } as any;
}

function createRecoveryTrigger(overrides: Record<string, unknown> = {}) {
  return {
    type: 'docker',
    getWatcher: vi.fn((): any => ({ dockerApi: {} })),
    reconcileInProgressContainerUpdateOperation: vi.fn(
      (..._args: unknown[]): Promise<unknown> => Promise.resolve(),
    ),
    ...overrides,
  };
}

function setTriggers(triggers: Record<string, unknown>) {
  mocks.getState.mockReturnValue({ trigger: triggers });
}

function inProgressOperation(overrides: Record<string, unknown> = {}) {
  return {
    id: 'op-1',
    status: 'in-progress',
    phase: 'renamed',
    containerName: 'web',
    container: createContainer(),
    ...overrides,
  };
}

function terminalPatch(status: 'expired' | 'failed', reason: string) {
  return { status, phase: status, lastError: `Recovery abandoned: ${reason}` };
}

beforeEach(() => {
  vi.resetAllMocks();
  setTriggers({});
});

describe('findRecoveryUpdateTrigger', () => {
  test('finds a trigger by its registry key even when it exposes no getId', () => {
    const trigger = { type: 'docker' };
    setTriggers({ 'docker.update': trigger });

    expect(findRecoveryUpdateTrigger(createContainer(), 'docker.update')).toBe(trigger);
  });

  test('finds a trigger by its own id, ignoring entries without getId', () => {
    const match = { type: 'docker', getId: () => 'docker.update' };
    setTriggers({ first: { type: 'docker' }, second: match });

    expect(findRecoveryUpdateTrigger(createContainer(), 'docker.update')).toBe(match);
    expect(findRecoveryUpdateTrigger(createContainer(), 'docker.gone')).toBeUndefined();
  });

  test.each(['', '   '])('treats the blank persisted id "%s" as no id at all', (persistedId) => {
    const trigger = { type: 'docker' };
    setTriggers({ 'docker.update': trigger });

    expect(findRecoveryUpdateTrigger(createContainer(), persistedId)).toBe(trigger);
  });

  test.each(['docker', 'dockercompose'])(
    'picks a %s trigger, never Portainer, for an operation with no persisted id',
    (type) => {
      const trigger = { type };
      setTriggers({ 'portainer.update': { type: 'portainer' }, other: trigger });

      expect(findRecoveryUpdateTrigger(createContainer())).toBe(trigger);
    },
  );

  test('does not fall back to Portainer when it is the only trigger', () => {
    setTriggers({ 'portainer.update': { type: 'portainer' } });

    expect(findRecoveryUpdateTrigger(createContainer())).toBeUndefined();
  });
});

describe('recoverInProgressOperationsOnStartup', () => {
  async function recover(operation: Record<string, unknown>) {
    mocks.listActiveOperations.mockReturnValue([operation]);
    return recoverInProgressOperationsOnStartup();
  }

  test('leaves queued and self-update operations alone', async () => {
    const trigger = createRecoveryTrigger();
    setTriggers({ 'docker.update': trigger });
    mocks.listActiveOperations.mockReturnValue([
      inProgressOperation({ id: 'op-queued', status: 'queued', phase: 'queued' }),
      inProgressOperation({ id: 'op-self', kind: 'self-update' }),
    ]);

    await expect(recoverInProgressOperationsOnStartup()).resolves.toEqual({
      reconciled: 0,
      abandoned: 0,
    });
    expect(trigger.reconcileInProgressContainerUpdateOperation).not.toHaveBeenCalled();
    expect(mocks.markOperationTerminal).not.toHaveBeenCalled();
  });

  test.each([
    [{ containerId: 'c-gone' }, 'c-gone'],
    [{}, 'web'],
  ])('names the missing container from %o as %s', async (ids, label) => {
    await recover(inProgressOperation({ container: undefined, ...ids }));

    expect(mocks.markOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      terminalPatch('expired', `container ${label} not found in store or persisted operation`),
    );
  });

  test.each([
    ['there is no trigger', undefined],
    ['the trigger cannot provide a watcher', { getWatcher: undefined }],
    ['the trigger cannot reconcile', { reconcileInProgressContainerUpdateOperation: undefined }],
  ])('expires the operation when %s', async (_case, overrides) => {
    setTriggers(overrides ? { 'docker.update': createRecoveryTrigger(overrides) } : {});

    await expect(recover(inProgressOperation())).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(mocks.markOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      terminalPatch('expired', 'no compatible recovery trigger for web'),
    );
  });

  test('expires an operation whose persisted trigger id has no provider segment', async () => {
    await recover(inProgressOperation({ triggerName: 'update' }));

    expect(mocks.markOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      terminalPatch('expired', 'no compatible recovery trigger for web'),
    );
  });

  test.each(['portainer.update', 'edge-1.Portainer.update'])(
    'reports agent-owned Portainer work from the persisted id %s after the trigger is gone',
    async (triggerName) => {
      await recover(
        inProgressOperation({ triggerName, container: createContainer({ agent: 'edge-1' }) }),
      );

      expect(mocks.markOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        terminalPatch(
          'expired',
          'Portainer update operation op-1 is agent-owned and cannot be recovered',
        ),
      );
    },
  );

  test('reports the missing Portainer recovery descriptor', async () => {
    setTriggers({ 'portainer.update': createRecoveryTrigger({ type: 'portainer' }) });

    await recover(inProgressOperation({ triggerName: 'portainer.update' }));

    expect(mocks.markOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      terminalPatch('expired', 'Portainer recovery descriptor is missing for operation op-1'),
    );
  });

  test.each([undefined, {}])('fails the operation when the watcher is %o', async (watcher) => {
    setTriggers({
      'docker.update': createRecoveryTrigger({ getWatcher: vi.fn(() => watcher) }),
    });

    await recover(inProgressOperation());

    expect(mocks.markOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      terminalPatch('failed', 'watcher for web has no Docker API'),
    );
  });

  test('fails an operation that reconciliation leaves queued', async () => {
    setTriggers({ 'docker.update': createRecoveryTrigger() });
    mocks.getOperationById.mockReturnValue({ status: 'queued' });

    await expect(recover(inProgressOperation())).resolves.toEqual({
      reconciled: 0,
      abandoned: 1,
    });
    expect(mocks.markOperationTerminal).toHaveBeenCalledWith(
      'op-1',
      terminalPatch('failed', 'Docker reconciliation left operation op-1 active'),
    );
  });

  test('counts an operation whose row is gone after reconciliation as reconciled', async () => {
    setTriggers({ 'docker.update': createRecoveryTrigger() });

    await expect(recover(inProgressOperation())).resolves.toEqual({
      reconciled: 1,
      abandoned: 0,
    });
    expect(mocks.markOperationTerminal).not.toHaveBeenCalled();
  });

  test.each([null, undefined])(
    'fails the operation when reconciliation rejects with %s',
    async (reason) => {
      setTriggers({
        'docker.update': createRecoveryTrigger({
          reconcileInProgressContainerUpdateOperation: vi.fn(() => Promise.reject(reason)),
        }),
      });

      await expect(recover(inProgressOperation())).resolves.toEqual({
        reconciled: 0,
        abandoned: 1,
      });
      expect(mocks.markOperationTerminal).toHaveBeenCalledWith(
        'op-1',
        expect.objectContaining({ status: 'failed', phase: 'failed' }),
      );
    },
  );
});

describe('recoverQueuedOperationsOnStartup', () => {
  const queued = { id: 'op-1', status: 'queued', containerId: 'c-1', containerName: 'web' };

  test('does not warn when every queued operation is resumed', () => {
    setTriggers({ 'docker.update': { type: 'docker' } });
    mocks.getContainer.mockReturnValue(createContainer());
    mocks.listActiveOperations.mockReturnValue([queued]);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 1, abandoned: 0 });
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  test('warns once when queued operations are abandoned', () => {
    mocks.listActiveOperations.mockReturnValue([queued]);

    expect(recoverQueuedOperationsOnStartup()).toEqual({ resumed: 0, abandoned: 1 });
    expect(mocks.warn).toHaveBeenCalledOnce();
  });
});
