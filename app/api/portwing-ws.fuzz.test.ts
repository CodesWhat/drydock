/**
 * The hello frame is read before anything is authenticated. Real Ed25519 keys
 * and real stores; only the transport and the agent registry are faked.
 *
 * Anything called per frame is a plain function. Vitest keeps every vi.fn and
 * its arguments for the whole file, which runs out of memory on a deep run.
 */
import {
  createHash,
  sign as cryptoSign,
  verify as cryptoVerify,
  generateKeyPairSync,
  type KeyObject,
} from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { fc, test as fcTest } from '@fast-check/vitest';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as enrollmentCodes from '../store/agent-enrollment-codes.js';
import * as persistedAgentKeys from '../store/agent-keys.js';
import * as nameBindingsStore from '../store/name-bindings.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import {
  clearNonceCacheForTesting,
  closeAllEdgeSessions,
  createPortwingWsGateway,
  disconnectByKeyId,
  nameBindingsSizeForTesting,
  nonceCacheSizeForTesting,
  unregisterShutdownHandlersForTesting,
} from './portwing-ws.js';

const { adapters } = vi.hoisted(() => ({
  adapters: [] as { activations: number }[],
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
      isLevelEnabled: () => false,
    }),
  },
}));
vi.mock('../store/index.js', () => ({ save: async () => undefined }));
vi.mock('../configuration/index.js', () => ({
  getPortwingAllowInsecureEdgeUrl: () => false,
  getPortwingAllowInsecureEnrollment: () => false,
  getPortwingPollInterval: () => 300,
  getServerConfiguration: () => ({}),
  getVersion: () => '9.9.9-test',
}));
vi.mock('ws', () => ({ WebSocketServer: class {} }));
vi.mock('../agent/AgentClient.js', () => ({
  AgentClient: class {
    info: unknown = {};
    constructor(readonly name: string) {}
  },
}));
vi.mock('../agent/EdgeAgentAdapter.js', () => ({
  EdgeAgentAdapter: class {
    activations = 0;
    activate() {
      this.activations += 1;
    }
    shutdown() {}
    terminate() {}
    constructor() {
      adapters.push(this);
    }
  },
}));
vi.mock('../agent/manager.js', () => ({
  getAgent: () => undefined,
  getAgents: () => [],
  addAgent: () => undefined,
  removeAgent: () => undefined,
}));

const NOW = new Date('2026-06-01T12:00:00.000Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const EMPTY_BODY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const ADDRESS = '203.0.113.5';

/**
 * Every code a hello can be refused with, and the close code that goes with it.
 * internal-error is absent on purpose: no hello may end in it.
 */
const REFUSALS: Record<string, number> = {
  'agent-already-connected': 1008,
  'agent-name-claimed': 1008,
  'bad-nonce': 1008,
  'bad-signature': 1008,
  'ed25519-required': 1008,
  'enroll-code-expired': 1008,
  'enroll-code-invalid': 1008,
  'enroll-code-revoked': 1008,
  'enroll-code-used': 1008,
  'enroll-disabled': 1008,
  'enroll-key-invalid': 1008,
  'enroll-rate-limited': 1008,
  'expected-hello': 1008,
  'invalid-agent-name': 1008,
  'invalid-drydock-compat': 1008,
  'key-name-limit': 1008,
  'no-auth': 1008,
  'parse-error': 1008,
  'protocol-mismatch': 1008,
  'rate-limited': 1008,
  'registry-full': 1008,
  replay: 1008,
  'timestamp-skew': 1008,
  'unknown-key': 1008,
};

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(12);
  const keyId = createHash('sha256').update(raw).digest().subarray(0, 8).toString('hex');
  return { privateKey, publicKey, raw, keyId };
}

const registered = keyPair();
const stranger = keyPair();

const keyStore = {
  getKey: (keyId: string) =>
    keyId === registered.keyId
      ? {
          keyId,
          pubkey: registered.raw.toString('base64'),
          label: 'fuzz',
          createdAt: NOW.toISOString(),
          revokedAt: null,
        }
      : null,
  confirmRotationKey: () => undefined,
  addKey: () => undefined,
};

function canonical(timestamp: unknown, nonce: unknown): Buffer {
  return Buffer.from(
    ['GET', '/api/portwing/ws', EMPTY_BODY_HASH, String(timestamp), String(nonce)].join('\n'),
  );
}

