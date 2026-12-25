/**
 * Tests for the portwing/1.0 WebSocket gateway (portwing-ws.ts).
 * Real Ed25519 keypairs generated in-test via Node crypto.
 */
import { createHash, sign as cryptoSign, generateKeyPairSync } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { getVersion } from '../configuration/index.js';
import type { AgentKeyRecord } from '../store/agent-keys.js';
import * as persistedAgentKeys from '../store/agent-keys.js';
import type { Database } from '../store/db/driver.js';
import * as nameBindingsStore from '../store/name-bindings.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import {
  attachPortwingWsServer,
  clearLiveSessionsForTesting,
  clearNonceCacheForTesting,
  closeAllEdgeSessions,
  createPortwingWsGateway,
  disconnectByKeyId,
  fillNameBindingsForTesting,
  fillNonceCacheForTesting,
  fillNoncesPerKeyForTesting,
  hasNameBindingForTesting,
  hasNonceForTesting,
  injectDrydockVersionForTesting,
  MAX_NAME_BINDINGS_PER_KEY,
  nameBindingsSizeForTesting,
  nonceCacheSizeForTesting,
  noncesPerKeySizeForTesting,
  PORTWING_HELLO_MAX_FAILURES_PER_ADDRESS,
  PORTWING_WS_ROUTE_PATTERN,
  unregisterShutdownHandlersForTesting,
} from './portwing-ws.js';

const { mockGetPortwingPollInterval } = vi.hoisted(() => ({
  mockGetPortwingPollInterval: vi.fn(() => 300),
}));

vi.mock('../configuration/index.js', () => ({
  getPortwingPollInterval: mockGetPortwingPollInterval,
  getServerConfiguration: vi.fn(() => ({})),
  getVersion: vi.fn(() => '9.9.9-test'),
}));

// Hoisted so tests can assert on the durable-flush call (Fix 1: new-bind
// durability + revoke-release fail-safe flush) — mirrors the established
// `vi.mock('../store/index.js', () => ({ save: vi.fn() }))` pattern already
// used in registry/index.test.ts. Defaults to a resolved promise (a no-op
// success) matching the real save()'s self-guard when the store was never
// init()-ed, which is always true in this file's unit tests.
const { mockSaveStore } = vi.hoisted(() => ({
  mockSaveStore: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../store/index.js', () => ({
  save: mockSaveStore,
}));

// Hoisted so tests can assert on log calls (e.g. the compat-level mismatch
// warning) — the module-level `log` in portwing-ws.ts is `logger.child(...)`,
// called once at import time, so it always returns this same singleton.
const mockLogChild = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  isLevelEnabled: vi.fn(() => false),
}));
vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => mockLogChild),
  },
}));

// Mock AgentClient as a proper constructor class so that `new AgentClient(...)`
// works in portwing-ws.ts. Arrow-factory implementations are not usable as
// constructors in newer Vitest versions — use vi.hoisted() exactly like
// EdgeAgentAdapter.test.ts does.
const {
  MockAgentClient,
  MockEdgeAgentAdapter,
  getLastAgentClientInstance,
  getLastEdgeAgentAdapterInstance,
} = vi.hoisted(() => {
  let lastInstance: InstanceType<typeof _MockAgentClient> | undefined;
  let lastAdapterInstance: InstanceType<typeof _MockEdgeAgentAdapter> | undefined;

  class _MockAgentClient {
    name: string;
    config: { host: string; port: number; secret: string };
    isConnected = false;
    info: Record<string, unknown> = {};
    edgeAdapter?: unknown;
    handleEvent = vi.fn().mockResolvedValue(undefined);
    handleContainerSync = vi.fn().mockResolvedValue(undefined);
    handleComponentSync = vi.fn().mockResolvedValue(undefined);
    scheduleStatsChangedPublic = vi.fn();
    stop = vi.fn();

    constructor(name: string) {
      this.name = name;
      this.config = { host: 'http://edge-agent-placeholder', port: 0, secret: '' };
      lastInstance = this;
    }
  }

  class _MockEdgeAgentAdapter {
    private readonly ws: {
      send: (data: string) => void;
      close: (code?: number, reason?: string) => void;
    };
    activate = vi.fn();
    onDisconnect = vi.fn().mockResolvedValue(undefined);
    readonly reconnected: boolean;
    readonly capabilities: string[];
    // Mirrors the real EdgeAgentAdapter.terminate(): sends an error frame in
    // the same shape as sendErrorAndClose (`{ type: 'error', data: { message,
    // code } }`), then closes with (closeCode, errorCode) — so
    // disconnectByKeyId's revoke tests can assert on the raw ws exactly as
    // they did before Fix 2 routed revocation through the adapter.
    terminate = vi.fn((errorCode: string, message: string, closeCode: number) => {
      try {
        this.ws.send(JSON.stringify({ type: 'error', data: { message, code: errorCode } }));
      } catch {
        // best effort
      }
      this.ws.close(closeCode, errorCode);
    });
    // Mirrors the real EdgeAgentAdapter.shutdown(): a going-away close.
    shutdown = vi.fn(() => {
      this.ws.close(1001, 'controller shutting down');
    });

    constructor(
      _client: unknown,
      ws: { send: (data: string) => void; close: (code?: number, reason?: string) => void },
      options: { reconnected?: boolean; capabilities?: string[] } = {},
    ) {
      this.ws = ws;
      this.reconnected = options.reconnected ?? false;
      this.capabilities = options.capabilities ?? [];
      lastAdapterInstance = this;
    }
  }

  return {
    MockAgentClient: _MockAgentClient,
    MockEdgeAgentAdapter: _MockEdgeAgentAdapter,
    getLastAgentClientInstance: () => lastInstance,
    getLastEdgeAgentAdapterInstance: () => lastAdapterInstance,
  };
});

vi.mock('../agent/AgentClient.js', () => ({
  AgentClient: MockAgentClient,
}));

vi.mock('../agent/EdgeAgentAdapter.js', () => ({
  EdgeAgentAdapter: MockEdgeAgentAdapter,
}));

vi.mock('../agent/manager.js', () => ({
  addAgent: vi.fn(),
  removeAgent: vi.fn(),
  getAgent: vi.fn(() => undefined),
  getAgents: vi.fn(() => []),
}));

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

// ---- Test utilities ----

function generateKeyPair(): {
  privateKey: import('node:crypto').KeyObject;
  rawPublicKey: Buffer;
  pubkeyBase64: string;
  keyId: string;
} {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const rawPublicKey = spki.subarray(12); // Ed25519 SPKI = 12-byte header + 32 raw bytes
  const pubkeyBase64 = rawPublicKey.toString('base64');
  const keyId = createHash('sha256').update(rawPublicKey).digest().subarray(0, 8).toString('hex');
  return { privateKey, rawPublicKey, pubkeyBase64, keyId };
}

function signHello(
  privateKey: import('node:crypto').KeyObject,
  timestamp: number,
  nonce: string,
  canonicalPath = '/api/portwing/ws',
): string {
  const canonical = Buffer.from(
    [
      'GET',
      canonicalPath,
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      String(timestamp),
      nonce,
    ].join('\n'),
  );
  const sigBuf = cryptoSign(null, canonical, privateKey);
  return sigBuf.toString('base64url');
}

function makeNonce(): string {
  return 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'; // 32 hex chars
}

type MockWs = {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  listeners: Map<string, ((...args: unknown[]) => void)[]>;
  sentMessages: string[];
  emit: (event: string, ...args: unknown[]) => void;
};

function createMockWs(): MockWs {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const sentMessages: string[] = [];

  const ws: MockWs = {
    send: vi.fn((data: string) => sentMessages.push(data)),
    close: vi.fn(),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
    }),
    listeners,
    sentMessages,
    emit: (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
    },
  };
  return ws;
}

type MockSocket = {
  write: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  destroyed: boolean;
};

function createMockSocket(): MockSocket {
  return {
    write: vi.fn(),
    destroy: vi.fn(),
    destroyed: false,
  };
}

function createRequest(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    url,
    headers,
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage;
}

function createGateway(
  keyRecord: AgentKeyRecord | null = null,
  options: {
    isRateLimited?: () => boolean;
    getAgent?: () => unknown;
    keyStore?: typeof persistedAgentKeys;
    getKey?: (keyId: string) => AgentKeyRecord | null;
  } = {},
) {
  const mockKeyStore = {
    getKey: vi.fn(options.getKey ?? (() => keyRecord)),
    addKey: vi.fn(),
    revokeKey: vi.fn(),
    listKeys: vi.fn(() => []),
    createCollections: vi.fn(),
    loadAuthorizedKeysFile: vi.fn(),
  };

  let upgradedWs: MockWs | undefined;
  const mockWsServer = {
    handleUpgrade: vi.fn(
      (_request: unknown, _socket: unknown, _head: unknown, callback: (ws: MockWs) => void) => {
        upgradedWs = createMockWs();
        callback(upgradedWs);
      },
    ),
  };

  const gateway = createPortwingWsGateway({
    webSocketServer: mockWsServer as unknown as Parameters<
      typeof createPortwingWsGateway
    >[0]['webSocketServer'],
    isRateLimited: options.isRateLimited ?? (() => false),
    serverConfiguration: {},
    getAgentKeys: options.keyStore ?? mockKeyStore,
  });

  return { gateway, mockWsServer, mockKeyStore, getUpgradedWs: () => upgradedWs };
}

function sendMessageToGateway(ws: MockWs, payload: unknown) {
  ws.emit('message', JSON.stringify(payload));
}

function buildHello(
  keyId: string,
  timestamp: number,
  nonce: string,
  signature: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    type: 'hello',
    data: {
      version: '0.2.0',
      protocol: 'portwing/1.0',
      agentId: 'test-agent-123',
      agentName: 'test-agent',
      dockerVersion: '27.0.0',
      hostname: 'test-host',
      capabilities: ['compose', 'exec', 'metrics', 'events'],
      drydockCompat: '1.4.0',
      pubKeyId: keyId,
      timestamp,
      nonce,
      signature,
      ...overrides,
    },
  };
}

// ---- Tests ----

test('reports the canonical configuration version in the welcome frame', async () => {
  clearNonceCacheForTesting();
  // Reset the module-level version cache so this test stays order-independent —
  // an earlier inject or welcome would otherwise let it skip getVersion().
  injectDrydockVersionForTesting(undefined);
  vi.mocked(getVersion).mockClear();

  const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
  const ts = Math.floor(Date.now() / 1000);
  const nonce = 'd2b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
  const sig = signHello(privateKey, ts, nonce);
  const record: AgentKeyRecord = {
    keyId,
    pubkey: pubkeyBase64,
    label: 'test',
    createdAt: new Date().toISOString(),
    revokedAt: null,
  };

  const { gateway, getUpgradedWs } = createGateway(record);
  gateway.handleUpgrade(
    createRequest('/api/portwing/ws'),
    createMockSocket() as unknown as Socket,
    Buffer.alloc(0),
  );
  const ws = getUpgradedWs()!;

  sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
  // Bounded wait instead of a fixed sleep — the async Ed25519 verification
  // makes frame timing scheduler-dependent under CI load.
  await vi.waitFor(() => {
    expect(ws.sentMessages.length).toBeGreaterThan(0);
  });

  const welcome = JSON.parse(ws.sentMessages[0]) as {
    data: { config: { drydockVersion: string } };
  };
  // Assert the literal sentinel, not getVersion()'s return — comparing against
  // the same mock production calls would pass even if the frame hard-coded it.
  expect(welcome.data.config.drydockVersion).toBe('9.9.9-test');
  expect(getVersion).toHaveBeenCalled();
});

describe('PORTWING_WS_ROUTE_PATTERN', () => {
  test('matches canonical /api/portwing/ws', () => {
    expect(PORTWING_WS_ROUTE_PATTERN.test('/api/portwing/ws')).toBe(true);
  });

  test('matches canonical /api/v1/portwing/ws', () => {
    expect(PORTWING_WS_ROUTE_PATTERN.test('/api/v1/portwing/ws')).toBe(true);
  });

  test('does not match /api/portwing/ws/extra', () => {
    expect(PORTWING_WS_ROUTE_PATTERN.test('/api/portwing/ws/extra')).toBe(false);
  });

  test('does not match /api/containers', () => {
    expect(PORTWING_WS_ROUTE_PATTERN.test('/api/containers')).toBe(false);
  });
});

describe('handleUpgrade — pre-upgrade checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
  });

  test('does nothing when URL does not match pattern', () => {
    const { gateway, mockWsServer } = createGateway();
    const socket = createMockSocket();
    const request = createRequest('/api/containers');

    gateway.handleUpgrade(request, socket as unknown as Socket, Buffer.alloc(0));

    expect(mockWsServer.handleUpgrade).not.toHaveBeenCalled();
    expect(socket.write).not.toHaveBeenCalled();
    expect(socket.destroy).not.toHaveBeenCalled();
  });

  test('returns 403 when Origin header is present and mismatched', () => {
    const { gateway } = createGateway(null, {});
    const socket = createMockSocket();
    const request = createRequest('/api/portwing/ws', {
      origin: 'http://evil.example.com',
      host: 'mydrydock.example.com',
    });

    gateway.handleUpgrade(request, socket as unknown as Socket, Buffer.alloc(0));

    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('403'));
    expect(socket.destroy).toHaveBeenCalled();
  });

  test('returns 429 when rate limited', () => {
    const { gateway } = createGateway(null, { isRateLimited: () => true });
    const socket = createMockSocket();
    const request = createRequest('/api/portwing/ws');

    gateway.handleUpgrade(request, socket as unknown as Socket, Buffer.alloc(0));

    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('429'));
  });
});

describe('handleUpgrade — hello timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    clearNonceCacheForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('closes with 1008 hello timeout when no message arrives within 30s', async () => {
    const { gateway, getUpgradedWs } = createGateway();
    const socket = createMockSocket();
    const request = createRequest('/api/portwing/ws');

    gateway.handleUpgrade(request, socket as unknown as Socket, Buffer.alloc(0));
    const ws = getUpgradedWs()!;

    vi.advanceTimersByTime(30_001);

    expect(ws.close).toHaveBeenCalledWith(1008, 'hello timeout');
  });
});

