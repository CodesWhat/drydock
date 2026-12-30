import type { Request, Response } from 'express';
import {
  AgentContainerNotFoundError,
  AgentEnvRevealUnsupportedError,
} from '../../../agent/AgentClient.js';
import * as event from '../../../event/index.js';
import type { Container, ContainerReport } from '../../../model/container.js';
import { toApiUpdateOperation } from '../../../store/update-operation.js';
import { triggerManualWatch } from '../../../watchers/manual-watch.js';
import { formatContainerEnv } from '../../../watchers/providers/docker/runtime-details.js';
import { sendErrorResponse } from '../../error-response.js';
import { buildPaginationLinks } from '../../pagination-links.js';
import { sanitizePreviewErrorReason } from '../../preview-errors.js';
import { isIdentityPrincipal } from '../../principal.js';
import type {
  CrudHandlerContext,
  LocalContainerWatcher,
  WatchContainersBody,
  WatchTarget,
} from '../crud-context.js';
import { normalizeContainerListPagination, paginateCollection } from '../filters.js';
import { getPathParamValue } from '../request-helpers.js';
import { isSensitiveEnvEntry } from '../shared.js';
import { getContainerOrNotFound, resolveWatcherIdForContainer } from './common.js';
import { buildContainerListResponse } from './list.js';

const WATCH_CONTAINERS_MAX_IDS = 200;

function parseWatchContainersBody(body: unknown): { body?: WatchContainersBody; error?: string } {
  if (body === undefined || body === null) {
    return { body: {} };
  }

  if (typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be an object' };
  }

  const requestBody = body as Record<string, unknown>;
  const unknownKeys = Object.keys(requestBody).filter((key) => key !== 'containerIds');
  if (unknownKeys.length > 0) {
    return { error: `Unknown request properties: ${unknownKeys.join(', ')}` };
  }

  const { containerIds } = requestBody;
  if (containerIds === undefined) {
    return { body: {} };
  }
  if (!Array.isArray(containerIds)) {
    return { error: 'containerIds must be an array of non-empty strings' };
  }
  if (containerIds.length === 0) {
    return { error: 'containerIds must not be empty' };
  }
  if (containerIds.length > WATCH_CONTAINERS_MAX_IDS) {
    return { error: `containerIds must contain at most ${WATCH_CONTAINERS_MAX_IDS} entries` };
  }

  const normalizedIds: string[] = [];
  const seenIds = new Set<string>();
  for (const containerId of containerIds) {
    if (typeof containerId !== 'string' || containerId.trim() === '') {
      return { error: 'containerIds must be an array of non-empty strings' };
    }
    const normalizedId = containerId.trim();
    if (seenIds.has(normalizedId)) {
      continue;
    }
    seenIds.add(normalizedId);
    normalizedIds.push(normalizedId);
  }

  return {
    body: {
      containerIds: normalizedIds,
    },
  };
}

function resolveTargetedWatchTargets(
  context: CrudHandlerContext,
  containerIds: string[],
  watcherMap: Record<string, LocalContainerWatcher>,
): { targets: WatchTarget[] } | { targets?: undefined; status: number; error: string } {
  const selectedTargets: WatchTarget[] = [];

  for (const containerId of containerIds) {
    const container = context.storeContainer.getContainer(containerId);
    if (!container) {
      return { status: 404, error: 'Container not found' };
    }

    const watcherId = resolveWatcherIdForContainer(container);
    const watcher = watcherMap[watcherId];
    if (!watcher) {
      return {
        status: 500,
        error: `No provider found for container ${container.id} and provider ${watcherId}`,
      };
    }

    selectedTargets.push({
      container,
      watcher,
    });
  }

  return { targets: selectedTargets };
}

function classifyRevealedEnv(env: Array<{ key: string; value: string }>) {
  return env.map((entry) => ({
    key: entry.key,
    value: entry.value,
    sensitive: isSensitiveEnvEntry(entry),
  }));
}

interface LiveInspectWatcher {
  dockerApi?: {
    getContainer: (id: string) => { inspect: () => Promise<{ Config?: { Env?: unknown } }> };
  };
}

class RevealContainerNotFoundError extends Error {}
class RevealWatcherMissingError extends Error {}

