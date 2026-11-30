/**
 * Enrollment (dd:enroll) through the portwing/1.0 gateway: a hello that carries
 * `data.enroll` registers its own key. Real Ed25519 keys and real in-memory
 * stores; only the transport and the agent registry are faked.
 */
import { createHash, sign as cryptoSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import * as enrollmentCodes from '../store/agent-enrollment-codes.js';
import * as agentKeys from '../store/agent-keys.js';
import type { Database } from '../store/db/driver.js';
import * as nameBindingsStore from '../store/name-bindings.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { clearNonceCacheForTesting, createPortwingWsGateway } from './portwing-ws.js';

const { mockRecordAuditEvent, mockAllowEnrollment, mockAllowEdgeUrl, mockLog, mockGetAgent } =
  vi.hoisted(() => ({
    mockRecordAuditEvent: vi.fn(),
    mockAllowEnrollment: vi.fn(() => false),
    mockAllowEdgeUrl: vi.fn(() => false),
    mockLog: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      isLevelEnabled: vi.fn(() => false),
    },
    mockGetAgent: vi.fn(() => undefined as unknown),
  }));

vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));
vi.mock('../configuration/index.js', () => ({
  getPortwingPollInterval: vi.fn(() => 300),
  getServerConfiguration: vi.fn(() => ({})),
  getVersion: vi.fn(() => '9.9.9-test'),
  getPortwingAllowInsecureEnrollment: mockAllowEnrollment,
  getPortwingAllowInsecureEdgeUrl: mockAllowEdgeUrl,
}));
vi.mock('../store/index.js', () => ({ save: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../log/index.js', () => ({ default: { child: vi.fn(() => mockLog) } }));
vi.mock('../agent/AgentClient.js', () => ({
  AgentClient: class {
    info: Record<string, unknown> = {};
    edgeAdapter?: unknown;
  },
}));
vi.mock('../agent/EdgeAgentAdapter.js', () => ({
  EdgeAgentAdapter: class {
    activate = vi.fn();
    terminate = vi.fn();
  },
}));
vi.mock('../agent/manager.js', () => ({ getAgent: mockGetAgent }));

const NONCE_BASE = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5';
let nonceCounter = 0;
function nextNonce(): string {
  nonceCounter += 1;
  return `${NONCE_BASE}${String(nonceCounter).padStart(2, '0')}`;
}

function newKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(12);
  return {
    privateKey,
    base64: raw.toString('base64'),
    raw,
    keyId: createHash('sha256').update(raw).digest().subarray(0, 8).toString('hex'),
  };
}

function sign(privateKey: KeyObject, timestamp: number, nonce: string): string {
  const canonical = [
    'GET',
    '/api/portwing/ws',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    String(timestamp),
    nonce,
  ].join('\n');
  return cryptoSign(null, Buffer.from(canonical), privateKey).toString('base64url');
}

type MockWs = {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  sent: () => Array<{ type: string; data: Record<string, unknown> }>;
  emit: (event: string, ...args: unknown[]) => void;
};

function createMockWs(): MockWs {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const sent: string[] = [];
  return {
    send: vi.fn((data: string) => sent.push(data)),
    close: vi.fn(),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    }),
    sent: () => sent.map((frame) => JSON.parse(frame)),
    emit: (event, ...args) => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  };
}

function connect(
  options: {
    secure?: boolean;
    headers?: Record<string, string>;
    serverConfiguration?: Record<string, unknown>;
    remoteAddress?: string;
  } = {},
) {
  let ws!: MockWs;
  const gateway = createPortwingWsGateway({
    webSocketServer: {
      handleUpgrade: (_req: unknown, _socket: unknown, _head: unknown, cb: (w: MockWs) => void) => {
        ws = createMockWs();
        cb(ws);
      },
    } as never,
    isRateLimited: () => false,
    serverConfiguration: options.serverConfiguration ?? {},
    getAgentKeys: agentKeys,
  });
  gateway.handleUpgrade(
    {
      url: '/api/portwing/ws',
      headers: options.headers ?? {},
      socket: {
        remoteAddress: options.remoteAddress ?? '10.0.0.1',
        encrypted: options.secure ?? true,
      },
    } as unknown as IncomingMessage,
    { write: vi.fn(), destroy: vi.fn(), destroyed: false } as unknown as Socket,
    Buffer.alloc(0),
  );
  return ws;
}

