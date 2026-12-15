import { getCurrentInstance, onMounted, onUnmounted } from 'vue';
import {
  OPERATION_ACTIVE_HOLD_MS,
  OPERATION_DISPLAY_HOLD_MS,
  type OperationDisplayHoldTarget,
  type ReconcileContainerCandidate,
  type TerminalResolvedArgs,
  useOperationDisplayHoldStore,
} from '../stores/operationDisplayHold';
import type { Container, ContainerUpdateOperation } from '../types/container';
import {
  type ActiveContainerUpdateOperationPhase,
  type ActiveContainerUpdateOperationStatus,
  type ContainerUpdateOperationStatus,
  isActiveContainerUpdateOperationPhaseForStatus,
  isActiveContainerUpdateOperationStatus,
  isContainerUpdateOperationStatus,
  type TerminalContainerUpdateOperationStatus,
} from '../types/update-operation';

export type { ReconcileContainerCandidate, TerminalResolvedArgs };
export { OPERATION_ACTIVE_HOLD_MS, OPERATION_DISPLAY_HOLD_MS };

export interface ParsedUpdateOperationSse {
  operationId?: string;
  containerId?: string;
  newContainerId?: string;
  containerName?: string;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
  status: ContainerUpdateOperationStatus;
  phase?: unknown;
  lastError?: string;
  rollbackReason?: string;
}

/**
 * Validate + normalise a raw `update-operation-changed` event stream payload into the
 * subset of fields the hold map cares about. Returns undefined when the payload
 * is not a recognised update-operation event so callers can short-circuit.
 */
export function parseUpdateOperationSsePayload(raw: unknown): ParsedUpdateOperationSse | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const p = raw as Record<string, unknown>;
  if (!isContainerUpdateOperationStatus(p.status)) {
    return undefined;
  }
  return {
    operationId: typeof p.operationId === 'string' ? p.operationId : undefined,
    containerId: typeof p.containerId === 'string' ? p.containerId : undefined,
    newContainerId: typeof p.newContainerId === 'string' ? p.newContainerId : undefined,
    containerName: typeof p.containerName === 'string' ? p.containerName : undefined,
    batchId: typeof p.batchId === 'string' ? p.batchId : undefined,
    queuePosition: getPayloadPositiveInteger(p.queuePosition),
    queueTotal: getPayloadPositiveInteger(p.queueTotal),
    status: p.status,
    phase: p.phase,
    lastError: typeof p.lastError === 'string' ? p.lastError : undefined,
    rollbackReason: typeof p.rollbackReason === 'string' ? p.rollbackReason : undefined,
  };
}

function getPayloadString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getPayloadPositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function parseUpdateLifecycleSsePayload(
  raw: unknown,
  lifecycleStatus: 'succeeded' | 'failed',
): ParsedUpdateOperationSse | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const p = raw as Record<string, unknown>;
  const rollbackReason = getPayloadString(p.rollbackReason);
  const status =
    lifecycleStatus === 'succeeded' ? 'succeeded' : rollbackReason ? 'rolled-back' : 'failed';
  return {
    operationId: getPayloadString(p.operationId),
    containerId: getPayloadString(p.containerId),
    newContainerId: getPayloadString(p.newContainerId),
    containerName: getPayloadString(p.containerName),
    batchId: getPayloadString(p.batchId),
    status,
    phase: getPayloadString(p.phase) ?? status,
    lastError: getPayloadString(p.error),
    rollbackReason,
  };
}

function resolveActiveOperationPhase(args: {
  status: ActiveContainerUpdateOperationStatus;
  phase: unknown;
  previousPhase?: unknown;
}): ActiveContainerUpdateOperationPhase {
  if (isActiveContainerUpdateOperationPhaseForStatus(args.status, args.phase)) {
    return args.phase;
  }
  if (
    isActiveContainerUpdateOperationPhaseForStatus(args.status, args.previousPhase) &&
    // Stryker disable next-line ConditionalExpression: the phase guard above already rejects undefined, so this check only narrows the type
    args.previousPhase !== undefined
  ) {
    return args.previousPhase;
  }
  return args.status === 'queued' ? 'queued' : 'pulling';
}