describe('hello verification — rejection paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
  });

  function doHandshake(
    keyRecord: AgentKeyRecord | null,
    payload: unknown,
    opts: { isRateLimited?: () => boolean } = {},
  ) {
    const { gateway, getUpgradedWs } = createGateway(keyRecord, opts);
    const socket = createMockSocket();
    const request = createRequest('/api/portwing/ws');

    gateway.handleUpgrade(request, socket as unknown as Socket, Buffer.alloc(0));
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, payload);
    return { ws };
  }

  test('parse-error on invalid JSON', async () => {
    const { gateway, getUpgradedWs } = createGateway();
    const socket = createMockSocket();
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      socket as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    ws.emit('message', 'not json');
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.type).toBe('error');
    expect(errorFrame.data.code).toBe('parse-error');
    expect(ws.close).toHaveBeenCalledWith(1008, 'parse-error');
  });

  test('expected-hello when type is not hello', async () => {
    const { ws } = doHandshake(null, { type: 'ping', data: {} });
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('expected-hello');
    expect(ws.close).toHaveBeenCalledWith(1008, 'expected-hello');
  });

  test.each([
    ['null', null],
    ['empty string', ''],
    ['blank string', '   '],
    ['oversized string', '1'.repeat(65)],
    ['number', 42],
    ['boolean', true],
    ['array', ['1.4.0']],
    ['object', { version: '1.4.0' }],
  ])('rejects %s drydockCompat before key lookup', async (_label, drydockCompat) => {
    const { privateKey, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = makeNonce();
    const sig = signHello(privateKey, ts, nonce);
    const { gateway, getUpgradedWs, mockKeyStore } = createGateway(null);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { drydockCompat }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame).toMatchObject({
      type: 'error',
      data: { code: 'invalid-drydock-compat' },
    });
    expect(ws.close).toHaveBeenCalledWith(1008, 'invalid-drydock-compat');
    expect(mockKeyStore.getKey).not.toHaveBeenCalled();
  });

  test('contains an unexpected hello dependency rejection and accepts the next connection', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    const { gateway, getUpgradedWs, mockKeyStore } = createGateway(record);
    mockKeyStore.getKey
      .mockImplementationOnce(() => {
        throw new Error('unexpected key-store failure');
      })
      .mockReturnValue(record);

    const firstTimestamp = Math.floor(Date.now() / 1000);
    const firstNonce = 'a0000000000000000000000000000001';
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const firstWs = getUpgradedWs()!;
    sendMessageToGateway(
      firstWs,
      buildHello(
        keyId,
        firstTimestamp,
        firstNonce,
        signHello(privateKey, firstTimestamp, firstNonce),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    const errorFrame = JSON.parse(firstWs.sentMessages[0]) as {
      type: string;
      data: { code: string; message: string };
    };
    expect(errorFrame).toEqual({
      type: 'error',
      data: { code: 'internal-error', message: 'Internal server error' },
    });
    expect(firstWs.close).toHaveBeenCalledWith(1011, 'internal-error');

    const secondTimestamp = Math.floor(Date.now() / 1000);
    const secondNonce = 'a0000000000000000000000000000002';
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const secondWs = getUpgradedWs()!;
    sendMessageToGateway(
      secondWs,
      buildHello(
        keyId,
        secondTimestamp,
        secondNonce,
        signHello(privateKey, secondTimestamp, secondNonce),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(JSON.parse(secondWs.sentMessages[0]) as { type: string }).toMatchObject({
      type: 'welcome',
    });
  });

  test('protocol-mismatch when protocol is portwing/1', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = makeNonce();
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { ws } = doHandshake(
      record,
      buildHello(keyId, ts, nonce, sig, { protocol: 'portwing/1' }),
    );
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('protocol-mismatch');
    expect(ws.close).toHaveBeenCalledWith(1008, 'protocol-mismatch');
  });

  test('protocol-mismatch when protocol is portwing/2.0', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = makeNonce();
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { ws } = doHandshake(
      record,
      buildHello(keyId, ts, nonce, sig, { protocol: 'portwing/2.0' }),
    );
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('protocol-mismatch');
  });

  test('no-auth when no Ed25519 fields and no tokenHash', async () => {
    const { ws } = doHandshake(null, {
      type: 'hello',
      data: {
        version: '0.2.0',
        protocol: 'portwing/1.0',
        agentId: 'test',
        agentName: 'test',
        dockerVersion: 'unknown',
        hostname: 'test',
        capabilities: [],
      },
    });
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('no-auth');
    expect(ws.close).toHaveBeenCalledWith(1008, 'no-auth');
  });

  test('ed25519-required when tokenHash present but no Ed25519 fields', async () => {
    const { ws } = doHandshake(null, {
      type: 'hello',
      data: {
        version: '0.2.0',
        protocol: 'portwing/1.0',
        agentId: 'test',
        agentName: 'test',
        dockerVersion: 'unknown',
        hostname: 'test',
        capabilities: [],
        tokenHash: 'present',
      },
    });
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    // Edge endpoint requires Ed25519; token-hash-only agents receive a clear error
    // rather than the generic 'no-auth' code so operators know what to fix.
    expect(errorFrame.data.code).toBe('ed25519-required');
    expect(ws.close).toHaveBeenCalledWith(1008, 'ed25519-required');
  });

  test('unknown-key when key not in registry', async () => {
    const { privateKey, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = makeNonce();
    const sig = signHello(privateKey, ts, nonce);

    const { ws } = doHandshake(null, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('unknown-key');
    expect(ws.close).toHaveBeenCalledWith(1008, 'unknown-key');
  });

  test('timestamp-skew when timestamp too far in past (now - 61s)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000) - 61;
    const nonce = makeNonce();
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { ws } = doHandshake(record, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('timestamp-skew');
    expect(ws.close).toHaveBeenCalledWith(1008, 'timestamp-skew');
  });

  test('timestamp-skew when timestamp too far in future (now + 61s)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000) + 61;
    const nonce = makeNonce();
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { ws } = doHandshake(record, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('timestamp-skew');
  });

  test('bad-nonce when nonce is 31 chars (not 32)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const badNonce = 'a'.repeat(31); // 31 chars
    const sig = signHello(privateKey, ts, badNonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { ws } = doHandshake(record, buildHello(keyId, ts, badNonce, sig));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('bad-nonce');
    expect(ws.close).toHaveBeenCalledWith(1008, 'bad-nonce');
  });

  test('replay when same nonce used twice', async () => {
    // Both connections use a valid keypair and a correct signature so that the
    // first hello fully succeeds (nonce is seeded into the global cache only
    // after signature verification), then the second with the identical nonce
    // must be rejected with exactly 'replay' — never 'bad-signature'.
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = makeNonce();
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    clearNonceCacheForTesting();

    // First connection: valid hello — should succeed (welcome sent) and seed the nonce.
    const { gateway: gw1, getUpgradedWs: getWs1 } = createGateway(record);
    gw1.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws1 = getWs1()!;
    sendMessageToGateway(ws1, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // Verify the first connection received a welcome (proves the nonce was seeded
    // after successful auth, not before — which is the core invariant being tested).
    const firstFrame = JSON.parse(ws1.sentMessages[0]) as { type: string };
    expect(firstFrame.type).toBe('welcome');

    // Second connection: same nonce — must be rejected with exactly 'replay'.
    const { gateway: gw2, getUpgradedWs: getWs2 } = createGateway(record);
    gw2.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws2 = getWs2()!;
    sendMessageToGateway(ws2, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const replayFrame = JSON.parse(ws2.sentMessages[0]) as {
      type: string;
      data: { code: string };
    };
    expect(replayFrame.data.code).toBe('replay');
    expect(ws2.close).toHaveBeenCalledWith(1008, 'replay');
  });

  test('bad-signature when Ed25519 signature is wrong', async () => {
    const { privateKey: _k1, pubkeyBase64, keyId } = generateKeyPair();
    const { privateKey: wrongKey } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    // Different nonce for this test to avoid replay collision
    const nonce = 'b1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(wrongKey, ts, nonce); // signed with wrong key

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { ws } = doHandshake(record, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('bad-signature');
    expect(ws.close).toHaveBeenCalledWith(1008, 'bad-signature');
  });

  test('revoked key → unknown-key', async () => {
    const { privateKey, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'c1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    // null simulates getKey returning null (revoked key filtered out)
    const { ws } = doHandshake(null, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('unknown-key');
  });

  test('unknown-key error message does not echo the supplied keyId', async () => {
    // Regression guard: the error body must never reflect attacker-controlled input.
    const { privateKey, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'c2b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const { ws } = doHandshake(null, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as {
      type: string;
      data: { code: string; message: string };
    };
    expect(errorFrame.data.code).toBe('unknown-key');
    expect(errorFrame.data.message).not.toContain(keyId);
  });

  test('parse-error when agentId is a number', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'c3b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { ws } = doHandshake(record, buildHello(keyId, ts, nonce, sig, { agentId: 42 }));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('parse-error');
    expect(ws.close).toHaveBeenCalledWith(1008, 'parse-error');
  });

  test('parse-error when agentId exceeds 64 chars', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'c4b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const longId = 'a'.repeat(65);
    const { ws } = doHandshake(record, buildHello(keyId, ts, nonce, sig, { agentId: longId }));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('parse-error');
  });

  test('parse-error when agentId contains unsafe characters', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'c5b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { ws } = doHandshake(
      record,
      buildHello(keyId, ts, nonce, sig, { agentId: 'agent\x00id' }),
    );
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('parse-error');
  });

  test('unknown-key when keyId has wrong format (not 16 hex chars)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'c6b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    // Send a keyId that is too long / contains non-hex chars
    const { ws } = doHandshake(record, buildHello('../../../../etc/passwd', ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('unknown-key');
    expect(ws.close).toHaveBeenCalledWith(1008, 'unknown-key');
  });

  test('bad-signature does NOT seed the nonce into the replay cache', async () => {
    // Regression guard for the pre-fix race: if a bad-sig hello were to commit
    // the nonce, an attacker with one valid keyId could exhaust the nonce pool.
    // After the fix, only verified hellos may seed the cache.
    const { privateKey: _k1, pubkeyBase64, keyId } = generateKeyPair();
    const { privateKey: wrongKey } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'c7b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const badSig = signHello(wrongKey, ts, nonce);
    const goodSig = signHello(_k1, ts, nonce); // correct sig for the same nonce

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    clearNonceCacheForTesting();

    // First attempt: bad signature — must NOT seed the nonce.
    const { ws: ws1 } = doHandshake(record, buildHello(keyId, ts, nonce, badSig));
    await new Promise((r) => setTimeout(r, 10));
    const firstErr = JSON.parse(ws1.sentMessages[0]) as { data: { code: string } };
    expect(firstErr.data.code).toBe('bad-signature');

    // Second attempt: same nonce but now with the correct signature.
    // If the nonce had been seeded on the first (bad-sig) attempt this would
    // return 'replay'; with the fix it must proceed to the welcome.
    const { gateway: gw2, getUpgradedWs: getWs2 } = createGateway(record);
    gw2.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws2 = getWs2()!;
    sendMessageToGateway(ws2, buildHello(keyId, ts, nonce, goodSig));
    await new Promise((r) => setTimeout(r, 10));

    const secondFrame = JSON.parse(ws2.sentMessages[0]) as { type: string };
    expect(secondFrame.type).toBe('welcome');
  });
});

describe('hello verification — happy path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
  });

  test('sends welcome with correct structure for valid Ed25519 hello', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'd1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    const socket = createMockSocket();
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      socket as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // Should have sent a welcome
    expect(ws.sentMessages.length).toBeGreaterThan(0);
    const welcome = JSON.parse(ws.sentMessages[0]) as {
      type: string;
      data: {
        pollInterval: number;
        config: {
          serverCompatLevel: string;
          supportedProtocols: string;
        };
      };
    };
    expect(welcome.type).toBe('welcome');
    expect(welcome.data.pollInterval).toBeGreaterThan(0);
    expect(welcome.data.config.serverCompatLevel).toBe('1.4.0');
    expect(welcome.data.config.supportedProtocols).toBe('portwing/1.0');
  });

  // edge-response-body-b64: the welcome frame must advertise this exact
  // capability token so a new portwing agent knows it can send a non-JSON
  // response body as base64. If the token is dropped, renamed, or the
  // `capabilities` field removed from welcome, portwing silently falls back
  // to the legacy body path forever on this controller — this test fails if
  // that additive field regresses.
  test('welcome advertises the edge-response-body-b64 capability', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'f1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await vi.waitFor(() => {
      expect(ws.sentMessages.length).toBeGreaterThan(0);
    });

    const welcome = JSON.parse(ws.sentMessages[0]) as {
      type: string;
      data: { capabilities: string[] };
    };
    expect(welcome.type).toBe('welcome');
    expect(welcome.data.capabilities).toContain('edge-response-body-b64');
  });

  // A hello frame from an old portwing agent has no `capabilities` field at
  // all (it predates the field being read on this side). The handshake must
  // still complete with a welcome — no protocol-mismatch, no compat
  // regression — since this is an additive, capability-gated negotiation,
  // not a protocol version bump.
  test.each([
    [['edge-request-body-stream'], ['edge-request-body-stream']],
    [['edge-request-body-stream', 1, null], ['edge-request-body-stream']],
    [undefined, []],
    ['edge-request-body-stream', []],
  ])(
    'passes only advertised capability strings to the adapter (%j)',
    async (capabilities, expected) => {
      const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
      const ts = Math.floor(Date.now() / 1000);
      const nonce = 'f1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
      const sig = signHello(privateKey, ts, nonce);
      const { gateway, getUpgradedWs } = createGateway({
        keyId,
        pubkey: pubkeyBase64,
        label: 'test',
        createdAt: new Date().toISOString(),
        revokedAt: null,
      });
      gateway.handleUpgrade(
        createRequest('/api/portwing/ws'),
        createMockSocket() as unknown as Socket,
        Buffer.alloc(0),
      );
      sendMessageToGateway(getUpgradedWs()!, buildHello(keyId, ts, nonce, sig, { capabilities }));
      await vi.waitFor(() =>
        expect(getLastEdgeAgentAdapterInstance()?.capabilities).toEqual(expected),
      );
    },
  );

  test('an old-shaped hello with no capabilities field still completes the handshake', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'f2b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    // capabilities: undefined drops the key entirely on JSON.stringify,
    // reproducing the exact shape of a pre-capabilities hello frame.
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { capabilities: undefined }));
    await vi.waitFor(() => {
      expect(ws.sentMessages.length).toBeGreaterThan(0);
    });

    const welcome = JSON.parse(ws.sentMessages[0]) as {
      type: string;
      data: { capabilities: string[] };
    };
    expect(welcome.type).toBe('welcome');
    expect(welcome.data.capabilities).toContain('edge-response-body-b64');
  });

  test('uses the controller-configured poll interval in the welcome and agent metadata', async () => {
    mockGetPortwingPollInterval.mockReturnValueOnce(5);
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'd2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await vi.waitFor(() => {
      expect(ws.sentMessages.length).toBeGreaterThan(0);
    });

    const welcome = JSON.parse(ws.sentMessages[0]) as {
      data: { pollInterval: number };
    };
    expect(welcome.data.pollInterval).toBe(5);
    expect(getLastAgentClientInstance()?.info).toMatchObject({ pollInterval: '5' });
  });

  describe.each([
    ['a prerelease version into base and build', { version: '1.2.3-rc.4' }, '1.2.3', '1.2.3-rc.4'],
    ['a plain version into the same base and build', { version: '1.2.3' }, '1.2.3', '1.2.3'],
  ])('hello version normalisation', (title, overrides, version, build) => {
    test(`splits ${title}`, async () => {
      const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
      const ts = Math.floor(Date.now() / 1000);
      const nonce = 'a9b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
      const sig = signHello(privateKey, ts, nonce);
      const record: AgentKeyRecord = {
        keyId,
        pubkey: pubkeyBase64,
        label: 'test',
        createdAt: new Date().toISOString(),
        revokedAt: null,
      };
      const { gateway, getUpgradedWs } = createGateway(record);
      gateway.handleUpgrade(
        createRequest('/api/portwing/ws'),
        createMockSocket() as unknown as Socket,
        Buffer.alloc(0),
      );
      const ws = getUpgradedWs()!;
      sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, overrides));
      await vi.waitFor(() => {
        expect(ws.sentMessages.length).toBeGreaterThan(0);
      });
      expect(getLastAgentClientInstance()?.info).toMatchObject({ version, build });
    });
  });

  test('leaves version and build unset when hello carries no version', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'b9b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { version: undefined }));
    await vi.waitFor(() => {
      expect(ws.sentMessages.length).toBeGreaterThan(0);
    });
    const info = getLastAgentClientInstance()?.info as Record<string, unknown>;
    expect(info.version).toBeUndefined();
    expect('build' in info).toBe(false);
    expect(typeof info.pollInterval).toBe('string');
  });

  test('protocol portwing/1.0 is accepted', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'e1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    const socket = createMockSocket();
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      socket as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // Welcome should be the only sent frame on success
    const welcome = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(welcome.type).toBe('welcome');
  });

  test('protocol portwing/1.0 is accepted with Portwing canonical signature path', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'e2b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce, '/api/portwing/ws');

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    const socket = createMockSocket();
    gateway.handleUpgrade(
      createRequest('/api/v1/portwing/ws'),
      socket as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { protocol: 'portwing/1.0' }));
    await new Promise((r) => setTimeout(r, 10));

    const welcome = JSON.parse(ws.sentMessages[0]) as {
      type: string;
      data: { config: { supportedProtocols: string } };
    };
    expect(welcome.type).toBe('welcome');
    expect(welcome.data.config.supportedProtocols).toBe('portwing/1.0');
  });
});