type Key = ReturnType<typeof newKey>;

function helloFor(key: Key, code: string | undefined, overrides: Record<string, unknown> = {}) {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = nextNonce();
  return {
    type: 'hello',
    data: {
      version: '1.6.2',
      protocol: 'portwing/1.0',
      agentId: 'enroll-agent-1',
      agentName: 'edge-host-01',
      hostname: 'h',
      capabilities: code ? ['compose', 'dd:enroll'] : ['compose'],
      drydockCompat: '1.4.0',
      pubKeyId: key.keyId,
      timestamp,
      nonce,
      signature: sign(key.privateKey, timestamp, nonce),
      ...(code ? { enroll: { code, publicKey: key.base64 } } : {}),
      ...overrides,
    },
  };
}

async function sendHello(ws: MockWs, hello: unknown) {
  ws.emit('message', JSON.stringify(hello));
  await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
  return ws.sent()[0];
}

function mint(label = 'edge-host-01', ttlHours?: number) {
  return enrollmentCodes.mintEnrollmentCode({ label, ttlHours, createdBy: 'user:admin' });
}

function expectRejected(frame: { type: string; data: Record<string, unknown> }, code: string) {
  expect(frame.type).toBe('error');
  expect(frame.data.code).toBe(code);
}

let db: Database;

beforeEach(() => {
  vi.clearAllMocks();
  mockAllowEnrollment.mockReturnValue(false);
  mockAllowEdgeUrl.mockReturnValue(false);
  mockGetAgent.mockReturnValue(undefined);
  clearNonceCacheForTesting();
  db = createMigratedMemoryDatabase();
  agentKeys.createCollections(db);
  enrollmentCodes.createCollections(db);
  nameBindingsStore.createCollections(db);
});

afterEach(() => {
  clearNonceCacheForTesting();
  vi.useRealTimers();
  db.close();
});

