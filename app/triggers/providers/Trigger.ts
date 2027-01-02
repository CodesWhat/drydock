import cron, { type ScheduledTask } from 'node-cron';
import { getAgents } from '../../agent/manager.js';
import { getCrossHostOrderingEnabled, getServerName } from '../../configuration/index.js';
import {
  buildDependencyGraph,
  buildDependentsByDependency,
  collectTransitiveDependents,
} from '../../dependencies/dependency-graph.js';
import * as event from '../../event/index.js';
import {
  type ActionPolicyTrigger,
  findInertAutoLabelContainers,
  findOnincludeAutoMigrationGaps,
  selectActionTrigger,
} from '../../model/action-policy.js';
import {
  type Container,
  deriveContainerIdentityKey,
  fullName,
  isFileSourcedContainer,
  isLocalBuildContainer,
  isRollbackContainer as isRollbackContainerHelper,
} from '../../model/container.js';
import { getContainerGroup } from '../../model/container-group.js';
import { getGroupExcludeEntries, resolveUpdateModeCeiling } from '../../model/group-policy.js';
import { applySeparateUpdateTypes } from '../../model/separate-update-types.js';
import { withCurrentGroupPolicy } from '../../store/group-policy.js';

const RECREATED_ALIAS_RE = /^[a-f0-9]{12}_(.+)$/i;

import type { NotificationOutboxEntry } from '../../model/notification-outbox.js';
import {
  getContainerMaintenanceWindowWatcher,
  getContainerWatcherRegistryId,
  type MaintenanceWindowWatcher,
  resolveMaintenanceWindowScope,
} from '../../model/watcher-maintenance-window.js';
import { getTriggerCounter } from '../../prometheus/trigger.js';
import { getMaintenanceDeferredUpdateCounter } from '../../prometheus/watcher.js';
import Component, { type ComponentConfiguration } from '../../registry/Component.js';
import * as registry from '../../registry/index.js';
import { redactTriggerConfigurationInfrastructureDetails } from '../../registry/trigger-config-redaction.js';
import * as auditStore from '../../store/audit.js';
import * as storeContainer from '../../store/container.js';
import * as notificationStore from '../../store/notification.js';
import * as notificationHistoryStore from '../../store/notification-history.js';
import { enqueueOutboxEntry } from '../../store/notification-outbox.js';
import { getUpdateMode } from '../../store/settings.js';
import {
  getOperationsByContainerIdentity,
  listRecentSucceededOperations,
} from '../../store/update-operation.js';
import {
  dispatchAccepted,
  enqueueContainerUpdate,
  enqueueContainerUpdates,
  isUpdateModeAdmissionRejection,
  UpdateRequestError,
} from '../../updates/request-update.js';
import {
  clearNotificationSkip,
  clearNotificationSkipsForTrigger,
  markNotificationTriggerRegistered,
  type NotificationSkipReason,
  recordNotificationSkip,
} from '../notification-skips.js';
import {
  getContainerTriggerFiltersForCategory,
  getTriggerCategoryForType,
} from '../trigger-category.js';
import { BatchDispatcher } from './trigger-batch-dispatcher.js';
import { createNotificationContainerLookup } from './trigger-current-container.js';
import { OneShotKeyTracker, RecentSignatureSuppressor } from './trigger-deduplicator.js';
import { DigestBuffer } from './trigger-digest-buffer.js';
import { renderBatch, renderSimple, renderTemplate } from './trigger-expression-parser.js';
import {
  doesReferenceMatchId as doesReferenceMatchIdHelper,
  matchesTriggerReferenceList,
  parseIncludeOrIncludeTriggerString as parseIncludeOrIncludeTriggerStringHelper,
} from './trigger-reference-matching.js';
import {
  isThresholdReached as isThresholdReachedHelper,
  parseThresholdWithDigestBehavior as parseThresholdWithDigestBehaviorHelper,
  SUPPORTED_THRESHOLDS,
} from './trigger-threshold.js';

type TriggerAutoMode = 'all' | 'oninclude' | 'onauto' | 'none';
type DigestEventKind = 'update-available-digest' | 'security-alert-digest';
/**
 * Proof of ownership for a slot reserved by `reserveOnceNotificationSlot`.
 * `true` means the gate is a permissive no-op (once=false, or no stable
 * container id) — there is nothing in `inFlightOnceNotificationKeys` to own.
 * A `symbol` means a real reservation was taken and stored under that
 * identity; only the call holding the matching symbol may release it. See
 * `reserveOnceNotificationSlot` / `releaseOnceNotificationSlot` (DR-62).
 */
type OnceReservationToken = symbol | true;

/**
 * Context forwarded by the framework to a provider's `triggerBatch` when the
 * caller has already resolved the title/body for a batch dispatch — most
 * notably the security-alert digest, whose template space is disjoint from the
 * update-available templates and whose rows are not real Containers. Providers
 * MUST forward this to `renderBatchTitle` / `renderBatchBody` /
 * `composeBatchMessage` so the prerendered strings are used verbatim instead
 * of being re-rendered with the wrong template against stub objects (#328).
 */
export interface BatchRuntimeContext {
  eventKind?: DigestEventKind;
  title?: string;
  body?: string;
}

function isBatchRuntimeContext(value: unknown): value is BatchRuntimeContext {
  return typeof value === 'object' && value !== null;
}

function getRuntimeContextString(
  runtimeContext: unknown,
  field: 'title' | 'body',
): string | undefined {
  if (!isBatchRuntimeContext(runtimeContext)) {
    return undefined;
  }
  const value = runtimeContext[field];
  return typeof value === 'string' ? value : undefined;
}
const NOTIFICATION_RULE_NAMES = [
  'update-available',
  'update-applied',
  'update-failed',
  'security-alert',
  'agent-disconnect',
  'agent-reconnect',
  'container-unhealthy',
  'container-stopped',
  'container-exited',
  'container-oom-killed',
  'container-restart-loop',
  'auth-abuse',
  'container-resource-threshold',
  'gpu-threshold',
  'agent-version-mismatch',
  'maturity-cleared',
  'update-pending-approval',
  'autoheal-gave-up',
  'container-rolled-back',
] as const;
type NotificationRuleId = (typeof NOTIFICATION_RULE_NAMES)[number];
const NOTIFICATION_RULE_IDS = new Set<NotificationRuleId>(NOTIFICATION_RULE_NAMES);

/**
 * The rules dispatched through `dispatchContainerForEvent` where an unattended install is
 * still ahead, so a maintenance window has something left to hold back.
 *
 * `maturity-cleared` is the only one. Every other rule reachable there reports on something
 * that already happened: `update-applied` and `update-failed` after the update ran,
 * `security-alert` on a scan result, `container-unhealthy` on a health transition,
 * `agent-disconnect` and `agent-reconnect` on connectivity. Deferring one of those does not
 * postpone work, it destroys the report, and nothing re-delivers it: a post-update command
 * hook attached to a manual `Update anyway` at 15:00 would simply never run. Note the
 * synthetic agent containers dodge the window today only because `buildAgentContainer` sets
 * `watcher: 'agent'`, which resolves to no registered watcher; this set is what actually
 * keeps them out, so adding a rule here is a decision, not a formality.
 *
 * `update-available` never reaches `dispatchContainerForEvent` at all: the auto-update
 * paths (`runUpdateAvailableSimpleTrigger`, `runAcceptedUpdateBatch`, the digest flush)
 * carry their own window gate.
 */
const PRE_INSTALL_NOTIFICATION_RULE_IDS = new Set<NotificationRuleId>(['maturity-cleared']);

type ContainerUpdateFailedPayload = event.ContainerUpdateFailedEventPayload;

interface SecurityAlertSummary {
  unknown: number;
  low: number;
  medium: number;
  high: number;
  critical: number;
}

interface SecurityAlertPayload {
  containerName: string;
  details: string;
  status?: string;
  summary?: SecurityAlertSummary;
  blockingCount?: number;
  container?: Container;
  cycleId?: string;
}

interface AgentDisconnectedPayload {
  agentName: string;
  reason?: string;
}

interface AgentConnectedPayload {
  agentName: string;
  reconnected: boolean;
}

type ContainerUpdateAppliedEventPayload = event.ContainerUpdateAppliedEvent;

interface UpdateAppliedNotificationEvent {
  kind: 'update-applied';
  selfUpdate?: true;
}

/** How a health-gate failure's rollback stands, set only for that failure. */
type UpdateFailedRollbackOutcome = 'rolled-back' | 'pending' | 'failed';

const UPDATE_FAILED_ROLLBACK_NOTES: Record<UpdateFailedRollbackOutcome, string> = {
  'rolled-back': 'rolled back to the previous version',
  pending: 'restoring the previous version is pending',
  failed: 'restoring the previous version failed',
};

interface UpdateFailedNotificationEvent {
  kind: 'update-failed';
  error?: string;
  selfUpdate?: true;
  rollbackOutcome?: UpdateFailedRollbackOutcome;
  rollbackNote?: string;
}

interface SecurityAlertNotificationEvent {
  kind: 'security-alert';
  details?: string;
  status?: string;
  summary?: SecurityAlertPayload['summary'];
  blockingCount?: number;
}

interface AgentDisconnectedNotificationEvent {
  kind: 'agent-disconnect';
  agentName: string;
  reason?: string;
}

interface AgentReconnectedNotificationEvent {
  kind: 'agent-reconnect';
  agentName: string;
}

interface ContainerUnhealthyNotificationEvent {
  kind: 'container-unhealthy';
  previousHealth?: string;
}

interface AuthAbuseNotificationEvent {
  kind: 'auth-abuse';
  scope: 'account' | 'ip';
  source?: string;
  username?: string;
  failedAttempts: number;
  windowSeconds: number;
  lockoutSeconds: number;
}

interface ResourceNotificationEvent
  extends Pick<
    event.ContainerResourceThresholdEventPayload,
    'state' | 'metric' | 'value' | 'limit' | 'forSeconds'
  > {
  kind: 'container-resource-threshold';
  title: string;
  summary: string;
}

function resourceNotification({
  state,
  metric,
  value,
  limit,
  forSeconds,
}: Omit<ResourceNotificationEvent, 'kind' | 'title' | 'summary'>): ResourceNotificationEvent {
  const label = metric === 'cpu' ? 'CPU' : 'Memory';
  const recovered = state === 'recovered';
  const duration = forSeconds > 0 ? ` for ${forSeconds} seconds` : '';
  return {
    kind: 'container-resource-threshold',
    state,
    metric,
    value,
    limit,
    forSeconds,
    title: recovered ? `${label} usage back to normal` : `High ${label} usage`,
    summary: recovered
      ? `${label} usage is back below ${limit}% at ${value}%.`
      : `${label} usage is ${value}%, at or above ${limit}%${duration}.`,
  };
}

interface GpuThresholdNotificationEvent {
  kind: 'gpu-threshold';
  state: 'firing' | 'recovered';
  metric: string;
  gpuName: string;
  model?: string;
  host: string;
  title: string;
  summary: string;
  /** Containers given the GPU, comma separated; absent when none is matched. */
  containerList?: string;
}

interface AgentVersionMismatchNotificationEvent {
  kind: 'agent-version-mismatch';
  agentName: string;
  agentVersion: string;
  controllerVersion: string;
  difference: 'major' | 'minor' | 'patch';
}

interface ContainerStateNotificationEvent {
  kind: event.ContainerStateAlertKind;
  exitCode?: number;
  reason?: string;
  restartCount?: number;
  windowSeconds?: number;
}

interface MaturityGateClearedNotificationEvent {
  kind: 'maturity-cleared';
  pendingSince?: string;
  minAgeDays?: number;
  clockSource?: string;
}

interface UpdatePendingApprovalNotificationEvent {
  kind: 'update-pending-approval';
  approvalId?: string;
  approvalUrl?: string;
  fromRef?: string;
  toRef?: string;
}

interface AutohealGaveUpNotificationEvent {
  kind: 'autoheal-gave-up';
  attempts: number;
  lastStatus?: string;
}

/** One rule, two outcomes: `failed` tells a completed rollback from one that did not finish. */
interface ContainerRolledBackNotificationEvent {
  kind: 'container-rolled-back';
  failed: boolean;
  trigger: event.ContainerRollbackTrigger;
  reason?: string;
  fromVersion?: string;
  toVersion?: string;
}

type TriggerNotificationEvent =
  | UpdateAppliedNotificationEvent
  | UpdateFailedNotificationEvent
  | SecurityAlertNotificationEvent
  | AgentDisconnectedNotificationEvent
  | AgentReconnectedNotificationEvent
  | ContainerUnhealthyNotificationEvent
  | ContainerStateNotificationEvent
  | AuthAbuseNotificationEvent
  | ResourceNotificationEvent
  | GpuThresholdNotificationEvent
  | AgentVersionMismatchNotificationEvent
  | MaturityGateClearedNotificationEvent
  | UpdatePendingApprovalNotificationEvent
  | AutohealGaveUpNotificationEvent
  | ContainerRolledBackNotificationEvent;

type TriggerContainer = Container & {
  notificationEvent?: TriggerNotificationEvent;
};

export type TriggerNotificationContainer = Container & {
  notificationEvent: TriggerNotificationEvent;
};

type TriggerTemplateContainer = Container & {
  notificationWatcherSuffix: string;
  notificationAgentPrefix: string;
  notificationServerName: string;
};

interface EventDispatchOptions extends notificationStore.NotificationRuleDispatchOptions {
  skipThreshold?: boolean;
  /**
   * Alert-style rules reach notification triggers only. An empty rule trigger
   * list means "all notification triggers", so action triggers (Command) must
   * not fire for it.
   */
  notificationTriggersOnly?: boolean;
}

const AUTO_TRIGGER_ERROR_SUPPRESSION_WINDOW_MS = 15_000;
const AUTO_TRIGGER_ERROR_SUPPRESSION_RETENTION_MS = AUTO_TRIGGER_ERROR_SUPPRESSION_WINDOW_MS * 4;
const AUTO_EVENT_BATCH_FLUSH_DELAY_MS = 250;
/**
 * How far back to look for recently-succeeded operations when seeding the
 * `recentlyAppliedContainerKeys` suppression set on controller startup.
 *
 * Must comfortably exceed the worst-case watcher confirmation latency after an
 * update (i.e. how long it can take for the watcher to re-scan and report
 * `updateAvailable=false` after a container is recreated). A 60-minute window
 * is generous relative to the typical Docker watcher poll interval (minutes)
 * while still being tight enough to avoid re-suppressing containers from truly
 * completed update cycles hours in the past (#408 restart amnesia).
 */
const RECENT_APPLICATION_SEED_WINDOW_MS = 60 * 60 * 1000;
export const BUFFER_ENTRY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Trigger types that **execute** a container update (pull-and-recreate or
 * compose-pull-and-up). Used by `isUpdateActionTrigger()` to route containers
 * through the admission queue instead of the notification dispatch path.
 *
 * Intentionally does NOT include `'command'`. A command trigger invokes an
 * arbitrary shell command configured by the user — it is classified as an
 * "action" for configuration-taxonomy purposes (so its `auto` default is
 * `'oninclude'`), but it does not execute the Docker update lifecycle itself
 * and therefore must NOT be routed through the admission/accept queue.
 *
 * If you add a new update-executing type here, also add it to
 * `ACTION_TRIGGER_TYPES` in `triggers/trigger-category.ts` so the category
 * taxonomy stays in sync. That module owns the action/notification split; this
 * set is the narrower "actually runs the Docker update lifecycle" subset.
 */
const UPDATE_ACTION_TRIGGER_TYPES = new Set(['docker', 'dockercompose', 'portainer']);

function getContainerNotificationKey(
  container: Pick<Container, 'id' | 'name' | 'watcher'> | undefined,
): string | undefined {
  if (!container || typeof container !== 'object') {
    return undefined;
  }

  if (typeof container.id === 'string' && container.id !== '') {
    return container.id;
  }

  if (
    typeof container.watcher === 'string' &&
    container.watcher !== '' &&
    typeof container.name === 'string' &&
    container.name !== ''
  ) {
    return fullName(container as Container);
  }

  return undefined;
}

/**
 * The watcher_name key a recently-applied entry is filed under. `fullName` is
 * not unique across hosts: the controller and every agent share the default
 * `local` watcher name, so an agent-held container is qualified with its agent
 * (`agent::watcher_name`). Otherwise one agent reporting a container with the
 * same watcher and name as another host's workload could suppress that
 * workload's notifications.
 */
function getContainerNameKey(
  container: Pick<Container, 'name' | 'watcher' | 'agent'> | undefined,
): string | undefined {
  if (!container || typeof container.watcher !== 'string' || container.watcher === '') {
    return undefined;
  }
  const name = fullName(container as Container);
  return typeof container.agent === 'string' && container.agent !== ''
    ? `${container.agent}::${name}`
    : name;
}

function isSameAgent(left: Pick<Container, 'agent'>, right: Pick<Container, 'agent'>): boolean {
  return (left.agent || undefined) === (right.agent || undefined);
}

/**
 * The key the maintenance-window deferral set is built on.
 *
 * Not `container.id`: a degenerate record with no id would put `undefined` in the set and
 * every other id-less container in the same batch would then read as deferred, so one that
 * really was sent would keep its retry-buffer entry and send again. This is the same stable
 * business id the retry and digest buffers key on, which stays distinct without an id.
 */
function getMaintenanceWindowDeferralKey(container: Container): string {
  return getContainerNotificationKey(container) || fullName(container);
}

function getContainerUpdateAppliedEventContainerName(
  payload: ContainerUpdateAppliedEventPayload,
): string | undefined {
  if (typeof payload === 'string') {
    return payload || undefined;
  }

  if (
    !payload ||
    // Stryker disable next-line ConditionalExpression: a number, boolean, bigint or symbol payload falls through to the containerName read below, which is undefined on a primitive, so the result is the same
    typeof payload !== 'object'
  ) {
    return undefined;
  }

  return typeof payload.containerName === 'string' &&
    // Stryker disable next-line ConditionalExpression,StringLiteral: an empty containerName returns '' instead of undefined, and every caller tests the result for falsiness
    payload.containerName !== ''
    ? payload.containerName
    : undefined;
}

/** A dry run replaces no container, so nothing about the pending update has changed. */
function isDryRunUpdateApplied(payload: ContainerUpdateAppliedEventPayload): boolean {
  return (payload as event.ContainerUpdateAppliedEventPayload | null)?.phase === 'dryrun';
}

function getContainerUpdateAppliedEventNotificationKey(
  payload: ContainerUpdateAppliedEventPayload,
): string | undefined {
  if (typeof payload === 'string') {
    return payload || undefined;
  }

  if (!payload || typeof payload !== 'object') {
    return undefined;
  }

  const payloadContainer =
    // Stryker disable next-line StringLiteral: the only caller already tried getContainerNotificationKey(payload.container) and got a falsy key, so this lookup repeats that result
    'container' in payload ? (payload.container as Container | undefined) : undefined;

  return (
    getContainerNotificationKey(payloadContainer) ??
    getContainerUpdateAppliedEventContainerName(payload)
  );
}
const TRIGGER_RELEASE_NOTES_BODY_MAX_LENGTH = 500;
export function buildLiteralTemplateExpression(expression: string): string {
  return `\${${expression}}`;
}

const DEFAULT_SIMPLE_TITLE_DIGEST_EXPRESSION =
  'container.notificationAgentPrefix + "New image available for container " + container.name + container.notificationWatcherSuffix + " (tag " + currentTag + ")"';
const DEFAULT_SIMPLE_TITLE_UPDATE_EXPRESSION =
  'container.notificationAgentPrefix + "New " + updateKindLabel + " found for container " + container.name + container.notificationWatcherSuffix';
const DEFAULT_SIMPLE_BODY_DIGEST_EXPRESSION =
  'container.notificationAgentPrefix + "Container " + container.name + container.notificationWatcherSuffix + " running tag " + currentTag + " has a newer image available" + digestVersionNote';
const DEFAULT_SIMPLE_BODY_UPDATE_EXPRESSION =
  'container.notificationAgentPrefix + "Container " + container.name + container.notificationWatcherSuffix + " running with " + container.updateKind.kind + " " + container.updateKind.localValue + " can be updated to " + container.updateKind.kind + " " + container.updateKind.remoteValue + updateKindNote';
const DEFAULT_SIMPLE_BODY_RESULT_LINK_EXPRESSION =
  'container.result && container.result.link ? "\\n" + container.result.link : ""';
const SECURITY_FAST_LANE_SIMPLE_BODY_EXPRESSION =
  'container.securityFastLane ? " (security fast lane: fixes " + container.securityFastLane.fixedCount + " critical or high vulnerabilities)" : ""';
