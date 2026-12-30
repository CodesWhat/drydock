import { defineStore } from 'pinia';
import { shallowRef, toRaw, triggerRef } from 'vue';
import type { Container, ContainerUpdateOperation } from '../types/container';

export const OPERATION_DISPLAY_HOLD_MS = 1500;
export const OPERATION_ACTIVE_HOLD_MS = 10 * 60 * 1000;

export interface OperationDisplayHoldTarget {
  containerId?: string;
  newContainerId?: string;
  containerName?: string;
  identityKey?: string;
}

type OperationDisplayHoldContainerTarget = Pick<Container, 'id' | 'name'> &
  Partial<Pick<Container, 'identityKey'>>;

/** Frozen snapshot of sort-affecting container fields captured at hold start. */
export interface ContainerSortSnapshot {
  status: Container['status'];
  updateKind: Container['updateKind'];
  newTag: Container['newTag'];
  currentTag: Container['currentTag'];
  image: Container['image'];
  imageCreated?: Container['imageCreated'];
  // Captured so the dashboard Updates Available widget keeps its detectedAt-based
  // sort stable while the backend transiently clears `updateAvailable` (and with
  // it `updateDetectedAt`) during an active update.
  updateDetectedAt?: Container['updateDetectedAt'];
}

export interface OperationDisplayHoldRecord {
  containerIds: string[];
  identityKey?: string;
  containerName?: string;
  displayUntil: number;
  operation: ContainerUpdateOperation;
  /** Pre-operation sort-field values; stabilises sort position during the docker recreate window. */
  sortSnapshot?: ContainerSortSnapshot;
}

export interface TerminalResolvedArgs {
  operationId: string;
  containerName?: string;
  containerIds: readonly string[];
  hold: OperationDisplayHoldRecord;
}

/** Container shape reconcileHoldsAgainstContainers matches holds against. */
export type ReconcileContainerCandidate = Pick<Container, 'id' | 'identityKey' | 'name'>;

function normalizeContainerIds(
  existingIds: readonly string[] = [],
  containerId?: string,
  newContainerId?: string,
) {
  return [...new Set([...existingIds, containerId, newContainerId].filter(Boolean))] as string[];
}

function holdMatchesTarget(
  hold: OperationDisplayHoldRecord,
  target: string | OperationDisplayHoldContainerTarget | OperationDisplayHoldTarget,
) {
  const targetIds =
    typeof target === 'string'
      ? []
      : [
          'id' in target ? target.id : undefined,
          'containerId' in target ? target.containerId : undefined,
          'newContainerId' in target ? target.newContainerId : undefined,
        ].filter((value): value is string => typeof value === 'string' && value.length > 0);

  if (targetIds.some((id) => hold.containerIds.includes(id))) {
    return true;
  }

  const targetIdentityKey =
    typeof target === 'string'
      ? undefined
      : 'identityKey' in target &&
          typeof target.identityKey === 'string' &&
          target.identityKey.length > 0
        ? target.identityKey
        : undefined;

  if (targetIdentityKey && hold.identityKey && targetIdentityKey === hold.identityKey) {
    return true;
  }

  if (
    (targetIds.length > 0 && hold.containerIds.length > 0) ||
    (targetIdentityKey && hold.identityKey)
  ) {
    return false;
  }

  const targetName =
    typeof target === 'string'
      ? target
      : 'name' in target && typeof target.name === 'string' && target.name.length > 0
        ? target.name
        : 'containerName' in target &&
            typeof target.containerName === 'string' &&
            target.containerName.length > 0
          ? target.containerName
          : undefined;

  return (
    typeof targetName === 'string' && targetName.length > 0 && hold.containerName === targetName
  );
}

function updateHoldTargets(hold: OperationDisplayHoldRecord, target: OperationDisplayHoldTarget) {
  return {
    ...hold,
    containerIds: normalizeContainerIds(
      hold.containerIds,
      target.containerId,
      target.newContainerId,
    ),
    // c8 ignore next 4: scheduleHeldOperationRelease (the only caller) never passes identityKey; true branch unreachable
    /* c8 ignore next 4 */
    identityKey:
      typeof target.identityKey === 'string' && target.identityKey.length > 0
        ? target.identityKey
        : hold.identityKey,
    containerName:
      typeof target.containerName === 'string' && target.containerName.length > 0
        ? target.containerName
        : hold.containerName,
  };
}

