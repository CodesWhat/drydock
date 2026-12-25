/**
 * Controller half of the Portwing `dd:request-timeout` contract.
 *
 * The hint is advisory and only ever sent to an agent that advertised the
 * capability. The controller arms its own timer at hint + 5 s so the agent's
 * coded `request_timeout` error wins the race over a generic local timeout.
 */
export const CAPABILITY_REQUEST_TIMEOUT = 'dd:request-timeout';
export const CAPABILITY_CANCEL = 'dd:cancel';
export const TIMEOUT_HINT_HEADER = 'X-Portwing-Timeout-Ms';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_HINT_MS = 1_000;
const MAX_TIMEOUT_HINT_MS = 900_000;
const TIMEOUT_HINT_MARGIN_MS = 5_000;
const STOP_GRACE_MS = 15_000;
const DISK_USAGE_HINT_MS = 300_000;

export function clampTimeoutHintMs(hintMs: number): number {
  return Math.min(MAX_TIMEOUT_HINT_MS, Math.max(MIN_TIMEOUT_HINT_MS, Math.trunc(hintMs)));
}

/** Controller-side timer: hint + 5 s, or the 30 s default without a hint. */
export function controllerTimeoutForHint(hintMs: number | undefined): number {
  return hintMs === undefined
    ? DEFAULT_REQUEST_TIMEOUT_MS
    : clampTimeoutHintMs(hintMs) + TIMEOUT_HINT_MARGIN_MS;
}

/**
 * Docker measures layers and volumes on disk for these reads, which can take
 * over a minute on slow storage.
 */
function measuresDiskUsage(path: string, query: string): boolean {
  return (
    /\/system\/df$/.test(path) ||
    (/\/containers\/json$/.test(path) &&
      ['1', 'true'].includes(new URLSearchParams(query).get('size') ?? ''))
  );
}

/** Hint for a stop or restart, from its `t` grace period in seconds. */
function stopTimeoutHintMs(query: string): number | undefined {
  const raw = new URLSearchParams(query).get('t');
  if (raw === null || !/^-?\d+$/.test(raw)) {
    return undefined;
  }
  const seconds = Number(raw);
  if (seconds < 0) {
    return MAX_TIMEOUT_HINT_MS;
  }
  const hint = seconds * 1000 + STOP_GRACE_MS;
  return hint > DEFAULT_REQUEST_TIMEOUT_MS - TIMEOUT_HINT_MARGIN_MS
    ? clampTimeoutHintMs(hint)
    : undefined;
}

/**
 * Per-request timeout hint for the long Docker calls: stop/restart with `t`,
 * wait, image load, archive upload, prune and the disk usage reads. Returns
 * undefined when the 30 s default is enough.
 */
export function longRequestTimeoutHintMs(method: string, target: string): number | undefined {
  const [rawPath, query = ''] = target.split('?', 2);
  const path = rawPath.replace(/\/+$/, '');
  const verb = method.toUpperCase();
  if (verb === 'PUT') {
    return /\/containers\/[^/]+\/archive$/.test(path) ? MAX_TIMEOUT_HINT_MS : undefined;
  }
  if (verb === 'GET') {
    return measuresDiskUsage(path, query) ? DISK_USAGE_HINT_MS : undefined;
  }
  if (verb !== 'POST') {
    return undefined;
  }
  if (/\/containers\/[^/]+\/(stop|restart)$/.test(path)) {
    return stopTimeoutHintMs(query);
  }
  if (
    /\/containers\/[^/]+\/wait$/.test(path) ||
    /\/images\/load$/.test(path) ||
    /\/prune$/.test(path)
  ) {
    return MAX_TIMEOUT_HINT_MS;
  }
  return undefined;
}

/**
 * The `stop`/`restart` argument carrying the container's own stop timeout.
 * Without `t` the daemon uses the container's StopTimeout, but neither the
 * controller nor the agent can see that, so both would keep their 30 s default
 * and cut a slow stop off. Passing the inspected value explicitly lets
 * longRequestTimeoutHintMs scale the deadline. A container without a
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
