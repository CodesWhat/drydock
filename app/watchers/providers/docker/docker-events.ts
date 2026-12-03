import type Dockerode from 'dockerode';
import { getErrorMessageProperty } from '../../../util/error.js';

export const DOCKER_EVENTS_RECONNECT_BASE_DELAY_MS = 1000;
const DOCKER_EVENTS_RECONNECT_MAX_DELAY_MS = 30 * 1000;

const DOCKER_CONTAINER_EVENT_TYPES = [
  'create',
  'destroy',
  'start',
  'stop',
  'pause',
  'unpause',
  'die',
  'oom',
  'update',
  'rename',
  'health_status',
] as const;

interface DockerEventsStream {
  removeAllListeners?: (event: string) => void;
  destroy?: () => void;
  toString: () => string;
}

interface DockerEventsState {
  configuration: {
    watchevents?: boolean;
  };
  isDockerEventsListenerActive: boolean;
  dockerEventsReconnectTimeout?: ReturnType<typeof setTimeout>;
  dockerEventsReconnectDelayMs: number;
  dockerEventsReconnectAttempt: number;
  dockerEventsStream?: DockerEventsStream;
  dockerEventsBuffer: string;
  log?: {
    info?: (message: string) => void;
    warn?: (message: string) => void;
    debug?: (message: string) => void;
  };
}

interface DockerEventsReconnectDependencies {
  cleanupDockerEventsStream: (destroy?: boolean) => void;
  listenDockerEvents: () => Promise<void>;
}

interface DockerEventsStreamFailureDependencies {
  scheduleDockerEventsReconnect: (reason: string, err?: unknown) => void;
}

function stringifyDockerEventChunk(dockerEventChunk: unknown): string {
  if (typeof dockerEventChunk === 'string') {
    return dockerEventChunk;
  }
  if (
    dockerEventChunk &&
    typeof (dockerEventChunk as { toString?: unknown }).toString === 'function'
  ) {
    return (dockerEventChunk as { toString: () => string }).toString();
  }
  return '';
}

function isDockerEventsReconnectEnabled(state: DockerEventsState) {
  return Boolean(state.configuration.watchevents && state.isDockerEventsListenerActive);
}

function logPendingReconnect(state: DockerEventsState, reason: string) {
  if (state.log && typeof state.log.debug === 'function') {
    state.log.debug(`Docker event stream reconnect already scheduled; ignoring "${reason}" signal`);
  }
}

function logReconnectScheduled(
  state: DockerEventsState,
  reason: string,
  err: unknown,
  reconnectDelayMs: number,
) {
  const reconnectErrorMessage = getErrorMessageProperty(err) ?? '';
  const errorMessage = reconnectErrorMessage ? ` (${reconnectErrorMessage})` : '';
  // First reconnect is expected (proxy timeout, network blip) — log as info.
  // Subsequent attempts indicate a real problem — escalate to warn.
  const isFirstAttempt = state.dockerEventsReconnectAttempt <= 1;
  const logFn = isFirstAttempt ? state.log?.info : state.log?.warn;
  if (logFn) {
    logFn.call(
      state.log,
      `Docker event stream ${reason}${errorMessage}; reconnect attempt #${state.dockerEventsReconnectAttempt} in ${reconnectDelayMs}ms`,
    );
  }
}

function logReconnectFailure(state: DockerEventsState, reconnectError: unknown) {
  const reconnectErrorMessage = getErrorMessageProperty(reconnectError) ?? '';
  const errorMessage = reconnectErrorMessage ? ` (${reconnectErrorMessage})` : '';
  if (state.log && typeof state.log.warn === 'function') {
    state.log.warn(
      `Docker event stream reconnect attempt #${state.dockerEventsReconnectAttempt} failed${errorMessage}`,
    );
  }
}

async function attemptDockerEventsReconnect(
  state: DockerEventsState,
  dependencies: DockerEventsReconnectDependencies,
  maxDelayMs: number,
) {
  state.dockerEventsReconnectTimeout = undefined;
  if (!isDockerEventsReconnectEnabled(state)) {
    return;
  }

  try {
    await dependencies.listenDockerEvents();
  } catch (reconnectError: unknown) {
    logReconnectFailure(state, reconnectError);
    scheduleDockerEventsReconnect(
      state,
      dependencies,
      'reconnect failure',
      reconnectError,
      maxDelayMs,
    );
  }
}

export function resetDockerEventsReconnectBackoff(
  state: DockerEventsState,
  baseDelayMs = DOCKER_EVENTS_RECONNECT_BASE_DELAY_MS,
) {
  state.dockerEventsReconnectAttempt = 0;
  state.dockerEventsReconnectDelayMs = baseDelayMs;
}

export function cleanupDockerEventsStream(state: DockerEventsState, destroy = false) {
  if (!state.dockerEventsStream) {
    return;
  }

  const stream = state.dockerEventsStream;
  state.dockerEventsStream = undefined;

  if (typeof stream.removeAllListeners === 'function') {
    stream.removeAllListeners('data');
    stream.removeAllListeners('error');
    stream.removeAllListeners('close');
    stream.removeAllListeners('end');
  }

  if (destroy && typeof stream.destroy === 'function') {
    stream.destroy();
  }
}