describe('edgeAdapter wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
  });

  test('client.edgeAdapter is set after a successful hello handshake', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'f1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const client = getLastAgentClientInstance();
    expect(client?.edgeAdapter).toBeInstanceOf(MockEdgeAgentAdapter);
  });
});

describe('name-binding durability — immediate flush on new bind (Fix 1: hard-kill squat window)', () => {
  // Regression coverage for: a just-written name→key binding only lived in
  // Loki's in-memory collection until the next autosave (5 min) or graceful
  // shutdown (app/store/index.ts). A hard-kill/OOM/power-loss in between lost
  // it; a restarted server rehydrated from the stale on-disk file believing
  // the name unbound, reopening the exact squat window the binding exists to
  // close. Fixed by awaiting store/index.ts's save() immediately after a
  // brand-new binding, before the welcome is sent (see processHello Step 10c).
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
    mockSaveStore.mockReset().mockResolvedValue(undefined);
  });

  test('a brand-new agent name triggers exactly one durable flush, completed before the welcome is sent', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'e0000000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const welcomeFrame = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(welcomeFrame.type).toBe('welcome');
    expect(mockSaveStore).toHaveBeenCalledTimes(1);
    // The flush must complete before the welcome frame is sent on the wire.
    expect(mockSaveStore.mock.invocationCallOrder[0]).toBeLessThan(
      ws.send.mock.invocationCallOrder[0],
    );
  });

  test('a reconnect under an already-owned name does not trigger a new durable flush', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const ts1 = Math.floor(Date.now() / 1000);
    const nonce1 = 'e0100000000000000000000000000001';
    const sig1 = signHello(privateKey, ts1, nonce1);
    const { gateway: gw1, getUpgradedWs: getWs1 } = createGateway(record);
    gw1.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws1 = getWs1()!;
    sendMessageToGateway(ws1, buildHello(keyId, ts1, nonce1, sig1));
    await new Promise((r) => setTimeout(r, 10));
    expect((JSON.parse(ws1.sentMessages[0]) as { type: string }).type).toBe('welcome');
    expect(mockSaveStore).toHaveBeenCalledTimes(1);
    mockSaveStore.mockClear();

    // Same key, same (default) agentName, fresh connection — a reconnect.
    const ts2 = Math.floor(Date.now() / 1000);
    const nonce2 = 'e0100000000000000000000000000002';
    const sig2 = signHello(privateKey, ts2, nonce2);
    const { gateway: gw2, getUpgradedWs: getWs2 } = createGateway(record);
    gw2.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws2 = getWs2()!;
    sendMessageToGateway(ws2, buildHello(keyId, ts2, nonce2, sig2));
    await new Promise((r) => setTimeout(r, 10));

    expect((JSON.parse(ws2.sentMessages[0]) as { type: string }).type).toBe('welcome');
    expect(mockSaveStore).not.toHaveBeenCalled();
    expect(getLastEdgeAgentAdapterInstance()?.reconnected).toBe(true);
  });

  test('a save failure on new-bind flush denies the hello and rolls back all reserved state', async () => {
    mockSaveStore.mockRejectedValueOnce(new Error('disk full'));

    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'e0200000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    expect(mockSaveStore).toHaveBeenCalledTimes(1); // confirms the rejection was actually exercised

    const errorFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { code: string; message: string };
    };
    expect(errorFrame.type).toBe('error');
    expect(errorFrame.data.code).toBe('internal-error');
    expect(ws.close).toHaveBeenCalledWith(1011, 'internal-error');

    // Rolled back: the name is not left claimed in the in-memory map...
    expect(nameBindingsSizeForTesting()).toBe(0);

    // ...and a fresh hello for the SAME name (any key) is admitted rather than
    // rejected as agent-name-claimed or agent-already-connected, proving the
    // nameToKeyId binding and the inFlightAgents reservation both rolled back.
    mockSaveStore.mockResolvedValue(undefined);
    const retryTs = Math.floor(Date.now() / 1000);
    const retryNonce = 'e0200000000000000000000000000002';
    const retrySig = signHello(privateKey, retryTs, retryNonce);
    const { gateway: retryGateway, getUpgradedWs: getRetryWs } = createGateway(record);
    retryGateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const retryWs = getRetryWs()!;
    sendMessageToGateway(retryWs, buildHello(keyId, retryTs, retryNonce, retrySig));
    await new Promise((r) => setTimeout(r, 10));

    const retryWelcome = JSON.parse(retryWs.sentMessages[0]) as { type: string };
    expect(retryWelcome.type).toBe('welcome');
  });
});

describe('hello verification — agentName sanitization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
  });

  async function helloWithAgentName(
    agentId: string,
    nonce: string,
    agentNameOverride: Record<string, unknown>,
  ) {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { agentId, ...agentNameOverride }));
    await new Promise((r) => setTimeout(r, 10));
    return getLastAgentClientInstance();
  }

  test('a clean agentName is used verbatim, lowercased', async () => {
    const client = await helloWithAgentName('agent-clean-1', 'a1000000000000000000000000000001', {
      agentName: 'Clean-Name',
    });
    expect(client?.name).toBe('clean-name');
  });

  test('an agentName with invalid characters is sanitized to a safe slug', async () => {
    const client = await helloWithAgentName('agent-dirty-1', 'a1000000000000000000000000000002', {
      agentName: 'My Agent!!formatted_Name日本語',
    });
    expect(client?.name).toBe('my-agent-formatted-name');
  });

  test('an empty agentName falls back to portwing-edge-<agentId>', async () => {
    const client = await helloWithAgentName('agent-empty-1', 'a1000000000000000000000000000003', {
      agentName: '',
    });
    expect(client?.name).toBe('portwing-edge-agent-empty-1');
  });

  test('an agentName that sanitizes to empty falls back to portwing-edge-<agentId>', async () => {
    const client = await helloWithAgentName('agent-allbad-1', 'a1000000000000000000000000000004', {
      agentName: '###',
    });
    expect(client?.name).toBe('portwing-edge-agent-allbad-1');
  });

  test('an omitted agentName falls back to portwing-edge-<agentId> without crashing', async () => {
    const client = await helloWithAgentName('agent-none-1', 'a1000000000000000000000000000005', {
      agentName: undefined,
    });
    expect(client?.name).toBe('portwing-edge-agent-none-1');
  });

  test('a null agentName falls back to portwing-edge-<agentId> without crashing', async () => {
    const client = await helloWithAgentName('agent-null-1', 'a1000000000000000000000000000006', {
      agentName: null,
    });
    expect(client?.name).toBe('portwing-edge-agent-null-1');
  });
});

describe('hello verification — agentName type validation (Bug 1 regression)', () => {
  // Regression coverage for: computeAgentName() called hello.agentName?.trim() with
  // no type check, so a number/boolean/array/object agentName threw a TypeError
  // (unhandled promise rejection from processHello). Non-string agentName values
  // must now be rejected gracefully via an 'invalid-agent-name' error frame + 1008
  // close, never throw.
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
  });

  // Type validation (Step 2b) runs before protocol/auth checks, so no real
  // Ed25519 key material is needed to reach it — a syntactically-complete but
  // otherwise-unauthenticated hello is enough to exercise the rejection path.
  function sendHelloWithAgentName(agentName: unknown) {
    const { gateway, getUpgradedWs } = createGateway(null);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, {
      type: 'hello',
      data: {
        version: '0.2.0',
        protocol: 'portwing/1.0',
        agentId: 'agentname-type-test',
        agentName,
        dockerVersion: '27.0.0',
        hostname: 'test-host',
        capabilities: [],
        pubKeyId: 'deadbeefdeadbeef',
        timestamp: Math.floor(Date.now() / 1000),
        nonce: makeNonce(),
        signature: 'x'.repeat(86),
      },
    });
    return ws;
  }

  test.each([
    ['number', 42],
    ['boolean', true],
    ['array', ['a', 'b']],
    ['object', { evil: true }],
  ])(
    'rejects a %s agentName with invalid-agent-name instead of throwing',
    async (_label, badValue) => {
      const ws = sendHelloWithAgentName(badValue);
      await new Promise((r) => setTimeout(r, 0));

      const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
      expect(errorFrame.type).toBe('error');
      expect(errorFrame.data.code).toBe('invalid-agent-name');
      expect(ws.close).toHaveBeenCalledWith(1008, 'invalid-agent-name');
    },
  );

  test('rejects an agentName exceeding the maximum input length', async () => {
    // MAX_AGENT_NAME_INPUT_LENGTH in portwing-ws.ts is 256; 257 chars must be rejected.
    const ws = sendHelloWithAgentName('a'.repeat(257));
    await new Promise((r) => setTimeout(r, 0));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('invalid-agent-name');
    expect(ws.close).toHaveBeenCalledWith(1008, 'invalid-agent-name');
  });
});

describe('version handshake', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
  });

  test('welcome config includes serverCompatLevel=1.4.0 and supportedProtocols=portwing/1.0', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'f1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const welcome = JSON.parse(ws.sentMessages[0]) as {
      data: { config: { serverCompatLevel: string; supportedProtocols: string } };
    };
    expect(welcome.data.config.serverCompatLevel).toBe('1.4.0');
    expect(welcome.data.config.supportedProtocols).toBe('portwing/1.0');
  });
});

describe('duplicate-agent guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
  });

  /**
   * Sends a valid hello to the given gateway and waits for processing.
   * Returns the upgraded WebSocket.
   */
  async function _sendValidHello(
    gateway: ReturnType<typeof createGateway>['gateway'],
    getUpgradedWs: ReturnType<typeof createGateway>['getUpgradedWs'],
    keyId: string,
    privateKey: import('node:crypto').KeyObject,
    pubkeyBase64: string,
    nonce: string,
  ) {
    const ts = Math.floor(Date.now() / 1000);
    const sig = signHello(privateKey, ts, nonce);
    const socket = createMockSocket();
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      socket as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { agentId: 'concurrent-agent' }));
    await new Promise((r) => setTimeout(r, 10));
    return ws;
  }

  test('agent-already-connected when manager already has the agent name', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const nonce = 'a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5';
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    // Make getAgent return a truthy value for any agent name (simulate existing connection)
    const { getAgent } = await import('../agent/manager.js');
    vi.mocked(getAgent).mockReturnValue({
      name: 'portwing-edge-concurrent-agent',
    } as unknown as Parameters<typeof getAgent>[0] extends string
      ? ReturnType<typeof getAgent>
      : never);

    const { gateway, getUpgradedWs } = createGateway(record);
    const ts = Math.floor(Date.now() / 1000);
    const sig = signHello(privateKey, ts, nonce);
    const socket = createMockSocket();
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      socket as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { agentId: 'concurrent-agent' }));
    await new Promise((r) => setTimeout(r, 10));

    const lastMsg = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      data: { code: string };
    };
    expect(lastMsg.data.code).toBe('agent-already-connected');
    expect(ws.close).toHaveBeenCalledWith(1008, 'agent-already-connected');
  });
});

