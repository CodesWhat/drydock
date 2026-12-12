import { emitAgentConnected, emitAgentDisconnected } from '../event/index.js';
import * as ids from '../util/uuid.js';
import type { AgentClient } from './AgentClient.js';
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

const AGENT = 'portwing-edge-test';

const created: EdgeAgentAdapter[] = [];

function setup(options: EdgeAgentAdapterOptions = {}) {
  const ws = createMockWs();
  const client = createMockClient(AGENT);
  const adapter = new EdgeAgentAdapter(client as unknown as AgentClient, ws, options);
  created.push(adapter);
  adapter.activate();
  return { adapter, ws, client };
}

function pinRequestId(value: string) {
  vi.spyOn(ids, 'uuidv7').mockReturnValue(value as ReturnType<typeof ids.uuidv7>);
}

beforeEach(() => {
  log.info.mockClear();
  log.warn.mockClear();
  log.error.mockClear();
  log.debug.mockClear();
  vi.mocked(emitAgentConnected).mockReset().mockResolvedValue(undefined);
  vi.mocked(emitAgentDisconnected).mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  await Promise.all(created.splice(0).map((adapter) => adapter.onDisconnect()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('connect and disconnect event failures', () => {
  test('a failed agentConnected emit is logged at debug with its message', async () => {
    vi.mocked(emitAgentConnected).mockRejectedValueOnce(new Error('connect boom'));
    const { ws } = setup();
    deliver(ws, 'dd:container_sync', { containers: [] });
    await settle();
    expect(log.debug).toHaveBeenCalledWith('Failed to emit agentConnected: connect boom');
  });

  test('a failed agentDisconnected emit is logged at debug with its message', async () => {
    vi.mocked(emitAgentDisconnected).mockRejectedValueOnce(new Error('disconnect boom'));
    const { adapter, ws } = setup();
    deliver(ws, 'dd:container_sync', { containers: [] });
    await settle();
    await adapter.onDisconnect();
    await settle();
    expect(log.debug).toHaveBeenCalledWith('Failed to emit agentDisconnected: disconnect boom');
  });
});

describe('frame types that are only acknowledged', () => {
  test.each(['dd:watch_response', 'dd:watch_container_response', 'dd:trigger_response'])(
    '%s is logged as a no-op and not as unhandled',
    async (type) => {
      const { ws, client } = setup();
      deliver(ws, type, {});
      await settle();
      expect(log.debug).toHaveBeenCalledWith(`${AGENT}: ${type} (no-op in M5)`);
      expect(log.debug).not.toHaveBeenCalledWith(expect.stringContaining('unhandled frame type'));
      expect(client.handleEvent).not.toHaveBeenCalled();
    },
  );

  test('an unknown frame type is logged as unhandled with its name', async () => {
    const { ws } = setup();
    deliver(ws, 'dd:something_new', {});
    await settle();
    expect(log.debug).toHaveBeenCalledWith(`${AGENT}: unhandled frame type dd:something_new`);
  });
});

describe('frames without an identifier never touch a request keyed "undefined"', () => {
  test('stream, stream_end and error frames lacking a request id are ignored', async () => {
    pinRequestId('undefined');
    const { adapter, ws } = setup();
    const result = adapter.sendStreamRequest('GET', '/events');
    expect(framesOfType(ws, 'request')).toHaveLength(1);

    // response header without an id must not stash status or headers on the stream
    deliver(ws, 'response', { isStream: true, statusCode: 201, headers: { a: 'b' } });
    // chunk, error and end without an id must not feed, fail or finish the stream
    deliver(ws, 'stream', { data: Buffer.from('stolen').toString('base64') });
    deliver(ws, 'error', { message: 'nope', code: 'x' });
    deliver(ws, 'stream_end', { reason: 'early' });
    await settle();

    deliver(ws, 'stream_end', { requestId: 'undefined', reason: 'done' });
    const resolved = (await result) as {
      reason: string;
      body: Buffer;
      statusCode?: number;
      headers?: unknown;
    };
    expect(resolved.reason).toBe('done');
    expect(resolved.body.length).toBe(0);
    expect(resolved.statusCode).toBeUndefined();
    expect(resolved.headers).toBeUndefined();
  });

  test('a container log response without a container id is ignored', async () => {
    pinRequestId('r1');
    const { adapter, ws } = setup();
    const settled = vi.fn();
    const result = adapter.requestContainerLogs('undefined').then(settled);

    deliver(ws, 'dd:container_log_response', { requestId: 'r1', logs: 'stolen' });
    await settle();
    expect(settled).not.toHaveBeenCalled();

    deliver(ws, 'dd:container_log_response', {
      requestId: 'r1',
      containerId: 'undefined',
      logs: 'ok',
    });
    await result;
    expect(settled).toHaveBeenCalledWith('ok');
  });

  test('an exec_ready frame without an exec id creates no session', () => {
    const { adapter, ws } = setup();
    deliver(ws, 'exec_ready', {});
    expect((adapter as unknown as { execSessions: Map<unknown, unknown> }).execSessions.size).toBe(
      0,
    );
  });
});

describe('container responses echoing an empty request id', () => {
  test('a non-string echoed id is treated as the empty id, not as an absent one', async () => {
    pinRequestId('');
    const { adapter, ws } = setup();
    const settled = vi.fn();
    const result = adapter.requestContainerLogs('c1').then(settled);

    deliver(ws, 'dd:container_log_response', { containerId: 'c1', requestId: 7, logs: 'ok' });
    await result;
    expect(settled).toHaveBeenCalledWith('ok');
  });
});

describe('stream completion and cancellation', () => {
  test('a stream that ends without any chunk resolves with an empty body', async () => {
    pinRequestId('s1');
    const { adapter, ws } = setup();
    const result = adapter.sendStreamRequest('GET', '/events');
    deliver(ws, 'stream_end', { requestId: 's1', reason: 'eof' });
    const resolved = (await result) as { complete: boolean; body: Buffer };
    expect(resolved.complete).toBe(true);
    expect(Buffer.isBuffer(resolved.body)).toBe(true);
    expect(resolved.body.length).toBe(0);
  });

  test('cancelling a live log stream twice sends a single cancel frame', () => {
    const { adapter, ws } = setup();
    const handle = adapter.streamContainerLogs(
      'c1',
      {},
      { onChunk: vi.fn(), onEnd: vi.fn(), onError: vi.fn() },
    );
    handle.cancel();
    expect(() => handle.cancel()).not.toThrow();
    expect(framesOfType(ws, 'dd:container_log_cancel')).toHaveLength(1);
  });
});