function sign(timestamp: number, nonce: string, key: KeyObject): Buffer {
  return cryptoSign(null, canonical(timestamp, nonce), key);
}

function helloData(nonce: string, timestamp = NOW_SECONDS): Record<string, unknown> {
  return {
    version: '0.2.0',
    protocol: 'portwing/1.0',
    agentId: 'agent-1',
    agentName: 'edge-1',
    drydockCompat: '1.4.0',
    pubKeyId: registered.keyId,
    timestamp,
    nonce,
    signature: sign(timestamp, nonce, registered.privateKey).toString('base64url'),
  };
}

const frameOf = (data: unknown, type: unknown = 'hello') => JSON.stringify({ type, data });

function createSocket() {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const sent: string[] = [];
  const closes: [code: number, reason: string][] = [];
  return {
    sent,
    closes,
    send: (frame: string) => {
      sent.push(frame);
    },
    close: (code: number, reason: string) => {
      closes.push([code, reason]);
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    emit: (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
    },
  };
}
type FakeSocket = ReturnType<typeof createSocket>;

/** A controller with no sessions, bindings, nonces or failure budgets. */
function freshController(secure = false) {
  clearNonceCacheForTesting();
  for (const { agentName } of nameBindingsStore.listBindings()) {
    nameBindingsStore.deleteBinding(agentName);
  }
  adapters.length = 0;
  let upgraded = createSocket();
  const gateway = createPortwingWsGateway({
    webSocketServer: {
      handleUpgrade: (_request, _socket, _head, callback) => callback(upgraded as never),
    },
    serverConfiguration: {},
    getAgentKeys: keyStore as never,
  });
  return async (...frames: unknown[]): Promise<FakeSocket> => {
    upgraded = createSocket();
    const ws = upgraded;
    gateway.handleUpgrade(
      {
        url: '/api/portwing/ws',
        headers: {},
        socket: { remoteAddress: ADDRESS, encrypted: secure },
      } as unknown as IncomingMessage,
      { write: () => true, destroy: () => undefined, destroyed: false } as unknown as Socket,
      Buffer.alloc(0),
    );
    for (const frame of frames) {
      ws.emit('message', frame);
    }
    await new Promise((resolve) => setImmediate(resolve));
    return ws;
  };
}

function sentFrames(ws: FakeSocket): { type: string; data: { code?: string } }[] {
  return ws.sent.map((frame) => JSON.parse(frame));
}

/** Exactly one of: a welcome, or one documented refusal that leaves nothing behind. */
function outcomeOf(ws: FakeSocket): 'welcome' | string {
  const sent = sentFrames(ws);
  if (ws.closes.length === 0) {
    expect(sent.map((frame) => frame.type)).toEqual(['welcome']);
    expect(adapters).toHaveLength(1);
    expect(adapters[0].activations).toBe(1);
    expect(nameBindingsSizeForTesting()).toBe(1);
    return 'welcome';
  }
  expect(ws.closes).toHaveLength(1);
  const [closeCode, code] = ws.closes[0];
  expect(REFUSALS).toHaveProperty([code]);
  expect(closeCode).toBe(REFUSALS[code]);
  expect(sent.length).toBeLessThanOrEqual(1);
  for (const frame of sent) {
    expect(frame).toMatchObject({ type: 'error', data: { code } });
  }
  expect(adapters).toHaveLength(0);
  expect(closeAllEdgeSessions()).toBe(0);
  expect(nameBindingsSizeForTesting()).toBe(0);
  expect(nameBindingsStore.listBindings()).toEqual([]);
  expect(nonceCacheSizeForTesting()).toBe(0);
  expect(disconnectByKeyId(registered.keyId)).toBe(0);
  return code;
}

/** A welcome is only ever the answer to a fresh signature from the registered key. */
function expectAuthentic(frame: string): void {
  const { type, data } = JSON.parse(frame);
  expect(type).toBe('hello');
  expect(data.protocol).toBe('portwing/1.0');
  expect(data.pubKeyId).toBe(registered.keyId);
  expect(Math.abs(NOW_SECONDS - data.timestamp)).toBeLessThanOrEqual(60);
  expect(
    cryptoVerify(
      null,
      canonical(data.timestamp, data.nonce),
      registered.publicKey,
      Buffer.from(data.signature, 'base64url'),
    ),
  ).toBe(true);
}

const unhandled: unknown[] = [];
const recordUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};

