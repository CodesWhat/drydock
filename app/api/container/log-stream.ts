import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { type WebSocket, WebSocketServer } from 'ws';
import type {
  ContainerLogStreamChunk,
  ContainerLogStreamHandle,
  ContainerLogStreamHandlers,
} from '../../agent/EdgeAgentAdapter.js';
import { getAgent } from '../../agent/manager.js';
import { getServerConfiguration } from '../../configuration/index.js';
import { formatLogDisplayTimestamp } from '../../log/display-timestamp.js';
import type { Container } from '../../model/container.js';
import * as registry from '../../registry/index.js';
import * as storeContainer from '../../store/container.js';
import { getErrorMessage } from '../../util/error.js';
import { trackSessionSocket } from '../session-streams.js';
import {
  applySessionMiddleware,
  createFixedWindowRateLimiter,
  createIdentityAwareUpgradeRateLimitKeyResolver,
  getDefaultRateLimitKey,
  isAuthenticatedSession,
  isOriginAllowed,
  type SessionMiddleware,
  type UpgradeRequest,
  writeUpgradeError,
} from '../ws-upgrade-utils.js';
import {
  asksForNoLogStream,
  detectDockerLogFormat,
  isLocalDockerWatcherApi,
  NO_LOG_STREAM_MESSAGE,
  parseSinceQueryParam,
} from './logs.js';

const STREAM_ROUTE_PATTERN = /^\/api(?:\/v1)?\/containers\/([^/]+)\/logs\/stream$/;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX = 1000;
const CLOSE_CODE_CONTAINER_NOT_RUNNING = 4001;
const CLOSE_CODE_CONTAINER_NOT_FOUND = 4004;
const MAX_VIEWER_BUFFER_BYTES = 1024 * 1024;
const MAX_CONTAINER_LOG_STREAM_TAIL = 10_000;
const MAX_WEBSOCKET_CLOSE_REASON_BYTES = 123;

type WebSocketLike = Pick<WebSocket, 'close' | 'on' | 'send'> & {
  off?: (event: 'close' | 'error', listener: () => void) => void;
  bufferedAmount?: number;
};

type WebSocketServerLike = {
  handleUpgrade: (
    request: IncomingMessage,
    socket: Socket,
    head: Buffer,
    callback: (webSocket: WebSocketLike) => void,
  ) => void;
};

interface ParsedContainerLogStreamQuery {
  stdout: boolean;
  stderr: boolean;
  tail: number;
  since: number;
  follow: boolean;
}

interface DockerLogFrame {
  type: 'stdout' | 'stderr';
  payload: string;
}

interface DockerLogMessage {
  type: 'stdout' | 'stderr';
  ts: string;
  line: string;
}

interface LogStreamContainerApi {
  getContainer: (id: string) => Container | undefined;
}

interface ContainerLogStreamGatewayDependencies {
  getContainer: LogStreamContainerApi['getContainer'];
  getWatchers: () => Record<string, unknown>;
  getAgent?: (name: string) =>
    | {
        edgeAdapter?: {
          streamContainerLogs: (
            containerId: string,
            options: {
              tail?: number;
              since?: string | number;
              follow?: boolean;
              timestamps?: boolean;
              stdout?: boolean;
              stderr?: boolean;
            },
            handlers: ContainerLogStreamHandlers,
          ) => ContainerLogStreamHandle;
        };
      }
    | undefined;
  sessionMiddleware?: SessionMiddleware;
  webSocketServer?: WebSocketServerLike;
  isRateLimited?: (key: string) => boolean;
  getRateLimitKey?: (request: UpgradeRequest, authenticated: boolean) => string;
  serverConfiguration?: Record<string, unknown>;
  getErrorMessage?: (error: unknown) => string;
}

function parseBooleanParam(rawValue: string | null, fallback: boolean): boolean {
  if (rawValue === null) {
    return fallback;
  }
  if (rawValue === 'true') {
    return true;
  }
  if (rawValue === 'false') {
    return false;
  }
  return fallback;
}

function parseIntegerParam(rawValue: string | null, fallback: number): number {
  if (rawValue === null) {
    return fallback;
  }
  const parsedValue = Number.parseInt(rawValue, 10);
  if (!Number.isFinite(parsedValue) || parsedValue < 0) {
    return fallback;
  }
  return parsedValue;
}

