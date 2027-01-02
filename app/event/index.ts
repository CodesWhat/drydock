import { EventEmitter } from 'node:events';
import log from '../log/index.js';
import type { ApprovalDecision } from '../model/approval.js';
import type { Container, ContainerReport } from '../model/container.js';
import {
  clearAuditSubscriptionCachesForTests,
  pruneAuditDedupeCacheForTests as pruneAuditDedupeCacheForTestsInternal,
  registerAuditLogSubscriptions,
} from './audit-subscriptions.js';

const eventLog = log.child({ component: 'event' });

/**
 * Event dispatch architecture (temporary dual path):
 *
 * 1) Ordered handler pipeline (preferred): used by the async `emit*` functions
 *    backed by `emitOrderedHandlers()`. Handlers can be async, are awaited in a
 *    deterministic order (`order`, then `id`, then registration sequence), and
 *    registration returns an unsubscribe function.
 *
 * 2) Node.js EventEmitter (legacy): used by container lifecycle and watcher
 *    events below. Dispatch is synchronous and ordering is implicit
 *    registration order.
 *
 * Current split:
 * - Ordered handlers: reports, update lifecycle, security alerts, agent
 *   connectivity, self-update-starting.
 * - Legacy EventEmitter: container added/updated/removed, watcher start/stop.
 *
 * Migration plan:
 * - Phase 1: keep adding new events only on the ordered handler pipeline.
 * - Phase 2: introduce ordered equivalents for legacy lifecycle/watcher events
 *   and migrate subscribers (SSE, MQTT, audit) to those registrars.
 * - Phase 3: expose unsubscribe cleanup for all subscriptions, then remove the
 *   legacy EventEmitter path and `removeAllListeners()` test dependency.
 */
const eventEmitter = new EventEmitter();
// Node's default cap of 10 warns on legitimate fan-out (one container-removed
// listener per trigger). Replace it with our own duplicate and runaway guard.
eventEmitter.setMaxListeners(0);

const LISTENER_SOFT_CEILING = 100;
const listenerWarnThresholds = new Map<string, number>();

function addLegacyListener(channel: string, handler: (...args: any[]) => void): () => void {
  if (eventEmitter.listeners(channel).includes(handler)) {
    eventLog.warn(
      `Handler registered twice on ${channel}; the same function will run once per registration`,
    );
  }
  eventEmitter.on(channel, handler);
  const count = eventEmitter.listenerCount(channel);
  const threshold = listenerWarnThresholds.get(channel) ?? LISTENER_SOFT_CEILING;
  if (count > threshold) {
    listenerWarnThresholds.set(channel, threshold * 2);
    eventLog.warn(
      `${count} listeners on ${channel} exceeds ${threshold}; a subscriber is probably registering without unsubscribing`,
    );
  }
  return () => {
    eventEmitter.off(channel, handler);
  };
}

export function getLegacyListenerCountForTests(channel: string): number {
  return eventEmitter.listenerCount(channel);
}

// Legacy EventEmitter channel names.
const DD_CONTAINER_ADDED = 'dd:container-added';
const DD_CONTAINER_UPDATED = 'dd:container-updated';
const DD_CONTAINER_REMOVED = 'dd:container-removed';

// Legacy EventEmitter channel names.
const DD_WATCHER_START = 'dd:watcher-start';
const DD_WATCHER_STOP = 'dd:watcher-stop';

const DEFAULT_HANDLER_ORDER = 100;

// Per-handler timeout. Prevents one slow/hung handler (e.g. an SMTP transport
// stalling on retry) from stalling the entire emit chain — and, transitively,
// the update lifecycle that awaits an emit. Configurable via env so operators
// with legitimately slow notification providers can extend it.
const DEFAULT_HANDLER_TIMEOUT_MS = 30_000;
let handlerTimeoutMs = parseHandlerTimeoutMs(process.env.DD_EVENT_HANDLER_TIMEOUT_MS);

export function parseHandlerTimeoutMs(raw: string | undefined): number {
  // Stryker disable next-line ConditionalExpression,MethodExpression,StringLiteral,BlockStatement: an undefined or blank raw value converts to NaN or 0 on the next line and is rejected by the `!Number.isFinite(parsed) || parsed <= 0` check, which returns the same default.
  if (typeof raw !== 'string' || raw.trim() === '') {
    return DEFAULT_HANDLER_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_HANDLER_TIMEOUT_MS;
  }
  return parsed;
}

export function setHandlerTimeoutMsForTests(value: number | undefined): void {
  handlerTimeoutMs = value === undefined ? DEFAULT_HANDLER_TIMEOUT_MS : value;
}

export function getHandlerTimeoutMsForTests(): number {
  return handlerTimeoutMs;
}

/**
 * DR-61: the per-handler timeout above, exposed for callers that need to size their own
 * deadline off it. `runHandlerWithTimeout` detaches a handler that misses this deadline
 * rather than waiting on it forever, and `reserveOnceNotificationSlot` in Trigger.ts
 * gives its own reservation an expiry that is a multiple of it, so a detached send can
 * never hold that reservation for the process lifetime.
 */
export function getHandlerTimeoutMs(): number {
  return handlerTimeoutMs;
}

interface EventHandlerRegistrationOptions {
  order?: number;
  id?: string;
}

type OrderedEventHandlerFn<TPayload> = (payload: TPayload) => void | Promise<void>;