/** Subset of Container fields the hold composable reads off the live row. */
export type HoldSourceContainer = Pick<
  Container,
  | 'id'
  | 'identityKey'
  | 'name'
  | 'status'
  | 'updateKind'
  | 'newTag'
  | 'currentTag'
  | 'image'
  | 'imageCreated'
  | 'updateDetectedAt'
>;

export interface ApplyUpdateOperationSseArgs {
  parsed: ParsedUpdateOperationSse;
  /**
   * Looks up the container that the SSE event refers to from the caller's live
   * data (ContainersView: `containers.value`; DashboardView: the same shared
   * containers ref). Return undefined when the container has already been
   * pruned from the list — the helper still runs the terminal release path so
   * the hold releases even when the row no longer exists.
   */
  resolveContainer: (target: OperationDisplayHoldTarget) => HoldSourceContainer | undefined;
  /**
   * Returns the operations store's current operation for the container, used as
   * the base for the next held operation (batch and queue fields carry over).
   * Only an operation with the event's own id is used, so a previous operation
   * of the same container never leaks into a new one. The caller must run
   * before the operations store applies the event (the store subscribes with
   * `last: true`), or it would read the operation after the event.
   */
  resolvePreviousOperation?: (
    container: HoldSourceContainer,
  ) => ContainerUpdateOperation | undefined;
  /**
   * Invoked on every terminal-status event (succeeded / failed / rolled-back)
   * regardless of whether a hold was tracked. Fires IMMEDIATELY when the
   * terminal SSE arrives so callers can apply view-specific row cleanup
   * (e.g. recording lastUpdateFailureReason). This fires before
   * the hold's settle timer expires — the hold still masks the row.
   */
  onTerminalEvent?: (args: {
    container?: HoldSourceContainer;
    status: TerminalContainerUpdateOperationStatus;
    name: string;
    operationId?: string;
  }) => void;
  /**
   * Invoked AFTER the hold's settle timer fires (OPERATION_DISPLAY_HOLD_MS after
   * the terminal SSE), once the row has been released from the hold map. Use for
   * actions that should appear only after the row visually transitions out of
   * "Health-checking" / "Finalizing" — e.g. completion toasts.
   * Not called when no hold was tracked for the operation (no row release to wait
   * for), so callers should degrade gracefully.
   */
  onHoldReleased?: (args: {
    container?: HoldSourceContainer;
    status: TerminalContainerUpdateOperationStatus;
    name: string;
    operationId?: string;
  }) => void;
}

export interface ApplyUpdateOperationSseResult {
  terminal: boolean;
  releaseScheduled: boolean;
}

/**
 * Shared dispatcher that both ContainersView and DashboardView route their
 * `update-operation-changed` events through. Keeps the hold map, sort
 * snapshot, and terminal release behavior in one place so both views stay in
 * lockstep (previously DashboardView had only a terminal handler with no hold
 * creation or REST reconciliation, which was the root of #291).
 */
