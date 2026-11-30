import type { Request, Response } from 'express';
import {
  CONTAINER_LOG_TOO_LARGE_MESSAGE,
  ContainerLogPayloadTooLargeError,
  getBoundedLocalDockerLogs,
  type LocalDockerContainerApi,
  MAX_CONTAINER_LOG_DOWNLOAD_BYTES,
  MAX_CONTAINER_LOG_DOWNLOAD_LINES,
} from '../../api/container/logs.js';
import { sendErrorResponse } from '../../api/error-response.js';
import { getServerConfiguration } from '../../configuration/index.js';
import logger from '../../log/index.js';
import { sanitizeLogParam } from '../../log/sanitize.js';
import * as registry from '../../registry/index.js';
import * as storeContainer from '../../store/container.js';
import { getErrorMessage, getErrorStatusCode } from '../../util/error.js';
import { formatContainerEnv } from '../../watchers/providers/docker/runtime-details.js';

const log = logger.child({ component: 'agent-api-container' });

type AgentDockerWatcher = {
  dockerApi: {
    getContainer: (name: string) => LocalDockerContainerApi & {
      inspect: () => Promise<{ Config?: { Env?: unknown } }>;
    };
  };
};

function stripLokiMetadata(container: Record<string, unknown>) {
  const { $loki: _loki, meta: _meta, ...containerWithoutMetadata } = container;
  return containerWithoutMetadata;
}

/**
 * Get Containers (Handshake).
 */
export function getContainers(req: Request, res: Response) {
  const containers = storeContainer
    .getContainersRaw()
    .map((container) =>
      stripLokiMetadata(
        storeContainer.cloneContainer(container) as unknown as Record<string, unknown>,
      ),
    );
  res.json(containers);
}

/**
 * Demultiplex Docker stream output.
 * Docker uses an 8-byte header per frame: [streamType(1), padding(3), size(4BE)].
 */
function demuxDockerStream(buffer: Buffer | string | Uint8Array): string {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const lines: string[] = [];
  let offset = 0;
  // Stryker disable next-line EqualityOperator, BlockStatement: exact-header remainder is equivalent and block removal creates an artificial infinite loop.
  while (offset + 8 <= buf.length) {
    const size = buf.readUInt32BE(offset + 4);
    offset += 8;
    if (offset + size > buf.length) break;
    lines.push(buf.subarray(offset, offset + size).toString());
    offset += size;
  }
  return lines.join('');
}

/**
 * Get container logs.
 * @param req
 * @param res
 */
export async function getContainerLogs(req: Request, res: Response) {
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const container = storeContainer.getContainer(id);
  if (!container) {
    sendErrorResponse(res, 404, 'Container not found');
    return;
  }

  // Same line ceiling as the controller's download route, so an agent never reads
  // more history than the controller would accept.
  const tail = Math.min(
    MAX_CONTAINER_LOG_DOWNLOAD_LINES,
    Math.max(0, Number.parseInt(req.query.tail as string, 10) || 100),
  );
  const since = Number.parseInt(req.query.since as string, 10) || 0;
  const timestamps = req.query.timestamps !== 'false';

  const watcherId = `docker.${container.watcher}`;
  const watcher = registry.getState().watcher[watcherId] as AgentDockerWatcher | undefined;
  if (!watcher) {
    sendErrorResponse(res, 500, `No watcher found for container ${id}`);
    return;
  }

  // Cancel the Docker read when the controller drops the request.
  const abortController = new AbortController();
  res.on('close', () => abortController.abort());

  try {
    const logsBuffer = await getBoundedLocalDockerLogs(
      watcher.dockerApi.getContainer(container.name),
      container.name,
      { stdout: true, stderr: true, tail, since, timestamps, follow: false },
      abortController.signal,
    );
    if (Buffer.byteLength(logsBuffer) > MAX_CONTAINER_LOG_DOWNLOAD_BYTES) {
      sendErrorResponse(res, 413, CONTAINER_LOG_TOO_LARGE_MESSAGE);
      return;
    }
    const logs = demuxDockerStream(logsBuffer);
    res.status(200).json({ logs });
  } catch (error: unknown) {
    if (error instanceof ContainerLogPayloadTooLargeError) {
      sendErrorResponse(res, 413, CONTAINER_LOG_TOO_LARGE_MESSAGE);
      return;
    }
    const message = getErrorMessage(error);
    log.error(
      `Error fetching container logs for ${sanitizeLogParam(id)} (${sanitizeLogParam(message)})`,
    );
    sendErrorResponse(res, 500, 'Error fetching container logs');
  }
}

/**
 * Get a container's live runtime env, inspected on the agent's own Docker (#1523).
 * The agent store keeps sensitive values redacted, so this is the only source.
 * Only a container the agent watches is inspectable. A JSON 404 means the agent
 * knows this route and not the container; a bare 404 means an older agent.
 */
export async function getContainerEnv(req: Request, res: Response) {
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const container = storeContainer.getContainer(id);
  if (!container) {
    sendErrorResponse(res, 404, 'Container not found');
    return;
  }

  const watcherId = `docker.${container.watcher}`;
  const watcher = registry.getState().watcher[watcherId] as AgentDockerWatcher | undefined;
  if (!watcher) {
    sendErrorResponse(res, 500, `No watcher found for container ${id}`);
    return;
  }

  try {
    const inspect = await watcher.dockerApi.getContainer(container.id).inspect();
    res.status(200).json({ env: formatContainerEnv(inspect?.Config?.Env) });
  } catch (error: unknown) {
    if (getErrorStatusCode(error) === 404) {
      sendErrorResponse(res, 404, 'Container not found');
      return;
    }
    log.error(
      `Error fetching container env for ${sanitizeLogParam(id)} (${sanitizeLogParam(getErrorMessage(error))})`,
    );
    sendErrorResponse(res, 500, 'Error fetching container env');
  }
}

/**
 * Delete a container by id.
 * @param req
 * @param res
 */
export function deleteContainer(req: Request, res: Response) {
  const serverConfiguration = getServerConfiguration();
  if (serverConfiguration.feature.delete) {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const container = storeContainer.getContainer(id);
    if (container) {
      storeContainer.deleteContainer(id);
      res.sendStatus(204);
    } else {
      sendErrorResponse(res, 404, 'Container not found');
    }
  } else {
    sendErrorResponse(res, 403, 'Container deletion is disabled');
  }
}