interface OrderedEventHandler<TPayload> {
  handler: OrderedEventHandlerFn<TPayload>;
  order: number;
  id: string;
  sequence: number;
}

export interface SelfUpdateStartingEventPayload {
  opId: string;
  requiresAck?: boolean;
  ackTimeoutMs?: number;
  startedAt?: string;
}

export interface ContainerUpdateFailedEventPayload {
  containerName: string;
  error: string;
  container?: Container;
  operationId?: string;
  containerId?: string;
  batchId?: string | null;
  phase?: string;
  rollbackReason?: string;
  /** True when the operation was a drydock self-update (#1501). */
  selfUpdate?: boolean;
}

export interface UpdateOperationChangedEventPayload {
  operationId: string;
  containerName: string;
  triggerName?: string;
  containerId?: string;
  newContainerId?: string;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
  status?: string;
  phase?: string;
  updatedAt?: string;
  fromVersion?: string;
  toVersion?: string;
  lastError?: string;
  rollbackReason?: string;
}

export interface ContainerUpdateAppliedEventPayload {
  containerName: string;
  containerId?: string;
  /**
   * The ID of the replacement container created during a local-Docker recreate.
   * Set when the operation completes via the new-created → new-started phase
   * path. The UI uses this to match the success event to the NEW container row
   * instead of the old one (fixing the "Updated Successfully" status gap, issue #421).
   */
  newContainerId?: string;
  container?: Container;
  operationId?: string;
  batchId?: string | null;
  /** `dryrun` means the image was pulled but the container was intentionally not replaced. */
  phase?: 'dryrun';
  /** True when the operation was a drydock self-update (#1501). */
  selfUpdate?: boolean;
}

export type ContainerUpdateAppliedEvent = string | ContainerUpdateAppliedEventPayload;

export interface BatchUpdateCompletedEventPayload {
  batchId: string;
  total: number;
  /** Includes the `staged` and `dryRun` operations, which replaced no container. */
  succeeded: number;
  failed: number;
  /** Absent when none were staged, and from agents that don't report it. */
  staged?: number;
  /** Absent when none were dry runs, and from agents that don't report it. */
  dryRun?: number;
  durationMs: number;
  items: Array<{
    operationId: string;
    containerId: string;
    containerName: string;
    status: 'succeeded' | 'failed';
    phase?: 'staged' | 'dryrun';
  }>;
  timestamp: string;
}

export interface SecurityAlertSummary {
  unknown: number;
  low: number;
  medium: number;
  high: number;
  critical: number;
}

export interface SecurityAlertEventPayload {
  containerName: string;
  details: string;
  status?: string;
  summary?: SecurityAlertSummary;
  blockingCount?: number;
  container?: Container;
  /**
   * Optional correlation id linking this alert to its scan cycle. When present, consumers
   * should match the same id on a subsequent `emitSecurityScanCycleComplete` to group the
   * alert into a cycle-level digest. Absent for legacy callers (pre-v1.5.0 agents, etc.);
   * consumers should treat an unset id as a single-alert cycle.
   */
  cycleId?: string;
}

export interface SecurityScanCycleCompleteEventPayload {
  /** Containers whose scan produced a result. Failed scans are counted in `failedCount`. */
  scannedCount: number;
  /** Containers whose scan failed. Absent from agents that don't report it. */
  failedCount?: number;
  alertCount?: number;
  /** Correlation id shared with each `emitSecurityAlert` emitted during this cycle. */
  cycleId: string;
  startedAt?: string;
  completedAt?: string;
  scope?: 'scheduled' | 'on-demand-single' | 'on-demand-bulk' | 'agent-forwarded';
}

export interface ContainerHealthTransitionEventPayload {
  containerName: string;
  container?: Container;
  previousHealth?: string;
  health: 'unhealthy';
}

export type ContainerHealthStatus = 'healthy' | 'unhealthy' | 'starting' | 'none';

/**
 * Every real health-status change of a container, from any watcher or agent.
 * Unlike ContainerHealthTransition (the narrower "entered unhealthy"
 * notification edge), `none` means no healthcheck or none observed yet, and a
 * repeat of the same status never emits.
 */
export interface ContainerHealthStatusChangeEventPayload {
  containerId: string;
  containerName: string;
  container?: Container;
  watcher: string;
  /** Set when the container is owned by a remote agent. */
  agent?: string;
  previousHealth: ContainerHealthStatus;
  health: ContainerHealthStatus;
  /** Docker's consecutive failed check count, when the observation carried it. */
  failingStreak?: number;
  timestamp: string;
}

/**
 * Auto-heal restarted an unhealthy container, or tried to. One event per
 * restart attempt, successful or not.
 */
export interface AutohealRestartedEventPayload {
  containerId: string;
  containerName: string;
  watcher: string;
  agent?: string;
  /** 1-based restart attempt within the current unhealthy episode. */
  attempt: number;
  success: boolean;
  /** Set when the restart failed. */
  error?: string;
}

/**
 * Auto-heal stopped restarting a container: it was still unhealthy after the
 * episode's restart budget. Emitted once per episode.
 */
export interface AutohealGaveUpEventPayload {
  containerId: string;
  containerName: string;
  watcher: string;
  agent?: string;
  /** Restarts run in the episode (the retry cap, or 0 when the cap is 0). */
  attempts: number;
  lastStatus: ContainerHealthStatus;
  timestamp: string;
}

/** What forced the rollback: the post-update window monitor or the update-time health gate. */
export type ContainerRollbackTrigger = 'health-window' | 'health-gate';