export function applyUpdateOperationSseToHold(
  args: ApplyUpdateOperationSseArgs,
): ApplyUpdateOperationSseResult {
  const holds = useOperationDisplayHoldStore();
  const { parsed, resolveContainer, onTerminalEvent } = args;
  const target: OperationDisplayHoldTarget = {
    containerId: parsed.containerId,
    newContainerId: parsed.newContainerId,
    containerName: parsed.containerName,
  };
  const container = resolveContainer(target);

  if (isActiveContainerUpdateOperationStatus(parsed.status)) {
    if (!container) {
      return { terminal: false, releaseScheduled: false };
    }
    const resolved = args.resolvePreviousOperation?.(container);
    const previousOperation =
      resolved &&
      // Stryker disable next-line ConditionalExpression: nextOperation is only used when operationId is truthy, so the undefined case never reaches the hold
      (parsed.operationId === undefined || resolved.id === parsed.operationId)
        ? resolved
        : undefined;
    const nextOperation: ContainerUpdateOperation = {
      ...(previousOperation ?? {}),
      // Stryker disable next-line StringLiteral: nextOperation is only used when operationId is truthy, so the id never falls back to ''
      id: parsed.operationId ?? previousOperation?.id ?? '',
      ...(parsed.batchId !== undefined ? { batchId: parsed.batchId } : {}),
      ...(parsed.queuePosition !== undefined ? { queuePosition: parsed.queuePosition } : {}),
      ...(parsed.queueTotal !== undefined ? { queueTotal: parsed.queueTotal } : {}),
      status: parsed.status,
      phase: resolveActiveOperationPhase({
        status: parsed.status,
        phase: parsed.phase,
        previousPhase: previousOperation?.phase,
      }),
      updatedAt: new Date().toISOString(),
    };
    if (parsed.operationId) {
      holds.holdOperationDisplay({
        operationId: parsed.operationId,
        operation: nextOperation,
        containerId: parsed.containerId,
        newContainerId: parsed.newContainerId,
        identityKey: container.identityKey,
        containerName: parsed.containerName,
        sortSnapshot: {
          status: container.status,
          updateKind: container.updateKind,
          newTag: container.newTag,
          currentTag: container.currentTag,
          image: container.image,
          imageCreated: container.imageCreated,
          updateDetectedAt: container.updateDetectedAt,
        },
      });
    }
    return { terminal: false, releaseScheduled: false };
  }

  const operationTarget = {
    operationId: parsed.operationId,
    ...target,
  };
  const terminalStatus = parsed.status;
  if (
    terminalStatus === 'succeeded' ||
    terminalStatus === 'failed' ||
    terminalStatus === 'rolled-back' ||
    // `expired` is terminal too: release the hold so the "Updating" badge clears.
    // The terminal-event consumers only attach a failure reason for `failed` /
    // `rolled-back`, so an expired op clears silently with no failure styling and
    // no toast (the backend emits no update-failed event for it). See issue #410.
    terminalStatus === 'expired' ||
    // `skipped-dependency` is terminal too (v1.7 Phase 6.1, #219): a
    // dependency-ordered wave dispatch never attempted this container because
    // an upstream dependency in its chain failed or was deferred, so it also
    // clears silently with no failure styling and no toast.
    terminalStatus === 'skipped-dependency'
  ) {
    const toastName =
      (typeof container?.name === 'string' && container.name.length > 0
        ? container.name
        : undefined) ??
      parsed.containerName ??
      'container';
    const terminalEventArgs = {
      container,
      status: terminalStatus,
      name: toastName,
      operationId: parsed.operationId,
    };
    // Fire onTerminalEvent immediately so callers can apply view-specific state
    // mutations (e.g. recording lastUpdateFailureReason) before the hold releases.
    onTerminalEvent?.(terminalEventArgs);
    // Schedule the hold release. The onComplete callback fires after the row's
    // settle timer expires so callers that need to act after the row visually
    // clears (e.g. toasts) can do so via onHoldReleased.
    const onHoldReleasedFn = args.onHoldReleased
      ? () => {
          args.onHoldReleased!(terminalEventArgs);
        }
      : undefined;
    const releaseScheduled = holds.scheduleHeldOperationRelease({
      ...operationTarget,
      onComplete: onHoldReleasedFn,
    });
    return { terminal: true, releaseScheduled };
  }

  holds.clearHeldOperation(operationTarget);
  return { terminal: false, releaseScheduled: false };
}

/**
 * Thin reader over the operation display hold store. Called inside a component,
 * it also registers that component as a consumer of the holds for as long as it
 * is mounted (see useOperationDisplayHoldStore for the lifetime rules), so views
 * no longer clear the holds themselves on unmount.
 */
export function useOperationDisplayHold() {
  const holds = useOperationDisplayHoldStore();

  if (getCurrentInstance()) {
    let release: (() => void) | undefined;
    onMounted(() => {
      release = holds.registerConsumer();
    });
    onUnmounted(() => {
      release?.();
      release = undefined;
    });
  }

  return {
    applyUpdateOperationSseToHold,
    heldOperations: holds.getHeldOperationsRef(),
    clearAllOperationDisplayHolds: holds.clearAllOperationDisplayHolds,
    clearHeldOperation: holds.clearHeldOperation,
    findMatchingOperationIds: holds.findMatchingOperationIds,
    getDisplayUpdateOperation: holds.getHeldOperation,
    holdOperationDisplay: holds.holdOperationDisplay,
    parseUpdateOperationSsePayload,
    projectContainerDisplayState: holds.projectContainerDisplayState,
    reconcileHoldsAgainstContainers: holds.reconcileHoldsAgainstContainers,
    scheduleHeldOperationRelease: holds.scheduleHeldOperationRelease,
  };
}
