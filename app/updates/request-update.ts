import crypto from 'node:crypto';
import { trackInFlightRemoteOperation } from '../agent/inflight-operations.js';
import { getAgent } from '../agent/manager.js';
import {
  AGENT_LIFECYCLE_UNSUPPORTED_ERROR,
  isAgentLifecycleUnsupported,
  isTriggerCompatibleWithContainer,
  NO_DOCKER_TRIGGER_FOUND_ERROR,
} from '../api/docker-trigger.js';
import { getCrossHostOrderingEnabled, getCrossHostWaitTimeoutMs } from '../configuration/index.js';
import {
  buildDependencyGraph,
  buildDependentsByDependency,
  collectContainerIdsWithResolvedDependsOn,
  collectTransitiveDependents,
  type DependencyEdge,
  resolveDependencyActionKind,
  topologicalSort,
} from '../dependencies/dependency-graph.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import {
  type ActionPolicyTrigger,
  findMatchingGroupExcludeEntries,
  resolveForTrigger,
  selectActionTrigger,
} from '../model/action-policy.js';
import {
  type Container,
  fullName,
  hasRawUpdate,
  isLocalBuildContainer,
  LOCAL_BUILD_UPDATE_REFUSAL_MESSAGE,
} from '../model/container.js';
import type { ContainerUpdateOperationPhase } from '../model/container-update-operation.js';
import {
  groupTriggerExcludedMessage,
  groupUpdateModeRejectionMessage,
  resolveUpdateModeCeiling,
} from '../model/group-policy.js';
import { describeRoutingOrigin } from '../model/label-owned.js';
import {
  computeUpdateEligibility,
  getPrimaryHardBlocker,
  type UpdateBlocker,
  type UpdateBlockerReason,
  type UpdateEligibility,
} from '../model/update-eligibility.js';
import { getContainerMaintenanceWindowOpen } from '../model/watcher-maintenance-window.js';
import * as registry from '../registry/index.js';
import * as auditStore from '../store/audit.js';
import { withCurrentGroupPolicy } from '../store/group-policy.js';
import { getUpdateMode } from '../store/settings.js';
import * as updateOperationStore from '../store/update-operation.js';
import { isSelfUpdateAvailable } from '../triggers/providers/docker/self-update-availability.js';
import { getErrorMessage } from '../util/error.js';
import { restartDependentContainer } from './dependency-restart.js';
import {
  classifyDuplicateOpTerminalStatus,
  isDuplicateStyleError,
} from './duplicate-op-classification.js';
import { awaitOperationTerminal } from './operation-terminal-wait.js';
import { hasUpdateConcurrencyCap } from './update-locks.js';

interface UpdateQueueBatchMetadata {
  batchId: string;
  queuePosition: number;
  queueTotal: number;
}

type UpdateTriggerType = 'docker' | 'dockercompose' | 'portainer';

type UpdateTriggerLike = {
  type: string;
  trigger: (container: Container, runtimeContext?: unknown) => Promise<unknown>;
};

export type ResolvedUpdateTrigger = UpdateTriggerLike & {
  agent?: string;
  configuration?: object;
  getId: () => string;
  getDefaultComposeFilePath?: () => string | null;
  getComposeFilesForContainer?: (container: {
    name?: string;
    labels?: Record<string, string>;
    watcher?: string;
  }) => string[];
};

export interface AcceptedContainerUpdateRequest {
  container: Container;
  operationId: string;
  trigger: UpdateTriggerLike;
  /** Dispatch through `trigger` even for a `dd.depends_on.action=restart` dependent. */
  alwaysRecreate?: boolean;
}

type PendingAgentUpdate = Pick<AcceptedContainerUpdateRequest, 'container' | 'operationId'> & {
  agentName: string;
};

type WaveEntry = AcceptedContainerUpdateRequest | PendingAgentUpdate;

export interface AcceptedUpdateDispatchOptions {
  concurrency?: number;
  dependencyContext?: Container[];
  pendingAgentUpdates?: PendingAgentUpdate[];
  completedUpstreamUpdates?: CompletedUpstreamUpdates;
}

type CompletedUpstreamUpdates = ReadonlyMap<string, { phase: ContainerUpdateOperationPhase }>;

export interface AcceptedUpdateDispatchGroup {
  accepted: AcceptedContainerUpdateRequest[];
  dependencyContext: Container[];
  pendingAgentUpdates?: PendingAgentUpdate[];
  completedUpstreamUpdates?: CompletedUpstreamUpdates;
}

export interface RejectedContainerUpdateRequest {
  container: Container;
  message: string;
  statusCode: number;
}

export interface ContainerUpdateRequestBatchResult {
  accepted: AcceptedContainerUpdateRequest[];
  rejected: RejectedContainerUpdateRequest[];
}

type PreparedContainerUpdateRequest = {
  container: Container;
  trigger: ResolvedUpdateTrigger;
};

interface EnqueueContainerUpdateOptions {
  trigger?: UpdateTriggerLike;
  triggerTypes?: UpdateTriggerType[];
  operationId?: string;
  allowSoftPolicyOverride?: boolean;
  source?: 'automatic' | 'manual';
}

export interface RequestContainerUpdateOptions
  extends Omit<EnqueueContainerUpdateOptions, 'allowSoftPolicyOverride' | 'source'> {}

const DEFAULT_UPDATE_TRIGGER_TYPES: UpdateTriggerType[] = ['docker', 'dockercompose', 'portainer'];
const log = logger.child({ component: 'updates.request-update' });
const NOTIFY_MODE_REJECTION_MESSAGE = 'Update mode is notify; Drydock will not apply updates';
const MANUAL_MODE_REJECTION_MESSAGE = 'Update mode is manual; automatic updates are disabled';
const GROUP_MODE_REJECTION_PATTERN =
  /^Group policy '.*' allows (?:manual updates|notifications) only$/s;
