import { computed, onUnmounted, type Ref, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfirmDialog } from '../../composables/useConfirmDialog';
import { useDependencyGraph } from '../../composables/useDependencyGraph';
import { useScanLifecycle } from '../../composables/useScanLifecycle';
import { useServerFeatures } from '../../composables/useServerFeatures';
import { useToast } from '../../composables/useToast';
import { useUpdateBatches } from '../../composables/useUpdateBatches';
import { ELIGIBILITY_DOCS } from '../../composables/useUpdateStatus';
import {
  deleteContainer as apiDeleteContainer,
  previewUpdateChain as apiPreviewUpdateChain,
  refreshContainer as apiRefreshContainer,
  scanContainer as apiScanContainer,
  updateDependencyGroup as apiUpdateDependencyGroup,
} from '../../services/container';
import {
  cancelUpdateOperation as apiCancelUpdateOperation,
  restartContainer as apiRestartContainer,
  startContainer as apiStartContainer,
  stopContainer as apiStopContainer,
  updateContainer as apiUpdateContainer,
  updateContainers as apiUpdateContainers,
} from '../../services/container-actions';
import type { UpdateMode } from '../../services/settings';
import { type OperationContainerRef, useOperationStore } from '../../stores/operations';
import type { Container, ContainerUpdateOperation } from '../../types/container';
import { formatBulkUpdateConfirm } from '../../utils/bulk-update-confirm';
import { type BulkUpdatePlan, withStaleParents } from '../../utils/bulk-update-plan';
import type { ContainerActionKind } from '../../utils/container-action-key';
import {
  getContainerActionIdentityKey,
  getContainerActionKey,
  hasTrackedContainerAction,
  hasTrackedContainerActionOfKind,
} from '../../utils/container-action-key';
import {
  getContainerAlreadyUpToDateMessage,
  getContainerUpdateStartedMessage,
  getForceContainerUpdateStartedMessage,
  isStaleContainerUpdateError,
  runContainerUpdateRequest,
  shouldRenderStandaloneQueuedUpdateAsUpdating,
  type TranslateFn,
} from '../../utils/container-update';
import {
  collectTransitiveChildIds,
  type DependencyAdjacency,
} from '../../utils/dependency-graph-view';
import { findStaleParents, formatStaleParentNames } from '../../utils/dependency-update-guard';
import { ApiError, errorMessage } from '../../utils/error';
import {
  getPrimaryHardBlocker,
  getSoftBlockers,
  hasHardBlocker,
} from '../../utils/update-eligibility';
import { useContainerBackups } from './useContainerBackups';
import { useContainerPolicy } from './useContainerPolicy';
import { useContainerPreview } from './useContainerPreview';
import { useContainerTriggers } from './useContainerTriggers';

interface ContainerActionGroup {
  key: string;
  containers: Container[];
}

type ContainerActionTarget =
  | string
  | (Pick<Container, 'id' | 'name' | 'identityKey' | 'updateEligibility'> & {
      securityScanState?: Container['securityScanState'];
    });

type ResolveUpdateOperation = (
  container: OperationContainerRef,
) => ContainerUpdateOperation | undefined;

interface UseContainerActionsInput {
  activeDetailTab: Readonly<Ref<string>>;
  closeFullPage: () => void;
  closePanel: () => void;
  containerIdMap: Readonly<Ref<Record<string, string>>>;
  containerMetaMap: Readonly<Ref<Record<string, unknown>>>;
  containers: Readonly<Ref<Container[]>>;
  error: Ref<string | null>;
  loadContainers: () => Promise<void>;
  selectedContainer: Readonly<Ref<Container | null | undefined>>;
  selectedContainerId: Readonly<Ref<string | undefined>>;
  updateMode: Readonly<Ref<UpdateMode>>;
}

export const ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS = 250;
export const PENDING_ACTIONS_POLL_INTERVAL_MS = 2000;
export const PENDING_ACTIONS_POLL_MAX_INTERVAL_MS = 8000;
const PENDING_ACTIONS_POLL_BACKOFF_FACTOR = 2;
const PENDING_UPDATE_GRACE_MS = 6000;

type PendingActionLifecycleMode = 'presence' | 'update';

interface ScanResponse {
  security?: {
    scan?: {
      status?: string;
      scannedAt?: string;
      error?: string;
      lastFailure?: { failedAt?: string; error?: string };
    };
    updateScan?: { status?: string; scannedAt?: string; error?: string };
  };
}

interface RecheckResponse {
  updateAvailable?: boolean;
  error?: { message?: string };
}

/**
 * Why the requested scan failed, read from the container the request returned. The request
 * succeeds either way. When an earlier result is kept, only a `lastFailure` that differs from
 * the one seen before the click belongs to this run. The update image is scanned after the
 * running one, so its error is from this run only when it is no older than the running scan.
 */
function getScanFailure(
  response: ScanResponse | undefined,
  previousFailureAt: string | undefined,
): { error?: string } | undefined {
  const scan = response?.security?.scan;
  if (scan?.lastFailure && scan.lastFailure.failedAt !== previousFailureAt) {
    return scan.lastFailure;
  }
  if (scan?.status === 'error') {
    return scan;
  }
  const updateScan = response?.security?.updateScan;
  return updateScan?.status === 'error' &&
    Date.parse(updateScan.scannedAt ?? '') >= Date.parse(scan?.scannedAt ?? '')
    ? updateScan
    : undefined;
}

function resolveContainerActionTargetKey(target: ContainerActionTarget): string {
  if (typeof target === 'string') {
    return target;
  }
  return getContainerActionKey(target);
}

function resolveContainerActionTarget(
  target: ContainerActionTarget,
  containerIdMap: Record<string, string>,
  containerIdOverride?: string,
) {
  const name = typeof target === 'string' ? target : target.name;
  const containerId =
    containerIdOverride ??
    (typeof target === 'string' ? undefined : target.id) ??
    containerIdMap[name];
  return { containerId, name };
}

function hasPendingContainerAction(
  target: ContainerActionTarget,
  actionPending: Readonly<Ref<Map<string, Container>>>,
) {
  const pendingKey = resolveContainerActionTargetKey(target);
  if (pendingKey && actionPending.value.has(pendingKey)) {
    return true;
  }

  const identityKey = typeof target === 'string' ? target : getContainerActionIdentityKey(target);
  if (!identityKey) {
    return false;
  }

  return [...actionPending.value.values()].some((snapshot) => {
    return typeof target === 'string'
      ? snapshot.name === identityKey
      : getContainerActionIdentityKey(snapshot) === identityKey;
  });
}

function hasInProgressUpdateOperationByIdentityKey(
  targetIdentityKey: string,
  containers: readonly Container[],
  resolveOperation: ResolveUpdateOperation,
) {
  return containers.some((container) => {
    return (
      container.name === targetIdentityKey && resolveOperation(container)?.status === 'in-progress'
    );
  });
}

function markPendingActionState(args: {
  actionPending: Ref<Map<string, Container>>;
  actionPendingLifecycleModes: Ref<Map<string, PendingActionLifecycleMode>>;
  actionPendingLifecycleObserved: Ref<Set<string>>;
  startPolling: (pendingKey: string) => void;
  pendingKey: string;
  snapshot?: Container;
  mode: PendingActionLifecycleMode;
}) {
  if (!args.snapshot) {
    return;
  }

  args.actionPending.value.set(args.pendingKey, args.snapshot);
  args.actionPendingLifecycleModes.value.set(args.pendingKey, args.mode);

  // A fresh mark restarts the lifecycle signal. Only 'update'-mode keys ever
  // read the observed set, so a presence-mode mark has nothing to record.
  const nextObserved = new Set(args.actionPendingLifecycleObserved.value);
  nextObserved.delete(args.pendingKey);
  args.actionPendingLifecycleObserved.value = nextObserved;
  args.startPolling(args.pendingKey);
}

async function executeContainerActionState(args: {
  containerActionsEnabled: boolean;
  containerActionsDisabledReason: string;
  containerId?: string;
  actionKey: string;
  pendingKey: string;
  name: string;
  kind: ContainerActionKind;
  actionInProgress: Ref<Map<string, ContainerActionKind>>;
  inputError: Ref<string | null>;
  containers: Readonly<Ref<Container[]>>;
  action: (id: string) => Promise<unknown>;
  loadContainers: () => Promise<void>;
  reloadContainers?: boolean;
  actionPending: Ref<Map<string, Container>>;
  actionPendingLifecycleModes: Ref<Map<string, PendingActionLifecycleMode>>;
  actionPendingLifecycleObserved: Ref<Set<string>>;
  startPolling: (pendingKey: string) => void;
  selectedContainerId: string | undefined;
  activeDetailTab: string;
  refreshActionTabData: () => Promise<void>;
  successMessage?: string;
  staleMessage?: string;
  treatNoUpdateAsStale?: boolean;
  pendingLifecycleMode?: PendingActionLifecycleMode;
  t: TranslateFn;
}): Promise<boolean> {
  if (!args.containerActionsEnabled) {
    args.inputError.value = args.containerActionsDisabledReason;
    return false;
  }
  const containerId = args.containerId;
  if (!containerId || args.actionInProgress.value.has(args.actionKey)) {
    return false;
  }
  const next = new Map(args.actionInProgress.value);
  next.set(args.actionKey, args.kind);
  args.actionInProgress.value = next;
  args.inputError.value = null;
  const shouldReloadContainers = args.reloadContainers ?? true;
  const snapshot =
    args.containers.value.find((container) => container.id === containerId) ??
    args.containers.value.find((container) => container.name === args.name);
  try {
    const result = await runContainerUpdateRequest({
      request: () => args.action(containerId),
      onAccepted: async () => {
        if (args.pendingLifecycleMode === 'update') {
          markPendingActionState({
            actionPending: args.actionPending,
            actionPendingLifecycleModes: args.actionPendingLifecycleModes,
            actionPendingLifecycleObserved: args.actionPendingLifecycleObserved,
            startPolling: args.startPolling,
            pendingKey: args.pendingKey,
            snapshot,
            mode: 'update',
          });
        }
        if (shouldReloadContainers) {
          await args.loadContainers();
          const stillPresent = args.containers.value.find(
            (container) => container.id === containerId,
          );
          if (!stillPresent && snapshot) {
            markPendingActionState({
              actionPending: args.actionPending,
              actionPendingLifecycleModes: args.actionPendingLifecycleModes,
              actionPendingLifecycleObserved: args.actionPendingLifecycleObserved,
              startPolling: args.startPolling,
              pendingKey: args.pendingKey,
              snapshot,
              mode: args.pendingLifecycleMode ?? 'presence',
            });
          }
        }
        if (args.selectedContainerId === containerId && args.activeDetailTab === 'actions') {
          await args.refreshActionTabData();
        }
      },
      onStale: async () => {
        if (shouldReloadContainers) {
          await args.loadContainers();
        }
      },
      isStaleError: args.treatNoUpdateAsStale ? isStaleContainerUpdateError : undefined,
    });
    if (result === 'stale') {
      if (args.staleMessage) {
        const toast = useToast();
        toast.info(args.staleMessage);
      }
      return false;
    }
    if (args.successMessage) {
      const toast = useToast();
      toast.success(args.successMessage);
    }
    return true;
  } catch (e: unknown) {
    const msg =
      errorMessage(e, '') ||
      args.t('containerComponents.actionToasts.actionFailedDetail', { name: args.name });
    args.inputError.value = msg;
    const toast = useToast();
    toast.error(
      args.t('containerComponents.actionToasts.updateFailedTitle', { name: args.name }),
      msg,
    );
    if (shouldReloadContainers) {
      await args.loadContainers();
    }
    return false;
  } finally {
    const next = new Map(args.actionInProgress.value);
    next.delete(args.actionKey);
    args.actionInProgress.value = next;
  }
}

