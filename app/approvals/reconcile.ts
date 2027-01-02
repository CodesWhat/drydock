/**
 * Approval reconciler (spec-ca-2-approval-queue.md, slice 2).
 *
 * The ledger stores decisions; the candidate set stays derived. Every watch cycle
 * re-answers "should this candidate be in the queue?" and this module makes the stored
 * rows agree with that answer, so it is idempotent by construction: an unchanged
 * container produces the same verdict on every cycle and a row that already matches it is
 * left untouched. Nothing here re-derives eligibility — `classifyApprovalCandidate` owns
 * that, so the queue can never disagree with the Update button about the same container.
 *
 * **The ledger is controller-owned (the DR-8 lesson).** The only writers are the listeners
 * registered below, they are registered only from the controller branch of the entrypoint,
 * and nothing under `app/agent` touches the approval store. An agent's containers do reach
 * these listeners, which is the point (an agent-owned candidate belongs in the queue), but
 * only through `processAuthoritativeContainers`, which drops a container the agent does not
 * own before it emits anything: a `dd:container_sync` frame naming a foreign id emits an
 * empty batch and mints nothing. So an agent can never mint a row for a container it does
 * not own, and can never decide or resolve any row at all. The record's `agent` field is a
 * filter, not a capability.
 *
 * Every listener is failure-isolated. Reconciliation is bookkeeping that hangs off the
 * watch cycle, and the update lifecycle awaits the same emit chain, so a store error here
 * must never propagate into the cycle that produced the report.
 */
import { redactContainerRuntimeEnv } from '../api/container/shared.js';
import { getConfiguredPublicUrl, getServerConfiguration } from '../configuration/index.js';
import {
  type ContainerLifecycleEventPayload,
  type ContainerUpdateAppliedEvent,
  type ContainerUpdateFailedEventPayload,
  emitApprovalPendingNotification,
  registerContainerRemoved,
  registerContainerReport,
  registerContainerReports,
  registerContainerUpdateApplied,
  registerContainerUpdateFailed,
} from '../event/index.js';
import logger from '../log/index.js';
import type { ActionPolicyTrigger } from '../model/action-policy.js';
import {
  type ApprovalOutcome,
  type ApprovalRecord,
  type ApprovalResolution,
  buildApprovalRecordInput,
  chooseApprovalCandidate,
  classifyApprovalCandidate,
  isApprovalResolved,
  isSameApprovalCandidate,
} from '../model/approval.js';
import type { Container, ContainerReport } from '../model/container.js';
import * as registry from '../registry/index.js';
import {
  type ApprovalPatch,
  findApprovalByContainerAndCandidate,
  findApprovalByOperationId,
  findApprovalsByContainerId,
  insertApproval,
  reopenApproval,
  updateApproval,
} from '../store/approval.js';
import { withCurrentGroupPolicy } from '../store/group-policy.js';
import { getUpdateMode } from '../store/settings.js';
import { getOperationById } from '../store/update-operation.js';
import { isSelfUpdateAvailable } from '../triggers/providers/docker/self-update-availability.js';
import { getErrorMessage } from '../util/error.js';
import { announceApprovalEvent } from './events.js';

const log = logger.child({ component: 'approvals' });

/** Handler id, so the reconciler's position in the ordered emit chain is deterministic. */
const APPROVAL_HANDLER_ID = 'approvals';

let deregistrations: Array<() => void> = [];

function getActionTriggers(): Record<string, ActionPolicyTrigger> | undefined {
  return registry.getState().trigger as unknown as Record<string, ActionPolicyTrigger>;
}

/**
 * A row still waiting on an operator: never resolved out of the queue, and never decided
 * by one. An approved row points at a running operation and a rejected row is a recorded
 * answer — neither is the reconciler's to supersede or withdraw.
 */
function isOpen(record: ApprovalRecord): boolean {
  if (isApprovalResolved(record)) {
    return false;
  }
  return record.decision === 'pending' || record.decision === 'deferred';
}

function resolveRows(
  records: ApprovalRecord[],
  resolution: ApprovalResolution,
  extra: ApprovalPatch = {},
): void {
  const resolvedAt = new Date().toISOString();
  for (const record of records) {
    const patch: ApprovalPatch = { ...extra, resolution, resolvedAt };
    updateApproval(record.id, patch);
    announceApprovalEvent('resolved', { ...record, ...patch });
  }
}

