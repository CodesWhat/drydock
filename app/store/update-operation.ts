import crypto from 'node:crypto';
import { redactRuntimeDetailsForStorage } from '../api/container/shared.js';
import { getDefaultCacheMaxEntries } from '../configuration/runtime-defaults.js';
import {
  emitBatchUpdateCompleted,
  emitContainerUpdateApplied,
  emitContainerUpdateFailed,
  emitUpdateOperationChanged,
} from '../event/index.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import type { Container } from '../model/container.js';
import { deriveContainerIdentityKey, getContainerIdentityKey } from '../model/container.js';
import type {
  ActiveContainerUpdateOperationPhase,
  ActiveContainerUpdateOperationStatus,
  ContainerUpdateOperationKind,
  ContainerUpdateOperationPhase,
  ContainerUpdateOperationStatus,
  ExpiredContainerUpdateOperationPhase,
  FailedContainerUpdateOperationPhase,
  InProgressContainerUpdateOperationPhase,
  RolledBackContainerUpdateOperationPhase,
  SkippedDependencyContainerUpdateOperationPhase,
  SucceededContainerUpdateOperationPhase,
} from '../model/container-update-operation.js';
import {
  ACTIVE_CONTAINER_UPDATE_OPERATION_STATUSES,
  isActiveContainerUpdateOperationPhaseForStatus,
  isTerminalContainerUpdateOperationPhase,
  resolveTerminalContainerUpdateOperationPhase,
  TERMINAL_CONTAINER_UPDATE_OPERATION_STATUSES,
} from '../model/container-update-operation.js';
import { daysToMs } from '../model/maturity-policy.js';
import { auditBuildRecreateResult } from '../updates/build-recreate-audit.js';
import { getErrorMessage } from '../util/error.js';
import { toPositiveInteger } from '../util/parse.js';
import type { Database, Row } from './db/driver.js';

interface RollbackRecovery {
  shouldRun: boolean;
  gate?: { targetDigest: string; targetTag?: string };
  recreateId?: string;
  stopBeforeCreateRetry?: true;
}

interface UpdateOperationBase {
  id: string;
  kind?: ContainerUpdateOperationKind;
  containerName: string;
  createdAt: string;
  updatedAt: string;
  containerId?: string;
  /**
   * Durable business identity (roadmap 7-STORE, slice 10). Derived on every
   * insert and every patch from `container.identityKey` when a container
   * snapshot is present, falling back to `${agent}::${watcher}::${containerName}`
   * otherwise. Never accepted as caller input — see `deriveOperationIdentityKey`.
   */
  containerIdentityKey?: string;
  triggerName?: string;
  oldContainerId?: string;
  oldName?: string;
  tempName?: string;
  oldContainerWasRunning?: boolean;
  oldContainerStopped?: boolean;
  /** Recovery saw that the replacement it is about to remove was never started. */
  replacementNeverStarted?: boolean;
  newContainerId?: string;
  agent?: string;
  /** Raw agent ID while awaiting an authoritative outcome, including after TTL expiry. */
  agentOperationId?: string;
  watcher?: string;
  fromVersion?: string;
  toVersion?: string;
  targetImage?: string;
  rollbackReason?: string;
  rollbackRecovery?: RollbackRecovery;
  lastError?: string;
  recoveredAt?: string;
  completedAt?: string;
  /**
   * Set alongside `status: 'skipped-dependency'` (v1.7 Phase 6.1, #219): why a
   * dependency-ordered wave dispatch never attempted this container —
   * `upstream-failed` when a dependency in its chain failed/rolled back this
   * cycle, `waiting-on-dependency-window` when a dependency was deferred by
   * its own maintenance window. `upstream-unconfirmed` is set when a
   * cross-host upstream never reported a terminal outcome before the wait
   * deadline. See design §3.
   */
  skippedDependencyReason?:
    | 'upstream-failed'
    | 'waiting-on-dependency-window'
    | 'upstream-unconfirmed';
  /** The upstream container id that caused a `skipped-dependency` terminal state. */
  blockingContainerId?: string;
  /** The upstream operation id that caused a `skipped-dependency` terminal state. */
  blockingOperationId?: string;
  /**
   * Operator-requested mid-flight cancellation. Set by the cancel API; the
   * lifecycle checks this at safe checkpoints and aborts before any further
   * destructive action when true.
   */
  cancelRequested?: boolean;
  /**
   * Snapshot of the Container object at enqueue time. Persisted so that
   * terminal lifecycle events (update-applied / update-failed) can attach the
   * container to the event payload even when the store no longer has the row
   * (e.g. after a compose recreate removes the old container before the new one
   * is re-watched). See issue #385.
   */
  container?: Container;
  finalizeSecretHash?: string;
  helperLifecycleOwner?: 'exiting-process' | 'surviving-process';
  /**
   * Portainer-specific recovery descriptor persisted so a controller restart
   * can reconcile an in-flight stack redeploy instead of expiring it. Opaque
   * to the store: the Portainer trigger owns the shape and validates it
   * before use. Never exposed via `toApiUpdateOperation` (may echo stack
   * env values) and always cleared by `markOperationTerminal`.
   */
  portainerRecovery?: unknown;
}

interface QueuedUpdateOperation extends UpdateOperationBase {
  status: 'queued';
  phase: 'queued';
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
  completedAt?: undefined;
}

interface InProgressUpdateOperation extends UpdateOperationBase {
  status: 'in-progress';
  phase: InProgressContainerUpdateOperationPhase;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
  completedAt?: undefined;
}

interface SucceededUpdateOperation extends UpdateOperationBase {
  status: 'succeeded';
  phase: SucceededContainerUpdateOperationPhase;
  completedAt: string;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
}

interface RolledBackUpdateOperation extends UpdateOperationBase {
  status: 'rolled-back';
  phase: RolledBackContainerUpdateOperationPhase;
  completedAt: string;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
}

interface FailedUpdateOperation extends UpdateOperationBase {
  status: 'failed';
  phase: FailedContainerUpdateOperationPhase;
  completedAt: string;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
}

/**
 * Terminal state for an operation the controller could neither complete nor
 * confirm: the active-TTL sweep or startup-orphan reconciliation found it stuck
 * (orphaned `queued`/`in-progress` rows, or a remote update whose agent never
 * reported back). Unlike `failed`, it emits NO `update-failed` lifecycle event,
 * so a stuck or merely-slow operation can never surface a false "update failed"
 * notification. See issue #410.
 */
interface ExpiredUpdateOperation extends UpdateOperationBase {
  status: 'expired';
  phase: ExpiredContainerUpdateOperationPhase;
  completedAt: string;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
}

/**
 * Terminal state for a container never attempted because a dependency in its
 * chain blocked it this cycle (v1.7 Phase 6.1, #219 — design §3): either an
 * upstream container failed/rolled back, or an upstream container was
 * deferred by its own maintenance window. Like `expired`, it emits NO
 * `update-failed` lifecycle event — work that was never attempted must never
 * surface a false "update failed" notification.
 */
interface SkippedDependencyUpdateOperation extends UpdateOperationBase {
  status: 'skipped-dependency';
  phase: SkippedDependencyContainerUpdateOperationPhase;
  completedAt: string;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
}

type UpdateOperation =
  | QueuedUpdateOperation
  | InProgressUpdateOperation
  | SucceededUpdateOperation
  | RolledBackUpdateOperation
  | FailedUpdateOperation
  | ExpiredUpdateOperation
  | SkippedDependencyUpdateOperation;

type ActiveUpdateOperation = QueuedUpdateOperation | InProgressUpdateOperation;
type BatchCompletionItemStatus = 'succeeded' | 'failed';

type MutableUpdateOperationFields = Pick<
  UpdateOperationBase,
  | 'kind'
  | 'containerName'
  | 'containerId'
  | 'triggerName'
  | 'oldContainerId'
  | 'oldName'
  | 'tempName'
  | 'oldContainerWasRunning'
  | 'oldContainerStopped'
  | 'replacementNeverStarted'
  | 'newContainerId'
  | 'agent'
  | 'agentOperationId'
  | 'watcher'
  | 'fromVersion'
  | 'toVersion'
  | 'targetImage'
  | 'rollbackReason'
  | 'rollbackRecovery'
  | 'lastError'
  | 'recoveredAt'
  | 'cancelRequested'
  | 'container'
  | 'skippedDependencyReason'
  | 'blockingContainerId'
  | 'blockingOperationId'
  | 'portainerRecovery'
>;

interface InsertUpdateOperationInput
  extends Partial<Pick<UpdateOperationBase, 'id' | 'createdAt' | 'updatedAt'>> {
  containerName: string;
  status?: ContainerUpdateOperationStatus;
  phase?: ContainerUpdateOperationPhase;
  kind?: ContainerUpdateOperationKind;
  containerId?: string;
  triggerName?: string;
  oldContainerId?: string;
  oldName?: string;
  tempName?: string;
  oldContainerWasRunning?: boolean;
  oldContainerStopped?: boolean;
  replacementNeverStarted?: boolean;
  newContainerId?: string;
  agent?: string;
  agentOperationId?: string;
  watcher?: string;
  fromVersion?: string;
  toVersion?: string;
  targetImage?: string;
  rollbackReason?: string;
  rollbackRecovery?: RollbackRecovery;
  lastError?: string;
  recoveredAt?: string;
  completedAt?: string;
  skippedDependencyReason?:
    | 'upstream-failed'
    | 'waiting-on-dependency-window'
    | 'upstream-unconfirmed';
  blockingContainerId?: string;
  blockingOperationId?: string;
  cancelRequested?: boolean;
  container?: Container;
  finalizeSecretHash?: string;
  helperLifecycleOwner?: 'exiting-process' | 'surviving-process';
  portainerRecovery?: unknown;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
}

type ActiveOperationPatchBase = Partial<MutableUpdateOperationFields> & {
  phase?: ActiveContainerUpdateOperationPhase;
  batchId?: string | undefined;
  queuePosition?: number | undefined;
  queueTotal?: number | undefined;
  completedAt?: undefined;
};

type UpdateOperationPatch = ActiveOperationPatchBase & {
  status?: ActiveContainerUpdateOperationStatus;
};

type ReopenTerminalOperationPatch = Omit<
  ActiveOperationPatchBase,
  'lastError' | 'rollbackReason' | 'newContainerId'
> & {
  status: ActiveContainerUpdateOperationStatus;
};

type PersistedUpdateOperationPatch = Partial<MutableUpdateOperationFields> & {
  status?: ContainerUpdateOperationStatus;
  phase?: ContainerUpdateOperationPhase;
  batchId?: string | undefined;
  queuePosition?: number | undefined;
  queueTotal?: number | undefined;
  completedAt?: string | undefined;
};

