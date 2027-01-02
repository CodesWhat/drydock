/**
 * EdgeAgentAdapter — drives the existing AgentClient pipeline for edge agents
 * that connect via the portwing/1.0 WebSocket protocol instead of the SSE path.
 *
 * After a successful hello/welcome handshake the gateway calls:
 *   new EdgeAgentAdapter(client, ws)
 * The adapter then owns the WebSocket and translates incoming Portwing frames
 * into AgentClient pipeline calls.
 */
import { emitAgentConnected, emitAgentDisconnected } from '../event/index.js';
import logger from '../log/index.js';
import type { Container } from '../model/container.js';
import * as registry from '../registry/index.js';
import { getErrorMessage } from '../util/error.js';
import { uuidv7 } from '../util/uuid.js';
import type { AgentClient, AgentClientConfig } from './AgentClient.js';
import {
  AGENT_REQUEST_CANCELLED_CODE,
  AGENT_REQUEST_TIMEOUT_CODE,
  AGENT_STREAM_ERROR_REASON,
  AgentConnectionLostError,
  AgentRequestCancelledError,
  AgentRequestTimeoutError,
  AgentResponseTimeoutError,
} from './AgentRequestTimeoutError.js';
import {
  AGENT_RESPONSE_TOO_LARGE_CODE,
  AgentResponseTooLargeError,
} from './AgentResponseTooLargeError.js';
import { EdgeKeyRotationController } from './edge-key-rotation.js';
import { addAgent, getAgent, removeAgent } from './index.js';
import { failInFlightRemoteOperations } from './inflight-operations.js';
import { CAPABILITY_EVENT_REPLAY } from './portwing-container-events.js';
import {
  CAPABILITY_CANCEL,
  CAPABILITY_REQUEST_TIMEOUT,
  clampTimeoutHintMs,
  controllerTimeoutForHint,
} from './portwing-request-timeout.js';
import { CAPABILITY_UPDATE_DIGEST } from './portwing-update-digest.js';

const MAX_REQUEST_BODY_BYTES = 512 * 1024 * 1024;
const REQUEST_BODY_CHUNK_BYTES = 32 * 1024;
const MAX_UPLOADING_BYTES = 512 * 1024 * 1024;
const MAX_EXEC_SESSIONS = 100;
const MAX_PENDING_REQUESTS = 100;
const MAX_STREAM_RESPONSE_BYTES = 100 * 1024 * 1024;
const PING_INTERVAL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
const CONTAINER_SYNC_WARN_MS = 30_000;
const ORDERED_STATE_FRAME_TYPES = new Set([
  'dd:component_sync',
  'dd:container_sync',
  'dd:container_added',
  'dd:container_updated',
  'dd:container_removed',
  // die then stop must reach the state alert tracker in order.
  'dd:container_event',
]);
// Number of consecutive server-initiated ping cycles that may pass without a
// pong reply before the connection is considered dead. 2 cycles × 30s = 60s,
// matching portwing's own readDeadline of max(2*heartbeat, 60s) for symmetry.
const PONG_MISS_THRESHOLD = 2;

export interface HelloMessage {
  version: string;
  protocol: string;
  agentId: string;
  agentName: string;
  dockerVersion: string;
  hostname: string;
  capabilities: string[];
  tokenHash?: string;
  drydockCompat?: string;
  watcherTypes?: string[];
  triggerTypes?: string[];
  pubKeyId?: string;
  timestamp?: number;
  nonce?: string;
  signature?: string;
}

interface ExecSession {
  execId: string;
  outputHandler?: (data: Buffer) => void;
  close: (reason?: string) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  // True while a request body upload is still being written. The agent only
  // acts once it has the whole body, so a disconnect before then is a plain
  // failure rather than a "may have completed" one.
  uploading?: boolean;
  // Stream accumulation fields (set by handleResponse / handleStream for stream: keys)
  statusCode?: number;
  headers?: Record<string, string>;
  chunks?: Buffer[];
  streamBytes?: number;
}

export interface ContainerLogStreamChunk {
  stream: 'stdout' | 'stderr';
  logs: string;
}

export interface ContainerLogStreamHandlers {
  onChunk: (chunk: ContainerLogStreamChunk) => void;
  onEnd: (reason?: string) => void;
  onError: (error: Error) => void;
}

export interface ContainerLogStreamHandle {
  cancel: () => void;
}

interface LiveContainerLogStream {
  containerId: string;
  handlers: ContainerLogStreamHandlers;
}

interface AgentComponentDescriptor {
  type: string;
  name: string;
  configuration: Record<string, unknown>;
}

interface PortwingFrame {
  type: string;
  data: Record<string, unknown>;
}

export type WebSocketLike = {
  send: (data: string, callback?: (error?: Error) => void) => void;
  close: (code?: number, reason?: string) => void;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
};

export interface EdgeRequestOptions {
  /**
   * Per-request timeout hint in milliseconds for a long Docker call. Only sent
   * (and the controller timer only extended) when the agent advertised
   * `dd:request-timeout`.
   */
  timeoutMs?: number;
  /**
   * Abandons the request when aborted: the pending entry is dropped, the
   * promise rejects with the abort reason, and `dd:cancel` (reason
   * `client-abort`) is sent when the agent advertised it.
   */
  signal?: AbortSignal;
}

/**
 * Caps on ordered state frames that are accepted but not yet handled. A frame
 * is retained as its raw bytes (parsed only when the FIFO reaches it, so the
 * counted bytes are the retained bytes), so a peer that sends faster than the
 * controller can process would otherwise grow memory without bound even though
 * each frame is individually capped by the socket `maxPayload`. The frame count
 * is a backstop well above a realistic per-host restart burst; the byte caps
 * are the real bound. When the shared byte budget is exhausted the heaviest
 * holder is cut off, not whichever peer's frame happened to cross the line.
 */
export interface StateFrameBudget {
  /** Pending ordered frames per connection. */
  maxFrames: number;
  /** Raw bytes of pending ordered frames per connection. */
  maxBytes: number;
  /** Raw bytes of pending ordered frames across every Edge connection. */
  maxGlobalBytes: number;
}

export const DEFAULT_STATE_FRAME_BUDGET: StateFrameBudget = {
  maxFrames: 4096,
  maxBytes: 32 * 1024 * 1024,
  maxGlobalBytes: 128 * 1024 * 1024,
};

const STATE_QUEUE_OVERFLOW_CODE = 'state-queue-overflow';

// Raw bytes held by pending ordered frames across every Edge connection.
let globalPendingStateBytes = 0;

// Adapters currently holding pending ordered frames, for heaviest-holder eviction.
const pendingStateHolders = new Set<EdgeAgentAdapter>();

interface PendingStateFrame {
  type: string;
  // Raw frame as received; parsed again when the frame reaches the head of the FIFO.
  raw: unknown;
  bytes: number;
  released: boolean;
}

function getRawFrameByteLength(raw: unknown): number {
  return Buffer.isBuffer(raw) ? raw.byteLength : Buffer.byteLength(String(raw));
}

// ws delivers a message as a view into the socket read it arrived in (up to
// ~64 KiB), so keeping the view alive pins the whole read. Copy into an
// ArrayBuffer sized to the frame (Buffer.from(buf) can land in the shared pool)
// so the retained heap is exactly the counted bytes.
function copyRawFrame(raw: unknown): unknown {
  if (!Buffer.isBuffer(raw)) {
    return raw;
  }
  const copy = Uint8Array.prototype.slice.call(raw) as Uint8Array;
  return Buffer.from(copy.buffer, copy.byteOffset, copy.byteLength);
}

export interface EdgeAgentAdapterOptions {
  keyId?: string;
  capabilities?: string[];
  reconnected?: boolean;
  stateFrameBudget?: Partial<StateFrameBudget>;
}

const log = logger.child({ component: 'edge-agent-adapter' });

/** Both streams are the agent's default, so the frame only names a stream left out. */
function withOnlyExcludedStreams<T extends { stdout?: boolean; stderr?: boolean }>({
  stdout,
  stderr,
  ...options
}: T) {
  return {
    ...options,
    ...(stdout === false && { stdout }),
    ...(stderr === false && { stderr }),
  };
}

/**
 * Sentinel config used to construct AgentClient for edge agents.
 * host must be an http:// URL so parseBaseUrl() succeeds.
 * secret must be empty so rejectSecretConfiguredOverHttp() does not throw.
 */
export function buildEdgeSentinelConfig(agentId: string): AgentClientConfig {
  return {
    host: `http://edge-agent-placeholder-${agentId}`,
    port: 0,
    secret: '',
  };
}