describe('identity binding — agentName bound to authenticating pubKeyId (Bug 2 regression)', () => {
  // Regression coverage for: the sanitized hello.agentName became the sole
  // registry/display identity with zero binding to the Ed25519 pubKeyId that
  // authenticated the connection, so any holder of ANY valid registered key
  // could squat or steal another agent's name. Fix binds name -> pubKeyId on
  // first use (see nameToKeyId in portwing-ws.ts).
  beforeEach(() => {
    // resetAllMocks (not clearAllMocks): the preceding 'duplicate-agent guard'
    // describe leaves getAgent's mockReturnValue overridden to a truthy stub;
    // clearAllMocks only clears call history, not that implementation override.
    vi.resetAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
  });

  function makeRecord(keyId: string, pubkeyBase64: string): AgentKeyRecord {
    return {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
  }

  async function helloAs(
    record: AgentKeyRecord,
    privateKey: import('node:crypto').KeyObject,
    keyId: string,
    nonce: string,
    overrides: Record<string, unknown>,
  ) {
    const ts = Math.floor(Date.now() / 1000);
    const sig = signHello(privateKey, ts, nonce);
    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, overrides));
    await new Promise((r) => setTimeout(r, 10));
    return ws;
  }

  test('the same key reconnecting under the same agentName is admitted', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record = makeRecord(keyId, pubkeyBase64);

    const ws1 = await helloAs(record, privateKey, keyId, 'b0000000000000000000000000000001', {
      agentId: 'reconnect-agent',
      agentName: 'shared-fleet-agent',
    });
    const welcome1 = JSON.parse(ws1.sentMessages[0]) as { type: string };
    expect(welcome1.type).toBe('welcome');

    // Same key, same claimed name, fresh connection (e.g. after a network blip).
    const ws2 = await helloAs(record, privateKey, keyId, 'b0000000000000000000000000000002', {
      agentId: 'reconnect-agent',
      agentName: 'shared-fleet-agent',
    });
    const welcome2 = JSON.parse(ws2.sentMessages[0]) as { type: string };
    expect(welcome2.type).toBe('welcome');
  });

  describe('a renamed agent keeps its stable hello.agentId', () => {
    async function claimWithOtherKey(name: string, nonce: string) {
      const other = generateKeyPair();
      const ws = await helloAs(
        makeRecord(other.keyId, other.pubkeyBase64),
        other.privateKey,
        other.keyId,
        nonce,
        { agentId: 'someone-else', agentName: name },
      );
      return JSON.parse(ws.sentMessages[0]) as { type: string; data: { code?: string } };
    }

    test('releases the old name once the same key and agentId come back under a new one', async () => {
      const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
      const record = makeRecord(keyId, pubkeyBase64);
      await helloAs(record, privateKey, keyId, 'b3000000000000000000000000000001', {
        agentId: 'stable-id',
        agentName: 'old-name',
      });
      const renamed = await helloAs(record, privateKey, keyId, 'b3000000000000000000000000000002', {
        agentId: 'stable-id',
        agentName: 'new-name',
      });
      expect((JSON.parse(renamed.sentMessages[0]) as { type: string }).type).toBe('welcome');

      // Another key can take the vacated name, but not the one the agent now uses.
      expect((await claimWithOtherKey('old-name', 'b3000000000000000000000000000003')).type).toBe(
        'welcome',
      );
      expect(
        (await claimWithOtherKey('new-name', 'b3000000000000000000000000000004')).data.code,
      ).toBe('agent-name-claimed');
    });

    test('keeps the old name while an agent is still connected under it', async () => {
      const { getAgent } = await import('../agent/manager.js');
      const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
      const record = makeRecord(keyId, pubkeyBase64);
      await helloAs(record, privateKey, keyId, 'b3000000000000000000000000000011', {
        agentId: 'stable-id',
        agentName: 'busy-name',
      });
      vi.mocked(getAgent).mockImplementation(((name: string) =>
        name === 'busy-name' ? { name } : undefined) as unknown as typeof getAgent);
      await helloAs(record, privateKey, keyId, 'b3000000000000000000000000000012', {
        agentId: 'stable-id',
        agentName: 'other-name',
      });
      expect(
        (await claimWithOtherKey('busy-name', 'b3000000000000000000000000000013')).data.code,
      ).toBe('agent-name-claimed');
    });

    test('keeps the old name when the agentId differs, since that is a different agent', async () => {
      const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
      const record = makeRecord(keyId, pubkeyBase64);
      await helloAs(record, privateKey, keyId, 'b3000000000000000000000000000021', {
        agentId: 'first-agent',
        agentName: 'name-one',
      });
      await helloAs(record, privateKey, keyId, 'b3000000000000000000000000000022', {
        agentId: 'second-agent',
        agentName: 'name-two',
      });
      expect(
        (await claimWithOtherKey('name-one', 'b3000000000000000000000000000023')).data.code,
      ).toBe('agent-name-claimed');
    });

    test('a reconnect under the same name releases nothing', async () => {
      const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
      const record = makeRecord(keyId, pubkeyBase64);
      for (const nonce of [
        'b3000000000000000000000000000031',
        'b3000000000000000000000000000032',
      ]) {
        await helloAs(record, privateKey, keyId, nonce, {
          agentId: 'stable-id',
          agentName: 'steady-name',
        });
      }
      expect(
        (await claimWithOtherKey('steady-name', 'b3000000000000000000000000000033')).data.code,
      ).toBe('agent-name-claimed');
    });

    test('a name that only exists as the agentId fallback is released the same way', async () => {
      const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
      const record = makeRecord(keyId, pubkeyBase64);
      await helloAs(record, privateKey, keyId, 'b3000000000000000000000000000041', {
        agentId: 'fallback-id',
        agentName: '',
      });
      await helloAs(record, privateKey, keyId, 'b3000000000000000000000000000042', {
        agentId: 'fallback-id',
        agentName: 'now-named',
      });
      expect(
        (await claimWithOtherKey('portwing-edge-fallback-id', 'b3000000000000000000000000000043'))
          .type,
      ).toBe('welcome');
    });
  });

  describe('former names the connected agent may take containers from', () => {
    function formerName(name: string): boolean | undefined {
      const client = getLastAgentClientInstance() as unknown as {
        isFormerName?: (name: string) => boolean;
      };
      return client.isFormerName?.(name);
    }

    function newAgent() {
      const pair = generateKeyPair();
      const record = makeRecord(pair.keyId, pair.pubkeyBase64);
      return (nonce: string, agentName: string, agentId = 'stable-id') =>
        helloAs(record, pair.privateKey, pair.keyId, nonce.padStart(32, '0'), {
          agentId,
          agentName,
        });
    }

    test('includes a name released by a rename while the controller stayed up', async () => {
      const hello = newAgent();
      await hello('c1', 'old-name');
      await hello('c2', 'new-name');

      expect(formerName('old-name')).toBe(true);
      expect(formerName('new-name')).toBe(false);
      expect(formerName('never-seen')).toBe(false);

      // Once another key holds the released name it is that agent's.
      const client = getLastAgentClientInstance() as unknown as {
        isFormerName: (name: string) => boolean;
      };
      await newAgent()('c3', 'old-name', 'someone-else');
      expect(client.isFormerName('old-name')).toBe(false);
    });

    test('includes a rehydrated name of the same key after a controller restart', async () => {
      const db = createMigratedMemoryDatabase();
      nameBindingsStore.createCollections(db);
      try {
        const pair = generateKeyPair();
        nameBindingsStore.upsertBinding('old-name', pair.keyId, Date.now());

        await helloAs(
          makeRecord(pair.keyId, pair.pubkeyBase64),
          pair.privateKey,
          pair.keyId,
          'c4'.padStart(32, '0'),
          { agentId: 'stable-id', agentName: 'new-name' },
        );

        expect(formerName('old-name')).toBe(true);
      } finally {
        nameBindingsStore.clearCollectionForTesting();
        db.close();
      }
    });

    test('excludes a name held by another key', async () => {
      await newAgent()('c5', 'their-name', 'someone-else');
      await newAgent()('c6', 'my-name');

      expect(formerName('their-name')).toBe(false);
    });

    test('excludes a name of the same key that has a live connection', async () => {
      const { getAgent } = await import('../agent/manager.js');
      const hello = newAgent();
      await hello('c7', 'live-name', 'first-host');
      vi.mocked(getAgent).mockImplementation(((name: string) =>
        name === 'live-name' ? { name } : undefined) as unknown as typeof getAgent);
      await hello('c8', 'my-name', 'second-host');

      expect(formerName('live-name')).toBe(false);
    });

    test('excludes a name of the same key that is still registering', async () => {
      const hello = newAgent();
      // The first hello stays in flight: its binding flush never resolves.
      mockSaveStore.mockReturnValueOnce(new Promise(() => {}));
      await hello('c9', 'pending-name', 'first-host');
      await hello('ca', 'my-name', 'second-host');

      expect(formerName('pending-name')).toBe(false);
    });
  });

  test('a different key claiming an in-use agentName is rejected as a squat attempt', async () => {
    const owner = generateKeyPair();
    const attacker = generateKeyPair();
    const ownerRecord = makeRecord(owner.keyId, owner.pubkeyBase64);
    const attackerRecord = makeRecord(attacker.keyId, attacker.pubkeyBase64);

    const ws1 = await helloAs(
      ownerRecord,
      owner.privateKey,
      owner.keyId,
      'b1000000000000000000000000000001',
      { agentId: 'owner-agent', agentName: 'production-worker' },
    );
    const welcome1 = JSON.parse(ws1.sentMessages[0]) as { type: string };
    expect(welcome1.type).toBe('welcome');

    // A different, otherwise-valid key tries to register under the same name.
    const ws2 = await helloAs(
      attackerRecord,
      attacker.privateKey,
      attacker.keyId,
      'b1000000000000000000000000000002',
      { agentId: 'attacker-agent', agentName: 'production-worker' },
    );
    const errorFrame = JSON.parse(ws2.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.type).toBe('error');
    expect(errorFrame.data.code).toBe('agent-name-claimed');
    expect(ws2.close).toHaveBeenCalledWith(1008, 'agent-name-claimed');
  });

  test('revoking a key releases only ITS name binding, leaving other bindings intact', async () => {
    const owner = generateKeyPair();
    const successor = generateKeyPair();
    const bystander = generateKeyPair();
    const attacker = generateKeyPair();
    const ownerRecord = makeRecord(owner.keyId, owner.pubkeyBase64);
    const successorRecord = makeRecord(successor.keyId, successor.pubkeyBase64);
    const bystanderRecord = makeRecord(bystander.keyId, bystander.pubkeyBase64);
    const attackerRecord = makeRecord(attacker.keyId, attacker.pubkeyBase64);

    const ws1 = await helloAs(
      ownerRecord,
      owner.privateKey,
      owner.keyId,
      'b2000000000000000000000000000001',
      { agentId: 'decommissioned-agent', agentName: 'edge-node-7' },
    );
    expect((JSON.parse(ws1.sentMessages[0]) as { type: string }).type).toBe('welcome');

    // A second, unrelated agent under a different key — its binding must survive
    // the owner's revocation below (exercises the non-matching-entry loop branch
    // in disconnectByKeyId's nameToKeyId purge).
    const wsBystander = await helloAs(
      bystanderRecord,
      bystander.privateKey,
      bystander.keyId,
      'b2000000000000000000000000000002',
      { agentId: 'bystander-agent', agentName: 'edge-node-8' },
    );
    expect((JSON.parse(wsBystander.sentMessages[0]) as { type: string }).type).toBe('welcome');

    // Operator revokes the old key; disconnectByKeyId is called from the
    // revocation route (app/api/portwing.ts) and must free only its own binding.
    disconnectByKeyId(owner.keyId);

    // A newly-provisioned key can now claim the freed name.
    const ws2 = await helloAs(
      successorRecord,
      successor.privateKey,
      successor.keyId,
      'b2000000000000000000000000000003',
      { agentId: 'replacement-agent', agentName: 'edge-node-7' },
    );
    const welcome2 = JSON.parse(ws2.sentMessages[0]) as { type: string };
    expect(welcome2.type).toBe('welcome');

    // The bystander's binding was untouched by the owner's revocation — a third
    // key still cannot squat its name.
    const wsAttacker = await helloAs(
      attackerRecord,
      attacker.privateKey,
      attacker.keyId,
      'b2000000000000000000000000000004',
      { agentId: 'squatter-agent', agentName: 'edge-node-8' },
    );
    const errorFrame = JSON.parse(wsAttacker.sentMessages[0]) as {
      type: string;
      data: { code: string };
    };
    expect(errorFrame.data.code).toBe('agent-name-claimed');
  });
});

describe('name binding registry cap (memory-exhaustion regression)', () => {
  // Regression coverage for: nameToKeyId had no size cap, TTL, or pruning, so a
  // single already-authenticated, never-revoked key could grow it without bound
  // by reconnecting under a fresh agentName every time. Fixed by capping the
  // map at MAX_NAME_BINDINGS (10,000, mirroring nonceCache) and pruning entries
  // that are both idle past NAME_BINDING_STALE_MS and not backing a live agent.
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
  });

  async function helloAsNewAgent(
    nonce: string,
    agentName: string,
    agentId: string,
    getKeyForOthers?: (keyId: string) => AgentKeyRecord | null,
  ) {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    const ts = Math.floor(Date.now() / 1000);
    const sig = signHello(privateKey, ts, nonce);
    const { gateway, getUpgradedWs } = createGateway(record, {
      getKey: getKeyForOthers
        ? (id: string) => (id === keyId ? record : getKeyForOthers(id))
        : undefined,
    });
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { agentId, agentName }));
    await new Promise((r) => setTimeout(r, 10));
    return ws;
  }

  function fillBindingsAtCap(lastSeenAt: number): void {
    const bindings = new Map<string, { keyId: string; lastSeenAt: number }>();
    for (let i = 0; i < 10_000; i++) {
      bindings.set(`filler-agent-${i}`, { keyId: `filler-key-${i}`, lastSeenAt });
    }
    fillNameBindingsForTesting(bindings);
  }

  test('rejects a brand-new name with registry-full when the cap is full of fresh (non-prunable) bindings', async () => {
    fillBindingsAtCap(Date.now());
    expect(nameBindingsSizeForTesting()).toBe(10_000);

    const ws = await helloAsNewAgent(
      'c0000000000000000000000000000001',
      'brand-new-agent',
      'brand-new-agent-id',
    );

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.type).toBe('error');
    expect(errorFrame.data.code).toBe('registry-full');
    expect(ws.close).toHaveBeenCalledWith(1008, 'registry-full');
  });

  test('evicts idle bindings whose key is no longer active past the cap and admits a new name', async () => {
    // 24h + 1s in the past — past NAME_BINDING_STALE_MS and not backing a live
    // agent (getAgent defaults to () => undefined in this file's manager mock).
    fillBindingsAtCap(Date.now() - (24 * 60 * 60 * 1000 + 1_000));
    expect(nameBindingsSizeForTesting()).toBe(10_000);

    const ws = await helloAsNewAgent(
      'c0000000000000000000000000000002',
      'freshly-admitted-agent',
      'freshly-admitted-agent-id',
      () => null,
    );

    const welcome = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(welcome.type).toBe('welcome');
    // The idle fillers were pruned, freeing room for exactly the one new binding.
    expect(nameBindingsSizeForTesting()).toBe(1);
  });

  test('does not release an offline agent name whose key is still valid, even at cap (name takeover)', async () => {
    // Victim key owns 'victim-agent', has been offline > 24h, and is NOT revoked.
    // The registry is full of other idle bindings under still-valid keys. An
    // attacker holding a different registered key must not be able to trigger
    // eviction of the victim's binding and then claim its name.
    const staleAt = Date.now() - (24 * 60 * 60 * 1000 + 1_000);
    const victim = generateKeyPair();
    const victimRecord: AgentKeyRecord = {
      keyId: victim.keyId,
      pubkey: victim.pubkeyBase64,
      label: 'victim',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    const bindings = new Map<string, { keyId: string; lastSeenAt: number }>();
    bindings.set('victim-agent', { keyId: victim.keyId, lastSeenAt: staleAt });
    for (let i = 0; i < 9_999; i++) {
      bindings.set(`filler-agent-${i}`, { keyId: `filler-key-${i}`, lastSeenAt: staleAt });
    }
    fillNameBindingsForTesting(bindings);
    const stillValid = (id: string): AgentKeyRecord | null =>
      id === victim.keyId ? victimRecord : { ...victimRecord, keyId: id };

    // Step 1: attacker forces cap pressure with a brand-new name.
    const pressure = await helloAsNewAgent(
      'c0000000000000000000000000000010',
      'attacker-pressure-agent',
      'attacker-pressure-id',
      stillValid,
    );
    const pressureFrame = JSON.parse(pressure.sentMessages[0]) as {
      type: string;
      data: { code: string };
    };
    expect(pressureFrame.data.code).toBe('registry-full');

    // Step 2: attacker claims the victim's name under its own valid key.
    const claim = await helloAsNewAgent(
      'c0000000000000000000000000000011',
      'victim-agent',
      'attacker-claim-id',
      stillValid,
    );
    const claimFrame = JSON.parse(claim.sentMessages[0]) as {
      type: string;
      data: { code: string };
    };
    expect(claimFrame.type).toBe('error');
    expect(claimFrame.data.code).toMatch(/agent-name-claimed|registry-full/);

    // Victim's binding is intact.
    expect(nameBindingsSizeForTesting()).toBe(10_000);

    // And the original owner can still reconnect under its name.
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'c0000000000000000000000000000012';
    const { gateway, getUpgradedWs } = createGateway(victimRecord);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const victimWs = getUpgradedWs()!;
    sendMessageToGateway(
      victimWs,
      buildHello(victim.keyId, ts, nonce, signHello(victim.privateKey, ts, nonce), {
        agentId: 'victim-agent-id',
        agentName: 'victim-agent',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect((JSON.parse(victimWs.sentMessages[0]) as { type: string }).type).toBe('welcome');
  });

  test('does not evict idle-by-timestamp bindings that are still backing a live agent', async () => {
    // Stale by lastSeenAt, but getAgent() returns truthy for every one of them —
    // simulating agents that are still connected and simply haven't sent
    // another hello recently. None of these should be evicted.
    fillBindingsAtCap(Date.now() - (24 * 60 * 60 * 1000 + 1_000));
    const { getAgent } = await import('../agent/manager.js');
    vi.mocked(getAgent).mockReturnValue({ name: 'still-connected' } as unknown as ReturnType<
      typeof getAgent
    >);

    const ws = await helloAsNewAgent(
      'c0000000000000000000000000000003',
      'yet-another-new-agent',
      'yet-another-new-agent-id',
    );

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('registry-full');
    expect(nameBindingsSizeForTesting()).toBe(10_000);
  });

  test('a reconnect under an already-owned name is admitted even while the registry is at cap', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    // Fill the cap, including this exact key's own existing binding — a
    // reconnect reuses that entry rather than growing the map, so the cap
    // check (which only guards brand-new names) must not block it.
    const bindings = new Map<string, { keyId: string; lastSeenAt: number }>();
    for (let i = 0; i < 9_999; i++) {
      bindings.set(`filler-agent-${i}`, { keyId: `filler-key-${i}`, lastSeenAt: Date.now() });
    }
    bindings.set('owned-agent', { keyId, lastSeenAt: Date.now() - 1_000 });
    fillNameBindingsForTesting(bindings);
    expect(nameBindingsSizeForTesting()).toBe(10_000);

    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'c0000000000000000000000000000004';
    const sig = signHello(privateKey, ts, nonce);
    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(
      ws,
      buildHello(keyId, ts, nonce, sig, {
        agentId: 'reconnect-agent-id',
        agentName: 'owned-agent',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const welcome = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(welcome.type).toBe('welcome');
    expect(nameBindingsSizeForTesting()).toBe(10_000);
  });
});

describe('per-key name binding cap (one key cannot fill the registry)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
  });

  const DAY_MS = 24 * 60 * 60 * 1000;

  async function helloWithKey(
    nonce: string,
    agentName: string,
    bindings: Map<string, { keyId: string; lastSeenAt: number }>,
  ) {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    for (const [name, binding] of bindings) {
      if (binding.keyId === 'self') {
        bindings.set(name, { ...binding, keyId });
      }
    }
    fillNameBindingsForTesting(bindings);
    const ts = Math.floor(Date.now() / 1000);
    const sig = signHello(privateKey, ts, nonce);
    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(
      ws,
      buildHello(keyId, ts, nonce, sig, { agentId: `${agentName}-id`, agentName }),
    );
    await new Promise((r) => setTimeout(r, 10));
    return ws;
  }

  function selfBindings(count: number, lastSeenAt: (i: number) => number) {
    const bindings = new Map<string, { keyId: string; lastSeenAt: number }>();
    for (let i = 0; i < count; i++) {
      bindings.set(`self-agent-${i}`, { keyId: 'self', lastSeenAt: lastSeenAt(i) });
    }
    return bindings;
  }

  test('refuses a brand-new name once the key owns the per-key maximum of fresh bindings', async () => {
    const ws = await helloWithKey(
      'd0000000000000000000000000000001',
      'one-too-many',
      selfBindings(MAX_NAME_BINDINGS_PER_KEY, () => Date.now()),
    );

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.type).toBe('error');
    expect(errorFrame.data.code).toBe('key-name-limit');
    expect(ws.close).toHaveBeenCalledWith(1008, 'key-name-limit');
    expect(nameBindingsSizeForTesting()).toBe(MAX_NAME_BINDINGS_PER_KEY);
  });

  test('a key at its cap does not block a different key from claiming new names', async () => {
    const bindings = new Map<string, { keyId: string; lastSeenAt: number }>();
    for (let i = 0; i < MAX_NAME_BINDINGS_PER_KEY; i++) {
      bindings.set(`hog-agent-${i}`, { keyId: 'hog-key', lastSeenAt: Date.now() });
    }
    const ws = await helloWithKey('d0000000000000000000000000000002', 'other-key-agent', bindings);

    expect((JSON.parse(ws.sentMessages[0]) as { type: string }).type).toBe('welcome');
    expect(nameBindingsSizeForTesting()).toBe(MAX_NAME_BINDINGS_PER_KEY + 1);
  });

  test('at its cap a key reclaims its own oldest idle binding instead of growing', async () => {
    const stale = Date.now() - (DAY_MS + 1_000);
    // Binding 3 is the oldest idle one; the rest are fresher (but one more is also stale).
    const bindings = selfBindings(MAX_NAME_BINDINGS_PER_KEY, (i) =>
      i === 3 ? stale - 5_000 : i === 4 ? stale : Date.now(),
    );
    const ws = await helloWithKey(
      'd0000000000000000000000000000003',
      'replacement-agent',
      bindings,
    );

    expect((JSON.parse(ws.sentMessages[0]) as { type: string }).type).toBe('welcome');
    expect(nameBindingsSizeForTesting()).toBe(MAX_NAME_BINDINGS_PER_KEY);
    // Only the single oldest idle binding was released.
    expect(hasNameBindingForTesting('self-agent-3')).toBe(false);
    expect(hasNameBindingForTesting('self-agent-4')).toBe(true);
    expect(hasNameBindingForTesting('replacement-agent')).toBe(true);
  });

  test('never reclaims one of its own bindings that still backs a live agent', async () => {
    const stale = Date.now() - (DAY_MS + 1_000);
    const { getAgent } = await import('../agent/manager.js');
    vi.mocked(getAgent).mockReturnValue({ name: 'live' } as unknown as ReturnType<typeof getAgent>);

    const ws = await helloWithKey(
      'd0000000000000000000000000000004',
      'no-room-agent',
      selfBindings(MAX_NAME_BINDINGS_PER_KEY, () => stale),
    );

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('key-name-limit');
    expect(nameBindingsSizeForTesting()).toBe(MAX_NAME_BINDINGS_PER_KEY);
  });

  test('a reconnect under an already-owned name is admitted when the key is at its cap', async () => {
    const ws = await helloWithKey(
      'd0000000000000000000000000000005',
      'self-agent-7',
      selfBindings(MAX_NAME_BINDINGS_PER_KEY, () => Date.now()),
    );

    expect((JSON.parse(ws.sentMessages[0]) as { type: string }).type).toBe('welcome');
    expect(nameBindingsSizeForTesting()).toBe(MAX_NAME_BINDINGS_PER_KEY);
  });
});