const ACTION_POLICY_NOT_AUTO_REJECTION_MESSAGE =
  'Action policy for this trigger does not permit automatic updates for this container';

export class UpdateRequestError extends Error {
  statusCode: number;
  /** Set when the container was refused only because there is nothing to apply. */
  noWork: boolean;

  constructor(statusCode: number, message: string, noWork = false) {
    super(message);
    this.name = 'UpdateRequestError';
    this.statusCode = statusCode;
    this.noWork = noWork;
  }
}

export function isUpdateModeAdmissionRejection(
  rejection: Pick<RejectedContainerUpdateRequest, 'message' | 'statusCode'>,
): boolean {
  return (
    rejection.statusCode === 409 &&
    (rejection.message === NOTIFY_MODE_REJECTION_MESSAGE ||
      rejection.message === MANUAL_MODE_REJECTION_MESSAGE ||
      GROUP_MODE_REJECTION_PATTERN.test(rejection.message))
  );
}

function toRejectedContainerUpdateRequest(
  container: Container,
  error: UpdateRequestError,
): RejectedContainerUpdateRequest {
  return {
    container,
    message: error.message,
    statusCode: error.statusCode,
  };
}

function isResolvedUpdateTrigger(trigger: unknown): trigger is ResolvedUpdateTrigger {
  return (
    typeof trigger === 'object' &&
    trigger !== null &&
    typeof (trigger as { type?: unknown }).type === 'string' &&
    typeof (trigger as { getId?: unknown }).getId === 'function'
  );
}

export function resolveUpdateTrigger(
  container: Container,
  options: EnqueueContainerUpdateOptions,
): ResolvedUpdateTrigger {
  const providedTrigger = options.trigger;
  if (providedTrigger) {
    if (!isResolvedUpdateTrigger(providedTrigger)) {
      throw new UpdateRequestError(500, 'Invalid update trigger');
    }
    if (!DEFAULT_UPDATE_TRIGGER_TYPES.includes(providedTrigger.type as UpdateTriggerType)) {
      throw new UpdateRequestError(400, 'Trigger is not a container update trigger');
    }
    if (!isTriggerCompatibleWithContainer(providedTrigger, container)) {
      throw new UpdateRequestError(404, NO_DOCKER_TRIGGER_FOUND_ERROR);
    }

    const resolvedPolicy = resolveForTrigger(
      providedTrigger as unknown as ActionPolicyTrigger,
      container,
    );
    if (resolvedPolicy.state === 'blocked') {
      if (resolvedPolicy.reason === 'excluded' && resolvedPolicy.excludedBy === 'group') {
        throw new UpdateRequestError(
          409,
          groupTriggerExcludedMessage(
            (container.groupPolicy as NonNullable<Container['groupPolicy']>).group,
            findMatchingGroupExcludeEntries(providedTrigger.getId(), container),
          ),
        );
      }
      if (resolvedPolicy.reason === 'excluded') {
        throw new UpdateRequestError(
          409,
          `Trigger excluded ${describeRoutingOrigin(container, 'actionTriggerExclude')}='${container.actionTriggerExclude}'.`,
        );
      }
      throw new UpdateRequestError(
        409,
        container.actionTriggerInclude
          ? `Trigger not matched ${describeRoutingOrigin(container, 'actionTriggerInclude')}='${container.actionTriggerInclude}'.`
          : `Trigger not matched ${describeRoutingOrigin(container, 'actionTriggerInclude')}.`,
      );
    }
    return providedTrigger;
  }

  // Routed through the action-policy resolver's hybrid multi-trigger walk
  // (spec-6.0.1-action-policy.md) rather than the plain agent/compose
  // compatibility lookup: a candidate that resolves `not-included` is no
  // longer eligible to be the resolved trigger, even though it would have
  // been returned (and, before the slice-6 soft->hard flip, admitted) prior
  // to this wiring. An explicit `dd.action.exclude` hit is still returned
  // (hard stop) so eligibility's `trigger-excluded` messaging is unchanged
  // by this slice. `options.triggerTypes` is honored via `selectActionTrigger`'s
  // own `triggerTypes` option: when provided, candidates whose type is not in
  // the list are excluded before ranking, so a narrower caller-supplied scope
  // (e.g. compose-only) can never fall through to a type it didn't ask for.
  const selection = selectActionTrigger(
    registry.getState().trigger as unknown as Record<string, ActionPolicyTrigger> | undefined,
    container,
    {
      requireAuto: false,
      preferManual: options.source === 'manual',
      triggerTypes: options.triggerTypes,
    },
  );
  if (!selection) {
    throw new UpdateRequestError(404, NO_DOCKER_TRIGGER_FOUND_ERROR);
  }
  return selection.trigger as unknown as ResolvedUpdateTrigger;
}

function getActiveUpdateOperationForContainer(container: Container) {
  // Scoped to the container's own agent: container ids are only unique per
  // host, so another agent's row naming this id must not block the update.
  const byId = updateOperationStore.getActiveOperationByContainerId(container.id, {
    agent: container.agent,
  });
  if (byId) {
    return byId;
  }

  // Fall back to identity-scoped lookup so that identically-named containers
  // on different agents do not produce a false 409 (issue #411).
  return updateOperationStore.getActiveOperationByContainerIdentity(container.identityKey);
}

