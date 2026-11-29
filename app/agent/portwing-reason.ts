/**
 * `X-Portwing-Reason` values a Portwing agent sends with a 401, and the words
 * Drydock puts next to them in agent errors.
 *
 * The header is unsigned, so anything that terminates TLS between the
 * controller and the agent can forge it. It only ever decides what an error
 * message says. Nothing in signing, pinning or reconnecting reads it.
 */

const REASON_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_REASON_LENGTH = 64;

export interface PortwingReasonContext {
  /** The signing key ID, substituted into the lock-clearing command. */
  keyId?: string;
}

type HintBuilder = (context: PortwingReasonContext) => string;

const REASON_HINTS: Readonly<Record<string, HintBuilder>> = {
  'audience-mismatch': () =>
    'the agent answering at this address is not the one Drydock signs for. If you replaced the agent on purpose, clear its pinned agent ID from the Agents view or with DELETE /api/v1/agents/{name}/audience-pin.',
  'signature-locked': ({ keyId }) =>
    `this key already signed signature v3 and the agent now refuses older signatures. Drydock signs v3 for a pinned agent, so this means the pin is gone or an older controller is signing. Pin the agent again, or run "portwing signature-lock clear ${keyId ?? '<keyID>'}" on the agent.`,
  'signature-version-too-low': () =>
    'the agent requires a newer signature version than Drydock sent (SIGNATURE_MIN_VERSION). Drydock signs v3 only for a pinned agent, so check that the agent offers v3 and that its ID is pinned.',
  'agent-id-not-persistent': () =>
    'the agent has no AGENT_ID and no persistent state directory, so it cannot accept signature v3. Set AGENT_ID and mount a persistent state directory.',
  'agent-id-not-v3-compatible': () =>
    'the agent AGENT_ID is outside ^[a-z0-9-]{1,64}$, so it cannot accept signature v3. Change AGENT_ID.',
  'state-not-writable': () =>
    'the agent state directory cannot be written, so a v3 lock could not survive a restart and the agent refuses signature v3. Make the state directory writable.',
};

function headerValue(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first !== 'string') {
    return undefined;
  }
  const reason = first.trim();
  return reason.length > 0 && reason.length <= MAX_REASON_LENGTH && REASON_PATTERN.test(reason)
    ? reason
    : undefined;
}

/**
 * The reason carried by a response, an axios error, or a bare headers object.
 * A value that is not a short lowercase slug is ignored, so a hostile agent
 * cannot put free text into a log line or an API response.
 */
export function readPortwingReason(source: unknown): string | undefined {
  if (!source || typeof source !== 'object') {
    return undefined;
  }
  const carrier = source as { response?: unknown; headers?: unknown };
  const response = carrier.response as { headers?: unknown } | undefined;
  const headers = carrier.headers ?? response?.headers ?? source;
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  return headerValue((headers as Record<string, unknown>)['x-portwing-reason']);
}

/** `reason: what it means and what to do`, or the bare reason when it is not a known one. */
export function describePortwingReason(
  reason: string,
  context: PortwingReasonContext = {},
): string {
  const hint = Object.hasOwn(REASON_HINTS, reason) ? REASON_HINTS[reason](context) : undefined;
  return hint ? `${reason}: ${hint}` : reason;
}