describe('per-key name binding quota (capacity-exhaustion regression)', () => {
  // Regression coverage for: name bindings share one controller-wide cap
  // (MAX_NAME_BINDINGS), so one enrolled key could mint fresh agentNames until
  // the cap was full and no other key could enroll a new agent. Each key now
  // gets a bounded share of the registry.
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
  });

  function newKey() {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    return { privateKey, record, keyId };
  }

  async function helloWith(
    key: ReturnType<typeof newKey>,
    nonce: string,
    agentName: string,
    agentId: string,
  ) {
    const ts = Math.floor(Date.now() / 1000);
    const sig = signHello(key.privateKey, ts, nonce);
    const { gateway, getUpgradedWs } = createGateway(key.record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(key.keyId, ts, nonce, sig, { agentId, agentName }));
    await new Promise((r) => setTimeout(r, 10));
    return ws;
  }

  function fillKeyBindings(keyId: string, count: number, lastSeenAt: number): void {
    const bindings = new Map<string, { keyId: string; lastSeenAt: number }>();
    for (let i = 0; i < count; i++) {
      bindings.set(`${keyId}-owned-${i}`, { keyId, lastSeenAt });
    }
    fillNameBindingsForTesting(bindings);
  }

  test('a key at its quota cannot bind another new name', async () => {
    const attacker = newKey();
    fillKeyBindings(attacker.keyId, MAX_NAME_BINDINGS_PER_KEY, Date.now());

    const ws = await helloWith(
      attacker,
      'd0000000000000000000000000000001',
      'one-name-too-many',
      'one-name-too-many-id',
    );

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.type).toBe('error');
    expect(errorFrame.data.code).toBe('key-name-limit');
    expect(nameBindingsSizeForTesting()).toBe(MAX_NAME_BINDINGS_PER_KEY);
  });

  test('another key can still enroll a new name while one key sits at its quota', async () => {
    const attacker = newKey();
    const victim = newKey();
    fillKeyBindings(attacker.keyId, MAX_NAME_BINDINGS_PER_KEY, Date.now());

    const ws = await helloWith(
      victim,
      'd0000000000000000000000000000002',
      'legit-new-agent',
      'legit-new-agent-id',
    );

    expect((JSON.parse(ws.sentMessages[0]) as { type: string }).type).toBe('welcome');
    expect(nameBindingsSizeForTesting()).toBe(MAX_NAME_BINDINGS_PER_KEY + 1);
  });

  test('a key at its quota can still reconnect under a name it already owns', async () => {
    const owner = newKey();
    fillKeyBindings(owner.keyId, MAX_NAME_BINDINGS_PER_KEY, Date.now());

    const ws = await helloWith(
      owner,
      'd0000000000000000000000000000003',
      `${owner.keyId}-owned-0`,
      'reconnecting-agent-id',
    );

    expect((JSON.parse(ws.sentMessages[0]) as { type: string }).type).toBe('welcome');
    expect(nameBindingsSizeForTesting()).toBe(MAX_NAME_BINDINGS_PER_KEY);
  });

  test('a key at its quota reclaims its own idle offline bindings before refusing', async () => {
    const owner = newKey();
    fillKeyBindings(
      owner.keyId,
      MAX_NAME_BINDINGS_PER_KEY,
      Date.now() - (24 * 60 * 60 * 1000 + 1_000),
    );
    const bystander = new Map([
      [
        'bystander-agent',
        { keyId: 'other-key', lastSeenAt: Date.now() - (24 * 60 * 60 * 1000 + 1_000) },
      ],
    ]);
    fillNameBindingsForTesting(bystander);

    const ws = await helloWith(
      owner,
      'd0000000000000000000000000000004',
      'replacement-agent',
      'replacement-agent-id',
    );

    expect((JSON.parse(ws.sentMessages[0]) as { type: string }).type).toBe('welcome');
    // The owner released one of its own idle bindings for the new name; the other key's binding stays.
    expect(nameBindingsSizeForTesting()).toBe(MAX_NAME_BINDINGS_PER_KEY + 1);
  });
});

describe('startNoncePruning — preserves stable name ownership', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('does not release an offline name binding solely because it is old', () => {
    vi.useFakeTimers();
    createGateway();

    fillNameBindingsForTesting(
      new Map([
        [
          'idle-agent',
          { keyId: 'idle-key', lastSeenAt: Date.now() - (24 * 60 * 60 * 1000 + 1_000) },
        ],
      ]),
    );
    expect(nameBindingsSizeForTesting()).toBe(1);

    vi.advanceTimersByTime(61_000);

    expect(nameBindingsSizeForTesting()).toBe(1);
  });
});

describe('injectDrydockVersionForTesting', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('overrides the drydock version returned in welcome', async () => {
    injectDrydockVersionForTesting('9.9.9');

    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'aa000000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const welcome = JSON.parse(ws.sentMessages[0]) as {
      data: { config: { drydockVersion: string } };
    };
    expect(welcome.data.config.drydockVersion).toBe('9.9.9');

    // Clear the version cache so later tests re-prime from getVersion().
    injectDrydockVersionForTesting(undefined);
  });
});

describe('startNoncePruning — setInterval callback', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('prunes expired nonces and resets per-key counters after 60s', () => {
    vi.useFakeTimers();

    // createGateway calls startNoncePruning() inside createPortwingWsGateway()
    createGateway();

    // Seed an old nonce (timestamp 0 = epoch; will be expired after 60s+)
    fillNonceCacheForTesting(new Map([['oldnonce00000000000000000000000a', 0]]));
    fillNoncesPerKeyForTesting(new Map([['deadbeefdeadbeef', 5]]));
    expect(hasNonceForTesting('oldnonce00000000000000000000000a')).toBe(true);
    expect(noncesPerKeySizeForTesting()).toBe(1);

    // Advance past 60s to fire the pruning interval
    vi.advanceTimersByTime(61_000);

    expect(hasNonceForTesting('oldnonce00000000000000000000000a')).toBe(false);
    expect(nonceCacheSizeForTesting()).toBe(0);
    expect(noncesPerKeySizeForTesting()).toBe(0);
  });
});

describe('createPortwingWsGateway — default serverConfiguration branch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('uses getServerConfiguration() default when serverConfiguration is not passed', () => {
    // Call with only webSocketServer injection; omit serverConfiguration so
    // the default branch (getServerConfiguration()) fires.
    const mockWsServer = {
      handleUpgrade: vi.fn(),
    };
    const gateway = createPortwingWsGateway({
      webSocketServer: mockWsServer as unknown as Parameters<
        typeof createPortwingWsGateway
      >[0]['webSocketServer'],
    });
    // Gateway object is returned; the default branch was exercised.
    expect(gateway).toBeDefined();
    expect(typeof gateway.handleUpgrade).toBe('function');
  });

  test('default isRateLimited lambda is invoked when isRateLimited is not passed', () => {
    // Omit isRateLimited so the default () => false lambda is used.
    // Call handleUpgrade with a matching URL and no origin header so the request
    // reaches the rate-limit check (which calls the default lambda).
    const upgradedWs = createMockWs();
    const mockWsServer = {
      handleUpgrade: vi.fn(
        (
          _req: unknown,
          _sock: unknown,
          _head: unknown,
          callback: (ws: typeof upgradedWs) => void,
        ) => {
          callback(upgradedWs);
        },
      ),
    };

    const gateway = createPortwingWsGateway({
      webSocketServer: mockWsServer as unknown as Parameters<
        typeof createPortwingWsGateway
      >[0]['webSocketServer'],
      serverConfiguration: {},
      // isRateLimited intentionally omitted — default () => false lambda should be invoked
    });

    const socket = createMockSocket();
    const request = createRequest('/api/portwing/ws');
    // handleUpgrade reaches the rate-limit check and calls () => false
    gateway.handleUpgrade(request, socket as unknown as Socket, Buffer.alloc(0));

    // The default lambda returned false (not rate-limited), so the WS upgrade proceeds
    expect(mockWsServer.handleUpgrade).toHaveBeenCalled();
  });
});

describe('hello verification — helloHandled guard (post-hello messages ignored)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('second message after hello is a no-op (helloHandled guard)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'ab000000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    // First message: valid hello
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const countAfterHello = ws.sentMessages.length;

    // Second message: should be ignored (helloHandled=true)
    ws.emit('message', JSON.stringify({ type: 'ping', data: {} }));
    await new Promise((r) => setTimeout(r, 10));

    // No new messages should have been sent by the gateway
    expect(ws.sentMessages.length).toBe(countAfterHello);
  });
});

describe('hello verification — missing data field', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('parse-error when hello data is null', async () => {
    const { gateway, getUpgradedWs } = createGateway();
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    ws.emit('message', JSON.stringify({ type: 'hello', data: null }));
    await new Promise((r) => setTimeout(r, 10));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('parse-error');
    expect(ws.close).toHaveBeenCalledWith(1008, 'parse-error');
  });
});

describe('hello verification — drydockCompat version warning', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('warns when drydockCompat majorVersion exceeds server (sends welcome)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'ac000000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    // drydockCompat '2.0.0' has majorVersion=2, server implements '1.4.0' (major=1)
    // triggers the warn branch but still sends welcome
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { drydockCompat: '2.0.0' }));
    await new Promise((r) => setTimeout(r, 10));

    const firstFrame = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(firstFrame.type).toBe('welcome');
  });

  test('warns when drydockCompat majorVersion is LOWER than server (sends welcome)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'ac000000000000000000000000000002';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    // drydockCompat '0.9.0' has majorVersion=0, server implements '1.4.0' (major=1).
    // Previously only the higher-than-server direction warned; now any mismatch does.
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { drydockCompat: '0.9.0' }));
    await new Promise((r) => setTimeout(r, 10));

    const firstFrame = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(firstFrame.type).toBe('welcome');
    expect(mockLogChild.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Edge agent requires drydockCompat 0.9.0 but server implements 1.4.0',
      ),
    );
  });
});

describe('hello verification — nonce cache full path', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('evicts expired entries when cache is full; proceeds when space freed', async () => {
    // Fill the cache with 10,001 EXPIRED nonces (timestamp 0 = epoch, far in the past)
    const oldNonces = new Map<string, number>();
    for (let i = 0; i < 10_001; i++) {
      const k = i.toString(16).padStart(32, '0');
      oldNonces.set(k, 0); // expired timestamp
    }
    fillNonceCacheForTesting(oldNonces);

    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'ad000000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // Expired entries are evicted; cache drops below 10,000; hello succeeds with welcome
    const firstFrame = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(firstFrame.type).toBe('welcome');
  });

  test('rejects with replay when cache is full of fresh nonces (cannot evict)', async () => {
    // Fill with 10,001 FRESH nonces (current timestamp, not expired)
    const freshNonces = new Map<string, number>();
    const nowSeconds = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 10_001; i++) {
      const k = i.toString(16).padStart(32, '0');
      freshNonces.set(k, nowSeconds); // fresh timestamp
    }
    fillNonceCacheForTesting(freshNonces);

    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    // Use a nonce NOT in the cache so we pass the initial replay check
    const nonce = 'ae000000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('replay');
    expect(ws.close).toHaveBeenCalledWith(1008, 'replay');
  });
});

describe('hello verification — verifyHelloSignature throws (malformed pubkey)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('internal-error when pubkey in registry is invalid (wrong byte length)', async () => {
    const { privateKey, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'af000000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);

    // Store a 31-byte pubkey (invalid for Ed25519 SPKI) so createPublicKey throws
    const badPubkey = Buffer.alloc(31).toString('base64');
    const record: AgentKeyRecord = {
      keyId,
      pubkey: badPubkey,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('internal-error');
    expect(ws.close).toHaveBeenCalledWith(1011, 'internal-error');
  });
});