export function parseContainerLogStreamQuery(
  query: URLSearchParams,
): ParsedContainerLogStreamQuery {
  const requestedTail = parseIntegerParam(query.get('tail'), 100);
  return {
    stdout: parseBooleanParam(query.get('stdout'), true),
    stderr: parseBooleanParam(query.get('stderr'), true),
    tail: Math.min(MAX_CONTAINER_LOG_STREAM_TAIL, requestedTail),
    since: parseSinceQueryParam(query.get('since'), 0),
    follow: parseBooleanParam(query.get('follow'), true),
  };
}

function parseContainerIdFromUpgradeUrl(rawUrl: string | undefined):
  | {
      containerId: string;
      query: ParsedContainerLogStreamQuery;
    }
  | undefined {
  if (!rawUrl) {
    return undefined;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl, 'http://localhost');
  } catch {
    return undefined;
  }

  const routeMatch = parsedUrl.pathname.match(STREAM_ROUTE_PATTERN);
  if (!routeMatch?.[1]) {
    return undefined;
  }

  let containerId = routeMatch[1];
  try {
    containerId = decodeURIComponent(containerId);
  } catch {
    return undefined;
  }

  return {
    containerId,
    query: parseContainerLogStreamQuery(parsedUrl.searchParams),
  };
}

function isReadableStream(value: unknown): value is Readable {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as { on?: unknown }).on === 'function' &&
    typeof (value as { destroy?: unknown }).destroy === 'function'
  );
}

function toStdoutFrames(text: string): DockerLogFrame[] {
  return text ? [{ type: 'stdout', payload: text }] : [];
}

/** Take every whole frame off the front of the buffered bytes. */
function takeDockerLogFrames(buffered: Buffer): { frames: DockerLogFrame[]; rest: Buffer } {
  const frames: DockerLogFrame[] = [];
  let rest = buffered;
  while (rest.length >= 8) {
    const streamType = rest[0];
    const payloadSize = rest.readUInt32BE(4);
    if (rest.length < 8 + payloadSize) {
      break;
    }

    const payload = rest.subarray(8, 8 + payloadSize).toString('utf8');
    rest = rest.subarray(8 + payloadSize);

    if (streamType === 1) {
      frames.push({ type: 'stdout', payload });
    } else if (streamType === 2) {
      frames.push({ type: 'stderr', payload });
    }
  }
  return { frames, rest };
}

/**
 * Turns a Docker log stream into typed frames. The format is decided once, from
 * the first bytes: output without frame headers (a TTY container) is passed on
 * as stdout text.
 */
export function createDockerLogFrameDemuxer() {
  let bufferedChunk: Buffer = Buffer.alloc(0);
  let format: ReturnType<typeof detectDockerLogFormat> = 'undecided';
  // Holds the tail of a character that a chunk boundary split.
  const rawText = new StringDecoder('utf8');

  return {
    push(chunk: Buffer | string | Uint8Array): DockerLogFrame[] {
      const chunkBuffer = Buffer.from(chunk);
      if (format === 'raw') {
        return toStdoutFrames(rawText.write(chunkBuffer));
      }
      bufferedChunk =
        bufferedChunk.length > 0 ? Buffer.concat([bufferedChunk, chunkBuffer]) : chunkBuffer;
      if (format === 'undecided') {
        format = detectDockerLogFormat(bufferedChunk);
        if (format === 'raw') {
          return toStdoutFrames(rawText.write(bufferedChunk));
        }
      }

      const { frames, rest } = takeDockerLogFrames(bufferedChunk);
      bufferedChunk = rest;
      return frames;
    },
    /** What is still held once the stream has ended. */
    flush(): DockerLogFrame[] {
      return toStdoutFrames(rawText.end());
    },
  };
}

function splitTimestampedLogLine(rawLine: string): { ts: string; line: string } {
  const separatorIndex = rawLine.indexOf(' ');
  if (separatorIndex <= 0) {
    return { ts: '', line: rawLine };
  }
  return {
    ts: rawLine.slice(0, separatorIndex),
    line: rawLine.slice(separatorIndex + 1),
  };
}

export function createDockerLogMessageDecoder() {
  const trailingPartialByStream: Record<'stdout' | 'stderr', string> = {
    stdout: '',
    stderr: '',
  };

  return {
    push(frame: DockerLogFrame): DockerLogMessage[] {
      const combinedPayload = trailingPartialByStream[frame.type] + frame.payload;
      const splitLines = combinedPayload.split('\n');
      trailingPartialByStream[frame.type] = splitLines.pop() ?? '';

      return splitLines.map((line) => {
        const normalizedLine = line.endsWith('\r') ? line.slice(0, -1) : line;
        const { ts, line: messageLine } = splitTimestampedLogLine(normalizedLine);
        return {
          type: frame.type,
          ts,
          line: messageLine,
        };
      });
    },
    flush(): DockerLogMessage[] {
      const messages: DockerLogMessage[] = [];
      for (const type of ['stdout', 'stderr'] as const) {
        const trailingLine = trailingPartialByStream[type];
        if (trailingLine.length === 0) {
          continue;
        }
        const normalizedLine = trailingLine.endsWith('\r')
          ? trailingLine.slice(0, -1)
          : trailingLine;
        const { ts, line } = splitTimestampedLogLine(normalizedLine);
        messages.push({ type, ts, line });
        trailingPartialByStream[type] = '';
      }
      return messages;
    },
  };
}

