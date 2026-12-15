import type { AgentClient } from './AgentClient.js';
import { EdgeAgentAdapter } from './EdgeAgentAdapter.js';
import {
  createMockClient,
  createMockWs,
  deliver,
  framesOfType,
  type MockWs,
  settle,
} from './EdgeAgentAdapter.mutants.test.helpers.js';

const { log, registered } = vi.hoisted(() => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  registered: new Map<string, unknown>(),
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
  addAgent: vi.fn((client: { name: string }) => {
    registered.set(client.name, client);
  }),
  removeAgent: vi.fn((name: string) => registered.delete(name)),
  getAgent: vi.fn((name: string) => registered.get(name)),
  getAgents: vi.fn(() => [...registered.values()]),
}));

const AGENT = 'portwing-edge-test';
const created: EdgeAgentAdapter[] = [];

function setup(options: { capabilities?: string[] } = {}, ws: MockWs = createMockWs()) {
  const client = createMockClient(AGENT);
  const adapter = new EdgeAgentAdapter(client as unknown as AgentClient, ws, options);
  created.push(adapter);
  adapter.activate();
  return { adapter, ws, client };
}

function pendingEntry() {
  return {
    resolve: vi.fn(),
    reject: vi.fn(),
    timer: setTimeout(() => undefined, 60_000),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  log.debug.mockClear();
  log.warn.mockClear();
  registered.clear();
});

afterEach(async () => {
  await Promise.all(created.splice(0).map((adapter) => adapter.onDisconnect()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('pending state holder bookkeeping', () => {
  test('drops the adapter from the shared holder set once its last pending frame is released', () => {
    const { adapter } = setup();
    const first = adapter['admitStateFrame']('dd:container_sync', '{}', 2);
    const second = adapter['admitStateFrame']('dd:container_sync', '{}', 2);
    expect(first).toBeDefined();
    expect(second).toBeDefined();

    const deletes: Array<[unknown, unknown]> = [];
    const realDelete = Set.prototype.delete;
    vi.spyOn(Set.prototype, 'delete').mockImplementation(function (
      this: Set<unknown>,
      value: unknown,
    ) {
      deletes.push([this, value]);
      return realDelete.call(this, value);
    });

    adapter['releaseStateFrame'](first as never);
    expect(deletes.some(([, value]) => value === adapter)).toBe(false);

    adapter['releaseStateFrame'](second as never);
    expect(deletes.some(([, value]) => value === adapter)).toBe(true);
  });
});

describe('container response correlation', () => {
  test('a stale echoed requestId leaves the container queue untouched', async () => {
    const { adapter, ws } = setup();
    adapter['containerRequestQueues'].set('log:c1', ['log:c1:stale']);

    deliver(ws, 'dd:container_log_response', { containerId: 'c1', requestId: 'stale', logs: 'x' });
    await settle();

    expect(adapter['containerRequestQueues'].get('log:c1')).toEqual(['log:c1:stale']);
  });

  test('a log response without a container id is ignored', async () => {
    const { adapter, ws } = setup();
    const entry = pendingEntry();
    adapter['containerRequestQueues'].set('log:', ['log::k']);
    adapter['pendingRequests'].set('log::k', entry);

    deliver(ws, 'dd:container_log_response', { containerId: '', logs: 'x' });
    await settle();

    expect(entry.resolve).not.toHaveBeenCalled();
    expect(adapter['pendingRequests'].has('log::k')).toBe(true);
  });

  test('a delete response without a container id is ignored', async () => {
    const { adapter, ws } = setup();
    const entry = pendingEntry();
    adapter['containerRequestQueues'].set('delete:', ['delete::k']);
    adapter['pendingRequests'].set('delete::k', entry);

    deliver(ws, 'dd:container_delete_response', { containerId: '', success: true });
    await settle();

    expect(entry.resolve).not.toHaveBeenCalled();
    expect(adapter['pendingRequests'].has('delete::k')).toBe(true);
  });
});

describe.each([
  ['dd:container_log_chunk', 'onChunk', { logs: 'x' }],
  ['dd:container_log_end', 'onEnd', {}],
  ['dd:container_log_error', 'onError', {}],
] as const)('live log stream frame %s', (type, handlerName, extra) => {
  function register(requestId: string, containerId: unknown) {
    const ctx = setup();
    const handlers = { onChunk: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
    ctx.adapter['liveContainerLogStreams'].set(requestId, { containerId, handlers } as never);
    return { ...ctx, handlers };
  }

  test('requires a string container id', async () => {
    const { ws, handlers } = register('r1', 5);
    deliver(ws, type, { requestId: 'r1', containerId: 5, ...extra });
    await settle();
    expect(handlers[handlerName]).not.toHaveBeenCalled();
  });

  test('ignores an empty container id', async () => {
    const { ws, handlers } = register('r1', '');
    deliver(ws, type, { requestId: 'r1', containerId: '', ...extra });
    await settle();
    expect(handlers[handlerName]).not.toHaveBeenCalled();
  });

  test('ignores an empty request id', async () => {
    const { ws, handlers } = register('', 'c1');
    deliver(ws, type, { requestId: '', containerId: 'c1', ...extra });
    await settle();
    expect(handlers[handlerName]).not.toHaveBeenCalled();
  });
});

describe('stream chunk logging', () => {
  test('logs which stream request a chunk belongs to', async () => {
    const { adapter, ws } = setup();
    adapter['pendingRequests'].set('stream:r1', pendingEntry());

    deliver(ws, 'stream', { requestId: 'r1' });
    await settle();

    expect(log.debug).toHaveBeenCalledWith(`${AGENT}: stream chunk for r1`);
  });
});

describe('exec end', () => {
  test('an exec end without an exec id closes nothing', async () => {
    const { adapter, ws } = setup();
    const close = vi.fn();
    adapter['execSessions'].set('', { execId: '', close });

    deliver(ws, 'exec_end', { execId: '' });
    await settle();

    expect(close).not.toHaveBeenCalled();
  });
});

describe('log stream cancel', () => {
  test('a cancel for a different container leaves the live stream alone', () => {
    const { adapter, ws } = setup();
    const handlers = { onChunk: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
    adapter['liveContainerLogStreams'].set('r1', { containerId: 'A', handlers });

    adapter['cancelContainerLogStream']('r1', 'B');

    expect(adapter['liveContainerLogStreams'].has('r1')).toBe(true);
    expect(framesOfType(ws, 'dd:container_log_cancel')).toHaveLength(0);
  });
});

describe('dd:cancel send result', () => {
  test('reports false when the socket write throws', () => {
    const ws = createMockWs();
    const { adapter } = setup({ capabilities: ['dd:cancel'] }, ws);
    vi.mocked(ws.send).mockImplementationOnce(() => {
      throw new Error('socket closed');
    });

    expect(adapter['sendCancel']('r1')).toBe(false);
  });
});
