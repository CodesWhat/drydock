import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import express from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import type {
  ApprovalEventKind,
  ApprovalEventPayload,
  BatchUpdateCompletedEventPayload,
  ContainerHealthTransitionEventPayload,
  ContainerLifecycleEventPayload,
  ContainerStateAlertEventPayload,
  ContainerUpdateAppliedEvent,
  ContainerUpdateAppliedEventPayload,
  ContainerUpdateFailedEventPayload,
  SelfUpdateStartingEventPayload,
} from '../event/index.js';
import {
  getContainerUpdateAppliedEventContainerName,
  registerAgentConnected,
  registerAgentDisconnected,
  registerAgentStatsChanged,
  registerApprovalEvent,
  registerBatchUpdateCompleted,
  registerContainerAdded,
  registerContainerHealthTransition,
  registerContainerRemoved,
  registerContainerResourceThreshold,
  registerContainerStateAlert,
  registerContainerUpdateApplied,
  registerContainerUpdated,
  registerContainerUpdateFailed,
  registerGpuThreshold,
  registerSelfUpdateStarting,
  registerUpdateOperationChanged,
} from '../event/index.js';
import log from '../log/index.js';
import { onContainerScanStateChange, withTransientScanState } from '../security/scan-state.js';
import { findApiKeyById, isApiKeyExpired } from '../store/api-key.js';
import { getContainerRaw } from '../store/container.js';
import { scrubAuthorizationHeaderValues } from '../util/auth-redaction.js';
import { hashToken } from '../util/crypto.js';
import { stripContainerDetailOnlySecurityFields } from './container/container-projection.js';
import { projectLabelOwnedForApi, redactContainerRuntimeEnv } from './container/shared.js';
import { sendErrorResponse } from './error-response.js';
import { scoped } from './route-scopes.js';
import {
  createSessionStreamRecheck,
  registerSessionStreamCloser,
  trackBasicHeaderStream,
} from './session-streams.js';
import {
  type ActiveSseClient,
  ActiveSseClientRegistry,
  createActiveSseClientRegistryTestAdapter,
  type FlushableResponse,
} from './sse-active-client-registry.js';
import { SSE_STALE_SWEEP_INTERVAL_MS } from './sse-constants.js';
import { enrichContainerLifecyclePayloadWithEligibility } from './sse-container-enrichment.js';
import { bootId, SseEventBuffer } from './sse-event-buffer.js';
import { createSelfUpdateAckProtocol } from './sse-self-update-ack-protocol.js';

const router = express.Router();
let initialized = false;

// Per-IP, per-session, and global connection tracking to prevent connection exhaustion.
const MAX_CONNECTIONS_PER_IP = 10;
const MAX_CONNECTIONS_PER_SESSION = 10;
function getMaxClientsGlobal(): number {
  const raw = process.env.DD_SSE_MAX_CLIENTS;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 500;
}
const connectionsPerIp = new Map<string, number>();
const connectionsPerSession = new Map<string, number>();
const DEFAULT_SELF_UPDATE_ACK_TIMEOUT_MS = 3000;
const SSE_HEARTBEAT_INTERVAL_MS = 15000;
const SSE_MAX_PENDING_BYTES_PER_CLIENT = 256 * 1024;
const SSE_STALE_ENTRY_TTL_MS = 30 * 60 * 1000;
const ALLOWED_CONTAINER_EVENT_NAMES = new Set<string>([
  'dd:agent-connected',
  'dd:agent-disconnected',
  'dd:agent-stats-changed',
  'dd:resource-alert',
  'dd:gpu-alert',
  'dd:container-added',
  'dd:container-unhealthy',
  'dd:container-state-alert',
  'dd:container-removed',
  'dd:container-updated',
  'dd:resync-required',
  'dd:update-operation-changed',
  'dd:update-applied',
  'dd:update-failed',
  'dd:batch-update-completed',
  'dd:approval-created',
  'dd:approval-decided',
  'dd:approval-resolved',
]);

/**
 * Wire names for the approval queue's three lifecycle transitions. The bus carries one
 * event with a `kind`; the browser gets three distinct event names, so a client can listen
 * for the one it cares about without parsing a payload. A decision and a resolution are
 * separate names because they mean different things to a queue view: `decided` is an
 * operator answering, `resolved` is a row leaving without one.
 */
const APPROVAL_SSE_EVENT_NAMES: Record<ApprovalEventKind, string> = {
  created: 'dd:approval-created',
  decided: 'dd:approval-decided',
  resolved: 'dd:approval-resolved',
};

// Events that carry no id: line because they are ephemeral (not cross-client
// durable state). Heartbeats and per-client handshakes must not be buffered.
const EPHEMERAL_EVENT_NAMES = new Set<string>(['dd:connected', 'dd:heartbeat']);

// Per-process monotonic counter. Incremented for every buffered broadcast.
let eventCounter = 0;

// 5-minute ring buffer shared across all SSE connections.
const sseEventBuffer = new SseEventBuffer();
const clients = new Set<FlushableResponse>();
interface SseResponsePressureState {
  blocked: boolean;
  pendingRetainedChunks: Array<{ chunk: string; flush: boolean }>;
  pendingBytes: number;
  drainHandler?: () => void;
  cleanup?: () => void;
}
const responsePressureStates = new Map<FlushableResponse, SseResponsePressureState>();
const sseClientRegistry = new ActiveSseClientRegistry();
const activeSseClientRegistryTestAdapter =
  createActiveSseClientRegistryTestAdapter(sseClientRegistry);
