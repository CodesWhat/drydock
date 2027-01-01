import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { WebSocketServer } from 'ws';
/**
 * Tests for EdgeAgentAdapter frame dispatch.
 */
import { emitAgentConnected, emitAgentDisconnected } from '../event/index.js';
import * as registry from '../registry/index.js';
import * as updateOperationStore from '../store/update-operation.js';
import * as ids from '../util/uuid.js';
import { AgentClient } from './AgentClient.js';
import {
  AGENT_CONNECTION_LOST_MESSAGE,
  AgentConnectionLostError,
  AgentRequestCancelledError,
  AgentRequestTimeoutError,
  AgentResponseTimeoutError,
  isAgentResponseTimeoutError,
} from './AgentRequestTimeoutError.js';
import { AgentResponseTooLargeError } from './AgentResponseTooLargeError.js';
import { checkAgentVersion } from './agent-version-alerts.js';
import {
  buildEdgeSentinelConfig,
  DEFAULT_STATE_FRAME_BUDGET,
  EdgeAgentAdapter,
  type EdgeAgentAdapterOptions,
  type HelloMessage,
  type WebSocketLike,
} from './EdgeAgentAdapter.js';
import { AGENT_DISCONNECTED_REASON, trackInFlightRemoteOperation } from './inflight-operations.js';
import * as manager from './manager.js';

vi.mock('../store/update-operation.js', () => ({
  getOperationById: vi.fn(),
  markOperationTerminal: vi.fn(),
}));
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
  emitContainerReport: vi.fn().mockResolvedValue(undefined),
  emitContainerReports: vi.fn().mockResolvedValue(undefined),
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
  emitSecurityScanCycleComplete: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../registry/index.js', () => ({
  deregisterAgentComponents: vi.fn().mockResolvedValue(undefined),
}));
// Stateful mock: mirrors the real manager.ts single-registry-slot-per-name
// semantics closely enough for onDisconnect()'s instance-checked removal
// (Bug 3, leg 3) to be exercised realistically. `current` tracks whichever
// client was most recently addAgent()-ed; getAgent() only returns it while its
// name matches, so a test that constructs a second adapter for the same name
// (simulating a reconnect) makes the first adapter's own instance check fail,
// exactly like the real registry would once the reconnected client displaces it.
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

// Mock AgentClient to avoid real SSE/HTTP calls — use vi.hoisted so the class
// is available when vi.mock factory runs (factories are hoisted to top of file).
const { MockAgentClient } = vi.hoisted(() => {
  class _MockAgentClient {
    name: string;
    config: { host: string; port: number; secret: string };
    isConnected = false;
    info: Record<string, unknown> = {};
    handleEvent = vi.fn().mockResolvedValue(undefined);
    handleContainerSync = vi.fn().mockResolvedValue(undefined);
    handleComponentSync = vi.fn().mockResolvedValue(undefined);
    recoverControllerRollbacks = vi.fn().mockResolvedValue(undefined);
    scheduleStatsChangedPublic = vi.fn();
    stop = vi.fn();

    constructor(name: string) {
      this.name = name;
      this.config = { host: 'http://edge-agent-placeholder', port: 0, secret: '' };
    }
  }
  return { MockAgentClient: _MockAgentClient };
});

test('managed Edge rotation requires both the advertised capability and authenticated key identity', async () => {
  for (const options of [
    {},
    { capabilities: ['edge-key-rotation'] },
    { keyId: '0123456789abcdef' },
  ]) {
    const { adapter } = createAdapter(undefined, options);
    expect(adapter.getSigningKeyRotationStatus()).toEqual({ enabled: false });
    await expect(adapter.rotateSigningKey('rotate')).rejects.toThrow('not enabled');
  }
  const { adapter } = createAdapter(undefined, {
    capabilities: ['edge-key-rotation'],
    keyId: '0123456789abcdef',
  });
  expect(adapter.getSigningKeyRotationStatus()).toMatchObject({
    enabled: true,
    current_key_id: '0123456789abcdef',
  });
  await adapter.onDisconnect();
  await expect(adapter.rotateSigningKey('rotate')).rejects.toThrow('connection closed');
});

vi.mock('./AgentClient.js', () => ({
  AgentClient: MockAgentClient,
}));

function createMockWs(): WebSocketLike & {
  sentMessages: string[];
  closedWith: [number, string] | undefined;
  listeners: Map<string, ((...args: unknown[]) => void)[]>;
  emit: (event: string, ...args: unknown[]) => void;
} {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const sentMessages: string[] = [];
  let closedWith: [number, string] | undefined;

  return {
    sentMessages,
    closedWith,
    listeners,
    send: vi.fn((data: string) => {
      sentMessages.push(data);
    }),
    close: vi.fn((code?: number, reason?: string) => {
      closedWith = [code ?? 1000, reason ?? ''];
    }),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
    }),
    // Real (not a no-op stub): removes the listener from `listeners` so tests
    // can verify Bug 3 leg 2 — that checkLivenessAndPing() detaches 'close'/
    // 'error' before forcing a close, so a subsequently-emitted real 'close'
    // event does not re-invoke onDisconnect().
    off: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const existing = listeners.get(event);
      if (!existing) {
        return;
      }
      const index = existing.indexOf(listener);
      if (index !== -1) {
        existing.splice(index, 1);
      }
    }),
    emit: (event: string, ...args: unknown[]) => {
      const eventListeners = listeners.get(event) ?? [];
      for (const listener of eventListeners) {
        listener(...args);
      }
    },
  };
}

function createHello(overrides: Partial<HelloMessage> = {}): HelloMessage {
  return {
    version: '0.2.0',
    protocol: 'portwing/1.0',
    agentId: 'test-agent-id-1234',
    agentName: 'test-agent',
    dockerVersion: '27.0.0',
    hostname: 'test-host',
    capabilities: ['compose', 'exec', 'metrics', 'events'],
    drydockCompat: '1.4.0',
    pubKeyId: 'aabbccddeeff0011',
    timestamp: Math.floor(Date.now() / 1000),
    nonce: 'a'.repeat(32),
    signature: 'dGVzdA',
    ...overrides,
  };
}

function createAdapter(hello?: Partial<HelloMessage>, options: EdgeAgentAdapterOptions = {}) {
  const ws = createMockWs();
  const helloMsg = createHello(hello);
  const client = new AgentClient(`portwing-edge-${helloMsg.agentId}`, {
    host: 'http://edge-agent-placeholder',
    port: 0,
    secret: '',
  });
  const adapter = new EdgeAgentAdapter(client, ws, options);
  return { adapter, ws, client, hello: helloMsg };
}

function sendFrame(ws: ReturnType<typeof createMockWs>, type: string, data: unknown) {
  ws.emit('message', JSON.stringify({ type, data }));
}

describe('EdgeAgentAdapter — retired proxy admission', () => {
  test.each([
    { method: 'sendRequest', supported: false },
    { method: 'sendRequest', supported: true },
    { method: 'sendStreamRequest', supported: false },
    { method: 'sendStreamRequest', supported: true },
  ] as const)(
    '$method rejects retired binary requests before capability checks (supported=$supported)',
    async ({ method, supported }) => {
      vi.useFakeTimers();
      const { adapter, ws } = createAdapter(undefined, {
        capabilities: supported ? ['edge-request-body-stream'] : [],
      });
      const allocateId = vi.spyOn(ids, 'uuidv7');
      try {
        adapter.activate();
        await adapter.onDisconnect();
        vi.mocked(ws.send).mockClear();
        allocateId.mockClear();
        const timersBefore = vi.getTimerCount();
        await expect(adapter[method]('POST', '/build', {}, Buffer.from([255]))).rejects.toThrow(
          'connection closed',
        );
        expect(allocateId).not.toHaveBeenCalled();
        expect(ws.send).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(timersBefore);
        expect(adapter['pendingRequests'].size).toBe(0);
        expect(adapter['uploadingBytes']).toBe(0);
      } finally {
        await adapter.onDisconnect();
        allocateId.mockRestore();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  test.each(['requestContainerLogs', 'deleteContainer', 'startExec'] as const)(
    '%s rejects after disconnect without allocating request state',
    async (method) => {
      vi.useFakeTimers();
      const { adapter, ws } = createAdapter();
      const allocateId = vi.spyOn(ids, 'uuidv7');
      const state = adapter as unknown as {
        pendingRequests: Map<string, unknown>;
        containerRequestQueues: Map<string, unknown>;
        execSessions: Map<string, unknown>;
      };
      try {
        adapter.activate();
        await adapter.onDisconnect();
        vi.mocked(ws.send).mockClear();
        allocateId.mockClear();
        const timersBefore = vi.getTimerCount();
        const request =
          method === 'startExec' ? adapter.startExec('c1', ['true']) : adapter[method]('c1');
        const result = request.catch((error: Error) => error);
        expect(ws.send).not.toHaveBeenCalled();
        expect(allocateId).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(timersBefore);
        expect(state.pendingRequests.size).toBe(0);
        expect(state.containerRequestQueues.size).toBe(0);
        expect(state.execSessions.size).toBe(0);
        await expect(result).resolves.toMatchObject({ message: 'connection closed' });

        // Retirement takes precedence over the live connection's capacity errors.
        for (let index = 0; index < 100; index++) {
          state.pendingRequests.set(String(index), {});
          state.execSessions.set(String(index), {});
        }
        const fullRequest =
          method === 'startExec' ? adapter.startExec('c1', ['true']) : adapter[method]('c1');
        await expect(fullRequest).rejects.toThrow('connection closed');
        expect(allocateId).not.toHaveBeenCalled();
      } finally {
        state.pendingRequests.clear();
        state.containerRequestQueues.clear();
        state.execSessions.clear();
        allocateId.mockRestore();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  test('retired log streams synchronously report one error and return an inert cancel handle', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = createAdapter();
    const allocateId = vi.spyOn(ids, 'uuidv7');
    const state = adapter as unknown as {
      pendingRequests: Map<string, unknown>;
      liveContainerLogStreams: Map<string, unknown>;
    };
    const handlers = { onChunk: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
    try {
      adapter.activate();
      await adapter.onDisconnect();
      vi.mocked(ws.send).mockClear();
      allocateId.mockClear();
      const timersBefore = vi.getTimerCount();
      const handle = adapter.streamContainerLogs('c1', {}, handlers);
      expect(handlers.onError).toHaveBeenCalledExactlyOnceWith(new Error('connection closed'));
      handle.cancel();
      handle.cancel();
      await adapter.onDisconnect();
      expect(handlers.onError).toHaveBeenCalledTimes(1);
      expect(handlers.onChunk).not.toHaveBeenCalled();
      expect(handlers.onEnd).not.toHaveBeenCalled();
      expect(ws.send).not.toHaveBeenCalled();
      expect(allocateId).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(timersBefore);
      expect(state.pendingRequests.size).toBe(0);
      expect(state.liveContainerLogStreams.size).toBe(0);

      for (let index = 0; index < 100; index++) state.pendingRequests.set(String(index), {});
      const fullHandlers = { onChunk: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
      adapter.streamContainerLogs('c1', {}, fullHandlers).cancel();
      expect(fullHandlers.onError).toHaveBeenCalledExactlyOnceWith(new Error('connection closed'));
      expect(allocateId).not.toHaveBeenCalled();
    } finally {
      state.pendingRequests.clear();
      state.liveContainerLogStreams.clear();
      allocateId.mockRestore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  test.each(['sendRequest', 'sendStreamRequest'] as const)(
    '%s rejects after disconnect without creating a timer or sending a frame',
    async (method) => {
      vi.useFakeTimers();
      const { adapter, ws } = createAdapter();
      try {
        adapter.activate();
        await adapter.onDisconnect();
        vi.mocked(ws.send).mockClear();
        const timersBefore = vi.getTimerCount();
        const result = adapter[method]('GET', '/containers/json').catch((error: Error) => error);
        expect(ws.send).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(timersBefore);
        await expect(result).resolves.toMatchObject({ message: 'connection closed' });
      } finally {
        await adapter.onDisconnect();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );
});

describe('EdgeAgentAdapter — activate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('calls addAgent and registers message/close/error listeners', () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    expect(manager.addAgent).toHaveBeenCalled();
    expect(ws.on).toHaveBeenCalledWith('message', expect.any(Function));
    expect(ws.on).toHaveBeenCalledWith('close', expect.any(Function));
    expect(ws.on).toHaveBeenCalledWith('error', expect.any(Function));
  });
});

describe('EdgeAgentAdapter — frame dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('dd:container_sync calls handleContainerSync with containers array', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    const containers = [{ id: 'c1', name: 'test' }];
    sendFrame(ws, 'dd:container_sync', { containers });

    await new Promise((r) => setTimeout(r, 0));

    expect(
      (client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> }).handleContainerSync,
    ).toHaveBeenCalledWith(containers);
  });

  test('dd:component_sync calls handleComponentSync', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    const watchers = [{ type: 'docker', name: 'local', configuration: {} }];
    const triggers = [{ type: 'docker', name: 'update', configuration: {} }];
    sendFrame(ws, 'dd:component_sync', { watchers, triggers });

    await new Promise((r) => setTimeout(r, 0));

    expect(
      (client as unknown as { handleComponentSync: ReturnType<typeof vi.fn> }).handleComponentSync,
    ).toHaveBeenCalledWith(watchers, triggers, expect.any(Function));
    const isOwnerValid = vi.mocked(client.handleComponentSync).mock.calls[0][2];
    expect(isOwnerValid?.()).toBe(true);
    vi.mocked(manager.getAgent).mockReturnValueOnce(undefined);
    expect(isOwnerValid?.()).toBe(false);
    await adapter.onDisconnect();
    expect(isOwnerValid?.()).toBe(false);
  });

  test('serializes component sync before the following container sync in wire order', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();
    let finishComponentSync!: () => void;
    const componentSyncFinished = new Promise<void>((resolve) => {
      finishComponentSync = resolve;
    });
    const callOrder: string[] = [];
    const componentSync = (
      client as unknown as { handleComponentSync: ReturnType<typeof vi.fn> }
    ).handleComponentSync.mockImplementationOnce(async () => {
      callOrder.push('component:start');
      await componentSyncFinished;
      callOrder.push('component:end');
    });
    const containerSync = (
      client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> }
    ).handleContainerSync.mockImplementationOnce(async () => {
      callOrder.push('container');
    });

    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    sendFrame(ws, 'dd:container_sync', { containers: [{ id: 'c1' }] });
    await vi.waitFor(() => expect(componentSync).toHaveBeenCalledOnce());

    expect(containerSync).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['component:start']);

    finishComponentSync();
    await vi.waitFor(() => expect(containerSync).toHaveBeenCalledOnce());
    expect(callOrder).toEqual(['component:start', 'component:end', 'container']);
  });

  test('a slow state sync does not block correlated Docker responses', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();
    let finishComponentSync!: () => void;
    (
      client as unknown as { handleComponentSync: ReturnType<typeof vi.fn> }
    ).handleComponentSync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishComponentSync = resolve;
        }),
    );

    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(finishComponentSync).toBeTypeOf('function'));
    const requestPromise = adapter.sendRequest('GET', '/v1.44/version');
    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      data: { requestId: string };
    };
    sendFrame(ws, 'response', {
      requestId: request.data.requestId,
      statusCode: 200,
      body: { ApiVersion: '1.46' },
    });

    await expect(requestPromise).resolves.toEqual(
      expect.objectContaining({ statusCode: 200, body: { ApiVersion: '1.46' } }),
    );
    finishComponentSync();
  });

  test('a failed background rollback recovery leaves later state frames usable', async () => {
    const { adapter, ws, client } = createAdapter();
    const recover = vi.mocked(client.recoverControllerRollbacks);
    recover.mockRejectedValueOnce(new Error('rollback lookup failed'));
    adapter.activate();

    try {
      sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
      sendFrame(ws, 'dd:container_sync', { containers: [] });
      await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());

      sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
      sendFrame(ws, 'dd:container_sync', { containers: [] });
      const container = { id: 'current' };
      sendFrame(ws, 'dd:container_added', { container });
      await vi.waitFor(() =>
        expect(client.handleEvent).toHaveBeenCalledWith('dd:container-added', container),
      );
      expect(recover).toHaveBeenCalledTimes(2);
      expect(ws.close).not.toHaveBeenCalled();
    } finally {
      await adapter.onDisconnect();
    }
  });

  test('a failed ordered state frame does not poison the following frame or escape unhandled', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();
    const containerSync = (client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> })
      .handleContainerSync;
    (
      client as unknown as { handleComponentSync: ReturnType<typeof vi.fn> }
    ).handleComponentSync.mockRejectedValueOnce(new Error('component registration failed'));

    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    sendFrame(ws, 'dd:container_sync', { containers: [] });

    await vi.waitFor(() => expect(containerSync).toHaveBeenCalledOnce());
    expect(ws.close).not.toHaveBeenCalled();
  });

  test('an ordered frame waiting behind an in-flight sync becomes inert after disconnect', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();
    let finishComponentSync!: () => void;
    (
      client as unknown as { handleComponentSync: ReturnType<typeof vi.fn> }
    ).handleComponentSync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishComponentSync = resolve;
        }),
    );
    const handleContainerSync = (
      client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> }
    ).handleContainerSync;

    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(finishComponentSync).toBeTypeOf('function'));
    sendFrame(ws, 'dd:container_sync', { containers: [{ id: 'late' }] });
    await adapter.onDisconnect();
    finishComponentSync();
    await Promise.resolve();
    await Promise.resolve();

    expect(handleContainerSync).not.toHaveBeenCalled();
  });

  test('dd:container_added reaches handleEvent with hyphenated name', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    const container = { id: 'c1', name: 'test' };
    sendFrame(ws, 'dd:container_added', { container });

    await new Promise((r) => setTimeout(r, 0));

    expect(
      (client as unknown as { handleEvent: ReturnType<typeof vi.fn> }).handleEvent,
    ).toHaveBeenCalledWith('dd:container-added', container);
  });

  test('dd:container_event reaches handleEvent with hyphenated name', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    const payload = { containerId: 'c1', name: 'test', action: 'die', exitCode: 1, time: 1 };
    sendFrame(ws, 'dd:container_event', payload);

    await new Promise((r) => setTimeout(r, 0));

    expect(
      (client as unknown as { handleEvent: ReturnType<typeof vi.fn> }).handleEvent,
    ).toHaveBeenCalledWith('dd:container-event', payload);
  });

  test('dd:container_updated reaches handleEvent with hyphenated name', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    const container = { id: 'c1', name: 'test' };
    sendFrame(ws, 'dd:container_updated', { container });

    await new Promise((r) => setTimeout(r, 0));

    expect(
      (client as unknown as { handleEvent: ReturnType<typeof vi.fn> }).handleEvent,
    ).toHaveBeenCalledWith('dd:container-updated', container);
  });

  test('dd:container_removed reaches handleEvent with id and name', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'dd:container_removed', { id: 'c1', name: 'test' });

    await new Promise((r) => setTimeout(r, 0));

    expect(
      (client as unknown as { handleEvent: ReturnType<typeof vi.fn> }).handleEvent,
    ).toHaveBeenCalledWith('dd:container-removed', { id: 'c1', name: 'test' });
  });

  test('marks unavailable host metrics until a metrics frame or a new connection', async () => {
    const { adapter, ws, client } = createAdapter();
    const other = createAdapter();
    adapter.activate();
    other.adapter.activate();

    sendFrame(ws, 'error', { code: 'other-error' });
    sendFrame(ws, 'error', { code: 'host-metrics-unavailable', requestId: 'other-request' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.info.hostMetricsUnavailable).toBeUndefined();

    sendFrame(ws, 'error', { code: 'host-metrics-unavailable' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.info.hostMetricsUnavailable).toBe(true);
    expect(client.scheduleStatsChangedPublic).toHaveBeenCalled();
    expect(other.client.info.hostMetricsUnavailable).toBeUndefined();

    sendFrame(ws, 'metrics', { uptime: 5 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.info.hostMetricsUnavailable).toBeUndefined();

    sendFrame(ws, 'error', { code: 'host-metrics-unavailable' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const reconnected = createAdapter(undefined, { reconnected: true });
    reconnected.adapter.activate();
    expect(reconnected.client.info.hostMetricsUnavailable).toBeUndefined();
  });

  test('metrics frame updates client.info', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'metrics', {
      cpuUsage: 0.5,
      cpuCores: 4,
      memoryTotal: 8 * 1024 ** 3,
      memoryUsed: 4 * 1e9,
      uptime: 3600,
    });

    await new Promise((r) => setTimeout(r, 0));

    expect(client.info.memoryGb).toBeCloseTo(8, 1);
    expect(client.info.uptimeSeconds).toBe(3600);
    expect(client.info.lastSeen).toBeTruthy();
    expect(
      (client as unknown as { scheduleStatsChangedPublic: ReturnType<typeof vi.fn> })
        .scheduleStatsChangedPublic,
    ).toHaveBeenCalled();
  });

  test('ping frame sends pong with same timestamp', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'ping', { timestamp: 12345678 });

    await new Promise((r) => setTimeout(r, 0));

    expect(
      ws.sentMessages.some((m) => {
        const parsed = JSON.parse(m) as { type: string; data: { timestamp: number } };
        return parsed.type === 'pong' && parsed.data.timestamp === 12345678;
      }),
    ).toBe(true);
  });

  test('pong frame is a no-op (no exception)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    expect(() => sendFrame(ws, 'pong', { timestamp: 12345678 })).not.toThrow();
  });

  test('dd:watch_response is logged at debug without exception', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    expect(() =>
      sendFrame(ws, 'dd:watch_response', {
        watcherType: 'docker',
        watcherName: 'local',
        results: [],
      }),
    ).not.toThrow();
  });

  test('exec_ready stores session in execSessions', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'exec_ready', { execId: 'exec-001' });
    await new Promise((r) => setTimeout(r, 0));

    // The session should be tracked; verifiable by exec_end removing it
    sendFrame(ws, 'exec_end', { execId: 'exec-001' });
    await new Promise((r) => setTimeout(r, 0));

    // No errors thrown — session was found and cleaned up
    expect(ws.close).not.toHaveBeenCalled();
  });

  test('exec_output routes to output handler callback', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const outputBytes: Buffer[] = [];
    sendFrame(ws, 'exec_ready', { execId: 'exec-002' });
    await new Promise((r) => setTimeout(r, 0));

    // Manually wire an output handler through the adapter internals
    // by checking the ExecSession structure
    const data = Buffer.from('hello world');
    const encoded = data.toString('base64');

    // Access private execSessions for test
    const adapterInternal = adapter as unknown as {
      execSessions: Map<
        string,
        { execId: string; outputHandler?: (buf: Buffer) => void; close: () => void }
      >;
    };
    const session = adapterInternal.execSessions.get('exec-002');
    if (session) {
      session.outputHandler = (buf: Buffer) => {
        outputBytes.push(buf);
      };
    }

    sendFrame(ws, 'exec_output', { execId: 'exec-002', data: encoded });
    await new Promise((r) => setTimeout(r, 0));

    expect(outputBytes).toHaveLength(1);
    expect(outputBytes[0].toString()).toBe('hello world');
  });

  test('exec_end removes session from execSessions', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'exec_ready', { execId: 'exec-003' });
    await new Promise((r) => setTimeout(r, 0));

    const adapterInternal = adapter as unknown as {
      execSessions: Map<string, unknown>;
    };
    expect(adapterInternal.execSessions.has('exec-003')).toBe(true);

    sendFrame(ws, 'exec_end', { execId: 'exec-003' });
    await new Promise((r) => setTimeout(r, 0));

    expect(adapterInternal.execSessions.has('exec-003')).toBe(false);
  });

  test('response frame resolves pending request', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const requestPromise = adapter.sendRequest('GET', '/api/containers');

    // Find the requestId from the sent frame
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    sendFrame(ws, 'response', { requestId, statusCode: 200, body: [] });
    await new Promise((r) => setTimeout(r, 0));

    const result = await requestPromise;
    expect((result as { statusCode: number }).statusCode).toBe(200);
  });

  test('exec start when limit reached rejects with session-limit error and sends NO exec_end frame', async () => {
    // When the session limit is reached, startExec rejects before registering any session,
    // so no exec_end should be sent for the rejected call. exec_end is only sent by the
    // close() closure of successfully-registered sessions (O5 fix).
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const adapterInternal = adapter as unknown as {
      execSessions: Map<
        string,
        { execId: string; outputHandler?: (buf: Buffer) => void; close: () => void }
      >;
    };

    // Fill execSessions to limit
    for (let i = 0; i < 100; i++) {
      adapterInternal.execSessions.set(`exec-fill-${i}`, {
        execId: `exec-fill-${i}`,
        close: () => adapterInternal.execSessions.delete(`exec-fill-${i}`),
      });
    }

    const sentCountBefore = ws.sentMessages.length;

    await expect(adapter.startExec('c1', ['/bin/bash'])).rejects.toThrow('session limit reached');

    // No new frame should have been sent — the session was never registered so
    // no exec_end is generated (exec_end is only sent from the close() closure of a
    // successfully-registered session, which this rejected call never created).
    expect(ws.sentMessages.length).toBe(sentCountBefore);
    expect(ws.close).not.toHaveBeenCalled();
  });

  test('sendRequest rejects after 30s timeout', async () => {
    vi.useFakeTimers();
    const { adapter } = createAdapter();
    adapter.activate();

    const requestPromise = adapter.sendRequest('GET', '/api/test');

    vi.advanceTimersByTime(31_000);
    await expect(requestPromise).rejects.toThrow(/timed out/);

    vi.useRealTimers();
  });

  test('sendRequest controller timeout is a response timeout, not an agent request timeout', async () => {
    vi.useFakeTimers();
    const { adapter } = createAdapter();
    adapter.activate();

    const requestPromise = adapter.sendRequest('GET', '/api/test');

    vi.advanceTimersByTime(31_000);
    const error = await requestPromise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentResponseTimeoutError);
    expect(error).not.toBeInstanceOf(AgentRequestTimeoutError);
    expect((error as Error).message).toMatch(/^Request .* timed out after 30000ms\. No response/);

    vi.useRealTimers();
  });
});

