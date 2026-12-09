import type { AgentClient } from './AgentClient.js';
import { EdgeAgentAdapter, type EdgeAgentAdapterOptions } from './EdgeAgentAdapter.js';
import {
  createMockClient,
  createMockWs,
  deliver,
  framesOfType,
  type MockWs,
  sentFrames,
  settle,
} from './EdgeAgentAdapter.mutants.test.helpers.js';

const { log } = vi.hoisted(() => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../log/index.js', () => ({ default: { child: vi.fn(() => log) } }));
vi.mock('../event/index.js', () => ({
  emitAgentConnected: vi.fn().mockResolvedValue(undefined),
  emitAgentDisconnected: vi.fn().mockResolvedValue(undefined),
  emitAgentStatsChanged: vi.fn().mockResolvedValue(undefined),
  emitContainerReport: vi.fn().mockResolvedValue(undefined),
  emitContainerReports: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../registry/index.js', () => ({
  deregisterAgentComponents: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./index.js', () => ({
  addAgent: vi.fn(),
  removeAgent: vi.fn(),
  getAgent: vi.fn(),
  getAgents: vi.fn(() => []),
}));

const MIB = 1024 * 1024;
const created: EdgeAgentAdapter[] = [];

function setup(options: EdgeAgentAdapterOptions = {}, ws: MockWs = createMockWs()) {
  const client = createMockClient();
  const adapter = new EdgeAgentAdapter(client as unknown as AgentClient, ws, options);
  created.push(adapter);
  adapter.activate();
  return { adapter, ws, client };
}

function quiet<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

/** A ws whose send never reports completion, so an upload stalls after its first frame. */
function stallingWs() {
  const ws = createMockWs();
  const callbacks: ((error?: Error) => void)[] = [];
  ws.send = vi.fn((data: string, callback?: (error?: Error) => void) => {
    ws.sent.push(data);
    if (callback) callbacks.push(callback);
  });
  return { ws, callbacks };
}

const UPLOAD = ['edge-request-body-stream'];

beforeEach(() => {
  log.warn.mockClear();
  log.error.mockClear();
});

afterEach(async () => {
  await Promise.all(created.splice(0).map((adapter) => adapter.onDisconnect()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('request admission limits', () => {
  test('the 101st concurrent request is refused and the agent is told', async () => {
    const { adapter, ws } = setup();
    for (let i = 0; i < 100; i += 1) {
      quiet(adapter.sendRequest('GET', `/x/${i}`));
    }
    expect(framesOfType(ws, 'request')).toHaveLength(100);

    await expect(adapter.sendRequest('GET', '/overflow')).rejects.toThrow(
      'concurrent request limit reached',
    );
    expect(framesOfType(ws, 'request')).toHaveLength(100);
    const notice = sentFrames(ws).at(-1);
    expect(notice).toMatchObject({
      type: 'error',
      data: { message: 'concurrent request limit reached', code: 'stream-limit' },
    });
  });

  test('a stream request counts toward the same limit', async () => {
    const { adapter } = setup();
    for (let i = 0; i < 100; i += 1) {
      quiet(adapter.sendStreamRequest('GET', `/s/${i}`));
    }
    await expect(adapter.sendStreamRequest('GET', '/overflow')).rejects.toThrow(
      'concurrent request limit reached',
    );
  });

  test('an upload is refused at exactly the concurrent request limit', async () => {
    const { adapter } = setup({ capabilities: UPLOAD });
    for (let i = 0; i < 99; i += 1) {
      quiet(adapter.sendRequest('GET', `/x/${i}`));
    }
    quiet(adapter.sendRequest('POST', '/last-slot', undefined, Buffer.from('ok')));
    expect(adapter['pendingRequests'].size).toBe(100);
    await expect(adapter.sendRequest('POST', '/more', undefined, Buffer.from('x'))).rejects.toThrow(
      'concurrent upload limit reached',
    );
  });

  test('bodies larger than 512 MiB are refused, exactly 512 MiB is not', async () => {
    const { adapter, ws } = stallingAdapter();
    await expect(
      adapter.sendRequest('POST', '/big', undefined, Buffer.alloc(512 * MIB + 1)),
    ).rejects.toThrow('request body exceeds 512 MiB limit');
    expect(framesOfType(ws, 'request')).toHaveLength(0);

    const exact = quiet(adapter.sendRequest('POST', '/big', undefined, Buffer.alloc(512 * MIB)));
    expect(framesOfType(ws, 'request')).toHaveLength(1);
    expect(adapter['uploadingBytes']).toBe(512 * MIB);
    await adapter.onDisconnect();
    await expect(exact).rejects.toThrow('connection closed');
    expect(adapter['uploadingBytes']).toBe(0);
  });

  test('uploads share a 512 MiB in-flight budget', async () => {
    const { adapter } = stallingAdapter();
    quiet(adapter.sendRequest('POST', '/a', undefined, Buffer.alloc(256 * MIB)));
    quiet(adapter.sendRequest('POST', '/b', undefined, Buffer.alloc(256 * MIB)));
    expect(adapter['uploadingBytes']).toBe(512 * MIB);
    await expect(adapter.sendRequest('POST', '/c', undefined, Buffer.alloc(1))).rejects.toThrow(
      'concurrent upload limit reached',
    );
    expect(adapter['pendingRequests'].size).toBe(2);
  });

  function stallingAdapter() {
    const { ws } = stallingWs();
    return setup({ capabilities: UPLOAD }, ws);
  }
});

describe('abort handling', () => {
  test('a non-Error abort reason becomes a named AbortError', async () => {
    const { adapter } = setup();
    const controller = new AbortController();
    controller.abort('user navigated away');
    await expect(
      adapter.sendRequest('GET', '/x', undefined, undefined, { signal: controller.signal }),
    ).rejects.toMatchObject({ message: 'Request aborted', name: 'AbortError' });
  });

  test('an Error abort reason is surfaced as is', async () => {
    const { adapter } = setup();
    const controller = new AbortController();
    const reason = new Error('custom');
    controller.abort(reason);
    await expect(
      adapter.sendStreamRequest('GET', '/x', undefined, undefined, { signal: controller.signal }),
    ).rejects.toBe(reason);
  });

  test('the abort listener is registered once-only', () => {
    const { adapter } = setup();
    const signal = new AbortController().signal;
    const add = vi.spyOn(signal, 'addEventListener');
    quiet(adapter.sendRequest('GET', '/x', undefined, undefined, { signal }));
    expect(add).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
  });

  test('aborting a pending request frees it and tells a cancel-capable agent', async () => {
    const { adapter, ws } = setup({ capabilities: ['dd:cancel'] });
    const controller = new AbortController();
    const result = adapter.sendRequest('GET', '/x', undefined, undefined, {
      signal: controller.signal,
    });
    const requestId = framesOfType(ws, 'request')[0].data.requestId;
    controller.abort();
    await expect(result).rejects.toThrow();
    expect(framesOfType(ws, 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId, reason: 'client-abort' } },
    ]);
    expect(adapter['pendingRequests'].size).toBe(0);
  });

  test('a request timeout cancels on a cancel-capable agent and rejects', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = setup({ capabilities: ['dd:cancel'] });
    const result = adapter.sendRequest('GET', '/slow');
    const rejected = expect(result).rejects.toThrow('timed out after 30000ms');
    const requestId = framesOfType(ws, 'request')[0].data.requestId;
    vi.advanceTimersByTime(30_000);
    await rejected;
    expect(framesOfType(ws, 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId, reason: 'timeout' } },
    ]);
  });

  test('no dd:cancel is sent to an agent that never advertised it', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = setup();
    const rejected = expect(adapter.sendRequest('GET', '/slow')).rejects.toThrow('timed out');
    vi.advanceTimersByTime(30_000);
    await rejected;
    expect(framesOfType(ws, 'dd:cancel')).toHaveLength(0);
  });
});

