/** Finish waiting even if a dependency ignores cancellation, and cancel transports that honor it. */
export async function withDeadline<T>(
  milliseconds: number,
  run: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
): Promise<T> {
  const deadline = new AbortController();
  const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal;
  signal.throwIfAborted();
  let onAbort: () => void;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
  });
  signal.addEventListener('abort', onAbort!, { once: true });
  const timer = setTimeout(() => {
    deadline.abort(new DOMException('Docker or registry did not answer in time', 'TimeoutError'));
  }, milliseconds);
  try {
    return await Promise.race([stopped, run(signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort!);
  }
}
