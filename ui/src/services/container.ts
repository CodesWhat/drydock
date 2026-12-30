import { i18n } from '../boot/i18n';
import type {
  ApiContainerTrigger,
  ApiContainerUpdateOperation,
  ApiNotificationSkip,
  ApiUnassociatedContainerTrigger,
} from '../types/api';
import type { DependencyGraph, UpdateChainPreview } from '../types/container';
import { extractCollectionData, readJsonResponse } from '../utils/api';
import type { ApiContainerInput } from '../utils/container-mapper';
import { normalizeReleaseNotes } from '../utils/container-mapper';
import { ApiError, errorMessage } from '../utils/error';
import type { LastKnownKey } from '../utils/last-known';
import { withLastKnown } from './last-known';

interface ContainerGroupMember {
  id: string;
  name: string;
  displayName: string;
  updateAvailable: boolean;
}

interface ContainerGroup {
  name: string | null;
  containers: ContainerGroupMember[];
  containerCount: number;
  updatesAvailable: number;
}

interface ContainerSbomResult extends Record<string, unknown> {
  generatedAt?: string;
  document?: unknown;
}

interface ContainerSummary {
  containers: {
    total: number;
    running: number;
    stopped: number;
  };
  security: {
    issues: number;
  };
}

type ContainerRecentStatus = 'updated' | 'pending' | 'failed';

interface ContainerRecentStatusResponse {
  statuses: Record<string, ContainerRecentStatus>;
  statusesByIdentity: Record<string, ContainerRecentStatus>;
}

interface GetAllContainersOptions {
  includeVulnerabilities?: boolean;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}

interface AggregatedSecuritySummary {
  unknown: number;
  low: number;
  medium: number;
  high: number;
  critical: number;
}

interface AggregatedSecurityVulnerability {
  id: string;
  severity: string;
  package: string;
  version: string;
  fixedIn: string | null;
  title: string;
  target: string;
  primaryUrl: string;
  publishedDate: string;
  /** Present and true only when the CVE is in the CISA KEV catalog. */
  kev?: boolean;
}

interface AggregatedSecurityImage {
  /** Container label. Servers that predate the identity fields also use it as the image. */
  image: string;
  containerName?: string;
  imageName?: string;
  imageKey?: string;
  containerIds: string[];
  updateSummary?: AggregatedSecuritySummary;
  vulnerabilities: AggregatedSecurityVulnerability[];
}

interface AggregatedSecurityScanFailure {
  image: string;
  containerIds: string[];
  error: string;
  failedAt: string;
}

interface SecurityVulnerabilityOverview {
  totalContainers: number;
  scannedContainers: number;
  latestScannedAt: string | null;
  images: AggregatedSecurityImage[];
  /** Absent on servers that predate scan failure reporting. */
  scanFailures?: AggregatedSecurityScanFailure[];
}

interface ContainerTriggerRequest {
  containerId: string;
  triggerType: string;
  triggerName: string;
  triggerAgent?: string;
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'aborted' in value &&
    typeof (value as AbortSignal).addEventListener === 'function'
  );
}

function toPositiveInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}

function toNonNegativeInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

function buildContainerQueryString(options: GetAllContainersOptions): string {
  const query = new URLSearchParams();
  if (options.includeVulnerabilities) {
    query.set('includeVulnerabilities', 'true');
  }
  const limit = toPositiveInteger(options.limit);
  if (limit !== undefined) {
    query.set('limit', `${limit}`);
  }
  const offset = toNonNegativeInteger(options.offset);
  if (offset !== undefined) {
    query.set('offset', `${offset}`);
  }
  const queryString = query.toString();
  return queryString.length > 0 ? `?${queryString}` : '';
}

const LAST_KNOWN_CONTAINER_LIST_KEYS: Record<string, LastKnownKey | undefined> = {
  '': 'containers',
  '?includeVulnerabilities=true': 'containers-vulnerabilities',
};