function getGroupUpdateTargets(args: {
  containerActionsEnabled: boolean;
  containerActionsDisabledReason: string;
  containers: Readonly<Ref<Container[]>>;
  resolveOperation: ResolveUpdateOperation;
  inputError: Ref<string | null>;
  actionInProgress: Ref<Map<string, ContainerActionKind>>;
  group: ContainerActionGroup;
  alreadyInProgressMessage: string;
}): Container[] {
  if (!args.containerActionsEnabled) {
    args.inputError.value = args.containerActionsDisabledReason;
    return [];
  }
  const updatableContainers = args.group.containers.filter((container) => {
    return (
      container.newTag &&
      container.bouncer !== 'blocked' &&
      !hasHardBlocker(container.updateEligibility)
    );
  });
  if (
    updatableContainers.some((container) => {
      const operation = args.resolveOperation(container);
      return (
        operation?.status === 'queued' ||
        operation?.status === 'in-progress' ||
        args.actionInProgress.value.has(container.id)
      );
    })
  ) {
    useToast().warning(args.alreadyInProgressMessage);
    return [];
  }
  return updatableContainers;
}

async function updateAllInGroupState(
  args: Parameters<typeof getGroupUpdateTargets>[0] & {
    actionPending: Ref<Map<string, Container>>;
    actionPendingLifecycleModes: Ref<Map<string, PendingActionLifecycleMode>>;
    actionPendingLifecycleObserved: Ref<Set<string>>;
    groupUpdateQueue: Ref<Set<string>>;
    startPolling: (pendingKey: string) => void;
    loadContainers: () => Promise<void>;
    captureBatch: (groupKey: string, frozenTotal: number) => void;
    clearBatch: (groupKey: string) => void;
    t: TranslateFn;
  },
  updatableContainers: Container[],
) {
  const frozenUpdateTargets = updatableContainers.map((container) => ({
    id: container.id,
    identityKey: container.identityKey,
    name: container.name,
  }));
  const groupContainerIds = frozenUpdateTargets.map((t) => t.id);
  const firstTargetActionKey = resolveContainerActionTargetKey(frozenUpdateTargets[0]!);
  const headActionInProgress = new Map(args.actionInProgress.value);
  headActionInProgress.set(firstTargetActionKey, 'update');
  args.actionInProgress.value = headActionInProgress;
  try {
    const response = await apiUpdateContainers(groupContainerIds);
    const acceptedTargetIds = response.accepted.map((accepted) => accepted.containerId);
    const acceptedTargetIdSet = new Set(acceptedTargetIds);

    const toast = useToast();
    for (const rejected of response.rejected) {
      if (isStaleContainerUpdateError(rejected.message)) {
        continue;
      }
      toast.error(
        args.t('containerComponents.actionToasts.groupUpdateRejected', {
          name: rejected.containerName,
          message: rejected.message,
        }),
      );
    }

    await args.loadContainers();
    const isMultiContainerBatch = acceptedTargetIds.length >= 2;
    const headTargetId = frozenUpdateTargets[0]!.id;
    const nextGroupUpdateQueue = new Set(args.groupUpdateQueue.value);
    for (const container of updatableContainers) {
      if (!acceptedTargetIdSet.has(container.id)) {
        continue;
      }
      markPendingActionState({
        actionPending: args.actionPending,
        actionPendingLifecycleModes: args.actionPendingLifecycleModes,
        actionPendingLifecycleObserved: args.actionPendingLifecycleObserved,
        startPolling: args.startPolling,
        pendingKey: container.id,
        snapshot: container,
        mode: 'update',
      });
      if (isMultiContainerBatch && container.id !== headTargetId) {
        // Mark containers waiting behind the batch head as queued right away:
        // a client-side signal so they render a "Queued" state immediately,
        // rather than looking stalled until their own operation is next
        // observed. It clears itself via prunePendingActionsState once that
        // container's pending action settles.
        nextGroupUpdateQueue.add(container.id);
      }
    }
    args.groupUpdateQueue.value = nextGroupUpdateQueue;
    if (isMultiContainerBatch) {
      args.captureBatch(args.group.key, acceptedTargetIds.length);
    } else {
      args.clearBatch(args.group.key);
    }
    if (acceptedTargetIds.length > 0) {
      toast.success(
        args.t(
          acceptedTargetIds.length === 1
            ? 'containersView.toast.queuedUpdateGroupSingle'
            : 'containersView.toast.queuedUpdateGroupMultiple',
          { count: acceptedTargetIds.length, group: args.group.key },
        ),
      );
    }
  } catch (error: unknown) {
    args.clearBatch(args.group.key);
    useToast().error(
      errorMessage(error, '') ||
        args.t('containerComponents.actionToasts.groupUpdateFailed', { name: args.group.key }),
    );
  } finally {
    const nextActionInProgress = new Map(args.actionInProgress.value);
    nextActionInProgress.delete(firstTargetActionKey);
    args.actionInProgress.value = nextActionInProgress;
  }
}

/**
 * Dispatches a selective bulk update (roadmap 6.1.1): the same head-tracked,
 * `apiUpdateContainers`-backed flow as `updateAllInGroupState`, but over an
 * arbitrary, already-planned `targets` list instead of a dependency group,
 * and with no batch tracking (there is no group key to key a batch by).
 */
async function runBulkUpdateState(args: {
  containerActionsEnabled: boolean;
  containerActionsDisabledReason: string;
  containers: Readonly<Ref<Container[]>>;
  resolveOperation: ResolveUpdateOperation;
  inputError: Ref<string | null>;
  actionInProgress: Ref<Map<string, ContainerActionKind>>;
  actionPending: Ref<Map<string, Container>>;
  actionPendingLifecycleModes: Ref<Map<string, PendingActionLifecycleMode>>;
  actionPendingLifecycleObserved: Ref<Set<string>>;
  groupUpdateQueue: Ref<Set<string>>;
  startPolling: (pendingKey: string) => void;
  targets: Container[];
  loadContainers: () => Promise<void>;
  t: TranslateFn;
}) {
  // c8 ignore next 4: confirmBulkUpdate already bails before opening the
  // confirm dialog; this stays as a defensive re-check for the window
  // between opening the dialog and the user clicking accept, where a
  // reactive containerActionsEnabled could flip in between.
  /* c8 ignore next 4 */
  if (!args.containerActionsEnabled) {
    args.inputError.value = args.containerActionsDisabledReason;
    return;
  }
  // The plan resolved eligibility an instant ago; if any target has since
  // started (or was already mid-flight), abort the whole batch with a
  // warning rather than silently dispatching a subset the user didn't see
  // confirmed. Mirrors updateAllInGroupState's same three-way check.
  if (
    args.targets.some((container) => {
      const operation = args.resolveOperation(container);
      return (
        operation?.status === 'queued' ||
        operation?.status === 'in-progress' ||
        args.actionInProgress.value.has(container.id)
      );
    })
  ) {
    useToast().warning(args.t('containersView.toast.updateAlreadyInProgress'));
    return;
  }
  const frozenUpdateTargets = args.targets.map((container) => ({
    id: container.id,
    identityKey: container.identityKey,
    name: container.name,
  }));
  // c8 ignore next 3: confirmBulkUpdate only calls this with a non-empty
  // plan.dispatch (formatBulkUpdateConfirm disables accept at count === 0),
  // and withStaleParents only ever adds to dispatch, never empties it. Kept
  // as a defensive guard against an empty targets list from any future caller.
  /* c8 ignore next 3 */
  if (frozenUpdateTargets.length === 0) {
    return;
  }
  const targetIds = frozenUpdateTargets.map((target) => target.id);
  const firstTargetActionKey = resolveContainerActionTargetKey(frozenUpdateTargets[0]!);
  const headActionInProgress = new Map(args.actionInProgress.value);
  headActionInProgress.set(firstTargetActionKey, 'update');
  args.actionInProgress.value = headActionInProgress;
  try {
    const response = await apiUpdateContainers(targetIds);
    const acceptedTargetIds = response.accepted.map((accepted) => accepted.containerId);
    const acceptedTargetIdSet = new Set(acceptedTargetIds);

    const toast = useToast();
    for (const rejected of response.rejected) {
      if (isStaleContainerUpdateError(rejected.message)) {
        continue;
      }
      toast.error(
        args.t('containerComponents.actionToasts.groupUpdateRejected', {
          name: rejected.containerName,
          message: rejected.message,
        }),
      );
    }

    await args.loadContainers();
    // The head is the first ACCEPTED target in request order, not simply
    // frozenUpdateTargets[0]: if the first requested target was itself
    // rejected, frozenUpdateTargets[0] never appears in acceptedTargetIdSet,
    // so nothing would ever match "the head" and every accepted target would
    // render queued.
    const headTargetId = targetIds.find((id) => acceptedTargetIdSet.has(id));
    const nextGroupUpdateQueue = new Set(args.groupUpdateQueue.value);
    for (const container of args.targets) {
      if (!acceptedTargetIdSet.has(container.id)) {
        continue;
      }
      markPendingActionState({
        actionPending: args.actionPending,
        actionPendingLifecycleModes: args.actionPendingLifecycleModes,
        actionPendingLifecycleObserved: args.actionPendingLifecycleObserved,
        startPolling: args.startPolling,
        pendingKey: container.id,
        snapshot: container,
        mode: 'update',
      });
      if (container.id !== headTargetId) {
        // Mark containers waiting behind the batch head as queued right away:
        // a client-side signal so they render a "Queued" state immediately,
        // rather than looking stalled until their own operation is next
        // observed. It clears itself via prunePendingActionsState once that
        // container's pending action settles. A lone accepted target is its
        // own head, so it is never marked.
        nextGroupUpdateQueue.add(container.id);
      }
    }
    args.groupUpdateQueue.value = nextGroupUpdateQueue;
    if (acceptedTargetIds.length > 0) {
      toast.success(
        args.t('containerComponents.confirmDialogs.bulkUpdate.successMessage', {
          count: acceptedTargetIds.length,
        }),
      );
    }
  } catch (error: unknown) {
    useToast().error(
      errorMessage(error, '') ||
        (frozenUpdateTargets.length === 1
          ? args.t('containerComponents.actionToasts.groupUpdateFailed', {
              name: frozenUpdateTargets[0]!.name,
            })
          : args.t('containersView.toast.batchFailedNoGroup', {
              count: frozenUpdateTargets.length,
            })),
    );
  } finally {
    const nextActionInProgress = new Map(args.actionInProgress.value);
    nextActionInProgress.delete(firstTargetActionKey);
    args.actionInProgress.value = nextActionInProgress;
  }
}

