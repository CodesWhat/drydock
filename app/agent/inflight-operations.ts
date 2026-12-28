import * as updateOperationStore from '../store/update-operation.js';

/** Failure reason recorded on an in-flight remote operation whose edge agent disconnected. */
export const AGENT_DISCONNECTED_REASON = 'agent-disconnected';

// Operation ids the controller is waiting on, keyed by the agent that owns them
// (COMM-219 cross-host ordering). Only populated while a wave waits on a remote
// outcome, so it is empty whenever DD_UPDATE_CROSS_HOST_ORDERING is off.
const inFlightByAgent = new Map<string, Set<string>>();

/**
 * Record that the controller is waiting on `operationId` for `agentName`.
 * Returns the function that removes it again; call it when the wait settles.
 */
export function trackInFlightRemoteOperation(agentName: string, operationId: string): () => void {
  let operationIds = inFlightByAgent.get(agentName);
  if (!operationIds) {
    operationIds = new Set();
    inFlightByAgent.set(agentName, operationIds);
  }
  operationIds.add(operationId);
  return () => {
    const tracked = inFlightByAgent.get(agentName);
    if (!tracked) {
      return;
    }
    tracked.delete(operationId);
    // Stryker disable next-line ConditionalExpression,BlockStatement: an empty set and a missing entry list the same ids, so keeping the empty set only leaks a map key
    if (tracked.size === 0) {
      inFlightByAgent.delete(agentName);
    }
  };
}

export function listInFlightRemoteOperationIds(agentName: string): string[] {
  return [...(inFlightByAgent.get(agentName) ?? [])];
}

/**
 * An edge (Portwing) agent dropped its connection: every operation the
 * controller is waiting on for it becomes `failed` with reason
 * `agent-disconnected`, so the wave skips the dependents with the blocking ids.
 * Rows that already reached a terminal state are left as they are.
 */
export function failInFlightRemoteOperations(agentName: string): number {
  let failed = 0;
  for (const operationId of listInFlightRemoteOperationIds(agentName)) {
    const operation = updateOperationStore.getOperationById(operationId);
    if (!operation || (operation.status !== 'queued' && operation.status !== 'in-progress')) {
      continue;
    }
    updateOperationStore.markOperationTerminal(operationId, {
      status: 'failed',
      phase: 'failed',
      lastError: `${AGENT_DISCONNECTED_REASON}: agent ${agentName} disconnected before the update reported an outcome`,
    });
    failed += 1;
  }
  return failed;
}