describe('EdgeAgentAdapter — disconnect cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('onDisconnect rejects a request already sent with the typed connection-lost error', async () => {
    const { adapter } = createAdapter();
    adapter.activate();

    const stop = adapter.sendRequest('POST', '/containers/a/stop?t=60').catch((err) => err);

    await adapter.onDisconnect();

    const error = await stop;
    expect(error).toBeInstanceOf(AgentConnectionLostError);
    expect(error).toBeInstanceOf(AgentResponseTimeoutError);
    expect(isAgentResponseTimeoutError(error)).toBe(true);
    expect(error.message).toBe(AGENT_CONNECTION_LOST_MESSAGE);
  });

  test('a stream-keyed request in flight rejects with the typed connection-lost error', async () => {
    const { adapter } = createAdapter();
    adapter.activate();
    const requestId = 'stream-req';
    const pending = new Promise((resolve, reject) => {
      (adapter as any).pendingRequests.set(`stream:${requestId}`, {
        resolve,
        reject,
        timer: setTimeout(() => {}, 60_000),
      });
    }).catch((err) => err);

    await adapter.onDisconnect();

    expect(await pending).toBeInstanceOf(AgentConnectionLostError);
  });

  test('a request made after disconnect stays a plain connection closed error', async () => {
    const { adapter } = createAdapter();
    adapter.activate();
    await adapter.onDisconnect();

    const error = await adapter.sendRequest('POST', '/containers/a/stop').catch((err) => err);

    expect(error).not.toBeInstanceOf(AgentConnectionLostError);
    expect(isAgentResponseTimeoutError(error)).toBe(false);
    expect(error.message).toBe('connection closed');
  });

  test('onDisconnect clears all exec sessions and sends exec_end for each (O5)', async () => {
    // O5 fix: onDisconnect calls session.close() for each live session, which now
    // sends exec_end to the edge before deleting the map entry.
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Register a session via startExec so the close closure includes sendExecEnd
    const execId = await adapter.startExec('c1', ['/bin/bash']);
    ws.sentMessages.length = 0; // clear exec_start frame

    const adapterInternal = adapter as unknown as { execSessions: Map<string, unknown> };
    expect(adapterInternal.execSessions.size).toBe(1);

    await adapter.onDisconnect();

    expect(adapterInternal.execSessions.size).toBe(0);

    // exec_end must have been sent to the edge for the live session (O5)
    expect(
      ws.sentMessages.some((m) => {
        const parsed = JSON.parse(m) as { type: string; data: { execId: string } };
        return parsed.type === 'exec_end' && parsed.data.execId === execId;
      }),
    ).toBe(true);
  });

  test('onDisconnect continues cleanup when an exec endCallback throws', async () => {
    const { adapter } = createAdapter();
    adapter.activate();
    const throwingEndCallback = vi.fn(() => {
      throw new Error('consumer callback failed');
    });
    const laterEndCallback = vi.fn((_reason?: string) => {});
    await adapter.startExec('c1', ['/bin/first'], { endCallback: throwingEndCallback });
    await adapter.startExec('c2', ['/bin/second'], { endCallback: laterEndCallback });
    const adapterInternal = adapter as unknown as {
      execSessions: Map<string, unknown>;
    };

    await expect(adapter.onDisconnect()).resolves.toBeUndefined();

    expect(throwingEndCallback).toHaveBeenCalledOnce();
    expect(laterEndCallback).toHaveBeenCalledOnce();
    expect(adapterInternal.execSessions.size).toBe(0);
    expect(manager.removeAgent).toHaveBeenCalled();
  });

  test('onDisconnect calls removeAgent', async () => {
    const { adapter } = createAdapter();
    adapter.activate();

    await adapter.onDisconnect();

    expect(manager.removeAgent).toHaveBeenCalled();
  });

  test('onDisconnect deregisters controller transport delegates before removing the current agent', async () => {
    const { adapter, client } = createAdapter();
    adapter.activate();

    await adapter.onDisconnect();

    expect(registry.deregisterAgentComponents).toHaveBeenCalledWith(client.name);
    expect(vi.mocked(registry.deregisterAgentComponents).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(manager.removeAgent).mock.invocationCallOrder[0],
    );
  });

  test('onDisconnect emits agentDisconnected when was connected', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    // Mark as connected by simulating container_sync
    sendFrame(ws, 'dd:container_sync', { containers: [] });
    await new Promise((r) => setTimeout(r, 0));

    // Manually set connected state for this test
    (adapter as unknown as { connected: boolean }).connected = true;
    client.isConnected = true;

    await adapter.onDisconnect();

    expect(emitAgentDisconnected).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'WebSocket closed' }),
    );
  });

  test('ws close event triggers onDisconnect', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    ws.emit('close');
    await new Promise((r) => setTimeout(r, 10));

    expect(manager.removeAgent).toHaveBeenCalled();
  });
});

describe('EdgeAgentAdapter — dd:container_sync sets connected state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('emits agentConnected on first container_sync', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'dd:container_sync', { containers: [] });
    await new Promise((r) => setTimeout(r, 0));

    expect(emitAgentConnected).toHaveBeenCalledWith(
      expect.objectContaining({ reconnected: false }),
    );
  });

  test('emits agentConnected as a reconnect when the gateway recognizes the identity', async () => {
    const { adapter, ws } = createAdapter(undefined, { reconnected: true });
    adapter.activate();

    sendFrame(ws, 'dd:container_sync', { containers: [] });
    await new Promise((r) => setTimeout(r, 0));

    expect(emitAgentConnected).toHaveBeenCalledWith(expect.objectContaining({ reconnected: true }));
  });

  test('never checks the agent version, since Portwing versions on its own line', async () => {
    const { adapter, ws, client } = createAdapter();
    client.info = { ...client.info, version: '1.8.0' };
    adapter.activate();

    sendFrame(ws, 'dd:container_sync', { containers: [] });
    await new Promise((r) => setTimeout(r, 0));
    sendFrame(ws, 'dd:container_sync', { containers: [] });
    await new Promise((r) => setTimeout(r, 0));

    expect(checkAgentVersion).not.toHaveBeenCalled();
  });

  test('does not emit agentConnected twice', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'dd:container_sync', { containers: [] });
    await new Promise((r) => setTimeout(r, 0));
    sendFrame(ws, 'dd:container_sync', { containers: [] });
    await new Promise((r) => setTimeout(r, 0));

    expect(emitAgentConnected).toHaveBeenCalledTimes(1);
  });
});

describe('EdgeAgentAdapter — sendStreamRequest / stream frames', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('stream_end frame resolves promise registered by sendStreamRequest', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/logs?follow=1');

    // Extract the requestId from the sent request frame
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    // Simulate partial stream data
    sendFrame(ws, 'stream', { requestId, data: 'chunk-1' });
    await new Promise((r) => setTimeout(r, 0));

    // Simulate stream end
    sendFrame(ws, 'stream_end', { requestId, reason: 'done' });
    await new Promise((r) => setTimeout(r, 0));

    const result = await streamPromise;
    expect((result as { complete: boolean; reason: string }).complete).toBe(true);
    expect((result as { complete: boolean; reason: string }).reason).toBe('done');
  });

  test('sendStreamRequest timeout rejects after 30s', async () => {
    vi.useFakeTimers();
    const { adapter } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/logs?follow=1');

    vi.advanceTimersByTime(31_000);
    await expect(streamPromise).rejects.toThrow(/timed out/);

    vi.useRealTimers();
  });

  test('error frame for a streaming request rejects the promise promptly (no 30s timeout)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/logs?follow=1');
    // Attach rejection handler immediately so the promise is never "unhandled"
    const rejection = streamPromise.catch((err: Error) => err.message);

    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    // Agent replies with an error frame using the bare requestId (as the protocol specifies),
    // but the pending entry was registered under `stream:${requestId}`.
    // The fix must find it via the stream: prefix and reject immediately — no timeout needed.
    sendFrame(ws, 'error', { requestId, message: 'stream request failed' });
    await new Promise((r) => setTimeout(r, 0));

    // Must reject with the error message without waiting 30s
    expect(await rejection).toBe('stream request failed');

    // Verify the pending entry was cleaned up
    const adapterInternal = adapter as unknown as {
      pendingRequests: Map<string, unknown>;
    };
    expect(adapterInternal.pendingRequests.size).toBe(0);
  });

  test('stream frame without stream_end does not resolve the promise', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    let resolved = false;
    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/logs?follow=1');
    streamPromise
      .then(() => {
        resolved = true;
      })
      .catch(() => {});

    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    sendFrame(ws, 'stream', { requestId: sentFrame.data.requestId, data: 'chunk' });
    await new Promise((r) => setTimeout(r, 0));

    expect(resolved).toBe(false);
    // Clean up by disconnecting to avoid timer leaks
    await adapter.onDisconnect();
  });

  test('rejects and releases a streamed Docker response that exceeds the memory bound', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const streamPromise = adapter.sendStreamRequest('POST', '/v1.44/images/create');
    const rejection = streamPromise.catch((error: Error) => error.message);
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const pendingKey = `stream:${sentFrame.data.requestId}`;
    const pendingRequests = (
      adapter as unknown as {
        pendingRequests: Map<string, { streamBytes?: number }>;
      }
    ).pendingRequests;
    const pending = pendingRequests.get(pendingKey);
    expect(pending).toBeDefined();
    if (pending) {
      pending.streamBytes = 100 * 1024 * 1024;
    }

    sendFrame(ws, 'stream', {
      requestId: sentFrame.data.requestId,
      data: Buffer.from('x').toString('base64'),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const releasedBeforeCleanup = !pendingRequests.has(pendingKey);
    if (!releasedBeforeCleanup) {
      await adapter.onDisconnect();
    }
    expect(releasedBeforeCleanup).toBe(true);
    expect(await rejection).toMatch(/response.*limit/i);
  });
});

describe('EdgeAgentAdapter — exec stdin/resize (sendInput, sendResize)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('sendInput sends exec_input frame with base64-encoded data', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const execId = await adapter.startExec('c1', ['/bin/bash']);
    // Clear start frame from sentMessages tracking
    ws.sentMessages.length = 0;

    const stdin = Buffer.from('hello\n');
    adapter.sendInput(execId, stdin);

    expect(ws.sentMessages).toHaveLength(1);
    const frame = JSON.parse(ws.sentMessages[0]) as {
      type: string;
      data: { execId: string; data: string };
    };
    expect(frame.type).toBe('exec_input');
    expect(frame.data.execId).toBe(execId);
    // data must be base64-encoded stdin
    expect(Buffer.from(frame.data.data, 'base64').toString()).toBe('hello\n');
  });

  test('sendResize sends exec_resize frame with cols and rows', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const execId = await adapter.startExec('c1', ['/bin/bash']);
    ws.sentMessages.length = 0;

    adapter.sendResize(execId, 120, 40);

    expect(ws.sentMessages).toHaveLength(1);
    const frame = JSON.parse(ws.sentMessages[0]) as {
      type: string;
      data: { execId: string; cols: number; rows: number };
    };
    expect(frame.type).toBe('exec_resize');
    expect(frame.data.execId).toBe(execId);
    expect(frame.data.cols).toBe(120);
    expect(frame.data.rows).toBe(40);
  });
});

describe('EdgeAgentAdapter — exec outputCallback via startExec', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('outputCallback passed to startExec receives exec_output bytes', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const received: Buffer[] = [];
    const execId = await adapter.startExec('c1', ['/bin/bash'], {
      outputCallback: (buf) => received.push(buf),
    });

    const payload = Buffer.from('from container');
    sendFrame(ws, 'exec_output', { execId, data: payload.toString('base64') });
    await new Promise((r) => setTimeout(r, 0));

    expect(received).toHaveLength(1);
    expect(received[0].toString()).toBe('from container');
  });

  test('exec_ready for pre-registered execId preserves outputHandler', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const received: Buffer[] = [];
    const execId = await adapter.startExec('c1', ['/bin/bash'], {
      outputCallback: (buf) => received.push(buf),
    });

    // Agent sends exec_ready (should not overwrite existing session / clear handler)
    sendFrame(ws, 'exec_ready', { execId });
    await new Promise((r) => setTimeout(r, 0));

    // Output after exec_ready must still reach callback
    const payload = Buffer.from('after ready');
    sendFrame(ws, 'exec_output', { execId, data: payload.toString('base64') });
    await new Promise((r) => setTimeout(r, 0));

    expect(received).toHaveLength(1);
    expect(received[0].toString()).toBe('after ready');
  });
});

describe('EdgeAgentAdapter — exec endCallback via startExec', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('endCallback receives the exact exec_end reason', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const endCallback = vi.fn((_reason?: string) => {});
    const execId = await adapter.startExec('c1', ['/bin/bash'], { endCallback });

    sendFrame(ws, 'exec_end', {
      execId,
      reason: 'exec denied: privileged exec is not allowed',
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(endCallback).toHaveBeenCalledOnce();
    expect(endCallback).toHaveBeenCalledWith('exec denied: privileged exec is not allowed');
  });

  test.each([
    ['absent', {}],
    ['non-string', { reason: { message: 'do not coerce me' } }],
  ])('endCallback receives undefined when exec_end reason is %s', async (_name, data) => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const endCallback = vi.fn((_reason?: string) => {});
    const execId = await adapter.startExec('c1', ['/bin/bash'], { endCallback });

    sendFrame(ws, 'exec_end', { execId, ...data });
    await new Promise((r) => setTimeout(r, 0));

    expect(endCallback).toHaveBeenCalledOnce();
    expect(endCallback).toHaveBeenCalledWith(undefined);
  });

  test('a throwing endCallback cannot retain the closed session', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const endCallback = vi.fn(() => {
      throw new Error('consumer callback failed');
    });
    const execId = await adapter.startExec('c1', ['/bin/bash'], { endCallback });
    const adapterInternal = adapter as unknown as {
      execSessions: Map<string, unknown>;
    };

    sendFrame(ws, 'exec_end', { execId, reason: 'exited' });
    await new Promise((r) => setTimeout(r, 0));

    expect(endCallback).toHaveBeenCalledOnce();
    expect(adapterInternal.execSessions.has(execId)).toBe(false);
  });
});