// Complete map covers every UpdateBlockerReason so callers never hit a missing
// entry; soft reasons get 409 because they are not expected to reach this code
// path (callers gate via getPrimaryHardBlocker), but if they ever do we still
// return a sensible status code instead of undefined.
const HARD_BLOCKER_STATUS: Record<UpdateBlockerReason, number> = {
  'no-update-available': 400,
  'agent-mismatch': 404,
  'no-update-trigger-configured': 404,
  'rollback-container': 409,
  'security-scan-blocked': 409,
  'last-update-rolled-back': 409,
  'active-operation': 409,
  'self-update-unavailable': 409,
  snoozed: 409,
  'skip-tag': 409,
  'skip-digest': 409,
  'maturity-not-reached': 409,
  'maturity-releases-not-reached': 409,
  'threshold-not-reached': 409,
  'trigger-excluded': 409,
  'trigger-not-included': 409,
  'group-notify-only': 409,
  // soft — manual callers do not reach this code path but the map must be exhaustive
  'maintenance-window-closed': 409,
  'update-available-rule-disabled': 409,
};

function statusCodeForHardBlocker(blocker: UpdateBlocker): number {
  return HARD_BLOCKER_STATUS[blocker.reason];
}

function markAcceptedQueuedOperationFailed(operationId: string, error: unknown) {
  const operation = updateOperationStore.getOperationById(operationId);
  if (operation?.status !== 'queued') {
    return;
  }

  // Issue #410 Part B / #421: if this failure looks like a stale-container
  // 404/409 or a compose "no longer exists" AND there is a recent succeeded op
  // for the same container identity, the duplicate update already succeeded —
  // reclassify to `expired` so no false "update failed" notification fires.
  // Passing operationId activates the active-op check (issue #421) for when
  // the winner is still in flight.
  if (
    isDuplicateStyleError(error) &&
    operation.containerName &&
    classifyDuplicateOpTerminalStatus(
      error,
      operation.containerIdentityKey,
      undefined,
      operationId,
    ) === 'expired'
  ) {
    updateOperationStore.markOperationTerminal(operationId, {
      status: 'expired',
      phase: 'expired',
      lastError: getErrorMessage(error),
    });
    return;
  }

  updateOperationStore.markOperationTerminal(operationId, {
    status: 'failed',
    phase: 'failed',
    lastError: getErrorMessage(error),
  });
}

function formatAcceptedDispatchContext(accepted: AcceptedContainerUpdateRequest[]): string {
  if (accepted.length === 1) {
    const entry = accepted[0];
    return `${sanitizeLogParam(entry.container.name || entry.container.id || '<unknown>')} (operation ${sanitizeLogParam(entry.operationId)})`;
  }

  const operationIds = accepted
    .map((entry) => sanitizeLogParam(entry.operationId, 80))
    .filter((operationId) => operationId !== '')
    .join(', ');
  return `${accepted.length} accepted updates${operationIds ? ` (operations ${operationIds})` : ''}`;
}

/**
 * The gates every admission shares, whatever it installs: the current group policy, no
 * active operation, and an update mode that permits this source. Returns the container
 * with its current group policy.
 */
export function admitContainerForSource(
  requested: Container,
  source: 'automatic' | 'manual',
  /** The caller's own operation, when it rechecks an admission it already holds. */
  ownOperationId?: string,
): Container {
  // Every source reads the group rule live, as the global mode is. A container handed in
  // (a scan's, or a stored member) carries a group snapshot that lags whenever a policy
  // was saved since, or a member projection write failed after the policy committed, and a
  // stale snapshot must never admit what the current policy holds.
  const container = withCurrentGroupPolicy(requested);
  // Active-operation gate first — preserves the original error wording for callers that
  // distinguish "queued" vs "in progress" by message text.
  const activeOperation = getActiveUpdateOperationForContainer(container);
  if (activeOperation && (!ownOperationId || activeOperation.id !== ownOperationId)) {
    throw new UpdateRequestError(
      409,
      `Container update already ${activeOperation.status === 'queued' ? 'queued' : 'in progress'}`,
    );
  }

  // The global mode, lowered to the group's when its policy is stricter. A group can only
  // restrict, so this is never more permissive than the global mode alone.
  const ceiling = resolveUpdateModeCeiling(container, getUpdateMode());
  const updateMode = ceiling.value;
  const groupCeiling = ceiling.source === 'group' ? ceiling.group : undefined;
  if (updateMode === 'notify') {
    throw new UpdateRequestError(
      409,
      groupCeiling === undefined
        ? NOTIFY_MODE_REJECTION_MESSAGE
        : groupUpdateModeRejectionMessage(groupCeiling, 'notify'),
    );
  }
  if (updateMode === 'manual' && source === 'automatic') {
    throw new UpdateRequestError(
      409,
      groupCeiling === undefined
        ? MANUAL_MODE_REJECTION_MESSAGE
        : groupUpdateModeRejectionMessage(groupCeiling, 'manual'),
    );
  }

  return container;
}

/** Refuse a container that any hard eligibility blocker holds. */
export function assertNoHardUpdateBlocker(container: Container): UpdateEligibility {
  const eligibility = computeUpdateEligibility(container, {
    triggers: registry.getState().trigger,
    getActiveOperation: () => undefined,
    isSelfUpdateAvailable: isSelfUpdateAvailable(container),
  });
  const hardBlocker = getPrimaryHardBlocker(eligibility);
  if (hardBlocker && hardBlocker.reason !== 'no-update-available') {
    throw new UpdateRequestError(statusCodeForHardBlocker(hardBlocker), hardBlocker.message);
  }
  return eligibility;
}

