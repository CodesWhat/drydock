/**
 * Boundary and ownership behavior of the portwing/1.0 gateway, seen from the
 * agent (frames, close codes) and the operator (bindings, sessions, counts).
 * Real Ed25519 keys; only the transport and the agent registry are faked.
 */
import { createHash, sign as cryptoSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getAgent } from '../agent/manager.js';
import type { AgentKeyRecord } from '../store/agent-keys.js';
import * as persistedAgentKeys from '../store/agent-keys.js';
import * as nameBindingsStore from '../store/name-bindings.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import {
  attachPortwingWsServer,
  clearNonceCacheForTesting,
  closeAllEdgeSessions,
  createPortwingWsGateway,
  disconnectByKeyId,
  fillNameBindingsForTesting,
  fillNonceCacheForTesting,
  fillNoncesPerKeyForTesting,
  hasNameBindingForTesting,
  hasNonceForTesting,
  MAX_NAME_BINDINGS_PER_KEY,
  PORTWING_HELLO_MAX_FAILURES_PER_ADDRESS,
  unregisterShutdownHandlersForTesting,
} from './portwing-ws.js';

const { mockLog, mockSaveStore, serverOptions, clients, adapters } = vi.hoisted(() => ({
  mockLog: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    isLevelEnabled: vi.fn(() => false),
  },
  mockSaveStore: vi.fn(async () => undefined),
  serverOptions: [] as unknown[],
  clients: [] as { name: string; config: unknown; info: unknown }[],
  adapters: [] as {
    ws: unknown;
    options: { reconnected?: boolean; capabilities?: string[] };
    activate: ReturnType<typeof vi.fn>;
    terminate: ReturnType<typeof vi.fn>;
  }[],
}));

vi.mock('../log/index.js', () => ({ default: { child: () => mockLog } }));
vi.mock('../store/index.js', () => ({ save: mockSaveStore }));
vi.mock('../configuration/index.js', () => ({
  getPortwingPollInterval: vi.fn(() => 300),
  getServerConfiguration: vi.fn(() => ({})),
  getVersion: vi.fn(() => '9.9.9-test'),
}));
vi.mock('ws', () => ({
  WebSocketServer: class {
    handleUpgrade = vi.fn();
    constructor(options: unknown) {
      serverOptions.push(options);
    }
  },
}));
vi.mock('../agent/AgentClient.js', () => ({
  AgentClient: class {
    info: unknown = {};
    constructor(
      readonly name: string,
      readonly config: unknown,
    ) {
      clients.push(this);
    }
  },
}));
vi.mock('../agent/EdgeAgentAdapter.js', () => ({
  EdgeAgentAdapter: class {
    activate = vi.fn();
    terminate: ReturnType<typeof vi.fn>;
    shutdown: ReturnType<typeof vi.fn>;
    constructor(
      _client: unknown,
      readonly ws: { close: (code: number, reason: string) => void },
      readonly options: { reconnected?: boolean; capabilities?: string[] },
    ) {
      this.terminate = vi.fn((code: string, _message: string, closeCode: number) =>
        ws.close(closeCode, code),
      );
      this.shutdown = vi.fn(() => ws.close(1001, 'controller shutting down'));
      adapters.push(this);
    }
  },
}));
vi.mock('../agent/manager.js', () => ({
  getAgent: vi.fn(() => undefined),
  getAgents: vi.fn(() => []),
  addAgent: vi.fn(),
  removeAgent: vi.fn(),
}));

const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date('2026-06-01T12:00:00.000Z');

interface Pair {
  privateKey: KeyObject;
  rawPublicKey: Buffer;
  keyId: string;
  record: AgentKeyRecord;
}

function keyPair(): Pair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const rawPublicKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(12);
  const keyId = createHash('sha256').update(rawPublicKey).digest().subarray(0, 8).toString('hex');
  const record: AgentKeyRecord = {
    keyId,
    pubkey: rawPublicKey.toString('base64'),
    label: 'test',
    createdAt: NOW.toISOString(),
    revokedAt: null,
  };
  return { privateKey, rawPublicKey, keyId, record };
}

function storeOf(...records: AgentKeyRecord[]) {
  const byId = new Map(records.map((record) => [record.keyId, record]));
  return {
    getKey: vi.fn((keyId: string) => byId.get(keyId) ?? null),
    confirmRotationKey: vi.fn(),
  };
}

