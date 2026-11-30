import assert from 'node:assert/strict';
import test from 'node:test';

test('keeps the socket paused until the write timeout, then resumes so the old session can close', async () => {
  const { observeSlowConsumerReconnect } = await import('./lib/slow-consumer-reconnect.mjs');
  const calls = [];
  const replacement = { generation: 2 };
  let onChunk;
  let paused = false;
  let ready = false;
  let timedOut = false;
  let oldSessionClosed = false;

  const result = await observeSlowConsumerReconnect({
    socket: {
      pause() {
        assert.ok(ready, 'the stream must deliver a frame before pausing');
        paused = true;
        calls.push('pause');
      },
      resume() {
        assert.ok(timedOut, 'resume only after the observed write timeout');
        paused = false;
        // The controller reads the close only once the ws is resumed.
        oldSessionClosed = true;
        calls.push('resume');
      },
    },
    startStream(callback) {
      onChunk = callback;
      calls.push('start');
      return { cancel: () => calls.push('cancel') };
    },
    async waitFor(description, predicate, timeoutMs) {
      for (let tick = 0; tick < 50; tick += 1) {
        if (!paused && !ready && tick === 8) {
          ready = true;
          onChunk();
        }
        if (paused && tick === 30) timedOut = true;
        const value = predicate();
        if (value) {
          if (paused) assert.equal(timeoutMs, 45_000);
          if (description.startsWith('replacement')) assert.equal(timeoutMs, 12_345);
          return value;
        }
        await Promise.resolve();
      }
      throw new Error(`timed out: ${description}`);
    },
    // The replacement can only register once the paused session has closed.
    findReplacement: () => (oldSessionClosed ? replacement : undefined),
    hasWriteTimeout: () => timedOut,
    timeoutMs: 45_000,
    reconnectTimeoutMs: 12_345,
  });

  assert.equal(result, replacement);
  assert.deepEqual(calls, ['start', 'pause', 'resume', 'cancel']);
});

test('the replacement is awaited only after the socket resumes', async () => {
  const { observeSlowConsumerReconnect } = await import('./lib/slow-consumer-reconnect.mjs');
  let paused = false;
  let resumed = false;
  const replacement = { generation: 2 };
  const result = await observeSlowConsumerReconnect({
    socket: {
      pause: () => {
        paused = true;
      },
      resume: () => {
        resumed = true;
      },
    },
    startStream(onChunk) {
      onChunk();
      return { cancel() {} };
    },
    waitFor: async (_description, predicate) => predicate(),
    // Mirrors portwing-ws.ts: agent-already-connected until the old session closes.
    findReplacement: () => (resumed ? replacement : undefined),
    hasWriteTimeout: () => paused,
    timeoutMs: 45_000,
  });
  assert.equal(result, replacement);
});

test('no write timeout fails the observation and still resumes the socket', async () => {
  const { observeSlowConsumerReconnect } = await import('./lib/slow-consumer-reconnect.mjs');
  const calls = [];
  let waits = 0;
  await assert.rejects(
    observeSlowConsumerReconnect({
      socket: { pause: () => calls.push('pause'), resume: () => calls.push('resume') },
      startStream(onChunk) {
        onChunk();
        return { cancel: () => calls.push('cancel') };
      },
      async waitFor(_description, predicate) {
        waits += 1;
        if (waits === 1) return predicate();
        assert.equal(predicate(), undefined);
        throw new Error('no write-timeout eviction');
      },
      findReplacement: () => ({ generation: 2 }),
      hasWriteTimeout: () => false,
      timeoutMs: 45_000,
    }),
    /no write-timeout eviction/,
  );
  assert.deepEqual(calls, ['pause', 'resume', 'cancel']);
});

test('a missing replacement after the write timeout resumes once and fails', async () => {
  const { observeSlowConsumerReconnect } = await import('./lib/slow-consumer-reconnect.mjs');
  const calls = [];
  let waits = 0;
  await assert.rejects(
    observeSlowConsumerReconnect({
      socket: { pause: () => calls.push('pause'), resume: () => calls.push('resume') },
      startStream(onChunk) {
        onChunk();
        return { cancel: () => calls.push('cancel') };
      },
      async waitFor(_description, predicate) {
        waits += 1;
        if (waits < 3) return predicate();
        assert.equal(predicate(), undefined);
        throw new Error('no replacement');
      },
      findReplacement: () => undefined,
      hasWriteTimeout: () => true,
      timeoutMs: 45_000,
    }),
    /no replacement/,
  );
  assert.deepEqual(calls, ['pause', 'resume', 'cancel']);
});

test('startup failure cancels the stream without pausing the socket', async () => {
  const { observeSlowConsumerReconnect } = await import('./lib/slow-consumer-reconnect.mjs');
  const calls = [];
  await assert.rejects(
    observeSlowConsumerReconnect({
      socket: { pause: () => calls.push('pause'), resume: () => calls.push('resume') },
      startStream: () => ({ cancel: () => calls.push('cancel') }),
      waitFor: async () => {
        throw new Error('no frames');
      },
      findReplacement: () => undefined,
      hasWriteTimeout: () => false,
      timeoutMs: 45_000,
    }),
    /no frames/,
  );
  assert.deepEqual(calls, ['cancel']);
});

test('write-timeout evidence requires both the timed-out write and eviction', async () => {
  const { observedWriteTimeout } = await import('./lib/slow-consumer-reconnect.mjs');
  const failed = 'level=WARN msg="websocket write failed" error="write tcp: i/o timeout"';
  const evicted = 'level=WARN msg="evicting controller connection" reason="write failed"';
  assert.equal(observedWriteTimeout(failed), false);
  assert.equal(observedWriteTimeout(evicted), false);
  assert.equal(observedWriteTimeout(`${failed}\n${evicted}`), true);
  assert.equal(
    observedWriteTimeout(`${failed.replace('i/o timeout', 'connection reset')}\n${evicted}`),
    false,
  );
});