function prepareContainerUpdateRequest(
  requested: Container,
  options: EnqueueContainerUpdateOptions = {},
  allowDependencyRestart = false,
): PreparedContainerUpdateRequest {
  // The lower-level enqueue path is used by watcher-driven action triggers.
  // Manual/API callers go through requestContainerUpdate(s), which explicitly
  // override this to manual. Defaulting to automatic keeps future internal
  // callers fail-closed when the global mode is manual.
  const source = options.source ?? 'automatic';
  const container = admitContainerForSource(requested, source);

  // A locally built image has no registry copy to pull. Its candidate is the declared
  // upstream base (dd.registry.lookup.image), so an update action would replace the user's
  // build with stock upstream. Restart-kind dependents never pull and stay admitted.
  if (isLocalBuildContainer(container) && container.dependsOnAction !== 'restart') {
    throw new UpdateRequestError(409, LOCAL_BUILD_UPDATE_REFUSAL_MESSAGE);
  }

  // A user-initiated request may intentionally override a soft policy gate. Those
  // gates suppress the public updateAvailable getter, but the raw candidate is
  // still present in image/result and remains safe to pass through hard-blocker
  // enforcement below. Reject only when there is genuinely no candidate.
  //
  // dd.depends_on.action=restart entries are exempt: a restart-kind dependent
  // is designed to never carry its own image update (design §3) — it's
  // admitted here so it gets a real operation record and passes through the
  // same dedup/mode/hard-blocker gates as any other request. Admission alone
  // does not decide restart-vs-update dispatch: if this container turns out
  // to have its own update anyway, the wave dispatcher's
  // resolveDependencyActionKind (dependency-graph.ts) routes it through the
  // normal trigger instead of restartDependentContainer() (PR #681 review #2/#3).
  // The exemption only applies when the caller resolved the dependency edge
  // inside the requested batch (allowDependencyRestart). Otherwise the
  // dispatcher would see no edge and run a full pull-and-recreate for a
  // container that has no update.
  if (
    !container.updateAvailable &&
    !(options.allowSoftPolicyOverride === true && hasRawUpdate(container)) &&
    !(allowDependencyRestart && container.dependsOnAction === 'restart')
  ) {
    throw new UpdateRequestError(400, 'No update available for this container', true);
  }

  // Reject on any hard eligibility blocker. `trigger-not-included`/`trigger-excluded`
  // became hard in v1.7.0 (spec-6.0.1-action-policy.md slice 6) — see DEPRECATIONS.md —
  // so a container the action-policy resolver did not authorize is now rejected here too,
  // same as any other hard blocker. Soft blockers (snooze, threshold, maturity,
  // skip-tag/digest) still allow manual update — that mirrors the badge layer's "warn but
  // allow" stance for user-policy gates.
  //
  // The raw-candidate check above is the source of truth for "an update exists"
  // when a soft gate deliberately makes updateAvailable false.
  //
  // isAgentPendingRegistration is deliberately NOT wired in here. That softening
  // exists only for display surfaces (container list, SSE enrichment) — admission
  // stays hard/fail-closed so a hard agent-mismatch can never be bypassed to enqueue
  // an update through a wrong-agent trigger during the component re-registration
  // window. See issue #605.
  const eligibility = assertNoHardUpdateBlocker(container);

  const trigger = resolveUpdateTrigger(container, options);

  // Defense-in-depth (spec-6.0.1-action-policy.md): now that trigger-excluded/
  // trigger-not-included are 'hard' (slice 6), the hard-blocker check above already
  // rejects a not-included/excluded container regardless of source. This guard stays
  // as belt-and-suspenders for automatic (watcher-driven) admission specifically —
  // it must never fire through anything short of a resolved 'auto' policy even in a
  // future where a not-included/excluded reason's severity changes again — while
  // manual/API callers (source 'manual') keep admitting both 'manual' and 'auto' states.
  if (source === 'automatic') {
    const resolvedPolicy = resolveForTrigger(trigger as unknown as ActionPolicyTrigger, container);
    if (resolvedPolicy.state !== 'auto') {
      throw new UpdateRequestError(409, ACTION_POLICY_NOT_AUTO_REJECTION_MESSAGE);
    }
  }

  if (source === 'automatic') {
    recordSecurityFastLaneAudit(container, eligibility, trigger);
  }

  return {
    container,
    trigger,
  };
}

/**
 * One audit entry per automatic admission that only got through because the security fast
 * lane lifted a hold. The maintenance window is read live here: eligibility never carries it
 * for admission, and the trigger's own deferral gate already stood down for this container.
 */
function recordSecurityFastLaneAudit(
  container: Container,
  eligibility: UpdateEligibility,
  trigger: ResolvedUpdateTrigger,
): void {
  const fastLane = eligibility.securityFastLane;
  if (!fastLane) {
    return;
  }
  const bypassed = [...fastLane.bypassedHolds];
  if (getContainerMaintenanceWindowOpen(container, registry.getState().watcher) === false) {
    bypassed.push('maintenance-window-closed');
  }
  if (bypassed.length === 0) {
    return;
  }
  const more = fastLane.fixedCount - fastLane.fixedIds.length;
  auditStore.insertAudit({
    id: '',
    timestamp: new Date().toISOString(),
    action: 'security-fast-lane',
    containerName: fullName(container),
    containerImage: container.image?.name,
    fromVersion: container.updateKind?.localValue,
    toVersion: container.updateKind?.remoteValue,
    updateKind: container.updateKind?.kind,
    semverDiff: container.updateKind?.semverDiff,
    triggerName: trigger.getId(),
    status: 'info',
    details: `Security fast lane: fixes ${fastLane.fixedCritical} critical and ${fastLane.fixedHigh} high${fastLane.fixedKev ? ` and ${fastLane.fixedKev} other KEV` : ''} (${fastLane.fixedIds.join(', ')}${more > 0 ? `, +${more} more` : ''}); lifted ${bypassed.join(', ')}`,
  });
}