/**
 * Make the rows for one container agree with the current verdict. Runs for every
 * container on every watch cycle, including unchanged ones — a candidate can leave the
 * queue without its container changing (the global update mode flipped, a trigger's
 * policy changed), and `changed` only describes the detection result.
 * @param container
 */
function reconcileContainer(reported: Container | undefined): void {
  if (!reported?.id) {
    return;
  }
  // The group rule is read live, as the global mode is: a report is built at store-write
  // time and can predate a policy saved since, which would resolve a row `auto-applied` on
  // a stale read that the dedupe on container and candidate below never requeues.
  const container = chooseApprovalCandidate(withCurrentGroupPolicy(reported), getActionTriggers());

  const rows = findApprovalsByContainerId(container.id);
  const openRows = rows.filter(isOpen);
  const verdict = classifyApprovalCandidate(
    container,
    getActionTriggers(),
    getUpdateMode(),
    // Resolved per container: it depends on this container's watcher configuration, and
    // it is the difference between Drydock's own container being queueable and its
    // `self-update-unavailable` hard blocker firing.
    { isSelfUpdateAvailable: isSelfUpdateAvailable(container) },
  );

  if (verdict === 'no-candidate') {
    resolveRows(openRows, 'candidate-withdrawn');
    return;
  }

  const input = buildApprovalRecordInput(container);
  if (input === undefined) {
    // A created-date-only detection on a legacy v1 manifest: a real candidate that will
    // not name itself. It cannot be inserted (nothing to dedupe on) and it cannot resolve
    // an existing row either, because there is no ref to compare against.
    return;
  }

  // A row pointing at a different candidate is stale whatever the new candidate's own
  // fate is — the operator would otherwise be asked to approve a version that is no
  // longer the one on offer.
  resolveRows(
    openRows.filter((row) => !isSameApprovalCandidate(row, input)),
    'superseded',
  );
  const currentRows = openRows.filter((row) => isSameApprovalCandidate(row, input));

  if (verdict === 'auto-dispatch') {
    // The normal trigger path owns this candidate now, so the row would sit pending
    // forever behind an update that is about to happen without an operator.
    resolveRows(currentRows, 'auto-applied', { decidedBy: 'system' });
    return;
  }

  // An operator's answer stands for the candidate, not for the ref spelling it was minted
  // under: a digest-backed row and the same tag reported without its digest are one
  // candidate. A compatible approved or rejected row therefore keeps the candidate out of
  // the queue, and a pending duplicate of it (minted under the other spelling) is stale.
  // The exception is an approval whose update failed: the candidate is still on offer and
  // would otherwise never be asked about again, so that row returns to the queue below.
  const decidedRow = rows.find(
    (row) =>
      (row.decision === 'approved' || row.decision === 'rejected') &&
      isSameApprovalCandidate(row, input),
  );
  const failedApproval =
    decidedRow?.decision === 'approved' && reconcileOperationOutcome(decidedRow) === 'failed'
      ? decidedRow
      : undefined;
  if (decidedRow !== undefined && failedApproval === undefined) {
    resolveRows(currentRows, 'superseded');
    return;
  }

  // `blocked` leaves the queue exactly as it is: the candidate still stands, the hard
  // blocker may lift on any cycle, and an operator reading the row wants the history.
  if (verdict === 'blocked' || currentRows.length > 0) {
    return;
  }

  // Only an operator's answer (approved or rejected) keeps a candidate out of the queue, and
  // an approval whose update failed is not final. A row the system resolved (superseded,
  // withdrawn, auto-applied, container removed) must not keep it out either: the store allows
  // one row per container and ref, so such a candidate returns by reopening its row instead of
  // being refused for good (#1500).
  const existing =
    failedApproval ?? findApprovalByContainerAndCandidate(input.containerId, input.candidateRef);
  const queued = existing === undefined ? insertApproval(input) : reopenApproval(existing.id);
  if (queued !== undefined) {
    announceApprovalEvent('created', queued);
    notifyApprovalPending(container, queued);
  }
}

/**
 * Tell the notification system a candidate entered the queue. Called on row insert only, so
 * the ledger row is the dedupe key and a restart cannot re-notify for a queued candidate.
 * Dispatched rather than awaited, like the SSE announce: the row is already written and a
 * notification failure must not become the watch cycle's.
 */
