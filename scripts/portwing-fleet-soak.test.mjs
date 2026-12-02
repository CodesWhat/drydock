import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ABANDONED_STREAM_COUNT,
  AGENT_MAX_STREAMS,
  abandonStreamsThenRequest,
  capabilityPhaseResult,
  hintedRoundTrip,
  logHasConcurrencyRejection,
} from './lib/cancel-phase.mjs';
import { cleanupFleetAgents } from './lib/cleanup-fleet-agents.mjs';

test('deregisters agent components before closing and removing fleet agents', async () => {
  const calls = [];
  const agents = [
    {
      name: 'fleet-agent-0',
      edgeAdapter: {
        ws: {
          close: () => calls.push('close:fleet-agent-0'),
        },
      },
    },
  ];

  await cleanupFleetAgents({
    agents,
    deregisterAgentComponents: async (name) => {
      calls.push(`deregister:start:${name}`);
      await Promise.resolve();
      calls.push(`deregister:end:${name}`);
    },
    removeAgent: (name) => calls.push(`remove:${name}`),
  });

  assert.deepEqual(calls, [
    'deregister:start:fleet-agent-0',
    'deregister:end:fleet-agent-0',
    'close:fleet-agent-0',
    'remove:fleet-agent-0',
  ]);
});

test('continues closing agents after one component cleanup fails', async () => {
  const removed = [];
  const errors = [];
  const agents = [{ name: 'fleet-agent-0' }, { name: 'fleet-agent-1' }];

  await cleanupFleetAgents({
    agents,
    deregisterAgentComponents: async (name) => {
      if (name === 'fleet-agent-0') {
        throw new Error('cleanup failed');
      }
    },
    removeAgent: (name) => removed.push(name),
    onError: (name, error) => errors.push(`${name}:${error.message}`),
  });

  assert.deepEqual(removed, ['fleet-agent-0', 'fleet-agent-1']);
  assert.deepEqual(errors, ['fleet-agent-0:cleanup failed']);
});

test('spawned agents opt into the plaintext loopback controller URL', async () => {
  // portwing v0.9.9 (PR CodesWhat/portwing#201) fails closed on http:// or
  // ws:// controller URLs in edge mode unless ALLOW_INSECURE_EDGE_URL=true.
  // The soak dials http://127.0.0.1 by design, so dropping this opt-in makes
  // every spawned agent exit at config load and the soak time out at 0/8
  // registered. Guard the env wiring at the source level.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('./portwing-fleet-soak.mjs', import.meta.url), 'utf8');
  assert.match(source, /ALLOW_INSECURE_EDGE_URL: 'true'/);
  const envBlock = source.slice(source.indexOf('DRYDOCK_URL:'));
  assert.ok(
    envBlock.indexOf("ALLOW_INSECURE_EDGE_URL: 'true'") > -1,
    'ALLOW_INSECURE_EDGE_URL must be set alongside the plaintext DRYDOCK_URL',
  );
});