export function scheduleDockerEventsReconnect(
  state: DockerEventsState,
  dependencies: DockerEventsReconnectDependencies,
  reason: string,
  err?: unknown,
  maxDelayMs = DOCKER_EVENTS_RECONNECT_MAX_DELAY_MS,
) {
  if (!isDockerEventsReconnectEnabled(state)) {
    return;
  }

  if (state.dockerEventsReconnectTimeout) {
    logPendingReconnect(state, reason);
    return;
  }

  dependencies.cleanupDockerEventsStream(false);
  state.dockerEventsBuffer = '';
  state.dockerEventsReconnectAttempt += 1;
  const reconnectDelayMs = state.dockerEventsReconnectDelayMs;
  logReconnectScheduled(state, reason, err, reconnectDelayMs);
  state.dockerEventsReconnectDelayMs = Math.min(state.dockerEventsReconnectDelayMs * 2, maxDelayMs);

  state.dockerEventsReconnectTimeout = setTimeout(async () => {
    await attemptDockerEventsReconnect(state, dependencies, maxDelayMs);
  }, reconnectDelayMs);
}

export function onDockerEventsStreamFailure(
  state: DockerEventsState,
  dependencies: DockerEventsStreamFailureDependencies,
  stream: unknown,
  reason: string,
  err?: unknown,
) {
  if (stream !== state.dockerEventsStream) {
    return;
  }
  dependencies.scheduleDockerEventsReconnect(reason, err);
}

export function isRecoverableDockerEventParseError(error: unknown) {
  const message = (getErrorMessageProperty(error) ?? '').toLowerCase();
  return (
    message.includes('unexpected end of json input') ||
    message.includes('unterminated string in json')
  );
}

export function splitDockerEventChunk(buffer: string, dockerEventChunk: unknown) {
  const chunkContent = `${buffer}${stringifyDockerEventChunk(dockerEventChunk)}`;
  const payloads = chunkContent.split('\n');
  const lastPayload = payloads.pop();

  return {
    payloads,
    buffer: lastPayload || '',
  };
}

export function shouldAttemptBufferedPayloadParse(buffer: string) {
  const bufferedPayload = buffer.trim();
  return bufferedPayload !== '' && bufferedPayload.startsWith('{') && bufferedPayload.endsWith('}');
}

export interface DockerEventTimestamp {
  /** Daemon event time in nanoseconds when the daemon reported `timeNano`. */
  nano?: bigint;
  /** Daemon event time in whole seconds. */
  seconds: number;
}

/**
 * Read the daemon's own timestamp off an event (never the local clock, remote
 * hosts skew). `timeNano` wins over `time` when present.
 */
export function getDockerEventTimestamp(dockerEvent: unknown): DockerEventTimestamp | undefined {
  if (!dockerEvent || typeof dockerEvent !== 'object') {
    return undefined;
  }
  const { timeNano, time } = dockerEvent as { timeNano?: unknown; time?: unknown };
  if (typeof timeNano === 'number' || typeof timeNano === 'string') {
    try {
      const nano = BigInt(timeNano);
      if (nano > 0n) {
        return { nano, seconds: Number(nano / 1_000_000_000n) };
      }
    } catch {
      // fall through to `time`
    }
  }
  if (typeof time === 'number' && Number.isFinite(time) && time > 0) {
    return { seconds: Math.trunc(time) };
  }
  return undefined;
}

const DOCKER_SYSTEM_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Parse the daemon clock from a `/info` payload (`SystemTime`, RFC 3339 with 0
 * to 9 fractional digits and a Z or numeric offset). Returns undefined for
 * anything else, so a caller can fall back instead of trusting the local clock.
 */
export function parseDockerSystemTime(info: unknown): DockerEventTimestamp | undefined {
  if (!info || typeof info !== 'object') {
    return undefined;
  }
  const { SystemTime: systemTime } = info as { SystemTime?: unknown };
  if (typeof systemTime !== 'string') {
    return undefined;
  }
  const match = DOCKER_SYSTEM_TIME_PATTERN.exec(systemTime.trim());
  if (!match) {
    return undefined;
  }
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const parts = [year, month, day, hour, minute, second].map(Number);
  const [y, mo, d, h, mi, sec] = parts;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59) {
    return undefined;
  }
  const utcMs = Date.UTC(y, mo - 1, d, h, mi, sec);
  if (Number.isNaN(utcMs) || new Date(utcMs).getUTCDate() !== d) {
    return undefined;
  }
  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const digits = zone.replace(':', '');
    const offsetHours = Number(digits.slice(1, 3));
    const offsetMins = Number(digits.slice(3, 5));
    if (offsetHours > 23 || offsetMins > 59) {
      return undefined;
    }
    offsetMinutes = (offsetHours * 60 + offsetMins) * (digits[0] === '-' ? -1 : 1);
  }
  const epochSeconds = Math.trunc(utcMs / 1000) - offsetMinutes * 60;
  if (epochSeconds <= 0) {
    return undefined;
  }
  const nano = BigInt(epochSeconds) * 1_000_000_000n + BigInt((fraction ?? '').padEnd(9, '0') || 0);
  return { nano, seconds: epochSeconds };
}

/**
 * The `since` value for a reconnect: seconds, with the nanosecond fraction as a
 * string when `timeNano` is known. Docker treats `since` as inclusive.
 */
export function formatDockerEventsSince(timestamp: DockerEventTimestamp): number | string {
  if (timestamp.nano === undefined) {
    return timestamp.seconds;
  }
  const fraction = (timestamp.nano % 1_000_000_000n).toString().padStart(9, '0');
  return `${timestamp.nano / 1_000_000_000n}.${fraction}`;
}

export function getDockerEventsOptions(since?: number | string): Dockerode.GetEventsOptions {
  return {
    // dockerode types `since` as number, but the daemon accepts "sec.nanos" strings.
    ...(since === undefined ? {} : { since: since as number }),
    filters: {
      type: ['container'],
      event: [...DOCKER_CONTAINER_EVENT_TYPES],
    },
  };
}
