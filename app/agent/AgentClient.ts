import type { KeyObject } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual } from 'node:util';
import axios, { type AxiosRequestConfig } from 'axios';
import type { Logger } from 'pino';
import { deriveVersionIdentity } from '../configuration/version-identity.js';
import type {
  BatchUpdateCompletedEventPayload,
  ContainerStateAlertEventPayload,
  ContainerStateAlertKind,
  ContainerUpdateAppliedEventPayload,
  ContainerUpdateFailedEventPayload,
  SecurityAlertEventPayload,
  SecurityAlertSummary,
  SecurityScanCycleCompleteEventPayload,
} from '../event/index.js';
import {
  emitAgentConnected,
  emitAgentDisconnected,
  emitAgentStatsChanged,
  emitBatchUpdateCompleted,
  emitContainerReport,
  emitContainerReports,
  emitContainerStateAlert,
  emitContainerUpdateApplied,
  emitContainerUpdateFailed,
  emitSecurityAlert,
  emitSecurityScanCycleComplete,
} from '../event/index.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { applyChannelMaturity } from '../maturity/channel-observer.js';
import { maybeEmitMaturityGateCleared } from '../maturity/gate-watch.js';
import {
  type Container,
  type ContainerReport,
  clearDetectedUpdateState,
  deriveContainerIdentityKey,
  fullName,
  isRollbackContainerName,
} from '../model/container.js';
import {
  type ActiveContainerUpdateOperationStatus,
  type ContainerUpdateOperationPhase,
  type ContainerUpdateOperationStatus,
  isActiveContainerUpdateOperationStatus,
  isContainerUpdateOperationPhase,
  isContainerUpdateOperationStatus,
  isTerminalContainerUpdateOperationStatus,
  type TerminalContainerUpdateOperationStatus,
} from '../model/container-update-operation.js';
import type { InventoryRefreshOptions } from '../model/inventory-refresh.js';
import { stripAgentLabelOwnedState, toAgentPayload } from '../model/label-owned.js';
import { shouldCollectReleaseMaturity } from '../model/maturity-policy.js';
import { applyUpdatePolicyOverrides, getUpdatePolicyOverrides } from '../model/update-policy.js';
import * as registry from '../registry/index.js';
import { resolveConfiguredPath } from '../runtime/paths.js';
import { createConfiguredSbomStorage } from '../security/configured-sbom-storage.js';
import { offloadSbomDocuments } from '../security/sbom-migration.js';
import type { SbomStorage } from '../security/sbom-storage.js';
import * as auditStore from '../store/audit.js';
import * as storeContainer from '../store/container.js';
import * as updateOperationStore from '../store/update-operation.js';
import { resolveDispatchedDigest } from '../triggers/providers/docker/dispatched-digest.js';
import { resolveMaturityAdmission } from '../triggers/providers/docker/maturity-admission.js';
import { getRequestedOperationId } from '../triggers/providers/docker/update-runtime-context.js';
import { recoverAgentNativeRollbacks } from '../updates/recovery.js';
import { getErrorMessage, getErrorStatusCode } from '../util/error.js';
import { uuidv7 } from '../util/uuid.js';
import { findControllerLocalWatcherClaimingContainerId } from '../watchers/controller-local-container-ids.js';
import { InventoryRefreshOperationError } from '../watchers/inventory-refresh.js';
import { resolveLookupImageFromContainerLabels } from '../watchers/providers/docker/container-init.js';
import { isDrydockInitiatedStateChange } from '../watchers/providers/docker/container-state-alerts.js';
import { normalizeContainer } from '../watchers/providers/docker/image-comparison.js';
import { markScanIncomplete } from '../watchers/watch-outcome.js';
import {
  AGENT_REQUEST_TIMEOUT_CODE,
  AgentRequestTimeoutError,
  AgentResponseTimeoutError,
} from './AgentRequestTimeoutError.js';
import { AgentResponseTooLargeError } from './AgentResponseTooLargeError.js';
import { AgentInventoryRefresh } from './agent-inventory.js';
import { checkAgentVersion } from './agent-version-alerts.js';
import { type AgentWarning, getAgentWarnings } from './agent-warnings.js';
import type { AgentAuthMode } from './components/Agent.js';
import { usesControllerDockerTransport } from './controller-docker-transport.js';
import type { EdgeAgentAdapter, EdgeRequestOptions } from './EdgeAgentAdapter.js';
import { isValidAgentId, loadEd25519PrivateKey, signRequest } from './ed25519-signer.js';
import { listInFlightRemoteOperationIds } from './inflight-operations.js';
import {
  AudienceMismatchError,
  AudiencePinUnavailableError,
  getAudiencePinStore,
  parsePortwingInfo,
} from './portwing-audience.js';
import {
  CAPABILITY_EVENT_REPLAY,
  PORTWING_CONTAINER_EVENT,
  PortwingStateAlerts,
} from './portwing-container-events.js';
import { describePortwingReason, readPortwingReason } from './portwing-reason.js';
import {
  CAPABILITY_REQUEST_TIMEOUT,
  clampTimeoutHintMs,
  controllerTimeoutForHint,
  longRequestTimeoutHintMs,
  TIMEOUT_HINT_HEADER,
} from './portwing-request-timeout.js';
import {
  AgentApprovedDigestMismatchError,
  AgentDigestUnsupportedError,
  buildApprovedDigestPayload,
  CAPABILITY_UPDATE_DIGEST,
  carriesApprovedDigest,
  parseApprovedDigestMismatch,
} from './portwing-update-digest.js';
import { StandardKeyRotation } from './standard-key-rotation.js';
import { createRotationRequest } from './standard-key-rotation-client.js';

/** `GET /_portwing/info` answered with a non-2xx status. */
class AgentInfoStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason: string | undefined,
  ) {
    super(message);
    this.name = 'AgentInfoStatusError';
  }
}

/**
 * True when an info read gave no definitive answer: a transport failure, a
 * 429 or 5xx the agent gave no reason for (a proxy in front of it can send
 * those), or a signature lock. Any other answer, a 404 or a 401/403 for another
 * reason, is the agent saying what it supports.
 */
function isUnsettledInfoFailure(error: unknown): boolean {
  if (!(error instanceof AgentInfoStatusError)) {
    return true;
  }
  if (error.reason === 'signature-locked') {
    return true;
  }
  return error.reason === undefined && (error.status === 429 || error.status >= 500);
}

let controllerSbomStorage: SbomStorage | undefined;

function getControllerSbomStorage(): SbomStorage {
  if (!controllerSbomStorage) {
    controllerSbomStorage = createConfiguredSbomStorage();
  }
  return controllerSbomStorage;
}

export interface AgentClientConfig {
  host: string;
  port: number;
  // Required when authmode is 'token' (the default).
  secret: string;
  cafile?: string;
  certfile?: string;
  keyfile?: string;
  // Selects how requests to this agent are authenticated. Defaults to 'token'
  // (X-Dd-Agent-Secret header, unchanged). 'ed25519' signs each request with
  // the five X-Portwing-* headers per Portwing's verifier instead — see
  // app/agent/ed25519-signer.ts and app/agent/components/Agent.ts.
  authmode?: AgentAuthMode;
  // Required when authmode is 'ed25519'.
  signingkeyid?: string;
  // Required when authmode is 'ed25519': PEM-encoded PKCS#8 Ed25519 private key.
  signingkey?: string;
  // Optional with authmode 'ed25519': the Portwing agent ID to sign for
  // (signature v3). Overrides discovery from /_portwing/info.
  audience?: string;
  rotationdir?: string;
}

interface AgentClientRuntimeInfo {
  version?: string;
  // Full build identity reported next to the base version (1.6.1-rc.15 for 1.6.1).
  build?: string;
  os?: string;
  arch?: string;
  cpus?: number;
  memoryGb?: number;
  hostMetricsUnavailable?: boolean;
  uptimeSeconds?: number;
  lastSeen?: string;
  logLevel?: string;
  pollInterval?: string;
  cpuUsage?: number;
  cpuCores?: number;
  memoryUsed?: number;
  memoryFree?: number;
  diskTotal?: number;
  diskUsed?: number;
  diskFree?: number;
  networkRxBytes?: number;
  networkTxBytes?: number;
}

export interface DockerApiProxyResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

const MAX_DOCKER_PROXY_RESPONSE_BYTES = 100 * 1024 * 1024;
const PORTWING_DOCKER_PROXY_INACTIVITY_TIMEOUT_MS = 30_000;
const AGENT_REQUEST_TIMEOUT_MS = 30_000;
const AGENT_OPERATION_POLL_INTERVAL_MS = 5_000;

type StoredOperation = NonNullable<ReturnType<typeof updateOperationStore.getOperationById>>;

class AgentOperationReads {
  readonly abort = new AbortController();
  readonly pending = new Map<string, { remoteId: string; polling?: boolean }>();
  timer?: NodeJS.Timeout;
  running = false;

  stop(): void {
    clearTimeout(this.timer);
    this.abort.abort();
  }
}
const SYNCHRONOUS_REMOTE_TRIGGER_TIMEOUT_MS = 65_000;
const MAX_AGENT_JSON_BYTES = 16 * 1024 * 1024;
const MAX_SSE_EVENT_BUFFER_BYTES = 16 * 1024 * 1024;

function isStreamingDockerTarget(target: string): boolean {
  const path = target.split('?', 1)[0];
  return (
    ['/logs', '/attach', '/events', '/build', '/images/create', '/images/push'].some((suffix) =>
      path.endsWith(suffix),
    ) ||
    (path.includes('/exec/') && path.endsWith('/start'))
  );
}

function normalizeDockerProxyBody(body: unknown): Buffer {
  if (body === undefined || body === null) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (typeof body === 'string') {
    return Buffer.from(body);
  }
  return Buffer.from(JSON.stringify(body));
}

// Decodes a Docker API proxy response body from an edge agent response frame.
// When the edge-response-body-b64 capability was negotiated for the
// connection, the agent carries the raw response bytes as standard base64 in
// `bodyBase64` (e.g. so a non-JSON body like the literal "OK" from /_ping
// survives the tunnel). If `bodyBase64` is absent, this falls through to the
// existing legacy `body` handling unchanged — a bare string there still means
// literal UTF-8 bytes, exactly as before.
function decodeDockerProxyResponseBody(record: Record<string, unknown>): Buffer {
  if (typeof record.bodyBase64 === 'string') {
    return Buffer.from(record.bodyBase64, 'base64');
  }
  return normalizeDockerProxyBody(record.body);
}

function normalizeDockerProxyHeaders(headers: unknown): Record<string, string> {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return {};
  }
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      normalized[name] = value;
    } else if (Array.isArray(value)) {
      normalized[name] = value.map(String).join(', ');
    } else if (value !== undefined && value !== null) {
      normalized[name] = String(value);
    }
  }
  return normalized;
}

interface AgentComponentDescriptor {
  id?: string;
  type: string;
  name: string;
  configuration: Record<string, unknown>;
  agent?: string;
  metadata?: Record<string, unknown>;
}

function isControllerDockerTransportWatcher(descriptor: AgentComponentDescriptor): boolean {
  return usesControllerDockerTransport(descriptor.type, descriptor.configuration);
}

interface AgentRuntimeAckPayload {
  version?: unknown;
  build?: unknown;
  os?: unknown;
  arch?: unknown;
  cpus?: unknown;
  memoryGb?: unknown;
  uptimeSeconds?: unknown;
  lastSeen?: unknown;
  logLevel?: unknown;
  pollInterval?: unknown;
  capabilities?: unknown;
}

interface AgentSsePayload {
  type?: unknown;
  data?: unknown;
}

interface WatcherSnapshotPayload {
  watcher?: {
    type?: unknown;
    name?: unknown;
    configuration?: unknown;
    metadata?: unknown;
  };
  containers?: unknown;
}

export interface WatcherSnapshotCacheEntry {
  type: string;
  name: string;
  configuration?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

interface RemoteTriggerErrorPayload {
  error?: unknown;
  details?: unknown;
}

interface AgentUpdateOperationChangedPayload {
  operationId: string;
  containerName: string;
  triggerName?: string;
  status: ContainerUpdateOperationStatus;
  containerId?: string;
  newContainerId?: string;
  phase?: ContainerUpdateOperationPhase;
  fromVersion?: string;
  toVersion?: string;
  lastError?: string;
  container?: Record<string, unknown>;
}

const SECURITY_ALERT_SUMMARY_KEYS = ['unknown', 'low', 'medium', 'high', 'critical'] as const;

const INITIAL_SSE_RECONNECT_DELAY_MS = 1_000;
const MAX_SSE_RECONNECT_DELAY_MS = 60_000;
// Coalesce rapid container-event SSE broadcasts into a single emission so that
// a burst (e.g. initial agent connect, mass container restart) does not produce
// one broadcast per container.
const AGENT_STATS_CHANGED_DEBOUNCE_MS = 250;
// An SSE stream must stay open at least this long before it counts as a
// healthy connection that resets the reconnect backoff. Resetting the backoff
// on response-received alone lets a stream that returns HTTP 200 then ends
// immediately defeat the backoff, producing a flat 1s reconnect loop (#362).
const SSE_STABLE_CONNECTION_MS = 30_000;
// The agent sends an SSE comment heartbeat every 15 s (AGENT_SSE_HEARTBEAT_INTERVAL_MS
// in agent/api/event.ts). Once a stream has delivered one, 3 missed intervals of
// silence means the connection is half-open and gets torn down.
export const AGENT_SSE_IDLE_TIMEOUT_MS = 45_000;
const SSE_HEARTBEAT_LINE = ': heartbeat';
// Longer than any heartbeat line, so a trailing partial line never needs more.
const SSE_PARTIAL_LINE_KEEP_CHARS = SSE_HEARTBEAT_LINE.length + 4;
const CONTAINER_STATE_ALERT_KINDS: ReadonlySet<string> = new Set<ContainerStateAlertKind>([
  'container-stopped',
  'container-exited',
  'container-oom-killed',
  'container-restart-loop',
]);
// Mirrors UPDATE_TRIGGER_TYPES in api/trigger.ts: the agent rebuilds each of these from its own
// stored row, so the controller's maturity admission has to travel with all of them.
const REMOTE_UPDATE_TRIGGER_TYPES = new Set(['docker', 'dockercompose', 'portainer']);

function watcherSnapshotCacheKey(watcherType: string, watcherName: string): string {
  return `${watcherType}.${watcherName}`;
}

function toOptionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function toNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function toOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isContainerUpdateAppliedEventPayload(
  data: unknown,
): data is ContainerUpdateAppliedEventPayload {
  if (!data || typeof data !== 'object') {
    return false;
  }

  const containerName = (data as { containerName?: unknown }).containerName;
  return typeof containerName === 'string' && containerName.length > 0;
}

/**
 * Axios reports ECONNABORTED for both a connect-phase timeout (agent behind a
 * firewall that drops packets) and an inactivity timeout after the request was
 * sent, and the socket state cannot tell them apart once axios destroys it.
 * Record whether the TCP connection was ever established so callers can.
 *
 * Axios only installs its connect-phase timeout for its native transport, and
 * Node's request.setTimeout starts after connect, so this transport enforces
 * the connect timeout itself.
 */
function createConnectTrackingTransport(state: { connected: boolean }, timeoutMs: number) {
  return {
    request(options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) {
      const isHttps = options.protocol === 'https:';
      const request = (isHttps ? https : http).request(options, callback);
      let connectTimer: NodeJS.Timeout | undefined;
      const clearConnectTimer = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
      };
      request.once('close', clearConnectTimer);
      request.once('error', clearConnectTimer);
      request.once('socket', (socket) => {
        if (!socket.connecting) {
          state.connected = true;
          return;
        }
        // TLS counts as connected only once the handshake completes: a stall
        // before that means the request was never sent.
        const connectedEvent = isHttps ? 'secureConnect' : 'connect';
        const onConnected = () => {
          state.connected = true;
          clearConnectTimer();
        };
        socket.once(connectedEvent, onConnected);
        connectTimer = setTimeout(() => {
          connectTimer = undefined;
          socket.removeListener(connectedEvent, onConnected);
          request.destroy(
            Object.assign(new Error(`timeout of ${timeoutMs}ms exceeded`), {
              code: 'ECONNABORTED',
            }),
          );
        }, timeoutMs);
        connectTimer.unref();
      });
      return request;
    },
  };
}

export const AGENT_ENV_REVEAL_UNSUPPORTED_MESSAGE =
  'Env reveal needs the agent upgraded to this version';

const PORTWING_ENV_REVEAL_UNSUPPORTED_MESSAGE = 'Env reveal is not supported for Portwing agents';

/** The agent has no env route (older agent, or a Portwing agent). */
export class AgentEnvRevealUnsupportedError extends Error {
  constructor(message: string = AGENT_ENV_REVEAL_UNSUPPORTED_MESSAGE) {
    super(message);
    this.name = 'AgentEnvRevealUnsupportedError';
  }
}

/** The agent answered, and does not know the container. */
export class AgentContainerNotFoundError extends Error {
  constructor() {
    super('Container not found on agent');
    this.name = 'AgentContainerNotFoundError';
  }
}

function isAgentLogSizeLimitError(error: unknown): boolean {
  const failure = error as { response?: { status?: number }; message?: unknown } | undefined;
  return (
    failure?.response?.status === 413 ||
    (typeof failure?.message === 'string' && /maxContentLength/i.test(failure.message))
  );
}

/** The reason a Portwing agent last refused this controller, for the API and UI. */
export interface AgentAuthFailure {
  /** The `X-Portwing-Reason` slug the agent sent. */
  reason: string;
  /** What the reason means and what to do about it. */
  message: string;
  /** When Drydock last saw it, ISO 8601. */
  at: string;
}