test('slow-consumer phases use backpressure and observed eviction budgets', async () => {
  // Portwing v1.4.0 (#503): short pauses backpressure, only a stall past
  // writeWait (10 s) evicts. Observe the actual write-timeout reconnect.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('./portwing-fleet-soak.mjs', import.meta.url), 'utf8');
  assert.match(source, /BACKPRESSURE_PAUSE_MS = 3500/);
  assert.doesNotMatch(source, /EVICTION_PAUSE_MS/);
  assert.match(source, /await observeSlowConsumerReconnect\(/);
  assert.match(source, /hasWriteTimeout:/);
  assert.match(source, /EVICTION_RECONNECT_WAIT_MS = 45_000/);
  assert.match(source, /EVICTION_REPLACEMENT_WAIT_MS = 30_000/);
  assert.match(source, /reconnectTimeoutMs: EVICTION_REPLACEMENT_WAIT_MS/);
  assert.match(source, /backpressurePauses: 0/);
  assert.match(source, /backpressureResumed: 0/);
  assert.match(source, /'short pause backpressured without reconnect'/);
});

test('slow consumer pauses through the websocket, not the raw socket', async () => {
  // ws 8.x receiverOnDrain resumes the raw socket unless ws.pause() set
  // isPaused, so a raw _socket.pause() gets undone under heavy inbound traffic
  // and the agent never hits its write timeout.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('./portwing-fleet-soak.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /_socket/);
  assert.match(source, /slowAdapter\?\.ws\?\.pause/);
  assert.match(source, /slowAdapter\?\.ws\?\.resume/);
  assert.match(source, /pause: \(\) => slowAdapter\.ws\.pause\(\)/);
  assert.match(source, /resume: \(\) => slowAdapter\.ws\.resume\(\)/);
});

test('the soak wires the capability phase and demands every agent', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('./portwing-fleet-soak.mjs', import.meta.url), 'utf8');
  assert.match(source, /edgeAdapter\?\.supportsRequestTimeout/);
  assert.match(source, /edgeAdapter\?\.supportsCancel/);
  assert.match(source, /abandonStreamsThenRequest\(/);
  assert.match(source, /capabilityPhaseResult\(/);
  assert.match(source, /agents: options\.agents/);
});

// An agent that admits `limit` concurrent streams. A stream's slot is freed on
// abort only when the agent honours dd:cancel, which is what the phase proves.
function fakeAgentAdapter({ limit, honoursCancel }) {
  let used = 0;
  const adapter = {
    pendingRequests: new Map(),
    sendStreamRequest(_method, _path, _headers, _body, { signal }) {
      if (used >= limit) {
        return Promise.reject(new Error('concurrent request limit reached'));
      }
      used += 1;
      const id = Symbol('stream');
      adapter.pendingRequests.set(id, { statusCode: 200 });
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          adapter.pendingRequests.delete(id);
          if (honoursCancel) {
            used -= 1;
          }
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    },
    async sendRequest() {
      if (used >= limit) {
        throw new Error('concurrent request limit reached');
      }
      return { statusCode: 200 };
    },
  };
  return adapter;
}

const immediateWaitFor = async (description, predicate) => {
  const value = await predicate();
  if (!value) {
    throw new Error(`timed out waiting for ${description}`);
  }
  return value;
};

test('abandoning more streams than the agent admits still serves a follow-up when cancel works', async () => {
  const adapter = fakeAgentAdapter({ limit: AGENT_MAX_STREAMS, honoursCancel: true });
  const result = await abandonStreamsThenRequest({
    adapter,
    name: 'fleet-agent-0',
    waitFor: immediateWaitFor,
  });
  assert.equal(ABANDONED_STREAM_COUNT > AGENT_MAX_STREAMS, true);
  assert.deepEqual(result, { cancelled: ABANDONED_STREAM_COUNT, followUpServed: true });
});

test('an agent that never frees the abandoned slots fails the follow-up request', async () => {
  const adapter = fakeAgentAdapter({ limit: AGENT_MAX_STREAMS, honoursCancel: false });
  // The 101st abandon cannot even open a stream, so the phase itself fails loudly.
  await assert.rejects(
    abandonStreamsThenRequest({ adapter, name: 'fleet-agent-0', waitFor: immediateWaitFor }),
    /timed out waiting for event stream header 100 on fleet-agent-0/,
  );
});

test('the follow-up is reported unserved when the agent is saturated at the end', async () => {
  const adapter = fakeAgentAdapter({ limit: AGENT_MAX_STREAMS, honoursCancel: true });
  const saturated = {
    ...adapter,
    sendRequest: async () => {
      throw new Error('concurrent request limit reached');
    },
  };
  const result = await abandonStreamsThenRequest({
    adapter: saturated,
    name: 'fleet-agent-0',
    waitFor: immediateWaitFor,
    count: 3,
  });
  assert.deepEqual(result, { cancelled: 3, followUpServed: false });
});

test('hintedRoundTrip sends the hint and reports a 200', async () => {
  const calls = [];
  const adapter = {
    sendRequest: async (...args) => {
      calls.push(args);
      return { statusCode: 200 };
    },
  };
  assert.equal(await hintedRoundTrip(adapter), true);
  assert.deepEqual(calls[0][4], { timeoutMs: 60_000 });
  assert.equal(await hintedRoundTrip({ sendRequest: async () => ({ statusCode: 500 }) }), false);
});

test('detects the agent concurrency rejection in its log', () => {
  assert.equal(
    logHasConcurrencyRejection('level=WARN msg="concurrent request limit reached"'),
    true,
  );
  assert.equal(logHasConcurrencyRejection('level=WARN msg="something else"'), false);
});

const passingPhases = (agents) => ({
  requestTimeoutCapableAgents: agents,
  hintedRequests: agents,
  cancelCapableAgents: agents,
  cancelledStreams: agents * ABANDONED_STREAM_COUNT,
  requestsAfterCancel: agents,
  agentConcurrencyRejections: 0,
});

test('capability phase passes only when every agent was covered', () => {
  assert.deepEqual(capabilityPhaseResult({ phases: passingPhases(8), agents: 8 }), {
    hint: true,
    cancel: true,
  });
});

test('capability phase does not pass vacuously with zero or fewer capable agents', () => {
  const none = {
    requestTimeoutCapableAgents: 0,
    hintedRequests: 0,
    cancelCapableAgents: 0,
    cancelledStreams: 0,
    requestsAfterCancel: 0,
    agentConcurrencyRejections: 0,
  };
  assert.deepEqual(capabilityPhaseResult({ phases: none, agents: 8 }), {
    hint: false,
    cancel: false,
  });
  assert.deepEqual(
    capabilityPhaseResult({
      phases: { ...passingPhases(8), requestTimeoutCapableAgents: 7, hintedRequests: 7 },
      agents: 8,
    }),
    { hint: false, cancel: true },
  );
  assert.equal(
    capabilityPhaseResult({
      phases: { ...passingPhases(8), cancelCapableAgents: 7 },
      agents: 8,
    }).cancel,
    false,
  );
});

test('capability phase fails when a follow-up is refused, a cancel is missed or the limit is hit', () => {
  for (const patch of [
    { requestsAfterCancel: 7 },
    { cancelledStreams: 8 * ABANDONED_STREAM_COUNT - 1 },
    { agentConcurrencyRejections: 1 },
  ]) {
    assert.equal(
      capabilityPhaseResult({ phases: { ...passingPhases(8), ...patch }, agents: 8 }).cancel,
      false,
    );
  }
});