async function deleteContainerState(args: {
  containerActionsEnabled: boolean;
  containerActionsDisabledReason: string;
  containerId?: string;
  actionKey: string;
  name: string;
  skipKey: string;
  actionInProgress: Ref<Map<string, ContainerActionKind>>;
  inputError: Ref<string | null>;
  skippedUpdates: Ref<Set<string>>;
  selectedContainerId: string | undefined;
  closeFullPage: () => void;
  closePanel: () => void;
  loadContainers: () => Promise<void>;
  t: TranslateFn;
}): Promise<boolean> {
  if (!args.containerActionsEnabled) {
    args.inputError.value = args.containerActionsDisabledReason;
    return false;
  }
  const containerId = args.containerId;
  if (!containerId || args.actionInProgress.value.has(args.actionKey)) {
    return false;
  }
  const next = new Map(args.actionInProgress.value);
  next.set(args.actionKey, 'delete');
  args.actionInProgress.value = next;
  try {
    await apiDeleteContainer(containerId);
    args.skippedUpdates.value.delete(args.skipKey);
    if (args.selectedContainerId === containerId) {
      args.closeFullPage();
      args.closePanel();
    }
    await args.loadContainers();
    const toast = useToast();
    toast.success(args.t('containerComponents.actionToasts.deleted', { name: args.name }));
    return true;
  } catch (e: unknown) {
    const msg = errorMessage(
      e,
      args.t('containerComponents.actionToasts.deleteFailedDetail', { name: args.name }),
    );
    args.inputError.value = msg;
    const toast = useToast();
    toast.error(
      args.t('containerComponents.actionToasts.deleteFailedTitle', { name: args.name }),
      msg,
    );
    return false;
  } finally {
    const next = new Map(args.actionInProgress.value);
    next.delete(args.actionKey);
    args.actionInProgress.value = next;
  }
}

/**
 * Runs the actual bulk dependency-group update once the user accepts the
 * chain-preview confirm dialog (#219). Kept as a standalone function (rather
 * than inline in the confirm handler) so it can be unit tested directly like
 * updateAllInGroupState/deleteContainerState.
 *
 * `expectedContainerIds` is the exact container id set the confirm dialog
 * previewed — forwarded so the backend can refuse (409) to run against a
 * chain that changed shape between preview and confirm, rather than
 * silently updating a different set of containers than the ones the user
 * saw and accepted.
 */
async function runDependencyGroupUpdateState(args: {
  rootId: string;
  name: string;
  expectedContainerIds: string[];
  loadContainers: () => Promise<void>;
  t: TranslateFn;
}) {
  const toast = useToast();
  try {
    const response = await apiUpdateDependencyGroup(args.rootId, args.expectedContainerIds);
    // Mirrors updateAllInGroupState's rejected-entry handling for the same
    // {accepted, rejected} shape (PR #681 review #8): a 200 response can
    // still carry per-container rejections (e.g. one chain member's own
    // update raced and is no longer available), so success is never assumed
    // just because the HTTP call resolved.
    for (const rejected of response.rejected) {
      if (isStaleContainerUpdateError(rejected.message)) {
        continue;
      }
      toast.error(
        args.t('containerComponents.actionToasts.groupUpdateRejected', {
          name: rejected.containerName,
          message: rejected.message,
        }),
      );
    }
    if (response.accepted.length > 0) {
      toast.success(
        args.t('containerComponents.confirmDialogs.dependencyGroup.successMessage', {
          name: args.name,
        }),
      );
    }
    await args.loadContainers();
  } catch (e: unknown) {
    if (e instanceof ApiError && e.status === 409) {
      toast.error(
        args.t('containerComponents.confirmDialogs.dependencyGroup.staleChainTitle'),
        args.t('containerComponents.confirmDialogs.dependencyGroup.staleChainDetail', {
          name: args.name,
        }),
      );
      return;
    }
    const msg = errorMessage(
      e,
      args.t('containerComponents.confirmDialogs.dependencyGroup.failedDetail', {
        name: args.name,
      }),
    );
    toast.error(args.t('containerComponents.confirmDialogs.dependencyGroup.failedTitle'), msg);
  }
}

/**
 * Fetches the dependency-chain preview for `target` and opens a confirm
 * dialog listing the resolved update waves (#219). Calling
 * previewUpdateChain/updateDependencyGroup here — the exact same pair the
 * backend's own preview and dispatch endpoints share — is what keeps the
 * dialog's wave list from ever drifting out of sync with what actually runs.
 */
async function confirmDependencyGroupUpdateState(args: {
  containerActionsEnabled: boolean;
  containerActionsDisabledReason: string;
  target: ContainerActionTarget;
  /** Ids the list currently shows. Chain members outside it are labelled in the dialog. */
  shownIds?: ReadonlySet<string>;
  containerIdMap: Record<string, string>;
  inputError: Ref<string | null>;
  dependencyPreviewLoading: Ref<boolean>;
  confirm: ReturnType<typeof useConfirmDialog>;
  loadContainers: () => Promise<void>;
  t: TranslateFn;
}) {
  if (!args.containerActionsEnabled) {
    args.inputError.value = args.containerActionsDisabledReason;
    return;
  }
  const { containerId, name } = resolveContainerActionTarget(args.target, args.containerIdMap);
  if (!containerId) {
    return;
  }

  args.dependencyPreviewLoading.value = true;
  try {
    const preview = await apiPreviewUpdateChain(containerId);
    const totalContainers = preview.waves.reduce((sum, wave) => sum + wave.containers.length, 0);
    // The exact container id set being previewed, forwarded as
    // expectedContainerIds so the backend can bind the eventual update to
    // this same chain rather than whatever it happens to be at accept time.
    const expectedContainerIds = preview.waves.flatMap((wave) => wave.containers.map((c) => c.id));
    // The backend only runs the whole connected chain (expectedContainerIds
    // must match it exactly), so a member hidden by the current filter can't
    // be left out. Name it in the dialog instead of updating it unannounced.
    let hiddenCount = 0;
    // Only a chain with an edge across hosts needs the host named; with the
    // feature off the API sends no edges, so labels stay as they were.
    const spansHosts = preview.edges?.some((edge) => edge.crossHost === true) ?? false;
    const waveList = preview.waves
      .map((wave, index) => {
        const names = wave.containers
          .map((c) => {
            let label = c.name;
            if (spansHosts) {
              label += ` @ ${c.agent ?? args.t('containerComponents.dependencyGraph.controllerHost')}`;
            }
            if (c.actionKind === 'restart') {
              label += ' (restart)';
            }
            if (args.shownIds && !args.shownIds.has(c.id)) {
              hiddenCount += 1;
              label += ` (${args.t('containerComponents.confirmDialogs.dependencyGroup.hiddenMarker')})`;
            }
            return label;
          })
          .join(', ');
        return `${index + 1}. ${names}`;
      })
      .join('\n');

    let message =
      totalContainers > 1
        ? args.t('containerComponents.confirmDialogs.dependencyGroup.message', {
            name,
            count: totalContainers - 1,
          })
        : args.t('containerComponents.confirmDialogs.dependencyGroup.messageSingle', { name });
    if (waveList) {
      message += args.t('containerComponents.confirmDialogs.dependencyGroup.waveList', {
        list: waveList,
      });
    }
    if (hiddenCount > 0) {
      // The separator lives here, not in the catalog: vue-i18n trims each plural branch.
      message += `\n\n${args.t('containerComponents.confirmDialogs.dependencyGroup.hiddenNote', {
        count: hiddenCount,
      })}`;
    }
    if (preview.warnings.cycles.length > 0) {
      message += args.t('containerComponents.confirmDialogs.dependencyGroup.cycleWarning', {
        cycles: preview.warnings.cycles.map((cycle) => cycle.join(' → ')).join('; '),
      });
    }
    if (preview.warnings.unresolved.length > 0) {
      message += args.t('containerComponents.confirmDialogs.dependencyGroup.unresolvedWarning');
    }
    const ambiguous = preview.warnings.ambiguous ?? [];
    if (ambiguous.length > 0) {
      message += args.t('containerComponents.confirmDialogs.dependencyGroup.ambiguousWarning', {
        targets: ambiguous.map((entry) => entry.target).join(', '),
      });
    }

    args.confirm.require({
      header: args.t('containerComponents.confirmDialogs.dependencyGroup.header'),
      message,
      rejectLabel: args.t('containerComponents.confirmDialogs.cancel'),
      acceptLabel: args.t('containerComponents.confirmDialogs.dependencyGroup.acceptLabel'),
      severity: 'warn',
      accept: () =>
        runDependencyGroupUpdateState({
          rootId: containerId,
          name,
          expectedContainerIds,
          loadContainers: args.loadContainers,
          t: args.t,
        }),
    });
  } catch (e: unknown) {
    const msg = errorMessage(
      e,
      args.t('containerComponents.confirmDialogs.dependencyGroup.previewFailedDetail', { name }),
    );
    args.inputError.value = msg;
    const toast = useToast();
    toast.error(
      args.t('containerComponents.confirmDialogs.dependencyGroup.previewFailedTitle'),
      msg,
    );
  } finally {
    args.dependencyPreviewLoading.value = false;
  }
}