const selfUpdateAckProtocol = createSelfUpdateAckProtocol({
  clients,
  activeClientRegistry: sseClientRegistry,
  defaultAckTimeoutMs: DEFAULT_SELF_UPDATE_ACK_TIMEOUT_MS,
  broadcastFn: (eventName, payload) => broadcastWithId(eventName, payload),
});
const pendingSelfUpdateAcks = selfUpdateAckProtocol.pendingSelfUpdateAcks;
let staleSweepIntervalHandle: ReturnType<typeof globalThis.setInterval> | undefined;
let sharedHeartbeatIntervalHandle: ReturnType<typeof globalThis.setInterval> | undefined;
const eventListenerDeregistrations: Array<() => void> = [];
const PROCESS_SHUTDOWN_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
let processShutdownHandlersRegistered = false;

// Per-process salt for SSE log IP hashing. Regenerated on each start so hashed
// identifiers cannot be correlated across process restarts.
const SSE_LOG_IP_SALT = randomBytes(16);

// Last-Event-ID values are minted server-side as `<bootId>:<counter>` where
// bootId is a UUID (hex + hyphens) and counter is a non-negative integer.
// Anything that does not match this shape is rejected at the request boundary
// before reaching the buffer code path. Defense in depth: the buffer's own
// parser also rejects malformed input, but we should not let arbitrary
// client strings flow into that code at all.
const LAST_EVENT_ID_PATTERN = /^[A-Za-z0-9_-]+:\d+$/;
function sanitizeLastEventId(value: unknown): string | undefined {
  return typeof value === 'string' && LAST_EVENT_ID_PATTERN.test(value) ? value : undefined;
}

function getClientIp(req: Request): string {
  // Collapse IPv6 to its allocation prefix so one /56 shares one connection budget.
  return req.ip ? ipKeyGenerator(req.ip) : 'unknown';
}

function formatIpForLog(ip: string): string {
  if (process.env.DD_SSE_DEBUG_LOG_IP === 'true') {
    return `source IP ${ip}`;
  }
  const hashHex = createHash('sha256').update(SSE_LOG_IP_SALT).update(ip).digest('hex').slice(0, 8);
  return `source IP hash h:${hashHex}`;
}

function getClientSessionKey(req: Request): string {
  const sessionId = (req as Request & { sessionID?: unknown }).sessionID;
  if (typeof sessionId === 'string' && sessionId.trim() !== '') {
    return sessionId;
  }
  return `ip:${getClientIp(req)}`;
}

function issueServerClientId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

function isResponseClosed(response: FlushableResponse): boolean {
  const writableEnded = (response as Response & { writableEnded?: boolean }).writableEnded;
  const writableFinished = (response as Response & { writableFinished?: boolean }).writableFinished;
  const destroyed = (response as Response & { destroyed?: boolean }).destroyed;
  return writableEnded === true || writableFinished === true || destroyed === true;
}

function getResponsePressureState(response: FlushableResponse): SseResponsePressureState {
  const existing = responsePressureStates.get(response);
  if (existing) {
    return existing;
  }
  const state: SseResponsePressureState = {
    blocked: false,
    pendingRetainedChunks: [],
    pendingBytes: 0,
  };
  responsePressureStates.set(response, state);
  return state;
}

function clearResponsePressureState(response: FlushableResponse): void {
  const state = responsePressureStates.get(response);
  if (!state) {
    return;
  }
  if (state.drainHandler) {
    response.off?.('drain', state.drainHandler);
  }
  responsePressureStates.delete(response);
}

function forceDisconnectResponse(response: FlushableResponse): void {
  const cleanup = responsePressureStates.get(response)?.cleanup;
  if (cleanup) {
    cleanup();
  } else {
    clients.delete(response);
    const activeClient = sseClientRegistry.getByResponse(response);
    if (activeClient) {
      sseClientRegistry.remove(activeClient);
    }
    clearResponsePressureState(response);
    stopSharedHeartbeatIntervalIfIdle();
  }
  const closable = response as FlushableResponse & {
    destroy?: () => void;
    end?: () => void;
  };
  if (typeof closable.destroy === 'function') {
    closable.destroy();
  } else {
    closable.end?.();
  }
}

function installDrainHandler(response: FlushableResponse, state: SseResponsePressureState): void {
  if (state.drainHandler) {
    return;
  }
  const drainHandler = () => {
    if (responsePressureStates.get(response) !== state) {
      return;
    }
    if (isSseClientApiKeyDead(response, new Date())) {
      // Drop the queue rather than deliver it. These frames were authorised by
      // a credential that has since died, and the writes below go straight to
      // the socket without passing through `writeSseChunk`.
      state.pendingRetainedChunks.length = 0;
      state.pendingBytes = 0;
      forceDisconnectResponse(response);
      return;
    }
    state.drainHandler = undefined;
    state.blocked = false;
    while (state.pendingRetainedChunks.length > 0) {
      const { chunk, flush } = state.pendingRetainedChunks.shift()!;
      state.pendingBytes -= Buffer.byteLength(chunk);
      const writeAccepted = response.write(chunk);
      if (flush) {
        response.flush?.();
      }
      if (writeAccepted === false) {
        state.blocked = true;
        installDrainHandler(response, state);
        return;
      }
    }
  };
  state.drainHandler = drainHandler;
  response.once?.('drain', drainHandler);
}

/**
 * Read a stream's key expiry off the store once, at connect.
 *
 * Nothing edits an existing key — the API mints and revokes, it never extends —
 * so the expiry a stream is born with is the expiry it dies on, and re-reading
 * the store on every broadcast would buy nothing for a lookup per event.
 * Revocation and a record that disappears later are still caught by the
 * heartbeat sweep, which does re-read.
 * @param principal
 */