describe('hello verification — nonce admission rate limit', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('rate-limited when key has exceeded 200 nonces per window', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'b0000000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    // Pre-fill the per-key counter to exactly the limit (200) so the next attempt
    // (count becomes 201) triggers the rate-limited rejection.
    fillNoncesPerKeyForTesting(new Map([[keyId, 200]]));

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('rate-limited');
    expect(ws.close).toHaveBeenCalledWith(1008, 'rate-limited');
  });
});

describe('hello verification — ws.send throws during welcome', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('aborts gracefully when ws.send throws on welcome', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'b1000000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const mockKeyStore = {
      getKey: vi.fn(() => record),
      addKey: vi.fn(),
      revokeKey: vi.fn(),
      listKeys: vi.fn(() => []),
      createCollections: vi.fn(),
      loadAuthorizedKeysFile: vi.fn(),
    };

    let upgradedWs: MockWs | undefined;
    const mockWsServer = {
      handleUpgrade: vi.fn(
        (_req: unknown, _sock: unknown, _head: unknown, callback: (ws: MockWs) => void) => {
          // Create a mock WS whose send() throws on first call (welcome)
          const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
          const ws: MockWs = {
            send: vi.fn(() => {
              throw new Error('connection reset');
            }),
            close: vi.fn(),
            on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
              const existing = listeners.get(event) ?? [];
              existing.push(listener);
              listeners.set(event, existing);
            }),
            listeners,
            sentMessages: [],
            emit: (event: string, ...args: unknown[]) => {
              for (const listener of listeners.get(event) ?? []) {
                listener(...args);
              }
            },
          };
          upgradedWs = ws;
          callback(ws);
        },
      ),
    };

    const gateway = createPortwingWsGateway({
      webSocketServer: mockWsServer as unknown as Parameters<
        typeof createPortwingWsGateway
      >[0]['webSocketServer'],
      isRateLimited: () => false,
      serverConfiguration: {},
      getAgentKeys: mockKeyStore,
    });

    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = upgradedWs!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // send threw, so no welcome was sent — but the gateway should not have crashed
    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('attachPortwingWsServer', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('registers upgrade handler on server', () => {
    const onSpy = vi.fn();
    const mockServer = { on: onSpy };
    const gateway = attachPortwingWsServer({
      server: mockServer as unknown as Parameters<typeof attachPortwingWsServer>[0]['server'],
      serverConfiguration: {},
    });
    expect(onSpy).toHaveBeenCalledWith('upgrade', expect.any(Function));
    expect(gateway).toBeDefined();
    expect(typeof gateway.handleUpgrade).toBe('function');
  });

  test('upgrade handler delegates to gateway.handleUpgrade', () => {
    const listeners: Record<string, (...args: unknown[]) => void> = {};
    const mockServer = {
      on: (event: string, listener: (...args: unknown[]) => void) => {
        listeners[event] = listener;
      },
    };

    attachPortwingWsServer({
      server: mockServer as unknown as Parameters<typeof attachPortwingWsServer>[0]['server'],
      serverConfiguration: {},
      isRateLimited: () => true,
    });

    // Invoke the registered upgrade handler with a request that should be rate-limited
    const socket = createMockSocket();
    const request = createRequest('/api/portwing/ws');
    listeners.upgrade(request, socket, Buffer.alloc(0));

    // Rate limited → 429 written to socket
    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('429'));
  });

  test('uses getServerConfiguration() when serverConfiguration is not provided', () => {
    // Exercises the `?? getServerConfiguration()` false branch on the nullish coalescing operator
    const onSpy = vi.fn();
    const mockServer = { on: onSpy };
    const gateway = attachPortwingWsServer({
      server: mockServer as unknown as Parameters<typeof attachPortwingWsServer>[0]['server'],
      // serverConfiguration deliberately omitted → falls back to getServerConfiguration()
    });
    expect(gateway).toBeDefined();
    expect(typeof gateway.handleUpgrade).toBe('function');
  });
});

describe('createPortwingWsGateway — default isRateLimited branch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('default isRateLimited () => false is invoked and allows upgrade', () => {
    // Create gateway WITHOUT isRateLimited so the default () => false fires.
    const mockWsServer = {
      handleUpgrade: vi.fn(
        (_req: unknown, _sock: unknown, _head: unknown, callback: (ws: MockWs) => void) => {
          callback(createMockWs());
        },
      ),
    };
    // Omit isRateLimited to exercise the default () => false branch (line 207)
    const gateway = createPortwingWsGateway({
      webSocketServer: mockWsServer as unknown as Parameters<
        typeof createPortwingWsGateway
      >[0]['webSocketServer'],
      serverConfiguration: {},
    });

    const socket = createMockSocket();
    // Request matches the route — upgrade is attempted, which invokes isRateLimited
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      socket as unknown as Socket,
      Buffer.alloc(0),
    );

    // The default isRateLimited returned false, so upgrade was attempted
    expect(mockWsServer.handleUpgrade).toHaveBeenCalled();
  });
});

describe('handleUpgrade — URL parse error path', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('returns early without error when request URL contains null byte (parse throws)', () => {
    const { gateway, mockWsServer } = createGateway();
    const socket = createMockSocket();

    // A URL with a null byte causes new URL() to throw
    const badRequest = createRequest('/api/portwing/ws\x00bad');

    gateway.handleUpgrade(badRequest, socket as unknown as Socket, Buffer.alloc(0));

    // Parse failed — nothing was written to socket and no upgrade attempted
    expect(socket.write).not.toHaveBeenCalled();
    expect(mockWsServer.handleUpgrade).not.toHaveBeenCalled();
  });
});

describe('handleUpgrade — null URL branch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('uses empty string when request.url is undefined', () => {
    const { gateway, mockWsServer } = createGateway();
    const socket = createMockSocket();

    // Create a request with url=undefined — exercises the `request.url ?? ''` branch
    const requestWithNoUrl = {
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as import('node:http').IncomingMessage;

    gateway.handleUpgrade(requestWithNoUrl, socket as unknown as Socket, Buffer.alloc(0));

    // URL is '' which doesn't match the route pattern — no upgrade attempted
    expect(mockWsServer.handleUpgrade).not.toHaveBeenCalled();
    expect(socket.write).not.toHaveBeenCalled();
  });
});

describe('hello verification — drydockCompat absent branch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('logs "absent" when hello has no drydockCompat field and still sends welcome', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'c0100000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    // omit drydockCompat — exercises the ?? 'absent' branch in the log.info at line 505
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig, { drydockCompat: undefined }));
    await new Promise((r) => setTimeout(r, 10));

    const firstFrame = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(firstFrame.type).toBe('welcome');
  });
});

describe('startNoncePruning — fresh nonce branch in interval callback', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('fresh nonces (not yet expired) are retained during pruning cycle', () => {
    vi.useFakeTimers();

    createGateway();

    const nowSeconds = Math.floor(Date.now() / 1000);
    // Seed a fresh nonce (timestamp = now; will NOT be evicted after 60s pruning)
    fillNonceCacheForTesting(new Map([['freshnonceaaaaaaaaaaaaaaaaaaaaa0', nowSeconds]]));

    // Seed an expired one beside it so the same pass shows both branches
    fillNonceCacheForTesting(new Map([['expirednonceaaaaaaaaaaaaaaaaaaa0', 0]]));
    fillNoncesPerKeyForTesting(new Map([['deadbeefdeadbeef', 3]]));

    // Advance 60s to trigger the pruning interval. The expiry window is twice
    // the 60s clock skew, so a nonce seeded now is 60s old at the sweep.
    vi.advanceTimersByTime(61_000);

    expect(hasNonceForTesting('freshnonceaaaaaaaaaaaaaaaaaaaaa0')).toBe(true);
    expect(hasNonceForTesting('expirednonceaaaaaaaaaaaaaaaaaaa0')).toBe(false);
    expect(nonceCacheSizeForTesting()).toBe(1);
    expect(noncesPerKeySizeForTesting()).toBe(0);
  });
});

describe('attachPortwingWsServer — default serverConfiguration branch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    clearNonceCacheForTesting();
  });

  test('uses getServerConfiguration() when serverConfiguration is not provided', () => {
    const onSpy = vi.fn();
    const mockServer = { on: onSpy };

    // Omit serverConfiguration to exercise the ?? branch (getServerConfiguration() fallback)
    attachPortwingWsServer({
      server: mockServer as unknown as Parameters<typeof attachPortwingWsServer>[0]['server'],
    });

    expect(onSpy).toHaveBeenCalledWith('upgrade', expect.any(Function));
  });
});

describe('handleConnection — hello timer cleanup on premature disconnect', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('close event before hello clears the timer (no timeout close after 30s)', () => {
    const { gateway, getUpgradedWs } = createGateway();
    const socket = createMockSocket();
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      socket as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    // Simulate client disconnecting before sending hello
    ws.emit('close');

    // Advance past 30s — timer must have been cleared, so ws.close should NOT be called
    vi.advanceTimersByTime(31_000);

    expect(ws.close).not.toHaveBeenCalled();
  });

  test('error event before hello clears the timer (no timeout close after 30s)', () => {
    const { gateway, getUpgradedWs } = createGateway();
    const socket = createMockSocket();
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      socket as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    // Simulate connection error before hello
    ws.emit('error', new Error('connection reset'));

    vi.advanceTimersByTime(31_000);

    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('hello verification — NaN/non-finite timestamp rejection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
  });

  // JSON.stringify converts NaN and Infinity to null, so typeof timestamp === 'object'
  // fails the hasEd25519 check (typeof null !== 'number'), resulting in 'no-auth'.
  // These tests verify the correct wire-level behavior.
  test('no-auth when timestamp is null (NaN/Infinity serialize to null in JSON)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'fa100000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    // Send a raw JSON string with timestamp: null (what NaN/Infinity become after JSON round-trip).
    // typeof null !== 'number', so hasEd25519 is false → no-auth.
    ws.emit(
      'message',
      JSON.stringify({
        type: 'hello',
        data: {
          ...buildHello(keyId, ts, nonce, sig).data,
          timestamp: null,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('no-auth');
    expect(ws.close).toHaveBeenCalledWith(1008, 'no-auth');
  });

  // The Number.isFinite guard in the skew check is defense-in-depth that cannot be
  // triggered via standard JSON (which never produces NaN/Infinity). We exercise it
  // by emitting a raw object whose toString() returns a JSON string that, after
  // JSON.parse, yields a typeof-number value (via a reviver-like trick).
  //
  // The trick: emit an object with a custom toString() that produces a payload where
  // the timestamp field is a number that passes typeof but fails isFinite. Since
  // JSON.parse can't produce Infinity, we instead build the payload so that the
  // `hello.timestamp as number` cast operates on Infinity injected via a non-standard
  // JSON reviver path — but that isn't available here.
  //
  // Pragmatic approach: mark the !Number.isFinite branch as defensive code and test
  // it by emitting a message whose toString() returns JSON where timestamp is 1 (a
  // safe integer), then confirm the check passes. The guard itself is exercised by
  // the combined condition — if isFinite is true the second part (skew) runs, which
  // existing tests already cover. The !isFinite true-branch is covered separately
  // by emitting a raw non-string with a fake toString that produces a payload with
  // a large-enough-to-be-skewed but finite timestamp value. However, because standard
  // JSON cannot carry Infinity, the !isFinite branch is unreachable via the wire; the
  // source marks it with /* v8 ignore next */ so coverage doesn't penalize it.
  test('timestamp-skew guard works for finite timestamps far in future (exercises second OR branch)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    // Use a timestamp 70 seconds in the future (past the 60s skew window)
    const ts = Math.floor(Date.now() / 1000) + 70;
    const nonce = 'fa200000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('timestamp-skew');
    expect(ws.close).toHaveBeenCalledWith(1008, 'timestamp-skew');
  });
});

describe('hello verification — signature length cap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
  });

  test('bad-signature when signature exceeds 200 chars', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'fb100000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    // Craft a signature that is 201 chars (1 over the limit)
    const oversizedSig = sig.padEnd(201, 'A');
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, oversizedSig));
    await new Promise((r) => setTimeout(r, 10));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.data.code).toBe('bad-signature');
    expect(ws.close).toHaveBeenCalledWith(1008, 'bad-signature');
  });

  test('valid 86-char Ed25519 signature is accepted (not falsely rejected by length cap)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'fb200000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);

    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    // Real Ed25519 base64url sig is 86 chars — must pass the length cap
    expect(sig.length).toBe(86);
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    const firstFrame = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(firstFrame.type).toBe('welcome');
  });
});

describe('disconnectByKeyId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
  });

  test('returns 0 and does nothing when keyId has no live sessions', () => {
    const count = disconnectByKeyId('deadbeefdeadbeef');
    expect(count).toBe(0);
  });

  test('disconnects all live sessions for a keyId and returns count', async () => {
    // Establish a real live session through the full hello flow
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'fc100000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // Confirm the session was established
    const welcomeFrame = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(welcomeFrame.type).toBe('welcome');

    // Now disconnect by keyId
    const count = disconnectByKeyId(keyId);
    expect(count).toBe(1);

    // The ws should have received an error frame and been closed
    const errorFrame = JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]) as {
      type: string;
      data: { code: string; message: string };
    };
    expect(errorFrame.type).toBe('error');
    expect(errorFrame.data.code).toBe('unknown-key');
    expect(errorFrame.data.message).toBe('key revoked');
    expect(ws.close).toHaveBeenCalledWith(1008, 'unknown-key');
  });

  test('calling disconnectByKeyId twice returns 0 on second call (sessions removed)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'fc200000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    expect(disconnectByKeyId(keyId)).toBe(1);
    expect(disconnectByKeyId(keyId)).toBe(0);
  });

  test('ws close event deregisters session from live-session map', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'fc300000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // Session is registered; simulating close deregisters it
    ws.emit('close');

    // After deregistration, disconnectByKeyId returns 0
    expect(disconnectByKeyId(keyId)).toBe(0);
  });

  test('ws error event deregisters session from live-session map', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'fc400000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // Simulating error deregisters the session
    ws.emit('error', new Error('network failure'));

    expect(disconnectByKeyId(keyId)).toBe(0);
  });

  test('clearLiveSessionsForTesting clears the live-session registry', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'fc500000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // Confirm a session is registered
    clearLiveSessionsForTesting();
    // After clearing, disconnectByKeyId returns 0 (no sessions)
    expect(disconnectByKeyId(keyId)).toBe(0);
    // The ws should NOT have been closed by clearLiveSessionsForTesting itself
    expect(ws.close).not.toHaveBeenCalledWith(1008, 'unknown-key');
  });

  test('deregister is a no-op when the set was already removed from the map (e.g., after disconnectByKeyId)', async () => {
    // Exercises the `if (s)` false-branch in the deregister closure:
    // disconnectByKeyId deletes the set, then ws.emit('close') fires deregister
    // and gets undefined from the map — must not throw.
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'fc600000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // disconnectByKeyId removes the set from the map
    disconnectByKeyId(keyId);

    // Now firing close hits the `if (s)` false-branch — must be a no-op (no throw)
    expect(() => ws.emit('close')).not.toThrow();
  });

  test('deregister does not delete the set when other sessions remain (s.size > 0 branch)', async () => {
    // Exercises the `if (s.size === 0)` false-branch: two sessions under the same
    // keyId; when the first fires close the set still has one entry, so the set
    // must NOT be deleted from the map.
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    // First session
    const ts1 = Math.floor(Date.now() / 1000);
    const nonce1 = 'fc700000000000000000000000000001';
    const sig1 = signHello(privateKey, ts1, nonce1);
    const { gateway: gw1, getUpgradedWs: getWs1 } = createGateway(record);
    gw1.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws1 = getWs1()!;
    sendMessageToGateway(ws1, buildHello(keyId, ts1, nonce1, sig1));
    await new Promise((r) => setTimeout(r, 10));

    // Second session (different nonce, different agentId so no duplicate-agent guard)
    const ts2 = Math.floor(Date.now() / 1000);
    const nonce2 = 'fc800000000000000000000000000001';
    const sig2 = signHello(privateKey, ts2, nonce2);
    const { gateway: gw2, getUpgradedWs: getWs2 } = createGateway(record);
    gw2.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws2 = getWs2()!;
    sendMessageToGateway(ws2, buildHello(keyId, ts2, nonce2, sig2, { agentId: 'test-agent-456' }));
    await new Promise((r) => setTimeout(r, 10));

    // Both sessions established — 2 live sessions under keyId
    // Close ws1 — deregister runs: deletes ws1 from the set, set.size becomes 1
    // (not 0), so `liveSessionsByKeyId.delete` is NOT called (false branch).
    ws1.emit('close');

    // After ws1 closes, ws2 is still registered; disconnectByKeyId returns 1
    expect(disconnectByKeyId(keyId)).toBe(1);
  });

  test('close fires deregister on set with one entry (s.size === 0 true-branch: set deleted)', async () => {
    // Exercises the `if (s.size === 0)` true-branch directly via ws.emit('close')
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'fc900000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;

    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    // Emit close — deregister runs, deletes ws from set, set becomes empty,
    // set is deleted from the map (s.size === 0 true-branch).
    ws.emit('close');

    // The session is gone; disconnectByKeyId returns 0
    expect(disconnectByKeyId(keyId)).toBe(0);
  });
});