export function createAcceptedContainerUpdateRequest(
  prepared: PreparedContainerUpdateRequest,
  batchMetadata?: UpdateQueueBatchMetadata,
  providedOperationId?: string,
): AcceptedContainerUpdateRequest {
  // A caller-supplied id is only unique by convention: LokiJS indexes data.id
  // without a unique constraint, so inserting a duplicate leaves two rows that
  // findOne resolves to the newest, stranding the original as permanently
  // queued and letting a later queue turn overwrite the other container's row.
  // Reject it here, where the id is first used, rather than in the store.
  if (providedOperationId && updateOperationStore.getOperationById(providedOperationId)) {
    throw new UpdateRequestError(409, 'Update operation id already exists');
  }
  const operationId = providedOperationId ?? crypto.randomUUID();

  // Suppress the `queued` SSE when no global concurrency cap is configured:
  // every accepted update runs as soon as it is dispatched, so the UI would
  // otherwise see a useless "Queued" flash for the microsecond between insert
  // and the executor's `in-progress` transition. With a cap in place, real
  // waiting can occur — keep the SSE so users see the queue.
  const skipChangeEvent = !hasUpdateConcurrencyCap();

  updateOperationStore.insertOperation(
    {
      id: operationId,
      containerId: prepared.container.id,
      containerName: prepared.container.name,
      container: prepared.container,
      triggerName: prepared.trigger.getId(),
      status: 'queued',
      phase: 'queued',
      ...batchMetadata,
    },
    { skipChangeEvent },
  );

  return {
    container: prepared.container,
    operationId,
    trigger: prepared.trigger,
  };
}

export function buildAcceptedUpdateRuntimeContext(
  accepted: AcceptedContainerUpdateRequest[],
): Record<string, unknown> {
  if (accepted.length === 1) {
    return { operationId: accepted[0].operationId };
  }

  return {
    operationIds: Object.fromEntries(
      accepted
        .filter((entry) => typeof entry.container.id === 'string' && entry.container.id !== '')
        .map((entry) => [entry.container.id, entry.operationId]),
    ),
  };
}

export async function enqueueContainerUpdate(
  container: Container,
  options: EnqueueContainerUpdateOptions = {},
): Promise<AcceptedContainerUpdateRequest> {
  return createAcceptedContainerUpdateRequest(
    prepareContainerUpdateRequest(container, options),
    undefined,
    options.operationId,
  );
}

/**
 * Reject everything downstream of a rejected container, directly or through others: it must
 * not be updated without the upstream it depends on.
 */
export function rejectDependentsOfRejected<T extends { container: Container }>(
  prepared: T[],
  rejected: readonly Container[],
  edges: DependencyEdge[],
  nameUpstream: (upstream: Container) => string = (upstream) => upstream.id,
): { admitted: T[]; blocked: RejectedContainerUpdateRequest[] } {
  const dependentsByDependency = buildDependentsByDependency(edges);
  const upstreamByContainerId = new Map<string, Container>();
  for (const upstream of rejected) {
    for (const dependentId of collectTransitiveDependents(upstream.id, dependentsByDependency)) {
      upstreamByContainerId.set(dependentId, upstream);
    }
  }

  const admitted: T[] = [];
  const blocked: RejectedContainerUpdateRequest[] = [];
  for (const entry of prepared) {
    const upstream = upstreamByContainerId.get(entry.container.id);
    if (!upstream) {
      admitted.push(entry);
      continue;
    }
    blocked.push({
      container: entry.container,
      message: `Required upstream dependency ${nameUpstream(upstream)} was not admitted`,
      statusCode: 409,
    });
  }
  return { admitted, blocked };
}

export async function enqueueContainerUpdates(
  containers: Container[],
  options: EnqueueContainerUpdateOptions = {},
): Promise<ContainerUpdateRequestBatchResult> {
  let preparedAccepted: PreparedContainerUpdateRequest[] = [];
  const rejected: RejectedContainerUpdateRequest[] = [];
  // Rejections that only mean "nothing to apply" must not block dependents.
  const noWorkRejections = new Set<RejectedContainerUpdateRequest>();

  const { edges } = buildDependencyGraph(containers, {
    crossHostOrdering: getCrossHostOrderingEnabled(),
  });
  const containerIdsWithResolvedDependsOn = collectContainerIdsWithResolvedDependsOn(edges);

  for (const container of containers) {
    try {
      preparedAccepted.push(
        prepareContainerUpdateRequest(
          container,
          options,
          resolveDependencyActionKind(container, containerIdsWithResolvedDependsOn) === 'restart',
        ),
      );
    } catch (error: unknown) {
      if (error instanceof UpdateRequestError) {
        const rejection = toRejectedContainerUpdateRequest(container, error);
        rejected.push(rejection);
        if (error.noWork) {
          noWorkRejections.add(rejection);
        }
        continue;
      }
      throw error;
    }
  }

  const lifecycleSupported: PreparedContainerUpdateRequest[] = [];
  for (const prepared of preparedAccepted) {
    const actionKind = resolveDependencyActionKind(
      prepared.container,
      containerIdsWithResolvedDependsOn,
    );
    if (actionKind === 'restart' && isAgentLifecycleUnsupported(prepared.container)) {
      rejected.push({
        container: prepared.container,
        message: AGENT_LIFECYCLE_UNSUPPORTED_ERROR,
        statusCode: 501,
      });
      continue;
    }
    lifecycleSupported.push(prepared);
  }
  preparedAccepted = lifecycleSupported;

  // With cross-host ordering on, an entry on an agent that is offline or unknown
  // is rejected before anything starts (COMM-219 S3). Its dependents are then
  // rejected through the rejected-upstream path below. Flag off keeps today's
  // behavior: the dispatch itself fails against the unreachable agent.
  if (getCrossHostOrderingEnabled()) {
    const reachable: PreparedContainerUpdateRequest[] = [];
    for (const prepared of preparedAccepted) {
      const agentName = prepared.container.agent;
      if (agentName && !getAgent(agentName)?.isConnected) {
        rejected.push({
          container: prepared.container,
          message: `Agent ${agentName} is offline or unknown; the update was not started`,
          statusCode: 503,
        });
        continue;
      }
      reachable.push(prepared);
    }
    preparedAccepted = reachable;
  }

  const dependencyAdmission = rejectDependentsOfRejected(
    preparedAccepted,
    rejected
      .filter((rejection) => !noWorkRejections.has(rejection))
      .map((rejection) => rejection.container),
    edges,
  );
  preparedAccepted = dependencyAdmission.admitted;
  rejected.push(...dependencyAdmission.blocked);

  // A restart-only dependent has no work of its own: keep it only when an
  // upstream in this batch will actually run (an update, or a restart that is
  // itself activated). A current upstream alone is not a reason to restart it.
  const actionKindOf = (prepared: PreparedContainerUpdateRequest) =>
    resolveDependencyActionKind(prepared.container, containerIdsWithResolvedDependsOn);
  const activeIds = new Set(
    preparedAccepted
      .filter((prepared) => actionKindOf(prepared) === 'update')
      .map((prepared) => prepared.container.id),
  );
  const pendingRestarts = preparedAccepted.filter(
    (prepared) => actionKindOf(prepared) === 'restart',
  );
  let activated = true;
  while (activated) {
    activated = false;
    for (const prepared of pendingRestarts) {
      if (
        !activeIds.has(prepared.container.id) &&
        edges.some((edge) => edge.from === prepared.container.id && activeIds.has(edge.to))
      ) {
        activeIds.add(prepared.container.id);
        activated = true;
      }
    }
  }
  preparedAccepted = preparedAccepted.filter((prepared) => {
    if (activeIds.has(prepared.container.id)) {
      return true;
    }
    rejected.push({
      container: prepared.container,
      message: 'No upstream dependency update to restart this container for',
      statusCode: 409,
    });
    return false;
  });

  const queueTotal = preparedAccepted.length;
  const batchId = queueTotal > 1 ? crypto.randomUUID() : undefined;
  // Only honor the caller-supplied operationId for single-container batches.
  // Multi-container batches generate one UUID per container to keep rows distinct.
  const singleContainerOperationId =
    queueTotal === 1 && options.operationId ? options.operationId : undefined;
  const accepted = preparedAccepted.map((prepared, index) =>
    createAcceptedContainerUpdateRequest(
      prepared,
      batchId
        ? {
            batchId,
            queuePosition: index + 1,
            queueTotal,
          }
        : undefined,
      singleContainerOperationId,
    ),
  );

  return {
    accepted,
    rejected,
  };
}

