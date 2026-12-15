import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockGetOperationById, mockMarkOperationTerminal } = vi.hoisted(() => ({
  mockGetOperationById: vi.fn(),
  mockMarkOperationTerminal: vi.fn(),
}));

vi.mock('../store/update-operation.js', () => ({
  getOperationById: mockGetOperationById,
  markOperationTerminal: mockMarkOperationTerminal,
}));

import {
  AGENT_DISCONNECTED_REASON,
  failInFlightRemoteOperations,
  listInFlightRemoteOperationIds,
  trackInFlightRemoteOperation,
} from './inflight-operations.js';

describe('in-flight remote operations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('tracks ids per agent and forgets them when released', () => {
    const releaseA = trackInFlightRemoteOperation('edge-1', 'op-a');
    const releaseB = trackInFlightRemoteOperation('edge-1', 'op-b');
    const releaseC = trackInFlightRemoteOperation('edge-2', 'op-c');

    expect(listInFlightRemoteOperationIds('edge-1')).toEqual(['op-a', 'op-b']);
    expect(listInFlightRemoteOperationIds('edge-2')).toEqual(['op-c']);
    expect(listInFlightRemoteOperationIds('edge-3')).toEqual([]);

    releaseA();
    expect(listInFlightRemoteOperationIds('edge-1')).toEqual(['op-b']);
    releaseB();
    releaseC();
    expect(listInFlightRemoteOperationIds('edge-1')).toEqual([]);
    expect(listInFlightRemoteOperationIds('edge-2')).toEqual([]);
  });

  test('releasing twice is harmless', () => {
    const release = trackInFlightRemoteOperation('edge-1', 'op-a');
    release();
    release();
    expect(listInFlightRemoteOperationIds('edge-1')).toEqual([]);
  });

  test('failInFlightRemoteOperations fails active rows with the agent-disconnected reason', () => {
    const release = trackInFlightRemoteOperation('edge-1', 'op-a');
    mockGetOperationById.mockReturnValue({ id: 'op-a', status: 'in-progress' });

    expect(failInFlightRemoteOperations('edge-1')).toBe(1);

    expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-a', {
      status: 'failed',
      phase: 'failed',
      lastError: expect.stringContaining(AGENT_DISCONNECTED_REASON),
    });
    expect(AGENT_DISCONNECTED_REASON).toBe('agent-disconnected');
    expect(mockMarkOperationTerminal.mock.calls[0][1].lastError).toBe(
      'agent-disconnected: agent edge-1 disconnected before the update reported an outcome',
    );
    release();
  });

  test('failInFlightRemoteOperations also fails a queued row', () => {
    const release = trackInFlightRemoteOperation('edge-1', 'op-a');
    mockGetOperationById.mockReturnValue({ id: 'op-a', status: 'queued' });

    expect(failInFlightRemoteOperations('edge-1')).toBe(1);
    release();
  });

  test('failInFlightRemoteOperations skips rows that are terminal or missing', () => {
    const releaseA = trackInFlightRemoteOperation('edge-1', 'op-a');
    const releaseB = trackInFlightRemoteOperation('edge-1', 'op-b');
    mockGetOperationById.mockImplementation((id: string) =>
      id === 'op-a' ? { id, status: 'succeeded' } : undefined,
    );

    expect(failInFlightRemoteOperations('edge-1')).toBe(0);
    expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    releaseA();
    releaseB();
  });

  test('failInFlightRemoteOperations is a no-op for an agent with nothing in flight', () => {
    expect(failInFlightRemoteOperations('edge-9')).toBe(0);
    expect(mockGetOperationById).not.toHaveBeenCalled();
  });
});