function stopPendingActionsPollingState(
  pendingActionsPollTimer: Ref<ReturnType<typeof setTimeout> | null>,
  pendingActionsPollIntervalMs: Ref<number>,
) {
  // clearTimeout ignores undefined, so an idle (null) timer needs no branch.
  clearTimeout(pendingActionsPollTimer.value ?? undefined);
  pendingActionsPollTimer.value = null;
  pendingActionsPollIntervalMs.value = PENDING_ACTIONS_POLL_INTERVAL_MS;
}

function clearPendingActionState(args: {
  actionPending: Ref<Map<string, Container>>;
  actionPendingStartTimes: Ref<Map<string, number>>;
  actionPendingLifecycleModes: Ref<Map<string, PendingActionLifecycleMode>>;
  actionPendingLifecycleObserved: Ref<Set<string>>;
  groupUpdateQueue: Ref<Set<string>>;
  pendingKey: string;
}) {
  args.actionPending.value.delete(args.pendingKey);
  args.actionPendingStartTimes.value.delete(args.pendingKey);
  args.actionPendingLifecycleModes.value.delete(args.pendingKey);
  const nextObserved = new Set(args.actionPendingLifecycleObserved.value);
  nextObserved.delete(args.pendingKey);
  args.actionPendingLifecycleObserved.value = nextObserved;
  if (args.groupUpdateQueue.value.has(args.pendingKey)) {
    const nextQueue = new Set(args.groupUpdateQueue.value);
    nextQueue.delete(args.pendingKey);
    args.groupUpdateQueue.value = nextQueue;
  }
}

export function isPendingUpdateSettled(args: {
  pendingKey: string;
  now: number;
  startTime: number;
  liveContainer?: Container;
  snapshot?: Container;
  actionPendingLifecycleObserved: Ref<Set<string>>;
  resolveOperation: ResolveUpdateOperation;
}) {
  const liveOperationStatus = args.liveContainer
    ? args.resolveOperation(args.liveContainer)?.status
    : undefined;
  const expectedStatus = args.snapshot?.status ?? args.liveContainer?.status;
  const observedLifecycleSignal =
    !args.liveContainer ||
    liveOperationStatus === 'in-progress' ||
    liveOperationStatus === 'queued' ||
    args.liveContainer.status !== expectedStatus;
  if (observedLifecycleSignal) {
    const nextObserved = new Set(args.actionPendingLifecycleObserved.value);
    nextObserved.add(args.pendingKey);
    args.actionPendingLifecycleObserved.value = nextObserved;
  }

  if (!args.liveContainer) {
    return false;
  }

  if (liveOperationStatus === 'in-progress' || liveOperationStatus === 'queued') {
    return false;
  }

  if (args.liveContainer.status !== expectedStatus) {
    return false;
  }

  return (
    args.actionPendingLifecycleObserved.value.has(args.pendingKey) ||
    args.now - args.startTime >= PENDING_UPDATE_GRACE_MS
  );
}

export function prunePendingActionsState(args: {
  now: number;
  containers: Readonly<Ref<Container[]>>;
  actionPending: Ref<Map<string, Container>>;
  actionPendingStartTimes: Ref<Map<string, number>>;
  actionPendingLifecycleModes: Ref<Map<string, PendingActionLifecycleMode>>;
  actionPendingLifecycleObserved: Ref<Set<string>>;
  groupUpdateQueue: Ref<Set<string>>;
  pollTimeout: number;
  stopPendingActionsPolling: () => void;
  resolveOperation: ResolveUpdateOperation;
}) {
  const liveContainersByActionKey = new Map<string, Container>();
  const liveContainersByIdentityKey = new Map<string, Container>();

  for (const container of args.containers.value) {
    const actionKey = getContainerActionKey(container);
    if (actionKey) {
      liveContainersByActionKey.set(actionKey, container);
    }
    // An empty identity key is stored too, but the lookup below skips empty keys.
    liveContainersByIdentityKey.set(getContainerActionIdentityKey(container), container);
  }

  for (const [pendingKey, startTime] of args.actionPendingStartTimes.value.entries()) {
    const snapshot = args.actionPending.value.get(pendingKey);
    const snapshotIdentityKey = snapshot ? getContainerActionIdentityKey(snapshot) : undefined;
    const liveContainer =
      liveContainersByActionKey.get(pendingKey) ??
      (snapshotIdentityKey ? liveContainersByIdentityKey.get(snapshotIdentityKey) : undefined);
    const pendingMode = args.actionPendingLifecycleModes.value.get(pendingKey);
    const timedOut = args.now - startTime >= args.pollTimeout;
    const settled =
      pendingMode === 'update'
        ? isPendingUpdateSettled({
            pendingKey,
            now: args.now,
            startTime,
            liveContainer,
            snapshot,
            actionPendingLifecycleObserved: args.actionPendingLifecycleObserved,
            resolveOperation: args.resolveOperation,
          })
        : Boolean(liveContainer);

    if (timedOut || settled) {
      clearPendingActionState({
        actionPending: args.actionPending,
        actionPendingStartTimes: args.actionPendingStartTimes,
        actionPendingLifecycleModes: args.actionPendingLifecycleModes,
        actionPendingLifecycleObserved: args.actionPendingLifecycleObserved,
        groupUpdateQueue: args.groupUpdateQueue,
        pendingKey,
      });
    }
  }
  if (args.actionPending.value.size === 0) {
    args.stopPendingActionsPolling();
  }
}

export async function pollPendingActionsState(args: {
  pendingActionsPollInFlight: Ref<boolean>;
  loadContainers: () => Promise<void>;
  prunePendingActions: (now: number) => void;
}) {
  if (args.pendingActionsPollInFlight.value) {
    return;
  }
  args.pendingActionsPollInFlight.value = true;
  try {
    // containers.value is now kept fresh by granular SSE patches
    // (applyContainerPatch + applyOperationPatch). prunePendingActions walks
    // the current in-memory list to settle/time-out pending actions — no
    // GET /api/v1/containers needed each tick. loadContainers remains on args
    // for back-compat with callers that may wire it, but is no longer called
    // from the happy-path poll.
    args.prunePendingActions(Date.now());
  } finally {
    args.pendingActionsPollInFlight.value = false;
  }
}

function startPollingState(args: {
  pendingKey: string;
  actionPending: Ref<Map<string, Container>>;
  actionPendingStartTimes: Ref<Map<string, number>>;
  pendingActionsPollTimer: Ref<ReturnType<typeof setTimeout> | null>;
  pendingActionsPollIntervalMs: Ref<number>;
  initialPollInterval: number;
  maxPollInterval: number;
  pollBackoffFactor: number;
  pollPendingActions: () => Promise<void>;
}) {
  if (!args.actionPendingStartTimes.value.has(args.pendingKey)) {
    args.actionPendingStartTimes.value.set(args.pendingKey, Date.now());
  }
  if (args.pendingActionsPollTimer.value) {
    return;
  }
  args.pendingActionsPollIntervalMs.value = args.initialPollInterval;
  schedulePendingActionsPoll(args);
}

function schedulePendingActionsPoll(args: {
  actionPending: Ref<Map<string, Container>>;
  pendingActionsPollTimer: Ref<ReturnType<typeof setTimeout> | null>;
  pendingActionsPollIntervalMs: Ref<number>;
  initialPollInterval: number;
  maxPollInterval: number;
  pollBackoffFactor: number;
  pollPendingActions: () => Promise<void>;
}) {
  args.pendingActionsPollTimer.value = setTimeout(() => {
    args.pendingActionsPollTimer.value = null;
    void args.pollPendingActions();
    if (args.actionPending.value.size === 0) {
      args.pendingActionsPollIntervalMs.value = args.initialPollInterval;
      return;
    }
    args.pendingActionsPollIntervalMs.value = Math.min(
      args.pendingActionsPollIntervalMs.value * args.pollBackoffFactor,
      args.maxPollInterval,
    );
    schedulePendingActionsPoll(args);
  }, args.pendingActionsPollIntervalMs.value);
}

/**
 * Builds the child-before-parent warning suffix + acceptLabel override for
 * per-row and stack update confirmations (#219).
 *
 * A transitive parent is "stale" when it is not part of this dispatch (a
 * one-container dispatch by default) AND already has a
 * pending update of its own — updating the child now would leave it running
 * against a parent that is about to change underneath it.
 */
function buildStaleParentsWarning(args: {
  adjacency: DependencyAdjacency;
  containerId: string | undefined;
  dispatchIds?: ReadonlySet<string>;
  name: string;
  containers: Container[];
  t: TranslateFn;
}): { suffix: string; acceptLabel?: string } {
  // A missing id has no adjacency entry, so it finds no parents and yields an
  // empty suffix. The container itself is never reported as its own parent, so
  // the default dispatch set needs no entry for it.
  const staleParents = findStaleParents({
    adjacency: args.adjacency,
    containerId: args.containerId as string,
    dispatchIds: args.dispatchIds ?? new Set<string>(),
    hasPendingUpdate: (id) => {
      const container = args.containers.find((c) => c.id === id);
      return container ? Boolean(container.newTag) : undefined;
    },
  });
  if (staleParents.length === 0) {
    return { suffix: '' };
  }
  const { names, overflow } = formatStaleParentNames(staleParents);
  let suffix = `\n\n${args.t('containerComponents.dependencyGraph.staleParentsWarning', {
    name: args.name,
    parents: names,
    count: staleParents.length,
  })}`;
  if (overflow > 0) {
    suffix += ` ${args.t('containerComponents.dependencyGraph.staleParentsOverflow', {
      count: overflow,
    })}`;
  }
  return {
    suffix,
    acceptLabel: args.t('containerComponents.dependencyGraph.staleParentsAccept'),
  };
}