export class EdgeAgentAdapter {
  private readonly keyRotation?: EdgeKeyRotationController;
  readonly supportsRequestBodyStream: boolean;
  readonly supportsRequestTimeout: boolean;
  readonly supportsCancel: boolean;
  readonly supportsUpdateDigest: boolean;
  readonly supportsEventReplay: boolean;
  private uploadingBytes = 0;
  private readonly client: AgentClient;
  private readonly ws: WebSocketLike;
  private readonly agentName: string;
  private readonly reconnected: boolean;
  private readonly execSessions: Map<string, ExecSession>;
  private readonly pendingRequests: Map<string, PendingRequest>;
  private readonly liveContainerLogStreams: Map<string, LiveContainerLogStream>;
  private pingInterval: ReturnType<typeof setInterval> | undefined;
  private containerSyncWarnTimer: ReturnType<typeof setTimeout> | undefined;
  private connected = false;
  private lastPongAt = 0;
  // Idempotency guard (Bug 3, leg 1): onDisconnect() can legitimately be invoked
  // more than once for the same adapter instance — a forced close in
  // checkLivenessAndPing() runs it synchronously, and (absent leg 2, kept as
  // defense-in-depth) the underlying transport's real 'close'/'error' event can
  // still fire afterwards and run it again. Without this guard the second run
  // would re-execute cleanup (including the registry removal below) a second
  // time for what may by then be a totally different agent occupying this name.
  private disconnected = false;
  // Set by shutdown(): the controller process is exiting, so onDisconnect()
  // closes the session and rejects pending requests but skips the agent-removal,
  // component-cleanup and agentDisconnected paths (a restart is not an outage).
  private shuttingDown = false;
  // FIFO fallback for correlating dd:container_log_response /
  // dd:container_delete_response frames from a *legacy* portwing agent that does
  // not echo our requestId (Bug 4). A current portwing agent echoes the
  // requestId back on both frames, so takePendingContainerResponse() resolves
  // the exact originating request and never consults these queues — correct even
  // when two requests for the same container finish out of order. Only when the
  // echo is absent does a response fall back to "the oldest still-outstanding
  // request for this containerId". Keyed the same way pendingRequests used to be
  // (`log:${containerId}` / `delete:${containerId}`); values are ordered arrays
  // of the corresponding unique pendingRequests keys.
  private readonly containerRequestQueues: Map<string, string[]>;
  // Bound listener references (Bug 3, leg 2) so checkLivenessAndPing() can
  // detach them from the real WebSocket before forcing a close — see there.
  private readonly messageListener: (raw: unknown) => void;
  private readonly closeListener: () => void;
  private readonly errorListener: (err: unknown) => void;
  private orderedStateFrameChain: Promise<void> = Promise.resolve();
  private rollbackRecoveryComponents?: { hasInventory: boolean; started: boolean };
  private rollbackRecovery?: Promise<void>;
  private readonly stateFrameBudget: StateFrameBudget;
  private readonly pendingStateFrames = new Set<PendingStateFrame>();
  private pendingStateBytes = 0;

  constructor(client: AgentClient, ws: WebSocketLike, options: EdgeAgentAdapterOptions = {}) {
    this.supportsRequestBodyStream =
      options.capabilities?.includes('edge-request-body-stream') ?? false;
    this.supportsRequestTimeout =
      options.capabilities?.includes(CAPABILITY_REQUEST_TIMEOUT) ?? false;
    this.supportsCancel = options.capabilities?.includes(CAPABILITY_CANCEL) ?? false;
    this.supportsUpdateDigest = options.capabilities?.includes(CAPABILITY_UPDATE_DIGEST) ?? false;
    this.supportsEventReplay = options.capabilities?.includes(CAPABILITY_EVENT_REPLAY) ?? false;
    this.client = client;
    this.ws = ws;
    this.agentName = client.name;
    this.stateFrameBudget = { ...DEFAULT_STATE_FRAME_BUDGET, ...options.stateFrameBudget };
    if (options.keyId && options.capabilities?.includes('edge-key-rotation')) {
      this.keyRotation = new EdgeKeyRotationController(
        this.agentName,
        options.keyId,
        (method, target, body) => this.sendRequest(method, target, undefined, body),
        () => this.ws.close(1012, 'key rotation'),
      );
    }
    this.reconnected = options.reconnected ?? false;
    this.execSessions = new Map();
    this.pendingRequests = new Map();
    this.liveContainerLogStreams = new Map();
    this.containerRequestQueues = new Map();

    this.messageListener = (raw: unknown): void => {
      void this.onMessage(raw).catch((err: unknown) => {
        log.error(`Frame handling error on ${this.agentName}: ${getErrorMessage(err)}`);
      });
    };
    this.closeListener = (): void => {
      void this.onDisconnect();
    };
    this.errorListener = (err: unknown): void => {
      log.error(`WebSocket error on ${this.agentName}: ${getErrorMessage(err)}`);
      void this.onDisconnect();
    };
  }

  getSigningKeyRotationStatus() {
    return this.keyRotation ? this.keyRotation.status() : { enabled: false as const };
  }

  async rotateSigningKey(action: 'rotate' | 'abort') {
    if (this.disconnected) throw new Error('connection closed');
    if (!this.keyRotation) throw new Error('Managed key rotation is not enabled');
    return this.keyRotation.rotate(action);
  }

  /**
   * Begin the ongoing frame loop after welcome has been sent.
   * Registers the agent in the manager and starts the ping interval.
   */
  activate(): void {
    addAgent(this.client);
    this.lastPongAt = Date.now();

    this.pingInterval = setInterval(() => {
      this.checkLivenessAndPing();
    }, PING_INTERVAL_MS);

    // Warn if container_sync does not arrive within 30 seconds
    this.containerSyncWarnTimer = setTimeout(() => {
      this.containerSyncWarnTimer = undefined;
      log.warn(`Edge agent ${this.agentName} did not send dd:container_sync within 30s`);
    }, CONTAINER_SYNC_WARN_MS);

    this.ws.on('message', this.messageListener);
    this.ws.on('close', this.closeListener);
    this.ws.on('error', this.errorListener);
  }

  /**
   * Shared teardown for any path that force-ends a session out-of-band from a
   * real 'close'/'error' event: detach the message/close/error listeners this
   * adapter registered in activate(), force-close the underlying socket, and
   * run onDisconnect() synchronously rather than waiting for the transport's
   * own event. Used by both the ping-timeout path (checkLivenessAndPing,
   * below) and terminate() (key revocation — see there).
   *
   * Detaching listeners BEFORE closing matters for two reasons (Bug 3, leg
   * 2): the underlying transport's real 'close' (and possibly 'error') event
   * still fires once ws.close() completes, and without detaching first that
   * event would run onDisconnect() a second time on a connection this adapter
   * has already torn down (the idempotency guard in onDisconnect() covers any
   * WebSocketLike implementation that doesn't support `off`); and a frame
   * already in flight when ws.close() is called can still be delivered in the
   * close window — detaching the message listener first (rather than relying
   * solely on the `this.disconnected` guard at the top of onMessage()) keeps
   * that frame from ever reaching dispatch for any WebSocketLike that
   * supports `off`.
   */
  private teardown(closeCode: number, closeReason: string): void {
    this.ws.off?.('close', this.closeListener);
    this.ws.off?.('error', this.errorListener);
    this.ws.off?.('message', this.messageListener);
    try {
      this.ws.close(closeCode, closeReason);
    } catch {
      // connection may already be closing
    }
    void this.onDisconnect();
  }

  /**
   * Runs every PING_INTERVAL_MS. If no pong has been received within
   * PONG_MISS_THRESHOLD ping cycles, the connection is considered dead: force
   * close it and run the same cleanup path a real 'close' event would trigger
   * so the agent slot is freed immediately rather than left dangling until the
   * underlying transport eventually notices. Otherwise, send the next ping.
   */
  private checkLivenessAndPing(): void {
    const staleMs = Date.now() - this.lastPongAt;
    if (staleMs >= PING_INTERVAL_MS * PONG_MISS_THRESHOLD) {
      log.warn(
        `Edge agent ${this.agentName} missed ${PONG_MISS_THRESHOLD} pong cycles (${staleMs}ms); closing connection`,
      );
      this.teardown(1001, 'ping timeout');
      return;
    }

    try {
      this.ws.send(JSON.stringify({ type: 'ping', data: { timestamp: Date.now() } }));
    } catch {
      // connection may already be closing
    }
  }