export class AgentClient {
  public name: string;
  public config: AgentClientConfig;
  private readonly log: Logger;
  private readonly baseUrl: string;
  private readonly axiosOptions: AxiosRequestConfig;
  // Parsed once at construction when authmode is 'ed25519'; undefined in token mode.
  private readonly ed25519PrivateKey?: KeyObject;
  private readonly keyRotation?: StandardKeyRotation;
  // Portwing signature v3 audience: the pinned agent ID this client signs for.
  // Once set only clearAudiencePin() (an operator action) unsets it, so a client
  // never falls back to v2 for an agent that has accepted v3 (see portwing-audience.ts).
  private audience?: string;
  // Set when signing must stop (agent ID mismatch, unreadable pin file).
  private audienceFailure?: Error;
  // The latest X-Portwing-Reason the agent answered with, until a request is accepted again.
  private agentAuthFailure?: AgentAuthFailure;
  // Bumped by clearAudiencePin() so a resolveAudience() that started before it
  // can't write a pin or a signing stop based on the old state.
  private audienceEpoch = 0;
  private rotationRecovery?: Promise<void>;
  public isConnected: boolean;
  /**
   * True only while this agent's components are being replaced — the span
   * inside `_doHandshake()` (and the equivalent edge-path
   * `handleComponentSync()`) between deregistering and finishing the
   * re-registration (watchers, then triggers).
   * Eligibility display surfaces (container list, SSE enrichment)
   * read this to soften `agent-mismatch` / `no-update-trigger-configured` to a
   * soft blocker during that transient window — see issue #605. Always reset
   * in a `finally` so a handshake failure, or a disconnect via
   * `scheduleReconnect()`, reverts to the hard-blocker default. Admission
   * (`app/updates/request-update.ts`) never reads this field and stays
   * fail-closed throughout.
   */
  public isRegisteringComponents: boolean;
  public info: AgentClientRuntimeInfo;
  private reconnectTimer: NodeJS.Timeout | null;
  private reconnectAttempts: number;
  private stableConnectionTimer: NodeJS.Timeout | null;
  private sseIdleTimer: NodeJS.Timeout | null = null;
  private activeSseStream: (NodeJS.EventEmitter & { destroy?: () => void }) | undefined;
  private stopped: boolean;
  private hasConnectedOnce: boolean;
  private readonly pendingFreshStateAfterRemoteUpdate: Set<string>;
  private readonly pendingWatcherCycleReports: Map<string, Map<string, ContainerReport>>;
  private readonly watcherSnapshotCache: Map<string, WatcherSnapshotCacheEntry>;
  private readonly controllerDockerTransportWatchers: Set<string>;
  private readonly inventoryRefreshWatchers = new Set<string>();
  private readonly inventory: AgentInventoryRefresh;
  private statsChangedTimer: ReturnType<typeof setTimeout> | undefined;
  private operationReads = new AgentOperationReads();
  private handshakeInProgress?: { connection: AgentOperationReads; promise: Promise<void> };
  private portwingStateAlerts?: PortwingStateAlerts;
  /**
   * Set by portwing-ws.ts immediately after EdgeAgentAdapter.activate() for
   * edge-mode connections. When present, container-op methods that have a
   * WS-tunnel equivalent delegate to it instead of making an axios call
   * against the (nonexistent) edge-agent-placeholder host.
   */
  public edgeAdapter?: EdgeAgentAdapter;
  /**
   * Set by portwing-ws.ts for edge-mode connections: whether another agent name
   * is one this agent used before a rename.
   */
  public isFormerName?: (name: string) => boolean;
  /**
   * Capability strings a standard Portwing agent advertised in its `dd:ack`
   * event. Replaced on every ack; empty until the first one arrives.
   */
  private agentCapabilities: ReadonlySet<string> = new Set();

  /**
   * Whether the agent holds an update to an approved digest (`dd:update-digest`). A standard
   * agent advertises it in `dd:ack`; an edge agent in its hello, which only the adapter keeps.
   */
  get supportsUpdateDigest(): boolean {
    return (
      this.agentCapabilities.has(CAPABILITY_UPDATE_DIGEST) ||
      this.edgeAdapter?.supportsUpdateDigest === true
    );
  }

  /**
   * Whether the agent replays container events it missed across a reconnect (`event-replay`),
   * so its events carry `timeNano` and `dedupeKey`. A standard agent advertises it in `dd:ack`;
   * an edge agent in its hello, which only the adapter keeps.
   */
  get supportsEventReplay(): boolean {
    return (
      this.agentCapabilities.has(CAPABILITY_EVENT_REPLAY) ||
      this.edgeAdapter?.supportsEventReplay === true
    );
  }

  /** A digest-bound update must never reach an agent that would pull by tag. */
  private assertDigestBindable(containers: Container[]): void {
    if (containers.some(carriesApprovedDigest) && !this.supportsUpdateDigest) {
      throw new AgentDigestUnsupportedError(this.name);
    }
  }

  /** Turns Portwing's `approved-digest-mismatch` refusal into a clear failure and audits it. */
  private mapApprovedDigestMismatch(error: unknown, containers: Container[]): unknown {
    const mismatch = parseApprovedDigestMismatch(error);
    if (!mismatch) {
      return error;
    }
    for (const container of containers.filter(carriesApprovedDigest)) {
      try {
        auditStore.insertAudit({
          id: '',
          timestamp: new Date().toISOString(),
          action: 'auto-update-blocked',
          containerName: fullName(container),
          containerImage: container.image?.name,
          status: 'error',
          details: `Approved digest mismatch on agent ${this.name}: ${mismatch.message}`,
        });
      } catch (auditError: unknown) {
        this.log.warn(`Could not audit approved digest mismatch: ${getErrorMessage(auditError)}`);
      }
    }
    return mismatch;
  }

  constructor(name: string, config: AgentClientConfig) {
    this.name = name;
    this.config = config;
    this.log = logger.child({ component: `agent-client.${name}` });
    const parsedBaseUrl = this.parseBaseUrl();
    this.baseUrl = parsedBaseUrl.origin;
    this.rejectSecretConfiguredOverHttp(parsedBaseUrl.protocol);
    this.axiosOptions = this.buildAxiosOptions();
    if (this.config.authmode === 'ed25519') {
      this.ed25519PrivateKey = this.loadSigningKey();
      this.audience = this.loadAudience();
    }
    if (this.config.rotationdir) {
      if (this.config.authmode !== 'ed25519') {
        throw new Error('Managed key rotation requires Ed25519 authentication');
      }
      this.keyRotation = new StandardKeyRotation(
        resolveConfiguredPath(this.config.rotationdir, {
          label: `${name} signing credential directory`,
        }),
        name,
        { keyId: this.config.signingkeyid as string, privatePem: this.config.signingkey as string },
      );
    }

    this.isConnected = false;
    this.isRegisteringComponents = false;
    this.info = {};
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.stableConnectionTimer = null;
    this.activeSseStream = undefined;
    this.stopped = false;
    this.hasConnectedOnce = false;
    this.pendingFreshStateAfterRemoteUpdate = new Set();
    this.pendingWatcherCycleReports = new Map();
    this.watcherSnapshotCache = new Map();
    this.controllerDockerTransportWatchers = new Set();
    this.statsChangedTimer = undefined;
    this.inventory = new AgentInventoryRefresh({
      agent: name,
      isConnected: () => this.isConnected && !this.stopped,
      onMutation: () => this.scheduleStatsChanged(),
      request: async (type, watcherName, options) => {
        const target = `/api/watchers/${encodeURIComponent(type)}/${encodeURIComponent(watcherName)}/inventory`;
        const body = { operationId: options.operationId };
        try {
          const response = await axios.post(`${this.baseUrl}${target}`, body, {
            ...this.buildRequestConfig('POST', target, body),
            signal: options.signal,
          });
          return response.data;
        } catch (error) {
          const failure = error as { code?: string; response?: { status?: number } } | null;
          const status = failure?.code === 'ECONNABORTED' ? 504 : failure?.response?.status;
          const messages: Record<number, string> = {
            404: 'Component not found',
            501: 'Inventory refresh is not supported by this watcher',
            503: 'Agent is disconnected',
            504: 'Inventory refresh timed out',
          };
          throw new InventoryRefreshOperationError(
            status && messages[status] ? status : 500,
            status && messages[status] ? messages[status] : 'Agent inventory refresh failed',
          );
        }
      },
    });
  }

  isInventoryRefreshSupported(type: string, name: string): boolean {
    return (
      type === 'docker' && this.inventoryRefreshWatchers.has(watcherSnapshotCacheKey(type, name))
    );
  }

  async refreshInventory(type: string, name: string, options: InventoryRefreshOptions = {}) {
    if (!this.isConnected || this.stopped)
      throw new InventoryRefreshOperationError(503, 'Agent is disconnected');
    if (!this.isInventoryRefreshSupported(type, name))
      throw new InventoryRefreshOperationError(
        501,
        'Inventory refresh is not supported by this watcher',
      );
    const id = `${this.name}.${type}.${name}`;
    const watcher = registry.getState().watcher[id];
    return this.inventory.refresh(type, name, {
      ...options,
      isCurrent: () =>
        registry.getState().watcher[id] === watcher && (options.isCurrent?.() ?? true),
    });
  }

  getWatcherSnapshot(
    watcherType: string,
    watcherName: string,
  ): WatcherSnapshotCacheEntry | undefined {
    return this.watcherSnapshotCache.get(watcherSnapshotCacheKey(watcherType, watcherName));
  }

  /**
   * Whether the given watcher on this agent advertises controller Docker
   * transport, i.e. lifecycle actions (start/stop/restart/rollback) execute
   * locally on the controller instead of being proxied to the agent.
   */
  hasControllerDockerTransport(watcherName: string): boolean {
    return this.controllerDockerTransportWatchers.has(watcherName);
  }

  private parseBaseUrl(): URL {
    // Validate the URL to prevent request forgery (CodeQL js/request-forgery)
    const parsed = new URL(this.getCandidateUrl());
    this.validateProtocol(parsed.protocol);
    return parsed;
  }

  private getCandidateUrl(): string {
    const port = this.config.port || 3000;
    const candidateUrl = `${this.config.host}:${port}`;
    // Add protocol if not present
    if (candidateUrl.startsWith('http')) {
      return candidateUrl;
    }
    const useHttps = this.shouldUseHttps(port);
    return `http${useHttps ? 's' : ''}://${candidateUrl}`;
  }

  private shouldUseHttps(port: number): boolean {
    return Boolean(this.config.certfile) || Boolean(this.config.cafile) || port === 443;
  }

  private validateProtocol(protocol: string) {
    if (!['http:', 'https:'].includes(protocol)) {
      throw new Error(`Invalid agent URL protocol: ${protocol}`);
    }
  }

  private rejectSecretConfiguredOverHttp(protocol: string) {
    const hasSecretConfigured =
      typeof this.config.secret === 'string' && this.config.secret.trim().length > 0;
    if (protocol !== 'http:' || !hasSecretConfigured) return;
    const message = `Agent ${this.name} is configured with a secret over insecure HTTP (${this.baseUrl}). Configure HTTPS (certfile/cafile) to protect X-Dd-Agent-Secret.`;
    if (process.env.DD_AGENT_ALLOW_INSECURE_SECRET === 'true') {
      this.log.warn(message);
      return;
    }
    throw new Error(message);
  }

  private buildAxiosOptions(): AxiosRequestConfig {
    const options: AxiosRequestConfig = { maxRedirects: 0 };

    // Token mode (default): static X-Dd-Agent-Secret header, unchanged from
    // pre-ed25519 behavior. Ed25519 mode signs each request individually (see
    // buildRequestConfig) and sends no token header at all.
    if (this.config.authmode !== 'ed25519') {
      options.headers = {
        'X-Dd-Agent-Secret': this.config.secret,
      };
    }

    if (this.shouldBuildHttpsAgent()) {
      options.httpsAgent = this.buildHttpsAgent();
    }

    return options;
  }

  /**
   * Parses and validates the configured Ed25519 signing key at construction
   * time (fail fast, matching the style of rejectSecretConfiguredOverHttp /
   * validateProtocol above) so a misconfigured agent never silently sends
   * unsigned or malformed requests.
   */
  private loadSigningKey(): KeyObject {
    if (!this.config.signingkeyid || !this.config.signingkey) {
      throw new Error(
        `Agent ${this.name} has authmode 'ed25519' but is missing signingkeyid/signingkey`,
      );
    }
    try {
      return loadEd25519PrivateKey(this.config.signingkey);
    } catch (error: unknown) {
      throw new Error(
        `Agent ${this.name} has an invalid Ed25519 signingkey: ${getErrorMessage(error)}`,
      );
    }
  }

  /**
   * The audience this client starts with: the operator override
   * (`DD_AGENT_<NAME>_AUDIENCE`) when set, else the pin saved after a previous
   * v3 request was accepted. An unreadable pin file stops signing rather than
   * letting the client quietly sign v2 for an agent that may be locked to v3.
   */
  private loadAudience(): string | undefined {
    if (this.config.audience !== undefined) {
      if (!isValidAgentId(this.config.audience)) {
        throw new Error(
          `Agent ${this.name} has an invalid audience: it must match ^[a-z0-9-]{1,64}$`,
        );
      }
      return this.config.audience;
    }
    try {
      return getAudiencePinStore().get(this.name);
    } catch (error) {
      this.audienceFailure = new Error(
        `Agent ${this.name} signing is stopped: the Portwing audience pin file is unreadable (${getErrorMessage(error)}). Fix or remove it and restart Drydock.`,
      );
      return undefined;
    }
  }

  /** The audience to sign for, or the reason signing has stopped. */
  private getSigningAudience(): string | undefined {
    if (this.audienceFailure) {
      throw this.audienceFailure;
    }
    return this.audience;
  }

  private describeReason(reason: string): string {
    return describePortwingReason(reason, {
      keyId: this.keyRotation?.identity.keyId ?? this.config.signingkeyid,
    });
  }

  private recordAgentAuthFailure(reason: string): void {
    this.agentAuthFailure = {
      reason,
      message: this.describeReason(reason),
      at: new Date().toISOString(),
    };
  }

  /**
   * An error message with the agent's `X-Portwing-Reason` explained, when the
   * failed response carried one. Remembers the reason for the API and UI.
   */
  private describeFailure(error: unknown): string {
    const message = getErrorMessage(error);
    const reason = readPortwingReason(error);
    if (reason === undefined) {
      return message;
    }
    this.recordAgentAuthFailure(reason);
    return `${message} (${this.describeReason(reason)})`;
  }

  /** A request got past the agent's signature check, so an earlier refusal no longer applies. */
  private clearAgentAuthFailure(): void {
    this.agentAuthFailure = undefined;
  }

  /** The reason the agent last refused this controller, if it still does. */
  get authFailure(): AgentAuthFailure | undefined {
    return this.agentAuthFailure;
  }

  /** The agent ID this client signs v3 for, and whether it came from a pin or the config. */
  get audiencePin(): { agentId: string; source: 'pin' | 'config' } | undefined {
    if (this.audience === undefined) {
      return undefined;
    }
    return {
      agentId: this.audience,
      source: this.config.audience === undefined ? 'pin' : 'config',
    };
  }

  /**
   * Operator action: forget the pinned agent ID and rediscover it, for an agent
   * that was replaced on purpose. Also lifts the stop a mismatch put on signing.
   * Refused for an ID set with `DD_AGENT_<NAME>_AUDIENCE`, which is config, and
   * for agents that don't sign per request.
   */
  async clearAudiencePin(): Promise<{ previous?: string; audience?: string }> {
    if (this.edgeAdapter || this.config.authmode !== 'ed25519') {
      throw new AudiencePinUnavailableError(
        'unsupported',
        `Agent ${this.name} does not use Portwing request signing, so it has no agent ID pin`,
      );
    }
    if (this.config.audience !== undefined) {
      throw new AudiencePinUnavailableError(
        'configured',
        `Agent ${this.name} has its agent ID set by DD_AGENT_${this.name.toUpperCase()}_AUDIENCE. Change or remove that setting instead`,
      );
    }
    const previous = this.audience;
    const previousFailure = this.audienceFailure;
    getAudiencePinStore().delete(this.name);
    this.audienceEpoch += 1;
    this.audience = undefined;
    this.audienceFailure = undefined;
    this.agentAuthFailure = undefined;
    this.log.warn(
      `Operator cleared the Portwing agent ID pin for ${this.name}${previous ? ` (was ${previous})` : ''}`,
    );
    const resolution = await this.resolveAudience();
    if (this.audience === undefined && !resolution.settled) {
      // Rediscovery didn't get a definitive answer. If the agent still holds a
      // v3 lock for this key, the v2 read it needs is refused; if it was just
      // slow or unreachable, we can't tell. Leaving the pin cleared would strand
      // the client on v2 either way, so put the old state back and say why.
      this.restoreAudiencePin(previous, previousFailure);
      if (this.agentAuthFailure?.reason === 'signature-locked') {
        throw new AudiencePinUnavailableError(
          'locked',
          `Agent ${this.name} refused the agent ID lookup, so its pin was kept: ${this.describeReason('signature-locked')} Then clear the pin again.`,
        );
      }
      throw new AudiencePinUnavailableError(
        'unconfirmed',
        `Agent ${this.name} could not confirm its agent ID (${resolution.detail}), so its pin was kept. Try clearing the pin again once the agent answers.`,
      );
    }
    return {
      ...(previous === undefined ? {} : { previous }),
      ...(this.audience === undefined ? {} : { audience: this.audience }),
    };
  }

  private restoreAudiencePin(previous: string | undefined, previousFailure: Error | undefined) {
    this.audience = previous;
    this.audienceFailure = previousFailure;
    if (previous === undefined) {
      return;
    }
    try {
      getAudiencePinStore().set(this.name, previous);
    } catch (error) {
      this.log.warn(
        `Could not restore the Portwing agent ID pin file for ${this.name} (${getErrorMessage(error)}); it is kept in memory until restart`,
      );
    }
  }

  private shouldCheckAudience(): boolean {
    return (
      this.config.authmode === 'ed25519' && !this.edgeAdapter && this.audienceFailure === undefined
    );
  }