function streamEdgeAgentLogsToWebSocket({
  webSocket,
  container,
  query,
  getAgent: resolveAgent,
}: {
  webSocket: WebSocketLike;
  container: Container;
  query: ParsedContainerLogStreamQuery;
  getAgent: NonNullable<ContainerLogStreamGatewayDependencies['getAgent']>;
}): Promise<void> {
  return new Promise((resolve) => {
    const agent = resolveAgent(container.agent as string);
    if (!agent?.edgeAdapter) {
      webSocket.close(1011, 'Edge agent not available');
      resolve();
      return;
    }

    const decoder = createDockerLogMessageDecoder();
    let handle: ContainerLogStreamHandle | undefined;
    let cleaned = false;

    const cleanup = (cancelAgent: boolean) => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      webSocket.off?.('close', handleViewerClose);
      webSocket.off?.('error', handleViewerError);
      if (cancelAgent) {
        handle?.cancel();
      }
      resolve();
    };

    const emitMessages = (messages: DockerLogMessage[]): boolean => {
      for (const message of messages) {
        if (
          (message.type === 'stdout' && !query.stdout) ||
          (message.type === 'stderr' && !query.stderr)
        ) {
          continue;
        }
        const payload = JSON.stringify({
          ...message,
          displayTs: formatLogDisplayTimestamp(message.ts),
        });
        if (
          (webSocket.bufferedAmount ?? 0) + Buffer.byteLength(payload, 'utf8') >
          MAX_VIEWER_BUFFER_BYTES
        ) {
          webSocket.close(1013, 'Log viewer is too slow');
          cleanup(true);
          return false;
        }
        try {
          webSocket.send(payload);
        } catch {
          cleanup(true);
          return false;
        }
      }
      return true;
    };

    const handleChunk = (chunk: ContainerLogStreamChunk) => {
      if (cleaned) {
        return;
      }
      emitMessages(decoder.push({ type: chunk.stream, payload: chunk.logs }));
    };
    const handleEnd = () => {
      if (cleaned) {
        return;
      }
      if (emitMessages(decoder.flush())) {
        webSocket.close(1000, 'Stream ended');
      }
      cleanup(false);
    };
    const handleError = (error: Error) => {
      if (cleaned) {
        return;
      }
      webSocket.close(1011, truncateWebSocketCloseReason(`Log stream error (${error.message})`));
      cleanup(false);
    };
    const handleViewerClose = () => {
      cleanup(true);
    };
    const handleViewerError = () => {
      cleanup(true);
    };

    webSocket.on('close', handleViewerClose);
    webSocket.on('error', handleViewerError);
    handle = agent.edgeAdapter.streamContainerLogs(
      container.id,
      {
        stdout: query.stdout,
        stderr: query.stderr,
        tail: query.tail,
        since: query.since,
        follow: query.follow,
        timestamps: true,
      },
      {
        onChunk: handleChunk,
        onEnd: handleEnd,
        onError: handleError,
      },
    );
  });
}

function truncateWebSocketCloseReason(reason: string): string {
  if (Buffer.byteLength(reason, 'utf8') <= MAX_WEBSOCKET_CLOSE_REASON_BYTES) {
    return reason;
  }

  let truncated = '';
  for (const character of reason) {
    if (Buffer.byteLength(truncated + character, 'utf8') > MAX_WEBSOCKET_CLOSE_REASON_BYTES) {
      break;
    }
    truncated += character;
  }
  return truncated;
}

/**
 * Listens for the viewer leaving from before Docker has answered, so a stream that
 * opens for a viewer who is already gone is still released.
 */
function watchViewer(webSocket: WebSocketLike) {
  let gone = false;
  let release: (() => void) | undefined;
  const handleGone = () => {
    gone = true;
    release?.();
  };
  webSocket.on('close', handleGone);
  webSocket.on('error', handleGone);
  return {
    isGone: () => gone,
    onGone: (listener: () => void) => {
      release = listener;
    },
    stop: () => {
      webSocket.off?.('close', handleGone);
      webSocket.off?.('error', handleGone);
    },
  };
}