  /**
   * Forcibly terminate this session out-of-band — e.g. its authenticating
   * Ed25519 key was just revoked (see disconnectByKeyId in portwing-ws.ts).
   * Sends an error frame on the wire (same shape as sendErrorAndClose there:
   * `{ type: 'error', data: { message, code } }`), then reuses teardown()'s
   * synchronous close path: detach the message/close/error listeners,
   * force-close the socket, and run onDisconnect() synchronously instead of
   * waiting for a real 'close'/'error' event.
   *
   * This closes the same zombie-frame window Bug 3 leg 2 closed for ping
   * timeouts, but for revocation: without a synchronous teardown here, a
   * frame already buffered in the transport when the key is revoked would
   * still reach onMessage() (this.disconnected still false, the message
   * listener still attached) and mutate client/container/metrics state under
   * a key that is, by the time the frame is dispatched, no longer valid.
   */
  terminate(errorCode: string, message: string, closeCode: number): void {
    try {
      this.ws.send(JSON.stringify({ type: 'error', data: { message, code: errorCode } }));
    } catch {
      // connection may already be closing
    }
    this.teardown(closeCode, errorCode);
  }

  /**
   * Close this session because the controller is shutting down: send a
   * going-away close frame and reject pending requests, without running the
   * disconnect side effects (agent removal, component deregistration, the
   * agentDisconnected audit/notification event). The agent drops every
   * in-flight request with the connection, so no per-request dd:cancel is sent.
   */
  shutdown(): void {
    this.shuttingDown = true;
    this.teardown(1001, 'controller shutting down');
  }

  private onMessage(raw: unknown): Promise<void> {
    // Bug 3, leg 1 (frame dispatch): a torn-down adapter must be inert even if
    // a frame arrives after onDisconnect() has already run — e.g. one buffered
    // in the close window of the forced-disconnect path in
    // checkLivenessAndPing(), or delivered by a WebSocketLike that doesn't
    // support `off` at all. Without this guard the frame would still be
    // parsed/dispatched (and could resurrect connected state — see the guard
    // in handleContainerSync()) on an adapter this name may no longer even
    // own.
    if (this.disconnected) {
      return Promise.resolve();
    }

    const frame = this.parseFrame(raw);
    if (!frame) {
      return Promise.resolve();
    }

    // Deliberately not async: an async function that awaits the FIFO keeps its
    // locals (the parsed frame) alive in the suspended activation, so every
    // queued frame would retain its parsed payload on top of the counted raw
    // bytes. Ordered frames hand off only `type` and the raw bytes.
    if (ORDERED_STATE_FRAME_TYPES.has(frame.type)) {
      return this.enqueueOrderedFrame(frame.type, raw);
    }

    return this.dispatchFrame(frame.type, frame.data);
  }

  private parseFrame(raw: unknown): PortwingFrame | undefined {
    let frame: PortwingFrame;
    try {
      frame = JSON.parse(String(raw)) as PortwingFrame;
    } catch {
      log.warn(`${this.agentName}: non-JSON frame received`);
      return undefined;
    }

    if (!frame || typeof frame !== 'object') {
      log.warn(`${this.agentName}: malformed frame (not an object)`);
      return;
    }

    const { type, data } = frame;
    if (typeof type !== 'string' || !data || typeof data !== 'object') {
      log.warn(`${this.agentName}: malformed frame (type=${String(type)})`);
      return undefined;
    }
    return frame;
  }

  private enqueueOrderedFrame(type: string, raw: unknown): Promise<void> {
    // The parsed object was only needed to route and validate the frame; the
    // queue keeps the raw bytes so retained heap equals counted bytes.
    const bytes = getRawFrameByteLength(raw);
    const pending = this.admitStateFrame(type, raw, bytes);
    if (!pending) {
      return Promise.resolve();
    }
    // Copy only once admitted: a refused frame is dropped with its connection.
    pending.raw = copyRawFrame(raw);
    const frameTask = this.orderedStateFrameChain.then(async () => {
      // A frame admitted just before teardown has had its payload released
      // by onDisconnect(), so it is inert when it reaches the head of the queue.
      if (pending.released) {
        return;
      }
      try {
        const queued = JSON.parse(String(pending.raw)) as PortwingFrame;
        pending.raw = undefined;
        await this.dispatchFrame(type, queued.data);
      } finally {
        pending.raw = undefined;
        this.releaseStateFrame(pending);
      }
    });
    // Contain failures so one bad component/snapshot/event frame cannot
    // poison the FIFO. Attaching the rejection handler immediately also
    // prevents unhandled-rejection windows in the WebSocket callback.
    this.orderedStateFrameChain = frameTask.catch((err: unknown) => {
      log.error(`Frame handling error on ${this.agentName}: ${getErrorMessage(err)}`);
    });
    return this.orderedStateFrameChain;
  }

  /**
   * Admit one ordered state frame to the FIFO, or cut the peer off when its
   * pending frames exceed the per-connection budget or the shared budget while
   * it is the heaviest holder. Returns the queue entry, or undefined when the
   * connection was terminated.
   */
  private admitStateFrame(
    type: string,
    raw: unknown,
    bytes: number,
  ): PendingStateFrame | undefined {
    const budget = this.stateFrameBudget;
    if (
      this.pendingStateFrames.size + 1 > budget.maxFrames ||
      this.pendingStateBytes + bytes > budget.maxBytes ||
      !this.reserveGlobalStateBytes(bytes)
    ) {
      log.warn(
        `Edge agent ${this.agentName} exceeded the pending state frame budget (${this.pendingStateFrames.size} frames, ${this.pendingStateBytes} bytes); closing connection`,
      );
      this.terminate(STATE_QUEUE_OVERFLOW_CODE, 'Too many unprocessed state frames', 1008);
      return undefined;
    }
    const pending: PendingStateFrame = { type, raw, bytes, released: false };
    this.pendingStateFrames.add(pending);
    this.pendingStateBytes += bytes;
    globalPendingStateBytes += bytes;
    pendingStateHolders.add(this);
    return pending;
  }

  /**
   * Make room in the shared budget for `bytes`. While it is full, cut off the
   * peer holding the most pending bytes, as long as that peer holds more than
   * this one would after admission. Returns false when this connection is the
   * heaviest holder and should be cut off itself.
   */
  private reserveGlobalStateBytes(bytes: number): boolean {
    while (globalPendingStateBytes + bytes > this.stateFrameBudget.maxGlobalBytes) {
      let heaviest: EdgeAgentAdapter | undefined;
      for (const holder of pendingStateHolders) {
        if (!heaviest || holder.pendingStateBytes > heaviest.pendingStateBytes) {
          heaviest = holder;
        }
      }
      if (!heaviest || heaviest.pendingStateBytes <= this.pendingStateBytes + bytes) {
        return false;
      }
      log.warn(
        `Edge agent ${heaviest.agentName} holds the most pending state bytes (${heaviest.pendingStateBytes}) while the shared budget is full; closing connection`,
      );
      heaviest.terminate(STATE_QUEUE_OVERFLOW_CODE, 'Too many unprocessed state frames', 1008);
      // terminate() releases synchronously; drop the holder regardless so this loop always advances.
      pendingStateHolders.delete(heaviest);
    }
    return true;
  }

  private releaseStateFrame(pending: PendingStateFrame): void {
    if (pending.released) {
      return;
    }
    pending.released = true;
    this.pendingStateFrames.delete(pending);
    this.pendingStateBytes -= pending.bytes;
    globalPendingStateBytes -= pending.bytes;
    if (this.pendingStateFrames.size === 0) {
      pendingStateHolders.delete(this);
    }
  }

  private async dispatchFrame(type: string, data: Record<string, unknown>): Promise<void> {
    // Translate underscore to hyphen for AgentClient event names where applicable
    const agentEventName = type.replace(/_/g, '-');

    switch (type) {
      case 'dd:container_sync':
        await this.handleContainerSync(data);
        return;
      case 'dd:component_sync':
        await this.handleComponentSync(data);
        return;
      case 'metrics':
        this.handleMetrics(data);
        return;
      case 'ping':
        this.handlePing(data);
        return;
      case 'pong':
        this.handlePong();
        return;
      case 'dd:watch_response':
        log.debug(`${this.agentName}: dd:watch_response (no-op in M5)`);
        return;
      case 'dd:watch_container_response':
        log.debug(`${this.agentName}: dd:watch_container_response (no-op in M5)`);
        return;
      case 'dd:trigger_response':
        log.debug(`${this.agentName}: dd:trigger_response (no-op in M5)`);
        return;
      case 'dd:container_log_response':
        this.handleContainerLogResponse(data);
        return;
      case 'dd:container_log_chunk':
        this.handleContainerLogChunk(data);
        return;
      case 'dd:container_log_end':
        this.handleContainerLogEnd(data);
        return;
      case 'dd:container_log_error':
        this.handleContainerLogError(data);
        return;
      case 'dd:container_delete_response':
        this.handleContainerDeleteResponse(data);
        return;
      case 'response':
        this.handleResponse(data);
        return;
      case 'stream':
        this.handleStream(data);
        return;
      case 'stream_end':
        this.handleStreamEnd(data);
        return;
      case 'error':
        this.handleErrorFrame(data);
        return;
      case 'exec_ready':
        this.handleExecReady(data);
        return;
      case 'exec_output':
        this.handleExecOutput(data);
        return;
      case 'exec_end':
        this.handleExecEnd(data);
        return;
      case 'dd:container_added':
      case 'dd:container_updated':
        await this.client.handleEvent(agentEventName, (data as { container?: unknown }).container);
        return;
      case 'dd:container_event':
        await this.client.handleEvent(agentEventName, data);
        return;
      case 'dd:container_removed':
        await this.client.handleEvent(agentEventName, { id: data.id, name: data.name });
        return;
      default:
        log.debug(`${this.agentName}: unhandled frame type ${type}`);
        return;
    }
  }

