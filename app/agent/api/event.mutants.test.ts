import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as event from '../../event/index.js';
import * as registry from '../../registry/index.js';
import * as storeContainer from '../../store/container.js';
import * as eventApi from './event.js';

const { mockLogInfo, mockLogWarn, mockLoggerChild } = vi.hoisted(() => ({
  mockLogInfo: vi.fn(),
  mockLogWarn: vi.fn(),
  mockLoggerChild: vi.fn(),
}));

vi.mock('../../log/index.js', () => ({
  default: {
    child: mockLoggerChild.mockReturnValue({
      info: mockLogInfo,
      warn: mockLogWarn,
      error: vi.fn(),
      debug: vi.fn(),
    }),
  },
}));

vi.mock('../../event/index.js', () => ({
  registerContainerAdded: vi.fn(),
  registerContainerUpdated: vi.fn(),
  registerContainerRemoved: vi.fn(),
  registerWatcherSnapshot: vi.fn(),
  registerContainerUpdateApplied: vi.fn(),
  registerContainerUpdateFailed: vi.fn(),
  registerUpdateOperationChanged: vi.fn(),
  registerBatchUpdateCompleted: vi.fn(),
  registerSecurityAlert: vi.fn(),
  registerContainerStateAlert: vi.fn(),
  registerSecurityScanCycleComplete: vi.fn(),
}));

vi.mock('../../configuration/index.js', () => ({
  getVersion: vi.fn().mockReturnValue('1.0.0'),
  getLogLevel: vi.fn().mockReturnValue('info'),
}));

vi.mock('../../registry/index.js', () => ({
  getState: vi.fn().mockReturnValue({
    watcher: {
      'docker:local': { configuration: { cron: '0 */6 * * *' } },
    },
  }),
}));

vi.mock('node:os', () => ({
  default: {
    platform: vi.fn(() => 'linux'),
    release: vi.fn(() => '6.8.0'),
    arch: vi.fn(() => 'x64'),
    cpus: vi.fn(() => new Array(8).fill({ model: 'cpu' })),
    totalmem: vi.fn(() => 16 * 1024 * 1024 * 1024),
  },
}));

vi.mock('../../store/container.js', () => ({
  getContainers: vi.fn(() => []),
  getContainersForStats: vi.fn(() => [
    { id: 'c1', status: 'running', image: { id: 'img-1' } },
    { id: 'c2', status: 'exited', image: { id: 'img-2' } },
  ]),
  getContainerRaw: vi.fn(),
}));

// Captured at module load: later vi.clearAllMocks() calls must not erase it.
const loggerChildCalls = mockLoggerChild.mock.calls.map((call) => call[0]);

const MAX_PENDING_SSE_BYTES = 256 * 1024;

type Listener = () => void;

function connect(options: { res?: Record<string, unknown>; req?: Record<string, unknown> } = {}) {
  const reqListeners: Record<string, Listener> = {};
  const resListeners: Record<string, Listener> = {};
  const req = {
    ip: '127.0.0.1',
    on: vi.fn((name: string, listener: Listener) => {
      reqListeners[name] = listener;
    }),
    off: vi.fn(),
    ...options.req,
  };
  const res = {
    writeHead: vi.fn(),
    write: vi.fn(() => true),
    once: vi.fn((name: string, listener: Listener) => {
      resListeners[name] = listener;
    }),
    off: vi.fn((name: string, listener: Listener) => {
      if (resListeners[name] === listener) {
        delete resListeners[name];
      }
    }),
    destroy: vi.fn(),
    ...options.res,
  };
  const accepted = eventApi.subscribeEvents(req as never, res as never);
  return { req, res, accepted, reqListeners, resListeners };
}

function handlerFor(register: unknown) {
  const mock = vi.mocked(register as (listener: (...args: unknown[]) => void) => void);
  return mock.mock.calls.at(-1)?.[0] as (...args: unknown[]) => void;
}