describe('EdgeAgentAdapter — requestContainerLogs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('sends dd:container_log_request frame and resolves on dd:container_log_response', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-abc';
    const logPromise = adapter.requestContainerLogs(containerId, { tail: 100 });

    // Verify the sent frame
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { containerId: string; tail: number };
    };
    expect(sentFrame.type).toBe('dd:container_log_request');
    expect(sentFrame.data.containerId).toBe(containerId);
    expect(sentFrame.data.tail).toBe(100);

    // Agent sends log response
    sendFrame(ws, 'dd:container_log_response', { containerId, logs: 'line1\nline2\n' });
    await new Promise((r) => setTimeout(r, 0));

    const result = await logPromise;
    expect(result).toBe('line1\nline2\n');
  });

  test('rejects with AgentResponseTooLargeError when the legacy log response carries response_too_large', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const logPromise = adapter.requestContainerLogs('c-big', { tail: 100 });
    const rejection = logPromise.catch((e: unknown) => e);
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    sendFrame(ws, 'dd:container_log_response', {
      requestId: sentFrame.data.requestId,
      containerId: 'c-big',
      logs: 'error: logs exceed 16777216 bytes; use a streaming log request',
      code: 'response_too_large',
    });
    await new Promise((r) => setTimeout(r, 0));

    const error = await rejection;
    expect(error).toBeInstanceOf(AgentResponseTooLargeError);
    expect((error as AgentResponseTooLargeError).code).toBe('response_too_large');
    expect((error as Error).message).toBe(
      'error: logs exceed 16777216 bytes; use a streaming log request',
    );
  });

  test('a log response with a different code still resolves as logs', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const logPromise = adapter.requestContainerLogs('c-other', { tail: 100 });
    sendFrame(ws, 'dd:container_log_response', {
      containerId: 'c-other',
      logs: 'hello',
      code: 'something_else',
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(await logPromise).toBe('hello');
  });

  test('a response_too_large log response without text falls back to a default message', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const rejection = adapter.requestContainerLogs('c-big2').catch((e: unknown) => e);
    sendFrame(ws, 'dd:container_log_response', {
      containerId: 'c-big2',
      code: 'response_too_large',
    });
    await new Promise((r) => setTimeout(r, 0));

    const error = await rejection;
    expect(error).toBeInstanceOf(AgentResponseTooLargeError);
    expect((error as Error).message).toMatch(/16 MiB/);
  });

  test('error frame with response_too_large rejects a non-stream request with AgentResponseTooLargeError', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const rejection = adapter.sendRequest('GET', '/images/json').catch((e: unknown) => e);
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    sendFrame(ws, 'error', {
      requestId: sentFrame.data.requestId,
      message: 'response body exceeds 16 MiB; use streaming',
      code: 'response_too_large',
    });
    await new Promise((r) => setTimeout(r, 0));

    const error = await rejection;
    expect(error).toBeInstanceOf(AgentResponseTooLargeError);
    expect((error as Error).message).toBe('response body exceeds 16 MiB; use streaming');
  });

  test('error frame with response_too_large and no message uses a clear default', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const rejection = adapter.sendRequest('GET', '/images/json').catch((e: unknown) => e);
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    sendFrame(ws, 'error', { requestId: sentFrame.data.requestId, code: 'response_too_large' });
    await new Promise((r) => setTimeout(r, 0));

    const error = await rejection;
    expect(error).toBeInstanceOf(AgentResponseTooLargeError);
    expect((error as Error).message).toMatch(/16 MiB/);
  });

  test('error frame without a code keeps rejecting with a plain Error', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const rejection = adapter.sendRequest('GET', '/images/json').catch((e: unknown) => e);
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    sendFrame(ws, 'error', { requestId: sentFrame.data.requestId, message: 'boom' });
    await new Promise((r) => setTimeout(r, 0));

    const error = await rejection;
    expect(error).not.toBeInstanceOf(AgentResponseTooLargeError);
    expect((error as Error).message).toBe('boom');
  });

  test.each([
    [{}, {}],
    [{ stdout: true, stderr: true }, {}],
    [{ stdout: false, stderr: true }, { stdout: false }],
    [{ stdout: true, stderr: false }, { stderr: false }],
  ])('puts only the streams left out by %o on both log request frames', (streams, sent) => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const handlers = { onChunk: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };

    adapter.requestContainerLogs('c1', { tail: 5, ...streams }).catch(() => {});
    const oneShot = ws.sentMessages.at(-1) as string;
    adapter.streamContainerLogs('c1', { tail: 5, ...streams }, handlers);
    const live = ws.sentMessages.at(-1) as string;
    const requestIdOf = (frame: string) =>
      (JSON.parse(frame) as { data: { requestId: string } }).data.requestId;

    expect(oneShot).toBe(
      JSON.stringify({
        type: 'dd:container_log_request',
        data: { containerId: 'c1', requestId: requestIdOf(oneShot), tail: 5, ...sent },
      }),
    );
    expect(live).toBe(
      JSON.stringify({
        type: 'dd:container_log_request',
        data: {
          containerId: 'c1',
          requestId: requestIdOf(live),
          tail: 5,
          ...sent,
          follow: true,
          stream: true,
        },
      }),
    );
  });

  test('requestContainerLogs rejects after 30s timeout', async () => {
    vi.useFakeTimers();
    const { adapter } = createAdapter();
    adapter.activate();

    const logPromise = adapter.requestContainerLogs('c-timeout');

    vi.advanceTimersByTime(31_000);
    await expect(logPromise).rejects.toThrow(/timed out/);

    vi.useRealTimers();
  });

  test('onDisconnect rejects pending log request', async () => {
    const { adapter } = createAdapter();
    adapter.activate();

    const logPromise = adapter.requestContainerLogs('c-disc').catch((err: Error) => err);

    await adapter.onDisconnect();

    expect(await logPromise).toBeInstanceOf(AgentConnectionLostError);
  });
});

describe('EdgeAgentAdapter — continuous container log streams', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('opens the dd streaming variant and delivers correlated chunks through completion', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const chunks: Array<{ stream: string; logs: string }> = [];
    const ended = vi.fn();
    const failed = vi.fn();
    const streamMethod = (
      adapter as unknown as {
        streamContainerLogs?: (
          containerId: string,
          options: Record<string, unknown>,
          handlers: {
            onChunk: (chunk: { stream: string; logs: string }) => void;
            onEnd: (reason?: string) => void;
            onError: (error: Error) => void;
          },
        ) => { cancel: () => void };
      }
    ).streamContainerLogs;

    expect(typeof streamMethod).toBe('function');
    if (!streamMethod) return;

    streamMethod.call(
      adapter,
      'container-live',
      { tail: 25, since: 42, follow: true, timestamps: true },
      {
        onChunk: (chunk) => chunks.push(chunk),
        onEnd: ended,
        onError: failed,
      },
    );

    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      type: string;
      data: { requestId: string; stream: boolean; follow: boolean; containerId: string };
    };
    expect(request.type).toBe('dd:container_log_request');
    expect(request.data).toMatchObject({
      containerId: 'container-live',
      stream: true,
      follow: true,
    });

    sendFrame(ws, 'dd:container_log_chunk', {
      requestId: request.data.requestId,
      containerId: 'container-live',
      stream: 'stderr',
      logs: '2026-07-28T18:00:00Z warning\n',
    });
    sendFrame(ws, 'dd:container_log_end', {
      requestId: request.data.requestId,
      containerId: 'container-live',
      reason: 'eof',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chunks).toEqual([
      {
        stream: 'stderr',
        logs: '2026-07-28T18:00:00Z warning\n',
      },
    ]);
    expect(ended).toHaveBeenCalledWith('eof');
    expect(failed).not.toHaveBeenCalled();
  });

  test('cancels one live dd log stream without disturbing another request', () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const streamMethod = (
      adapter as unknown as {
        streamContainerLogs?: (
          containerId: string,
          options: Record<string, unknown>,
          handlers: { onChunk: () => void; onEnd: () => void; onError: () => void },
        ) => { cancel: () => void };
      }
    ).streamContainerLogs;

    expect(typeof streamMethod).toBe('function');
    if (!streamMethod) return;

    const handle = streamMethod.call(
      adapter,
      'container-cancel',
      {},
      { onChunk: vi.fn(), onEnd: vi.fn(), onError: vi.fn() },
    );
    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      data: { requestId: string };
    };

    handle.cancel();

    expect(JSON.parse(ws.sentMessages.at(-1) ?? '{}')).toEqual({
      type: 'dd:container_log_cancel',
      data: {
        requestId: request.data.requestId,
        containerId: 'container-cancel',
      },
    });
  });

  test('treats a legacy one-shot response as a complete stream fallback', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const chunks: string[] = [];
    const ended = vi.fn();
    const streamMethod = (
      adapter as unknown as {
        streamContainerLogs?: (
          containerId: string,
          options: Record<string, unknown>,
          handlers: {
            onChunk: (chunk: { logs: string }) => void;
            onEnd: (reason?: string) => void;
            onError: (error: Error) => void;
          },
        ) => { cancel: () => void };
      }
    ).streamContainerLogs;

    expect(typeof streamMethod).toBe('function');
    if (!streamMethod) return;

    streamMethod.call(
      adapter,
      'legacy-container',
      {},
      {
        onChunk: (chunk) => chunks.push(chunk.logs),
        onEnd: ended,
        onError: vi.fn(),
      },
    );
    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      data: { requestId: string };
    };
    sendFrame(ws, 'dd:container_log_response', {
      requestId: request.data.requestId,
      containerId: 'legacy-container',
      logs: 'legacy buffered logs\n',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chunks).toEqual(['legacy buffered logs\n']);
    expect(ended).toHaveBeenCalledWith('legacy-response');
  });

  test('surfaces a response_too_large legacy fallback as a stream error, not log text', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const chunked = vi.fn();
    const ended = vi.fn();
    const errored = vi.fn();
    adapter.streamContainerLogs(
      'legacy-big',
      {},
      { onChunk: chunked, onEnd: ended, onError: errored },
    );
    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      data: { requestId: string };
    };

    sendFrame(ws, 'dd:container_log_response', {
      requestId: request.data.requestId,
      containerId: 'legacy-big',
      logs: 'error: logs exceed 16777216 bytes',
      code: 'response_too_large',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chunked).not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
    expect(errored).toHaveBeenCalledWith(expect.any(AgentResponseTooLargeError));
  });

  test('a response_too_large legacy fallback without text still errors with a default message', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const errored = vi.fn();
    adapter.streamContainerLogs(
      'legacy-big2',
      {},
      { onChunk: vi.fn(), onEnd: vi.fn(), onError: errored },
    );
    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      data: { requestId: string };
    };

    sendFrame(ws, 'dd:container_log_response', {
      requestId: request.data.requestId,
      containerId: 'legacy-big2',
      code: 'response_too_large',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(errored.mock.calls[0][0].message).toMatch(/16 MiB/);
  });

  test('ends an empty legacy fallback without emitting an empty chunk', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const chunked = vi.fn();
    const ended = vi.fn();
    adapter.streamContainerLogs(
      'legacy-empty',
      {},
      { onChunk: chunked, onEnd: ended, onError: vi.fn() },
    );
    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      data: { requestId: string };
    };

    sendFrame(ws, 'dd:container_log_response', {
      requestId: request.data.requestId,
      containerId: 'legacy-empty',
      logs: '',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chunked).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledWith('legacy-response');
  });

  test('delivers a correlated terminal error and ignores later chunks', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const chunked = vi.fn();
    const failed = vi.fn();
    const handle = adapter.streamContainerLogs(
      'broken-container',
      {},
      { onChunk: chunked, onEnd: vi.fn(), onError: failed },
    );
    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      data: { requestId: string };
    };

    sendFrame(ws, 'dd:container_log_error', {
      requestId: request.data.requestId,
      containerId: 'broken-container',
      error: 'docker stream failed',
    });
    sendFrame(ws, 'dd:container_log_chunk', {
      requestId: request.data.requestId,
      containerId: 'broken-container',
      stream: 'stdout',
      logs: 'late data',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(failed).toHaveBeenCalledWith(new Error('docker stream failed'));
    expect(chunked).not.toHaveBeenCalled();
    handle.cancel();
  });

  test('fails every live log stream when the agent connection closes', async () => {
    const { adapter } = createAdapter();
    adapter.activate();
    const firstFailed = vi.fn();
    const secondFailed = vi.fn();
    adapter.streamContainerLogs(
      'first',
      {},
      {
        onChunk: vi.fn(),
        onEnd: vi.fn(),
        onError: firstFailed,
      },
    );
    adapter.streamContainerLogs(
      'second',
      {},
      {
        onChunk: vi.fn(),
        onEnd: vi.fn(),
        onError: secondFailed,
      },
    );

    await adapter.onDisconnect();

    expect(firstFailed).toHaveBeenCalledWith(new Error('connection closed'));
    expect(secondFailed).toHaveBeenCalledWith(new Error('connection closed'));
  });

  test('ignores malformed, uncorrelated, and duplicate terminal stream frames', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const chunked = vi.fn();
    const ended = vi.fn();
    const failed = vi.fn();
    adapter.streamContainerLogs(
      'strict-container',
      {},
      { onChunk: chunked, onEnd: ended, onError: failed },
    );
    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      data: { requestId: string };
    };

    for (const data of [
      {},
      { requestId: request.data.requestId },
      { containerId: 'strict-container' },
      { requestId: request.data.requestId, containerId: 'strict-container' },
      { requestId: 'unknown', containerId: 'strict-container', logs: 'ignored' },
      { requestId: request.data.requestId, containerId: 'other', logs: 'ignored' },
    ]) {
      sendFrame(ws, 'dd:container_log_chunk', data);
    }
    sendFrame(ws, 'dd:container_log_chunk', {
      requestId: request.data.requestId,
      containerId: 'strict-container',
      logs: '',
    });
    sendFrame(ws, 'dd:container_log_end', {});
    sendFrame(ws, 'dd:container_log_end', { requestId: request.data.requestId });
    sendFrame(ws, 'dd:container_log_end', { containerId: 'strict-container' });
    sendFrame(ws, 'dd:container_log_end', {
      requestId: 'unknown',
      containerId: 'strict-container',
    });
    sendFrame(ws, 'dd:container_log_end', {
      requestId: request.data.requestId,
      containerId: 'other',
    });
    sendFrame(ws, 'dd:container_log_error', {});
    sendFrame(ws, 'dd:container_log_error', { requestId: request.data.requestId });
    sendFrame(ws, 'dd:container_log_error', { containerId: 'strict-container' });
    sendFrame(ws, 'dd:container_log_error', {
      requestId: 'unknown',
      containerId: 'strict-container',
    });
    sendFrame(ws, 'dd:container_log_error', {
      requestId: request.data.requestId,
      containerId: 'other',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chunked).toHaveBeenCalledWith({ stream: 'stdout', logs: '' });
    expect(ended).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();

    sendFrame(ws, 'dd:container_log_end', {
      requestId: request.data.requestId,
      containerId: 'strict-container',
    });
    sendFrame(ws, 'dd:container_log_end', {
      requestId: request.data.requestId,
      containerId: 'strict-container',
    });
    sendFrame(ws, 'dd:container_log_error', {
      requestId: request.data.requestId,
      containerId: 'strict-container',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(ended).toHaveBeenCalledWith(undefined);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
  });

  test.each([
    { thrown: new Error('chunk callback failed'), message: 'chunk callback failed' },
    { thrown: 'non-error callback failure', message: 'non-error callback failure' },
  ])('cancels and reports a throwing chunk handler: $message', async ({ thrown, message }) => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const failed = vi.fn();
    adapter.streamContainerLogs(
      'throwing-container',
      {},
      {
        onChunk: () => {
          throw thrown;
        },
        onEnd: vi.fn(),
        onError: failed,
      },
    );
    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      data: { requestId: string };
    };

    sendFrame(ws, 'dd:container_log_chunk', {
      requestId: request.data.requestId,
      containerId: 'throwing-container',
      stream: 'stdout',
      logs: 'boom',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(failed).toHaveBeenCalledWith(new Error(message));
    expect(JSON.parse(ws.sentMessages.at(-1) ?? '{}')).toEqual({
      type: 'dd:container_log_cancel',
      data: {
        requestId: request.data.requestId,
        containerId: 'throwing-container',
      },
    });
  });

  test('uses the default stream error when the agent omits an error string', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    const failed = vi.fn();
    adapter.streamContainerLogs(
      'broken-container',
      {},
      { onChunk: vi.fn(), onEnd: vi.fn(), onError: failed },
    );
    const request = JSON.parse(ws.sentMessages.at(-1) ?? '{}') as {
      data: { requestId: string };
    };

    sendFrame(ws, 'dd:container_log_error', {
      requestId: request.data.requestId,
      containerId: 'broken-container',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(failed).toHaveBeenCalledWith(new Error('container log stream failed'));
  });

  test('reports the stream capacity limit and returns an inert cancel handle', () => {
    const { adapter, ws } = createAdapter();
    const internals = adapter as unknown as {
      pendingRequests: Map<string, unknown>;
    };
    for (let index = 0; index < 1000; index += 1) {
      internals.pendingRequests.set(`occupied-${index}`, {});
    }
    const failed = vi.fn();
    const sentBefore = ws.sentMessages.length;

    const handle = adapter.streamContainerLogs(
      'over-capacity',
      {},
      { onChunk: vi.fn(), onEnd: vi.fn(), onError: failed },
    );
    handle.cancel();

    expect(failed).toHaveBeenCalledWith(new Error('concurrent request limit reached'));
    expect(ws.sentMessages).toHaveLength(sentBefore);
  });

  test.each([
    { thrown: new Error('send failed'), message: 'send failed' },
    { thrown: 'socket exploded', message: 'socket exploded' },
  ])('reports and cleans up an initial stream send failure: $message', ({ thrown, message }) => {
    const { adapter, ws } = createAdapter();
    vi.mocked(ws.send).mockImplementationOnce(() => {
      throw thrown;
    });
    const failed = vi.fn();

    const handle = adapter.streamContainerLogs(
      'send-failure',
      {},
      { onChunk: vi.fn(), onEnd: vi.fn(), onError: failed },
    );
    handle.cancel();

    expect(failed).toHaveBeenCalledWith(new Error(message));
  });
});

describe('EdgeAgentAdapter — deleteContainer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('sends dd:container_delete_request frame and resolves on success response', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-abc';
    const deletePromise = adapter.deleteContainer(containerId);

    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { containerId: string };
    };
    expect(sentFrame.type).toBe('dd:container_delete_request');
    expect(sentFrame.data.containerId).toBe(containerId);

    sendFrame(ws, 'dd:container_delete_response', { containerId, success: true });
    await new Promise((r) => setTimeout(r, 0));

    await expect(deletePromise).resolves.toBeUndefined();
  });

  test('rejects with the agent-provided error message on failure response', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-fail';
    // Attach the rejection handler immediately (same tick) so the rejection
    // triggered synchronously by sendFrame below is never briefly unhandled.
    const deletePromise = adapter.deleteContainer(containerId).catch((err: Error) => err.message);

    sendFrame(ws, 'dd:container_delete_response', {
      containerId,
      success: false,
      error: 'container is running',
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(await deletePromise).toBe('container is running');
  });

  test('rejects with a fallback message when failure response omits error', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-fail-no-msg';
    const deletePromise = adapter.deleteContainer(containerId).catch((err: Error) => err.message);

    sendFrame(ws, 'dd:container_delete_response', { containerId, success: false });
    await new Promise((r) => setTimeout(r, 0));

    expect(await deletePromise).toBe('delete failed');
  });

  test('deleteContainer rejects after 30s timeout', async () => {
    vi.useFakeTimers();
    const { adapter } = createAdapter();
    adapter.activate();

    const deletePromise = adapter.deleteContainer('c-timeout');

    vi.advanceTimersByTime(31_000);
    await expect(deletePromise).rejects.toThrow(/timed out/);

    vi.useRealTimers();
  });

  test('onDisconnect rejects pending delete request', async () => {
    const { adapter } = createAdapter();
    adapter.activate();

    const deletePromise = adapter.deleteContainer('c-disc').catch((err: Error) => err);

    await adapter.onDisconnect();

    expect(await deletePromise).toBeInstanceOf(AgentConnectionLostError);
  });

  test('handleContainerDeleteResponse with no containerId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    expect(() => sendFrame(ws, 'dd:container_delete_response', { success: true })).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('dd:container_delete_response with unknown containerId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'dd:container_delete_response', {
      containerId: 'unknown-container',
      success: true,
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('EdgeAgentAdapter — deleteContainer limit and send error', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('rejects immediately when pending request limit is reached', async () => {
    const { adapter } = createAdapter();
    adapter.activate();

    const adapterInternal = adapter as unknown as {
      pendingRequests: Map<string, unknown>;
    };

    // Fill to limit
    for (let i = 0; i < 100; i++) {
      adapterInternal.pendingRequests.set(`req-${i}`, {
        resolve: () => {},
        reject: () => {},
        timer: setTimeout(() => {}, 99_999),
      });
    }

    await expect(adapter.deleteContainer('c-overflow')).rejects.toThrow(/concurrent request limit/);

    // Clean up timers
    for (const [, pending] of adapterInternal.pendingRequests) {
      clearTimeout((pending as { timer: ReturnType<typeof setTimeout> }).timer);
    }
  });

  test('rejects when ws.send throws during deleteContainer', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    (ws.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('send failed');
    });

    await expect(adapter.deleteContainer('c-throw')).rejects.toThrow('send failed');
  });
});

describe('buildEdgeSentinelConfig', () => {
  test('returns correct sentinel config for a given agentId', () => {
    const config = buildEdgeSentinelConfig('my-agent');
    expect(config.host).toBe('http://edge-agent-placeholder-my-agent');
    expect(config.port).toBe(0);
    expect(config.secret).toBe('');
  });
});