beforeAll(() => {
  const db = createMigratedMemoryDatabase();
  persistedAgentKeys.createCollections(db);
  enrollmentCodes.createCollections(db);
  nameBindingsStore.createCollections(db);
  process.on('unhandledRejection', recordUnhandled);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterAll(() => {
  clearNonceCacheForTesting();
  unregisterShutdownHandlersForTesting();
  nameBindingsStore.clearCollectionForTesting();
  process.off('unhandledRejection', recordUnhandled);
  vi.useRealTimers();
});

const nonce = fc.stringMatching(/^[0-9a-f]{32}$/);

const HELLO_FIELDS = [
  'version',
  'protocol',
  'agentId',
  'agentName',
  'drydockCompat',
  'pubKeyId',
  'timestamp',
  'nonce',
  'signature',
  'capabilities',
  'tokenHash',
  'enroll',
] as const;

const longText = fc
  .tuple(
    fc.constantFrom('a', '0', ' ', '-', '\0', 'é'),
    fc.constantFrom(64, 65, 200, 201, 256, 257, 100_000),
  )
  .map(([char, length]) => char.repeat(length));

const oddValue = fc.oneof(
  fc.jsonValue(),
  fc.string({ unit: 'binary', maxLength: 40 }),
  longText,
  fc.constantFrom<unknown>(
    null,
    '',
    0,
    -1,
    1e308,
    {},
    [],
    { toString: 1 },
    { toString: null, valueOf: null },
    JSON.parse('{"__proto__":1}'),
  ),
);

type Data = Record<string, unknown>;

// Mutations stack, so the current value may not be a string.
const textOf = (value: unknown) =>
  typeof value === 'string' ? value : (JSON.stringify(value) ?? '');

const mutation = fc
  .tuple(
    fc.constantFrom(...HELLO_FIELDS),
    fc.oneof(
      oddValue.map((value) => (data: Data, field: string) => {
        data[field] = value;
      }),
      fc.constant((data: Data, field: string) => {
        delete data[field];
      }),
      fc
        .string({ unit: 'binary', minLength: 1, maxLength: 4 })
        .map((extra) => (data: Data, field: string) => {
          data[field] = `${textOf(data[field])}${extra}`;
        }),
      fc.nat({ max: 90 }).map((length) => (data: Data, field: string) => {
        data[field] = textOf(data[field]).slice(0, length);
      }),
    ),
  )
  .map(
    ([field, apply]) =>
      (data: Data) =>
        apply(data, field),
  );

const mutatedFrame = fc
  .tuple(
    nonce,
    fc.array(mutation, { minLength: 1, maxLength: 3 }),
    fc.oneof({ weight: 8, arbitrary: fc.constant('hello') }, { weight: 1, arbitrary: oddValue }),
  )
  .map(([value, mutations, type]) => {
    const data = helloData(value);
    for (const mutate of mutations) {
      mutate(data);
    }
    return { nonce: value, frame: frameOf(data, type) };
  });

const randomFrame = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 200 }),
  fc.json(),
  fc.constantFrom('null', 'true', '0', '""', '[]', '{}', '{"type":"hello"}'),
  fc
    .tuple(
      fc.oneof(fc.constant('hello'), oddValue),
      fc.oneof(
        oddValue,
        fc.dictionary(fc.constantFrom(...HELLO_FIELDS), oddValue, { maxKeys: 12 }),
      ),
    )
    .map(([type, data]) => frameOf(data, type)),
);

