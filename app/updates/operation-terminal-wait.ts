import { registerUpdateOperationChanged } from '../event/index.js';
import { isTerminalContainerUpdateOperationStatus } from '../model/container-update-operation.js';
import * as updateOperationStore from '../store/update-operation.js';

/** setTimeout fires immediately for delays above this (2^31 - 1 ms). */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface AwaitOperationTerminalOptions {
  timeoutMs: number;
  /** Aborting settles the wait as `{ timedOut: true }`: the outcome stays unknown. */
  signal?: AbortSignal;
}

type StoredUpdateOperation = NonNullable<ReturnType<typeof updateOperationStore.getOperationById>>;

export type OperationTerminalWaitResult =
  | { timedOut: false; operation: StoredUpdateOperation }
  | { timedOut: true };

/**
 * Wait for an update operation row to reach a terminal status, driven by the
 * `update-operation-changed` events the store emits whenever a row changes
 * (including rows the controller updates from agent events). No polling: the
 * row is read once after subscribing to cover an already-terminal operation,
 * then again on each terminal-status event for this operation id.
 *
 * Never rejects. A timeout or abort resolves `{ timedOut: true }`, and the
 * subscription is always released. Agent disconnects are handled outside it
 * (agent/inflight-operations.ts fails an edge agent's operations, and an SSE
 * agent's reconnect resyncs them); the timeout bounds anything still lost.
 */
export function awaitOperationTerminal(
  operationId: string,
  options: AwaitOperationTerminalOptions,
): Promise<OperationTerminalWaitResult> {
  const { timeoutMs, signal } = options;
  if (signal?.aborted) {
    return Promise.resolve({ timedOut: true });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function finish(result: OperationTerminalWaitResult): void {
      // Stryker disable next-line ConditionalExpression,BlockStatement,BooleanLiteral: every path that reaches finish a second time has already unsubscribed and removed its listeners, and resolve() is idempotent, so the guard is a safety net with no observable effect
      if (settled) {
        return;
      }
      // Stryker disable next-line BooleanLiteral: see the settled guard above
      settled = true;
      unsubscribe();
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    }

    function onAbort(): void {
      finish({ timedOut: true });
    }

    function checkRow(): void {
      const operation = updateOperationStore.getOperationById(operationId);
      if (operation && isTerminalContainerUpdateOperationStatus(operation.status)) {
        finish({ timedOut: false, operation });
      }
    }

    const unsubscribe = registerUpdateOperationChanged((payload) => {
      if (payload.operationId !== operationId) {
        return;
      }
      if (!isTerminalContainerUpdateOperationStatus(payload.status)) {
        return;
      }
      checkRow();
    });

    signal?.addEventListener('abort', onAbort);
    timer = setTimeout(() => finish({ timedOut: true }), Math.min(timeoutMs, MAX_TIMER_DELAY_MS));
    checkRow();
  });
}
