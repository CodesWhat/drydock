export const DOCKER_READ_TIMEOUT_MS = 30_000;
export const DOCKER_CLEANUP_TIMEOUT_MS = 300_000;
const MIN_RETRY_TIMEOUT_MS = 1_000;

export class DockerReadTimeoutError extends Error {
  // The status of a gateway timeout, so callers treat it as unanswered.
  readonly statusCode = 504;
}

/** For the places that tolerate a failed read but must not tolerate one that never answered. */
export function isDockerReadTimeout(error: unknown): error is DockerReadTimeoutError {
  return error instanceof DockerReadTimeoutError;
}

/**
 * A health gate that ran out of time without an answer to its last look, so the
 * container may be healthy. No status code: an update still rolls back on it.
 */
export class HealthGateUnansweredError extends Error {
  override readonly name = 'HealthGateUnansweredError';
}

/**
 * A read that never answers must not hold up startup or keep an update lock.
 * On a call that changes something its outcome would be unknown, so only use it there where
 * that is acceptable, as it is for removing a leftover.
 */
export async function readWithDeadline<Read>(
  // Inferred from the whole argument so an untyped Docker handle stays untyped.
  read: Read,
  what: string,
  timeoutMs = DOCKER_READ_TIMEOUT_MS,
): Promise<Awaited<Read>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new DockerReadTimeoutError(`${what} did not answer within ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([read, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask again when a read never answers; any other failure is thrown at once.
 * The abandoned request stays open, so this is for pure reads only.
 */
export async function retryStalledRead<Read>(
  read: () => Read,
  what: string,
  attempts = 2,
  getRemainingMs: () => number = () => Number.POSITIVE_INFINITY,
): Promise<Awaited<Read>> {
  for (let attempt = 1; ; attempt += 1) {
    // No attempt waits past the caller's deadline, beyond a moment to answer in.
    const timeoutMs = Math.max(
      MIN_RETRY_TIMEOUT_MS,
      Math.min(DOCKER_READ_TIMEOUT_MS, getRemainingMs()),
    );
    try {
      return await readWithDeadline(read(), what, timeoutMs);
    } catch (error: unknown) {
      if (attempt >= attempts || !isDockerReadTimeout(error) || getRemainingMs() <= 0) {
        throw error;
      }
    }
  }
}
