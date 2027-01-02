import {
  findDockerTriggerForContainer,
  isTriggerCompatibleWithContainer,
} from '../api/docker-trigger.js';
import { getCrossHostOrderingEnabled } from '../configuration/index.js';
import { buildDependencyGraph, type DependencyEdge } from '../dependencies/dependency-graph.js';
import log from '../log/index.js';
import { type Container, deriveContainerIdentityKey } from '../model/container.js';
import * as registry from '../registry/index.js';
import * as containerStore from '../store/container.js';
import * as updateOperationStore from '../store/update-operation.js';
import { getErrorMessage } from '../util/error.js';
import { parseEnvNonNegativeInteger } from '../util/parse.js';
import { dockerHostKey } from './docker-host-activity.js';
import type {
  AcceptedContainerUpdateRequest,
  AcceptedUpdateDispatchGroup,
} from './request-update.js';
import { dispatchAcceptedGroups } from './request-update.js';
import { buildContainerLockKey, withContainerUpdateLocks } from './update-locks.js';

const DEFAULT_RECOVERY_BOOT_CONCURRENCY = 4;
const RECOVERY_BOOT_CONCURRENCY_ENV = 'DD_UPDATE_RECOVERY_BOOT_CONCURRENCY';

export interface RecoveryResult {
  resumed: number;
  abandoned: number;
}

export interface InProgressRecoveryResult {
  reconciled: number;
  abandoned: number;
}

type RecoveryDockerTrigger = AcceptedContainerUpdateRequest['trigger'] & {
  getWatcher: (container: Container) => { dockerApi?: unknown };
  reconcileInProgressContainerUpdateOperation: (
    dockerApi: unknown,
    container: Container,
    recoveryLog: { info: (message: string) => void; warn: (message: string) => void },
    operationId?: string,
  ) => Promise<unknown>;
  getUpdateLockKeys?: (container: Container) => string[];
};

type RecoveryTriggerRegistry = Parameters<typeof findDockerTriggerForContainer>[0];
type RecoveryOperation = ReturnType<typeof updateOperationStore.listAgentOperations>[number];
type BlockingUpstreamOperation = { containerId: string; operation: RecoveryOperation };

const COMPLETED_UPSTREAM_STATUSES = new Set<RecoveryOperation['status']>([
  'succeeded',
  'expired',
  'failed',
  'rolled-back',
]);

/**
 * Thrown when a persisted in-progress operation can't be resolved before any
 * runtime check runs (missing container, no compatible trigger). The
 * controller never actually inspected the Docker runtime for these, so it
 * can't confirm the update failed -- terminalize as `expired`, not `failed`,
 * to avoid a false "update failed" notification (see issue #410).
 */
class RecoveryUnresolvedOperationError extends Error {}

function getRecoveryTriggerRegistry(): RecoveryTriggerRegistry {
  return registry.getState().trigger;
}

function findTriggerByPersistedId(
  triggerId: string,
): AcceptedContainerUpdateRequest['trigger'] | undefined {
  const triggers = getRecoveryTriggerRegistry();
  const direct = triggers?.[triggerId];
  if (direct) {
    return direct;
  }
  return Object.values(triggers ?? {}).find((trigger) => {
    const getId = (trigger as { getId?: unknown }).getId;
    return typeof getId === 'function' && (getId as () => string)() === triggerId;
  });
}

export function parseRecoveryBootConcurrency(raw: string | undefined): number {
  const parsed = parseEnvNonNegativeInteger(raw, RECOVERY_BOOT_CONCURRENCY_ENV);
  if (parsed === undefined) {
    return DEFAULT_RECOVERY_BOOT_CONCURRENCY;
  }
  if (parsed === 0) {
    throw new Error(`${RECOVERY_BOOT_CONCURRENCY_ENV} must be at least 1 (got "${raw}")`);
  }
  return parsed;
}

export function findRecoveryUpdateTrigger(
  container: Container,
  persistedTriggerId?: string,
): AcceptedContainerUpdateRequest['trigger'] | undefined {
  if (typeof persistedTriggerId === 'string' && persistedTriggerId.trim() !== '') {
    const trigger = findTriggerByPersistedId(persistedTriggerId);
    if (
      !trigger ||
      !isTriggerCompatibleWithContainer(
        trigger as unknown as Parameters<typeof isTriggerCompatibleWithContainer>[0],
        container,
      )
    ) {
      return undefined;
    }
    return trigger;
  }
  return findDockerTriggerForContainer(getRecoveryTriggerRegistry(), container, {
    triggerTypes: ['docker', 'dockercompose'],
  });
}