/**
 * Builds the "dependents are not updated with this" note for a single
 * container's Update confirmation (#219). A single update never cascades to
 * the containers that depend on it, so listing them tells the user what is
 * left behind and points at the chain update that covers them.
 */
function buildDependentsNote(args: {
  adjacency: DependencyAdjacency;
  containerId: string | undefined;
  name: string;
  t: TranslateFn;
}): string {
  // A missing id has no adjacency entry, so it has no dependents.
  const dependentIds = [...collectTransitiveChildIds(args.adjacency, args.containerId as string)];
  if (dependentIds.length === 0) {
    return '';
  }
  const { names, overflow } = formatStaleParentNames(
    dependentIds.map((id) => {
      const node = args.adjacency.nodeById.get(id);
      return { id, name: node?.displayName || node?.name || id };
    }),
  );
  let note = `\n\n${args.t('containerComponents.dependencyGraph.dependentsNote', {
    name: args.name,
    dependents: names,
    count: dependentIds.length,
  })}`;
  if (overflow > 0) {
    note += ` ${args.t('containerComponents.dependencyGraph.staleParentsOverflow', {
      count: overflow,
    })}`;
  }
  return note;
}

function createConfirmHandlers(args: {
  confirm: ReturnType<typeof useConfirmDialog>;
  containerIdMap: Readonly<Ref<Record<string, string>>>;
  containers: Readonly<Ref<Container[]>>;
  executeAction: (
    target: ContainerActionTarget,
    action: (id: string) => Promise<unknown>,
    options?: {
      kind?: ContainerActionKind;
      containerId?: string;
      reloadContainers?: boolean;
      successMessage?: string;
      staleMessage?: string;
      treatNoUpdateAsStale?: boolean;
      pendingLifecycleMode?: PendingActionLifecycleMode;
    },
  ) => Promise<boolean>;
  forceUpdate: (target: ContainerActionTarget) => Promise<void>;
  deleteContainer: (target: ContainerActionTarget) => Promise<boolean>;
  clearPolicySelected: () => Promise<void>;
  selectedContainer: Readonly<Ref<Container | null | undefined>>;
  rollbackToBackup: (backupId?: string) => Promise<void>;
  updateMode: Readonly<Ref<UpdateMode>>;
  t: TranslateFn;
}) {
  const { adjacency } = useDependencyGraph();

  function confirmStop(target: ContainerActionTarget) {
    const name = typeof target === 'string' ? target : target.name;
    args.confirm.require({
      header: args.t('containerComponents.confirmDialogs.stop.header'),
      message: args.t('containerComponents.confirmDialogs.stop.message', { name }),
      rejectLabel: args.t('containerComponents.confirmDialogs.cancel'),
      acceptLabel: args.t('containerComponents.confirmDialogs.stop.acceptLabel'),
      severity: 'danger',
      accept: () =>
        args.executeAction(target, apiStopContainer, {
          kind: 'lifecycle',
          successMessage: args.t('containerComponents.confirmDialogs.stop.successMessage', {
            name,
          }),
        }) as unknown as Promise<void>,
    });
  }

  function confirmRestart(target: ContainerActionTarget) {
    const name = typeof target === 'string' ? target : target.name;
    args.confirm.require({
      header: args.t('containerComponents.confirmDialogs.restart.header'),
      message: args.t('containerComponents.confirmDialogs.restart.message', { name }),
      rejectLabel: args.t('containerComponents.confirmDialogs.cancel'),
      acceptLabel: args.t('containerComponents.confirmDialogs.restart.acceptLabel'),
      severity: 'warn',
      accept: () =>
        args.executeAction(target, apiRestartContainer, {
          kind: 'lifecycle',
          successMessage: args.t('containerComponents.confirmDialogs.restart.successMessage', {
            name,
          }),
        }) as unknown as Promise<void>,
    });
  }

  function confirmForceUpdate(target: ContainerActionTarget) {
    if (args.updateMode.value === 'notify') {
      useToast().warning(args.t('containerComponents.updateStatus.summary.notify'));
      return;
    }
    const name = typeof target === 'string' ? target : target.name;
    const { containerId } = resolveContainerActionTarget(target, args.containerIdMap.value);
    const staleParents = buildStaleParentsWarning({
      adjacency: adjacency.value,
      containerId,
      name,
      containers: args.containers.value,
      t: args.t,
    });
    args.confirm.require({
      header: args.t('containerComponents.confirmDialogs.forceUpdate.header'),
      ...(args.containers.value.some(
        (item) => item.id === containerId && item.details?.gpuVendors?.length,
      )
        ? { gpuContainerId: containerId }
        : {}),
      message: `${args.t('containerComponents.confirmDialogs.forceUpdate.message', { name })}${staleParents.suffix}`,
      rejectLabel: args.t('containerComponents.confirmDialogs.cancel'),
      acceptLabel:
        staleParents.acceptLabel ??
        args.t('containerComponents.confirmDialogs.forceUpdate.acceptLabel'),
      severity: 'warn',
      accept: () => args.forceUpdate(target),
    });
  }

  function confirmUpdate(target: ContainerActionTarget) {
    if (args.updateMode.value === 'notify') {
      useToast().warning(args.t('containerComponents.updateStatus.summary.notify'));
      return;
    }
    const name = typeof target === 'string' ? target : target.name;
    const container = args.selectedContainer.value;
    // Prefer the explicit target's eligibility (from the row) over the side-panel's
    // selected-container view, which can be a different container when the user clicks
    // Update from a row in a non-selected stack.
    const eligibility =
      typeof target === 'object' && target
        ? target.updateEligibility
        : container?.updateEligibility;
    const hardBlocker = getPrimaryHardBlocker(eligibility);
    if (hardBlocker) {
      useToast().warning(hardBlocker.message);
      return;
    }

    let message = args.t('containerComponents.confirmDialogs.update.messageLatest', { name });
    if (container && container.currentTag && container.newTag) {
      const isTagChange = container.updateKind !== 'digest';
      if (isTagChange) {
        const kind = container.updateKind ? ` (${container.updateKind})` : '';
        message = args.t('containerComponents.confirmDialogs.update.messageTagChange', {
          name,
          currentTag: container.currentTag,
          newTag: container.newTag,
          kind,
        });
      } else {
        message = args.t('containerComponents.confirmDialogs.update.messageDigestChange', {
          name,
          currentTag: container.currentTag,
        });
      }
    }

    // Surface soft blockers so the user knows they're overriding a policy gate
    // (snooze, threshold, maturity, skip-tag/digest). trigger-not-included/excluded
    // became hard in v1.7.0 (spec-6.0.1-action-policy.md slice 6) and no longer reach
    // here — the Update button is locked for those instead. See DEPRECATIONS.md.
    const softBlockers = getSoftBlockers(eligibility);
    if (softBlockers.length > 0) {
      const list = softBlockers.map((b) => `• ${b.message}`).join('\n');
      message = `${message}${args.t('containerComponents.confirmDialogs.update.softBlockerSuffix', { list })}`;
    }

    const { containerId } = resolveContainerActionTarget(target, args.containerIdMap.value);
    const staleParents = buildStaleParentsWarning({
      adjacency: adjacency.value,
      containerId,
      name,
      containers: args.containers.value,
      t: args.t,
    });
    message = `${message}${staleParents.suffix}${buildDependentsNote({
      adjacency: adjacency.value,
      containerId,
      name,
      t: args.t,
    })}`;

    args.confirm.require({
      header: args.t('containerComponents.confirmDialogs.update.header'),
      ...(args.containers.value.some(
        (item) => item.id === containerId && item.details?.gpuVendors?.length,
      )
        ? { gpuContainerId: containerId }
        : {}),
      message,
      rejectLabel: args.t('containerComponents.confirmDialogs.cancel'),
      acceptLabel:
        staleParents.acceptLabel ??
        (softBlockers.length > 0
          ? args.t('containerComponents.confirmDialogs.update.acceptLabelOverride')
          : args.t('containerComponents.confirmDialogs.update.acceptLabel')),
      severity: 'warn',
      link:
        softBlockers.length > 0
          ? {
              href: ELIGIBILITY_DOCS,
              label: args.t('containerComponents.confirmDialogs.update.softBlockerLearnMore'),
            }
          : undefined,
      accept: () =>
        args.executeAction(target, apiUpdateContainer, {
          kind: 'update',
          successMessage: getContainerUpdateStartedMessage(name, args.t),
          treatNoUpdateAsStale: true,
          pendingLifecycleMode: 'update',
        }) as unknown as Promise<void>,
    });
  }

  function confirmDelete(target: ContainerActionTarget) {
    const name = typeof target === 'string' ? target : target.name;
    args.confirm.require({
      header: args.t('containerComponents.confirmDialogs.delete.header'),
      message: args.t('containerComponents.confirmDialogs.delete.message', { name }),
      rejectLabel: args.t('containerComponents.confirmDialogs.cancel'),
      acceptLabel: args.t('containerComponents.confirmDialogs.delete.acceptLabel'),
      severity: 'danger',
      accept: () => args.deleteContainer(target) as unknown as Promise<void>,
    });
  }

  function confirmClearPolicy() {
    const containerName = args.selectedContainer.value?.name;
    if (!containerName) {
      return;
    }
    args.confirm.require({
      header: args.t('containerComponents.confirmDialogs.clearPolicy.header'),
      message: args.t('containerComponents.confirmDialogs.clearPolicy.message', {
        name: containerName,
      }),
      rejectLabel: args.t('containerComponents.confirmDialogs.cancel'),
      acceptLabel: args.t('containerComponents.confirmDialogs.clearPolicy.acceptLabel'),
      severity: 'warn',
      accept: () => args.clearPolicySelected(),
    });
  }

  function confirmRollback(backupId?: string) {
    const containerName = args.selectedContainer.value?.name;
    if (!containerName) {
      return;
    }
    args.confirm.require({
      header: args.t('containerComponents.confirmDialogs.rollback.header'),
      message: backupId
        ? args.t('containerComponents.confirmDialogs.rollback.messageSelected', {
            name: containerName,
          })
        : args.t('containerComponents.confirmDialogs.rollback.messageLatest', {
            name: containerName,
          }),
      rejectLabel: args.t('containerComponents.confirmDialogs.cancel'),
      acceptLabel: args.t('containerComponents.confirmDialogs.rollback.acceptLabel'),
      severity: 'danger',
      accept: () => args.rollbackToBackup(backupId),
    });
  }

  return {
    confirmClearPolicy,
    confirmDelete,
    confirmForceUpdate,
    confirmRestart,
    confirmRollback,
    confirmStop,
    confirmUpdate,
  };
}