/**
 * The store keeps sensitive env values redacted at rest (#1523), so reveal reads the
 * live env from Docker at the time of the request: the local watcher's inspect, or the
 * owning agent's own. It never falls back to the stored copy.
 */
async function readLiveContainerEnv(context: CrudHandlerContext, container: Container) {
  if (container.agent) {
    const agent = context.getAgent(container.agent);
    if (!agent) {
      throw new RevealWatcherMissingError(`Agent ${container.agent} not found`);
    }
    return agent.getContainerEnv(container.id);
  }

  const watcher = context.getWatchers()[`docker.${container.watcher}`] as
    | LiveInspectWatcher
    | undefined;
  if (!watcher?.dockerApi) {
    throw new RevealWatcherMissingError(`No watcher found for container ${container.id}`);
  }
  try {
    const inspect = await watcher.dockerApi.getContainer(container.id).inspect();
    return formatContainerEnv(inspect?.Config?.Env);
  } catch (error: unknown) {
    if (context.getErrorStatusCode(error) === 404) {
      throw new RevealContainerNotFoundError();
    }
    throw error;
  }
}

export function createGetContainerUpdateOperationsHandler(context: CrudHandlerContext) {
  return function getContainerUpdateOperations(req: Request, res: Response) {
    const id = getPathParamValue(req.params.id);
    const container = getContainerOrNotFound(context, id, res);
    if (!container) {
      return;
    }

    const byId = context.updateOperationStore.getOperationsByContainerId(container.id) as Array<
      Record<string, unknown>
    >;
    const byIdentity = context.updateOperationStore.getOperationsByContainerIdentity(
      container.identityKey,
    ) as Array<Record<string, unknown>>;
    const idSet = new Set(byId.map((op) => op.id));
    // Include identity-matched ops only when they are legacy (no containerId field) and not already in byId.
    const legacyByIdentity = byIdentity.filter((op) => !idSet.has(op.id) && !('containerId' in op));
    const merged = [...byId, ...legacyByIdentity].map(toApiUpdateOperation);
    const operations = merged.sort(
      (a, b) =>
        new Date(String((b.updatedAt ?? b.createdAt) || 0)).getTime() -
        new Date(String((a.updatedAt ?? a.createdAt) || 0)).getTime(),
    );
    const pagination = normalizeContainerListPagination(req.query);
    const data = paginateCollection(operations, pagination);
    const hasMore = pagination.limit > 0 && pagination.offset + data.length < operations.length;
    const links = buildPaginationLinks({
      basePath: `/api/v1/containers/${id}/update-operations`,
      query: req.query,
      limit: pagination.limit,
      offset: pagination.offset,
      total: operations.length,
      returnedCount: data.length,
    });
    res.status(200).json({
      data,
      total: operations.length,
      limit: pagination.limit,
      offset: pagination.offset,
      hasMore,
      ...(links ? { _links: links } : {}),
    });
  };
}

export function createWatchContainersHandler(context: CrudHandlerContext) {
  return async function watchContainers(req: Request, res: Response) {
    const parsedBody = parseWatchContainersBody(req.body);
    if (parsedBody.error) {
      sendErrorResponse(res, 400, parsedBody.error);
      return;
    }

    const watcherMap = context.getWatchers();
    const containerIds = parsedBody.body?.containerIds;
    let coalesced = false;
    let incomplete: string[] = [];
    try {
      if (Array.isArray(containerIds) && containerIds.length > 0) {
        const selected = resolveTargetedWatchTargets(context, containerIds, watcherMap);
        if ('error' in selected) {
          sendErrorResponse(res, selected.status, selected.error);
          return;
        }
        // Collect reports so batch-mode triggers receive them via emitContainerReports,
        // mirroring what the bulk watch() path emits after processing all containers.
        const containerReports = await Promise.all(
          selected.targets.map((target) => target.watcher.watchContainer(target.container)),
        );
        const validReports = containerReports.filter(
          (r): r is ContainerReport => r !== undefined && r !== null,
        );
        if (validReports.length > 0) {
          await event.emitContainerReports(validReports);
        }
      } else {
        // DR-60: route through the same single-flight cron-scan orchestration the
        // watcher's own schedule uses, rather than calling watch() directly, so a
        // manual "check now" landing mid-scan coalesces into that scan's follow-up
        // instead of running a second, independent handleContainerReports pass.
        const watcherEntries = Object.entries(watcherMap);
        const results = await Promise.all(
          watcherEntries.map(([, watcher]) => triggerManualWatch(watcher, 'api')),
        );
        coalesced = results.some((result) => result.coalesced);
        incomplete = watcherEntries
          .filter((_entry, index) => results[index].incomplete)
          .map(([watcherId]) => watcherId);
      }

      res.status(200).json({
        ...buildContainerListResponse(context, req.query, '/api/v1/containers/watch'),
        coalesced,
        ...(incomplete.length > 0 ? { incomplete } : {}),
      });
    } catch (error: unknown) {
      sendErrorResponse(
        res,
        500,
        `Error when watching images (${sanitizePreviewErrorReason(context.getErrorMessage(error))})`,
      );
    }
  };
}