  /**
   * Reads `GET /_portwing/info`, signed for `audience` when given (v3) and v2
   * otherwise. A 401 carrying `audience-mismatch` for a pinned agent means a
   * different agent now answers at this address.
   */
  private async fetchAgentInfo(audience: string | undefined) {
    const response = await axios.get(`${this.baseUrl}/_portwing/info`, {
      ...this.buildAuthenticatedRequestConfig('GET', '/_portwing/info', undefined, audience),
      timeout: AGENT_REQUEST_TIMEOUT_MS,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    const reason = readPortwingReason(response);
    if (reason !== undefined) {
      this.recordAgentAuthFailure(reason);
    } else if (response.status >= 200 && response.status < 300) {
      this.clearAgentAuthFailure();
    }
    if (audience !== undefined && reason === 'audience-mismatch') {
      throw new AudienceMismatchError(this.name, audience, undefined);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new AgentInfoStatusError(
        `info request failed with status ${response.status}${reason ? ` (${this.describeReason(reason)})` : ''}`,
        response.status,
        reason,
      );
    }
    return parsePortwingInfo(response.data);
  }

  /**
   * Establishes (or re-checks) the signature v3 audience. Never rejects: a
   * transient failure leaves the current signing mode alone, and only a
   * confirmed agent ID mismatch stops signing.
   *
   * - Pinned: sign v3, and stop signing if the agent reports another ID.
   * - Unpinned: read the ID with a v2-signed request, confirm a v3 request for
   *   that ID is accepted, then pin it. An agent without v3 stays on v2.
   *
   * Resolves `settled: false` (with the reason in `detail`) only when the check
   * got no definitive answer: a transport failure, a 429 or 5xx with no reason,
   * or a `signature-locked` refusal. A v2 read that worked, a pin, a mismatch
   * stop, a check overtaken by clearAudiencePin(), and any other answer from the
   * agent (a 404, or a 401/403 with another reason, such as a refused v3 confirm)
   * are settled: the agent answered, so the client stays on v2.
   */
  private async resolveAudience(): Promise<{ settled: boolean; detail?: string }> {
    const pinned = this.audience;
    const epoch = this.audienceEpoch;
    try {
      const info = await this.fetchAgentInfo(pinned);
      if (pinned !== undefined) {
        if (info.agentId !== undefined && info.agentId !== pinned) {
          throw new AudienceMismatchError(this.name, pinned, info.agentId);
        }
        return { settled: true };
      }
      if (!info.v3 || info.agentId === undefined) {
        this.log.info(
          `Agent ${this.name} does not offer signature v3${info.v3Reason ? ` (${info.v3Reason})` : ''}; signing with v2`,
        );
        return { settled: true };
      }
      const confirmed = await this.fetchAgentInfo(info.agentId);
      if (confirmed.agentId !== undefined && confirmed.agentId !== info.agentId) {
        throw new AudienceMismatchError(this.name, info.agentId, confirmed.agentId);
      }
      if (epoch !== this.audienceEpoch) {
        return { settled: true };
      }
      getAudiencePinStore().set(this.name, info.agentId);
      this.audience = info.agentId;
      this.log.info(`Agent ${this.name} accepted signature v3; pinned agent ID ${info.agentId}`);
      return { settled: true };
    } catch (error) {
      if (epoch !== this.audienceEpoch) {
        return { settled: true };
      }
      if (error instanceof AudienceMismatchError) {
        this.audienceFailure = error;
        this.log.error(error.message);
        return { settled: true };
      }
      const detail = this.describeFailure(error);
      this.log.warn(`Could not check the Portwing agent ID for ${this.name} (${detail})`);
      return { settled: !isUnsettledInfoFailure(error), detail };
    }
  }

  /**
   * Serializes a request body exactly the way axios's default
   * transformRequest serializes a plain object (JSON.stringify), so the
   * Ed25519 body hash matches the bytes actually placed on the wire. Returns
   * an empty buffer for `undefined` (no body), matching Portwing's
   * empty-body hash rule — note this is NOT the same as an empty object: a
   * POST with body `{}` hashes `'{}'`, not the empty-body constant.
   */
  private serializeBodyForSigning(data?: unknown): Buffer {
    if (data === undefined) {
      return Buffer.alloc(0);
    }
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
      return Buffer.from(data);
    }
    if (typeof data === 'string') {
      return Buffer.from(data, 'utf8');
    }
    return Buffer.from(JSON.stringify(data), 'utf8');
  }

  /**
   * Builds the AxiosRequestConfig for a single request to this agent.
   * `path` is the exact origin-form request target placed on the wire:
   * escaped path plus the unmodified raw query string. Portwing signature v2
   * verifies those bytes verbatim, including query ordering and escaping.
   * In token mode this uses the static authentication options. Ordinary JSON
   * requests also receive finite transport and body limits.
   */
  private buildRequestConfig(
    method: string,
    path: string,
    data?: unknown,
    timeout = AGENT_REQUEST_TIMEOUT_MS,
  ): AxiosRequestConfig {
    return {
      ...this.buildAuthenticatedRequestConfig(method, path, data),
      timeout,
      maxContentLength: MAX_AGENT_JSON_BYTES,
      maxBodyLength: MAX_AGENT_JSON_BYTES,
    };
  }

  private buildAuthenticatedRequestConfig(
    method: string,
    path: string,
    data?: unknown,
    audience: string | undefined = this.getSigningAudience(),
  ): AxiosRequestConfig {
    const privateKey = this.keyRotation?.identity.privateKey ?? this.ed25519PrivateKey;
    const keyId = this.keyRotation?.identity.keyId ?? this.config.signingkeyid;
    if (!privateKey || !keyId) {
      return this.axiosOptions;
    }
    const signedHeaders = signRequest({
      method,
      path,
      body: this.serializeBodyForSigning(data),
      keyId,
      privateKey,
      audience,
    });
    return {
      ...this.axiosOptions,
      headers: {
        ...this.axiosOptions.headers,
        ...signedHeaders,
      },
    };
  }

  private shouldBuildHttpsAgent(): boolean {
    return Boolean(this.config.certfile) || Boolean(this.config.cafile);
  }

  private buildHttpsAgent(): https.Agent {
    const caPath = this.resolveTlsPath(this.config.cafile, `${this.name} ca file`);
    const certPath = this.resolveTlsPath(this.config.certfile, `${this.name} cert file`);
    const keyPath = this.resolveTlsPath(this.config.keyfile, `${this.name} key file`);

    // Intentional: custom CA / mTLS for agent communication
    // lgtm[js/disabling-certificate-validation]
    return new https.Agent({
      ca: caPath ? fs.readFileSync(caPath) : undefined,
      cert: certPath ? fs.readFileSync(certPath) : undefined,
      key: keyPath ? fs.readFileSync(keyPath) : undefined,
    });
  }

  private resolveTlsPath(path: string | undefined, label: string): string | undefined {
    return path ? resolveConfiguredPath(path, { label }) : undefined;
  }

  async init() {
    this.log.info(`Connecting to agent ${this.name} at ${this.baseUrl}`);
    this.stopped = false;
    this.startSse();
  }

  getSigningKeyRotationStatus() {
    if (this.edgeAdapter) return this.edgeAdapter.getSigningKeyRotationStatus();
    return this.keyRotation ? { enabled: true, ...this.keyRotation.status() } : { enabled: false };
  }

  async rotateSigningKey(action: 'rotate' | 'abort') {
    if (this.edgeAdapter) return this.edgeAdapter.rotateSigningKey(action);
    if (!this.keyRotation || this.stopped) {
      throw new Error('Managed key rotation is not enabled or the agent is stopped');
    }
    const request = createRotationRequest(this.baseUrl, this.axiosOptions, () =>
      this.getSigningAudience(),
    );
    return action === 'abort' ? this.keyRotation.abort(request) : this.keyRotation.rotate(request);
  }

  /**
   * Forward one Docker Engine API request through a standard or edge Portwing
   * connection. The exact origin-form target is preserved for Docker routing
   * and Ed25519 signature v2 verification.
   */
  async requestDockerApi(
    method: string,
    target: string,
    headers: Record<string, string> = {},
    body?: Buffer,
    options: { signal?: AbortSignal } = {},
  ): Promise<DockerApiProxyResponse> {
    if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) {
      throw new Error('Docker API request target must be an origin-form path');
    }
    const decodedPath = decodeURIComponent(new URL(target, 'http://agent.invalid').pathname);
    if (decodedPath.startsWith('/_portwing/auth/rotation')) {
      throw new Error('The key rotation namespace is reserved for credential management');
    }

    if (this.edgeAdapter) {
      let edgeBody: unknown;
      if (body && body.length > 0) {
        if (this.edgeAdapter.supportsRequestBodyStream) {
          edgeBody = body;
        } else {
          try {
            edgeBody = JSON.parse(body.toString('utf8'));
          } catch {
            throw new Error('Edge Docker API request body must be valid JSON');
          }
        }
      }
      const streaming = isStreamingDockerTarget(target);
      const hintMs = longRequestTimeoutHintMs(method, target);
      // The adapter only puts the hint on the wire (and extends its timer)
      // when the agent advertised dd:request-timeout. Streams ignore the hint.
      const edgeOptions: EdgeRequestOptions = {
        ...(hintMs === undefined || streaming ? {} : { timeoutMs: hintMs }),
        ...(options.signal ? { signal: options.signal } : {}),
      };
      const extra: [EdgeRequestOptions?] = Object.keys(edgeOptions).length > 0 ? [edgeOptions] : [];
      const response = await (streaming
        ? this.edgeAdapter.sendStreamRequest(method, target, headers, edgeBody, ...extra)
        : this.edgeAdapter.sendRequest(method, target, headers, edgeBody, ...extra));
      if (!response || typeof response !== 'object' || Array.isArray(response)) {
        throw new Error('Malformed Docker API response from edge agent');
      }
      const record = response as Record<string, unknown>;
      if (!Number.isInteger(record.statusCode)) {
        throw new Error('Malformed Docker API response status from edge agent');
      }
      return {
        statusCode: Number(record.statusCode),
        headers: normalizeDockerProxyHeaders(record.headers),
        body: decodeDockerProxyResponseBody(record),
      };
    }

    const authConfig = this.buildRequestConfig(method, target, body);
    const connectState = { connected: false };
    // Never send the hint, or wait longer for the answer, unless the agent
    // advertised dd:request-timeout in its ack.
    const hintMs = this.agentCapabilities.has(CAPABILITY_REQUEST_TIMEOUT)
      ? longRequestTimeoutHintMs(method, target)
      : undefined;
    const requestTimeoutMs =
      hintMs === undefined
        ? PORTWING_DOCKER_PROXY_INACTIVITY_TIMEOUT_MS
        : controllerTimeoutForHint(hintMs);
    const response = await axios({
      ...authConfig,
      method,
      url: `${this.baseUrl}${target}`,
      data: body,
      headers: {
        ...headers,
        ...(authConfig.headers as Record<string, string> | undefined),
        ...(hintMs === undefined
          ? {}
          : { [TIMEOUT_HINT_HEADER]: String(clampTimeoutHintMs(hintMs)) }),
      },
      responseType: 'arraybuffer',
      signal: options.signal,
      timeout: requestTimeoutMs,
      maxContentLength: MAX_DOCKER_PROXY_RESPONSE_BYTES,
      maxBodyLength: MAX_DOCKER_PROXY_RESPONSE_BYTES,
      maxRedirects: 0,
      transport: createConnectTrackingTransport(connectState, requestTimeoutMs),
      validateStatus: () => true,
    }).catch((error: unknown) => {
      if (typeof error === 'object' && error !== null) {
        (error as { requestConnected?: boolean }).requestConnected = connectState.connected;
      }
      // Our own timer fired on a connected call, hinted or not: the agent went
      // quiet (a restart, a dropped link), which says nothing about Docker.
      if (connectState.connected && (error as { code?: unknown } | null)?.code === 'ECONNABORTED') {
        throw Object.assign(
          new AgentResponseTimeoutError(`Docker request timed out after ${requestTimeoutMs}ms`),
          { requestConnected: true },
        );
      }
      throw error;
    });
    const responseHeaders = normalizeDockerProxyHeaders(response.headers);
    if (response.status === 401 || response.status === 403) {
      const reason = readPortwingReason(response);
      if (reason !== undefined) {
        this.recordAgentAuthFailure(reason);
      }
    } else if (response.status !== 429 && response.status < 500) {
      // Only a status the agent itself answers after its signature check says the
      // refusal is over. A 429 or 5xx can come from a proxy in front of the agent.
      this.clearAgentAuthFailure();
    }
    if (
      response.status === 504 &&
      responseHeaders['x-portwing-code'] === AGENT_REQUEST_TIMEOUT_CODE
    ) {
      throw new AgentRequestTimeoutError();
    }
    return {
      statusCode: response.status,
      headers: responseHeaders,
      body: normalizeDockerProxyBody(response.data),
    };
  }

  private pruneOldContainers(newContainers: Container[], watcher?: string) {
    const query: Record<string, unknown> = { agent: this.name };
    if (watcher) {
      query.watcher = watcher;
    }
    const containersInStore = storeContainer.getContainers(query);
    // Every caller prunes before handing the same list to
    // processAuthoritativeContainer(s), so the ownership gate there has not run
    // yet. Apply the same rule silently here (the ingest pass logs each
    // rejection): an id this agent may not write must not take part in the
    // keep-set, nor in the #496 replacement-identity match below, where naming
    // a foreign container would otherwise turn the removal of one of this
    // agent's own rows into a replacement.
    const ownedNewContainers = newContainers.filter(
      (container) => this.getAuthoritativeIngestRejection(container) === undefined,
    );
    const newContainerIds = new Set(ownedNewContainers.map((container) => container.id));

    const containersToRemove = containersInStore.filter(
      (containerInStore) => !newContainerIds.has(containerInStore.id),
    );

    // #496: a recreated container reappears under a fresh Docker id but keeps its name, so a
    // stale-id entry whose name is still in the authoritative list is a replacement, not a
    // removal. Flagging it lets the store retain the user's updatePolicy for the incoming doc
    // (and, as before, lets Hass keep the state topic alive across the swap). A name that is
    // genuinely gone stays unflagged so its HA discovery topics are still cleaned up.
    const newContainerIdentityKeys = new Set(
      ownedNewContainers
        .map((container) =>
          deriveContainerIdentityKey({
            ...container,
            agent: this.name,
            watcher: container.watcher || watcher,
          }),
        )
        .filter((key): key is string => key !== undefined),
    );
    const newUnscopedContainerNames = new Set(
      ownedNewContainers
        .filter((container) => !container.watcher && !watcher)
        .map((container) => container.name)
        .filter((name): name is string => typeof name === 'string' && name !== ''),
    );

    containersToRemove.forEach((c) => {
      this.log.info(`Pruning container ${c.name} (removed on Agent)`);
      this.pendingFreshStateAfterRemoteUpdate.delete(c.id);
      const identityKey = deriveContainerIdentityKey(c);
      const replacementExpected = identityKey
        ? newContainerIdentityKeys.has(identityKey)
        : typeof c.name === 'string' && newUnscopedContainerNames.has(c.name);
      if (replacementExpected) {
        storeContainer.deleteContainer(c.id, { replacementExpected: true });
        return;
      }
      // DR-115: a container missing from this report can also be moving to another
      // agent (or back to the controller's own watcher) rather than genuinely gone.
      // The Docker id survives that move even though the identity does not, so stash
      // the update policy under the id the same way DR-112's controller-side prune
      // does, and let the record that reappears under this id inherit it.
      //
      // #1280: or it is a recreate whose replacement this report does not list yet
      // (the agent holds a newly discovered container back while it settles). That
      // one comes back under a new id with the same identity, so retain the policy
      // under the identity key as well.
      storeContainer.deleteContainer(c.id, {
        identityChangeExpected: true,
        retainUpdatePolicy: true,
      });
    });
  }

  private markPendingFreshState(containerId: unknown) {
    if (typeof containerId === 'string' && containerId.length > 0) {
      this.pendingFreshStateAfterRemoteUpdate.add(containerId);
    }
  }

  private clearPendingFreshState(containerId: unknown) {
    if (typeof containerId === 'string' && containerId.length > 0) {
      this.pendingFreshStateAfterRemoteUpdate.delete(containerId);
    }
  }

  private getPendingWatcherCycleContainerKey(
    container: Pick<Container, 'id' | 'name' | 'watcher'> | undefined,
  ): string | undefined {
    if (!container || typeof container !== 'object') {
      return undefined;
    }
    if (typeof container.id === 'string' && container.id.length > 0) {
      return container.id;
    }
    if (
      typeof container.watcher === 'string' &&
      container.watcher.length > 0 &&
      typeof container.name === 'string' &&
      container.name.length > 0
    ) {
      return `${container.watcher}:${container.name}`;
    }
    return undefined;
  }

  private rememberPendingWatcherCycleReport(containerReport: ContainerReport) {
    if (!containerReport || !containerReport.container) {
      return;
    }

    const watcherName = containerReport.container?.watcher;
    if (typeof watcherName !== 'string' || watcherName.length === 0) {
      return;
    }

    const containerKey = this.getPendingWatcherCycleContainerKey(containerReport.container);
    if (!containerKey) {
      return;
    }

    const reportsForWatcher = this.pendingWatcherCycleReports.get(watcherName) ?? new Map();
    reportsForWatcher.set(containerKey, containerReport);
    this.pendingWatcherCycleReports.set(watcherName, reportsForWatcher);
  }

  private takePendingWatcherCycleReport(
    watcherName: string | undefined,
    container: Pick<Container, 'id' | 'name' | 'watcher'>,
  ): ContainerReport | undefined {
    if (typeof watcherName !== 'string' || watcherName.length === 0) {
      return undefined;
    }

    const reportsForWatcher = this.pendingWatcherCycleReports.get(watcherName);
    if (!reportsForWatcher) {
      return undefined;
    }

    const containerKey = this.getPendingWatcherCycleContainerKey(container);
    if (!containerKey) {
      return undefined;
    }

    const pendingReport = reportsForWatcher.get(containerKey);
    if (!pendingReport) {
      return undefined;
    }

    reportsForWatcher.delete(containerKey);
    if (reportsForWatcher.size === 0) {
      this.pendingWatcherCycleReports.delete(watcherName);
    }
    return pendingReport;
  }

  private clearPendingWatcherCycleReports(watcherName: string | undefined) {
    if (typeof watcherName === 'string' && watcherName.length > 0) {
      this.pendingWatcherCycleReports.delete(watcherName);
    }
  }

  private clearPendingWatcherCycleReportByContainerId(containerId: unknown) {
    if (typeof containerId !== 'string' || containerId.length === 0) {
      return;
    }

    for (const [watcherName, reportsForWatcher] of this.pendingWatcherCycleReports.entries()) {
      reportsForWatcher.delete(containerId);
      if (reportsForWatcher.size === 0) {
        this.pendingWatcherCycleReports.delete(watcherName);
      }
    }
  }

  private shouldPreserveClearedUpdateAvailable(container: Container): boolean {
    return (
      this.pendingFreshStateAfterRemoteUpdate.has(container.id) &&
      container.updateAvailable === true
    );
  }

  private async buildContainerReport(
    container: Container,
    changedOverride?: boolean,
  ): Promise<ContainerReport> {
    if (container.security?.sbom?.documents) {
      container = {
        ...container,
        security: {
          ...container.security,
          sbom: await offloadSbomDocuments({
            sbom: container.security.sbom,
            storage: getControllerSbomStorage(),
            subjectDigest: container.image?.digest?.value,
          }),
        },
      };
    }
    if (container.security?.updateSbom?.documents) {
      container = {
        ...container,
        security: {
          ...container.security,
          updateSbom: await offloadSbomDocuments({
            sbom: container.security.updateSbom,
            storage: getControllerSbomStorage(),
            subjectDigest: container.result?.digest,
          }),
        },
      };
    }
    // Spec 7.5: an agent reports what it declares. Controller overrides never flow to or
    // from agents, so any label-owned state in the payload is dropped before the store.
    container = stripAgentLabelOwnedState(container);
    container.agent = this.name;
    if (
      this.controllerDockerTransportWatchers.has(container.watcher) &&
      container.image?.registry?.url
    ) {
      container = this.applyRegistryLookupLabels(container);
      container = normalizeContainer(container);
    }
    container = this.preserveControllerDockerEnrichment(container);
    // Traditional agents own registry normalization and results. Controller-owned
    // Docker transport instead applies the controller's configured registry above.

    // Keep only a true `sensitive` marker from the agent's event emitter. A URL
    // credential arrives as '[REDACTED]' and the marker is the only record of it (#1523).
    if (container.details?.env && Array.isArray(container.details.env)) {
      container.details.env = container.details.env.map(({ key, value, sensitive }) =>
        sensitive === true ? { key, value, sensitive } : { key, value },
      );
    }

    if (this.shouldPreserveClearedUpdateAvailable(container)) {
      container = clearDetectedUpdateState(container);
    } else if (container.updateAvailable === false) {
      this.clearPendingFreshState(container.id);
    }

    // Save to store logic with Change Detection
    const existing = storeContainer.getContainer(container.id);
    if (existing && container.updatePolicyDeclarative !== undefined) {
      // The controller owns runtime overrides. Agent watcher normalization always
      // contributes an override layer (often `{}`), but that layer only reflects
      // the agent's local store and must not clear controller-set policy on ingest.
      applyUpdatePolicyOverrides(container, getUpdatePolicyOverrides(existing));
    }
    // Channel history is the controller's. An agent reports the head digest it saw; the
    // policy that decides whether to count it is the controller's stored one.
    try {
      if (container.error === undefined) {
        // A reported container follows the hold semantics (lag needs a target the agent's own
        // record cannot carry), so this never has to wait on a registry probe.
        applyChannelMaturity(container, { updatePolicy: existing?.updatePolicy, allowLag: false });
      } else if (container.result) {
        // The agent's scan failed, so it observed no head digest this cycle, and the evidence it
        // sent was counted against its own store, not the controller's.
        delete container.result.channelMaturity;
      }
    } catch (error: unknown) {
      this.log.warn(
        `Unable to record channel digest history for ${sanitizeLogParam(container.name)} (${getErrorMessage(error)})`,
      );
    }
    const containerReport = {
      container: container,
      changed: false,
    };

    if (existing) {
      containerReport.container = storeContainer.updateContainer(container, {
        labelOwned: 'declared',
      });
      // existing is the old state (from store), container is new state (from Agent)
      // But storeContainer.updateContainer returns the NEW state object with validation/methods
      // We use existing.resultChanged() to compare with the new state
      if (existing.resultChanged) {
        containerReport.changed =
          existing.resultChanged(containerReport.container) &&
          containerReport.container.updateAvailable;
      }
    } else {
      containerReport.container = storeContainer.insertContainer(container);
      containerReport.changed = true;
    }

    if (typeof changedOverride === 'boolean') {
      containerReport.changed = changedOverride;
    }

    return containerReport;
  }