type SkipDependencyInfo =
  | {
      reason: 'upstream-failed';
      blockingContainerId: string;
      blockingOperationId: string;
    }
  | {
      reason: 'upstream-unconfirmed';
      blockingContainerId: string;
      blockingOperationId: string;
      timeoutMs: number;
    };

function describeSkipDependency(skipInfo: SkipDependencyInfo): string {
  const upstream = `upstream dependency ${sanitizeLogParam(skipInfo.blockingContainerId)}`;
  const operation = `operation ${sanitizeLogParam(skipInfo.blockingOperationId)}`;
  if (skipInfo.reason === 'upstream-unconfirmed') {
    return `Skipped: ${upstream} did not report an outcome within ${skipInfo.timeoutMs}ms (${operation})`;
  }
  return `Skipped: ${upstream} failed (${operation})`;
}

function markEntrySkippedDependency(
  entry: AcceptedContainerUpdateRequest,
  skipInfo: SkipDependencyInfo,
): void {
  updateOperationStore.markOperationTerminal(entry.operationId, {
    status: 'skipped-dependency',
    phase: 'skipped-dependency',
    skippedDependencyReason: skipInfo.reason,
    blockingContainerId: skipInfo.blockingContainerId,
    blockingOperationId: skipInfo.blockingOperationId,
    lastError: describeSkipDependency(skipInfo),
  });
}

/**
 * Dispatch already-accepted update requests wave by wave, ordered by the
 * dependency graph resolved over this batch's own containers (v1.7 Phase 6.1,
 * #219 — design §3). A batch with no `dd.depends_on` edges resolves to a
 * single wave containing every entry, which is dispatched exactly as before
 * this feature existed — this is a strict no-op for the common case.
 *
 * Entries whose `dependsOnAction` label resolves to `restart` are dispatched
 * via the dependency-chain restart primitive instead of the trigger's normal
 * pull/update lifecycle (no pull, no SecurityGate, no rollback monitor — a
 * same-image restart isn't an update) — but only when genuinely restart-only:
 * `resolveDependencyActionKind` requires a resolved `dependsOn` edge for this
 * entry in this batch's graph AND no update of its own. A `restart` label
 * with no resolved edge, or one whose own update is available, dispatches
 * through the normal trigger instead (PR #681 review #2/#3).
 *
 * If an entry fails, its transitive dependents (via the resolved graph) are
 * never dispatched — they are terminalised as `skipped-dependency` instead,
 * recording which upstream container/operation blocked them. Entries outside
 * the failed chain are unaffected: they occupy their own wave slot and run
 * exactly as they would have without this feature.
 *
 * A restart-only entry whose upstreams all replaced nothing (dry run or staged)
 * is not restarted; its operation closes in the upstream's phase.
 */
