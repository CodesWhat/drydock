const DOCKER_READ_TIMEOUT_MS = 30_000;

/** A read that never answers must not hold up startup or keep an update lock. */
export async function readWithDeadline<T>(read: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          // The status of a gateway timeout, so callers treat it as unanswered.
          Object.assign(new Error(`${what} did not answer within ${DOCKER_READ_TIMEOUT_MS}ms`), {
            statusCode: 504,
          }),
        ),
      DOCKER_READ_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([read, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