  /**
   * `normalizeContainer()` (called just after this, for controller-Docker-transport
   * agents only) picks a registry provider by reading `image.registry.lookupImage` —
   * it never derives that field from labels itself. The local-watcher pipeline
   * (`container-init.ts`) does that translation for containers the controller watches
   * directly, but nothing in the agent path ever ran it, so `dd.registry.lookup.image`
   * (and its legacy alias `dd.registry.lookup.url`) silently did nothing for any
   * agent-reported container. Shares `container-init.ts`'s
   * `resolveLookupImageFromContainerLabels` (called here with no overrides — the agent
   * path has none of its own) for the label precedence
   * (`dd.registry.lookup.image` before the legacy `dd.registry.lookup.url` alias), and
   * never overwrites a value the agent already reported — checked before that shared
   * helper ever runs, since the agent path's precedence (an agent-reported lookupUrl or
   * lookupImage beats the label) differs from `container-init.ts`'s own call site.
   */
  private applyRegistryLookupLabels(container: Container): Container {
    if (container.image.registry.lookupImage || container.image.registry.lookupUrl) {
      return container;
    }
    const labels = container.labels ?? {};
    const lookupImage = resolveLookupImageFromContainerLabels(labels, {});
    if (!lookupImage) {
      return container;
    }
    return {
      ...container,
      image: {
        ...container.image,
        registry: {
          ...container.image.registry,
          lookupImage,
        },
      },
    };
  }

  private preserveControllerDockerEnrichment(container: Container): Container {
    if (!this.controllerDockerTransportWatchers.has(container.watcher)) {
      return container;
    }
    const existing = storeContainer.getContainer(container.id);
    if (!existing) {
      return container;
    }

    const imageChanged = Boolean(
      container.image &&
        existing.image &&
        (container.image.id !== existing.image.id ||
          container.image.name !== existing.image.name ||
          container.image.tag.value !== existing.image.tag.value ||
          container.image.registry.url !== existing.image.registry.url),
    );
    const controllerOwnedFields: (keyof Container)[] = [
      'result',
      'error',
      'updateAvailable',
      'updateKind',
      'updateDetectedAt',
      'firstSeenAt',
      'maturityGatePendingSince',
      'updateAge',
      'updateMaturityLevel',
      'updateEligibility',
      'updatePolicy',
      'updatePolicyDeclarative',
      'updatePolicyOverrides',
      'updatePolicySources',
      'security',
      'updateRollback',
      'updateOperation',
      'sourceRepo',
      'currentReleaseNotes',
      'tagPinned',
      'tagPinGated',
    ];
    const merged = { ...container } as unknown as Record<string, unknown>;
    const existingRecord = existing as unknown as Record<string, unknown>;
    for (const field of controllerOwnedFields) {
      if (Object.hasOwn(existingRecord, field)) {
        merged[field] = existingRecord[field];
      }
    }
    // `image.digest.watch` is derived from the `dd.watch.digest` label by the
    // controller's own bridged Docker watcher (AgentWatcher's
    // PortwingDockerBridge), never by Portwing itself — Portwing hardcodes
    // `image.digest.watch` to false on every report of its own "live runtime
    // state" since it does not do digest watching. Nothing else in this merge
    // restores it (the field lives on `image`, which isn't in
    // `controllerOwnedFields`), so without this, a later Portwing report
    // wholesale-replaces the store's `image` and silently turns digest
    // watching back off (DR-38).
    // The availability getter needs the running digest as well as the result.
    // Reuse those facts only while the complete image reference still matches.
    if (existing.image?.digest) {
      const mergedImage = merged.image as Container['image'] | undefined;
      if (mergedImage) {
        merged.image = {
          ...mergedImage,
          digest: {
            ...mergedImage.digest,
            ...(imageChanged ? {} : existing.image.digest),
            watch: existing.image.digest.watch,
          },
        };
      }
    }
    const enriched = merged as unknown as Container;
    return imageChanged ? clearDetectedUpdateState(enriched) : enriched;
  }

  private setControllerDockerTransportWatchers(descriptors: AgentComponentDescriptor[]): void {
    this.inventory.invalidate();
    this.inventoryRefreshWatchers.clear();
    this.controllerDockerTransportWatchers.clear();
    for (const descriptor of descriptors) {
      if (descriptor.type === 'docker' && descriptor.metadata?.inventoryRefreshSupported === true)
        this.inventoryRefreshWatchers.add(
          watcherSnapshotCacheKey(descriptor.type, descriptor.name),
        );
      if (isControllerDockerTransportWatcher(descriptor)) {
        this.controllerDockerTransportWatchers.add(descriptor.name);
      }
    }
  }

  /**
   * Ownership gate for the bulk/authoritative ingestion funnel
   * (`processAuthoritativeContainer`), which every full-inventory and
   * snapshot path reaches with no other check in between: handshake,
   * watcher-snapshot fallback, on-demand watch/watchContainer, and edge
   * container sync. Without this, any of those paths can report an id
   * already owned by another agent, or an id one of the controller's own
   * watchers is running, and have `buildContainerReport`'s unconditional
   * `container.agent = this.name` stamp reassign it.
   *
   * Carries the first two of `canMutateContainer`'s three checks (no
   * existing record for an id one of the controller's own watchers is
   * currently enumerating, and an existing record owned by a different
   * agent) but deliberately NOT its third (rejecting a `watcher` mismatch
   * against the stored record). Bulk ingestion is exactly how a legitimate watcher rename
   * propagates (an operator renaming a `DD_WATCHER_<NAME>_SOCKET` key), and
   * rejecting on watcher mismatch here would refuse every subsequent
   * report for that container id forever: `pruneOldContainers` keys on
   * container id, which a rename doesn't change, so the record is never
   * pruned and never retried. Updates would just stop landing with no
   * error surfaced.
   *
   * Returns the reason a container may not be ingested, or undefined when it
   * may. Two consumers: `canIngestAuthoritativeContainer`, which logs the
   * reason and drops the container, and `pruneOldContainers`, which runs
   * before ingestion and needs the same rule without a second log line.
   */
  private getAuthoritativeIngestRejection(container: Container): string | undefined {
    const containerId = container.id;
    if (typeof containerId !== 'string' || containerId.length === 0) {
      return `Ignoring authoritative container ingest without an id from agent ${this.name}`;
    }

    const conflict = this.getContainerIdOwnershipConflict(containerId);
    if (conflict?.kind === 'controller-watcher') {
      return `Ignoring authoritative container ingest for ${sanitizeLogParam(containerId)} from agent ${this.name}: the controller's own watcher ${sanitizeLogParam(conflict.watcherId)} is currently running that container id`;
    }
    if (conflict?.kind === 'owned') {
      return `Ignoring authoritative container ingest for ${sanitizeLogParam(containerId)} from agent ${this.name}: container is owned by ${sanitizeLogParam(conflict.owner)}`;
    }
    return undefined;
  }

  /**
   * Decide whether a container id belongs to something other than this agent.
   * Shared by bulk ingestion and by lifecycle events, so an agent can neither
   * claim nor write update state for a container it does not own.
   */
  private getContainerIdOwnershipConflict(
    containerId: string,
  ):
    | { kind: 'controller-watcher'; watcherId: string }
    | { kind: 'owned'; owner: string }
    | undefined {
    const existing = storeContainer.getContainer(containerId);
    if (!existing) {
      // No store row yet, so ownership has to be decided on evidence outside
      // the store. An agent could otherwise pre-insert a container id that
      // lives on the controller's host before the controller's own watch
      // cycle writes the real record (the discovery settle window is 30s
      // wide), claim it via `buildContainerReport`'s `container.agent` stamp,
      // and redirect every later lifecycle action on that container to
      // itself, because `isTriggerCompatibleWithContainer` in
      // `api/docker-trigger.ts` routes purely on the stored `agent` field.
      // The evidence is the id, not the watcher name: the controller's
      // default watcher and an agent following the quickstart are both
      // called `local`, so a name check refused every genuine agent
      // container instead (DR-106).
      const claimingWatcherId = findControllerLocalWatcherClaimingContainerId(containerId);
      return claimingWatcherId
        ? { kind: 'controller-watcher', watcherId: claimingWatcherId }
        : undefined;
    }
    if (existing.agent !== this.name) {
      return { kind: 'owned', owner: existing.agent ?? 'controller' };
    }
    return undefined;
  }

  /**
   * Lifecycle events (update-operation-changed, update-applied, update-failed,
   * batch-update-completed) feed the controller's shared operation store, which
   * the duplicate-update guard and the UI read by container id. An agent may
   * only name containers it owns: an id the store files under another agent or
   * the controller, or one of the controller's own watchers is running, drops
   * the whole event instead of writing a record against that workload.
   */
  private referencesForeignContainer(
    eventName: string,
    containerIds: Array<string | undefined>,
  ): boolean {
    for (const containerId of containerIds) {
      if (typeof containerId !== 'string' || containerId.length === 0) {
        continue;
      }
      const conflict = this.getContainerIdOwnershipConflict(containerId);
      if (conflict) {
        const holder =
          conflict.kind === 'owned'
            ? `owned by ${sanitizeLogParam(conflict.owner)}`
            : `currently run by the controller's own watcher ${sanitizeLogParam(conflict.watcherId)}`;
        this.log.warn(
          `Ignoring ${eventName} from agent ${this.name}: container ${sanitizeLogParam(containerId)} is ${holder}`,
        );
        return true;
      }
    }
    return false;
  }

  /**
   * Resolve the container an agent's update lifecycle event names to one of
   * the containers filed under that agent, and bind any snapshot it carries to
   * the same workload. The controller's notification handlers otherwise look a
   * name up across the whole store (an id or `watcher_name`, whichever agent
   * holds it), and trust the forwarded snapshot's name for the recently-applied
   * suppression keys, so an unresolved name or a snapshot for a different
   * workload would let an agent evict buffered updates, clear notification
   * history, suppress or spoof notifications for another agent's or the
   * controller's own container. The returned container is what gets forwarded
   * or attached to the operation row. Undefined means the event is dropped.
   *
   * The reference workload is the one in the store under this agent, or, for
   * an operation the agent already owns, the snapshot that row carries. A
   * snapshot has to match it by id or `watcher_name` (the name survives a
   * recreate, the id does not). With no reference at all (a recreate whose
   * removed/added events have not both landed, #385) the snapshot has to name
   * itself and must not share its `watcher_name` with a container the store
   * files under another agent or the controller.
   */
  private resolveReportedContainer(
    eventName: string,
    containerName: string,
    {
      snapshot,
      operation,
      stored: storedForOperation,
    }: {
      snapshot?: Record<string, unknown>;
      operation?: { container?: unknown };
      stored?: Container;
    } = {},
  ): Container | undefined {
    const owned = storeContainer.getContainers({ agent: this.name });
    const stored =
      storedForOperation ??
      owned.find((candidate) => candidate.id === containerName) ??
      owned.find((candidate) => fullName(candidate) === containerName);
    const reference = stored ?? (operation?.container as Container | undefined);

    let resolved: Container | undefined;
    if (snapshot === undefined) {
      resolved = reference;
    } else {
      const scoped = this.scopeReportedContainerSnapshot(snapshot);
      const scopedFullName = fullName(scoped);
      if (reference) {
        resolved =
          scoped.id === reference.id || scopedFullName === fullName(reference) ? scoped : undefined;
      } else {
        const namesItself = [scoped.id, scopedFullName, scoped.name].includes(containerName);
        const sharesNameWithForeign = storeContainer
          .getContainers()
          .some(
            (candidate) => candidate.agent !== this.name && fullName(candidate) === scopedFullName,
          );
        resolved = namesItself && !sharesNameWithForeign ? scoped : undefined;
      }
    }
    if (!resolved) {
      this.log.warn(
        `Ignoring ${eventName} from agent ${this.name}: ${sanitizeLogParam(containerName)} is not one of its containers`,
      );
    }
    return resolved;
  }

  private canIngestAuthoritativeContainer(container: Container): boolean {
    const rejection = this.getAuthoritativeIngestRejection(container);
    if (rejection) {
      this.log.warn(rejection);
      return false;
    }
    return true;
  }

  private async processAuthoritativeContainer(
    container: Container,
  ): Promise<ContainerReport | undefined> {
    if (!this.canIngestAuthoritativeContainer(container)) {
      return undefined;
    }
    this.clearPendingFreshState(container.id);
    return this.processContainer(container);
  }

  private async processAuthoritativeContainers(
    containers: Container[],
  ): Promise<ContainerReport[]> {
    const containerReports: ContainerReport[] = [];
    for (const container of containers) {
      try {
        const containerReport = await this.processAuthoritativeContainer(container);
        if (containerReport) {
          containerReports.push(containerReport);
        }
      } catch (error: unknown) {
        this.log.error(
          `Failed to process authoritative container ${sanitizeLogParam(container.id)} (${sanitizeLogParam(getErrorMessage(error))})`,
        );
      }
    }
    if (containers.length > 0 && containerReports.length === 0) {
      this.log.warn(
        `All ${containers.length} authoritative container(s) failed to process; no containers from this batch reached the store`,
      );
    }
    await emitContainerReports(containerReports);
    return containerReports;
  }

  private async registerAgentComponents(
    kind: 'watcher' | 'trigger',
    remoteComponents: AgentComponentDescriptor[],
    isOwnerValid?: () => boolean,
  ) {
    for (const remoteComponent of remoteComponents) {
      if (isOwnerValid && !isOwnerValid()) return;
      this.log.debug(`Registering agent ${kind} ${remoteComponent.type}.${remoteComponent.name}`);
      await registry.registerComponent({
        kind,
        provider: remoteComponent.type,
        name: remoteComponent.name,
        configuration: remoteComponent.configuration,
        componentPath: 'agent/components',
        agent: this.name,
        isOwnerValid,
      });

      if (isOwnerValid && !isOwnerValid()) return;
      if (kind === 'watcher' && isControllerDockerTransportWatcher(remoteComponent)) {
        await registry.registerComponent({
          kind: 'trigger',
          provider: 'docker',
          name: 'update',
          configuration: {
            transport: 'docker-api',
            execution: 'controller',
            events: 'portwing',
            watcher: remoteComponent.name,
          },
          componentPath: 'agent/components',
          agent: this.name,
          isOwnerValid,
        });
      }
    }
  }

  private async registerAgentWatchersTransactional(
    watchers: AgentComponentDescriptor[],
    isOwnerValid?: () => boolean,
  ): Promise<void> {
    try {
      await this.registerAgentComponents('watcher', watchers, isOwnerValid);
    } catch (registrationError: unknown) {
      if (isOwnerValid && !isOwnerValid()) throw registrationError;
      try {
        // A controller-transport watcher starts a cron and loopback bridge
        // before its synthetic Docker trigger is registered. Tear down every
        // component from this attempt if any later registration step fails.
        await registry.deregisterAgentComponents(this.name);
      } catch (cleanupError: unknown) {
        this.log.warn(
          `Failed to roll back components after watcher registration error (${getErrorMessage(cleanupError)})`,
        );
      }
      throw registrationError;
    }
  }

  async handshake(): Promise<void> {
    const connection = this.operationReads;
    if (this.handshakeInProgress) {
      if (this.handshakeInProgress.connection === connection) {
        return this.handshakeInProgress.promise;
      }
      // Let the old handshake finish touching registry state before the replacement starts.
      await this.handshakeInProgress.promise.catch(() => undefined);
      if (!connection.abort.signal.aborted) {
        await this.handshake();
      }
      return;
    }
    const promise = this._doHandshake(connection).finally(() => {
      this.handshakeInProgress = undefined;
    });
    this.handshakeInProgress = { connection, promise };
    return promise;
  }

  private async _doHandshake(connection: AgentOperationReads) {
    // A reconnect is a fresh capability negotiation. Do not let a failed or
    // removed watcher descriptor leave the previous connection's ownership
    // contract active while the new inventory/components are fetched.
    this.setControllerDockerTransportWatchers([]);
    const wasConnected = this.isConnected;
    const reconnected = this.hasConnectedOnce;
    const response = await axios.get<Container[]>(
      `${this.baseUrl}/api/containers`,
      this.buildRequestConfig('GET', '/api/containers'),
    );
    if (connection.abort.signal.aborted) {
      return;
    }
    const containers = response.data;
    if (!Array.isArray(containers)) {
      this.log.warn(
        `Handshake for agent ${sanitizeLogParam(this.name)} received a non-array /api/containers body (${typeof containers}); aborting before deregistering triggers`,
      );
      throw new Error(
        `Handshake failed for agent ${this.name}: /api/containers returned ${typeof containers}, expected an array`,
      );
    }
    this.log.info(`Handshake successful. Received ${containers.length} containers.`);

    // isRegisteringComponents is true for the entire deregister → re-register
    // span below, including the container-inventory apply that happens
    // between watcher and trigger registration. The `finally` guarantees it
    // reverts to false whether registration succeeds or this method throws.
    this.isRegisteringComponents = true;
    try {
      // Unregister existing components for this agent
      await registry.deregisterAgentComponents(this.name);

      // Fetch and register watchers
      try {
        const responseWatchers = await axios.get<AgentComponentDescriptor[]>(
          `${this.baseUrl}/api/watchers`,
          this.buildRequestConfig('GET', '/api/watchers'),
        );
        await this.registerAgentWatchersTransactional(responseWatchers.data);
        // Only transfer update-enrichment ownership after every controller-side
        // watcher/delegate has registered successfully.
        this.setControllerDockerTransportWatchers(responseWatchers.data);
        this.seedWatcherSnapshotCacheFromHandshake(responseWatchers.data);
      } catch (error: unknown) {
        this.log.warn(`Failed to fetch/register watchers: ${getErrorMessage(error)}`);
      }

      // Prune (and, for a same-identity replacement, stash the retained update
      // policy) before applying the incoming inventory. deleteContainer(...,
      // {replacementExpected: true}) stashes updatePolicy keyed by identity
      // (agent::watcher::name); insertContainer() consumes that stash as its
      // first action. Running the insert first — as this used to — leaves
      // nothing to consume, so a recreated agent-owned container silently
      // lost its maturity policy on every restart-driven replacement.
      //
      // A zero-container handshake is ambiguous: it could mean the agent has
      // no running containers, or its in-memory store is fresh-empty after a
      // restart while docker still has running containers. Defer the prune
      // until the first authoritative watcher snapshot arrives — that path is
      // unambiguous because the snapshot is only emitted after a successful
      // enumeration with no enrichment errors (#362, #386 / d02080ae).
      // Pruning here would wipe last-known state for an agent that's about to
      // re-populate it in seconds via its first watch cycle.
      if (containers.length > 0) {
        this.pruneOldContainers(containers);
      } else if (this.hasConnectedOnce) {
        this.log.warn(
          'Handshake returned 0 containers; preserving last-known state until the first watch cycle completes',
        );
      }
      // Apply inventory only after watcher registration. Controller-transport
      // descriptors change which fields are authoritative: Portwing owns live
      // runtime state, while Drydock's native watcher owns update enrichment.
      await this.processAuthoritativeContainers(containers);

      // Fetch and register triggers
      try {
        const responseTriggers = await axios.get<AgentComponentDescriptor[]>(
          `${this.baseUrl}/api/triggers`,
          this.buildRequestConfig('GET', '/api/triggers'),
        );
        await this.registerAgentComponents('trigger', responseTriggers.data);
      } catch (error: unknown) {
        this.log.warn(`Failed to fetch/register triggers: ${getErrorMessage(error)}`);
      }
    } finally {
      this.isRegisteringComponents = false;
    }

    if (connection.abort.signal.aborted) {
      return;
    }
    this.isConnected = true;
    this.hasConnectedOnce = true;
    if (!wasConnected) {
      void emitAgentConnected({
        agentName: this.name,
        reconnected,
      }).catch((error: unknown) => {
        this.log.debug(`Failed to emit agent connected event (${getErrorMessage(error)})`);
      });
      if (!this.isPortwing) {
        checkAgentVersion(this.name, this.info.version);
      }
    }
    if (!wasConnected && !this.isPortwing) {
      void this.resyncInFlightOperations();
    }
    await this.recoverControllerRollbacks(() => !connection.abort.signal.aborted);
  }