function createMockWs() {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const sentMessages: string[] = [];
  return {
    sentMessages,
    send: vi.fn((frame: string) => {
      sentMessages.push(frame);
    }),
    close: vi.fn(),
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
type MockWs = ReturnType<typeof createMockWs>;

function upgradeRequest(address: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    url: '/api/portwing/ws',
    headers,
    socket: { remoteAddress: address },
  } as unknown as IncomingMessage;
}

function upgradeSocket() {
  return { write: vi.fn(), destroy: vi.fn(), destroyed: false };
}

function gatewayFor(keyStore: unknown) {
  let upgraded: MockWs | undefined;
  const handleUpgrade = vi.fn(
    (_request: unknown, _socket: unknown, _head: unknown, callback: (ws: MockWs) => void) => {
      upgraded = createMockWs();
      callback(upgraded);
    },
  );
  const gateway = createPortwingWsGateway({
    webSocketServer: { handleUpgrade } as never,
    serverConfiguration: {},
    getAgentKeys: keyStore as never,
  });
  const connect = (address = '203.0.113.5') => {
    upgraded = undefined;
    gateway.handleUpgrade(
      upgradeRequest(address),
      upgradeSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    return upgraded as unknown as MockWs;
  };
  return { gateway, connect, handleUpgrade };
}

let nonceCounter = 0;
function nextNonce(): string {
  nonceCounter += 1;
  return nonceCounter.toString(16).padStart(32, '0');
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function helloFrame(
  pair: Pair,
  overrides: Record<string, unknown> = {},
  signing: { nonce?: string; timestamp?: number; signer?: KeyObject } = {},
): string {
  const nonce = signing.nonce ?? nextNonce();
  const timestamp = signing.timestamp ?? nowSeconds();
  const canonical = [
    'GET',
    '/api/portwing/ws',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    String(timestamp),
    nonce,
  ].join('\n');
  const signature = cryptoSign(null, Buffer.from(canonical), signing.signer ?? pair.privateKey);
  return JSON.stringify({
    type: 'hello',
    data: {
      version: '0.2.0',
      protocol: 'portwing/1.0',
      agentId: 'agent-1',
      agentName: 'edge-1',
      drydockCompat: '1.4.0',
      pubKeyId: pair.keyId,
      timestamp,
      nonce,
      signature: signature.toString('base64url'),
      ...overrides,
    },
  });
}

/** Let the hello finish: the only thing it ever awaits is the mocked store save. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
}

async function send(ws: MockWs, frame: string): Promise<MockWs> {
  ws.emit('message', frame);
  await settle();
  return ws;
}

function reply(ws: MockWs): { type: string; data: { code?: string; message?: string } } {
  return JSON.parse(ws.sentMessages[0]);
}

function expectWelcome(ws: MockWs): void {
  expect(reply(ws).type).toBe('welcome');
}

function expectRefusal(ws: MockWs, code: string, closeCode = 1008): void {
  expect(reply(ws)).toMatchObject({ type: 'error', data: { code } });
  expect(ws.close).toHaveBeenCalledWith(closeCode, code);
}

function bindings(count: number, keyId: (i: number) => string, lastSeenAt: number) {
  return new Map(
    Array.from(
      { length: count },
      (_, i) => [`held-${i}`, { keyId: keyId(i), lastSeenAt }] as const,
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  clearNonceCacheForTesting();
  serverOptions.length = 0;
  clients.length = 0;
  adapters.length = 0;
});

afterEach(() => {
  clearNonceCacheForTesting();
  vi.useRealTimers();
});

function freezeClock(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
}

describe('upgrade handling', () => {
  test('a path that only ends like the portwing route is not upgraded', () => {
    const { gateway, handleUpgrade } = gatewayFor(storeOf());

    gateway.handleUpgrade(
      { ...upgradeRequest('203.0.113.5'), url: '/x/api/portwing/ws' } as IncomingMessage,
      upgradeSocket() as unknown as Socket,
      Buffer.alloc(0),
    );

    expect(handleUpgrade).not.toHaveBeenCalled();
  });

  test('the default WebSocket server caps inbound frames at 16 MiB', () => {
    createPortwingWsGateway({ serverConfiguration: {} });

    expect(serverOptions).toEqual([{ noServer: true, maxPayload: 16_777_216 }]);
  });

  test('an attached server applies the configuration it was given', () => {
    let onUpgrade: ((...args: unknown[]) => void) | undefined;
    attachPortwingWsServer({
      server: {
        on: (_event, listener) => {
          onUpgrade = listener as (...args: unknown[]) => void;
        },
      },
      serverConfiguration: { trustproxy: true },
    });
    const socket = upgradeSocket();

    onUpgrade?.(
      upgradeRequest('10.0.0.1', {
        host: 'internal:3000',
        origin: 'https://public.example',
        'x-forwarded-host': 'public.example',
        'x-forwarded-proto': 'https',
      }),
      socket,
      Buffer.alloc(0),
    );

    expect(socket.write).not.toHaveBeenCalled();
  });

  test('the first gateway of a process closes sessions on SIGTERM and SIGINT', async () => {
    unregisterShutdownHandlersForTesting();
    const before = {
      SIGINT: process.listenerCount('SIGINT'),
      SIGTERM: process.listenerCount('SIGTERM'),
    };
    vi.resetModules();
    const fresh = await import('./portwing-ws.js');
    try {
      fresh.createPortwingWsGateway({ serverConfiguration: {} });

      expect(process.listenerCount('SIGINT')).toBe(before.SIGINT + 1);
      expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM + 1);
    } finally {
      fresh.unregisterShutdownHandlersForTesting();
      fresh.clearNonceCacheForTesting();
    }
  });
});

describe('hello field limits', () => {
  test.each([
    ['a nonce with a trailing character', { nonce: `${'a'.repeat(32)}z` }],
    ['a nonce with a leading character', { nonce: `z${'a'.repeat(32)}` }],
  ])('refuses %s', async (_case, signing) => {
    const pair = keyPair();

    const ws = await send(
      gatewayFor(storeOf(pair.record)).connect(),
      helloFrame(pair, {}, signing),
    );

    expectRefusal(ws, 'bad-nonce');
  });

  test.each([
    ['trailing', (keyId: string) => `${keyId}z`],
    ['leading', (keyId: string) => `z${keyId}`],
  ])('refuses a key ID with a %s extra character without looking it up', async (_case, mangle) => {
    const pair = keyPair();
    const keyStore = { getKey: vi.fn(() => pair.record) };

    const ws = await send(
      gatewayFor(keyStore).connect(),
      helloFrame(pair, { pubKeyId: mangle(pair.keyId) }),
    );

    expectRefusal(ws, 'unknown-key');
    expect(keyStore.getKey).not.toHaveBeenCalled();
  });

  test.each([
    ['agentName', 'a'.repeat(256)],
    ['agentId', 'a'.repeat(64)],
    ['drydockCompat', `1.${'0'.repeat(62)}`],
  ])('accepts %s at its maximum length', async (field, value) => {
    const pair = keyPair();

    const ws = await send(
      gatewayFor(storeOf(pair.record)).connect(),
      helloFrame(pair, { [field]: value }),
    );

    expectWelcome(ws);
  });

  test.each([
    ['agentName', 'a'.repeat(257), 'invalid-agent-name'],
    ['agentId', 'a'.repeat(65), 'parse-error'],
    ['drydockCompat', `1.${'0'.repeat(63)}`, 'invalid-drydock-compat'],
  ])('refuses %s one character past its maximum', async (field, value, code) => {
    const pair = keyPair();

    const ws = await send(
      gatewayFor(storeOf(pair.record)).connect(),
      helloFrame(pair, { [field]: value }),
    );

    expectRefusal(ws, code);
  });

  test.each([
    ['a run of hyphens collapses to one', 'a--b', 'a-b'],
    ['a long name is cut to 63 characters', 'a'.repeat(100), 'a'.repeat(63)],
  ])('in the bound agent name %s', async (_case, agentName, bound) => {
    const pair = keyPair();

    await send(gatewayFor(storeOf(pair.record)).connect(), helloFrame(pair, { agentName }));

    expect(hasNameBindingForTesting(bound)).toBe(true);
  });

  test.each([
    ['a numeric pubKeyId', { pubKeyId: 42 }],
    ['a numeric nonce', { nonce: 42 }],
    ['a numeric signature', { signature: 42 }],
    ['only an empty tokenHash', { pubKeyId: undefined, tokenHash: '' }],
  ])('treats %s as no authentication at all', async (_case, overrides) => {
    const pair = keyPair();

    const ws = await send(gatewayFor(storeOf(pair.record)).connect(), helloFrame(pair, overrides));

    expectRefusal(ws, 'no-auth');
  });

  test.each([
    [200, 'unknown-key'],
    [201, 'bad-signature'],
  ])('a %i character signature from an unknown key gets %s', async (length, code) => {
    const ws = await send(
      gatewayFor(storeOf()).connect(),
      helloFrame(keyPair(), { signature: 'A'.repeat(length) }),
    );

    expectRefusal(ws, code);
  });

  test.each([
    [undefined, 1],
    ['10.0.0', 1],
    ['1.0.0', 0],
  ])('drydockCompat %s raises %i operator warning(s)', async (drydockCompat, warnings) => {
    const pair = keyPair();

    const ws = await send(
      gatewayFor(storeOf(pair.record)).connect(),
      helloFrame(pair, { drydockCompat }),
    );

    expectWelcome(ws);
    expect(mockLog.warn).toHaveBeenCalledTimes(warnings);
  });
});

describe('hello frames of the wrong shape', () => {
  async function sendRaw(frame: string, pair = keyPair()): Promise<MockWs> {
    return send(gatewayFor(storeOf(pair.record)).connect(), frame);
  }

  test.each(['null', '[]', '[{"type":"hello"}]', '5', 'true', '"hello"'])(
    'the frame %s is a parse error',
    async (frame) => {
      const ws = await sendRaw(frame);

      expectRefusal(ws, 'parse-error');
      expect(mockLog.error).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['null', null],
    ['a number', 5],
    ['an array', ['1.0.0']],
    ['an object', { major: 1 }],
    ['an object with no string form', { toString: null, valueOf: null }],
  ])('a version that is %s is a parse error', async (_case, version) => {
    const pair = keyPair();

    const ws = await sendRaw(helloFrame(pair, { version }), pair);

    expectRefusal(ws, 'parse-error');
    expect(reply(ws).data.message).toBe('Invalid version');
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  test.each([
    ['null', 'null'],
    ['a hello with a numeric version', '{"type":"hello","data":{"agentId":"a","version":1}}'],
  ])('%s counts against the failed-hello budget', async (_case, frame) => {
    const gateway = gatewayFor(storeOf());
    for (let i = 0; i < PORTWING_HELLO_MAX_FAILURES_PER_ADDRESS; i += 1) {
      await send(gateway.connect(), frame);
    }

    const ws = await send(gateway.connect(), frame);

    expect(ws.sentMessages).toEqual([]);
    expect(ws.close).toHaveBeenCalledWith(1008, 'parse-error');
  });

  test.each([
    ['an object', { toString: null, valueOf: null }, 'object'],
    ['an array', ['hello'], 'array'],
    ['a number', 5, 'number'],
    ['null', null, 'null'],
    ['missing', undefined, 'undefined'],
  ])('names the kind of a type that is %s', async (_case, type, named) => {
    const ws = await sendRaw(JSON.stringify({ type, data: {} }));

    expectRefusal(ws, 'expected-hello');
    expect(reply(ws).data.message).toBe(`Expected hello, got ${named}`);
  });

  test.each([
    ['an object', { toString: null, valueOf: null }, 'object'],
    ['an array', ['portwing/1.0'], 'array'],
    ['a number', 1, 'number'],
    ['missing', undefined, 'undefined'],
  ])('names the kind of a protocol that is %s', async (_case, protocol, named) => {
    const pair = keyPair();

    const ws = await sendRaw(helloFrame(pair, { protocol }), pair);

    expectRefusal(ws, 'protocol-mismatch');
    expect(reply(ws).data.message).toBe(`Unsupported protocol: ${named}. Expected portwing/1.0`);
  });
});

describe('the error frame tells the agent why it was refused', () => {
  interface Refusal {
    ws: MockWs;
    message: string;
  }

  async function refuse(
    message: string,
    frame: (pair: Pair) => string,
    records: (pair: Pair) => AgentKeyRecord[] = (pair) => [pair.record],
  ): Promise<Refusal> {
    const pair = keyPair();
    const ws = gatewayFor(storeOf(...records(pair))).connect();
    return { ws: await send(ws, frame(pair)), message };
  }

  const cases: [string, () => Promise<Refusal>][] = [
    ['unparsable frame', () => refuse('Failed to parse hello frame', () => 'not json')],
    ['wrong frame type', () => refuse('Expected hello, got ping', () => '{"type":"ping"}')],
    ['data not an object', () => refuse('Missing hello data', () => '{"type":"hello","data":"x"}')],
    ['bad agentId', () => refuse('Invalid agentId', (p) => helloFrame(p, { agentId: 'a b' }))],
    [
      'empty drydockCompat',
      () =>
        refuse('drydockCompat must be a non-empty string of at most 64 characters', (p) =>
          helloFrame(p, { drydockCompat: '' }),
        ),
    ],
    [
      'other protocol',
      () =>
        refuse('Unsupported protocol: portwing/2.0. Expected portwing/1.0', (p) =>
          helloFrame(p, { protocol: 'portwing/2.0' }),
        ),
    ],
    [
      'no auth fields',
      () =>
        refuse('No authentication fields present', (p) => helloFrame(p, { pubKeyId: undefined })),
    ],
    [
      'token hash only',
      () =>
        refuse('Ed25519 key auth required; token auth not supported on edge endpoint', (p) =>
          helloFrame(p, { pubKeyId: undefined, tokenHash: 'abc' }),
        ),
    ],
    [
      'oversized signature',
      () =>
        refuse('Ed25519 signature verification failed', (p) =>
          helloFrame(p, { signature: 'A'.repeat(201) }),
        ),
    ],
    [
      'wrong signer',
      () =>
        refuse('Ed25519 signature verification failed', (p) =>
          helloFrame(p, {}, { signer: keyPair().privateKey }),
        ),
    ],
    [
      'malformed key ID',
      () => refuse('Unknown or revoked key', (p) => helloFrame(p, { pubKeyId: 'nope' })),
    ],
    [
      'unregistered key',
      () =>
        refuse(
          'Unknown or revoked key',
          (p) => helloFrame(p),
          () => [],
        ),
    ],
    [
      'clock skew',
      () =>
        refuse('Timestamp out of acceptable range', (p) =>
          helloFrame(p, {}, { timestamp: nowSeconds() - 3600 }),
        ),
    ],
    [
      'bad nonce',
      () =>
        refuse('Nonce must be 32 lowercase hex chars', (p) =>
          helloFrame(p, {}, { nonce: 'short' }),
        ),
    ],
    [
      'full replay cache',
      () => {
        const fresh = nowSeconds();
        fillNonceCacheForTesting(
          new Map(Array.from({ length: 10_001 }, (_, i) => [`live-${i}`, fresh])),
        );
        return refuse('Nonce cache full; possible attack', (p) => helloFrame(p));
      },
    ],
    [
      'used nonce',
      () => {
        const nonce = nextNonce();
        fillNonceCacheForTesting(new Map([[nonce, nowSeconds()]]));
        return refuse('Nonce already used', (p) => helloFrame(p, {}, { nonce }));
      },
    ],
    [
      'unusable stored key',
      () =>
        refuse(
          'Signature verification failed',
          (p) => helloFrame(p),
          (p) => [{ ...p.record, pubkey: 'AAAA' }],
        ),
    ],
    [
      'key over its hello rate',
      () =>
        refuse('Nonce admission limit reached for this key', (p) => {
          fillNoncesPerKeyForTesting(new Map([[p.keyId, 200]]));
          return helloFrame(p);
        }),
    ],
    [
      'name owned elsewhere',
      () => {
        fillNameBindingsForTesting(
          new Map([['edge-1', { keyId: 'someone-else', lastSeenAt: Date.now() }]]),
        );
        return refuse('Agent name edge-1 is registered to a different key', (p) => helloFrame(p));
      },
    ],
    [
      'key at its name cap',
      async () => {
        const pair = keyPair();
        fillNameBindingsForTesting(
          bindings(MAX_NAME_BINDINGS_PER_KEY, () => pair.keyId, Date.now()),
        );
        const ws = gatewayFor(storeOf(pair.record)).connect();
        return {
          ws: await send(ws, helloFrame(pair)),
          message: `Key ${pair.keyId} already owns the maximum of 100 agent names`,
        };
      },
    ],
    [
      'full name registry',
      () => {
        fillNameBindingsForTesting(bindings(10_000, (i) => `key-${i}`, Date.now()));
        return refuse('Agent name registry is full; try again later', (p) => helloFrame(p));
      },
    ],
    [
      'agent already connected',
      () => {
        vi.mocked(getAgent).mockReturnValueOnce({} as never);
        return refuse('Agent edge-1 already connected', (p) => helloFrame(p));
      },
    ],
    [
      'unconfirmable key rotation',
      async () => {
        const parent = keyPair();
        const next = keyPair();
        fillNameBindingsForTesting(
          new Map([['edge-1', { keyId: parent.keyId, lastSeenAt: Date.now() }]]),
        );
        const ws = gatewayFor(
          storeOf({ ...next.record, rotationParentId: parent.keyId, rotationAgentName: 'edge-1' }),
        ).connect();
        return { ws: await send(ws, helloFrame(next)), message: 'could not confirm key rotation' };
      },
    ],
    [
      'unsaveable binding',
      () => {
        mockSaveStore.mockRejectedValueOnce(new Error('disk full'));
        return refuse('could not persist name binding', (p) => helloFrame(p));
      },
    ],
  ];

  test.each(cases)('%s', async (_case, run) => {
    const { ws, message } = await run();

    expect(reply(ws)).toMatchObject({ type: 'error', data: { message } });
  });
});

describe('replay protection', () => {
  test.each([-60, 60])('accepts a timestamp %i seconds from the controller clock', async (skew) => {
    freezeClock();
    const pair = keyPair();

    const ws = await send(
      gatewayFor(storeOf(pair.record)).connect(),
      helloFrame(pair, {}, { timestamp: nowSeconds() + skew }),
    );

    expectWelcome(ws);
  });

  test.each([-61, 61])('refuses a timestamp %i seconds from the controller clock', async (skew) => {
    freezeClock();
    const pair = keyPair();

    const ws = await send(
      gatewayFor(storeOf(pair.record)).connect(),
      helloFrame(pair, {}, { timestamp: nowSeconds() + skew }),
    );

    expectRefusal(ws, 'timestamp-skew');
  });

  test('a hello replayed in the last second its timestamp is valid is refused after pruning', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const pair = keyPair();
    const { connect } = gatewayFor(storeOf(pair.record));
    const frame = helloFrame(pair, {}, { timestamp: nowSeconds() + 60 });
    expectWelcome(await send(connect(), frame));

    await vi.advanceTimersByTimeAsync(120_000);
    const replayed = await send(connect(), frame);

    expectRefusal(replayed, 'replay');
  });

  test('making room in a full cache keeps a 120 s old nonce and drops a 121 s old one', async () => {
    freezeClock();
    const pair = keyPair();
    const stillHeld = nextNonce();
    const expired = nextNonce();
    const now = nowSeconds();
    fillNonceCacheForTesting(
      new Map([
        [stillHeld, now - 120],
        [expired, now - 121],
        ...Array.from({ length: 9_999 }, (_, i) => [`live-${i}`, now] as [string, number]),
      ]),
    );

    const ws = await send(
      gatewayFor(storeOf(pair.record)).connect(),
      helloFrame(pair, {}, { nonce: stillHeld }),
    );

    expect(reply(ws).data).toEqual({ code: 'replay', message: 'Nonce already used' });
    expect(hasNonceForTesting(expired)).toBe(false);
  });

  test('a cache holding exactly 10,000 live nonces after pruning admits the hello', async () => {
    freezeClock();
    const pair = keyPair();
    const now = nowSeconds();
    fillNonceCacheForTesting(
      new Map([
        ['expired', now - 121],
        ...Array.from({ length: 10_000 }, (_, i) => [`live-${i}`, now] as [string, number]),
      ]),
    );

    const ws = await send(gatewayFor(storeOf(pair.record)).connect(), helloFrame(pair));

    expectWelcome(ws);
  });

  test('a key gets its 200th hello of the window but not its 201st', async () => {
    const pair = keyPair();
    const { connect } = gatewayFor(storeOf(pair.record));
    fillNoncesPerKeyForTesting(new Map([[pair.keyId, 199]]));

    expectWelcome(await send(connect(), helloFrame(pair)));
    expectRefusal(await send(connect(), helloFrame(pair)), 'rate-limited');
  });

  test('creating another gateway does not reset the hello rate window early', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const pair = keyPair();
    const keyStore = storeOf(pair.record);
    gatewayFor(keyStore);
    await vi.advanceTimersByTimeAsync(30_000);
    const { connect } = gatewayFor(keyStore);
    await vi.advanceTimersByTimeAsync(40_000);
    fillNoncesPerKeyForTesting(new Map([[pair.keyId, 200]]));
    await vi.advanceTimersByTimeAsync(25_000);

    const ws = await send(connect(), helloFrame(pair));

    expectRefusal(ws, 'rate-limited');
  });

  test('the prune timer does not keep the process alive', () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    try {
      gatewayFor(storeOf());

      const prune = spy.mock.calls.findIndex(([, delay]) => delay === 60_000);
      const timer = spy.mock.results[prune].value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('agent name ownership', () => {
  test.each([23, 24])(
    'a key at its name cap cannot reclaim a binding idle %i hours',
    async (hours) => {
      freezeClock();
      const pair = keyPair();
      fillNameBindingsForTesting(
        bindings(MAX_NAME_BINDINGS_PER_KEY - 1, () => pair.keyId, Date.now()),
      );
      fillNameBindingsForTesting(
        new Map([['idle', { keyId: pair.keyId, lastSeenAt: Date.now() - hours * HOUR_MS }]]),
      );

      const ws = await send(gatewayFor(storeOf(pair.record)).connect(), helloFrame(pair));

      expectRefusal(ws, 'key-name-limit');
      expect(hasNameBindingForTesting('idle')).toBe(true);
    },
  );

  test('a revoked key keeps its idle binding while the registry has room', async () => {
    const pair = keyPair();
    fillNameBindingsForTesting(
      new Map([['gone', { keyId: 'revoked-key', lastSeenAt: Date.now() - 25 * HOUR_MS }]]),
    );

    const ws = await send(gatewayFor(storeOf(pair.record)).connect(), helloFrame(pair));

    expectWelcome(ws);
    expect(hasNameBindingForTesting('gone')).toBe(true);
  });

  test('another key reusing an agentId does not release the first key binding', async () => {
    const first = keyPair();
    const second = keyPair();
    const { connect } = gatewayFor(storeOf(first.record, second.record));
    expectWelcome(await send(connect(), helloFrame(first, { agentName: 'alpha' })));

    expectWelcome(await send(connect(), helloFrame(second, { agentName: 'beta' })));

    expect(hasNameBindingForTesting('alpha')).toBe(true);
  });

  test.each([
    ['another name its parent owns', 'edge-1', 'edge-2', 'parent'],
    ['a name nobody owns', 'edge-1', 'edge-3', undefined],
    ['a name a third key owns', 'edge-1', 'edge-4', 'third'],
    ['its issued name once nobody owns it', 'edge-3', 'edge-3', undefined],
    ['its issued name once a third key owns it', 'edge-4', 'edge-4', 'third'],
  ])('a replacement key cannot take %s', async (_case, issuedName, requestedName, owner) => {
    const parent = keyPair();
    const next = keyPair();
    const lastSeenAt = Date.now();
    fillNameBindingsForTesting(
      new Map([
        ['edge-1', { keyId: parent.keyId, lastSeenAt }],
        ['edge-2', { keyId: parent.keyId, lastSeenAt }],
        ['edge-4', { keyId: 'third-key', lastSeenAt }],
      ]),
    );
    const keyStore = storeOf({
      ...next.record,
      rotationParentId: parent.keyId,
      rotationAgentName: issuedName,
    });
    keyStore.confirmRotationKey.mockReturnValue(parent.keyId);

    const ws = await send(
      gatewayFor(keyStore).connect(),
      helloFrame(next, { agentName: requestedName }),
    );

    expectRefusal(ws, 'agent-name-claimed');
    expect(keyStore.confirmRotationKey).not.toHaveBeenCalled();
    expect(hasNameBindingForTesting(requestedName)).toBe(owner !== undefined);
  });

  test('a key handover closes the sessions still open under the old key', async () => {
    const db = createMigratedMemoryDatabase();
    persistedAgentKeys.createCollections(db);
    nameBindingsStore.createCollections(db);
    try {
      const old = keyPair();
      const next = keyPair();
      persistedAgentKeys.addKey(old.rawPublicKey, 'owner');
      const { connect } = gatewayFor(persistedAgentKeys);
      const oldSession = await send(connect(), helloFrame(old));
      expectWelcome(oldSession);
      persistedAgentKeys.addRotationKey(old.keyId, 'edge-1', next.rawPublicKey);

      const newSession = await send(connect(), helloFrame(next));

      expectWelcome(newSession);
      expect(oldSession.close).toHaveBeenCalledWith(1008, 'unknown-key');
      expect(newSession.close).not.toHaveBeenCalled();
      expect(closeAllEdgeSessions()).toBe(1);
    } finally {
      nameBindingsStore.clearCollectionForTesting();
      db.close();
    }
  });

  test('a failed welcome leaves no session behind and frees the name', async () => {
    const pair = keyPair();
    const { connect } = gatewayFor(storeOf(pair.record));
    const broken = connect();
    broken.send.mockImplementationOnce(() => {
      throw new Error('socket gone');
    });

    await send(broken, helloFrame(pair));

    expect(adapters).toEqual([]);
    expect(closeAllEdgeSessions()).toBe(0);
    expectWelcome(await send(connect(), helloFrame(pair)));
  });
});

describe('live sessions', () => {
  async function connectTwo() {
    const pair = keyPair();
    const { connect } = gatewayFor(storeOf(pair.record));
    const first = await send(connect(), helloFrame(pair, { agentName: 'one' }));
    const second = await send(connect(), helloFrame(pair, { agentName: 'two' }));
    return { pair, first, second };
  }

  test('closing one session of a key leaves only the other counted at shutdown', async () => {
    const { first, second } = await connectTwo();

    first.emit('close');

    expect(closeAllEdgeSessions()).toBe(1);
    expect(second.close).toHaveBeenCalledWith(1001, 'controller shutting down');
    expect(first.close).not.toHaveBeenCalled();
  });

  test('revoking a key tears down the adapter of its remaining session', async () => {
    const { pair, first, second } = await connectTwo();
    first.emit('close');

    expect(disconnectByKeyId(pair.keyId)).toBe(1);

    expect(adapters[1].ws).toBe(second);
    expect(adapters[1].terminate).toHaveBeenCalledWith('unknown-key', 'key revoked', 1008);
    expect(adapters[0].terminate).not.toHaveBeenCalled();
  });
});

describe('what the controller records about a connected agent', () => {
  async function connectWith(overrides: Record<string, unknown>) {
    const pair = keyPair();
    const ws = await send(gatewayFor(storeOf(pair.record)).connect(), helloFrame(pair, overrides));
    expectWelcome(ws);
    return { pair, client: clients[0], adapter: adapters[0] };
  }

  test('the listed host names the agent ID and no shared secret is configured', async () => {
    const { client } = await connectWith({});

    expect(client.config).toEqual({
      host: 'http://edge-agent-placeholder-agent-1',
      port: 0,
      secret: '',
    });
  });

  test('an empty version is kept as reported, with no build identity', async () => {
    const { client } = await connectWith({ version: '' });

    expect(client.info).toStrictEqual({ version: '', pollInterval: '300' });
  });

  test('capabilities that are not strings are dropped', async () => {
    const { adapter } = await connectWith({ capabilities: ['exec', 7, null, 'events'] });

    expect(adapter.options.capabilities).toEqual(['exec', 'events']);
  });

  test('only a name seen before counts as a reconnect', async () => {
    const pair = keyPair();
    const { connect } = gatewayFor(storeOf(pair.record));

    await send(connect(), helloFrame(pair));
    await send(connect(), helloFrame(pair));

    expect(adapters.map((adapter) => adapter.options.reconnected)).toEqual([false, true]);
  });
});

describe('failed hello budget', () => {
  const MAX = PORTWING_HELLO_MAX_FAILURES_PER_ADDRESS;

  function failer() {
    const { connect } = gatewayFor(storeOf());
    return (address = '203.0.113.5') => {
      const ws = connect(address);
      ws.emit('message', 'not json');
      expect(ws.close).toHaveBeenCalledWith(1008, 'parse-error');
      return ws;
    };
  }

  function framesFor(fail: ReturnType<typeof failer>, count: number): number[] {
    return Array.from({ length: count }, () => fail().sentMessages.length);
  }

  test('30 failures get an error frame, the 31st does not, and a new window starts after 60 s', () => {
    freezeClock();
    const fail = failer();

    expect(framesFor(fail, MAX)).toEqual(Array(MAX).fill(1));
    expect(fail().sentMessages).toEqual([]);

    vi.setSystemTime(NOW.getTime() + 59_999);
    expect(fail().sentMessages).toEqual([]);

    vi.setSystemTime(NOW.getTime() + 60_000);
    expect(framesFor(fail, MAX)).toEqual(Array(MAX).fill(1));
    expect(fail().sentMessages).toEqual([]);
  });

  test('a 1001st address pushes out only the oldest of 1000 live budgets', () => {
    freezeClock();
    const fail = failer();
    for (const address of ['192.0.2.1', '192.0.2.2']) {
      for (let i = 0; i <= MAX; i += 1) {
        fail(address);
      }
    }
    for (let i = 0; i < 998; i += 1) {
      fail(`10.0.${Math.floor(i / 250)}.${i % 250}`);
    }

    fail('198.51.100.1');

    expect(fail('192.0.2.2').sentMessages).toEqual([]);
    expect(fail('192.0.2.1').sentMessages).toHaveLength(1);
  });
});
