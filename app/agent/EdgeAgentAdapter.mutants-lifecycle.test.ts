import { emitAgentDisconnected } from '../event/index.js';
import * as registry from '../registry/index.js';
import type { AgentClient } from './AgentClient.js';
import { EdgeAgentAdapter } from './EdgeAgentAdapter.js';
import {
  createMockClient,
  createMockWs,
  deliver,
  framesOfType,
  type MockWs,
  sentFrames,
  settle,
} from './EdgeAgentAdapter.mutants.test.helpers.js';
import * as agents from './index.js';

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

function setup(ws: MockWs = createMockWs()) {
  const client = createMockClient(AGENT);
  const adapter = new EdgeAgentAdapter(client as unknown as AgentClient, ws);
  created.push(adapter);
  adapter.activate();
  return { adapter, ws, client };
}

beforeEach(() => {
  vi.useFakeTimers();
  log.warn.mockClear();
  log.error.mockClear();
  registered.clear();
  vi.mocked(emitAgentDisconnected).mockClear();
  vi.mocked(agents.removeAgent).mockClear();
  vi.mocked(registry.deregisterAgentComponents).mockClear();
});

afterEach(async () => {
  await Promise.all(created.splice(0).map((adapter) => adapter.onDisconnect()));
  vi.useRealTimers();
});

