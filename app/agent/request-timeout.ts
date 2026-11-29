/**
 * Per-request timeout and cancel contract shared by the Standard (SSE + HTTP)
 * and Edge (WebSocket) Portwing transports.
 *
 * Portwing times out every non-stream Docker call at `REQUEST_TIMEOUT` (30 s by
 * default), which cuts off `stop?t=60` and a long `wait`. An agent that
 * advertises `dd:request-timeout` accepts a per-request hint and answers an
 * overrun with the stable code `request_timeout`. An Edge agent that advertises
 * `dd:cancel` also accepts a `dd:cancel` frame that abandons one in-flight
 * request. Both are additive: the controller only uses them after seeing the
 * capability.
 */

export const REQUEST_TIMEOUT_CAPABILITY = 'dd:request-timeout';
export const CANCEL_CAPABILITY = 'dd:cancel';

/** Stable code on the Edge `error` frame and the Standard `X-Portwing-Code` header. */
export const AGENT_REQUEST_TIMEOUT_CODE = 'request_timeout';
/** Stable code on the Edge `error` frame for a request the agent cancelled. */
export const AGENT_REQUEST_CANCELLED_CODE = 'cancelled';

/** Standard-mode request header that carries the hint (digits only, 7 chars at most). */
export const REQUEST_TIMEOUT_HEADER = 'X-Portwing-Timeout-Ms';
export const AGENT_CODE_HEADER = 'x-portwing-code';

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MIN_REQUEST_TIMEOUT_HINT_MS = 1_000;
export const MAX_REQUEST_TIMEOUT_HINT_MS = 900_000;
/** The controller timer outlives the agent's, so the agent's coded error wins the race. */
export const REQUEST_TIMER_MARGIN_MS = 5_000;
/** Docker waits `t` seconds before killing, then needs time to finish the stop. */
const STOP_DEADLINE_MARGIN_MS = 15_000;

export const AGENT_REQUEST_TIMEOUT_MESSAGE =
  "The agent didn't finish the Docker request in time. The operation may still complete on the host, so check the container's state before retrying.";

export class AgentRequestTimeoutError extends Error {
  readonly code = AGENT_REQUEST_TIMEOUT_CODE;

  constructor(message?: string) {
    super(message || AGENT_REQUEST_TIMEOUT_MESSAGE);
    this.name = 'AgentRequestTimeoutError';
  }
}

export class AgentRequestCancelledError extends Error {
  readonly code = AGENT_REQUEST_CANCELLED_CODE;

  constructor(message?: string) {
    super(message || 'request cancelled');
    this.name = 'AgentRequestCancelledError';
  }
}

/**
 * True for the typed error, and for the docker-modem error a controller-side
 * Docker client throws after the Portwing bridge answered `request_timeout`.
 */
export function isAgentRequestTimeoutError(error: unknown): boolean {
  if (error instanceof AgentRequestTimeoutError) {
    return true;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  const { code, json } = error as { code?: unknown; json?: unknown };
  if (code === AGENT_REQUEST_TIMEOUT_CODE) {
    return true;
  }
  return (
    json !== null &&
    typeof json === 'object' &&
    (json as { reason?: unknown }).reason === AGENT_REQUEST_TIMEOUT_CODE
  );
}

/** Clamp a hint to what the agent accepts: 1 s to 15 min. */
export function clampRequestTimeoutHintMs(hintMs: number): number {
  return Math.min(MAX_REQUEST_TIMEOUT_HINT_MS, Math.max(MIN_REQUEST_TIMEOUT_HINT_MS, hintMs));
}

/** The controller-side timer for a request: the hint plus a margin, or the 30 s default. */
export function requestTimerMs(hintMs: number | undefined): number {
  return hintMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : hintMs + REQUEST_TIMER_MARGIN_MS;
}

function stopHintMs(rawSeconds: string | null): number | undefined {
  if (rawSeconds === null || !/^-?\d+$/.test(rawSeconds)) {
    return undefined;
  }
  const seconds = Number(rawSeconds);
  if (seconds < 0) {
    // `t=-1` waits forever on Docker 25+.
    return MAX_REQUEST_TIMEOUT_HINT_MS;
  }
  const deadlineMs = seconds * 1000 + STOP_DEADLINE_MARGIN_MS;
  // Within the default, the agent's own 30 s deadline already covers it.
  return deadlineMs > DEFAULT_REQUEST_TIMEOUT_MS
    ? clampRequestTimeoutHintMs(deadlineMs)
    : undefined;
}

const DOCKER_VERSION_PREFIX = /^\/v\d+(?:\.\d+)*(?=\/)/;
const STOP_OR_RESTART_PATH = /^\/containers\/[^/]+\/(?:stop|restart)$/;
const LONG_POST_PATH =
  /^(?:\/containers\/[^/]+\/wait|\/images\/load|\/(?:containers|images|volumes|networks|build)\/prune)$/;
const ARCHIVE_PATH = /^\/containers\/[^/]+\/archive$/;

/**
 * The timeout hint a non-stream Docker call needs, or undefined when the
 * agent's 30 s default is enough. `stop`/`restart` with `t` get above their own
 * wait. A container `wait`, an image load, an archive upload and a prune are
 * long by nature, so they get the 15 minute ceiling. A caller that gives up
 * sooner cancels the request instead.
 *
 * Pulls, builds, log tails and exec streams are stream-classified on the agent,
 * which ignores the hint for them, so callers never ask for those.
 */
export function dockerRequestTimeoutHintMs(method: string, target: string): number | undefined {
  const url = new URL(target, 'http://agent.invalid');
  const path = url.pathname.replace(DOCKER_VERSION_PREFIX, '');
  const verb = method.toUpperCase();
  if (verb === 'POST') {
    if (STOP_OR_RESTART_PATH.test(path)) {
      return stopHintMs(url.searchParams.get('t'));
    }
    return LONG_POST_PATH.test(path) ? MAX_REQUEST_TIMEOUT_HINT_MS : undefined;
  }
  return verb === 'PUT' && ARCHIVE_PATH.test(path) ? MAX_REQUEST_TIMEOUT_HINT_MS : undefined;
}

/**
 * The `stop`/`restart` argument carrying the container's own stop timeout.
 * Without `t` the daemon uses the container's StopTimeout, but neither the
 * controller nor the agent can see that, so both would keep their 30 s default
 * and cut a slow stop off. Passing the inspected value explicitly lets
 * dockerRequestTimeoutHintMs scale the deadline. A container without a
 * StopTimeout keeps the daemon default, so no argument is sent.
 */
export function containerStopArgs(inspection: unknown): [] | [{ t: number }] {
  const stopTimeout = (inspection as { Config?: { StopTimeout?: unknown } } | null | undefined)
    ?.Config?.StopTimeout;
  return typeof stopTimeout === 'number' && Number.isInteger(stopTimeout)
    ? [{ t: stopTimeout }]
    : [];
}

/** containerStopArgs for a handle that still needs inspecting; a failed inspect sends no argument. */
export async function containerStopArgsBestEffort(handle: {
  inspect: () => Promise<unknown>;
}): Promise<[] | [{ t: number }]> {
  try {
    return containerStopArgs(await handle.inspect());
  } catch {
    return [];
  }
}