function isRecoveryDockerTrigger(
  trigger: AcceptedContainerUpdateRequest['trigger'] | undefined,
): trigger is RecoveryDockerTrigger {
  return (
    typeof (trigger as Partial<RecoveryDockerTrigger> | undefined)?.getWatcher === 'function' &&
    typeof (trigger as Partial<RecoveryDockerTrigger> | undefined)
      ?.reconcileInProgressContainerUpdateOperation === 'function'
  );
}

function resolvePersistedOperationContainer(operation: RecoveryOperation): Container | undefined {
  const originalContainer = operation.containerId
    ? (containerStore.getContainer(operation.containerId) as Container | undefined)
    : undefined;
  if (originalContainer) {
    return originalContainer;
  }
  if (operation.container) {
    return operation.container as Container;
  }
  return operation.newContainerId
    ? (containerStore.getContainer(operation.newContainerId) as Container | undefined)
    : undefined;
}

function findAgentRecoveryTrigger(container: Container, triggerId: string | undefined) {
  if (container.agent || !container.watcher || !triggerId) {
    return undefined;
  }
  const trigger = getRecoveryTriggerRegistry()?.[triggerId];
  if (!trigger || trigger.agent) {
    return undefined;
  }
  return trigger.type === 'docker' || trigger.type === 'dockercompose' ? trigger : undefined;
}

async function reconcileStartupOperation(
  operation: RecoveryOperation,
  recoveryLog: Parameters<RecoveryDockerTrigger['reconcileInProgressContainerUpdateOperation']>[2],
  agent: boolean,
  isCurrent: () => boolean,
): Promise<boolean> {
  const container =
    agent || operation.rollbackRecovery
      ? operation.container
      : resolvePersistedOperationContainer(operation);
  if (!container) {
    throw new RecoveryUnresolvedOperationError(
      `container ${operation.containerId || operation.containerName} not found in store or persisted operation`,
    );
  }
  const trigger = agent
    ? findAgentRecoveryTrigger(container, operation.triggerName)
    : findRecoveryUpdateTrigger(container, operation.triggerName);
  const isPortainer =
    trigger?.type === 'portainer' ||
    operation.triggerName?.split('.').at(-2)?.toLowerCase() === 'portainer';
  if (isPortainer && container.agent) {
    throw new RecoveryUnresolvedOperationError(
      `Portainer update operation ${operation.id} is agent-owned and cannot be recovered`,
    );
  }
  if (!isRecoveryDockerTrigger(trigger)) {
    throw new RecoveryUnresolvedOperationError(
      `no compatible recovery trigger for ${container.name}`,
    );
  }
  if (isPortainer && !operation.portainerRecovery) {
    throw new RecoveryUnresolvedOperationError(
      `Portainer recovery descriptor is missing for operation ${operation.id}`,
    );
  }
  const watcher = trigger.getWatcher(container);
  if (!watcher?.dockerApi) {
    throw new Error(`watcher for ${container.name} has no Docker API`);
  }
  // Watchers are already running, so an automatic update of this container
  // can arrive while it is being recovered.
  const outcome = await withContainerUpdateLocks(
    trigger.getUpdateLockKeys?.(container) ?? [buildContainerLockKey(container)],
    async () => {
      if (!isCurrent()) return 'deferred';
      return trigger.reconcileInProgressContainerUpdateOperation(
        watcher.dockerApi,
        container,
        recoveryLog,
        operation.id,
      );
    },
    // A self-update can hold the lifecycle gate until the API is up to end
    // it, and the API only starts after this.
    {
      skipLifecycleGate: true,
      dockerHostKeys: [dockerHostKey(container.watcher, container.agent)],
    },
  );
  // A deferred attempt leaves the row open. A retired connection leaves it to the next one.
  if (outcome === 'deferred' || !isCurrent()) {
    return false;
  }
  const operationAfterRecovery = updateOperationStore.getOperationById(operation.id);
  if (
    operationAfterRecovery?.status === 'queued' ||
    operationAfterRecovery?.status === 'in-progress'
  ) {
    throw new Error(`Docker reconciliation left operation ${operation.id} active`);
  }
  return true;
}

function isNativeRollback(operation: RecoveryOperation): boolean {
  return operation.kind === 'rollback' && operation.rollbackRecovery !== undefined;
}