async function streamContainerLogsToWebSocket({
  webSocket,
  containerId,
  query,
  getContainer,
  getWatchers,
  getAgent: resolveAgent,
  getErrorMessage,
}: {
  webSocket: WebSocketLike;
  containerId: string;
  query: ParsedContainerLogStreamQuery;
  getContainer: ContainerLogStreamGatewayDependencies['getContainer'];
  getWatchers: ContainerLogStreamGatewayDependencies['getWatchers'];
  getAgent: NonNullable<ContainerLogStreamGatewayDependencies['getAgent']>;
  getErrorMessage: (error: unknown) => string;
}): Promise<void> {
  const container = getContainer(containerId);
  if (!container) {
    webSocket.close(CLOSE_CODE_CONTAINER_NOT_FOUND, 'Container not found');
    return;
  }
  if (container.status !== 'running') {
    webSocket.close(CLOSE_CODE_CONTAINER_NOT_RUNNING, 'Container not running');
    return;
  }
  if (container.agent) {
    await streamEdgeAgentLogsToWebSocket({
      webSocket,
      container,
      query,
      getAgent: resolveAgent,
    });
    return;
  }

  const watcher = getWatchers()[`docker.${container.watcher}`];
  if (!isLocalDockerWatcherApi(watcher) || !watcher.dockerApi) {
    webSocket.close(1011, 'Watcher not available');
    return;
  }

  const viewer = watchViewer(webSocket);
  let dockerStream: Buffer | string | Uint8Array | Readable;
  try {
    dockerStream = await watcher.dockerApi.getContainer(container.name).logs({
      follow: query.follow,
      stdout: query.stdout,
      stderr: query.stderr,
      tail: query.tail,
      since: query.since,
      timestamps: true,
    });
  } catch (error: unknown) {
    viewer.stop();
    if (viewer.isGone()) {
      return;
    }
    try {
      webSocket.close(
        1011,
        truncateWebSocketCloseReason(`Unable to open logs (${getErrorMessage(error)})`),
      );
    } catch {
      /* socket already closed */
    }
    return;
  }

  if (viewer.isGone()) {
    viewer.stop();
    if (isReadableStream(dockerStream)) {
      dockerStream.destroy();
    }
    return;
  }

  const demuxer = createDockerLogFrameDemuxer();
  const decoder = createDockerLogMessageDecoder();

  const emitMessages = (messages: DockerLogMessage[]): boolean => {
    for (const message of messages) {
      const payload = JSON.stringify({
        ...message,
        displayTs: formatLogDisplayTimestamp(message.ts),
      });
      if (
        (webSocket.bufferedAmount ?? 0) + Buffer.byteLength(payload, 'utf8') >
        MAX_VIEWER_BUFFER_BYTES
      ) {
        webSocket.close(1013, 'Log viewer is too slow');
        return false;
      }
      try {
        webSocket.send(payload);
      } catch {
        return false;
      }
    }
    return true;
  };

  const emitChunk = (chunk: Buffer | string | Uint8Array): boolean => {
    const frames = demuxer.push(chunk);
    for (const frame of frames) {
      if (!emitMessages(decoder.push(frame))) {
        return false;
      }
    }
    return true;
  };

  const emitRemaining = (): boolean =>
    demuxer.flush().every((frame) => emitMessages(decoder.push(frame))) &&
    emitMessages(decoder.flush());

  if (!isReadableStream(dockerStream)) {
    viewer.stop();
    if (emitChunk(dockerStream) && emitRemaining()) {
      webSocket.close(1000, 'Stream complete');
    }
    return;
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    dockerStream.off('data', handleData);
    dockerStream.off('end', handleEnd);
    dockerStream.off('error', handleError);
    viewer.stop();
    dockerStream.destroy();
  };

  const handleData = (chunk: Buffer | string | Uint8Array) => {
    if (!emitChunk(chunk)) {
      cleanup();
    }
  };
  const handleEnd = () => {
    emitRemaining();
    try {
      webSocket.close(1000, 'Stream ended');
    } catch {
      /* socket already closed */
    }
    cleanup();
  };
  const handleError = (error: unknown) => {
    try {
      webSocket.close(
        1011,
        truncateWebSocketCloseReason(`Log stream error (${getErrorMessage(error)})`),
      );
    } catch {
      /* socket already closed */
    }
    cleanup();
  };

  dockerStream.on('data', handleData);
  dockerStream.on('end', handleEnd);
  dockerStream.on('error', handleError);
  viewer.onGone(cleanup);
}