  private async handleContainerSync(data: Record<string, unknown>): Promise<void> {
    clearTimeout(this.containerSyncWarnTimer);
    this.containerSyncWarnTimer = undefined;

    const containers = Array.isArray(data.containers) ? (data.containers as Container[]) : [];
    await this.client.handleContainerSync(containers);

    // Bug 3, leg 1 (post-await resurrection): the ping timer can force-close
    // and tear down this adapter (onDisconnect() sets disconnected=true and
    // connected=false) while the await above is still pending. Without this
    // guard, resuming here would see `!this.connected` (true, since
    // onDisconnect() just cleared it), flip connected/isConnected back to
    // true, and re-emit agentConnected for a session that is already dead.
    //
    // Scope: this guards the connection-state resurrection only. The container
    // store write itself already happened inside the awaited
    // client.handleContainerSync() above, so a force-close that lands mid-await
    // still lets that final snapshot through. That residual write is benign and
    // deliberately left as-is: it is the dying session's own containers under a
    // name its key still legitimately owns (the binding is not released on a
    // plain disconnect), and the next live session re-syncs over it. Gating the
    // store write on liveness would mean threading cancellation through
    // AgentClient's shared sync path — out of scope here, and not a regression
    // (that write was already unconditional before this change).
    if (this.disconnected) {
      return;
    }

    if (!this.connected) {
      this.connected = true;
      this.client.isConnected = true;
      void emitAgentConnected({ agentName: this.agentName, reconnected: this.reconnected }).catch(
        (err: unknown) => {
          log.debug(`Failed to emit agentConnected: ${getErrorMessage(err)}`);
        },
      );
      // No version check: an edge connection is always Portwing, which versions on its own line.
    }
    if (this.rollbackRecoveryComponents) {
      this.rollbackRecoveryComponents.hasInventory = true;
      this.startRollbackRecovery();
    }
  }

  private ownsSession = (): boolean =>
    !this.disconnected && getAgent(this.agentName) === this.client;

  private async handleComponentSync(data: Record<string, unknown>): Promise<void> {
    this.rollbackRecoveryComponents = undefined;
    const watchers = Array.isArray(data.watchers)
      ? (data.watchers as AgentComponentDescriptor[])
      : [];
    const triggers = Array.isArray(data.triggers)
      ? (data.triggers as AgentComponentDescriptor[])
      : [];
    await this.client.handleComponentSync(watchers, triggers, this.ownsSession);
    if (this.ownsSession()) {
      this.rollbackRecoveryComponents = { hasInventory: false, started: false };
    }
  }

  private startRollbackRecovery(): void {
    const components = this.rollbackRecoveryComponents;
    if (
      !components?.hasInventory ||
      components.started ||
      this.rollbackRecovery ||
      !this.ownsSession()
    ) {
      return;
    }
    components.started = true;
    // Component registration and inventory stay in frame order. Docker recovery can wait
    // for an update lock and must leave the FIFO free to apply live inventory events.
    const isCurrent = () => this.rollbackRecoveryComponents === components && this.ownsSession();
    this.rollbackRecovery = this.client
      .recoverControllerRollbacks(isCurrent)
      .catch((error: unknown) => {
        log.warn(`Rollback recovery failed for ${this.agentName}: ${getErrorMessage(error)}`);
      })
      .finally(() => {
        this.rollbackRecovery = undefined;
        this.startRollbackRecovery();
      });
  }

  private handleMetrics(data: Record<string, unknown>): void {
    const memoryTotal = typeof data.memoryTotal === 'number' ? data.memoryTotal : 0;
    const uptime = typeof data.uptime === 'number' ? data.uptime : 0;

    const metrics: Record<string, number> = {};
    for (const key of [
      'cpuUsage',
      'cpuCores',
      'memoryUsed',
      'memoryFree',
      'diskTotal',
      'diskUsed',
      'diskFree',
      'networkRxBytes',
      'networkTxBytes',
    ]) {
      const value = data[key];
      if (typeof value === 'number') metrics[key] = value;
    }

    this.client.info = {
      ...this.client.info,
      // GiB (1024^3), matching portwing's canonical MemoryTotalGB() definition
      // (internal/metrics/collector.go) — not decimal GB (1e9).
      memoryGb: memoryTotal > 0 ? memoryTotal / 1024 ** 3 : this.client.info.memoryGb,
      uptimeSeconds: uptime > 0 ? uptime : this.client.info.uptimeSeconds,
      lastSeen: new Date().toISOString(),
      ...metrics,
    };
    delete this.client.info.hostMetricsUnavailable;
    this.client.scheduleStatsChangedPublic();
  }

  private handlePing(data: Record<string, unknown>): void {
    try {
      this.ws.send(JSON.stringify({ type: 'pong', data: { timestamp: data.timestamp } }));
    } catch {
      // connection may be closing
    }
  }

  /** Reply to our own server-initiated ping — marks the connection as alive. */
  private handlePong(): void {
    this.lastPongAt = Date.now();
  }

  /**
   * Registers a new in-flight requestContainerLogs()/deleteContainer() call in
   * the FIFO queue for its containerId (Bug 4). See containerRequestQueues.
   */
  private enqueueContainerRequest(queueKey: string, pendingKey: string): void {
    const queue = this.containerRequestQueues.get(queueKey);
    if (queue) {
      queue.push(pendingKey);
    } else {
      this.containerRequestQueues.set(queueKey, [pendingKey]);
    }
  }

  /**
   * Removes and returns the OLDEST pendingRequests key queued for queueKey, or
   * undefined if none are outstanding. Legacy fallback used only when a response
   * frame carries no echoed requestId (older portwing agent); the oldest
   * still-outstanding request is then the best available correlation.
   */
  private dequeueOldestContainerRequest(queueKey: string): string | undefined {
    const queue = this.containerRequestQueues.get(queueKey);
    if (!queue) {
      return undefined;
    }
    const pendingKey = queue.shift();
    if (queue.length === 0) {
      this.containerRequestQueues.delete(queueKey);
    }
    return pendingKey;
  }

  /**
   * Removes one specific pendingKey from queueKey's queue without disturbing
   * the FIFO order of the rest. Used when a request's own timeout fires before
   * any response arrives, so it doesn't leave a dangling reference that would
   * cause a later response to be matched to the wrong (already-timed-out) slot.
   */
  private removeContainerRequestFromQueue(queueKey: string, pendingKey: string): void {
    const queue = this.containerRequestQueues.get(queueKey);
    if (!queue) {
      return;
    }
    const index = queue.indexOf(pendingKey);
    if (index !== -1) {
      queue.splice(index, 1);
    }
    if (queue.length === 0) {
      this.containerRequestQueues.delete(queueKey);
    }
  }