describe('EdgeAgentAdapter — activate error handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('ws error event logs and calls onDisconnect', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    ws.emit('error', new Error('connection reset'));
    await new Promise((r) => setTimeout(r, 10));

    expect(manager.removeAgent).toHaveBeenCalled();
  });

  test('onMessage catch block logs when frame handler throws', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    // Make handleContainerSync throw — onMessage catches it and logs
    (
      client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> }
    ).handleContainerSync.mockRejectedValueOnce(new Error('sync failed'));

    sendFrame(ws, 'dd:container_sync', { containers: [] });
    await new Promise((r) => setTimeout(r, 10));

    // No crash — the error was caught and logged
    expect(ws.close).not.toHaveBeenCalled();
  });

  test('the WebSocket message listener contains failures from direct frame handlers', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();
    (adapter as unknown as { handlePing: (data: Record<string, unknown>) => void }).handlePing =
      vi.fn(() => {
        throw new Error('direct frame handler failed');
      });

    expect(() => sendFrame(ws, 'ping', {})).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();

    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('EdgeAgentAdapter — frame dispatch additional paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('non-JSON frame logs warn and returns', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    ws.emit('message', 'not-valid-json{{{');
    await new Promise((r) => setTimeout(r, 10));

    // No crash — logged and returned
    expect(ws.close).not.toHaveBeenCalled();
  });

  test('malformed frame (type is null) logs warn', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    ws.emit('message', JSON.stringify({ type: null, data: null }));
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('a frame that decodes to JSON null logs warn and returns without throwing', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    expect(() => ws.emit('message', 'null')).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('dd:watch_container_response is logged at debug', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    expect(() => sendFrame(ws, 'dd:watch_container_response', { watcherId: 'w1' })).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
  });

  test('dd:trigger_response is logged at debug', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    expect(() => sendFrame(ws, 'dd:trigger_response', { triggerId: 't1' })).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
  });

  test('error frame with no requestId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'error', { message: 'some error' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('error frame with unknown requestId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'error', { requestId: 'nonexistent-req-id', message: 'fail' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('error frame with known requestId rejects the pending promise', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Issue a request to register a pending entry
    const requestPromise = adapter.sendRequest('GET', '/containers');

    // Extract the requestId from the sent WS frame
    const sentRaw = (ws.send as ReturnType<typeof vi.fn>).mock.calls.slice(-1)[0]?.[0] as string;
    const sentFrame = JSON.parse(sentRaw) as { data: { requestId: string } };
    const requestId = sentFrame.data.requestId;

    // Send an error frame with the matching requestId
    sendFrame(ws, 'error', { requestId, message: 'agent rejected request' });

    // The promise should reject with the error message
    await expect(requestPromise).rejects.toThrow('agent rejected request');
  });

  test('unknown frame type is logged at debug', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    expect(() => sendFrame(ws, 'completely_unknown_frame_type', { foo: 'bar' })).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
  });

  test('handleContainerLogResponse with no containerId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'dd:container_log_response', { logs: 'some logs' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('response frame with no requestId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'response', { statusCode: 200, body: 'ok' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('response frame with unknown requestId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'response', { requestId: 'no-such-id', statusCode: 200 });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('stream frame with no requestId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'stream', { data: 'chunk' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('stream_end frame with no requestId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'stream_end', { reason: 'done' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('exec_ready with no execId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'exec_ready', {});
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('exec_output with no execId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'exec_output', { data: 'aGVsbG8=' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('exec_output with unknown execId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'exec_output', { execId: 'no-such-session', data: 'aGVsbG8=' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('exec_end with no execId is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'exec_end', {});
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('EdgeAgentAdapter — emitAgentConnected catch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('logs debug when emitAgentConnected rejects', async () => {
    vi.mocked(emitAgentConnected).mockRejectedValueOnce(new Error('event bus down'));

    const { adapter, ws } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'dd:container_sync', { containers: [] });
    await new Promise((r) => setTimeout(r, 10));

    // No crash — the rejection was caught and logged at debug
    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('EdgeAgentAdapter — requestContainerLogs limit and send error', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('rejects immediately when pending request limit is reached', async () => {
    const { adapter } = createAdapter();
    adapter.activate();

    const adapterInternal = adapter as unknown as {
      pendingRequests: Map<string, unknown>;
    };

    // Fill to limit
    for (let i = 0; i < 100; i++) {
      adapterInternal.pendingRequests.set(`req-${i}`, {
        resolve: () => {},
        reject: () => {},
        timer: setTimeout(() => {}, 99_999),
      });
    }

    await expect(adapter.requestContainerLogs('c-overflow')).rejects.toThrow(
      /concurrent request limit/,
    );

    // Clean up timers
    for (const [, pending] of adapterInternal.pendingRequests) {
      clearTimeout((pending as { timer: ReturnType<typeof setTimeout> }).timer);
    }
  });

  test('rejects when ws.send throws during requestContainerLogs', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Make send throw on next call
    (ws.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('send failed');
    });

    await expect(adapter.requestContainerLogs('c-throw')).rejects.toThrow('send failed');
  });
});

describe('EdgeAgentAdapter — sendStreamRequest limit and send error', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('rejects immediately when pending request limit is reached', async () => {
    const { adapter } = createAdapter();
    adapter.activate();

    const adapterInternal = adapter as unknown as {
      pendingRequests: Map<string, unknown>;
    };

    for (let i = 0; i < 100; i++) {
      adapterInternal.pendingRequests.set(`req-${i}`, {
        resolve: () => {},
        reject: () => {},
        timer: setTimeout(() => {}, 99_999),
      });
    }

    await expect(adapter.sendStreamRequest('GET', '/containers/c1/logs')).rejects.toThrow(
      /concurrent request limit/,
    );

    for (const [, pending] of adapterInternal.pendingRequests) {
      clearTimeout((pending as { timer: ReturnType<typeof setTimeout> }).timer);
    }
  });

  test('rejects when ws.send throws during sendStreamRequest', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    (ws.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('stream send failed');
    });

    await expect(adapter.sendStreamRequest('GET', '/containers/c1/logs')).rejects.toThrow(
      'stream send failed',
    );
  });
});

describe('EdgeAgentAdapter — sendRequest limit and send error', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('sends error frame and rejects when pending request limit is reached', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const adapterInternal = adapter as unknown as {
      pendingRequests: Map<string, unknown>;
    };

    for (let i = 0; i < 100; i++) {
      adapterInternal.pendingRequests.set(`req-${i}`, {
        resolve: () => {},
        reject: () => {},
        timer: setTimeout(() => {}, 99_999),
      });
    }

    await expect(adapter.sendRequest('GET', '/containers')).rejects.toThrow(
      /concurrent request limit/,
    );

    // Verify an error frame was sent to the agent
    const lastSent = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { code: string };
    };
    expect(lastSent.type).toBe('error');
    expect(lastSent.data.code).toBe('stream-limit');

    for (const [, pending] of adapterInternal.pendingRequests) {
      clearTimeout((pending as { timer: ReturnType<typeof setTimeout> }).timer);
    }
  });

  test('sendRequest with limit reached — send still works when ws.send throws on error frame', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const adapterInternal = adapter as unknown as {
      pendingRequests: Map<string, unknown>;
    };

    for (let i = 0; i < 100; i++) {
      adapterInternal.pendingRequests.set(`req-${i}`, {
        resolve: () => {},
        reject: () => {},
        timer: setTimeout(() => {}, 99_999),
      });
    }

    // Make the error-frame send throw to hit the inner catch
    (ws.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('send threw during limit error');
    });

    await expect(adapter.sendRequest('GET', '/containers')).rejects.toThrow(
      /concurrent request limit/,
    );

    for (const [, pending] of adapterInternal.pendingRequests) {
      clearTimeout((pending as { timer: ReturnType<typeof setTimeout> }).timer);
    }
  });

  test('rejects and cleans up when ws.send throws after registering pending', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Make send throw on next call (the actual request send, not the error-frame send)
    (ws.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('request send failed');
    });

    await expect(adapter.sendRequest('GET', '/containers')).rejects.toThrow('request send failed');
  });
});

describe('EdgeAgentAdapter — startExec close closure and send error', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('exec_end after startExec invokes the startExec close closure and sends exec_end to edge (O5)', async () => {
    // O5 fix: session.close() now sends exec_end to the edge BEFORE deleting the map
    // entry, so the edge can tear down Docker exec processes / goroutines.
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const execId = await adapter.startExec('c1', ['/bin/bash']);
    ws.sentMessages.length = 0; // clear exec_start frame

    const adapterInternal = adapter as unknown as {
      execSessions: Map<string, unknown>;
    };
    expect(adapterInternal.execSessions.has(execId)).toBe(true);

    // Send exec_end with the execId returned by startExec
    // This hits the startExec close closure which now calls sendExecEnd(execId)
    sendFrame(ws, 'exec_end', { execId });
    await new Promise((r) => setTimeout(r, 0));

    expect(adapterInternal.execSessions.has(execId)).toBe(false);

    // Verify exec_end was sent outbound to the edge agent (O5)
    expect(
      ws.sentMessages.some((m) => {
        const parsed = JSON.parse(m) as { type: string; data: { execId: string } };
        return parsed.type === 'exec_end' && parsed.data.execId === execId;
      }),
    ).toBe(true);
  });

  test('startExec rejects when ws.send throws', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    (ws.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('exec start send failed');
    });

    await expect(adapter.startExec('c1', ['/bin/bash'])).rejects.toThrow('exec start send failed');
  });
});

describe('EdgeAgentAdapter — emitAgentDisconnected catch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('logs debug when emitAgentDisconnected rejects', async () => {
    vi.mocked(emitAgentDisconnected).mockRejectedValueOnce(new Error('event bus down'));

    const { adapter, ws: _ws, client } = createAdapter();
    adapter.activate();

    // Mark as connected
    (adapter as unknown as { connected: boolean }).connected = true;
    client.isConnected = true;

    await adapter.onDisconnect();

    // No crash — rejection logged at debug
    expect(manager.removeAgent).toHaveBeenCalled();
  });
});

describe('EdgeAgentAdapter — stream sessionId branches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('stream frame with sessionId (not requestId) is routed correctly', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/logs?follow=1');
    // Get the requestId from the sent frame
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    // Send stream with sessionId instead of requestId — covers the sessionId branch in handleStream
    sendFrame(ws, 'stream', { sessionId: requestId, data: 'chunk' });
    await new Promise((r) => setTimeout(r, 0));

    // Then resolve with stream_end using sessionId
    sendFrame(ws, 'stream_end', { sessionId: requestId, reason: 'done' });
    await new Promise((r) => setTimeout(r, 0));

    const result = await streamPromise;
    expect((result as { complete: boolean }).complete).toBe(true);
  });

  test('stream frame with requestId not in pending map is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Send stream with a requestId that was never registered via sendStreamRequest
    sendFrame(ws, 'stream', { requestId: 'unknown-stream-id', data: 'chunk' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('stream_end with sessionId (not requestId) resolves promise', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/logs?follow=1');
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    // Resolve with stream_end using sessionId — covers the sessionId branch in handleStreamEnd
    sendFrame(ws, 'stream_end', { sessionId: requestId, reason: 'end-via-session' });
    await new Promise((r) => setTimeout(r, 0));

    const result = await streamPromise;
    expect((result as { complete: boolean; reason: string }).reason).toBe('end-via-session');
  });

  test('stream_end with requestId not in pending map is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Send stream_end with an unknown requestId — covers the false branch at `if (pending)` in handleStreamEnd
    sendFrame(ws, 'stream_end', { requestId: 'no-such-stream-id', reason: 'done' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('EdgeAgentAdapter — branch coverage for uncovered paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('exec_output with non-string data field is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Create a session with execId
    sendFrame(ws, 'exec_ready', { execId: 'exec-branch-1' });
    await new Promise((r) => setTimeout(r, 0));

    // Send exec_output with execId but data is a number (not string) — covers false branch of rawData ternary
    ws.emit(
      'message',
      JSON.stringify({ type: 'exec_output', data: { execId: 'exec-branch-1', data: 42 } }),
    );
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('exec_end with execId not in sessions map is a no-op', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Send exec_end with an execId that was never registered — covers false branch of `if (session)`
    sendFrame(ws, 'exec_end', { execId: 'nonexistent-exec-id-xyz' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('onDisconnect when called twice is idempotent (Bug 3 regression)', async () => {
    const { adapter } = createAdapter();
    adapter.activate();

    // First call — clears pingInterval, removes the agent from the registry.
    await adapter.onDisconnect();
    // Second call (e.g. a stale forced-close's synchronous onDisconnect()
    // followed by the real transport's delayed 'close' event still firing)
    // must be a no-op: cleanup — including the registry removal — must not
    // run twice for the same adapter instance.
    await adapter.onDisconnect();

    expect(manager.removeAgent).toHaveBeenCalledTimes(1);
  });

  test('exec_output to session without outputHandler is a no-op (no crash)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Register session without outputHandler via exec_ready
    sendFrame(ws, 'exec_ready', { execId: 'exec-no-handler' });
    await new Promise((r) => setTimeout(r, 0));

    // exec_output with valid execId and data — session exists but no outputHandler
    const data = Buffer.from('test data').toString('base64');
    sendFrame(ws, 'exec_output', { execId: 'exec-no-handler', data });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('containerSyncWarnTimer — connected=true suppresses the warning', () => {
    vi.useFakeTimers();
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Mark as connected before the timer fires so the warn branch is not taken
    (adapter as unknown as { connected: boolean }).connected = true;

    // Advance to fire the 30s container sync warn timer
    vi.advanceTimersByTime(31_000);

    // No close called — the timer ran but skipped the warn because connected=true
    expect(ws.close).not.toHaveBeenCalled();

    vi.useRealTimers();
  });

  test('error frame with non-string message uses fallback "agent error"', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Issue a request to register a pending entry
    const requestPromise = adapter.sendRequest('GET', '/containers');

    const sentRaw = (ws.send as ReturnType<typeof vi.fn>).mock.calls.slice(-1)[0]?.[0] as string;
    const sentFrame = JSON.parse(sentRaw) as { data: { requestId: string } };
    const requestId = sentFrame.data.requestId;

    // Send an error frame with message as a number (not a string) → hits the false branch of
    // typeof data.message === 'string' ? data.message : 'agent error'
    sendFrame(ws, 'error', { requestId, message: 42 });

    await expect(requestPromise).rejects.toThrow('agent error');
  });

  test('stream frame using sessionId (not requestId) as key', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Register a pending stream under a sessionId key
    const sessionId = 'session-abc-123';
    const adapterInternal = adapter as unknown as {
      pendingRequests: Map<string, unknown>;
    };
    adapterInternal.pendingRequests.set(`stream:${sessionId}`, {
      resolve: () => {},
      reject: () => {},
      timer: setTimeout(() => {}, 99_999),
    });

    // Send stream frame with sessionId (no requestId) — exercises the sessionId ternary branch
    sendFrame(ws, 'stream', { sessionId, data: 'chunk' });
    await new Promise((r) => setTimeout(r, 10));

    // No crash — sessionId was used as the lookup key
    expect(ws.close).not.toHaveBeenCalled();

    clearTimeout(
      (
        adapterInternal.pendingRequests.get(`stream:${sessionId}`) as {
          timer: ReturnType<typeof setTimeout>;
        }
      )?.timer,
    );
  });

  test('stream frame with known requestId where no pending exists (if(pending) false)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Send stream with a requestId that has no matching pending entry
    sendFrame(ws, 'stream', { requestId: 'no-pending-req', data: 'chunk' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('stream_end frame using sessionId (not requestId) as key', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Register a pending stream under a sessionId key
    const sessionId = 'session-end-xyz';
    const adapterInternal = adapter as unknown as {
      pendingRequests: Map<string, unknown>;
    };
    let resolved = false;
    adapterInternal.pendingRequests.set(`stream:${sessionId}`, {
      resolve: () => {
        resolved = true;
      },
      reject: () => {},
      timer: setTimeout(() => {}, 99_999),
    });

    // Send stream_end with sessionId (no requestId) — exercises the sessionId ternary branch
    sendFrame(ws, 'stream_end', { sessionId, reason: 'done' });
    await new Promise((r) => setTimeout(r, 10));

    expect(resolved).toBe(true);
    expect(ws.close).not.toHaveBeenCalled();
  });

  test('stream_end with known requestId where no pending exists (if(pending) false)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Send stream_end with a requestId that has no matching pending entry
    sendFrame(ws, 'stream_end', { requestId: 'no-pending-stream', reason: 'done' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('EdgeAgentAdapter — O4: stream inactivity timeout resets on chunk', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('stream chunks arriving within 30s reset the timer so the promise does not time out', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/logs?follow=1');
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    // Advance 25s — no timeout yet (timer is 30s)
    vi.advanceTimersByTime(25_000);

    // A chunk arrives — this resets the 30s inactivity timer
    sendFrame(ws, 'stream', { requestId, data: Buffer.from('chunk').toString('base64') });

    // Advance another 25s — without the reset this would have timed out (25+25=50>30)
    vi.advanceTimersByTime(25_000);

    // Stream ends now — should still resolve (total 50s but timer was reset at 25s)
    sendFrame(ws, 'stream_end', { requestId, reason: 'done' });

    vi.useRealTimers();
    const result = await streamPromise;
    expect((result as { complete: boolean }).complete).toBe(true);
  });

  test('stream times out when no chunk arrives within 30s of the last activity', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/logs?follow=1');
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    // Advance 25s and send a chunk (resets timer)
    vi.advanceTimersByTime(25_000);
    sendFrame(ws, 'stream', { requestId, data: Buffer.from('chunk').toString('base64') });

    // Now advance 31s with NO new chunk — should time out
    vi.advanceTimersByTime(31_000);

    await expect(streamPromise).rejects.toThrow(/timed out/);
    vi.useRealTimers();
  });
});

describe('EdgeAgentAdapter — O7: metrics reads all 11 fields', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('metrics frame populates all 11 camelCase fields on client.info', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'metrics', {
      cpuUsage: 0.75,
      cpuCores: 8,
      memoryTotal: 16 * 1024 ** 3,
      memoryUsed: 8 * 1e9,
      memoryFree: 8 * 1e9,
      diskTotal: 500 * 1e9,
      diskUsed: 200 * 1e9,
      diskFree: 300 * 1e9,
      networkRxBytes: 1_000_000,
      networkTxBytes: 500_000,
      uptime: 7200,
    });

    await new Promise((r) => setTimeout(r, 0));

    expect(client.info.memoryGb).toBeCloseTo(16, 1);
    expect(client.info.uptimeSeconds).toBe(7200);
    expect(client.info.cpuUsage).toBe(0.75);
    expect(client.info.cpuCores).toBe(8);
    expect(client.info.memoryUsed).toBe(8 * 1e9);
    expect(client.info.memoryFree).toBe(8 * 1e9);
    expect(client.info.diskTotal).toBe(500 * 1e9);
    expect(client.info.diskUsed).toBe(200 * 1e9);
    expect(client.info.diskFree).toBe(300 * 1e9);
    expect(client.info.networkRxBytes).toBe(1_000_000);
    expect(client.info.networkTxBytes).toBe(500_000);
  });

  test('metrics frame with missing optional fields leaves them absent from client.info', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    sendFrame(ws, 'metrics', { memoryTotal: 8 * 1e9, uptime: 3600 });
    await new Promise((r) => setTimeout(r, 0));

    expect(client.info.cpuUsage).toBeUndefined();
    expect(client.info.cpuCores).toBeUndefined();
    expect(client.info.memoryUsed).toBeUndefined();
  });
});

describe('EdgeAgentAdapter — O9: response isStream=true stashes headers/statusCode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('response frame with isStream=true stashes statusCode/headers and does not resolve', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    let resolved = false;
    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/archive');
    streamPromise
      .then(() => {
        resolved = true;
      })
      .catch(() => {});

    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    // Portwing sends initial response frame before stream chunks
    sendFrame(ws, 'response', {
      requestId,
      isStream: true,
      statusCode: 200,
      headers: { 'content-type': 'application/x-tar' },
    });
    await new Promise((r) => setTimeout(r, 0));

    // Must NOT have resolved yet (stream chunks still pending)
    expect(resolved).toBe(false);

    // Resolve with stream_end — statusCode/headers must appear in resolved value
    sendFrame(ws, 'stream_end', { requestId, reason: 'done' });
    await new Promise((r) => setTimeout(r, 0));

    const result = await streamPromise;
    const res = result as {
      complete: boolean;
      statusCode?: number;
      headers?: Record<string, string>;
      body: Buffer;
    };
    expect(res.complete).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.headers?.['content-type']).toBe('application/x-tar');
  });

  test('response with isStream=true that receives no chunks times out and rejects (covers stream-response inactivity timer)', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/archive');
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    sendFrame(ws, 'response', {
      requestId,
      isStream: true,
      statusCode: 200,
      headers: { 'content-type': 'application/x-tar' },
    });
    vi.advanceTimersByTime(31_000);

    await expect(streamPromise).rejects.toThrow(/timed out/);
    vi.useRealTimers();
  });

  test('isStream=true response without statusCode/headers leaves them unset (covers false guards)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/archive');
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    sendFrame(ws, 'response', { requestId, isStream: true });
    await new Promise((r) => setTimeout(r, 0));

    sendFrame(ws, 'stream_end', { requestId, reason: 'done' });
    await new Promise((r) => setTimeout(r, 0));

    const result = await streamPromise;
    const res = result as {
      complete: boolean;
      statusCode?: number;
      headers?: Record<string, string>;
    };
    expect(res.complete).toBe(true);
    expect(res.statusCode).toBeUndefined();
    expect(res.headers).toBeUndefined();
  });

  test('stream frame with non-string data is ignored (covers false branch of typeof check)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/archive');
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    sendFrame(ws, 'stream', { requestId });
    await new Promise((r) => setTimeout(r, 0));

    sendFrame(ws, 'stream_end', { requestId, reason: 'done' });
    await new Promise((r) => setTimeout(r, 0));

    const result = await streamPromise;
    const res = result as { complete: boolean; body: Buffer };
    expect(res.complete).toBe(true);
    expect(res.body.length).toBe(0);
  });
});