function shouldRecoverOnStartup(operation: RecoveryOperation, agent: boolean): boolean {
  if (operation.status !== 'in-progress' || operation.agentOperationId) {
    return false;
  }
  if ((agent && operation.recoveredAt === undefined) || operation.kind === 'self-update') {
    return false;
  }
  // Controller-proxied rollbacks wait for their agent's components to register.
  return (
    operation.kind !== 'rollback' || (isNativeRollback(operation) && operation.agent === undefined)
  );
}

function abandonRecovery(operation: RecoveryOperation, error: unknown): void {
  const unresolved =
    error instanceof RecoveryUnresolvedOperationError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { recoveryUnresolved?: unknown }).recoveryUnresolved === true);
  const lastError = `Recovery abandoned: ${getErrorMessage(error)}`;
  updateOperationStore.markOperationTerminal(
    operation.id,
    unresolved
      ? { status: 'expired', phase: 'expired', lastError }
      : { status: 'failed', phase: 'failed', lastError },
  );
}

/** Reconcile Docker-mutating operations only after registry and watcher startup. */
export async function recoverInProgressOperationsOnStartup({
  agent = false,
}: {
  agent?: boolean;
} = {}): Promise<InProgressRecoveryResult> {
  const inProgress = updateOperationStore
    .listActiveOperations({ startup: true })
    .filter((operation) => shouldRecoverOnStartup(operation, agent));
  return recoverInProgressOperations(inProgress, agent);
}

export async function recoverAgentNativeRollbacks(
  agentName: string,
  dockerWatchers: ReadonlySet<string>,
  isCurrent: () => boolean,
): Promise<void> {
  const operations = updateOperationStore.listAgentOperations(agentName).filter((operation) => {
    if (!isNativeRollback(operation) || operation.status !== 'in-progress') {
      return false;
    }
    return operation.watcher !== undefined && dockerWatchers.has(operation.watcher);
  });
  await recoverInProgressOperations(operations, false, isCurrent);
}

async function recoverInProgressOperations(
  operations: RecoveryOperation[],
  agent: boolean,
  isCurrent: () => boolean = () => true,
): Promise<InProgressRecoveryResult> {
  if (operations.length === 0) {
    return { reconciled: 0, abandoned: 0 };
  }

  const recoveryLog = log.child({ component: 'updates.recovery' });
  let reconciled = 0;
  let abandoned = 0;
  for (const operation of operations) {
    if (!isCurrent()) break;
    try {
      if (await reconcileStartupOperation(operation, recoveryLog, agent, isCurrent)) {
        reconciled++;
      }
    } catch (error: unknown) {
      if (!isCurrent()) break;
      abandonRecovery(operation, error);
      abandoned++;
    }
  }

  return { reconciled, abandoned };
}

/**
 * An approved update carries the digest it was approved against on the dispatched copy of the
 * container, and the queued operation row keeps that copy. The store's container never has it,
 * so a restart that rebuilt the request from the store alone would install whatever the tag
 * resolves to now. Put the approved digest back so the post-pull check still holds the install
 * to it. An update an agent received from the controller keeps the digest the controller
 * dispatched the same way.
 */
function withApprovedDigest(container: Container, persisted: Container | undefined): Container {
  const approvedDigest = persisted?.approvedDigest;
  const dispatchedDigest = persisted?.dispatchedDigest;
  if (!approvedDigest && !dispatchedDigest) {
    return container;
  }
  return {
    ...container,
    ...(approvedDigest ? { approvedDigest } : {}),
    ...(dispatchedDigest ? { dispatchedDigest } : {}),
  };
}

function findCompletedUpstreamOperation(
  container: Container,
  batchId: string,
): RecoveryOperation | undefined {
  const isCompletedBatchMember = (operation: RecoveryOperation) =>
    operation.batchId === batchId && COMPLETED_UPSTREAM_STATUSES.has(operation.status);
  const byId = updateOperationStore
    .getOperationsByContainerId(container.id)
    .find(isCompletedBatchMember);
  if (byId) {
    return byId;
  }
  // A Compose rollback can restore the workload under a third ID.
  // Its name distinguishes replicas of the same service.
  const identity = container.identityKey ?? deriveContainerIdentityKey(container);
  return updateOperationStore
    .getOperationsByContainerIdentity(identity)
    .find(
      (operation) =>
        operation.containerName === container.name && isCompletedBatchMember(operation),
    );
}

function indexUpstreamContainers(edges: DependencyEdge[]): Map<string, string[]> {
  const upstreamsByContainer = new Map<string, string[]>();
  for (const { from, to } of edges) {
    const upstreams = upstreamsByContainer.get(from) ?? [];
    upstreams.push(to);
    upstreamsByContainer.set(from, upstreams);
  }
  return upstreamsByContainer;
}