  /**
   * Correlate a dd:container_{log,delete}_response frame to the pendingRequests
   * entry that originated it, remove that entry from pendingRequests and its
   * container queue, and return it (timer already cleared). Returns undefined
   * when nothing matches.
   *
   * A current portwing agent echoes back the requestId we sent, so when
   * `data.requestId` is present we resolve that exact request — correct even
   * when two requests for the same container complete out of order. A miss on an
   * echoed id means that specific request already timed out; we do NOT then fall
   * back to FIFO, because that would steal a different still-outstanding
   * request's response. Only a legacy agent that omits the echo falls back to
   * oldest-outstanding-by-containerId (Bug 4).
   */
  private takePendingContainerResponse(
    kind: 'log' | 'delete',
    containerId: string,
    data: Record<string, unknown>,
  ): PendingRequest | undefined {
    const queueKey = `${kind}:${containerId}`;
    // Distinguish "requestId field absent" (legacy agent → FIFO fallback) from
    // "field present but empty or non-string" (a current/malformed agent →
    // exact-match miss, never FIFO). A present-but-unusable id collapses to ''
    // so it takes the exact-match branch and misses, rather than stealing a
    // different in-flight request via the oldest-outstanding fallback.
    const echoedId = Object.hasOwn(data, 'requestId')
      ? typeof data.requestId === 'string'
        ? data.requestId
        : ''
      : undefined;

    let pendingKey: string | undefined;
    if (echoedId !== undefined) {
      // A requestId field is present (echo-capable agent), including the
      // degenerate empty/non-string case coerced to '': correlate strictly by
      // exact key and, on a miss, drop rather than fall back to FIFO — falling
      // back could resolve a different still-outstanding request for this
      // container. Only a truly absent requestId (legacy agent) uses the
      // oldest-outstanding fallback.
      const exactKey = `${queueKey}:${echoedId}`;
      if (this.pendingRequests.has(exactKey)) {
        pendingKey = exactKey;
        this.removeContainerRequestFromQueue(queueKey, exactKey);
      }
    } else {
      pendingKey = this.dequeueOldestContainerRequest(queueKey);
    }

    // A miss leaves pendingKey undefined, and Map.get(undefined) is undefined too.
    const pending = this.pendingRequests.get(pendingKey as string);
    if (!pending) {
      return undefined;
    }
    clearTimeout(pending.timer);
    this.pendingRequests.delete(pendingKey);
    return pending;
  }

  private handleContainerLogResponse(data: Record<string, unknown>): void {
    const containerId = typeof data.containerId === 'string' ? data.containerId : undefined;
    if (!containerId) {
      return;
    }
    const requestId = typeof data.requestId === 'string' ? data.requestId : undefined;
    const liveStream = requestId ? this.liveContainerLogStreams.get(requestId) : undefined;
    if (requestId && liveStream?.containerId === containerId) {
      this.liveContainerLogStreams.delete(requestId);
      if (data.code === AGENT_RESPONSE_TOO_LARGE_CODE) {
        liveStream.handlers.onError(
          new AgentResponseTooLargeError(typeof data.logs === 'string' ? data.logs : undefined),
        );
        return;
      }
      if (typeof data.logs === 'string' && data.logs.length > 0) {
        liveStream.handlers.onChunk({ stream: 'stdout', logs: data.logs });
      }
      liveStream.handlers.onEnd('legacy-response');
      return;
    }
    const pending = this.takePendingContainerResponse('log', containerId, data);
    if (!pending) {
      return;
    }
    if (data.code === AGENT_RESPONSE_TOO_LARGE_CODE) {
      pending.reject(
        new AgentResponseTooLargeError(typeof data.logs === 'string' ? data.logs : undefined),
      );
      return;
    }
    pending.resolve(data.logs);
  }

  private handleContainerLogChunk(data: Record<string, unknown>): void {
    const requestId = typeof data.requestId === 'string' ? data.requestId : undefined;
    const containerId = typeof data.containerId === 'string' ? data.containerId : undefined;
    const logs = typeof data.logs === 'string' ? data.logs : undefined;
    if (!requestId || !containerId || logs === undefined) {
      return;
    }
    const liveStream = this.liveContainerLogStreams.get(requestId);
    if (!liveStream || liveStream.containerId !== containerId) {
      return;
    }
    const stream = data.stream === 'stderr' ? 'stderr' : 'stdout';
    try {
      liveStream.handlers.onChunk({ stream, logs });
    } catch (error: unknown) {
      this.cancelContainerLogStream(requestId, containerId);
      liveStream.handlers.onError(
        error instanceof Error ? error : new Error(getErrorMessage(error)),
      );
    }
  }

  private handleContainerLogEnd(data: Record<string, unknown>): void {
    const requestId = typeof data.requestId === 'string' ? data.requestId : undefined;
    const containerId = typeof data.containerId === 'string' ? data.containerId : undefined;
    if (!requestId || !containerId) {
      return;
    }
    const liveStream = this.liveContainerLogStreams.get(requestId);
    if (!liveStream || liveStream.containerId !== containerId) {
      return;
    }
    this.liveContainerLogStreams.delete(requestId);
    liveStream.handlers.onEnd(typeof data.reason === 'string' ? data.reason : undefined);
  }

  private handleContainerLogError(data: Record<string, unknown>): void {
    const requestId = typeof data.requestId === 'string' ? data.requestId : undefined;
    const containerId = typeof data.containerId === 'string' ? data.containerId : undefined;
    if (!requestId || !containerId) {
      return;
    }
    const liveStream = this.liveContainerLogStreams.get(requestId);
    if (!liveStream || liveStream.containerId !== containerId) {
      return;
    }
    this.liveContainerLogStreams.delete(requestId);
    liveStream.handlers.onError(
      new Error(typeof data.error === 'string' ? data.error : 'container log stream failed'),
    );
  }

  private handleContainerDeleteResponse(data: Record<string, unknown>): void {
    const containerId = typeof data.containerId === 'string' ? data.containerId : undefined;
    if (!containerId) {
      return;
    }
    const pending = this.takePendingContainerResponse('delete', containerId, data);
    if (!pending) {
      return;
    }
    if (data.success === true) {
      pending.resolve(undefined);
    } else {
      pending.reject(new Error(typeof data.error === 'string' ? data.error : 'delete failed'));
    }
  }

  private handleResponse(data: Record<string, unknown>): void {
    const requestId = typeof data.requestId === 'string' ? data.requestId : undefined;
    if (!requestId) {
      return;
    }

    // Check bare key first (non-stream requests)
    const pending = this.pendingRequests.get(requestId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingRequests.delete(requestId);
      pending.resolve(data);
      return;
    }

    // O9: portwing sends a response frame with isStream=true BEFORE stream chunks.
    // sendStreamRequest registers the entry under `stream:${requestId}`, so the bare
    // lookup above misses. Fall back to the stream: key; stash statusCode/headers and
    // do NOT resolve — handleStreamEnd will resolve once all chunks are received.
    const streamKey = `stream:${requestId}`;
    const streamPending = this.pendingRequests.get(streamKey);
    if (streamPending && data.isStream === true) {
      if (typeof data.statusCode === 'number') {
        streamPending.statusCode = data.statusCode;
      }
      if (data.headers && typeof data.headers === 'object' && !Array.isArray(data.headers)) {
        streamPending.headers = data.headers as Record<string, string>;
      }
      // Reset the inactivity timer (O4) — initial response counts as activity
      this.armStreamInactivityTimer(requestId, streamPending);
    }
  }