/**
 * Shared shape of the two rollback outcomes. `fromVersion` is the version the
 * container was on before the update (the one a rollback restores) and
 * `toVersion` is the version the update moved it to, matching the update
 * events rather than the rollback audit rows.
 */
export interface ContainerRollbackEventPayload {
  containerId: string;
  containerName: string;
  watcher: string;
  agent?: string;
  fromVersion: string;
  toVersion: string;
  trigger: ContainerRollbackTrigger;
  /** Why the rollback ran, or why it failed. */
  reason: string;
  timestamp: string;
}

/** A health check forced a rollback and the previous version is running again. */
export type ContainerRolledBackEventPayload = ContainerRollbackEventPayload;

/** A health-check rollback did not complete; the container may still run the new version. */
export type ContainerRollbackFailedEventPayload = ContainerRollbackEventPayload;

export type ContainerStateAlertKind =
  | 'container-stopped'
  | 'container-exited'
  | 'container-oom-killed'
  | 'container-restart-loop';

export interface ContainerStateAlertEventPayload {
  kind: ContainerStateAlertKind;
  containerName: string;
  container?: Container;
  /** Exit code of the process that died (absent for a restart loop with no known code). */
  exitCode?: number;
  /** Human-readable reason, e.g. `exit code 1`, `out of memory`, `stopped`. */
  reason?: string;
  /** Restart loop only: crashes counted inside the window. */
  restartCount?: number;
  /** Restart loop only: window length in seconds. */
  windowSeconds?: number;
  /** An agent replayed the underlying event after a reconnect; `reason` says so. */
  replayed?: boolean;
}

export interface ContainerResourceThresholdEventPayload {
  state: 'firing' | 'recovered';
  metric: 'cpu' | 'memory';
  container: Container;
  containerName: string;
  value: number;
  limit: number;
  forSeconds: number;
  timestamp: string;
}

export interface AuthAbuseEventPayload {
  /** `account`: one username crossed the lockout threshold. `ip`: one source address did. */
  scope: 'account' | 'ip';
  /** Source address, for the `ip` scope. */
  source?: string;
  /** The username as the audit trail already records it, for the `account` scope. */
  username?: string;
  failedAttempts: number;
  windowSeconds: number;
  lockoutSeconds: number;
}

export interface GpuThresholdEventPayload {
  /** `firing` when a value has stayed over its limit, `recovered` once it has stayed below. */
  state: 'firing' | 'recovered';
  /** `<source>:<uuid or index>`, or `<source>:` for the source itself. */
  gpuId: string;
  /** `GPU 0`, numbered as the exporter numbers it, or `GPU source nas`. */
  gpuName: string;
  model?: string;
  host: string;
  /** Name of the configured GPU source. */
  source: string;
  /** `source`: the exporter is not answering. `missing`: it answers without this GPU. */
  metric: 'utilization' | 'memory' | 'temperature' | 'source' | 'missing';
  /**
   * Percent for utilization and memory, Celsius for temperature, and minutes for
   * `source` and `missing`.
   */
  value: number;
  limit: number;
  forSeconds: number;
  /** Why the source is not answering. */
  reason?: string;
  /** Names of the containers given this GPU. */
  containers: string[];
}

export interface AgentVersionMismatchEventPayload {
  agentName: string;
  agentVersion: string;
  controllerVersion: string;
  difference: 'major' | 'minor' | 'patch';
}

export interface MaturityGateClearedEventPayload {
  container: Container;
  clearedAt: string;
  pendingSince?: string;
  minAgeDays?: number;
  clockSource?: string;
}

export interface ApprovalPendingNotificationEventPayload {
  container: Container;
  approvalId: string;
  fromRef: string;
  toRef: string;
  /** Deep link to the queue row; absent when `DD_PUBLIC_URL` is not configured. */
  approvalUrl?: string;
}

/**
 * A watcher's maintenance window has opened and its catch-up scan has finished, so the
 * containers whose automatic install was deferred are back in the store with fresh state.
 *
 * `watcherId` is the component-registry key of the watcher (`docker.local`,
 * `my-agent.docker.remote`), which is what a trigger recorded when it deferred, so it can
 * tell its own window opening from an unrelated watcher's.
 */
export interface MaintenanceWindowOpenedEventPayload {
  watcherId: string;
}

/**
 * A row entering the approval queue, being decided by an operator, or leaving without
 * one. Emitted only by the controller side — the reconciler and the decision API; the SSE
 * layer turns it into `dd:approval-created` / `dd:approval-decided` /
 * `dd:approval-resolved`.
 *
 * Five scalars and nothing else, by design. DR-4 is the standing lesson: the SSE ring
 * buffer caps a client at 256 KB of pending bytes, and a lifecycle payload carrying a
 * container snapshot (per-CVE arrays, SBOM, signatures) disconnects every listener. The
 * queue's rich data is fetched from `/api/v1/approvals` on demand instead.
 */
export interface ApprovalEventPayload {
  kind: ApprovalEventKind;
  id: string;
  containerId: string;
  containerName: string;
  decision: ApprovalDecision;
  pendingCount: number;
}

export type ApprovalEventKind = 'created' | 'decided' | 'resolved';

export interface AgentConnectedEventPayload {
  agentName: string;
  reconnected: boolean;
}

export interface AgentDisconnectedEventPayload {
  agentName: string;
  reason?: string;
}

export interface AgentStatsChangedEventPayload {
  agentName: string;
}

