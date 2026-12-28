/**
 * The Docker Engine calls a build needs. The ones carrying build arguments or a
 * registry login go through `modem.dial` here, so the path and headers can be kept
 * out of docker-modem's debug log.
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type Dockerode from 'dockerode';
import { withDeadline } from './deadline.js';
import { BUILT_IMAGE_REFERENCE_LABEL, readBuiltImageTag } from './recreate-reference.js';
import { canonicalName } from './reference.js';
import type { BuilderKind } from './types.js';

interface Modem {
  headers?: Record<string, string>;
  host?: string;
  protocol?: string;
  port?: string | number;
  socketPath?: string;
  dial(options: Record<string, unknown>, callback: (error: unknown, result: unknown) => void): void;
  buildRequest(
    options: Record<string, unknown>,
    context: unknown,
    data: unknown,
    callback: unknown,
  ): void;
}

const SESSION_TIMEOUT_MS = 10_000;
export const DOCKER_REQUEST_MS = 10_000;

function getModem(docker: Dockerode): Modem {
  return (docker as unknown as { modem: Modem }).modem;
}

/** docker-modem prints its request options when DEBUG is on. A getter prints as one. */
function conceal(options: Record<string, unknown>, key: string): void {
  let value = options[key];
  Object.defineProperty(options, key, {
    configurable: true,
    enumerable: true,
    get: () => value,
    set: (next: unknown) => {
      value = next;
    },
  });
}

function dial(
  docker: Dockerode,
  options: Record<string, unknown>,
  prepare?: (request: Record<string, unknown>) => void,
): Promise<unknown> {
  const modem = getModem(docker);
  const shell: Modem = Object.create(modem);
  shell.buildRequest = (request, context, data, callback) => {
    prepare?.(request);
    request.maxRedirects = 0;
    conceal(request, 'path');
    conceal(request, 'headers');
    modem.buildRequest(request, context, data, callback);
  };
  return new Promise((resolve, reject) => {
    shell.dial(options, (error, result) => (error ? reject(error) : resolve(result)));
  });
}

function boundedDial(
  docker: Dockerode,
  options: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  return withDeadline(
    DOCKER_REQUEST_MS,
    (abortSignal) => dial(docker, { ...options, abortSignal }),
    signal,
  );
}

export function dockerEndpoint(docker: Dockerode): string | undefined {
  const modem = getModem(docker);
  if (typeof modem?.socketPath === 'string') return JSON.stringify(['socket', modem.socketPath]);
  if (modem?.host) return JSON.stringify(['host', modem.protocol, modem.host, String(modem.port)]);
  return undefined;
}

export async function readDaemonId(
  docker: Dockerode,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const info = (await boundedDial(
    docker,
    {
      path: '/info',
      method: 'GET',
      statusCodes: { 200: true },
    },
    signal,
  )) as { ID?: unknown };
  return typeof info.ID === 'string' && info.ID ? info.ID : undefined;
}

/**
 * Which builder the daemon prefers. Read from the `/_ping` headers, which
 * dockerode's `ping()` throws away.
 */
export async function pingBuilder(docker: Dockerode, signal?: AbortSignal): Promise<BuilderKind> {
  const response = (await boundedDial(
    docker,
    {
      path: '/_ping',
      method: 'GET',
      isStream: true,
      statusCodes: { 200: true, 500: 'server error' },
    },
    signal,
  )) as IncomingMessage;
  response.resume();
  return response.headers['builder-version'] === '2' ? 'buildkit' : 'classic';
}

export function startBuild(
  docker: Dockerode,
  query: Record<string, unknown>,
  context: Buffer,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return dial(docker, {
    path: '/build?',
    method: 'POST',
    options: query,
    file: context,
    headers: { ...getModem(docker).headers, 'Content-Type': 'application/x-tar' },
    abortSignal: signal,
    isStream: true,
    statusCodes: { 200: true, 400: 'bad parameter', 500: 'server error' },
  }) as Promise<IncomingMessage>;
}

export async function cancelBuild(
  docker: Dockerode,
  buildId: string,
  signal?: AbortSignal,
): Promise<void> {
  await boundedDial(
    docker,
    {
      path: '/build/cancel?',
      method: 'POST',
      options: { id: buildId },
      file: Buffer.alloc(0),
      statusCodes: { 200: true, 204: true, 500: 'server error' },
    },
    signal,
  );
}

/**
 * Open the connection the daemon calls back over. Only an upgrade counts: any
 * other answer is a failure.
 */