/**
 * The operation display hold: a row keeps showing "updating" for a settle
 * window after its operation ends, instead of flickering. An active operation
 * is held for OPERATION_ACTIVE_HOLD_MS (the safety cap if the terminal event
 * is lost); a terminal one for OPERATION_DISPLAY_HOLD_MS.
 *
 * The operations store owns this store and reads it first when it resolves a
 * container's operation, so every reader sees the held operation.
 *
 * Lifetime: holds are shared by every view that shows operations, so no single
 * view owns them. Each consumer registers with `registerConsumer()` while it is
 * mounted. Releasing one consumer leaves the holds alone, so a second view
 * showing the same container keeps its row steady. When the last consumer is
 * released every hold, timer and pending release callback is dropped, so
 * nothing outlives the views that used it.
 */
export const useOperationDisplayHoldStore = defineStore('operationDisplayHold', () => {
  // shallowRef + in-place Map mutation with triggerRef — avoids allocating a
  // fresh Map on every set/remove. The ref identity stays stable; only the
  // internal Map is mutated, and triggerRef notifies reactive subscribers.
  // This is O(1) per mutation instead of O(N) copy, and matters because
  // projectContainerDisplayState (called for every container in displayContainers)
  // reads heldOperations.value — so every set/remove used to invalidate the
  // computed for ALL N containers.
  const heldOperations = shallowRef(new Map<string, OperationDisplayHoldRecord>());
  const releaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const releaseCallbacks = new Map<string, Set<() => void>>();
  let consumerCount = 0;

  /**
   * The raw shallowRef. Reading `store.heldOperations` would hand back the
   * unwrapped Map, which loses the triggerRef notification a watcher needs.
   */
  function getHeldOperationsRef() {
    return heldOperations;
  }

  function setHeldOperation(operationId: string, hold: OperationDisplayHoldRecord) {
    heldOperations.value.set(operationId, hold);
    triggerRef(heldOperations);
  }

  function removeHeldOperation(operationId: string) {
    if (heldOperations.value.delete(operationId)) {
      triggerRef(heldOperations);
    }
  }

  function clearReleaseTimer(operationId: string) {
    const timer = releaseTimers.get(operationId);
    if (timer === undefined) {
      return;
    }
    clearTimeout(timer);
    releaseTimers.delete(operationId);
  }

  function findMatchingOperationIds(target: OperationDisplayHoldTarget & { operationId?: string }) {
    if (typeof target.operationId === 'string' && heldOperations.value.has(target.operationId)) {
      return [target.operationId];
    }

    const matches: string[] = [];
    for (const [operationId, hold] of heldOperations.value.entries()) {
      if (holdMatchesTarget(hold, target)) {
        matches.push(operationId);
      }
    }
    return matches;
  }

  function dropConflictingHolds(target: OperationDisplayHoldTarget & { operationId: string }) {
    for (const operationId of findMatchingOperationIds(target)) {
      if (operationId === target.operationId) {
        continue;
      }
      clearReleaseTimer(operationId);
      releaseCallbacks.delete(operationId);
      removeHeldOperation(operationId);
    }
  }

  function getHeldOperation(
    target: string | OperationDisplayHoldContainerTarget | OperationDisplayHoldTarget,
  ) {
    const now = Date.now();
    for (const hold of heldOperations.value.values()) {
      if (hold.displayUntil <= now) {
        continue;
      }
      if (holdMatchesTarget(hold, target)) {
        return hold.operation;
      }
    }
    return undefined;
  }

  function getHeldState(
    target: OperationDisplayHoldContainerTarget,
  ): { operation: ContainerUpdateOperation; sortSnapshot?: ContainerSortSnapshot } | undefined {
    const now = Date.now();
    for (const hold of heldOperations.value.values()) {
      if (hold.displayUntil <= now) {
        continue;
      }
      if (holdMatchesTarget(hold, target)) {
        return { operation: hold.operation, sortSnapshot: hold.sortSnapshot };
      }
    }
    return undefined;
  }

  function holdOperationDisplay(args: {
    operationId: string;
    operation: ContainerUpdateOperation;
    containerId?: string;
    newContainerId?: string;
    identityKey?: string;
    containerName?: string;
    sortSnapshot?: ContainerSortSnapshot;
    now?: number;
  }) {
    dropConflictingHolds(args);
    clearReleaseTimer(args.operationId);
    releaseCallbacks.delete(args.operationId);

    const existing = heldOperations.value.get(args.operationId);
    const displayUntil = (args.now ?? Date.now()) + OPERATION_ACTIVE_HOLD_MS;

    setHeldOperation(args.operationId, {
      containerIds: normalizeContainerIds(
        existing?.containerIds,
        args.containerId,
        args.newContainerId,
      ),
      identityKey:
        typeof args.identityKey === 'string' && args.identityKey.length > 0
          ? args.identityKey
          : existing?.identityKey,
      containerName:
        typeof args.containerName === 'string' && args.containerName.length > 0
          ? args.containerName
          : existing?.containerName,
      displayUntil,
      operation: args.operation,
      sortSnapshot: args.sortSnapshot ?? existing?.sortSnapshot,
    });
  }

  function scheduleHeldOperationRelease(args: {
    operationId?: string;
    containerId?: string;
    newContainerId?: string;
    containerName?: string;
    now?: number;
    onComplete?: () => void;
  }) {
    const operationIds = findMatchingOperationIds(args);
    let scheduled = false;

    for (const operationId of operationIds) {
      if (args.onComplete) {
        const callbacks = releaseCallbacks.get(operationId) ?? new Set<() => void>();
        callbacks.add(args.onComplete);
        releaseCallbacks.set(operationId, callbacks);
      }

      const now = args.now ?? Date.now();
      const nextHold = {
        ...updateHoldTargets(heldOperations.value.get(operationId)!, args),
        displayUntil: now + OPERATION_DISPLAY_HOLD_MS,
      };
      setHeldOperation(operationId, nextHold);
      clearReleaseTimer(operationId);

      scheduled = true;
      releaseTimers.set(
        operationId,
        setTimeout(() => {
          releaseTimers.delete(operationId);
          removeHeldOperation(operationId);
          const callbacks = releaseCallbacks.get(operationId);
          releaseCallbacks.delete(operationId);
          if (callbacks) {
            for (const callback of callbacks) {
              callback();
            }
          }
        }, OPERATION_DISPLAY_HOLD_MS),
      );
    }

    return scheduled;
  }

  function clearHeldOperation(args: {
    operationId?: string;
    containerId?: string;
    newContainerId?: string;
    containerName?: string;
  }) {
    for (const operationId of findMatchingOperationIds(args)) {
      clearReleaseTimer(operationId);
      releaseCallbacks.delete(operationId);
      removeHeldOperation(operationId);
    }
  }

  function projectContainerDisplayState<T extends Container>(container: T): T {
    const held = getHeldState(container);

    if (held === undefined) {
      return container;
    }

    const { sortSnapshot } = held;
    const hasSortSnapshot = sortSnapshot !== undefined;
    const statusOrKindDiffers =
      hasSortSnapshot &&
      (sortSnapshot.status !== container.status ||
        sortSnapshot.updateKind !== container.updateKind);
    const tagsDiffer =
      hasSortSnapshot &&
      (sortSnapshot.newTag !== container.newTag ||
        sortSnapshot.currentTag !== container.currentTag);
    const imageOrTimingDiffers =
      hasSortSnapshot &&
      (sortSnapshot.image !== container.image ||
        sortSnapshot.imageCreated !== container.imageCreated ||
        sortSnapshot.updateDetectedAt !== container.updateDetectedAt);
    const needsSortFields = statusOrKindDiffers || tagsDiffer || imageOrTimingDiffers;

    return {
      ...container,
      ...(needsSortFields
        ? {
            status: sortSnapshot.status,
            updateKind: sortSnapshot.updateKind,
            newTag: sortSnapshot.newTag,
            currentTag: sortSnapshot.currentTag,
            image: sortSnapshot.image,
            imageCreated: sortSnapshot.imageCreated,
            updateDetectedAt: sortSnapshot.updateDetectedAt,
          }
        : {}),
    } as T;
  }

  function clearAllOperationDisplayHolds() {
    for (const timer of releaseTimers.values()) {
      clearTimeout(timer);
    }
    releaseTimers.clear();
    releaseCallbacks.clear();
    if (heldOperations.value.size > 0) {
      heldOperations.value.clear();
      triggerRef(heldOperations);
    }
  }

  /**
   * Register a mounted consumer of the holds. The returned release is
   * idempotent; the last release clears every hold (see the store comment).
   */
  function registerConsumer(): () => void {
    consumerCount += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      consumerCount -= 1;
      if (consumerCount === 0) {
        clearAllOperationDisplayHolds();
      }
    };
  }

  /**
   * Safety net for missed terminal SSEs: active holds now live for 10 minutes so the
   * row stays stable through a full recreate, but if the terminal SSE is ever lost
   * (reconnect, stream hiccup), the hold would otherwise stay up for the full window.
   * After each container list reload, fold any hold whose matching container has no
   * active operation in the raw API response into the short settle window — so the
   * row releases within ~1.5s of the next refresh instead of 10 minutes.
   *
   * When `onTerminalResolved` is provided, it is invoked before scheduling the
   * release so callers can perform local cleanup. Toasts intentionally remain on
   * the replayable dd:update-applied / dd:update-failed path.
   *
   * `isContainerActive` decides whether the operations store still sees an active
   * update for a container. The lookup must ignore the display hold itself
   * (`ignoreHold`), otherwise a held container would always read as active and
   * never release.
   */
  function reconcileHoldsAgainstContainers(
    containers: readonly ReconcileContainerCandidate[],
    now: number | undefined,
    onTerminalResolved: ((args: TerminalResolvedArgs) => void | Promise<void>) | undefined,
    isContainerActive: (container: ReconcileContainerCandidate) => boolean,
  ) {
    if (heldOperations.value.size === 0) {
      return;
    }

    const currentNow = now ?? Date.now();

    // Hoisted out of the container-matching work below: only a hold still deep in
    // its active window (more than OPERATION_DISPLAY_HOLD_MS from displayUntil) is
    // reconciled this pass. A hold already inside its settle window needs no work
    // regardless of what the containers say, so an all-ineligible set returns
    // before the containers array is even touched.
    const eligibleHolds: [string, OperationDisplayHoldRecord][] = [];
    for (const entry of heldOperations.value.entries()) {
      const [, hold] = entry;
      if (hold.displayUntil - currentNow > OPERATION_DISPLAY_HOLD_MS) {
        eligibleHolds.push(entry);
      }
    }
    if (eligibleHolds.length === 0) {
      return;
    }

    // toRaw once, up front: containers is a deep-reactive proxy, and every property
    // read below (building the maps, then handing the match to the resolver)
    // would otherwise cross the proxy trap per field per container.
    const rawContainers = toRaw(containers);

    // Replaces the old per-hold `containers.find(...)` (O(H*N)) with maps built
    // once per call (O(N)), keyed by id, identityKey and name. Each keeps the FIRST
    // occurrence on a duplicate key, matching what Array#find would have returned
    // (the lowest-index container wins). The name index lists every index per name
    // because holdMatchesTarget can reject a name match (an id or identityKey on
    // both sides decides instead), so the first name hit isn't always the match.
    const containerIndexById = new Map<string, number>();
    const containerIndexByIdentityKey = new Map<string, number>();
    const containerIndexesByName = new Map<string, number[]>();
    for (let i = 0; i < rawContainers.length; i++) {
      const container = rawContainers[i];
      if (!containerIndexById.has(container.id)) {
        containerIndexById.set(container.id, i);
      }
      if (
        container.identityKey.length > 0 &&
        !containerIndexByIdentityKey.has(container.identityKey)
      ) {
        containerIndexByIdentityKey.set(container.identityKey, i);
      }
      if (container.name.length > 0) {
        const indexes = containerIndexesByName.get(container.name);
        if (indexes) {
          indexes.push(i);
        } else {
          containerIndexesByName.set(container.name, [i]);
        }
      }
    }

    for (const [operationId, hold] of eligibleHolds) {
      // The match is the lowest-index container holdMatchesTarget accepts: an
      // id/identityKey hit from the maps, or a name fallback that
      // holdMatchesTarget allows for that container (checked per candidate).
      let bestIndex: number | undefined;
      for (const id of hold.containerIds) {
        const idx = containerIndexById.get(id);
        if (idx !== undefined && (bestIndex === undefined || idx < bestIndex)) {
          bestIndex = idx;
        }
      }
      if (typeof hold.identityKey === 'string' && hold.identityKey.length > 0) {
        const idx = containerIndexByIdentityKey.get(hold.identityKey);
        if (idx !== undefined && (bestIndex === undefined || idx < bestIndex)) {
          bestIndex = idx;
        }
      }
      if (typeof hold.containerName === 'string' && hold.containerName.length > 0) {
        for (const idx of containerIndexesByName.get(hold.containerName) ?? []) {
          if (bestIndex !== undefined && idx >= bestIndex) {
            break;
          }
          if (holdMatchesTarget(hold, rawContainers[idx])) {
            bestIndex = idx;
            break;
          }
        }
      }
      const match = bestIndex === undefined ? undefined : rawContainers[bestIndex];

      if (!match) {
        continue;
      }
      if (isContainerActive(match)) {
        continue;
      }
      if (onTerminalResolved) {
        void onTerminalResolved({
          operationId,
          containerName: hold.containerName,
          containerIds: hold.containerIds,
          hold,
        });
      }
      scheduleHeldOperationRelease({
        operationId,
        containerId: hold.containerIds[0],
        containerName: hold.containerName,
        now: currentNow,
      });
    }
  }

  return {
    getHeldOperationsRef,
    registerConsumer,
    clearAllOperationDisplayHolds,
    clearHeldOperation,
    findMatchingOperationIds,
    getHeldOperation,
    holdOperationDisplay,
    projectContainerDisplayState,
    reconcileHoldsAgainstContainers,
    scheduleHeldOperationRelease,
  };
});