function apiKeyClientFields(
  principal: Request['principal'],
): Pick<ActiveSseClient, 'apiKeyId' | 'apiKeyExpiresAtMs'> {
  if (principal?.kind !== 'api-key') {
    return {};
  }
  const record = findApiKeyById(principal.keyId);
  if (record === null) {
    return { apiKeyId: principal.keyId, apiKeyExpiresAtMs: 0 };
  }
  if (record.expiresAt === null) {
    return { apiKeyId: principal.keyId };
  }
  const expiresAtMs = Date.parse(record.expiresAt);
  return {
    apiKeyId: principal.keyId,
    apiKeyExpiresAtMs: Number.isNaN(expiresAtMs) ? 0 : expiresAtMs,
  };
}

/**
 * The session a stream authenticated with, so revoking the session can close
 * it and the heartbeat can ask again whether that session is still good.
 */
function sessionClientFields(req: Request): Pick<ActiveSseClient, 'sessionId'> {
  const sessionId = (req as Request & { sessionID?: unknown }).sessionID;
  if (req.principal?.kind !== 'session' || typeof sessionId !== 'string' || sessionId === '') {
    return {};
  }
  return { sessionId };
}

function isClientApiKeyExpired(response: FlushableResponse, nowMs: number): boolean {
  const expiresAtMs = sseClientRegistry.getByResponse(response)?.apiKeyExpiresAtMs;
  return expiresAtMs !== undefined && nowMs >= expiresAtMs;
}

/**
 * Is the key that opened this stream dead right now?
 *
 * The per-frame check in `writeSseChunk` reads the expiry captured at connect
 * and touches no store, because it runs once per client per broadcast. This one
 * runs once per backpressure episode, so it can afford the store read that also
 * catches revocation and a record that disappeared: a stream stays blocked for
 * as long as its client is slow, which is long enough for the key to die while
 * frames sit in the queue.
 * @param response
 * @param now
 */
function isSseClientApiKeyDead(response: FlushableResponse, now: Date): boolean {
  const activeClient = sseClientRegistry.getByResponse(response);
  if (activeClient === undefined || activeClient.apiKeyId === undefined) {
    return false;
  }
  if (
    activeClient.apiKeyExpiresAtMs !== undefined &&
    now.getTime() >= activeClient.apiKeyExpiresAtMs
  ) {
    return true;
  }
  const record = findApiKeyById(activeClient.apiKeyId);
  return record === null || record.revokedAt !== null || isApiKeyExpired(record, now);
}

function writeSseChunk(
  response: FlushableResponse,
  chunk: string,
  retainWhileBlocked: boolean,
  flush = true,
): void {
  // Every byte this router sends goes through here, so checking expiry at the
  // write is what stops a broadcast, a replayed event or the handshake itself
  // from reaching a key that died since the last heartbeat. The sweep on the
  // 15-second heartbeat is a floor, not the guarantee.
  if (isClientApiKeyExpired(response, Date.now())) {
    forceDisconnectResponse(response);
    return;
  }
  const state = getResponsePressureState(response);
  if (state.blocked) {
    if (!retainWhileBlocked) {
      return;
    }
    const chunkBytes = Buffer.byteLength(chunk);
    if (state.pendingBytes + chunkBytes > SSE_MAX_PENDING_BYTES_PER_CLIENT) {
      forceDisconnectResponse(response);
      return;
    }
    state.pendingRetainedChunks.push({ chunk, flush });
    state.pendingBytes += chunkBytes;
    return;
  }

  const writeAccepted = response.write(chunk);
  if (flush) {
    response.flush?.();
  }
  if (writeAccepted === false) {
    state.blocked = true;
    installDrainHandler(response, state);
  }
}

function dropActiveClient(client: ActiveSseClient): void {
  clients.delete(client.response);
  clearResponsePressureState(client.response);
  sseClientRegistry.remove(client);
}

function writeHeartbeat(response: FlushableResponse): void {
  writeSseChunk(response, 'event: dd:heartbeat\ndata: {}\n\n', false, false);
}

/**
 * Close every open stream that authenticated with one of these keys.
 *
 * Called with the full cascade a revocation produced, so revoking a parent
 * takes down the streams its children opened as well. A stream authenticates
 * once at connect and then stays open indefinitely, so without this a revoked
 * key kept receiving container, agent and update events for as long as the
 * client held the socket — the one credential state change that a long-lived
 * connection cannot notice on its own.
 * @param revokedKeyIds
 * @returns how many streams were closed
 */
export function closeSseClientsForRevokedApiKeys(revokedKeyIds: readonly string[]): number {
  if (revokedKeyIds.length === 0) {
    return 0;
  }
  const revoked = new Set(revokedKeyIds);
  let closed = 0;
  // Snapshotted because the teardown removes entries from the map being walked.
  for (const activeClient of [...sseClientRegistry.listClients()]) {
    if (activeClient.apiKeyId !== undefined && revoked.has(activeClient.apiKeyId)) {
      forceDisconnectResponse(activeClient.response);
      closed += 1;
    }
  }
  return closed;
}

/**
 * Close every open stream that authenticated with one of these sessions. A
 * session revoked after the stream connected (a recovery login, an eviction)
 * would otherwise keep receiving events for as long as the client held the
 * socket.
 * @param revokedSessionIds
 * @returns how many streams were closed
 */
export function closeSseClientsForRevokedSessions(revokedSessionIds: ReadonlySet<string>): number {
  let closed = 0;
  for (const activeClient of [...sseClientRegistry.listClients()]) {
    if (activeClient.sessionId !== undefined && revokedSessionIds.has(activeClient.sessionId)) {
      forceDisconnectResponse(activeClient.response);
      closed += 1;
    }
  }
  return closed;
}

registerSessionStreamCloser(closeSseClientsForRevokedSessions);