function createContainerActionHandlers(args: {
  executeAction: (
    target: ContainerActionTarget,
    action: (id: string) => Promise<unknown>,
    options?: {
      kind?: ContainerActionKind;
      containerId?: string;
      reloadContainers?: boolean;
      successMessage?: string;
      staleMessage?: string;
      treatNoUpdateAsStale?: boolean;
      pendingLifecycleMode?: PendingActionLifecycleMode;
    },
  ) => Promise<boolean>;
  applyPolicy: (
    target: ContainerActionTarget,
    action: string,
    payload: Record<string, unknown>,
    message: string,
  ) => Promise<boolean>;
  skippedUpdates: Ref<Set<string>>;
  selectedContainer: Readonly<Ref<Container | null | undefined>>;
  activeDetailTab: Readonly<Ref<string>>;
  refreshActionTabData: () => Promise<void>;
  containerIdMap: Readonly<Ref<Record<string, string>>>;
  containers: Readonly<Ref<Container[]>>;
  containerActionsEnabled: Readonly<Ref<boolean>>;
  containerActionsDisabledReason: Readonly<Ref<string>>;
  inputError: Ref<string | null>;
  markScanStarted: (containerId: string | undefined) => void;
  markScanCompleted: (containerId: string | undefined) => void;
  recheckingContainerId: Ref<string | null>;
  t: TranslateFn;
}) {
  async function startContainer(target: ContainerActionTarget) {
    const name = typeof target === 'string' ? target : target.name;
    await args.executeAction(target, apiStartContainer, {
      kind: 'lifecycle',
      successMessage: args.t('containerComponents.actionToasts.started', { name }),
    });
  }

  async function updateContainer(target: ContainerActionTarget) {
    const name = typeof target === 'string' ? target : target.name;
    await args.executeAction(target, apiUpdateContainer, {
      kind: 'update',
      successMessage: getContainerUpdateStartedMessage(name, args.t),
      staleMessage: getContainerAlreadyUpToDateMessage(name, args.t),
      treatNoUpdateAsStale: true,
      pendingLifecycleMode: 'update',
    });
  }

  async function scanContainer(target: ContainerActionTarget) {
    if (!args.containerActionsEnabled.value) {
      args.inputError.value = args.containerActionsDisabledReason.value;
      return;
    }
    const { containerId, name } = resolveContainerActionTarget(target, args.containerIdMap.value);
    if (!containerId) {
      return;
    }
    // Anchor the per-row Scanning chip to this container immediately and let
    // the SSE dd:scan-completed event (or the safety timeout) clear it. We
    // intentionally do NOT clear it in the HTTP finally — the response and
    // the completion event arrive together when the backend finishes scanning,
    // but driving the lifecycle from SSE keeps the row spinner correctly
    // anchored even when scheduled scans (no HTTP click) start the work.
    args.markScanStarted(containerId);
    args.inputError.value = null;
    const previousFailureAt = args.containers.value.find(
      (container) => container.id === containerId,
    )?.securityScanLastFailureAt;
    const reportFailure = (msg: string) => {
      args.inputError.value = msg;
      useToast().error(args.t('containerComponents.actionToasts.scanFailedTitle', { name }), msg);
    };
    const fallbackDetail = () =>
      args.t('containerComponents.actionToasts.scanFailedDetail', { name });
    try {
      const response = (await apiScanContainer(containerId)) as ScanResponse | undefined;
      const failure = getScanFailure(response, previousFailureAt);
      if (failure) {
        reportFailure(failure.error || fallbackDetail());
        return;
      }
      const toast = useToast();
      toast.success(args.t('containerComponents.actionToasts.scanTriggered', { name }));
    } catch (e: unknown) {
      args.markScanCompleted(containerId);
      reportFailure(errorMessage(e, fallbackDetail()));
    }
  }

  async function recheckContainer(target: ContainerActionTarget) {
    const { containerId, name } = resolveContainerActionTarget(target, args.containerIdMap.value);
    if (!containerId) {
      return;
    }
    args.recheckingContainerId.value = containerId;
    args.inputError.value = null;
    const toast = useToast();
    try {
      const result = (await apiRefreshContainer(containerId)) as RecheckResponse | undefined;
      if (result === undefined) {
        toast.warning(args.t('containerComponents.actionToasts.recheckNotFound', { name }));
        return;
      }
      // The request succeeds when the registry lookup fails; the container carries the error.
      const lookupError = result.error?.message;
      if (lookupError) {
        const title = args.t('containerComponents.actionToasts.recheckFailedTitle', { name });
        if (result.updateAvailable) {
          toast.warning(title, lookupError);
        } else {
          args.inputError.value = lookupError;
          toast.error(title, lookupError);
        }
        return;
      }
      toast.success(args.t('containerComponents.actionToasts.recheckComplete', { name }));
    } catch (e: unknown) {
      const msg = errorMessage(
        e,
        args.t('containerComponents.actionToasts.recheckFailedDetail', { name }),
      );
      args.inputError.value = msg;
      toast.error(args.t('containerComponents.actionToasts.recheckFailedTitle', { name }), msg);
    } finally {
      args.recheckingContainerId.value = null;
    }
  }

  async function skipUpdate(target: ContainerActionTarget) {
    const name = typeof target === 'string' ? target : target.name;
    const targetKey = resolveContainerActionTargetKey(target);
    const applied = await args.applyPolicy(
      target,
      'skip-current',
      {},
      args.t('containerComponents.policy.toasts.skipped', { name }),
    );
    if (applied) {
      args.skippedUpdates.value.add(targetKey);
      const selectedKey = args.selectedContainer.value
        ? resolveContainerActionTargetKey(args.selectedContainer.value)
        : undefined;
      if (selectedKey === targetKey && args.activeDetailTab.value === 'actions') {
        await args.refreshActionTabData();
      }
    }
  }

  async function forceUpdate(target: ContainerActionTarget) {
    const name = typeof target === 'string' ? target : target.name;
    await args.applyPolicy(
      target,
      'clear',
      {},
      args.t('containerComponents.policy.toasts.clearPolicy'),
    );
    await args.executeAction(target, apiUpdateContainer, {
      kind: 'update',
      successMessage: getForceContainerUpdateStartedMessage(name, args.t),
      staleMessage: getContainerAlreadyUpToDateMessage(name, args.t),
      treatNoUpdateAsStale: true,
      pendingLifecycleMode: 'update',
    });
  }

  return {
    forceUpdate,
    recheckContainer,
    scanContainer,
    skipUpdate,
    startContainer,
    updateContainer,
  };
}