describe('EdgeAgentAdapter — O10: stream chunks assembled into body', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('stream chunks are base64-decoded and concatenated; body appears in resolved value', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/archive');
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    const part1 = Buffer.from('hello ');
    const part2 = Buffer.from('world');

    sendFrame(ws, 'stream', { requestId, data: part1.toString('base64') });
    sendFrame(ws, 'stream', { requestId, data: part2.toString('base64') });
    await new Promise((r) => setTimeout(r, 0));

    sendFrame(ws, 'stream_end', { requestId, reason: 'done' });
    await new Promise((r) => setTimeout(r, 0));

    const result = await streamPromise;
    const res = result as { complete: boolean; body: Buffer };
    expect(res.complete).toBe(true);
    expect(res.body.toString()).toBe('hello world');
  });

  test('stream_end with no preceding chunks resolves with empty body', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const streamPromise = adapter.sendStreamRequest('GET', '/containers/c1/archive');
    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const { requestId } = sentFrame.data;

    sendFrame(ws, 'stream_end', { requestId, reason: 'done' });
    await new Promise((r) => setTimeout(r, 0));

    const result = await streamPromise;
    const res = result as { complete: boolean; body: Buffer };
    expect(res.complete).toBe(true);
    expect(res.body.length).toBe(0);
  });
});

describe('EdgeAgentAdapter — O12: startExec includes tty field', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('startExec sends tty: true by default', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    await adapter.startExec('c1', ['/bin/bash']);

    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { tty: boolean };
    };
    expect(sentFrame.type).toBe('exec_start');
    expect(sentFrame.data.tty).toBe(true);
  });

  test('startExec sends tty: false when explicitly set', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    await adapter.startExec('c1', ['/bin/sh', '-c', 'ls'], { tty: false });

    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { tty: boolean };
    };
    expect(sentFrame.type).toBe('exec_start');
    expect(sentFrame.data.tty).toBe(false);
  });
});

describe('EdgeAgentAdapter — O5: startExec close sends exec_end outbound', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('calling session.close() directly sends exec_end to edge', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const execId = await adapter.startExec('c1', ['/bin/bash']);
    ws.sentMessages.length = 0; // clear exec_start

    // Call close() directly (simulates caller-side teardown)
    const adapterInternal = adapter as unknown as {
      execSessions: Map<string, { close: () => void }>;
    };
    adapterInternal.execSessions.get(execId)?.close();

    const execEndSent = ws.sentMessages.some((m) => {
      const parsed = JSON.parse(m) as { type: string; data: { execId: string } };
      return parsed.type === 'exec_end' && parsed.data.execId === execId;
    });
    expect(execEndSent).toBe(true);
  });
});

describe('EdgeAgentAdapter — false-branch coverage for ternary fallbacks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('dd:container_sync with non-array containers falls back to empty array', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    // Send containers as a non-array (string) — exercises the `[] ` false branch of Array.isArray
    sendFrame(ws, 'dd:container_sync', { containers: 'not-an-array' });
    await new Promise((r) => setTimeout(r, 10));

    expect(
      (client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> }).handleContainerSync,
    ).toHaveBeenCalledWith([]);
  });

  test('dd:component_sync with non-array watchers and triggers falls back to empty arrays', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    // Send watchers and triggers as non-arrays — exercises both `[]` false branches
    sendFrame(ws, 'dd:component_sync', { watchers: 'bad', triggers: 'bad' });
    await new Promise((r) => setTimeout(r, 10));

    expect(
      (client as unknown as { handleComponentSync: ReturnType<typeof vi.fn> }).handleComponentSync,
    ).toHaveBeenCalledWith([], [], expect.any(Function));
  });

  test('metrics frame with zero memoryTotal and zero uptime uses fallback values', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    // Pre-set some values so the fallback can be verified
    (client as unknown as { info: Record<string, unknown> }).info = {
      memoryGb: 4,
      uptimeSeconds: 1000,
    };

    // memoryTotal=0 → fallback to existing client.info.memoryGb
    // uptime=0 → fallback to existing client.info.uptimeSeconds
    sendFrame(ws, 'metrics', { memoryTotal: 0, uptime: 0 });
    await new Promise((r) => setTimeout(r, 10));

    // The false branch of each ternary was taken — info preserved
    expect(client.info.memoryGb).toBe(4);
    expect(client.info.uptimeSeconds).toBe(1000);
  });

  test('metrics frame with non-number memoryTotal and uptime falls back to 0', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    // Pre-set info so we can verify fallback is NOT using pre-existing values
    (client as unknown as { info: Record<string, unknown> }).info = {
      memoryGb: undefined,
      uptimeSeconds: undefined,
    };

    // Send metrics with non-number values — covers the `typeof ... === 'number' ? ... : 0` false branch at lines 265-266
    sendFrame(ws, 'metrics', { memoryTotal: 'not-a-number', uptime: null });
    await new Promise((r) => setTimeout(r, 10));

    // Both fall back to 0, so memoryTotal > 0 is false → memoryGb stays undefined, uptime 0 > 0 is false → uptimeSeconds stays undefined
    expect(client.info.memoryGb).toBeUndefined();
    expect(client.info.uptimeSeconds).toBeUndefined();
  });

  test('dd:container_log_response with unknown containerId is a no-op (if(pending) false)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Send a log response for a containerId that has no matching pending request
    sendFrame(ws, 'dd:container_log_response', { containerId: 'unknown-container', logs: 'hello' });
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('EdgeAgentAdapter — ping/pong liveness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('closes the connection and frees the agent slot after missing pong for 2 ping cycles (60s)', async () => {
    vi.useFakeTimers();
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    // Agent never replies with 'pong'. Two 30s ping cycles elapse with no pong.
    vi.advanceTimersByTime(30_000 * 2);

    expect(ws.close).toHaveBeenCalledWith(1001, 'ping timeout');
    expect(manager.removeAgent).toHaveBeenCalledWith(client.name);

    vi.useRealTimers();
  });

  test('a pong-miss teardown rejects a sent request with the typed connection-lost error', async () => {
    vi.useFakeTimers();
    try {
      const { client, ws } = createAdapter();
      const adapter = new EdgeAgentAdapter(client, ws, { capabilities: ['dd:request-timeout'] });
      adapter.activate();
      // A long hint keeps the request's own timer from firing before the
      // second missed pong cycle.
      const stop = adapter
        .sendRequest('POST', '/containers/a/stop?t=600', {}, undefined, { timeoutMs: 900_000 })
        .catch((err) => err);

      vi.advanceTimersByTime(30_000 * 2);

      const error = await stop;
      expect(error).toBeInstanceOf(AgentConnectionLostError);
      expect(isAgentResponseTimeoutError(error)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test('does not close the connection when the agent replies with pong every cycle', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Simulate 4 healthy ping/pong cycles (well past the 2-cycle timeout threshold
    // if pongs were not being tracked).
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(30_000);
      sendFrame(ws, 'pong', { timestamp: Date.now() });
    }

    expect(ws.close).not.toHaveBeenCalled();
    expect(manager.removeAgent).not.toHaveBeenCalled();

    vi.useRealTimers();
  });
});

describe('EdgeAgentAdapter — Bug 3 regressions (double onDisconnect / stale eviction)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('forced close from checkLivenessAndPing detaches close/error listeners so a delayed real close event does not double-fire onDisconnect', async () => {
    vi.useFakeTimers();
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    // Agent never replies with 'pong'. After 2 missed 30s cycles (60s) the
    // adapter force-closes the connection and runs onDisconnect() itself.
    vi.advanceTimersByTime(30_000 * 2);

    expect(ws.close).toHaveBeenCalledWith(1001, 'ping timeout');
    expect(manager.removeAgent).toHaveBeenCalledTimes(1);
    expect(manager.removeAgent).toHaveBeenCalledWith(client.name);

    // Simulate the underlying transport still emitting a real 'close' event
    // after ws.close() completes, as a genuine WebSocket would. Bug 3 leg 2
    // (detaching the 'close'/'error' listeners before the forced close) means
    // this must be a no-op: onDisconnect() must not run a second time.
    ws.emit('close');
    await Promise.resolve();

    expect(manager.removeAgent).toHaveBeenCalledTimes(1);

    vi.useRealTimers();
  });

  test('onDisconnect called twice directly is idempotent even without listener detachment', async () => {
    const { adapter, client } = createAdapter();
    adapter.activate();

    await adapter.onDisconnect();
    await adapter.onDisconnect();

    expect(manager.removeAgent).toHaveBeenCalledTimes(1);
    expect(manager.removeAgent).toHaveBeenCalledWith(client.name);
  });

  test('onDisconnect on a never-activated adapter is a no-op that still completes (pingInterval never set)', async () => {
    // Covers the false branch of `if (this.pingInterval !== undefined)`: with
    // the idempotency guard in place, the only way to reach onDisconnect()
    // with pingInterval still undefined is a first-ever call, since a second
    // call now short-circuits before that check.
    const { adapter } = createAdapter();

    await expect(adapter.onDisconnect()).resolves.toBeUndefined();
  });

  test('a stale adapter delayed onDisconnect must not evict a reconnected agent with the same name', async () => {
    // Two independent adapter instances that share the same agentId, and
    // therefore the same (stable, identity-derived) agent name — simulating a
    // stale connection whose cleanup is delayed past a legitimate reconnect.
    const stale = createAdapter();
    stale.adapter.activate();

    const reconnected = createAdapter();
    reconnected.adapter.activate();
    expect(reconnected.client.name).toBe(stale.client.name);

    vi.clearAllMocks(); // isolate the assertions below to what happens next

    // The stale connection's delayed real close event fires. manager.removeAgent()
    // matches purely by name — without the instance check (Bug 3 leg 3) this
    // would evict the reconnected agent's live registry entry.
    await stale.adapter.onDisconnect();

    expect(manager.removeAgent).not.toHaveBeenCalled();

    // The reconnected agent's own disconnect still works normally afterwards.
    await reconnected.adapter.onDisconnect();

    expect(manager.removeAgent).toHaveBeenCalledWith(reconnected.client.name);
  });
});

describe('EdgeAgentAdapter — torn-down adapter inertness regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('a frame delivered directly to onMessage after teardown is inert (dispatch guard)', async () => {
    // Bypasses listener detachment entirely (calls the private dispatch method
    // directly) so this exercises the this.disconnected guard itself, not the
    // (separately covered) listener-detachment path — the guard is the
    // defense-in-depth layer for any WebSocketLike that doesn't support `off`.
    const { adapter, client } = createAdapter();
    adapter.activate();
    await adapter.onDisconnect();
    vi.clearAllMocks();

    const adapterInternal = adapter as unknown as {
      onMessage: (raw: unknown) => Promise<void>;
    };
    await adapterInternal.onMessage(
      JSON.stringify({ type: 'dd:container_sync', data: { containers: [] } }),
    );

    expect(
      (client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> }).handleContainerSync,
    ).not.toHaveBeenCalled();
    expect(emitAgentConnected).not.toHaveBeenCalled();
  });

  test('component cleanup failure is contained while disconnect still removes the agent', async () => {
    const { adapter, client } = createAdapter();
    adapter.activate();
    vi.mocked(registry.deregisterAgentComponents).mockRejectedValueOnce(
      new Error('component cleanup failed'),
    );

    await expect(adapter.onDisconnect()).resolves.toBeUndefined();

    expect(registry.deregisterAgentComponents).toHaveBeenCalledWith(client.name);
    expect(manager.removeAgent).toHaveBeenCalledWith(client.name);
  });

  test('forced close from checkLivenessAndPing detaches the message listener so a frame arriving in the close window is not dispatched', () => {
    vi.useFakeTimers();
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    // Agent never replies with 'pong'. After 2 missed 30s cycles (60s) the
    // adapter force-closes the connection, detaching message/close/error
    // listeners before running onDisconnect() itself.
    vi.advanceTimersByTime(30_000 * 2);
    expect(ws.close).toHaveBeenCalledWith(1001, 'ping timeout');

    // A frame already in flight when ws.close() was called still arrives on
    // the underlying transport. Before the fix, the message listener was
    // never detached (only close/error were), so this frame would still be
    // parsed/dispatched on an adapter that has already torn itself down.
    sendFrame(ws, 'dd:container_sync', { containers: [] });

    expect(
      (client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> }).handleContainerSync,
    ).not.toHaveBeenCalled();

    vi.useRealTimers();
  });

  test('handleContainerSync resolving after a forced disconnect does not resurrect connected state or re-emit agentConnected', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    // Make the first container_sync's await hang so we can force a disconnect
    // while it's still in flight — mirrors the ping timer firing mid-sync.
    let resolveSync: () => void = () => {};
    const pendingSync = new Promise<void>((resolve) => {
      resolveSync = resolve;
    });
    const handleContainerSyncMock = (
      client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> }
    ).handleContainerSync;
    handleContainerSyncMock.mockReturnValueOnce(pendingSync);

    sendFrame(ws, 'dd:container_sync', { containers: [] });
    // Ordered state frames enter through a promise-chain microtask. Wait until
    // this one reaches the queue head and is awaiting pendingSync.
    await vi.waitFor(() => expect(handleContainerSyncMock).toHaveBeenCalledTimes(1));

    // Force-disconnect the adapter while the sync above is still pending.
    await adapter.onDisconnect();
    expect((client as unknown as { isConnected: boolean }).isConnected).toBe(false);

    // Now let the original container_sync's await resolve.
    resolveSync();
    await new Promise((r) => setTimeout(r, 0));

    expect(emitAgentConnected).not.toHaveBeenCalled();
    expect((client as unknown as { isConnected: boolean }).isConnected).toBe(false);
    expect((adapter as unknown as { connected: boolean }).connected).toBe(false);
  });
});

