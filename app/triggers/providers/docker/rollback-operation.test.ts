import { beforeEach, describe, expect, test, vi } from 'vitest';

const {
  mockInsertOperation,
  mockMarkOperationTerminal,
  mockUpdateOperation,
  mockGetInProgress,
  mockGetOperation,
  mockWarn,
} = vi.hoisted(() => ({
  mockUpdateOperation: vi.fn(),
  mockGetInProgress: vi.fn(),
  mockGetOperation: vi.fn(),
  mockInsertOperation: vi.fn(),
  mockMarkOperationTerminal: vi.fn(),
  mockWarn: vi.fn(),
}));

vi.mock('../../../store/update-operation.js', () => ({
  insertOperation: mockInsertOperation,
  markOperationTerminal: mockMarkOperationTerminal,
  updateOperation: mockUpdateOperation,
  getInProgressOperationByContainerId: mockGetInProgress,
  getOperationById: mockGetOperation,
}));
vi.mock('../../../log/index.js', () => ({
  default: { child: () => ({ warn: mockWarn }) },
}));

import {
  finishRollbackOperation,
  recordDependentFailures,
  startRollbackOperation,
} from './rollback-operation.js';

const container = { id: 'c1', name: 'web', watcher: 'local', agent: 'edge' };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetInProgress.mockReset();
  mockGetOperation.mockReset();
});

describe('startRollbackOperation', () => {
  test('inserts an in-progress rollback operation for the container', () => {
    mockInsertOperation.mockReturnValue({ id: 'op-1' });

    expect(startRollbackOperation(container, { reason: 'manual-rollback', toVersion: '1' })).toBe(
      'op-1',
    );
    expect(mockInsertOperation).toHaveBeenCalledWith({
      kind: 'rollback',
      status: 'in-progress',
      phase: 'rollback-started',
      containerName: 'web',
      containerId: 'c1',
      watcher: 'local',
      agent: 'edge',
      fromVersion: undefined,
      toVersion: '1',
      triggerName: undefined,
      rollbackReason: 'manual-rollback',
    });
  });

  test.each([
    [new Error('db closed'), 'db closed'],
    ['odd failure', 'odd failure'],
  ])('logs and returns undefined when the store throws (%s)', (thrown, text) => {
    mockInsertOperation.mockImplementation(() => {
      throw thrown;
    });

    expect(startRollbackOperation(container, { reason: 'r' })).toBeUndefined();
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining(text));
  });
});

describe('finishRollbackOperation', () => {
  test('does nothing without an operation id', () => {
    finishRollbackOperation(undefined, {});
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
  });

  test('closes a restored container as rolled-back, never succeeded', () => {
    finishRollbackOperation('op-1', {});
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'rolled-back',
      phase: 'rolled-back',
    });
  });

  test('closes a failed rollback as failed with the error', () => {
    finishRollbackOperation('op-1', { error: 'boom' });
    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'failed',
      phase: 'rollback-failed',
      lastError: 'boom',
    });
  });

  test.each([
    [new Error('db closed'), 'db closed'],
    ['odd failure', 'odd failure'],
  ])('logs a store failure instead of throwing (%s)', (thrown, text) => {
    mockMarkOperationTerminal.mockImplementation(() => {
      throw thrown;
    });

    expect(() => finishRollbackOperation('op-1', {})).not.toThrow();
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining(text));
  });
});

describe('recordDependentFailures', () => {
  test('notes what did not follow, without changing the outcome', () => {
    recordDependentFailures('op-1', ['db: boom', 'cache: bust']);

    expect(mockUpdateOperation).toHaveBeenCalledWith('op-1', {
      lastError: 'dependents_recreate_failed: db: boom; cache: bust',
    });
  });

  test.each([
    ['no operation', undefined, ['db: boom']],
    ['nothing returned', 'op-1', undefined],
    ['nothing failed', 'op-1', []],
  ])('writes nothing with %s', (_name, operationId, failures) => {
    recordDependentFailures(operationId, failures);

    expect(mockUpdateOperation).not.toHaveBeenCalled();
  });

  test.each([undefined, 'op-open'])('keeps the earlier diagnostic for operation %s', (id) => {
    const operation = { id: 'op-open', lastError: 'owner restore failed' };
    mockGetInProgress.mockReturnValueOnce(operation);
    mockGetOperation.mockReturnValueOnce(operation);

    recordDependentFailures(id, ['db: boom'], 'c1');

    expect(mockUpdateOperation).toHaveBeenCalledWith('op-open', {
      lastError: 'owner restore failed; dependents_recreate_failed: db: boom',
    });
  });

  test('finds the open operation of the container when it has no id', () => {
    mockGetInProgress.mockReturnValue({ id: 'op-open' });

    recordDependentFailures(undefined, ['db: boom'], 'c1');

    expect(mockGetInProgress).toHaveBeenCalledWith('c1');
    expect(mockUpdateOperation).toHaveBeenCalledWith('op-open', expect.anything());
  });

  test('writes nothing when that container has no open operation', () => {
    mockGetInProgress.mockReturnValue(undefined);

    recordDependentFailures(undefined, ['db: boom'], 'c1');

    expect(mockUpdateOperation).not.toHaveBeenCalled();
  });

  test('a row already closed is not a failure', () => {
    mockUpdateOperation.mockImplementationOnce(() => {
      throw new Error('terminal');
    });

    expect(() => recordDependentFailures('op-1', ['db: boom'])).not.toThrow();
  });
});