describe('streamed request bodies', () => {
  test('a stream request carrying a Buffer is uploaded as a body stream', async () => {
    const { ws } = stallingWs();
    const { adapter } = setup({ capabilities: UPLOAD }, ws);
    quiet(adapter.sendStreamRequest('POST', '/images/load', { a: 'b' }, Buffer.from('tar')));
    const [request] = framesOfType(ws, 'request');
    expect(request.data).toMatchObject({
      method: 'POST',
      path: '/images/load',
      headers: { a: 'b' },
      bodyStream: true,
    });
    expect(request.data).not.toHaveProperty('body');
    expect([...adapter['pendingRequests'].keys()]).toEqual([`stream:${request.data.requestId}`]);
  });

  test('an agent without the capability rejects a Buffer body up front', async () => {
    const { adapter, ws } = setup();
    for (const send of [
      () => adapter.sendStreamRequest('POST', '/x', undefined, Buffer.from('a')),
      () => adapter.sendRequest('POST', '/x', undefined, Buffer.from('a')),
    ]) {
      await expect(send()).rejects.toThrow('Edge agent does not support streamed request bodies');
    }
    expect(framesOfType(ws, 'request')).toHaveLength(0);
  });

  test('the whole body is chunked and the closing frame names the request', async () => {
    const ws = createMockWs();
    ws.send = vi.fn((data: string, callback?: (error?: Error) => void) => {
      ws.sent.push(data);
      callback?.();
    });
    const { adapter } = setup({ capabilities: UPLOAD }, ws);
    const body = Buffer.alloc(70_000, 5);
    const result = adapter.sendRequest('POST', '/upload', undefined, body);
    await settle(40);

    const frames = sentFrames(ws);
    const requestId = frames[0].data.requestId;
    expect(frames.at(-1)).toEqual({ type: 'stream_end', data: { requestId } });
    const chunks = frames.filter((frame) => frame.type === 'stream');
    expect(chunks).toHaveLength(3);
    const received = Buffer.concat(chunks.map((c) => Buffer.from(c.data.data as string, 'base64')));
    expect(received.equals(body)).toBe(true);
    expect(adapter['uploadingBytes']).toBe(0);

    deliver(ws, 'response', { requestId, statusCode: 200 });
    await expect(result).resolves.toMatchObject({ statusCode: 200 });
  });

  test('upload progress stops once the request is no longer pending', async () => {
    const { ws, callbacks } = stallingWs();
    const { adapter } = setup({ capabilities: UPLOAD }, ws);
    quiet(adapter.sendRequest('POST', '/upload', undefined, Buffer.alloc(70_000)));
    const [requestKey] = [...adapter['pendingRequests'].keys()];
    clearTimeout(adapter['pendingRequests'].get(requestKey)!.timer);
    adapter['pendingRequests'].delete(requestKey);

    callbacks[0]();
    await settle();
    expect(ws.sent).toHaveLength(1);
  });

  test('an error frame mid-upload fails the request and tells the agent to drop the upload', async () => {
    const { ws } = stallingWs();
    const { adapter } = setup({ capabilities: UPLOAD }, ws);
    const result = adapter.sendRequest('POST', '/upload', undefined, Buffer.alloc(70_000));
    const requestId = framesOfType(ws, 'request')[0].data.requestId;
    deliver(ws, 'error', { requestId, message: 'disk full' });
    await expect(result).rejects.toThrow('disk full');
    expect(framesOfType(ws, 'error')).toEqual([
      {
        type: 'error',
        data: { requestId, code: 'request-cancelled', message: 'request upload cancelled' },
      },
    ]);
    expect(adapter['uploadingBytes']).toBe(0);
  });

  test('a timed out upload on a cancel-capable agent sends dd:cancel only', async () => {
    vi.useFakeTimers();
    const { ws } = stallingWs();
    const { adapter } = setup({ capabilities: [...UPLOAD, 'dd:cancel'] }, ws);
    const result = adapter.sendRequest('POST', '/upload', undefined, Buffer.alloc(70_000));
    const rejected = expect(result).rejects.toThrow('timed out after 30000ms');
    vi.advanceTimersByTime(30_000);
    await rejected;
    expect(framesOfType(ws, 'dd:cancel')).toHaveLength(1);
    expect(framesOfType(ws, 'error')).toHaveLength(0);
  });

  test('when dd:cancel itself cannot be sent the upload falls back to request-cancelled', async () => {
    vi.useFakeTimers();
    const ws = createMockWs();
    ws.send = vi.fn((data: string) => {
      if (JSON.parse(data).type === 'dd:cancel') {
        throw new Error('socket closing');
      }
      ws.sent.push(data);
    });
    const { adapter } = setup({ capabilities: [...UPLOAD, 'dd:cancel'] }, ws);
    const result = adapter.sendRequest('POST', '/upload', undefined, Buffer.alloc(70_000));
    const rejected = expect(result).rejects.toThrow('timed out');
    vi.advanceTimersByTime(30_000);
    await rejected;
    expect(framesOfType(ws, 'dd:cancel')).toHaveLength(0);
    expect(framesOfType(ws, 'error')).toHaveLength(1);
  });

  test('the abort listener of an upload is once-only and removed when the request settles', async () => {
    const { ws } = stallingWs();
    const { adapter } = setup({ capabilities: UPLOAD }, ws);
    const signal = new AbortController().signal;
    const add = vi.spyOn(signal, 'addEventListener');
    const remove = vi.spyOn(signal, 'removeEventListener');

    const done = adapter.sendRequest('POST', '/a', undefined, Buffer.alloc(10), { signal });
    expect(add).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
    const requestId = framesOfType(ws, 'request')[0].data.requestId;
    deliver(ws, 'response', { requestId });
    await done;
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);

    remove.mockClear();
    const failed = adapter.sendRequest('POST', '/b', undefined, Buffer.alloc(10), { signal });
    const secondId = framesOfType(ws, 'request')[1].data.requestId;
    deliver(ws, 'error', { requestId: secondId, message: 'nope' });
    await expect(failed).rejects.toThrow('nope');
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  test('aborting an upload cancels it once and keeps the abort reason', async () => {
    const { ws } = stallingWs();
    const { adapter } = setup({ capabilities: [...UPLOAD, 'dd:cancel'] }, ws);
    const controller = new AbortController();
    const result = adapter.sendRequest('POST', '/a', undefined, Buffer.alloc(10), {
      signal: controller.signal,
    });
    const requestId = framesOfType(ws, 'request')[0].data.requestId;
    const reason = new Error('stop');
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(framesOfType(ws, 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId, reason: 'client-abort' } },
    ]);
    expect(framesOfType(ws, 'error')).toHaveLength(0);
  });
});

describe('exec start', () => {
  test('size and tty default to 80x24 with a tty and honour explicit values', async () => {
    const { adapter, ws } = setup();
    await adapter.startExec('c1', ['sh']);
    await adapter.startExec('c1', ['sh'], { cols: 132, rows: 43, tty: false, user: 'root' });
    const [defaults, explicit] = framesOfType(ws, 'exec_start').map((frame) => frame.data);
    expect(defaults).toMatchObject({ cols: 80, rows: 24, tty: true, containerId: 'c1' });
    expect(explicit).toMatchObject({ cols: 132, rows: 43, tty: false, user: 'root' });
  });
});