describe('EdgeAgentAdapter — Bug 4 regressions (concurrent per-container requests)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('two concurrent requestContainerLogs calls for the same container both resolve', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-concurrent-logs';
    const first = adapter.requestContainerLogs(containerId, { tail: 10 });
    const second = adapter.requestContainerLogs(containerId, { tail: 20 });

    // Each call gets its own unique requestId/pendingRequests entry — the old
    // bug overwrote the first entry with the second under the shared
    // `log:${containerId}` key.
    const sentFrames = ws.sentMessages.map(
      (m) => JSON.parse(m) as { data: { containerId: string; requestId: string } },
    );
    expect(sentFrames).toHaveLength(2);
    expect(sentFrames[0].data.requestId).toBeTruthy();
    expect(sentFrames[0].data.requestId).not.toBe(sentFrames[1].data.requestId);

    // These response frames deliberately omit requestId to exercise the legacy
    // no-echo fallback (dequeueOldestContainerRequest), where responses are
    // correlated in FIFO order. A current portwing agent echoes requestId for
    // exact correlation (covered in the 'requestId echo correlation' block); the
    // fix under test here is that BOTH resolve, not that either is silently
    // dropped as a spurious timeout.
    sendFrame(ws, 'dd:container_log_response', { containerId, logs: 'first-response' });
    await new Promise((r) => setTimeout(r, 0));
    sendFrame(ws, 'dd:container_log_response', { containerId, logs: 'second-response' });
    await new Promise((r) => setTimeout(r, 0));

    await expect(first).resolves.toBe('first-response');
    await expect(second).resolves.toBe('second-response');
  });

  test('a timed-out requestContainerLogs does not drop a concurrent second request for the same container', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-timeout-mix';
    const first = adapter.requestContainerLogs(containerId).catch((err: Error) => err.message);

    // Second request starts 1s later — both in flight for the same container.
    vi.advanceTimersByTime(1_000);
    const second = adapter.requestContainerLogs(containerId);

    // Advance to exactly the first request's 30s deadline (t=30_000). Its
    // timer fires and rejects it. Under the old bug this delete()'d the
    // shared `log:${containerId}` key out from under the second request too.
    vi.advanceTimersByTime(29_000);
    expect(await first).toMatch(/timed out/);

    // The second request must still be alive and resolve on its own response.
    sendFrame(ws, 'dd:container_log_response', { containerId, logs: 'still-alive' });

    await expect(second).resolves.toBe('still-alive');

    vi.useRealTimers();
  });

  test('two concurrent deleteContainer calls for the same container both resolve/reject independently', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-concurrent-delete';
    const first = adapter.deleteContainer(containerId).catch((err: Error) => err.message);
    const second = adapter.deleteContainer(containerId);

    const sentFrames = ws.sentMessages.map((m) => JSON.parse(m) as { data: { requestId: string } });
    expect(sentFrames[0].data.requestId).not.toBe(sentFrames[1].data.requestId);

    sendFrame(ws, 'dd:container_delete_response', {
      containerId,
      success: false,
      error: 'first failed',
    });
    await new Promise((r) => setTimeout(r, 0));
    sendFrame(ws, 'dd:container_delete_response', { containerId, success: true });
    await new Promise((r) => setTimeout(r, 0));

    expect(await first).toBe('first failed');
    await expect(second).resolves.toBeUndefined();
  });

  test('removeContainerRequestFromQueue no-ops when no queue exists for the key (defensive branch)', () => {
    const { adapter } = createAdapter();
    const adapterInternal = adapter as unknown as {
      removeContainerRequestFromQueue: (queueKey: string, pendingKey: string) => void;
    };

    expect(() =>
      adapterInternal.removeContainerRequestFromQueue('log:no-such-queue', 'log:no-such-queue:x'),
    ).not.toThrow();
  });

  test('removeContainerRequestFromQueue no-ops when the queue exists but does not contain the key (defensive branch)', () => {
    const { adapter } = createAdapter();
    const adapterInternal = adapter as unknown as {
      containerRequestQueues: Map<string, string[]>;
      removeContainerRequestFromQueue: (queueKey: string, pendingKey: string) => void;
    };
    adapterInternal.containerRequestQueues.set('log:partial', ['log:partial:kept']);

    adapterInternal.removeContainerRequestFromQueue('log:partial', 'log:partial:not-present');

    // The unrelated entry must be untouched.
    expect(adapterInternal.containerRequestQueues.get('log:partial')).toEqual(['log:partial:kept']);
  });

  test('handleContainerLogResponse is a no-op if the queue references a pendingRequests key that is gone (defensive branch)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    // Force the desync case the dequeue-then-lookup pattern defends against:
    // a queue entry exists, but nothing in pendingRequests matches its key.
    const adapterInternal = adapter as unknown as {
      containerRequestQueues: Map<string, string[]>;
    };
    adapterInternal.containerRequestQueues.set('log:desync', ['log:desync:ghost-id']);

    expect(() =>
      sendFrame(ws, 'dd:container_log_response', { containerId: 'desync', logs: 'x' }),
    ).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('handleContainerDeleteResponse is a no-op if the queue references a pendingRequests key that is gone (defensive branch)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const adapterInternal = adapter as unknown as {
      containerRequestQueues: Map<string, string[]>;
    };
    adapterInternal.containerRequestQueues.set('delete:desync', ['delete:desync:ghost-id']);

    expect(() =>
      sendFrame(ws, 'dd:container_delete_response', { containerId: 'desync', success: true }),
    ).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('EdgeAgentAdapter — requestId echo correlation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('requestContainerLogs forwards timestamps:true on the wire when passed, and omits the key entirely when not passed', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const onPromise = adapter.requestContainerLogs('container-ts-on', {
      tail: 50,
      timestamps: true,
    });

    const onFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { containerId: string; requestId: string; tail: number; timestamps?: boolean };
    };
    expect(onFrame.type).toBe('dd:container_log_request');
    expect(onFrame.data.timestamps).toBe(true);
    expect(onFrame.data.tail).toBe(50);

    sendFrame(ws, 'dd:container_log_response', {
      containerId: 'container-ts-on',
      requestId: onFrame.data.requestId,
      logs: 'x',
    });
    await new Promise((r) => setTimeout(r, 0));
    await onPromise;

    const offPromise = adapter.requestContainerLogs('container-ts-off', { tail: 50 });

    const offRaw = ws.sentMessages[ws.sentMessages.length - 1];
    const offFrame = JSON.parse(offRaw) as {
      data: { containerId: string; requestId: string; timestamps?: boolean };
    };
    expect(offFrame.data.timestamps).toBeUndefined();
    expect(offRaw).not.toContain('timestamps');

    sendFrame(ws, 'dd:container_log_response', {
      containerId: 'container-ts-off',
      requestId: offFrame.data.requestId,
      logs: 'y',
    });
    await new Promise((r) => setTimeout(r, 0));
    await offPromise;
  });

  test('two concurrent requestContainerLogs calls for the same container: responses arrive in REVERSE completion order, each still resolves with its OWN logs (exact echo, not FIFO)', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-ooo-logs';
    const first = adapter.requestContainerLogs(containerId, { tail: 10 });
    const second = adapter.requestContainerLogs(containerId, { tail: 20 });

    const sentFrames = ws.sentMessages.map((m) => JSON.parse(m) as { data: { requestId: string } });
    const firstRequestId = sentFrames[0].data.requestId;
    const secondRequestId = sentFrames[1].data.requestId;
    expect(firstRequestId).not.toBe(secondRequestId);

    // Respond to SECOND's request first, echoing its id.
    sendFrame(ws, 'dd:container_log_response', {
      containerId,
      requestId: secondRequestId,
      logs: 'second-logs',
    });
    await new Promise((r) => setTimeout(r, 0));

    // Then respond to FIRST's request, echoing its id.
    sendFrame(ws, 'dd:container_log_response', {
      containerId,
      requestId: firstRequestId,
      logs: 'first-logs',
    });
    await new Promise((r) => setTimeout(r, 0));

    await expect(first).resolves.toBe('first-logs');
    await expect(second).resolves.toBe('second-logs');
  });

  test('two concurrent deleteContainer calls for the same container: responses arrive in REVERSE completion order (one success, one failure), each resolves/rejects according to its OWN echoed requestId', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-ooo-delete';
    const first = adapter.deleteContainer(containerId).catch((err: Error) => err.message);
    const second = adapter.deleteContainer(containerId);

    const sentFrames = ws.sentMessages.map((m) => JSON.parse(m) as { data: { requestId: string } });
    const firstRequestId = sentFrames[0].data.requestId;
    const secondRequestId = sentFrames[1].data.requestId;

    // Respond to SECOND first (success), echoing its id.
    sendFrame(ws, 'dd:container_delete_response', {
      containerId,
      requestId: secondRequestId,
      success: true,
    });
    await new Promise((r) => setTimeout(r, 0));

    // Then respond to FIRST (failure), echoing its id.
    sendFrame(ws, 'dd:container_delete_response', {
      containerId,
      requestId: firstRequestId,
      success: false,
      error: 'first-error',
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(await first).toBe('first-error');
    await expect(second).resolves.toBeUndefined();
  });

  test('an echoed requestId that matches no pending entry does not resolve/steal a different pending request for the same container, leaves it pending, and does not close the socket; a subsequent correctly-echoed response still resolves it', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-miss';
    let resolved = false;
    const pending = adapter.requestContainerLogs(containerId, { tail: 5 });
    pending
      .then(() => {
        resolved = true;
      })
      .catch(() => {});

    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const realRequestId = sentFrame.data.requestId;

    // Echoed id that matches nothing pending — must NOT fall back to FIFO.
    sendFrame(ws, 'dd:container_log_response', {
      containerId,
      requestId: 'bogus-unknown-request-id',
      logs: 'stolen-logs',
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(resolved).toBe(false);
    expect(ws.close).not.toHaveBeenCalled();
    const adapterInternal = adapter as unknown as { pendingRequests: Map<string, unknown> };
    expect(adapterInternal.pendingRequests.has(`log:${containerId}:${realRequestId}`)).toBe(true);

    // Correct echo still resolves it.
    sendFrame(ws, 'dd:container_log_response', {
      containerId,
      requestId: realRequestId,
      logs: 'real-logs',
    });
    await new Promise((r) => setTimeout(r, 0));

    await expect(pending).resolves.toBe('real-logs');
    expect(resolved).toBe(true);
  });

  test('a response carrying a present-but-empty requestId is treated as an echoed miss (not a legacy no-echo frame): it does not FIFO-resolve the oldest pending request, and a correct echo still resolves it', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-empty-id';
    let resolved = false;
    const pending = adapter.requestContainerLogs(containerId, { tail: 5 });
    pending
      .then(() => {
        resolved = true;
      })
      .catch(() => {});

    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const realRequestId = sentFrame.data.requestId;

    // requestId present but empty — must be treated as an exact-match miss, NOT
    // as a legacy no-requestId frame that would FIFO-resolve the oldest request.
    sendFrame(ws, 'dd:container_log_response', {
      containerId,
      requestId: '',
      logs: 'should-not-steal',
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(resolved).toBe(false);
    expect(ws.close).not.toHaveBeenCalled();
    const adapterInternal = adapter as unknown as { pendingRequests: Map<string, unknown> };
    expect(adapterInternal.pendingRequests.has(`log:${containerId}:${realRequestId}`)).toBe(true);

    // The correctly-echoed response still resolves it.
    sendFrame(ws, 'dd:container_log_response', {
      containerId,
      requestId: realRequestId,
      logs: 'real-logs',
    });
    await new Promise((r) => setTimeout(r, 0));

    await expect(pending).resolves.toBe('real-logs');
    expect(resolved).toBe(true);
  });

  test('a response carrying a present-but-non-string requestId (malformed frame) is treated as an exact-match miss, not a legacy FIFO frame: it does not steal the oldest pending request', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-nonstring-id';
    let resolved = false;
    const pending = adapter.requestContainerLogs(containerId, { tail: 5 });
    pending
      .then(() => {
        resolved = true;
      })
      .catch(() => {});

    const sentFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { requestId: string };
    };
    const realRequestId = sentFrame.data.requestId;

    // requestId present but a number, not a string — must NOT FIFO-resolve the
    // oldest request (only a truly absent field takes the legacy fallback).
    sendFrame(ws, 'dd:container_log_response', {
      containerId,
      requestId: 12345,
      logs: 'should-not-steal',
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(resolved).toBe(false);
    expect(ws.close).not.toHaveBeenCalled();
    const adapterInternal = adapter as unknown as { pendingRequests: Map<string, unknown> };
    expect(adapterInternal.pendingRequests.has(`log:${containerId}:${realRequestId}`)).toBe(true);

    // The correctly-echoed response still resolves it.
    sendFrame(ws, 'dd:container_log_response', {
      containerId,
      requestId: realRequestId,
      logs: 'real-logs',
    });
    await new Promise((r) => setTimeout(r, 0));

    await expect(pending).resolves.toBe('real-logs');
    expect(resolved).toBe(true);
  });

  test('three concurrent requestContainerLogs calls for the same container: an exact-echo response for the MIDDLE request removes it from the FIFO queue without disturbing order, and two subsequent legacy (no-requestId) responses still resolve the two remaining requests oldest-first', async () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    const containerId = 'container-mixed-fifo';
    const first = adapter.requestContainerLogs(containerId, { tail: 1 });
    const second = adapter.requestContainerLogs(containerId, { tail: 2 });
    const third = adapter.requestContainerLogs(containerId, { tail: 3 });

    const sentFrames = ws.sentMessages.map((m) => JSON.parse(m) as { data: { requestId: string } });
    const secondRequestId = sentFrames[1].data.requestId;

    // Resolve the MIDDLE request first via exact echo (removes it from the
    // middle of the FIFO queue via removeContainerRequestFromQueue).
    sendFrame(ws, 'dd:container_log_response', {
      containerId,
      requestId: secondRequestId,
      logs: 'second-logs',
    });
    await new Promise((r) => setTimeout(r, 0));

    await expect(second).resolves.toBe('second-logs');

    // Legacy response with NO requestId — must fall back to oldest-outstanding,
    // which after the removal above is `first`.
    sendFrame(ws, 'dd:container_log_response', { containerId, logs: 'first-logs' });
    await new Promise((r) => setTimeout(r, 0));

    // A second legacy response with NO requestId — the only one left is `third`.
    sendFrame(ws, 'dd:container_log_response', { containerId, logs: 'third-logs' });
    await new Promise((r) => setTimeout(r, 0));

    await expect(first).resolves.toBe('first-logs');
    await expect(third).resolves.toBe('third-logs');
  });
});

describe('EdgeAgentAdapter — terminate (Fix 2: revoke-path zombie frame)', () => {
  // Regression coverage for: disconnectByKeyId (portwing-ws.ts) revoked a key
  // by sending an error frame and calling ws.close() directly, but never tore
  // down the corresponding adapter synchronously — its message listener
  // stayed attached and `disconnected` stayed false until the real
  // 'close'/'error' event eventually fired. A frame already buffered in the
  // transport when the key was revoked could still reach onMessage() and
  // mutate client/container/metrics state under a key that was, by the time
  // the frame was dispatched, no longer valid. terminate() reuses the same
  // synchronous teardown checkLivenessAndPing() already uses for ping
  // timeouts (detach listeners -> ws.close() -> onDisconnect()) to close that
  // window for revocation too.
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('sends an error frame with the given code/message and closes with the given close code', () => {
    const { adapter, ws } = createAdapter();
    adapter.activate();

    adapter.terminate('unknown-key', 'key revoked', 1008);

    const errorFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { code: string; message: string };
    };
    expect(errorFrame.type).toBe('error');
    expect(errorFrame.data.code).toBe('unknown-key');
    expect(errorFrame.data.message).toBe('key revoked');
    expect(ws.close).toHaveBeenCalledWith(1008, 'unknown-key');
  });

  test('runs onDisconnect synchronously, freeing the agent slot immediately', () => {
    const { adapter, client } = createAdapter();
    adapter.activate();

    adapter.terminate('unknown-key', 'key revoked', 1008);

    expect(manager.removeAgent).toHaveBeenCalledWith(client.name);
  });

  test('detaches the message listener so a frame buffered in the close window is inert (revoke inertness)', () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    adapter.terminate('unknown-key', 'key revoked', 1008);

    // Simulate a frame that was already in flight on the wire when the key
    // was revoked — must be inert: the message listener was detached and
    // this.disconnected flipped true by the synchronous teardown above.
    sendFrame(ws, 'dd:container_sync', { containers: [] });

    expect(
      (client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> }).handleContainerSync,
    ).not.toHaveBeenCalled();
  });

  test('a delayed real close event after terminate does not double-fire onDisconnect', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();

    adapter.terminate('unknown-key', 'key revoked', 1008);
    expect(manager.removeAgent).toHaveBeenCalledTimes(1);

    // The underlying transport still emits its real 'close' event after
    // ws.close() completes, as a genuine WebSocket would. Listener detachment
    // (shared with the ping-timeout teardown) means this is a no-op.
    ws.emit('close');
    await Promise.resolve();

    expect(manager.removeAgent).toHaveBeenCalledTimes(1);
    expect(manager.removeAgent).toHaveBeenCalledWith(client.name);
  });

  test('a ws.send failure while sending the error frame does not prevent teardown', () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();
    (ws.send as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('socket already closing');
    });

    expect(() => adapter.terminate('unknown-key', 'key revoked', 1008)).not.toThrow();
    expect(ws.close).toHaveBeenCalledWith(1008, 'unknown-key');
    expect(manager.removeAgent).toHaveBeenCalledWith(client.name);
  });
});

describe('binary request body uploads', () => {
  test('sends exact bytes in bounded chunks after each write completes', async () => {
    const { client, ws } = createAdapter();
    const adapter = new EdgeAgentAdapter(client, ws, {
      capabilities: ['edge-request-body-stream'],
    });
    const callbacks: Array<(error?: Error) => void> = [];
    vi.mocked(ws.send).mockImplementation((data, callback) => {
      ws.sentMessages.push(data);
      if (callback) callbacks.push(callback);
    });
    const body = Buffer.alloc(65537, 255);
    const result = adapter.sendRequest('POST', '/containers/x/archive', {}, body);
    expect(JSON.parse(ws.sentMessages[0]).data).toMatchObject({ bodyStream: true });
    expect(JSON.parse(ws.sentMessages[0]).data).not.toHaveProperty('body');
    expect(ws.sentMessages).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      callbacks.shift()?.();
      await Promise.resolve();
    }
    const frames = ws.sentMessages.map((frame) => JSON.parse(frame));
    expect(frames.map((frame) => frame.type)).toEqual([
      'request',
      'stream',
      'stream',
      'stream',
      'stream_end',
    ]);
    expect(
      Buffer.concat(
        frames
          .filter((frame) => frame.type === 'stream')
          .map((frame) => Buffer.from(frame.data.data, 'base64')),
      ),
    ).toEqual(body);
    await adapter['onMessage'](
      JSON.stringify({
        type: 'response',
        data: { requestId: frames[0].data.requestId, statusCode: 200 },
      }),
    );
    await expect(result).resolves.toMatchObject({ statusCode: 200 });
  });

  test('binary uploads use the streaming response correlation path', async () => {
    const { client, ws } = createAdapter();
    const adapter = new EdgeAgentAdapter(client, ws, {
      capabilities: ['edge-request-body-stream'],
    });
    vi.mocked(ws.send).mockImplementation((frame, callback) => {
      ws.sentMessages.push(frame);
      callback?.();
    });
    const promise = adapter.sendStreamRequest('POST', '/build', {}, Buffer.from([255]));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const requestId = JSON.parse(ws.sentMessages[0]).data.requestId;
    await adapter['onMessage'](
      JSON.stringify({ type: 'response', data: { requestId, statusCode: 200, isStream: true } }),
    );
    await adapter['onMessage'](
      JSON.stringify({
        type: 'stream',
        data: { requestId, data: Buffer.from('built').toString('base64') },
      }),
    );
    await adapter['onMessage'](JSON.stringify({ type: 'stream_end', data: { requestId } }));
    await expect(promise).resolves.toMatchObject({ statusCode: 200, body: Buffer.from('built') });
  });

  test('rejects binary bodies without capability before emitting a frame', async () => {
    const { adapter, ws } = createAdapter();
    await expect(adapter.sendRequest('POST', '/build', {}, Buffer.from([255]))).rejects.toThrow(
      'does not support',
    );
    expect(ws.sentMessages).toHaveLength(0);
  });
});

