/**
 * The BuildKit session Drydock runs for one build. The daemon opens a connection
 * back and calls gRPC services on it. Only registry credentials, build secrets and
 * the health check are answered, so the daemon can never read files from Drydock.
 * grpc-js and protobufjs are not direct dependencies of the app.
 */
import { randomBytes } from 'node:crypto';
import http2 from 'node:http2';
import type { Duplex } from 'node:stream';
import type Dockerode from 'dockerode';
import logger from '../log/index.js';
import { getErrorMessage } from '../util/error.js';
import { openSessionSocket } from './docker-api.js';
import { decodeFields, encodeBytesField, encodeVarintField, getString } from './protobuf.js';

const log = logger.child({ component: 'image-builds' });

export interface SessionServices {
  /** The login for a bare registry authority, `undefined` to pull anonymously. */
  credentials(host: string): Promise<{ username: string; password: string } | undefined>;
  secret(id: string): Buffer | undefined;
}

export interface BuildSession {
  id: string;
  close(): void;
}

const HEALTH = '/grpc.health.v1.Health/Check';
const CREDENTIALS = '/moby.filesync.v1.Auth/Credentials';
const SECRETS = '/moby.buildkit.secrets.v1.Secrets/GetSecret';
const MAX_REQUEST_BYTES = 64 * 1024;

const GRPC_NOT_FOUND = 5;
const GRPC_UNIMPLEMENTED = 12;
const GRPC_INTERNAL = 13;

// A dropped connection is how a session ends, so its errors are not failures.
const ignoreError = () => undefined;

/** A response message, or the gRPC status to fail with. */
async function answer(
  path: string,
  message: Buffer,
  services: SessionServices,
): Promise<Buffer | number> {
  if (path === HEALTH) {
    return encodeVarintField(1, 1);
  }
  if (path === CREDENTIALS) {
    const login = await services.credentials(getString(decodeFields(message), 1));
    return login
      ? Buffer.concat([encodeBytesField(1, login.username), encodeBytesField(2, login.password)])
      : Buffer.alloc(0);
  }
  if (path === SECRETS) {
    const data = services.secret(getString(decodeFields(message), 1));
    return data === undefined ? GRPC_NOT_FOUND : encodeBytesField(1, data);
  }
  return GRPC_UNIMPLEMENTED;
}

function readMessage(request: Buffer): Buffer {
  if (request.length < 5 || request[0] !== 0 || request.readUInt32BE(1) !== request.length - 5) {
    throw new Error('Unreadable gRPC request');
  }
  return request.subarray(5);
}

function fail(stream: http2.ServerHttp2Stream, status: number): void {
  stream.respond(
    { ':status': 200, 'content-type': 'application/grpc', 'grpc-status': String(status) },
    { endStream: true },
  );
}

function reply(stream: http2.ServerHttp2Stream, message: Buffer): void {
  const prefix = Buffer.alloc(5);
  prefix.writeUInt32BE(message.length, 1);
  stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
  stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
  stream.end(Buffer.concat([prefix, message]));
}

function handle(stream: http2.ServerHttp2Stream, path: string, services: SessionServices): void {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('error', ignoreError);
  stream.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      stream.close(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM);
      return;
    }
    chunks.push(chunk);
  });
  stream.on('end', async () => {
    let response: Buffer | number;
    try {
      response = await answer(path, readMessage(Buffer.concat(chunks)), services);
    } catch (error: unknown) {
      log.warn(`Build session call ${path} failed (${getErrorMessage(error)})`);
      response = GRPC_INTERNAL;
    }
    if (stream.destroyed) {
      return;
    }
    if (typeof response === 'number') {
      fail(stream, response);
    } else {
      reply(stream, response);
    }
  });
}

/** Serve the session's gRPC services on a connection the daemon has upgraded. */
export function serveSession(socket: Duplex, services: SessionServices): () => void {
  const server = http2.createServer();
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on('session', (session) => {
    sessions.add(session);
    session.on('error', ignoreError);
  });
  server.on('sessionError', ignoreError);
  server.on('stream', (stream, headers) =>
    handle(stream as http2.ServerHttp2Stream, String(headers[':path']), services),
  );
  socket.on('error', ignoreError);
  server.emit('connection', socket);
  return () => {
    for (const session of sessions) {
      session.destroy();
    }
    socket.destroy();
  };
}

export async function openBuildSession(
  docker: Dockerode,
  services: SessionServices,
  name: string,
  timeoutMs?: number,
): Promise<BuildSession> {
  const id = randomBytes(16).toString('hex');
  const socket = await openSessionSocket(
    docker,
    {
      Upgrade: 'h2c',
      'X-Docker-Expose-Session-Uuid': id,
      'X-Docker-Expose-Session-Name': name,
      'X-Docker-Expose-Session-Sharedkey': id,
      'X-Docker-Expose-Session-Grpc-Method': [HEALTH, CREDENTIALS, SECRETS],
    },
    timeoutMs,
  );
  return { id, close: serveSession(socket, services) };
}