export async function runAcceptedContainerUpdates(
  accepted: AcceptedContainerUpdateRequest[],
  options: AcceptedUpdateDispatchOptions = {},
): Promise<void> {
  if (accepted.length === 0) {
    return;
  }

  const concurrency = options.concurrency ?? accepted.length;
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new Error(`Accepted update dispatch concurrency must be a positive integer`);
  }

  const entries: WaveEntry[] = [...accepted, ...(options.pendingAgentUpdates ?? [])];
  const entryById = new Map(entries.map((entry) => [entry.container.id, entry]));
  const dependencyContext = options.dependencyContext ?? accepted.map((entry) => entry.container);
  const { nodes, edges, unresolved, ambiguous, crossHostIgnored } = buildDependencyGraph(
    dependencyContext,
    { crossHostOrdering: getCrossHostOrderingEnabled() },
  );
  const { waves } = topologicalSort(nodes, edges);
  const dependentsByDependency = buildDependentsByDependency(edges);
  const containerIdsWithResolvedDependsOn = collectContainerIdsWithResolvedDependsOn(edges);

  if (unresolved.length > 0 || crossHostIgnored.length > 0) {
    log.warn(
      `Dependency graph for this update batch has ${unresolved.length} unresolved target(s) and ${crossHostIgnored.length} cross-host edge(s) ignored; affected containers dispatch unordered relative to those targets`,
    );
  }
  if (ambiguous.length > 0) {
    log.warn(
      `Dependency graph for this update batch has ${ambiguous.length} ambiguous qualified reference(s), each matching more than one container (${ambiguous
        .map((entry) => `${entry.target}: ${entry.candidateIds.join(', ')}`)
        .join(
          '; ',
        )}); those edges were dropped and the dependents dispatch unordered relative to them`,
    );
  }

  let firstError: unknown;
  const toSkip = new Map<string, SkipDependencyInfo>();

  // Containers whose operation succeeded without replacing or restarting anything.
  const unreplaced = new Map<string, 'dryrun' | 'staged'>();
  const recordUnreplaced = (containerId: string, operation: { phase?: string } | undefined) => {
    if (operation?.phase === 'dryrun' || operation?.phase === 'staged') {
      unreplaced.set(containerId, operation.phase);
    }
  };
  const completedUpstreamUpdates = options.completedUpstreamUpdates;
  for (const [id, operation] of completedUpstreamUpdates ?? []) {
    recordUnreplaced(id, operation);
  }
  // The phase to close a restart-only entry in, when none of its upstreams here changed.
  const getUnreplacedUpstreamPhase = (containerId: string) => {
    const upstreamIds = edges
      .filter(
        (edge) =>
          edge.from === containerId &&
          (entryById.has(edge.to) || completedUpstreamUpdates?.has(edge.to)),
      )
      .map((edge) => edge.to);
    return upstreamIds.every((id) => unreplaced.has(id))
      ? unreplaced.get(upstreamIds[0])
      : undefined;
  };

  // With DD_UPDATE_CROSS_HOST_ORDERING on, a remote entry's dispatch only
  // returns the agent's 202 (acceptance), so an agent-hosted entry that has a
  // dependent waits for its operation row to go terminal before the next wave
  // starts. A non-succeeded outcome skips its dependents; no outcome by the
  // deadline skips them as upstream-unconfirmed. An edge agent disconnect fails
  // the waited operation (agent-disconnected), and an SSE agent's reconnect
  // resyncs it; see agent/inflight-operations.ts.
  const crossHostOrdering = getCrossHostOrderingEnabled();
  const crossHostWaitTimeoutMs = crossHostOrdering
    ? getCrossHostWaitTimeoutMs(updateOperationStore.getUpdateOperationActiveTtlMs())
    : 0;
  const hasAcceptedDependent = (containerId: string): boolean =>
    [...collectTransitiveDependents(containerId, dependentsByDependency)].some((dependentId) =>
      entryById.has(dependentId),
    );

  for (const wave of waves) {
    const waveEntries: WaveEntry[] = [];
    for (const id of wave) {
      const entry = entryById.get(id);
      /* The dependency context can include entries rejected during admission,
         so only dispatch wave members that have an accepted operation. */
      if (!entry) {
        continue;
      }
      const skipInfo = toSkip.get(id);
      if (skipInfo && 'trigger' in entry) {
        markEntrySkippedDependency(entry, skipInfo);
        continue;
      }
      waveEntries.push(entry);
    }

    if (waveEntries.length === 0) {
      continue;
    }

    const failedEntriesThisWave: WaveEntry[] = [];
    const unconfirmedEntriesThisWave: WaveEntry[] = [];
    const remoteOutcomeWaits: Promise<void>[] = [];
    let nextIndex = 0;

    async function awaitRemoteOutcome(entry: WaveEntry, agentName: string): Promise<void> {
      // Registered for the whole wait so a reconnecting SSE agent can be asked
      // for this operation's state, and a disconnecting edge agent can fail it.
      const untrack = trackInFlightRemoteOperation(agentName, entry.operationId);
      let outcome: Awaited<ReturnType<typeof awaitOperationTerminal>>;
      try {
        outcome = await awaitOperationTerminal(entry.operationId, {
          timeoutMs: crossHostWaitTimeoutMs,
        });
      } finally {
        untrack();
      }
      if (!('operation' in outcome)) {
        log.warn(
          `Remote update ${sanitizeLogParam(entry.operationId)} for ${sanitizeLogParam(entry.container.id)} reported no terminal outcome within ${crossHostWaitTimeoutMs}ms; skipping its dependents`,
        );
        unconfirmedEntriesThisWave.push(entry);
      } else if (outcome.operation.status !== 'succeeded') {
        failedEntriesThisWave.push(entry);
      } else {
        recordUnreplaced(entry.container.id, outcome.operation);
      }
    }

    async function runRestartEntry(entry: AcceptedContainerUpdateRequest): Promise<void> {
      const upstreamPhase = getUnreplacedUpstreamPhase(entry.container.id);
      if (upstreamPhase) {
        log.info(
          `Not restarting ${sanitizeLogParam(entry.container.id)}: its upstream dependencies replaced no container (${upstreamPhase})`,
        );
      } else {
        await restartDependentContainer(entry.container);
      }
      const phase = upstreamPhase ?? 'succeeded';
      updateOperationStore.markOperationTerminal(entry.operationId, {
        status: 'succeeded',
        phase,
      });
      recordUnreplaced(entry.container.id, { phase });
    }

    async function runUpdateEntry(entry: AcceptedContainerUpdateRequest): Promise<void> {
      await entry.trigger.trigger(entry.container, { operationId: entry.operationId });
      recordUnreplaced(
        entry.container.id,
        updateOperationStore.getOperationById(entry.operationId),
      );
      if (crossHostOrdering && entry.container.agent && hasAcceptedDependent(entry.container.id)) {
        // Don't hold a worker slot while the agent works; the wave as a
        // whole still waits below.
        remoteOutcomeWaits.push(awaitRemoteOutcome(entry, entry.container.agent));
      }
    }

    function trackRemoteDependency(entry: PendingAgentUpdate): void {
      if (hasAcceptedDependent(entry.container.id)) {
        remoteOutcomeWaits.push(awaitRemoteOutcome(entry, entry.agentName));
      }
    }

    async function runNextWaveEntry(): Promise<void> {
      while (nextIndex < waveEntries.length) {
        const entry = waveEntries[nextIndex];
        nextIndex++;
        if ('agentName' in entry) {
          trackRemoteDependency(entry);
          continue;
        }
        const queuedOperation = updateOperationStore.getOperationById(entry.operationId);
        if (queuedOperation?.cancelRequested) {
          // Cancelled by the operator while queued: do not start it, and do
          // not treat it as an upstream failure for dependents.
          continue;
        }
        const actionKind = entry.alwaysRecreate
          ? 'update'
          : resolveDependencyActionKind(entry.container, containerIdsWithResolvedDependsOn);
        try {
          const runEntry = actionKind === 'restart' ? runRestartEntry : runUpdateEntry;
          await runEntry(entry);
        } catch (error: unknown) {
          markAcceptedQueuedOperationFailed(entry.operationId, error);
          failedEntriesThisWave.push(entry);
          firstError ??= error;
        }
      }
    }

    const workerCount = Math.min(concurrency, waveEntries.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        await runNextWaveEntry();
      }),
    );
    // Stryker disable next-line ConditionalExpression,EqualityOperator: Promise.all([]) resolves with nothing to wait on, so the guard only skips one empty microtask tick
    if (remoteOutcomeWaits.length > 0) {
      await Promise.all(remoteOutcomeWaits);
    }

    const skipsThisWave = [
      ...failedEntriesThisWave.map((entry) => ({ entry, unconfirmed: false })),
      ...unconfirmedEntriesThisWave.map((entry) => ({ entry, unconfirmed: true })),
    ];
    for (const { entry: blockingEntry, unconfirmed } of skipsThisWave) {
      const descendants = collectTransitiveDependents(
        blockingEntry.container.id,
        dependentsByDependency,
      );
      for (const descendantId of descendants) {
        if (!toSkip.has(descendantId)) {
          const blocking = {
            blockingContainerId: blockingEntry.container.id,
            blockingOperationId: blockingEntry.operationId,
          };
          toSkip.set(
            descendantId,
            unconfirmed
              ? { reason: 'upstream-unconfirmed', timeoutMs: crossHostWaitTimeoutMs, ...blocking }
              : { reason: 'upstream-failed', ...blocking },
          );
        }
      }
    }
  }

  if (firstError) {
    throw firstError;
  }
}

