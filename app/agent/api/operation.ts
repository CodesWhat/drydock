import type { Request, Response } from 'express';
import { sendErrorResponse } from '../../api/error-response.js';
import * as updateOperationStore from '../../store/update-operation.js';

/**
 * Get one update operation by id. The controller calls this after an SSE
 * reconnect to read the state of an operation it is waiting on, so a terminal
 * `dd:update-operation-changed` event lost during the gap is not missed.
 * The body has the same shape as that event's payload.
 */
export function getOperation(req: Request, res: Response) {
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const operation = updateOperationStore.getOperationById(id);
  if (!operation) {
    sendErrorResponse(res, 404, 'Operation not found');
    return;
  }
  res.json(toAgentOperationSummary(operation));
}

export function toAgentOperationSummary(
  operation: NonNullable<ReturnType<typeof updateOperationStore.getOperationById>>,
) {
  return {
    operationId: operation.id,
    containerName: operation.containerName,
    ...(operation.triggerName ? { triggerName: operation.triggerName } : {}),
    ...(operation.containerId ? { containerId: operation.containerId } : {}),
    ...(operation.newContainerId ? { newContainerId: operation.newContainerId } : {}),
    status: operation.status,
    ...(operation.phase ? { phase: operation.phase } : {}),
    ...(operation.fromVersion ? { fromVersion: operation.fromVersion } : {}),
    ...(operation.toVersion ? { toVersion: operation.toVersion } : {}),
    ...(operation.lastError ? { lastError: operation.lastError } : {}),
  };
}
