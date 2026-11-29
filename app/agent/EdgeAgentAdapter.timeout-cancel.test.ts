/**
 * Mock-agent tests for the Portwing dd:request-timeout and dd:cancel contract
 * on the Edge transport (PORTWING-30S-CAP).
 */

import * as eventModule from '../event/index.js';
import * as registryModule from '../registry/index.js';
import { AgentClient } from './AgentClient.js';
import { EdgeAgentAdapter, type WebSocketLike } from './EdgeAgentAdapter.js';
import * as manager from './manager.js';
import { AgentRequestCancelledError, AgentRequestTimeoutError } from './request-timeout.js';

vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })),
  },
}));
vi.mock('./agent-version-alerts.js', () => ({ checkAgentVersion: vi.fn() }));
vi.mock('../event/index.js', () => ({
  emitAgentConnected: vi.fn().mockResolvedValue(undefined),
  emitAgentDisconnected: vi.fn().mockResolvedValue(undefined),
  emitAgentStatsChanged: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../registry/index.js', () => ({
  deregisterAgentComponents: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./manager.js', () => {
  let current: { name: string } | undefined;
  return {
    addAgent: vi.fn((client: { name: string }) => {
      current = client;
    }),
    removeAgent: vi.fn((name: string) => {
      if (current?.name === name) {
        current = undefined;
        return true;
      }
      return false;
    }),
    getAgent: vi.fn((name: string) => (current?.name === name ? current : undefined)),
    getAgents: vi.fn(() => (current ? [current] : [])),
  };
});

const { MockAgentClient } = vi.hoisted(() => {
  class _MockAgentClient {
    name: string;
    isConnected = false;
    info: Record<string, unknown> = {};
    stop = vi.fn();
    constructor(name: string) {
      this.name = name;
    }
  }
  return { MockAgentClient: _MockAgentClient };
});
vi.mock('./AgentClient.js', () => ({ AgentClient: MockAgentClient }));

type Callback = (error?: Error) => void;

function createWs() {
  const frames: string[] = [];
  const callbacks: Callback[] = [];
  const ws = {
    frames,
    callbacks,
    send: vi.fn((data: string, callback?: Callback) => {
      frames.push(data);
      if (callback) callbacks.push(callback);
    }),
    close: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  };
  return ws satisfies WebSocketLike & { frames: string[]; callbacks: Callback[] };
}

const BOTH = ['dd:request-timeout', 'dd:cancel', 'edge-request-body-stream'];

function setup(capabilities: string[] = BOTH) {
  const ws = createWs();
  const client = new AgentClient('edge-1', {
    host: 'http://edge-agent-placeholder',
    port: 0,
    secret: '',
  });
  const adapter = new EdgeAgentAdapter(client, ws, { capabilities });
  const parsed = () => ws.frames.map((frame) => JSON.parse(frame) as { type: string; data: any });
  const ofType = (type: string) => parsed().filter((frame) => frame.type === type);
  const requestId = () => ofType('request')[0].data.requestId as string;
  const reply = (type: string, data: Record<string, unknown>) =>
    adapter['onMessage'](JSON.stringify({ type, data }));
  return { adapter, ws, parsed, ofType, requestId, reply };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('dd:request-timeout hint', () => {
  test('advertised capabilities are recorded', () => {
    const none = setup([]).adapter;
    expect(none.supportsRequestTimeout).toBe(false);
    expect(none.supportsCancel).toBe(false);
    const both = setup().adapter;
    expect(both.supportsRequestTimeout).toBe(true);
    expect(both.supportsCancel).toBe(true);
    const noCapabilities = new EdgeAgentAdapter(
      new AgentClient('edge-2', { host: 'http://edge-agent-placeholder', port: 0, secret: '' }),
      createWs(),
    );
    expect(noCapabilities.supportsRequestTimeout).toBe(false);
    expect(noCapabilities.supportsCancel).toBe(false);
  });

  test('sends timeoutMs and arms the timer at hint + 5 s once the agent advertised it', async () => {
    vi.useFakeTimers();
    const { adapter, ofType } = setup();
    const result = adapter
      .sendRequest('POST', '/containers/x/stop?t=60', {}, undefined, { timeoutHintMs: 75_000 })
      .catch((error: unknown) => error);

    expect(ofType('request')[0].data).toMatchObject({
      method: 'POST',
      path: '/containers/x/stop?t=60',
      timeoutMs: 75_000,
    });
    await vi.advanceTimersByTimeAsync(79_999);
    expect(adapter['pendingRequests'].size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const error = await result;
    expect(error).toBeInstanceOf(AgentRequestTimeoutError);
    expect((error as Error).message).toMatch(/timed out after 80000ms/);
    expect(adapter['pendingRequests'].size).toBe(0);
  });

  test('a response inside the extended window resolves and clears the timer', async () => {
    vi.useFakeTimers();
    const { adapter, requestId, reply } = setup();
    const result = adapter.sendRequest('POST', '/containers/x/wait', {}, undefined, {
      timeoutHintMs: 900_000,
    });
    await vi.advanceTimersByTimeAsync(90_000);
    await reply('response', { requestId: requestId(), statusCode: 200 });
    await expect(result).resolves.toMatchObject({ statusCode: 200 });
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([
    [500, 1000],
    [2_000_000, 900_000],
  ])('clamps a %d ms hint to %d ms on the wire', (hint, expected) => {
    const { adapter, ofType } = setup();
    void adapter
      .sendRequest('POST', '/containers/x/wait', {}, undefined, { timeoutHintMs: hint })
      .catch(() => {});
    expect(ofType('request')[0].data.timeoutMs).toBe(expected);
  });

  test('never sends the hint, nor widens the timer, to an agent that did not advertise it', async () => {
    vi.useFakeTimers();
    const { adapter, ofType } = setup(['dd:cancel']);
    const result = adapter
      .sendRequest('POST', '/containers/x/wait', {}, undefined, { timeoutHintMs: 900_000 })
      .catch((error: unknown) => error);

    expect(ofType('request')[0].data).not.toHaveProperty('timeoutMs');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toBeInstanceOf(AgentRequestTimeoutError);
  });

  test('a request without a hint keeps the 30 s timer and sends no timeoutMs', async () => {
    vi.useFakeTimers();
    const { adapter, ofType } = setup();
    const result = adapter.sendRequest('GET', '/containers/json').catch((e: unknown) => e);
    expect(ofType('request')[0].data).not.toHaveProperty('timeoutMs');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toBeInstanceOf(AgentRequestTimeoutError);
  });

  test('streaming requests accept the option but time out on inactivity', async () => {
    vi.useFakeTimers();
    const { adapter, ofType } = setup();
    const result = adapter
      .sendStreamRequest('GET', '/events', {}, undefined, { timeoutHintMs: 60_000 })
      .catch((e: unknown) => e);
    expect(ofType('request')[0].data.timeoutMs).toBe(60_000);
    await vi.advanceTimersByTimeAsync(65_000);
    const error = await result;
    expect(error).toBeInstanceOf(AgentRequestTimeoutError);
    expect((error as Error).message).toMatch(/^Stream request .* timed out after 65000ms/);
  });
});

describe('typed error frames', () => {
  test('an agent request_timeout error frame rejects with a typed error', async () => {
    const { adapter, requestId, reply } = setup();
    const result = adapter.sendRequest('POST', '/containers/x/stop?t=60');
    await reply('error', {
      requestId: requestId(),
      code: 'request_timeout',
      message: 'docker request exceeded 1m15s',
    });
    const error = await result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentRequestTimeoutError);
    expect((error as AgentRequestTimeoutError).code).toBe('request_timeout');
    expect((error as Error).message).toBe('docker request exceeded 1m15s');
  });

  test('an agent cancelled error frame rejects with a cancelled error', async () => {
    const { adapter, requestId, reply } = setup();
    const result = adapter.sendRequest('GET', '/containers/json');
    await reply('error', {
      requestId: requestId(),
      code: 'cancelled',
      message: 'request cancelled',
    });
    const error = await result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentRequestCancelledError);
    expect((error as AgentRequestCancelledError).code).toBe('cancelled');
  });

  test('an error frame without a known code stays a plain error', async () => {
    const { adapter, requestId, reply } = setup();
    const result = adapter.sendRequest('GET', '/containers/json');
    await reply('error', { requestId: requestId(), code: 'something-else', message: 'boom' });
    const error = (await result.catch((e: unknown) => e)) as Error;
    expect(error).not.toBeInstanceOf(AgentRequestTimeoutError);
    expect(error.message).toBe('boom');
  });

  test('a stream cancelled after its header rejects the pending stream', async () => {
    const { adapter, requestId, reply } = setup();
    const result = adapter.sendStreamRequest('GET', '/events');
    const id = requestId();
    await reply('response', { requestId: id, statusCode: 200, isStream: true });
    await reply('stream', { requestId: id, data: Buffer.from('chunk').toString('base64') });
    await reply('stream_end', { requestId: id, reason: 'cancelled' });
    const error = await result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentRequestCancelledError);
    expect(adapter['pendingRequests'].size).toBe(0);
  });

  test('a normal stream_end still resolves with the assembled body', async () => {
    const { adapter, requestId, reply } = setup();
    const result = adapter.sendStreamRequest('GET', '/events');
    const id = requestId();
    await reply('response', { requestId: id, statusCode: 200, isStream: true });
    await reply('stream', { requestId: id, data: Buffer.from('chunk').toString('base64') });
    await reply('stream_end', { requestId: id, reason: 'complete' });
    await expect(result).resolves.toMatchObject({ complete: true, body: Buffer.from('chunk') });
  });

  test('cancelled frames for requests the controller already dropped are ignored', async () => {
    vi.useFakeTimers();
    const { adapter, requestId, reply } = setup();
    const controller = new AbortController();
    const result = adapter
      .sendStreamRequest('GET', '/events', {}, undefined, { signal: controller.signal })
      .catch(() => {});
    const id = requestId();
    controller.abort();
    await result;
    await expect(reply('stream_end', { requestId: id, reason: 'cancelled' })).resolves.toBe(
      undefined,
    );
    await expect(
      reply('error', { requestId: id, code: 'cancelled', message: 'request cancelled' }),
    ).resolves.toBe(undefined);
    await expect(reply('response', { requestId: id, statusCode: 200 })).resolves.toBe(undefined);
    expect(adapter['pendingRequests'].size).toBe(0);
  });
});

describe('dd:cancel', () => {
  test('a stream response over the size limit sends dd:cancel so the agent stops pumping', async () => {
    const { adapter, ofType, requestId, reply } = setup();
    const result = adapter.sendStreamRequest('GET', '/events').catch((e: unknown) => e);
    const id = requestId();
    await reply('response', { requestId: id, statusCode: 200, isStream: true });
    adapter['pendingRequests'].get(`stream:${id}`)!.streamBytes = 100 * 1024 * 1024;
    await reply('stream', { requestId: id, data: Buffer.from('x').toString('base64') });
    expect(((await result) as Error).message).toMatch(/response limit/);
    expect(adapter['pendingRequests'].size).toBe(0);
    expect(ofType('dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId: id, reason: 'client-abort' } },
    ]);
  });

  test('a stream response over the size limit sends no dd:cancel to an agent without the capability', async () => {
    const { adapter, ofType, requestId, reply } = setup(['edge-request-body-stream']);
    const result = adapter.sendStreamRequest('GET', '/events').catch((e: unknown) => e);
    const id = requestId();
    adapter['pendingRequests'].get(`stream:${id}`)!.streamBytes = 100 * 1024 * 1024;
    await reply('stream', { requestId: id, data: Buffer.from('x').toString('base64') });
    await result;
    expect(ofType('dd:cancel')).toHaveLength(0);
  });

  test('a controller timeout sends one dd:cancel with reason timeout', async () => {
    vi.useFakeTimers();
    const { adapter, ofType, requestId } = setup();
    const result = adapter.sendRequest('GET', '/containers/json').catch((e: unknown) => e);
    const id = requestId();
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(ofType('dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId: id, reason: 'timeout' } },
    ]);
  });

  test('a stream inactivity timeout sends one dd:cancel', async () => {
    vi.useFakeTimers();
    const { adapter, ofType, requestId, reply } = setup();
    const result = adapter.sendStreamRequest('GET', '/events').catch((e: unknown) => e);
    const id = requestId();
    await reply('response', { requestId: id, statusCode: 200, isStream: true });
    await vi.advanceTimersByTimeAsync(20_000);
    await reply('stream', { requestId: id, data: Buffer.from('x').toString('base64') });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ofType('dd:cancel')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeInstanceOf(AgentRequestTimeoutError);
    expect(ofType('dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId: id, reason: 'timeout' } },
    ]);
  });

  test('never sends dd:cancel to an agent that did not advertise it', async () => {
    vi.useFakeTimers();
    const { adapter, ofType } = setup(['dd:request-timeout']);
    const controller = new AbortController();
    const timedOut = adapter.sendRequest('GET', '/containers/json').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    await timedOut;
    const aborted = adapter
      .sendRequest('GET', '/containers/json', {}, undefined, { signal: controller.signal })
      .catch((e: unknown) => e);
    controller.abort();
    await aborted;
    expect(ofType('dd:cancel')).toHaveLength(0);
  });

  test('caller abort drops the request, sends dd:cancel once and rejects with the reason', async () => {
    const { adapter, ofType, requestId, reply } = setup();
    const controller = new AbortController();
    const result = adapter.sendRequest('POST', '/containers/x/wait', {}, undefined, {
      timeoutHintMs: 900_000,
      signal: controller.signal,
    });
    const id = requestId();
    const reason = new Error('autoremove timeout');
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    controller.abort(reason);
    expect(ofType('dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId: id, reason: 'client-abort' } },
    ]);
    expect(adapter['pendingRequests'].size).toBe(0);
    // A response that raced the cancel is dropped silently.
    await reply('response', { requestId: id, statusCode: 200 });
  });

  test('a non-Error abort reason becomes an AbortError', async () => {
    const { adapter } = setup();
    const controller = new AbortController();
    const result = adapter.sendRequest('GET', '/containers/json', {}, undefined, {
      signal: controller.signal,
    });
    controller.abort('stop');
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('an already aborted signal rejects before anything is sent', async () => {
    const { adapter, ws } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      adapter.sendRequest('GET', '/containers/json', {}, undefined, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      adapter.sendStreamRequest('GET', '/events', {}, undefined, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(ws.send).not.toHaveBeenCalled();
    expect(adapter['pendingRequests'].size).toBe(0);
  });

  test('abort after the request settled sends nothing', async () => {
    const { adapter, ofType, requestId, reply } = setup();
    const controller = new AbortController();
    const result = adapter.sendRequest('GET', '/containers/json', {}, undefined, {
      signal: controller.signal,
    });
    await reply('response', { requestId: requestId(), statusCode: 200 });
    await result;
    controller.abort();
    expect(ofType('dd:cancel')).toHaveLength(0);
  });

  test('abort of a pending stream sends dd:cancel and clears its timer', async () => {
    vi.useFakeTimers();
    const { adapter, ofType, requestId } = setup();
    const controller = new AbortController();
    const result = adapter.sendStreamRequest('GET', '/events', {}, undefined, {
      signal: controller.signal,
    });
    const id = requestId();
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(ofType('dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId: id, reason: 'client-abort' } },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a send failure while cancelling never throws', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = setup();
    const result = adapter.sendRequest('GET', '/containers/json').catch((e: unknown) => e);
    vi.mocked(ws.send).mockImplementation(() => {
      throw new Error('socket closing');
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toBeInstanceOf(AgentRequestTimeoutError);
  });

  test('a failed request frame cleans up and detaches the abort listener', async () => {
    const { adapter, ws } = setup();
    const controller = new AbortController();
    vi.mocked(ws.send).mockImplementationOnce(() => {
      throw new Error('send failed');
    });
    await expect(
      adapter.sendRequest('GET', '/containers/json', {}, undefined, { signal: controller.signal }),
    ).rejects.toThrow('send failed');
    controller.abort();
    expect(adapter['pendingRequests'].size).toBe(0);
  });

  test('keeps dd:container_log_cancel working next to dd:cancel', () => {
    const { adapter, ofType } = setup();
    const handle = adapter.streamContainerLogs(
      'c1',
      { follow: true },
      { onChunk: vi.fn(), onEnd: vi.fn(), onError: vi.fn() },
    );
    handle.cancel();
    expect(ofType('dd:container_log_cancel')).toHaveLength(1);
    expect(ofType('dd:cancel')).toHaveLength(0);
  });
});

describe('streamed uploads', () => {
  async function flush() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }

  /** Complete every pending write callback so the upload reaches stream_end. */
  async function finishWrites(callbacks: Callback[]) {
    while (callbacks.length > 0) {
      callbacks.shift()?.();
      await flush();
    }
  }

  test('the upload stage keeps its 30 s timer even with a hint', async () => {
    vi.useFakeTimers();
    const { adapter, ws, parsed, requestId } = setup();
    const result = adapter
      .sendRequest('PUT', '/containers/x/archive?path=/', {}, Buffer.from([1, 2, 3]), {
        timeoutHintMs: 900_000,
      })
      .catch((e: unknown) => e);
    expect(parsed()[0].data).toMatchObject({ bodyStream: true, timeoutMs: 900_000 });
    const id = requestId();
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await result;
    expect(error).toBeInstanceOf(AgentRequestTimeoutError);
    expect((error as Error).message).toMatch(/timed out after 30000ms/);
    // The upload stage is discarded with request-cancelled, not dd:cancel.
    expect(parsed().map((frame) => frame.type)).toEqual(['request', 'error']);
    expect(parsed()[1].data).toMatchObject({ requestId: id, code: 'request-cancelled' });
    expect(adapter['uploadingBytes']).toBe(0);
    void ws;
  });

  test('the dispatch deadline starts once the terminal frame is written', async () => {
    vi.useFakeTimers();
    const { adapter, ws, parsed, requestId, reply } = setup();
    const result = adapter
      .sendRequest('POST', '/images/load', {}, Buffer.from([1]), { timeoutHintMs: 120_000 })
      .catch((e: unknown) => e);
    await finishWrites(ws.callbacks);
    expect(parsed().map((frame) => frame.type)).toEqual(['request', 'stream', 'stream_end']);
    const id = requestId();

    // 100 s into the dispatch stage: still inside hint + 5 s, nothing abandoned.
    await vi.advanceTimersByTimeAsync(100_000);
    expect(parsed().map((frame) => frame.type)).toEqual(['request', 'stream', 'stream_end']);

    await vi.advanceTimersByTimeAsync(25_000);
    const error = await result;
    expect(error).toBeInstanceOf(AgentRequestTimeoutError);
    expect((error as Error).message).toMatch(/timed out after 125000ms/);
    expect(parsed().filter((frame) => frame.type === 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId: id, reason: 'timeout' } },
    ]);
    // A late response after the controller gave up is dropped.
    await reply('response', { requestId: id, statusCode: 200 });
    expect(adapter['uploadingBytes']).toBe(0);
  });

  test('an upload without a hint re-arms the dispatch timer at 30 s', async () => {
    vi.useFakeTimers();
    const { adapter, ws, parsed } = setup();
    const result = adapter
      .sendRequest('PUT', '/containers/x/archive', {}, Buffer.from([1]))
      .catch((e: unknown) => e);
    expect(parsed()[0].data).not.toHaveProperty('timeoutMs');
    await finishWrites(ws.callbacks);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(adapter['pendingRequests'].size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeInstanceOf(AgentRequestTimeoutError);
  });

  test('abort during the upload discards it with request-cancelled only', async () => {
    const { adapter, parsed, ws } = setup();
    const controller = new AbortController();
    const result = adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), {
      signal: controller.signal,
    });
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(parsed().map((frame) => frame.type)).toEqual(['request', 'error']);
    expect(parsed()[1].data.code).toBe('request-cancelled');
    expect(adapter['uploadingBytes']).toBe(0);
    ws.callbacks.shift()?.();
    await Promise.resolve();
    expect(parsed()).toHaveLength(2);
  });

  test('abort once the terminal frame is queued also sends dd:cancel', async () => {
    const { adapter, parsed, ws, requestId } = setup();
    const controller = new AbortController();
    const result = adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), {
      signal: controller.signal,
    });
    // Complete the request and chunk writes; leave the stream_end write pending.
    ws.callbacks.shift()?.();
    await Promise.resolve();
    ws.callbacks.shift()?.();
    await Promise.resolve();
    expect(parsed().map((frame) => frame.type)).toEqual(['request', 'stream', 'stream_end']);
    const id = requestId();
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    const cancels = parsed().filter((frame) => frame.type === 'dd:cancel');
    expect(cancels).toEqual([
      { type: 'dd:cancel', data: { requestId: id, reason: 'client-abort' } },
    ]);
  });

  test('abort after the dispatch stage began sends dd:cancel, and a response clears the listener', async () => {
    const { adapter, parsed, ws, requestId, reply } = setup();
    const controller = new AbortController();
    const aborted = adapter
      .sendRequest('POST', '/images/load', {}, Buffer.from([1]), { signal: controller.signal })
      .catch((e: unknown) => e);
    await finishWrites(ws.callbacks);
    const id = requestId();
    controller.abort();
    expect(await aborted).toMatchObject({ name: 'AbortError' });
    expect(parsed().filter((frame) => frame.type === 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId: id, reason: 'client-abort' } },
    ]);

    const second = new AbortController();
    const finished = adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), {
      signal: second.signal,
    });
    await finishWrites(ws.callbacks);
    const secondId = parsed().filter((frame) => frame.type === 'request')[1].data.requestId;
    await reply('response', { requestId: secondId, statusCode: 200 });
    await expect(finished).resolves.toMatchObject({ statusCode: 200 });
    second.abort();
    expect(parsed().filter((frame) => frame.type === 'dd:cancel')).toHaveLength(1);
  });

  test('a streaming upload accepts a signal and the hint', async () => {
    const { adapter, parsed, ws, requestId, reply } = setup();
    const controller = new AbortController();
    const result = adapter.sendStreamRequest('POST', '/build', {}, Buffer.from([1]), {
      signal: controller.signal,
      timeoutHintMs: 60_000,
    });
    await finishWrites(ws.callbacks);
    const id = requestId();
    await reply('response', { requestId: id, statusCode: 200, isStream: true });
    await reply('stream_end', { requestId: id, reason: 'complete' });
    await expect(result).resolves.toMatchObject({ complete: true });
    expect(parsed()[0].data.timeoutMs).toBe(60_000);
  });

  test('aborting a streamed upload after its response header sends one cancel and leaves no stray timer', async () => {
    vi.useFakeTimers();
    const { adapter, parsed, ws, requestId, reply } = setup();
    const controller = new AbortController();
    const result = adapter
      .sendStreamRequest('POST', '/build', {}, Buffer.from([1]), { signal: controller.signal })
      .catch((e: unknown) => e);
    await finishWrites(ws.callbacks);
    const id = requestId();
    await reply('response', { requestId: id, statusCode: 200, isStream: true });
    controller.abort();
    expect(await result).toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(parsed().filter((frame) => frame.type === 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId: id, reason: 'client-abort' } },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a response header landing before the terminal write callback keeps the inactivity timer', async () => {
    vi.useFakeTimers();
    const { adapter, parsed, ws, requestId, reply } = setup();
    const result = adapter
      .sendStreamRequest('POST', '/build', {}, Buffer.from([1]))
      .catch((e: unknown) => e);
    // Complete the request and chunk writes; leave the stream_end write pending.
    ws.callbacks.shift()?.();
    await Promise.resolve();
    ws.callbacks.shift()?.();
    await Promise.resolve();
    expect(parsed().map((frame) => frame.type)).toEqual(['request', 'stream', 'stream_end']);
    const id = requestId();
    await reply('response', { requestId: id, statusCode: 200, isStream: true });
    const inactivityTimer = adapter['pendingRequests'].get(`stream:${id}`)!.timer;
    ws.callbacks.shift()?.();
    await Promise.resolve();
    expect(adapter['pendingRequests'].get(`stream:${id}`)!.timer).toBe(inactivityTimer);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await result).toBeInstanceOf(AgentRequestTimeoutError);
    expect(parsed().filter((frame) => frame.type === 'dd:cancel')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a write failure after abort listener registration is cleaned up', async () => {
    const { adapter, ws } = setup();
    const controller = new AbortController();
    const result = adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), {
      signal: controller.signal,
    });
    ws.callbacks.shift()?.(new Error('write failed'));
    await expect(result).rejects.toThrow('write failed');
    controller.abort();
    expect(adapter['pendingRequests'].size).toBe(0);
  });

  test('abort handler ignores a request that already finished', async () => {
    const { adapter, ws, parsed, requestId, reply } = setup();
    const controller = new AbortController();
    const result = adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), {
      signal: controller.signal,
    });
    await finishWrites(ws.callbacks);
    await reply('response', { requestId: requestId(), statusCode: 200 });
    await result;
    controller.abort();
    expect(parsed().filter((frame) => frame.type === 'dd:cancel')).toHaveLength(0);
  });
});