const DEFAULT_SIMPLE_TITLE_TEMPLATE = buildLiteralTemplateExpression(
  `isDigestUpdate ? ${DEFAULT_SIMPLE_TITLE_DIGEST_EXPRESSION} : ${DEFAULT_SIMPLE_TITLE_UPDATE_EXPRESSION}`,
);
const DEFAULT_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression(
  `isDigestUpdate ? ${DEFAULT_SIMPLE_BODY_DIGEST_EXPRESSION} : ${DEFAULT_SIMPLE_BODY_UPDATE_EXPRESSION}`,
)}${buildLiteralTemplateExpression(SECURITY_FAST_LANE_SIMPLE_BODY_EXPRESSION)}${buildLiteralTemplateExpression(DEFAULT_SIMPLE_BODY_RESULT_LINK_EXPRESSION)}`;

const AGENT_DISCONNECT_SIMPLE_TITLE_TEMPLATE = `Agent ${buildLiteralTemplateExpression('event.agentName')} disconnected`;
const AGENT_DISCONNECT_SIMPLE_BODY_TEMPLATE = `Agent ${buildLiteralTemplateExpression('event.agentName')} disconnected${buildLiteralTemplateExpression('event.reason ? ": " + event.reason : ""')}`;
const AGENT_RECONNECT_SIMPLE_TITLE_TEMPLATE = `Agent ${buildLiteralTemplateExpression('event.agentName')} reconnected`;
const AGENT_RECONNECT_SIMPLE_BODY_TEMPLATE = `Agent ${buildLiteralTemplateExpression('event.agentName')} reconnected`;
const UPDATE_APPLIED_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} updated successfully`;
const UPDATE_APPLIED_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} updated successfully`;
const UPDATE_FAILED_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} update failed`;
const UPDATE_FAILED_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} update failed${buildLiteralTemplateExpression('event.error ? ": " + event.error : ""')}${buildLiteralTemplateExpression('event.rollbackNote ? " (" + event.rollbackNote + ")" : ""')}`;
const SECURITY_ALERT_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Security alert for container ${buildLiteralTemplateExpression('container.name')}`;
const SECURITY_ALERT_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Security alert for container ${buildLiteralTemplateExpression('container.name')}${buildLiteralTemplateExpression('event.blockingCount ? " (" + event.blockingCount + " blocking vulnerabilities)" : ""')}${buildLiteralTemplateExpression('event.details ? "\\n" + event.details : ""')}`;
const CONTAINER_UNHEALTHY_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} is unhealthy`;
const CONTAINER_UNHEALTHY_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} has entered the unhealthy state${buildLiteralTemplateExpression('event.previousHealth ? " (was " + event.previousHealth + ")" : ""')}`;
const CONTAINER_STOPPED_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} stopped`;
const CONTAINER_STOPPED_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} stopped${buildLiteralTemplateExpression('event.reason ? " (" + event.reason + ")" : ""')}`;
const CONTAINER_EXITED_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} exited unexpectedly`;
const CONTAINER_EXITED_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} exited with a non-zero exit code${buildLiteralTemplateExpression('event.exitCode ? " (" + event.exitCode + ")" : ""')}`;
const CONTAINER_OOM_KILLED_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} was OOM killed`;
const CONTAINER_OOM_KILLED_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} was killed for running out of memory${buildLiteralTemplateExpression('event.exitCode ? " (exit code " + event.exitCode + ")" : ""')}`;
const CONTAINER_RESTART_LOOP_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} is in a restart loop`;
const CONTAINER_RESTART_LOOP_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')} crashed ${buildLiteralTemplateExpression('event.restartCount')} times in ${buildLiteralTemplateExpression('event.windowSeconds')} seconds${buildLiteralTemplateExpression('event.exitCode ? " (last exit code " + event.exitCode + ")" : ""')}`;
const CONTAINER_ROLLED_BACK_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}${buildLiteralTemplateExpression('event.failed ? "Rollback failed for " + container.name : "Rolled back " + container.name + " to " + event.fromVersion')}`;
const CONTAINER_ROLLED_BACK_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}${buildLiteralTemplateExpression('container.name')} failed its health check after updating to ${buildLiteralTemplateExpression('event.toVersion')} and ${buildLiteralTemplateExpression('event.failed ? "the rollback did not complete: " + event.reason : "was rolled back to " + event.fromVersion')}`;
const AUTH_ABUSE_SIMPLE_TITLE_TEMPLATE = `Repeated failed logins${buildLiteralTemplateExpression('event.source ? " from " + event.source : ""')}`;
const AUTH_ABUSE_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('event.source ? "Source " + event.source : "Account " + event.username')} was locked out after ${buildLiteralTemplateExpression('event.failedAttempts')} failed login attempts in ${buildLiteralTemplateExpression('event.windowSeconds')} seconds. The lockout lasts ${buildLiteralTemplateExpression('event.lockoutSeconds')} seconds.`;
const RESOURCE_SIMPLE_TITLE_TEMPLATE = buildLiteralTemplateExpression(
  'container.notificationAgentPrefix + container.name + container.notificationWatcherSuffix + " - " + event.title',
);
const GPU_THRESHOLD_SIMPLE_TITLE_TEMPLATE = buildLiteralTemplateExpression('event.title');
const RESOURCE_SIMPLE_BODY_TEMPLATE = buildLiteralTemplateExpression(
  'container.notificationAgentPrefix + container.name + container.notificationWatcherSuffix + " - " + event.summary',
);
const GPU_THRESHOLD_SIMPLE_BODY_TEMPLATE = buildLiteralTemplateExpression('event.summary');
const AGENT_VERSION_MISMATCH_SIMPLE_TITLE_TEMPLATE = `Agent ${buildLiteralTemplateExpression('event.agentName')} version mismatch`;
const AGENT_VERSION_MISMATCH_SIMPLE_BODY_TEMPLATE = `Agent ${buildLiteralTemplateExpression('event.agentName')} runs ${buildLiteralTemplateExpression('event.agentVersion')} but the controller runs ${buildLiteralTemplateExpression('event.controllerVersion')} (${buildLiteralTemplateExpression('event.difference')} difference)`;
const MATURITY_GATE_CLEARED_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Update ready for container ${buildLiteralTemplateExpression('container.name')}${buildLiteralTemplateExpression('container.notificationWatcherSuffix')}`;
const MATURITY_GATE_CLEARED_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')}${buildLiteralTemplateExpression('container.notificationWatcherSuffix')} can now be updated to ${buildLiteralTemplateExpression('container.result.tag ? container.result.tag : container.result.digest')}: the maturity period has passed${buildLiteralTemplateExpression('event.minAgeDays ? " (" + event.minAgeDays + " day minimum)" : ""')}${buildLiteralTemplateExpression(SECURITY_FAST_LANE_SIMPLE_BODY_EXPRESSION)}`;
const UPDATE_PENDING_APPROVAL_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Update awaiting approval for container ${buildLiteralTemplateExpression('container.name')}${buildLiteralTemplateExpression('container.notificationWatcherSuffix')}`;
const UPDATE_PENDING_APPROVAL_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Container ${buildLiteralTemplateExpression('container.name')}${buildLiteralTemplateExpression('container.notificationWatcherSuffix')} has an update awaiting approval${buildLiteralTemplateExpression('event.fromRef && event.toRef ? ": " + event.fromRef + " to " + event.toRef : ""')}${buildLiteralTemplateExpression('event.approvalUrl ? "\\n" + event.approvalUrl : ""')}`;
const AUTOHEAL_GAVE_UP_SIMPLE_TITLE_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}Auto-heal gave up on ${buildLiteralTemplateExpression('container.name')}`;
const AUTOHEAL_GAVE_UP_SIMPLE_BODY_TEMPLATE = `${buildLiteralTemplateExpression('container.notificationAgentPrefix')}${buildLiteralTemplateExpression('container.name')} is still unhealthy after ${buildLiteralTemplateExpression('event.attempts')} restarts`;
const UNBATCHED_NOTIFICATION_KINDS = new Set<TriggerNotificationEvent['kind']>([
  'agent-disconnect',
  'agent-reconnect',
  'auth-abuse',
  'gpu-threshold',
  'agent-version-mismatch',
]);

const NOTIFICATION_SIMPLE_TITLE_TEMPLATES: Partial<
  Record<TriggerNotificationEvent['kind'], string>
> = {
  'update-applied': UPDATE_APPLIED_SIMPLE_TITLE_TEMPLATE,
  'update-failed': UPDATE_FAILED_SIMPLE_TITLE_TEMPLATE,
  'security-alert': SECURITY_ALERT_SIMPLE_TITLE_TEMPLATE,
  'agent-disconnect': AGENT_DISCONNECT_SIMPLE_TITLE_TEMPLATE,
  'agent-reconnect': AGENT_RECONNECT_SIMPLE_TITLE_TEMPLATE,
  'container-unhealthy': CONTAINER_UNHEALTHY_SIMPLE_TITLE_TEMPLATE,
  'container-stopped': CONTAINER_STOPPED_SIMPLE_TITLE_TEMPLATE,
  'container-exited': CONTAINER_EXITED_SIMPLE_TITLE_TEMPLATE,
  'container-oom-killed': CONTAINER_OOM_KILLED_SIMPLE_TITLE_TEMPLATE,
  'container-restart-loop': CONTAINER_RESTART_LOOP_SIMPLE_TITLE_TEMPLATE,
  'auth-abuse': AUTH_ABUSE_SIMPLE_TITLE_TEMPLATE,
  'container-resource-threshold': RESOURCE_SIMPLE_TITLE_TEMPLATE,
  'gpu-threshold': GPU_THRESHOLD_SIMPLE_TITLE_TEMPLATE,
  'agent-version-mismatch': AGENT_VERSION_MISMATCH_SIMPLE_TITLE_TEMPLATE,
  'maturity-cleared': MATURITY_GATE_CLEARED_SIMPLE_TITLE_TEMPLATE,
  'update-pending-approval': UPDATE_PENDING_APPROVAL_SIMPLE_TITLE_TEMPLATE,
  'autoheal-gave-up': AUTOHEAL_GAVE_UP_SIMPLE_TITLE_TEMPLATE,
  'container-rolled-back': CONTAINER_ROLLED_BACK_SIMPLE_TITLE_TEMPLATE,
};
const NOTIFICATION_SIMPLE_BODY_TEMPLATES: Partial<
  Record<TriggerNotificationEvent['kind'], string>
> = {
  'update-applied': UPDATE_APPLIED_SIMPLE_BODY_TEMPLATE,
  'update-failed': UPDATE_FAILED_SIMPLE_BODY_TEMPLATE,
  'security-alert': SECURITY_ALERT_SIMPLE_BODY_TEMPLATE,
  'agent-disconnect': AGENT_DISCONNECT_SIMPLE_BODY_TEMPLATE,
  'agent-reconnect': AGENT_RECONNECT_SIMPLE_BODY_TEMPLATE,
  'container-unhealthy': CONTAINER_UNHEALTHY_SIMPLE_BODY_TEMPLATE,
  'container-stopped': CONTAINER_STOPPED_SIMPLE_BODY_TEMPLATE,
  'container-exited': CONTAINER_EXITED_SIMPLE_BODY_TEMPLATE,
  'container-oom-killed': CONTAINER_OOM_KILLED_SIMPLE_BODY_TEMPLATE,
  'container-restart-loop': CONTAINER_RESTART_LOOP_SIMPLE_BODY_TEMPLATE,
  'auth-abuse': AUTH_ABUSE_SIMPLE_BODY_TEMPLATE,
  'container-resource-threshold': RESOURCE_SIMPLE_BODY_TEMPLATE,
  'gpu-threshold': GPU_THRESHOLD_SIMPLE_BODY_TEMPLATE,
  'agent-version-mismatch': AGENT_VERSION_MISMATCH_SIMPLE_BODY_TEMPLATE,
  'maturity-cleared': MATURITY_GATE_CLEARED_SIMPLE_BODY_TEMPLATE,
  'update-pending-approval': UPDATE_PENDING_APPROVAL_SIMPLE_BODY_TEMPLATE,
  'autoheal-gave-up': AUTOHEAL_GAVE_UP_SIMPLE_BODY_TEMPLATE,
  'container-rolled-back': CONTAINER_ROLLED_BACK_SIMPLE_BODY_TEMPLATE,
};
const NOTIFICATION_BATCH_TITLE_TEMPLATES: Partial<
  Record<TriggerNotificationEvent['kind'], string>
> = {
  'update-applied': `${buildLiteralTemplateExpression('containers.length')} updates applied`,
  'update-failed': `${buildLiteralTemplateExpression('containers.length')} updates failed`,
  'security-alert': `${buildLiteralTemplateExpression('containers.length')} security alerts`,
  'container-unhealthy': `${buildLiteralTemplateExpression('containers.length')} containers became unhealthy`,
  'autoheal-gave-up': `Auto-heal gave up on ${buildLiteralTemplateExpression('containers.length')} containers`,
  'container-stopped': `${buildLiteralTemplateExpression('containers.length')} containers stopped`,
  'container-exited': `${buildLiteralTemplateExpression('containers.length')} containers exited unexpectedly`,
  'container-oom-killed': `${buildLiteralTemplateExpression('containers.length')} containers were OOM killed`,
  'container-restart-loop': `${buildLiteralTemplateExpression('containers.length')} containers are in a restart loop`,
  'maturity-cleared': `${buildLiteralTemplateExpression('containers.length')} updates ready to apply`,
  'update-pending-approval': `${buildLiteralTemplateExpression('containers.length')} updates awaiting approval`,
  'container-rolled-back': `${buildLiteralTemplateExpression('containers.length')} containers hit a health-check rollback`,
};

/** Per-container row used in the security digest body template. */
interface SecurityDigestContainerRow {
  name: string;
  critical: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
}

/**
 * Context passed to formatDigestTitle / formatDigestBody.
 * Discriminated on `kind` so each branch has access to exactly the fields it needs.
 */
type UpdateDigestContext = {
  kind: 'update';
  containers: Container[];
};

type SecurityDigestContext = {
  kind: 'security';
  containers: SecurityDigestContainerRow[];
  scannedCount: number;
  failedCount: number;
  /** Alerts whose scan failed part way, so their containers are not in `scannedCount`. */
  partialAlertCount: number;
  alertCount: number;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  unknownCount: number;
  startedAt: string;
  completedAt: string;
  cycleId: string;
};

type DigestContext = UpdateDigestContext | SecurityDigestContext;

const DEFAULT_SECURITY_DIGEST_TITLE_TEMPLATE = `Security scan complete: \${scan.alertCount} \${scan.containerNoun} with findings`;

// Only in the default body when a scan failed, so a clean cycle reads as before.
const SECURITY_DIGEST_FAILED_SCANS_LINE = `
Failed scans: \${scan.failedCount}. Those containers were not fully checked.`;
const SECURITY_DIGEST_PARTIAL_ALERTS_LINE = `
Findings from failed scans: \${scan.partialAlertCount}. Those containers are listed below but not counted above.`;

function getDefaultSecurityDigestBodyTemplate(ctx: SecurityDigestContext) {
  const headline =
    ctx.partialAlertCount > 0 && ctx.scannedCount === 0
      ? 'Security scan complete: no scan finished.'
      : `Security scan complete: ${ctx.alertCount - ctx.partialAlertCount} of \${scan.scannedCount} containers have findings.`;
  return `${headline}${ctx.failedCount > 0 ? SECURITY_DIGEST_FAILED_SCANS_LINE : ''}${ctx.partialAlertCount > 0 ? SECURITY_DIGEST_PARTIAL_ALERTS_LINE : ''}

CRITICAL (\${scan.criticalCount}):
\${scan.criticalList}

HIGH (\${scan.highCount}):
\${scan.highList}