function parseWrite(write: { mock: { calls: unknown[][] } }, index = -1) {
  const raw = write.mock.calls.at(index)?.[0] as string;
  expect(raw.startsWith('data: ')).toBe(true);
  expect(raw.endsWith('\n\n')).toBe(true);
  return JSON.parse(raw.slice('data: '.length));
}

const OPERATION_EVENT_OVERHEAD = Buffer.byteLength(
  `data: ${JSON.stringify({ type: 'dd:update-operation-changed', data: '' })}\n\n`,
);

function operationPayloadOfBytes(totalBytes: number) {
  return 'x'.repeat(totalBytes - OPERATION_EVENT_OVERHEAD);
}

describe('agent API event mutation hardening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    eventApi._resetAgentEventStateForTests();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    vi.spyOn(process, 'uptime').mockReturnValue(1234);
    eventApi.initEvents();
  });

  afterEach(() => {
    eventApi._resetAgentEventStateForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('the module logger is scoped to the agent event API component', () => {
    expect(loggerChildCalls).toEqual([{ component: 'agent-api-event' }]);
  });

  describe('client ids', () => {
    function overflowClient(res: ReturnType<typeof connect>['res']) {
      res.write.mockReturnValue(false);
      handlerFor(event.registerUpdateOperationChanged)('first');
      handlerFor(event.registerUpdateOperationChanged)(
        operationPayloadOfBytes(MAX_PENDING_SSE_BYTES + 1),
      );
    }

    test('ids start at 1 and increase per client', () => {
      connect();
      const second = connect();
      overflowClient(second.res);
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Controller SSE client 2 exceeded its pending event limit.',
      );
    });

    test('the id counter wraps to 1 at Number.MAX_SAFE_INTEGER', () => {
      eventApi._setNextSseClientIdForTests(Number.MAX_SAFE_INTEGER);
      const client = connect();
      overflowClient(client.res);
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Controller SSE client 1 exceeded its pending event limit.',
      );
    });

    test('the test seam sets the next id', () => {
      eventApi._setNextSseClientIdForTests(41);
      const client = connect();
      overflowClient(client.res);
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Controller SSE client 42 exceeded its pending event limit.',
      );
    });
  });

  describe('connection limit and cleanup', () => {
    test('the sixth client is refused with a log line and the first five are kept', () => {
      const clients = Array.from({ length: eventApi.AGENT_SSE_CONNECTION_LIMIT }, () => connect());
      expect(clients.every((client) => client.accepted)).toBe(true);

      const refused = connect();
      expect(refused.accepted).toBe(false);
      expect(refused.res.writeHead).not.toHaveBeenCalled();
      expect(mockLogWarn).toHaveBeenCalledWith('Controller SSE connection limit reached (5).');
    });

    test('a disconnect frees a slot and the closed client stops receiving events', () => {
      const clients = Array.from({ length: eventApi.AGENT_SSE_CONNECTION_LIMIT }, () => connect());
      expect(connect().accepted).toBe(false);

      clients[0].reqListeners.close();
      expect(mockLogInfo).toHaveBeenCalledWith(
        'Controller drydock with ip 127.0.0.1 disconnected.',
      );

      clients[0].res.write.mockClear();
      clients[1].res.write.mockClear();
      handlerFor(event.registerUpdateOperationChanged)({ id: 'op' });
      expect(clients[0].res.write).not.toHaveBeenCalled();
      expect(clients[1].res.write).toHaveBeenCalledTimes(1);

      expect(connect().accepted).toBe(true);
    });

    test('a client disconnect detaches the listener but does not destroy the response', () => {
      const client = connect();
      client.reqListeners.close();
      expect(client.req.off).toHaveBeenCalledTimes(1);
      expect(client.req.off).toHaveBeenCalledWith('close', client.reqListeners.close);
      expect(client.res.destroy).not.toHaveBeenCalled();
      expect(client.res.off).not.toHaveBeenCalled();
    });

    test('closing twice cleans up once', () => {
      const client = connect();
      client.reqListeners.close();
      client.reqListeners.close();
      expect(client.req.off).toHaveBeenCalledTimes(1);
    });

    test('a client closed after its pending buffer overflowed is not cleaned up again', () => {
      const client = connect();
      client.res.write.mockReturnValue(false);
      handlerFor(event.registerUpdateOperationChanged)('first');
      handlerFor(event.registerUpdateOperationChanged)(
        operationPayloadOfBytes(MAX_PENDING_SSE_BYTES + 1),
      );
      expect(client.res.destroy).toHaveBeenCalledTimes(1);
      expect(client.req.off).toHaveBeenCalledTimes(1);

      client.reqListeners.close();
      expect(client.req.off).toHaveBeenCalledTimes(1);
      expect(client.res.destroy).toHaveBeenCalledTimes(1);
    });

    test('a backpressured client detaches its drain handler on close', () => {
      const client = connect();
      client.res.write.mockReturnValue(false);
      handlerFor(event.registerUpdateOperationChanged)('first');
      expect(client.res.once).toHaveBeenCalledWith('drain', expect.any(Function));
      const drain = client.resListeners.drain;

      client.reqListeners.close();
      expect(client.res.off).toHaveBeenCalledWith('drain', drain);
    });

    test('responses without once, off or destroy are tolerated', () => {
      const bare = {
        writeHead: vi.fn(),
        write: vi.fn(() => false),
      };
      const client = connect({
        res: { ...bare, once: undefined, off: undefined, destroy: undefined },
        req: { off: undefined },
      });
      expect(() => {
        handlerFor(event.registerUpdateOperationChanged)('first');
        handlerFor(event.registerUpdateOperationChanged)(
          operationPayloadOfBytes(MAX_PENDING_SSE_BYTES + 1),
        );
      }).not.toThrow();
      expect(client.accepted).toBe(true);
    });

    test('a response with once but no off is tolerated when the client closes while backpressured', () => {
      const client = connect({ res: { off: undefined } });
      client.res.write.mockReturnValue(false);
      handlerFor(event.registerUpdateOperationChanged)('first');
      expect(() => client.reqListeners.close()).not.toThrow();
    });
  });

  describe('backpressure', () => {
    test('queued payloads flush in order on drain and the stream resumes', () => {
      const client = connect();
      client.res.write.mockClear();
      client.res.write.mockReturnValueOnce(false);
      const send = handlerFor(event.registerUpdateOperationChanged);
      send('A');
      send('B');
      send('C');
      expect(client.res.write).toHaveBeenCalledTimes(1);

      client.res.write.mockReturnValue(true);
      client.resListeners.drain();
      expect(
        client.res.write.mock.calls.map((call) => JSON.parse(String(call[0]).slice(6)).data),
      ).toEqual(['A', 'B', 'C']);

      send('D');
      expect(client.res.write).toHaveBeenCalledTimes(4);
    });

    test('a flush that hits backpressure again stays backpressured and keeps order', () => {
      const client = connect();
      client.res.write.mockClear();
      const send = handlerFor(event.registerUpdateOperationChanged);
      const sentData = () =>
        client.res.write.mock.calls.map((call) => JSON.parse(String(call[0]).slice(6)).data);

      client.res.write.mockReturnValueOnce(false);
      send('A');
      send('B');
      send('C');
      send('D');

      client.res.write.mockReturnValueOnce(true).mockReturnValueOnce(false);
      client.resListeners.drain();
      expect(sentData()).toEqual(['A', 'B', 'C']);

      send('E');
      expect(sentData()).toEqual(['A', 'B', 'C']);

      client.res.write.mockReturnValue(true);
      client.resListeners.drain();
      expect(sentData()).toEqual(['A', 'B', 'C', 'D', 'E']);
    });

    test('a client that closes in the middle of a backlog flush is sent nothing more', () => {
      const client = connect();
      client.res.write.mockClear();
      client.res.write.mockReturnValueOnce(false);
      const send = handlerFor(event.registerUpdateOperationChanged);
      send('A');
      send('B');
      send('C');

      client.res.write.mockImplementationOnce(() => {
        client.reqListeners.close();
        return true;
      });
      client.resListeners.drain();
      expect(client.res.write).toHaveBeenCalledTimes(2);
    });

    test('heartbeats are not queued behind a backpressured client', () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const client = connect();
      client.res.write.mockClear();
      client.res.write.mockReturnValueOnce(false);
      handlerFor(event.registerUpdateOperationChanged)('A');
      client.res.write.mockClear();

      vi.advanceTimersByTime(eventApi.AGENT_SSE_HEARTBEAT_INTERVAL_MS * 3);
      client.res.write.mockReturnValue(true);
      client.resListeners.drain();
      expect(client.res.write).not.toHaveBeenCalled();

      vi.advanceTimersByTime(eventApi.AGENT_SSE_HEARTBEAT_INTERVAL_MS);
      expect(client.res.write).toHaveBeenCalledWith(': heartbeat\n\n');
    });

    test('the pending buffer may reach exactly 256 KiB and is dropped one byte beyond', () => {
      const client = connect();
      client.res.write.mockClear();
      const send = handlerFor(event.registerUpdateOperationChanged);
      client.res.write.mockReturnValueOnce(false);
      send('first');

      const firstQueued = 100_000;
      send(operationPayloadOfBytes(firstQueued));
      send(operationPayloadOfBytes(MAX_PENDING_SSE_BYTES - firstQueued));
      expect(client.res.destroy).not.toHaveBeenCalled();
      expect(mockLogWarn).not.toHaveBeenCalled();

      send('x');
      expect(client.res.destroy).toHaveBeenCalledTimes(1);
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Controller SSE client 1 exceeded its pending event limit.',
      );
    });
  });

  describe('initial replay', () => {
    function snapshotWithPad(padLength: number) {
      return {
        watcher: { type: 'docker', name: 'local', pad: 'p'.repeat(padLength) },
        containers: [],
      };
    }

    test('the ack plus replay may be exactly 256 KiB; one byte more sends the ack alone', () => {
      handlerFor(event.registerWatcherSnapshot)(snapshotWithPad(0));
      const probe = connect();
      const baseline = Buffer.byteLength(probe.res.write.mock.calls[0][0] as string);

      handlerFor(event.registerWatcherSnapshot)(snapshotWithPad(MAX_PENDING_SSE_BYTES - baseline));
      const exact = connect();
      const exactPayload = exact.res.write.mock.calls[0][0] as string;
      expect(Buffer.byteLength(exactPayload)).toBe(MAX_PENDING_SSE_BYTES);
      expect(exactPayload).toContain('dd:watcher-snapshot');
      expect(mockLogWarn).not.toHaveBeenCalled();

      handlerFor(event.registerWatcherSnapshot)(
        snapshotWithPad(MAX_PENDING_SSE_BYTES - baseline + 1),
      );
      const over = connect();
      expect(over.res.write).toHaveBeenCalledTimes(1);
      const overPayload = over.res.write.mock.calls[0][0] as string;
      expect(overPayload).toContain('dd:ack');
      expect(overPayload).not.toContain('dd:watcher-snapshot');
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Controller SSE client 3 exceeded its initial replay limit; sending ack.',
      );
      expect(over.accepted).toBe(true);
    });

    test('the response head is an SSE stream and the ack carries the agent identity', () => {
      const client = connect();
      expect(client.res.writeHead).toHaveBeenCalledWith(200, {
        'Content-Type': 'text/event-stream',
        Connection: 'keep-alive',
        'Cache-Control': 'no-cache',
      });
      expect(mockLogInfo).toHaveBeenCalledWith('Controller drydock with ip 127.0.0.1 connected.');
      const ack = parseWrite(client.res.write, 0);
      expect(ack.type).toBe('dd:ack');
      expect(ack.data).toMatchObject({
        version: '1.0.0',
        os: 'linux',
        arch: 'x64',
        cpus: 8,
        memoryGb: 16,
        uptimeSeconds: 1234,
        logLevel: 'info',
        pollInterval: '0 */6 * * *',
        containers: { total: 2, running: 1, stopped: 1 },
        images: 2,
      });
    });

    test('the poll interval comes from the first watcher, by sorted id, with a cron string', () => {
      vi.mocked(registry.getState).mockReturnValueOnce({
        watcher: {
          'docker:z': { configuration: { cron: '0 0 * * *' } },
          'docker:b': { configuration: { cron: '*/5 * * * *' } },
          'docker:a': { configuration: { cron: '' } },
          'docker:9': { configuration: { cron: 5 } },
          'docker:0': {},
        },
      } as never);
      const client = connect();
      expect(parseWrite(client.res.write, 0).data.pollInterval).toBe('*/5 * * * *');
    });

    test('no pollInterval is advertised when no watcher has a cron string', () => {
      vi.mocked(registry.getState).mockReturnValueOnce({
        watcher: { 'docker:a': { configuration: { cron: '' } } },
      } as never);
      const client = connect();
      expect(parseWrite(client.res.write, 0).data).not.toHaveProperty('pollInterval');
    });
  });

  describe('watcher snapshot caching', () => {
    function replayedSnapshots() {
      const client = connect();
      return (client.res.write.mock.calls[0][0] as string)
        .split('\n\n')
        .filter(Boolean)
        .map((chunk) => JSON.parse(chunk.slice('data: '.length)))
        .filter((message) => message.type === 'dd:watcher-snapshot')
        .map((message) => message.data);
    }

    test('only snapshots with a string type and name are replayed, keyed by type and name', () => {
      const send = handlerFor(event.registerWatcherSnapshot);
      send({ watcher: { type: 'docker', name: 'a' }, containers: [] });
      send({ watcher: { type: 'docker', name: 'b' }, containers: [] });
      send({ watcher: { type: 'docker', name: 'a', rev: 2 }, containers: [] });
      send({ watcher: { type: 'docker' }, containers: [] });
      send({ watcher: { name: 'x' }, containers: [] });
      send({ watcher: { type: '', name: 'x' }, containers: [] });
      send({ watcher: { type: 'docker', name: '' }, containers: [] });
      send({ watcher: { type: 5, name: 'x' }, containers: [] });
      send({ watcher: { type: 'docker', name: 5 }, containers: [] });
      send({ watcher: null, containers: [] });
      send({ containers: [] });
      send(null);
      send('text');

      expect(replayedSnapshots()).toEqual([
        { watcher: { type: 'docker', name: 'a', rev: 2 }, containers: [] },
        { watcher: { type: 'docker', name: 'b' }, containers: [] },
      ]);
    });

    test('a null snapshot payload is forwarded as null without throwing', () => {
      const client = connect();
      client.res.write.mockClear();
      expect(() => handlerFor(event.registerWatcherSnapshot)(null)).not.toThrow();
      expect(parseWrite(client.res.write)).toEqual({ type: 'dd:watcher-snapshot', data: null });
    });

    test('snapshot containers are replaced by their stored raw record when one exists', () => {
      vi.mocked(storeContainer.getContainerRaw).mockReturnValueOnce({
        id: 'c1',
        raw: true,
      } as never);
      const client = connect();
      client.res.write.mockClear();
      handlerFor(event.registerWatcherSnapshot)({
        watcher: { type: 'docker', name: 'a' },
        containers: [{ id: 'c1' }, { id: 'c2' }],
        extra: 'dropped',
      });
      expect(parseWrite(client.res.write).data).toEqual({
        watcher: { type: 'docker', name: 'a' },
        containers: [{ id: 'c1', raw: true }, { id: 'c2' }],
      });
    });
  });

  describe('container lifecycle payloads', () => {
    function emitted(register: unknown, ...args: unknown[]) {
      const client = connect();
      client.res.write.mockClear();
      handlerFor(register)(...args);
      return parseWrite(client.res.write);
    }

    test('details env is reduced to string key/value pairs', () => {
      const message = emitted(event.registerContainerAdded, {
        id: 'c1',
        details: {
          env: [
            null,
            'plain',
            7,
            { key: 'A', value: '1', extra: 'dropped' },
            { key: 'B', value: 2 },
            { key: 3, value: 'x' },
            { key: 'C' },
          ],
          other: 'kept',
        },
      });
      expect(message).toEqual({
        type: 'dd:container-added',
        data: { id: 'c1', details: { env: [{ key: 'A', value: '1' }], other: 'kept' } },
      });
    });

    test('details without an env array pass through untouched', () => {
      const message = emitted(event.registerContainerUpdated, {
        id: 'c1',
        details: { env: 'not-an-array', ports: [1] },
      });
      expect(message.data.details).toEqual({ env: 'not-an-array', ports: [1] });
    });

    test('an array payload is forwarded as an array', () => {
      const message = emitted(event.registerContainerAdded, [1, 2]);
      expect(message.data).toEqual([1, 2]);
    });

    test('removed containers send their id and replacement flag only', () => {
      const message = emitted(event.registerContainerRemoved, { id: 'c1', name: 'dropped' });
      expect(message).toEqual({ type: 'dd:container-removed', data: { id: 'c1' } });
    });

    test('an inventory add or update wraps the sanitised container with its context', () => {
      const added = emitted(
        event.registerContainerAdded,
        { id: 'c1', name: 'web' },
        { reason: 'sync' },
      );
      expect(added).toEqual({
        type: 'dd:inventory-added',
        data: { context: { reason: 'sync' }, container: { id: 'c1', name: 'web' } },
      });
      const updated = emitted(event.registerContainerUpdated, { id: 'c1' }, { reason: 'sync' });
      expect(updated.type).toBe('dd:inventory-updated');
    });

    test('an inventory event wraps the container with its context', () => {
      const message = emitted(
        event.registerContainerRemoved,
        { id: 'c1', replacementExpected: true },
        { reason: 'sync' },
      );
      expect(message).toEqual({
        type: 'dd:inventory-removed',
        data: { context: { reason: 'sync' }, container: { id: 'c1', replacementExpected: true } },
      });
      const notExpected = emitted(
        event.registerContainerRemoved,
        { id: 'c1', replacementExpected: 'yes' },
        { reason: 'sync' },
      );
      expect(notExpected.data.container.replacementExpected).toBe(false);
    });
  });

  describe('update applied payloads', () => {
    function emitted(payload: unknown) {
      const client = connect();
      client.res.write.mockClear();
      handlerFor(event.registerContainerUpdateApplied)(payload);
      return parseWrite(client.res.write);
    }

    test('minimal payload defaults the container id and batch id', () => {
      expect(emitted({ containerName: 'web' })).toEqual({
        type: 'dd:update-applied',
        data: { containerId: '', containerName: 'web', batchId: null },
      });
    });

    test('operation id, dry-run phase and container are included when valid', () => {
      expect(
        emitted({
          operationId: 'op-1',
          containerId: 'c1',
          containerName: 'web',
          batchId: 'b1',
          phase: 'dryrun',
          container: { id: 'c1' },
          secret: 'dropped',
        }).data,
      ).toEqual({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        batchId: 'b1',
        phase: 'dryrun',
        container: { id: 'c1' },
      });
    });

    test('empty operation id, other phases and non-object containers are omitted', () => {
      const data = emitted({
        operationId: '',
        containerId: 'c1',
        containerName: 'web',
        phase: 'apply',
        container: 'web',
      }).data;
      expect(data).toEqual({ containerId: 'c1', containerName: 'web', batchId: null });
      expect(emitted({ containerName: 'web', container: null }).data).not.toHaveProperty(
        'container',
      );
    });

    test('a string payload is forwarded as is', () => {
      expect(emitted('applied').data).toBe('applied');
    });
  });

  describe('update failed payloads', () => {
    function emitted(payload: unknown) {
      const client = connect();
      client.res.write.mockClear();
      handlerFor(event.registerContainerUpdateFailed)(payload);
      return parseWrite(client.res.write);
    }

    test('minimal payload defaults container id, phase and batch id', () => {
      expect(emitted({ containerName: 'web', error: 'boom' }).data).toEqual({
        containerId: '',
        containerName: 'web',
        error: 'boom',
        phase: '',
        batchId: null,
      });
    });

    test('operation id, rollback reason and container are included when valid', () => {
      expect(
        emitted({
          operationId: 'op-1',
          containerId: 'c1',
          containerName: 'web',
          error: 'boom',
          phase: 'pull',
          batchId: 'b1',
          rollbackReason: 'healthcheck',
          container: { id: 'c1' },
          secret: 'dropped',
        }).data,
      ).toEqual({
        operationId: 'op-1',
        containerId: 'c1',
        containerName: 'web',
        error: 'boom',
        phase: 'pull',
        batchId: 'b1',
        rollbackReason: 'healthcheck',
        container: { id: 'c1' },
      });
    });

    test('empty or non-string optional fields are omitted', () => {
      const base = { containerName: 'web', error: 'boom' };
      for (const override of [
        { operationId: '', rollbackReason: '', container: 'web' },
        { operationId: 5, rollbackReason: 5, container: null },
      ]) {
        const data = emitted({ ...base, ...override }).data;
        expect(data).not.toHaveProperty('operationId');
        expect(data).not.toHaveProperty('rollbackReason');
        expect(data).not.toHaveProperty('container');
      }
    });
  });

  describe('container state alert payloads', () => {
    function emitted(payload: unknown) {
      const client = connect();
      client.res.write.mockClear();
      handlerFor(event.registerContainerStateAlert)(payload);
      return parseWrite(client.res.write);
    }

    test('every present field is forwarded, including zero values', () => {
      expect(
        emitted({
          kind: 'die',
          containerName: 'web',
          exitCode: 0,
          reason: 'oom',
          restartCount: 0,
          windowSeconds: 0,
          container: { id: 'c1', name: 'web' },
          secret: 'dropped',
        }),
      ).toEqual({
        type: 'dd:container-state-alert',
        data: {
          kind: 'die',
          containerName: 'web',
          exitCode: 0,
          reason: 'oom',
          restartCount: 0,
          windowSeconds: 0,
          container: { id: 'c1', name: 'web' },
        },
      });
    });

    test('absent fields and non-object containers are omitted', () => {
      for (const container of [undefined, null, 'web']) {
        const data = emitted({ kind: 'die', containerName: 'web', container }).data;
        expect(data).toEqual({ kind: 'die', containerName: 'web' });
        expect(data).not.toHaveProperty('container');
      }
    });

    test('the container is sanitised through its stored record when one exists', () => {
      vi.mocked(storeContainer.getContainerRaw).mockReturnValueOnce({
        id: 'c1',
        raw: true,
      } as never);
      expect(
        emitted({ kind: 'die', containerName: 'web', container: { id: 'c1' } }).data.container,
      ).toEqual({
        id: 'c1',
        raw: true,
      });
    });
  });

  describe('test seams', () => {
    test('resetting detaches clients without destroying their responses', () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const client = connect();
      expect(vi.getTimerCount()).toBe(1);

      eventApi._resetAgentEventStateForTests();
      expect(client.req.off).toHaveBeenCalledWith('close', client.reqListeners.close);
      expect(client.res.destroy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      client.res.write.mockClear();
      handlerFor(event.registerUpdateOperationChanged)('after-reset');
      expect(client.res.write).not.toHaveBeenCalled();
    });

    test('resetting restarts client ids at 1', () => {
      eventApi._setNextSseClientIdForTests(50);
      eventApi._resetAgentEventStateForTests();
      const client = connect();
      client.res.write.mockReturnValue(false);
      handlerFor(event.registerUpdateOperationChanged)('first');
      handlerFor(event.registerUpdateOperationChanged)(
        operationPayloadOfBytes(MAX_PENDING_SSE_BYTES + 1),
      );
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Controller SSE client 1 exceeded its pending event limit.',
      );
    });
  });
});