interface TerminalUpdateOperationPatchBase
  extends Omit<
    PersistedUpdateOperationPatch,
    'status' | 'phase' | 'batchId' | 'queuePosition' | 'queueTotal' | 'completedAt'
  > {
  completedAt?: string;
}

type TerminalUpdateOperationPatch =
  | (TerminalUpdateOperationPatchBase & {
      status: 'succeeded';
      phase?: SucceededContainerUpdateOperationPhase;
    })
  | (TerminalUpdateOperationPatchBase & {
      status: 'rolled-back';
      phase?: RolledBackContainerUpdateOperationPhase;
    })
  | (TerminalUpdateOperationPatchBase & {
      status: 'failed';
      phase?: FailedContainerUpdateOperationPhase;
    })
  | (TerminalUpdateOperationPatchBase & {
      status: 'expired';
      phase?: ExpiredContainerUpdateOperationPhase;
    })
  | (TerminalUpdateOperationPatchBase & {
      status: 'skipped-dependency';
      phase?: SkippedDependencyContainerUpdateOperationPhase;
    });

const log = logger.child({ component: 'store.update-operation' });

let db: Database | undefined;
let agentOperations = false;
// In-memory registry: batchId → Set of operationIds. Populated on insert or startup
// rehydration and cleared when the batch completes.
const batchMemberRegistry = new Map<string, Set<string>>();
const incompleteRehydratedBatchIds = new Set<string>();
const DEFAULT_UPDATE_OPERATION_MAX_ENTRIES = getDefaultCacheMaxEntries();
const DEFAULT_UPDATE_OPERATION_RETENTION_DAYS = 30;
const DEFAULT_UPDATE_OPERATION_ACTIVE_TTL_MS = 30 * 60 * 1000;
const SELF_UPDATE_OPERATION_GRACE_MS = 10 * 60 * 1000;
const UPDATE_OPERATION_PRUNE_MUTATION_INTERVAL = 100;
let updateOperationMutationsSincePrune = 0;
const ACTIVE_STATUSES = ACTIVE_CONTAINER_UPDATE_OPERATION_STATUSES;

const UPDATE_OPERATION_MAX_ENTRIES = toPositiveInteger(
  process.env.DD_UPDATE_OPERATION_MAX_ENTRIES,
  DEFAULT_UPDATE_OPERATION_MAX_ENTRIES,
);
const UPDATE_OPERATION_RETENTION_DAYS = toPositiveInteger(
  process.env.DD_UPDATE_OPERATION_RETENTION_DAYS,
  DEFAULT_UPDATE_OPERATION_RETENTION_DAYS,
);
const UPDATE_OPERATION_ACTIVE_TTL_MS = toPositiveInteger(
  process.env.DD_UPDATE_OPERATION_ACTIVE_TTL_MS,
  DEFAULT_UPDATE_OPERATION_ACTIVE_TTL_MS,
);

/** The active-operation TTL in ms (`DD_UPDATE_OPERATION_ACTIVE_TTL_MS`, default 30 minutes). */
export function getUpdateOperationActiveTtlMs(): number {
  return UPDATE_OPERATION_ACTIVE_TTL_MS;
}

/**
 * The `update_operations` table's columns, in the fixed order every
 * INSERT/UPDATE binds its parameters in (roadmap 7-STORE, slice 10). `id` is
 * first because it is also the row-identity WHERE-clause parameter; the
 * UPDATE statement slices it off before appending it back at the end.
 */
const CONTAINER_IDENTITY_COLUMNS = [
  'id',
  'container_identity_key',
  'container_id',
  'container_name',
  'new_container_id',
  'old_container_id',
  'old_name',
  'temp_name',
] as const;

const OPERATION_DISPATCH_COLUMNS = [
  'status',
  'phase',
  'kind',
  'batch_id',
  'queue_position',
  'queue_total',
  'trigger_name',
  'agent',
  'agent_operation_id',
  'watcher',
] as const;

const OPERATION_RESULT_COLUMNS = [
  'from_version',
  'to_version',
  'target_image',
  'rollback_reason',
  'last_error',
  'skipped_dependency_reason',
  'blocking_container_id',
  'blocking_operation_id',
  'cancel_requested',
  'old_container_was_running',
] as const;

const OPERATION_RECOVERY_COLUMNS = [
  'old_container_stopped',
  'replacement_never_started',
  'helper_lifecycle_owner',
  'finalize_secret_hash',
  'created_at',
  'updated_at',
  'completed_at',
  'recovered_at',
  'container_snapshot',
  'portainer_recovery',
  'rollback_recovery',
] as const;

const UPDATE_OPERATION_COLUMNS = [
  ...CONTAINER_IDENTITY_COLUMNS,
  ...OPERATION_DISPATCH_COLUMNS,
  ...OPERATION_RESULT_COLUMNS,
  ...OPERATION_RECOVERY_COLUMNS,
] as const;

type UpdateOperationColumn = (typeof UPDATE_OPERATION_COLUMNS)[number];
type UpdateOperationRow = Record<UpdateOperationColumn, string | number | null>;

const UPDATE_OPERATION_UPDATE_COLUMNS = UPDATE_OPERATION_COLUMNS.filter(
  (column): column is Exclude<UpdateOperationColumn, 'id'> => column !== 'id',
);

const UPDATE_OPERATION_INSERT_SQL = `INSERT INTO update_operations (${UPDATE_OPERATION_COLUMNS.join(', ')}) VALUES (${UPDATE_OPERATION_COLUMNS.map(() => '?').join(', ')})`;
/**
 * Upsert variant of `UPDATE_OPERATION_INSERT_SQL`, used only by
 * `insertImportedUpdateOperationRow` (roadmap 7-STORE slice 10 review
 * finding 1). A first-start import can see the same snapshot twice (a
 * restarted import, a re-run migration), and a plain INSERT keyed on `id`
 * throws a UNIQUE constraint error on the second pass. `ON CONFLICT(id) DO
 * UPDATE` makes the import idempotent, same shape as the retention-cache
 * importer's upsert (`app/store/db/importers/update-policy-retention-cache.ts`).
 */
const UPDATE_OPERATION_UPSERT_SQL = `INSERT INTO update_operations (${UPDATE_OPERATION_COLUMNS.join(', ')}) VALUES (${UPDATE_OPERATION_COLUMNS.map(() => '?').join(', ')}) ON CONFLICT(id) DO UPDATE SET ${UPDATE_OPERATION_UPDATE_COLUMNS.map((column) => `${column} = excluded.${column}`).join(', ')}`;
const UPDATE_OPERATION_UPDATE_SQL = `UPDATE update_operations SET ${UPDATE_OPERATION_UPDATE_COLUMNS.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`;
const UPDATE_OPERATION_SELECT_BY_ID_SQL = 'SELECT * FROM update_operations WHERE id = ?';
const UPDATE_OPERATION_SELECT_BY_STATUS_SQL = 'SELECT * FROM update_operations WHERE status = ?';
/**
 * Retention-prune projection (roadmap 7-STORE slice 10 review finding 5).
 * The retention sweep in `pruneOperationsForRetention` only needs `id` and
 * the two timestamp columns to decide what to keep, but the plain
 * `SELECT *` behind `selectOperationsByStatus` hydrated every terminal
 * row's full 35 columns — including both JSON columns
 * (`container_snapshot`, `portainer_recovery`) — through `rowToOperation`
 * just to throw the rest away. This selects only the three columns the
 * sweep actually reads.
 */
const UPDATE_OPERATION_SELECT_RETENTION_BY_STATUS_SQL =
  'SELECT id, created_at, updated_at FROM update_operations WHERE status = ?';
const UPDATE_OPERATION_SELECT_BY_IDENTITY_SQL =
  'SELECT * FROM update_operations WHERE container_identity_key = ?';
const UPDATE_OPERATION_SELECT_BY_IDENTITY_STATUS_SQL =
  'SELECT * FROM update_operations WHERE container_identity_key = ? AND status = ?';
const UPDATE_OPERATION_SELECT_BY_CONTAINER_ID_SQL =
  'SELECT * FROM update_operations WHERE container_id = ?';
const UPDATE_OPERATION_SELECT_BY_CONTAINER_ID_STATUS_SQL =
  'SELECT * FROM update_operations WHERE container_id = ? AND status = ?';
const UPDATE_OPERATION_SELECT_BY_NEW_CONTAINER_ID_SQL =
  'SELECT * FROM update_operations WHERE new_container_id = ?';
const UPDATE_OPERATION_SELECT_BY_NEW_CONTAINER_ID_STATUS_SQL =
  'SELECT * FROM update_operations WHERE new_container_id = ? AND status = ?';
const UPDATE_OPERATION_SELECT_BY_BATCH_SQL = 'SELECT * FROM update_operations WHERE batch_id = ?';
const UPDATE_OPERATION_DELETE_BY_ID_SQL = 'DELETE FROM update_operations WHERE id = ?';