function notifyApprovalPending(container: Container, record: ApprovalRecord): void {
  // A notification asks an operator to act, so it is withheld where approving is refused by
  // policy: notify mode answers every approve with a 409, and disabled container actions with
  // a 403. The row still exists for review, and `update-available` still reports the candidate.
  if (getUpdateMode() === 'notify' || !getServerConfiguration().feature.containeractions) {
    return;
  }
  const publicUrl = getConfiguredPublicUrl();
  void emitApprovalPendingNotification({
    container: redactContainerRuntimeEnv({ ...container }),
    approvalId: record.id,
    fromRef: record.fromRef,
    toRef: record.toRef,
    ...(publicUrl === undefined
      ? {}
      : { approvalUrl: `${publicUrl}/approvals?id=${encodeURIComponent(record.id)}` }),
  }).catch((error) => {
    log.warn(`Approval pending notification failed: ${getErrorMessage(error)}`);
  });
}

function outcomeFromOperation(
  operation: NonNullable<ReturnType<typeof getOperationById>>,
): ApprovalOutcome | undefined {
  switch (operation.status) {
    case 'failed':
    case 'rolled-back':
      return operation.status;
    case 'succeeded':
      return operation.phase === 'staged' || operation.phase === 'dryrun' ? undefined : 'applied';
    default:
      return undefined;
  }
}

/**
 * An operation can finish before the listeners are installed during startup recovery.
 * Its status also distinguishes a completed rollback from a failure with diagnostic
 * rollback metadata. Retain the recorded outcome if history has already been pruned.
 */
function reconcileOperationOutcome(
  record: ApprovalRecord,
  fallback = record.outcome,
): ApprovalOutcome | undefined {
  if (record.operationId === undefined) {
    return record.outcome;
  }
  const operation = getOperationById(record.operationId);
  const outcome = operation === undefined ? fallback : outcomeFromOperation(operation);
  if (outcome !== record.outcome) {
    updateApproval(record.id, { outcome });
  }
  return outcome;
}

function stampOutcome(operationId: string | undefined, outcome: ApprovalOutcome): void {
  if (operationId === undefined) {
    return;
  }
  const record = findApprovalByOperationId(operationId);
  if (record === undefined) {
    return;
  }
  reconcileOperationOutcome(record, outcome);
}

/**
 * Pre-v1.5.0 callers emit the container name as a bare string, which carries no id.
 * A dry run applied nothing, so it has no outcome to record.
 */
function getAppliedOperationId(payload: ContainerUpdateAppliedEvent): string | undefined {
  return typeof payload === 'string' || payload.phase === 'dryrun'
    ? undefined
    : payload.operationId;
}

function runSafely(action: () => void): void {
  try {
    action();
  } catch (error) {
    log.warn(`Approval reconciliation failed: ${getErrorMessage(error)}`);
  }
}

function handleContainerReport(report: ContainerReport): void {
  runSafely(() => reconcileContainer(report.container));
}

function handleContainerReports(reports: ContainerReport[]): void {
  // Per report rather than per batch, so one container's failure cannot skip the rest.
  for (const report of reports) {
    handleContainerReport(report);
  }
}

function handleContainerRemoved(payload: ContainerLifecycleEventPayload): void {
  runSafely(() => {
    const containerId = payload.id;
    if (containerId === undefined) {
      return;
    }
    resolveRows(findApprovalsByContainerId(containerId).filter(isOpen), 'container-removed');
  });
}

function handleContainerUpdateApplied(payload: ContainerUpdateAppliedEvent): void {
  runSafely(() => stampOutcome(getAppliedOperationId(payload), 'applied'));
}

function handleContainerUpdateFailed(payload: ContainerUpdateFailedEventPayload): void {
  runSafely(() =>
    stampOutcome(
      payload.operationId,
      payload.rollbackReason === undefined ? 'failed' : 'rolled-back',
    ),
  );
}

/**
 * Register the reconciler's listeners. Idempotent, so a second call cannot double every
 * row: the entrypoint calls it once, and tests call it freely.
 */
export function init(): void {
  if (deregistrations.length > 0) {
    return;
  }

  deregistrations = [
    registerContainerReport(handleContainerReport, { id: APPROVAL_HANDLER_ID }),
    registerContainerReports(handleContainerReports, { id: APPROVAL_HANDLER_ID }),
    registerContainerRemoved(handleContainerRemoved),
    registerContainerUpdateApplied(handleContainerUpdateApplied, { id: APPROVAL_HANDLER_ID }),
    registerContainerUpdateFailed(handleContainerUpdateFailed, { id: APPROVAL_HANDLER_ID }),
  ];
}

/** Drop every listener this module registered. */
export function deregisterForTests(): void {
  for (const deregister of deregistrations) {
    deregister();
  }
  deregistrations = [];
}