export function useContainerActions(input: UseContainerActionsInput) {
  const confirm = useConfirmDialog();
  const { t } = useI18n();
  const operationStore = useOperationStore();
  // Hold-aware: a container keeps reading as updating through the display hold.
  const resolveOperation: ResolveUpdateOperation = (container) =>
    operationStore.getOperationForContainer(container);
  // Pending-action settling follows the store's real state, not the display hold.
  const resolveSettledOperation: ResolveUpdateOperation = (container) =>
    operationStore.getOperationForContainer(container, { ignoreHold: true });
  const { containerActionsEnabled, containerActionsDisabledReason } = useServerFeatures();
  const scanLifecycle = useScanLifecycle();

  const skippedUpdates = ref(new Set<string>());
  const selectedContainerKey = computed(() =>
    input.selectedContainer.value
      ? resolveContainerActionTargetKey(input.selectedContainer.value)
      : undefined,
  );

  let actionTabDetailRefreshTimer: ReturnType<typeof setTimeout> | undefined;

  function clearActionTabDetailRefreshTimer() {
    clearTimeout(actionTabDetailRefreshTimer);
    actionTabDetailRefreshTimer = undefined;
  }

  const preview = useContainerPreview({
    selectedContainerId: input.selectedContainerId,
  });

  const refreshActionTabData = async () => {
    await Promise.all([
      triggers.loadDetailTriggers(),
      backups.loadDetailBackups(),
      backups.loadDetailUpdateOperations(),
    ]);
  };

  const triggers = useContainerTriggers({
    selectedContainerId: input.selectedContainerId,
    containerActionsEnabled,
    containerActionsDisabledReason,
    loadContainers: input.loadContainers,
    refreshActionTabData,
  });

  const backups = useContainerBackups({
    selectedContainerId: input.selectedContainerId,
    selectedContainerKey,
    skippedUpdates,
    containerActionsEnabled,
    containerActionsDisabledReason,
    loadContainers: input.loadContainers,
  });

  const policy = useContainerPolicy({
    selectedContainer: input.selectedContainer,
    containerMetaMap: input.containerMetaMap,
    containerIdMap: input.containerIdMap,
    loadContainers: input.loadContainers,
    skippedUpdates,
    containerActionsEnabled,
    containerActionsDisabledReason,
    refreshActionTabData,
  });

  function scheduleActionTabDataRefresh() {
    clearActionTabDetailRefreshTimer();
    actionTabDetailRefreshTimer = setTimeout(() => {
      actionTabDetailRefreshTimer = undefined;
      void refreshActionTabData();
    }, ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
  }

  watch(
    () => [selectedContainerKey.value, input.activeDetailTab.value],
    ([containerKey, tabName]) => {
      preview.resetPreview();

      if (!containerKey) {
        clearActionTabDetailRefreshTimer();
        triggers.clearTriggerDetails();
        backups.clearBackupsDetails();
        triggers.resetTriggerMessages();
        backups.resetBackupsMessages();
        policy.resetPolicyMessages();
        return;
      }

      if (tabName === 'actions') {
        triggers.resetTriggerMessages();
        backups.resetBackupsMessages();
        policy.resetPolicyMessages();
        scheduleActionTabDataRefresh();
        return;
      }

      clearActionTabDetailRefreshTimer();
    },
    { immediate: true },
  );

  const recheckingContainerId = ref<string | null>(null);
  const dependencyGroupPreviewLoading = ref(false);
  const actionInProgress = ref(new Map<string, ContainerActionKind>());
  const actionPending = ref<Map<string, Container>>(new Map());
  const actionPendingStartTimes = ref<Map<string, number>>(new Map());
  const actionPendingLifecycleModes = ref<Map<string, PendingActionLifecycleMode>>(new Map());
  const actionPendingLifecycleObserved = ref<Set<string>>(new Set());
  const groupUpdateQueue = ref<Set<string>>(new Set());
  const pendingActionsPollTimer = ref<ReturnType<typeof setTimeout> | null>(null);
  const pendingActionsPollIntervalMs = ref(PENDING_ACTIONS_POLL_INTERVAL_MS);
  const pendingActionsPollInFlight = ref(false);
  const POLL_TIMEOUT = 30000;
  const { captureBatch, clearBatch } = useUpdateBatches();

  function stopPendingActionsPolling() {
    stopPendingActionsPollingState(pendingActionsPollTimer, pendingActionsPollIntervalMs);
  }

  function prunePendingActions(now: number) {
    prunePendingActionsState({
      now,
      containers: input.containers,
      actionPending,
      actionPendingStartTimes,
      actionPendingLifecycleModes,
      actionPendingLifecycleObserved,
      groupUpdateQueue,
      pollTimeout: POLL_TIMEOUT,
      stopPendingActionsPolling,
      resolveOperation: resolveSettledOperation,
    });
  }

  async function pollPendingActions() {
    await pollPendingActionsState({
      pendingActionsPollInFlight,
      loadContainers: input.loadContainers,
      prunePendingActions,
    });
  }

  function startPolling(pendingKey: string) {
    startPollingState({
      pendingKey,
      actionPending,
      actionPendingStartTimes,
      pendingActionsPollTimer,
      pendingActionsPollIntervalMs,
      initialPollInterval: PENDING_ACTIONS_POLL_INTERVAL_MS,
      maxPollInterval: PENDING_ACTIONS_POLL_MAX_INTERVAL_MS,
      pollBackoffFactor: PENDING_ACTIONS_POLL_BACKOFF_FACTOR,
      pollPendingActions,
    });
  }

  onUnmounted(() => {
    clearActionTabDetailRefreshTimer();
    stopPendingActionsPolling();
  });

  watch(
    () => input.containers.value,
    () => {
      if (actionPending.value.size === 0) {
        return;
      }
      prunePendingActions(Date.now());
    },
  );

  function hasOtherLocalTrackedAction(target: Exclude<ContainerActionTarget, string>) {
    const targetKey = resolveContainerActionTargetKey(target);
    return [...actionInProgress.value.keys()].some((actionKey) => actionKey !== targetKey);
  }

  // Queue order needs identities and hold-aware operations. Projecting sort
  // fields for the whole fleet here made rendering N idle rows quadratic.
  function isContainerUpdateInProgress(target: ContainerActionTarget) {
    const hasTrackedAction = hasTrackedContainerActionOfKind(
      actionInProgress.value,
      typeof target === 'string' ? { name: target } : target,
      'update',
    );
    if (hasTrackedAction) {
      return true;
    }
    if (typeof target !== 'string') {
      const liveOperation = resolveOperation(target);
      if (liveOperation?.status === 'in-progress') {
        return true;
      }
      if (!liveOperation && hasPendingContainerAction(target, actionPending)) {
        return true;
      }
      if (
        shouldRenderStandaloneQueuedUpdateAsUpdating({
          containers: input.containers.value,
          hasExternalActiveHead: hasOtherLocalTrackedAction(target),
          operation: liveOperation,
          targetId: target.id,
          resolveOperation,
        })
      ) {
        return true;
      }
      return false;
    }
    return (
      hasPendingContainerAction(target, actionPending) ||
      hasInProgressUpdateOperationByIdentityKey(target, input.containers.value, resolveOperation)
    );
  }

  function isContainerUpdateQueued(target: ContainerActionTarget) {
    if (typeof target === 'string') {
      return false;
    }
    const hasAnyTrackedAction = hasTrackedContainerAction(actionInProgress.value, target);
    if (hasAnyTrackedAction) {
      return false;
    }
    const liveOperation = resolveOperation(target);
    if (liveOperation?.status === 'in-progress') {
      return false;
    }
    if (
      shouldRenderStandaloneQueuedUpdateAsUpdating({
        containers: input.containers.value,
        hasExternalActiveHead: hasOtherLocalTrackedAction(target),
        operation: liveOperation,
        targetId: target.id,
        resolveOperation,
      })
    ) {
      return false;
    }
    return liveOperation?.status === 'queued' || groupUpdateQueue.value.has(target.id);
  }

  function isContainerScanInProgress(target: ContainerActionTarget) {
    // The server marks a container `scanning` for the life of a scan, which covers a scan
    // started elsewhere or before this page loaded; the lifecycle set covers the click.
    if (typeof target !== 'string' && target.securityScanState === 'scanning') {
      return true;
    }
    if (typeof target !== 'string' && target.id && scanLifecycle.isScanInFlight(target.id)) {
      return true;
    }
    if (typeof target === 'string') {
      // Caller may pass either a container name (resolve via map) or a raw id —
      // try both since the SSE-driven set is keyed by container id.
      const resolvedId = input.containerIdMap.value[target];
      if (resolvedId && scanLifecycle.isScanInFlight(resolvedId)) {
        return true;
      }
      if (scanLifecycle.isScanInFlight(target)) {
        return true;
      }
    }
    return hasTrackedContainerActionOfKind(
      actionInProgress.value,
      typeof target === 'string' ? { name: target } : target,
      'scan',
    );
  }

  function isContainerRowLocked(target: ContainerActionTarget) {
    return isContainerUpdateInProgress(target) || isContainerUpdateQueued(target);
  }

  async function executeAction(
    target: ContainerActionTarget,
    action: (id: string) => Promise<unknown>,
    options?: {
      kind?: ContainerActionKind;
      containerId?: string;
      reloadContainers?: boolean;
      successMessage?: string;
      staleMessage?: string;
      treatNoUpdateAsStale?: boolean;
      pendingLifecycleMode?: PendingActionLifecycleMode;
    },
  ) {
    const { containerId, name } = resolveContainerActionTarget(
      target,
      input.containerIdMap.value,
      options?.containerId,
    );
    const actionKey = containerId ?? resolveContainerActionTargetKey(target);
    const pendingKey = resolveContainerActionTargetKey(target);
    return executeContainerActionState({
      containerActionsEnabled: containerActionsEnabled.value,
      containerActionsDisabledReason: containerActionsDisabledReason.value,
      containerId,
      actionKey,
      pendingKey,
      name,
      kind: options?.kind ?? 'lifecycle',
      actionInProgress,
      inputError: input.error,
      containers: input.containers,
      action,
      loadContainers: input.loadContainers,
      reloadContainers: options?.reloadContainers,
      actionPending,
      actionPendingLifecycleModes,
      actionPendingLifecycleObserved,
      startPolling,
      selectedContainerId: input.selectedContainer.value?.id,
      activeDetailTab: input.activeDetailTab.value,
      refreshActionTabData,
      successMessage: options?.successMessage,
      staleMessage: options?.staleMessage,
      treatNoUpdateAsStale: options?.treatNoUpdateAsStale,
      pendingLifecycleMode: options?.pendingLifecycleMode,
      t: t as TranslateFn,
    });
  }

  function groupUpdateArgs(group: ContainerActionGroup) {
    return {
      containerActionsEnabled: containerActionsEnabled.value,
      containerActionsDisabledReason: containerActionsDisabledReason.value,
      containers: input.containers,
      resolveOperation,
      inputError: input.error,
      actionInProgress,
      actionPending,
      actionPendingLifecycleModes,
      actionPendingLifecycleObserved,
      groupUpdateQueue,
      startPolling,
      group,
      loadContainers: input.loadContainers,
      captureBatch,
      clearBatch,
      alreadyInProgressMessage: t('containersView.toast.updateAlreadyInProgress'),
      t: t as TranslateFn,
    };
  }

  function updateAllInGroup(group: ContainerActionGroup) {
    const targets = getGroupUpdateTargets(groupUpdateArgs(group));
    if (targets.length === 0) return;
    const groupKey = group.key;
    const dispatchIds = new Set(targets.map((container) => container.id));
    const { adjacency } = useDependencyGraph();
    const warnings = targets.map((container) =>
      buildStaleParentsWarning({
        adjacency: adjacency.value,
        containerId: container.id,
        name: container.name,
        dispatchIds,
        containers: input.containers.value,
        t: t as TranslateFn,
      }),
    );
    const count = targets.length;
    confirm.require({
      header: t('containerComponents.confirmDialogs.bulkUpdate.header', { count }),
      message:
        [
          t('containerComponents.confirmDialogs.bulkUpdate.dispatchHeading'),
          ...targets.map((container) => `• ${container.name}`),
        ].join('\n') + warnings.map((warning) => warning.suffix).join(''),
      acceptLabel:
        warnings.find((warning) => warning.acceptLabel)?.acceptLabel ??
        t('containerComponents.confirmDialogs.bulkUpdate.accept', { count }),
      rejectLabel: t('containerComponents.confirmDialogs.cancel'),
      severity: 'warn',
      accept: async () => {
        const liveById = new Map(
          input.containers.value.map((container) => [container.id, container]),
        );
        const confirmedContainers = [...dispatchIds].flatMap((id) => {
          const container = liveById.get(id);
          return container ? [container] : [];
        });
        const currentArgs = groupUpdateArgs({ key: groupKey, containers: confirmedContainers });
        const currentTargets = getGroupUpdateTargets(currentArgs);
        if (currentTargets.length < dispatchIds.size) {
          updateAllInGroup({ key: groupKey, containers: currentTargets });
          return;
        }
        await updateAllInGroupState(currentArgs, currentTargets);
      },
    });
  }

  const {
    forceUpdate,
    recheckContainer,
    scanContainer,
    skipUpdate,
    startContainer,
    updateContainer,
  } = createContainerActionHandlers({
    executeAction,
    applyPolicy: policy.applyPolicy,
    skippedUpdates,
    selectedContainer: input.selectedContainer,
    activeDetailTab: input.activeDetailTab,
    refreshActionTabData,
    containerIdMap: input.containerIdMap,
    containers: input.containers,
    containerActionsEnabled,
    containerActionsDisabledReason,
    inputError: input.error,
    markScanStarted: scanLifecycle.markScanStarted,
    markScanCompleted: scanLifecycle.markScanCompleted,
    recheckingContainerId,
    t: t as TranslateFn,
  });

  async function cancelUpdate(target: Pick<Container, 'id' | 'identityKey' | 'name'>) {
    const { name } = target;
    const operationId = operationStore.getOperationForContainer({
      id: target.id,
      identityKey: target.identityKey,
      name,
    })?.id;
    if (!operationId) {
      return;
    }
    const toast = useToast();
    try {
      const outcome = await apiCancelUpdateOperation(operationId);
      if (outcome === 'cancel-requested') {
        toast.success(t('containerComponents.actionToasts.cancellationRequested', { name }));
      } else {
        toast.success(t('containerComponents.actionToasts.cancelled', { name }));
      }
      await input.loadContainers();
    } catch (e: unknown) {
      const statusCode = (e as { statusCode?: number }).statusCode;
      if (statusCode === 409) {
        toast.warning(t('containerComponents.actionToasts.cancelAlreadyFinished', { name }));
      } else if (statusCode === 404) {
        toast.error(t('containerComponents.actionToasts.cancelOperationNotFound', { name }));
      } else {
        toast.error(
          errorMessage(e, '') || t('containerComponents.actionToasts.cancelFailed', { name }),
        );
      }
    }
  }

  async function deleteContainer(target: ContainerActionTarget) {
    const { containerId, name } = resolveContainerActionTarget(target, input.containerIdMap.value);
    const actionKey = containerId ?? resolveContainerActionTargetKey(target);
    return deleteContainerState({
      containerActionsEnabled: containerActionsEnabled.value,
      containerActionsDisabledReason: containerActionsDisabledReason.value,
      containerId,
      actionKey,
      name,
      skipKey: resolveContainerActionTargetKey(target),
      actionInProgress,
      inputError: input.error,
      skippedUpdates,
      selectedContainerId: input.selectedContainer.value?.id,
      closeFullPage: input.closeFullPage,
      closePanel: input.closePanel,
      loadContainers: input.loadContainers,
      t: t as TranslateFn,
    });
  }

  const {
    confirmClearPolicy,
    confirmDelete,
    confirmForceUpdate,
    confirmRestart,
    confirmRollback,
    confirmStop,
    confirmUpdate,
  } = createConfirmHandlers({
    confirm,
    containerIdMap: input.containerIdMap,
    containers: input.containers,
    executeAction,
    forceUpdate,
    deleteContainer,
    clearPolicySelected: policy.clearPolicySelected,
    selectedContainer: input.selectedContainer,
    rollbackToBackup: backups.rollbackToBackup,
    updateMode: input.updateMode,
    t: t as TranslateFn,
  });

  async function confirmDependencyGroupUpdate(
    target: ContainerActionTarget,
    shownIds?: ReadonlySet<string>,
  ) {
    await confirmDependencyGroupUpdateState({
      containerActionsEnabled: containerActionsEnabled.value,
      containerActionsDisabledReason: containerActionsDisabledReason.value,
      target,
      shownIds,
      containerIdMap: input.containerIdMap.value,
      inputError: input.error,
      dependencyPreviewLoading: dependencyGroupPreviewLoading,
      confirm,
      loadContainers: input.loadContainers,
      t: t as TranslateFn,
    });
  }

  function confirmBulkUpdate(plan: BulkUpdatePlan) {
    if (!containerActionsEnabled.value) {
      input.error.value = containerActionsDisabledReason.value;
      return;
    }
    const dialog = formatBulkUpdateConfirm(plan, t as TranslateFn);
    if (dialog.disabled) {
      return;
    }
    confirm.require({
      header: dialog.header,
      message: dialog.message,
      rejectLabel: t('containerComponents.confirmDialogs.cancel'),
      acceptLabel: dialog.acceptLabel,
      accept: () => {
        const finalPlan = withStaleParents(plan);
        const byId = new Map(
          input.containers.value.map((container) => [container.id, container] as const),
        );
        const targets = finalPlan.dispatch
          .map((entry) => byId.get(entry.id))
          .filter((container): container is Container => Boolean(container));
        void runBulkUpdateState({
          containerActionsEnabled: containerActionsEnabled.value,
          containerActionsDisabledReason: containerActionsDisabledReason.value,
          containers: input.containers,
          resolveOperation,
          inputError: input.error,
          actionInProgress,
          actionPending,
          actionPendingLifecycleModes,
          actionPendingLifecycleObserved,
          groupUpdateQueue,
          startPolling,
          targets,
          loadContainers: input.loadContainers,
          t: t as TranslateFn,
        });
      },
    });
  }

  return {
    actionInProgress,
    actionPending,
    backupsLoading: backups.backupsLoading,
    cancelUpdate,
    containerActionsDisabledReason,
    containerActionsEnabled,
    confirmClearPolicy,
    clearPolicySelected: policy.clearPolicySelected,
    clearMaturityPolicySelected: policy.clearMaturityPolicySelected,
    clearSkipsSelected: policy.clearSkipsSelected,
    maturityMinAgeDaysInput: policy.maturityMinAgeDaysInput,
    maturitySkipReleasesInput: policy.maturitySkipReleasesInput,
    maturityReleaseFallbackDaysInput: policy.maturityReleaseFallbackDaysInput,
    maturityModeInput: policy.maturityModeInput,
    confirmBulkUpdate,
    confirmDelete,
    confirmDependencyGroupUpdate,
    confirmForceUpdate,
    confirmUpdate,
    confirmRollback,
    confirmRestart,
    confirmStop,
    containerPolicyTooltip: policy.containerPolicyTooltip,
    dependencyGroupPreviewLoading,
    detailBackups: backups.detailBackups,
    detailComposePreview: preview.detailComposePreview,
    detailPreview: preview.detailPreview,
    detailTriggers: triggers.detailTriggers,
    detailUpdateOperations: backups.detailUpdateOperations,
    executeAction,
    formatOperationPhase: backups.formatOperationPhase,
    formatOperationStatus: backups.formatOperationStatus,
    formatRollbackReason: backups.formatRollbackReason,
    formatTimestamp: backups.formatTimestamp,
    getContainerListPolicyState: policy.getContainerListPolicyState,
    getOperationStatusStyle: backups.getOperationStatusStyle,
    getTriggerKey: triggers.getTriggerKey,
    isContainerRowLocked,
    isContainerScanInProgress,
    isContainerUpdateInProgress,
    isContainerUpdateQueued,
    policyError: policy.policyError,
    policyInProgress: policy.policyInProgress,
    policyMessage: policy.policyMessage,
    previewError: preview.previewError,
    previewErrorAction: preview.previewErrorAction,
    previewLoading: preview.previewLoading,
    removeSkipDigestSelected: policy.removeSkipDigestSelected,
    removeSkipTagSelected: policy.removeSkipTagSelected,
    revertPolicySelected: policy.revertPolicySelected,
    rollbackError: backups.rollbackError,
    rollbackInProgress: backups.rollbackInProgress,
    rollbackMessage: backups.rollbackMessage,
    rollbackToBackup: backups.rollbackToBackup,
    runAssociatedTrigger: triggers.runAssociatedTrigger,
    runContainerPreview: preview.runContainerPreview,
    recheckContainer,
    recheckingContainerId,
    scanContainer,
    selectedHasMaturityPolicy: policy.selectedHasMaturityPolicy,
    selectedMaturityMinAgeDays: policy.selectedMaturityMinAgeDays,
    selectedMaturitySkipReleases: policy.selectedMaturitySkipReleases,
    selectedMaturityReleaseFallbackDays: policy.selectedMaturityReleaseFallbackDays,
    selectedMaturityMode: policy.selectedMaturityMode,
    selectedPolicyGroupFields: policy.selectedPolicyGroupFields,
    selectedPolicyGroupName: policy.selectedPolicyGroupName,
    selectedPolicyOverriddenFields: policy.selectedPolicyOverriddenFields,
    selectedPolicyOverrideFields: policy.selectedPolicyOverrideFields,
    selectedSkipDigests: policy.selectedSkipDigests,
    selectedSkipTags: policy.selectedSkipTags,
    selectedSnoozeUntil: policy.selectedSnoozeUntil,
    selectedUpdatePolicy: policy.selectedUpdatePolicy,
    setMaturityPolicySelected: policy.setMaturityPolicySelected,
    skipCurrentForSelected: policy.skipCurrentForSelected,
    skipUpdate,
    skippedUpdates,
    snoozeDateInput: policy.snoozeDateInput,
    snoozeSelected: policy.snoozeSelected,
    snoozeSelectedUntilDate: policy.snoozeSelectedUntilDate,
    startContainer,
    triggerError: triggers.triggerError,
    triggerMessage: triggers.triggerMessage,
    triggerRunInProgress: triggers.triggerRunInProgress,
    triggersLoading: triggers.triggersLoading,
    unassociatedTriggers: triggers.unassociatedTriggers,
    notificationSkips: triggers.notificationSkips,
    unsnoozeSelected: policy.unsnoozeSelected,
    updateAllInGroup,
    updateContainer,
    updateOperationsError: backups.updateOperationsError,
    updateOperationsLoading: backups.updateOperationsLoading,
  };
}