export function createWatchContainerHandler(context: CrudHandlerContext) {
  return async function watchContainer(req: Request, res: Response) {
    const id = getPathParamValue(req.params.id);
    const container = getContainerOrNotFound(context, id, res);
    if (!container) {
      return;
    }

    const watcherId = resolveWatcherIdForContainer(container);
    const watcher = context.getWatchers()[watcherId];
    if (!watcher) {
      sendErrorResponse(
        res,
        500,
        `No provider found for container ${id} and provider ${watcherId}`,
      );
      return;
    }

    try {
      let containerToWatch = container;
      if (typeof watcher.getContainers === 'function') {
        const containers = await watcher.getContainers();
        const containerFound = containers.find(
          (containerInList) => containerInList.id === container.id,
        );
        if (!containerFound) {
          sendErrorResponse(res, 404, 'Container not found');
          return;
        }
        // getContainers refreshes live Docker state (including health). Use
        // that refreshed object instead of the store snapshot captured before
        // the refresh, otherwise this endpoint can immediately write stale
        // health back over a health-only transition.
        containerToWatch = containerFound;
      }
      const containerReport = await watcher.watchContainer(containerToWatch, {
        emitBatchEvent: true,
      });
      res.status(200).json(context.redactContainerRuntimeEnv(containerReport.container));
    } catch {
      sendErrorResponse(res, 500, `Error when watching container ${id}`);
    }
  };
}

export function createRevealContainerEnvHandler(context: CrudHandlerContext) {
  return async function revealContainerEnv(req: Request, res: Response) {
    // Anonymous access is a gate, not an identity: it names nobody to audit and
    // the route is documented as reserved for a signed-in human. API keys are
    // already turned away by the route's session-only scope.
    const principal = req.principal;
    if (!principal || !isIdentityPrincipal(principal) || principal.kind === 'api-key') {
      sendErrorResponse(res, 403, 'Environment reveal requires a signed-in user');
      return;
    }

    if (!context.auditStore) {
      sendErrorResponse(res, 501, 'Environment reveal is not available');
      return;
    }

    const id = getPathParamValue(req.params.id);
    const container = getContainerOrNotFound(context, id, res);
    if (!container) {
      return;
    }

    let env: ReturnType<typeof classifyRevealedEnv>;
    try {
      env = classifyRevealedEnv(await readLiveContainerEnv(context, container));
    } catch (error: unknown) {
      if (
        error instanceof RevealContainerNotFoundError ||
        error instanceof AgentContainerNotFoundError
      ) {
        sendErrorResponse(res, 404, 'Container not found');
      } else if (error instanceof AgentEnvRevealUnsupportedError) {
        sendErrorResponse(res, 501, error.message);
      } else if (error instanceof RevealWatcherMissingError) {
        sendErrorResponse(res, 500, error.message);
      } else {
        sendErrorResponse(res, 500, 'Error fetching container environment');
      }
      return;
    }

    context.auditStore.insertAudit({
      action: 'env-reveal',
      containerName: container.name,
      containerImage: container.image?.name,
      status: 'info',
      details: `Revealed ${env.filter((entry) => entry.sensitive).length} sensitive env var(s)`,
    });

    res.status(200).json({ env });
  };
}