  async recoverControllerRollbacks(isCurrent: () => boolean): Promise<void> {
    if (this.controllerDockerTransportWatchers.size > 0 && isCurrent()) {
      await recoverAgentNativeRollbacks(
        this.name,
        this.controllerDockerTransportWatchers,
        isCurrent,
      );
    }
  }

  /** Start one reconciliation pass after the traditional agent's handshake. */
  async resyncInFlightOperations(): Promise<void> {
    const reads = this.operationReads;
    for (const id of listInFlightRemoteOperationIds(this.name)) {
      reads.pending.set(id, { remoteId: id });
    }
    const prefix = `agent-${this.name}-`;
    for (const operation of updateOperationStore.listAgentOperations(this.name)) {
      if (this.isAgentOperationOwned(operation, operation.containerName)) {
        const legacyId = operation.id.startsWith(prefix)
          ? operation.id.slice(prefix.length)
          : operation.id;
        reads.pending.set(operation.id, { remoteId: operation.agentOperationId ?? legacyId });
      }
    }
    await this.readAgentOperations(reads);
  }

  private async readAgentOperations(reads: AgentOperationReads): Promise<void> {
    if (reads.running || reads.timer || reads.abort.signal.aborted) {
      return;
    }
    reads.running = true;
    // Snapshot the pass. Reads queued during it and still-active replies go into the next pass.
    const entries = [...reads.pending];
    reads.pending.clear();
    try {
      for (const [id, { remoteId, polling = false }] of entries) {
        if (reads.abort.signal.aborted) {
          break;
        }
        if (await this.readAgentOperation(id, remoteId, reads.abort.signal, polling)) {
          reads.pending.set(id, { remoteId, polling: true });
        }
      }
    } finally {
      reads.running = false;
      if (reads.pending.size > 0 && !reads.abort.signal.aborted) {
        reads.timer = setTimeout(() => {
          reads.timer = undefined;
          void this.readAgentOperations(reads);
        }, AGENT_OPERATION_POLL_INTERVAL_MS);
        reads.timer.unref();
      }
    }
  }

  private async readAgentOperation(
    id: string,
    remoteId: string,
    signal: AbortSignal,
    polling: boolean,
  ) {
    const before = updateOperationStore.getOperationById(id);
    if (
      !before ||
      before.cancelRequested ||
      (!isActiveContainerUpdateOperationStatus(before.status) && !before.agentOperationId)
    ) {
      return false;
    }
    try {
      const target = `/api/operations/${encodeURIComponent(remoteId)}`;
      const response = await axios.get<unknown>(`${this.baseUrl}${target}`, {
        ...this.buildRequestConfig('GET', target),
        signal,
      });
      if (signal.aborted) {
        return false;
      }
      return this.applyExpectedAgentOperation(response.data, before, remoteId);
    } catch (error: unknown) {
      if (signal.aborted) {
        return false;
      }
      if (getErrorStatusCode(error) === 404) {
        updateOperationStore.noteUnconfirmedAgentOperation(
          id,
          `Agent ${this.name} has no record of this operation`,
        );
        this.log.warn(
          `Agent ${sanitizeLogParam(this.name)} no longer knows operation ${sanitizeLogParam(remoteId)}; its outcome stays unconfirmed`,
        );
        return false;
      }
      // Retried within the existing TTL, so only the first failure is worth a warning.
      this.log[polling ? 'debug' : 'warn'](
        `Could not resync operation ${sanitizeLogParam(remoteId)} from agent ${sanitizeLogParam(this.name)}: ${getErrorMessage(error)}`,
      );
      return (
        Date.now() - Date.parse(before.updatedAt) <
        updateOperationStore.getUpdateOperationActiveTtlMs()
      );
    }
  }

  private applyExpectedAgentOperation(
    data: unknown,
    before: StoredOperation,
    remoteId: string,
  ): boolean {
    const payload = this.parseAgentUpdateOperationChangedPayload(data);
    const existing = updateOperationStore.getOperationById(before.id);
    if (!payload || !existing) {
      return false;
    }
    if (payload.operationId !== remoteId || existing.cancelRequested) {
      return false;
    }
    if (
      !this.isAgentOperationOwned(existing, payload.containerName) ||
      this.resolveAgentOperationId(remoteId, payload.containerName) !== before.id
    ) {
      return false;
    }
    if (
      existing.triggerName &&
      payload.triggerName &&
      existing.triggerName !== payload.triggerName
    ) {
      return false;
    }
    if (
      this.referencesForeignContainer('agent operation response', [
        payload.containerId,
        payload.newContainerId,
        toOptionalString(payload.container?.id),
      ])
    ) {
      return false;
    }
    const active = isActiveContainerUpdateOperationStatus(payload.status);
    // A request can return an active snapshot taken before an SSE change.
    if (!active || isDeepStrictEqual(existing, before)) {
      this.applyAgentUpdateOperationChanged(payload);
    }
    return (
      active &&
      (isActiveContainerUpdateOperationStatus(existing.status) ||
        Boolean(existing.agentOperationId))
    );
  }

  async processContainer(container: Container): Promise<ContainerReport> {
    const containerReport = await this.buildContainerReport(container);

    await maybeEmitMaturityGateCleared(containerReport.container);
    // Emit report so Triggers can fire if changed
    await emitContainerReport(containerReport);
    return containerReport;
  }

  private clearStableConnectionTimer() {
    if (this.stableConnectionTimer) {
      clearTimeout(this.stableConnectionTimer);
      this.stableConnectionTimer = null;
    }
  }

  private clearSseIdleTimer() {
    if (this.sseIdleTimer) {
      clearTimeout(this.sseIdleTimer);
      this.sseIdleTimer = null;
    }
  }

  stop() {
    this.inventory.invalidate();
    this.clearSseIdleTimer();
    this.stopped = true;
    this.operationReads.stop();
    const activeSseStream = this.activeSseStream;
    this.activeSseStream = undefined;
    activeSseStream?.destroy?.();
    this.clearStableConnectionTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    clearTimeout(this.statsChangedTimer);
    this.statsChangedTimer = undefined;
    this.portwingStateAlerts?.dispose();
    this.portwingStateAlerts = undefined;
  }

  private scheduleStatsChanged(): void {
    if (this.statsChangedTimer !== undefined) {
      // A pending emit already covers this change; skip scheduling a duplicate.
      return;
    }
    const timer = setTimeout(() => {
      this.statsChangedTimer = undefined;
      void emitAgentStatsChanged({ agentName: this.name }).catch((error: unknown) => {
        this.log.debug(`Failed to emit agent stats changed event (${getErrorMessage(error)})`);
      });
    }, AGENT_STATS_CHANGED_DEBOUNCE_MS);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.statsChangedTimer = timer;
  }

  private getNextReconnectDelayMs(): number {
    const nextDelay = Math.min(
      INITIAL_SSE_RECONNECT_DELAY_MS * 2 ** this.reconnectAttempts,
      MAX_SSE_RECONNECT_DELAY_MS,
    );
    this.reconnectAttempts += 1;
    return nextDelay;
  }