describe('enrollment hello', () => {
  test('registers the key, spends the code and welcomes with dd:enroll and enrolled=true', async () => {
    const minted = mint('prod-edge');
    const key = newKey();
    const frame = await sendHello(connect(), helloFor(key, minted.code));

    expect(frame.type).toBe('welcome');
    expect(frame.data.capabilities).toEqual(['edge-response-body-b64', 'dd:enroll']);
    expect((frame.data.config as Record<string, unknown>).enrolled).toBe('true');
    expect(agentKeys.getKey(key.keyId)).toMatchObject({ pubkey: key.base64, label: 'prod-edge' });
    expect(enrollmentCodes.listEnrollmentCodes()[0]).toMatchObject({
      status: 'consumed',
      consumedKeyId: key.keyId,
      consumedAgentName: 'edge-host-01',
    });
    expect(nameBindingsStore.listBindings()).toEqual([
      expect.objectContaining({ agentName: 'edge-host-01', keyId: key.keyId }),
    ]);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'agent-enroll-code-consumed',
        details: expect.stringContaining(`keyId=${key.keyId}`),
      }),
    );
  });

  test('an ordinary hello is unchanged: no dd:enroll, no enrolled flag', async () => {
    const key = newKey();
    agentKeys.addKey(key.raw, 'manual');
    const frame = await sendHello(connect(), helloFor(key, undefined));
    expect(frame.type).toBe('welcome');
    expect(frame.data.capabilities).toEqual(['edge-response-body-b64']);
    expect(frame.data.config).not.toHaveProperty('enrolled');
  });

  test('an unregistered key with no enroll block is still unknown-key', async () => {
    expectRejected(await sendHello(connect(), helloFor(newKey(), undefined)), 'unknown-key');
  });

  test('treats enroll: null as absent', async () => {
    expectRejected(
      await sendHello(connect(), helloFor(newKey(), undefined, { enroll: null })),
      'unknown-key',
    );
  });

  test('never puts the code in a log line, a frame or an audit row', async () => {
    const minted = mint();
    const secret = minted.code.slice(17);
    const key = newKey();
    const ws = connect();
    await sendHello(ws, helloFor(key, minted.code));
    await sendHello(connect(), helloFor(newKey(), minted.code));
    const everything = JSON.stringify([
      mockLog.info.mock.calls,
      mockLog.warn.mock.calls,
      mockLog.error.mock.calls,
      mockLog.debug.mock.calls,
      mockRecordAuditEvent.mock.calls,
      ws.sent(),
    ]);
    expect(everything).not.toContain(secret);
    expect(everything).not.toContain(minted.code);
  });

  test('a lost welcome is retried by the same key without a second registration', async () => {
    const minted = mint();
    const key = newKey();
    await sendHello(connect(), helloFor(key, minted.code));
    const retry = await sendHello(connect(), helloFor(key, minted.code));

    expect(retry.type).toBe('welcome');
    expect((retry.data.config as Record<string, unknown>).enrolled).toBe('true');
    expect(retry.data.capabilities).toContain('dd:enroll');
    expect(agentKeys.listKeys()).toHaveLength(1);
    expect(
      mockRecordAuditEvent.mock.calls.filter(
        ([row]) => row.action === 'agent-enroll-code-consumed',
      ),
    ).toHaveLength(1);
  });

  test('a different key presenting a spent code gets enroll-code-used', async () => {
    const minted = mint();
    await sendHello(connect(), helloFor(newKey(), minted.code));
    expectRejected(await sendHello(connect(), helloFor(newKey(), minted.code)), 'enroll-code-used');
  });

  test('of two concurrent hellos with one code exactly one wins', async () => {
    const minted = mint();
    const first = connect();
    const second = connect();
    first.emit('message', JSON.stringify(helloFor(newKey(), minted.code)));
    second.emit(
      'message',
      JSON.stringify(
        helloFor(newKey(), minted.code, { agentId: 'enroll-agent-2', agentName: 'other' }),
      ),
    );
    await vi.waitFor(() => {
      expect(first.send).toHaveBeenCalled();
      expect(second.send).toHaveBeenCalled();
    });
    const types = [first.sent()[0], second.sent()[0]].map((frame) => frame.type).sort();
    expect(types).toEqual(['error', 'welcome']);
    expect(agentKeys.listKeys()).toHaveLength(1);
  });

  describe('verify before consume', () => {
    test('a bad signature does not burn the code', async () => {
      const minted = mint();
      const key = newKey();
      const hello = helloFor(key, minted.code);
      hello.data.signature = sign(
        newKey().privateKey,
        hello.data.timestamp as number,
        hello.data.nonce as string,
      );
      expectRejected(await sendHello(connect(), hello), 'bad-signature');
      expect(enrollmentCodes.listEnrollmentCodes()[0].status).toBe('pending');
      expect(agentKeys.getKey(key.keyId)).toBeNull();

      const good = await sendHello(connect(), helloFor(key, minted.code));
      expect(good.type).toBe('welcome');
    });

    test('a name already bound to another key does not burn the code', async () => {
      const owner = newKey();
      agentKeys.addKey(owner.raw, 'owner');
      await sendHello(connect(), helloFor(owner, undefined));

      const minted = mint();
      const frame = await sendHello(connect(), helloFor(newKey(), minted.code));
      expectRejected(frame, 'agent-name-claimed');
      expect(enrollmentCodes.listEnrollmentCodes()[0].status).toBe('pending');
    });

    test('a name that is already connected does not burn the code', async () => {
      mockGetAgent.mockReturnValue({});
      const minted = mint();
      expectRejected(
        await sendHello(connect(), helloFor(newKey(), minted.code)),
        'agent-already-connected',
      );
      expect(enrollmentCodes.listEnrollmentCodes()[0].status).toBe('pending');
    });

    test('a stale timestamp does not burn the code', async () => {
      const minted = mint();
      const key = newKey();
      const hello = helloFor(key, minted.code);
      const stale = { ...hello, data: { ...hello.data, timestamp: 1 } };
      expectRejected(await sendHello(connect(), stale), 'timestamp-skew');
      expect(enrollmentCodes.listEnrollmentCodes()[0].status).toBe('pending');
    });
  });

  describe('rejections', () => {
    test('an unknown code is enroll-code-invalid', async () => {
      expectRejected(
        await sendHello(connect(), helloFor(newKey(), 'dde_ffffffffffff_AAAAAAAAAAAAAAAAAAAAAA')),
        'enroll-code-invalid',
      );
    });

    test('an expired code is enroll-code-expired and the expiry is audited once', async () => {
      const minted = mint('short', 1);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
      expectRejected(
        await sendHello(connect(), helloFor(newKey(), minted.code)),
        'enroll-code-expired',
      );
      expectRejected(
        await sendHello(connect(), helloFor(newKey(), minted.code)),
        'enroll-code-expired',
      );
      expect(
        mockRecordAuditEvent.mock.calls.filter(
          ([row]) => row.action === 'agent-enroll-code-expired',
        ),
      ).toHaveLength(1);
    });

    test('a revoked code is enroll-code-revoked', async () => {
      const minted = mint();
      enrollmentCodes.revokeEnrollmentCode(minted.record.codeId, 'user:admin');
      expectRejected(
        await sendHello(connect(), helloFor(newKey(), minted.code)),
        'enroll-code-revoked',
      );
    });

    test('a pubKeyId that is not the supplied key is enroll-key-invalid', async () => {
      const minted = mint();
      const key = newKey();
      const other = newKey();
      const hello = helloFor(key, minted.code, { pubKeyId: other.keyId });
      expectRejected(await sendHello(connect(), hello), 'enroll-key-invalid');
    });

    test('a malformed public key is enroll-key-invalid and a malformed code enroll-code-invalid', async () => {
      const minted = mint();
      const key = newKey();
      const badKey = helloFor(key, minted.code);
      (badKey.data.enroll as Record<string, unknown>).publicKey = 'short';
      expectRejected(await sendHello(connect(), badKey), 'enroll-key-invalid');
      const badCode = helloFor(key, minted.code);
      (badCode.data.enroll as Record<string, unknown>).code = 'short';
      expectRejected(await sendHello(connect(), badCode), 'enroll-code-invalid');
    });

    test('a key that is already registered gets a normal welcome, so a fresh code can finish a lost enrollment', async () => {
      const minted = mint();
      const key = newKey();
      agentKeys.addKey(key.raw, 'manual');
      const frame = await sendHello(connect(), helloFor(key, minted.code));
      expect(frame.type).toBe('welcome');
      expect(frame.data.capabilities).toEqual(['edge-response-body-b64', 'dd:enroll']);
      expect((frame.data.config as Record<string, unknown>).enrolled).toBe('true');
      expect(enrollmentCodes.listEnrollmentCodes()[0].status).toBe('pending');
      expect(agentKeys.listKeys()).toHaveLength(1);
    });

    test('a store failure while committing closes with 1011 and frees the name reservation', async () => {
      const minted = mint();
      const key = newKey();
      const add = vi.spyOn(agentKeys, 'addKey').mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      const ws = connect();
      expectRejected(await sendHello(ws, helloFor(key, minted.code)), 'internal-error');
      expect(ws.close).toHaveBeenCalledWith(1011, 'internal-error');
      add.mockRestore();
      const retry = await sendHello(connect(), helloFor(key, minted.code));
      expect(retry.type).toBe('welcome');
    });

    test('repeated failures from one client become enroll-rate-limited, even for a valid code', async () => {
      const minted = mint();
      for (let index = 0; index < 10; index += 1) {
        expectRejected(
          await sendHello(connect(), helloFor(newKey(), 'dde_ffffffffffff_AAAAAAAAAAAAAAAAAAAAAA')),
          'enroll-code-invalid',
        );
      }
      expectRejected(
        await sendHello(connect(), helloFor(newKey(), minted.code)),
        'enroll-rate-limited',
      );
      const other = await sendHello(
        connect({ remoteAddress: '10.9.9.9' }),
        helloFor(newKey(), minted.code),
      );
      expect(other.type).toBe('welcome');
    });

    test('behind a trusted proxy the limit is per forwarded client, not per proxy socket', async () => {
      const minted = mint();
      const serverConfiguration = { trustproxy: 1 };
      const via = (client: string) =>
        connect({
          remoteAddress: '10.0.0.1',
          headers: { 'x-forwarded-for': client },
          serverConfiguration,
        });
      for (let index = 0; index < 10; index += 1) {
        expectRejected(
          await sendHello(
            via('203.0.113.5'),
            helloFor(newKey(), 'dde_ffffffffffff_AAAAAAAAAAAAAAAAAAAAAA'),
          ),
          'enroll-code-invalid',
        );
      }
      expectRejected(
        await sendHello(via('203.0.113.5'), helloFor(newKey(), minted.code)),
        'enroll-rate-limited',
      );
      const legit = await sendHello(via('198.51.100.7'), helloFor(newKey(), minted.code));
      expect(legit.type).toBe('welcome');
    });

    test('hellos that only fail the pubKeyId check never lock out a real enrollment', async () => {
      const minted = mint();
      for (let index = 0; index < 12; index += 1) {
        const key = newKey();
        expectRejected(
          await sendHello(
            connect(),
            helloFor(key, 'dde_ffffffffffff_AAAAAAAAAAAAAAAAAAAAAA', {
              pubKeyId: '0123456789abcdef',
            }),
          ),
          'enroll-key-invalid',
        );
      }
      const frame = await sendHello(connect(), helloFor(newKey(), minted.code));
      expect(frame.type).toBe('welcome');
    });

    test('someone who knows only a code id cannot lock the real code', async () => {
      const minted = mint();
      const forged = `dde_${minted.record.codeId}_AAAAAAAAAAAAAAAAAAAAAA`;
      for (let index = 0; index < 10; index += 1) {
        expectRejected(
          await sendHello(
            connect({ remoteAddress: `10.1.0.${index + 1}` }),
            helloFor(newKey(), forged),
          ),
          'enroll-code-invalid',
        );
      }
      const frame = await sendHello(connect(), helloFor(newKey(), minted.code));
      expect(frame.type).toBe('welcome');
    });
  });

  describe('plaintext transport', () => {
    test('is refused with enroll-disabled unless BOTH opt-ins are set', async () => {
      const minted = mint();
      expectRejected(
        await sendHello(connect({ secure: false }), helloFor(newKey(), minted.code)),
        'enroll-disabled',
      );
      mockAllowEnrollment.mockReturnValue(true);
      expectRejected(
        await sendHello(connect({ secure: false }), helloFor(newKey(), minted.code)),
        'enroll-disabled',
      );
      expect(enrollmentCodes.listEnrollmentCodes()[0].status).toBe('pending');
    });

    test('is accepted when both opt-ins are set', async () => {
      mockAllowEnrollment.mockReturnValue(true);
      mockAllowEdgeUrl.mockReturnValue(true);
      const minted = mint();
      const frame = await sendHello(connect({ secure: false }), helloFor(newKey(), minted.code));
      expect(frame.type).toBe('welcome');
    });

    test('a TLS-terminating proxy counts as secure only when trust proxy is on', async () => {
      const minted = mint();
      const headers = { 'x-forwarded-proto': 'https' };
      expectRejected(
        await sendHello(connect({ secure: false, headers }), helloFor(newKey(), minted.code)),
        'enroll-disabled',
      );
      const frame = await sendHello(
        connect({ secure: false, headers, serverConfiguration: { trustproxy: true } }),
        helloFor(newKey(), minted.code),
      );
      expect(frame.type).toBe('welcome');
    });
  });
});