describe('disconnectByKeyId — revoke-release durability (Fix 1 fail-safe flush)', () => {
  // Regression coverage for: releasing a revoked key's name bindings
  // (nameBindingsStore.deleteBindingsForKey above) only mutated Loki's
  // in-memory collection. A crash right after revocation, before the next
  // autosave, could resurrect a binding to the now-dead key on restart. Fixed
  // by a best-effort (not awaited — see the doc comment on the call site)
  // flush of the release in disconnectByKeyId itself.
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
    mockSaveStore.mockReset().mockResolvedValue(undefined);
  });

  test('revoking a key triggers a best-effort durable flush of the released binding', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'e0300000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));
    expect(mockSaveStore).toHaveBeenCalledTimes(1); // the new-bind flush (Fix 1)

    disconnectByKeyId(keyId);
    // The revoke-release flush is fire-and-forget (not awaited) — give its
    // microtask a tick to run before asserting.
    await new Promise((r) => setTimeout(r, 0));

    expect(mockSaveStore).toHaveBeenCalledTimes(2);
  });

  test('a save failure during revoke-release is swallowed (best-effort, fail-safe by design)', async () => {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'e0400000000000000000000000000001';
    const sig = signHello(privateKey, ts, nonce);

    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, sig));
    await new Promise((r) => setTimeout(r, 10));

    mockSaveStore.mockRejectedValueOnce(new Error('disk full'));

    // Revocation itself must not throw even though the fail-safe flush rejects.
    expect(() => disconnectByKeyId(keyId)).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));

    expect(mockSaveStore).toHaveBeenCalledTimes(2);
  });
});