export interface WatcherSnapshotEventPayload {
  watcher: {
    type: string;
    name: string;
    configuration?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  };
  containers: Container[];
}

export type ContainerLifecycleEventPayload = Partial<Omit<Container, 'image'>> & {
  image?: Partial<Container['image']>;
  replacementExpected?: boolean;
};

export interface ContainerLifecycleEventContext {
  origin: 'inventory';
  operationId: string;
  source: { type: 'docker'; name: string; agent?: string };
}

const containerReportHandlers = new Map<number, OrderedEventHandler<ContainerReport>>();
const containerReportsHandlers = new Map<number, OrderedEventHandler<ContainerReport[]>>();
const watcherSnapshotHandlers = new Map<number, OrderedEventHandler<WatcherSnapshotEventPayload>>();
const containerUpdateAppliedHandlers = new Map<
  number,
  OrderedEventHandler<ContainerUpdateAppliedEvent>
>();
const containerUpdateFailedHandlers = new Map<
  number,
  OrderedEventHandler<ContainerUpdateFailedEventPayload>
>();
const updateOperationChangedHandlers = new Map<
  number,
  OrderedEventHandler<UpdateOperationChangedEventPayload>
>();
const securityAlertHandlers = new Map<number, OrderedEventHandler<SecurityAlertEventPayload>>();
const containerHealthTransitionHandlers = new Map<
  number,
  OrderedEventHandler<ContainerHealthTransitionEventPayload>
>();
const containerHealthStatusChangeHandlers = new Map<
  number,
  OrderedEventHandler<ContainerHealthStatusChangeEventPayload>
>();
const autohealRestartedHandlers = new Map<
  number,
  OrderedEventHandler<AutohealRestartedEventPayload>
>();
const autohealGaveUpHandlers = new Map<number, OrderedEventHandler<AutohealGaveUpEventPayload>>();
const containerRolledBackHandlers = new Map<
  number,
  OrderedEventHandler<ContainerRolledBackEventPayload>
>();
const containerRollbackFailedHandlers = new Map<
  number,
  OrderedEventHandler<ContainerRollbackFailedEventPayload>
>();
const containerStateAlertHandlers = new Map<
  number,
  OrderedEventHandler<ContainerStateAlertEventPayload>
>();
const containerResourceThresholdHandlers = new Map<
  number,
  OrderedEventHandler<ContainerResourceThresholdEventPayload>
>();
const authAbuseHandlers = new Map<number, OrderedEventHandler<AuthAbuseEventPayload>>();
const gpuThresholdHandlers = new Map<number, OrderedEventHandler<GpuThresholdEventPayload>>();
const agentVersionMismatchHandlers = new Map<
  number,
  OrderedEventHandler<AgentVersionMismatchEventPayload>
>();
const maturityGateClearedHandlers = new Map<
  number,
  OrderedEventHandler<MaturityGateClearedEventPayload>
>();
const approvalPendingNotificationHandlers = new Map<
  number,
  OrderedEventHandler<ApprovalPendingNotificationEventPayload>
>();
const securityScanCycleCompleteHandlers = new Map<
  number,
  OrderedEventHandler<SecurityScanCycleCompleteEventPayload>
>();
const maintenanceWindowOpenedHandlers = new Map<
  number,
  OrderedEventHandler<MaintenanceWindowOpenedEventPayload>
>();
const agentConnectedHandlers = new Map<number, OrderedEventHandler<AgentConnectedEventPayload>>();
const agentDisconnectedHandlers = new Map<
  number,
  OrderedEventHandler<AgentDisconnectedEventPayload>
>();
const agentStatsChangedHandlers = new Map<
  number,
  OrderedEventHandler<AgentStatsChangedEventPayload>
>();
const selfUpdateStartingHandlers = new Map<
  number,
  OrderedEventHandler<SelfUpdateStartingEventPayload>
>();
const batchUpdateCompletedHandlers = new Map<
  number,
  OrderedEventHandler<BatchUpdateCompletedEventPayload>
>();
const approvalEventHandlers = new Map<number, OrderedEventHandler<ApprovalEventPayload>>();
let handlerRegistrationSequence = 0;

function registerOrderedEventHandler<TPayload>(
  handlers: Map<number, OrderedEventHandler<TPayload>>,
  handler: OrderedEventHandlerFn<TPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  const orderNumber = Number(options.order);
  const registrationKey = handlerRegistrationSequence++;
  handlers.set(registrationKey, {
    handler,
    order: Number.isFinite(orderNumber) ? orderNumber : DEFAULT_HANDLER_ORDER,
    id: options.id || '',
    sequence: registrationKey,
  });
  return () => {
    handlers.delete(registrationKey);
  };
}

function compareOrderedHandlers<TPayload>(
  handlerA: OrderedEventHandler<TPayload>,
  handlerB: OrderedEventHandler<TPayload>,
): number {
  if (handlerA.order !== handlerB.order) {
    return handlerA.order - handlerB.order;
  }
  // Stryker disable next-line ConditionalExpression: for equal ids localeCompare returns 0 instead of falling through to the sequence tie-break, and Array.prototype.sort is stable over a list that emitOrderedHandlers builds in registration order from the Map, so the order is the same.
  if (handlerA.id !== handlerB.id) {
    return handlerA.id.localeCompare(handlerB.id);
  }
  // Stryker disable next-line ArithmeticOperator: the input list is already in registration (sequence) order and V8's stable sort compares (later, earlier), so a constant positive result for equal order and id leaves that order untouched, the same as the real difference.
  return handlerA.sequence - handlerB.sequence;
}

