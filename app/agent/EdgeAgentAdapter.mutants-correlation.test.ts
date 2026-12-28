import * as ids from '../util/uuid.js';
import type { AgentClient } from './AgentClient.js';
import {
  AGENT_REQUEST_CANCELLED_CODE,
  AgentRequestCancelledError,
} from './AgentRequestTimeoutError.js';
import { EdgeAgentAdapter, type EdgeAgentAdapterOptions } from './EdgeAgentAdapter.js';
import {
  createMockClient,
  createMockWs,
  deliver,
  framesOfType,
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

const created: EdgeAgentAdapter[] = [];

function setup(options: EdgeAgentAdapterOptions = {}) {
  const ws = createMockWs();
  const client = createMockClient();
  const adapter = new EdgeAgentAdapter(client as unknown as AgentClient, ws, options);
  created.push(adapter);
  adapter.activate();
  return { adapter, ws, client };
}

/** A promise whose eventual rejection (on teardown) is already handled. */
function quiet<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

function openLogStream(
  adapter: EdgeAgentAdapter,
  ws: ReturnType<typeof createMockWs>,
  containerId = 'c1',
  options: Parameters<EdgeAgentAdapter['streamContainerLogs']>[1] = {},
) {
  const handlers = { onChunk: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
  const handle = adapter.streamContainerLogs(containerId, options, handlers);
  const request = framesOfType(ws, 'dd:container_log_request').at(-1);
  return { handlers, handle, requestId: request?.data.requestId as string };
}

function openStream(adapter: EdgeAgentAdapter, ws: ReturnType<typeof createMockWs>) {
  const result = quiet(adapter.sendStreamRequest('GET', '/events'));
  const requestId = framesOfType(ws, 'request').at(-1)?.data.requestId as string;
  return { result, requestId };
}

beforeEach(() => {
  log.info.mockClear();
  log.warn.mockClear();
  log.error.mockClear();
  log.debug.mockClear();
});

afterEach(async () => {
  await Promise.all(created.splice(0).map((adapter) => adapter.onDisconnect()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('live container log stream frames', () => {
  test('a chunk is delivered with its stream, stdout by default', () => {
    const { adapter, ws } = setup();
    const { handlers, requestId } = openLogStream(adapter, ws);
    deliver(ws, 'dd:container_log_chunk', { requestId, containerId: 'c1', logs: 'a' });
    deliver(ws, 'dd:container_log_chunk', {
      requestId,
      containerId: 'c1',
      logs: 'b',
      stream: 'stderr',
    });
    expect(handlers.onChunk.mock.calls).toEqual([
      [{ stream: 'stdout', logs: 'a' }],
      [{ stream: 'stderr', logs: 'b' }],
    ]);
  });

  test.each([
    ['another container id', (id: string) => ({ requestId: id, containerId: 'other', logs: 'x' })],
    ['an unknown request id', () => ({ requestId: 'ghost', containerId: 'c1', logs: 'x' })],
    ['no logs payload', (id: string) => ({ requestId: id, containerId: 'c1' })],
    ['a non-string logs payload', (id: string) => ({ requestId: id, containerId: 'c1', logs: 4 })],
  ])('a chunk carrying %s never reaches the consumer', async (_label, build) => {
    const { adapter, ws } = setup();
    const { handlers, requestId } = openLogStream(adapter, ws);
    deliver(ws, 'dd:container_log_chunk', build(requestId));
    await settle();
    expect(handlers.onChunk).not.toHaveBeenCalled();
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  test.each([
    ['dd:container_log_end', { reason: 'eof' }],
    ['dd:container_log_error', { error: 'boom' }],
  ])('%s with a mismatched container leaves the stream open', async (type, extra) => {
    const { adapter, ws } = setup();
    const { handlers, requestId } = openLogStream(adapter, ws);
    deliver(ws, type, { requestId, containerId: 'other', ...extra });
    deliver(ws, type, { requestId: 'ghost', containerId: 'c1', ...extra });
    deliver(ws, type, { containerId: 'c1', ...extra });
    deliver(ws, type, { requestId, ...extra });
    await settle();
    expect(handlers.onEnd).not.toHaveBeenCalled();
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  test('a matching end and a matching error each finish the stream once', () => {
    const { adapter, ws } = setup();
    const ended = openLogStream(adapter, ws, 'c1');
    deliver(ws, 'dd:container_log_end', {
      requestId: ended.requestId,
      containerId: 'c1',
      reason: 9,
    });
    expect(ended.handlers.onEnd).toHaveBeenCalledWith(undefined);

    const failed = openLogStream(adapter, ws, 'c2');
    deliver(ws, 'dd:container_log_error', { requestId: failed.requestId, containerId: 'c2' });
    expect(failed.handlers.onError).toHaveBeenCalledWith(new Error('container log stream failed'));

    deliver(ws, 'dd:container_log_end', { requestId: ended.requestId, containerId: 'c1' });
    expect(ended.handlers.onEnd).toHaveBeenCalledTimes(1);
  });

  test('the open request asks for a follow stream unless the caller says otherwise', () => {
    const { adapter, ws } = setup();
    openLogStream(adapter, ws, 'c1', { tail: 5 });
    openLogStream(adapter, ws, 'c1', { follow: false });
    openLogStream(adapter, ws, 'c1', { follow: true, since: 12 });
    const [defaulted, explicitOff, explicitOn] = framesOfType(ws, 'dd:container_log_request').map(
      (frame) => frame.data,
    );
    expect(defaulted).toMatchObject({ containerId: 'c1', tail: 5, follow: true, stream: true });
    expect(explicitOff).toMatchObject({ follow: false, stream: true });
    expect(explicitOn).toMatchObject({ follow: true, since: 12, stream: true });
  });

  test('cancel tells the agent exactly once and is a no-op after the stream ended', () => {
    const { adapter, ws } = setup();
    const first = openLogStream(adapter, ws, 'c1');
    first.handle.cancel();
    first.handle.cancel();
    expect(framesOfType(ws, 'dd:container_log_cancel')).toEqual([
      { type: 'dd:container_log_cancel', data: { requestId: first.requestId, containerId: 'c1' } },
    ]);

    const second = openLogStream(adapter, ws, 'c2');
    deliver(ws, 'dd:container_log_end', { requestId: second.requestId, containerId: 'c2' });
    second.handle.cancel();
    expect(framesOfType(ws, 'dd:container_log_cancel')).toHaveLength(1);
  });

  test('a consumer that throws on a chunk is cancelled and told why', () => {
    const { adapter, ws } = setup();
    const { handlers, requestId } = openLogStream(adapter, ws);
    handlers.onChunk.mockImplementation(() => {
      throw new Error('consumer broke');
    });
    deliver(ws, 'dd:container_log_chunk', { requestId, containerId: 'c1', logs: 'x' });
    expect(handlers.onError).toHaveBeenCalledWith(new Error('consumer broke'));
    expect(framesOfType(ws, 'dd:container_log_cancel')).toHaveLength(1);
  });

  test('the concurrent limit counts live streams, not just pending requests', () => {
    const { adapter, ws } = setup();
    const accepted = Array.from({ length: 100 }, () => openLogStream(adapter, ws));
    for (const { handlers } of accepted) {
      expect(handlers.onError).not.toHaveBeenCalled();
    }
    const refused = openLogStream(adapter, ws);
    expect(refused.handlers.onError).toHaveBeenCalledWith(
      new Error('concurrent request limit reached'),
    );
    expect(framesOfType(ws, 'dd:container_log_request')).toHaveLength(100);
  });

  test('pending requests and live streams share one limit', () => {
    const { adapter, ws } = setup();
    for (let i = 0; i < 50; i += 1) {
      quiet(adapter.sendRequest('GET', `/x/${i}`));
    }
    const accepted = Array.from({ length: 50 }, () => openLogStream(adapter, ws));
    for (const { handlers } of accepted) {
      expect(handlers.onError).not.toHaveBeenCalled();
    }
    const refused = openLogStream(adapter, ws);
    expect(refused.handlers.onError).toHaveBeenCalledWith(
      new Error('concurrent request limit reached'),
    );
  });
});

describe('one-shot container response correlation', () => {
  test('log and delete responses with no matching request are ignored quietly', async () => {
    const { ws } = setup();
    deliver(ws, 'dd:container_log_response', { containerId: 'c1', logs: 'x' });
    deliver(ws, 'dd:container_log_response', { logs: 'x' });
    deliver(ws, 'dd:container_delete_response', { containerId: 'c1', success: true });
    deliver(ws, 'dd:container_delete_response', { success: true });
    await settle();
    expect(log.error).not.toHaveBeenCalled();
  });

  test.each([
    ['log', 'dd:container_log_response', (id: string) => `log:c1:${id}`],
    ['delete', 'dd:container_delete_response', (id: string) => `delete:c1:${id}`],
  ])(
    'a legacy %s response skips a queue entry whose request already settled',
    async (kind, responseType, keyOf) => {
      const { adapter, ws } = setup();
      const settled = vi.fn();
      const result = quiet(
        kind === 'log' ? adapter.requestContainerLogs('c1') : adapter.deleteContainer('c1'),
      ).then(settled);
      const sentType = kind === 'log' ? 'dd:container_log_request' : 'dd:container_delete_request';
      const requestId = framesOfType(ws, sentType)[0].data.requestId as string;

      // A tunnel response frame carrying the pending key settles the entry and
      // leaves its FIFO slot behind.
      deliver(ws, 'response', { requestId: keyOf(requestId), status: 200 });
      await result;
      expect(settled).toHaveBeenCalledTimes(1);

      deliver(ws, responseType, { containerId: 'c1', logs: 'late', success: true });
      await settle();
      expect(log.error).not.toHaveBeenCalled();
    },
  );

  test('a response echoing a non-string request id never matches a numeric-looking id', async () => {
    vi.spyOn(ids, 'uuidv7').mockReturnValue('123' as ReturnType<typeof ids.uuidv7>);
    const { adapter, ws } = setup();
    const settled = vi.fn();
    const result = adapter.requestContainerLogs('c1').then(settled);

    deliver(ws, 'dd:container_log_response', { containerId: 'c1', requestId: 123, logs: 'stolen' });
    await settle();
    expect(settled).not.toHaveBeenCalled();

    deliver(ws, 'dd:container_log_response', { containerId: 'c1', requestId: '123', logs: 'ok' });
    await expect(result).resolves.toBeUndefined();
    expect(settled).toHaveBeenCalledWith('ok');
  });

  test('a legacy response resolves the oldest request and frees its queue', async () => {
    const { adapter, ws } = setup();
    const first = adapter.requestContainerLogs('c1');
    const second = quiet(adapter.requestContainerLogs('c1'));
    deliver(ws, 'dd:container_log_response', { containerId: 'c1', logs: 'one' });
    await expect(first).resolves.toBe('one');
    expect(adapter['containerRequestQueues'].get('log:c1')).toHaveLength(1);

    deliver(ws, 'dd:container_log_response', { containerId: 'c1', logs: 'two' });
    await expect(second).resolves.toBe('two');
    expect(adapter['containerRequestQueues'].size).toBe(0);
  });

  test('an echoed response frees its queue slot without touching a sibling request', async () => {
    const { adapter, ws } = setup();
    const first = quiet(adapter.requestContainerLogs('c1'));
    const second = adapter.requestContainerLogs('c1');
    const [, secondRequest] = framesOfType(ws, 'dd:container_log_request');
    deliver(ws, 'dd:container_log_response', {
      containerId: 'c1',
      requestId: secondRequest.data.requestId,
      logs: 'two',
    });
    await expect(second).resolves.toBe('two');
    expect(adapter['containerRequestQueues'].get('log:c1')).toHaveLength(1);

    deliver(ws, 'dd:container_log_response', { containerId: 'c1', logs: 'one' });
    await expect(first).resolves.toBe('one');
    expect(adapter['containerRequestQueues'].size).toBe(0);
  });

  test.each([
    ['log', (adapter: EdgeAgentAdapter) => adapter.requestContainerLogs('c1')],
    ['delete', (adapter: EdgeAgentAdapter) => adapter.deleteContainer('c1')],
  ])('a timed out %s request leaves nothing behind in the queue', async (_kind, start) => {
    vi.useFakeTimers();
    const { adapter } = setup();
    const result = start(adapter);
    const rejected = expect(result).rejects.toThrow('timed out after 30000ms');
    vi.advanceTimersByTime(30_000);
    await rejected;
    expect(adapter['containerRequestQueues'].size).toBe(0);
    expect(adapter['pendingRequests'].size).toBe(0);
  });

  test('a delete response settles its request by outcome', async () => {
    const { adapter, ws } = setup();
    const ok = adapter.deleteContainer('c1');
    deliver(ws, 'dd:container_delete_response', { containerId: 'c1', success: true });
    await expect(ok).resolves.toBeUndefined();

    const failed = adapter.deleteContainer('c2');
    deliver(ws, 'dd:container_delete_response', { containerId: 'c2', error: 'in use' });
    await expect(failed).rejects.toThrow('in use');
  });
});

describe('tunnel response and stream frames', () => {
  test('a stream chunk well under the size cap is accepted', async () => {
    const { adapter, ws } = setup();
    const { result, requestId } = openStream(adapter, ws);
    const payload = Buffer.alloc(4096, 7);
    deliver(ws, 'stream', { requestId, data: payload.toString('base64') });
    deliver(ws, 'stream_end', { requestId, reason: 'eof' });
    await expect(result).resolves.toMatchObject({ complete: true, reason: 'eof' });
    expect(((await result) as { body: Buffer }).body.equals(payload)).toBe(true);
  });

  test('the stream cap counts bytes cumulatively and allows exactly the limit', async () => {
    const { adapter, ws } = setup({ capabilities: ['dd:cancel'] });
    const { result, requestId } = openStream(adapter, ws);
    const limit = 100 * 1024 * 1024;
    adapter['pendingRequests'].get(`stream:${requestId}`)!.streamBytes = limit - 10;

    deliver(ws, 'stream', { requestId, data: Buffer.alloc(10).toString('base64') });
    expect(framesOfType(ws, 'dd:cancel')).toHaveLength(0);
    expect(adapter['pendingRequests'].has(`stream:${requestId}`)).toBe(true);

    const rejected = expect(result).rejects.toThrow(`${limit}-byte response limit`);
    deliver(ws, 'stream', { requestId, data: Buffer.alloc(1).toString('base64') });
    await rejected;
    expect(framesOfType(ws, 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId, reason: 'client-abort' } },
    ]);
  });

  test('stream_end without any chunks resolves with an empty body', async () => {
    const { adapter, ws } = setup();
    const { result, requestId } = openStream(adapter, ws);
    deliver(ws, 'stream_end', { requestId });
    const value = (await result) as { body: Buffer; complete: boolean };
    expect(value.complete).toBe(true);
    expect(Buffer.isBuffer(value.body)).toBe(true);
    expect(value.body.length).toBe(0);
  });

  test('a stream the agent cancelled rejects instead of resolving a truncated body', async () => {
    const { adapter, ws } = setup();
    const { result, requestId } = openStream(adapter, ws);
    deliver(ws, 'stream', { requestId, data: Buffer.from('partial').toString('base64') });
    const rejected = expect(result).rejects.toBeInstanceOf(AgentRequestCancelledError);
    deliver(ws, 'stream_end', { requestId, reason: AGENT_REQUEST_CANCELLED_CODE });
    await rejected;
  });

  test('a stream whose Docker response broke off rejects instead of resolving a partial body', async () => {
    const { adapter, ws } = setup();
    const { result, requestId } = openStream(adapter, ws);
    deliver(ws, 'stream', { requestId, data: Buffer.from('partial').toString('base64') });
    const rejected = expect(result).rejects.toThrow(
      'The agent lost the Docker response before it finished',
    );
    deliver(ws, 'stream_end', { requestId, reason: 'error' });
    await rejected;
    expect(adapter['pendingRequests'].has(`stream:${requestId}`)).toBe(false);
  });

  test.each(['complete', 'errored', undefined])(
    'stream_end with reason %s resolves',
    async (reason) => {
      const { adapter, ws } = setup();
      const { result, requestId } = openStream(adapter, ws);
      deliver(ws, 'stream_end', { requestId, reason });
      await expect(result).resolves.toMatchObject({ complete: true, reason });
    },
  );

  test('stream_end keyed only by a numeric session id is not correlated', async () => {
    vi.spyOn(ids, 'uuidv7').mockReturnValue('5' as ReturnType<typeof ids.uuidv7>);
    const { adapter, ws } = setup();
    const settled = vi.fn();
    const { result } = openStream(adapter, ws);
    void result.then(settled);
    deliver(ws, 'stream_end', { sessionId: 5 });
    await settle();
    expect(settled).not.toHaveBeenCalled();

    deliver(ws, 'stream_end', { sessionId: '5' });
    await settle();
    expect(settled).toHaveBeenCalledTimes(1);
  });

  test('only an isStream response stashes status and headers on a stream request', async () => {
    const { adapter, ws } = setup();
    const { result, requestId } = openStream(adapter, ws);
    const entry = adapter['pendingRequests'].get(`stream:${requestId}`)!;

    deliver(ws, 'response', { requestId, statusCode: 404, headers: { a: '1' } });
    expect(entry.statusCode).toBeUndefined();
    expect(entry.headers).toBeUndefined();

    deliver(ws, 'response', { requestId, isStream: true, statusCode: 200, headers: { a: '1' } });
    expect(entry.statusCode).toBe(200);
    expect(entry.headers).toEqual({ a: '1' });

    deliver(ws, 'stream_end', { requestId });
    await expect(result).resolves.toMatchObject({ statusCode: 200, headers: { a: '1' } });
  });

  test('a later isStream response without headers does not wipe the stashed ones', () => {
    const { adapter, ws } = setup();
    const { requestId } = openStream(adapter, ws);
    const entry = adapter['pendingRequests'].get(`stream:${requestId}`)!;
    deliver(ws, 'response', { requestId, isStream: true, statusCode: 200, headers: { a: '1' } });
    deliver(ws, 'response', { requestId, isStream: true, statusCode: 201 });
    expect(entry.statusCode).toBe(201);
    expect(entry.headers).toEqual({ a: '1' });
  });

  test.each([
    ['an array', ['a', 'b']],
    ['a string', 'content-type'],
    ['null', null],
    ['a number', 3],
  ])('%s is not accepted as the stream headers', (_label, headers) => {
    const { adapter, ws } = setup();
    const { requestId } = openStream(adapter, ws);
    const entry = adapter['pendingRequests'].get(`stream:${requestId}`)!;
    deliver(ws, 'response', { requestId, isStream: true, statusCode: 200, headers });
    expect(entry.statusCode).toBe(200);
    expect(entry.headers).toBeUndefined();
  });

  test('a stream header frame for an unknown request is ignored quietly', async () => {
    const { ws } = setup();
    deliver(ws, 'response', { requestId: 'ghost', isStream: true, statusCode: 200 });
    deliver(ws, 'response', { isStream: true, statusCode: 200 });
    await settle();
    expect(log.error).not.toHaveBeenCalled();
  });

  test('a plain response resolves the matching pending request only', async () => {
    const { adapter, ws } = setup();
    const result = adapter.sendRequest('GET', '/version');
    const requestId = framesOfType(ws, 'request')[0].data.requestId as string;
    deliver(ws, 'response', { requestId: 'someone-else', statusCode: 200 });
    expect(adapter['pendingRequests'].size).toBe(1);
    deliver(ws, 'response', { requestId, statusCode: 200 });
    await expect(result).resolves.toMatchObject({ requestId, statusCode: 200 });
    expect(adapter['pendingRequests'].size).toBe(0);
  });
});