/**
 * Drop any stream whose key stopped being valid since it connected.
 *
 * Expiry has no event to hook — a key simply stops authenticating at a
 * timestamp — so it has to be swept for, and the heartbeat is already the
 * clock that visits every client. Revocation is closed synchronously by
 * `closeSseClientsForRevokedApiKeys`; re-checking `revokedAt` here means the
 * store stays the single source of truth even if a future revocation path
 * forgets to call it. A key missing from the store fails closed for the same
 * reason the authenticator does: no record is not permission to keep reading.
 * @param now
 */
function disconnectClientsWithInvalidApiKeys(now: Date): void {
  for (const activeClient of [...sseClientRegistry.listClients()]) {
    const apiKeyId = activeClient.apiKeyId;
    if (apiKeyId === undefined) {
      continue;
    }
    const record = findApiKeyById(apiKeyId);
    if (record === null || record.revokedAt !== null || isApiKeyExpired(record, now)) {
      forceDisconnectResponse(activeClient.response);
    }
  }
}

/**
 * Close the streams of any session that has ended since it opened one here.
 *
 * Destroying a session closes its streams at once, through the session store.
 * This is the floor under that, the same one keys get: a session can stop
 * being valid with its row still there (a factor change whose cleanup failed
 * part-way, a revocation the delete never followed), or lose its row with
 * nothing saying so, and a stream never makes the next read that would notice.
 * The question is the shared one every session-backed stream is asked, and the
 * verdict goes through the shared hook, so the session's log sockets and stats
 * streams close with its event streams. A store that cannot answer is waited
 * out for a few heartbeats there before the stream is closed anyway.
 */
function closeStreamsOfInvalidSessions(
  recheckSessions: ReturnType<typeof createSessionStreamRecheck>,
): void {
  const sessionIds: string[] = [];
  for (const { sessionId } of sseClientRegistry.listClients()) {
    if (sessionId !== undefined) {
      sessionIds.push(sessionId);
    }
  }
  recheckSessions(sessionIds);
}