function toStoredJson(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

/**
 * #1523: the container snapshot an operation carries is written to disk, so its
 * sensitive runtime env values are redacted first. Nothing reads them back: the
 * snapshot only feeds terminal lifecycle events, which redact env anyway.
 */
function toStoredContainerSnapshot(snapshot: Container | undefined): string | null {
  if (!snapshot || !Object.hasOwn(snapshot, 'details')) {
    return toStoredJson(snapshot);
  }
  return toStoredJson({ ...snapshot, details: redactRuntimeDetailsForStorage(snapshot.details) });
}

/**
 * Startup cleanup for snapshots written before #1523 stored them raw. Idempotent:
 * only rows whose snapshot changes are rewritten. Returns how many were.
 */
export function redactStoredContainerSnapshots(): number {
  const database = db as Database;
  const rows = database
    .prepare(
      'SELECT id, container_snapshot FROM update_operations WHERE container_snapshot LIKE \'%"env"%\'',
    )
    .all();
  const update = database.prepare(
    'UPDATE update_operations SET container_snapshot = ? WHERE id = ?',
  );
  let redacted = 0;
  for (const row of rows) {
    const snapshot = fromStoredJson<Container>(row.container_snapshot as string);
    const next = toStoredContainerSnapshot(snapshot);
    if (next !== row.container_snapshot) {
      update.run(next, row.id);
      redacted += 1;
    }
  }
  return redacted;
}

function fromStoredJson<T>(value: string | number | null): T | undefined {
  return value === null || value === undefined ? undefined : (JSON.parse(String(value)) as T);
}

function optionalString(value: string | number | null): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

function optionalNumber(value: string | number | null): number | undefined {
  return value === null || value === undefined ? undefined : Number(value);
}

function optionalBoolean(value: string | number | null): boolean | undefined {
  return value === null || value === undefined ? undefined : Boolean(Number(value));
}

function toStoredBoolean(value: boolean | undefined): number | null {
  return value === undefined ? null : value ? 1 : 0;
}

/**
 * Turn a persisted operation into the row every INSERT/UPDATE binds. Called
 * with an already-identity-derived operation (see `deriveOperationIdentityKey`),
 * so `container_identity_key` is threaded straight through.
 */
function operationToRow(op: UpdateOperation): UpdateOperationRow {
  const withBatch = op as Partial<QueuedUpdateOperation>;
  return {
    id: op.id,
    container_identity_key: op.containerIdentityKey ?? null,
    container_id: op.containerId ?? null,
    container_name: op.containerName,
    new_container_id: op.newContainerId ?? null,
    old_container_id: op.oldContainerId ?? null,
    old_name: op.oldName ?? null,
    temp_name: op.tempName ?? null,
    status: op.status,
    phase: op.phase,
    kind: op.kind ?? null,
    batch_id: withBatch.batchId ?? null,
    queue_position: withBatch.queuePosition ?? null,
    queue_total: withBatch.queueTotal ?? null,
    trigger_name: op.triggerName ?? null,
    agent: op.agent ?? null,
    agent_operation_id: op.agentOperationId ?? null,
    watcher: op.watcher ?? null,
    from_version: op.fromVersion ?? null,
    to_version: op.toVersion ?? null,
    target_image: op.targetImage ?? null,
    rollback_reason: op.rollbackReason ?? null,
    last_error: op.lastError ?? null,
    skipped_dependency_reason: op.skippedDependencyReason ?? null,
    blocking_container_id: op.blockingContainerId ?? null,
    blocking_operation_id: op.blockingOperationId ?? null,
    cancel_requested: toStoredBoolean(op.cancelRequested) ?? 0,
    old_container_was_running: toStoredBoolean(op.oldContainerWasRunning),
    old_container_stopped: toStoredBoolean(op.oldContainerStopped),
    replacement_never_started: toStoredBoolean(op.replacementNeverStarted),
    helper_lifecycle_owner: op.helperLifecycleOwner ?? null,
    finalize_secret_hash: op.finalizeSecretHash ?? null,
    created_at: op.createdAt,
    updated_at: op.updatedAt,
    completed_at: op.completedAt ?? null,
    recovered_at: op.recoveredAt ?? null,
    container_snapshot: toStoredContainerSnapshot(op.container),
    portainer_recovery: toStoredJson(op.portainerRecovery),
    rollback_recovery: toStoredJson(op.rollbackRecovery),
  };
}

function rowToOperation(row: Row): UpdateOperation {
  const typedRow = row as unknown as UpdateOperationRow;
  const raw: Record<string, unknown> = {
    id: String(typedRow.id),
    containerIdentityKey: optionalString(typedRow.container_identity_key),
    containerId: optionalString(typedRow.container_id),
    containerName: String(typedRow.container_name),
    newContainerId: optionalString(typedRow.new_container_id),
    oldContainerId: optionalString(typedRow.old_container_id),
    oldName: optionalString(typedRow.old_name),
    tempName: optionalString(typedRow.temp_name),
    status: String(typedRow.status),
    phase: String(typedRow.phase),
    kind: optionalString(typedRow.kind),
    batchId: optionalString(typedRow.batch_id),
    queuePosition: optionalNumber(typedRow.queue_position),
    queueTotal: optionalNumber(typedRow.queue_total),
    triggerName: optionalString(typedRow.trigger_name),
    agent: optionalString(typedRow.agent),
    agentOperationId: optionalString(typedRow.agent_operation_id),
    watcher: optionalString(typedRow.watcher),
    fromVersion: optionalString(typedRow.from_version),
    toVersion: optionalString(typedRow.to_version),
    targetImage: optionalString(typedRow.target_image),
    rollbackReason: optionalString(typedRow.rollback_reason),
    lastError: optionalString(typedRow.last_error),
    skippedDependencyReason: optionalString(typedRow.skipped_dependency_reason),
    blockingContainerId: optionalString(typedRow.blocking_container_id),
    blockingOperationId: optionalString(typedRow.blocking_operation_id),
    // c8 ignore next -- cancel_requested is NOT NULL DEFAULT 0 in the schema; optionalBoolean never returns undefined for it.
    cancelRequested: optionalBoolean(typedRow.cancel_requested) ?? false,
    oldContainerWasRunning: optionalBoolean(typedRow.old_container_was_running),
    oldContainerStopped: optionalBoolean(typedRow.old_container_stopped),
    replacementNeverStarted: optionalBoolean(typedRow.replacement_never_started),
    helperLifecycleOwner: optionalString(typedRow.helper_lifecycle_owner),
    finalizeSecretHash: optionalString(typedRow.finalize_secret_hash),
    createdAt: String(typedRow.created_at),
    updatedAt: String(typedRow.updated_at),
    completedAt: optionalString(typedRow.completed_at),
    recoveredAt: optionalString(typedRow.recovered_at),
    container: fromStoredJson<Container>(typedRow.container_snapshot),
    portainerRecovery: fromStoredJson<unknown>(typedRow.portainer_recovery),
    rollbackRecovery: fromStoredJson<RollbackRecovery>(typedRow.rollback_recovery),
  };
  return raw as unknown as UpdateOperation;
}

function insertOperationRow(database: Database, op: UpdateOperation): void {
  const row = operationToRow(op);
  database
    .prepare(UPDATE_OPERATION_INSERT_SQL)
    .run(...UPDATE_OPERATION_COLUMNS.map((column) => row[column]));
}

function updateOperationRow(database: Database, op: UpdateOperation): void {
  const row = operationToRow(op);
  database
    .prepare(UPDATE_OPERATION_UPDATE_SQL)
    .run(...UPDATE_OPERATION_UPDATE_COLUMNS.map((column) => row[column]), row.id);
}

function selectOperationById(database: Database, id: string): UpdateOperation | undefined {
  const row = database.prepare(UPDATE_OPERATION_SELECT_BY_ID_SQL).get(id);
  return row ? rowToOperation(row) : undefined;
}

function selectOperationsByStatus(
  database: Database,
  status: ContainerUpdateOperationStatus,
): UpdateOperation[] {
  return database.prepare(UPDATE_OPERATION_SELECT_BY_STATUS_SQL).all(status).map(rowToOperation);
}

/** Projection row for the retention sweep (see `UPDATE_OPERATION_SELECT_RETENTION_BY_STATUS_SQL`). */
interface OperationRetentionRow {
  id: string;
  createdAt: string;
  updatedAt: string;
}

function rowToOperationRetentionRow(row: Row): OperationRetentionRow {
  const typedRow = row as unknown as { id: string; created_at: string; updated_at: string };
  return {
    id: String(typedRow.id),
    createdAt: String(typedRow.created_at),
    updatedAt: String(typedRow.updated_at),
  };
}

function selectOperationRetentionRowsByStatus(
  database: Database,
  status: ContainerUpdateOperationStatus,
): OperationRetentionRow[] {
  return database
    .prepare(UPDATE_OPERATION_SELECT_RETENTION_BY_STATUS_SQL)
    .all(status)
    .map(rowToOperationRetentionRow);
}

function getRetentionRowTimestamp(row: OperationRetentionRow): number {
  const timestamp = Date.parse(row.updatedAt || row.createdAt);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

/**
 * Derive the durable identity key an operation row is filed under (roadmap
 * 7-STORE, slice 10, spec 2.3). Prefers the container snapshot's own
 * `identityKey` (compose-aware, already computed by `validateContainer`);
 * falls back to the legacy `${agent}::${watcher}::${containerName}` form when
 * only agent/watcher/containerName are known (e.g. an agent event that has
 * not yet attached a full snapshot). Undefined when neither is available —
 * the row is filed with no identity, exactly like any other never-resolved
 * legacy value.
 */
function deriveOperationIdentityKey(op: {
  containerName?: string;
  agent?: string;
  watcher?: string;
  container?: Container;
}): string | undefined {
  if (op.container) {
    const fromSnapshot = op.container.identityKey ?? deriveContainerIdentityKey(op.container);
    if (fromSnapshot) {
      return fromSnapshot;
    }
  }
  // getContainerIdentityKey is undefined for a missing or empty watcher or name.
  return getContainerIdentityKey({
    agent: op.agent,
    watcher: op.watcher,
    name: op.containerName,
  });
}

/**
 * Build the full parameter row for an imported legacy update-operation
 * document (roadmap 7-STORE slice 10's importer,
 * `store/db/importers/update-operations.ts`). Recomputes
 * `containerIdentityKey` the same way a fresh `insertOperation()` does, from
 * whatever agent/watcher/containerName/container snapshot the legacy
 * document carried, so an operation written before the identity cut still
 * resolves through `getInProgressOperationByContainerIdentity` and its
 * siblings once imported. A document missing one of the columns the schema
 * requires NOT NULL (`id`, `containerName`, `status`, `phase`, `createdAt`,
 * `updatedAt`) is skipped rather than guessed at, matching every other
 * importer's convention.
 */
export function buildImportedUpdateOperationRow(
  rawOperation: unknown,
): UpdateOperationRow | undefined {
  if (!rawOperation) {
    return undefined;
  }
  // A non-object primitive has no string `id`, so the field checks below reject it.
  const record = rawOperation as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.containerName !== 'string' ||
    typeof record.status !== 'string' ||
    typeof record.phase !== 'string' ||
    typeof record.createdAt !== 'string' ||
    typeof record.updatedAt !== 'string'
  ) {
    return undefined;
  }
  const operation = record as unknown as UpdateOperation;
  const containerIdentityKey = deriveOperationIdentityKey(operation);
  return operationToRow({ ...operation, containerIdentityKey } as UpdateOperation);
}

/**
 * Insert one row built by `buildImportedUpdateOperationRow` into `database`,
 * upserting on `id` so importing the same legacy document twice (a
 * restarted first-start import) updates the existing row instead of
 * throwing a UNIQUE constraint error (roadmap 7-STORE slice 10 review
 * finding 1).
 */
export function insertImportedUpdateOperationRow(
  database: Database,
  row: UpdateOperationRow,
): void {
  database
    .prepare(UPDATE_OPERATION_UPSERT_SQL)
    .run(...UPDATE_OPERATION_COLUMNS.map((column) => row[column]));
}

function getOperationTimestamp(operation: UpdateOperation): number {
  const timestamp = Date.parse(operation.updatedAt || operation.createdAt);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function getDefaultActiveOperationPhase(
  status: ActiveContainerUpdateOperationStatus,
): ActiveContainerUpdateOperationPhase {
  return status === 'queued' ? 'queued' : 'prepare';
}

function isActiveOperationStatus(status: unknown): status is (typeof ACTIVE_STATUSES)[number] {
  return typeof status === 'string' && (ACTIVE_STATUSES as readonly string[]).includes(status);
}

function isActiveUpdateOperation(operation: UpdateOperation): operation is ActiveUpdateOperation {
  return isActiveOperationStatus(operation.status);
}

function isInProgressUpdateOperation(
  operation: UpdateOperation,
): operation is InProgressUpdateOperation {
  // Stryker disable next-line ConditionalExpression: every caller reads rows its SQL already filtered to 'in-progress', so the predicate only narrows the type
  return operation.status === 'in-progress';
}

/** Recreations from a build that a dispatcher in this process has yet to finish. */
const heldRecreations = new Set<string>();

export function holdRecreation(operationId: string): void {
  heldRecreations.add(operationId);
}

export function releaseRecreation(operationId: string): void {
  heldRecreations.delete(operationId);
}

function isStaleActiveOperation(operation: UpdateOperation, nowMs = Date.now()): boolean {
  // A controller can only settle a native rollback after its agent reconnects.
  if (operation.agent && operation.rollbackRecovery) {
    return false;
  }
  // Expiring a queued row the dispatcher holds would record a result, and the dispatcher
  // would then run it anyway.
  if (operation.status === 'queued' && heldRecreations.has(operation.id)) {
    return false;
  }
  return nowMs - getOperationTimestamp(operation) > UPDATE_OPERATION_ACTIVE_TTL_MS;
}

function getRuntimeExpiredActiveOperationMessage(operation: UpdateOperation): string {
  return `Marked expired after exceeding active update TTL (${UPDATE_OPERATION_ACTIVE_TTL_MS}ms) while ${operation.status === 'queued' ? 'queued' : 'in progress'}`;
}

function getStartupOrphanedActiveOperationMessage(operation: UpdateOperation): string {
  return `Marked expired after orphaned active operation was found during process restart while ${operation.status === 'queued' ? 'queued' : 'in progress'}`;
}

function emitOperationChangedEvent(operation: UpdateOperation): void {
  void emitUpdateOperationChanged({
    operationId: operation.id,
    containerName: operation.containerName,
    ...(operation.triggerName ? { triggerName: operation.triggerName } : {}),
    containerId: operation.containerId,
    newContainerId: operation.newContainerId,
    batchId:
      // Stryker disable next-line ConditionalExpression: a stored batch id is text or absent, so the check only narrows the type
      typeof (operation as { batchId?: unknown }).batchId === 'string'
        ? (operation as { batchId: string }).batchId
        : undefined,
    queuePosition:
      // Stryker disable next-line ConditionalExpression: a stored queue position is an integer or absent, so the check only narrows the type
      typeof (operation as { queuePosition?: unknown }).queuePosition === 'number'
        ? (operation as { queuePosition: number }).queuePosition
        : undefined,
    queueTotal:
      // Stryker disable next-line ConditionalExpression: a stored queue total is an integer or absent, so the check only narrows the type
      typeof (operation as { queueTotal?: unknown }).queueTotal === 'number'
        ? (operation as { queueTotal: number }).queueTotal
        : undefined,
    status: operation.status,
    phase: operation.phase,
    updatedAt: operation.updatedAt,
    ...(typeof operation.fromVersion === 'string' ? { fromVersion: operation.fromVersion } : {}),
    ...(typeof operation.toVersion === 'string' ? { toVersion: operation.toVersion } : {}),
    lastError:
      typeof operation.lastError === 'string' && operation.lastError.trim() !== ''
        ? operation.lastError
        : undefined,
    rollbackReason:
      typeof operation.rollbackReason === 'string' && operation.rollbackReason.trim() !== ''
        ? operation.rollbackReason
        : undefined,
  });
}

/** The container as subscribers get it, without the admin named in a build recreation. */
function getLifecycleEventContainer({ container }: UpdateOperation) {
  if (!container?.buildRecreate) {
    return container;
  }
  const { buildRecreate: _marker, ...visible } = container;
  return visible as Container;
}

function buildTerminalLifecycleEventBase(operation: UpdateOperation, batchId?: string) {
  const container = getLifecycleEventContainer(operation);
  return {
    operationId: operation.id,
    ...(operation.containerId ? { containerId: operation.containerId } : {}),
    containerName: operation.containerName,
    ...(batchId ? { batchId } : {}),
    ...(container ? { container } : {}),
    ...(operation.newContainerId ? { newContainerId: operation.newContainerId } : {}),
    ...(operation.phase === 'dryrun' ? { phase: 'dryrun' as const } : {}),
  };
}

function getTerminalOperationError(operation: UpdateOperation): string {
  if (typeof operation.lastError === 'string' && operation.lastError.trim() !== '') {
    return operation.lastError;
  }
  return operation.status === 'rolled-back' ? 'Update rolled back' : 'Update failed';
}

function emitTerminalLifecycleEvent(operation: UpdateOperation, batchId?: string): void {
  // The process that starts a self-update does not survive it, so it must not
  // announce the outcome. The finalizing process does, via
  // emitSelfUpdateTerminalLifecycleEvent() (#1501).
  if (operation.kind === 'self-update') {
    return;
  }
  // A rollback is announced by its own auto-rollback or rollback audit entry.
  // Telling subscribers an update was applied or failed would mislabel it.
  if (operation.kind === 'rollback') {
    return;
  }
  dispatchTerminalLifecycleEvent(operation, batchId, {});
}

/**
 * Emit update-applied / update-failed for a self-update. Called only by the
 * process that actually finalizes the operation (the /internal/self-update/finalize
 * route), once, on the transition into a terminal status (#1501).
 */
export function emitSelfUpdateTerminalLifecycleEvent(operation: UpdateOperation): void {
  if (operation.kind !== 'self-update') {
    return;
  }
  dispatchTerminalLifecycleEvent(operation, undefined, { selfUpdate: true });
}

function dispatchTerminalLifecycleEvent(
  operation: UpdateOperation,
  batchId: string | undefined,
  extra: { selfUpdate?: true },
): void {
  switch (operation.status) {
    case 'succeeded':
      // Intentionally silent for a staged update: the new tag sits in the env
      // file but no container was replaced, so update-applied would clear the
      // update-available notification state and tell the UI the container was
      // updated. The compose trigger records an `update-staged` audit entry.
      if (operation.phase === 'staged') {
        return;
      }
      void emitContainerUpdateApplied({
        ...buildTerminalLifecycleEventBase(operation, batchId),
        ...extra,
      });
      return;
    case 'failed':
    case 'rolled-back':
      void emitContainerUpdateFailed({
        ...buildTerminalLifecycleEventBase(operation, batchId),
        ...extra,
        error: getTerminalOperationError(operation),
        phase: operation.phase,
        ...(typeof operation.rollbackReason === 'string' && operation.rollbackReason.trim() !== ''
          ? { rollbackReason: operation.rollbackReason }
          : {}),
      });
      return;
    // 'expired' and 'skipped-dependency' fall through to no event, on purpose.
    // An expired (TTL-swept / startup-orphaned) operation never completed nor was
    // confirmed failed, so `update-failed` would surface a false notification
    // (issue #410). A dependency-ordered wave dispatch never attempted a skipped
    // container (upstream failure or maintenance-window deferral), so it was
    // neither applied nor genuinely failed (design §3, #219).
  }
}

function getBatchCompletionItemStatus(
  status: ContainerUpdateOperationStatus,
): BatchCompletionItemStatus | undefined {
  if (status === 'succeeded') {
    return 'succeeded';
  }
  if (status === 'failed' || status === 'rolled-back') {
    return 'failed';
  }
  return undefined;
}

function expireActiveOperationWithMessage(
  operation: UpdateOperation,
  message: string,
): UpdateOperation | undefined {
  // Stryker disable ConditionalExpression,BlockStatement: unreachable, see the c8 note below
  // c8 ignore next 3 -- callers only reach here once db is confirmed set.
  if (!db) {
    return operation;
  }
  // Stryker restore ConditionalExpression,BlockStatement
  const existing = selectOperationById(db, operation.id);
  if (!existing || !isActiveOperationStatus(existing.status)) {
    return existing;
  }

  return markOperationTerminal(existing.id, {
    status: 'expired',
    agentOperationId: existing.agentOperationId,
    lastError: existing.lastError ? `${existing.lastError}; ${message}` : message,
  });
}

function expireStaleActiveOperation(operation: UpdateOperation): UpdateOperation | undefined {
  return expireActiveOperationWithMessage(
    operation,
    getRuntimeExpiredActiveOperationMessage(operation),
  );
}

function reconcileOrphanedActiveOperationOnStartup(
  operation: UpdateOperation,
): UpdateOperation | undefined {
  return expireActiveOperationWithMessage(
    operation,
    getStartupOrphanedActiveOperationMessage(operation),
  );
}

function getFreshActiveOperation(
  operation: UpdateOperation,
  nowMs = Date.now(),
): ActiveUpdateOperation | undefined {
  if (!isActiveUpdateOperation(operation)) {
    return undefined;
  }
  if (
    (agentOperations && isAgentDockerRecoveryCandidate(operation)) ||
    !isStaleActiveOperation(operation, nowMs)
  ) {
    return operation;
  }
  expireStaleActiveOperation(operation);
  return undefined;
}

function pruneOperationsForRetention(nowMs = Date.now()): number {
  // Stryker disable ConditionalExpression,BlockStatement: unreachable, see the c8 note below
  // c8 ignore next 3 -- only called from createCollections, right after db is assigned.
  if (!db) {
    return 0;
  }
  // Stryker restore ConditionalExpression,BlockStatement
  const database = db;
  // Query only terminal rows per status using the existing status index,
  // avoiding a full-table materialisation that would load active ops too.
  // Also project only id/created_at/updated_at (roadmap 7-STORE slice 10
  // review finding 5): the sweep only needs those three columns to decide
  // what to keep, so a `SELECT *` that hydrates all 35 columns — including
  // both JSON columns — for every terminal row just to discard the rest is
  // wasted work.
  const terminalRows = TERMINAL_CONTAINER_UPDATE_OPERATION_STATUSES.flatMap((status) =>
    selectOperationRetentionRowsByStatus(database, status),
  );

  // Stryker disable next-line ConditionalExpression,BlockStatement: with no terminal rows the code below keeps nothing to remove and returns toRemove.length, 0, the same value; the guard only skips that work
  if (terminalRows.length === 0) {
    return 0;
  }

  const retentionWindowMs = daysToMs(UPDATE_OPERATION_RETENTION_DAYS);
  const cutoffTimestamp = nowMs - retentionWindowMs;

  const retainedTerminalIds = new Set(
    terminalRows
      .filter((row) => getRetentionRowTimestamp(row) >= cutoffTimestamp)
      .sort((a, b) => getRetentionRowTimestamp(b) - getRetentionRowTimestamp(a))
      .slice(0, UPDATE_OPERATION_MAX_ENTRIES)
      .map((row) => row.id),
  );

  const toRemove = terminalRows.filter((row) => !retainedTerminalIds.has(row.id));

  // Stryker disable next-line ConditionalExpression,BlockStatement: the delete loop runs zero times for no rows and the return is toRemove.length, 0, the same value; the guard only skips preparing the statement
  if (toRemove.length === 0) {
    return 0;
  }

  const deleteStatement = database.prepare(UPDATE_OPERATION_DELETE_BY_ID_SQL);
  for (const row of toRemove) {
    deleteStatement.run(row.id);
  }

  return toRemove.length;
}

/** Housekeeping only: a failed sweep must not fail the write that is already saved. */
function tryPruneOperationsForRetention(): void {
  try {
    pruneOperationsForRetention();
  } catch (error: unknown) {
    log.warn(
      `Unable to prune old update operations: ${sanitizeLogParam(getErrorMessage(error), 500)}`,
    );
  }
}

function maybePruneOperationsForRetention(): void {
  updateOperationMutationsSincePrune += 1;
  if (updateOperationMutationsSincePrune >= UPDATE_OPERATION_PRUNE_MUTATION_INTERVAL) {
    updateOperationMutationsSincePrune = 0;
    tryPruneOperationsForRetention();
  }
}

const PRE_DOCKER_RECOVERY_PHASES = new Set(['pulling', 'scanning', 'sbom-generating']);

function isAgentDockerRecoveryCandidate(operation: ActiveUpdateOperation): boolean {
  if (operation.status !== 'in-progress' || operation.kind === 'self-update') {
    return false;
  }
  if (operation.kind === 'rollback' && operation.rollbackRecovery === undefined) {
    return false;
  }
  if (PRE_DOCKER_RECOVERY_PHASES.has(operation.phase)) {
    return false;
  }
  return operation.phase !== 'prepare' || Boolean(operation.oldName && operation.tempName);
}

function reconcileAgentOperationsOnStartup(database: Database): void {
  for (const status of ACTIVE_STATUSES) {
    for (const operation of selectOperationsByStatus(database, status) as ActiveUpdateOperation[]) {
      if (isAgentDockerRecoveryCandidate(operation)) {
        refreshInProgressOperationForStartupRecovery(
          database,
          operation as InProgressUpdateOperation,
        );
        continue;
      }
      const unsupported = operation.kind === 'self-update' || operation.kind === 'rollback';
      markOperationTerminal(operation.id, {
        status: 'failed',
        phase: 'failed',
        lastError: unsupported
          ? 'The agent restarted during this operation. Its outcome could not be confirmed.'
          : 'The agent restarted before the update started. No containers were changed.',
      });
    }
  }
}

function isResumableActiveOperationOnStartup(operation: ActiveUpdateOperation): boolean {
  if (operation.kind === 'self-update') {
    return false;
  }
  // An active operation is queued or in progress, so every non-self-update one resumes.
  return true;
}

function resetActiveOperationToQueuedOnStartup(
  database: Database,
  operation: InProgressUpdateOperation,
): void {
  const now = new Date().toISOString();
  const reset: QueuedUpdateOperation = {
    ...operation,
    status: 'queued',
    phase: 'queued',
    updatedAt: now,
    recoveredAt: now,
    lastError: undefined,
    completedAt: undefined,
  } as QueuedUpdateOperation;
  updateOperationRow(database, reset);
  emitOperationChangedEvent(reset);
}

function refreshInProgressOperationForStartupRecovery(
  database: Database,
  operation: InProgressUpdateOperation,
): void {
  const now = new Date().toISOString();
  const refreshed: InProgressUpdateOperation = {
    ...operation,
    updatedAt: now,
    recoveredAt: now,
  };
  updateOperationRow(database, refreshed);
  emitOperationChangedEvent(refreshed);
}

function reconcileStaleActiveOperationsOnStartup(): number {
  // Stryker disable ConditionalExpression,BlockStatement: unreachable, see the c8 note below
  // c8 ignore next 3 -- only called from createCollections, right after db is assigned.
  if (!db) {
    return 0;
  }
  // Stryker restore ConditionalExpression,BlockStatement
  const database = db;
  const operations = ACTIVE_STATUSES.flatMap((status) =>
    selectOperationsByStatus(database, status),
  );
  // Stryker disable next-line ConditionalExpression,BlockStatement: the loop below runs zero times for no rows and the return is operations.length, 0, the same value
  if (operations.length === 0) {
    return 0;
  }

  // selectOperationsByStatus filters by status, so every operation here is an
  // ActiveUpdateOperation (queued or in-progress).
  for (const operationRow of operations) {
    const operation = operationRow as ActiveUpdateOperation;
    if (operation.agentOperationId) {
      continue;
    }
    // A fresh self-update in-progress op (past the pull phase) is still being
    // finalized by the helper container; skip it so the new process does not
    // expire the operation before the helper POSTs to /internal/self-update/finalize.
    if (
      operation.kind === 'self-update' &&
      operation.status === 'in-progress' &&
      operation.phase !== 'pulling' &&
      Date.now() - getOperationTimestamp(operation) <= SELF_UPDATE_OPERATION_GRACE_MS
    ) {
      continue;
    }
    if (!isResumableActiveOperationOnStartup(operation)) {
      reconcileOrphanedActiveOperationOnStartup(operation);
      continue;
    }
    if (operation.status === 'in-progress' && operation.phase === 'pulling') {
      // Resumable in-progress (pulling) → reset to queued so the recovery
      // dispatcher picks it up uniformly with already-queued operations.
      resetActiveOperationToQueuedOnStartup(database, operation);
    } else if (operation.status === 'in-progress') {
      // Give the post-registry Docker reconciliation pass a fresh TTL window.
      refreshInProgressOperationForStartupRecovery(database, operation);
    }
    // Already-queued resumable operations stay as-is.
  }

  return operations.length;
}

function getPersistedBatchId(operation: UpdateOperation): string | undefined {
  return operation.batchId || undefined;
}

function rehydrateActiveBatchMembership(): void {
  // Stryker disable ConditionalExpression,BlockStatement: unreachable, see the c8 note below
  // c8 ignore next 3 -- only called from createCollections, right after db is assigned.
  if (!db) {
    return;
  }
  // Stryker restore ConditionalExpression,BlockStatement
  const database = db;
  const activeOperations = ACTIVE_STATUSES.flatMap((status) =>
    selectOperationsByStatus(database, status),
  );
  const activeBatchIds = new Set(
    // Stryker disable next-line MethodExpression: the registry is only read with a defined batch id, so an extra `undefined` key (and the non-batch operations filed under it) is never looked up
    activeOperations.map((operation) => getPersistedBatchId(operation)).filter(Boolean),
  );
  // Stryker disable next-line ConditionalExpression,BlockStatement: with no batch ids the loop below runs zero times, so returning early only skips building the member list
  if (activeBatchIds.size === 0) {
    return;
  }

  const allOperations = [
    ...activeOperations,
    ...TERMINAL_CONTAINER_UPDATE_OPERATION_STATUSES.flatMap((status) =>
      selectOperationsByStatus(database, status),
    ),
  ];
  for (const batchId of activeBatchIds) {
    const members = allOperations.filter((operation) => getPersistedBatchId(operation) === batchId);
    const memberIds = new Set(members.map((operation) => operation.id));
    batchMemberRegistry.set(batchId, memberIds);

    const expectedTotals = new Set(
      members
        .map((operation) => operation.queueTotal)
        .filter((total): total is number => Number.isSafeInteger(total) && total > 0),
    );
    if (expectedTotals.size !== 1 || expectedTotals.values().next().value !== memberIds.size) {
      incompleteRehydratedBatchIds.add(batchId);
    }
  }
}

/**
 * Wire the update-operation store to the shared SQLite database
 * (roadmap 7-STORE, slice 10) and run the same startup repair the LokiJS
 * collection used to run on `addCollection`.
 * @param database
 */
export function createCollections(database: Database, options: { agent?: boolean } = {}): void {
  db = database;
  agentOperations = options.agent === true;
  updateOperationMutationsSincePrune = 0;
  batchMemberRegistry.clear();
  incompleteRehydratedBatchIds.clear();
  // Startup repair emits update-operation change events before API/SSE route
  // initialization has registered subscribers. That is acceptable because the
  // UI reloads state over HTTP on connect instead of depending on replay of
  // startup reconciliation events.
  if (agentOperations) {
    rehydrateActiveBatchMembership();
    reconcileAgentOperationsOnStartup(database);
    tryPruneOperationsForRetention();
  } else {
    reconcileStaleActiveOperationsOnStartup();
    tryPruneOperationsForRetention();
    rehydrateActiveBatchMembership();
  }
  updateOperationMutationsSincePrune = 0;
}

/**
 * Insert a persisted container-update operation.
 *
 * `options.skipChangeEvent` suppresses the `dd:update-operation-changed` SSE
 * for this insert. Used when a transient `queued` state would only flash in
 * the UI before the executor immediately picks the operation up — see
 * `createAcceptedContainerUpdateRequest` and the no-cap concurrency path.
 */
export function insertOperation(
  operation: InsertUpdateOperationInput,
  options: { skipChangeEvent?: boolean } = {},
): UpdateOperation {
  const now = new Date().toISOString();
  const operationToSave: UpdateOperation = {
    ...operation,
    id: operation.id || crypto.randomUUID(),
    status: operation.status || 'in-progress',
    phase: operation.phase || 'prepare',
    createdAt: operation.createdAt || now,
    updatedAt: now,
  } as UpdateOperation;

  // Normalise empty-string identity fields to undefined after building the
  // operation object.  `getOperationIdentity` and `matchesStrictIdentityFilter`
  // treat '' and undefined identically via `?? ''`, so leaving '' in the store
  // would make the identity-matching invariant depend on every caller being
  // careful.  Doing it here makes the guarantee unconditional.
  const op = operationToSave as unknown as Record<string, unknown>;
  if (op.agent === '') op.agent = undefined;
  if (op.watcher === '') op.watcher = undefined;
  const savedContainer = op.container;
  // A truthy non-object has no agent or watcher property, so the checks below skip it.
  if (savedContainer) {
    const c = savedContainer as Record<string, unknown>;
    if (c.agent === '' || c.watcher === '') {
      // Clone rather than mutate in place: the container snapshot belongs to the
      // caller and may be a live store document; mutating it would corrupt shared state.
      const cloned = { ...c };
      if (cloned.agent === '') cloned.agent = undefined;
      if (cloned.watcher === '') cloned.watcher = undefined;
      op.container = cloned;
    }
  }

  operationToSave.containerIdentityKey = deriveOperationIdentityKey(operationToSave);

  if (db) {
    insertOperationRow(db, operationToSave);
    maybePruneOperationsForRetention();
    if (!options.skipChangeEvent) {
      emitOperationChangedEvent(operationToSave);
    }
  }

  // Register batch membership for batch-completion tracking.
  const insertedBatchId = getPersistedBatchId(operationToSave);
  // Stryker disable next-line ConditionalExpression: the registry is only read with a defined batch id, so a `undefined` key filed for a non-batch operation is never looked up
  if (insertedBatchId) {
    if (!batchMemberRegistry.has(insertedBatchId)) {
      batchMemberRegistry.set(insertedBatchId, new Set<string>());
    }
    batchMemberRegistry.get(insertedBatchId)!.add(operationToSave.id);
  }

  return operationToSave;
}

/**
 * Return a single operation by its unique ID.
 */
export function getOperationById(id: string): UpdateOperation | undefined {
  if (!db || !id) {
    return undefined;
  }

  return selectOperationById(db, id);
}

/**
 * Return a self-update operation by id, expiring it if it has exceeded the
 * grace window. Returns undefined for unknown ids, missing collections, and
 * non-self-update kinds. Terminal rows are returned as-is.
 */
export function getFreshSelfUpdateOperationById(id: string): UpdateOperation | undefined {
  if (!db || !id) {
    return undefined;
  }

  const op = selectOperationById(db, id);
  if (!op || op.kind !== 'self-update') {
    return undefined;
  }

  // Stryker disable next-line ConditionalExpression: markOperationTerminal returns an already-terminal row unchanged, so a terminal row past the grace window comes back the same either way
  if (isActiveOperationStatus(op.status)) {
    if (Date.now() - getOperationTimestamp(op) > SELF_UPDATE_OPERATION_GRACE_MS) {
      return markOperationTerminal(id, {
        status: 'expired',
        lastError: 'Self-update operation exceeded the grace window without finalization',
      });
    }
  }

  return op;
}

function persistOperationPatch(
  id: string,
  patch: PersistedUpdateOperationPatch = {},
  preserveUpdatedAt = false,
): UpdateOperation | undefined {
  // Stryker disable ConditionalExpression,BlockStatement: unreachable, see the c8 note below
  // c8 ignore next 3 -- callers only reach here after getOperationById confirmed db is set.
  if (!db) {
    return undefined;
  }
  // Stryker restore ConditionalExpression,BlockStatement
  const database = db;
  const existing = selectOperationById(database, id);
  if (!existing) {
    return undefined;
  }

  const updated: UpdateOperation = {
    ...existing,
    ...patch,
    id: existing.id,
    updatedAt: preserveUpdatedAt ? existing.updatedAt : new Date().toISOString(),
  } as UpdateOperation;
  if (Object.hasOwn(patch, 'portainerRecovery') && patch.portainerRecovery === undefined) {
    delete (updated as unknown as Record<string, unknown>).portainerRecovery;
  }
  updated.containerIdentityKey = deriveOperationIdentityKey(updated);

  updateOperationRow(database, updated);
  maybePruneOperationsForRetention();
  emitOperationChangedEvent(updated);

  return updated;
}

/**
 * Update an operation row using active-state fields. Terminal transitions must
 * go through markOperationTerminal().
 */
export function updateOperation(
  id: string,
  patch: UpdateOperationPatch = {},
): UpdateOperation | undefined {
  const existing = getOperationById(id);
  if (!existing) {
    return undefined;
  }
  if (!isActiveOperationStatus(existing.status)) {
    throw new Error(
      'updateOperation cannot modify terminal operations; use reopenTerminalOperation() for an explicit restart',
    );
  }

  if (patch.status && !isActiveOperationStatus(patch.status)) {
    throw new Error(
      'updateOperation only accepts active statuses; use markOperationTerminal() for terminal transitions',
    );
  }

  if (
    patch.phase &&
    isTerminalContainerUpdateOperationPhase(patch.phase as ContainerUpdateOperationPhase)
  ) {
    throw new Error(
      'updateOperation only accepts active phases; use markOperationTerminal() for terminal transitions',
    );
  }

  if (typeof patch.completedAt === 'string') {
    throw new Error(
      'updateOperation cannot set completedAt; use markOperationTerminal() for terminal transitions',
    );
  }

  let resolvedPhase = patch.phase;
  if (patch.status) {
    resolvedPhase = isActiveContainerUpdateOperationPhaseForStatus(patch.status, patch.phase)
      ? patch.phase
      : getDefaultActiveOperationPhase(patch.status);
  } else if (patch.phase) {
    resolvedPhase = isActiveContainerUpdateOperationPhaseForStatus(existing.status, patch.phase)
      ? patch.phase
      : getDefaultActiveOperationPhase(existing.status);
  }

  return persistOperationPatch(id, {
    ...patch,
    ...(resolvedPhase ? { phase: resolvedPhase } : {}),
  });
}

/** Restart an operation's active-TTL clock. A finished or cancelled one is left as it is. */
export function refreshActiveOperation(id: string): void {
  const existing = getOperationById(id);
  if (existing && isActiveOperationStatus(existing.status) && !existing.cancelRequested) {
    persistOperationPatch(id);
  }
}

export function reopenTerminalOperation(
  id: string,
  patch: ReopenTerminalOperationPatch,
): UpdateOperation | undefined {
  const existing = getOperationById(id);
  if (!existing) {
    return undefined;
  }
  if (isActiveOperationStatus(existing.status)) {
    throw new Error(
      'reopenTerminalOperation only accepts terminal operations; use updateOperation() for active rows',
    );
  }
  if (!isActiveOperationStatus(patch.status)) {
    throw new Error(
      'reopenTerminalOperation only accepts active statuses; use markOperationTerminal() for terminal transitions',
    );
  }
  if (
    patch.phase &&
    isTerminalContainerUpdateOperationPhase(patch.phase as ContainerUpdateOperationPhase)
  ) {
    throw new Error(
      'reopenTerminalOperation only accepts active phases; use markOperationTerminal() for terminal transitions',
    );
  }
  if (typeof patch.completedAt === 'string') {
    throw new Error('reopenTerminalOperation cannot set completedAt to a string value');
  }

  const resolvedPhase = isActiveContainerUpdateOperationPhaseForStatus(patch.status, patch.phase)
    ? patch.phase
    : getDefaultActiveOperationPhase(patch.status);

  return persistOperationPatch(id, {
    batchId: undefined,
    queuePosition: undefined,
    queueTotal: undefined,
    tempName: undefined,
    oldContainerStopped: undefined,
    replacementNeverStarted: undefined,
    ...patch,
    phase: resolvedPhase,
    completedAt: undefined,
    lastError: undefined,
    rollbackReason: undefined,
    newContainerId: undefined,
  });
}

type BatchCompletionItem = {
  operationId: string;
  containerId: string;
  containerName: string;
  status: BatchCompletionItemStatus;
  phase?: 'staged' | 'dryrun';
};

function getOperationDurationMs(operation: UpdateOperation, completedAtFallback: string): number {
  const createdAtMs = Date.parse(operation.createdAt);
  const completedAtMs = Date.parse(
    typeof operation.completedAt === 'string' ? operation.completedAt : completedAtFallback,
  );
  return !Number.isNaN(createdAtMs) && !Number.isNaN(completedAtMs)
    ? Math.max(0, completedAtMs - createdAtMs)
    : 0;
}

/** Announce a batch whose operations have all reached a terminal state. */
function emitBatchCompletion(
  batchId: string,
  memberIds: Iterable<string>,
  completedAt: string,
): void {
  // durationMs: sum of per-operation (completedAt - createdAt) for each batch item.
  let durationMs = 0;
  const items: BatchCompletionItem[] = [];
  for (const memberId of memberIds) {
    // The member being finalized was just written, so this reads its terminal row.
    const op = getOperationById(memberId);
    const status = op && getBatchCompletionItemStatus(op.status);
    if (!op || !status) {
      continue;
    }
    durationMs += getOperationDurationMs(op, completedAt);
    items.push({
      operationId: op.id,
      containerId: typeof op.containerId === 'string' ? op.containerId : '',
      containerName: op.containerName,
      status,
      ...(op.phase === 'staged' || op.phase === 'dryrun' ? { phase: op.phase } : {}),
    });
  }
  if (items.length === 0) {
    return;
  }

  const staged = items.filter((item) => item.phase === 'staged').length;
  const dryRun = items.filter((item) => item.phase === 'dryrun').length;
  void emitBatchUpdateCompleted({
    batchId,
    total: items.length,
    succeeded: items.filter((item) => item.status === 'succeeded').length,
    failed: items.filter((item) => item.status === 'failed').length,
    ...(staged > 0 ? { staged } : {}),
    ...(dryRun > 0 ? { dryRun } : {}),
    durationMs,
    items,
    timestamp: new Date().toISOString(),
  });
}

function completeBatchIfFinished(batchId: string, completedAt: string): void {
  // Stryker disable ArrayDeclaration: unreachable, see the c8 note below
  // c8 ignore next: db is always set when a persisted batch ID is available
  /* c8 ignore next */
  const remainingActive = db
    ? db
        .prepare(UPDATE_OPERATION_SELECT_BY_BATCH_SQL)
        .all(batchId)
        .map(rowToOperation)
        .filter((operation) => isActiveOperationStatus(operation.status))
    : [];
  // Stryker restore ArrayDeclaration

  if (remainingActive.length !== 0) {
    return;
  }
  // Use the in-memory registry to reconstruct full batch membership.
  const memberIds = batchMemberRegistry.get(batchId);
  if (!memberIds) {
    return;
  }
  batchMemberRegistry.delete(batchId);
  const incomplete = incompleteRehydratedBatchIds.delete(batchId);
  if (!incomplete) {
    emitBatchCompletion(batchId, memberIds, completedAt);
  }
}

export function markOperationTerminal(
  id: string,
  patch: TerminalUpdateOperationPatch,
  confirmAgentResult = false,
): UpdateOperation | undefined {
  const existing = getOperationById(id);
  if (!existing) {
    return undefined;
  }
  const correctingMirror =
    confirmAgentResult &&
    existing.status === 'expired' &&
    Boolean(existing.agentOperationId) &&
    !existing.cancelRequested;
  if (!isActiveOperationStatus(existing.status) && !correctingMirror) {
    return existing;
  }

  // Capture batchId before writing terminal state for event correlation.
  const preBatchId = getPersistedBatchId(existing);

  const completedAt =
    typeof patch.completedAt === 'string' && patch.completedAt.trim() !== ''
      ? patch.completedAt
      : new Date().toISOString();

  const updated = persistOperationPatch(id, {
    agentOperationId: undefined,
    ...patch,
    portainerRecovery: undefined,
    phase: resolveTerminalContainerUpdateOperationPhase(patch.status, patch.phase),
    completedAt,
  });

  // A history correction publishes the row change only. Any notification or
  // batch outcome sent at the earlier end belongs to that original transition.
  if (correctingMirror) {
    return updated;
  }

  if (updated) {
    emitTerminalLifecycleEvent(updated, preBatchId);
    auditBuildRecreateResult(updated);
  }

  if (preBatchId) {
    completeBatchIfFinished(preBatchId, completedAt);
  }

  return updated;
}

/**
 * Return the latest in-progress operation for a container's durable identity
 * key (roadmap 7-STORE, slice 10, spec 2.3). `identityKey` already encodes
 * agent+watcher+name (or the compose project/service pair), so no separate
 * agent/watcher filter is needed the way the pre-migration by-name lookup
 * required one to avoid cross-agent collisions (issue #411).
 */
export function getInProgressOperationByContainerIdentity(
  identityKey: string | undefined,
): InProgressUpdateOperation | undefined {
  if (!db || !identityKey) {
    return undefined;
  }

  const operations = db
    .prepare(UPDATE_OPERATION_SELECT_BY_IDENTITY_STATUS_SQL)
    .all(identityKey, 'in-progress')
    .map(rowToOperation)
    .filter(isInProgressUpdateOperation)
    .sort((a, b) => getOperationTimestamp(b) - getOperationTimestamp(a));

  return operations.at(0);
}

/**
 * Return the latest in-progress operation for a container ID.
 */
export function getInProgressOperationByContainerId(
  containerId: string,
): InProgressUpdateOperation | undefined {
  if (!db || !containerId) {
    return undefined;
  }

  const operationsById = new Map<string, InProgressUpdateOperation>();

  for (const operation of db
    .prepare(UPDATE_OPERATION_SELECT_BY_CONTAINER_ID_STATUS_SQL)
    .all(containerId, 'in-progress')
    .map(rowToOperation)) {
    // c8 ignore next 3 -- SQL already filtered WHERE status = 'in-progress'; redundant type narrowing.
    if (isInProgressUpdateOperation(operation)) {
      operationsById.set(operation.id, operation);
    }
  }

  for (const operation of db
    .prepare(UPDATE_OPERATION_SELECT_BY_NEW_CONTAINER_ID_STATUS_SQL)
    .all(containerId, 'in-progress')
    .map(rowToOperation)) {
    // c8 ignore next 3 -- SQL already filtered WHERE status = 'in-progress'; redundant type narrowing.
    if (isInProgressUpdateOperation(operation)) {
      operationsById.set(operation.id, operation);
    }
  }

  const operations = [...operationsById.values()].sort(
    (a, b) => getOperationTimestamp(b) - getOperationTimestamp(a),
  );

  return operations.at(0);
}

/**
 * Return the latest active (in-progress OR queued) operation for a
 * container's durable identity key.
 */
export function getActiveOperationByContainerIdentity(
  identityKey: string | undefined,
): ActiveUpdateOperation | undefined {
  if (!db || !identityKey) {
    return undefined;
  }

  const database = db;
  // Only the active statuses are candidates, so query those through the
  // (identity, status) index instead of hydrating every historical operation.
  const operations = ACTIVE_STATUSES.flatMap((status) =>
    database.prepare(UPDATE_OPERATION_SELECT_BY_IDENTITY_STATUS_SQL).all(identityKey, status),
  )
    .map(rowToOperation)
    .flatMap((operation) => getFreshActiveOperation(operation) ?? [])
    .sort((a, b) => getOperationTimestamp(b) - getOperationTimestamp(a));

  return operations.at(0);
}

/**
 * Return true when an active (in-progress or queued) operation exists for the
 * container identity, excluding the given operation id.
 *
 * Used by the duplicate-update dedup logic (issue #421): when a duplicate
 * request fails with a 409 while the winning update is still in flight, no
 * succeeded row exists yet — the presence of *another* active operation for
 * the same container identity proves the conflict is benign.
 */
export function hasOtherActiveOperationByContainerIdentity(
  identityKey: string | undefined,
  excludeOperationId: string,
): boolean {
  if (!db || !identityKey) {
    return false;
  }

  const nowMs = Date.now();
  return db
    .prepare(UPDATE_OPERATION_SELECT_BY_IDENTITY_SQL)
    .all(identityKey)
    .map(rowToOperation)
    .map((operation) => getFreshActiveOperation(operation, nowMs))
    .filter((op): op is ActiveUpdateOperation => Boolean(op))
    .some((op) => op.id !== excludeOperationId);
}

/**
 * Whether an operation row was filed by an agent other than `agent` (undefined
 * for the controller's own watchers). A row's owner is its `agent` column, or
 * the agent on its container snapshot for controller-issued rows. A row with no
 * recorded owner is not provably foreign and is kept.
 */
function isOperationFiledByOtherAgent(operation: UpdateOperation, agent: string | undefined) {
  const owner = operation.agent ?? operation.container?.agent;
  return owner !== undefined && owner !== agent;
}

/**
 * Return the latest active (in-progress OR queued) operation for a container ID.
 *
 * Container ids are only unique per Docker host, and an agent chooses the ids it
 * reports. Callers that decide on behalf of one container pass its `agent` scope
 * so another agent's row naming the same id cannot stand in for it.
 */
export function getActiveOperationByContainerId(
  containerId: string,
  scope?: { agent?: string },
): ActiveUpdateOperation | undefined {
  if (!db || !containerId) {
    return undefined;
  }

  const operationsById = new Map<string, ActiveUpdateOperation>();
  const nowMs = Date.now();
  const inScope = (operation: UpdateOperation) =>
    scope === undefined || !isOperationFiledByOtherAgent(operation, scope.agent);

  for (const operation of db
    .prepare(UPDATE_OPERATION_SELECT_BY_CONTAINER_ID_SQL)
    .all(containerId)
    .map(rowToOperation)
    .filter(inScope)) {
    const fresh = getFreshActiveOperation(operation, nowMs);
    if (fresh) {
      operationsById.set(fresh.id, fresh);
    }
  }

  for (const operation of db
    .prepare(UPDATE_OPERATION_SELECT_BY_NEW_CONTAINER_ID_SQL)
    .all(containerId)
    .map(rowToOperation)
    .filter(inScope)) {
    const fresh = getFreshActiveOperation(operation, nowMs);
    if (fresh) {
      operationsById.set(fresh.id, fresh);
    }
  }

  const operations = [...operationsById.values()].sort(
    (a, b) => getOperationTimestamp(b) - getOperationTimestamp(a),
  );

  return operations.at(0);
}

export function listActiveOperations({ startup = false } = {}): ActiveUpdateOperation[] {
  if (!db) {
    return [];
  }
  const database = db;

  const nowMs = Date.now();
  return ACTIVE_STATUSES.flatMap(
    (status) => selectOperationsByStatus(database, status) as ActiveUpdateOperation[],
  )
    .map((operation) =>
      startup && operation.agentOperationId ? operation : getFreshActiveOperation(operation, nowMs),
    )
    .filter((item): item is ActiveUpdateOperation => Boolean(item))
    .sort((a, b) => getOperationTimestamp(b) - getOperationTimestamp(a));
}

/** Record uncertainty without postponing the operation's expiry or changing its outcome. */
export function noteUnconfirmedAgentOperation(id: string, reason: string): void {
  const operation = getOperationById(id);
  if (!operation || operation.cancelRequested) {
    return;
  }
  if (isActiveOperationStatus(operation.status)) {
    if (operation.lastError !== reason) {
      persistOperationPatch(id, { lastError: reason }, true);
    }
  } else if (
    operation.status === 'expired' &&
    operation.agentOperationId &&
    !operation.lastError?.includes(reason)
  ) {
    const lastError = operation.lastError ? `${operation.lastError}; ${reason}` : reason;
    persistOperationPatch(id, { lastError }, true);
  }
}

/** Add a cleanup warning without changing the result or emitting another terminal event. */
export function noteCommittedImageCleanupFailure(id: string, reason: string): void {
  const operation = getOperationById(id);
  if (operation?.status === 'succeeded') {
    const warning = `cleanup_image_failed: ${reason}`;
    const lastError = [operation.lastError, warning].filter(Boolean).join('; ');
    persistOperationPatch(id, { lastError }, true);
  }
}

/** List handed-off mirrors and legacy in-progress rows without sweeping their TTL. */
export function listAgentOperations(agent: string): UpdateOperation[] {
  if (!db) {
    return [];
  }
  return db
    .prepare(`SELECT ${UPDATE_OPERATION_COLUMNS.join(', ')} FROM update_operations
      WHERE (agent = ? OR agent IS NULL)
      AND (status = 'in-progress' OR (status IN ('queued', 'expired') AND agent_operation_id IS NOT NULL))
      AND cancel_requested = 0`)
    .all(agent)
    .map(rowToOperation)
    .filter((operation) => (operation.agent ?? operation.container?.agent) === agent);
}

/** Every operation for a container's durable identity key, newest first. */
export function getOperationsByContainerIdentity(
  identityKey: string | undefined,
): UpdateOperation[] {
  if (!db || !identityKey) {
    return [];
  }

  return db
    .prepare(UPDATE_OPERATION_SELECT_BY_IDENTITY_SQL)
    .all(identityKey)
    .map(rowToOperation)
    .sort((a, b) => getOperationTimestamp(b) - getOperationTimestamp(a));
}

/**
 * Return the most recent terminal `succeeded` operation for a container
 * identity that completed within the given `sinceMs` window (milliseconds
 * before now).
 *
 * Used by the duplicate-update dedup logic (issue #410) to distinguish between
 * a genuine execution failure and a stale-container 404/409 that arrived after
 * Docker Compose or an agent already recreated the container successfully.
 */
export function getRecentTerminalSucceededOperationByContainerIdentity(
  identityKey: string | undefined,
  sinceMs: number,
): SucceededUpdateOperation | undefined {
  if (!db || !identityKey) {
    return undefined;
  }

  const cutoffMs = Date.now() - sinceMs;

  const candidates = db
    .prepare(UPDATE_OPERATION_SELECT_BY_IDENTITY_STATUS_SQL)
    .all(identityKey, 'succeeded')
    .map(rowToOperation)
    .filter(
      (op): op is SucceededUpdateOperation =>
        // Stryker disable next-line ConditionalExpression,LogicalOperator: the SQL above only returns succeeded rows, so the check only narrows the type
        op.status === 'succeeded' &&
        // Stryker disable next-line ConditionalExpression: without a string completedAt, Date.parse yields NaN and NaN >= cutoffMs is false, so the row is dropped by the next check; this one only narrows the type
        typeof op.completedAt === 'string' &&
        Date.parse(op.completedAt) >= cutoffMs,
    )
    .sort((a, b) => getOperationTimestamp(b) - getOperationTimestamp(a));

  return candidates.at(0);
}

/**
 * Return all `succeeded` operations whose `completedAt` falls within
 * `Date.now() - sinceMs` (milliseconds), sorted most-recent-first.
 *
 * Used by the restart-amnesia guard in Trigger.ts to re-populate
 * `recentlyAppliedContainerKeys` on controller startup so that a successful
 * update whose watcher confirmation scan has not yet run does not fire a
 * spurious "update available" notification after a restart (#408).
 *
 * Returns an empty array when the collection is uninitialized.
 */
export function listRecentSucceededOperations(sinceMs: number): SucceededUpdateOperation[] {
  if (!db) {
    return [];
  }
  const database = db;

  const cutoffMs = Date.now() - sinceMs;

  return selectOperationsByStatus(database, 'succeeded')
    .filter(
      (op): op is SucceededUpdateOperation =>
        // Stryker disable next-line ConditionalExpression,LogicalOperator: the query above only returns succeeded rows, so the check only narrows the type
        op.status === 'succeeded' &&
        // Stryker disable next-line ConditionalExpression: without a string completedAt, Date.parse yields NaN and NaN >= cutoffMs is false, so the row is dropped by the next check; this one only narrows the type
        typeof op.completedAt === 'string' &&
        Date.parse(op.completedAt) >= cutoffMs,
    )
    .sort((a, b) => getOperationTimestamp(b) - getOperationTimestamp(a));
}

/**
 * Return all operations for a container ID (matches both containerId and newContainerId),
 * deduped by operation id, sorted by timestamp descending.
 */
export function getOperationsByContainerId(containerId: string): UpdateOperation[] {
  if (!db || !containerId) {
    return [];
  }

  const operationsById = new Map<string, UpdateOperation>();

  for (const operation of db
    .prepare(UPDATE_OPERATION_SELECT_BY_CONTAINER_ID_SQL)
    .all(containerId)
    .map(rowToOperation)) {
    operationsById.set(operation.id, operation);
  }

  for (const operation of db
    .prepare(UPDATE_OPERATION_SELECT_BY_NEW_CONTAINER_ID_SQL)
    .all(containerId)
    .map(rowToOperation)) {
    operationsById.set(operation.id, operation);
  }

  return [...operationsById.values()].sort(
    (a, b) => getOperationTimestamp(b) - getOperationTimestamp(a),
  );
}

export function cancelQueuedOperation(id: string): UpdateOperation | undefined {
  // Stryker disable next-line ConditionalExpression,BlockStatement: getOperationById returns undefined without a db, which the next check already turns into the same return
  if (!db) {
    return undefined;
  }
  const existing = getOperationById(id);
  if (!existing || existing.status !== 'queued') {
    return undefined;
  }
  return markOperationTerminal(id, {
    status: 'failed',
    phase: 'failed',
    lastError: 'Cancelled by operator',
  });
}

/**
 * Thrown by the lifecycle when it observes an operator-requested cancellation
 * at a safe checkpoint. The standard rollback path treats this like any other
 * runtime failure but tags the rollback reason as `cancelled`.
 */
export class OperationCancelledError extends Error {
  readonly operationId: string;

  constructor(operationId: string) {
    super('Cancelled by operator');
    this.name = 'OperationCancelledError';
    this.operationId = operationId;
  }
}

export function isOperationCancelledError(error: unknown): error is OperationCancelledError {
  return error instanceof OperationCancelledError;
}

/**
 * Outcome of a mid-flight cancellation request.
 * - `'cancelled'`: queued operation was cancelled immediately.
 * - `'cancel-requested'`: in-progress operation was flagged; the lifecycle will
 *   abort at the next safe checkpoint and roll back if it has crossed the
 *   point of no return.
 * - `undefined`: the operation does not exist or is already terminal.
 */
export function requestOperationCancellation(
  id: string,
): { outcome: 'cancelled' | 'cancel-requested'; operation: UpdateOperation } | undefined {
  // Stryker disable next-line ConditionalExpression,BlockStatement: getOperationById returns undefined without a db, which the next check already turns into the same return
  if (!db) {
    return undefined;
  }
  const existing = getOperationById(id);
  if (!existing) {
    return undefined;
  }
  if (existing.status === 'queued') {
    const cancelled = markOperationTerminal(id, {
      status: 'failed',
      phase: 'failed',
      lastError: 'Cancelled by operator',
      cancelRequested: true,
    });
    return cancelled ? { outcome: 'cancelled', operation: cancelled } : undefined;
  }
  if (existing.status === 'in-progress') {
    const flagged = persistOperationPatch(id, { cancelRequested: true });
    return flagged ? { outcome: 'cancel-requested', operation: flagged } : undefined;
  }
  return undefined;
}

/**
 * Re-read the operation row and return whether a mid-flight cancellation has
 * been requested. Lifecycle code calls this at safe checkpoints to decide
 * whether to abort.
 */
export function isOperationCancelRequested(id: string | undefined): boolean {
  // Stryker disable next-line ConditionalExpression,BlockStatement: getOperationById returns undefined for a missing id and Boolean(undefined?.cancelRequested) is the same false
  if (!id) {
    return false;
  }
  const operation = getOperationById(id);
  return Boolean(operation?.cancelRequested);
}

/**
 * Strip internal-only fields (`container` snapshot, `finalizeSecretHash`, and
 * the Portainer recovery descriptor) from
 * an operation row before returning it from the REST API. The container snapshot
 * is persisted so terminal lifecycle events can carry the container even after a
 * recreate; it MUST NOT be exposed to API consumers (it may contain secrets in
 * details.env / labels). The finalizeSecretHash is a per-operation secret hash
 * used by the finalize endpoint and must never be exposed.
 */
export function toApiUpdateOperation<
  T extends {
    container?: unknown;
    finalizeSecretHash?: unknown;
    portainerRecovery?: unknown;
    rollbackRecovery?: unknown;
    agentOperationId?: unknown;
  },
>(
  op: T,
): Omit<
  T,
  'container' | 'finalizeSecretHash' | 'portainerRecovery' | 'agentOperationId' | 'rollbackRecovery'
> {
  const {
    container: _container,
    finalizeSecretHash: _finalizeSecretHash,
    portainerRecovery: _portainerRecovery,
    rollbackRecovery: _rollbackRecovery,
    agentOperationId: _agentOperationId,
    ...rest
  } = op;
  return rest;
}

export const OPERATION_SUMMARY_RANGES = ['7d', '30d', '90d'] as const;

export type OperationSummaryRange = (typeof OPERATION_SUMMARY_RANGES)[number];

interface OperationOutcomeCounts {
  applied: number;
  failed: number;
  rolledBack: number;
}

interface OperationOutcomeDay extends OperationOutcomeCounts {
  /** UTC calendar date, `YYYY-MM-DD`. */
  date: string;
}

interface OperationOutcomeAgent extends OperationOutcomeCounts {
  /** Agent name, or `null` for operations the controller ran itself. */
  agent: string | null;
}

export interface OperationOutcomeSummary {
  range: OperationSummaryRange;
  from: string;
  to: string;
  days: OperationOutcomeDay[];
  totals: OperationOutcomeCounts;
  agents?: OperationOutcomeAgent[];
}

/**
 * Terminal status to outcome. `expired` (a stale active row swept by the TTL) and
 * `skipped-dependency` (never started) are not update outcomes and stay out of the
 * counts, as do the active `queued` and `in-progress` rows. A dry run or a staged
 * write ends `succeeded` but replaced no container, so the query leaves it out too.
 */
const OPERATION_OUTCOME_BY_STATUS: Readonly<Record<string, keyof OperationOutcomeCounts>> = {
  succeeded: 'applied',
  failed: 'failed',
  'rolled-back': 'rolledBack',
};

const DAY_MS = 24 * 60 * 60 * 1000;

// Counts in SQL so the rows never reach JS. The status + updated_at predicate rides
// update_operations_status_updated_at; updated_at >= completed_at for a controller-run
// row, so it is a superset prefilter and the COALESCE predicate is the exact cut. The
// day is the UTC date: SQLite date() normalizes a zone offset an agent may have sent.
const UPDATE_OPERATION_OUTCOMES_BY_DAY_SQL = `SELECT date(COALESCE(completed_at, updated_at)) AS day,
  status, agent, COUNT(*) AS n
FROM update_operations
WHERE status IN ('succeeded', 'failed', 'rolled-back')
  AND phase NOT IN ('dryrun', 'staged')
  AND updated_at >= ?
  AND COALESCE(completed_at, updated_at) >= ?
GROUP BY day, status, agent`;

function emptyOutcomeCounts(): OperationOutcomeCounts {
  return { applied: 0, failed: 0, rolledBack: 0 };
}

/**
 * Update outcomes per UTC day over the last `range` days (today included), zero-filled.
 * Agent-run operations live in the same table, tagged with `agent`.
 */
export function getOperationOutcomeSummary(
  range: OperationSummaryRange,
  options: { nowMs?: number; byAgent?: boolean } = {},
): OperationOutcomeSummary {
  const nowMs = options.nowMs ?? Date.now();
  const dayCount = Number.parseInt(range, 10);
  const startMs = Math.floor(nowMs / DAY_MS) * DAY_MS - (dayCount - 1) * DAY_MS;
  const fromIso = new Date(startMs).toISOString();

  const days = new Map<string, OperationOutcomeDay>();
  for (let index = 0; index < dayCount; index += 1) {
    const date = new Date(startMs + index * DAY_MS).toISOString().slice(0, 10);
    days.set(date, { date, ...emptyOutcomeCounts() });
  }
  const totals = emptyOutcomeCounts();
  const agents = new Map<string, OperationOutcomeAgent>();

  if (db) {
    const rows = db.prepare(UPDATE_OPERATION_OUTCOMES_BY_DAY_SQL).all(fromIso, fromIso);
    for (const row of rows) {
      // The SQL only returns the three statuses in OPERATION_OUTCOME_BY_STATUS, so the
      // lookup always hits. A day outside the zero-filled range (a completion stamped
      // after nowMs) has no bucket and is skipped.
      const outcome = OPERATION_OUTCOME_BY_STATUS[String(row.status)];
      const bucket = days.get(String(row.day));
      const count = Number(row.n);
      if (!bucket) {
        continue;
      }
      bucket[outcome] += count;
      totals[outcome] += count;
      // Stryker disable next-line ConditionalExpression: the agents map is only returned when byAgent is set, so filling it otherwise is unobservable
      if (options.byAgent) {
        const agent = typeof row.agent === 'string' && row.agent !== '' ? row.agent : null;
        // Stryker disable next-line StringLiteral: the key is internal and every null agent maps to the same one, so its value is unobservable; the entry's agent stays null
        const agentKey = agent ?? '';
        const entry = agents.get(agentKey) ?? { agent, ...emptyOutcomeCounts() };
        entry[outcome] += count;
        agents.set(agentKey, entry);
      }
    }
  }

  return {
    range,
    from: fromIso,
    to: new Date(nowMs).toISOString(),
    days: [...days.values()],
    totals,
    ...(options.byAgent
      ? {
          agents: [...agents.values()].sort((a, b) => (a.agent ?? '').localeCompare(b.agent ?? '')),
        }
      : {}),
  };
}
