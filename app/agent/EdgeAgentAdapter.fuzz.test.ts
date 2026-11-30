import { fc, test as fcTest } from '@fast-check/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })),
  },
}));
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

import { EdgeAgentAdapter, type WebSocketLike } from './EdgeAgentAdapter.js';

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

const FRAME_TYPES = [
  'dd:container_sync',
  'dd:component_sync',
  'metrics',
  'ping',
  'pong',
  'dd:watch_response',
  'dd:watch_container_response',
  'dd:trigger_response',
  'dd:container_log_response',
  'dd:container_log_chunk',
  'dd:container_log_end',
  'dd:container_log_error',
  'dd:container_delete_response',
  'response',
  'stream',
  'stream_end',
  'error',
  'exec_ready',
  'exec_output',
  'exec_end',
  'dd:container_added',
  'dd:container_updated',
  'dd:container_event',
  'dd:container_removed',
];

function createWs(): WebSocketLike {
  return { send: vi.fn(), close: vi.fn(), on: vi.fn(), off: vi.fn() };
}

/** An AgentClient stand-in where every method the adapter might call is an async no-op. */
function createClient() {
  const members: Record<string | symbol, unknown> = {
    name: 'portwing-edge-fuzz',
    config: { host: 'http://edge-agent-placeholder', port: 0, secret: '' },
    isConnected: false,
    info: {},
  };
  return new Proxy(members, {
    get(target, property) {
      if (!(property in target)) {
        target[property] = vi.fn().mockResolvedValue(undefined);
      }
      return target[property];
    },
    set(target, property, value) {
      target[property] = value;
      return true;
    },
  });
}

type AdapterInternals = {
  onMessage(raw: unknown): Promise<void>;
  execSessions: Map<string, { outputHandler?: (data: Buffer) => void; close: () => void }>;
  pendingRequests: Map<string, unknown>;
};

const adapters: EdgeAgentAdapter[] = [];

function createAdapter() {
  const ws = createWs();
  const adapter = new EdgeAgentAdapter(createClient() as never, ws);
  adapters.push(adapter);
  return { adapter, internals: adapter as unknown as AdapterInternals, ws };
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    await adapter.onDisconnect();
  }
});

const frameData = fc.oneof(
  fc.jsonValue(),
  fc.dictionary(fc.string({ maxLength: 12 }), fc.jsonValue()),
);

describe('Portwing frame decoding fuzz tests', () => {
  it('ignores a frame that is not JSON', async () => {
    const { internals } = createAdapter();
    await expect(internals.onMessage('not json')).resolves.toBeUndefined();
  });

  fcTest.prop([fc.anything()])('onMessage resolves for any raw websocket payload', async (raw) => {
    const { internals } = createAdapter();
    await internals.onMessage(raw);
  });

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 300 })])(
    'onMessage resolves for any text payload',
    async (text) => {
      const { internals } = createAdapter();
      await internals.onMessage(text);
    },
  );

  fcTest.prop([fc.oneof(fc.constantFrom(...FRAME_TYPES), fc.string({ maxLength: 20 })), frameData])(
    'onMessage resolves for any frame type carrying any JSON body',
    async (type, data) => {
      const { internals } = createAdapter();
      await internals.onMessage(JSON.stringify({ type, data }));
    },
  );

  fcTest.prop([
    fc.constantFrom(...FRAME_TYPES),
    fc.dictionary(
      fc.constantFrom(
        'containers',
        'components',
        'container',
        'id',
        'name',
        'requestId',
        'containerId',
        'execId',
        'data',
        'status',
        'body',
        'bodyBase64',
        'headers',
        'message',
        'code',
        'reason',
        'logs',
        'timestamp',
        'cpu',
        'memory',
      ),
      fc.jsonValue(),
      { maxKeys: 6 },
    ),
  ])(
    'onMessage resolves for frames whose bodies use the keys the handlers read',
    async (type, data) => {
      const { internals } = createAdapter();
      await internals.onMessage(JSON.stringify({ type, data }));
    },
  );

  fcTest.prop([fc.constantFrom('__proto__', 'constructor', 'prototype')])(
    'hostile envelope keys do not pollute Object.prototype',
    async (key) => {
      const { internals } = createAdapter();
      for (const type of FRAME_TYPES) {
        await internals.onMessage(
          `{"type":${JSON.stringify(type)},"data":{"${key}":{"polluted":true},"containers":[{"${key}":{"polluted":true}}]}}`,
        );
      }
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    },
  );

  fcTest.prop([
    fc.uint8Array({ minLength: 1, maxLength: 512 }),
    fc.stringMatching(/^[a-z0-9-]{1,12}$/),
  ])('exec_output frames round-trip arbitrary bytes through base64', async (bytes, execId) => {
    const { internals } = createAdapter();
    const received: Buffer[] = [];
    internals.execSessions.set(execId, {
      outputHandler: (chunk) => received.push(chunk),
      close: vi.fn(),
    });
    await internals.onMessage(
      JSON.stringify({
        type: 'exec_output',
        data: { execId, data: Buffer.from(bytes).toString('base64') },
      }),
    );
    expect(received).toHaveLength(1);
    expect([...received[0]]).toEqual([...bytes]);
  });

  fcTest.prop([fc.string({ maxLength: 200 }), fc.stringMatching(/^[a-z0-9-]{1,12}$/)])(
    'exec_output frames with arbitrary base64 text never throw and never decode to a non-buffer',
    async (data, execId) => {
      const { internals } = createAdapter();
      const received: unknown[] = [];
      internals.execSessions.set(execId, {
        outputHandler: (chunk) => received.push(chunk),
        close: vi.fn(),
      });
      await internals.onMessage(JSON.stringify({ type: 'exec_output', data: { execId, data } }));
      for (const chunk of received) {
        expect(Buffer.isBuffer(chunk)).toBe(true);
      }
    },
  );

  fcTest.prop([fc.jsonValue()])('a frame arriving after teardown is ignored', async (data) => {
    const { adapter, internals, ws } = createAdapter();
    await adapter.onDisconnect();
    vi.mocked(ws.send).mockClear();
    await internals.onMessage(JSON.stringify({ type: 'ping', data }));
    expect(ws.send).not.toHaveBeenCalled();
  });
});