function startSharedHeartbeatIntervalIfNeeded(): void {
  if (sharedHeartbeatIntervalHandle || clients.size === 0) {
    return;
  }
  // Made with the interval: nothing was asked while it was stopped, so no
  // count of unanswered re-checks is carried into its next run.
  const recheckSessions = createSessionStreamRecheck();
  sharedHeartbeatIntervalHandle = globalThis.setInterval(() => {
    // Before the writes, so a stream whose key or session just died gets
    // closed rather than sent one more heartbeat.
    disconnectClientsWithInvalidApiKeys(new Date());
    closeStreamsOfInvalidSessions(recheckSessions);
    for (const client of clients) {
      writeHeartbeat(client);
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
}

function stopSharedHeartbeatIntervalIfIdle(): void {
  if (!sharedHeartbeatIntervalHandle || clients.size > 0) {
    return;
  }
  globalThis.clearInterval(sharedHeartbeatIntervalHandle);
  sharedHeartbeatIntervalHandle = undefined;
}

/**
 * Broadcast an event to all connected SSE clients. If the event is not in the
 * ephemeral list it is assigned a monotonic id, pushed to the ring buffer, and
 * written to the wire with an `id:` line so clients can use Last-Event-ID on
 * reconnect. Ephemeral events (heartbeat, per-client handshake) are NOT
 * buffered or given ids.
 */
function broadcastWithId(eventName: string, payload: unknown): void {
  if (EPHEMERAL_EVENT_NAMES.has(eventName)) {
    // Ephemeral: write directly, no id, no buffer.
    const data = JSON.stringify(payload ?? {});
    for (const client of clients) {
      writeSseChunk(client, `event: ${eventName}\ndata: ${data}\n\n`, false);
    }
    return;
  }

  eventCounter += 1;
  const id = `${bootId}:${eventCounter}`;
  sseEventBuffer.push(id, eventName, payload, Date.now());

  const data = JSON.stringify(payload ?? {});
  const chunk = `id: ${id}\nevent: ${eventName}\ndata: ${data}\n\n`;
  for (const client of clients) {
    writeSseChunk(client, chunk, true);
  }
}

function sweepStaleSseState(nowMs = Date.now()): void {
  for (const activeClient of sseClientRegistry.listClients()) {
    const ageMs = nowMs - activeClient.connectedAtMs;
    const missingClientSetEntry = !clients.has(activeClient.response);
    const missingRegistryEntry = !sseClientRegistry.hasConsistentReferences(activeClient);
    const responseClosed = isResponseClosed(activeClient.response);
    const staleByAge =
      (missingClientSetEntry || missingRegistryEntry) && ageMs >= SSE_STALE_ENTRY_TTL_MS;
    if (responseClosed || staleByAge) {
      dropActiveClient(activeClient);
    }
  }
  selfUpdateAckProtocol.sweepStalePendingSelfUpdateAcks({
    nowMs,
    staleSweepIntervalMs: SSE_STALE_SWEEP_INTERVAL_MS,
    staleEntryTtlMs: SSE_STALE_ENTRY_TTL_MS,
  });

  stopSharedHeartbeatIntervalIfIdle();
}

function eventsHandler(req: Request, res: Response): void {
  const client = res as FlushableResponse;
  const logger = log.child({ component: 'sse' });
  const ip = getClientIp(req);
  const sessionKey = getClientSessionKey(req);
  const currentIpCount = connectionsPerIp.get(ip) ?? 0;
  const currentSessionCount = connectionsPerSession.get(sessionKey) ?? 0;

  const maxGlobal = getMaxClientsGlobal();
  if (clients.size >= maxGlobal) {
    logger.warn(`SSE global connection limit reached (${clients.size})`);
    sendErrorResponse(res, 429, 'Too many SSE connections');
    return;
  }

  if (currentIpCount >= MAX_CONNECTIONS_PER_IP) {
    logger.warn(
      `SSE per-IP connection limit reached for ${formatIpForLog(ip)} (${currentIpCount})`,
    );
    sendErrorResponse(res, 429, 'Too many SSE connections');
    return;
  }

  if (currentSessionCount >= MAX_CONNECTIONS_PER_SESSION) {
    logger.warn(`SSE session connection limit reached (${currentSessionCount})`);
    sendErrorResponse(res, 429, 'Too many SSE connections');
    return;
  }

  connectionsPerIp.set(ip, currentIpCount + 1);
  connectionsPerSession.set(sessionKey, currentSessionCount + 1);

  client.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  client.flushHeaders?.();

  const clientToken = issueServerClientId('sse-token');
  const clientTokenHash = hashToken(clientToken);
  const principal = req.principal;
  const activeClient: ActiveSseClient = {
    clientId: issueServerClientId('sse-client'),
    clientToken,
    clientTokenHash,
    clientTokenHashHex: clientTokenHash.toString('hex'),
    response: client,
    connectedAtMs: Date.now(),
    ...apiKeyClientFields(principal),
    ...sessionClientFields(req),
  };
  sseClientRegistry.add(activeClient);
  // A Basic header has no session to end with, so the stream is tracked under
  // the account it proved and closed when a password stops letting it in.
  const forgetBasicHeaderStream = trackBasicHeaderStream(principal, () =>
    forceDisconnectResponse(client),
  );

  let disconnected = false;
  const cleanup = () => {
    if (disconnected) {
      return;
    }
    disconnected = true;
    forgetBasicHeaderStream();
    const disconnectedClient = sseClientRegistry.getByResponse(client);
    if (disconnectedClient) {
      dropActiveClient(disconnectedClient);
    } else {
      clients.delete(client);
      clearResponsePressureState(client);
    }
    stopSharedHeartbeatIntervalIfIdle();
    const count = connectionsPerIp.get(ip);
    if (count === undefined || count <= 1) {
      connectionsPerIp.delete(ip);
    } else {
      connectionsPerIp.set(ip, count - 1);
    }
    const sessionCount = connectionsPerSession.get(sessionKey);
    if (sessionCount === undefined || sessionCount <= 1) {
      connectionsPerSession.delete(sessionKey);
    } else {
      connectionsPerSession.set(sessionKey, sessionCount - 1);
    }
    logger.debug(
      `SSE client disconnected: client ID ${activeClient.clientId} from ${formatIpForLog(ip)} (${clients.size} total)`,
    );
  };

  getResponsePressureState(client).cleanup = cleanup;
  req.once('close', cleanup);
  req.once('aborted', cleanup);
  client.once('close', cleanup);
  client.once('error', cleanup);

  // --- Last-Event-ID replay (W3C SSE reconnection protocol) ---
  // Node normalizes header names to lowercase, so we read 'last-event-id'.
  // We iterate the buffer synchronously before adding this client to `clients`,
  // so replay events are written in isolation on the single Node.js event-loop
  // tick. Any broadcast that fires concurrently will be queued after this
  // synchronous block, and the client will receive it via the live fan-out
  // because we add `client` to `clients` immediately after this block.
  //
  // We accept Last-Event-ID from both the standard header and a query param
  // (browser EventSource cannot set custom headers on reconnect). Both inputs
  // are filtered against the canonical `<bootId>:<counter>` shape before any
  // further processing — malformed values are ignored rather than passed
  // through. `parseEventId` inside `replaySince` already rejects bad shapes,
  // but rejecting at the boundary prevents arbitrary client input from
  // reaching the buffer code path at all.
  const headerLastEventId = sanitizeLastEventId(req.headers?.['last-event-id']);
  const queryLastEventId = sanitizeLastEventId(req.query?.['last-event-id']);
  const lastEventId = headerLastEventId ?? queryLastEventId;
  if (lastEventId !== undefined) {
    const replayResult = sseEventBuffer.replaySince(lastEventId, Date.now());
    if (replayResult.kind === 'resync-required') {
      eventCounter += 1;
      const resyncId = `${bootId}:${eventCounter}`;
      const reason = lastEventId.startsWith(bootId) ? 'buffer-evicted' : 'boot-mismatch';
      writeSseChunk(
        client,
        `id: ${resyncId}\nevent: dd:resync-required\ndata: ${JSON.stringify({ reason })}\n\n`,
        true,
      );
    } else {
      for (const bufferedEvent of replayResult.events) {
        writeSseChunk(
          client,
          `id: ${bufferedEvent.id}\nevent: ${bufferedEvent.event}\ndata: ${JSON.stringify(bufferedEvent.data)}\n\n`,
          true,
          false,
        );
        if (disconnected) {
          return;
        }
      }
      if (replayResult.events.length > 0 && !getResponsePressureState(client).blocked) {
        client.flush?.();
      }
    }
  }

  if (disconnected) {
    return;
  }

  // Send initial per-client handshake (ephemeral — no id:)
  writeSseChunk(
    client,
    `event: dd:connected\ndata: ${JSON.stringify({
      clientId: activeClient.clientId,
      clientToken: activeClient.clientToken,
    })}\n\n`,
    true,
  );

  if (disconnected) {
    return;
  }

  clients.add(client);
  logger.debug(
    `SSE client connected: client ID ${activeClient.clientId} from ${formatIpForLog(ip)} (${clients.size} total)`,
  );
  startSharedHeartbeatIntervalIfNeeded();
}

async function broadcastSelfUpdate(payload: SelfUpdateStartingEventPayload): Promise<void> {
  await selfUpdateAckProtocol.broadcastSelfUpdate(payload);
}

function acknowledgeSelfUpdate(req: Request, res: Response): void {
  selfUpdateAckProtocol.acknowledgeSelfUpdate(req, res);
}

function clearPendingSelfUpdateAcks(): void {
  selfUpdateAckProtocol.clearPendingSelfUpdateAcks();
}

function trackEventListenerDeregistration(maybeDeregister: undefined | (() => void)): void {
  if (typeof maybeDeregister === 'function') {
    eventListenerDeregistrations.push(maybeDeregister);
  }
}

function deregisterEventListeners(): void {
  for (const deregister of eventListenerDeregistrations.splice(0)) {
    deregister();
  }
}

function clearRuntimeIntervals(): void {
  if (staleSweepIntervalHandle) {
    globalThis.clearInterval(staleSweepIntervalHandle);
    staleSweepIntervalHandle = undefined;
  }
  if (sharedHeartbeatIntervalHandle) {
    globalThis.clearInterval(sharedHeartbeatIntervalHandle);
    sharedHeartbeatIntervalHandle = undefined;
  }
  for (const response of responsePressureStates.keys()) {
    clearResponsePressureState(response);
  }
}

function cleanupOnProcessShutdown(): void {
  deregisterEventListeners();
  clearRuntimeIntervals();
}

function registerProcessShutdownHandlersIfNeeded(): void {
  if (processShutdownHandlersRegistered) {
    return;
  }
  for (const signal of PROCESS_SHUTDOWN_SIGNALS) {
    process.on(signal, cleanupOnProcessShutdown);
  }
  processShutdownHandlersRegistered = true;
}

function unregisterProcessShutdownHandlersForTests(): void {
  if (!processShutdownHandlersRegistered) {
    return;
  }
  for (const signal of PROCESS_SHUTDOWN_SIGNALS) {
    process.off(signal, cleanupOnProcessShutdown);
  }
  processShutdownHandlersRegistered = false;
}

function buildUpdateAppliedSsePayload(
  payload: ContainerUpdateAppliedEvent,
): Record<string, unknown> {
  const containerName = getContainerUpdateAppliedEventContainerName(payload) ?? '';
  if (typeof payload === 'string') {
    return { containerName, timestamp: new Date().toISOString() };
  }
  const container =
    payload && typeof payload === 'object'
      ? (payload as ContainerUpdateAppliedEventPayload).container
      : undefined;
  const topLevelContainerId =
    typeof payload.containerId === 'string' && payload.containerId !== ''
      ? payload.containerId
      : '';
  const containerId =
    typeof container?.id === 'string' && container.id !== '' ? container.id : topLevelContainerId;
  const candidateImageName = container?.image?.name;
  const imageName = typeof candidateImageName === 'string' ? candidateImageName : undefined;
  const operationId = (payload as ContainerUpdateAppliedEventPayload).operationId;
  const newContainerId = (payload as ContainerUpdateAppliedEventPayload).newContainerId;
  // previousDigest/newDigest are intentionally null. The full container blob
  // (which carries digests) is stripped from this SSE payload by design — see
  // commit 60716ba9, which removed the digest extraction to mirror the agent-
  // side sanitizer and stop the Container object (env, labels, vulnerability
  // data) flowing to every connected client on every update event. No client
  // consumes these fields from this payload; the UI sources digests from the
  // container API. The keys remain to preserve the wire-format contract.
  return {
    ...(typeof operationId === 'string' && operationId.length > 0 ? { operationId } : {}),
    containerId,
    containerName,
    imageName,
    previousDigest: null,
    newDigest: null,
    batchId: (payload as ContainerUpdateAppliedEventPayload).batchId ?? null,
    ...(typeof newContainerId === 'string' && newContainerId.length > 0 ? { newContainerId } : {}),
    ...(payload.phase === 'dryrun' ? { phase: 'dryrun' } : {}),
    timestamp: new Date().toISOString(),
  };
}

function buildUpdateFailedSsePayload(
  payload: ContainerUpdateFailedEventPayload,
): Record<string, unknown> {
  return {
    ...(typeof payload.operationId === 'string' && payload.operationId.length > 0
      ? { operationId: payload.operationId }
      : {}),
    containerId: payload.containerId ?? '',
    containerName: payload.containerName,
    error: scrubAuthorizationHeaderValues(payload.error),
    phase: payload.phase ?? '',
    batchId: payload.batchId ?? null,
    timestamp: new Date().toISOString(),
    ...(typeof payload.rollbackReason === 'string' && payload.rollbackReason !== ''
      ? { rollbackReason: payload.rollbackReason }
      : {}),
  };
}

export function broadcastScanStarted(containerId: string, cycleId?: string): void {
  broadcastWithId('dd:scan-started', { containerId, ...(cycleId ? { cycleId } : {}) });
}

export interface BulkScanProgress {
  requestId: string;
  completedCount: number;
  scheduledCount: number;
}

export function broadcastScanCompleted(
  containerId: string,
  status: string,
  cycleId?: string,
  progress?: BulkScanProgress,
): void {
  broadcastWithId('dd:scan-completed', {
    containerId,
    status,
    ...(cycleId ? { cycleId } : {}),
    ...progress,
  });
}

// Payload is a username-free invalidation signal by design (#220 — see
// scope-220-pref-sync.md §3): broadcastWithId has zero per-client identity
// filtering, so this reaches every connected client of every logged-in user,
// not just the originating user's other devices/tabs, and is retained in the
// replay ring buffer — it must carry no identity. Clients react by
// re-fetching their own session-scoped preferences. Never put preference
// values in this payload.
// Non-ephemeral (id-stamped, replayable from the ring buffer) so a brief
// disconnect/reconnect doesn't silently drop the notification.
export function broadcastPreferencesUpdated(): void {
  broadcastWithId('dd:preferences-updated', {});
}

/**
 * Project a container lifecycle payload down to the same security shape
 * GET /api/v1/containers returns: per-CVE arrays emptied, SBOM and signature
 * documents dropped. A container with a few hundred vulnerabilities serialises
 * to hundreds of KB, well past the 256 KB backpressure budget a blocked client
 * is allowed, so a scan cycle over a handful of replicas used to disconnect
 * every listener and then trip again on the replay of the same events. The UI
 * never reads those arrays off the event — it fetches them from the security
 * detail endpoints after `dd:scan-completed` — so nothing downstream loses data.
 *
 * The result is spread into a plain object rather than left as the projection
 * view, because the payload is retained in the replay ring for five minutes and
 * a view would keep the original scan objects, and their vulnerability arrays,
 * reachable for that whole window.
 */
function projectContainerLifecyclePayload(
  payload: ContainerLifecycleEventPayload,
): ContainerLifecycleEventPayload {
  if (!payload || typeof payload !== 'object') {
    return payload;
  }
  const projected = withTransientScanState(
    projectLabelOwnedForApi(stripContainerDetailOnlySecurityFields(payload)),
  );
  if (!projected.security) {
    return { ...projected };
  }
  const { scan, updateScan } = projected.security;
  return {
    ...projected,
    security: {
      ...projected.security,
      ...(scan ? { scan: { ...scan } } : {}),
      ...(updateScan ? { updateScan: { ...updateScan } } : {}),
    },
  };
}

/**
 * Longest container id or name this event will put on the wire. Comfortably past a Docker
 * id (64 hex) or any name a person types, and short enough that the whole frame stays a
 * rounding error against the per-client budget.
 */
const APPROVAL_SSE_TEXT_MAX_LENGTH = 256;

/**
 * Five scalars, built by naming each field rather than by stripping a container. There is
 * no projection to keep in step with the container schema and no way for a vulnerability
 * array, an SBOM or a release-notes body to reach a client through this event: everything
 * the queue view needs beyond the count is fetched from `/api/v1/approvals`.
 *
 * The two container-supplied strings are bounded as well as named. Neither `id` nor `name`
 * carries a maximum length in the container schema, and an agent supplies both, so naming
 * the fields alone still leaves a frame that can exceed the 256 KB pending-byte cap and
 * disconnect a backpressured client — then do it again when the ring buffer replays. The
 * row's own `id` is not bounded: it is a generated UUID, and it is the key a client uses
 * to fetch the row, so truncating it would break the lookup it exists for.
 */
function buildApprovalSsePayload(payload: ApprovalEventPayload): Record<string, unknown> {
  return {
    id: payload.id,
    containerId: payload.containerId.slice(0, APPROVAL_SSE_TEXT_MAX_LENGTH),
    containerName: payload.containerName.slice(0, APPROVAL_SSE_TEXT_MAX_LENGTH),
    decision: payload.decision,
    pendingCount: payload.pendingCount,
  };
}

/**
 * Wire payload for `dd:container-state-alert`. Like the approval frame it is built by naming
 * scalars, so the container snapshot (env, vulnerabilities, SBOM) never reaches a client.
 * The UI only uses the event to refetch the audit-backed bell, and the identity fields are
 * bounded because an agent supplies them and they ride the replay ring.
 */
function buildContainerStateAlertSsePayload(
  payload: ContainerStateAlertEventPayload,
): Record<string, unknown> {
  const containerId = payload.container?.id;
  return {
    kind: payload.kind,
    containerName: payload.containerName.slice(0, APPROVAL_SSE_TEXT_MAX_LENGTH),
    ...(typeof containerId === 'string'
      ? { containerId: containerId.slice(0, APPROVAL_SSE_TEXT_MAX_LENGTH) }
      : {}),
    ...(payload.exitCode !== undefined ? { exitCode: payload.exitCode } : {}),
    ...(payload.reason !== undefined
      ? { reason: payload.reason.slice(0, APPROVAL_SSE_TEXT_MAX_LENGTH) }
      : {}),
    ...(payload.restartCount !== undefined ? { restartCount: payload.restartCount } : {}),
    ...(payload.windowSeconds !== undefined ? { windowSeconds: payload.windowSeconds } : {}),
  };
}

function broadcastContainerEvent(eventName: string, payload: unknown): void {
  if (!ALLOWED_CONTAINER_EVENT_NAMES.has(eventName)) {
    log.child({ component: 'sse' }).warn(`Dropping invalid SSE container event name: ${eventName}`);
    return;
  }
  broadcastWithId(eventName, payload);
}

export function init(): express.Router {
  registerProcessShutdownHandlersIfNeeded();
  if (!staleSweepIntervalHandle) {
    staleSweepIntervalHandle = globalThis.setInterval(() => {
      sweepStaleSseState();
    }, SSE_STALE_SWEEP_INTERVAL_MS);
  }
  if (initialized) {
    return router;
  }
  initialized = true;

  // Register for self-update events from the trigger system
  trackEventListenerDeregistration(
    registerSelfUpdateStarting(async (payload: SelfUpdateStartingEventPayload) => {
      await broadcastSelfUpdate(payload);
    }),
  );
  trackEventListenerDeregistration(
    registerContainerAdded((payload: ContainerLifecycleEventPayload) => {
      broadcastContainerEvent(
        'dd:container-added',
        enrichContainerLifecyclePayloadWithEligibility(projectContainerLifecyclePayload(payload)),
      );
    }),
  );
  trackEventListenerDeregistration(
    registerContainerUpdated((payload: ContainerLifecycleEventPayload) => {
      broadcastContainerEvent(
        'dd:container-updated',
        enrichContainerLifecyclePayloadWithEligibility(projectContainerLifecyclePayload(payload)),
      );
    }),
  );
  // Scan start and end ride the existing container-updated event so the UI can show a
  // scanning state without a new channel. The change is announced straight to SSE clients
  // rather than through the internal event bus, so MQTT, Prometheus, agents and the audit
  // log never see a lifecycle update for what is only a transient in-memory flag.
  trackEventListenerDeregistration(
    onContainerScanStateChange((containerId) => {
      const container = getContainerRaw(containerId);
      if (!container) {
        return;
      }
      broadcastContainerEvent(
        'dd:container-updated',
        enrichContainerLifecyclePayloadWithEligibility(
          projectContainerLifecyclePayload(redactContainerRuntimeEnv(container)),
        ),
      );
    }),
  );
  trackEventListenerDeregistration(
    registerContainerHealthTransition(
      (payload: ContainerHealthTransitionEventPayload) => {
        broadcastContainerEvent('dd:container-unhealthy', payload);
      },
      { id: 'sse', order: 1000 },
    ),
  );
  trackEventListenerDeregistration(
    registerContainerStateAlert(
      (payload: ContainerStateAlertEventPayload) => {
        broadcastContainerEvent(
          'dd:container-state-alert',
          buildContainerStateAlertSsePayload(payload),
        );
      },
      { id: 'sse', order: 1000 },
    ),
  );
  trackEventListenerDeregistration(
    registerContainerRemoved((payload: ContainerLifecycleEventPayload) => {
      broadcastContainerEvent('dd:container-removed', projectContainerLifecyclePayload(payload));
    }),
  );
  trackEventListenerDeregistration(
    registerUpdateOperationChanged((payload: unknown) => {
      broadcastContainerEvent('dd:update-operation-changed', payload);
    }),
  );
  trackEventListenerDeregistration(
    registerAgentConnected((payload: unknown) => {
      broadcastContainerEvent('dd:agent-connected', payload);
    }),
  );
  trackEventListenerDeregistration(
    registerAgentDisconnected((payload: unknown) => {
      broadcastContainerEvent('dd:agent-disconnected', payload);
    }),
  );
  trackEventListenerDeregistration(
    registerContainerResourceThreshold(() => {
      broadcastContainerEvent('dd:resource-alert', {});
    }),
  );
  trackEventListenerDeregistration(
    registerGpuThreshold((payload: unknown) => {
      broadcastContainerEvent('dd:gpu-alert', payload);
    }),
  );
  trackEventListenerDeregistration(
    registerAgentStatsChanged((payload: unknown) => {
      broadcastContainerEvent('dd:agent-stats-changed', payload);
    }),
  );

  // High order (1000) ensures these SSE broadcasts run AFTER trigger notification dispatch,
  // which uses the default order (100). This preserves the existing notification ordering.
  trackEventListenerDeregistration(
    registerContainerUpdateApplied(
      (payload: ContainerUpdateAppliedEvent) => {
        broadcastContainerEvent('dd:update-applied', buildUpdateAppliedSsePayload(payload));
      },
      { order: 1000 },
    ),
  );
  trackEventListenerDeregistration(
    registerContainerUpdateFailed(
      (payload: ContainerUpdateFailedEventPayload) => {
        broadcastContainerEvent('dd:update-failed', buildUpdateFailedSsePayload(payload));
      },
      { order: 1000 },
    ),
  );
  trackEventListenerDeregistration(
    registerApprovalEvent(
      (payload: ApprovalEventPayload) => {
        broadcastContainerEvent(
          APPROVAL_SSE_EVENT_NAMES[payload.kind],
          buildApprovalSsePayload(payload),
        );
      },
      { order: 1000 },
    ),
  );
  trackEventListenerDeregistration(
    registerBatchUpdateCompleted(
      (payload: BatchUpdateCompletedEventPayload) => {
        broadcastContainerEvent('dd:batch-update-completed', payload);
      },
      { order: 1000 },
    ),
  );

  router.get('/', scoped('read', eventsHandler));
  router.post('/self-update/:operationId/ack', scoped('admin', acknowledgeSelfUpdate));
  return router;
}

function resetEventCounterForTests(): void {
  eventCounter = 0;
}

function resetInitializationStateForTests(): void {
  initialized = false;
  deregisterEventListeners();
  clearRuntimeIntervals();
  unregisterProcessShutdownHandlersForTests();
}

// For testing
export {
  activeSseClientRegistryTestAdapter as _activeSseClientRegistry,
  bootId as _bootId,
  broadcastContainerEvent as _broadcastContainerEvent,
  broadcastScanCompleted as _broadcastScanCompleted,
  broadcastScanStarted as _broadcastScanStarted,
  broadcastSelfUpdate as _broadcastSelfUpdate,
  broadcastWithId as _broadcastWithId,
  clearPendingSelfUpdateAcks as _clearPendingSelfUpdateAcks,
  clients as _clients,
  connectionsPerIp as _connectionsPerIp,
  connectionsPerSession as _connectionsPerSession,
  getMaxClientsGlobal as _getMaxClientsGlobal,
  MAX_CONNECTIONS_PER_IP as _MAX_CONNECTIONS_PER_IP,
  MAX_CONNECTIONS_PER_SESSION as _MAX_CONNECTIONS_PER_SESSION,
  pendingSelfUpdateAcks as _pendingSelfUpdateAcks,
  resetEventCounterForTests as _resetEventCounterForTests,
  resetInitializationStateForTests as _resetInitializationStateForTests,
  SSE_HEARTBEAT_INTERVAL_MS as _SSE_HEARTBEAT_INTERVAL_MS,
  sseEventBuffer as _sseEventBuffer,
  sweepStaleSseState as _sweepStaleSseState,
};