const TIMEOUT_SENTINEL = Symbol('event-handler-timeout');

async function runHandlerWithTimeout<TPayload>(
  handler: OrderedEventHandler<TPayload>,
  payload: TPayload,
): Promise<void> {
  const timeoutMs = handlerTimeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const handlerPromise: Promise<unknown> = Promise.resolve().then(() => handler.handler(payload));
  const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
  });

  try {
    const result = await Promise.race([handlerPromise, timeoutPromise]);
    if (result === TIMEOUT_SENTINEL) {
      eventLog.warn(
        `Event handler timed out after ${timeoutMs}ms (id=${handler.id || '<anonymous>'} order=${handler.order}); skipping to next handler. ` +
          'A hung notification provider should not stall the update lifecycle. ' +
          'Set DD_EVENT_HANDLER_TIMEOUT_MS to override the default.',
      );
      // Detach: prevent unhandled-rejection if the late handler eventually rejects.
      handlerPromise.catch(() => undefined);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function emitOrderedHandlers<TPayload>(
  handlers: Map<number, OrderedEventHandler<TPayload>>,
  payload: TPayload,
): Promise<void> {
  const handlersOrdered = [...handlers.values()].sort(compareOrderedHandlers);
  for (const handler of handlersOrdered) {
    await runHandlerWithTimeout(handler, payload);
  }
}

/**
 * Emit ContainerReports event.
 * @param containerReports
 */
export async function emitContainerReports(containerReports: ContainerReport[]): Promise<void> {
  await emitOrderedHandlers(containerReportsHandlers, containerReports);
}

/**
 * Register to ContainersResult event.
 * @param handler
 */
export function registerContainerReports(
  handler: OrderedEventHandlerFn<ContainerReport[]>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(containerReportsHandlers, handler, options);
}

/**
 * Emit WatcherSnapshot event.
 * @param payload
 */
export async function emitWatcherSnapshot(payload: WatcherSnapshotEventPayload): Promise<void> {
  await emitOrderedHandlers(watcherSnapshotHandlers, payload);
}

/**
 * Register to WatcherSnapshot event.
 * @param handler
 */
export function registerWatcherSnapshot(
  handler: OrderedEventHandlerFn<WatcherSnapshotEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(watcherSnapshotHandlers, handler, options);
}

/**
 * Emit ContainerReport event.
 * @param containerReport
 */
export async function emitContainerReport(containerReport: ContainerReport): Promise<void> {
  await emitOrderedHandlers(containerReportHandlers, containerReport);
}

/**
 * Register to ContainerReport event.
 * @param handler
 */
export function registerContainerReport(
  handler: OrderedEventHandlerFn<ContainerReport>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(containerReportHandlers, handler, options);
}

/**
 * Emit ContainerUpdateApplied event.
 * @param payload
 */
export async function emitContainerUpdateApplied(
  payload: ContainerUpdateAppliedEvent,
): Promise<void> {
  await emitOrderedHandlers(containerUpdateAppliedHandlers, payload);
}

export function getContainerUpdateAppliedEventContainerName(
  payload: ContainerUpdateAppliedEvent,
): string | undefined {
  if (typeof payload === 'string') {
    return payload || undefined;
  }

  if (!payload || typeof payload !== 'object') {
    return undefined;
  }

  const containerName = payload.containerName;
  return typeof containerName === 'string' && containerName !== '' ? containerName : undefined;
}

/**
 * Register to ContainerUpdateApplied event.
 * @param handler
 */
export function registerContainerUpdateApplied(
  handler: OrderedEventHandlerFn<ContainerUpdateAppliedEvent>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(containerUpdateAppliedHandlers, handler, options);
}

/**
 * Emit ContainerUpdateFailed event.
 * @param payload
 */
export async function emitContainerUpdateFailed(
  payload: ContainerUpdateFailedEventPayload,
): Promise<void> {
  await emitOrderedHandlers(containerUpdateFailedHandlers, payload);
}

/**
 * Register to ContainerUpdateFailed event.
 * @param handler
 */
export function registerContainerUpdateFailed(
  handler: OrderedEventHandlerFn<ContainerUpdateFailedEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(containerUpdateFailedHandlers, handler, options);
}

export async function emitUpdateOperationChanged(
  payload: UpdateOperationChangedEventPayload,
): Promise<void> {
  await emitOrderedHandlers(updateOperationChangedHandlers, payload);
}

export function registerUpdateOperationChanged(
  handler: OrderedEventHandlerFn<UpdateOperationChangedEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(updateOperationChangedHandlers, handler, options);
}

/**
 * Emit SecurityAlert event.
 * @param payload
 */
export async function emitSecurityAlert(payload: SecurityAlertEventPayload): Promise<void> {
  await emitOrderedHandlers(securityAlertHandlers, payload);
}

/**
 * Register to SecurityAlert event.
 * @param handler
 */
export function registerSecurityAlert(
  handler: OrderedEventHandlerFn<SecurityAlertEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(securityAlertHandlers, handler, options);
}

/**
 * Emit ContainerRolledBack event (a health check rolled a container back to its previous version).
 * @param payload
 */
export async function emitContainerRolledBack(
  payload: ContainerRolledBackEventPayload,
): Promise<void> {
  await emitOrderedHandlers(containerRolledBackHandlers, payload);
}

/**
 * Register to ContainerRolledBack event.
 * @param handler
 */
export function registerContainerRolledBack(
  handler: OrderedEventHandlerFn<ContainerRolledBackEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(containerRolledBackHandlers, handler, options);
}

/**
 * Emit ContainerRollbackFailed event (a health-check rollback did not complete).
 * @param payload
 */
export async function emitContainerRollbackFailed(
  payload: ContainerRollbackFailedEventPayload,
): Promise<void> {
  await emitOrderedHandlers(containerRollbackFailedHandlers, payload);
}

/**
 * Register to ContainerRollbackFailed event.
 * @param handler
 */
export function registerContainerRollbackFailed(
  handler: OrderedEventHandlerFn<ContainerRollbackFailedEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(containerRollbackFailedHandlers, handler, options);
}

/**
 * Emit ContainerStateAlert event (stopped, exited non-zero, OOM-killed, restart loop).
 * @param payload
 */
export async function emitContainerStateAlert(
  payload: ContainerStateAlertEventPayload,
): Promise<void> {
  await emitOrderedHandlers(containerStateAlertHandlers, payload);
}

/**
 * Register to ContainerStateAlert event.
 * @param handler
 */
export function registerContainerStateAlert(
  handler: OrderedEventHandlerFn<ContainerStateAlertEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(containerStateAlertHandlers, handler, options);
}

export async function emitContainerResourceThreshold(
  payload: ContainerResourceThresholdEventPayload,
): Promise<void> {
  await emitOrderedHandlers(containerResourceThresholdHandlers, payload);
}

export function registerContainerResourceThreshold(
  handler: OrderedEventHandlerFn<ContainerResourceThresholdEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(containerResourceThresholdHandlers, handler, options);
}

/**
 * Emit AuthAbuse event (failed sign-ins locked out an account or a source address).
 * @param payload
 */
export async function emitAuthAbuse(payload: AuthAbuseEventPayload): Promise<void> {
  await emitOrderedHandlers(authAbuseHandlers, payload);
}

/**
 * Register to AuthAbuse event.
 * @param handler
 */
export function registerAuthAbuse(
  handler: OrderedEventHandlerFn<AuthAbuseEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(authAbuseHandlers, handler, options);
}

/**
 * Emit GpuThreshold event (a GPU value stayed over its limit, or came back).
 * @param payload
 */
export async function emitGpuThreshold(payload: GpuThresholdEventPayload): Promise<void> {
  await emitOrderedHandlers(gpuThresholdHandlers, payload);
}

/**
 * Register to GpuThreshold event.
 * @param handler
 */
export function registerGpuThreshold(
  handler: OrderedEventHandlerFn<GpuThresholdEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(gpuThresholdHandlers, handler, options);
}

/**
 * Emit AgentVersionMismatch event (an agent connected on a different version than the controller).
 * @param payload
 */
export async function emitAgentVersionMismatch(
  payload: AgentVersionMismatchEventPayload,
): Promise<void> {
  await emitOrderedHandlers(agentVersionMismatchHandlers, payload);
}

/**
 * Register to AgentVersionMismatch event.
 * @param handler
 */
export function registerAgentVersionMismatch(
  handler: OrderedEventHandlerFn<AgentVersionMismatchEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(agentVersionMismatchHandlers, handler, options);
}

/**
 * Emit ContainerHealthTransition event.
 * @param payload
 */
export async function emitContainerHealthTransition(
  payload: ContainerHealthTransitionEventPayload,
): Promise<void> {
  await emitOrderedHandlers(containerHealthTransitionHandlers, payload);
}

/**
 * Register to ContainerHealthTransition event.
 * @param handler
 */
export function registerContainerHealthTransition(
  handler: OrderedEventHandlerFn<ContainerHealthTransitionEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(containerHealthTransitionHandlers, handler, options);
}

/**
 * Emit ContainerHealthStatusChange event.
 * @param payload
 */
export async function emitContainerHealthStatusChange(
  payload: ContainerHealthStatusChangeEventPayload,
): Promise<void> {
  await emitOrderedHandlers(containerHealthStatusChangeHandlers, payload);
}

/**
 * Register to ContainerHealthStatusChange event.
 * @param handler
 */
export function registerContainerHealthStatusChange(
  handler: OrderedEventHandlerFn<ContainerHealthStatusChangeEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(containerHealthStatusChangeHandlers, handler, options);
}

/**
 * Emit AutohealRestarted event.
 * @param payload
 */
export async function emitAutohealRestarted(payload: AutohealRestartedEventPayload): Promise<void> {
  await emitOrderedHandlers(autohealRestartedHandlers, payload);
}

/**
 * Register to AutohealRestarted event.
 * @param handler
 */
export function registerAutohealRestarted(
  handler: OrderedEventHandlerFn<AutohealRestartedEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(autohealRestartedHandlers, handler, options);
}

/**
 * Emit AutohealGaveUp event.
 * @param payload
 */
export async function emitAutohealGaveUp(payload: AutohealGaveUpEventPayload): Promise<void> {
  await emitOrderedHandlers(autohealGaveUpHandlers, payload);
}

/**
 * Register to AutohealGaveUp event.
 * @param handler
 */
export function registerAutohealGaveUp(
  handler: OrderedEventHandlerFn<AutohealGaveUpEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(autohealGaveUpHandlers, handler, options);
}

/**
 * Emit MaturityGateCleared event.
 * @param payload
 */
export async function emitMaturityGateCleared(
  payload: MaturityGateClearedEventPayload,
): Promise<void> {
  await emitOrderedHandlers(maturityGateClearedHandlers, payload);
}

/**
 * Register to MaturityGateCleared event.
 * @param handler
 */
export function registerMaturityGateCleared(
  handler: OrderedEventHandlerFn<MaturityGateClearedEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(maturityGateClearedHandlers, handler, options);
}

/**
 * Emit ApprovalPendingNotification event: an update candidate entered the approval queue.
 * @param payload
 */
export async function emitApprovalPendingNotification(
  payload: ApprovalPendingNotificationEventPayload,
): Promise<void> {
  await emitOrderedHandlers(approvalPendingNotificationHandlers, payload);
}

/**
 * Register to ApprovalPendingNotification event.
 * @param handler
 */
export function registerApprovalPendingNotification(
  handler: OrderedEventHandlerFn<ApprovalPendingNotificationEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(approvalPendingNotificationHandlers, handler, options);
}

/**
 * Emit SecurityScanCycleComplete event. Fired after a scan cycle finishes so digest-mode
 * triggers can flush any buffered per-container alerts into a single summary notification.
 * @param payload
 */
export async function emitSecurityScanCycleComplete(
  payload: SecurityScanCycleCompleteEventPayload,
): Promise<void> {
  await emitOrderedHandlers(securityScanCycleCompleteHandlers, payload);
}

/**
 * Register to SecurityScanCycleComplete event.
 * @param handler
 */
export function registerSecurityScanCycleComplete(
  handler: OrderedEventHandlerFn<SecurityScanCycleCompleteEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(securityScanCycleCompleteHandlers, handler, options);
}

/**
 * Emit MaintenanceWindowOpened event. Fired by whichever scan consumed the watcher's armed
 * catch-up queue, once that scan has finished: the queued catch-up itself when the 60s poll
 * gets there first, an ordinary cron tick when the cron matches inside the open window. A
 * digest-mode action trigger holding installs deferred for that watcher can then flush them
 * into the window instead of waiting for its next digest cron.
 * @param payload
 */
export async function emitMaintenanceWindowOpened(
  payload: MaintenanceWindowOpenedEventPayload,
): Promise<void> {
  await emitOrderedHandlers(maintenanceWindowOpenedHandlers, payload);
}

/**
 * Register to MaintenanceWindowOpened event.
 * @param handler
 */
export function registerMaintenanceWindowOpened(
  handler: OrderedEventHandlerFn<MaintenanceWindowOpenedEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(maintenanceWindowOpenedHandlers, handler, options);
}

/**
 * Emit AgentConnected event.
 * @param payload
 */
export async function emitAgentConnected(payload: AgentConnectedEventPayload): Promise<void> {
  await emitOrderedHandlers(agentConnectedHandlers, payload);
}

/**
 * Register to AgentConnected event.
 * @param handler
 */
export function registerAgentConnected(
  handler: OrderedEventHandlerFn<AgentConnectedEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(agentConnectedHandlers, handler, options);
}

/**
 * Emit AgentDisconnected event.
 * @param payload
 */
export async function emitAgentDisconnected(payload: AgentDisconnectedEventPayload): Promise<void> {
  await emitOrderedHandlers(agentDisconnectedHandlers, payload);
}

/**
 * Register to AgentDisconnected event.
 * @param handler
 */
export function registerAgentDisconnected(
  handler: OrderedEventHandlerFn<AgentDisconnectedEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(agentDisconnectedHandlers, handler, options);
}

/**
 * Emit AgentStatsChanged event. Fired after every completed watcher snapshot
 * so the UI agent-summary count stays current even when the handshake raced
 * ahead of the agent's first watch cycle (closes #386).
 * @param payload
 */
export async function emitAgentStatsChanged(payload: AgentStatsChangedEventPayload): Promise<void> {
  await emitOrderedHandlers(agentStatsChangedHandlers, payload);
}

/**
 * Register to AgentStatsChanged event.
 * @param handler
 */
export function registerAgentStatsChanged(
  handler: OrderedEventHandlerFn<AgentStatsChangedEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(agentStatsChangedHandlers, handler, options);
}

/**
 * Legacy EventEmitter dispatch path.
 *
 * These lifecycle and watcher handlers are intentionally kept as-is for
 * backwards compatibility while subscribers are migrated to ordered handlers.
 */

/**
 * Emit container added.
 * @param containerAdded
 */
export function emitContainerAdded(
  containerAdded: ContainerLifecycleEventPayload,
  context?: ContainerLifecycleEventContext,
): void {
  eventEmitter.emit(DD_CONTAINER_ADDED, containerAdded, ...(context ? [context] : []));
}

/**
 * Register to container added event.
 * @param handler
 */
export function registerContainerAdded(
  handler: (
    payload: ContainerLifecycleEventPayload,
    context?: ContainerLifecycleEventContext,
  ) => void,
): () => void {
  return addLegacyListener(DD_CONTAINER_ADDED, handler as (payload: unknown) => void);
}

/**
 * Emit container added.
 * @param containerUpdated
 */
export function emitContainerUpdated(
  containerUpdated: ContainerLifecycleEventPayload,
  context?: ContainerLifecycleEventContext,
): void {
  eventEmitter.emit(DD_CONTAINER_UPDATED, containerUpdated, ...(context ? [context] : []));
}

/**
 * Register to container updated event.
 * @param handler
 */
export function registerContainerUpdated(
  handler: (
    payload: ContainerLifecycleEventPayload,
    context?: ContainerLifecycleEventContext,
  ) => void,
): () => void {
  return addLegacyListener(DD_CONTAINER_UPDATED, handler as (payload: unknown) => void);
}

/**
 * Emit container removed.
 * @param containerRemoved
 */
export function emitContainerRemoved(
  containerRemoved: ContainerLifecycleEventPayload,
  context?: ContainerLifecycleEventContext,
): void {
  eventEmitter.emit(DD_CONTAINER_REMOVED, containerRemoved, ...(context ? [context] : []));
}

/**
 * Register to container removed event.
 * @param handler
 */
export function registerContainerRemoved(
  handler: (
    payload: ContainerLifecycleEventPayload,
    context?: ContainerLifecycleEventContext,
  ) => void,
): () => void {
  return addLegacyListener(DD_CONTAINER_REMOVED, handler as (payload: unknown) => void);
}

export function emitWatcherStart(watcher: unknown): void {
  eventEmitter.emit(DD_WATCHER_START, watcher);
}

export function registerWatcherStart(handler: (watcher: unknown) => void): () => void {
  return addLegacyListener(DD_WATCHER_START, handler);
}

export function emitWatcherStop(watcher: unknown): void {
  eventEmitter.emit(DD_WATCHER_STOP, watcher);
}

export function registerWatcherStop(handler: (watcher: unknown) => void): () => void {
  return addLegacyListener(DD_WATCHER_STOP, handler);
}

export async function emitSelfUpdateStarting(
  payload: SelfUpdateStartingEventPayload,
): Promise<void> {
  await emitOrderedHandlers(selfUpdateStartingHandlers, payload);
}

export function registerSelfUpdateStarting(
  handler: OrderedEventHandlerFn<SelfUpdateStartingEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(selfUpdateStartingHandlers, handler, options);
}

/**
 * Emit BatchUpdateCompleted event. Fired when every operation in a batch reaches a terminal state.
 * @param payload
 */
export async function emitBatchUpdateCompleted(
  payload: BatchUpdateCompletedEventPayload,
): Promise<void> {
  await emitOrderedHandlers(batchUpdateCompletedHandlers, payload);
}

/**
 * Register to BatchUpdateCompleted event.
 * @param handler
 */
export function registerBatchUpdateCompleted(
  handler: OrderedEventHandlerFn<BatchUpdateCompletedEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(batchUpdateCompletedHandlers, handler, options);
}

/**
 * Emit ApprovalEvent. Fired when the reconciler adds a row to the approval queue or
 * resolves one out of it.
 * @param payload
 */
export async function emitApprovalEvent(payload: ApprovalEventPayload): Promise<void> {
  await emitOrderedHandlers(approvalEventHandlers, payload);
}

/**
 * Register to ApprovalEvent.
 * @param handler
 */
export function registerApprovalEvent(
  handler: OrderedEventHandlerFn<ApprovalEventPayload>,
  options: EventHandlerRegistrationOptions = {},
): () => void {
  return registerOrderedEventHandler(approvalEventHandlers, handler, options);
}

// Audit log integration
registerAuditLogSubscriptions({
  registerContainerReport,
  registerContainerUpdateApplied,
  registerContainerUpdateFailed,
  registerSecurityAlert,
  registerContainerHealthTransition,
  registerMaturityGateCleared,
  registerContainerStateAlert,
  registerContainerResourceThreshold,
  registerAgentDisconnected,
  registerGpuThreshold,
  registerContainerAdded,
  registerContainerUpdated,
  registerContainerRemoved,
});

// Testing helper.
export function pruneAuditDedupeCacheForTests(
  cache: Map<string, number>,
  now: number,
  dedupeWindowMs: number,
): void {
  pruneAuditDedupeCacheForTestsInternal(cache, now, dedupeWindowMs);
}

// Testing helper.
export function clearAllListenersForTests(): void {
  eventEmitter.removeAllListeners();
  listenerWarnThresholds.clear();
  containerReportHandlers.clear();
  containerReportsHandlers.clear();
  watcherSnapshotHandlers.clear();
  containerUpdateAppliedHandlers.clear();
  containerUpdateFailedHandlers.clear();
  updateOperationChangedHandlers.clear();
  securityAlertHandlers.clear();
  containerHealthTransitionHandlers.clear();
  containerHealthStatusChangeHandlers.clear();
  autohealRestartedHandlers.clear();
  autohealGaveUpHandlers.clear();
  containerRolledBackHandlers.clear();
  containerRollbackFailedHandlers.clear();
  containerStateAlertHandlers.clear();
  containerResourceThresholdHandlers.clear();
  authAbuseHandlers.clear();
  gpuThresholdHandlers.clear();
  agentVersionMismatchHandlers.clear();
  maturityGateClearedHandlers.clear();
  approvalPendingNotificationHandlers.clear();
  securityScanCycleCompleteHandlers.clear();
  maintenanceWindowOpenedHandlers.clear();
  agentConnectedHandlers.clear();
  agentDisconnectedHandlers.clear();
  agentStatsChangedHandlers.clear();
  selfUpdateStartingHandlers.clear();
  batchUpdateCompletedHandlers.clear();
  approvalEventHandlers.clear();
  clearAuditSubscriptionCachesForTests();
  handlerRegistrationSequence = 0;
}