describe('container sync watchdog', () => {
  test('warns once when no container sync arrives within 30 seconds', () => {
    setup();
    vi.advanceTimersByTime(29_999);
    expect(log.warn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      `Edge agent ${AGENT} did not send dd:container_sync within 30s`,
    );
  });

  test('stays quiet once the container sync arrived', async () => {
    const { adapter, ws } = setup();
    deliver(ws, 'dd:container_sync', { containers: [] });
    await settle();
    expect(adapter['containerSyncWarnTimer']).toBeUndefined();
    vi.advanceTimersByTime(30_000);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('ping and liveness', () => {
  test('sends a timestamped ping every 30 seconds', () => {
    const { ws } = setup();
    vi.advanceTimersByTime(30_000);
    expect(sentFrames(ws)).toEqual([{ type: 'ping', data: { timestamp: Date.now() } }]);
  });

  test('a pong keeps the connection open past the miss window', async () => {
    const { ws } = setup();
    vi.advanceTimersByTime(30_000);
    deliver(ws, 'pong', {});
    await settle();
    vi.advanceTimersByTime(30_000);
    expect(ws.close).not.toHaveBeenCalled();
    expect(framesOfType(ws, 'ping')).toHaveLength(2);
  });

  test('two silent ping cycles close the connection and report the staleness', () => {
    const { ws, client } = setup();
    vi.advanceTimersByTime(59_999);
    expect(ws.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_001);
    expect(ws.close).toHaveBeenCalledWith(1001, 'ping timeout');
    expect(log.warn).toHaveBeenCalledWith(
      `Edge agent ${AGENT} missed 2 pong cycles (60000ms); closing connection`,
    );
    expect(client.isConnected).toBe(false);
  });

  test('a ping that cannot be written does not tear the session down', () => {
    const { ws, client } = setup();
    ws.send = vi.fn(() => {
      throw new Error('closing');
    });
    client.isConnected = true;
    vi.advanceTimersByTime(30_000);
    expect(ws.send).toHaveBeenCalledTimes(1);
    expect(client.isConnected).toBe(true);
    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('forced teardown', () => {
  test('shutdown detaches every listener by event name before closing', () => {
    const { adapter, ws } = setup();
    expect([...ws.listeners.keys()].sort()).toEqual(['close', 'error', 'message']);
    adapter.shutdown();
    expect(ws.listeners.get('message')).toEqual([]);
    expect(ws.listeners.get('close')).toEqual([]);
    expect(ws.listeners.get('error')).toEqual([]);
    expect(ws.close).toHaveBeenCalledWith(1001, 'controller shutting down');
  });

  test('a socket without off() still closes and cleans up', () => {
    const { adapter, ws, client } = setup(createMockWs({ withOff: false }));
    client.isConnected = true;
    expect(() => adapter.shutdown()).not.toThrow();
    expect(ws.close).toHaveBeenCalledWith(1001, 'controller shutting down');
    expect(client.isConnected).toBe(false);
  });

  test('a socket that throws on close is still cleaned up', () => {
    const { adapter, ws, client } = setup();
    ws.close = vi.fn(() => {
      throw new Error('already closing');
    });
    client.isConnected = true;
    expect(() => adapter.terminate('key-revoked', 'Key revoked', 4001)).not.toThrow();
    expect(client.isConnected).toBe(false);
  });

  test('terminate tells the agent why, then closes with the same code', () => {
    const { adapter, ws } = setup();
    adapter.terminate('key-revoked', 'Key revoked', 4001);
    expect(sentFrames(ws)).toEqual([
      { type: 'error', data: { message: 'Key revoked', code: 'key-revoked' } },
    ]);
    expect(ws.close).toHaveBeenCalledWith(4001, 'key-revoked');
  });

  test('frames that arrive after teardown are ignored', async () => {
    const { adapter, ws, client } = setup();
    adapter.terminate('key-revoked', 'Key revoked', 4001);
    ws.emit('message', JSON.stringify({ type: 'metrics', data: { cpuUsage: 1 } }));
    await settle();
    expect(client.scheduleStatsChangedPublic).not.toHaveBeenCalled();
  });
});

describe('disconnect cleanup', () => {
  test('stops the ping interval and the watchdog timer', async () => {
    const { adapter, ws } = setup();
    expect(vi.getTimerCount()).toBe(2);
    await adapter.onDisconnect();
    expect(vi.getTimerCount()).toBe(0);
    expect(adapter['pingInterval']).toBeUndefined();
    expect(adapter['containerSyncWarnTimer']).toBeUndefined();
    vi.advanceTimersByTime(120_000);
    expect(ws.sent).toHaveLength(0);
  });

  test('runs its side effects once even when called again', async () => {
    const { adapter, ws, client } = setup();
    deliver(ws, 'dd:container_sync', { containers: [] });
    await settle();
    expect(client.isConnected).toBe(true);

    await adapter.onDisconnect();
    expect(client.isConnected).toBe(false);
    expect(emitAgentDisconnected).toHaveBeenCalledTimes(1);

    // A second run must not touch client state again: a reconnected session may own it by now.
    client.isConnected = true;
    await adapter.onDisconnect();
    expect(client.isConnected).toBe(true);
    expect(emitAgentDisconnected).toHaveBeenCalledTimes(1);
    expect(agents.removeAgent).toHaveBeenCalledTimes(1);
  });

  test('announces the disconnect only for an agent that had connected', async () => {
    const quiet = setup();
    await quiet.adapter.onDisconnect();
    expect(emitAgentDisconnected).not.toHaveBeenCalled();

    registered.clear();
    const live = setup();
    deliver(live.ws, 'dd:container_sync', { containers: [] });
    await settle();
    await live.adapter.onDisconnect();
    expect(emitAgentDisconnected).toHaveBeenCalledWith({
      agentName: AGENT,
      reason: 'WebSocket closed',
    });
  });

  test('removes the registration and its components when it still owns the name', async () => {
    const { adapter } = setup();
    await adapter.onDisconnect();
    expect(registry.deregisterAgentComponents).toHaveBeenCalledWith(AGENT);
    expect(agents.removeAgent).toHaveBeenCalledWith(AGENT);
  });

  test('a component cleanup failure is logged and does not abort the disconnect', async () => {
    vi.mocked(registry.deregisterAgentComponents).mockRejectedValueOnce(new Error('cleanup boom'));
    const { adapter, client } = setup();
    client.isConnected = true;
    await expect(adapter.onDisconnect()).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      `Failed to clean up components for disconnected edge agent ${AGENT}: cleanup boom`,
    );
    expect(agents.removeAgent).toHaveBeenCalledWith(AGENT);
    expect(client.isConnected).toBe(false);
  });

  test('a failing exec consumer is logged and the remaining sessions still close', async () => {
    const { adapter } = setup();
    const endings = vi.fn();
    const firstId = await adapter.startExec('c1', ['sh'], {
      endCallback: () => {
        throw new Error('consumer boom');
      },
    });
    await adapter.startExec('c1', ['sh'], { endCallback: endings });

    await adapter.onDisconnect();
    expect(log.warn).toHaveBeenCalledWith(
      `Failed to notify exec consumer during disconnect for ${firstId}: consumer boom`,
    );
    expect(endings).toHaveBeenCalledTimes(1);
    expect(adapter['execSessions'].size).toBe(0);
  });

  test('a controller shutdown keeps the registration and stays silent', async () => {
    const { adapter, ws } = setup();
    deliver(ws, 'dd:container_sync', { containers: [] });
    await settle();
    adapter.shutdown();
    await settle();
    expect(agents.removeAgent).not.toHaveBeenCalled();
    expect(registry.deregisterAgentComponents).not.toHaveBeenCalled();
    expect(emitAgentDisconnected).not.toHaveBeenCalled();
  });
});