describe('upload interruption and resource limits', () => {
  afterEach(() => vi.useRealTimers());
  function uploadAdapter() {
    const { client, ws } = createAdapter();
    const adapter = new EdgeAgentAdapter(client, ws, {
      capabilities: ['edge-request-body-stream'],
    });
    const callbacks: Array<(error?: Error) => void> = [];
    vi.mocked(ws.send).mockImplementation((data, callback) => {
      ws.sentMessages.push(data);
      if (callback) callbacks.push(callback);
    });
    return { adapter, ws, callbacks };
  }
  test('times out a stalled write, releases bytes, and never sends stream_end', async () => {
    vi.useFakeTimers();
    const { adapter, ws, callbacks } = uploadAdapter();
    const promise = adapter.sendRequest('POST', '/build', {}, Buffer.from([255]));
    const rejected = expect(promise).rejects.toBeInstanceOf(AgentResponseTimeoutError);
    await vi.advanceTimersByTimeAsync(30000);
    await rejected;
    callbacks.shift()?.();
    await Promise.resolve();
    expect(ws.sentMessages.map((s) => JSON.parse(s).type)).toEqual(['request', 'error']);
    expect(JSON.parse(ws.sentMessages[1]).data.code).toBe('request-cancelled');
    expect(adapter['uploadingBytes']).toBe(0);
    expect(adapter['pendingRequests'].size).toBe(0);
  });
  test('starts response inactivity timing when the terminal write completes', async () => {
    vi.useFakeTimers();
    const { adapter, ws, callbacks } = uploadAdapter();
    const promise = adapter.sendRequest('POST', '/containers/create', {}, Buffer.from([1]));
    let settled = false;
    const observed = promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    callbacks.shift()?.();
    await Promise.resolve();
    callbacks.shift()?.();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(29000);
    callbacks.shift()?.();
    await vi.advanceTimersByTimeAsync(2000);
    expect(settled).toBe(false);
    const requestId = JSON.parse(ws.sentMessages[0]).data.requestId;
    await adapter['onMessage'](
      JSON.stringify({ type: 'response', data: { requestId, statusCode: 200 } }),
    );
    await observed;
  });

  test('a terminal callback after the response cannot restart its timer', async () => {
    vi.useFakeTimers();
    const { adapter, ws, callbacks } = uploadAdapter();
    const promise = adapter.sendRequest('POST', '/containers/create', {}, Buffer.from([1]));
    callbacks.shift()?.();
    await Promise.resolve();
    callbacks.shift()?.();
    await Promise.resolve();
    const requestId = JSON.parse(ws.sentMessages[0]).data.requestId;
    await adapter['onMessage'](
      JSON.stringify({ type: 'response', data: { requestId, statusCode: 200 } }),
    );
    await promise;
    callbacks.shift()?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each(['response', 'error'])('stops writing after an early %s', async (type) => {
    const { adapter, ws, callbacks } = uploadAdapter();
    const promise = adapter.sendRequest('POST', '/build', {}, Buffer.from([255]));
    const settled = promise.catch((error) => error);
    const requestId = JSON.parse(ws.sentMessages[0]).data.requestId;
    await adapter['onMessage'](
      JSON.stringify({ type, data: { requestId, statusCode: 413, message: 'rejected' } }),
    );
    callbacks.shift()?.();
    await Promise.resolve();
    await settled;
    expect(ws.sentMessages.some((s) => JSON.parse(s).type === 'stream_end')).toBe(false);
    expect(adapter['uploadingBytes']).toBe(0);
  });
  test('disconnect mid-upload stays a plain error because the agent never got the whole body', async () => {
    const { adapter } = uploadAdapter();
    const promise = adapter.sendRequest('POST', '/build', {}, Buffer.from([255])).catch((e) => e);
    await adapter['onDisconnect']();
    const error = await promise;
    expect(error).not.toBeInstanceOf(AgentConnectionLostError);
    expect(error.message).toBe('connection closed');
  });
  test('disconnect after the upload was fully written rejects with the typed connection-lost error', async () => {
    const { adapter, callbacks } = uploadAdapter();
    const promise = adapter.sendRequest('POST', '/build', {}, Buffer.from([255])).catch((e) => e);
    // Ack the request frame, the one data chunk and the terminal stream_end.
    for (let i = 0; i < 3; i += 1) {
      callbacks.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(adapter['pendingRequests'].size).toBe(1);
    await adapter['onDisconnect']();
    expect(await promise).toBeInstanceOf(AgentConnectionLostError);
    expect(adapter['uploadingBytes']).toBe(0);
  });
  test('disconnect rejects upload and late callbacks cannot write', async () => {
    const { adapter, ws, callbacks } = uploadAdapter();
    const promise = adapter.sendRequest('POST', '/build', {}, Buffer.from([255]));
    const rejected = expect(promise).rejects.toThrow('connection closed');
    await adapter['onDisconnect']();
    callbacks.shift()?.();
    await Promise.resolve();
    await rejected;
    expect(ws.sentMessages).toHaveLength(1);
    expect(adapter['uploadingBytes']).toBe(0);
    await expect(adapter.sendRequest('POST', '/build', {}, Buffer.from([1]))).rejects.toThrow(
      'connection closed',
    );
  });
  test.each(['callback', 'throw'])('cleans up a %s write failure', async (mode) => {
    const { adapter, ws, callbacks } = uploadAdapter();
    if (mode === 'throw')
      vi.mocked(ws.send).mockImplementation(() => {
        throw new Error('write failed');
      });
    const promise = adapter.sendRequest('POST', '/build', {}, Buffer.from([255]));
    const rejected = expect(promise).rejects.toThrow('write failed');
    if (mode === 'callback') callbacks.shift()?.(new Error('write failed'));
    await rejected;
    expect(adapter['uploadingBytes']).toBe(0);
    expect(adapter['pendingRequests'].size).toBe(0);
  });
  test('rejects oversize and aggregate bodies before writes', async () => {
    const { adapter, ws } = uploadAdapter();
    const body = Buffer.from([1]);
    Object.defineProperty(body, 'length', { value: 512 * 1024 * 1024 + 1 });
    await expect(adapter.sendRequest('POST', '/build', {}, body)).rejects.toThrow('512 MiB');
    adapter['uploadingBytes'] = 512 * 1024 * 1024;
    await expect(adapter.sendRequest('POST', '/build', {}, Buffer.from([1]))).rejects.toThrow(
      'concurrent upload',
    );
    expect(ws.sentMessages).toHaveLength(0);
  });
});

test.skipIf(!process.env.PORTWING_BINARY)(
  'streams binary bytes through the real Go Portwing receiver',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pw-'));
    const privatePath = join(dir, 'key.pem');
    const socketPath = join(dir, 'docker.sock');
    const { privateKey } = generateKeyPairSync('ed25519');
    await writeFile(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      mode: 0o600,
    });
    const original = Buffer.alloc(128 * 1024 + 3);
    for (let i = 0; i < original.length; i++) original[i] = i % 256;
    let received: Buffer | undefined;
    const docker = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.includes('/build')) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        received = Buffer.concat(chunks);
        res.end('{"stream":"built"}\n');
      } else if (req.url?.includes('/version')) res.end('{"Version":"27.0.0","ApiVersion":"1.47"}');
      else if (req.url?.includes('/containers/json')) res.end('[]');
      else res.end('{}');
    });
    docker.listen(socketPath);
    await once(docker, 'listening');
    const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(gateway, 'listening');
    const address = gateway.address();
    if (typeof address === 'string' || !address) throw new Error('missing gateway address');
    const connection = once(gateway, 'connection', { signal: AbortSignal.timeout(10000) });
    const agent = spawn(process.env.PORTWING_BINARY!, [], {
      env: {
        ...process.env,
        DRYDOCK_URL: `http://127.0.0.1:${address.port}`,
        ALLOW_INSECURE_EDGE_URL: 'true',
        PRIVATE_KEY_FILE: privatePath,
        DOCKER_SOCKET: socketPath,
        PORT: '0',
        ADAPTER: 'generic',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    agent.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    try {
      const [ws] = await connection;
      const [rawHello] = await once(ws, 'message');
      const hello = JSON.parse(String(rawHello)).data;
      expect(hello.capabilities).toContain('edge-request-body-stream');
      ws.send(
        JSON.stringify({
          type: 'welcome',
          data: { pollInterval: 60, capabilities: ['edge-response-body-b64'] },
        }),
      );
      const { client } = createAdapter();
      const adapter = new EdgeAgentAdapter(client, ws, { capabilities: hello.capabilities });
      ws.on('message', (raw: unknown) => void adapter['onMessage'](String(raw)));
      const response = await adapter.sendStreamRequest(
        'POST',
        '/build',
        { 'Content-Type': 'application/x-tar' },
        original,
      );
      expect(received).toEqual(original);
      expect(response).toMatchObject({
        statusCode: 200,
        body: Buffer.from('{"stream":"built"}\n'),
      });
    } catch (error) {
      throw new Error(`Portwing interop failed: ${String(error)}; agent stderr: ${stderr}`);
    } finally {
      if (agent.exitCode === null && agent.signalCode === null) {
        const exited = once(agent, 'exit', { signal: AbortSignal.timeout(5000) });
        agent.kill('SIGTERM');
        await exited;
      }
      for (const ws of gateway.clients) ws.terminate();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      docker.closeAllConnections();
      await new Promise<void>((resolve) => docker.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
  15000,
);

test('managed Edge rotation uses correlated RPC and closes the current tunnel only after activation', async () => {
  const keys = await import('../store/agent-keys.js');
  const bindings = await import('../store/name-bindings.js');
  const { createMigratedMemoryDatabase } = await import('../test/sqlite-db.js');
  const db = createMigratedMemoryDatabase();
  keys.createCollections(db);
  bindings.createCollections(db);
  const raw = () =>
    generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const old = keys.addKey(raw(), 'host');
  const next = raw();
  const { createHash } = await import('node:crypto');
  const nextId = createHash('sha256').update(next).digest('hex').slice(0, 16);
  const { adapter, ws, client } = createAdapter(undefined, {
    keyId: old.keyId,
    capabilities: ['edge-key-rotation'],
  });
  bindings.upsertBinding(client.name, old.keyId, Date.now());
  const request = vi.spyOn(adapter, 'sendRequest').mockImplementation(async (_method, target) => ({
    statusCode: 200,
    body: {
      current_key_id: old.keyId,
      pending_key_id: nextId,
      pending_public_key: next.toString('base64'),
      activation_pending: target.endsWith('/activate'),
    },
  }));
  try {
    expect((await adapter.rotateSigningKey('rotate')).phase).toBe('awaiting-reconnect');
    expect(request).toHaveBeenCalledTimes(2);
    expect(ws.close).toHaveBeenCalledWith(1012, 'key rotation');
    expect(keys.getKey(old.keyId)).not.toBeNull();
  } finally {
    request.mockRestore();
    db.close();
    bindings.clearCollectionForTesting();
  }
});

describe('EdgeAgentAdapter — request timeout hint and cancel capabilities', () => {
  afterEach(() => vi.useRealTimers());

  function capAdapter(capabilities: string[]) {
    const { client, ws } = createAdapter();
    const adapter = new EdgeAgentAdapter(client, ws, { capabilities });
    return { adapter, ws };
  }
  const frames = (ws: { sentMessages: string[] }) => ws.sentMessages.map((m) => JSON.parse(m));

  test('records capabilities from the hello', () => {
    expect(capAdapter([]).adapter.supportsRequestTimeout).toBe(false);
    expect(capAdapter([]).adapter.supportsCancel).toBe(false);
    const { adapter } = capAdapter(['dd:request-timeout', 'dd:cancel']);
    expect(adapter.supportsRequestTimeout).toBe(true);
    expect(adapter.supportsCancel).toBe(true);
  });

  test('sends timeoutMs and arms the timer at hint + 5 s with the capability', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = capAdapter(['dd:request-timeout']);
    const promise = adapter.sendRequest('POST', '/containers/a/stop?t=60', {}, undefined, {
      timeoutMs: 75_000,
    });
    expect(frames(ws)[0].data.timeoutMs).toBe(75_000);
    const rejected = expect(promise).rejects.toThrow('timed out after 80000ms');
    await vi.advanceTimersByTimeAsync(79_999);
    expect(adapter['pendingRequests'].size).toBe(1);
    await vi.advanceTimersByTimeAsync(2);
    await rejected;
    expect(frames(ws).map((f) => f.type)).toEqual(['request']);
  });

  test('clamps an out-of-range hint', async () => {
    const { adapter, ws } = capAdapter(['dd:request-timeout']);
    void adapter
      .sendRequest('POST', '/containers/a/wait', {}, undefined, { timeoutMs: 5_000_000 })
      .catch(() => undefined);
    expect(frames(ws)[0].data.timeoutMs).toBe(900_000);
    await adapter.onDisconnect();
  });

  test('never sends the hint or extends the timer without the capability', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = capAdapter([]);
    const promise = adapter.sendRequest('POST', '/containers/a/wait', {}, undefined, {
      timeoutMs: 900_000,
    });
    expect(frames(ws)[0].data).not.toHaveProperty('timeoutMs');
    const rejected = expect(promise).rejects.toThrow('timed out after 30000ms');
    await vi.advanceTimersByTimeAsync(30_001);
    await rejected;
  });

  test('no hint option leaves the frame untouched even with the capability', async () => {
    const { adapter, ws } = capAdapter(['dd:request-timeout']);
    void adapter.sendRequest('GET', '/x').catch(() => undefined);
    expect(frames(ws)[0].data).not.toHaveProperty('timeoutMs');
    await adapter.onDisconnect();
  });

  test('upload requests carry the hint on the request frame', async () => {
    const { client, ws } = createAdapter();
    const adapter = new EdgeAgentAdapter(client, ws, {
      capabilities: ['edge-request-body-stream', 'dd:request-timeout'],
    });
    void adapter
      .sendRequest('PUT', '/containers/a/archive?path=/', {}, Buffer.from([1]), {
        timeoutMs: 900_000,
      })
      .catch(() => undefined);
    expect(frames(ws)[0].data).toMatchObject({ bodyStream: true, timeoutMs: 900_000 });
    await adapter.onDisconnect();
  });

  test('streaming uploads never carry a hint', async () => {
    const { client, ws } = createAdapter();
    const adapter = new EdgeAgentAdapter(client, ws, {
      capabilities: ['edge-request-body-stream', 'dd:request-timeout'],
    });
    void adapter.sendStreamRequest('POST', '/build', {}, Buffer.from([1])).catch(() => undefined);
    expect(frames(ws)[0].data).not.toHaveProperty('timeoutMs');
    await adapter.onDisconnect();
  });

  test('maps error code request_timeout to a typed error', async () => {
    const { adapter, ws } = capAdapter(['dd:request-timeout']);
    const promise = adapter.sendRequest('POST', '/containers/a/stop?t=60');
    const requestId = frames(ws)[0].data.requestId;
    await adapter['onMessage'](
      JSON.stringify({
        type: 'error',
        data: { requestId, code: 'request_timeout', message: 'docker request exceeded 1m15s' },
      }),
    );
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentRequestTimeoutError);
    expect(error).not.toBeInstanceOf(AgentResponseTimeoutError);
    expect((error as Error).message).toContain('may still have completed');
    expect((error as Error).message).toContain('The agent timed out waiting for Docker');
    expect((error as AgentRequestTimeoutError).code).toBe('request_timeout');
  });

  test('sends dd:cancel exactly once when a request times out', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = capAdapter(['dd:cancel']);
    const promise = adapter.sendRequest('GET', '/slow');
    const rejected = expect(promise).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(30_001);
    await rejected;
    const sent = frames(ws);
    expect(sent.map((f) => f.type)).toEqual(['request', 'dd:cancel']);
    expect(sent[1].data).toEqual({ requestId: sent[0].data.requestId, reason: 'timeout' });
  });

  test('does not send dd:cancel without the capability', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = capAdapter([]);
    const promise = adapter.sendRequest('GET', '/slow');
    const rejected = expect(promise).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(30_001);
    await rejected;
    expect(frames(ws).map((f) => f.type)).toEqual(['request']);
  });

  test('dd:cancel send failures are swallowed', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = capAdapter(['dd:cancel']);
    const promise = adapter.sendRequest('GET', '/slow');
    const rejected = expect(promise).rejects.toThrow('timed out');
    vi.mocked(ws.send).mockImplementation(() => {
      throw new Error('closing');
    });
    await vi.advanceTimersByTimeAsync(30_001);
    await rejected;
  });

  test('dd:cancel is not sent after disconnect', async () => {
    const { adapter, ws } = capAdapter(['dd:cancel']);
    await adapter.onDisconnect();
    adapter['sendCancel']('r1');
    expect(ws.sentMessages).toHaveLength(0);
  });

  test('stream request timeout and stream inactivity timeouts send dd:cancel', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = capAdapter(['dd:cancel']);

    const first = adapter.sendStreamRequest('GET', '/events');
    const firstRejected = expect(first).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(30_001);
    await firstRejected;

    const second = adapter.sendStreamRequest('GET', '/events');
    const secondRejected = expect(second).rejects.toThrow('timed out');
    const secondId = frames(ws).filter((f) => f.type === 'request')[1].data.requestId;
    await adapter['onMessage'](
      JSON.stringify({ type: 'response', data: { requestId: secondId, isStream: true } }),
    );
    await vi.advanceTimersByTimeAsync(30_001);
    await secondRejected;

    const third = adapter.sendStreamRequest('GET', '/events');
    const thirdRejected = expect(third).rejects.toThrow('timed out');
    const thirdId = frames(ws).filter((f) => f.type === 'request')[2].data.requestId;
    await adapter['onMessage'](
      JSON.stringify({ type: 'stream', data: { requestId: thirdId, data: 'AA==' } }),
    );
    await vi.advanceTimersByTimeAsync(30_001);
    await thirdRejected;

    const cancelIds = frames(ws)
      .filter((f) => f.type === 'dd:cancel')
      .map((f) => f.data.requestId);
    expect(cancelIds).toHaveLength(3);
    expect(cancelIds).toContain(secondId);
    expect(cancelIds).toContain(thirdId);
  });

  test('an oversized stream response aborts with dd:cancel', async () => {
    const { adapter, ws } = capAdapter(['dd:cancel']);
    const promise = adapter.sendStreamRequest('GET', '/events');
    const rejected = expect(promise).rejects.toThrow('response limit');
    const requestId = frames(ws)[0].data.requestId;
    const entry = adapter['pendingRequests'].get(`stream:${requestId}`);
    if (entry) entry.streamBytes = 100 * 1024 * 1024;
    await adapter['onMessage'](
      JSON.stringify({ type: 'stream', data: { requestId, data: 'AA==' } }),
    );
    await rejected;
    expect(frames(ws).map((f) => f.type)).toEqual(['request', 'dd:cancel']);
  });

  test('a timed-out upload sends dd:cancel instead of request-cancelled', async () => {
    vi.useFakeTimers();
    const { client, ws } = createAdapter();
    const adapter = new EdgeAgentAdapter(client, ws, {
      capabilities: ['edge-request-body-stream', 'dd:cancel'],
    });
    const promise = adapter.sendRequest('POST', '/build', {}, Buffer.from([255]));
    const rejected = expect(promise).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(frames(ws).map((f) => f.type)).toEqual(['request', 'dd:cancel']);
  });

  test('late frames for a cancelled id are dropped silently', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = capAdapter(['dd:cancel']);
    const promise = adapter.sendRequest('GET', '/slow');
    const rejected = expect(promise).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(30_001);
    await rejected;
    const requestId = frames(ws)[0].data.requestId;
    const before = ws.sentMessages.length;
    for (const frame of [
      { type: 'response', data: { requestId, statusCode: 200 } },
      { type: 'stream', data: { requestId, data: 'AA==' } },
      { type: 'stream_end', data: { requestId, reason: 'cancelled' } },
      { type: 'error', data: { requestId, code: 'cancelled', message: 'request cancelled' } },
    ]) {
      await expect(adapter['onMessage'](JSON.stringify(frame))).resolves.toBeUndefined();
    }
    expect(ws.sentMessages).toHaveLength(before);
    expect(adapter['pendingRequests'].size).toBe(0);
  });
});