/** Why an upgrade with an allowed origin and a readable session is still refused. */
function getAdmissionRejection(
  rateLimited: boolean,
  authenticated: boolean,
  query: ParsedContainerLogStreamQuery,
): [statusCode: number, message: string] | undefined {
  if (rateLimited) {
    return [429, 'Too Many Requests'];
  }
  if (!authenticated) {
    return [401, 'Unauthorized'];
  }
  if (asksForNoLogStream(query)) {
    return [400, NO_LOG_STREAM_MESSAGE];
  }
  return undefined;
}

export function createContainerLogStreamGateway(
  dependencies: ContainerLogStreamGatewayDependencies,
) {
  const {
    getContainer,
    getWatchers,
    getAgent: resolveAgent = () => undefined,
    sessionMiddleware,
    webSocketServer = new WebSocketServer({ noServer: true }),
    isRateLimited = (() => {
      const limiter = createFixedWindowRateLimiter({
        windowMs: RATE_LIMIT_WINDOW_MS,
        max: RATE_LIMIT_MAX,
      });
      return (key: string) => !limiter.consume(key);
    })(),
    getRateLimitKey = (request: UpgradeRequest) => getDefaultRateLimitKey(request),
    serverConfiguration,
    getErrorMessage: getLogStreamErrorMessage = getErrorMessage,
  } = dependencies;

  return {
    async handleUpgrade(request: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
      const parsedRequest = parseContainerIdFromUpgradeUrl(request.url);
      if (!parsedRequest) {
        return;
      }

      if (!isOriginAllowed(request, serverConfiguration)) {
        writeUpgradeError(socket, 403, 'Forbidden');
        return;
      }

      if (!sessionMiddleware) {
        writeUpgradeError(socket, 503, 'Session middleware unavailable');
        return;
      }

      try {
        await applySessionMiddleware(sessionMiddleware, request);
      } catch {
        writeUpgradeError(socket, 401, 'Unauthorized');
        return;
      }

      const upgradeRequest = request as UpgradeRequest;
      // Rate-limit keying must stay based on a genuine session identity only —
      // anonymous auth being active shouldn't let anonymous clients earn session-keyed
      // (rotatable) rate limits instead of IP-keyed ones.
      const identityAuthenticated = isAuthenticatedSession(upgradeRequest);
      const gateAuthenticated = isAuthenticatedSession(upgradeRequest, {
        anonymousAuthActive: registry.isAnonymousAuthenticationActive(),
      });
      const rateLimitKey = getRateLimitKey(upgradeRequest, identityAuthenticated);
      const rejection = getAdmissionRejection(
        isRateLimited(rateLimitKey),
        gateAuthenticated,
        parsedRequest.query,
      );
      if (rejection) {
        writeUpgradeError(socket, ...rejection);
        return;
      }

      await new Promise<void>((resolve) => {
        webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
          // The upgrade authenticates once, so a session revoked afterwards
          // would keep reading logs until the viewer let go. The stream below
          // settles as soon as it is set up, so the socket is forgotten when it
          // closes, not when that promise does.
          webSocket.on(
            'close',
            trackSessionSocket(
              identityAuthenticated ? upgradeRequest.sessionID : undefined,
              webSocket,
            ),
          );
          void streamContainerLogsToWebSocket({
            webSocket,
            containerId: parsedRequest.containerId,
            query: parsedRequest.query,
            getContainer,
            getWatchers,
            getAgent: resolveAgent,
            getErrorMessage: getLogStreamErrorMessage,
          }).finally(resolve);
        });
      });
    },
  };
}

export function attachContainerLogStreamWebSocketServer(options: {
  server: {
    on: (
      event: 'upgrade',
      listener: (request: IncomingMessage, socket: Socket, head: Buffer) => void,
    ) => void;
  };
  sessionMiddleware?: SessionMiddleware;
  serverConfiguration?: Record<string, unknown>;
  isRateLimited?: (key: string) => boolean;
}) {
  const serverConfiguration =
    options.serverConfiguration ?? (getServerConfiguration() as Record<string, unknown>);
  const gateway = createContainerLogStreamGateway({
    getContainer: storeContainer.getContainer,
    getWatchers: () => registry.getState().watcher,
    getAgent,
    sessionMiddleware: options.sessionMiddleware,
    getRateLimitKey: createIdentityAwareUpgradeRateLimitKeyResolver(serverConfiguration),
    isRateLimited: options.isRateLimited,
    serverConfiguration,
  });

  options.server.on('upgrade', (request, socket, head) => {
    void gateway.handleUpgrade(request, socket, head);
  });

  return gateway;
}
