import { randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { matchDockerApiRequest } from '../docker/api-surface.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import type { DockerApiProxyResponse } from './AgentClient.js';
import {
  AGENT_RESPONSE_TIMEOUT_MESSAGE,
  AgentRequestTimeoutError,
  AgentResponseTimeoutError,
} from './AgentRequestTimeoutError.js';

const log = logger.child({ component: 'portwing-docker-bridge' });

const DEFAULT_MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

const HOP_BY_HOP_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

interface PortwingDockerRequester {
  requestDockerApi(
    method: string,
    target: string,
    headers: Record<string, string>,
    body?: Buffer,
    options?: { signal?: AbortSignal },
  ): Promise<DockerApiProxyResponse>;
}

interface PortwingDockerBridgeOptions {
  maxRequestBodyBytes?: number;
}

export interface PortwingDockerBridgeEndpoint {
  baseUrl: string;
  authorization: string;
  host: '127.0.0.1';
  port: number;
}

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function requestHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP_HEADERS.has(name) || value === undefined) {
      continue;
    }
    headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return headers;
}

function copyResponseHeaders(res: ServerResponse, headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase())) {
      res.setHeader(name, value);
    }
  }
}

type PortwingTransportFailureReason =
  | 'timeout'
  | 'request-timeout'
  | 'response-timeout'
  | 'agent-unreachable'
  | 'bad-upstream-response'
  | 'transport-failed';

const UNREACHABLE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_NETWORK',
]);

const TIMEOUT_ERROR_CODES = new Set(['ECONNABORTED']);

const BAD_RESPONSE_ERROR_CODES = new Set(['ERR_BAD_RESPONSE', 'ERR_FR_MAX_BODY_LENGTH_EXCEEDED']);

function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string') {
      codes.push(code);
    }
    current = cause;
  }
  return codes;
}

function classifyTransportError(error: unknown): PortwingTransportFailureReason {
  if (error instanceof AgentRequestTimeoutError) {
    return 'request-timeout';
  }
  if (error instanceof AgentResponseTimeoutError) {
    return 'response-timeout';
  }
  const message = error instanceof Error ? error.message : '';
  const codes = errorCodes(error);
  if (
    /^Malformed Docker API response|^Invalid upstream status|maxContentLength/i.test(message) ||
    codes.some((code) => BAD_RESPONSE_ERROR_CODES.has(code) || code.startsWith('HPE_'))
  ) {
    return 'bad-upstream-response';
  }
  if (codes.some((code) => UNREACHABLE_ERROR_CODES.has(code))) {
    return 'agent-unreachable';
  }
  if (codes.some((code) => TIMEOUT_ERROR_CODES.has(code))) {
    // AgentClient records whether the TCP connection was ever established. A
    // timeout before that means the agent never answered, not a slow daemon.
    return (error as { requestConnected?: unknown }).requestConnected === false
      ? 'agent-unreachable'
      : 'timeout';
  }
  if (/connection closed/i.test(message)) {
    return 'agent-unreachable';
  }
  if (/timeout|timed out/i.test(message)) {
    return 'timeout';
  }
  return 'transport-failed';
}

export class PortwingDockerBridge {
  private readonly authorization: string;
  private readonly maxRequestBodyBytes: number;
  private readonly sockets = new Set<Socket>();
  private server?: http.Server;
  private endpoint?: PortwingDockerBridgeEndpoint;

  constructor(
    private readonly requester: PortwingDockerRequester,
    options: PortwingDockerBridgeOptions = {},
  ) {
    this.authorization = `Bearer ${randomBytes(32).toString('base64url')}`;
    this.maxRequestBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
  }

  async start(): Promise<PortwingDockerBridgeEndpoint> {
    if (this.endpoint) {
      return this.endpoint;
    }
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        res.destroy();
      });
    });
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      await this.stop();
      throw new Error('Unable to determine Portwing Docker bridge address');
    }
    this.endpoint = {
      baseUrl: `http://127.0.0.1:${address.port}`,
      authorization: this.authorization,
      host: '127.0.0.1',
      port: address.port,
    };
    return this.endpoint;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.endpoint = undefined;
    if (!server) {
      return;
    }
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async readBody(req: IncomingMessage): Promise<Buffer | undefined> {
    const chunks: Buffer[] = [];
    let total = 0;
    let oversized = false;
    for await (const rawChunk of req) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      total += chunk.length;
      if (total > this.maxRequestBodyBytes) {
        oversized = true;
        continue;
      }
      chunks.push(chunk);
    }
    if (oversized) {
      return undefined;
    }
    return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!safeEqual(req.headers.authorization ?? '', this.authorization)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Unauthorized');
      return;
    }

    // Only the Docker calls Drydock makes get through. Everything else is
    // refused here, before the body is read or the agent is involved.
    const method = req.method ?? 'GET';
    const target = req.url ?? '/';
    if (!matchDockerApiRequest(method, target).allowed) {
      const queryStart = target.indexOf('?');
      const deniedPath = sanitizeLogParam(queryStart === -1 ? target : target.slice(0, queryStart));
      const deniedMethod = sanitizeLogParam(method, 16);
      log.debug(`Denied Docker API request ${deniedMethod} ${deniedPath}`);
      const payload = JSON.stringify({
        message: `drydock bridge: ${deniedMethod} ${deniedPath} is not allowed`,
      });
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(payload)),
      });
      res.end(payload);
      return;
    }

    const body = await this.readBody(req);
    if (body === undefined) {
      res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Docker API request body exceeds the bridge limit');
      return;
    }

    // The Docker client giving up (an aborted wait, a closed socket) cancels the
    // request on the agent instead of leaving it running there. The listener only
    // lives while the remote call is in flight, so a close in that window is
    // always a caller abort.
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once('close', onClose);
    try {
      const response = await this.requester.requestDockerApi(
        method,
        target,
        requestHeaders(req),
        body.length > 0 ? body : undefined,
        { signal: abort.signal },
      );
      if (
        !Number.isInteger(response.statusCode) ||
        response.statusCode < 100 ||
        response.statusCode > 599
      ) {
        throw new Error('Invalid upstream status');
      }
      copyResponseHeaders(res, response.headers);
      res.statusCode = response.statusCode;
      res.setHeader('content-length', String(response.body.length));
      res.end(response.body);
    } catch (error: unknown) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      // The JSON body lets docker-modem surface `reason` on the thrown error
      // (`error.json.reason`) so callers can tell a slow daemon from a dead agent.
      const reason = classifyTransportError(error);
      const payload = JSON.stringify({
        message:
          reason === 'response-timeout'
            ? AGENT_RESPONSE_TIMEOUT_MESSAGE
            : 'Portwing Docker transport failed',
        reason,
      });
      res.writeHead(
        reason === 'timeout' || reason === 'request-timeout' || reason === 'response-timeout'
          ? 504
          : 502,
        {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(Buffer.byteLength(payload)),
        },
      );
      res.end(payload);
    } finally {
      res.off('close', onClose);
    }
  }
}
