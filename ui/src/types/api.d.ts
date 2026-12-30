import type {
  ContainerUpdateOperationKind,
  ContainerUpdateOperationPhase,
  ContainerUpdateOperationStatus,
} from './update-operation';

/** Base shape returned by /api/{triggers,watchers,registries,authentications} endpoints. */
export interface ApiComponent {
  id: string;
  type: string;
  name: string;
  configuration: Record<string, unknown>;
  agent?: string;
  metadata?: Record<string, unknown>;
}

/** Names-only identity returned by GET /api/v1/agents/roster. */
export interface ApiAgentIdentity {
  name: string;
}

export type ApiComponentResponse = Omit<ApiComponent, 'configuration'> & {
  configuration: unknown;
};

/** Agent shape returned by GET /api/agents. */
export interface ApiAgent {
  name: string;
  host: string;
  port?: number;
  connected: boolean;
  version?: string;
  build?: string;
  os?: string;
  arch?: string;
  cpus?: number;
  memoryGb?: number;
  hostMetricsUnavailable?: boolean;
  uptimeSeconds?: number;
  lastSeen?: string;
  logLevel?: string;
  pollInterval?: string;
  /** `hook-labels-trusted`: agent predates 1.7.0 and still trusts image-baked hook labels. */
  warnings?: string[];
  /** True for a Portwing agent, which has no Drydock env reveal or agent log routes. */
  portwing?: boolean;
  /** The Portwing agent ID this controller signs v3 requests for, and where it came from. */
  audiencePin?: { agentId: string; source: 'pin' | 'config' };
  /** The last `X-Portwing-Reason` the agent answered with, explained. Absent once it accepts requests. */
  authFailure?: { reason: string; message: string; at: string };
  containers: { total: number; running: number; stopped: number };
  images?: number;
}

/** Single entry from GET /api/agents/:name/log. */
export interface ApiAgentLogEntry {
  timestamp?: number | string;
  displayTimestamp?: string;
  level?: string;
  component?: string;
  msg?: string;
  message?: string;
}

/** Watcher configuration subset used by DashboardView. */
export interface ApiWatcherConfiguration {
  maintenanceWindow?: string;
  maintenancewindow?: string;
  maintenanceWindowOpen?: boolean;
  maintenancewindowopen?: boolean;
  maintenanceNextWindow?: string;
  maintenancenextwindow?: string;
  [key: string]: unknown;
}

/** Trigger associated with a container (from GET /api/containers/:id/triggers). */
export interface ApiContainerTrigger {
  id?: string;
  type: string;
  name: string;
  agent?: string;
  configuration?: Record<string, unknown>;
  threshold?: string;
  /**
   * Action-policy resolver verdict (spec-6.0.1-action-policy.md) for this trigger against the
   * requested container. Only present for docker/dockercompose (update-action) triggers —
   * notification and command triggers have no automatic-execution policy.
   */
  resolvedState?: 'blocked' | 'manual' | 'auto';
}

/**
 * Why a trigger does not apply to the requested container (DR-78), from
 * GET /api/containers/:id/triggers' `unassociatedTriggers` list.
 */
export type ApiTriggerAssociationReason =
  | 'agentOwnership'
  | 'structuralIncompatibility'
  | 'labelScope';

/** Last reason a notification trigger skipped a container (from GET /api/containers/:id/triggers). */
export interface ApiNotificationSkip {
  trigger: string;
  reason:
    | 'rule-disabled'
    | 'threshold-not-met'
    | 'trigger-excluded'
    | 'once-already-sent'
    | 'recently-applied'
    | 'digest-buffered';
  at: string;
}

/** One container a notification trigger skipped (from GET /api/v1/triggers/{type}/{name}/skips). */
export interface ApiTriggerSkip {
  containerId: string;
  containerName: string | null;
  reason: ApiNotificationSkip['reason'];
  at: string;
}

export interface ApiTriggerSkipsPage {
  data: ApiTriggerSkip[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

/** Trigger that does not apply to a container (from GET /api/containers/:id/triggers). */
export interface ApiUnassociatedContainerTrigger {
  id: string;
  type: string;
  name: string;
  agent?: string;
  reason: ApiTriggerAssociationReason;
}

export type ApiContainerUpdateOperationStatus = ContainerUpdateOperationStatus;
export type ApiContainerUpdateOperationPhase = ContainerUpdateOperationPhase;

/** Persisted update-operation history entry from GET /api/containers/:id/update-operations. */
export interface ApiContainerUpdateOperation {
  id: string;
  kind?: ContainerUpdateOperationKind;
  status: ApiContainerUpdateOperationStatus;
  phase: ApiContainerUpdateOperationPhase;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  batchId?: string;
  queuePosition?: number;
  queueTotal?: number;
  containerId?: string;
  containerName?: string;
  triggerName?: string;
  oldContainerId?: string;
  oldName?: string;
  tempName?: string;
  oldContainerWasRunning?: boolean;
  oldContainerStopped?: boolean;
  newContainerId?: string;
  fromVersion?: string;
  toVersion?: string;
  targetImage?: string;
  rollbackReason?: string;
  lastError?: string;
}

/** SBOM document shape from GET /api/containers/:id/sbom. */
export interface ApiSbomDocument {
  packages?: unknown[];
  components?: unknown[];
  [key: string]: unknown;
}

/** Vulnerability entry from security scan results. */
export interface ApiVulnerability {
  id?: string;
  target?: string;
  packageName?: string;
  package?: string;
  installedVersion?: string;
  version?: string;
  fixedVersion?: string;
  fixedIn?: string | null;
  severity?: string;
  title?: string;
  Title?: string;
  primaryUrl?: string;
  PrimaryURL?: string;
  publishedDate?: string;
}