Scan ran from \${scan.startedAt} to \${scan.completedAt}.`;
}

const DEFAULT_NO_UPDATES_TITLE_TEMPLATE = 'Drydock: no updates (${watcher})';

const DEFAULT_NO_UPDATES_BODY_TEMPLATE =
  'Checked ${count} containers on ${watcher}, no updates found.';

function truncateReleaseNotesBody(body: string, maxLength: number) {
  if (body.length <= maxLength) {
    return body;
  }
  return `${body.slice(0, maxLength)}...`;
}

function buildAgentContainer(
  agentName: string,
  state: 'connected' | 'disconnected',
  eventKind: 'agent-disconnect' | 'agent-reconnect',
  reason?: string,
): TriggerNotificationContainer {
  return {
    id: `agent-${agentName}`,
    name: agentName,
    displayName: agentName,
    displayIcon: state === 'disconnected' ? 'mdi:server-network-off' : 'mdi:server-network',
    status: state,
    watcher: 'agent',
    image: {
      id: `agent-image-${agentName}`,
      registry: {
        name: 'agent',
        url: 'agent://local',
      },
      name: agentName,
      tag: {
        value: state,
        semver: false,
      },
      digest: {
        watch: false,
      },
      architecture: 'unknown',
      os: 'unknown',
    },
    updateAvailable: false,
    updateKind: {
      kind: 'unknown',
      semverDiff: 'unknown',
    },
    error: reason
      ? {
          message: reason,
        }
      : undefined,
    notificationEvent: {
      kind: eventKind,
      agentName,
      reason,
    },
  };
}

function buildAgentDisconnectedContainer(
  agentName: string,
  reason?: string,
): TriggerNotificationContainer {
  return buildAgentContainer(agentName, 'disconnected', 'agent-disconnect', reason);
}

function buildAgentReconnectedContainer(agentName: string): TriggerNotificationContainer {
  return buildAgentContainer(agentName, 'connected', 'agent-reconnect');
}

function buildAgentVersionMismatchContainer(
  payload: event.AgentVersionMismatchEventPayload,
): TriggerNotificationContainer {
  return {
    ...buildAgentContainer(payload.agentName, 'connected', 'agent-reconnect'),
    displayIcon: 'mdi:server-network-off',
    notificationEvent: {
      kind: 'agent-version-mismatch',
      agentName: payload.agentName,
      agentVersion: payload.agentVersion,
      controllerVersion: payload.controllerVersion,
      difference: payload.difference,
    },
  };
}

function buildAuthAbuseContainer(
  payload: event.AuthAbuseEventPayload,
): TriggerNotificationContainer {
  const subject =
    payload.scope === 'ip' ? (payload.source ?? 'unknown') : (payload.username ?? 'unknown');
  return {
    ...buildAgentContainer(`auth-${payload.scope}-${subject}`, 'disconnected', 'agent-disconnect'),
    name: 'authentication',
    displayName: 'Authentication',
    displayIcon: 'mdi:shield-alert',
    watcher: 'auth',
    notificationEvent: {
      kind: 'auth-abuse',
      scope: payload.scope,
      source: payload.source,
      username: payload.username,
      failedAttempts: payload.failedAttempts,
      windowSeconds: payload.windowSeconds,
      lockoutSeconds: payload.lockoutSeconds,
    },
  };
}

const GPU_ALERT_LISTED_CONTAINERS = 20;

function listGpuContainers(names: string[]): string | undefined {
  const listed = names.slice(0, GPU_ALERT_LISTED_CONTAINERS).join(', ');
  const rest = names.length - GPU_ALERT_LISTED_CONTAINERS;
  return rest > 0 ? `${listed} and ${rest} more` : listed || undefined;
}

function describeGpuSourceAlert(
  { value, reason, state }: event.GpuThresholdEventPayload,
  where: string,
) {
  const firing = state === 'firing';
  const details = reason ? ` ${reason}` : '';
  return {
    title: `${where}: ${firing ? 'not answering' : 'answering again'}`,
    summary: firing
      ? `${where} has not answered for ${value} minutes.${details}`
      : `${where} is answering again.`,
  };
}

function describeGpuAlert(payload: event.GpuThresholdEventPayload, containerList?: string) {
  const firing = payload.state === 'firing';
  const where = `${payload.gpuName} on ${payload.host}`;
  const subject = payload.model
    ? `${payload.gpuName} (${payload.model}) on ${payload.host}`
    : where;
  if (payload.metric === 'source') {
    return describeGpuSourceAlert(payload, where);
  }
  const given = containerList
    ? `Containers given this GPU: ${containerList}.`
    : 'No container is matched to this GPU.';
  if (payload.metric === 'missing') {
    return {
      title: `${where}: ${firing ? 'missing' : 'back'}`,
      summary: firing
        ? `${subject} has been missing from the exporter for ${payload.value} minutes. ${given}`
        : `${subject} is back. ${given}`,
    };
  }
  const unit = payload.metric === 'temperature' ? ' °C' : '%';
  const limit = `${payload.limit}${unit} limit`;
  return {
    title: `${where}: ${payload.metric} ${firing ? 'over its limit' : 'back to normal'}`,
    summary: `${subject}: ${payload.metric} ${payload.value}${unit}, ${firing ? `at or above the ${limit} for ${payload.forSeconds} seconds` : `back below the ${limit}`}. ${given}`,
  };
}

function buildGpuThresholdContainer(
  payload: event.GpuThresholdEventPayload,
): TriggerNotificationContainer {
  const containerList = listGpuContainers(payload.containers);
  return {
    ...buildAgentContainer(
      `gpu-${payload.gpuId}-${payload.metric}`,
      'disconnected',
      'agent-disconnect',
    ),
    name: `${payload.gpuName} (${payload.host})`,
    displayName: `${payload.gpuName} (${payload.host})`,
    displayIcon: 'mdi:expansion-card',
    watcher: 'gpu',
    notificationEvent: {
      kind: 'gpu-threshold',
      state: payload.state,
      metric: payload.metric,
      gpuName: payload.gpuName,
      model: payload.model,
      host: payload.host,
      ...describeGpuAlert(payload, containerList),
      containerList,
    },
  };
}

function withNotificationEvent(
  container: Container,
  notificationEvent: TriggerNotificationEvent,
): TriggerNotificationContainer {
  return {
    ...container,
    notificationEvent,
  };
}

function safeGet(target: unknown, property: string): unknown {
  return Reflect.get(Object(target), property);
}

function getNonEmptyString(target: unknown, property: string): string | undefined {
  const value = safeGet(target, property);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getFiniteNumber(target: unknown, property: string): number | undefined {
  const value = safeGet(target, property);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function getObjectProperty<T extends object>(target: unknown, property: string): T | undefined {
  const value = safeGet(target, property);
  return value && typeof value === 'object' ? (value as T) : undefined;
}

function getUpdateFailedNotificationEvent(
  notificationEvent: unknown,
): UpdateFailedNotificationEvent {
  const rollbackOutcome = safeGet(notificationEvent, 'rollbackOutcome');
  const note =
    typeof rollbackOutcome === 'string' &&
    Object.hasOwn(UPDATE_FAILED_ROLLBACK_NOTES, rollbackOutcome)
      ? {
          rollbackOutcome: rollbackOutcome as UpdateFailedRollbackOutcome,
          rollbackNote:
            UPDATE_FAILED_ROLLBACK_NOTES[rollbackOutcome as UpdateFailedRollbackOutcome],
        }
      : {};
  return {
    kind: 'update-failed',
    error: getNonEmptyString(notificationEvent, 'error'),
    ...(safeGet(notificationEvent, 'selfUpdate') === true ? { selfUpdate: true as const } : {}),
    ...note,
  };
}

/**
 * Where a health-gate failure's rollback ended up, read off the terminal phase
 * the operation store reports. Other failures say nothing about a rollback.
 */
function getHealthGateRollbackOutcome(
  payload: ContainerUpdateFailedPayload,
): UpdateFailedRollbackOutcome | undefined {
  if (payload.rollbackReason !== 'health_gate_failed') {
    return undefined;
  }
  switch (payload.phase) {
    case 'rolled-back':
    case 'recovered-rollback':
      return 'rolled-back';
    case 'rollback-deferred':
      return 'pending';
    case 'rollback-failed':
    case 'recovery-failed':
    case 'recovery-missing-containers':
      return 'failed';
    // Stryker disable next-line ConditionalExpression: dropping the default clause falls out of the switch, which also returns undefined
    default:
      return undefined;
  }
}

function getSecurityAlertNotificationEvent(
  notificationEvent: unknown,
): SecurityAlertNotificationEvent {
  return {
    kind: 'security-alert',
    details: getNonEmptyString(notificationEvent, 'details'),
    status: getNonEmptyString(notificationEvent, 'status'),
    summary: getObjectProperty<SecurityAlertPayload['summary']>(notificationEvent, 'summary'),
    blockingCount: getFiniteNumber(notificationEvent, 'blockingCount'),
  };
}

function getContainerUnhealthyNotificationEvent(
  notificationEvent: unknown,
): ContainerUnhealthyNotificationEvent {
  return {
    kind: 'container-unhealthy',
    previousHealth: getNonEmptyString(notificationEvent, 'previousHealth'),
  };
}

function getContainerRolledBackNotificationEvent(
  notificationEvent: unknown,
): ContainerRolledBackNotificationEvent {
  return {
    kind: 'container-rolled-back',
    failed: safeGet(notificationEvent, 'failed') === true,
    trigger:
      safeGet(notificationEvent, 'trigger') === 'health-gate' ? 'health-gate' : 'health-window',
    reason: getNonEmptyString(notificationEvent, 'reason'),
    fromVersion: getNonEmptyString(notificationEvent, 'fromVersion'),
    toVersion: getNonEmptyString(notificationEvent, 'toVersion'),
  };
}

const CONTAINER_STATE_ALERT_KINDS: ReadonlySet<unknown> = new Set<event.ContainerStateAlertKind>([
  'container-stopped',
  'container-exited',
  'container-oom-killed',
  'container-restart-loop',
]);

function getContainerStateNotificationEvent(
  kind: event.ContainerStateAlertKind,
  notificationEvent: unknown,
): ContainerStateNotificationEvent {
  return {
    kind,
    exitCode: getFiniteNumber(notificationEvent, 'exitCode'),
    reason: getNonEmptyString(notificationEvent, 'reason'),
    restartCount: getFiniteNumber(notificationEvent, 'restartCount'),
    windowSeconds: getFiniteNumber(notificationEvent, 'windowSeconds'),
  };
}

function getAuthAbuseNotificationEvent(notificationEvent: unknown): AuthAbuseNotificationEvent {
  return {
    kind: 'auth-abuse',
    scope: safeGet(notificationEvent, 'scope') === 'ip' ? 'ip' : 'account',
    source: getNonEmptyString(notificationEvent, 'source'),
    username: getNonEmptyString(notificationEvent, 'username'),
    failedAttempts: getFiniteNumber(notificationEvent, 'failedAttempts') ?? 0,
    windowSeconds: getFiniteNumber(notificationEvent, 'windowSeconds') ?? 0,
    lockoutSeconds: getFiniteNumber(notificationEvent, 'lockoutSeconds') ?? 0,
  };
}

function readResourceNotification(notificationEvent: unknown): ResourceNotificationEvent {
  return resourceNotification({
    metric: safeGet(notificationEvent, 'metric') === 'memory' ? 'memory' : 'cpu',
    state: safeGet(notificationEvent, 'state') === 'recovered' ? 'recovered' : 'firing',
    value: getFiniteNumber(notificationEvent, 'value') ?? 0,
    limit: getFiniteNumber(notificationEvent, 'limit') ?? 0,
    forSeconds: getFiniteNumber(notificationEvent, 'forSeconds') ?? 0,
  });
}

function getGpuThresholdNotificationEvent(
  notificationEvent: unknown,
): GpuThresholdNotificationEvent {
  return {
    kind: 'gpu-threshold',
    state: safeGet(notificationEvent, 'state') === 'recovered' ? 'recovered' : 'firing',
    metric: getNonEmptyString(notificationEvent, 'metric') ?? 'unknown',
    gpuName: getNonEmptyString(notificationEvent, 'gpuName') ?? 'GPU',
    model: getNonEmptyString(notificationEvent, 'model'),
    host: getNonEmptyString(notificationEvent, 'host') ?? 'unknown',
    title: getNonEmptyString(notificationEvent, 'title') ?? 'GPU alert',
    summary: getNonEmptyString(notificationEvent, 'summary') ?? 'GPU alert',
    containerList: getNonEmptyString(notificationEvent, 'containerList'),
  };
}

function getAgentVersionMismatchNotificationEvent(
  notificationEvent: unknown,
): AgentVersionMismatchNotificationEvent | undefined {
  const agentName = getNonEmptyString(notificationEvent, 'agentName');
  if (!agentName) {
    return undefined;
  }
  const difference = safeGet(notificationEvent, 'difference');
  return {
    kind: 'agent-version-mismatch',
    agentName,
    agentVersion: getNonEmptyString(notificationEvent, 'agentVersion') ?? 'unknown',
    controllerVersion: getNonEmptyString(notificationEvent, 'controllerVersion') ?? 'unknown',
    difference: difference === 'major' || difference === 'patch' ? difference : 'minor',
  };
}

function getMaturityGateClearedNotificationEvent(
  notificationEvent: unknown,
): MaturityGateClearedNotificationEvent {
  return {
    kind: 'maturity-cleared',
    pendingSince: getNonEmptyString(notificationEvent, 'pendingSince'),
    minAgeDays: getFiniteNumber(notificationEvent, 'minAgeDays'),
    clockSource: getNonEmptyString(notificationEvent, 'clockSource'),
  };
}

function getUpdatePendingApprovalNotificationEvent(
  notificationEvent: unknown,
): UpdatePendingApprovalNotificationEvent {
  return {
    kind: 'update-pending-approval',
    approvalId: getNonEmptyString(notificationEvent, 'approvalId'),
    approvalUrl: getNonEmptyString(notificationEvent, 'approvalUrl'),
    fromRef: getNonEmptyString(notificationEvent, 'fromRef'),
    toRef: getNonEmptyString(notificationEvent, 'toRef'),
  };
}

function getAutohealGaveUpNotificationEvent(
  notificationEvent: unknown,
): AutohealGaveUpNotificationEvent {
  return {
    kind: 'autoheal-gave-up',
    attempts: getFiniteNumber(notificationEvent, 'attempts') ?? 0,
    lastStatus: getNonEmptyString(notificationEvent, 'lastStatus'),
  };
}

function getAgentNotificationEvent(
  kind: unknown,
  notificationEvent: unknown,
): AgentDisconnectedNotificationEvent | AgentReconnectedNotificationEvent | undefined {
  const agentName = getNonEmptyString(notificationEvent, 'agentName');
  if (!agentName) {
    return undefined;
  }

  if (kind !== 'agent-disconnect' && kind !== 'agent-reconnect') {
    return undefined;
  }

  return {
    kind,
    agentName,
    reason:
      kind === 'agent-disconnect' ? getNonEmptyString(notificationEvent, 'reason') : undefined,
  };
}

export function getNotificationEvent(
  container: TriggerContainer,
): TriggerNotificationEvent | undefined {
  const notificationEvent = getObjectProperty<Record<string, unknown>>(
    container,
    'notificationEvent',
  );
  // Stryker disable next-line ConditionalExpression,BlockStatement: a missing event reads as kind undefined, matches no branch below, and getAgentNotificationEvent returns undefined for it
  if (!notificationEvent) {
    return undefined;
  }

  const kind = safeGet(notificationEvent, 'kind');
  if (kind === 'update-applied') {
    return {
      kind,
      ...(safeGet(notificationEvent, 'selfUpdate') === true ? { selfUpdate: true as const } : {}),
    };
  }

  if (kind === 'update-failed') {
    return getUpdateFailedNotificationEvent(notificationEvent);
  }

  if (kind === 'security-alert') {
    return getSecurityAlertNotificationEvent(notificationEvent);
  }

  if (kind === 'container-unhealthy') {
    return getContainerUnhealthyNotificationEvent(notificationEvent);
  }

  if (kind === 'container-rolled-back') {
    return getContainerRolledBackNotificationEvent(notificationEvent);
  }

  if (CONTAINER_STATE_ALERT_KINDS.has(kind)) {
    return getContainerStateNotificationEvent(
      kind as event.ContainerStateAlertKind,
      notificationEvent,
    );
  }

  if (kind === 'auth-abuse') {
    return getAuthAbuseNotificationEvent(notificationEvent);
  }

  if (kind === 'container-resource-threshold') {
    return readResourceNotification(notificationEvent);
  }
  if (kind === 'gpu-threshold') {
    return getGpuThresholdNotificationEvent(notificationEvent);
  }

  if (kind === 'agent-version-mismatch') {
    return getAgentVersionMismatchNotificationEvent(notificationEvent);
  }

  if (kind === 'maturity-cleared') {
    return getMaturityGateClearedNotificationEvent(notificationEvent);
  }

  if (kind === 'update-pending-approval') {
    return getUpdatePendingApprovalNotificationEvent(notificationEvent);
  }

  if (kind === 'autoheal-gave-up') {
    return getAutohealGaveUpNotificationEvent(notificationEvent);
  }

  return getAgentNotificationEvent(kind, notificationEvent);
}

export function resolveNotificationTemplate(
  notificationEvent: TriggerNotificationEvent | undefined,
  templates: Partial<Record<TriggerNotificationEvent['kind'], string>>,
  fallback: string,
) {
  if (!notificationEvent) {
    return fallback;
  }
  return templates[notificationEvent.kind] ?? fallback;
}

export interface TriggerConfiguration extends ComponentConfiguration {
  group?: string;
  auto?: boolean | TriggerAutoMode;
  manual?: 'all' | 'oninclude';
  order?: number;
  threshold?: string;
  separateupdatetypes?: boolean;
  mode?: string;
  once?: boolean;
  disabletitle?: boolean;
  simpletitle?: string;
  simplebody?: string;
  batchtitle?: string;
  digestcron?: string;
  resolvenotifications?: boolean;
  securitymode?: string;
  securitydigesttitle?: string;
  securitydigestbody?: string;
  /**
   * Opt-in "nothing to update" heartbeat (notification triggers only; action
   * triggers reject it). Sends one message per clean watcher cycle that left
   * nothing this trigger would notify about.
   */
  noupdates?: boolean;
  noupdatestitle?: string;
  noupdatesbody?: string;
  /**
   * Per-action DD_ACTION_<TYPE>_<NAME>_CONCURRENCY override for how many
   * update operations this action instance runs at once. Only declared in
   * the Joi schema of action-type triggers (docker, dockercompose, command);
   * notification triggers' schemas don't expose this key, so setting it on
   * one is a config validation error, not a silent no-op.
   */
  concurrency?: number;
}

interface ContainerReport {
  container: Container;
  changed: boolean;
}

/**
 * Entry stored in the security digest buffer while waiting for cycle-complete.
 */
interface SecurityDigestEntry {
  containerName: string;
  container?: Container;
  summary: SecurityAlertSummary;
  status?: string;
  bufferedAt: string;
}

/**
 * Trigger base component.
 */
class Trigger<
  TConfiguration extends TriggerConfiguration = TriggerConfiguration,
> extends Component<TConfiguration> {
  public configuration = {} as TConfiguration;
  public strictAgentMatch = false;
  private unregisterContainerReport?: () => void;
  private unregisterDigestContainerReport?: () => void;
  private unregisterContainerReports?: () => void;
  private unregisterWatcherSnapshotForNoUpdates?: () => void;
  private unregisterContainerUpdateAppliedForAutoDispatch?: () => void;
  private unregisterContainerUpdateFailed?: () => void;
  private unregisterSecurityAlert?: () => void;
  private unregisterAgentConnected?: () => void;
  private unregisterAgentDisconnected?: () => void;
  private unregisterContainerHealthTransition?: () => void;
  private unregisterContainerStateAlert?: () => void;
  private unregisterContainerRolledBack?: () => void;
  private unregisterContainerRollbackFailed?: () => void;
  private unregisterAuthAbuse?: () => void;
  private unregisterContainerResourceThreshold?: () => void;
  private unregisterGpuThreshold?: () => void;
  private unregisterAgentVersionMismatch?: () => void;
  private unregisterAutohealGaveUp?: () => void;
  private unregisterMaturityGateCleared?: () => void;
  private unregisterApprovalPendingNotification?: () => void;
  private unregisterContainerUpdateAppliedForResolution?: () => void;
  private unregisterContainerRemovedForSkips?: () => void;
  private readonly notificationResults: Map<string, unknown> = new Map();
  /**
   * Keys of containers whose update was just applied but whose watcher report
   * hasn't yet confirmed `updateAvailable=false`. This guards against the race
   * where `handleContainerUpdateAppliedEvent` clears notification history (so
   * the `once` gate re-opens) while the container still reports
   * `updateAvailable=true` in the next scan — which would fire a spurious
   * "update available" notification (#408).
   *
   * Key derivation matches the rest of the class: `getContainerNotificationKey`
   * (container.id when present, else `watcher.name` fullName).
   *
   * Cleared per-key when a container report arrives with `updateAvailable=false`
   * (confirmed post-update state), so future real updates still notify.
   *
   * Stored as `Map<string, number>` (key → addedAt epoch ms) rather than a plain
   * Set so entries can be given a TTL. Entries older than
   * `RECENT_APPLICATION_SEED_WINDOW_MS` (60 min) are treated as absent and
   * pruned lazily on each add or lookup. This prevents containers that are
   * permanently deleted or whose agents disconnect from leaking entries forever.
   * Pruning is lazy (no timer) because the map is small in practice.
   * The map is also cleared on `deregisterComponent` to release memory promptly
   * when the trigger is torn down.
   */
  private readonly recentlyAppliedContainerKeys: Map<string, number> = new Map();
  private readonly autoTriggerErrorSeenAt: Map<string, number> = new Map();
  private readonly notificationRuleWarningsSeen: Set<string> = new Set();
  /**
   * Reservations for a `once=true` history key currently being evaluated for
   * send, keyed by triggerId::containerId::eventKind::resultHash. See
   * `reserveOnceNotificationSlot` / `releaseOnceNotificationSlot` (#972).
   *
   * DR-61: each reservation carries the timer that expires it. `releaseOnceNotificationSlot`
   * runs only when the handler's promise settles, but `runHandlerWithTimeout` (30s by
   * default) detaches a handler that misses its deadline instead of waiting on it, so a
   * send that never settles would otherwise hold its key for the process lifetime and
   * every later scan would see it as still in flight and skip the send. The expiry timer
   * releases it instead, with a warn log, after a deadline generous enough that it never
   * fires ahead of an ordinary settle.
   *
   * DR-62: the entry also carries the `token` its own reservation returned, so a release
   * (from either the expiry timer or a settling caller) only ever clears the entry it
   * actually owns. Without that check, an expired reservation A whose timer already deleted
   * the key, followed by a fresh reservation B for the same key, left B exposed to A's late
   * `releaseOnceNotificationSlot` call: the lookup by key alone found B's timer and cleared
   * it, so a third evaluation could dispatch while B was still meant to be held.
   */
  private readonly inFlightOnceNotificationKeys: Map<
    string,
    { token: OnceReservationToken; timer: ReturnType<typeof setTimeout> }
  > = new Map();
  /**
   * DR-61: the once-notification reservation's expiry, a multiple of the event handler
   * timeout so it never races an ordinary settle: `runHandlerWithTimeout` already detaches
   * a handler at that timeout, and the reservation only needs to outlive that by enough
   * margin to never be the thing that fires first under normal, non-hung sends.
   */
  private static readonly ONCE_NOTIFICATION_RESERVATION_TTL_MULTIPLIER = 4;
  private readonly autoUpdateBlockedSeen: Set<string> = new Set();
  private readonly autoTriggerErrorSuppressor = new RecentSignatureSuppressor({
    seenAt: this.autoTriggerErrorSeenAt,
    suppressionWindowMs: AUTO_TRIGGER_ERROR_SUPPRESSION_WINDOW_MS,
    retentionMs: AUTO_TRIGGER_ERROR_SUPPRESSION_RETENTION_MS,
  });
  private readonly autoUpdateBlockedTracker = new OneShotKeyTracker({
    seenKeys: this.autoUpdateBlockedSeen,
  });
  private readonly digestBuffer: Map<string, Container> = new Map();
  private readonly batchRetryBuffer: Map<string, Container> = new Map();
  /**
   * Security digest buffer. Keyed by cycleId → (containerKey → SecurityDigestEntry).
   * Separate from the update digestBuffer so the two paths never share state.
   */
  private readonly securityDigestBuffer: Map<string, Map<string, SecurityDigestEntry>> = new Map();
  private digestBufferUpdatedAt: Map<string, number> = new Map();
  private batchRetryBufferUpdatedAt: Map<string, number> = new Map();
  private securityDigestBufferUpdatedAt: Map<string, number> = new Map();
  private bufferEntryRetentionMs = BUFFER_ENTRY_RETENTION_MS;
  private digestBufferMaxEntries = 5_000;
  private batchRetryBufferMaxEntries = 5_000;
  private securityDigestBufferMaxCycles = 100;
  private securityDigestCycleMaxEntries = 5_000;
  private readonly digestBufferStore = new DigestBuffer<Container>({
    name: 'digest buffer',
    entries: this.digestBuffer,
    timestamps: this.digestBufferUpdatedAt,
    retentionMs: () => this.bufferEntryRetentionMs,
    maxEntries: () => this.digestBufferMaxEntries,
    log: {
      debug: (message) => this.log.debug(message),
      warn: (message) => this.log.warn(message),
    },
  });
  private readonly batchRetryBufferStore = new DigestBuffer<Container>({
    name: 'batch retry buffer',
    entries: this.batchRetryBuffer,
    timestamps: this.batchRetryBufferUpdatedAt,
    retentionMs: () => this.bufferEntryRetentionMs,
    maxEntries: () => this.batchRetryBufferMaxEntries,
    log: {
      debug: (message) => this.log.debug(message),
      warn: (message) => this.log.warn(message),
    },
  });
  private readonly securityDigestBufferStore = new DigestBuffer<Map<string, SecurityDigestEntry>>({
    name: 'security digest cycle buffer',
    entries: this.securityDigestBuffer,
    timestamps: this.securityDigestBufferUpdatedAt,
    retentionMs: () => this.bufferEntryRetentionMs,
    maxEntries: () => this.securityDigestBufferMaxCycles,
    log: {
      debug: (message) => this.log.debug(message),
      warn: (message) => this.log.warn(message),
    },
  });
  /**
   * DR-62: reservation tokens for containers queued via `queueEventBatchDispatch`, keyed the
   * same way `eventBatchDispatcher` keys its own entries. `BatchDispatcher` is generic over
   * plain entries with no room to carry a token alongside them, so this is the side channel
   * `flushEventBatchDispatch` reads from (via `takeEventBatchReservationToken`) once its own
   * `triggerBatch()` settles. Only `maturity-cleared` ever stashes an entry here.
   */
  private readonly eventBatchReservationTokens: Map<string, OnceReservationToken> = new Map();
  private readonly eventBatchDispatcher = new BatchDispatcher<NotificationRuleId, Container>({
    flushDelayMs: AUTO_EVENT_BATCH_FLUSH_DELAY_MS,
    getKey: (container) => this.buildEventBatchDispatchKey(container),
    flush: (ruleId, containers) => this.flushEventBatchDispatch(ruleId, containers),
    onUnexpectedError: (ruleId, e) => {
      this.log.warn(
        `Unexpected error flushing ${ruleId} event batch (${Trigger.getErrorMessage(e)})`,
      );
      this.log.debug(e);
    },
  });
  private digestCronTask?: ScheduledTask;
  private isDigestFlushInProgress = false;
  private unregisterSecurityScanCycleComplete?: () => void;
  private unregisterMaintenanceWindowOpened?: () => void;
  /**
   * Registry ids of the watchers whose maintenance window held an install back during a
   * digest flush. Only the digest path records here: the simple and batch paths are driven
   * by the container report the catch-up scan itself emits, so they need no second signal,
   * while a digest flush runs on its own cron and would otherwise leave the deferred
   * install sitting in the buffer until the next one.
   */
  private readonly maintenanceWindowDeferredDigestWatchers = new Set<string>();

  static getSupportedThresholds() {
    return [...SUPPORTED_THRESHOLDS];
  }

  protected override maskRegistrationLogConfiguration(configuration: unknown): unknown {
    return redactTriggerConfigurationInfrastructureDetails(configuration);
  }

  static parseThresholdWithDigestBehavior(threshold: string | undefined) {
    return parseThresholdWithDigestBehaviorHelper(threshold);
  }

  private static normalizeAutoMode(auto: TriggerConfiguration['auto']): TriggerAutoMode {
    if (auto === false) {
      return 'none';
    }
    if (auto === true || auto === undefined) {
      return 'all';
    }
    return auto.toLowerCase() as TriggerAutoMode;
  }

  private static normalizeMode(mode: TriggerConfiguration['mode']): string | undefined {
    return typeof mode === 'string' ? mode.toLowerCase() : undefined;
  }

  private static isBatchCapableMode(mode: TriggerConfiguration['mode']): boolean {
    const normalizedMode = Trigger.normalizeMode(mode);
    return normalizedMode === 'batch' || normalizedMode === 'batch+digest';
  }

  private static isDigestCapableMode(mode: TriggerConfiguration['mode']): boolean {
    const normalizedMode = Trigger.normalizeMode(mode);
    return normalizedMode === 'digest' || normalizedMode === 'batch+digest';
  }

  private static normalizeSecurityMode(securitymode: TriggerConfiguration['securitymode']): string {
    return typeof securitymode === 'string' ? securitymode.toLowerCase() : 'simple';
  }

  private static isSecurityDigestCapableMode(
    securitymode: TriggerConfiguration['securitymode'],
  ): boolean {
    const normalized = Trigger.normalizeSecurityMode(securitymode);
    return normalized === 'digest' || normalized === 'batch+digest';
  }

  private getCategory() {
    return getTriggerCategoryForType(this.type);
  }

  /**
   * DR-85: remember why this notification trigger skipped a container so the debug dump and
   * the container detail API can show it without DEBUG logging. Action triggers never record:
   * this answers "why didn't I get a notification", not "why didn't it update".
   */
  private recordSkip(
    container: Container | undefined,
    reason: NotificationSkipReason,
    detail?: string,
  ) {
    const containerId = container?.id;
    if (this.getCategory() !== 'notification' || typeof containerId !== 'string' || !containerId) {
      return;
    }
    recordNotificationSkip(this.getId(), containerId, reason, detail);
  }

  /** The update is gone or applied, so a recorded skip would only mislead. */
  private clearSkip(container: { id?: string } | undefined) {
    const containerId = container?.id;
    if (typeof containerId === 'string' && containerId) {
      clearNotificationSkip(this.getId(), containerId);
    }
  }

  private isAutomaticActionDispatchBlocked() {
    return this.getCategory() === 'action' && getUpdateMode() !== 'auto';
  }

  /**
   * The per-container half of the mode gate (spec 7.3): a group policy's `updateMode` is a
   * ceiling below `auto`, so any container whose group sets one is never dispatched
   * automatically, whatever the global mode is. Always checked after the trigger-level
   * global gate above, and it reads only the container's own group snapshot, so it never
   * grants anything the global mode refused. Notification triggers are not action-category
   * and are never held back by it.
   */
  private isAutomaticActionDispatchBlockedFor(container: Container) {
    return (
      this.getCategory() === 'action' &&
      resolveUpdateModeCeiling(container, 'auto').value !== 'auto'
    );
  }

  /** Batch-path twin of the simple path's group-cap log, with the group and its mode added. */
  private logGroupPolicyBatchHold(container: Container) {
    const ceiling = resolveUpdateModeCeiling(container, 'auto');
    this.log.debug(
      `Group policy update mode does not allow automatic actions for ${fullName(container)} => ignore (group '${container.groupPolicy?.group}', mode '${ceiling.value}')`,
    );
  }

  private getAutoMode() {
    return Trigger.normalizeAutoMode(this.configuration.auto);
  }

  private static getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }
    // Stryker disable next-line ConditionalExpression: String(value) and a template literal both run ToString for every non-symbol, so only a symbol needs this branch
    if (typeof error === 'symbol') {
      return String(error);
    }
    return `${error}`;
  }

  /**
   * Return true if update reaches trigger threshold.
   * @param containerResult
   * @param threshold
   * @returns {boolean}
   */
  static isThresholdReached(containerResult: Container, threshold: string) {
    return isThresholdReachedHelper(containerResult, threshold);
  }

  /**
   * Parse $name:$threshold string.
   * @param {*} includeOrExcludeTriggerString
   * @returns
   */
  static parseIncludeOrIncludeTriggerString(includeOrExcludeTriggerString: string) {
    return parseIncludeOrIncludeTriggerStringHelper(includeOrExcludeTriggerString);
  }

  /**
   * Return true when a trigger reference matches a trigger id.
   * A reference can be either:
   * - full trigger id: docker.update
   * - trigger name only: update
   * @param triggerReference
   * @param triggerId
   */
  static doesReferenceMatchId(triggerReference: string, triggerId: string) {
    return doesReferenceMatchIdHelper(triggerReference, triggerId);
  }

  private isTriggerEnabledForRule(
    ruleId: NotificationRuleId,
    options: notificationStore.NotificationRuleDispatchOptions = {},
    countSuppression = false,
  ) {
    return notificationStore.isTriggerEnabledForRule(ruleId, this.getId(), {
      ...options,
      // Quiet hours and silences mute what Drydock says, never what an action trigger does.
      applyQuietHours: this.getCategory() === 'notification',
      countSuppression,
    });
  }

  private getUpdateAvailableAutoTriggerDispatchDecision() {
    if (getTriggerCategoryForType(this.type) === 'action') {
      return { enabled: true, reason: 'action-trigger-exempt-from-notification-rule' };
    }
    const dispatchDecision = notificationStore.getTriggerDispatchDecisionForRule(
      'update-available',
      this.getId(),
      {
        allowAllWhenNoTriggers: true,
        defaultWhenRuleMissing: true,
        applyQuietHours: true,
        countSuppression: true,
      },
    );
    this.warnIfDigestRoutingIsSuppressed(dispatchDecision);
    return dispatchDecision;
  }

  private findContainerById(containerId: string): Container | undefined {
    const container = storeContainer
      .getContainersRaw()
      .find((candidate) => candidate.id === containerId);
    return container ? storeContainer.cloneContainer(container) : undefined;
  }

  private findContainerByBusinessId(containerName: string): Container | undefined {
    const container = storeContainer.getContainersRaw().find((container) => {
      const notificationKey = getContainerNotificationKey(container);
      return notificationKey === containerName || fullName(container) === containerName;
    });
    return container ? storeContainer.cloneContainer(container) : undefined;
  }

  private buildAutoTriggerErrorSignature(
    ruleId: NotificationRuleId,
    container: Container | undefined,
    errorMessage: string,
  ) {
    // Intentionally coarse: key on watcher (not container ID) so a burst of
    // identical errors from one system-level condition (SMTP down, agent
    // disconnected) produces a single warn log rather than one per container.
    return `${this.getId()}|${ruleId}|${container?.watcher ?? 'unknown'}|${errorMessage}`;
  }

  private shouldSuppressAutoTriggerError(
    ruleId: NotificationRuleId,
    container: Container | undefined,
    errorMessage: string,
  ) {
    const now = Date.now();
    const signature = this.buildAutoTriggerErrorSignature(ruleId, container, errorMessage);
    return this.autoTriggerErrorSuppressor.shouldSuppress(signature, now);
  }

  private buildEventBatchDispatchKey(container: Container): string {
    return getContainerNotificationKey(container) || fullName(container);
  }

  private async flushEventBatchDispatch(ruleId: NotificationRuleId, containers: Container[]) {
    if (containers.length === 0) {
      return;
    }

    // DR-62: fetch (and consume) the reservation token `queueEventBatchDispatch` stashed for
    // each container up front — recordEventDeliverySuccess / releaseEventDeliveryReservation
    // only touch the once-notification map at all when ruleId === 'maturity-cleared', but they
    // still need the exact token this flush's own settlement owns, not just the key.
    const reservationTokens = new Map(
      containers.map(
        (container) => [container, this.takeEventBatchReservationToken(ruleId, container)] as const,
      ),
    );

    if (this.hasNotificationGroup()) {
      const currentContainers = this.getCurrentNotificationContainers();
      containers = containers.filter((container) => {
        const resolved = currentContainers(container);
        const current = resolved === undefined ? container : resolved;
        if (this.isGroupRoutedNotificationEligible(current, ruleId, true)) return true;
        this.releaseEventDeliveryReservation(ruleId, container, reservationTokens.get(container));
        return false;
      });
      if (containers.length === 0) return;
    }

    try {
      await this.triggerBatch(containers);
      for (const container of containers) {
        this.recordEventDeliverySuccess(ruleId, container, reservationTokens.get(container));
      }
    } catch (e: unknown) {
      const errorMessage = Trigger.getErrorMessage(e);
      const firstContainer = containers[0];
      if (this.shouldSuppressAutoTriggerError(ruleId, firstContainer, errorMessage)) {
        this.log.debug(`Suppressed repeated error handling ${ruleId} event (${errorMessage})`);
      } else {
        this.log.warn(`Error handling ${ruleId} event (${errorMessage})`);
      }
      this.log.debug(e);
      for (const container of containers) {
        this.releaseEventDeliveryReservation(ruleId, container, reservationTokens.get(container));
      }
    }
  }

  private queueEventBatchDispatch(
    ruleId: NotificationRuleId,
    container: Container,
    reservationToken?: OnceReservationToken,
  ) {
    // DR-62: only `maturity-cleared` ever passes a token here (see
    // handleMaturityGateClearedEvent) — the BatchDispatcher's queue is generic over plain
    // Container entries with no room to carry it, so it is stashed in a side map keyed the
    // same way flushEventBatchDispatch/buildEventBatchDispatchKey identifies the entry, and
    // consumed exactly once when that flush settles.
    if (reservationToken !== undefined) {
      this.eventBatchReservationTokens.set(
        this.buildEventBatchDispatchKey(container),
        reservationToken,
      );
    }
    this.eventBatchDispatcher.queue(ruleId, container);
  }

  /**
   * Consume (get-and-delete) the reservation token stashed by `queueEventBatchDispatch` for
   * this container, if any. Only `maturity-cleared` ever stashes one. Deleting on read keeps
   * the side map from accumulating entries for containers whose batch already flushed.
   */
  private takeEventBatchReservationToken(
    ruleId: NotificationRuleId,
    container: Container,
  ): OnceReservationToken | undefined {
    if (ruleId !== 'maturity-cleared') {
      return undefined;
    }
    const key = this.buildEventBatchDispatchKey(container);
    const token = this.eventBatchReservationTokens.get(key);
    this.eventBatchReservationTokens.delete(key);
    return token;
  }

  private clearEventBatchDispatches() {
    this.eventBatchDispatcher.clear();
    this.eventBatchReservationTokens.clear();
  }

  private pruneDigestBuffer(now = Date.now()) {
    this.digestBufferStore.prune(now);
  }

  private pruneBatchRetryBuffer(now = Date.now()) {
    this.batchRetryBufferStore.prune(now);
  }

  private pruneSecurityDigestBuffer(now = Date.now()) {
    this.securityDigestBufferStore.prune(now);
  }

  private bufferSecurityDigestEntry(
    cycleId: string,
    containerKey: string,
    entry: Omit<SecurityDigestEntry, 'bufferedAt'>,
  ): number {
    const now = Date.now();
    const cycleEntries = this.securityDigestBuffer.get(cycleId) ?? new Map();
    cycleEntries.delete(containerKey);
    cycleEntries.set(containerKey, {
      ...entry,
      bufferedAt: new Date(now).toISOString(),
    });
    this.securityDigestBufferStore.set(cycleId, cycleEntries, now);

    while (cycleEntries.size > this.securityDigestCycleMaxEntries) {
      const oldestContainerKey = cycleEntries.keys().next().value as string;
      cycleEntries.delete(oldestContainerKey);
      this.log.warn(
        `Evicted oldest security digest entry ${cycleId}/${oldestContainerKey} after reaching the ${this.securityDigestCycleMaxEntries}-entry cycle limit`,
      );
    }
    if (cycleEntries.size === 0) {
      this.securityDigestBufferStore.delete(cycleId);
    }
    return cycleEntries.size;
  }

  private shouldDispatchNotificationEventInBatch(
    notificationEvent: TriggerNotificationEvent | undefined,
  ) {
    return (
      notificationEvent === undefined || !UNBATCHED_NOTIFICATION_KINDS.has(notificationEvent.kind)
    );
  }

  /**
   * Called once a dispatch has actually been delivered (optimistic
   * dispatch's `this.trigger()` resolved, or a batch flush's
   * `this.triggerBatch()` resolved) — never on a merely-accepted/queued
   * dispatch. `maturity-cleared`'s symmetric dedup recording must wait for
   * this signal so a failed delivery does not suppress the generic
   * `update-available` retry on the next scan.
   *
   * Also releases the `maturity-cleared` reservation `handleMaturityGateClearedEvent`
   * took before this delivery was even queued: the reservation has to outlive the
   * synchronous dispatch decision because the actual send can be optimistic
   * (`dispatchToTriggerOptimistically`'s detached `.then()`) or deferred to a later
   * batch flush, and this is the one signal common to both that means "the send this
   * reservation was guarding is done."
   */
  private recordEventDeliverySuccess(
    ruleId: NotificationRuleId,
    container: Container,
    reservationToken: OnceReservationToken | undefined,
  ) {
    // Every delivered lifecycle event (update-failed, security, health...) retires a stale
    // skip, not only maturity-cleared, which is the only one that records history below.
    this.clearSkip(container);
    if (ruleId !== 'maturity-cleared') {
      return;
    }
    this.recordNotifiedForResult(container, 'maturity-cleared');
    this.recordNotifiedForResult(container, 'update-available');
    // DR-62: reservationToken is only ever undefined here if some future caller starts
    // passing 'maturity-cleared' through this path without reserving first — every current
    // caller (handleMaturityGateClearedEvent, via dispatchContainerForEvent) always reserves
    // before dispatching, so this guard is unreachable today but kept as a safety net.
    // c8 ignore next: unreachable given current callers, see comment above
    /* c8 ignore next */
    if (reservationToken !== undefined) {
      this.releaseOnceNotificationSlot(container, 'maturity-cleared', reservationToken);
    }
  }

  /**
   * The failure counterpart of `recordEventDeliverySuccess`: releases the
   * `maturity-cleared` reservation on a delivery that settled but did not succeed, so a
   * later, genuinely new maturity-cleared event for the same container is never blocked
   * by a reservation its own failed predecessor left behind.
   */
  private releaseEventDeliveryReservation(
    ruleId: NotificationRuleId,
    container: Container,
    reservationToken: OnceReservationToken | undefined,
  ) {
    if (ruleId !== 'maturity-cleared') {
      return;
    }
    // DR-62: see the identical guard (and its rationale) in recordEventDeliverySuccess above.
    // c8 ignore next: unreachable given current callers, see recordEventDeliverySuccess above
    /* c8 ignore next */
    if (reservationToken !== undefined) {
      this.releaseOnceNotificationSlot(container, 'maturity-cleared', reservationToken);
    }
  }

  private async dispatchContainerForEvent(
    ruleId: NotificationRuleId,
    container: TriggerContainer | undefined,
    options: EventDispatchOptions = {},
    reservationToken?: OnceReservationToken,
  ): Promise<boolean> {
    // Update-action triggers (docker, dockercompose, portainer) implement `trigger()` as
    // the full pull-scan-recreate update lifecycle. Lifecycle handlers route
    // here for notification dispatch; calling `trigger()` from this path
    // re-executes the update lifecycle in response to security-alert /
    // update-applied / update-failed / agent-* events — the root cause of
    // "Scan now caused my container to be recreated" (post-#357 fallout).
    // The legitimate auto-update path (`runUpdateAvailableSimpleTrigger` /
    // `runAcceptedUpdateBatch`) routes update-action triggers through the
    // admission queue and never enters `dispatchContainerForEvent` for
    // `update-available`. The `ruleId !== 'update-available'` clause
    // remains as forward-compatible defense against future regressions.
    if (this.isUpdateActionTrigger() && ruleId !== 'update-available') {
      this.log.debug(
        `Skipping ${ruleId} dispatch for update-action trigger (lifecycle events do not invoke update lifecycle)`,
      );
      return false;
    }

    if (options.notificationTriggersOnly && this.getCategory() === 'action') {
      this.log.debug(`Skipping ${ruleId} dispatch for action trigger (notification rules only)`);
      return false;
    }

    if (!this.isTriggerEnabledForRule(ruleId, options, true)) {
      this.recordSkip(container, 'rule-disabled', ruleId);
      return false;
    }

    if (!container) {
      this.log.debug(`No container found for ${ruleId} event => ignore`);
      return false;
    }

    const threshold = (this.configuration.threshold ?? 'all').toLowerCase();
    if (!options.skipThreshold && !Trigger.isThresholdReached(container, threshold)) {
      this.log.debug(`Threshold not reached for ${ruleId} event => ignore`);
      this.recordSkip(container, 'threshold-not-met', `threshold=${threshold}`);
      return false;
    }

    const mustTriggerDecision = this.getMustTriggerDecision(container);
    if (!mustTriggerDecision.allowed) {
      this.log.debug(
        `Trigger conditions not met for ${ruleId} event => ignore (${mustTriggerDecision.reason})`,
      );
      this.recordSkip(container, 'trigger-excluded', mustTriggerDecision.reason);
      return false;
    }

    // A `command` action's trigger() runs the shell command the operator attached to an
    // update, so on a rule that still has an install ahead of it the maintenance window has
    // to hold it back here as well. The update-action types short-circuit at the top of this
    // method and never reach it; a command trigger does, driven by the maturity-gate
    // scheduler's own cron, which has nothing to do with the watcher's scan, so this is the
    // only gate standing between it and an unattended command at 3pm. The rule check comes
    // first because deferring has side effects (it arms the watcher's catch-up poll and
    // counts a deferred update), and a reporting rule must trigger neither. Notification
    // triggers are untouched either way: the window has never gated what drydock says.
    if (
      PRE_INSTALL_NOTIFICATION_RULE_IDS.has(ruleId) &&
      this.getCategory() === 'action' &&
      this.deferAutoUpdateForMaintenanceWindow(container)
    ) {
      this.log.debug(
        `Outside maintenance window, deferring ${ruleId} action until the window opens`,
      );
      return false;
    }

    // Put every transition in the outbox before calling the provider. A recovery
    // must wait while that destination's earlier firing is in flight or backing off.
    if (ruleId === 'container-resource-threshold') {
      enqueueOutboxEntry({
        eventName: ruleId,
        payload: { container },
        triggerId: this.getId(),
        containerId: container.id,
      });
      return true;
    }

    const notificationEvent = getNotificationEvent(container);
    // Agent connectivity notifications synthesize one-off container payloads and should always
    // dispatch immediately, even when the trigger itself is configured for batch updates.
    const shouldUseBatchMode =
      Trigger.isBatchCapableMode(this.configuration.mode) &&
      this.shouldDispatchNotificationEventInBatch(notificationEvent);
    if (shouldUseBatchMode) {
      this.queueEventBatchDispatch(ruleId, container, reservationToken);
      return true;
    }
    this.dispatchToTriggerOptimistically(ruleId, container, reservationToken);
    return true;
  }

  /**
   * Optimistic dispatch with durable fallback. Calls this.trigger(container)
   * fire-and-forget. On failure, persists a delivery intent to the
   * notification outbox so the outbox worker can retry with backoff and
   * eventually move the entry to dead-letter on persistent failure.
   *
   * The lifecycle (and watcher cron) is never blocked on the provider call.
   */
  private dispatchToTriggerOptimistically(
    ruleId: NotificationRuleId,
    container: Container,
    reservationToken?: OnceReservationToken,
  ): void {
    const triggerId = this.getId();
    void Promise.resolve()
      .then(() => this.trigger(container))
      .then(
        () => {
          this.recordEventDeliverySuccess(ruleId, container, reservationToken);
        },
        (err: unknown) => {
          const errorMessage = Trigger.getErrorMessage(err);
          if (this.shouldSuppressAutoTriggerError(ruleId, container, errorMessage)) {
            this.log.debug(`Suppressed repeated error handling ${ruleId} event (${errorMessage})`);
          } else {
            this.log.warn(`Error handling ${ruleId} event (${errorMessage})`);
          }
          this.log.debug(err);
          this.releaseEventDeliveryReservation(ruleId, container, reservationToken);
          // The outbox replays notification intents. An action trigger (command,
          // docker, ...) does something to the host, so a failed run is not
          // queued: a retry would re-execute it without the scope or the
          // admission checks the original dispatch went through.
          if (this.getCategory() === 'action') {
            return;
          }
          enqueueOutboxEntry({
            eventName: ruleId,
            payload: { container },
            triggerId,
            containerId: container.id,
          });
        },
      );
  }

  /**
   * Default outbox delivery hook. The outbox worker calls this to retry a
   * persisted notification intent. Subclasses may override to handle custom
   * payload shapes or batched events.
   */
  async dispatchOutboxEntry(entry: NotificationOutboxEntry): Promise<void> {
    const payload = entry.payload as { container?: Container };
    const container = payload?.container;
    if (!container) {
      throw new Error(`Outbox entry ${entry.id} missing container payload`);
    }
    if (this.getCategory() === 'action') {
      throw new Error(`Outbox entry ${entry.id} targets an action trigger and cannot be replayed`);
    }
    await this.trigger(container);
    this.clearSkip(container);
  }

  /**
   * Guard against the spurious-notification race (#408): clearing history
   * re-opens the `once` gate, but the watcher's next scan may still report
   * `updateAvailable=true` for the already-updated container before the
   * watcher sets it to false. Track this key so
   * `shouldHandleSimpleContainerReport` suppresses the spurious notification
   * until the watcher confirms `updateAvailable=false`.
   */
  private suppressRecentlyApplied(container: Container | undefined, notificationKey: string): void {
    this.pruneExpiredRecentApplicationKeys();
    this.recentlyAppliedContainerKeys.set(notificationKey, Date.now());
    this.log.debug(`Added ${notificationKey} to recently-applied suppression set`);

    // Also register a name-based key so post-recreate reports match (#408 variant):
    // a docker/dockercompose action recreates the container with a NEW Docker ID,
    // so the watcher's next report carries a different ID. The lookup in
    // isSuppressedByRecentApplication falls back to fullName only when the
    // container has NO id — which is not the case for fresh containers — so the
    // ID-keyed entry above would miss. Adding the name key (watcher_name) makes
    // the add and lookup symmetric across the recreate boundary.
    const nameKey = getContainerNameKey(container);
    if (nameKey && nameKey !== notificationKey) {
      this.recentlyAppliedContainerKeys.set(nameKey, Date.now());
      this.log.debug(`Added name-key ${nameKey} to recently-applied suppression set`);
    }
  }

  async handleContainerUpdateAppliedEvent(payload: ContainerUpdateAppliedEventPayload) {
    const containerName = getContainerUpdateAppliedEventContainerName(payload);
    if (!containerName) {
      this.log.debug('Skipping update-applied event because container name is missing');
      return;
    }

    const payloadContainer =
      // Stryker disable next-line ConditionalExpression,LogicalOperator: a string payload reads .container as undefined, and a null payload never gets here because the name check above already returned
      typeof payload === 'object' && payload !== null
        ? (payload as event.ContainerUpdateAppliedEventPayload).container
        : undefined;
    const payloadSelfUpdate =
      // Stryker disable next-line ConditionalExpression: a string payload reads .selfUpdate as undefined, and a null payload never gets here because the name check above already returned
      typeof payload === 'object' && payload !== null && payload.selfUpdate === true;
    const container = payloadContainer || this.findContainerByBusinessId(containerName);
    const notificationKey = getContainerNotificationKey(container) || containerName;

    if (isDryRunUpdateApplied(payload)) {
      // No notification, and the update stays pending. An update action still holds it back,
      // so the same candidate isn't pulled and previewed again on every scan.
      if (this.isUpdateActionTrigger()) {
        this.suppressRecentlyApplied(container, notificationKey);
      }
      return;
    }

    // Evict from digest buffer — container is already updated, no need to notify.
    let evictedBufferedUpdate = this.digestBufferStore.delete(notificationKey);
    // The reported name is not agent-qualified, so it only reaches buffer
    // entries of the container's own agent. An agent container is filed under
    // its id, which the id delete above already covers.
    // Stryker disable next-line OptionalChaining: without a container the notification key is the container name, so the name comparison short-circuits before .agent is read
    if (!evictedBufferedUpdate && containerName !== notificationKey && !container?.agent) {
      evictedBufferedUpdate = this.digestBufferStore.delete(containerName);
    }
    if (!evictedBufferedUpdate) {
      for (const [bufferKey, bufferedContainer] of this.digestBuffer.entries()) {
        if (
          fullName(bufferedContainer) === containerName &&
          (!container || isSameAgent(bufferedContainer, container))
        ) {
          this.digestBufferStore.delete(bufferKey);
          evictedBufferedUpdate = true;
        }
      }
    }
    if (evictedBufferedUpdate) {
      this.log.debug(`Evicted ${notificationKey} from digest buffer (update applied)`);
    }

    // Clear update-available notification history for this container — the
    // update has been applied so the next detected update (even at the same
    // hash by coincidence) should notify again. Clear both the simple/batch
    // channel and the digest channel so every subscriber can re-fire.
    const containerIdForHistory = typeof container?.id === 'string' ? container.id : undefined;
    if (containerIdForHistory) {
      clearNotificationSkip(this.getId(), containerIdForHistory);
      notificationHistoryStore.clearNotificationsForContainerAndEvent(
        containerIdForHistory,
        'update-available',
      );
      notificationHistoryStore.clearNotificationsForContainerAndEvent(
        containerIdForHistory,
        'update-available-digest',
      );
    }

    this.suppressRecentlyApplied(container, notificationKey);

    const notificationContainer = container
      ? withNotificationEvent(container, {
          kind: 'update-applied',
          ...(payloadSelfUpdate ? { selfUpdate: true as const } : {}),
        })
      : undefined;

    // Lifecycle dispatch defaults to permissive (allowAllWhenNoTriggers / defaultWhenRuleMissing
    // = true) to match update-available. A user with the trigger configured at all should
    // receive lifecycle notifications unless they explicitly opted out via the rule's
    // allow-list. Issue #317 — strict defaults silently dropped Pushover update-applied toasts
    // for any user who hadn't yet built an allow-list.
    // skipThreshold: true — the threshold is meaningful only for "update available" decisions
    // (should we notify about this pending update?). update-applied reports what already happened,
    // so gating it on semver threshold would silently drop lifecycle notifications for containers
    // whose updateKind.kind is 'unknown' (e.g. digest-only updates) when threshold='major'.
    await this.dispatchContainerForEvent('update-applied', notificationContainer, {
      allowAllWhenNoTriggers: true,
      defaultWhenRuleMissing: true,
      skipThreshold: true,
    });
  }

  async handleContainerUpdateFailedEvent(payload: ContainerUpdateFailedPayload) {
    // Mirror handleContainerUpdateAppliedEvent: prefer the container carried
    // on the payload (set by UpdateLifecycleExecutor), fall back to the store
    // lookup. Without the payload fallback, a post-failure prune / agent-push
    // race can leave the controller's raw store without the container at the
    // exact moment update-failed arrives, dropping the notification silently
    // — see issue #355.
    const container = payload.container || this.findContainerByBusinessId(payload.containerName);
    const rollbackOutcome = getHealthGateRollbackOutcome(payload);
    const notificationContainer = container
      ? withNotificationEvent(container, {
          kind: 'update-failed',
          error: payload.error,
          ...(payload.selfUpdate === true ? { selfUpdate: true as const } : {}),
          ...(rollbackOutcome
            ? { rollbackOutcome, rollbackNote: UPDATE_FAILED_ROLLBACK_NOTES[rollbackOutcome] }
            : {}),
        })
      : undefined;

    // skipThreshold: true — same rationale as update-applied; the failure already happened,
    // so suppressing the notification based on semver threshold is not meaningful.
    await this.dispatchContainerForEvent('update-failed', notificationContainer, {
      allowAllWhenNoTriggers: true,
      defaultWhenRuleMissing: true,
      skipThreshold: true,
    });
  }

  async handleSecurityAlertEvent(payload: SecurityAlertPayload) {
    const securityMode = Trigger.normalizeSecurityMode(this.configuration.securitymode);

    // Digest mode: buffer the alert for the cycle-complete flush.
    if ((securityMode === 'digest' || securityMode === 'batch+digest') && payload.cycleId) {
      const cycleId = payload.cycleId;
      const container = payload.container || this.findContainerByBusinessId(payload.containerName);
      if (!this.isGroupRoutedNotificationEligible(container, 'security-alert')) {
        return;
      }
      const containerKey =
        (container ? getContainerNotificationKey(container) : undefined) ?? payload.containerName;
      const containerName = (container ? fullName(container) : undefined) ?? payload.containerName;

      // Last-write-wins within same cycle.
      const cycleBufferSize = this.bufferSecurityDigestEntry(cycleId, containerKey, {
        containerName,
        ...(this.hasNotificationGroup() && container
          ? { container: storeContainer.cloneContainer(container) }
          : {}),
        summary: payload.summary ?? { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
        status: payload.status,
      });
      this.log.debug(
        `Buffered security alert for ${containerName} in cycle ${cycleId} (cycle buffer size: ${cycleBufferSize})`,
      );
      return;
    }

    // Simple / batch modes: immediate dispatch (unchanged behavior).
    const container = payload.container || this.findContainerByBusinessId(payload.containerName);
    await this.dispatchContainerForEvent(
      'security-alert',
      container
        ? withNotificationEvent(container, {
            kind: 'security-alert',
            details: payload.details,
            status: payload.status,
            summary: payload.summary,
            blockingCount: payload.blockingCount,
          })
        : undefined,
      {
        allowAllWhenNoTriggers: true,
        defaultWhenRuleMissing: true,
      },
    );
  }

  /**
   * Handle a security scan cycle-complete event.
   * For security-digest-capable triggers: flush buffered alerts for this cycle.
   * Idempotent: second call with same cycleId is a no-op (buffer already drained).
   */
  async handleSecurityScanCycleCompleteEvent(
    payload: event.SecurityScanCycleCompleteEventPayload,
  ): Promise<void> {
    if (!Trigger.isSecurityDigestCapableMode(this.configuration.securitymode)) {
      return;
    }
    await this.flushDigestBuffer({
      eventKind: 'security-alert-digest',
      cycleId: payload.cycleId,
      cyclePayload: payload,
    });
  }

  async handleAgentDisconnectedEvent(payload: AgentDisconnectedPayload) {
    await this.dispatchContainerForEvent(
      'agent-disconnect',
      buildAgentDisconnectedContainer(payload.agentName, payload.reason),
      {
        allowAllWhenNoTriggers: true,
        defaultWhenRuleMissing: true,
        skipThreshold: true,
      },
    );
  }

  async handleAgentConnectedEvent(payload: AgentConnectedPayload) {
    if (!payload.reconnected) {
      return;
    }

    await this.dispatchContainerForEvent(
      'agent-reconnect',
      buildAgentReconnectedContainer(payload.agentName),
      {
        allowAllWhenNoTriggers: true,
        defaultWhenRuleMissing: true,
        skipThreshold: true,
      },
    );
  }

  async handleAuthAbuseEvent(payload: event.AuthAbuseEventPayload) {
    await this.dispatchContainerForEvent('auth-abuse', buildAuthAbuseContainer(payload), {
      allowAllWhenNoTriggers: true,
      defaultWhenRuleMissing: true,
      skipThreshold: true,
    });
  }

  async handleContainerResourceThreshold(payload: event.ContainerResourceThresholdEventPayload) {
    await this.dispatchContainerForEvent(
      'container-resource-threshold',
      withNotificationEvent(payload.container, resourceNotification(payload)),
      {
        notificationTriggersOnly: true,
        allowAllWhenNoTriggers: true,
        defaultWhenRuleMissing: false,
        skipThreshold: true,
      },
    );
  }

  async handleGpuThresholdEvent(payload: event.GpuThresholdEventPayload) {
    await this.dispatchContainerForEvent('gpu-threshold', buildGpuThresholdContainer(payload), {
      allowAllWhenNoTriggers: true,
      defaultWhenRuleMissing: true,
      skipThreshold: true,
    });
  }

  async handleAgentVersionMismatchEvent(payload: event.AgentVersionMismatchEventPayload) {
    await this.dispatchContainerForEvent(
      'agent-version-mismatch',
      buildAgentVersionMismatchContainer(payload),
      {
        allowAllWhenNoTriggers: true,
        defaultWhenRuleMissing: true,
        skipThreshold: true,
      },
    );
  }

  async handleContainerHealthTransitionEvent(payload: event.ContainerHealthTransitionEventPayload) {
    const container = payload.container || this.findContainerByBusinessId(payload.containerName);
    const notificationContainer = container
      ? withNotificationEvent(container, {
          kind: 'container-unhealthy',
          previousHealth: payload.previousHealth,
        })
      : undefined;

    await this.dispatchContainerForEvent('container-unhealthy', notificationContainer, {
      allowAllWhenNoTriggers: true,
      defaultWhenRuleMissing: true,
      skipThreshold: true,
    });
  }

  /**
   * Auto-heal gave up on a container. The executor emits this once per episode, so there is
   * no dedup here. The payload carries no container snapshot, so look it up by id first.
   */
  async handleAutohealGaveUpEvent(payload: event.AutohealGaveUpEventPayload) {
    const container =
      this.findContainerById(payload.containerId) ||
      this.findContainerByBusinessId(payload.containerName);
    const notificationContainer = container
      ? withNotificationEvent(container, {
          kind: 'autoheal-gave-up',
          attempts: payload.attempts,
          lastStatus: payload.lastStatus,
        })
      : undefined;

    await this.dispatchContainerForEvent('autoheal-gave-up', notificationContainer, {
      allowAllWhenNoTriggers: true,
      defaultWhenRuleMissing: true,
      skipThreshold: true,
      notificationTriggersOnly: true,
    });
  }

  /** A health check rolled a container back and the previous version is running again. */
  async handleContainerRolledBackEvent(payload: event.ContainerRolledBackEventPayload) {
    await this.dispatchContainerRollbackEvent(payload, false);
  }

  /** A health-check rollback did not complete; the container may still run the new version. */
  async handleContainerRollbackFailedEvent(payload: event.ContainerRollbackFailedEventPayload) {
    await this.dispatchContainerRollbackEvent(payload, true);
  }

  /**
   * Both rollback outcomes share the `container-rolled-back` rule. The payload carries no
   * container snapshot, and a health-window rollback recreates the container under a new id,
   * so look it up by id first and by watcher and name second.
   */
  private async dispatchContainerRollbackEvent(
    payload: event.ContainerRollbackEventPayload,
    failed: boolean,
  ) {
    const container =
      this.findContainerById(payload.containerId) ||
      this.findContainerByBusinessId(`${payload.watcher}_${payload.containerName}`);
    const notificationContainer = container
      ? withNotificationEvent(container, {
          kind: 'container-rolled-back',
          failed,
          trigger: payload.trigger,
          reason: payload.reason,
          fromVersion: payload.fromVersion,
          toVersion: payload.toVersion,
        })
      : undefined;

    await this.dispatchContainerForEvent('container-rolled-back', notificationContainer, {
      allowAllWhenNoTriggers: true,
      defaultWhenRuleMissing: true,
      skipThreshold: true,
      notificationTriggersOnly: true,
    });
  }

  async handleContainerStateAlertEvent(payload: event.ContainerStateAlertEventPayload) {
    const container = payload.container || this.findContainerByBusinessId(payload.containerName);
    const notificationContainer = container
      ? withNotificationEvent(container, {
          kind: payload.kind,
          exitCode: payload.exitCode,
          reason: payload.reason,
          restartCount: payload.restartCount,
          windowSeconds: payload.windowSeconds,
        })
      : undefined;

    await this.dispatchContainerForEvent(payload.kind, notificationContainer, {
      allowAllWhenNoTriggers: true,
      defaultWhenRuleMissing: true,
      skipThreshold: true,
      notificationTriggersOnly: true,
    });
  }

  /**
   * Handle the maturity-cleared event: a previously maturity-suppressed
   * update has become applicable. Gating mirrors `update-available` (auto
   * mode via the registration gate, threshold, include/exclude + agent
   * filters, rollback exclusion, `once`) rather than the lifecycle-style
   * skipThreshold pattern — this notification is a specialization of "update
   * available", so a trigger that would never have announced this update
   * must not announce its maturity either.
   *
   * Symmetric dedup: records notification-history hashes for BOTH
   * `maturity-cleared` and `update-available` once delivery is actually
   * confirmed (`recordEventDeliverySuccess`, invoked from the optimistic
   * dispatch/batch-flush completion paths — never optimistically on mere
   * dispatch acceptance), so the generic update-available dispatch on the
   * next scan does not double-notify a successfully-delivered update, but a
   * failed delivery still gets a natural retry. Before firing, skips if
   * either kind was already recorded for the same result hash — covers the
   * race where the generic notification beat us (e.g. an agent-container
   * scan landing before the sweep).
   *
   * DR-60: the `maturity-cleared` half of that check used to be a bare
   * `hasAlreadyNotifiedForResult` read, with the matching write landing an
   * `await` later once delivery confirms — the same window
   * `reserveOnceNotificationSlot` exists to close for the `update-available`
   * simple path. Two overlapping evaluations of the same maturity-cleared
   * event (a cron scan and a manual recheck landing together, say) could both
   * read "not notified" and both dispatch. This now takes the same
   * reservation before dispatching. It cannot release it in a local
   * try/finally the way the simple path does, though: a dispatch can be
   * optimistic-and-detached (`dispatchToTriggerOptimistically`) or deferred to
   * a later batch flush, so this method's own call stack returns long before
   * the send actually settles. The reservation is released from wherever that
   * settlement is observed instead — `recordEventDeliverySuccess` on success,
   * `releaseEventDeliveryReservation` on failure — and released right here
   * only when nothing async is ever going to settle at all, i.e.
   * `dispatchContainerForEvent` returned false without queuing or sending
   * anything.
   */
  async handleMaturityGateClearedEvent(payload: event.MaturityGateClearedEventPayload) {
    const { container } = payload;

    if (
      container &&
      this.configuration.once &&
      this.hasAlreadyNotifiedForResult(container, 'update-available')
    ) {
      this.log.debug(
        `Skipping maturity-cleared notification for ${fullName(container)} (already notified for update-available)`,
      );
      this.recordSkip(container, 'once-already-sent');
      return;
    }

    let reservationToken: OnceReservationToken | undefined;
    if (container) {
      const token = this.reserveOnceNotificationSlot(container, 'maturity-cleared');
      if (!token) {
        this.log.debug(
          `Skipping maturity-cleared notification for ${fullName(container)} (already notified or in flight)`,
        );
        return;
      }
      reservationToken = token;
    }

    const notificationContainer = container
      ? withNotificationEvent(container, {
          kind: 'maturity-cleared',
          pendingSince: payload.pendingSince,
          minAgeDays: payload.minAgeDays,
          clockSource: payload.clockSource,
        })
      : undefined;

    let dispatched = false;
    try {
      dispatched = await this.dispatchContainerForEvent(
        'maturity-cleared',
        notificationContainer,
        {
          allowAllWhenNoTriggers: true,
          defaultWhenRuleMissing: true,
        },
        reservationToken,
      );
    } finally {
      if (!dispatched && container && reservationToken) {
        this.releaseOnceNotificationSlot(container, 'maturity-cleared', reservationToken);
      }
    }
  }

  /**
   * Handle the update-pending-approval event: an update candidate entered the approval queue.
   * The ledger row is the dedupe key (the reconciler only emits on row insert), so unlike
   * maturity-cleared there is no once-reservation to take here. Gating otherwise mirrors
   * `update-available`: threshold, include/exclude and the rule's trigger selection apply.
   */
  async handleApprovalPendingNotificationEvent(
    payload: event.ApprovalPendingNotificationEventPayload,
  ) {
    const { container } = payload;
    const notificationContainer = container
      ? withNotificationEvent(container, {
          kind: 'update-pending-approval',
          approvalId: payload.approvalId,
          approvalUrl: payload.approvalUrl,
          fromRef: payload.fromRef,
          toRef: payload.toRef,
        })
      : undefined;

    await this.dispatchContainerForEvent('update-pending-approval', notificationContainer, {
      allowAllWhenNoTriggers: true,
      defaultWhenRuleMissing: true,
    });
  }

  private warnIfDigestRoutingIsSuppressed(
    dispatchDecision: notificationStore.NotificationRuleDispatchDecision,
  ) {
    if (!Trigger.isDigestCapableMode(this.configuration.mode) || dispatchDecision.enabled) {
      return;
    }

    let message: string | undefined;
    if (dispatchDecision.reason === 'rule-disabled') {
      message =
        `Digest mode is configured for ${this.getId()}, but the update-available notification rule is disabled; ` +
        'no update-available events will be buffered until the rule is enabled.';
    } else if (dispatchDecision.reason === 'excluded-from-allow-list') {
      message =
        `Digest mode is configured for ${this.getId()}, but the update-available notification rule excludes this trigger; ` +
        'no update-available events will be buffered. Add this trigger to the rule or clear the rule trigger assignments to allow all notification triggers.';
    }

    if (!message) {
      return;
    }

    const warningKey = `update-available|${dispatchDecision.reason}|${this.getId()}`;
    if (this.notificationRuleWarningsSeen.has(warningKey)) {
      return;
    }
    this.notificationRuleWarningsSeen.add(warningKey);
    this.log.warn(message);
  }

  private hasAlreadyNotifiedForResult(
    container: Container,
    eventKind: notificationHistoryStore.NotificationEventKind,
  ): boolean {
    // Older versions seeded pending updates on restart. A notification hash
    // doesn't mean an update was enqueued, and a digest flush records one even
    // when the update is refused or later fails. Keep the in-flight reservation.
    if (this.isUpdateActionTrigger()) {
      if (eventKind === 'update-available') {
        return false;
      }
      if (eventKind === 'update-available-digest') {
        return this.isStagedCandidate(container);
      }
    }
    const containerId = typeof container?.id === 'string' ? container.id : undefined;
    if (!containerId) {
      // No stable id — fall back to permissive "not notified" so we don't
      // silently swallow legitimate events on degenerate records.
      return false;
    }
    const currentHash = notificationHistoryStore.computeResultHash(container);
    const lastHash = notificationHistoryStore.getLastNotifiedHash(
      this.getId(),
      containerId,
      eventKind,
    );
    return lastHash !== undefined && lastHash === currentHash;
  }

  /**
   * A staged candidate stays pending until Compose applies it, and staging it
   * again only repeats the gate, the operation and its audit entry. A later
   * failed or previewed attempt makes it eligible again.
   */
  private isStagedCandidate(container: Container): boolean {
    const latest = getOperationsByContainerIdentity(
      container.identityKey ?? deriveContainerIdentityKey(container),
    ).find((operation) => operation.status !== 'queued' && operation.status !== 'in-progress');
    return latest?.phase === 'staged' && latest.toVersion === container.updateKind?.remoteValue;
  }

  private recordNotifiedForResult(
    container: Container,
    eventKind: notificationHistoryStore.NotificationEventKind,
  ) {
    const containerId = typeof container?.id === 'string' ? container.id : undefined;
    if (!containerId) {
      return;
    }
    clearNotificationSkip(this.getId(), containerId);
    notificationHistoryStore.recordNotification(
      this.getId(),
      containerId,
      eventKind,
      notificationHistoryStore.computeResultHash(container),
    );
  }

  /**
   * Atomic check-and-reserve for the `once=true` history gate, used by the
   * simple, batch and digest update-available paths.
   * `hasAlreadyNotifiedForResult` is a pure read, and
   * the write (`recordNotifiedForResult`) only lands after the trigger's send
   * resolves, an `await` away. Two overlapping cron scans (#972) can both
   * evaluate the same first-seen candidate for the same trigger in that
   * window: both read "not notified yet" and both send, one every few hours
   * whenever a transient digest 429 happened to straddle the scans.
   *
   * This closes the window by adding the reservation key synchronously, in
   * the same call that does the "already notified" read, nothing can run
   * between those two statements in JS, so a second concurrent evaluation of
   * the exact same (trigger, container, event, result) sees the key already
   * held and is turned away here rather than racing the send. The caller
   * MUST release the reservation via `releaseOnceNotificationSlot` once this
   * evaluation is done, whether or not it actually sent, so a later
   * genuinely-new result (different resultHash) is never blocked by it.
   *
   * Owns the `once` gate itself: when `once` is false, returns true without
   * reserving anything, so every caller may call this unconditionally
   * instead of repeating an `if (!this.configuration.once) return true;`
   * guard first.
   *
   * DR-62: the truthy result is the reservation's token — either the literal
   * `true` for a permissive no-op (`once=false`, or no stable container id,
   * nothing was actually stored) or a unique `symbol` identifying the entry
   * this call stored in `inFlightOnceNotificationKeys`. The caller must pass
   * that exact token back to `releaseOnceNotificationSlot`; passing the key
   * alone is not enough to prove ownership, because this reservation's timer
   * can expire and a later, unrelated reservation can take the same key
   * before this one's caller gets around to releasing it.
   * @returns {OnceReservationToken | false} the reservation token if this
   * evaluation may proceed to send, `false` otherwise.
   */
  private reserveOnceNotificationSlot(
    container: Container,
    eventKind: notificationHistoryStore.NotificationEventKind,
  ): OnceReservationToken | false {
    // once=false never dedups, so there is nothing to reserve.
    if (!this.configuration.once) {
      return true;
    }
    if (this.hasAlreadyNotifiedForResult(container, eventKind)) {
      this.recordSkip(container, 'once-already-sent');
      return false;
    }
    const containerId = typeof container?.id === 'string' ? container.id : undefined;
    if (!containerId) {
      // No stable id to key a reservation on, same permissive fallback as
      // hasAlreadyNotifiedForResult; nothing to dedup against.
      return true;
    }
    const key = `${this.getId()}::${containerId}::${eventKind}::${notificationHistoryStore.computeResultHash(container)}`;
    if (this.inFlightOnceNotificationKeys.has(key)) {
      this.recordSkip(container, 'once-already-sent', 'in flight');
      return false;
    }
    const token: OnceReservationToken = Symbol(key);
    const reservationTtlMs =
      event.getHandlerTimeoutMs() * Trigger.ONCE_NOTIFICATION_RESERVATION_TTL_MULTIPLIER;
    const expiryTimer = setTimeout(() => {
      // DR-62: only delete the entry this timer itself armed. If the entry's
      // token no longer matches, this reservation was already released (and
      // possibly replaced by a newer reservation for the same key) — deleting
      // unconditionally here would drop that newer reservation instead.
      const entry = this.inFlightOnceNotificationKeys.get(key);
      if (entry?.token !== token) {
        return;
      }
      this.inFlightOnceNotificationKeys.delete(key);
      this.log.warn(
        `Once-notification reservation for ${key} was never released after ${reservationTtlMs}ms; releasing it. The handler that reserved it may be hung.`,
      );
    }, reservationTtlMs);
    expiryTimer.unref();
    this.inFlightOnceNotificationKeys.set(key, { token, timer: expiryTimer });
    return token;
  }

  /**
   * Release a reservation taken by `reserveOnceNotificationSlot`. Safe to
   * call even when no reservation was taken (e.g. `once=false`, or no stable
   * container id) -- it returns before hashing under `once=false`, and
   * deleting an absent key is otherwise a no-op.
   *
   * DR-62: `reservationToken` must be the exact value `reserveOnceNotificationSlot`
   * returned to this caller. The entry is only cleared when its stored token
   * matches — if the original reservation already expired and a different
   * evaluation has since reserved the same key, this call leaves that other
   * reservation alone instead of clearing it out from under its owner.
   */
  private releaseOnceNotificationSlot(
    container: Container,
    eventKind: notificationHistoryStore.NotificationEventKind,
    reservationToken: OnceReservationToken,
  ): void {
    // once=false never reserves, so there is nothing to release and no
    // reason to hash the container.
    if (!this.configuration.once) {
      return;
    }
    const containerId = typeof container?.id === 'string' ? container.id : undefined;
    if (!containerId) {
      return;
    }
    const key = `${this.getId()}::${containerId}::${eventKind}::${notificationHistoryStore.computeResultHash(container)}`;
    const entry = this.inFlightOnceNotificationKeys.get(key);
    if (!entry || entry.token !== reservationToken) {
      return;
    }
    clearTimeout(entry.timer);
    this.inFlightOnceNotificationKeys.delete(key);
  }

  /**
   * Seed notification history from the persisted container store on init so
   * that containers already showing `updateAvailable=true` before this trigger
   * came online are NOT re-notified on the first scan cycle after a restart
   * or config change. If the store already holds a history entry for the
   * (trigger, container, event) tuple, it wins — seed only fills gaps.
   */
  private seedNotificationHistoryFromStore() {
    if (!this.configuration.once) {
      return;
    }
    const triggerId = this.getId();
    // Only seed the simple/batch channel. The digest channel must NOT be
    // seeded from store state: an entry in `update-available-digest` history
    // semantically means "a digest email was sent for this hash", and seeding
    // it conflates "update existed in store at startup" with "digest sent".
    // That false equivalence caused #282 on rc.9 — a container that was never
    // digested would be suppressed because its store hash matched the seeded
    // history hash, leaving the morning cron with an empty buffer. The digest
    // channel is populated exclusively by `flushUpdateDigestBuffer` after a
    // successful send; the first cron after startup therefore sends a
    // catch-up digest of everything in the buffer, which matches the
    // "periodic summary" semantics of digest mode.
    const kindsToSeed: notificationHistoryStore.NotificationEventKind[] =
      this.isUpdateActionTrigger() ? [] : ['update-available'];
    if (Trigger.isSecurityDigestCapableMode(this.configuration.securitymode)) {
      kindsToSeed.push('security-alert-digest');
    }
    let seeded = 0;
    for (const rawContainer of storeContainer.getContainersRaw()) {
      const container = rawContainer as Container;
      if (!container.updateAvailable) {
        continue;
      }
      const containerId = typeof container.id === 'string' ? container.id : undefined;
      if (!containerId) {
        continue;
      }
      const resultHash = notificationHistoryStore.computeResultHash(container);
      const notifiedAt = container.updateDetectedAt ?? new Date().toISOString();
      for (const kind of kindsToSeed) {
        const existing = notificationHistoryStore.getLastNotifiedHash(triggerId, containerId, kind);
        if (existing !== undefined) {
          continue;
        }
        notificationHistoryStore.recordNotification(
          triggerId,
          containerId,
          kind,
          resultHash,
          notifiedAt,
        );
        seeded += 1;
      }
    }
    if (seeded > 0) {
      this.log.debug(
        `Seeded notification history with ${seeded} pre-existing update-available entr${seeded === 1 ? 'y' : 'ies'}`,
      );
    }
  }

  /**
   * Re-populate `recentlyAppliedContainerKeys` from persisted store state after
   * a controller restart (restart-amnesia guard, #408).
   *
   * A successful update writes a `succeeded` operation row to the store. If the
   * controller restarts before the watcher's next scan sets `updateAvailable=false`,
   * the in-memory suppression set is empty and the first scan fires a spurious
   * "update available" notification for the already-updated container. Seeding
   * the set from recent succeeded operations closes the amnesia window.
   *
   * Key derivation mirrors `handleContainerUpdateAppliedEvent` exactly:
   *   - ID key: `getContainerNotificationKey(container) ?? containerName`
   *   - Name key: `fullName(container)` when the container snapshot has a
   *     non-empty `watcher` string (and differs from the ID key).
   *
   * Both keys are required so post-recreate containers (which arrive with a NEW
   * Docker ID) match the name-keyed entry when the ID-keyed one misses.
   *
   * The `liftSuppressionIfConfirmed` path clears these seeded keys exactly as it
   * would clear in-process entries — no special handling needed.
   *
   * Operations with no usable container identity (no container snapshot and no
   * non-empty containerName) are skipped.
   */
  private seedRecentApplicationSuppressionFromStore(): void {
    const ops = listRecentSucceededOperations(RECENT_APPLICATION_SEED_WINDOW_MS);
    let seeded = 0;
    for (const op of ops) {
      // A dry run or a staged write replaced nothing. Only an update action, which would
      // otherwise repeat it, holds that candidate back.
      if ((op.phase === 'dryrun' || op.phase === 'staged') && !this.isUpdateActionTrigger()) {
        continue;
      }
      const { container, containerName } = op;
      const idKey = this.resolveRecentApplicationKey(container, containerName);
      if (!idKey) {
        continue;
      }
      this.recentlyAppliedContainerKeys.set(idKey, Date.now());
      // Also add the name key — matches handleContainerUpdateAppliedEvent exactly.
      const nameKey = getContainerNameKey(container);
      if (nameKey && nameKey !== idKey) {
        this.recentlyAppliedContainerKeys.set(nameKey, Date.now());
      }
      seeded += 1;
    }
    if (seeded > 0) {
      this.log.debug(
        `Seeded recently-applied suppression set with ${seeded} persisted succeeded operation${seeded === 1 ? '' : 's'} (restart-amnesia guard #408)`,
      );
    }
  }

  /**
   * Derive the primary notification key for a recently-applied store operation.
   *
   * Extracted as a private helper so `seedRecentApplicationSuppressionFromStore`
   * and any future callers use an identical derivation path, preventing the two
   * from silently diverging.
   *
   * Mirrors `handleContainerUpdateAppliedEvent`:
   *   - prefer `getContainerNotificationKey(container)` (container.id when set,
   *     else `watcher_name` fullName when watcher+name are present)
   *   - fall back to the raw `containerName` string on the operation row
   *   - return `undefined` when neither yields a non-empty value
   */
  private resolveRecentApplicationKey(
    container: Container | undefined,
    containerName: string,
  ): string | undefined {
    const keyFromContainer = getContainerNotificationKey(container);
    const key = keyFromContainer ?? (containerName !== '' ? containerName : undefined);
    return key;
  }

  /**
   * Sweep `recentlyAppliedContainerKeys` and delete any entries that were added
   * more than `RECENT_APPLICATION_SEED_WINDOW_MS` ago. Called lazily on every
   * add and every lookup so no background timer is required.
   */
  private pruneExpiredRecentApplicationKeys(): void {
    const now = Date.now();
    for (const [k, addedAt] of this.recentlyAppliedContainerKeys) {
      if (now - addedAt > RECENT_APPLICATION_SEED_WINDOW_MS) {
        this.recentlyAppliedContainerKeys.delete(k);
      }
    }
  }

  /**
   * Check whether a container is suppressed by the recently-applied guard (#408).
   *
   * Called by all three `shouldHandle*ContainerReport` methods. Returns `true`
   * when the container's notification key is in `recentlyAppliedContainerKeys`,
   * meaning an update was just applied and the watcher has not yet confirmed the
   * post-update state (`updateAvailable=false`). The `suppressLogContext` string
   * is embedded in the debug log so each call site retains its distinct message.
   *
   * **Does NOT lift the suppression key** — that is the responsibility of the
   * callers that observe `updateAvailable=false` reports:
   *   - `shouldHandleSimpleContainerReport` (via `liftSuppressionIfConfirmed`)
   *   - `handleContainerReportDigest` (direct, before delegating here)
   *   - `handleContainerReports` (direct loop, batch path)
   */
  private isSuppressedByRecentApplication(
    container: Container,
    suppressLogContext: string,
  ): boolean {
    // Prune stale entries lazily before every lookup.
    this.pruneExpiredRecentApplicationKeys();

    const primaryKey = getContainerNotificationKey(container) || fullName(container);
    // After a docker/dockercompose recreate the watcher reports the container
    // with a NEW Docker ID. The primary key resolves to that new ID, which was
    // never added to the suppression map — only the OLD ID and the name-key were.
    // So we must also probe the name-based key when the primary probe misses.
    const nameKey = getContainerNameKey(container);

    const matchedKey = this.recentlyAppliedContainerKeys.has(primaryKey)
      ? primaryKey
      : nameKey && this.recentlyAppliedContainerKeys.has(nameKey)
        ? nameKey
        : undefined;

    if (!matchedKey) {
      return false;
    }
    this.log.debug(
      `${suppressLogContext} ${matchedKey}: update just applied, waiting for watcher confirmation`,
    );
    this.recordSkip(container, 'recently-applied');
    return true;
  }

  /**
   * Lift the recently-applied suppression key for a container when the watcher
   * has confirmed the post-update state (`updateAvailable=false`).
   *
   * Called by paths that observe `updateAvailable=false` reports — currently:
   *   - `shouldHandleSimpleContainerReport` (simple mode)
   *   - `handleContainerReportDigest` (digest mode, before calling
   *     `shouldHandleDigestContainerReport`)
   *   - `handleContainerReports` (batch mode loop)
   *
   * The `liftLogContext` string is embedded in the debug log so each call site
   * retains its distinct message.
   */
  private liftSuppressionIfConfirmed(container: Container, liftLogContext: string): void {
    const key = getContainerNotificationKey(container) || fullName(container);
    // Also derive the name-based key so post-recreate containers (which arrive
    // with a NEW Docker ID that was never added to the set) still clear the
    // name-keyed suppression entry that was paired with the old ID on insert.
    const nameKey = getContainerNameKey(container);

    const hasIdKey = this.recentlyAppliedContainerKeys.has(key);
    const hasNameKey =
      // Stryker disable next-line ConditionalExpression: Map.has(undefined) is false, the same answer the guard gives
      nameKey !== undefined && this.recentlyAppliedContainerKeys.has(nameKey);

    if (hasIdKey) {
      this.recentlyAppliedContainerKeys.delete(key);
      this.log.debug(`Cleared ${key} from recently-applied suppression set (${liftLogContext})`);
    }
    if (hasNameKey && nameKey !== key) {
      this.recentlyAppliedContainerKeys.delete(nameKey!);
      this.log.debug(
        `Cleared name-key ${nameKey} from recently-applied suppression set (${liftLogContext})`,
      );
    }
  }

  private shouldHandleSimpleContainerReport(
    containerReport: ContainerReport,
  ): OnceReservationToken | false {
    const { container } = containerReport;

    if (!container.updateAvailable) {
      // Watcher confirmed post-update state: lift the recently-applied
      // suppression so future real updates can notify again.
      this.liftSuppressionIfConfirmed(container, 'update confirmed');
      return false;
    }

    // Suppress the spurious "update available" that fires between
    // handleContainerUpdateAppliedEvent (which clears history and re-opens the
    // `once` gate) and the watcher's next scan that sets updateAvailable=false.
    // Without this guard, a concurrent report still carrying updateAvailable=true
    // passes the `once` check and fires a duplicate notification (#408).
    if (this.isSuppressedByRecentApplication(container, 'Suppressing update-available for')) {
      return false;
    }

    // Reserve, not just check: closes the race documented on
    // reserveOnceNotificationSlot() where two overlapping scans both read
    // "not notified yet" for the same candidate (#972). The caller
    // (handleContainerReport) releases this in a finally once the
    // evaluation is done.
    return this.reserveOnceNotificationSlot(container, 'update-available');
  }

  private shouldHandleDigestContainerReport(
    containerReport: ContainerReport,
    eventKind: DigestEventKind = 'update-available-digest',
  ): OnceReservationToken | false {
    if (!containerReport.container.updateAvailable) {
      // The caller (handleContainerReportDigest) handles the lift before
      // invoking this method — no lift here so the concerns stay separated.
      return false;
    }

    // Mirror the simple-path guard (#408): suppress the spurious
    // "update available" that arrives between
    // handleContainerUpdateAppliedEvent (which clears history and re-opens the
    // `once` gate) and the watcher's next scan that sets updateAvailable=false.
    // Without this guard a concurrent digest report still carrying
    // updateAvailable=true passes the `once` check and re-buffers the container
    // for a spurious digest notification.
    if (
      this.isSuppressedByRecentApplication(
        containerReport.container,
        'Suppressing digest buffer for',
      )
    ) {
      return false;
    }

    // Reserve, not just check (#972): the digest send records history only
    // after `flushUpdateDigestBuffer` awaits `triggerBatch()`, so a report
    // arriving mid-flush used to read "not digested yet", replace the buffer
    // entry behind the send, and get the same result sent again on the next
    // flush. `handleContainerReportDigest` releases the reservation it took,
    // in its finally; the flush holds its own across the send.
    return this.reserveOnceNotificationSlot(containerReport.container, eventKind);
  }

  private getContainerLogger(container: Container): Component['log'] {
    return (
      this.log.child({
        container: fullName(container),
      }) || this.log
    );
  }

  private getSimpleModeThreshold() {
    return (this.configuration.threshold ?? 'all').toLowerCase();
  }

  private hasNotificationGroup(): boolean {
    return this.getCategory() === 'notification' && this.configuration.group !== undefined;
  }

  private getCurrentNotificationContainers(
    containers = storeContainer
      .getContainersRaw()
      .map((container) => storeContainer.cloneContainer(container)),
  ): (container: Container) => Container | null | undefined {
    if (this.hasNotificationGroup()) return createNotificationContainerLookup(containers);
    const current = new Map(
      containers.map(
        (container) =>
          [getContainerNotificationKey(container) || fullName(container), container] as const,
      ),
    );
    return (container) =>
      current.get(getContainerNotificationKey(container) || fullName(container));
  }

  private isGroupRoutedNotificationEligible(
    container: Container | null | undefined,
    ruleId: NotificationRuleId,
    skipThreshold = false,
  ): boolean {
    return (
      !this.hasNotificationGroup() ||
      !!(
        container &&
        this.getMustTriggerDecision(container).allowed &&
        (skipThreshold || Trigger.isThresholdReached(container, this.getSimpleModeThreshold())) &&
        this.isTriggerEnabledForRule(ruleId, {
          allowAllWhenNoTriggers: true,
          defaultWhenRuleMissing: true,
        })
      )
    );
  }

  private getMustTriggerDecision(containerResult: Container) {
    if (Trigger.isRollbackContainer(containerResult)) {
      return {
        allowed: false,
        reason: 'rollback-container',
      };
    }
    // A synthetic container from a file watcher has nothing running to act on, so only
    // notification triggers may fire for it.
    if (this.getCategory() === 'action' && isFileSourcedContainer(containerResult)) {
      return {
        allowed: false,
        reason: 'file-sourced container is notification-only',
      };
    }
    if (this.agent && this.agent !== containerResult.agent) {
      return {
        allowed: false,
        reason: `agent mismatch expected=${this.agent} actual=${containerResult.agent ?? '<none>'}`,
      };
    }
    if (this.strictAgentMatch && this.agent !== containerResult.agent) {
      return {
        allowed: false,
        reason: `strict agent mismatch expected=${this.agent ?? '<none>'} actual=${containerResult.agent ?? '<none>'}`,
      };
    }

    const category = this.getCategory();
    if (
      this.hasNotificationGroup() &&
      getContainerGroup(containerResult) !== this.configuration.group
    ) {
      return { allowed: false, reason: 'notification group mismatch' };
    }

    // Update-action triggers (docker/dockercompose/portainer) route auto-dispatch
    // eligibility entirely through the action-policy resolver's hybrid
    // specificity walk (spec-6.0.1-action-policy.md) instead of the plain
    // include/exclude check below. This is a deliberate REPLACEMENT, not an
    // addition, for two reasons:
    //   1. `onauto` access can be granted by a `dd.action.auto` label alone
    //      (no `dd.action.include` needed) — the plain include/exclude check
    //      below has no concept of the auto-label list, so a container
    //      relying on auto-only access would be rejected here before ever
    //      reaching the resolver.
    //   2. The resolver distinguishes 'manual' from 'auto' state (`onauto`
    //      access via include-only, with no matching auto label, resolves to
    //      'manual' — eligible for admission but not for unattended
    //      dispatch). The plain include/exclude check only has a binary
    //      included/excluded concept and cannot express that distinction, so
    //      routing through it would let an include-only `onauto` container
    //      auto-fire, which is exactly the bug this slice closes.
    // Command triggers are `category === 'action'` but NOT update-action
    // triggers (`isUpdateActionTrigger()` is false for them — see
    // `UPDATE_ACTION_TRIGGER_TYPES`), so they fall through to the unchanged
    // plain include/exclude path below, preserving today's behavior exactly.
    if (
      // Stryker disable next-line ConditionalExpression: every update-action type is also an action type (UPDATE_ACTION_TRIGGER_TYPES is a subset of ACTION_TRIGGER_TYPES), so the second operand implies the first
      category === 'action' &&
      this.isUpdateActionTrigger()
    ) {
      // A locally built image is never replaced by a pulled registry image. Command
      // triggers skip this branch, which is how a user wires a rebuild.
      if (isLocalBuildContainer(containerResult)) {
        return {
          allowed: false,
          reason: 'locally built image: base image updates are notification-only',
        };
      }
      if (!this.isActionPolicyDispatchWinner(containerResult)) {
        return {
          allowed: false,
          reason: 'action policy resolver did not select this trigger for automatic dispatch',
        };
      }
      return {
        allowed: true,
      };
    }

    // A group's exclusion list reaches exactly what dd.action.exclude reaches: this plain
    // path serves the command triggers, and notification triggers never read it.
    const groupExcludes =
      category === 'action'
        ? getGroupExcludeEntries(containerResult).filter((entry) =>
            this.isTriggerExcluded(containerResult, entry),
          )
        : [];
    if (groupExcludes.length > 0) {
      return {
        allowed: false,
        reason: `group policy '${(containerResult.groupPolicy as NonNullable<Container['groupPolicy']>).group}' excludes this trigger (${groupExcludes.join(',')}), triggerInclude=${containerResult.actionTriggerInclude ?? '<none>'}`,
      };
    }

    const { include: triggerInclude, exclude: triggerExclude } =
      getContainerTriggerFiltersForCategory(containerResult, category);
    const included = this.isTriggerIncluded(containerResult, triggerInclude);
    const excluded = this.isTriggerExcluded(containerResult, triggerExclude);

    if (!included || excluded) {
      return {
        allowed: false,
        reason: `category=${category}, triggerInclude=${triggerInclude ?? '<none>'}, triggerExclude=${triggerExclude ?? '<none>'}, included=${included}, excluded=${excluded}`,
      };
    }

    return {
      allowed: true,
    };
  }

  private isPureBatchMode() {
    return Trigger.normalizeMode(this.configuration.mode) === 'batch';
  }

  private shouldDispatchUpdateAvailableContainer(container: Container) {
    if (!container.updateAvailable) {
      return false;
    }
    if (!Trigger.isThresholdReached(container, this.getSimpleModeThreshold())) {
      // Same wording as the simple path so one grep finds both.
      this.getContainerLogger(container).debug(
        `Threshold not reached => ignore (threshold=${this.getSimpleModeThreshold()}, updateKind=${container.updateKind?.kind ?? 'unknown'}, semverDiff=${container.updateKind?.semverDiff ?? 'unknown'})`,
      );
      this.recordSkip(container, 'threshold-not-met', `threshold=${this.getSimpleModeThreshold()}`);
      return false;
    }
    const mustTriggerDecision = this.getMustTriggerDecision(container);
    if (!mustTriggerDecision.allowed) {
      this.getContainerLogger(container).debug(
        `Trigger conditions not met => ignore (${mustTriggerDecision.reason})`,
      );
      this.recordSkip(container, 'trigger-excluded', mustTriggerDecision.reason);
      return false;
    }
    return true;
  }

  private shouldHandleBatchContainerReport(
    containerReport: ContainerReport,
  ): OnceReservationToken | false {
    if (!this.shouldDispatchUpdateAvailableContainer(containerReport.container)) {
      return false;
    }
    // Mirror the simple/digest guard (#408): suppress the spurious
    // "update available" that fires between handleContainerUpdateAppliedEvent
    // (which clears history and re-opens the `once` gate) and the watcher's next
    // scan that sets updateAvailable=false. Without this guard a concurrent batch
    // report still carrying updateAvailable=true re-notifies right after a
    // successful update.
    // Note: `!updateAvailable` is pre-filtered by shouldDispatchUpdateAvailableContainer,
    // so this method never sees it; the lift for batch confirmations lives in the
    // handleContainerReports loop that iterates all reports (including !updateAvailable ones).
    if (
      this.isSuppressedByRecentApplication(
        containerReport.container,
        'Suppressing batch update-available for',
      )
    ) {
      return false;
    }
    // Reserve, not just check (#972): the batch send records history only
    // after `triggerBatch()` resolves, so a manual scan overlapping a cron
    // scan used to read "not notified yet" for the same candidate in both
    // and send it twice. `handleContainerReports` releases every reservation
    // it took, in its finally.
    return this.reserveOnceNotificationSlot(containerReport.container, 'update-available');
  }

  private getBatchRetryContainers(containerReports: ContainerReport[]) {
    if (!this.isPureBatchMode() || this.batchRetryBuffer.size === 0) {
      return [];
    }

    const now = Date.now();
    this.pruneBatchRetryBuffer(now);

    const currentReports = this.getCurrentNotificationContainers(
      containerReports.map((report) => report.container),
    );
    const currentContainers = this.getCurrentNotificationContainers();

    for (const [containerName, bufferedContainer] of Array.from(this.batchRetryBuffer.entries())) {
      const reportContainer = currentReports(bufferedContainer);
      const currentContainer =
        reportContainer === undefined
          ? this.selectCurrentUpdateCandidate(currentContainers(bufferedContainer))
          : reportContainer;

      if (!currentContainer || !this.shouldDispatchUpdateAvailableContainer(currentContainer)) {
        if (this.batchRetryBuffer.get(containerName) === bufferedContainer) {
          this.batchRetryBufferStore.delete(containerName);
        }
        continue;
      }

      // Skip containers that are suppressed by the recently-applied guard (#408):
      // a batch retry must not bypass the same suppression that shouldHandleBatchContainerReport
      // enforces for newly-arriving reports. Without this check, a container whose update
      // was just applied can slip through via the retry buffer before the watcher confirms
      // updateAvailable=false. Evict from the retry buffer as well — a notification for an
      // update that was just applied does not need to be retried.
      if (this.isSuppressedByRecentApplication(currentContainer, 'Suppressing batch retry for')) {
        // c8 ignore next: defensive guard mirrors the identical check in the eligibility branch above
        /* c8 ignore next */
        if (this.batchRetryBuffer.get(containerName) === bufferedContainer) {
          this.batchRetryBufferStore.delete(containerName);
        }
        continue;
      }

      const currentKey =
        getContainerNotificationKey(currentContainer) || fullName(currentContainer);
      if (currentKey !== containerName) this.batchRetryBufferStore.delete(containerName);
      this.batchRetryBufferStore.set(currentKey, currentContainer, now);
    }

    return Array.from(this.batchRetryBuffer.values());
  }

  private recordBatchDeliveryFailure(containers: Container[], errorMessage: string) {
    const timestamp = new Date().toISOString();

    for (const container of containers) {
      auditStore.insertAudit({
        id: '',
        timestamp,
        action: 'notification-delivery-failed',
        containerName: fullName(container),
        containerImage: container.image?.name,
        fromVersion: container.updateKind?.localValue,
        toVersion: container.updateKind?.remoteValue,
        triggerName: this.getId(),
        status: 'error',
        details: errorMessage,
      });
    }
  }

  private emitAutoUpdateBlockedAuditOnTransition(
    container: Container,
    reason: string,
    message: string,
  ) {
    const containerKey = getContainerNotificationKey(container) || fullName(container);
    const seenKey = `${containerKey}|${reason}`;

    if (!this.autoUpdateBlockedTracker.markOnce(seenKey)) {
      return;
    }

    auditStore.insertAudit({
      id: '',
      timestamp: new Date().toISOString(),
      action: 'auto-update-blocked',
      containerName: fullName(container),
      containerImage: container.image?.name,
      triggerName: this.getId(),
      status: 'info',
      details: `${reason}: ${message}`,
    });
  }

  private clearAutoUpdateBlockedForContainerKey(containerKey: string) {
    this.autoUpdateBlockedTracker.clearByPrefix(`${containerKey}|`);
  }

  private async runUpdateAvailableSimpleTrigger(
    container: Container,
    logContainer: Component['log'],
  ) {
    if (!Trigger.isThresholdReached(container, this.getSimpleModeThreshold())) {
      logContainer.debug(
        `Threshold not reached => ignore (threshold=${this.getSimpleModeThreshold()}, updateKind=${container.updateKind?.kind ?? 'unknown'}, semverDiff=${container.updateKind?.semverDiff ?? 'unknown'})`,
      );
      this.recordSkip(container, 'threshold-not-met', `threshold=${this.getSimpleModeThreshold()}`);
      return;
    }

    const mustTriggerDecision = this.getMustTriggerDecision(container);
    if (!mustTriggerDecision.allowed) {
      logContainer.debug(`Trigger conditions not met => ignore (${mustTriggerDecision.reason})`);
      this.recordSkip(container, 'trigger-excluded', mustTriggerDecision.reason);
      return;
    }

    logContainer.debug('Run');
    if (this.isAutomaticActionDispatchBlocked()) {
      logContainer.debug('Global update mode does not allow automatic actions => ignore');
      return;
    }
    if (this.isAutomaticActionDispatchBlockedFor(container)) {
      logContainer.debug('Group policy update mode does not allow automatic actions => ignore');
      return;
    }
    // Every action-category trigger is held back by the window, not only the ones that run
    // the Docker update lifecycle. A `command` action runs an arbitrary shell command the
    // operator attached to an update, which is exactly the kind of unattended work a window
    // exists to confine to a slot; under the install scope the scan no longer holds it back
    // indirectly, so this gate is the only thing that does. Notification triggers are
    // unaffected: the window has never gated what drydock says, only what it does.
    if (this.getCategory() === 'action' && this.deferAutoUpdateForMaintenanceWindow(container)) {
      logContainer.debug(
        'Outside maintenance window, deferring auto update until the window opens',
      );
      return;
    }
    if (this.isUpdateActionTrigger()) {
      const accepted = await enqueueContainerUpdate(container, {
        trigger: this as unknown as {
          type: string;
          trigger: (container: Container, runtimeContext?: unknown) => Promise<unknown>;
        },
        source: 'automatic',
      });
      dispatchAccepted([accepted]);
      return;
    }

    const result = await this.trigger(container);
    if (this.configuration.resolvenotifications && result) {
      this.notificationResults.set(
        getContainerNotificationKey(container) || fullName(container),
        result,
      );
    }
    this.recordNotifiedForResult(container, 'update-available');
  }

  private handleUpdateAvailableSimpleTriggerError(
    error: unknown,
    container: Container,
    logContainer: Component['log'],
  ) {
    if (error instanceof UpdateRequestError) {
      logContainer.debug(`Skipped auto update (${error.message})`);
      this.emitAutoUpdateBlockedAuditOnTransition(container, 'admission-blocked', error.message);
      return;
    }

    const errorMessage = Trigger.getErrorMessage(error);
    if (this.shouldSuppressAutoTriggerError('update-available', container, errorMessage)) {
      logContainer.debug(`Suppressed repeated error (${errorMessage})`);
    } else {
      logContainer.warn(`Error (${errorMessage})`);
    }
    logContainer.debug(error);
  }

  private incrementTriggerCounter(status: 'success' | 'error') {
    getTriggerCounter()?.inc({
      type: this.type,
      name: this.name,
      status,
    });
  }

  /**
   * `noupdates` heartbeat. Runs on the watcher snapshot, which Docker.watch() emits once per
   * full scan that enumerated every container cleanly (never for a partial or errored
   * enumeration, never for a pending-discoveries slice).
   *
   * Sends one message when, among the containers this trigger would act on (include/exclude
   * labels, agent, rollback rules), none has an error and none has an update that reaches the
   * trigger threshold. A container with an error means the registry check did not complete, so
   * "no updates" would be a false all-clear and nothing is sent. An update the trigger already
   * notified about (`once`) still counts as an update, so the heartbeat stays quiet then too.
   * This handler must never reject: emitOrderedHandlers awaits it ahead of later handlers.
   */
  private async handleNoUpdatesWatcherCycle(
    payload: event.WatcherSnapshotEventPayload,
  ): Promise<void> {
    try {
      if (!this.getUpdateAvailableAutoTriggerDispatchDecision().enabled) {
        return;
      }
      const threshold = this.getSimpleModeThreshold();
      const scoped = payload.containers
        .map(
          (container) =>
            this.withSeparateUpdateType(
              // Stryker disable next-line BooleanLiteral: only report.container is read downstream, `changed` is dropped by `.container`
              Trigger.withCurrentGroupPolicy({ container, changed: false }),
            ).container,
        )
        .filter((container) => this.getMustTriggerDecision(container).allowed);
      if (scoped.some((container) => container.error)) {
        this.log.debug(
          // Stryker disable next-line StringLiteral: debug log text only
          `Watcher ${payload.watcher.name} cycle had container errors => skip no-updates notification`,
        );
        return;
      }
      if (
        scoped.some(
          (container) =>
            container.updateAvailable && Trigger.isThresholdReached(container, threshold),
        )
      ) {
        return;
      }
      const vars = {
        watcher: payload.watcher.name,
        type: payload.watcher.type,
        count: scoped.length,
      };
      let status: 'success' | 'error' = 'error';
      try {
        await this.triggerBatch(scoped, {
          title: renderTemplate(
            this.configuration.noupdatestitle ?? DEFAULT_NO_UPDATES_TITLE_TEMPLATE,
            vars,
          ),
          body: renderTemplate(
            this.configuration.noupdatesbody ?? DEFAULT_NO_UPDATES_BODY_TEMPLATE,
            vars,
          ),
        });
        status = 'success';
      } finally {
        this.incrementTriggerCounter(status);
      }
    } catch (e: unknown) {
      this.log.warn(
        `Failed to send the no-updates notification for ${payload.watcher.name} (${Trigger.getErrorMessage(e)})`,
      );
      this.log.debug(e);
    }
  }

  /**
   * Handle container report (simple mode).
   * @param containerReport
   * @returns {Promise<void>}
   */
  async handleContainerReport(emittedReport: ContainerReport) {
    // Strip Docker recreate alias prefixes before any trigger processing
    Trigger.canonicalizeReportName(emittedReport);
    const containerReport = this.withSeparateUpdateType(
      Trigger.withCurrentGroupPolicy(emittedReport),
    );

    // Confirmation cleanup must run regardless of the current global mode or
    // notification-rule routing. Otherwise an auto -> manual/notify -> auto
    // cycle can retain the recently-applied key forever and suppress the next
    // genuine update. shouldHandleSimpleContainerReport repeats this cleanup
    // on the normal auto-enabled path; liftSuppressionIfConfirmed is idempotent.
    if (!containerReport.container.updateAvailable) {
      this.liftSuppressionIfConfirmed(containerReport.container, 'update confirmed');
      this.clearSkip(containerReport.container);
    }

    if (this.isAutomaticActionDispatchBlocked()) {
      this.log.debug('Global update mode does not allow automatic actions => ignore');
      return;
    }
    if (this.isAutomaticActionDispatchBlockedFor(containerReport.container)) {
      this.log.debug(
        `Group policy update mode does not allow automatic actions for ${fullName(containerReport.container)} => ignore`,
      );
      return;
    }

    const dispatchDecision = this.getUpdateAvailableAutoTriggerDispatchDecision();
    if (!dispatchDecision.enabled) {
      this.log.debug(
        `Skipping update-available notification for ${fullName(containerReport.container)} (${dispatchDecision.reason})`,
      );
      if (containerReport.container.updateAvailable) {
        this.recordSkip(containerReport.container, 'rule-disabled', dispatchDecision.reason);
      }
      return;
    }

    // Filter on containers with update available that we haven't already notified for this exact result
    const reservationToken = this.shouldHandleSimpleContainerReport(containerReport);
    if (!reservationToken) {
      const alreadyNotified =
        containerReport.container.updateAvailable &&
        this.configuration.once === true &&
        this.hasAlreadyNotifiedForResult(containerReport.container, 'update-available');
      this.log.debug(
        `Skipping update-available notification for ${fullName(containerReport.container)} (once=${this.configuration.once ?? false}, updateAvailable=${containerReport.container.updateAvailable}, alreadyNotified=${alreadyNotified})`,
      );
      return;
    }

    const { container } = containerReport;
    const logContainer = this.getContainerLogger(container);
    let status: 'success' | 'error' = 'error';
    try {
      await this.runUpdateAvailableSimpleTrigger(container, logContainer);
      status = 'success';
    } catch (e: unknown) {
      this.handleUpdateAvailableSimpleTriggerError(e, container, logContainer);
    } finally {
      this.incrementTriggerCounter(status);
      // Release the reservation taken by shouldHandleSimpleContainerReport()
      // regardless of how this evaluation ended (sent, threshold/gate
      // declined without sending, or errored) so a later genuinely-new
      // result for this container is never blocked by it.
      this.releaseOnceNotificationSlot(container, 'update-available', reservationToken);
    }
  }

  /**
   * Handle container reports (batch mode).
   * @param containerReports
   * @returns {Promise<void>}
   */
  async handleContainerReports(emittedReports: ContainerReport[]) {
    // Strip Docker recreate alias prefixes before any trigger processing
    for (const report of emittedReports) {
      Trigger.canonicalizeReportName(report);
    }
    const containerReports = emittedReports.map((report) =>
      this.withSeparateUpdateType(Trigger.withCurrentGroupPolicy(report)),
    );

    // Mirror the simple/digest suppression-lift (#408): a watcher report
    // confirming updateAvailable=false means the post-update state has landed,
    // so lift the recently-applied guard. Pure batch mode registers no simple or
    // digest handler, so without this the suppression key would never clear and
    // the container's update-available notifications would be muted permanently.
    for (const report of containerReports) {
      if (!report.container.updateAvailable) {
        this.liftSuppressionIfConfirmed(report.container, 'batch update confirmed');
        this.clearSkip(report.container);
      }
    }

    // After the no-update cleanup above, as in simple mode: a disabled rule must still drop
    // the skip of a container whose update is gone.
    const batchDispatchDecision = this.getUpdateAvailableAutoTriggerDispatchDecision();
    if (!batchDispatchDecision.enabled) {
      for (const report of containerReports) {
        if (report.container.updateAvailable) {
          // Same wording as the simple path so one grep finds both.
          this.log.debug(
            `Skipping update-available notification for ${fullName(report.container)} (${batchDispatchDecision.reason})`,
          );
          this.recordSkip(report.container, 'rule-disabled', batchDispatchDecision.reason);
        }
      }
      return;
    }

    if (this.isAutomaticActionDispatchBlocked()) {
      this.log.debug('Global update mode does not allow automatic batch actions => ignore');
      return;
    }
    // Per report, after the global gate: a member whose group caps the mode never enters the
    // batch, so it is never reserved, sent or recorded as notified.
    const dispatchableReports = containerReports.filter((report) => {
      if (!this.isAutomaticActionDispatchBlockedFor(report.container)) {
        return true;
      }
      if (report.container.updateAvailable) {
        this.logGroupPolicyBatchHold(report.container);
      }
      return false;
    });

    // Filter on containers with update available and passing trigger threshold
    const containersToSendByBusinessId = new Map<string, Container>();
    // Tracked apart from containersToSendByBusinessId: that map is keyed by
    // business id, so two entries resolving to the same key leave only the
    // last one in the map even though both took a reservation, and releasing
    // from the map would strand the one it replaced. Each entry carries the
    // exact token its own reserve call returned, so the release loop below
    // frees only the reservation it actually holds (DR-62).
    const reservedContainers: Array<{ container: Container; token: OnceReservationToken }> = [];
    for (const retried of this.getBatchRetryContainers(containerReports)) {
      const container = withCurrentGroupPolicy(retried);
      // A retry is judged on the current container, so a group that has since capped the mode
      // holds it back without a reservation. It stays buffered, as it does under a global gate.
      if (this.isAutomaticActionDispatchBlockedFor(container)) {
        this.logGroupPolicyBatchHold(container);
        continue;
      }
      const businessId = getContainerNotificationKey(container) || fullName(container);
      // Retry entries skip the eligibility check - they already passed it when
      // they were first batched - but they take the same reservation, or two
      // overlapping batches both pull the same entry out of the retry buffer
      // and send it twice, which the reservation on the report path alone
      // does not stop. A reservation that fails then means this exact result
      // is already sent or already in flight elsewhere and the retry is
      // spent: drop it from this send and clear it, and a send that fails
      // again re-buffers it from the catch below. Under once=false
      // reserveOnceNotificationSlot() returns true without reserving, so a
      // container that legitimately re-sends a result it already delivered
      // is never read as "already sent" and dropped here.
      const token = this.reserveOnceNotificationSlot(container, 'update-available');
      if (!token) {
        this.batchRetryBufferStore.delete(businessId);
        continue;
      }
      reservedContainers.push({ container, token });
      containersToSendByBusinessId.set(businessId, container);
    }
    for (const containerReport of dispatchableReports) {
      const token = this.shouldHandleBatchContainerReport(containerReport);
      if (token) {
        reservedContainers.push({ container: containerReport.container, token });
        containersToSendByBusinessId.set(
          getContainerNotificationKey(containerReport.container) ||
            fullName(containerReport.container),
          containerReport.container,
        );
      }
    }
    const containersToSend = Array.from(containersToSendByBusinessId.values());
    const groupHeldReports = containerReports
      .filter((report) => this.isAutomaticActionDispatchBlockedFor(report.container))
      .map((report) => report.container);
    // Nothing to release here: every reserved container was also set into the
    // map above, so an empty send list means no reservation was taken.
    if (containersToSend.length === 0) {
      return;
    }

    let status: 'success' | 'error' = 'error';
    // Containers runAcceptedUpdateBatch held back for the maintenance window. They were not
    // sent, so they must not be recorded as notified or dropped from the retry buffer, or
    // the `once=true` gate would turn the window-open rescan into a no-op and the deferred
    // update would never be applied.
    let maintenanceWindowDeferredIds = new Set<string>();
    try {
      this.log.debug('Run batch');
      if (this.isUpdateActionTrigger()) {
        const batchResult = await this.runAcceptedUpdateBatch(containersToSend, groupHeldReports);
        if (!batchResult.dispatched) {
          return;
        }
        maintenanceWindowDeferredIds = batchResult.deferredIds;
      } else {
        maintenanceWindowDeferredIds = this.collectBatchMaintenanceWindowDeferredIds(
          containersToSend,
          groupHeldReports,
        );
        const readyToSend = containersToSend.filter(
          (container) =>
            !maintenanceWindowDeferredIds.has(getMaintenanceWindowDeferralKey(container)),
        );
        // A command action with every container deferred sends nothing at all rather than
        // an empty batch; the containers below stay unrecorded and unbuffered either way.
        if (readyToSend.length > 0) {
          await this.triggerBatch(readyToSend);
        }
      }
      status = 'success';
      const sent = containersToSend.filter(
        (container) =>
          !maintenanceWindowDeferredIds.has(getMaintenanceWindowDeferralKey(container)),
      );
      for (const container of sent) {
        this.recordNotifiedForResult(container, 'update-available');
      }
      if (this.batchRetryBuffer.size > 0) {
        for (const container of sent) {
          this.batchRetryBufferStore.delete(
            getContainerNotificationKey(container) || fullName(container),
          );
        }
      }
    } catch (e: unknown) {
      const errorMessage = Trigger.getErrorMessage(e);
      if (this.isPureBatchMode()) {
        for (const container of containersToSend) {
          this.batchRetryBufferStore.set(
            getContainerNotificationKey(container) || fullName(container),
            container,
          );
        }
      }
      this.recordBatchDeliveryFailure(containersToSend, errorMessage);
      if (
        this.shouldSuppressAutoTriggerError('update-available', containersToSend[0], errorMessage)
      ) {
        this.log.debug(`Suppressed repeated error (${errorMessage})`);
      } else {
        this.log.warn(`Error (${errorMessage})`);
      }
      this.log.debug(e);
    } finally {
      this.incrementTriggerCounter(status);
      // reservedContainers holds every reservation taken for this batch from
      // both sources above: the retry-buffer loop and shouldHandleBatchContainerReport()
      // on the report path. Release all of them here, however the batch ended,
      // so a later genuinely-new result for any of these containers is never
      // blocked by it. Under once=false neither source actually reserved
      // anything, so this loop is a no-op.
      for (const { container, token } of reservedContainers) {
        this.releaseOnceNotificationSlot(container, 'update-available', token);
      }
    }
  }

  /**
   * Buffer a container for digest mode. Keyed by stable container identity
   * so same-name siblings do not overwrite each other before the digest cron
   * flushes.
   */
  private bufferContainerForDigest(container: Container) {
    const containerKey = getContainerNotificationKey(container) || fullName(container);
    this.digestBufferStore.set(containerKey, container);
    this.log.debug(`Buffered ${containerKey} for digest (${this.digestBuffer.size} buffered)`);
  }

  /**
   * Handle container report (digest mode — single container from simple event).
   */
  async handleContainerReportDigest(emittedReport: ContainerReport) {
    Trigger.canonicalizeReportName(emittedReport);
    const containerReport = this.withSeparateUpdateType(
      Trigger.withCurrentGroupPolicy(emittedReport),
    );

    const { container } = containerReport;
    const containerName = getContainerNotificationKey(container) || fullName(container);

    if (!container.updateAvailable) {
      if (this.digestBufferStore.delete(containerName)) {
        this.log.debug(`Evicted ${containerName} from digest buffer (update no longer available)`);
      }
      // Mirror the simple-path suppression-lift (#408): watcher confirmed the
      // post-update state, so lift the recently-applied guard so future real
      // updates can notify again via the digest path.
      this.liftSuppressionIfConfirmed(container, 'digest update confirmed');
      this.clearSkip(container);
      return;
    }

    const digestDispatchDecision = this.getUpdateAvailableAutoTriggerDispatchDecision();
    if (!digestDispatchDecision.enabled) {
      this.recordSkip(container, 'rule-disabled', digestDispatchDecision.reason);
      return;
    }
    if (this.isAutomaticActionDispatchBlocked()) {
      this.log.debug('Global update mode does not allow automatic digest actions => ignore');
      return;
    }
    if (this.isAutomaticActionDispatchBlockedFor(container)) {
      this.log.debug(
        `Group policy update mode does not allow automatic digest actions for ${containerName} => ignore`,
      );
      return;
    }
    // One binding for the kind this method reserves, logs and releases on, so
    // the reserve inside shouldHandleDigestContainerReport() and the release
    // below cannot drift apart: passing a different kind to the eligibility
    // check would otherwise leak the reservation it took.
    const digestEventKind = 'update-available-digest';
    const reservationToken = this.shouldHandleDigestContainerReport(
      containerReport,
      digestEventKind,
    );
    if (!reservationToken) {
      const alreadyBuffered = this.hasAlreadyNotifiedForResult(container, digestEventKind);
      this.log.debug(
        `Skipping update-available digest buffer for ${containerName} (once=${this.configuration.once === true}, updateAvailable=${container.updateAvailable}, alreadyBuffered=${alreadyBuffered})`,
      );
      return;
    }
    try {
      if (!Trigger.isThresholdReached(container, this.getSimpleModeThreshold())) {
        this.recordSkip(
          container,
          'threshold-not-met',
          `threshold=${this.getSimpleModeThreshold()}`,
        );
        return;
      }
      const mustTriggerDecision = this.getMustTriggerDecision(container);
      if (!mustTriggerDecision.allowed) {
        // The batch path logs this same exclusion (runUpdateAvailableSimpleTrigger);
        // the digest path dropped it silently, which left this container's
        // exclusion invisible to anyone reading the logs (DR-95).
        this.log.debug(
          `Trigger conditions not met for ${containerName} => ignore (${mustTriggerDecision.reason})`,
        );
        this.recordSkip(container, 'trigger-excluded', mustTriggerDecision.reason);
        return;
      }
      this.bufferContainerForDigest(container);
      this.recordSkip(container, 'digest-buffered');
    } finally {
      // Release the reservation taken by shouldHandleDigestContainerReport()
      // above, whether or not this report was buffered, so the next flush can
      // take its own. A report turned away by that check returns before this
      // block and never touches the reservation the flush is holding.
      this.releaseOnceNotificationSlot(container, digestEventKind, reservationToken);
    }
  }

  /**
   * Format the digest title for a given event kind and context.
   * Pure helper — does not touch instance state.
   */
  private formatDigestTitle(eventKind: DigestEventKind, ctx: DigestContext): string {
    if (eventKind === 'update-available-digest') {
      // Update digest uses the batch title template (same as today).
      const containers = (ctx as UpdateDigestContext).containers;
      return this.renderBatchTitle(containers);
    }
    // Security digest — use configured or default title template.
    const secCtx = ctx as SecurityDigestContext;
    const titleTemplate =
      this.configuration.securitydigesttitle ?? DEFAULT_SECURITY_DIGEST_TITLE_TEMPLATE;
    return this.renderSecurityDigestTemplate(titleTemplate, secCtx);
  }

  /**
   * Format the digest body for a given event kind and context.
   * Pure helper — does not touch instance state.
   */
  private formatDigestBody(eventKind: DigestEventKind, ctx: DigestContext): string {
    if (eventKind === 'update-available-digest') {
      const containers = (ctx as UpdateDigestContext).containers;
      return this.renderBatchBody(containers);
    }
    const secCtx = ctx as SecurityDigestContext;
    const bodyTemplate =
      this.configuration.securitydigestbody ?? getDefaultSecurityDigestBodyTemplate(secCtx);
    return this.renderSecurityDigestTemplate(bodyTemplate, secCtx);
  }

  /**
   * Render a security digest template string, substituting `scan.*` variables.
   */
  private renderSecurityDigestTemplate(template: string, ctx: SecurityDigestContext): string {
    const scan = {
      alertCount: ctx.alertCount,
      scannedCount: ctx.scannedCount,
      failedCount: ctx.failedCount,
      partialAlertCount: ctx.partialAlertCount,
      criticalCount: ctx.criticalCount,
      highCount: ctx.highCount,
      mediumCount: ctx.mediumCount,
      lowCount: ctx.lowCount,
      unknownCount: ctx.unknownCount,
      startedAt: ctx.startedAt,
      completedAt: ctx.completedAt,
      cycleId: ctx.cycleId,
      containers: ctx.containers,
      containerNoun: ctx.alertCount === 1 ? 'container' : 'containers',
      criticalList: ctx.containers
        .filter((c) => c.critical > 0)
        .map((c) => `- ${c.name}: critical=${c.critical}, high=${c.high}`)
        .join('\n'),
      highList: ctx.containers
        .filter((c) => c.critical === 0 && c.high > 0)
        .map((c) => `- ${c.name}: high=${c.high}, medium=${c.medium}`)
        .join('\n'),
    };
    return renderTemplate(template, { scan });
  }

  /**
   * Flush the update-available digest buffer (update-available-digest path).
   * Called by the digest cron and by the explicit options-based flush.
   */
  private async flushUpdateDigestBuffer(): Promise<void> {
    if (this.isDigestFlushInProgress) {
      this.log.debug('Digest flush already in progress');
      return;
    }
    if (this.digestBuffer.size === 0) {
      this.log.debug('Digest cron fired — buffer empty, nothing to send');
      return;
    }
    if (this.isAutomaticActionDispatchBlocked()) {
      this.log.debug(
        'Global update mode does not allow automatic digest action flushes => preserve buffer',
      );
      return;
    }
    this.pruneDigestBuffer();
    if (this.digestBuffer.size === 0) {
      this.log.debug('Digest cron fired — no buffered updates remain after eviction');
      return;
    }
    const bufferedEntries = Array.from(this.digestBuffer.entries());
    const currentContainersByBusinessId = this.getCurrentNotificationContainers();
    // Entries evicted because their group holds them: they are not sent, but the entries that
    // depend on them must not be sent without them.
    const groupHeldAtFlush: Container[] = [];
    const dispatchEntries = bufferedEntries.flatMap(([containerName, bufferedContainer]) => {
      const currentContainer = this.selectCurrentUpdateCandidate(
        currentContainersByBusinessId(bufferedContainer),
      );
      const stillHasUpdate = !currentContainer || currentContainer.updateAvailable;

      if (stillHasUpdate) {
        const evaluatedContainer =
          currentContainer === undefined
            ? withCurrentGroupPolicy(bufferedContainer)
            : currentContainer;

        if (evaluatedContainer && this.isAutomaticActionDispatchBlockedFor(evaluatedContainer)) {
          groupHeldAtFlush.push(evaluatedContainer);
        }

        // Re-check the action-policy dispatch winner at flush time, not just
        // at buffer time (handleContainerReportDigest / shouldHandleDigest-
        // ContainerReport). A container can sit in the digest buffer across
        // multiple cron ticks; by flush time another registered action
        // trigger may now be the resolver's ranked winner for it (e.g. a
        // more specific trigger registered since buffering, or a config
        // change). Mirrors the isAutomaticActionDispatchBlocked() re-check
        // above the same way: buffering does not freeze the world, so
        // dispatch authorization is re-evaluated at the moment of actual
        // dispatch. A no-op for notification and command triggers — see
        // `isActionPolicyDispatchWinner`.
        if (
          evaluatedContainer &&
          !this.isAutomaticActionDispatchBlockedFor(evaluatedContainer) &&
          // `isActionPolicyDispatchWinner` is true for every non-update action trigger, so a
          // command trigger is re-checked against its include and exclude lists (the group's
          // exclusion list among them) here, as buffering checked them.
          (this.getCategory() !== 'action' || this.mustTrigger(evaluatedContainer)) &&
          this.isActionPolicyDispatchWinner(evaluatedContainer) &&
          this.isGroupRoutedNotificationEligible(evaluatedContainer, 'update-available')
        ) {
          // A dry run since it was buffered holds it back. Keep it for a later flush.
          if (
            this.isUpdateActionTrigger() &&
            this.isSuppressedByRecentApplication(
              evaluatedContainer,
              'Deferring digest dispatch for',
            )
          ) {
            return [];
          }
          return [
            {
              containerName,
              bufferedContainer,
              currentContainer: evaluatedContainer,
            },
          ];
        }

        this.log.debug(
          `Evicting ${containerName} from digest buffer at flush (no longer the action-policy dispatch winner, capped or excluded by its group policy, or eligible for the notification group)`,
        );
      }

      if (this.digestBuffer.get(containerName) === bufferedContainer) {
        this.digestBufferStore.delete(containerName);
      }
      return [];
    });

    if (dispatchEntries.length === 0) {
      this.log.debug('Digest cron fired — no buffered updates remain after revalidation');
      return;
    }

    // One binding for the kind this flush reserves and releases on, so the two
    // cannot drift apart.
    const digestEventKind = 'update-available-digest';
    // Hold the once-gate reservation for exactly the results being sent, for
    // the whole span between deciding to send and recording the send, so a
    // report that lands mid-flush cannot re-buffer the same result behind it.
    // The answer has to be honoured, not just taken: this flush substitutes the
    // CURRENT store container for the buffered one, and that substitute can be
    // a result already digested on an earlier flush. Sending it anyway repeats
    // that digest, and the post-send delete below then evicts the newer
    // candidate the buffer was actually holding, so the real update is lost.
    // Evict such an entry the same way a revalidation miss does: it describes a
    // candidate the store no longer shows, and a genuinely pending update
    // re-enters the buffer on the next scan's report.
    const reservedEntries = dispatchEntries.flatMap((entry) => {
      // Reserve, not just check: closes the same race as the eligibility
      // checks, a report landing mid-flush pulling the same result out from
      // under this send. Under once=false reserveOnceNotificationSlot()
      // returns true without reserving, so the next scan can still re-buffer
      // the same unchanged result by design; nothing is reserved on that
      // path, so the release in the finally is a no-op. The token is carried
      // alongside the entry (DR-62) so the release below frees exactly the
      // reservation this call took, not whatever a key lookup happens to find.
      const reservationToken = this.reserveOnceNotificationSlot(
        entry.currentContainer,
        digestEventKind,
      );
      if (reservationToken) {
        return [{ ...entry, reservationToken }];
      }
      this.log.debug(
        `Evicting ${entry.containerName} from digest buffer at flush (its current state was already digested)`,
      );
      if (this.digestBuffer.get(entry.containerName) === entry.bufferedContainer) {
        this.digestBufferStore.delete(entry.containerName);
      }
      return [];
    });

    // Every reservation failed, so none is held and there is nothing to release.
    if (reservedEntries.length === 0) {
      this.log.debug('Digest cron fired — every buffered update was already digested');
      return;
    }

    const containers = reservedEntries.map(({ currentContainer }) => currentContainer);
    this.log.info(`Digest flush: sending ${containers.length} update(s)`);
    let status: 'success' | 'error' = 'error';
    // See the same guard in handleContainerReports: a window-deferred container was never
    // sent, so it keeps both its history slot and its buffer entry and re-enters the flush
    // that follows the window opening.
    let maintenanceWindowDeferredIds = new Set<string>();
    this.isDigestFlushInProgress = true;
    try {
      if (this.isUpdateActionTrigger()) {
        const batchResult = await this.runAcceptedUpdateBatch(containers, groupHeldAtFlush);
        if (!batchResult.dispatched) {
          return;
        }
        maintenanceWindowDeferredIds = batchResult.deferredIds;
      } else {
        maintenanceWindowDeferredIds = this.collectBatchMaintenanceWindowDeferredIds(
          containers,
          groupHeldAtFlush,
        );
        const readyToSend = containers.filter(
          (container) =>
            !maintenanceWindowDeferredIds.has(getMaintenanceWindowDeferralKey(container)),
        );
        if (readyToSend.length > 0) {
          await this.triggerBatch(readyToSend);
        }
      }
      status = 'success';
      this.recordDigestMaintenanceWindowDeferrals(containers, maintenanceWindowDeferredIds);
      for (const container of containers) {
        if (!maintenanceWindowDeferredIds.has(getMaintenanceWindowDeferralKey(container))) {
          this.recordNotifiedForResult(container, 'update-available-digest');
        }
      }
      for (const { containerName, bufferedContainer, currentContainer } of reservedEntries) {
        if (maintenanceWindowDeferredIds.has(getMaintenanceWindowDeferralKey(currentContainer))) {
          continue;
        }
        if (this.digestBuffer.get(containerName) === bufferedContainer) {
          this.digestBufferStore.delete(containerName);
        }
      }
    } catch (e: unknown) {
      const errorMessage = Trigger.getErrorMessage(e);
      this.recordBatchDeliveryFailure(containers, errorMessage);
      this.log.warn(`Digest flush failed (${errorMessage})`);
      this.log.debug(e);
    } finally {
      this.isDigestFlushInProgress = false;
      this.incrementTriggerCounter(status);
      for (const { currentContainer, reservationToken } of reservedEntries) {
        this.releaseOnceNotificationSlot(currentContainer, digestEventKind, reservationToken);
      }
    }
  }

  /**
   * Remember which watchers held this flush's installs back, so the window opening on one of
   * them can flush the buffer again instead of leaving the install for the next digest cron.
   */
  private recordDigestMaintenanceWindowDeferrals(
    containers: Container[],
    deferredIds: Set<string>,
  ): void {
    // Stryker disable next-line ConditionalExpression,BlockStatement: with nothing deferred the loop below skips every container, so this early return only saves the walk
    if (deferredIds.size === 0) {
      return;
    }
    for (const container of containers) {
      if (!deferredIds.has(getMaintenanceWindowDeferralKey(container))) {
        continue;
      }
      const watcherId = getContainerWatcherRegistryId(container);
      if (watcherId) {
        this.maintenanceWindowDeferredDigestWatchers.add(watcherId);
      }
    }
  }

  /**
   * A watcher's maintenance window opened and the scan that consumed its queued catch-up
   * has finished.
   *
   * That scan is enough for the simple and batch paths: their dispatch hangs off the
   * container report it emits, so the deferred install is applied there and then. A digest
   * trigger's report handler only re-buffers, so without this the install would wait for
   * the next digest cron - up to a day after the window that was supposed to apply it, and
   * quite possibly after it closed again.
   *
   * Only flushes when this trigger actually deferred something for this watcher, so a
   * window opening on an unrelated watcher never brings a digest forward.
   */
  private async handleMaintenanceWindowOpenedEvent(
    payload: event.MaintenanceWindowOpenedEventPayload,
  ): Promise<void> {
    if (!this.maintenanceWindowDeferredDigestWatchers.has(payload.watcherId)) {
      return;
    }
    // The marker is the whole signal, so it is spent only by a flush that actually runs.
    // flushUpdateDigestBuffer refuses a concurrent flush outright, and the one already
    // running took its snapshot before this window opened, so consuming the marker here
    // would lose the announcement until the next digest cron. Left armed instead: whatever
    // that flush defers re-arms the watcher's catch-up queue, and the next scan to consume
    // it announces again.
    if (this.isDigestFlushInProgress) {
      this.log.debug(
        `Maintenance window opened on ${payload.watcherId} while a digest flush was already running - keeping the deferral marker for the next announcement`,
      );
      return;
    }
    this.maintenanceWindowDeferredDigestWatchers.delete(payload.watcherId);
    this.log.info(
      `Maintenance window opened on ${payload.watcherId} - flushing the digest updates it deferred`,
    );
    try {
      await this.flushDigestBuffer({ eventKind: 'update-available-digest' });
    } catch (e: unknown) {
      // This handler must never reject. emitOrderedHandlers awaits each handler in turn and
      // does not catch, so a throw here would abort the announcement for every later-ordered
      // trigger and surface at the watcher as a failed announcement rather than as one
      // trigger's failed flush. Put the marker back for the same reason the refusal above
      // keeps it: this flush did not deliver either.
      this.maintenanceWindowDeferredDigestWatchers.add(payload.watcherId);
      this.log.warn(
        `Failed to flush the digest updates deferred for ${payload.watcherId} (${Trigger.getErrorMessage(e)})`,
      );
      this.log.debug(e);
    }
  }

  /**
   * Flush the security digest buffer for a specific cycleId.
   * No-op when the cycle has no buffered entries (zero-alert cycle suppression per Section 7.5).
   * Idempotent: a second call with the same cycleId is a no-op (entries already drained).
   */
  private async flushSecurityDigestBuffer(
    cycleId: string,
    cyclePayload: event.SecurityScanCycleCompleteEventPayload,
  ): Promise<void> {
    this.pruneSecurityDigestBuffer();
    const cycleEntries = this.securityDigestBuffer.get(cycleId);
    if (cycleEntries && this.hasNotificationGroup()) {
      const currentContainers = this.getCurrentNotificationContainers();
      for (const [key, entry] of cycleEntries) {
        const current = currentContainers(entry.container);
        if (
          !this.isGroupRoutedNotificationEligible(
            current === undefined ? entry.container : current,
            'security-alert',
          )
        ) {
          cycleEntries.delete(key);
        }
      }
      if (cycleEntries.size === 0) this.securityDigestBufferStore.delete(cycleId);
    }
    if (!cycleEntries || cycleEntries.size === 0) {
      this.log.debug(
        `Security digest cycle-complete for ${cycleId} — no buffered entries, suppressing notification`,
      );
      return;
    }

    const rows: SecurityDigestContainerRow[] = Array.from(cycleEntries.values()).map((entry) => ({
      name: entry.containerName,
      critical: entry.summary.critical,
      high: entry.summary.high,
      medium: entry.summary.medium,
      low: entry.summary.low,
      unknown: entry.summary.unknown,
    }));

    // Sort by severity descending: critical → high → medium → low → unknown
    rows.sort((a, b) => {
      const byCritical = b.critical - a.critical;
      const byHigh = b.high - a.high;
      const byMedium = b.medium - a.medium;
      const byLow = b.low - a.low;
      const byUnknown = b.unknown - a.unknown;
      const byTopSeverity = byCritical || byHigh || byMedium;
      return byTopSeverity || byLow || byUnknown;
    });

    const alertCount = rows.length;
    const criticalCount = rows.reduce((s, r) => s + (r.critical > 0 ? 1 : 0), 0);
    const highCount = rows.reduce((s, r) => s + (r.critical === 0 && r.high > 0 ? 1 : 0), 0);
    const mediumCount = rows.reduce(
      (s, r) => s + (r.critical === 0 && r.high === 0 && r.medium > 0 ? 1 : 0),
      0,
    );
    const lowCount = rows.reduce(
      (s, r) => s + (r.critical === 0 && r.high === 0 && r.medium === 0 && r.low > 0 ? 1 : 0),
      0,
    );
    const unknownCount = rows.reduce((s, r) => {
      const noCritical = r.critical === 0;
      const noHigh = r.high === 0;
      const noMedium = r.medium === 0;
      const noLow = r.low === 0;
      const hasUnknown = r.unknown > 0;
      const noHigherSeverity = noCritical && noHigh && noMedium && noLow;
      return s + (noHigherSeverity && hasUnknown ? 1 : 0);
    }, 0);

    const now = new Date().toISOString();
    const secCtx: SecurityDigestContext = {
      kind: 'security',
      containers: rows,
      scannedCount: cyclePayload.scannedCount,
      failedCount: cyclePayload.failedCount ?? 0,
      // An agent that doesn't report failures counts them in scannedCount already.
      partialAlertCount:
        cyclePayload.failedCount === undefined
          ? 0
          : Array.from(cycleEntries.values()).filter((entry) => entry.status === 'error').length,
      alertCount,
      criticalCount,
      highCount,
      mediumCount,
      lowCount,
      unknownCount,
      startedAt: cyclePayload.startedAt ?? now,
      completedAt: cyclePayload.completedAt ?? now,
      cycleId,
    };

    this.log.info(`Security digest flush for cycle ${cycleId}: sending ${alertCount} finding(s)`);
    let status: 'success' | 'error' = 'error';
    try {
      await this.triggerBatch(rows as unknown as Container[], {
        eventKind: 'security-alert-digest' as DigestEventKind,
        title: this.formatDigestTitle('security-alert-digest', secCtx),
        body: this.formatDigestBody('security-alert-digest', secCtx),
      });
      status = 'success';
      // Drain the cycle's entries after successful flush.
      this.securityDigestBufferStore.delete(cycleId);
    } catch (e: unknown) {
      const errorMessage = Trigger.getErrorMessage(e);
      this.log.warn(`Security digest flush failed for cycle ${cycleId} (${errorMessage})`);
      this.log.debug(e);
    } finally {
      this.incrementTriggerCounter(status);
    }
  }

  /**
   * Public entry-point for the digest flush — parameterized on eventKind.
   * The update-digest path (`'update-available-digest'`) ignores cycleId and
   * flushes the entire update buffer (preserving pre-existing cron behavior).
   * The security-digest path (`'security-alert-digest'`) requires cycleId and
   * flushes only entries for that cycle (cycle-partitioned flush).
   */
  async flushDigestBuffer(options?: {
    eventKind?: DigestEventKind;
    cycleId?: string;
    cyclePayload?: event.SecurityScanCycleCompleteEventPayload;
  }): Promise<void> {
    const eventKind = options?.eventKind ?? 'update-available-digest';
    if (eventKind === 'update-available-digest') {
      return this.flushUpdateDigestBuffer();
    }
    // security-alert-digest
    // Stryker disable next-line OptionalChaining: a security-alert-digest eventKind can only come from a defined options object, since the default kind returned above
    const cycleId = options?.cycleId;
    // Stryker disable next-line OptionalChaining: same as above, options is always defined by here
    const cyclePayload = options?.cyclePayload;
    if (!cycleId || !cyclePayload) {
      this.log.warn(
        'flushDigestBuffer called for security-alert-digest without cycleId/cyclePayload — skipping',
      );
      return;
    }
    return this.flushSecurityDigestBuffer(cycleId, cyclePayload);
  }

  isTriggerIncludedOrExcluded(containerResult: Container, trigger: string) {
    return matchesTriggerReferenceList(this.getId(), trigger, containerResult);
  }

  isTriggerIncluded(containerResult: Container, triggerInclude: string | undefined) {
    if (!triggerInclude) {
      // 'onauto' behaves exactly like 'oninclude' here in this slice (closed
      // by default absent an explicit include label) — its real semantics
      // (auto-label-only grants access too) land with the resolver in
      // app/model/action-policy.ts in a later slice.
      const autoMode = this.getAutoMode();
      return autoMode !== 'oninclude' && autoMode !== 'onauto';
    }
    return this.isTriggerIncludedOrExcluded(containerResult, triggerInclude);
  }

  isTriggerExcluded(containerResult: Container, triggerExclude: string | undefined) {
    // Stryker disable next-line ConditionalExpression,BlockStatement: matchesTriggerReferenceList returns false for an empty reference list, so the early return gives the same answer
    if (!triggerExclude) {
      return false;
    }
    return this.isTriggerIncludedOrExcluded(containerResult, triggerExclude);
  }

  /**
   * spec-6.0.1-action-policy.md decision 1 migration-checklist startup WARN.
   * Called from `init()` for any action-category trigger configured with the
   * legacy `AUTO=oninclude` value. There is no persisted record of a
   * trigger's *previous* `auto` value, so this can't detect an actual
   * before/after switch — instead it proactively lists, against whatever the
   * store currently knows about (a first-ever boot with an empty store won't
   * surface any names until a later restart), every container this trigger
   * matches on `dd.action.include` but has no matching `dd.action.auto`
   * label for: exactly the containers that would silently lose automatic
   * execution if this trigger's `AUTO` value were switched to `onauto`
   * without also adding an auto label first.
   */
  private warnOnincludeMigrationGap(): void {
    const containers = storeContainer.getContainersRaw() as Container[];
    const gaps = findOnincludeAutoMigrationGaps(this as unknown as ActionPolicyTrigger, containers);
    if (gaps.length === 0) {
      return;
    }
    const names = gaps.map((container) => fullName(container)).join(', ');
    this.log.warn(
      'AUTO=oninclude grants both manual and automatic execution via dd.action.include. ' +
        'The following containers match dd.action.include for this trigger but have no ' +
        `matching dd.action.auto label: ${names}. Switching this trigger to AUTO=onauto ` +
        'without first adding a dd.action.auto label to each would silently drop their ' +
        'automatic execution to manual-only. See the trigger AUTO migration checklist in ' +
        'the drydock triggers configuration docs before switching.',
    );
  }

  /**
   * spec-6.0.1-action-policy.md decision 1 inert-label startup WARN. Called
   * from `init()` for any action-category trigger configured with
   * `AUTO=none`. Lists, against whatever the store currently knows about,
   * every container that carries a `dd.action.auto` label matching this
   * trigger — under `AUTO=none` that label can never grant automatic
   * execution (access is capped at manual, fail closed), so the label is
   * inert for this trigger and almost certainly a misconfiguration.
   */
  private warnInertAutoLabel(): void {
    const containers = storeContainer.getContainersRaw() as Container[];
    const withAutoLabel = findInertAutoLabelContainers(
      this as unknown as ActionPolicyTrigger,
      containers,
    );
    if (withAutoLabel.length === 0) {
      return;
    }
    const names = withAutoLabel.map((container) => fullName(container)).join(', ');
    this.log.warn(
      'AUTO=none never registers automatic execution. The dd.action.auto label on the ' +
        `following containers is inert for this trigger and access stays capped at manual: ${names}.`,
    );
  }

  /**
   * Return true if must trigger on this container.
   * @param containerResult
   * @returns {boolean}
   */
  /**
   * Strip Docker recreate alias prefix from a container report's name.
   * Belt-and-suspenders guard — the watcher should have already canonicalized,
   * but this catches any remaining leaks regardless of environment quirks.
   */
  /**
   * The report with its container's group policy read live. The report's snapshot is as old
   * as the store write that produced it, and the group rule has to apply the way the global
   * mode does, as of this dispatch. Returns the same report when nothing changed.
   */
  static withCurrentGroupPolicy(report: ContainerReport): ContainerReport {
    if (!report.container) {
      return report;
    }
    const container = withCurrentGroupPolicy(report.container);
    return container === report.container ? report : { ...report, container };
  }

  /**
   * With `separateupdatetypes`, a report whose primary update is above the threshold carries
   * the best candidate inside it instead, so everything downstream (the once gate, the
   * notification text, the update itself) names that tag. Returns the same report otherwise.
   */
  private withSeparateUpdateType(report: ContainerReport): ContainerReport {
    if (!report.container) {
      return report;
    }
    const container = applySeparateUpdateTypes(report.container, this);
    return container === report.container ? report : { ...report, container };
  }

  private selectCurrentUpdateCandidate(
    container: Container | null | undefined,
  ): Container | null | undefined {
    return container
      ? applySeparateUpdateTypes(withCurrentGroupPolicy(container), this)
      : container;
  }

  static canonicalizeReportName(report: ContainerReport): void {
    const name = report.container?.name;
    if (typeof name !== 'string') return;
    const match = name.match(RECREATED_ALIAS_RE);
    if (match) {
      report.container.name = match[1];
    }
  }

  static isRollbackContainer(container: { name?: unknown }): boolean {
    return isRollbackContainerHelper(container);
  }

  mustTrigger(containerResult: Container) {
    return this.getMustTriggerDecision(containerResult).allowed;
  }

  /**
   * Init the Trigger.
   */
  async init() {
    await this.initTrigger();
    markNotificationTriggerRegistered(this.getId());
    // A removed container takes its recorded skips with it.
    this.unregisterContainerRemovedForSkips = event.registerContainerRemoved((container) => {
      this.clearSkip(container);
    });
    if (this.getAutoMode() !== 'none') {
      const autoMode = this.getAutoMode();
      const normalizedMode = Trigger.normalizeMode(this.configuration.mode);
      const shouldRegisterBatchHandler = Trigger.isBatchCapableMode(this.configuration.mode);
      const shouldRegisterDigestHandler = Trigger.isDigestCapableMode(this.configuration.mode);
      this.log.info(
        autoMode === 'oninclude' || autoMode === 'onauto'
          ? 'Registering for auto execution (only containers with explicit include labels)'
          : 'Registering for auto execution (all watched containers)',
      );
      if (this.getCategory() === 'action' && autoMode === 'oninclude') {
        this.warnOnincludeMigrationGap();
      }
      if (normalizedMode === 'simple') {
        this.unregisterContainerReport = event.registerContainerReport(
          async (containerReport) => this.handleContainerReport(containerReport),
          {
            id: this.getId(),
            order: this.configuration.order,
          },
        );
      }
      if (shouldRegisterBatchHandler) {
        this.unregisterContainerReports = event.registerContainerReports(
          async (containersReports) => this.handleContainerReports(containersReports),
          {
            id: this.getId(),
            order: this.configuration.order,
          },
        );
      }
      if (shouldRegisterDigestHandler) {
        this.unregisterDigestContainerReport = event.registerContainerReport(
          async (containerReport) => this.handleContainerReportDigest(containerReport),
          {
            id: this.getId(),
            order: this.configuration.order,
          },
        );
        // A window opening only matters to a digest trigger: every other mode dispatches
        // off the container report the catch-up scan emits.
        this.unregisterMaintenanceWindowOpened = event.registerMaintenanceWindowOpened(
          async (payload) => this.handleMaintenanceWindowOpenedEvent(payload),
          {
            id: this.getId(),
            order: this.configuration.order,
          },
        );
        const digestCronExpression = this.configuration.digestcron ?? '0 8 * * *';
        this.digestCronTask = cron.schedule(digestCronExpression, () => {
          void this.flushDigestBuffer({ eventKind: 'update-available-digest' });
        });
        this.log.info(`Digest scheduled (${digestCronExpression})`);
      }

      if (this.getCategory() === 'notification' && this.configuration.noupdates === true) {
        // Emitted once per clean, full watcher cycle (see Docker.watch()), after the
        // container reports above, so an update notification always goes out first.
        this.unregisterWatcherSnapshotForNoUpdates = event.registerWatcherSnapshot(
          async (payload) => this.handleNoUpdatesWatcherCycle(payload),
          {
            id: this.getId(),
            order: this.configuration.order,
          },
        );
      }

      this.unregisterMaturityGateCleared = event.registerMaturityGateCleared(
        async (payload) => this.handleMaturityGateClearedEvent(payload),
        {
          id: this.getId(),
          order: this.configuration.order,
        },
      );

      this.unregisterApprovalPendingNotification = event.registerApprovalPendingNotification(
        async (payload) => this.handleApprovalPendingNotificationEvent(payload),
        {
          id: this.getId(),
          order: this.configuration.order,
        },
      );

      this.seedNotificationHistoryFromStore();
      this.seedRecentApplicationSuppressionFromStore();
    } else {
      this.log.info('Registering for manual execution (lifecycle notifications still active)');
      if (this.getCategory() === 'action') {
        this.warnInertAutoLabel();
      }
    }

    // Lifecycle event handlers register regardless of `auto` mode. `auto`
    // controls whether the trigger fires on update-available *detection*; it
    // must not silence completion/failure/security/agent notifications, which
    // a manually-triggered or external update still produces. Issue #317.
    this.unregisterContainerUpdateAppliedForAutoDispatch = event.registerContainerUpdateApplied(
      async (containerName) => this.handleContainerUpdateAppliedEvent(containerName),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );
    this.unregisterContainerUpdateFailed = event.registerContainerUpdateFailed(
      async (payload) => this.handleContainerUpdateFailedEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );
    this.unregisterSecurityAlert = event.registerSecurityAlert(
      async (payload) => this.handleSecurityAlertEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );
    this.unregisterSecurityScanCycleComplete = event.registerSecurityScanCycleComplete(
      async (payload) => this.handleSecurityScanCycleCompleteEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );
    this.unregisterAgentConnected = event.registerAgentConnected(
      async (payload) => this.handleAgentConnectedEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );
    this.unregisterAgentDisconnected = event.registerAgentDisconnected(
      async (payload) => this.handleAgentDisconnectedEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );
    this.unregisterContainerHealthTransition = event.registerContainerHealthTransition(
      async (payload) => this.handleContainerHealthTransitionEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );

    this.unregisterContainerStateAlert = event.registerContainerStateAlert(
      async (payload) => this.handleContainerStateAlertEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );

    this.unregisterContainerRolledBack = event.registerContainerRolledBack(
      async (payload) => this.handleContainerRolledBackEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );
    this.unregisterContainerRollbackFailed = event.registerContainerRollbackFailed(
      async (payload) => this.handleContainerRollbackFailedEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );

    this.unregisterAuthAbuse = event.registerAuthAbuse(
      async (payload) => this.handleAuthAbuseEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );

    this.unregisterContainerResourceThreshold = event.registerContainerResourceThreshold(
      async (payload) => this.handleContainerResourceThreshold(payload),
      { id: this.getId(), order: this.configuration.order },
    );

    this.unregisterGpuThreshold = event.registerGpuThreshold(
      async (payload) => this.handleGpuThresholdEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );

    this.unregisterAgentVersionMismatch = event.registerAgentVersionMismatch(
      async (payload) => this.handleAgentVersionMismatchEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );

    this.unregisterAutohealGaveUp = event.registerAutohealGaveUp(
      async (payload) => this.handleAutohealGaveUpEvent(payload),
      {
        id: this.getId(),
        order: this.configuration.order,
      },
    );

    if (this.configuration.resolvenotifications) {
      this.log.info('Registering for notification resolution');
      this.unregisterContainerUpdateAppliedForResolution = event.registerContainerUpdateApplied(
        async (containerId) => this.handleContainerUpdateApplied(containerId),
      );
    }
  }

  async deregisterComponent(): Promise<void> {
    this.unregisterContainerRemovedForSkips?.();
    this.unregisterContainerRemovedForSkips = undefined;
    clearNotificationSkipsForTrigger(this.getId());

    this.unregisterContainerReport?.();
    this.unregisterContainerReport = undefined;

    this.unregisterDigestContainerReport?.();
    this.unregisterDigestContainerReport = undefined;

    this.unregisterMaintenanceWindowOpened?.();
    this.unregisterMaintenanceWindowOpened = undefined;
    this.maintenanceWindowDeferredDigestWatchers.clear();

    this.unregisterContainerReports?.();
    this.unregisterContainerReports = undefined;

    this.unregisterWatcherSnapshotForNoUpdates?.();
    this.unregisterWatcherSnapshotForNoUpdates = undefined;

    this.unregisterContainerUpdateAppliedForAutoDispatch?.();
    this.unregisterContainerUpdateAppliedForAutoDispatch = undefined;

    this.unregisterContainerUpdateFailed?.();
    this.unregisterContainerUpdateFailed = undefined;

    this.unregisterSecurityAlert?.();
    this.unregisterSecurityAlert = undefined;

    this.unregisterSecurityScanCycleComplete?.();
    this.unregisterSecurityScanCycleComplete = undefined;

    this.unregisterAgentConnected?.();
    this.unregisterAgentConnected = undefined;

    this.unregisterAgentDisconnected?.();
    this.unregisterAgentDisconnected = undefined;

    this.unregisterContainerHealthTransition?.();
    this.unregisterContainerHealthTransition = undefined;

    this.unregisterContainerStateAlert?.();
    this.unregisterContainerStateAlert = undefined;

    this.unregisterContainerRolledBack?.();
    this.unregisterContainerRolledBack = undefined;

    this.unregisterContainerRollbackFailed?.();
    this.unregisterContainerRollbackFailed = undefined;

    this.unregisterAuthAbuse?.();
    this.unregisterAuthAbuse = undefined;

    this.unregisterContainerResourceThreshold?.();
    this.unregisterContainerResourceThreshold = undefined;
    this.unregisterGpuThreshold?.();
    this.unregisterGpuThreshold = undefined;

    this.unregisterAgentVersionMismatch?.();
    this.unregisterAgentVersionMismatch = undefined;

    this.unregisterAutohealGaveUp?.();
    this.unregisterAutohealGaveUp = undefined;

    this.unregisterMaturityGateCleared?.();
    this.unregisterMaturityGateCleared = undefined;

    this.unregisterApprovalPendingNotification?.();
    this.unregisterApprovalPendingNotification = undefined;

    this.unregisterContainerUpdateAppliedForResolution?.();
    this.unregisterContainerUpdateAppliedForResolution = undefined;

    this.digestCronTask?.stop();
    this.digestCronTask = undefined;
    this.isDigestFlushInProgress = false;
    this.digestBuffer.clear();
    this.digestBufferUpdatedAt.clear();
    this.securityDigestBuffer.clear();
    this.securityDigestBufferUpdatedAt.clear();
    this.batchRetryBuffer.clear();
    this.batchRetryBufferUpdatedAt.clear();
    this.clearEventBatchDispatches();

    this.autoTriggerErrorSuppressor.clear();
    this.autoUpdateBlockedTracker.clear();
    this.notificationRuleWarningsSeen.clear();
    this.recentlyAppliedContainerKeys.clear();
    for (const entry of this.inFlightOnceNotificationKeys.values()) {
      clearTimeout(entry.timer);
    }
    this.inFlightOnceNotificationKeys.clear();
  }

  /**
   * Override method to merge with common Trigger options (threshold...).
   * @param configuration
   * @returns {*}
   */
  validateConfiguration(configuration: TConfiguration): TConfiguration {
    const schema = this.getConfigurationSchema() as ReturnType<typeof this.joi.object>;
    const schemaWithDefaultOptions = schema.append({
      group:
        this.getCategory() === 'notification'
          ? this.joi
              .string()
              .custom((value, helpers) =>
                value.trim().length > 0 ? value : helpers.error('string.empty'),
              )
          : this.joi.forbidden(),
      auto: this.joi
        .alternatives()
        .try(
          this.joi.bool(),
          this.joi.string().insensitive().valid('all', 'oninclude', 'onauto', 'none'),
        )
        .default(this.getCategory() === 'action' ? 'oninclude' : true),
      manual: this.isUpdateActionTrigger()
        ? this.joi.string().lowercase().valid('all', 'oninclude')
        : this.joi.forbidden(),
      order: this.joi.number().default(100),
      threshold: this.joi
        .string()
        .insensitive()
        .valid(...Trigger.getSupportedThresholds())
        .default('all'),
      mode: this.joi
        .string()
        .insensitive()
        .valid('simple', 'batch', 'digest', 'batch+digest')
        .default('simple'),
      once: this.joi.boolean().default(true),
      separateupdatetypes: this.joi.boolean(),
      digestcron: this.joi
        .string()
        .default('0 8 * * *')
        .custom((value, helpers) => {
          if (!cron.validate(value)) {
            // Stryker disable next-line ObjectLiteral: Joi adds the validated value to the error context itself, so passing it again changes nothing
            return helpers.error('string.pattern.base', { value });
          }
          return value;
        })
        .messages({ 'string.pattern.base': 'digestcron must be a valid cron expression' }),
      simpletitle: this.joi.string().default(DEFAULT_SIMPLE_TITLE_TEMPLATE),
      simplebody: this.joi.string().default(DEFAULT_SIMPLE_BODY_TEMPLATE),
      batchtitle: this.joi.string().default('${containers.length} updates available'),
      resolvenotifications: this.joi.boolean().default(false),
      securitymode: this.joi
        .string()
        .insensitive()
        .valid('simple', 'batch', 'digest', 'batch+digest')
        .default('simple'),
      securitydigesttitle: this.joi.string().optional(),
      securitydigestbody: this.joi.string().optional(),
      noupdates: this.getCategory() === 'notification' ? this.joi.boolean() : this.joi.forbidden(),
      noupdatestitle:
        this.getCategory() === 'notification' ? this.joi.string() : this.joi.forbidden(),
      noupdatesbody:
        this.getCategory() === 'notification' ? this.joi.string() : this.joi.forbidden(),
    });
    const schemaValidated = schemaWithDefaultOptions.validate(configuration);
    if (schemaValidated.error) {
      throw schemaValidated.error;
    }
    const normalizedConfiguration = schemaValidated.value as TConfiguration;
    normalizedConfiguration.auto = Trigger.normalizeAutoMode(normalizedConfiguration.auto);
    return normalizedConfiguration;
  }

  /**
   * Init Trigger. Can be overridden in trigger implementation class.
   */

  initTrigger(): void | Promise<void> {
    // do nothing by default
  }

  /**
   * Preview what an update would do without performing it.
   * Can be overridden in trigger implementation class.
   */
  async preview(_container: Container): Promise<Record<string, unknown>> {
    return {};
  }

  /**
   * Trigger method. MUST be overridden in every trigger provider subclass.
   *
   * The base implementation throws unconditionally so that a provider that
   * forgets to override fails loudly at runtime rather than silently doing
   * nothing. In production every concrete provider overrides this method;
   * direct instantiation of the bare `Trigger` class is only valid in tests
   * that mock or spy on this method before invoking it.
   */
  async trigger(_containerWithResult: Container): Promise<unknown> {
    throw new Error(`trigger() not implemented by ${this.type}`);
  }

  /**
   * Trigger batch method. MUST be overridden in every trigger provider subclass.
   *
   * The base implementation throws unconditionally so that a provider that
   * forgets to override fails loudly at runtime rather than silently doing
   * nothing. In production every concrete provider overrides this method;
   * direct instantiation of the bare `Trigger` class is only valid in tests
   * that mock or spy on this method before invoking it.
   *
   * @param containersWithResult
   * @param _runtimeContext optional pre-rendered title/body for digest paths (#328)
   */
  async triggerBatch(
    _containersWithResult: Container[],
    _runtimeContext?: BatchRuntimeContext | unknown,
  ): Promise<unknown> {
    throw new Error(`triggerBatch() not implemented by ${this.type}`);
  }

  private isUpdateActionTrigger(): boolean {
    return UPDATE_ACTION_TRIGGER_TYPES.has(this.type.toLowerCase());
  }

  /**
   * Build the candidate trigger map for the action-policy hybrid specificity
   * walk (`selectActionTrigger`, spec-6.0.1-action-policy.md). Sourced from
   * the live registry (`registry.getState().trigger`) so every other
   * registered docker/dockercompose/portainer trigger competes on equal footing, with
   * `this` unioned in explicitly (self wins any id collision) so the walk
   * always sees this instance as a candidate even if the registry snapshot
   * is momentarily stale (e.g. mid-registration) or, in unit tests, not
   * populated at all — a lone trigger instance must still be able to resolve
   * itself as the winner of a one-candidate walk.
   */
  private getActionPolicyCandidateTriggers(): Record<string, ActionPolicyTrigger> {
    const registered = registry.getState().trigger as unknown as
      | Record<string, ActionPolicyTrigger>
      | undefined;
    return {
      ...registered,
      [this.getId()]: this as unknown as ActionPolicyTrigger,
    };
  }

  /**
   * True when this trigger is the action-policy resolver's winning candidate
   * for `container`, i.e. `selectActionTrigger(..., {requireAuto: true})`
   * resolves to this trigger's id. Closes the pre-existing latent fan-out
   * double-dispatch (spec-6.0.1-action-policy.md): before this gate, every
   * registered action trigger decided independently whether to fire, so two
   * compatible triggers could both run the same update. After this gate,
   * only the resolver's ranked winner fires.
   *
   * A no-op (`true`) for triggers outside the update-action category/type
   * scope (notification triggers, and command triggers — see the call site
   * in `getMustTriggerDecision`), so callers can invoke this unconditionally
   * from shared code paths (e.g. the digest flush re-check below) without
   * re-deriving the category/type guard themselves.
   */
  private isActionPolicyDispatchWinner(container: Container): boolean {
    if (
      // Stryker disable next-line ConditionalExpression: every update-action type is also an action type, so the second operand implies the first
      this.getCategory() !== 'action' ||
      !this.isUpdateActionTrigger()
    ) {
      return true;
    }
    const winner = selectActionTrigger(this.getActionPolicyCandidateTriggers(), container, {
      requireAuto: true,
    });
    // `selectActionTrigger`'s hard-stop exclude case returns a result whose
    // `triggerId` identifies the excluding candidate but whose `state` is
    // `'blocked'`, not `'auto'` — a triggerId match alone is not sufficient,
    // the resolved state must also be `'auto'` (requireAuto only skips a
    // `'manual'` verdict to try the next candidate; it does not turn an
    // exclude hard-stop into anything other than blocked).
    return winner?.triggerId === this.getId() && winner.state === 'auto';
  }

  /**
   * Returns true when the owning watcher's maintenance window is currently closed,
   * meaning the auto-apply should be deferred. Fail-open: when the watcher cannot
   * be resolved, or does not expose isMaintenanceWindowOpen, the update proceeds.
   * isMaintenanceWindowOpen() itself returns true when no window is configured,
   * so an unconfigured window also lets updates through.
   *
   * Not a pure predicate: under the default `maintenancewindowscope=install` this is the
   * only gate the window still has (the scheduled scan runs on its own cron), so deferring
   * here also queues the watcher's maintenance-window catch-up, the same queue the scan
   * gate uses under `scope=scan`. That catch-up polls once a minute and re-runs the scan the
   * moment the window opens, at which point this returns false and the deferred update is
   * enqueued for real.
   *
   * Under `scope=scan` the queue is left alone: the scan gate already owns it, and a scan
   * that reaches this point at all did so by explicitly ignoring the window, so re-queueing
   * from here would only duplicate work the gate has done.
   *
   * The deferral is counted on `dd_watcher_maintenance_deferred_updates_total` under either
   * scope, because an install really was held back either way.
   * `dd_watcher_maintenance_skip_total` keeps its own meaning, one per skipped scan cycle,
   * and is never touched from here.
   */
  private deferAutoUpdateForMaintenanceWindow(container: Container): boolean {
    // The security fast lane lifts the window for a candidate that fixes critical/high
    // findings; the audit entry is written at admission.
    if (container.securityFastLane) return false;
    const watcher = getContainerMaintenanceWindowWatcher(container, registry.getState().watcher);
    if (!watcher || typeof watcher.isMaintenanceWindowOpen !== 'function') return false;
    if (watcher.isMaintenanceWindowOpen()) return false;

    if (
      resolveMaintenanceWindowScope(watcher.configuration?.maintenancewindowscope) === 'install'
    ) {
      // Same guard the other arming sites carry (docker-cron-watch.ts). A watcher sets this
      // in its own teardown, before registry.deregisterComponent removes it from the state
      // map, and its clearMaintenanceWindowQueue has already run by then: arming here would
      // publish a ref'ed 60s timer on a torn-down watcher that re-queues itself forever,
      // with nothing left to reach it.
      if (!watcher.isWatcherDeregistered) {
        watcher.queueMaintenanceWindowWatch?.();
      }
    }
    this.countDeferredUpdate(watcher);
    return true;
  }

  /**
   * Count one automatic update the maintenance window held back, labelled by the watcher that
   * owns the container. One sample per container per dispatch evaluation: a batch that defers
   * fifty containers counts fifty, and the next scan that still finds them deferred counts
   * fifty again, because each is a decision not to install that was actually taken.
   */
  private countDeferredUpdate(watcher: Pick<MaintenanceWindowWatcher, 'type' | 'name'>): void {
    const counter = getMaintenanceDeferredUpdateCounter();
    if (counter) {
      counter.labels({ type: watcher.type, name: watcher.name }).inc();
    }
  }

  /**
   * The ids in `containers` whose automatic action the maintenance window holds back this
   * cycle, plus the dependents that would otherwise be acted on out of order.
   *
   * Shared by every batched action path so `command` is gated exactly like `docker`: the
   * update-action batch below routes through the admission queue, a command trigger goes
   * straight to `triggerBatch`, and both must leave a window-deferred container alone.
   * Callers outside `runAcceptedUpdateBatch` check the action category first; a notification
   * trigger never defers.
   *
   * `groupHeld` are containers a group policy holds back that are not part of `containers`
   * (the caller already took them out). They are never in the returned set, but they seed
   * the same dependent walk a window-deferred upstream does: a dependent whose upstream is
   * held would otherwise lose its `depends_on` edge, which is unresolved without the
   * upstream in the graph, and update alone.
   */
  private collectMaintenanceWindowDeferredIds(
    containers: Container[],
    groupHeld: Container[] = [],
  ): Set<string> {
    const windowDeferred: Container[] = [];
    // Two views of one decision. The dependency walk below keys on `container.id` because
    // that is what buildDependencyGraph emits; callers get the business-id view, which stays
    // distinct for a record that has no id at all.
    const deferredContainerIds = new Set<string>();
    const deferredKeys = new Set<string>();
    const markDeferred = (container: Container) => {
      if (typeof container.id === 'string' && container.id !== '') {
        deferredContainerIds.add(container.id);
      }
      deferredKeys.add(getMaintenanceWindowDeferralKey(container));
    };
    for (const container of containers) {
      if (this.deferAutoUpdateForMaintenanceWindow(container)) {
        windowDeferred.push(container);
        markDeferred(container);
      }
    }

    // A dependent whose own upstream dependency is window-deferred this cycle
    // must not be force-updated out of order (v1.7 Phase 6.1, #219 — design
    // §3): defer it too. It re-enters together with its now-eligible
    // dependency on a later scan once the window opens.
    const dependencyDeferred: Container[] = [];
    const groupDeferred: Container[] = [];
    const upstreamBlocked = [...windowDeferred, ...groupHeld];
    // Stryker disable next-line ConditionalExpression,EqualityOperator: with nothing blocked the loop below has no iterations, so building the graph first changes nothing
    if (upstreamBlocked.length > 0) {
      const { edges } = buildDependencyGraph([...containers, ...groupHeld], {
        crossHostOrdering: getCrossHostOrderingEnabled(),
      });
      const dependentsByDependency = buildDependentsByDependency(edges);
      const containerById = new Map(containers.map((container) => [container.id, container]));
      for (const blockedContainer of upstreamBlocked) {
        const blockedByWindow = windowDeferred.includes(blockedContainer);
        for (const dependentId of collectTransitiveDependents(
          blockedContainer.id,
          dependentsByDependency,
        )) {
          if (deferredContainerIds.has(dependentId)) {
            continue;
          }
          // A dependent that is itself group-held is not part of this batch.
          const dependent = containerById.get(dependentId);
          if (!dependent) {
            continue;
          }
          markDeferred(dependent);
          if (!blockedByWindow) {
            groupDeferred.push(dependent);
            continue;
          }
          dependencyDeferred.push(dependent);
          // Counted on the same metric as a directly window-deferred container, labelled by
          // the dependent's own watcher, which is not necessarily the one holding the window.
          const dependentWatcher = getContainerMaintenanceWindowWatcher(
            dependent,
            registry.getState().watcher,
          );
          if (dependentWatcher) {
            this.countDeferredUpdate(dependentWatcher);
          }
        }
      }
    }

    for (const container of windowDeferred) {
      this.log.debug(
        `Outside maintenance window, deferring auto update for ${getContainerNotificationKey(container) || fullName(container)} until the window opens`,
      );
    }
    for (const container of dependencyDeferred) {
      this.log.debug(
        `Deferring auto update for ${getContainerNotificationKey(container) || fullName(container)} because an upstream dependency is outside its maintenance window this cycle`,
      );
    }

    for (const container of groupDeferred) {
      this.log.debug(
        `Deferring auto update for ${fullName(container)} because an upstream dependency is held by its group policy this cycle`,
      );
    }

    return deferredKeys;
  }

  /**
   * The window-deferred ids for a batch a non-update action trigger (`command`) is about to
   * send itself, or an empty set for a notification trigger, which the window never gates.
   */
  private collectBatchMaintenanceWindowDeferredIds(
    containers: Container[],
    groupHeld: Container[] = [],
  ): Set<string> {
    return this.getCategory() === 'action'
      ? this.collectMaintenanceWindowDeferredIds(containers, groupHeld)
      : new Set<string>();
  }

  /**
   * Dispatch an accepted batch of automatic updates.
   *
   * `dispatched` is false only when the batch was abandoned for a reason the caller must not
   * treat as a successful send. `deferredIds` holds the containers this call did NOT enqueue
   * because the maintenance window is closed for them (or for something they depend on): the
   * caller must not record those as notified, or the `once=true` history gate would suppress
   * the very rescan that is supposed to apply them once the window opens.
   */
  private async runAcceptedUpdateBatch(
    containers: Container[],
    heldBeforeBatch: Container[] = [],
  ): Promise<{ dispatched: boolean; deferredIds: Set<string> }> {
    if (getUpdateMode() !== 'auto') {
      this.log.debug('Global update mode does not allow automatic batch updates => ignore');
      return { dispatched: false, deferredIds: new Set<string>() };
    }

    // A member whose group caps the mode is held back like a window-deferred one: not
    // enqueued, and not recorded as notified, so lifting the cap lets the same result through.
    const groupHeld = containers.filter((container) =>
      this.isAutomaticActionDispatchBlockedFor(container),
    );
    const groupAllowed = containers.filter((container) => !groupHeld.includes(container));
    const deferredIds = this.collectMaintenanceWindowDeferredIds(groupAllowed, [
      ...groupHeld,
      ...heldBeforeBatch,
    ]);
    for (const container of groupHeld) {
      deferredIds.add(getMaintenanceWindowDeferralKey(container));
    }
    const ready = groupAllowed.filter(
      (container) => !deferredIds.has(getMaintenanceWindowDeferralKey(container)),
    );

    if (ready.length === 0) {
      return { dispatched: true, deferredIds };
    }

    const { accepted, rejected } = await enqueueContainerUpdates(ready, {
      trigger: this as unknown as {
        type: string;
        trigger: (container: Container, runtimeContext?: unknown) => Promise<unknown>;
      },
      source: 'automatic',
    });
    const modeChangedDuringAdmission = rejected.some(isUpdateModeAdmissionRejection);

    for (const entry of rejected) {
      this.log.debug(
        `Skipped batched auto update for ${getContainerNotificationKey(entry.container) || fullName(entry.container)} (${entry.message})`,
      );
      this.emitAutoUpdateBlockedAuditOnTransition(
        entry.container,
        'admission-blocked',
        entry.message,
      );
    }

    if (accepted.length === 0) {
      return { dispatched: !modeChangedDuringAdmission, deferredIds };
    }

    // A mode switch can happen midway through a multi-container admission
    // pass. Dispatch the prefix that was already accepted, but return false so
    // callers retain the complete batch/digest state and do not mark rejected
    // suffix entries as notified. Subsequent watcher state reconciles accepted
    // operations normally while preserving the unaccepted entries for later.
    dispatchAccepted(accepted);
    return { dispatched: !modeChangedDuringAdmission, deferredIds };
  }

  getMetadata(): Record<string, unknown> {
    return {
      category: this.getCategory(),
    };
  }

  /**
   * Handle container update applied event.
   * Dismiss the stored notification for the updated container.
   * @param containerId
   */
  async handleContainerUpdateApplied(payload: ContainerUpdateAppliedEventPayload) {
    if (isDryRunUpdateApplied(payload)) {
      return;
    }
    const containerName = getContainerUpdateAppliedEventContainerName(payload);
    const payloadContainer =
      // Stryker disable next-line ConditionalExpression: a string payload reads .container as undefined, so the object check is redundant
      typeof payload === 'object' && payload !== null
        ? (payload as event.ContainerUpdateAppliedEventPayload).container
        : undefined;
    const containerId =
      getContainerNotificationKey(payloadContainer) ||
      (containerName
        ? getContainerNotificationKey(this.findContainerByBusinessId(containerName))
        : undefined) ||
      getContainerUpdateAppliedEventNotificationKey(payload);
    // Stryker disable next-line ConditionalExpression,BlockStatement: notificationResults has no undefined or empty key, so the lookup below returns early with the same result
    if (!containerId) {
      return;
    }

    const triggerResult = this.notificationResults.get(containerId);
    if (!triggerResult) {
      return;
    }
    try {
      this.log.info(`Dismissing notification for container ${containerId}`);
      await this.dismiss(containerId, triggerResult);
    } catch (e: unknown) {
      this.log.warn(
        `Error dismissing notification for container ${containerId} (${Trigger.getErrorMessage(e)})`,
      );
      this.log.debug(e);
    } finally {
      this.notificationResults.delete(containerId);
      // Clear any blocked-audit dedup entries so the next block emits a fresh audit event.
      this.clearAutoUpdateBlockedForContainerKey(containerId);
    }
  }

  /**
   * Dismiss a previously sent notification.
   * Override in trigger implementations that support notification deletion.
   * @param containerId the container identifier
   * @param triggerResult the result returned by trigger() when the notification was sent
   */
  async dismiss(_containerId: string, _triggerResult: unknown): Promise<void> {
    // do nothing by default
  }

  /**
   * Compose a single-container message with optional title.
   * Providers needing custom formatting should override formatTitleAndBody().
   */
  protected composeMessage(container: Container): string {
    const body = this.renderSimpleBody(container);
    if (this.configuration.disabletitle) {
      return body;
    }
    const title = this.renderSimpleTitle(container);
    return this.formatTitleAndBody(title, body);
  }

  /**
   * Compose a batch message with optional title.
   * Providers needing custom formatting should override formatTitleAndBody().
   *
   * `runtimeContext` (when supplied by the caller — e.g. the security-digest
   * cycle flush) carries a prerendered title/body that MUST be used verbatim
   * instead of re-rendering against `containers`, since the rows passed in
   * that path are not real `Container` objects (#328).
   */
  protected composeBatchMessage(
    containers: Container[],
    runtimeContext?: BatchRuntimeContext | unknown,
  ): string {
    const body = this.renderBatchBody(containers, runtimeContext);
    if (this.configuration.disabletitle) {
      return body;
    }
    const title = this.renderBatchTitle(containers, runtimeContext);
    return this.formatTitleAndBody(title, body);
  }

  /**
   * Format title and body into a single message string.
   * Override in subclasses for custom formatting (e.g. bold, markdown).
   */
  protected formatTitleAndBody(title: string, body: string): string {
    return `${title}\n\n${body}`;
  }

  /**
   * Build the container template context used by trigger body/title rendering.
   * Release notes bodies are shortened for notifications to avoid excessively long payloads.
   */
  private getNotificationServerName(container: Container): string {
    const agent = typeof container.agent === 'string' ? container.agent.trim() : '';
    return agent || getServerName();
  }

  private getNotificationWatcherSuffix(
    container: Container,
    notificationAgentPrefix: string,
    notificationServerName: string,
  ): string {
    const watcher = typeof container.watcher === 'string' ? container.watcher.trim() : '';
    if (!watcher || watcher === 'local' || watcher === 'agent') {
      return '';
    }

    if (
      notificationAgentPrefix &&
      watcher.toLowerCase() === notificationServerName.trim().toLowerCase()
    ) {
      return '';
    }

    return ` (${watcher})`;
  }

  private getNotificationAgentPrefix(container: Container): string {
    const agent = typeof container.agent === 'string' ? container.agent.trim() : '';
    if (agent) {
      return `[${agent}] `;
    }
    if (getAgents().length > 0) {
      return `[${getServerName()}] `;
    }
    return '';
  }

  protected getTemplateContainer(container: Container): TriggerTemplateContainer {
    const notificationAgentPrefix = this.getNotificationAgentPrefix(container);
    const notificationServerName = this.getNotificationServerName(container);
    const notificationWatcherSuffix = this.getNotificationWatcherSuffix(
      container,
      notificationAgentPrefix,
      notificationServerName,
    );
    const releaseNotes = container.result?.releaseNotes;
    if (!releaseNotes || typeof releaseNotes.body !== 'string') {
      return {
        ...container,
        notificationWatcherSuffix,
        notificationAgentPrefix,
        notificationServerName,
      };
    }

    return {
      ...container,
      notificationWatcherSuffix,
      notificationAgentPrefix,
      notificationServerName,
      result: {
        ...container.result,
        releaseNotes: {
          ...releaseNotes,
          body: truncateReleaseNotesBody(releaseNotes.body, TRIGGER_RELEASE_NOTES_BODY_MAX_LENGTH),
        },
      },
    };
  }

  private getStoredNotificationTemplate(
    notificationEvent: TriggerNotificationEvent | undefined,
    field: notificationStore.NotificationTemplateField,
    fallback: string,
  ): string {
    const ruleId: NotificationRuleId = notificationEvent?.kind ?? 'update-available';
    return notificationStore.getNotificationTemplate(ruleId, this.getId(), field) ?? fallback;
  }

  private buildNotificationPreviewContainer(ruleId: NotificationRuleId): Container {
    const notificationEvent =
      ruleId === 'update-available'
        ? undefined
        : ruleId === 'update-failed'
          ? { kind: ruleId, error: 'Example update failure', rollbackAttempted: true }
          : ruleId === 'security-alert'
            ? {
                kind: ruleId,
                details: '1 critical vulnerability',
                summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 1 },
                blockingCount: 1,
              }
            : ruleId === 'agent-disconnect'
              ? { kind: ruleId, agentName: 'preview-agent', reason: 'Connection timed out' }
              : ruleId === 'agent-reconnect'
                ? { kind: ruleId, agentName: 'preview-agent' }
                : ruleId === 'container-unhealthy'
                  ? { kind: ruleId, health: 'unhealthy', previousHealth: 'healthy' }
                  : ruleId === 'container-stopped' || ruleId === 'container-exited'
                    ? { kind: ruleId, exitCode: ruleId === 'container-exited' ? 1 : 0 }
                    : ruleId === 'container-oom-killed'
                      ? { kind: ruleId, exitCode: 137, reason: 'out of memory' }
                      : ruleId === 'container-restart-loop'
                        ? { kind: ruleId, exitCode: 1, restartCount: 3, windowSeconds: 300 }
                        : ruleId === 'auth-abuse'
                          ? {
                              kind: ruleId,
                              scope: 'ip',
                              source: '203.0.113.7',
                              failedAttempts: 25,
                              windowSeconds: 900,
                              lockoutSeconds: 900,
                            }
                          : ruleId === 'gpu-threshold'
                            ? {
                                kind: ruleId,
                                state: 'firing',
                                metric: 'temperature',
                                gpuName: 'GPU 0',
                                model: 'NVIDIA L4',
                                host: 'local',
                                title: 'GPU 0 on local: temperature over its limit',
                                summary:
                                  'GPU 0 (NVIDIA L4) on local: temperature 91 °C, at or above the 84 °C limit for 300 seconds. Containers given this GPU: frigate.',
                                containerList: 'frigate',
                              }
                            : ruleId === 'agent-version-mismatch'
                              ? {
                                  kind: ruleId,
                                  agentName: 'preview-agent',
                                  agentVersion: '1.8.0',
                                  controllerVersion: '1.9.0',
                                  difference: 'minor',
                                }
                              : ruleId === 'maturity-cleared'
                                ? {
                                    kind: ruleId,
                                    pendingSince: '2026-01-01T00:00:00.000Z',
                                    minAgeDays: 7,
                                  }
                                : ruleId === 'update-pending-approval'
                                  ? {
                                      kind: ruleId,
                                      approvalId: 'preview-approval',
                                      approvalUrl:
                                        'https://drydock.example.com/approvals?id=preview-approval',
                                      fromRef: '1.0.0',
                                      toRef: '1.1.0',
                                    }
                                  : ruleId === 'autoheal-gave-up'
                                    ? { kind: ruleId, attempts: 3, lastStatus: 'unhealthy' }
                                    : ruleId === 'container-rolled-back'
                                      ? {
                                          kind: ruleId,
                                          failed: false,
                                          trigger: 'health-window',
                                          reason: 'the health check reported unhealthy',
                                          fromVersion: '1.0.0',
                                          toVersion: '1.1.0',
                                        }
                                      : { kind: ruleId };

    return {
      id: 'drydock-preview',
      name: 'drydock-preview',
      displayName: 'Drydock Preview',
      displayIcon: '',
      watcher: 'local',
      status: 'running',
      image: {
        id: 'sha256:preview',
        registry: { name: 'ghcr', url: 'https://ghcr.io' },
        name: 'getwud/drydock',
        tag: { value: '1.0.0', semver: true },
        digest: { watch: true, value: 'sha256:current' },
        architecture: 'amd64',
        os: 'linux',
      },
      result: {
        tag: '1.1.0',
        digest: 'sha256:updated',
        link: 'https://github.com/getwud/drydock/releases/tag/v1.1.0',
        releaseNotes: {
          title: 'Drydock 1.1.0',
          body: 'Example release notes for the notification preview.',
          url: 'https://github.com/getwud/drydock/releases/tag/v1.1.0',
          publishedAt: '2026-01-01T00:00:00.000Z',
          provider: 'github',
        },
      },
      security: {
        updateScan: {
          scanner: 'trivy',
          image: 'ghcr.io/getwud/drydock:1.1.0',
          scannedAt: '2026-01-01T00:00:00.000Z',
          status: 'blocked',
          blockSeverities: ['CRITICAL'],
          blockingCount: 1,
          summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 1 },
          vulnerabilities: [
            {
              id: 'CVE-2026-0001',
              packageName: 'example-package',
              installedVersion: '1.0.0',
              fixedVersion: '1.0.1',
              severity: 'CRITICAL',
            },
          ],
        },
      },
      updateAvailable: true,
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '1.1.0',
        semverDiff: 'minor',
      },
      notificationEvent:
        ruleId === 'container-resource-threshold'
          ? resourceNotification({
              state: 'firing',
              metric: 'cpu',
              value: 95,
              limit: 90,
              forSeconds: 60,
            })
          : notificationEvent,
    } as Container;
  }

  previewNotificationTemplates(
    ruleId: string,
    templates: notificationStore.NotificationTemplateOverride = {},
  ): Required<notificationStore.NotificationTemplateOverride> {
    if (!NOTIFICATION_RULE_IDS.has(ruleId as NotificationRuleId)) {
      throw new Error(`Unsupported notification rule: ${ruleId}`);
    }
    const previewContainer = this.buildNotificationPreviewContainer(ruleId as NotificationRuleId);
    const previewContainers = [
      previewContainer,
      { ...previewContainer, id: 'drydock-preview-2', name: 'drydock-preview-2' },
    ];
    const notificationEvent = getNotificationEvent(previewContainer);
    const resolvePreviewTemplate = (
      field: notificationStore.NotificationTemplateField,
      defaults: Partial<Record<TriggerNotificationEvent['kind'], string>>,
      fallback: string,
    ) =>
      templates[field] ??
      this.getStoredNotificationTemplate(
        notificationEvent,
        field,
        resolveNotificationTemplate(notificationEvent, defaults, fallback),
      );

    return {
      simpleTitle: renderSimple(
        resolvePreviewTemplate(
          'simpleTitle',
          NOTIFICATION_SIMPLE_TITLE_TEMPLATES,
          this.configuration.simpletitle ?? '',
        ),
        this.getTemplateContainer(previewContainer),
      ),
      simpleBody: renderSimple(
        resolvePreviewTemplate(
          'simpleBody',
          NOTIFICATION_SIMPLE_BODY_TEMPLATES,
          this.configuration.simplebody ?? '',
        ),
        this.getTemplateContainer(previewContainer),
      ),
      batchTitle: renderBatch(
        resolvePreviewTemplate(
          'batchTitle',
          NOTIFICATION_BATCH_TITLE_TEMPLATES,
          this.configuration.batchtitle ?? '',
        ),
        previewContainers,
      ),
    };
  }

  /**
   * Render trigger title simple.
   * @param container
   * @returns {*}
   */
  renderSimpleTitle(container: Container) {
    const notificationEvent = getNotificationEvent(container);
    const defaultTemplate = resolveNotificationTemplate(
      notificationEvent,
      NOTIFICATION_SIMPLE_TITLE_TEMPLATES,
      this.configuration.simpletitle ?? '',
    );
    const template = this.getStoredNotificationTemplate(
      notificationEvent,
      'simpleTitle',
      defaultTemplate,
    );
    return renderSimple(template, this.getTemplateContainer(container));
  }

  /**
   * Render trigger body simple.
   * @param container
   * @returns {*}
   */
  renderSimpleBody(container: Container) {
    const notificationEvent = getNotificationEvent(container);
    const defaultTemplate = resolveNotificationTemplate(
      notificationEvent,
      NOTIFICATION_SIMPLE_BODY_TEMPLATES,
      this.configuration.simplebody ?? '',
    );
    const template = this.getStoredNotificationTemplate(
      notificationEvent,
      'simpleBody',
      defaultTemplate,
    );
    return renderSimple(template, this.getTemplateContainer(container));
  }

  /**
   * Render trigger title batch.
   *
   * When `runtimeContext.title` is set the caller has already rendered the
   * title (e.g. security-alert-digest) — return it verbatim. See #328.
   */
  renderBatchTitle(containers: Container[], runtimeContext?: BatchRuntimeContext | unknown) {
    const overrideTitle = getRuntimeContextString(runtimeContext, 'title');
    if (overrideTitle !== undefined) {
      return overrideTitle;
    }
    const notificationEvent =
      // Stryker disable next-line ConditionalExpression,EqualityOperator: getNotificationEvent(undefined) returns undefined, the same as the empty-batch branch
      containers.length > 0 ? getNotificationEvent(containers[0]) : undefined;
    const defaultTemplate = resolveNotificationTemplate(
      notificationEvent,
      NOTIFICATION_BATCH_TITLE_TEMPLATES,
      this.configuration.batchtitle ?? '',
    );
    const template = this.getStoredNotificationTemplate(
      notificationEvent,
      'batchTitle',
      defaultTemplate,
    );
    return renderBatch(template, containers);
  }

  /**
   * Render trigger body batch.
   *
   * When `runtimeContext.body` is set the caller has already rendered the
   * body (e.g. security-alert-digest) — return it verbatim. See #328.
   */
  renderBatchBody(containers: Container[], runtimeContext?: BatchRuntimeContext | unknown) {
    const overrideBody = getRuntimeContextString(runtimeContext, 'body');
    if (overrideBody !== undefined) {
      return overrideBody;
    }
    return containers.map((container) => `- ${this.renderSimpleBody(container)}\n`).join('\n');
  }
}

export default Trigger;