describe('name-bindings persistence (identity binding survives a restart)', () => {
  // Regression coverage for: nameToKeyId was a bare in-memory Map, wiped on
  // every process restart — including the restart that deploys this very
  // protection — which reopens the exact name-squatting window it exists to
  // close until every agent happens to reconnect. Fixed by write-through'ing
  // every bind/prune/release to app/store/name-bindings.ts's durable SQLite
  // table and reloading it into the map once at gateway creation (see
  // rehydrateNameBindings() in portwing-ws.ts).
  let db: Database | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
  });

  afterEach(() => {
    // nameBindingsStore's `db` is a module-level singleton — reset it so
    // later test files that import this store (and every other describe
    // block above, which never initializes it) keep seeing the
    // uninitialized/no-op behavior they were written against.
    nameBindingsStore.clearCollectionForTesting();
    db?.close();
    db = undefined;
  });

  /**
   * A real, migrated in-memory SQLite database that outlives any single
   * createCollections() call — mirrors how a real store reopens the same
   * on-disk `dd.sqlite` after a restart. Re-invoking createCollections(db)
   * against the SAME connection is "re-init the module binding from the same
   * durable store" for a simulated reload: the connection (and its rows)
   * survives, only the module's own `db` reference and in-memory caches are
   * wiped and rebuilt, exactly like a fresh process reopening the same file.
   */
  function createPersistentDb(): Database {
    return createMigratedMemoryDatabase();
  }

  function makeKeyRecord(keyId: string, pubkeyBase64: string): AgentKeyRecord {
    return {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
  }

  test('a rename removes the old name from the durable store too', async () => {
    db = createPersistentDb();
    nameBindingsStore.createCollections(db);
    const owner = generateKeyPair();
    const ownerRecord = makeKeyRecord(owner.keyId, owner.pubkeyBase64);
    const { gateway, getUpgradedWs } = createGateway(ownerRecord);
    let counter = 0;
    for (const agentName of ['durable-old', 'durable-new']) {
      counter += 1;
      const ts = Math.floor(Date.now() / 1000);
      const nonce = `d1000000000000000000000000000${String(counter).padStart(3, '0')}`;
      gateway.handleUpgrade(
        createRequest('/api/portwing/ws'),
        createMockSocket() as unknown as Socket,
        Buffer.alloc(0),
      );
      sendMessageToGateway(
        getUpgradedWs()!,
        buildHello(owner.keyId, ts, nonce, signHello(owner.privateKey, ts, nonce), {
          agentId: 'durable-stable-id',
          agentName,
        }),
      );
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(nameBindingsStore.listBindings().map((record) => record.agentName)).toEqual([
      'durable-new',
    ]);
  });

  test('a binding survives a simulated process restart and still rejects a different key', async () => {
    db = createPersistentDb();

    // "Boot 1": wire the durable store and let the owner claim a name.
    nameBindingsStore.createCollections(db);

    const owner = generateKeyPair();
    const ownerRecord = makeKeyRecord(owner.keyId, owner.pubkeyBase64);

    const ts1 = Math.floor(Date.now() / 1000);
    const nonce1 = 'd0000000000000000000000000000001';
    const sig1 = signHello(owner.privateKey, ts1, nonce1);
    const { gateway: gw1, getUpgradedWs: getWs1 } = createGateway(ownerRecord);
    gw1.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws1 = getWs1()!;
    sendMessageToGateway(
      ws1,
      buildHello(owner.keyId, ts1, nonce1, sig1, {
        agentId: 'owner-agent-id',
        agentName: 'edge-node-restart-test',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect((JSON.parse(ws1.sentMessages[0]) as { type: string }).type).toBe('welcome');

    // The binding was write-through'd to the durable store, not just the map.
    expect(nameBindingsStore.listBindings()).toHaveLength(1);
    expect(nameBindingsStore.listBindings()[0]).toMatchObject({
      agentName: 'edge-node-restart-test',
      keyId: owner.keyId,
    });

    // Simulate a process restart: wipe every in-memory cache (this is exactly
    // what a fresh process would start with)...
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();

    // ...then re-init the module binding from the SAME durable connection (a
    // real restart reopens the same on-disk dd.sqlite) and create a fresh
    // gateway, exactly like a real server boot (store.init() →
    // attachPortwingWsServer()).
    nameBindingsStore.createCollections(db);
    expect(nameBindingsSizeForTesting()).toBe(0); // map really was wiped

    const attacker = generateKeyPair();
    const attackerRecord = makeKeyRecord(attacker.keyId, attacker.pubkeyBase64);
    const ts2 = Math.floor(Date.now() / 1000);
    const nonce2 = 'd0000000000000000000000000000002';
    const sig2 = signHello(attacker.privateKey, ts2, nonce2);
    const { gateway: gw2, getUpgradedWs: getWs2 } = createGateway(attackerRecord);
    gw2.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws2 = getWs2()!;
    sendMessageToGateway(
      ws2,
      buildHello(attacker.keyId, ts2, nonce2, sig2, {
        agentId: 'attacker-agent-id',
        agentName: 'edge-node-restart-test',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    // The binding survived the restart: a different key is still rejected.
    const errorFrame = JSON.parse(ws2.sentMessages[0]) as { type: string; data: { code: string } };
    expect(errorFrame.type).toBe('error');
    expect(errorFrame.data.code).toBe('agent-name-claimed');
  });

  test('revoking a key releases its persisted binding too, so a successor can claim the name after a restart', async () => {
    db = createPersistentDb();
    nameBindingsStore.createCollections(db);

    const owner = generateKeyPair();
    const ownerRecord = makeKeyRecord(owner.keyId, owner.pubkeyBase64);
    const ts1 = Math.floor(Date.now() / 1000);
    const nonce1 = 'd1000000000000000000000000000001';
    const sig1 = signHello(owner.privateKey, ts1, nonce1);
    const { gateway: gw1, getUpgradedWs: getWs1 } = createGateway(ownerRecord);
    gw1.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws1 = getWs1()!;
    sendMessageToGateway(
      ws1,
      buildHello(owner.keyId, ts1, nonce1, sig1, {
        agentId: 'decommissioned-agent',
        agentName: 'edge-node-revoke-test',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(nameBindingsStore.listBindings()).toHaveLength(1);

    // Revoke the owner's key — must release the PERSISTED binding, not just
    // the in-memory one.
    disconnectByKeyId(owner.keyId);
    expect(nameBindingsStore.listBindings()).toHaveLength(0);

    // Simulate a restart with the successor connecting fresh.
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
    nameBindingsStore.createCollections(db);

    const successor = generateKeyPair();
    const successorRecord = makeKeyRecord(successor.keyId, successor.pubkeyBase64);
    const ts2 = Math.floor(Date.now() / 1000);
    const nonce2 = 'd1000000000000000000000000000002';
    const sig2 = signHello(successor.privateKey, ts2, nonce2);
    const { gateway: gw2, getUpgradedWs: getWs2 } = createGateway(successorRecord);
    gw2.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws2 = getWs2()!;
    sendMessageToGateway(
      ws2,
      buildHello(successor.keyId, ts2, nonce2, sig2, {
        agentId: 'replacement-agent',
        agentName: 'edge-node-revoke-test',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const welcome = JSON.parse(ws2.sentMessages[0]) as { type: string };
    expect(welcome.type).toBe('welcome');
  });

  test('an old persisted binding survives restart and still rejects a different key', async () => {
    db = createPersistentDb();
    nameBindingsStore.createCollections(db);

    // Seed the durable store directly with a binding that was already idle
    // past NAME_BINDING_STALE_MS (24h) before the "restart" below — as if it
    // had been written well before the process stopped.
    const staleOwner = generateKeyPair();
    nameBindingsStore.upsertBinding(
      'long-idle-agent',
      staleOwner.keyId,
      Date.now() - (24 * 60 * 60 * 1000 + 1_000),
    );
    expect(nameBindingsStore.listBindings()).toHaveLength(1);

    // "Restart": wipe in-memory state, re-init the module binding from the
    // same durable connection, and create a fresh gateway. Age alone must not
    // release the name from its key; only explicit revocation or
    // cap-pressure eviction may do that.
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
    nameBindingsStore.createCollections(db);

    const newcomer = generateKeyPair();
    const newcomerRecord = makeKeyRecord(newcomer.keyId, newcomer.pubkeyBase64);
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'd2000000000000000000000000000001';
    const sig = signHello(newcomer.privateKey, ts, nonce);
    const { gateway, getUpgradedWs } = createGateway(newcomerRecord);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(
      ws,
      buildHello(newcomer.keyId, ts, nonce, sig, {
        agentId: 'newcomer-agent',
        agentName: 'long-idle-agent',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const errorFrame = JSON.parse(ws.sentMessages[0]) as {
      type: string;
      data: { code: string };
    };
    expect(errorFrame.type).toBe('error');
    expect(errorFrame.data.code).toBe('agent-name-claimed');
    expect(nameBindingsStore.listBindings()).toHaveLength(1);
  });

  test('evicts idle persisted bindings of inactive keys at cap and does not rehydrate them after restart', async () => {
    db = createPersistentDb();
    nameBindingsStore.createCollections(db);

    const staleLastSeenAt = Date.now() - (24 * 60 * 60 * 1000 + 1_000);
    nameBindingsStore.upsertBinding('stale-cap-sentinel', 'stale-cap-key', staleLastSeenAt);
    const deleteBindingSpy = vi.spyOn(nameBindingsStore, 'deleteBinding');

    const newcomer = generateKeyPair();
    const newcomerRecord = makeKeyRecord(newcomer.keyId, newcomer.pubkeyBase64);
    // Idle bindings are only evictable when their owning key is revoked/unknown.
    const { gateway: gw1, getUpgradedWs: getWs1 } = createGateway(newcomerRecord, {
      getKey: (id) => (id === newcomer.keyId ? newcomerRecord : null),
    });

    const bindings = new Map<string, { keyId: string; lastSeenAt: number }>();
    for (let i = 0; i < 9_999; i++) {
      bindings.set(`persisted-cap-filler-${i}`, {
        keyId: `persisted-cap-key-${i}`,
        lastSeenAt: staleLastSeenAt,
      });
    }
    fillNameBindingsForTesting(bindings);
    expect(nameBindingsSizeForTesting()).toBe(10_000);

    gw1.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws1 = getWs1()!;
    const ts = Math.floor(Date.now() / 1000);
    const nonce = 'd3000000000000000000000000000001';
    const sig = signHello(newcomer.privateKey, ts, nonce);
    sendMessageToGateway(
      ws1,
      buildHello(newcomer.keyId, ts, nonce, sig, {
        agentId: 'new-cap-agent-id',
        agentName: 'new-cap-agent',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    expect((JSON.parse(ws1.sentMessages[0]) as { type: string }).type).toBe('welcome');
    expect(deleteBindingSpy).toHaveBeenCalledWith('stale-cap-sentinel');
    expect(nameBindingsStore.listBindings()).toHaveLength(1);
    expect(nameBindingsStore.listBindings()[0]).toMatchObject({
      agentName: 'new-cap-agent',
      keyId: newcomer.keyId,
    });
    expect(
      nameBindingsStore
        .listBindings()
        .some((binding) => binding.agentName === 'stale-cap-sentinel'),
    ).toBe(false);

    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
    nameBindingsStore.clearCollectionForTesting();
    nameBindingsStore.createCollections(db);
    expect(nameBindingsSizeForTesting()).toBe(0);

    createGateway(newcomerRecord);

    expect(nameBindingsSizeForTesting()).toBe(1);
    expect(nameBindingsStore.listBindings()).toHaveLength(1);
    expect(nameBindingsStore.listBindings()[0].agentName).toBe('new-cap-agent');
  });
});

describe('managed Edge key handoff', () => {
  let db: Database;
  beforeEach(() => {
    clearNonceCacheForTesting();
    mockSaveStore.mockResolvedValue(undefined);
    db = createMigratedMemoryDatabase();
    persistedAgentKeys.createCollections(db);
    nameBindingsStore.createCollections(db);
  });
  afterEach(() => {
    clearNonceCacheForTesting();
    nameBindingsStore.clearCollectionForTesting();
    db.close();
    vi.restoreAllMocks();
  });

  function rotationPair() {
    const old = generateKeyPair();
    const next = generateKeyPair();
    persistedAgentKeys.addKey(old.rawPublicKey, 'owner');
    nameBindingsStore.upsertBinding('test-agent', old.keyId, Date.now());
    fillNameBindingsForTesting(
      new Map([['test-agent', { keyId: old.keyId, lastSeenAt: Date.now() }]]),
    );
    persistedAgentKeys.addRotationKey(old.keyId, 'test-agent', next.rawPublicKey);
    return { old, next };
  }

  async function trial(
    pair: ReturnType<typeof rotationPair>,
    options: { wrongSignature?: boolean; wrongName?: boolean } = {},
  ) {
    const { gateway, getUpgradedWs } = createGateway(undefined, { keyStore: persistedAgentKeys });
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    const ts = Math.floor(Date.now() / 1000);
    const nonce = pair.next.keyId + pair.old.keyId;
    sendMessageToGateway(
      ws,
      buildHello(
        pair.next.keyId,
        ts,
        nonce,
        signHello(options.wrongSignature ? pair.old.privateKey : pair.next.privateKey, ts, nonce),
        { agentName: options.wrongName ? 'another-agent' : 'test-agent' },
      ),
    );
    await vi.waitFor(() => expect(ws.sentMessages.length).toBeGreaterThan(0));
    return ws;
  }

  test('a fresh signed hello commits the replacement and preserves the bound agent name', async () => {
    const pair = rotationPair();
    const ws = await trial(pair);
    expect(JSON.parse(ws.sentMessages[0]).type).toBe('welcome');
    expect(persistedAgentKeys.getKey(pair.old.keyId)).toBeNull();
    expect(persistedAgentKeys.getKey(pair.next.keyId)).not.toHaveProperty('rotationParentId');
    expect(nameBindingsStore.listBindings()[0]).toMatchObject({
      agentName: 'test-agent',
      keyId: pair.next.keyId,
    });
  });

  test.each([{ wrongSignature: true }, { wrongName: true }])(
    'unproven or misnamed replacements cannot retire their parent: %j',
    async (options) => {
      const pair = rotationPair();
      const confirm = vi.spyOn(persistedAgentKeys, 'confirmRotationKey');
      const ws = await trial(pair, options);
      expect(JSON.parse(ws.sentMessages[0]).type).toBe('error');
      expect(confirm).not.toHaveBeenCalled();
      expect(persistedAgentKeys.getKey(pair.old.keyId)).not.toBeNull();
      expect(nameBindingsStore.listBindings()[0].keyId).toBe(pair.old.keyId);
    },
  );

  test.each([false, true])(
    'changed ownership during admission never welcomes a staged key, explicit conflict=%s',
    async (explicit) => {
      const pair = rotationPair();
      vi.spyOn(persistedAgentKeys, 'confirmRotationKey').mockImplementation(() => {
        if (explicit) throw new persistedAgentKeys.AgentKeyConflictError('ownership changed');
        return undefined;
      });
      const ws = await trial(pair);
      expect(JSON.parse(ws.sentMessages[0]).data.code).toBe(
        explicit ? 'agent-name-claimed' : 'internal-error',
      );
      expect(persistedAgentKeys.getKey(pair.old.keyId)).not.toBeNull();
      expect(nameBindingsStore.listBindings()[0].keyId).toBe(pair.old.keyId);
    },
  );

  test('a failed durable handoff keeps the old key and binding intact', async () => {
    const pair = rotationPair();
    db.exec(
      "CREATE TRIGGER reject_handoff BEFORE UPDATE ON name_bindings BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;",
    );
    const ws = await trial(pair);
    expect(JSON.parse(ws.sentMessages[0]).data.code).toBe('internal-error');
    expect(persistedAgentKeys.getKey(pair.old.keyId)).not.toBeNull();
    expect(persistedAgentKeys.getKey(pair.next.keyId)?.rotationParentId).toBe(pair.old.keyId);
    expect(nameBindingsStore.listBindings()[0].keyId).toBe(pair.old.keyId);
  });
});

describe('hello failure budget per address', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
  });

  function connect(
    gatewayBundle: ReturnType<typeof createGateway>,
    headers: Record<string, string> = {},
    remoteAddress = '203.0.113.5',
  ) {
    const request = createRequest('/api/portwing/ws', headers);
    (request.socket as unknown as { remoteAddress: string }).remoteAddress = remoteAddress;
    gatewayBundle.gateway.handleUpgrade(
      request,
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    return gatewayBundle.getUpgradedWs()!;
  }

  function signedRecord() {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    return { privateKey, record, keyId };
  }

  async function failBadSignature(bundle: ReturnType<typeof createGateway>, keyId: string) {
    const { privateKey: wrongKey } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = makeNonce();
    const ws = connect(bundle);
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, signHello(wrongKey, ts, nonce)));
    await new Promise((r) => setTimeout(r, 0));
    return ws;
  }

  test('a verified hello is admitted after the address spent its failure budget', async () => {
    const { privateKey, record, keyId } = signedRecord();
    const bundle = createGateway(record);
    for (let i = 0; i < PORTWING_HELLO_MAX_FAILURES_PER_ADDRESS + 3; i += 1) {
      await failBadSignature(bundle, keyId);
    }

    const ts = Math.floor(Date.now() / 1000);
    const nonce = makeNonce();
    const ws = connect(bundle);
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, signHello(privateKey, ts, nonce)));
    await new Promise((r) => setTimeout(r, 0));

    const frame = JSON.parse(ws.sentMessages[0]) as { type: string };
    expect(frame.type).toBe('welcome');
  });

  test('a failing hello from a spent address closes with its real reject code', async () => {
    const { record, keyId } = signedRecord();
    const bundle = createGateway(record);
    for (let i = 0; i < PORTWING_HELLO_MAX_FAILURES_PER_ADDRESS; i += 1) {
      await failBadSignature(bundle, keyId);
    }

    const ws = await failBadSignature(bundle, keyId);

    expect(ws.close).toHaveBeenCalledWith(1008, 'bad-signature');
    expect(ws.close).not.toHaveBeenCalledWith(1008, 'rate-limited');
    expect(ws.sentMessages).toEqual([]);
  });

  test('parse-error and unknown-key closes are charged to the budget', async () => {
    const bundle = createGateway(null);
    const half = Math.floor(PORTWING_HELLO_MAX_FAILURES_PER_ADDRESS / 2);
    for (let i = 0; i < half; i += 1) {
      const ws = connect(bundle);
      ws.emit('message', 'not json');
      await new Promise((r) => setTimeout(r, 0));
    }
    const { privateKey } = generateKeyPair();
    for (let i = 0; i < PORTWING_HELLO_MAX_FAILURES_PER_ADDRESS - half; i += 1) {
      const ts = Math.floor(Date.now() / 1000);
      const nonce = makeNonce();
      const ws = connect(bundle);
      sendMessageToGateway(
        ws,
        buildHello('0123456789abcdef', ts, nonce, signHello(privateKey, ts, nonce)),
      );
      await new Promise((r) => setTimeout(r, 0));
    }

    const ws = connect(bundle);
    ws.emit('message', 'not json');
    await new Promise((r) => setTimeout(r, 0));

    expect(ws.close).toHaveBeenCalledWith(1008, 'parse-error');
    expect(ws.sentMessages).toEqual([]);
  });

  test('another address keeps its own budget', async () => {
    const { record, keyId } = signedRecord();
    const bundle = createGateway(record);
    for (let i = 0; i < PORTWING_HELLO_MAX_FAILURES_PER_ADDRESS; i += 1) {
      await failBadSignature(bundle, keyId);
    }

    const { privateKey: wrongKey } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const nonce = makeNonce();
    const ws = connect(bundle, {}, '198.51.100.9');
    sendMessageToGateway(ws, buildHello(keyId, ts, nonce, signHello(wrongKey, ts, nonce)));
    await new Promise((r) => setTimeout(r, 0));

    expect(ws.close).toHaveBeenCalledWith(1008, 'bad-signature');
    expect(ws.sentMessages).not.toEqual([]);
  });

  test('the per-address budget table stays bounded and keeps admitting new addresses', async () => {
    const bundle = createGateway(null);
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    try {
      // More distinct addresses than the table holds, all inside one window:
      // the oldest entries are dropped instead of refusing the newcomers.
      for (let i = 0; i < 1005; i += 1) {
        const ws = connect(bundle, {}, `10.${Math.floor(i / 250)}.${i % 250}.1`);
        ws.emit('message', 'not json');
        await new Promise((r) => setTimeout(r, 0));
        expect(ws.close).toHaveBeenCalledWith(1008, 'parse-error');
      }
      // Once the windows lapse, a full table of expired entries is swept.
      nowSpy.mockReturnValue(realNow + 61_000);
      const ws = connect(bundle, {}, '198.51.100.77');
      ws.emit('message', 'not json');
      await new Promise((r) => setTimeout(r, 0));
      expect(ws.close).toHaveBeenCalledWith(1008, 'parse-error');
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('the pre-upgrade gate stays on the socket address even when trust proxy is on', () => {
    const isRateLimited = vi.fn(() => false);
    const mockWsServer = {
      handleUpgrade: vi.fn((_r: unknown, _s: unknown, _h: unknown, cb: (ws: MockWs) => void) =>
        cb(createMockWs()),
      ),
    };
    const gateway = createPortwingWsGateway({
      webSocketServer: mockWsServer as unknown as Parameters<
        typeof createPortwingWsGateway
      >[0]['webSocketServer'],
      isRateLimited,
      serverConfiguration: { trustproxy: true },
      getAgentKeys: createGateway().mockKeyStore,
    });
    const request = createRequest('/api/portwing/ws', { 'x-forwarded-for': '192.0.2.77' });

    gateway.handleUpgrade(request, createMockSocket() as unknown as Socket, Buffer.alloc(0));

    expect(isRateLimited).toHaveBeenCalledWith('ip:127.0.0.1');
  });

  test('the pre-upgrade gate ignores forwarded headers when trust proxy is off', () => {
    const isRateLimited = vi.fn(() => false);
    const bundle = createGateway(null, { isRateLimited });
    const request = createRequest('/api/portwing/ws', { 'x-forwarded-for': '192.0.2.77' });

    bundle.gateway.handleUpgrade(request, createMockSocket() as unknown as Socket, Buffer.alloc(0));

    expect(isRateLimited).toHaveBeenCalledWith('ip:127.0.0.1');
  });
});

describe('closeAllEdgeSessions (controller shutdown)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNonceCacheForTesting();
    clearLiveSessionsForTesting();
    unregisterShutdownHandlersForTesting();
  });

  afterAll(() => {
    unregisterShutdownHandlersForTesting();
  });

  async function connectAgent(nonce: string) {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const sig = signHello(privateKey, ts, nonce);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(
      ws,
      buildHello(keyId, ts, nonce, sig, {
        agentId: `shutdown-${nonce}`,
        agentName: `shutdown-${nonce}`,
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect((JSON.parse(ws.sentMessages[0]) as { type: string }).type).toBe('welcome');
    return ws;
  }

  test('returns 0 when no session is live', () => {
    expect(closeAllEdgeSessions()).toBe(0);
  });

  test('closes every live session with a going-away code and sends no per-request cancel', async () => {
    const first = await connectAgent('fd100000000000000000000000000001');
    const second = await connectAgent('fd100000000000000000000000000002');

    expect(closeAllEdgeSessions()).toBe(2);

    expect(first.close).toHaveBeenCalledWith(1001, 'controller shutting down');
    expect(second.close).toHaveBeenCalledWith(1001, 'controller shutting down');
    for (const ws of [first, second]) {
      expect(ws.sentMessages.some((frame) => JSON.parse(frame).type === 'dd:cancel')).toBe(false);
    }
  });

  test('SIGTERM and SIGINT handlers are registered once and close the sessions', async () => {
    const before = process.listenerCount('SIGTERM');
    const ws = await connectAgent('fd200000000000000000000000000001');
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    expect(process.listenerCount('SIGINT')).toBeGreaterThan(0);
    // A second gateway must not stack another handler.
    await connectAgent('fd200000000000000000000000000002');
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);

    const handler = process
      .listeners('SIGTERM')
      .find((listener) => listener.name === 'closeEdgeSessionsOnShutdown') as () => void;
    handler();
    expect(ws.close).toHaveBeenCalledWith(1001, 'controller shutting down');

    // With nothing left open the handler stays quiet.
    clearLiveSessionsForTesting();
    handler();
    expect(closeAllEdgeSessions()).toBe(0);
  });

  function fireShutdownSignal() {
    const handler = process
      .listeners('SIGTERM')
      .find((listener) => listener.name === 'closeEdgeSessionsOnShutdown') as () => void;
    handler();
  }

  function signedHello(nonce: string) {
    const { privateKey, pubkeyBase64, keyId } = generateKeyPair();
    const ts = Math.floor(Date.now() / 1000);
    const record: AgentKeyRecord = {
      keyId,
      pubkey: pubkeyBase64,
      label: 'test',
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    const hello = buildHello(keyId, ts, nonce, signHello(privateKey, ts, nonce), {
      agentId: `late-${nonce}`,
      agentName: `late-${nonce}`,
    });
    return { record, hello };
  }

  test('refuses a new upgrade with 503 once shutdown has started', async () => {
    await connectAgent('fd300000000000000000000000000001');
    fireShutdownSignal();

    const { gateway, mockWsServer } = createGateway(null);
    const socket = createMockSocket();
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      socket as unknown as Socket,
      Buffer.alloc(0),
    );

    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('503'));
    expect(mockWsServer.handleUpgrade).not.toHaveBeenCalled();
  });

  test('closes a socket whose upgrade completes after shutdown started', () => {
    let finishUpgrade: ((ws: ReturnType<typeof createMockWs>) => void) | undefined;
    const gateway = createPortwingWsGateway({
      webSocketServer: {
        handleUpgrade: (_request: unknown, _socket: unknown, _head: unknown, callback: any) => {
          finishUpgrade = callback;
        },
      } as unknown as Parameters<typeof createPortwingWsGateway>[0]['webSocketServer'],
      isRateLimited: () => false,
      serverConfiguration: {},
      getAgentKeys: persistedAgentKeys,
    });
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    expect(finishUpgrade).toBeDefined();

    fireShutdownSignal();
    const ws = createMockWs();
    finishUpgrade?.(ws);

    expect(ws.close).toHaveBeenCalledWith(1001, 'controller shutting down');
    expect(ws.on).not.toHaveBeenCalledWith('message', expect.any(Function));
  });

  test('closes a handshake that finishes after shutdown started without welcoming it', async () => {
    const { record, hello } = signedHello('fd400000000000000000000000000001');
    let releaseSave: (() => void) | undefined;
    mockSaveStore.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSave = resolve;
        }),
    );
    const { gateway, getUpgradedWs } = createGateway(record);
    gateway.handleUpgrade(
      createRequest('/api/portwing/ws'),
      createMockSocket() as unknown as Socket,
      Buffer.alloc(0),
    );
    const ws = getUpgradedWs()!;
    sendMessageToGateway(ws, hello);
    await new Promise((r) => setTimeout(r, 10));
    expect(releaseSave).toBeDefined();

    // The sweep finds nothing: the session is not registered yet.
    fireShutdownSignal();
    expect(ws.close).not.toHaveBeenCalled();

    releaseSave?.();
    await new Promise((r) => setTimeout(r, 10));

    expect(ws.close).toHaveBeenCalledWith(1001, 'controller shutting down');
    expect(ws.sentMessages.some((frame) => JSON.parse(frame).type === 'welcome')).toBe(false);
    expect(closeAllEdgeSessions()).toBe(0);
  });

  test('accepts agents again after the shutdown state is reset', async () => {
    createGateway(null);
    fireShutdownSignal();
    unregisterShutdownHandlersForTesting();
    const ws = await connectAgent('fd500000000000000000000000000001');
    expect((JSON.parse(ws.sentMessages[0]) as { type: string }).type).toBe('welcome');
  });
});
