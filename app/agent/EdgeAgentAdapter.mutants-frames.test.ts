import { emitAgentConnected } from '../event/index.js';
import type { AgentClient } from './AgentClient.js';
import { EdgeAgentAdapter, type EdgeAgentAdapterOptions } from './EdgeAgentAdapter.js';
import {
  createMockClient,
  createMockWs,
  deliver,
  framesOfType,
  type MockClient,
  type MockWs,
  settle,
} from './EdgeAgentAdapter.mutants.test.helpers.js';

const { log, loggerChild } = vi.hoisted(() => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { log, loggerChild: vi.fn(() => log) };
});

vi.mock('../log/index.js', () => ({ default: { child: loggerChild } }));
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

/** Park the next dd:component_sync handler so ordered frames queue behind it. */
function blockComponentSync(client: MockClient) {
  let finish: (() => void) | undefined;
  client.handleComponentSync.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  return {
    started: () => finish !== undefined,
    finish: () => finish?.(),
  };
}

async function parkSync(ws: MockWs, client: MockClient) {
  const blocked = blockComponentSync(client);
  deliver(ws, 'dd:component_sync', { watchers: [], triggers: [] });
  await vi.waitFor(() => expect(blocked.started()).toBe(true));
  return blocked;
}

beforeEach(() => {
  log.info.mockClear();
  log.warn.mockClear();
  log.error.mockClear();
  log.debug.mockClear();
  vi.mocked(emitAgentConnected).mockClear();
});

afterEach(async () => {
  await Promise.all(created.splice(0).map((adapter) => adapter.onDisconnect()));
  vi.useRealTimers();
});

describe('edge adapter module wiring', () => {
  test('logs under the edge-agent-adapter component', () => {
    expect(loggerChild).toHaveBeenCalledWith({ component: 'edge-agent-adapter' });
  });

  test('every capability flag is off when the agent advertised none', () => {
    for (const options of [{}, { capabilities: [] }, { capabilities: ['compose'] }]) {
      const { adapter } = setup(options);
      expect(adapter.supportsRequestBodyStream).toBe(false);
      expect(adapter.supportsRequestTimeout).toBe(false);
      expect(adapter.supportsCancel).toBe(false);
      expect(adapter.supportsUpdateDigest).toBe(false);
      expect(adapter.supportsEventReplay).toBe(false);
    }
  });

  test('supportsEventReplay follows the event-replay capability only', () => {
    expect(setup({ capabilities: ['event-replay'] }).adapter.supportsEventReplay).toBe(true);
    expect(setup({ capabilities: ['dd:cancel'] }).adapter.supportsEventReplay).toBe(false);
  });

  test('each capability flag follows only its own advertised capability', () => {
    expect(setup({ capabilities: ['dd:request-timeout'] }).adapter).toMatchObject({
      supportsRequestBodyStream: false,
      supportsRequestTimeout: true,
      supportsCancel: false,
      supportsUpdateDigest: false,
    });
    expect(setup({ capabilities: ['dd:cancel'] }).adapter).toMatchObject({
      supportsRequestTimeout: false,
      supportsCancel: true,
    });
    expect(setup({ capabilities: ['edge-request-body-stream'] }).adapter).toMatchObject({
      supportsRequestBodyStream: true,
      supportsCancel: false,
    });
  });
});