function getBlockingUpstreamOperation(
  operation: RecoveryOperation | undefined,
): RecoveryOperation | undefined {
  if (!operation || operation.status === 'succeeded') {
    return undefined;
  }
  // The live dispatcher bypasses a queued operator cancellation without blocking dependents.
  const wasCancelledByOperator =
    operation.status === 'failed' &&
    operation.cancelRequested &&
    operation.lastError === 'Cancelled by operator';
  return wasCancelledByOperator ? undefined : operation;
}

/** The first unsuccessful update in this batch that the container transitively depends on. */
function findLostUpstreamOperation(
  containerId: string,
  upstreamsByContainer: ReadonlyMap<string, string[]>,
  getCompletedOperation: (id: string) => RecoveryOperation | undefined,
): BlockingUpstreamOperation | undefined {
  const seen = new Set<string>([containerId]);
  const queue = [containerId];
  for (let index = 0; index < queue.length; index += 1) {
    for (const upstreamId of upstreamsByContainer.get(queue[index]) ?? []) {
      if (seen.has(upstreamId)) {
        continue;
      }
      seen.add(upstreamId);
      queue.push(upstreamId);
      const operation = getBlockingUpstreamOperation(getCompletedOperation(upstreamId));
      if (operation) {
        return { containerId: upstreamId, operation };
      }
    }
  }
  return undefined;
}

function markRecoveryDependencySkipped(
  operationId: string,
  { containerId, operation }: BlockingUpstreamOperation,
): void {
  const unconfirmed = operation.status === 'expired';
  updateOperationStore.markOperationTerminal(operationId, {
    status: 'skipped-dependency',
    phase: 'skipped-dependency',
    skippedDependencyReason: unconfirmed ? 'upstream-unconfirmed' : 'upstream-failed',
    blockingContainerId: containerId,
    blockingOperationId: operation.id,
    lastError: unconfirmed
      ? `Skipped: upstream dependency ${containerId} was lost to a restart before reporting an outcome (operation ${operation.id})`
      : `Skipped: upstream dependency ${containerId} failed (operation ${operation.id})`,
  });
}

/**
 * After registry initialisation, scan the operation store for queued
 * operations left over from a previous process run and dispatch them.
 *
 * Operations whose container or update trigger cannot be resolved (e.g. the
 * container was removed or the trigger configuration changed since the last
 * run) are marked failed so the row does not stay perpetually queued.
 *
 * Non-resumable in-progress operations were already terminalised by the
 * store-level reconciliation that runs during store init. This function only
 * touches operations currently in `status: queued`.
 */
