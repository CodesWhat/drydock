export function observedWriteTimeout(log) {
  return (
    log.includes('websocket write failed') &&
    log.includes('i/o timeout') &&
    log.includes('evicting controller connection')
  );
}

// Two phases, because the controller side of an evicted connection can't
// notice the eviction while it stays paused. Portwing closes the old socket,
// but a paused ws never reads the close frame or FIN, so the controller keeps
// the agent registered and rejects the replacement hello as
// agent-already-connected (app/api/portwing-ws.ts). Waiting for the
// replacement with the socket still paused therefore only succeeds when the
// controller happens to write to the dead socket. Hold the pause until the
// agent log shows the write timeout, then resume so the old session can close.
export async function observeSlowConsumerReconnect({
  socket,
  startStream,
  waitFor,
  findReplacement,
  hasWriteTimeout,
  timeoutMs,
  reconnectTimeoutMs = 30_000,
}) {
  let frames = 0;
  let paused = false;
  const stream = startStream(() => {
    frames += 1;
  });
  try {
    await waitFor('follow stream frames before eviction pause', () => frames > 0);
    socket.pause();
    paused = true;
    await waitFor(
      'slow-consumer write-timeout eviction',
      () => (hasWriteTimeout() ? true : undefined),
      timeoutMs,
    );
    socket.resume();
    paused = false;
    return await waitFor(
      'replacement connection after slow-consumer eviction',
      () => findReplacement(),
      reconnectTimeoutMs,
    );
  } finally {
    if (paused) socket.resume();
    stream?.cancel?.();
  }
}