describe('frame validation', () => {
  test.each([
    ['non-JSON text', 'not json {', `${AGENT}: non-JSON frame received`],
    ['a JSON string', '"ping"', `${AGENT}: malformed frame (not an object)`],
    ['a JSON number', '42', `${AGENT}: malformed frame (not an object)`],
    ['JSON null', 'null', `${AGENT}: malformed frame (not an object)`],
  ])('%s is rejected with a single warning and never dispatched', async (_label, raw, message) => {
    const { ws, client } = setup();
    ws.emit('message', raw);
    await settle();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(message);
    expect(log.error).not.toHaveBeenCalled();
    expect(client.handleEvent).not.toHaveBeenCalled();
  });

  test.each([
    ['a missing type', { data: {} }, 'undefined'],
    ['a non-string type', { type: 5, data: {} }, '5'],
    ['a missing data payload', { type: 'pong' }, 'pong'],
    ['a string data payload', { type: 'pong', data: 'x' }, 'pong'],
    ['a null data payload', { type: 'pong', data: null }, 'pong'],
    ['a numeric data payload', { type: 'pong', data: 7 }, 'pong'],
  ])('a frame with %s is dropped before dispatch', async (_label, frame, typeText) => {
    vi.useFakeTimers();
    const { adapter, ws } = setup();
    const before = adapter['lastPongAt'];
    vi.advanceTimersByTime(5_000);
    ws.emit('message', JSON.stringify(frame));
    await settle();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(`${AGENT}: malformed frame (type=${typeText})`);
    expect(adapter['lastPongAt']).toBe(before);
  });

  test('a well-formed pong frame does refresh the liveness clock', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = setup();
    const before = adapter['lastPongAt'];
    vi.advanceTimersByTime(5_000);
    deliver(ws, 'pong', {});
    await settle();
    expect(adapter['lastPongAt']).toBe(before + 5_000);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('listener failure reporting', () => {
  test('a frame handler failure is logged with the agent name and message', async () => {
    const { ws, client } = setup();
    client.scheduleStatsChangedPublic.mockImplementation(() => {
      throw new Error('stats boom');
    });
    deliver(ws, 'metrics', {});
    await settle();
    expect(log.error).toHaveBeenCalledWith(`Frame handling error on ${AGENT}: stats boom`);
  });

  test('a socket error is logged and tears the session down', async () => {
    const { ws, client } = setup();
    client.isConnected = true;
    ws.emit('error', new Error('socket reset'));
    await settle();
    expect(log.error).toHaveBeenCalledWith(`WebSocket error on ${AGENT}: socket reset`);
    expect(client.isConnected).toBe(false);
  });
});

describe('connection state on dd:container_sync', () => {
  test.each([
    [false, undefined],
    [true, { reconnected: true }],
  ])('marks the client connected and announces it (reconnected=%s)', async (reconnected, extra) => {
    const { ws, client } = setup(extra);
    deliver(ws, 'dd:container_sync', { containers: [{ id: 'c1' }] });
    await vi.waitFor(() => expect(client.isConnected).toBe(true));
    expect(client.handleContainerSync).toHaveBeenCalledWith([{ id: 'c1' }]);
    expect(emitAgentConnected).toHaveBeenCalledWith({ agentName: AGENT, reconnected });
  });

  test('a repeat container sync does not announce the agent twice', async () => {
    const { ws, client } = setup();
    deliver(ws, 'dd:container_sync', { containers: [] });
    await vi.waitFor(() => expect(client.isConnected).toBe(true));
    deliver(ws, 'dd:container_sync', { containers: [] });
    await settle();
    expect(emitAgentConnected).toHaveBeenCalledTimes(1);
  });
});

describe('ordered state frames', () => {
  test.each([
    ['dd:container_added', { container: { id: 'a' } }, 'dd:container-added', { id: 'a' }],
    ['dd:container_updated', { container: { id: 'a' } }, 'dd:container-updated', { id: 'a' }],
    [
      'dd:container_event',
      { id: 'a', action: 'die' },
      'dd:container-event',
      { id: 'a', action: 'die' },
    ],
    [
      'dd:container_removed',
      { id: 'a', name: 'web', extra: 1 },
      'dd:container-removed',
      { id: 'a', name: 'web' },
    ],
  ])(
    '%s waits behind an in-flight state frame and keeps arrival order',
    async (type, data, event, arg) => {
      const { ws, client } = setup();
      const blocked = await parkSync(ws, client);

      deliver(ws, type, data);
      await settle();
      expect(client.handleEvent).not.toHaveBeenCalled();

      blocked.finish();
      await vi.waitFor(() => expect(client.handleEvent).toHaveBeenCalledWith(event, arg));
    },
  );

  test('container_sync also queues behind an in-flight state frame', async () => {
    const { ws, client } = setup();
    const blocked = await parkSync(ws, client);
    deliver(ws, 'dd:container_sync', { containers: [{ id: 'z' }] });
    await settle();
    expect(client.handleContainerSync).not.toHaveBeenCalled();
    blocked.finish();
    await vi.waitFor(() => expect(client.handleContainerSync).toHaveBeenCalled());
  });

  test('a failing ordered frame is logged and does not poison the queue', async () => {
    const { ws, client } = setup();
    client.handleEvent.mockRejectedValueOnce(new Error('event boom'));
    deliver(ws, 'dd:container_added', { container: { id: 'bad' } });
    deliver(ws, 'dd:container_added', { container: { id: 'good' } });
    await vi.waitFor(() => expect(client.handleEvent).toHaveBeenCalledTimes(2));
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(`Frame handling error on ${AGENT}: event boom`);
    expect(client.handleEvent).toHaveBeenLastCalledWith('dd:container-added', { id: 'good' });
  });

  test('a frame admitted before teardown is inert when it reaches the head', async () => {
    const { adapter, ws, client } = setup();
    const blocked = await parkSync(ws, client);
    deliver(ws, 'dd:container_added', { container: { id: 'late' } });
    await adapter.onDisconnect();

    blocked.finish();
    await settle(20);
    expect(client.handleEvent).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  test('releasing an in-flight frame after teardown does not double count its bytes', async () => {
    const { adapter, ws, client } = setup();
    const blocked = await parkSync(ws, client);
    expect(adapter['pendingStateBytes']).toBeGreaterThan(0);

    await adapter.onDisconnect();
    expect(adapter['pendingStateBytes']).toBe(0);
    blocked.finish();
    await settle(20);
    expect(adapter['pendingStateBytes']).toBe(0);
    expect(adapter['pendingStateFrames'].size).toBe(0);

    // The shared byte counter must also be back at zero: a connection with no
    // global room at all refuses a frame instead of borrowing negative bytes.
    const other = setup({ stateFrameBudget: { maxGlobalBytes: 1 } });
    deliver(other.ws, 'dd:container_added', { container: { id: 'a' } });
    expect(other.ws.close).toHaveBeenCalledWith(1008, 'state-queue-overflow');
  });
});

describe('metrics frames', () => {
  test('optional gauges the agent did not send are not written at all', async () => {
    const { ws, client } = setup();
    deliver(ws, 'metrics', { memoryTotal: 0, uptime: 0 });
    await settle();
    expect(Object.keys(client.info).sort()).toEqual(['lastSeen', 'memoryGb', 'uptimeSeconds']);
    expect(client.scheduleStatsChangedPublic).toHaveBeenCalledTimes(1);
  });

  test('gauges of the wrong type are ignored, valid ones are kept', async () => {
    const { ws, client } = setup();
    deliver(ws, 'metrics', { cpuUsage: 'high', cpuCores: 4, networkTxBytes: null });
    await settle();
    expect(client.info).toMatchObject({ cpuCores: 4 });
    expect('cpuUsage' in client.info).toBe(false);
    expect('networkTxBytes' in client.info).toBe(false);
  });
});

describe('exec frames', () => {
  test('exec_ready without a usable execId registers nothing', () => {
    const { adapter, ws } = setup();
    deliver(ws, 'exec_ready', {});
    deliver(ws, 'exec_ready', { execId: 7 });
    expect(adapter['execSessions'].size).toBe(0);
  });

  test('exec_ready for an unknown id creates an output-less session that tolerates output', async () => {
    const { adapter, ws } = setup();
    deliver(ws, 'exec_ready', { execId: 'remote-1' });
    expect(adapter['execSessions'].has('remote-1')).toBe(true);
    deliver(ws, 'exec_output', { execId: 'remote-1', data: Buffer.from('hi').toString('base64') });
    await settle();
    expect(log.error).not.toHaveBeenCalled();
  });

  test('exec_output decodes base64 for the owning session only', async () => {
    const { adapter, ws } = setup();
    const outputCallback = vi.fn();
    const execId = await adapter.startExec('c1', ['sh'], { outputCallback });
    deliver(ws, 'exec_output', { execId, data: Buffer.from('hello').toString('base64') });
    await settle();
    expect(outputCallback).toHaveBeenCalledTimes(1);
    expect(outputCallback.mock.calls[0][0].toString()).toBe('hello');
  });

  test.each([
    ['an empty payload', { data: '' }],
    ['a missing payload', {}],
    ['a non-string payload', { data: 12 }],
  ])('exec_output with %s is dropped without calling the handler', async (_label, extra) => {
    const { adapter, ws } = setup();
    const outputCallback = vi.fn();
    const execId = await adapter.startExec('c1', ['sh'], { outputCallback });
    deliver(ws, 'exec_output', { execId, ...extra });
    await settle();
    expect(outputCallback).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  test('exec_output for an unknown session is ignored quietly', async () => {
    const { ws } = setup();
    deliver(ws, 'exec_output', { execId: 'ghost', data: Buffer.from('x').toString('base64') });
    await settle();
    expect(log.error).not.toHaveBeenCalled();
  });

  test('exec_end for an unknown session is ignored quietly', async () => {
    const { adapter, ws } = setup();
    deliver(ws, 'exec_end', { execId: 'ghost' });
    await settle();
    expect(log.error).not.toHaveBeenCalled();
    expect(adapter['execSessions'].size).toBe(0);
  });

  test('exec_end closes the session, tells the agent and reports the reason', async () => {
    const { adapter, ws } = setup();
    const endCallback = vi.fn();
    const execId = await adapter.startExec('c1', ['sh'], { endCallback });
    deliver(ws, 'exec_end', { execId, reason: 'exit 0' });
    expect(endCallback).toHaveBeenCalledWith('exit 0');
    expect(framesOfType(ws, 'exec_end')).toEqual([{ type: 'exec_end', data: { execId } }]);
    expect(adapter['execSessions'].has(execId)).toBe(false);
  });

  test('exec_end with a non-string reason reports no reason', async () => {
    const { adapter, ws } = setup();
    const endCallback = vi.fn();
    const execId = await adapter.startExec('c1', ['sh'], { endCallback });
    deliver(ws, 'exec_end', { execId, reason: 9 });
    expect(endCallback).toHaveBeenCalledWith(undefined);
  });
});