export function recoverQueuedOperationsOnStartup(): RecoveryResult {
  const active = updateOperationStore.listActiveOperations({ startup: true });
  const queued = active.filter(
    (operation) =>
      operation.status === 'queued' &&
      !operation.agentOperationId &&
      operation.kind !== 'self-update',
  );

  if (queued.length === 0) {
    return { resumed: 0, abandoned: 0 };
  }

  const recoveryLog = log.child({ component: 'updates.recovery' });
  const accepted: Array<{
    request: AcceptedContainerUpdateRequest;
    batchId?: string;
  }> = [];
  let abandoned = 0;
  let closedRecreations = 0;

  for (const operation of queued) {
    // A recreation from a build is confirmed against the build and the containers as they
    // were then. It is never replayed, least of all as a registry update.
    if (operation.container?.buildRecreate) {
      updateOperationStore.markOperationTerminal(operation.id, {
        status: 'failed',
        phase: 'failed',
        lastError:
          'Recovery abandoned: a recreation from a build does not continue after a restart. Recreate the container from the build again.',
      });
      closedRecreations++;
      continue;
    }

    const container = operation.containerId
      ? (containerStore.getContainer(operation.containerId) as Container | undefined)
      : undefined;
    if (!container) {
      updateOperationStore.markOperationTerminal(operation.id, {
        status: 'failed',
        phase: 'failed',
        lastError: `Recovery abandoned: container ${operation.containerId || operation.containerName} not found in store after restart.`,
      });
      abandoned++;
      continue;
    }

    const trigger = findRecoveryUpdateTrigger(container, operation.triggerName);
    if (!trigger) {
      updateOperationStore.markOperationTerminal(operation.id, {
        status: 'failed',
        phase: 'failed',
        lastError: `Recovery abandoned: no compatible update trigger for ${container.name} after restart.`,
      });
      abandoned++;
      continue;
    }

    accepted.push({
      request: {
        container: withApprovedDigest(container, operation.container),
        operationId: operation.id,
        trigger,
      },
      batchId: typeof operation.batchId === 'string' ? operation.batchId : undefined,
    });
  }

  const crossHostOrdering = getCrossHostOrderingEnabled();
  const pendingByBatch = new Map<
    string,
    NonNullable<AcceptedUpdateDispatchGroup['pendingAgentUpdates']>
  >();
  const liveContainers = accepted.length > 0 ? (containerStore.getContainers() as Container[]) : [];
  if (crossHostOrdering && accepted.length > 0) {
    const containersByIdentity = new Map(
      liveContainers.map((container) => [
        container.identityKey ?? deriveContainerIdentityKey(container),
        container,
      ]),
    );
    for (const operation of active) {
      const agentName = operation.agent ?? operation.container?.agent;
      if (!operation.agentOperationId || !operation.batchId || !operation.container || !agentName) {
        continue;
      }
      // A fresh inventory can already show the replacement under a new Docker ID.
      const current = operation.containerIdentityKey
        ? containersByIdentity.get(operation.containerIdentityKey)
        : undefined;
      const container = current ?? operation.container;
      const pending = pendingByBatch.get(operation.batchId) ?? [];
      pending.push({ operationId: operation.id, agentName, container });
      pendingByBatch.set(operation.batchId, pending);
    }
  }

  const completedByBatch = new Map<string, Map<string, RecoveryOperation | undefined>>();
  if (accepted.length > 0) {
    // Terminal upstream operations have no dispatch entry or waiter after restart.
    // Use their outcomes to skip failed chains and to preserve dry-run and staged phases.
    const { edges } = buildDependencyGraph(liveContainers, { crossHostOrdering });
    const containersById = new Map(liveContainers.map((container) => [container.id, container]));
    const upstreamsByContainer = indexUpstreamContainers(edges);
    for (let index = accepted.length - 1; index >= 0; index -= 1) {
      const { request, batchId } = accepted[index];
      if (!batchId) {
        continue;
      }
      const completed =
        completedByBatch.get(batchId) ?? new Map<string, RecoveryOperation | undefined>();
      completedByBatch.set(batchId, completed);
      const blocking = findLostUpstreamOperation(
        request.container.id,
        upstreamsByContainer,
        (id) => {
          if (!completed.has(id)) {
            completed.set(
              id,
              findCompletedUpstreamOperation(containersById.get(id) as Container, batchId),
            );
          }
          return completed.get(id);
        },
      );
      if (!blocking) {
        continue;
      }
      markRecoveryDependencySkipped(request.operationId, blocking);
      accepted.splice(index, 1);
      abandoned++;
    }
  }

  if (accepted.length > 0) {
    const bootConcurrency = parseRecoveryBootConcurrency(
      process.env.DD_UPDATE_RECOVERY_BOOT_CONCURRENCY,
    );
    recoveryLog.info(
      `Recovering ${accepted.length} queued update operation${accepted.length === 1 ? '' : 's'} after restart`,
    );
    const grouped = new Map<string, AcceptedContainerUpdateRequest[]>();
    for (const { request, batchId } of accepted) {
      const groupId = batchId || '__legacy_recovery_batch__';
      const requests = grouped.get(groupId) ?? [];
      requests.push(request);
      grouped.set(groupId, requests);
    }
    dispatchAcceptedGroups(
      Array.from(grouped, ([batchId, requests]) => {
        const pendingAgentUpdates = pendingByBatch.get(batchId);
        const completedUpstreamUpdates = new Map<string, RecoveryOperation>();
        for (const [id, operation] of completedByBatch.get(batchId) ?? []) {
          if (operation) {
            completedUpstreamUpdates.set(id, operation);
          }
        }
        const group = {
          accepted: requests,
          ...(completedUpstreamUpdates.size > 0 ? { completedUpstreamUpdates } : {}),
        };
        if (!pendingAgentUpdates) {
          return { ...group, dependencyContext: liveContainers };
        }
        const contextById = new Map(liveContainers.map((container) => [container.id, container]));
        for (const { container } of pendingAgentUpdates) {
          contextById.set(container.id, container);
        }
        return {
          ...group,
          dependencyContext: [...contextById.values()],
          pendingAgentUpdates,
        };
      }),
      { concurrency: bootConcurrency },
    );
  }
  if (abandoned > 0) {
    recoveryLog.warn(
      `Marked ${abandoned} queued update operation${abandoned === 1 ? '' : 's'} as failed because container or trigger could not be resolved after restart`,
    );
  }

  return { resumed: accepted.length, abandoned: abandoned + closedRecreations };
}