export function openSessionSocket(
  docker: Dockerode,
  headers: Record<string, string | string[]>,
  timeoutMs: number = SESSION_TIMEOUT_MS,
): Promise<Duplex> {
  const abort = new AbortController();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      abort.abort();
      reject(new Error('Docker did not open a build session in time'));
    }, timeoutMs);
    dial(
      docker,
      {
        path: '/session',
        method: 'POST',
        hijack: true,
        headers: { ...getModem(docker).headers, ...headers },
        abortSignal: abort.signal,
        statusCodes: {},
      },
      (request) => {
        // No body follows an upgrade, so drop the chunked framing docker-modem adds.
        const sent = request.headers as Record<string, unknown>;
        delete sent['Transfer-Encoding'];
        sent['Content-Length'] = 0;
      },
    ).then(
      (socket) => {
        clearTimeout(timer);
        (socket as Duplex & { setTimeout?: (ms: number) => void }).setTimeout?.(0);
        if (abort.signal.aborted) {
          (socket as Duplex).destroy();
          return;
        }
        resolve(socket as Duplex);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface PushLogin {
  username: string;
  password: string;
  serveraddress: string;
}

export function pushImage(
  docker: Dockerode,
  repository: string,
  tag: string,
  login: PushLogin,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return dial(docker, {
    path: `/images/${repository}/push?`,
    method: 'POST',
    options: { tag },
    file: Buffer.alloc(0),
    headers: {
      ...getModem(docker).headers,
      'X-Registry-Auth': Buffer.from(JSON.stringify(login))
        .toString('base64')
        .replaceAll('+', '-')
        .replaceAll('/', '_'),
    },
    abortSignal: signal,
    isStream: true,
    statusCodes: { 200: true, 404: 'no such image', 500: 'server error' },
  }) as Promise<IncomingMessage>;
}

export async function tagImage(
  docker: Dockerode,
  imageId: string,
  repository: string,
  tag: string,
): Promise<void> {
  await boundedDial(docker, {
    path: `/images/${encodeURI(imageId)}/tag?`,
    method: 'POST',
    options: { repo: repository, tag },
    statusCodes: {
      200: true,
      201: true,
      400: 'bad parameter',
      404: 'no such image',
      409: 'conflict',
    },
  });
}

export interface ImageDetails {
  Id: string;
  Size?: number;
  RepoDigests?: string[];
  Config?: { Labels?: Record<string, string> };
}

/** The local image a name or ID refers to, `undefined` when there is none. */
export async function inspectImage(
  docker: Dockerode,
  name: string,
  signal?: AbortSignal,
): Promise<ImageDetails | undefined> {
  try {
    return (await boundedDial(
      docker,
      {
        path: `/images/${encodeURI(name)}/json`,
        method: 'GET',
        statusCodes: { 200: true, 404: 'no such image' },
      },
      signal,
    )) as ImageDetails;
  } catch (error: unknown) {
    if ((error as { statusCode?: number }).statusCode === 404) {
      return undefined;
    }
    throw error;
  }
}

/** Remove one name. The image goes too only when this was its last name. */
export async function removeImageName(docker: Dockerode, name: string): Promise<void> {
  await boundedDial(docker, {
    path: `/images/${encodeURI(name)}`,
    method: 'DELETE',
    statusCodes: { 200: true, 404: 'no such image', 409: 'conflict' },
  });
}

export interface ImageUser {
  id: string;
  name: string;
  running: boolean;
}

export async function inspectBuildContainer(
  docker: Dockerode,
  containerId: string,
  signal?: AbortSignal,
): Promise<Dockerode.ContainerInspectInfo | undefined> {
  try {
    return (await boundedDial(
      docker,
      {
        path: `/containers/${encodeURIComponent(containerId)}/json`,
        method: 'GET',
        statusCodes: { 200: true, 404: 'no such container' },
      },
      signal,
    )) as Dockerode.ContainerInspectInfo;
  } catch (error: unknown) {
    if ((error as { statusCode?: number }).statusCode === 404) {
      return undefined;
    }
    throw error;
  }
}

export async function readBuildContainerReference(
  docker: Dockerode,
  live: Dockerode.ContainerInspectInfo,
  signal?: AbortSignal,
): Promise<string> {
  const configured = live.Config.Image;
  const label = live.Config.Labels?.[BUILT_IMAGE_REFERENCE_LABEL];
  if (!label || configured !== live.Image) {
    return configured;
  }
  const image = await inspectImage(docker, live.Image, signal);
  if (image?.Id !== live.Image) {
    return configured;
  }
  return (
    readBuiltImageTag(
      configured,
      image.Id,
      label,
      image.Config?.Labels?.[BUILT_IMAGE_REFERENCE_LABEL],
    ) ?? configured
  );
}

/** Every container, running or not, configured to run the image called `reference`. */
export async function listImageUsers(
  docker: Dockerode,
  reference: string,
  signal?: AbortSignal,
): Promise<ImageUser[]> {
  const wanted = canonicalName(reference);
  const users: ImageUser[] = [];
  const containers = (await boundedDial(
    docker,
    {
      path: '/containers/json?',
      method: 'GET',
      options: { all: true },
      statusCodes: { 200: true },
    },
    signal,
  )) as Dockerode.ContainerInfo[];
  for (const container of containers) {
    let image = container.Image;
    // A container whose tag has since moved is listed by image ID, not by name.
    if (image.startsWith('sha256:') || container.Labels?.[BUILT_IMAGE_REFERENCE_LABEL]) {
      const details = await inspectBuildContainer(docker, container.Id, signal);
      if (!details) continue;
      image = await readBuildContainerReference(docker, details, signal);
    }
    if (canonicalName(image) === wanted) {
      users.push({
        id: container.Id,
        name: container.Names[0]?.replace(/^\//, '') ?? container.Id,
        running: container.State === 'running',
      });
    }
  }
  return users;
}
