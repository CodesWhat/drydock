/**
 * The Docker Engine calls a build needs. The ones carrying build arguments or a
 * registry login go through `modem.dial` here, so the path and headers can be kept
 * out of docker-modem's debug log.
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type Dockerode from 'dockerode';
import { canonicalName } from './reference.js';
import type { BuilderKind } from './types.js';

interface Modem {
  headers?: Record<string, string>;
  dial(options: Record<string, unknown>, callback: (error: unknown, result: unknown) => void): void;
  buildRequest(
    options: Record<string, unknown>,
    context: unknown,
    data: unknown,
    callback: unknown,
  ): void;
}

export const SESSION_TIMEOUT_MS = 10_000;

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

/**
 * Which builder the daemon prefers. Read from the `/_ping` headers, which
 * dockerode's `ping()` throws away.
 */
export async function pingBuilder(docker: Dockerode): Promise<BuilderKind> {
  const response = (await dial(docker, {
    path: '/_ping',
    method: 'GET',
    isStream: true,
    statusCodes: { 200: true, 500: 'server error' },
  })) as IncomingMessage;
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

export async function cancelBuild(docker: Dockerode, buildId: string): Promise<void> {
  await dial(docker, {
    path: '/build/cancel?',
    method: 'POST',
    options: { id: buildId },
    file: Buffer.alloc(0),
    statusCodes: { 200: true, 204: true, 500: 'server error' },
  });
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
      'X-Registry-Auth': Buffer.from(JSON.stringify(login)).toString('base64url'),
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
  await docker.getImage(imageId).tag({ repo: repository, tag });
}

export interface ImageDetails {
  Id: string;
  Size?: number;
  RepoDigests?: string[];
}

/** The local image a name or ID refers to, `undefined` when there is none. */
export async function inspectImage(
  docker: Dockerode,
  name: string,
): Promise<ImageDetails | undefined> {
  try {
    return (await docker.getImage(name).inspect()) as ImageDetails;
  } catch (error: unknown) {
    if ((error as { statusCode?: number }).statusCode === 404) {
      return undefined;
    }
    throw error;
  }
}

/** Remove one name. The image goes too only when this was its last name. */
export async function removeImageName(docker: Dockerode, name: string): Promise<void> {
  await docker.getImage(name).remove();
}

export interface ImageUser {
  id: string;
  name: string;
  running: boolean;
}

/** Every container, running or not, configured to run the image called `reference`. */
export async function listImageUsers(docker: Dockerode, reference: string): Promise<ImageUser[]> {
  const wanted = canonicalName(reference);
  const users: ImageUser[] = [];
  for (const container of await docker.listContainers({ all: true })) {
    let image = container.Image;
    // A container whose tag has since moved is listed by image ID, not by name.
    if (image.startsWith('sha256:')) {
      const details = await docker.getContainer(container.Id).inspect();
      image = details.Config.Image;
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
