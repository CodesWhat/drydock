import { beforeEach, describe, expect, test, vi } from 'vitest';
import * as updateOperationStore from '../../store/update-operation.js';
import { getOperation } from './operation.js';

vi.mock('../../store/update-operation.js', () => ({
  getOperationById: vi.fn(),
}));

describe('agent API operation', () => {
  let res;

  beforeEach(() => {
    vi.clearAllMocks();
    res = { json: vi.fn(), status: vi.fn().mockReturnThis() };
  });

  test('returns the operation in the update-operation-changed event shape', () => {
    vi.mocked(updateOperationStore.getOperationById).mockReturnValue({
      id: 'op-1',
      containerName: 'db',
      triggerName: 'docker.update',
      containerId: 'c1',
      newContainerId: 'c2',
      status: 'failed',
      phase: 'failed',
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      lastError: 'boom',
      container: { id: 'c1' },
    } as never);

    getOperation({ params: { id: 'op-1' } } as never, res);

    expect(updateOperationStore.getOperationById).toHaveBeenCalledWith('op-1');
    expect(res.json).toHaveBeenCalledWith({
      operationId: 'op-1',
      containerName: 'db',
      triggerName: 'docker.update',
      containerId: 'c1',
      newContainerId: 'c2',
      status: 'failed',
      phase: 'failed',
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      lastError: 'boom',
    });
  });

  test('omits fields the operation does not have', () => {
    vi.mocked(updateOperationStore.getOperationById).mockReturnValue({
      id: 'op-1',
      containerName: 'db',
      status: 'in-progress',
    } as never);

    getOperation({ params: { id: ['op-1'] } } as never, res);

    expect(res.json).toHaveBeenCalledWith({
      operationId: 'op-1',
      containerName: 'db',
      status: 'in-progress',
    });
  });

  test('answers 404 for an unknown operation', () => {
    vi.mocked(updateOperationStore.getOperationById).mockReturnValue(undefined);

    getOperation({ params: { id: 'missing' } } as never, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Operation not found' }),
    );
  });
});