describe('Portwing hello frame fuzz tests', () => {
  test('welcomes the unmutated hello', async () => {
    const connect = freshController();
    const ws = await connect(frameOf(helloData('0'.repeat(32))));
    expect(outcomeOf(ws)).toBe('welcome');
  });

  fcTest.prop([randomFrame, fc.boolean(), randomFrame])(
    'any frame is refused exactly once with a documented code',
    async (frame, secure, followUp) => {
      const connect = freshController(secure);
      const ws = await connect(frame, followUp);
      // Nothing here is signed, so no welcome is possible.
      expect(outcomeOf(ws)).not.toBe('welcome');
      expect(unhandled).toEqual([]);
    },
  );

  fcTest.prop([mutatedFrame, fc.boolean()])(
    'a mutated hello ends in one outcome and is welcomed only if still authentic',
    async ({ frame }, secure) => {
      const connect = freshController(secure);
      const ws = await connect(frame, frame);
      if (outcomeOf(ws) === 'welcome') {
        expectAuthentic(frame);
      }
      expect(unhandled).toEqual([]);
    },
  );

  fcTest.prop([mutatedFrame])(
    'a refused hello burns no nonce and reserves no name',
    async ({ nonce: value, frame }) => {
      const connect = freshController();
      const first = await connect(frame);
      if (outcomeOf(first) === 'welcome') {
        return;
      }
      const retry = await connect(frameOf(helloData(value)));
      expect(outcomeOf(retry)).toBe('welcome');
    },
  );

  fcTest.prop([
    nonce,
    nonce,
    fc.integer({ min: -60, max: 60 }),
    fc.constantFrom(
      'stranger-signs-as-registered',
      'stranger-key',
      'other-nonce',
      'other-timestamp',
      'flipped-bit',
      'random-bytes',
    ),
    fc.nat({ max: 511 }),
    fc.uint8Array({ minLength: 64, maxLength: 64 }),
  ])(
    'a forged or altered signature is never welcomed',
    async (value, other, skew, kind, bit, noise) => {
      fc.pre(value !== other);
      const timestamp = NOW_SECONDS + skew;
      const data = helloData(value, timestamp);
      const signature = sign(timestamp, value, registered.privateKey);
      if (kind === 'stranger-signs-as-registered' || kind === 'stranger-key') {
        data.signature = sign(timestamp, value, stranger.privateKey).toString('base64url');
        if (kind === 'stranger-key') {
          data.pubKeyId = stranger.keyId;
        }
      } else if (kind === 'other-nonce') {
        data.nonce = other;
      } else if (kind === 'other-timestamp') {
        data.timestamp = timestamp + (skew === 60 ? -1 : 1);
      } else if (kind === 'flipped-bit') {
        signature[bit >> 3] ^= 1 << (bit & 7);
        data.signature = signature.toString('base64url');
      } else {
        data.signature = Buffer.from(noise).toString('base64url');
      }
      const ws = await freshController()(frameOf(data));
      expect(['bad-signature', 'unknown-key']).toContain(outcomeOf(ws));
    },
  );

  fcTest.prop([
    nonce,
    fc.integer({ min: -60, max: 60 }),
    fc.stringMatching(/^[a-zA-Z0-9_-]{1,64}$/),
    fc.string({ unit: 'binary', maxLength: 256 }).filter((value) => value.length <= 256),
    fc.string({ maxLength: 40 }),
    fc.jsonValue(),
  ])(
    'a signed hello is welcomed once and its replay is refused',
    async (value, skew, agentId, agentName, version, capabilities) => {
      const frame = frameOf({
        ...helloData(value, NOW_SECONDS + skew),
        agentId,
        agentName,
        version,
        capabilities,
      });
      const connect = freshController();
      const ws = await connect(frame);
      expect(outcomeOf(ws)).toBe('welcome');
      expectAuthentic(frame);
      const replay = await connect(frame);
      expect(sentFrames(replay).map((sent) => sent.data.code)).toEqual(['replay']);
      expect(replay.closes).toEqual([[1008, 'replay']]);
      expect(adapters).toHaveLength(1);
    },
  );

  fcTest.prop([nonce, fc.constantFrom(...HELLO_FIELDS, 'type'), oddValue])(
    'any one field of any kind gets a welcome or a policy refusal',
    async (value, field, replacement) => {
      const data = helloData(value);
      let type: unknown = 'hello';
      if (field === 'type') {
        type = replacement;
      } else {
        data[field] = replacement;
      }
      const ws = await freshController()(frameOf(data, type));
      outcomeOf(ws);
    },
  );

  fcTest.prop([nonce, oddValue])(
    'any agentName gets a welcome or a policy refusal',
    async (value, agentName) => {
      const connect = freshController();
      const ws = await connect(frameOf({ ...helloData(value), agentName }));
      expect(['welcome', 'invalid-agent-name']).toContain(outcomeOf(ws));
    },
  );

  fcTest.prop([fc.array(randomFrame, { maxLength: 40 }), nonce])(
    'bad frames from an address never lock out a signed hello from it',
    async (frames, value) => {
      const connect = freshController();
      for (const frame of frames) {
        await connect(frame);
      }
      const ws = await connect(frameOf(helloData(value)));
      expect(outcomeOf(ws)).toBe('welcome');
    },
  );
});
