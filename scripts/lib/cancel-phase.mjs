// Portwing edge mode admits at most 100 concurrent in-flight tunneled requests
// (maxStreams in portwing internal/edge/client.go) and rejects the rest with a
// "concurrent request limit reached" warning. Abandoning more streams than that
// in sequence only leaves the agent usable if each abandon is cancelled there
// (dd:cancel) and frees its slot, so a follow-up request proves the cancel.
export const AGENT_MAX_STREAMS = 100;
export const ABANDONED_STREAM_COUNT = AGENT_MAX_STREAMS + 20;

export function logHasConcurrencyRejection(log) {
  return log.includes('concurrent request limit reached');
}

export async function hintedRoundTrip(adapter, timeoutMs = 60_000) {
  const response = await adapter.sendRequest('GET', '/containers/json', {}, undefined, {
    timeoutMs,
  });
  return response?.statusCode === 200;
}

/**
 * Abandon `count` event streams one after another, then make a follow-up
 * request. Returns how many abandons surfaced as an AbortError and whether the
 * follow-up was served.
 */
export async function abandonStreamsThenRequest({
  adapter,
  name,
  waitFor,
  count = ABANDONED_STREAM_COUNT,
}) {
  let cancelled = 0;
  for (let index = 0; index < count; index += 1) {
    const abandon = new AbortController();
    const stream = adapter
      .sendStreamRequest('GET', '/events', {}, undefined, { signal: abandon.signal })
      .catch((error) => error);
    await waitFor(`event stream header ${index} on ${name}`, () =>
      [...adapter.pendingRequests.values()].some((pending) => pending.statusCode === 200),
    );
    abandon.abort();
    const outcome = await stream;
    await waitFor(
      `cancelled stream ${index} to leave no pending request on ${name}`,
      () => adapter.pendingRequests.size === 0,
    );
    if (outcome?.name === 'AbortError') {
      cancelled += 1;
    }
  }
  let followUpServed = false;
  try {
    const after = await adapter.sendRequest('GET', '/containers/json', {}, undefined);
    followUpServed = after?.statusCode === 200;
  } catch {
    followUpServed = false;
  }
  return { cancelled, followUpServed };
}

/**
 * The capability counts must equal the fleet size: the pinned binary supports
 * both, so a smaller count means the check ran against fewer agents than it
 * claims (or none), not that it passed.
 */
export function capabilityPhaseResult({ phases, agents }) {
  const hint =
    agents > 0 && phases.requestTimeoutCapableAgents === agents && phases.hintedRequests === agents;
  const cancel =
    agents > 0 &&
    phases.cancelCapableAgents === agents &&
    phases.cancelledStreams === agents * ABANDONED_STREAM_COUNT &&
    phases.requestsAfterCancel === agents &&
    phases.agentConcurrencyRejections === 0;
  return { hint, cancel };
}