  scheduleReconnect(delay?: number) {
    this.clearStableConnectionTimer();
    this.clearSseIdleTimer();
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    this.operationReads.stop();
    this.operationReads = new AgentOperationReads();
    const reconnectDelay = delay ?? this.getNextReconnectDelayMs();
    this.inventory.invalidate();
    const wasConnected = this.isConnected;
    this.isConnected = false;
    // A disconnect is never a "still registering" state — it's a hard loss of
    // the agent. Reset unconditionally so a disconnect that races a still-running
    // _doHandshake() cannot leave eligibility softened after the connection drops.
    this.isRegisteringComponents = false;
    if (wasConnected) {
      void emitAgentDisconnected({
        agentName: this.name,
        reason: 'SSE connection lost',
      }).catch((error: unknown) => {
        this.log.debug(`Failed to emit agent disconnected event (${getErrorMessage(error)})`);
      });
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.startSse();
    }, reconnectDelay);
  }

  private async parseSseLine(line: string) {
    if (!line.startsWith('data: ')) {
      return;
    }
    try {
      const payload = JSON.parse(line.substring(6)) as AgentSsePayload;
      if (payload.type && payload.data) {
        try {
          await this.handleEvent(payload.type as string, payload.data);
        } catch (error: unknown) {
          this.log.error(
            `Error handling SSE event ${sanitizeLogParam(String(payload.type))} (${getErrorMessage(error)})`,
          );
        }
      }
    } catch (error: unknown) {
      this.log.warn(`Error parsing SSE data: ${getErrorMessage(error)}`);
    }
  }

  private async processSseBuffer(buffer: string): Promise<string> {
    const messages = buffer.split('\n\n');
    // The last element is either empty (if buffer ended with \n\n) or incomplete
    const remainder = messages.pop() || '';

    for (const message of messages) {
      for (const line of message.split('\n')) {
        await this.parseSseLine(line);
      }
    }
    return remainder;
  }

  private attachStreamHandlers(stream: NodeJS.EventEmitter & { destroy?: () => void }) {
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let queuedBytes = 0;
    let sseProcessing = Promise.resolve();
    // Armed by the first heartbeat on this stream, so agents that predate the
    // heartbeat (and never send one) are never torn down for being quiet.
    let watchdogArmed = false;
    // Trailing partial line of the previous chunks, so a heartbeat split across
    // chunks is still seen as one whole line.
    let partialLine = '';

    const containsHeartbeatLine = (decoded: string): boolean => {
      const lines = (partialLine + decoded).split('\n');
      const lastLine = lines.pop() as string;
      partialLine = lastLine.slice(0, SSE_PARTIAL_LINE_KEEP_CHARS);
      return lines.some((line) => line.replace(/\r$/, '') === SSE_HEARTBEAT_LINE);
    };

    const resetIdleTimer = () => {
      this.clearSseIdleTimer();
      const timer = setTimeout(() => {
        this.sseIdleTimer = null;
        // Every path that retires this stream clears the timer first, so a
        // firing timer always belongs to the active stream.
        this.activeSseStream = undefined;
        this.log.warn(
          `No SSE data from agent ${sanitizeLogParam(this.name)} for ${AGENT_SSE_IDLE_TIMEOUT_MS / 1000}s; treating the connection as dead. Reconnecting...`,
        );
        stream.destroy?.();
        this.scheduleReconnect();
      }, AGENT_SSE_IDLE_TIMEOUT_MS);
      timer.unref();
      this.sseIdleTimer = timer;
    };

    const failForBufferOverflow = () => {
      this.activeSseStream = undefined;
      this.clearSseIdleTimer();
      stream.destroy?.();
      this.log.error(
        `SSE event buffer exceeded the ${MAX_SSE_EVENT_BUFFER_BYTES}-byte limit. Reconnecting...`,
      );
      this.scheduleReconnect();
    };

    stream.on('data', (chunk: Buffer) => {
      if (this.stopped || this.activeSseStream !== stream) {
        return;
      }
      // Heartbeats and events both count as a sign of life. In memory only, so
      // nothing is emitted or stored per heartbeat.
      this.info.lastSeen = new Date().toISOString();
      const decodedChunk = decoder.write(chunk);
      if (!decodedChunk) {
        return;
      }
      if (!watchdogArmed && containsHeartbeatLine(decodedChunk)) {
        watchdogArmed = true;
      }
      if (watchdogArmed) {
        resetIdleTimer();
      }
      const decodedBytes = Buffer.byteLength(decodedChunk, 'utf8');
      if (
        Buffer.byteLength(buffer, 'utf8') + queuedBytes + decodedBytes >
        MAX_SSE_EVENT_BUFFER_BYTES
      ) {
        failForBufferOverflow();
        return;
      }
      queuedBytes += decodedBytes;

      sseProcessing = sseProcessing
        .then(async () => {
          queuedBytes = Math.max(0, queuedBytes - decodedBytes);
          if (this.stopped || this.activeSseStream !== stream) {
            return;
          }
          buffer += decodedChunk;
          buffer = await this.processSseBuffer(buffer);
        })
        .catch((error: unknown) => {
          this.log.error(`SSE data processing failed: ${getErrorMessage(error)}`);
        });
    });
    stream.on('error', (e: Error) => {
      if (this.activeSseStream !== stream) {
        return;
      }
      this.activeSseStream = undefined;
      this.log.error(`SSE Connection failed: ${e.message}`);
      this.scheduleReconnect();
    });
    stream.on('end', () => {
      if (this.activeSseStream !== stream) {
        return;
      }
      this.activeSseStream = undefined;
      this.log.warn('SSE stream ended. Reconnecting...');
      this.scheduleReconnect();
    });
  }

  startSse() {
    if (this.keyRotation?.hasPending) {
      if (!this.rotationRecovery) {
        this.rotationRecovery = this.rotateSigningKey('rotate')
          .then(() => undefined)
          .catch(() => {
            this.log.warn('Managed signing key rotation is pending recovery');
          })
          .finally(() => {
            this.rotationRecovery = undefined;
            this.openSse();
          });
      }
      return;
    }
    this.openSse();
  }

  private openSse() {
    if (this.stopped) {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.shouldCheckAudience()) {
      // resolveAudience() never rejects, so the stream always opens afterwards.
      void this.resolveAudience().then(() => this.connectSse());
      return;
    }
    this.connectSse();
  }

  private connectSse() {
    if (this.stopped) {
      return;
    }
    let authConfig: AxiosRequestConfig;
    try {
      authConfig = this.buildAuthenticatedRequestConfig('GET', '/api/events');
    } catch (error: unknown) {
      this.log.error(`SSE Connection not opened: ${getErrorMessage(error)}`);
      this.scheduleReconnect();
      return;
    }
    axios({
      method: 'get',
      url: `${this.baseUrl}/api/events`,
      responseType: 'stream',
      ...authConfig,
    })
      .then((response) => {
        if (this.stopped) {
          response.data?.destroy?.();
          return;
        }
        this.clearAgentAuthFailure();
        // Reset the backoff only after the stream stays open long enough to be
        // considered healthy. A stream that returns 200 then ends immediately
        // must not reset the backoff, or reconnects loop at a flat 1s (#362).
        this.stableConnectionTimer = setTimeout(() => {
          this.stableConnectionTimer = null;
          this.reconnectAttempts = 0;
        }, SSE_STABLE_CONNECTION_MS);
        this.activeSseStream = response.data;
        this.attachStreamHandlers(response.data);
      })
      .catch((error: unknown) => {
        this.log.error(`SSE Connection failed: ${this.describeFailure(error)}. Retrying...`);
        this.scheduleReconnect();
      });
  }

  private buildRuntimeInfoFromAck(data: unknown): AgentClientRuntimeInfo {
    const runtimeData = data as AgentRuntimeAckPayload;
    // An agent on an older image reports its full build (an rc) as `version` and
    // no `build`, so derive the base version and build from whichever it sent.
    const reportedBuild =
      typeof runtimeData?.build === 'string' && runtimeData.build ? runtimeData.build : undefined;
    const reportedVersion =
      typeof runtimeData?.version === 'string' && runtimeData.version
        ? runtimeData.version
        : undefined;
    const identitySource = reportedBuild ?? reportedVersion;
    const identity =
      identitySource === undefined ? undefined : deriveVersionIdentity(identitySource);
    return {
      ...this.info,
      version: identity?.version ?? this.info.version,
      // Never carried over from a previous ack: an agent that reports neither
      // a build nor a version must not inherit the one its predecessor reported.
      build: identity?.build,
      os: typeof runtimeData?.os === 'string' ? runtimeData.os : this.info.os,
      arch: typeof runtimeData?.arch === 'string' ? runtimeData.arch : this.info.arch,
      cpus: Number.isFinite(runtimeData?.cpus) ? Number(runtimeData.cpus) : this.info.cpus,
      memoryGb: Number.isFinite(runtimeData?.memoryGb)
        ? Number(runtimeData.memoryGb)
        : this.info.memoryGb,
      uptimeSeconds: Number.isFinite(runtimeData?.uptimeSeconds)
        ? Number(runtimeData.uptimeSeconds)
        : this.info.uptimeSeconds,
      lastSeen:
        typeof runtimeData?.lastSeen === 'string' && runtimeData.lastSeen
          ? runtimeData.lastSeen
          : new Date().toISOString(),
      logLevel:
        typeof runtimeData?.logLevel === 'string' && runtimeData.logLevel
          ? runtimeData.logLevel
          : this.info.logLevel,
      pollInterval:
        typeof runtimeData?.pollInterval === 'string' && runtimeData.pollInterval
          ? runtimeData.pollInterval
          : this.info.pollInterval,
    };
  }

  /**
   * Whether this agent is a Portwing agent rather than a Drydock agent: an edge
   * connection, ed25519 request signing, or a controller-Docker-transport watcher.
   * Portwing versions on their own line, so Drydock's minimum-version checks and
   * Drydock-only agent routes (env reveal, agent log entries) do not apply.
   */
  get isPortwing(): boolean {
    return (
      this.edgeAdapter !== undefined ||
      this.config.authmode === 'ed25519' ||
      this.controllerDockerTransportWatchers.size > 0
    );
  }

  get warnings(): AgentWarning[] {
    return this.isPortwing ? [] : getAgentWarnings(this.info);
  }

  private handleAckEvent(data: unknown) {
    this.info = this.buildRuntimeInfoFromAck(data);
    const ackData = data as AgentRuntimeAckPayload;
    this.agentCapabilities = new Set(
      Array.isArray(ackData.capabilities)
        ? ackData.capabilities.filter((value): value is string => typeof value === 'string')
        : [],
    );
    const { build } = this.info;
    const buildSuffix = build && build !== ackData.version ? `, build: ${build}` : '';
    this.log.info(`Agent ${this.name} connected (version: ${ackData.version}${buildSuffix})`);
    if (this.warnings.includes('hook-labels-trusted')) {
      this.log.warn(
        `Agent ${this.name} runs ${build ?? this.info.version}; image-baked lifecycle hook labels are still trusted there. Upgrade it to 1.7.0 or later.`,
      );
    }
    void this.handshake().catch((error: unknown) => {
      this.log.error(`Handshake failed after dd:ack: ${this.describeFailure(error)}`);
    });
  }

  private canMutateContainer(data: unknown, operation: 'upsert' | 'remove'): data is Container {
    if (!data || typeof data !== 'object') {
      this.log.warn(`Ignoring invalid container ${operation} event from agent ${this.name}`);
      return false;
    }

    const candidate = data as Partial<Pick<Container, 'id' | 'watcher'>>;
    if (typeof candidate.id !== 'string' || candidate.id.length === 0) {
      this.log.warn(`Ignoring container ${operation} event without an id from agent ${this.name}`);
      return false;
    }

    const existing = storeContainer.getContainer(candidate.id);
    if (!existing) {
      if (operation !== 'upsert') {
        return false;
      }
      // Same no-record ownership rule as `getAuthoritativeIngestRejection`;
      // the reasoning is documented there.
      const claimingWatcherId = findControllerLocalWatcherClaimingContainerId(candidate.id);
      if (claimingWatcherId) {
        this.log.warn(
          `Ignoring container ${operation} for ${sanitizeLogParam(candidate.id)} from agent ${this.name}: the controller's own watcher ${sanitizeLogParam(claimingWatcherId)} is currently running that container id`,
        );
        return false;
      }
      return true;
    }
    if (existing.agent !== this.name) {
      this.log.warn(
        `Ignoring container ${operation} for ${sanitizeLogParam(candidate.id)} from agent ${this.name}: container is owned by ${sanitizeLogParam(existing.agent ?? 'controller')}`,
      );
      return false;
    }
    if (
      (operation === 'upsert' || candidate.watcher !== undefined) &&
      candidate.watcher !== existing.watcher
    ) {
      this.log.warn(
        `Ignoring container ${operation} for ${sanitizeLogParam(candidate.id)} from agent ${this.name}: watcher does not match`,
      );
      return false;
    }
    return true;
  }

  private async handleContainerChangeEvent(data: unknown) {
    if (!this.canMutateContainer(data, 'upsert')) {
      return;
    }
    const containerReport = await this.processContainer(data as Container);
    this.rememberPendingWatcherCycleReport(containerReport);
    if (containerReport?.container) {
      await this.refreshControllerDockerTransportContainer(containerReport.container);
    }
    this.scheduleStatsChanged();
  }

  private async refreshControllerDockerTransportContainer(container: Container): Promise<void> {
    if (!this.controllerDockerTransportWatchers.has(container.watcher)) {
      return;
    }

    const watcherId = `${this.name}.docker.${container.watcher}`;
    const watcher = registry.getState().watcher[watcherId] as unknown as
      | {
          watchContainer?: (
            target: Container,
            options?: { emitBatchEvent?: boolean; refreshImageDetails?: boolean },
          ) => Promise<ContainerReport>;
        }
      | undefined;
    if (typeof watcher?.watchContainer !== 'function') {
      this.log.warn(
        `Unable to refresh Portwing container ${sanitizeLogParam(container.id)}: controller watcher ${sanitizeLogParam(watcherId)} is unavailable`,
      );
      return;
    }

    try {
      await watcher.watchContainer(container, { emitBatchEvent: true, refreshImageDetails: true });
    } catch (error: unknown) {
      // The Portwing event already refreshed runtime state. Preserve that
      // useful update and retry enrichment on the next event/scheduled poll.
      this.log.warn(
        `Unable to refresh Portwing container ${sanitizeLogParam(container.id)} with controller watcher ${sanitizeLogParam(watcherId)} (${sanitizeLogParam(getErrorMessage(error))})`,
      );
    }
  }

  private handleContainerRemovedEvent(data: unknown) {
    if (!this.canMutateContainer(data, 'remove')) {
      return;
    }
    const removedContainerData = data as { id: string };
    this.clearPendingFreshState(removedContainerData.id);
    this.clearPendingWatcherCycleReportByContainerId(removedContainerData.id);
    // #1280: the event carries only the id (older agents and Portwing send nothing
    // else), so a recreate is indistinguishable from a removal here. Retain the
    // controller-set update policy either way; the dd:container-added for the
    // replacement may land before or after this event.
    storeContainer.deleteContainer(removedContainerData.id, { retainUpdatePolicy: true });
    this.scheduleStatsChanged();
  }

  private async handleWatcherSnapshotEvent(data: unknown) {
    const snapshotPayload = data as WatcherSnapshotPayload;
    const watcherType =
      typeof snapshotPayload?.watcher?.type === 'string' ? snapshotPayload.watcher.type : undefined;
    const watcherName =
      typeof snapshotPayload?.watcher?.name === 'string' ? snapshotPayload.watcher.name : undefined;
    const containers = Array.isArray(snapshotPayload?.containers)
      ? (snapshotPayload.containers as Container[])
      : [];

    if (watcherType && watcherName) {
      this.updateWatcherSnapshotCache({
        type: watcherType,
        name: watcherName,
        configuration: toOptionalRecord(snapshotPayload.watcher?.configuration),
        metadata: toOptionalRecord(snapshotPayload.watcher?.metadata),
      });
    }

    // Prune (and stash any same-identity replacement's update policy) before
    // the loop below inserts/updates the incoming containers — insertContainer()
    // consumes the stash as its first action, so it must already exist. See the
    // reorder note in _doHandshake() above for the full mechanism.
    //
    // A zero-container snapshot is ambiguous the same way: a reconnecting agent
    // can legitimately report none because filterPendingDiscoveries() only
    // bypasses the discovery-settling delay for ids already in the agent's own
    // (just-reset) local store (#565). Skip the prune rather than wipe every
    // container this watcher owns.
    if (watcherName && containers.length > 0) {
      this.pruneOldContainers(containers, watcherName);
    } else if (watcherName && this.hasConnectedOnce) {
      this.log.warn(
        'Watcher snapshot returned 0 containers; preserving last-known state until the next snapshot arrives',
      );
    }

    const containerReports: ContainerReport[] = [];
    for (const container of containers) {
      try {
        const pendingContainerReport = this.takePendingWatcherCycleReport(watcherName, container);
        if (pendingContainerReport) {
          this.clearPendingFreshState(container.id);
          containerReports.push(
            await this.buildContainerReport(container, pendingContainerReport.changed),
          );
          continue;
        }
        const authoritativeReport = await this.processAuthoritativeContainer(container);
        if (authoritativeReport) {
          containerReports.push(authoritativeReport);
        }
      } catch (error: unknown) {
        this.log.error(
          `Failed to process watcher snapshot container ${sanitizeLogParam(container.id)} (${sanitizeLogParam(getErrorMessage(error))})`,
        );
      }
    }
    this.clearPendingWatcherCycleReports(watcherName);
    await emitContainerReports(containerReports);

    this.scheduleStatsChanged();
  }

  private seedWatcherSnapshotCacheFromHandshake(descriptors: AgentComponentDescriptor[]): void {
    for (const descriptor of descriptors) {
      if (
        !descriptor ||
        typeof descriptor.type !== 'string' ||
        typeof descriptor.name !== 'string'
      ) {
        continue;
      }
      this.updateWatcherSnapshotCache({
        type: descriptor.type,
        name: descriptor.name,
        configuration: toOptionalRecord(descriptor.configuration),
        metadata: toOptionalRecord(descriptor.metadata),
      });
    }
  }

  private updateWatcherSnapshotCache(entry: WatcherSnapshotCacheEntry): void {
    const key = watcherSnapshotCacheKey(entry.type, entry.name);
    const existing = this.watcherSnapshotCache.get(key);
    this.watcherSnapshotCache.set(key, {
      type: entry.type,
      name: entry.name,
      configuration: entry.configuration ?? existing?.configuration,
      metadata: entry.metadata ?? existing?.metadata,
    });
  }

  private parseUpdateFailedEventPayload(
    data: unknown,
  ): ContainerUpdateFailedEventPayload | undefined {
    if (!data || typeof data !== 'object') {
      return undefined;
    }

    const payload = data as Record<string, unknown>;
    if (
      typeof payload.containerName !== 'string' ||
      payload.containerName.length === 0 ||
      typeof payload.error !== 'string' ||
      payload.error.length === 0
    ) {
      return undefined;
    }

    const remoteOperationId = toNonEmptyString(payload.operationId);
    const phase = toOptionalString(payload.phase);
    const batchId = toNonEmptyString(payload.batchId);
    return {
      containerName: payload.containerName,
      error: payload.error,
      ...(remoteOperationId
        ? {
            // Do NOT pre-scope here — let maybeMarkAgentOperationFailedFromFailedPayload
            // call resolveAgentOperationId so the controller-issued row is used when
            // the agent echoes back the controller's operationId (fixes #289).
            operationId: remoteOperationId,
            batchId: batchId ? this.toAgentScopedId(batchId) : undefined,
          }
        : {}),
      ...(toOptionalString(payload.containerId) !== undefined
        ? { containerId: toOptionalString(payload.containerId) }
        : {}),
      ...(phase !== undefined ? { phase } : {}),
      // Forward the container snapshot so notification triggers on the controller
      // can render messages even when the controller's container store hasn't caught
      // up after a recreate (closes the same race as #385 for multi-agent deployments).
      ...(payload.container && typeof payload.container === 'object'
        ? {
            container: this.scopeReportedContainerSnapshot(
              payload.container as Record<string, unknown>,
            ),
          }
        : {}),
    };
  }

  private toAgentScopedId(remoteId: string): string {
    const trimmed = remoteId.trim();
    const prefix = `agent-${this.name}-`;
    return trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
  }

  private qualifyAgentTriggerName(
    triggerName: string | undefined,
    existingTriggerName?: string,
  ): string | undefined {
    if (existingTriggerName !== undefined) {
      return existingTriggerName;
    }
    if (triggerName === undefined) {
      return undefined;
    }
    if (triggerName.startsWith(`${this.name}.`)) {
      return triggerName;
    }
    if (triggerName.indexOf('.') !== triggerName.lastIndexOf('.')) {
      return undefined;
    }
    return `${this.name}.${triggerName}`;
  }

  /**
   * Resolve the operation id to use when processing a lifecycle event from
   * the agent.
   *
   * If the controller already has an operation row keyed by the raw (unscoped)
   * id — meaning the agent echoed back a controller-issued operationId — use
   * that id directly so the existing row is updated in place.  Otherwise fall
   * back to the agent-scoped form for backwards compatibility with older agents
   * that do not echo controller ids.  (Fixes #289.)
   *
   * The raw id is only honoured when the existing row belongs to this agent and
   * to the reported container. A row owned by anything else (another agent,
   * the controller's own watcher, a different container) is not this agent's to
   * address, so the event falls back to the agent-scoped id and cannot reach it.
   */
  private resolveAgentOperationId(rawOperationId: string, containerName: string): string {
    const existing = updateOperationStore.getOperationById(rawOperationId);
    if (existing && this.isAgentOperationOwned(existing, containerName)) {
      return rawOperationId;
    }
    return this.toAgentScopedId(rawOperationId);
  }

  /**
   * An operation row is this agent's when it is a container-update row for the
   * reported container filed under this agent, either directly (rows the agent
   * client inserted) or through the container snapshot a controller-issued row
   * carries. The scoped id format alone is not proof: `agent-a-b-x` is both
   * agent `a` with raw id `b-x` and agent `a-b` with raw id `x`.
   */
  private isAgentOperationOwned(
    operation: {
      kind?: string;
      containerName: string;
      agent?: string;
      container?: { agent?: string };
    },
    containerName: string,
  ): boolean {
    const owner = operation.agent ?? operation.container?.agent;
    return (
      owner === this.name &&
      operation.containerName === containerName &&
      (operation.kind === undefined || operation.kind === 'container-update')
    );
  }

  /**
   * Stamp a reported container snapshot with this agent's scope. The agent name
   * is never taken from the wire, and neither is the identity key: the store
   * files and looks up operations by it, so a reported key could point at a
   * workload on another host. It is re-derived from the scoped agent name.
   */
  private scopeReportedContainerSnapshot(container: Record<string, unknown>) {
    const scoped = { ...container, agent: this.name } as unknown as Container;
    const identityKey = deriveContainerIdentityKey(scoped);
    if (identityKey === undefined) {
      delete scoped.identityKey;
    } else {
      scoped.identityKey = identityKey;
    }
    return scoped;
  }

  private warnForeignOperation(operationId: string): void {
    this.log.warn(
      `Ignoring lifecycle event from agent ${this.name}: operation ${sanitizeLogParam(operationId)} belongs to another workload`,
    );
  }

  private parseAgentUpdateOperationChangedPayload(
    data: unknown,
  ): AgentUpdateOperationChangedPayload | undefined {
    if (!data || typeof data !== 'object') {
      return undefined;
    }

    const payload = data as Record<string, unknown>;
    const operationId = toNonEmptyString(payload.operationId);
    const containerName = toNonEmptyString(payload.containerName);
    const triggerName = toOptionalString(payload.triggerName);
    if (!operationId || !containerName || !isContainerUpdateOperationStatus(payload.status)) {
      return undefined;
    }
    const normalizedTriggerName = this.qualifyAgentTriggerName(triggerName);
    if (triggerName !== undefined && normalizedTriggerName === undefined) {
      return undefined;
    }

    return {
      operationId,
      containerName,
      status: payload.status,
      ...(normalizedTriggerName !== undefined ? { triggerName: normalizedTriggerName } : {}),
      ...(toOptionalString(payload.containerId) !== undefined
        ? { containerId: toOptionalString(payload.containerId) }
        : {}),
      ...(toOptionalString(payload.newContainerId) !== undefined
        ? { newContainerId: toOptionalString(payload.newContainerId) }
        : {}),
      ...(isContainerUpdateOperationPhase(payload.phase) ? { phase: payload.phase } : {}),
      ...(toOptionalString(payload.fromVersion) !== undefined
        ? { fromVersion: toOptionalString(payload.fromVersion) }
        : {}),
      ...(toOptionalString(payload.toVersion) !== undefined
        ? { toVersion: toOptionalString(payload.toVersion) }
        : {}),
      // Why it ended: the lifecycle event that also says so can arrive after the row is closed.
      ...(toOptionalString(payload.lastError) !== undefined
        ? { lastError: toOptionalString(payload.lastError) }
        : {}),
      /* v8 ignore next 3 -- container object payloads are optional agent event metadata. */
      ...(toOptionalRecord(payload.container) !== undefined
        ? {
            container: this.scopeReportedContainerSnapshot(
              toOptionalRecord(payload.container) as Record<string, unknown>,
            ) as unknown as Record<string, unknown>,
          }
        : {}),
    };
  }

  private getStoredContainerForAgentOperation(payload: {
    containerName: string;
    containerId?: string;
    newContainerId?: string;
  }): Container | undefined {
    const candidateContainerIds = [payload.containerId, payload.newContainerId].filter(
      (containerId): containerId is string =>
        typeof containerId === 'string' && containerId.length > 0,
    );

    for (const containerId of candidateContainerIds) {
      const containerById = storeContainer.getContainer(containerId);
      if (
        containerById &&
        containerById.name === payload.containerName &&
        containerById.agent === this.name
      ) {
        return containerById;
      }
    }

    const matchingContainers = storeContainer
      .getContainers({ agent: this.name })
      .filter(
        (container): container is Container =>
          Boolean(container) &&
          container.name === payload.containerName &&
          container.agent === this.name,
      );

    return matchingContainers.length === 1 ? matchingContainers[0] : undefined;
  }

  private buildAgentOperationBase(payload: {
    operationId: string;
    containerName: string;
    triggerName?: string;
    containerId?: string;
    newContainerId?: string;
    container?: Record<string, unknown>;
  }) {
    const storedContainer = payload.container
      ? undefined
      : this.getStoredContainerForAgentOperation(payload);
    const containerSnapshot = payload.container ?? storedContainer;
    const watcher =
      containerSnapshot && typeof containerSnapshot.watcher === 'string'
        ? containerSnapshot.watcher
        : undefined;

    return {
      id: this.resolveAgentOperationId(payload.operationId, payload.containerName),
      kind: 'container-update' as const,
      containerName: payload.containerName,
      ...(this.qualifyAgentTriggerName(payload.triggerName) !== undefined
        ? { triggerName: this.qualifyAgentTriggerName(payload.triggerName) }
        : {}),
      agent: this.name,
      ...(watcher !== undefined ? { watcher } : {}),
      ...(payload.containerId !== undefined ? { containerId: payload.containerId } : {}),
      ...(payload.newContainerId !== undefined ? { newContainerId: payload.newContainerId } : {}),
      // The wire payload from an agent is untyped JSON; the store only ever
      // reads named Container fields off it (identityKey, agent, watcher,
      // labels), so this cast is a trust boundary, not a shape guarantee.
      ...(containerSnapshot !== undefined
        ? { container: containerSnapshot as unknown as Container }
        : {}),
    };
  }

  private ensureAgentOperationForTerminal(payload: {
    operationId: string;
    containerName: string;
    triggerName?: string;
    containerId?: string;
    newContainerId?: string;
    container?: Record<string, unknown>;
  }): string | undefined {
    const operationId = this.resolveAgentOperationId(payload.operationId, payload.containerName);
    const existing = updateOperationStore.getOperationById(operationId);
    if (
      existing &&
      (!this.isAgentOperationOwned(existing, payload.containerName) ||
        (existing.agentOperationId && existing.agentOperationId !== payload.operationId))
    ) {
      this.warnForeignOperation(operationId);
      return undefined;
    }
    const container = this.resolveReportedContainer(
      'update lifecycle event',
      payload.containerName,
      {
        snapshot: payload.container,
        operation: existing,
        stored: this.getStoredContainerForAgentOperation(payload),
      },
    );
    if (!container) {
      return undefined;
    }
    if (!existing) {
      updateOperationStore.insertOperation({
        ...this.buildAgentOperationBase({
          ...payload,
          container: container as unknown as Record<string, unknown>,
        }),
        status: 'in-progress',
        phase: 'prepare',
      });
    } else if (!existing.container && isActiveContainerUpdateOperationStatus(existing.status)) {
      updateOperationStore.updateOperation(operationId, { container: container as never });
    }
    return operationId;
  }

  private applyAgentUpdateOperationChanged(payload: AgentUpdateOperationChangedPayload): void {
    const operationId = this.resolveAgentOperationId(payload.operationId, payload.containerName);
    const existing = updateOperationStore.getOperationById(operationId);
    if (
      existing &&
      (!this.isAgentOperationOwned(existing, payload.containerName) ||
        (existing.agentOperationId && existing.agentOperationId !== payload.operationId))
    ) {
      this.warnForeignOperation(operationId);
      return;
    }

    if (isActiveContainerUpdateOperationStatus(payload.status)) {
      if (existing) {
        if (
          isActiveContainerUpdateOperationStatus(existing.status) &&
          !existing.cancelRequested &&
          !(existing.status === 'in-progress' && payload.status === 'queued')
        ) {
          if (
            payload.container &&
            !this.resolveReportedContainer('dd:update-operation-changed', payload.containerName, {
              snapshot: payload.container,
              operation: existing,
              stored: this.getStoredContainerForAgentOperation(payload),
            })
          ) {
            return;
          }
          const base = this.buildAgentOperationBase(payload);
          const patch = {
            containerName: payload.containerName,
            ...(this.qualifyAgentTriggerName(payload.triggerName, existing.triggerName) !==
            undefined
              ? {
                  triggerName: this.qualifyAgentTriggerName(
                    payload.triggerName,
                    existing.triggerName,
                  ),
                }
              : {}),
            agent: base.agent,
            ...(!this.isPortwing ? { agentOperationId: payload.operationId } : {}),
            /* v8 ignore next -- watcher is optional when an agent event lacks container metadata. */
            ...(base.watcher !== undefined ? { watcher: base.watcher } : {}),
            ...(payload.containerId !== undefined ? { containerId: payload.containerId } : {}),
            ...(payload.newContainerId !== undefined
              ? { newContainerId: payload.newContainerId }
              : {}),
            /* v8 ignore next 3 -- existing rows keep their persisted container snapshot. */
            ...(base.container !== undefined && !existing.container
              ? { container: base.container as never }
              : {}),
            status: payload.status as ActiveContainerUpdateOperationStatus,
            phase: (payload.phase ??
              (payload.status === existing.status ? existing.phase : undefined)) as never,
            ...(payload.fromVersion !== undefined ? { fromVersion: payload.fromVersion } : {}),
            ...(payload.toVersion !== undefined ? { toVersion: payload.toVersion } : {}),
            ...(existing.agentOperationId || payload.lastError
              ? { lastError: payload.lastError }
              : {}),
          };
          if (
            Object.entries(patch).some(
              ([key, value]) => !Object.is(Reflect.get(existing, key), value),
            )
          ) {
            updateOperationStore.updateOperation(operationId, patch);
          }
        }
        return;
      }
      const container = this.resolveReportedContainer(
        'dd:update-operation-changed',
        payload.containerName,
        {
          snapshot: payload.container,
          stored: this.getStoredContainerForAgentOperation(payload),
        },
      );
      if (!container) {
        return;
      }
      updateOperationStore.insertOperation({
        ...this.buildAgentOperationBase({
          ...payload,
          container: container as unknown as Record<string, unknown>,
        }),
        status: payload.status,
        ...(!this.isPortwing ? { agentOperationId: payload.operationId } : {}),
        ...(payload.phase ? { phase: payload.phase } : {}),
        ...(payload.fromVersion !== undefined ? { fromVersion: payload.fromVersion } : {}),
        ...(payload.toVersion !== undefined ? { toVersion: payload.toVersion } : {}),
      });
      return;
    }

    if (isTerminalContainerUpdateOperationStatus(payload.status)) {
      this.markAgentOperationTerminal({
        ...payload,
        status: payload.status,
      });
    }
  }

  private markAgentOperationTerminal(payload: {
    operationId: string;
    containerName: string;
    triggerName?: string;
    status: TerminalContainerUpdateOperationStatus;
    containerId?: string;
    newContainerId?: string;
    phase?: ContainerUpdateOperationPhase;
    lastError?: string;
    fromVersion?: string;
    toVersion?: string;
    container?: Record<string, unknown>;
  }): void {
    const operationId = this.ensureAgentOperationForTerminal(payload);
    if (operationId === undefined) {
      return;
    }
    const existing = updateOperationStore.getOperationById(operationId);
    const correctingMirror =
      existing?.status === 'expired' &&
      existing.agentOperationId === payload.operationId &&
      !existing.cancelRequested;
    if (
      existing &&
      isTerminalContainerUpdateOperationStatus(existing.status) &&
      !correctingMirror
    ) {
      return;
    }
    const patch = {
      status: payload.status,
      containerName: payload.containerName,
      ...(this.qualifyAgentTriggerName(payload.triggerName, existing?.triggerName) !== undefined
        ? {
            triggerName: this.qualifyAgentTriggerName(payload.triggerName, existing?.triggerName),
          }
        : {}),
      ...(payload.containerId !== undefined ? { containerId: payload.containerId } : {}),
      ...(payload.newContainerId !== undefined ? { newContainerId: payload.newContainerId } : {}),
      ...(payload.phase ? { phase: payload.phase as never } : {}),
      ...(payload.lastError || existing?.agentOperationId ? { lastError: payload.lastError } : {}),
      ...(payload.fromVersion !== undefined ? { fromVersion: payload.fromVersion } : {}),
      ...(payload.toVersion !== undefined ? { toVersion: payload.toVersion } : {}),
      ...(payload.container !== undefined ? { container: payload.container as never } : {}),
    };
    if (correctingMirror) {
      updateOperationStore.markOperationTerminal(operationId, patch, true);
    } else {
      updateOperationStore.markOperationTerminal(operationId, patch);
    }
    if (payload.status === 'succeeded' && payload.phase === 'staged') {
      this.auditAgentStagedOperation(payload);
    }
  }

  /**
   * A staged update (the agent wrote the new tag into an env file and replaced
   * nothing) sends no update-applied event, and the update-staged audit entry
   * the agent records stays in its own store. Record it here, once, when the
   * operation reaches its terminal state, so the controller's audit trail shows
   * the same outcome a local stage does.
   */
  private auditAgentStagedOperation(payload: {
    operationId: string;
    containerName: string;
    containerId?: string;
    fromVersion?: string;
    toVersion?: string;
    container?: Record<string, unknown>;
  }): void {
    const imageName =
      toOptionalString(toOptionalRecord(payload.container?.image)?.name) ??
      this.getStoredContainerForAgentOperation(payload)?.image?.name;
    try {
      auditStore.insertAudit({
        id: '',
        timestamp: new Date().toISOString(),
        action: 'update-staged',
        containerName: payload.containerName,
        containerImage: imageName,
        ...(payload.fromVersion !== undefined ? { fromVersion: payload.fromVersion } : {}),
        ...(payload.toVersion !== undefined ? { toVersion: payload.toVersion } : {}),
        status: 'info',
        details: `Staged on agent ${this.name}; run docker compose up there to apply`,
      });
    } catch (auditError: unknown) {
      this.log.warn(`Could not audit staged update: ${getErrorMessage(auditError)}`);
    }
  }

  private maybeMarkAgentOperationSucceededFromAppliedPayload(
    payload: ContainerUpdateAppliedEventPayload,
  ): string | undefined {
    const remoteOperationId = toNonEmptyString(payload.operationId);
    if (!remoteOperationId) {
      return undefined;
    }
    const container = toOptionalRecord(payload.container);
    const containerId = toOptionalString(container?.id);
    const agentContainer =
      payload.container && typeof payload.container === 'object'
        ? (this.scopeReportedContainerSnapshot(
            payload.container as unknown as Record<string, unknown>,
          ) as unknown as Record<string, unknown>)
        : undefined;
    this.markAgentOperationTerminal({
      operationId: remoteOperationId,
      containerName: payload.containerName,
      status: 'succeeded',
      ...(containerId !== undefined ? { containerId } : {}),
      phase: payload.phase === 'dryrun' ? 'dryrun' : 'succeeded',
      ...(agentContainer !== undefined ? { container: agentContainer } : {}),
    });
    return this.resolveAgentOperationId(remoteOperationId, payload.containerName);
  }

  private maybeMarkAgentOperationFailedFromFailedPayload(
    payload: ContainerUpdateFailedEventPayload,
  ): boolean {
    const remoteOperationId = toNonEmptyString(payload.operationId);
    if (!remoteOperationId) {
      return false;
    }
    const agentContainer =
      payload.container && typeof payload.container === 'object'
        ? (this.scopeReportedContainerSnapshot(
            payload.container as unknown as Record<string, unknown>,
          ) as unknown as Record<string, unknown>)
        : undefined;
    this.markAgentOperationTerminal({
      operationId: remoteOperationId,
      containerName: payload.containerName,
      status:
        payload.phase === 'rolled-back' || payload.phase === 'recovered-rollback'
          ? 'rolled-back'
          : 'failed',
      ...(payload.containerId !== undefined ? { containerId: payload.containerId } : {}),
      ...(isContainerUpdateOperationPhase(payload.phase) ? { phase: payload.phase } : {}),
      lastError: payload.error,
      ...(agentContainer !== undefined ? { container: agentContainer } : {}),
    });
    return true;
  }

  private parseBatchUpdateCompletedPayload(
    data: unknown,
  ): BatchUpdateCompletedEventPayload | undefined {
    if (!data || typeof data !== 'object') {
      return undefined;
    }

    const payload = data as Record<string, unknown>;
    const batchId = toNonEmptyString(payload.batchId);
    const hasNumericFields =
      Number.isFinite(payload.total) &&
      Number.isFinite(payload.succeeded) &&
      Number.isFinite(payload.failed) &&
      Number.isFinite(payload.durationMs);
    if (!batchId || !hasNumericFields || !Array.isArray(payload.items)) {
      return undefined;
    }

    const items: BatchUpdateCompletedEventPayload['items'] = [];
    for (const item of payload.items) {
      if (!item || typeof item !== 'object') {
        return undefined;
      }
      const itemPayload = item as Record<string, unknown>;
      const operationId = toNonEmptyString(itemPayload.operationId);
      const containerName = toNonEmptyString(itemPayload.containerName);
      if (
        !operationId ||
        !containerName ||
        (itemPayload.status !== 'succeeded' && itemPayload.status !== 'failed')
      ) {
        return undefined;
      }
      items.push({
        operationId: this.resolveAgentOperationId(operationId, containerName),
        containerId: toOptionalString(itemPayload.containerId) ?? '',
        containerName,
        status: itemPayload.status,
        ...(itemPayload.phase === 'staged' || itemPayload.phase === 'dryrun'
          ? { phase: itemPayload.phase }
          : {}),
      });
    }

    return {
      batchId: this.toAgentScopedId(batchId),
      total: Number(payload.total),
      succeeded: Number(payload.succeeded),
      failed: Number(payload.failed),
      ...(Number.isFinite(payload.staged) ? { staged: Number(payload.staged) } : {}),
      ...(Number.isFinite(payload.dryRun) ? { dryRun: Number(payload.dryRun) } : {}),
      durationMs: Number(payload.durationMs),
      items,
      timestamp: toNonEmptyString(payload.timestamp) ?? new Date().toISOString(),
    };
  }

  private parseSecurityAlertSummary(data: unknown): SecurityAlertSummary | undefined {
    if (!data || typeof data !== 'object') {
      return undefined;
    }

    const summary = data as Record<string, unknown>;
    const parsedSummary = {} as SecurityAlertSummary;
    for (const key of SECURITY_ALERT_SUMMARY_KEYS) {
      if (!Number.isFinite(summary[key])) {
        return undefined;
      }
      parsedSummary[key] = Number(summary[key]);
    }
    return parsedSummary;
  }

  private parseSecurityAlertEventPayload(data: unknown): SecurityAlertEventPayload | undefined {
    if (!data || typeof data !== 'object') {
      return undefined;
    }

    const payload = data as Record<string, unknown>;
    if (
      typeof payload.containerName !== 'string' ||
      payload.containerName.length === 0 ||
      typeof payload.details !== 'string' ||
      payload.details.length === 0
    ) {
      return undefined;
    }

    const parsedPayload: SecurityAlertEventPayload = {
      containerName: payload.containerName,
      details: payload.details,
    };
    if (typeof payload.status === 'string' && payload.status.length > 0) {
      parsedPayload.status = payload.status;
    }
    if (Number.isFinite(payload.blockingCount)) {
      parsedPayload.blockingCount = Number(payload.blockingCount);
    }
    const summary = this.parseSecurityAlertSummary(payload.summary);
    if (summary) {
      parsedPayload.summary = summary;
    }
    if (typeof payload.cycleId === 'string' && payload.cycleId.length > 0) {
      parsedPayload.cycleId = payload.cycleId;
    }
    return parsedPayload;
  }

  /**
   * Agents classify container state alerts where the Docker events are, so the controller
   * only validates and relays. It still drops anything Drydock is replacing itself (the
   * agent checks its own operations; this covers a controller-issued one) and rollback
   * containers, so a stale or older-protocol payload cannot page for an update.
   */
  private parseContainerStateAlertPayload(
    data: unknown,
  ): ContainerStateAlertEventPayload | undefined {
    const payload = toOptionalRecord(data);
    const kind = toOptionalString(payload?.kind);
    const containerName = toOptionalString(payload?.containerName);
    if (!kind || !CONTAINER_STATE_ALERT_KINDS.has(kind) || !containerName) {
      return undefined;
    }
    const snapshot = toOptionalRecord(payload.container) as unknown as Container | undefined;
    const stored = snapshot ? storeContainer.getContainer(snapshot.id) : undefined;
    const container =
      stored?.agent === this.name
        ? stored
        : snapshot
          ? { ...snapshot, agent: this.name }
          : undefined;
    if (!container) {
      return undefined;
    }
    if (isRollbackContainerName(container.name) || isDrydockInitiatedStateChange(container)) {
      return undefined;
    }
    return {
      kind: kind as ContainerStateAlertKind,
      containerName,
      container,
      ...(Number.isInteger(payload.exitCode) ? { exitCode: Number(payload.exitCode) } : {}),
      ...(typeof payload.reason === 'string' ? { reason: payload.reason } : {}),
      ...(Number.isFinite(payload.restartCount)
        ? { restartCount: Number(payload.restartCount) }
        : {}),
      ...(Number.isFinite(payload.windowSeconds)
        ? { windowSeconds: Number(payload.windowSeconds) }
        : {}),
    };
  }

  private parseSecurityScanCycleCompleteEventPayload(
    data: unknown,
  ): SecurityScanCycleCompleteEventPayload | undefined {
    if (!data || typeof data !== 'object') {
      return undefined;
    }
    const payload = data as Record<string, unknown>;
    if (
      typeof payload.cycleId !== 'string' ||
      payload.cycleId.length === 0 ||
      !Number.isFinite(payload.scannedCount)
    ) {
      return undefined;
    }
    const parsed: SecurityScanCycleCompleteEventPayload = {
      cycleId: payload.cycleId,
      scannedCount: Number(payload.scannedCount),
    };
    if (Number.isFinite(payload.failedCount)) {
      parsed.failedCount = Number(payload.failedCount);
    }
    if (Number.isFinite(payload.alertCount)) {
      parsed.alertCount = Number(payload.alertCount);
    }
    if (typeof payload.startedAt === 'string' && payload.startedAt.length > 0) {
      parsed.startedAt = payload.startedAt;
    }
    if (typeof payload.completedAt === 'string' && payload.completedAt.length > 0) {
      parsed.completedAt = payload.completedAt;
    }
    parsed.scope = 'agent-forwarded';
    return parsed;
  }

  async handleEvent(eventName: string, data: unknown) {
    switch (eventName) {
      case 'dd:inventory-added':
      case 'dd:inventory-updated':
      case 'dd:inventory-removed':
        this.inventory.handleEvent(eventName, data);
        return;
      case 'dd:ack':
        this.handleAckEvent(data);
        return;
      case 'dd:container-added':
      case 'dd:container-updated':
        await this.handleContainerChangeEvent(data);
        return;
      case 'dd:container-removed':
        this.handleContainerRemovedEvent(data);
        return;
      case 'dd:watcher-snapshot':
        await this.handleWatcherSnapshotEvent(data);
        return;
      case 'dd:update-applied':
        if (typeof data === 'string' && data.length > 0) {
          const ownContainer = this.resolveReportedContainer('dd:update-applied', data);
          if (ownContainer) {
            await emitContainerUpdateApplied({ containerName: data, container: ownContainer });
          }
        } else if (isContainerUpdateAppliedEventPayload(data)) {
          if (
            this.referencesForeignContainer('dd:update-applied', [
              data.containerId,
              data.newContainerId,
              data.container?.id,
            ])
          ) {
            return;
          }
          const operationId = this.maybeMarkAgentOperationSucceededFromAppliedPayload(data);
          if (operationId) {
            return;
          }
          const ownContainer = this.resolveReportedContainer(
            'dd:update-applied',
            data.containerName,
            { snapshot: toOptionalRecord(data.container) },
          );
          if (!ownContainer) {
            return;
          }
          const batchId = toNonEmptyString(data.batchId);
          await emitContainerUpdateApplied({
            ...(batchId ? { batchId: this.toAgentScopedId(batchId) } : {}),
            containerName: data.containerName,
            container: ownContainer,
            ...(data.phase === 'dryrun' ? { phase: 'dryrun' } : {}),
          });
        }
        return;
      case 'dd:update-failed': {
        const payload = this.parseUpdateFailedEventPayload(data);
        if (
          payload &&
          !this.referencesForeignContainer('dd:update-failed', [
            payload.containerId,
            payload.container?.id,
          ])
        ) {
          const terminalized = this.maybeMarkAgentOperationFailedFromFailedPayload(payload);
          if (!terminalized) {
            const ownContainer = this.resolveReportedContainer(
              'dd:update-failed',
              payload.containerName,
              { snapshot: toOptionalRecord(payload.container) },
            );
            if (ownContainer) {
              await emitContainerUpdateFailed({
                ...payload,
                container: ownContainer,
              });
            }
          }
        }
        return;
      }
      case 'dd:update-operation-changed': {
        const payload = this.parseAgentUpdateOperationChangedPayload(data);
        if (
          payload &&
          !this.referencesForeignContainer('dd:update-operation-changed', [
            payload.containerId,
            payload.newContainerId,
            toOptionalString(payload.container?.id),
          ])
        ) {
          this.applyAgentUpdateOperationChanged(payload);
        }
        return;
      }
      case 'dd:batch-update-completed': {
        const payload = this.parseBatchUpdateCompletedPayload(data);
        if (
          payload &&
          !this.referencesForeignContainer(
            'dd:batch-update-completed',
            payload.items.map((item) => item.containerId),
          )
        ) {
          await emitBatchUpdateCompleted(payload);
        }
        return;
      }
      case 'dd:security-alert': {
        const payload = this.parseSecurityAlertEventPayload(data);
        if (payload) {
          if (payload.cycleId) {
            await emitSecurityAlert(payload);
          } else {
            const cycleId = uuidv7();
            const nowIso = new Date().toISOString();
            await emitSecurityAlert({ ...payload, cycleId });
            await emitSecurityScanCycleComplete({
              cycleId,
              scannedCount: 1,
              alertCount: 1,
              scope: 'agent-forwarded',
              startedAt: nowIso,
              completedAt: nowIso,
            });
          }
        }
        return;
      }
      case 'dd:container-state-alert': {
        const payload = this.parseContainerStateAlertPayload(data);
        if (payload) {
          await emitContainerStateAlert(payload);
        }
        return;
      }
      case PORTWING_CONTAINER_EVENT:
        // Portwing sends this only when it advertises the dd:container-event capability.
        this.portwingStateAlerts ??= new PortwingStateAlerts(this.name, this.log);
        this.portwingStateAlerts.observe(data, this.supportsEventReplay);
        return;
      case 'dd:security-scan-cycle-complete': {
        const payload = this.parseSecurityScanCycleCompleteEventPayload(data);
        if (payload) {
          await emitSecurityScanCycleComplete(payload);
        }
        return;
      }
      default:
        return;
    }
  }

  private getRemoteTriggerFailureMessage(error: unknown): string | undefined {
    if (error instanceof AgentApprovedDigestMismatchError) {
      return error.message;
    }
    if (!error || typeof error !== 'object') {
      return undefined;
    }
    const response = (error as { response?: unknown }).response;
    if (!response || typeof response !== 'object') {
      return undefined;
    }
    const data = (response as { data?: unknown }).data;
    if (!data || typeof data !== 'object') {
      return undefined;
    }

    const payload = data as RemoteTriggerErrorPayload;
    const errorMessage = typeof payload.error === 'string' ? payload.error : undefined;
    if (!errorMessage) {
      return undefined;
    }

    const details = payload.details;
    const reason =
      details &&
      typeof details === 'object' &&
      typeof (details as { reason?: unknown }).reason === 'string'
        ? (details as { reason: string }).reason
        : undefined;
    return reason ? `${errorMessage} (reason: ${reason})` : errorMessage;
  }

  private async postRemoteTrigger(
    target: string,
    body: unknown,
    triggerType: string,
    containers: Container[],
    runtimeContext: unknown,
  ): Promise<void> {
    const update = REMOTE_UPDATE_TRIGGER_TYPES.has(triggerType);
    const config = this.buildRequestConfig(
      'POST',
      target,
      body,
      update ? AGENT_REQUEST_TIMEOUT_MS : SYNCHRONOUS_REMOTE_TRIGGER_TIMEOUT_MS,
    );
    const handedOff = this.recordRemoteTriggerHandoffs(triggerType, containers, runtimeContext);
    const connection = { connected: false };
    if (handedOff.size > 0) {
      config.transport = createConnectTrackingTransport(connection, AGENT_REQUEST_TIMEOUT_MS);
    }

    let data: unknown;
    try {
      const response = await axios.post<unknown>(`${this.baseUrl}${target}`, body, config);
      data = response?.data;
    } catch (error: unknown) {
      const status = getErrorStatusCode(error, true);
      // A 500 or 503 is the agent's own answer. A gateway error says nothing about it.
      const answerLost =
        status === undefined ? connection.connected : status === 502 || status === 504;
      if (handedOff.size === 0 || !answerLost) {
        throw error;
      }
      for (const id of handedOff.keys()) {
        updateOperationStore.noteUnconfirmedAgentOperation(
          id,
          'The agent did not confirm the update request',
        );
        if (this.isConnected && !this.stopped) {
          this.operationReads.pending.set(id, { remoteId: id });
        }
      }
      void this.readAgentOperations(this.operationReads);
      return;
    }

    this.applyRemoteTriggerSummaries(data, handedOff);
  }

  private recordRemoteTriggerHandoffs(
    triggerType: string,
    containers: Container[],
    runtimeContext: unknown,
  ): Map<string, StoredOperation> {
    const handedOff = new Map<string, StoredOperation>();
    if (this.isPortwing || (triggerType !== 'docker' && triggerType !== 'dockercompose')) {
      return handedOff;
    }
    for (const container of containers) {
      const id = getRequestedOperationId(container, runtimeContext);
      const operation = id ? updateOperationStore.getOperationById(id) : undefined;
      if (!operation || !isActiveContainerUpdateOperationStatus(operation.status)) {
        continue;
      }
      if (operation.cancelRequested || !this.isAgentOperationOwned(operation, container.name)) {
        continue;
      }
      // Commit before sending. A crash after this point cannot safely distinguish
      // a request that never left from an update already running on the agent.
      const recorded = operation.agentOperationId
        ? operation
        : updateOperationStore.updateOperation(operation.id, {
            agent: this.name,
            agentOperationId: operation.id,
          });
      if (recorded) {
        handedOff.set(operation.id, recorded);
      }
    }
    return handedOff;
  }

  private applyRemoteTriggerSummaries(
    data: unknown,
    handedOff: ReadonlyMap<string, StoredOperation>,
  ) {
    const summaries = toOptionalRecord(data)?.operations;
    for (const summary of Array.isArray(summaries) ? summaries : [data]) {
      const id = toNonEmptyString(toOptionalRecord(summary)?.operationId);
      const before = id ? handedOff.get(id) : undefined;
      if (before) {
        this.applyExpectedAgentOperation(summary, before, before.id);
      }
    }
  }

  async runRemoteTrigger(
    container: Container,
    triggerType: string,
    triggerName: string,
    runtimeContext?: unknown,
  ) {
    try {
      // For update-trigger types (docker, dockercompose, portainer), the agent's handler
      // only dereferences container.id (to look up its own stored container)
      // and container.name (for the rollback-container guard). Sending the
      // full Container object here has bloated past the agent's 256kb json
      // body limit for common :latest containers with release notes + env +
      // labels, causing HTTP 413. Post a minimal payload for update triggers;
      // notification triggers still need the full container for template
      // rendering. See #298.
      //
      // Thread the controller's operationId so the agent can reuse the
      // existing row rather than creating a new one (fixes #289).
      //
      // Under an enforced maturity policy the controller admitted one candidate digest, but
      // the agent re-reads its own record, which can hold a different policy or a digest its
      // watcher rescanned since. The admitted digest travels with the update so the agent's
      // post-pull check binds to the candidate that actually cleared.
      let payload: Record<string, unknown> | Container;
      if (REMOTE_UPDATE_TRIGGER_TYPES.has(triggerType)) {
        const operationId = getRequestedOperationId(container, runtimeContext);
        const maturityAdmission = resolveMaturityAdmission(container);
        const dispatchedDigest = resolveDispatchedDigest(container);
        // A digest-bound approval is only dispatched to an agent that holds the install to it.
        this.assertDigestBindable([container]);
        payload = {
          id: container.id,
          name: container.name,
          ...(operationId !== undefined ? { operationId } : {}),
          ...(maturityAdmission ? { maturityAdmission } : {}),
          ...(dispatchedDigest ? { dispatchedDigest } : {}),
          ...buildApprovedDigestPayload(container),
        };
      } else {
        payload = toAgentPayload(container);
      }
      this.log.debug(
        `Running remote trigger ${sanitizeLogParam(triggerType)}.${sanitizeLogParam(triggerName)} (payload=${sanitizeLogParam(JSON.stringify(payload), 500)})`,
      );
      const target = `/api/triggers/${encodeURIComponent(triggerType)}/${encodeURIComponent(triggerName)}`;
      await this.postRemoteTrigger(target, payload, triggerType, [container], runtimeContext);
      if (REMOTE_UPDATE_TRIGGER_TYPES.has(triggerType)) {
        this.markPendingFreshState(container.id);
      }
    } catch (rawError: unknown) {
      const error = REMOTE_UPDATE_TRIGGER_TYPES.has(triggerType)
        ? this.mapApprovedDigestMismatch(rawError, [container])
        : rawError;
      const detailedMessage = this.getRemoteTriggerFailureMessage(error);
      const errorMessage = detailedMessage ?? getErrorMessage(error);
      this.log.error(`Error running remote trigger: ${sanitizeLogParam(errorMessage)}`);
      throw error;
    }
  }

  async runRemoteTriggerBatch(
    containers: Container[],
    triggerType: string,
    triggerName: string,
    runtimeContext?: unknown,
  ) {
    try {
      // For update-trigger types, attach per-container operationIds so the agent
      // can reuse controller-issued rows rather than minting new ones (#289).
      const isUpdateTrigger = REMOTE_UPDATE_TRIGGER_TYPES.has(triggerType);
      // The admitted digest travels with each update so the agent binds its pull to it.
      if (isUpdateTrigger) {
        this.assertDigestBindable(containers);
      }
      const withMaturityAdmission = (declared: Container, source: Container): Container => {
        const maturityAdmission = resolveMaturityAdmission(source);
        const dispatchedDigest = resolveDispatchedDigest(source);
        const { approvedDigest } = buildApprovedDigestPayload(source);
        if (!maturityAdmission && !approvedDigest && !dispatchedDigest) {
          return declared;
        }
        return {
          ...declared,
          ...(approvedDigest ? { approvedDigest } : {}),
          ...(maturityAdmission ? { maturityAdmission } : {}),
          ...(dispatchedDigest ? { dispatchedDigest } : {}),
        };
      };
      let body: unknown;
      if (isUpdateTrigger && runtimeContext !== undefined) {
        body = containers.map((container) => {
          const operationId = getRequestedOperationId(container, runtimeContext);
          const declared = withMaturityAdmission(toAgentPayload(container), container);
          return operationId !== undefined ? { ...declared, operationId } : declared;
        });
      } else {
        const projected = containers.map((container) =>
          isUpdateTrigger
            ? withMaturityAdmission(toAgentPayload(container), container)
            : toAgentPayload(container),
        );
        body = projected.every((payload, index) => payload === containers[index])
          ? containers
          : projected;
      }
      const target = `/api/triggers/${encodeURIComponent(triggerType)}/${encodeURIComponent(triggerName)}/batch`;
      await this.postRemoteTrigger(target, body, triggerType, containers, runtimeContext);
      if (REMOTE_UPDATE_TRIGGER_TYPES.has(triggerType)) {
        containers.forEach(({ id }) => this.markPendingFreshState(id));
      }
    } catch (rawError: unknown) {
      const error = REMOTE_UPDATE_TRIGGER_TYPES.has(triggerType)
        ? this.mapApprovedDigestMismatch(rawError, containers)
        : rawError;
      const detailedMessage = this.getRemoteTriggerFailureMessage(error);
      const errorMessage = detailedMessage ?? getErrorMessage(error);
      this.log.error(`Error running remote batch trigger: ${sanitizeLogParam(errorMessage)}`);
      throw error;
    }
  }

  async getLogEntries(
    options: { level?: string; component?: string; tail?: number; since?: number } = {},
  ) {
    try {
      const params = new URLSearchParams();
      if (options.level) params.set('level', options.level);
      if (options.component) params.set('component', options.component);
      if (options.tail) params.set('tail', String(options.tail));
      if (options.since) params.set('since', String(options.since));
      const query = params.toString();
      const logEntriesUrl = `${this.baseUrl}/api/log/entries`;
      const requestUrl = query ? `${logEntriesUrl}?${query}` : logEntriesUrl;
      const response = await axios.get(
        requestUrl,
        this.buildRequestConfig('GET', query ? `/api/log/entries?${query}` : '/api/log/entries'),
      );
      return response.data;
    } catch (error: unknown) {
      this.log.error(`Error fetching log entries from agent: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async getContainerLogs(
    containerId: string,
    options: {
      tail: number;
      since: number;
      timestamps: boolean;
      stdout?: boolean;
      stderr?: boolean;
    },
  ) {
    if (this.edgeAdapter) {
      // Punch-list #5 (resolved): forward `timestamps` over the edge path so a
      // log download routed through an edge agent honors the caller's request
      // (and the UI "show timestamps" toggle) the same as the SSE/axios fallback
      // below. Portwing's `dd:container_log_request` now carries a `timestamps`
      // field and its handler (handleContainerLogRequest in
      // internal/adapter/drydock/adapter.go) reads it. `follow`/`until` also work
      // end to end but the one-shot download path never sets them.
      return this.edgeAdapter.requestContainerLogs(containerId, {
        tail: options.tail,
        since: String(options.since),
        timestamps: options.timestamps,
        stdout: options.stdout,
        stderr: options.stderr,
      });
    }
    try {
      // Both streams are the agent's default, so only a stream left out is sent.
      const streamFilters = `${options.stdout === false ? '&stdout=false' : ''}${options.stderr === false ? '&stderr=false' : ''}`;
      const target = `/api/containers/${encodeURIComponent(containerId)}/logs?tail=${options.tail}&since=${options.since}&timestamps=${options.timestamps}${streamFilters}`;
      const response = await axios.get(
        `${this.baseUrl}${target}`,
        this.buildRequestConfig('GET', target),
      );
      return response.data;
    } catch (error: unknown) {
      // The agent refuses an oversized history with 413, and axios aborts a body
      // past the buffered limit. Both mean "too large", not a failed agent.
      if (isAgentLogSizeLimitError(error)) {
        throw new AgentResponseTooLargeError();
      }
      this.log.error(`Error fetching container logs from agent: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  /**
   * Live runtime env for one container, inspected on the agent's own Docker (#1523).
   * The controller store keeps sensitive env values redacted, so reveal asks the
   * agent at the time of use.
   */
  async getContainerEnv(containerId: string): Promise<Array<{ key: string; value: string }>> {
    if (this.isPortwing) {
      throw new AgentEnvRevealUnsupportedError(PORTWING_ENV_REVEAL_UNSUPPORTED_MESSAGE);
    }
    try {
      const target = `/api/containers/${encodeURIComponent(containerId)}/env`;
      const response = await axios.get<{ env?: unknown }>(
        `${this.baseUrl}${target}`,
        this.buildRequestConfig('GET', target),
      );
      const env = response.data?.env;
      return Array.isArray(env) ? (env as Array<{ key: string; value: string }>) : [];
    } catch (error: unknown) {
      const failure = error as
        | { response?: { status?: number; data?: { error?: unknown } } }
        | undefined;
      if (failure?.response?.status === 404) {
        // The agent's own "container not found" is a JSON error body. A bare 404 is an
        // agent that predates this route.
        if (typeof failure.response.data?.error === 'string') {
          throw new AgentContainerNotFoundError();
        }
        throw new AgentEnvRevealUnsupportedError();
      }
      this.log.error(`Error fetching container env from agent: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async deleteContainer(containerId: string) {
    if (this.edgeAdapter) {
      return this.edgeAdapter.deleteContainer(containerId);
    }
    try {
      this.log.debug(`Deleting container ${sanitizeLogParam(containerId)} on agent`);
      const target = `/api/containers/${encodeURIComponent(containerId)}`;
      await axios.delete(`${this.baseUrl}${target}`, this.buildRequestConfig('DELETE', target));
    } catch (error: unknown) {
      this.log.error(`Error deleting container on agent: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async getWatcher(watcherType: string, watcherName: string) {
    try {
      const target = `/api/watchers/${encodeURIComponent(watcherType)}/${encodeURIComponent(watcherName)}`;
      const response = await axios.get<AgentComponentDescriptor>(
        `${this.baseUrl}${target}`,
        this.buildRequestConfig('GET', target),
      );
      return response.data;
    } catch (error: unknown) {
      this.log.error(
        `Error fetching watcher on agent: ${sanitizeLogParam(getErrorMessage(error))}`,
      );
      throw error;
    }
  }

  async watch(watcherType: string, watcherName: string) {
    try {
      const target = `/api/watchers/${encodeURIComponent(watcherType)}/${encodeURIComponent(watcherName)}`;
      const requested = storeContainer
        .getContainers({ agent: this.name, watcher: watcherName })
        .filter(shouldCollectReleaseMaturity)
        .map((container) => container.id);
      const body = requested.length > 0 ? { collectReleaseMaturityFor: requested } : {};
      const response = await axios.post<ContainerReport[]>(
        `${this.baseUrl}${target}`,
        body,
        this.buildRequestConfig('POST', target, body),
      );
      const reports = response.data;
      // An agent that predates this header sends none, which reads as complete.
      const incomplete = response.headers?.['x-drydock-watch-incomplete'] === 'true';
      if (incomplete) {
        markScanIncomplete(reports);
      }
      const containers = reports.map((report) => report.container);
      // A superseded report describes an older image than the agent now holds. It keeps its
      // place in the prune list so a partial response can't drop the container, but it must
      // not be ingested as authoritative state.
      const ingestable = reports.filter((report) => !report.superseded).map((r) => r.container);
      // Prune (and stash any same-identity replacement's update policy) before
      // processAuthoritativeContainers() inserts/updates below — insertContainer()
      // consumes the stash as its first action, so it must already exist. See the
      // reorder note in _doHandshake() for the full mechanism.
      //
      // An empty report list is ambiguous the same way a zero-container handshake
      // is: it could mean the watcher genuinely has nothing to report, or that
      // enumeration failed entirely on the agent (Docker.watch() returns []
      // without distinguishing the two). Skip the prune in that case rather than
      // wiping every container this watcher owns. A scan the agent says is incomplete
      // is short for the same reason, so it prunes nothing either.
      if (containers.length > 0) {
        if (!incomplete) {
          this.pruneOldContainers(containers, watcherName);
        }
      } else if (this.hasConnectedOnce) {
        this.log.warn(
          'Watch returned 0 containers; preserving last-known state until the next watch cycle completes',
        );
      }
      await this.processAuthoritativeContainers(ingestable);
      this.scheduleStatsChanged();
      return reports;
    } catch (error: unknown) {
      this.log.error(`Error watching on agent: ${sanitizeLogParam(getErrorMessage(error))}`);
      throw error;
    }
  }

  async watchContainer(watcherType: string, watcherName: string, container: Container) {
    try {
      const target = `/api/watchers/${encodeURIComponent(watcherType)}/${encodeURIComponent(watcherName)}/container/${encodeURIComponent(container.id)}`;
      const body = shouldCollectReleaseMaturity(container) ? { collectReleaseMaturity: true } : {};
      const response = await axios.post<ContainerReport>(
        `${this.baseUrl}${target}`,
        body,
        this.buildRequestConfig('POST', target, body),
      );
      const report = response.data;

      // Process the result (registry check, store update)
      await this.processAuthoritativeContainer(report.container);
      this.scheduleStatsChanged();
      return report;
    } catch (error: unknown) {
      this.log.error(
        `Error watching container ${container.name} on agent: ${getErrorMessage(error)}`,
      );
      throw error;
    }
  }

  /**
   * A renamed edge agent's records are still filed under its old name, which the
   * ownership gate refuses. A container id is unique to a host, so a former name
   * owning a reported id was this same host: delete all of its records, keeping
   * each update policy under its id for the incoming report to inherit.
   */
  private releaseFormerNameContainers(containers: Container[]): void {
    const formerNames = new Set<string>();
    for (const { id } of containers) {
      const owner = typeof id === 'string' ? storeContainer.getContainer(id)?.agent : undefined;
      if (owner && owner !== this.name && this.isFormerName?.(owner)) {
        formerNames.add(owner);
      }
    }
    for (const formerName of formerNames) {
      this.log.info(
        `Taking over containers from former agent name ${sanitizeLogParam(formerName)}`,
      );
      for (const { id } of storeContainer.getContainers({ agent: formerName })) {
        storeContainer.deleteContainer(id, { identityChangeExpected: true });
      }
    }
  }

  /**
   * Public shim: process an authoritative container list received from an edge
   * agent via dd:container_sync. Replaces handshake() for edge connections.
   */
  async handleContainerSync(containers: Container[]): Promise<void> {
    this.releaseFormerNameContainers(containers);
    // Prune (and stash any same-identity replacement's update policy) before
    // processAuthoritativeContainers() inserts/updates below — insertContainer()
    // consumes the stash as its first action, so it must already exist. See the
    // reorder note in _doHandshake() for the full mechanism.
    if (containers.length > 0) {
      this.pruneOldContainers(containers);
    }
    const reports = await this.processAuthoritativeContainers(containers);
    this.scheduleStatsChanged();
    // Suppress unused variable warning — reports are emitted internally.
    void reports;
  }

  /**
   * Public shim: register watchers and triggers received from an edge agent
   * via dd:component_sync. Replaces the handshake() watcher/trigger fetch.
   */
  async handleComponentSync(
    watchers: AgentComponentDescriptor[],
    triggers: AgentComponentDescriptor[],
    isOwnerValid?: () => boolean,
  ): Promise<void> {
    if (isOwnerValid && !isOwnerValid()) return;
    // Same deregister → re-register window as _doHandshake(): keep transient
    // eligibility blockers soft while components are being replaced.
    this.isRegisteringComponents = true;
    try {
      this.setControllerDockerTransportWatchers([]);
      await registry.deregisterAgentComponents(this.name);
      if (isOwnerValid && !isOwnerValid()) return;
      await this.registerAgentWatchersTransactional(watchers, isOwnerValid);
      if (isOwnerValid && !isOwnerValid()) return;
      this.setControllerDockerTransportWatchers(watchers);
      this.seedWatcherSnapshotCacheFromHandshake(watchers);
      await this.registerAgentComponents('trigger', triggers, isOwnerValid);
      if (isOwnerValid && !isOwnerValid()) return;
    } catch (error: unknown) {
      if (!isOwnerValid || isOwnerValid()) throw error;
      this.log.warn(`Retired edge component sync stopped (${getErrorMessage(error)})`);
      return;
    } finally {
      this.isRegisteringComponents = false;
    }
  }

  /**
   * Public shim: schedule a debounced agentStatsChanged event emission.
   * Allows EdgeAgentAdapter to trigger stats updates after metrics frames.
   */
  scheduleStatsChangedPublic(): void {
    this.scheduleStatsChanged();
  }
}
