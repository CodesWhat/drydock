import type { ApprovedDigest, Container } from '../model/container.js';

/**
 * Controller half of the Portwing `dd:update-digest` contract.
 *
 * An agent that advertises the capability holds an update to the digest the operator approved:
 * it pulls `repo@digest`, checks the digest that arrived, and leaves the running container
 * untouched on a mismatch. The controller only sends `approvedDigest` to such an agent, and
 * never sends a digest-bound update to one that does not advertise it.
 */
export const CAPABILITY_UPDATE_DIGEST = 'dd:update-digest';

/** `details.reason` Portwing answers (HTTP 409) when the pulled digest is not the approved one. */
export const APPROVED_DIGEST_MISMATCH_REASON = 'approved-digest-mismatch';

/** Shown when an approval names a digest and the agent cannot hold the install to it. */
export const AGENT_DIGEST_UNSUPPORTED_MESSAGE =
  'This approval names an image digest, and the agent does not support digest-bound updates (dd:update-digest), so it was not dispatched. Upgrade the agent to a version that advertises it.';

/** The `approvedDigest` request field, or an empty object when the container carries none. */
export function buildApprovedDigestPayload(
  container: Pick<Container, 'approvedDigest'> | undefined,
): { approvedDigest?: ApprovedDigest } {
  const approved = container?.approvedDigest;
  if (!approved || typeof approved.digest !== 'string' || approved.digest === '') {
    return {};
  }
  return {
    approvedDigest: {
      digest: approved.digest,
      ...(typeof approved.indexDigest === 'string' && approved.indexDigest !== ''
        ? { indexDigest: approved.indexDigest }
        : {}),
    },
  };
}

export function carriesApprovedDigest(
  container: Pick<Container, 'approvedDigest'> | undefined,
): boolean {
  return buildApprovedDigestPayload(container).approvedDigest !== undefined;
}

/** Thrown before sending when a digest-bound update would reach an agent that cannot honor it. */
export class AgentDigestUnsupportedError extends Error {
  constructor(agentName: string) {
    super(`Agent ${agentName}: ${AGENT_DIGEST_UNSUPPORTED_MESSAGE}`);
    this.name = 'AgentDigestUnsupportedError';
  }
}

/** The agent pulled a digest other than the approved one and refused the install. */
export class AgentApprovedDigestMismatchError extends Error {
  readonly expected?: string;
  readonly actual?: string;

  // No `response` is kept on purpose: an agent 409 would make the duplicate-update
  // classifier treat this refusal as a benign conflict and expire the operation silently.
  constructor(detail: { agentError?: string; expected?: string; actual?: string }) {
    const seen =
      detail.expected || detail.actual
        ? ` (approved ${detail.expected ?? 'unknown'}, pulled ${detail.actual ?? 'unknown'})`
        : '';
    super(
      `Approved update refused by the agent: it pulled a digest other than the approved one${seen}. Nothing was changed; the new digest needs its own approval.`,
    );
    this.name = 'AgentApprovedDigestMismatchError';
    this.expected = detail.expected;
    this.actual = detail.actual;
  }
}

/** Reads a Portwing mismatch response (409 with `details.reason`), or undefined for any other error. */
export function parseApprovedDigestMismatch(
  error: unknown,
): AgentApprovedDigestMismatchError | undefined {
  const data = (error as { response?: { data?: unknown } } | undefined)?.response?.data;
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  const details = (data as { details?: unknown }).details;
  if (
    !details ||
    typeof details !== 'object' ||
    (details as { reason?: unknown }).reason !== APPROVED_DIGEST_MISMATCH_REASON
  ) {
    return undefined;
  }
  const { expected, actual } = details as { expected?: unknown; actual?: unknown };
  const agentError = (data as { error?: unknown }).error;
  return new AgentApprovedDigestMismatchError({
    agentError: typeof agentError === 'string' ? agentError : undefined,
    expected: typeof expected === 'string' ? expected : undefined,
    actual: typeof actual === 'string' ? actual : undefined,
  });
}
