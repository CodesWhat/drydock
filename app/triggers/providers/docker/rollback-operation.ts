import log from '../../../log/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { getErrorMessage } from '../../../util/error.js';

const rollbackOperationLog = log.child({ component: 'rollback-operation' });

export class NativeRollbackOriginalRestoredError extends Error {
  constructor(
    message: string,
    readonly restoreMessage: string,
    cause: unknown,
  ) {
    super(message, { cause });
  }
}

export class NativeRollbackRecoveryDeferredError extends Error {
  constructor(containerName: string, cause: unknown) {
    super(
      `${getErrorMessage(cause)}; Docker did not confirm restoration of ${containerName}. Rollback recovery is pending.`,
      { cause },
    );
  }
}

interface RollbackOperationContainer {
  /** Id of the container the rollback is about to stop, which state alerts see. */
  id?: string;
  name: string;
  watcher: string;
  agent?: string;
}

/** Refresh the replacement through the same watcher path as a successful update. */
export async function resyncAfterRollback<T extends RollbackOperationContainer>(
  trigger: { getWatcher?: (container: T) => object },
  container: T,
): Promise<void> {
  try {
    const watcher = trigger.getWatcher?.(container) as
      | { resyncRecreatedContainer?: (container: T) => Promise<void> }
      | undefined;
    await watcher?.resyncRecreatedContainer?.(container);
  } catch (error: unknown) {
    rollbackOperationLog.warn(
      `Cannot refresh restored container ${container.name}: ${getErrorMessage(error)}`,
    );
  }
}

interface RollbackOperationDetails {
  fromVersion?: string;
  toVersion?: string;
  triggerName?: string;
  reason: string;
}

type RollbackCheckpoint = Pick<
  Parameters<typeof updateOperationStore.insertOperation>[0],
  | 'oldContainerId'
  | 'oldName'
  | 'tempName'
  | 'oldContainerWasRunning'
  | 'oldContainerStopped'
  | 'targetImage'
  | 'container'
  | 'rollbackRecovery'
>;

/**
 * Record a rollback as an operation, the same way an update is. Container
 * state alerts suppress stops and exits only while an operation covers the
 * container, so a rollback that left no record raised a "container stopped"
 * alert for Drydock's own action. A store failure is logged. Native rollback
 * requires the checkpoint before writing to Docker.
 */
export function startRollbackOperation(
  container: RollbackOperationContainer,
  details: RollbackOperationDetails,
  checkpoint?: RollbackCheckpoint,
): string | undefined {
  try {
    return updateOperationStore.insertOperation({
      kind: 'rollback',
      status: 'in-progress',
      phase: checkpoint ? 'prepare' : 'rollback-started',
      containerName: container.name,
      containerId: container.id,
      watcher: container.watcher,
      agent: container.agent,
      fromVersion: details.fromVersion,
      toVersion: details.toVersion,
      triggerName: details.triggerName,
      rollbackReason: details.reason,
      ...checkpoint,
    }).id;
  } catch (error: unknown) {
    rollbackOperationLog.warn(
      `Cannot record rollback operation for ${container.name}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/**
 * Close a rollback operation. A rollback that restored the container ends as
 * `rolled-back`, never `succeeded`: other consumers read `succeeded` as an
 * update that was applied.
 */
export function finishRollbackOperation(
  operationId: string | undefined,
  outcome: { error?: string },
): void {
  if (!operationId) {
    return;
  }
  try {
    if (outcome.error === undefined) {
      updateOperationStore.markOperationTerminal(operationId, {
        status: 'rolled-back',
        phase: 'rolled-back',
      });
    } else {
      updateOperationStore.markOperationTerminal(operationId, {
        status: 'failed',
        phase: 'rollback-failed',
        lastError: outcome.error,
      });
    }
  } catch (error: unknown) {
    rollbackOperationLog.warn(
      `Cannot close rollback operation ${operationId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Note on an operation which borrowers did not follow, leaving its outcome
 * alone. A caller with no id of its own names the container whose open
 * operation it is part of.
 */
export function recordDependentFailures(
  operationId: string | undefined,
  failures: string[] | undefined,
  containerId?: string,
): void {
  if (!failures?.length) {
    return;
  }
  try {
    const operation = operationId
      ? updateOperationStore.getOperationById(operationId)
      : containerId
        ? updateOperationStore.getInProgressOperationByContainerId(containerId)
        : undefined;
    const id = operationId ?? operation?.id;
    if (id) {
      const message = `dependents_recreate_failed: ${failures.join('; ')}`;
      updateOperationStore.updateOperation(id, {
        lastError: operation?.lastError ? `${operation.lastError}; ${message}` : message,
      });
    }
  } catch {
    // Only a record of what happened; the active-TTL sweep may have closed the row.
  }
}