describe('shutdown', () => {
  test('closes the socket with going-away and rejects pending requests', async () => {
    const { adapter, ws } = setup();
    adapter.activate();
    const pending = adapter
      .sendRequest('POST', '/containers/x/wait', {}, undefined, { timeoutHintMs: 900_000 })
      .catch((e: unknown) => e);

    adapter.shutdown();

    expect(ws.close).toHaveBeenCalledWith(1001, 'controller shutting down');
    expect(((await pending) as Error).message).toBe('connection closed');
    // No per-request dd:cancel on shutdown: the connection close cancels everything.
    expect(ws.frames.some((frame) => JSON.parse(frame).type === 'dd:cancel')).toBe(false);
    await adapter.onDisconnect();
  });

  test('does not run the disconnect path: no component cleanup, agent removal or agentDisconnected event', async () => {
    const { adapter, ws } = setup();
    adapter.activate();
    adapter['connected'] = true;

    adapter.shutdown();
    await adapter.onDisconnect();

    expect(ws.close).toHaveBeenCalledWith(1001, 'controller shutting down');
    expect(registryModule.deregisterAgentComponents).not.toHaveBeenCalled();
    expect(manager.removeAgent).not.toHaveBeenCalled();
    expect(eventModule.emitAgentDisconnected).not.toHaveBeenCalled();
  });

  test('a normal disconnect still emits agentDisconnected and cleans up', async () => {
    const { adapter } = setup();
    adapter.activate();
    adapter['connected'] = true;

    await adapter.onDisconnect();

    expect(registryModule.deregisterAgentComponents).toHaveBeenCalledWith('edge-1');
    expect(manager.removeAgent).toHaveBeenCalledWith('edge-1');
    expect(eventModule.emitAgentDisconnected).toHaveBeenCalled();
  });
});