describe('EdgeAgentAdapter — abort signal, stream edge cases and shutdown', () => {
  afterEach(() => vi.useRealTimers());

  function lateAbortSignal() {
    const listeners: Array<() => void> = [];
    const signal = {
      aborted: false,
      reason: undefined,
      addEventListener: (_event: string, listener: () => void) => listeners.push(listener),
      removeEventListener: () => {},
    } as unknown as AbortSignal;
    return { signal, fire: () => listeners.forEach((listener) => listener()) };
  }

  function capAdapter(capabilities: string[]) {
    const { client, ws } = createAdapter();
    const adapter = new EdgeAgentAdapter(client, ws, { capabilities });
    return { adapter, ws };
  }
  const frames = (ws: { sentMessages: string[] }) => ws.sentMessages.map((m) => JSON.parse(m));
  const reply = (adapter: EdgeAgentAdapter, type: string, data: Record<string, unknown>) =>
    adapter['onMessage'](JSON.stringify({ type, data }));

  test('error frame code cancelled maps to AgentRequestCancelledError', async () => {
    const { adapter, ws } = capAdapter([]);
    const promise = adapter.sendRequest('GET', '/containers/json');
    const requestId = frames(ws)[0].data.requestId;
    await reply(adapter, 'error', { requestId, code: 'cancelled', message: 'request cancelled' });
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentRequestCancelledError);
    expect((error as AgentRequestCancelledError).code).toBe('cancelled');
  });

  test('stream_end with reason cancelled rejects the pending stream', async () => {
    const { adapter, ws } = capAdapter([]);
    const promise = adapter.sendStreamRequest('GET', '/events');
    const requestId = frames(ws)[0].data.requestId;
    await reply(adapter, 'response', { requestId, statusCode: 200, isStream: true });
    await reply(adapter, 'stream', { requestId, data: Buffer.from('chunk').toString('base64') });
    await reply(adapter, 'stream_end', { requestId, reason: 'cancelled' });
    expect(await promise.catch((e: unknown) => e)).toBeInstanceOf(AgentRequestCancelledError);
    expect(adapter['pendingRequests'].size).toBe(0);
  });

  test('a normal stream_end still resolves with the assembled body', async () => {
    const { adapter, ws } = capAdapter([]);
    const promise = adapter.sendStreamRequest('GET', '/events');
    const requestId = frames(ws)[0].data.requestId;
    await reply(adapter, 'response', { requestId, statusCode: 200, isStream: true });
    await reply(adapter, 'stream', { requestId, data: Buffer.from('chunk').toString('base64') });
    await reply(adapter, 'stream_end', { requestId, reason: 'complete' });
    await expect(promise).resolves.toMatchObject({ complete: true, body: Buffer.from('chunk') });
  });

  test('every stream inactivity timeout rejects with a typed timeout error', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = capAdapter(['dd:cancel']);
    const outcomes: Promise<unknown>[] = [];

    outcomes.push(adapter.sendStreamRequest('GET', '/events').catch((e: unknown) => e));
    await vi.advanceTimersByTimeAsync(30_001);

    outcomes.push(adapter.sendStreamRequest('GET', '/events').catch((e: unknown) => e));
    const secondId = frames(ws).filter((f) => f.type === 'request')[1].data.requestId;
    await reply(adapter, 'response', { requestId: secondId, isStream: true });
    await vi.advanceTimersByTimeAsync(30_001);

    outcomes.push(adapter.sendStreamRequest('GET', '/events').catch((e: unknown) => e));
    const thirdId = frames(ws).filter((f) => f.type === 'request')[2].data.requestId;
    await reply(adapter, 'stream', { requestId: thirdId, data: 'AA==' });
    await vi.advanceTimersByTimeAsync(30_001);

    for (const error of await Promise.all(outcomes)) {
      expect(error).toBeInstanceOf(AgentResponseTimeoutError);
      expect(error).not.toBeInstanceOf(AgentRequestTimeoutError);
      expect((error as Error).message).toMatch(/Stream request .* timed out after 30000ms/);
      expect((error as Error).message).toContain('No response from the agent in time');
    }
    expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toHaveLength(3);
    expect(adapter['pendingRequests'].size).toBe(0);
  });

  test('an oversized stream response cancels with reason client-abort', async () => {
    const { adapter, ws } = capAdapter(['dd:cancel']);
    const promise = adapter.sendStreamRequest('GET', '/events');
    const rejected = expect(promise).rejects.toThrow('response limit');
    const requestId = frames(ws)[0].data.requestId;
    adapter['pendingRequests'].get(`stream:${requestId}`)!.streamBytes = 100 * 1024 * 1024;
    await reply(adapter, 'stream', { requestId, data: 'AA==' });
    await rejected;
    expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId, reason: 'client-abort' } },
    ]);
  });

  test('a controller timeout still cancels with reason timeout', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = capAdapter(['dd:cancel']);
    const result = adapter.sendRequest('GET', '/containers/json').catch((e: unknown) => e);
    const requestId = frames(ws)[0].data.requestId;
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId, reason: 'timeout' } },
    ]);
  });

  test('caller abort drops the request, sends dd:cancel once and rejects with the reason', async () => {
    const { adapter, ws } = capAdapter(['dd:cancel', 'dd:request-timeout']);
    const controller = new AbortController();
    const result = adapter.sendRequest('POST', '/containers/x/wait', {}, undefined, {
      timeoutMs: 900_000,
      signal: controller.signal,
    });
    const requestId = frames(ws)[0].data.requestId;
    const reason = new Error('autoremove timeout');
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    controller.abort(reason);
    expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId, reason: 'client-abort' } },
    ]);
    expect(adapter['pendingRequests'].size).toBe(0);
    // A response that raced the cancel is dropped silently.
    await expect(reply(adapter, 'response', { requestId, statusCode: 200 })).resolves.toBe(
      undefined,
    );
  });

  test('a non-Error abort reason becomes an AbortError', async () => {
    const { adapter } = capAdapter([]);
    const controller = new AbortController();
    const result = adapter.sendRequest('GET', '/containers/json', {}, undefined, {
      signal: controller.signal,
    });
    controller.abort('stop');
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('an already aborted signal rejects before anything is sent', async () => {
    const { adapter, ws } = capAdapter(['edge-request-body-stream']);
    const controller = new AbortController();
    controller.abort();
    const options = { signal: controller.signal };
    await expect(
      adapter.sendRequest('GET', '/containers/json', {}, undefined, options),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      adapter.sendStreamRequest('GET', '/events', {}, undefined, options),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), options),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(ws.send).not.toHaveBeenCalled();
    expect(adapter['pendingRequests'].size).toBe(0);
    expect(adapter['uploadingBytes']).toBe(0);
  });

  test('abort after the request settled sends nothing', async () => {
    const { adapter, ws } = capAdapter(['dd:cancel']);
    const controller = new AbortController();
    const result = adapter.sendRequest('GET', '/containers/json', {}, undefined, {
      signal: controller.signal,
    });
    await reply(adapter, 'response', { requestId: frames(ws)[0].data.requestId, statusCode: 200 });
    await result;
    controller.abort();
    expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toHaveLength(0);
  });

  test('abort of a pending stream sends dd:cancel and clears its timer', async () => {
    vi.useFakeTimers();
    const { adapter, ws } = capAdapter(['dd:cancel']);
    const controller = new AbortController();
    const result = adapter.sendStreamRequest('GET', '/events', {}, undefined, {
      signal: controller.signal,
    });
    const requestId = frames(ws)[0].data.requestId;
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toEqual([
      { type: 'dd:cancel', data: { requestId, reason: 'client-abort' } },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('an abort listener that fires after the request settled does nothing', async () => {
    const { adapter, ws } = capAdapter(['dd:cancel']);
    const { signal, fire } = lateAbortSignal();
    const result = adapter.sendRequest('GET', '/containers/json', {}, undefined, { signal });
    await reply(adapter, 'response', { requestId: frames(ws)[0].data.requestId, statusCode: 200 });
    await result;
    fire();
    expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toHaveLength(0);
  });

  test('abort never sends dd:cancel to an agent that did not advertise it', async () => {
    const { adapter, ws } = capAdapter([]);
    const controller = new AbortController();
    const result = adapter.sendRequest('GET', '/containers/json', {}, undefined, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toHaveLength(0);
  });

  test('a timed-out request detaches its abort listener', async () => {
    vi.useFakeTimers();
    const { adapter } = capAdapter(['dd:cancel']);
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const result = adapter
      .sendRequest('GET', '/containers/json', {}, undefined, { signal: controller.signal })
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  test('a failed request frame cleans up and detaches the abort listener', async () => {
    const { adapter, ws } = capAdapter(['dd:cancel']);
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

  describe('streamed uploads', () => {
    function uploadAdapter(capabilities = ['edge-request-body-stream', 'dd:cancel']) {
      const { client, ws } = createAdapter();
      const adapter = new EdgeAgentAdapter(client, ws, { capabilities });
      const callbacks: Array<(error?: Error) => void> = [];
      vi.mocked(ws.send).mockImplementation((data, callback) => {
        ws.sentMessages.push(data);
        if (callback) callbacks.push(callback);
      });
      return { adapter, ws, callbacks };
    }

    test('an abort listener that fires after the upload settled does nothing', async () => {
      const { adapter, ws, callbacks } = uploadAdapter();
      const { signal, fire } = lateAbortSignal();
      const result = adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), { signal });
      callbacks.forEach((cb) => cb());
      await reply(adapter, 'response', {
        requestId: frames(ws)[0].data.requestId,
        statusCode: 200,
      });
      await result;
      fire();
      expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toHaveLength(0);
    });

    test('abort during the upload drops it and sends dd:cancel', async () => {
      const { adapter, ws } = uploadAdapter();
      const controller = new AbortController();
      const result = adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), {
        signal: controller.signal,
      });
      const requestId = frames(ws)[0].data.requestId;
      controller.abort();
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      expect(frames(ws).map((f) => f.type)).toEqual(['request', 'dd:cancel']);
      expect(frames(ws)[1].data).toEqual({ requestId, reason: 'client-abort' });
      expect(adapter['uploadingBytes']).toBe(0);
      expect(adapter['pendingRequests'].size).toBe(0);
    });

    test('abort without dd:cancel discards the upload with request-cancelled', async () => {
      const { adapter, ws } = uploadAdapter(['edge-request-body-stream']);
      const controller = new AbortController();
      const result = adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), {
        signal: controller.signal,
      });
      controller.abort();
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      expect(frames(ws).map((f) => f.type)).toEqual(['request', 'error']);
      expect(frames(ws)[1].data.code).toBe('request-cancelled');
      expect(adapter['uploadingBytes']).toBe(0);
    });

    test('a response after the upload resolves and detaches the abort listener', async () => {
      const { adapter, ws, callbacks } = uploadAdapter();
      const controller = new AbortController();
      const result = adapter.sendRequest('POST', '/images/load', {}, Buffer.from([1]), {
        signal: controller.signal,
      });
      while (callbacks.length > 0) {
        callbacks.shift()?.();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      }
      await reply(adapter, 'response', {
        requestId: frames(ws)[0].data.requestId,
        statusCode: 200,
      });
      await expect(result).resolves.toMatchObject({ statusCode: 200 });
      controller.abort();
      expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toHaveLength(0);
    });

    test('aborting a streamed upload after its response header leaves no stray timer', async () => {
      vi.useFakeTimers();
      const { adapter, ws, callbacks } = uploadAdapter();
      const controller = new AbortController();
      const result = adapter
        .sendStreamRequest('POST', '/build', {}, Buffer.from([1]), { signal: controller.signal })
        .catch((e: unknown) => e);
      while (callbacks.length > 0) {
        callbacks.shift()?.();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      }
      const requestId = frames(ws)[0].data.requestId;
      await reply(adapter, 'response', { requestId, statusCode: 200, isStream: true });
      controller.abort();
      expect(await result).toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(frames(ws).filter((f) => f.type === 'dd:cancel')).toEqual([
        { type: 'dd:cancel', data: { requestId, reason: 'client-abort' } },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('shutdown', () => {
    test('closes the socket with going-away and rejects pending requests', async () => {
      const { adapter, ws } = capAdapter(['dd:cancel', 'dd:request-timeout']);
      adapter.activate();
      const pending = adapter
        .sendRequest('POST', '/containers/x/wait', {}, undefined, { timeoutMs: 900_000 })
        .catch((e: unknown) => e);

      adapter.shutdown();

      expect(ws.close).toHaveBeenCalledWith(1001, 'controller shutting down');
      expect(await pending).toBeInstanceOf(AgentConnectionLostError);
      // No per-request dd:cancel on shutdown: the connection close cancels everything.
      expect(frames(ws).some((f) => f.type === 'dd:cancel')).toBe(false);
      await adapter.onDisconnect();
    });

    test('skips agent removal, component cleanup and the agentDisconnected event', async () => {
      const { adapter, ws } = capAdapter([]);
      adapter.activate();
      adapter['connected'] = true;
      vi.mocked(registry.deregisterAgentComponents).mockClear();
      vi.mocked(manager.removeAgent).mockClear();
      vi.mocked(emitAgentDisconnected).mockClear();

      adapter.shutdown();
      await adapter.onDisconnect();

      expect(ws.close).toHaveBeenCalledWith(1001, 'controller shutting down');
      expect(registry.deregisterAgentComponents).not.toHaveBeenCalled();
      expect(manager.removeAgent).not.toHaveBeenCalled();
      expect(emitAgentDisconnected).not.toHaveBeenCalled();
    });
  });
});

describe('EdgeAgentAdapter — pending state frame budget', () => {
  function blockComponentSync(client: unknown) {
    let finish: (() => void) | undefined;
    (
      client as { handleComponentSync: ReturnType<typeof vi.fn> }
    ).handleComponentSync.mockImplementationOnce(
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

  async function settle() {
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }
  }

  test('a peer that floods ordered frames behind a slow handler is cut off at the frame limit', async () => {
    const { adapter, ws, client } = createAdapter(undefined, {
      stateFrameBudget: { maxFrames: 3 },
    });
    adapter.activate();
    const blocked = blockComponentSync(client);
    const handleEvent = (client as unknown as { handleEvent: ReturnType<typeof vi.fn> })
      .handleEvent;

    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(blocked.started()).toBe(true));
    sendFrame(ws, 'dd:container_added', { container: { id: 'a' } });
    sendFrame(ws, 'dd:container_added', { container: { id: 'b' } });
    // The in-flight sync plus two queued frames fill the limit of three; the next is refused.
    sendFrame(ws, 'dd:container_added', { container: { id: 'c' } });

    expect(ws.close).toHaveBeenCalledWith(1008, 'state-queue-overflow');
    expect(JSON.parse(ws.sentMessages.at(-1) as string)).toMatchObject({
      type: 'error',
      data: { code: 'state-queue-overflow' },
    });

    blocked.finish();
    await settle();
    expect(handleEvent).not.toHaveBeenCalled();
  });

  test('a peer that floods ordered frames is cut off at the byte limit', async () => {
    const { adapter, ws, client } = createAdapter(undefined, {
      stateFrameBudget: { maxBytes: 1024 },
    });
    adapter.activate();
    const blocked = blockComponentSync(client);

    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(blocked.started()).toBe(true));
    sendFrame(ws, 'dd:container_sync', { containers: [{ id: 'x'.repeat(2048) }] });

    expect(ws.close).toHaveBeenCalledWith(1008, 'state-queue-overflow');
    blocked.finish();
    await settle();
    expect(
      (client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> }).handleContainerSync,
    ).not.toHaveBeenCalled();
  });

  test('the byte limit counts binary frames the same as text frames', async () => {
    const { adapter, ws, client } = createAdapter(undefined, {
      stateFrameBudget: { maxBytes: 1024 },
    });
    adapter.activate();
    const blocked = blockComponentSync(client);
    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(blocked.started()).toBe(true));
    ws.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'dd:container_added',
          data: { container: { id: 'y'.repeat(2048) } },
        }),
      ),
    );
    expect(ws.close).toHaveBeenCalledWith(1008, 'state-queue-overflow');
    blocked.finish();
    await settle();
  });

  test('one peer over the shared budget does not stop an unrelated peer being served', async () => {
    const shared = { maxGlobalBytes: 4096 };
    const hostile = createAdapter(undefined, { stateFrameBudget: shared });
    const polite = createAdapter({ agentId: 'other' }, { stateFrameBudget: shared });
    hostile.adapter.activate();
    polite.adapter.activate();
    const blocked = blockComponentSync(hostile.client);
    sendFrame(hostile.ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(blocked.started()).toBe(true));
    sendFrame(hostile.ws, 'dd:container_sync', { containers: [{ id: 'z'.repeat(3000) }] });
    expect(hostile.ws.close).not.toHaveBeenCalled();
    sendFrame(hostile.ws, 'dd:container_sync', { containers: [{ id: 'z'.repeat(3000) }] });
    expect(hostile.ws.close).toHaveBeenCalledWith(1008, 'state-queue-overflow');

    sendFrame(polite.ws, 'dd:container_sync', { containers: [{ id: 'ok' }] });
    await vi.waitFor(() =>
      expect(
        (polite.client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> })
          .handleContainerSync,
      ).toHaveBeenCalledOnce(),
    );
    expect(polite.ws.close).not.toHaveBeenCalled();
    blocked.finish();
    await settle();
  });

  test('a shared-budget overflow evicts the heaviest holder, not the peer whose frame crossed it', async () => {
    const shared = { maxBytes: 4096, maxGlobalBytes: 9000 };
    const hostiles = ['a', 'b', 'c'].map((agentId) =>
      createAdapter({ agentId: `hostile-${agentId}` }, { stateFrameBudget: shared }),
    );
    for (const hostile of hostiles) {
      hostile.adapter.activate();
      const blocked = blockComponentSync(hostile.client);
      sendFrame(hostile.ws, 'dd:component_sync', { watchers: [], triggers: [] });
      await vi.waitFor(() => expect(blocked.started()).toBe(true));
      // Each hostile stays under its own cap but together they fill the shared budget.
      sendFrame(hostile.ws, 'dd:container_sync', { containers: [{ id: 'h'.repeat(2800) }] });
      expect(hostile.ws.close).not.toHaveBeenCalled();
    }
    const polite = createAdapter({ agentId: 'polite' }, { stateFrameBudget: shared });
    polite.adapter.activate();

    sendFrame(polite.ws, 'dd:container_sync', { containers: [{ id: 'p'.repeat(1000) }] });

    expect(polite.ws.close).not.toHaveBeenCalled();
    expect(
      hostiles.filter((hostile) => vi.mocked(hostile.ws.close).mock.calls.length > 0),
    ).toHaveLength(1);
    await vi.waitFor(() =>
      expect(
        (polite.client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> })
          .handleContainerSync,
      ).toHaveBeenCalledOnce(),
    );
    for (const hostile of hostiles) {
      await hostile.adapter.onDisconnect();
    }
    await polite.adapter.onDisconnect();
  });

  test('the peer that crosses the shared budget is cut off when it is itself the heaviest holder', async () => {
    const shared = { maxGlobalBytes: 6000 };
    const light = createAdapter({ agentId: 'light' }, { stateFrameBudget: shared });
    const heavy = createAdapter({ agentId: 'heavy' }, { stateFrameBudget: shared });
    light.adapter.activate();
    heavy.adapter.activate();
    const blockedLight = blockComponentSync(light.client);
    const blockedHeavy = blockComponentSync(heavy.client);
    sendFrame(light.ws, 'dd:component_sync', { watchers: [], triggers: [] });
    sendFrame(heavy.ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(blockedLight.started() && blockedHeavy.started()).toBe(true));
    sendFrame(light.ws, 'dd:container_sync', { containers: [{ id: 'l'.repeat(500) }] });
    sendFrame(heavy.ws, 'dd:container_sync', { containers: [{ id: 'h'.repeat(3000) }] });

    sendFrame(heavy.ws, 'dd:container_sync', { containers: [{ id: 'h'.repeat(3000) }] });

    expect(heavy.ws.close).toHaveBeenCalledWith(1008, 'state-queue-overflow');
    expect(light.ws.close).not.toHaveBeenCalled();
    blockedLight.finish();
    blockedHeavy.finish();
    await settle();
    await light.adapter.onDisconnect();
  });

  test('the default frame limit tolerates a restart burst of hundreds of queued frames', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();
    const blocked = blockComponentSync(client);
    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(blocked.started()).toBe(true));
    for (let i = 0; i < 1000; i += 1) {
      sendFrame(ws, 'dd:container_updated', { container: { id: `c${i}` } });
    }
    expect(ws.close).not.toHaveBeenCalled();
    expect(DEFAULT_STATE_FRAME_BUDGET.maxFrames).toBeGreaterThanOrEqual(4096);
    blocked.finish();
    const handleEvent = (client as unknown as { handleEvent: ReturnType<typeof vi.fn> })
      .handleEvent;
    await vi.waitFor(() => expect(handleEvent).toHaveBeenCalledTimes(1000));
    await adapter.onDisconnect();
  });

  test('queued frames retain raw bytes, not parsed objects, and are parsed when they reach the head', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();
    const blocked = blockComponentSync(client);
    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(blocked.started()).toBe(true));
    sendFrame(ws, 'dd:container_sync', { containers: [{ id: 'queued' }] });

    const held = [
      ...(adapter as unknown as { pendingStateFrames: Set<Record<string, unknown>> })
        .pendingStateFrames,
    ];
    expect(held).toHaveLength(2);
    for (const entry of held) {
      expect(entry).not.toHaveProperty('data');
    }
    // The head frame is in flight and has dropped its raw copy; the queued one still holds raw bytes.
    expect(held[0].raw).toBeUndefined();
    expect(typeof held[1].raw === 'string' || Buffer.isBuffer(held[1].raw)).toBe(true);

    blocked.finish();
    const containerSync = (client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> })
      .handleContainerSync;
    await vi.waitFor(() => expect(containerSync).toHaveBeenCalledWith([{ id: 'queued' }]));
    await adapter.onDisconnect();
  });

  test('a queued frame owns exactly its counted bytes instead of pinning the socket read it arrived in', async () => {
    const { adapter, ws, client } = createAdapter();
    adapter.activate();
    const blocked = blockComponentSync(client);
    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(blocked.started()).toBe(true));

    // ws hands out a view into the (up to 64 KiB) socket read the frame arrived in.
    const frame = Buffer.from(
      JSON.stringify({ type: 'dd:container_removed', data: { id: 'queued' } }),
    );
    const socketRead = Buffer.alloc(64 * 1024);
    frame.copy(socketRead, 1024);
    const view = socketRead.subarray(1024, 1024 + frame.byteLength);
    expect(view.buffer.byteLength).toBe(64 * 1024);
    ws.emit('message', view);

    const held = [
      ...(adapter as unknown as { pendingStateFrames: Set<Record<string, unknown>> })
        .pendingStateFrames,
    ];
    expect(held).toHaveLength(2);
    const queued = held[1].raw as Buffer;
    expect(Buffer.isBuffer(queued)).toBe(true);
    expect(queued.buffer).not.toBe(socketRead.buffer);
    expect(queued.buffer.byteLength).toBe(queued.byteLength);
    expect(queued.byteLength).toBe(held[1].bytes);

    // Mutating the original read must not change what the FIFO later parses.
    socketRead.fill(0);
    blocked.finish();
    const handleEvent = (client as unknown as { handleEvent: ReturnType<typeof vi.fn> })
      .handleEvent;
    await vi.waitFor(() => expect(handleEvent).toHaveBeenCalledTimes(1));
    await adapter.onDisconnect();
  });

  test('a queued frame does not keep its parsed payload alive while it waits', async () => {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const { adapter, ws, client } = createAdapter();
    adapter.activate();
    const blocked = blockComponentSync(client);
    sendFrame(ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(blocked.started()).toBe(true));

    const parsedRefs: WeakRef<object>[] = [];
    const realParse = JSON.parse;
    JSON.parse = ((text: string, reviver?: (k: string, v: unknown) => unknown) => {
      const value = realParse(text, reviver);
      if (value && typeof value === 'object') {
        parsedRefs.push(new WeakRef(value));
      }
      return value;
    }) as typeof JSON.parse;
    try {
      sendFrame(ws, 'dd:container_sync', { containers: [{ id: 'queued' }] });
    } finally {
      JSON.parse = realParse;
    }
    expect(parsedRefs.length).toBeGreaterThan(0);

    // WeakRef targets live until the end of the current job, so collect after a macrotask.
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    expect(parsedRefs.map((ref) => ref.deref())).toEqual(parsedRefs.map(() => undefined));

    blocked.finish();
    const containerSync = (client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> })
      .handleContainerSync;
    await vi.waitFor(() => expect(containerSync).toHaveBeenCalledWith([{ id: 'queued' }]));
    await adapter.onDisconnect();
  });

  test('drained frames release their budget so a steady peer is never cut off', async () => {
    const { adapter, ws, client } = createAdapter(undefined, {
      stateFrameBudget: { maxFrames: 2 },
    });
    adapter.activate();
    const containerSync = (client as unknown as { handleContainerSync: ReturnType<typeof vi.fn> })
      .handleContainerSync;
    for (let i = 0; i < 6; i += 1) {
      sendFrame(ws, 'dd:container_sync', { containers: [] });
      await vi.waitFor(() => expect(containerSync).toHaveBeenCalledTimes(i + 1));
    }
    expect(ws.close).not.toHaveBeenCalled();
  });

  test('a disconnect releases the pending budget held by queued frames', async () => {
    const shared = { maxGlobalBytes: 4096 };
    const first = createAdapter(undefined, { stateFrameBudget: shared });
    first.adapter.activate();
    const blocked = blockComponentSync(first.client);
    sendFrame(first.ws, 'dd:component_sync', { watchers: [], triggers: [] });
    await vi.waitFor(() => expect(blocked.started()).toBe(true));
    sendFrame(first.ws, 'dd:container_sync', { containers: [{ id: 'q'.repeat(3000) }] });
    await first.adapter.onDisconnect();

    // The queued 3 KB frame is released at disconnect, not when the slow handler finishes.
    const second = createAdapter({ agentId: 'second' }, { stateFrameBudget: shared });
    second.adapter.activate();
    sendFrame(second.ws, 'dd:container_sync', { containers: [{ id: 'r'.repeat(3000) }] });
    expect(second.ws.close).not.toHaveBeenCalled();
    blocked.finish();
    await settle();
  });
});

describe('EdgeAgentAdapter — in-flight cross-host operations (COMM-219 S3)', () => {
  beforeEach(() => {
    vi.mocked(updateOperationStore.markOperationTerminal).mockClear();
    vi.mocked(updateOperationStore.getOperationById).mockReturnValue({
      id: 'op-db',
      status: 'in-progress',
    } as never);
  });

  test('a disconnect fails the operation the controller is waiting on with agent-disconnected', async () => {
    const { adapter, client } = createAdapter();
    adapter.activate();
    const untrack = trackInFlightRemoteOperation(client.name, 'op-db');

    await adapter.onDisconnect();
    untrack();

    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
      'op-db',
      expect.objectContaining({
        status: 'failed',
        phase: 'failed',
        lastError: expect.stringContaining(AGENT_DISCONNECTED_REASON),
      }),
    );
  });

  test('an old adapter disconnecting after a newer one registered leaves the operations alone', async () => {
    const stale = createAdapter();
    stale.adapter.activate();
    const newer = createAdapter();
    newer.adapter.activate();
    const untrack = trackInFlightRemoteOperation(stale.client.name, 'op-db');
    vi.mocked(updateOperationStore.markOperationTerminal).mockClear();

    await stale.adapter.onDisconnect();

    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();

    await newer.adapter.onDisconnect();
    untrack();
    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledTimes(1);
  });

  test('a controller shutdown leaves the waited operation alone', async () => {
    const { adapter, client } = createAdapter();
    adapter.activate();
    const untrack = trackInFlightRemoteOperation(client.name, 'op-db');

    adapter.shutdown();
    await adapter.onDisconnect();
    untrack();

    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
  });
});