  /**
   * (Re)arm the inactivity timer of a pending stream request. A stream isn't
   * bounded by the per-request hint: it only has to keep moving. An expired
   * stream is abandoned on the agent too, so it stops pumping chunks nobody
   * reads.
   */
  private armStreamInactivityTimer(requestId: string, pending: PendingRequest): void {
    const streamKey = `stream:${requestId}`;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      this.pendingRequests.delete(streamKey);
      this.sendCancel(requestId, 'timeout');
      pending.reject(
        new AgentResponseTimeoutError(
          `Stream request ${requestId} timed out after ${REQUEST_TIMEOUT_MS}ms`,
        ),
      );
    }, REQUEST_TIMEOUT_MS);
  }

  private handleStream(data: Record<string, unknown>): void {
    const requestId =
      typeof data.requestId === 'string'
        ? data.requestId
        : typeof data.sessionId === 'string'
          ? data.sessionId
          : undefined;
    if (!requestId) {
      return;
    }
    // Confirm the stream is known; do NOT resolve the promise here.
    // Resolution is deferred to handleStreamEnd so that callers of
    // sendStreamRequest receive the complete event, not individual chunks.
    const streamKey = `stream:${requestId}`;
    const pending = this.pendingRequests.get(streamKey);
    if (!pending) {
      return;
    }

    log.debug(`${this.agentName}: stream chunk for ${requestId}`);

    // O10: accumulate base64-decoded chunk on the pending entry
    if (typeof data.data === 'string') {
      const chunk = Buffer.from(data.data, 'base64');
      const streamBytes = (pending.streamBytes ?? 0) + chunk.length;
      if (streamBytes > MAX_STREAM_RESPONSE_BYTES) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(streamKey);
        // The agent is still pumping chunks nobody reads: free its stream slot.
        this.sendCancel(requestId, 'client-abort');
        pending.reject(
          new Error(
            `Stream response exceeded the ${MAX_STREAM_RESPONSE_BYTES}-byte response limit`,
          ),
        );
        return;
      }
      pending.streamBytes = streamBytes;
      if (!pending.chunks) {
        pending.chunks = [];
      }
      pending.chunks.push(chunk);
    }

    // O4: reset the inactivity timer so a stream lasting >30s is not rejected
    // as long as chunks keep arriving within 30s of each other.
    this.armStreamInactivityTimer(requestId, pending);
  }

  private handleStreamEnd(data: Record<string, unknown>): void {
    const requestId =
      typeof data.requestId === 'string'
        ? data.requestId
        : typeof data.sessionId === 'string'
          ? data.sessionId
          : undefined;
    if (!requestId) {
      return;
    }
    const pending = this.pendingRequests.get(`stream:${requestId}`);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingRequests.delete(`stream:${requestId}`);
      if (data.reason === AGENT_REQUEST_CANCELLED_CODE) {
        // The agent cancelled a stream we still track, so its body is a
        // truncated prefix, not a finished response.
        pending.reject(new AgentRequestCancelledError());
        return;
      }
      if (data.reason === AGENT_STREAM_ERROR_REASON) {
        pending.reject(new Error('The agent lost the Docker response before it finished'));
        return;
      }
      // O10: assemble accumulated chunks into a single body Buffer (O9 stashed
      // statusCode/headers on the pending entry from the initial response frame).
      const body = pending.chunks ? Buffer.concat(pending.chunks) : Buffer.alloc(0);
      pending.resolve({
        complete: true,
        reason: data.reason,
        body,
        statusCode: pending.statusCode,
        headers: pending.headers,
      });
    }
  }

  private handleErrorFrame(data: Record<string, unknown>): void {
    const requestId = typeof data.requestId === 'string' ? data.requestId : undefined;
    if (!requestId) {
      if (data.code === 'host-metrics-unavailable') {
        this.client.info.hostMetricsUnavailable = true;
        this.client.scheduleStatsChangedPublic();
      }
      return;
    }
    // Check bare key first (non-stream requests); fall back to stream: prefix for streaming requests.
    const pendingKey = this.pendingRequests.has(requestId) ? requestId : `stream:${requestId}`;
    const pending = this.pendingRequests.get(pendingKey);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingRequests.delete(pendingKey);
      const message = typeof data.message === 'string' ? data.message : undefined;
      pending.reject(this.errorFromFrame(data.code, message));
    }
  }

  private errorFromFrame(code: unknown, message: string | undefined): Error {
    switch (code) {
      case AGENT_RESPONSE_TOO_LARGE_CODE:
        return new AgentResponseTooLargeError(message);
      case AGENT_REQUEST_TIMEOUT_CODE:
        return new AgentRequestTimeoutError(message);
      case AGENT_REQUEST_CANCELLED_CODE:
        return new AgentRequestCancelledError(message);
      default:
        return new Error(message ?? 'agent error');
    }
  }

  private handleExecReady(data: Record<string, unknown>): void {
    const execId = typeof data.execId === 'string' ? data.execId : undefined;
    if (!execId) {
      return;
    }
    // startExec() pre-registers the session (with outputHandler) before sending
    // exec_start.  exec_ready is the agent's confirmation that the process
    // started; we only need to create a session here for the (unusual) case
    // where exec_ready arrives for an execId we did not initiate (e.g. server
    // restart mid-session).  Preserve any existing session to keep outputHandler.
    if (!this.execSessions.has(execId)) {
      const session: ExecSession = {
        execId,
        close: () => {
          this.execSessions.delete(execId);
        },
      };
      this.execSessions.set(execId, session);
    }
  }

  private handleExecOutput(data: Record<string, unknown>): void {
    const execId = typeof data.execId === 'string' ? data.execId : undefined;
    const rawData = typeof data.data === 'string' ? data.data : undefined;
    if (!execId || !rawData) {
      return;
    }
    const session = this.execSessions.get(execId);
    if (!session) {
      return;
    }
    const decoded = Buffer.from(rawData, 'base64');
    session.outputHandler?.(decoded);
  }

  private handleExecEnd(data: Record<string, unknown>): void {
    const execId = typeof data.execId === 'string' ? data.execId : undefined;
    if (!execId) {
      return;
    }
    const session = this.execSessions.get(execId);
    if (session) {
      session.close(typeof data.reason === 'string' ? data.reason : undefined);
    }
  }

  /**
   * Request container logs from the edge agent.
   * Returns a promise that resolves with the log text, or rejects after 30s.
   *
   * Bug 4: a unique per-call requestId is embedded in the pendingRequests key
   * (`log:${containerId}:${requestId}`) so a second concurrent request for the
   * same containerId gets its own entry instead of clobbering the first's. The
   * requestId is sent on the wire and a current portwing agent echoes it back on
   * dd:container_log_response, so takePendingContainerResponse() correlates the
   * exact originating request (see there). A legacy agent that omits the echo
   * falls back to oldest-outstanding-by-containerId (containerRequestQueues).
   *
   * Punch-list #5: `timestamps` is now honored end to end.
   * AgentClient.getContainerLogs() forwards `timestamps` from the caller's query,
   * portwing's protocol.DDContainerLogRequestMessage carries the field, and its
   * handler (handleContainerLogRequest in internal/adapter/drydock/adapter.go)
   * reads it — so the UI "show timestamps" toggle reaches the edge agent.
   * `until`/`follow` are wire-protocol-capable (the message carries them and
   * portwing's handler will honor `follow` as a bounded live window if sent) but
   * no current drydock caller populates them: the one-shot log download path
   * never sets them, and they remain here for a future streaming caller.
   */
  requestContainerLogs(
    containerId: string,
    options: {
      tail?: number;
      since?: string;
      until?: string;
      follow?: boolean;
      timestamps?: boolean;
      stdout?: boolean;
      stderr?: boolean;
    } = {},
  ): Promise<string> {
    if (this.disconnected) return Promise.reject(new Error('connection closed'));
    if (this.pendingRequests.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(new Error('concurrent request limit reached'));
    }

    const requestId = uuidv7();
    const queueKey = `log:${containerId}`;
    const pendingKey = `${queueKey}:${requestId}`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(pendingKey);
        this.removeContainerRequestFromQueue(queueKey, pendingKey);
        reject(
          new Error(
            `Container log request for ${containerId} timed out after ${REQUEST_TIMEOUT_MS}ms`,
          ),
        );
      }, REQUEST_TIMEOUT_MS);

      this.pendingRequests.set(pendingKey, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.enqueueContainerRequest(queueKey, pendingKey);

      try {
        this.ws.send(
          JSON.stringify({
            type: 'dd:container_log_request',
            data: { containerId, requestId, ...withOnlyExcludedStreams(options) },
          }),
        );
      } catch (err: unknown) {
        clearTimeout(timer);
        this.pendingRequests.delete(pendingKey);
        this.removeContainerRequestFromQueue(queueKey, pendingKey);
        reject(err);
      }
    });
  }

  /**
   * Open a continuous, cancellable container-log stream over the Drydock
   * namespace. An older Portwing agent may answer with the one-shot
   * dd:container_log_response; handleContainerLogResponse converts that into
   * one stdout chunk followed by a legacy-response completion.
   */
  streamContainerLogs(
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
  ): ContainerLogStreamHandle {
    if (this.disconnected) {
      handlers.onError(new Error('connection closed'));
      return { cancel: () => {} };
    }
    if (this.pendingRequests.size + this.liveContainerLogStreams.size >= MAX_PENDING_REQUESTS) {
      handlers.onError(new Error('concurrent request limit reached'));
      return { cancel: () => {} };
    }

    const requestId = uuidv7();
    this.liveContainerLogStreams.set(requestId, { containerId, handlers });
    try {
      this.ws.send(
        JSON.stringify({
          type: 'dd:container_log_request',
          data: {
            containerId,
            requestId,
            ...withOnlyExcludedStreams(options),
            follow: options.follow ?? true,
            stream: true,
          },
        }),
      );
    } catch (error: unknown) {
      this.liveContainerLogStreams.delete(requestId);
      handlers.onError(error instanceof Error ? error : new Error(getErrorMessage(error)));
    }

    return {
      cancel: () => {
        this.cancelContainerLogStream(requestId, containerId);
      },
    };
  }

  private cancelContainerLogStream(requestId: string, containerId: string): void {
    const liveStream = this.liveContainerLogStreams.get(requestId);
    if (!liveStream || liveStream.containerId !== containerId) {
      return;
    }
    this.liveContainerLogStreams.delete(requestId);
    try {
      this.ws.send(
        JSON.stringify({
          type: 'dd:container_log_cancel',
          data: { requestId, containerId },
        }),
      );
    } catch {
      // connection may be closing
    }
  }

  /**
   * Delete a container on the edge agent.
   * Returns a promise that resolves once the agent confirms deletion, or
   * rejects after 30s / on an error response.
   *
   * Bug 4: same unique-requestId-per-call correlation as requestContainerLogs()
   * above — a current portwing agent echoes the requestId on
   * dd:container_delete_response for exact matching, with FIFO-by-containerId as
   * the legacy fallback. See that doc comment for the full explanation.
   */
  deleteContainer(containerId: string): Promise<void> {
    if (this.disconnected) return Promise.reject(new Error('connection closed'));
    if (this.pendingRequests.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(new Error('concurrent request limit reached'));
    }

    const requestId = uuidv7();
    const queueKey = `delete:${containerId}`;
    const pendingKey = `${queueKey}:${requestId}`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(pendingKey);
        this.removeContainerRequestFromQueue(queueKey, pendingKey);
        reject(
          new Error(
            `Container delete request for ${containerId} timed out after ${REQUEST_TIMEOUT_MS}ms`,
          ),
        );
      }, REQUEST_TIMEOUT_MS);

      this.pendingRequests.set(pendingKey, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.enqueueContainerRequest(queueKey, pendingKey);

      try {
        this.ws.send(
          JSON.stringify({
            type: 'dd:container_delete_request',
            data: { containerId, requestId },
          }),
        );
      } catch (err: unknown) {
        clearTimeout(timer);
        this.pendingRequests.delete(pendingKey);
        this.removeContainerRequestFromQueue(queueKey, pendingKey);
        reject(err);
      }
    });
  }

  /** The clamped hint to put on the wire, or undefined without the capability. */
  private timeoutHint(options?: EdgeRequestOptions): number | undefined {
    if (!this.supportsRequestTimeout || options?.timeoutMs === undefined) {
      return undefined;
    }
    return clampTimeoutHintMs(options.timeoutMs);
  }

  private timerMs(hintMs: number | undefined): number {
    return controllerTimeoutForHint(hintMs);
  }

  private static abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error('Request aborted'), { name: 'AbortError' });
  }

  /**
   * Wire a caller's abort signal to one pending request. The returned
   * resolve/reject detach the listener, so every path that settles the request
   * (response, error frame, timeout, disconnect) also drops it. The abort handler
   * itself drops the pending entry, tells the agent, and rejects with the reason.
   */
  private watchAbort(
    requestId: string,
    pendingKey: string,
    signal: AbortSignal | undefined,
    resolve: (value: unknown) => void,
    reject: (reason: unknown) => void,
  ): { resolve: (value: unknown) => void; reject: (reason: unknown) => void } {
    if (!signal) {
      return { resolve, reject };
    }
    const onAbort = () => {
      const entry = this.pendingRequests.get(pendingKey);
      if (!entry) {
        return;
      }
      clearTimeout(entry.timer);
      this.pendingRequests.delete(pendingKey);
      this.sendCancel(requestId, 'client-abort');
      entry.reject(EdgeAgentAdapter.abortError(signal));
    };
    const detach = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    return {
      resolve: (value) => {
        detach();
        resolve(value);
      },
      reject: (reason) => {
        detach();
        reject(reason);
      },
    };
  }

  /**
   * Tell the agent the controller gave up on a request so it frees the slot.
   * Never sent without the `dd:cancel` capability; a late frame for the dropped
   * id is ignored by the handlers because the pending entry is gone.
   */
  private sendCancel(requestId: string, reason: 'timeout' | 'client-abort' = 'timeout'): boolean {
    if (!this.supportsCancel || this.disconnected) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify({ type: 'dd:cancel', data: { requestId, reason } }));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Send a streaming tunnel request frame to the edge agent.
   * The pending entry is registered under `stream:${requestId}` so that
   * handleStream() and handleStreamEnd() can find it — those handlers look up
   * the `stream:` prefix, not the bare requestId.
   * Resolves with { complete: true, reason } on stream_end.
   */
  sendStreamRequest(
    method: string,
    path: string,
    headers?: Record<string, string>,
    body?: unknown,
    options?: EdgeRequestOptions,
  ): Promise<unknown> {
    if (this.disconnected) return Promise.reject(new Error('connection closed'));
    if (Buffer.isBuffer(body)) {
      return this.sendBodyRequest(method, path, headers, body, true, options);
    }
    if (this.pendingRequests.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(new Error('concurrent request limit reached'));
    }
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(EdgeAgentAdapter.abortError(signal));
    }

    const requestId = uuidv7();
    const pendingKey = `stream:${requestId}`;
    return new Promise((resolve, reject) => {
      const settle = this.watchAbort(requestId, pendingKey, signal, resolve, reject);
      // The inactivity timer below fills in `timer` before anything can read it.
      const entry = { ...settle } as PendingRequest;
      this.pendingRequests.set(pendingKey, entry);
      this.armStreamInactivityTimer(requestId, entry);

      try {
        this.ws.send(
          JSON.stringify({
            type: 'request',
            data: { requestId, method, path, headers, body },
          }),
        );
      } catch (err: unknown) {
        clearTimeout(entry.timer);
        this.pendingRequests.delete(pendingKey);
        settle.reject(err);
      }
    });
  }

  /**
   * Send a tunnel request frame to the edge agent.
   * Returns a promise that resolves with the response or rejects after 30s.
   */
  sendRequest(
    method: string,
    path: string,
    headers?: Record<string, string>,
    body?: unknown,
    options?: EdgeRequestOptions,
  ): Promise<unknown> {
    if (this.disconnected) return Promise.reject(new Error('connection closed'));
    if (Buffer.isBuffer(body)) {
      return this.sendBodyRequest(method, path, headers, body, false, options);
    }
    if (this.pendingRequests.size >= MAX_PENDING_REQUESTS) {
      const requestId = uuidv7();
      try {
        this.ws.send(
          JSON.stringify({
            type: 'error',
            data: {
              message: 'concurrent request limit reached',
              code: 'stream-limit',
              requestId,
            },
          }),
        );
      } catch {
        // connection may be closing
      }
      return Promise.reject(new Error('concurrent request limit reached'));
    }

    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(EdgeAgentAdapter.abortError(signal));
    }

    const requestId = uuidv7();
    const hintMs = this.timeoutHint(options);
    const timeoutMs = this.timerMs(hintMs);
    return new Promise((resolve, reject) => {
      const settle = this.watchAbort(requestId, requestId, signal, resolve, reject);
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        this.sendCancel(requestId, 'timeout');
        settle.reject(
          new AgentResponseTimeoutError(`Request ${requestId} timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);

      this.pendingRequests.set(requestId, { ...settle, timer });

      try {
        this.ws.send(
          JSON.stringify({
            type: 'request',
            data: {
              requestId,
              method,
              path,
              headers,
              body,
              timeoutMs: hintMs,
            },
          }),
        );
      } catch (err: unknown) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        settle.reject(err);
      }
    });
  }

  private sendBodyRequest(
    method: string,
    path: string,
    headers: Record<string, string> | undefined,
    body: Buffer,
    streaming: boolean,
    options?: EdgeRequestOptions,
  ): Promise<unknown> {
    if (!this.supportsRequestBodyStream) {
      return Promise.reject(new Error('Edge agent does not support streamed request bodies'));
    }
    if (body.length > MAX_REQUEST_BODY_BYTES) {
      return Promise.reject(new Error('request body exceeds 512 MiB limit'));
    }
    if (
      this.pendingRequests.size >= MAX_PENDING_REQUESTS ||
      this.uploadingBytes + body.length > MAX_UPLOADING_BYTES
    ) {
      return Promise.reject(new Error('concurrent upload limit reached'));
    }
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(EdgeAgentAdapter.abortError(signal));
    }
    const requestId = uuidv7();
    const pendingKey = streaming ? `stream:${requestId}` : requestId;
    // Stream-classified routes are already unbounded on the agent; no hint.
    const hintMs = streaming ? undefined : this.timeoutHint(options);
    const timeoutMs = this.timerMs(hintMs);
    const upload: { body?: Buffer; offset: number } = { body, offset: 0 };
    this.uploadingBytes += body.length;
    // The callbacks retain this small state object, never the body after cleanup.
    const release = () => {
      if (upload.body) {
        this.uploadingBytes -= upload.body.length;
        upload.body = undefined;
      }
    };
    return new Promise((resolve, reject) => {
      const fail = (error: unknown, cancelSent = false) => {
        signal?.removeEventListener('abort', onAbort);
        if (upload.body && !this.disconnected && !cancelSent) {
          try {
            this.ws.send(
              JSON.stringify({
                type: 'error',
                data: { requestId, code: 'request-cancelled', message: 'request upload cancelled' },
              }),
            );
          } catch {
            /* The agent discards incomplete uploads on disconnect or idle timeout. */
          }
        }
        release();
        reject(error);
      };
      const timer = setTimeout(() => {
        this.pendingRequests.delete(pendingKey);
        // dd:cancel is a strict superset of the upload-only request-cancelled.
        const cancelSent = this.sendCancel(requestId, 'timeout');
        fail(
          new AgentResponseTimeoutError(`Request ${requestId} timed out after ${timeoutMs}ms`),
          cancelSent,
        );
      }, timeoutMs);
      const onAbort = () => {
        const entry = this.pendingRequests.get(pendingKey);
        if (!entry) {
          return;
        }
        // A stream response header swaps the entry's timer for its inactivity
        // timer, so clear whichever one is current.
        clearTimeout(entry.timer);
        this.pendingRequests.delete(pendingKey);
        const cancelSent = this.sendCancel(requestId, 'client-abort');
        fail(EdgeAgentAdapter.abortError(signal as AbortSignal), cancelSent);
      };
      this.pendingRequests.set(pendingKey, {
        timer,
        uploading: true,
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort);
          release();
          resolve(value);
        },
        reject: fail,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      const sent = (error?: Error) => {
        if (!this.pendingRequests.has(pendingKey) || !upload.body) return;
        if (error) {
          clearTimeout(timer);
          this.pendingRequests.delete(pendingKey);
          fail(error);
          return;
        }
        timer.refresh();
        if (upload.offset < upload.body.length) {
          const chunk = upload.body.subarray(
            upload.offset,
            upload.offset + REQUEST_BODY_CHUNK_BYTES,
          );
          upload.offset += chunk.length;
          write({ type: 'stream', data: { requestId, data: chunk.toString('base64') } });
        } else {
          write({ type: 'stream_end', data: { requestId } }, true);
        }
      };
      const write = (frame: PortwingFrame, terminal = false) => {
        try {
          this.ws.send(JSON.stringify(frame), (error) => {
            if (terminal && !error) {
              const entry = this.pendingRequests.get(pendingKey);
              if (entry) {
                entry.timer.refresh();
                entry.uploading = false;
              }
              release();
              return;
            }
            // Even a synchronous transport callback must not recurse per chunk.
            queueMicrotask(() => sent(error));
          });
        } catch (error) {
          clearTimeout(timer);
          this.pendingRequests.delete(pendingKey);
          fail(error);
        }
      };
      write({
        type: 'request',
        data: {
          requestId,
          method,
          path,
          headers,
          bodyStream: true,
          timeoutMs: hintMs,
        },
      });
    });
  }

  /**
   * Start an exec session on the edge agent.
   * Returns the execId once the exec_start frame is sent.
   * outputCallback receives decoded bytes for each exec_output frame.
   * endCallback receives the optional reason from the terminal exec_end frame.
   */
  startExec(
    containerId: string,
    cmd: string[],
    options?: {
      user?: string;
      cols?: number;
      rows?: number;
      tty?: boolean;
      outputCallback?: (data: Buffer) => void;
      endCallback?: (reason?: string) => void;
    },
  ): Promise<string> {
    if (this.disconnected) return Promise.reject(new Error('connection closed'));
    if (this.execSessions.size >= MAX_EXEC_SESSIONS) {
      return Promise.reject(new Error('session limit reached'));
    }

    const execId = uuidv7();
    const outputCallback = options?.outputCallback;
    const endCallback = options?.endCallback;

    // Pre-register the session with the callback so exec_output frames arriving
    // before the caller has a chance to wire up the handler are not lost.
    const session: ExecSession = {
      execId,
      outputHandler: outputCallback,
      close: (reason?: string) => {
        // O5: notify the edge so it can tear down the Docker exec process/goroutine.
        this.sendExecEnd(execId);
        this.execSessions.delete(execId);
        endCallback?.(reason);
      },
    };
    this.execSessions.set(execId, session);

    try {
      this.ws.send(
        JSON.stringify({
          type: 'exec_start',
          data: {
            execId,
            containerId,
            cmd,
            user: options?.user,
            cols: options?.cols ?? 80,
            rows: options?.rows ?? 24,
            tty: options?.tty ?? true,
          },
        }),
      );
    } catch (err: unknown) {
      this.execSessions.delete(execId);
      return Promise.reject(err);
    }

    return Promise.resolve(execId);
  }

  /**
   * Notify the edge agent that an exec session has ended.
   * Portwing handles inbound exec_end by tearing down the Docker exec process;
   * without this the edge leaks goroutines and Docker exec processes (O5).
   */
  private sendExecEnd(execId: string): void {
    try {
      this.ws.send(JSON.stringify({ type: 'exec_end', data: { execId } }));
    } catch {
      // connection may be closing
    }
  }

  /**
   * Send stdin bytes to an active exec session.
   * data is encoded as base64 (standard) before transmission, matching
   * the base64 decoding in handleExecOutput.
   */
  sendInput(execId: string, stdinBytes: Buffer): void {
    try {
      this.ws.send(
        JSON.stringify({
          type: 'exec_input',
          data: { execId, data: stdinBytes.toString('base64') },
        }),
      );
    } catch {
      // connection may be closing
    }
  }

  /**
   * Send a terminal resize event to an active exec session.
   */
  sendResize(execId: string, cols: number, rows: number): void {
    try {
      this.ws.send(
        JSON.stringify({
          type: 'exec_resize',
          data: { execId, cols, rows },
        }),
      );
    } catch {
      // connection may be closing
    }
  }

  async onDisconnect(): Promise<void> {
    // Bug 3, leg 1: idempotency guard — see the `disconnected` field comment.
    if (this.disconnected) {
      return;
    }
    this.disconnected = true;

    // Queued ordered frames are dead work now: drop their payloads and budget
    // immediately instead of when the FIFO eventually drains.
    for (const pending of this.pendingStateFrames) {
      pending.raw = undefined;
      this.releaseStateFrame(pending);
    }

    clearInterval(this.pingInterval);
    this.pingInterval = undefined;
    clearTimeout(this.containerSyncWarnTimer);
    this.containerSyncWarnTimer = undefined;

    // Reject all pending requests. Every entry is registered immediately before
    // its request frame is written (a failed write removes it again), so the
    // agent has been sent the request and may have acted on it. Say that with
    // the typed error so a stop/restart that finished isn't reported as an
    // unreachable agent. Only an upload still sending its body never got the
    // agent the whole request, and stays a plain error. Requests refused before
    // sending (`disconnected` guards) never get an entry at all.
    for (const [requestId, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(
        pending.uploading ? new Error('connection closed') : new AgentConnectionLostError(),
      );
      this.pendingRequests.delete(requestId);
    }
    this.containerRequestQueues.clear();
    for (const [requestId, stream] of this.liveContainerLogStreams.entries()) {
      stream.handlers.onError(new Error('connection closed'));
      this.liveContainerLogStreams.delete(requestId);
    }

    // Close all exec sessions — session.close() sends exec_end before deleting (O5)
    for (const session of this.execSessions.values()) {
      try {
        session.close();
      } catch (error: unknown) {
        log.warn(
          `Failed to notify exec consumer during disconnect for ${session.execId}: ${getErrorMessage(error)}`,
        );
      }
    }
    this.execSessions.clear();

    const wasConnected = this.connected;
    this.connected = false;
    this.client.isConnected = false;

    if (this.shuttingDown) {
      return;
    }

    // A cross-host wave may be waiting on an update this agent was running. The
    // connection is gone, so no terminal event can arrive: fail it now. A late
    // disconnect from an old adapter must not fail operations running over a
    // newer session registered under the same name.
    const current = getAgent(this.agentName);
    if (!current || current === this.client) {
      failInFlightRemoteOperations(this.agentName);
    }

    // Bug 3, leg 3: instance-checked removal. manager.removeAgent() matches
    // purely by name string and removes every registry entry with that name —
    // if a newly-reconnected agent has already re-registered under this same
    // (stable, identity-derived) name, a blind removeAgent(name) here would
    // evict it too. Only remove when the registry's current entry for this
    // name is still THIS adapter's own client instance.
    if (getAgent(this.agentName) === this.client) {
      const componentCleanup = registry
        .deregisterAgentComponents(this.agentName)
        .catch((error: unknown) => {
          log.warn(
            `Failed to clean up components for disconnected edge agent ${this.agentName}: ${getErrorMessage(error)}`,
          );
        });
      removeAgent(this.agentName);
      await componentCleanup;
    }

    if (wasConnected) {
      void emitAgentDisconnected({
        agentName: this.agentName,
        reason: 'WebSocket closed',
      }).catch((err: unknown) => {
        log.debug(`Failed to emit agentDisconnected: ${getErrorMessage(err)}`);
      });
    }
  }
}
