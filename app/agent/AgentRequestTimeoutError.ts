/**
 * Portwing's stable code for a Docker round trip that exceeded the agent's
 * deadline (default, auto-deadline or the controller's per-request hint).
 * Carried on the edge `error` frame and, on a standard agent, as the
 * `X-Portwing-Code` header of a 504.
 */
export const AGENT_REQUEST_TIMEOUT_CODE = 'request_timeout';

/** The `reason` PortwingDockerBridge puts in the JSON body of its 504 for a request timeout. */
const BRIDGE_REQUEST_TIMEOUT_REASON = 'request-timeout';

/**
 * Code for a round trip the controller gave up on because the agent said
 * nothing in time (a dropped link, a restarting agent). Controller-observed,
 * so it carries no word on what Docker did.
 */
export const AGENT_RESPONSE_TIMEOUT_CODE = 'response_timeout';

/** The `reason` PortwingDockerBridge puts in the JSON body of its 504 for a controller-side timeout. */
export const BRIDGE_RESPONSE_TIMEOUT_REASON = 'response-timeout';

/** Portwing's stable code on an `error` frame or `stream_end` for a request the agent cancelled. */
export const AGENT_REQUEST_CANCELLED_CODE = 'cancelled';

export const AGENT_REQUEST_TIMEOUT_MESSAGE =
  'The agent timed out waiting for Docker. The operation may still have completed; check the container state before retrying.';

export const AGENT_RESPONSE_TIMEOUT_MESSAGE =
  'No response from the agent in time. The action may still have completed, so check the container state before retrying.';

export class AgentRequestTimeoutError extends Error {
  readonly code = AGENT_REQUEST_TIMEOUT_CODE;

  constructor(message?: string) {
    super(message ? `${message}. ${AGENT_REQUEST_TIMEOUT_MESSAGE}` : AGENT_REQUEST_TIMEOUT_MESSAGE);
    this.name = 'AgentRequestTimeoutError';
  }
}

/**
 * The controller's own timer fired before the agent answered. Unlike
 * AgentRequestTimeoutError (the agent reporting that Docker was slow), this says
 * nothing about Docker: the link may have dropped mid-restart.
 */
export class AgentResponseTimeoutError extends Error {
  readonly code = AGENT_RESPONSE_TIMEOUT_CODE;

  constructor(message?: string) {
    super(
      message ? `${message}. ${AGENT_RESPONSE_TIMEOUT_MESSAGE}` : AGENT_RESPONSE_TIMEOUT_MESSAGE,
    );
    this.name = 'AgentResponseTimeoutError';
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
  if (json === null || typeof json !== 'object') {
    return false;
  }
  const { reason } = json as { reason?: unknown };
  return reason === AGENT_REQUEST_TIMEOUT_CODE || reason === BRIDGE_REQUEST_TIMEOUT_REASON;
}

/**
 * True for the typed controller-side error, and for the docker-modem error a
 * controller-side Docker client throws after the Portwing bridge answered
 * `response-timeout`.
 */
export function isAgentResponseTimeoutError(error: unknown): boolean {
  if (error instanceof AgentResponseTimeoutError) {
    return true;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  const { code, json } = error as { code?: unknown; json?: unknown };
  if (code === AGENT_RESPONSE_TIMEOUT_CODE) {
    return true;
  }
  if (json === null || typeof json !== 'object') {
    return false;
  }
  const { reason } = json as { reason?: unknown };
  return reason === AGENT_RESPONSE_TIMEOUT_CODE || reason === BRIDGE_RESPONSE_TIMEOUT_REASON;
}