/**
 * Dispatch already-accepted update requests in the background. Per-operation
 * failures are terminalised inside the lifecycle handler (see Docker.ts). Log
 * the background rejection for operators, then swallow it to avoid unhandled
 * rejections.
 */
export function dispatchAccepted(
  accepted: AcceptedContainerUpdateRequest[],
  options: AcceptedUpdateDispatchOptions = {},
): void {
  void runAcceptedContainerUpdates(accepted, options).catch((error: unknown) => {
    log.warn(
      `Accepted update dispatch failed for ${formatAcceptedDispatchContext(accepted)}: ${sanitizeLogParam(getErrorMessage(error), 500)}`,
    );
  });
}

/**
 * Dispatch independent accepted batches sequentially in the background. Each
 * batch gets its own dependency graph while the configured concurrency remains
 * a process-wide startup cap instead of multiplying across recovered batches.
 */
export function dispatchAcceptedGroups(
  groups: AcceptedUpdateDispatchGroup[],
  options: Pick<AcceptedUpdateDispatchOptions, 'concurrency'> = {},
): void {
  void (async () => {
    for (const group of groups) {
      try {
        await runAcceptedContainerUpdates(group.accepted, {
          ...options,
          dependencyContext: group.dependencyContext,
          pendingAgentUpdates: group.pendingAgentUpdates,
          completedUpstreamUpdates: group.completedUpstreamUpdates,
        });
      } catch (error: unknown) {
        log.warn(
          `Accepted update dispatch failed for ${formatAcceptedDispatchContext(group.accepted)}: ${sanitizeLogParam(getErrorMessage(error), 500)}`,
        );
      }
    }
  })();
}

export async function requestContainerUpdate(
  container: Container,
  options: RequestContainerUpdateOptions = {},
): Promise<AcceptedContainerUpdateRequest> {
  const accepted = await enqueueContainerUpdate(container, {
    ...options,
    allowSoftPolicyOverride: true,
    source: 'manual',
  });
  dispatchAccepted([accepted]);
  return accepted;
}

export async function requestContainerUpdates(
  containers: Container[],
  options: RequestContainerUpdateOptions = {},
): Promise<ContainerUpdateRequestBatchResult> {
  const result = await enqueueContainerUpdates(containers, {
    ...options,
    allowSoftPolicyOverride: true,
    source: 'manual',
  });
  dispatchAccepted(result.accepted, { dependencyContext: containers });
  return result;
}