async function getAllContainers(
  optionsOrSignal: GetAllContainersOptions | AbortSignal = {},
): Promise<ApiContainerInput[]> {
  const options = isAbortSignal(optionsOrSignal) ? { signal: optionsOrSignal } : optionsOrSignal;
  const queryString = buildContainerQueryString(options);
  const load = async () => {
    const response = await fetch(`/api/v1/containers${queryString}`, {
      credentials: 'include',
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      throw new Error(
        `${i18n.global.t('containersView.error.loadFailed')} (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
      );
    }
    const payload = await readJsonResponse(response, 'Containers API');
    return extractCollectionData<ApiContainerInput>(payload);
  };
  // Paged or otherwise parameterised lists are not remembered: only the two
  // whole-list shapes the views render are.
  const lastKnownKey = LAST_KNOWN_CONTAINER_LIST_KEYS[queryString];
  return lastKnownKey ? withLastKnown(lastKnownKey, load) : load();
}

async function getContainerSummary(): Promise<ContainerSummary> {
  return withLastKnown('container-summary', async () => {
    const response = await fetch('/api/v1/containers/summary', {
      credentials: 'include',
    });
    if (!response.ok) {
      throw new Error(`Failed to get container summary: ${response.statusText}`);
    }
    return readJsonResponse<ContainerSummary>(response, 'Container summary API');
  });
}

async function getContainerRecentStatus(): Promise<ContainerRecentStatusResponse> {
  return withLastKnown('container-recent-status', async () => {
    const response = await fetch('/api/v1/containers/recent-status', {
      credentials: 'include',
    });
    if (!response.ok) {
      throw new Error(
        `${i18n.global.t('dashboardView.dataLoadFailed')} (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
      );
    }
    return readJsonResponse<ContainerRecentStatusResponse>(response, 'Container recent status API');
  });
}

async function refreshAllContainers() {
  const response = await fetch(`/api/v1/containers/watch`, {
    method: 'POST',
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(
      `${i18n.global.t('containersView.error.recheckFailed')} (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
    );
  }
  // `incomplete` names the watchers whose scan could not see every container.
  return readJsonResponse<{ incomplete?: string[] }>(response, 'Container refresh API');
}

function actionHttpFailure(response: Response, message: string): string {
  return `${message} (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`;
}

async function refreshContainer(containerId: string) {
  const response = await fetch(`/api/v1/containers/${containerId}/watch`, {
    method: 'POST',
    credentials: 'include',
  });
  if (response.status === 404) {
    return undefined;
  }
  if (!response.ok) {
    throw new Error(
      actionHttpFailure(
        response,
        i18n.global.t('containerComponents.actionToasts.recheckFailedDetail', {
          name: containerId,
        }),
      ),
    );
  }
  return readJsonResponse(response, 'Container refresh API');
}

async function deleteContainer(containerId: string) {
  const response = await fetch(`/api/v1/containers/${containerId}`, {
    method: 'DELETE',
    credentials: 'include',
    headers: {
      'X-DD-Confirm-Action': 'container-delete',
    },
  });
  if (!response.ok) {
    throw new Error(
      actionHttpFailure(
        response,
        i18n.global.t('containerComponents.actionToasts.deleteFailedDetail', { name: containerId }),
      ),
    );
  }
  return response;
}

async function getContainerTriggers(containerId: string) {
  const response = await fetch(`/api/v1/containers/${containerId}/triggers`, {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(`Failed to get triggers for container ${containerId}: ${response.statusText}`);
  }
  const payload = await readJsonResponse(response, 'Container triggers API');
  return extractCollectionData<Record<string, unknown>>(payload);
}

/**
 * GET /api/v1/containers/:id/triggers — single request for both the associated trigger list
 * (`data`) and the unassociated-trigger reason list (`unassociatedTriggers`, DR-78). Reading both
 * from one response, instead of issuing the request twice, avoids the trigger/agent/label
 * configuration changing between two separate round trips and briefly showing a trigger in both
 * lists or neither.
 */
async function getContainerTriggersWithReasons(containerId: string): Promise<{
  data: ApiContainerTrigger[];
  unassociatedTriggers: ApiUnassociatedContainerTrigger[];
  notificationSkips: ApiNotificationSkip[];
}> {
  const response = await fetch(`/api/v1/containers/${containerId}/triggers`, {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(
      `${i18n.global.t('containerComponents.triggers.toasts.loadFailed')} (${containerId}) (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
    );
  }
  const payload = await readJsonResponse(response, 'Container triggers API');
  const envelope = payload as { unassociatedTriggers?: unknown; notificationSkips?: unknown };
  return {
    data: extractCollectionData<ApiContainerTrigger>(payload),
    unassociatedTriggers: Array.isArray(envelope.unassociatedTriggers)
      ? (envelope.unassociatedTriggers as ApiUnassociatedContainerTrigger[])
      : [],
    notificationSkips: Array.isArray(envelope.notificationSkips)
      ? (envelope.notificationSkips as ApiNotificationSkip[])
      : [],
  };
}

async function runTrigger({
  containerId,
  triggerType,
  triggerName,
  triggerAgent,
}: ContainerTriggerRequest) {
  const url = triggerAgent
    ? `/api/v1/containers/${containerId}/triggers/${triggerType}/${triggerName}/${triggerAgent}`
    : `/api/v1/containers/${containerId}/triggers/${triggerType}/${triggerName}`;
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`Failed to run trigger ${triggerType}/${triggerName}: ${response.statusText}`);
  }
  return readJsonResponse(response, 'Container trigger API');
}

async function getContainerLogs(containerId: string, tail: number = 100) {
  const response = await fetch(`/api/v1/containers/${containerId}/logs?tail=${tail}`, {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(`Failed to get logs for container ${containerId}: ${response.statusText}`);
  }
  return readJsonResponse<{ logs: string }>(response, 'Container logs API');
}

async function getContainerUpdateOperations(
  containerId: string,
): Promise<ApiContainerUpdateOperation[]> {
  const response = await fetch(`/api/v1/containers/${containerId}/update-operations`, {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(
      `${i18n.global.t('containerComponents.backups.operationHistoryLoadFailed')} (${containerId}) (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
    );
  }
  const payload = await readJsonResponse(response, 'Container update operations API');
  return extractCollectionData<ApiContainerUpdateOperation>(payload);
}

async function getContainerVulnerabilities(containerId: string) {
  const response = await fetch(`/api/v1/containers/${containerId}/vulnerabilities`, {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(
      `${i18n.global.t('containerComponents.security.loadVulnerabilitiesFailed')} (${containerId}) (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
    );
  }
  return readJsonResponse<Record<string, unknown>>(response, 'Container vulnerabilities API');
}

async function getSecurityVulnerabilityOverview(): Promise<SecurityVulnerabilityOverview> {
  const response = await fetch('/api/v1/containers/security/vulnerabilities', {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error(
      `${i18n.global.t('containerComponents.vulnerabilities.loadFailed')} (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
    );
  }
  return readJsonResponse<SecurityVulnerabilityOverview>(response, 'Container vulnerabilities API');
}

async function getContainerSbom(containerId: string, format: string = 'spdx-json') {
  const response = await fetch(
    `/api/v1/containers/${containerId}/sbom?format=${encodeURIComponent(format)}`,
    {
      credentials: 'include',
    },
  );
  if (!response.ok) {
    throw new Error(
      `${i18n.global.t('containerComponents.sbomDetail.loadFailed')} (${containerId}) (HTTP ${response.status})${response.statusText ? `: ${response.statusText}` : ''}`,
    );
  }
  return readJsonResponse<ContainerSbomResult>(response, 'Container SBOM API');
}

async function updateContainerPolicy(
  containerId: string,
  action: string,
  payload: Record<string, unknown> = {},
) {
  const response = await fetch(`/api/v1/containers/${containerId}/update-policy`, {
    method: 'PATCH',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action,
      ...payload,
    }),
  });
  if (!response.ok) {
    let details = '';
    try {
      const body = await readJsonResponse<{ error?: unknown }>(response, 'Container policy API');
      details = body?.error ? ` (${body.error})` : '';
    } catch (e: unknown) {
      console.debug(`Unable to parse policy update response payload: ${errorMessage(e)}`);
      // Ignore parsing error and fallback to status text.
    }
    throw new Error(
      `${actionHttpFailure(response, `${i18n.global.t('containerComponents.policy.toasts.failedDetail')} (${action})`)}${details}`,
    );
  }
  return readJsonResponse(response, 'Container policy API');
}

async function getContainerGroups(): Promise<ContainerGroup[]> {
  return withLastKnown('container-groups', async () => {
    const response = await fetch('/api/v1/containers/groups', { credentials: 'include' });
    if (!response.ok) {
      throw new Error(`Failed to get container groups: ${response.statusText}`);
    }
    const payload = await readJsonResponse(response, 'Container groups API');
    return extractCollectionData<ContainerGroup>(payload);
  });
}

/**
 * GET /api/v1/containers/dependencies — full resolved dependency graph over
 * every known container (#219). Backs the cycle-detected badge and any
 * future dependency-graph visualization; the badge counts themselves ride
 * along on the regular container list payload (dependencyCount/dependentCount).
 */
async function getContainerDependencies(): Promise<DependencyGraph> {
  const response = await fetch('/api/v1/containers/dependencies', { credentials: 'include' });
  if (!response.ok) {
    throw new Error(`Failed to get container dependencies: ${response.statusText}`);
  }
  return readJsonResponse<DependencyGraph>(response, 'Container dependencies API');
}

/**
 * POST /api/v1/containers/:id/update-chain-preview — dry-run wave preview
 * for the dependency chain rooted at containerId (#219). Calls the exact
 * same pure graph functions the real dispatch and the bulk update endpoint
 * use, so this can never drift from what an accepted update actually runs.
 */
async function previewUpdateChain(containerId: string): Promise<UpdateChainPreview> {
  const response = await fetch(
    `/api/v1/containers/${encodeURIComponent(containerId)}/update-chain-preview`,
    {
      method: 'POST',
      credentials: 'include',
    },
  );
  if (!response.ok) {
    throw new Error(
      actionHttpFailure(
        response,
        i18n.global.t('containerComponents.confirmDialogs.dependencyGroup.previewFailedDetail', {
          name: containerId,
        }),
      ),
    );
  }
  return readJsonResponse<UpdateChainPreview>(response, 'Container update-chain preview API');
}

interface DependencyGroupUpdateAccepted {
  containerId: string;
  containerName: string;
  operationId: string;
  wave: number;
  actionKind: 'update' | 'restart';
}

interface DependencyGroupUpdateRejected {
  containerId: string;
  containerName: string;
  statusCode: number;
  message: string;
}

interface DependencyGroupUpdateResult {
  message: string;
  accepted: DependencyGroupUpdateAccepted[];
  rejected: DependencyGroupUpdateRejected[];
}

/**
 * POST /api/v1/dependency-groups/:rootId/update — bulk-update every
 * container in the dependency chain rooted at rootId (#219). Destructive-
 * confirmation-gated, same as deleteContainer. `expectedContainerIds` binds
 * the request to the exact chain the caller last previewed (previewUpdateChain)
 * — the backend rejects with 409 (surfaced as an ApiError with status 409)
 * if the live chain no longer matches.
 */
async function updateDependencyGroup(
  rootId: string,
  expectedContainerIds?: string[],
): Promise<DependencyGroupUpdateResult> {
  const response = await fetch(`/api/v1/dependency-groups/${encodeURIComponent(rootId)}/update`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-DD-Confirm-Action': 'dependency-group-update',
    },
    body: JSON.stringify(expectedContainerIds !== undefined ? { expectedContainerIds } : {}),
  });
  if (!response.ok) {
    let details = '';
    try {
      const body = await readJsonResponse<{ error?: unknown }>(
        response,
        'Dependency group update API',
      );
      details = body?.error ? ` (${body.error})` : '';
    } catch (e: unknown) {
      console.debug(`Unable to parse dependency group update response payload: ${errorMessage(e)}`);
    }
    throw new ApiError(
      `${actionHttpFailure(response, i18n.global.t('containerComponents.confirmDialogs.dependencyGroup.failedDetail', { name: rootId }))}${details}`,
      response.status,
    );
  }
  return readJsonResponse<DependencyGroupUpdateResult>(response, 'Dependency group update API');
}

interface BulkScanResponse {
  cycleId: string;
  scheduledCount: number;
  requestId?: string;
}

async function scanAllContainersApi(
  signal?: AbortSignal,
  requestId?: string,
): Promise<BulkScanResponse> {
  const response = await fetch('/api/v1/containers/scan-all', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    ...(requestId ? { body: JSON.stringify({ requestId }) } : {}),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    let message = i18n.global.t('securityView.scanFailed');
    try {
      const body = await readJsonResponse<{ error?: unknown }>(response, 'Container scan API');
      if (typeof body?.error === 'string' && body.error.trim()) {
        message = body.error;
      }
    } catch (e: unknown) {
      console.debug(`Unable to parse scan-all response payload: ${errorMessage(e)}`);
    }
    throw new ApiError(message, response.status);
  }
  return readJsonResponse<BulkScanResponse>(response, 'Container scan API');
}

async function scanContainer(containerId: string, signal?: AbortSignal) {
  const response = await fetch(`/api/v1/containers/${containerId}/scan`, {
    method: 'POST',
    credentials: 'include',
    ...(signal ? { signal } : {}),
  });
  if (response.status === 429) {
    // The slot was still busy after the server's bounded wait. Say so plainly rather than as an HTTP failure.
    throw new ApiError(i18n.global.t('containerComponents.actionToasts.scanBusy'), 429);
  }
  if (!response.ok) {
    let details = '';
    try {
      const body = await readJsonResponse<{ error?: unknown }>(response, 'Container scan API');
      details = body?.error ? ` (${body.error})` : '';
    } catch (e: unknown) {
      console.debug(`Unable to parse scan response payload: ${errorMessage(e)}`);
    }
    throw new ApiError(
      `${actionHttpFailure(response, i18n.global.t('containerComponents.actionToasts.scanFailedDetail', { name: containerId }))}${details}`,
      response.status,
    );
  }
  return readJsonResponse(response, 'Container scan API');
}

async function getContainerReleaseNotes(containerId: string) {
  const response = await fetch(`/api/v1/containers/${containerId}/release-notes`, {
    credentials: 'include',
  });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(
      `Failed to get release notes for container ${containerId}: ${response.statusText}`,
    );
  }
  return readJsonResponse(response, 'Container release notes API');
}

async function getContainerIntermediateReleaseNotes(containerId: string, from: string, to: string) {
  const params = new URLSearchParams({ from, to });
  const response = await fetch(
    `/api/v1/containers/${containerId}/intermediate-release-notes?${params.toString()}`,
    { credentials: 'include' },
  );
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(
      `Failed to get intermediate release notes for container ${containerId}: ${response.statusText}`,
    );
  }
  const payload = await readJsonResponse<{ releaseNotes?: unknown[]; hiddenCount?: number }>(
    response,
    'Container intermediate release notes API',
  );
  const releaseNotes = Array.isArray(payload?.releaseNotes)
    ? payload.releaseNotes
        .map((rn) => normalizeReleaseNotes(rn as never))
        .filter((rn): rn is NonNullable<typeof rn> => rn !== null)
    : [];
  const hiddenCount =
    typeof payload?.hiddenCount === 'number' && payload.hiddenCount > 0 ? payload.hiddenCount : 0;
  return { releaseNotes, hiddenCount };
}

async function getUpdateOperationById(
  operationId: string,
): Promise<ApiContainerUpdateOperation | null> {
  const response = await fetch(`/api/v1/update-operations/${encodeURIComponent(operationId)}`, {
    credentials: 'include',
  });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Failed to get update operation ${operationId}: ${response.statusText}`);
  }
  return readJsonResponse<ApiContainerUpdateOperation>(response, 'Container update operation API');
}

interface RevealedContainerEnv {
  env: { key: string; value: string; sensitive: boolean }[];
}

async function revealContainerEnv(containerId: string) {
  const response = await fetch(`/api/v1/containers/${containerId}/env/reveal`, {
    method: 'POST',
    credentials: 'include',
  });
  if (!response.ok) {
    // Reveal reads the live env from Docker, so the server's own reason (for example
    // an agent that needs upgrading) is what the user needs to see.
    let serverMessage: string | undefined;
    try {
      const body = await readJsonResponse<{ error?: unknown }>(response, 'Container env API');
      if (typeof body?.error === 'string' && body.error.trim()) {
        serverMessage = body.error;
      }
    } catch (e: unknown) {
      console.debug(`Unable to parse env reveal error payload: ${errorMessage(e)}`);
    }
    if (serverMessage) {
      throw new Error(serverMessage);
    }
    throw new Error(
      actionHttpFailure(response, i18n.global.t('containerComponents.sideTabContent.revealFailed')),
    );
  }
  return readJsonResponse<RevealedContainerEnv>(response, 'Container env API');
}

export type { ContainerGroup };
export {
  deleteContainer,
  getAllContainers,
  getContainerDependencies,
  getContainerGroups,
  getContainerIntermediateReleaseNotes,
  getContainerLogs,
  getContainerRecentStatus,
  getContainerReleaseNotes,
  getContainerSbom,
  getContainerSummary,
  getContainerTriggers,
  getContainerTriggersWithReasons,
  getContainerUpdateOperations,
  getContainerVulnerabilities,
  getSecurityVulnerabilityOverview,
  getUpdateOperationById,
  previewUpdateChain,
  refreshAllContainers,
  refreshContainer,
  revealContainerEnv,
  runTrigger,
  scanAllContainersApi,
  scanContainer,
  updateContainerPolicy,
  updateDependencyGroup,
};
