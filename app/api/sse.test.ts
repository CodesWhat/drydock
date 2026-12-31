var {
  mockRouter,
  mockRegisterSelfUpdateStarting,
  mockRegisterContainerAdded,
  mockRegisterContainerUpdated,
  mockRegisterContainerHealthTransition,
  mockRegisterContainerRemoved,
  mockRegisterUpdateOperationChanged,
  mockRegisterAgentConnected,
  mockRegisterAgentDisconnected,
  mockRegisterContainerResourceThreshold,
  mockRegisterGpuThreshold,
  mockRegisterAgentStatsChanged,
  mockRegisterContainerUpdateApplied,
  mockRegisterContainerUpdateFailed,
  mockRegisterBatchUpdateCompleted,
  mockRandomUUID,
  mockRandomBytes,
  mockCreateHash,
  mockTimingSafeEqual,
  mockLoggerDebug,
  mockLoggerWarn,
  mockFindApiKeyById,
  mockCheckSessionIdentity,
  mockIsSecondFactorRequired,
  mockGetSession,
  mockBootId,
  mockSseEventBuffer,
} = vi.hoisted(() => {
  let uuidCounter = 0;
  const bootId = 'test-boot-id';

  const bufferEvents: Array<{ id: string; event: string; data: unknown; timestamp: number }> = [];
  const mockSseEventBuffer = {
    push: vi.fn((id, event, data, timestamp) => {
      bufferEvents.push({ id, event, data, timestamp });
    }),
    replaySince: vi.fn((_lastEventId: string, _now: number) => ({
      kind: 'replay' as const,
      events: [] as Array<{ id: string; event: string; data: unknown; timestamp: number }>,
    })),
    evict: vi.fn(),
    _bufferEvents: bufferEvents,
    _reset() {
      bufferEvents.length = 0;
      mockSseEventBuffer.push.mockClear();
      mockSseEventBuffer.replaySince.mockClear();
      mockSseEventBuffer.evict.mockClear();
      mockSseEventBuffer.replaySince.mockImplementation((_lastEventId: string, _now: number) => ({
        kind: 'replay' as const,
        events: [] as Array<{ id: string; event: string; data: unknown; timestamp: number }>,
      }));
    },
  };

  return {
    mockRouter: { get: vi.fn(), post: vi.fn() },
    mockRegisterSelfUpdateStarting: vi.fn(),
    mockRegisterContainerAdded: vi.fn(),
    mockRegisterContainerUpdated: vi.fn(),
    mockRegisterContainerHealthTransition: vi.fn(),
    mockRegisterContainerRemoved: vi.fn(),
    mockRegisterUpdateOperationChanged: vi.fn(),
    mockRegisterAgentConnected: vi.fn(),
    mockRegisterAgentDisconnected: vi.fn(),
    mockRegisterContainerResourceThreshold: vi.fn(),
    mockRegisterGpuThreshold: vi.fn(),
    mockRegisterAgentStatsChanged: vi.fn(),
    mockRegisterContainerUpdateApplied: vi.fn(),
    mockRegisterContainerUpdateFailed: vi.fn(),
    mockRegisterBatchUpdateCompleted: vi.fn(),
    mockRandomUUID: vi.fn(() => {
      uuidCounter += 1;
      return `uuid-${uuidCounter}`;
    }),
    mockRandomBytes: vi.fn((size: number) => Buffer.alloc(size, 0x42)),
    mockCreateHash: vi.fn(() => {
      const chunks: Buffer[] = [];
      const hash = {
        update: vi.fn((value: string | Buffer, encoding?: BufferEncoding) => {
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value, encoding ?? 'utf8');
          chunks.push(chunk);
          return hash;
        }),
        digest: vi.fn((format?: BufferEncoding) => {
          const data = Buffer.concat(chunks);
          const digest = Buffer.alloc(32);
          for (let i = 0; i < data.length; i += 1) {
            digest[i % 32] ^= data[i];
          }
          return format === 'hex' ? digest.toString('hex') : digest;
        }),
      };
      return hash;
    }),
    mockTimingSafeEqual: vi.fn(
      (left: Buffer, right: Buffer) => left.length === right.length && left.equals(right),
    ),
    mockLoggerDebug: vi.fn(),
    mockLoggerWarn: vi.fn(),
    mockFindApiKeyById: vi.fn(),
    mockCheckSessionIdentity: vi.fn(),
    mockIsSecondFactorRequired: vi.fn(() => false),
    mockGetSession: vi.fn(),
    mockBootId: bootId,
    mockSseEventBuffer,
  };
});

vi.mock('./sse-event-buffer.js', () => ({
  bootId: mockBootId,
  SseEventBuffer: class {
    push(...args) {
      mockSseEventBuffer.push(...args);
    }
    replaySince(...args) {
      return mockSseEventBuffer.replaySince(...args);
    }
    evict(...args) {
      return mockSseEventBuffer.evict(...args);
    }
  },
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('node:crypto', () => ({
  randomUUID: mockRandomUUID,
  randomBytes: mockRandomBytes,
  createHash: mockCreateHash,
  timingSafeEqual: mockTimingSafeEqual,
}));

vi.mock('../event/index', () => ({
  registerSelfUpdateStarting: mockRegisterSelfUpdateStarting,
  registerContainerAdded: mockRegisterContainerAdded,
  registerContainerUpdated: mockRegisterContainerUpdated,
  registerContainerHealthTransition: mockRegisterContainerHealthTransition,
  registerContainerRemoved: mockRegisterContainerRemoved,
  registerUpdateOperationChanged: mockRegisterUpdateOperationChanged,
  registerAgentConnected: mockRegisterAgentConnected,
  registerAgentDisconnected: mockRegisterAgentDisconnected,
  registerContainerResourceThreshold: mockRegisterContainerResourceThreshold,
  registerGpuThreshold: mockRegisterGpuThreshold,
  registerAgentStatsChanged: mockRegisterAgentStatsChanged,
  registerContainerUpdateApplied: mockRegisterContainerUpdateApplied,
  registerContainerUpdateFailed: mockRegisterContainerUpdateFailed,
  registerBatchUpdateCompleted: mockRegisterBatchUpdateCompleted,
  registerApprovalEvent: vi.fn(),
  registerContainerStateAlert: vi.fn(),
  getContainerUpdateAppliedEventContainerName: (payload: unknown) => {
    if (typeof payload === 'string') return payload || undefined;
    if (!payload || typeof payload !== 'object') return undefined;
    const name = (payload as { containerName?: unknown }).containerName;
    return typeof name === 'string' && name !== '' ? name : undefined;
  },
}));

vi.mock('./sse-container-enrichment.js', () => ({
  enrichContainerLifecyclePayloadWithEligibility: (payload) => payload,
}));

const mockGetContainerRaw = vi.hoisted(() => vi.fn());

vi.mock('../store/container.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/container.js')>()),
  getContainerRaw: mockGetContainerRaw,
}));

vi.mock('../store/api-key.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/api-key.js')>()),
  findApiKeyById: mockFindApiKeyById,
}));

vi.mock('./totp-identity.js', () => ({
  checkSessionIdentity: mockCheckSessionIdentity,
  isSecondFactorRequired: mockIsSecondFactorRequired,
}));

vi.mock('./totp-orphans.js', () => ({ listOrphanedFactors: () => [] }));

vi.mock('../store/session.js', () => ({ getSession: mockGetSession }));

vi.mock('../log', () => ({
  default: {
    child: vi.fn(() => ({
      debug: mockLoggerDebug,
      warn: mockLoggerWarn,
    })),
  },
}));

import { _resetContainerScanStateForTesting, beginContainerScan } from '../security/scan-state.js';
import {
  closeStreamsForLocalSubjects,
  closeStreamsForRevokedSessions,
  registerSessionStreamCloser,
} from './session-streams.js';
import * as sseRouter from './sse.js';

function getHandler() {
  sseRouter.init();
  const call = mockRouter.get.mock.calls.find((c) => c[0] === '/');
  return call[1];
}

function getAckHandler() {
  sseRouter.init();
  const call = mockRouter.post.mock.calls.find((c) => c[0] === '/self-update/:operationId/ack');
  return call[1];
}

function createSSEResponse() {
  const listeners = {};
  return {
    writeHead: vi.fn(),
    write: vi.fn(),
    flush: vi.fn(),
    flushHeaders: vi.fn(),
    on: vi.fn((event, handler) => {
      listeners[event] = handler;
    }),
    once: vi.fn((event, handler) => {
      const wrapped = (...args) => {
        delete listeners[event];
        handler(...args);
      };
      wrapped.listener = handler;
      listeners[event] = wrapped;
    }),
    off: vi.fn((event, handler) => {
      if (listeners[event] === handler || listeners[event]?.listener === handler) {
        delete listeners[event];
      }
    }),
    end: vi.fn(),
    destroy: vi.fn(),
    _listeners: listeners,
  };
}

function createSSERequest(ip = '127.0.0.1', sessionID = `session-${ip}`, principal?: unknown) {
  const listeners = {};
  return {
    ip,
    sessionID,
    ...(principal === undefined ? {} : { principal }),
    headers: {} as Record<string, string>,
    on: vi.fn((event, handler) => {
      listeners[event] = handler;
    }),
    once: vi.fn((event, handler) => {
      listeners[event] = (...args) => {
        delete listeners[event];
        handler(...args);
      };
    }),
    _listeners: listeners,
  };
}

function createJsonResponse() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  };
}

/** The row express-session keeps for a signed-in session. */
function storedSession(sid: string, user: unknown = { username: 'someone' }) {
  return {
    sid,
    expiresAt: Date.now() + 60_000,
    data: JSON.stringify({ cookie: {}, passport: { user: JSON.stringify(user) } }),
  };
}

function hashClientToken(token: string): Buffer {
  const hash = mockCreateHash();
  hash.update(token, 'utf8');
  return hash.digest();
}

function hashClientTokens(tokens: string[]): Buffer[] {
  return tokens.map((token) => hashClientToken(token));
}

function parseSseEventPayload(res, eventName) {
  const call = res.write.mock.calls.find(([payload]) => {
    if (typeof payload !== 'string') return false;
    // Allow either `event: name\n...` (ephemeral) or `id: ...\nevent: name\n...` (buffered)
    return (
      payload.startsWith(`event: ${eventName}\n`) || payload.includes(`\nevent: ${eventName}\n`)
    );
  });
  if (!call) {
    throw new Error(`Missing SSE event ${eventName}`);
  }
  const dataSection = call[0].split('\ndata: ')[1];
  if (!dataSection) {
    return {};
  }
  return JSON.parse(dataSection.trim());
}

function connectSseClient(handler, ip = '127.0.0.1', principal?: unknown) {
  const req = createSSERequest(ip, `session-${ip}`, principal);
  const res = createSSEResponse();
  handler(req, res);
  const connectedPayload = parseSseEventPayload(res, 'dd:connected');
  return {
    req,
    res,
    clientId: connectedPayload.clientId,
    clientToken: connectedPayload.clientToken,
  };
}

function spyOnPressureStateLookup(res, transform) {
  const originalMapGet = Map.prototype.get;
  return vi.spyOn(Map.prototype, 'get').mockImplementation(function (key) {
    const value = Reflect.apply(originalMapGet, this, [key]);
    if (
      key === res &&
      value !== undefined &&
      typeof value === 'object' &&
      'pendingRetainedChunks' in value
    ) {
      return transform(value);
    }
    return value;
  });
}

describe('SSE Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    delete process.env.DD_SSE_DEBUG_LOG_IP;
    sseRouter._resetInitializationStateForTests();
    sseRouter._resetEventCounterForTests();
    mockSseEventBuffer._reset();
    // Clear clients and connection tracking between tests
    sseRouter._clients.clear();
    sseRouter._activeSseClientRegistry.clear();
    sseRouter._connectionsPerIp.clear();
    sseRouter._connectionsPerSession.clear();
    sseRouter._clearPendingSelfUpdateAcks();
    // Every session is good unless a test says otherwise: its row is there
    // and the validator accepts the user it holds.
    mockGetSession.mockReset();
    mockGetSession.mockImplementation((sid: string) => storedSession(sid));
    mockCheckSessionIdentity.mockReset();
    mockCheckSessionIdentity.mockReturnValue('valid');
    mockIsSecondFactorRequired.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.DD_SSE_DEBUG_LOG_IP;
  });

  describe('init', () => {
    test('should not register routes or event handlers more than once', () => {
      sseRouter.init();
      sseRouter.init();

      expect(mockRouter.get).toHaveBeenCalledTimes(1);
      expect(mockRouter.post).toHaveBeenCalledTimes(1);
      expect(mockRegisterSelfUpdateStarting).toHaveBeenCalledTimes(1);
      expect(mockRegisterContainerAdded).toHaveBeenCalledTimes(1);
      expect(mockRegisterContainerUpdated).toHaveBeenCalledTimes(1);
      expect(mockRegisterContainerHealthTransition).toHaveBeenCalledTimes(1);
      expect(mockRegisterContainerRemoved).toHaveBeenCalledTimes(1);
      expect(mockRegisterUpdateOperationChanged).toHaveBeenCalledTimes(1);
      expect(mockRegisterAgentConnected).toHaveBeenCalledTimes(1);
      expect(mockRegisterAgentDisconnected).toHaveBeenCalledTimes(1);
    });

    test('should deregister existing event listeners when reset runs before reinit', () => {
      const deregisterSelfUpdateStarting = vi.fn();
      const deregisterContainerAdded = vi.fn();
      const deregisterContainerUpdated = vi.fn();
      const deregisterContainerHealthTransition = vi.fn();
      const deregisterContainerRemoved = vi.fn();
      const deregisterUpdateOperationChanged = vi.fn();
      const deregisterAgentConnected = vi.fn();
      const deregisterAgentDisconnected = vi.fn();
      const deregisterAgentStatsChanged = vi.fn();

      mockRegisterSelfUpdateStarting.mockReturnValueOnce(deregisterSelfUpdateStarting);
      mockRegisterContainerAdded.mockReturnValueOnce(deregisterContainerAdded);
      mockRegisterContainerUpdated.mockReturnValueOnce(deregisterContainerUpdated);
      mockRegisterContainerHealthTransition.mockReturnValueOnce(
        deregisterContainerHealthTransition,
      );
      mockRegisterContainerRemoved.mockReturnValueOnce(deregisterContainerRemoved);
      mockRegisterUpdateOperationChanged.mockReturnValueOnce(deregisterUpdateOperationChanged);
      mockRegisterAgentConnected.mockReturnValueOnce(deregisterAgentConnected);
      mockRegisterAgentDisconnected.mockReturnValueOnce(deregisterAgentDisconnected);
      mockRegisterAgentStatsChanged.mockReturnValueOnce(deregisterAgentStatsChanged);

      sseRouter.init();
      sseRouter._resetInitializationStateForTests();
      sseRouter.init();

      expect(deregisterSelfUpdateStarting).toHaveBeenCalledTimes(1);
      expect(deregisterContainerAdded).toHaveBeenCalledTimes(1);
      expect(deregisterContainerUpdated).toHaveBeenCalledTimes(1);
      expect(deregisterContainerHealthTransition).toHaveBeenCalledTimes(1);
      expect(deregisterContainerRemoved).toHaveBeenCalledTimes(1);
      expect(deregisterUpdateOperationChanged).toHaveBeenCalledTimes(1);
      expect(deregisterAgentConnected).toHaveBeenCalledTimes(1);
      expect(deregisterAgentDisconnected).toHaveBeenCalledTimes(1);
      expect(deregisterAgentStatsChanged).toHaveBeenCalledTimes(1);

      expect(mockRegisterSelfUpdateStarting).toHaveBeenCalledTimes(2);
      expect(mockRegisterContainerAdded).toHaveBeenCalledTimes(2);
      expect(mockRegisterContainerUpdated).toHaveBeenCalledTimes(2);
      expect(mockRegisterContainerHealthTransition).toHaveBeenCalledTimes(2);
      expect(mockRegisterContainerRemoved).toHaveBeenCalledTimes(2);
      expect(mockRegisterUpdateOperationChanged).toHaveBeenCalledTimes(2);
      expect(mockRegisterAgentConnected).toHaveBeenCalledTimes(2);
      expect(mockRegisterAgentDisconnected).toHaveBeenCalledTimes(2);
      expect(mockRegisterAgentStatsChanged).toHaveBeenCalledTimes(2);
    });

    test('should deregister event listeners on process shutdown signal', () => {
      const deregisterSelfUpdateStarting = vi.fn();
      const deregisterContainerAdded = vi.fn();
      const deregisterContainerUpdated = vi.fn();
      const deregisterContainerHealthTransition = vi.fn();
      const deregisterContainerRemoved = vi.fn();
      const deregisterUpdateOperationChanged = vi.fn();
      const deregisterAgentConnected = vi.fn();
      const deregisterAgentDisconnected = vi.fn();
      const deregisterAgentStatsChanged = vi.fn();

      mockRegisterSelfUpdateStarting.mockReturnValueOnce(deregisterSelfUpdateStarting);
      mockRegisterContainerAdded.mockReturnValueOnce(deregisterContainerAdded);
      mockRegisterContainerUpdated.mockReturnValueOnce(deregisterContainerUpdated);
      mockRegisterContainerHealthTransition.mockReturnValueOnce(
        deregisterContainerHealthTransition,
      );
      mockRegisterContainerRemoved.mockReturnValueOnce(deregisterContainerRemoved);
      mockRegisterUpdateOperationChanged.mockReturnValueOnce(deregisterUpdateOperationChanged);
      mockRegisterAgentConnected.mockReturnValueOnce(deregisterAgentConnected);
      mockRegisterAgentDisconnected.mockReturnValueOnce(deregisterAgentDisconnected);
      mockRegisterAgentStatsChanged.mockReturnValueOnce(deregisterAgentStatsChanged);

      sseRouter.init();
      process.emit('SIGTERM');

      expect(deregisterSelfUpdateStarting).toHaveBeenCalledTimes(1);
      expect(deregisterContainerAdded).toHaveBeenCalledTimes(1);
      expect(deregisterContainerUpdated).toHaveBeenCalledTimes(1);
      expect(deregisterContainerHealthTransition).toHaveBeenCalledTimes(1);
      expect(deregisterContainerRemoved).toHaveBeenCalledTimes(1);
      expect(deregisterUpdateOperationChanged).toHaveBeenCalledTimes(1);
      expect(deregisterAgentConnected).toHaveBeenCalledTimes(1);
      expect(deregisterAgentDisconnected).toHaveBeenCalledTimes(1);
      expect(deregisterAgentStatsChanged).toHaveBeenCalledTimes(1);
    });

    test('should register GET route on /', () => {
      sseRouter.init();
      expect(mockRouter.get).toHaveBeenCalledWith('/', expect.any(Function));
    });

    test('should register POST route for self-update acknowledgments', () => {
      sseRouter.init();
      expect(mockRouter.post).toHaveBeenCalledWith(
        '/self-update/:operationId/ack',
        expect.any(Function),
      );
    });

    test('should register self-update event handler', () => {
      sseRouter.init();
      expect(mockRegisterSelfUpdateStarting).toHaveBeenCalledWith(expect.any(Function));
    });

    test('should register container lifecycle event handlers', () => {
      sseRouter.init();
      expect(mockRegisterContainerAdded).toHaveBeenCalledWith(expect.any(Function));
      expect(mockRegisterContainerUpdated).toHaveBeenCalledWith(expect.any(Function));
      expect(mockRegisterContainerHealthTransition).toHaveBeenCalledWith(expect.any(Function), {
        id: 'sse',
        order: 1000,
      });
      expect(mockRegisterContainerRemoved).toHaveBeenCalledWith(expect.any(Function));
      expect(mockRegisterUpdateOperationChanged).toHaveBeenCalledWith(expect.any(Function));
    });

    test('should register agent connection lifecycle event handlers', () => {
      sseRouter.init();
      expect(mockRegisterAgentConnected).toHaveBeenCalledWith(expect.any(Function));
      expect(mockRegisterAgentDisconnected).toHaveBeenCalledWith(expect.any(Function));
    });
  });

  describe('eventsHandler', () => {
    test('should expose heartbeat interval constant', () => {
      expect(sseRouter._SSE_HEARTBEAT_INTERVAL_MS).toBe(15000);
    });

    test('should set correct SSE headers', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);

      expect(res.writeHead).toHaveBeenCalledWith(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
    });

    test('should send initial dd:connected event', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining('event: dd:connected\ndata: {"clientId":"'),
      );
      const connectedPayload = parseSseEventPayload(res, 'dd:connected');
      expect(connectedPayload).toEqual({
        clientId: expect.any(String),
        clientToken: expect.any(String),
      });
      expect(res.flushHeaders).toHaveBeenCalledTimes(1);
      expect(res.flush).toHaveBeenCalledTimes(1);
    });

    test('should add client to clients set', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);

      expect(sseRouter._clients.has(res)).toBe(true);
      expect(sseRouter._clients.size).toBe(1);
    });

    test('should log connection lifecycle with client ID and labeled source IP hash by default', () => {
      delete process.env.DD_SSE_DEBUG_LOG_IP;
      const handler = getHandler();
      const req = createSSERequest('203.0.113.10');
      const res = createSSEResponse();

      handler(req, res);
      const connectedPayload = parseSseEventPayload(res, 'dd:connected');

      expect(mockLoggerDebug).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(
            `^SSE client connected: client ID ${connectedPayload.clientId} from source IP hash h:[0-9a-f]{8} \\(1 total\\)$`,
          ),
        ),
      );
      expect(mockLoggerDebug).not.toHaveBeenCalledWith(expect.stringContaining('203.0.113.10'));

      req._listeners.close();

      expect(mockLoggerDebug).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(
            `^SSE client disconnected: client ID ${connectedPayload.clientId} from source IP hash h:[0-9a-f]{8} \\(0 total\\)$`,
          ),
        ),
      );
      expect(mockLoggerDebug).not.toHaveBeenCalledWith(expect.stringContaining('203.0.113.10'));
    });

    test('should log raw source IP and labeled client ID when DD_SSE_DEBUG_LOG_IP is enabled', () => {
      process.env.DD_SSE_DEBUG_LOG_IP = 'true';
      try {
        const handler = getHandler();
        const req = createSSERequest('203.0.113.10');
        const res = createSSEResponse();

        handler(req, res);
        const connectedPayload = parseSseEventPayload(res, 'dd:connected');

        expect(mockLoggerDebug).toHaveBeenCalledWith(
          `SSE client connected: client ID ${connectedPayload.clientId} from source IP 203.0.113.10 (1 total)`,
        );
        expect(mockLoggerDebug).not.toHaveBeenCalledWith(expect.stringMatching(/from h:[0-9a-f]+/));

        req._listeners.close();

        expect(mockLoggerDebug).toHaveBeenCalledWith(
          `SSE client disconnected: client ID ${connectedPayload.clientId} from source IP 203.0.113.10 (0 total)`,
        );
      } finally {
        delete process.env.DD_SSE_DEBUG_LOG_IP;
      }
    });

    test('should remove client on connection close', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);
      expect(sseRouter._clients.size).toBe(1);

      // Simulate client disconnect
      req._listeners.close();

      expect(sseRouter._clients.size).toBe(0);
      expect(sseRouter._clients.has(res)).toBe(false);
    });

    test('should register one-shot cleanup listeners for request and response teardown', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);

      expect(req.once).toHaveBeenCalledWith('close', expect.any(Function));
      expect(req.once).toHaveBeenCalledWith('aborted', expect.any(Function));
      expect(res.once).toHaveBeenCalledWith('close', expect.any(Function));
      expect(res.once).toHaveBeenCalledWith('error', expect.any(Function));
      expect(req.on).not.toHaveBeenCalledWith('close', expect.any(Function));
      expect(req.on).not.toHaveBeenCalledWith('aborted', expect.any(Function));
      expect(res.on).not.toHaveBeenCalledWith('close', expect.any(Function));
      expect(res.on).not.toHaveBeenCalledWith('error', expect.any(Function));
    });

    test('should remove client tracking on request abort', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);
      expect(sseRouter._clients.has(res)).toBe(true);
      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(true);
      expect(sseRouter._activeSseClientRegistry.sizeByToken()).toBe(1);
      expect(sseRouter._connectionsPerIp.get('127.0.0.1')).toBe(1);

      // Simulate abrupt client-side abort
      req._listeners.aborted();

      expect(sseRouter._clients.has(res)).toBe(false);
      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(false);
      expect(sseRouter._activeSseClientRegistry.sizeByToken()).toBe(0);
      expect(sseRouter._connectionsPerIp.has('127.0.0.1')).toBe(false);
    });

    test('should remove client tracking on response close', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);
      expect(sseRouter._clients.has(res)).toBe(true);

      // Simulate abrupt socket close on the response stream
      res._listeners.close();

      expect(sseRouter._clients.has(res)).toBe(false);
      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(false);
      expect(sseRouter._activeSseClientRegistry.sizeByToken()).toBe(0);
      expect(sseRouter._connectionsPerIp.has('127.0.0.1')).toBe(false);
    });

    test('should set up heartbeat interval', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);

      // Clear the initial write call
      res.write.mockClear();

      // Advance 15s to trigger heartbeat
      vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

      expect(res.write).toHaveBeenCalledWith('event: dd:heartbeat\ndata: {}\n\n');
    });

    test('should skip heartbeat writes while a client is backpressured and resume on drain', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);

      res.write.mockClear();
      res.write.mockImplementationOnce(() => false).mockImplementation(() => true);

      vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);
      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.once).toHaveBeenCalledWith('drain', expect.any(Function));

      vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);
      expect(res.write).toHaveBeenCalledTimes(1);

      res._listeners.drain();
      vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);
      expect(res.write).toHaveBeenCalledTimes(2);
    });

    test('should suppress all SSE writes while blocked and replay retained durable work on drain', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      res.write.mockClear();
      res.flush.mockClear();
      res.once.mockClear();
      res.write.mockImplementationOnce(() => false).mockImplementation(() => true);

      sseRouter._broadcastScanStarted('container-1');
      sseRouter._broadcastScanCompleted('container-1', 'success');
      sseRouter._broadcastWithId('dd:heartbeat', { tick: 1 });
      vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.once).toHaveBeenCalledTimes(1);
      expect(res.once).toHaveBeenCalledWith('drain', expect.any(Function));

      res._listeners.drain();

      expect(res.write).toHaveBeenCalledTimes(2);
      expect(res.write.mock.calls[1][0]).toContain('event: dd:scan-completed');
      expect(res.write.mock.calls.some(([chunk]) => chunk.includes('dd:heartbeat'))).toBe(false);

      sseRouter._broadcastScanStarted('container-2');
      expect(res.write).toHaveBeenCalledTimes(3);
    });

    test('should disconnect a blocked client when retained durable work exceeds the bound', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      res.write.mockClear();
      res.once.mockClear();
      res.write.mockReturnValueOnce(false);

      sseRouter._broadcastScanStarted('container-1');
      sseRouter._broadcastWithId('dd:oversized', { data: 'x'.repeat(1024 * 1024) });

      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.once).toHaveBeenCalledTimes(1);
      expect(res.off).toHaveBeenCalledWith('drain', expect.any(Function));
      expect(res.destroy).toHaveBeenCalledTimes(1);
      expect(sseRouter._clients.has(res)).toBe(false);
      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(false);
      expect(res._listeners.drain).toBeUndefined();
    });

    test('should fall back to ending an unregistered blocked response on overflow', () => {
      const res = createSSEResponse();
      delete res.destroy;
      res.write.mockReturnValueOnce(false);
      sseRouter._clients.add(res);

      sseRouter._broadcastScanStarted('container-1');
      sseRouter._broadcastWithId('dd:oversized', { data: 'x'.repeat(1024 * 1024) });

      expect(res.end).toHaveBeenCalledTimes(1);
      expect(sseRouter._clients.has(res)).toBe(false);
      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(false);
    });

    test('should remove registry state when pressure cleanup metadata is missing', () => {
      const handler = getHandler();
      const { req, res } = connectSseClient(handler);
      res.write.mockClear();
      res.write.mockReturnValueOnce(false);
      sseRouter._broadcastScanStarted('container-1');

      let pressureLookups = 0;
      const mapGetSpy = spyOnPressureStateLookup(res, (value) => {
        pressureLookups += 1;
        if (pressureLookups === 2) {
          return { ...value, cleanup: undefined };
        }
        if (pressureLookups === 3) {
          return undefined;
        }
        return value;
      });
      try {
        sseRouter._broadcastWithId('dd:oversized', { data: 'x'.repeat(1024 * 1024) });
      } finally {
        mapGetSpy.mockRestore();
      }

      expect(res.destroy).toHaveBeenCalledTimes(1);
      expect(sseRouter._clients.has(res)).toBe(false);
      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(false);

      req._listeners.close();
    });

    test('should not install a second drain handler when one is already present', () => {
      const handler = getHandler();
      const { req, res } = connectSseClient(handler);
      res.write.mockClear();
      res.once.mockClear();
      res.write.mockReturnValue(false);
      sseRouter._broadcastScanStarted('container-1');

      const mapGetSpy = spyOnPressureStateLookup(res, (value) => ({ ...value, blocked: false }));
      try {
        sseRouter._broadcastScanCompleted('container-1', 'success');
      } finally {
        mapGetSpy.mockRestore();
      }

      expect(res.once.mock.calls.filter(([event]) => event === 'drain')).toHaveLength(1);
      req._listeners.close();
    });

    test('should re-enter backpressure when a retained drain write is rejected', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      res.write.mockClear();
      res.once.mockClear();
      res.write
        .mockImplementationOnce(() => false)
        .mockImplementationOnce(() => false)
        .mockImplementation(() => true);

      sseRouter._broadcastScanStarted('container-1');
      sseRouter._broadcastScanCompleted('container-1', 'success');
      res._listeners.drain();

      expect(res.once.mock.calls.filter(([event]) => event === 'drain')).toHaveLength(2);
      expect(res._listeners.drain).toBeTypeOf('function');

      res._listeners.drain();
      sseRouter._broadcastScanStarted('container-2');
      expect(res.write).toHaveBeenCalledTimes(3);
    });

    test('should keep writing to normal clients when another client is blocked', () => {
      const handler = getHandler();
      const slow = connectSseClient(handler, '10.0.0.1').res;
      const normal = connectSseClient(handler, '10.0.0.2').res;
      slow.write.mockClear();
      normal.write.mockClear();
      slow.write.mockReturnValueOnce(false);

      sseRouter._broadcastScanStarted('container-1');
      sseRouter._broadcastScanCompleted('container-1', 'success');
      sseRouter._broadcastWithId('dd:heartbeat', { tick: 1 });

      expect(slow.write).toHaveBeenCalledTimes(1);
      expect(normal.write).toHaveBeenCalledTimes(3);
    });

    test('should make an already-queued drain callback inert after client cleanup', () => {
      const handler = getHandler();
      const { req, res } = connectSseClient(handler);
      res.write.mockClear();
      res.write.mockReturnValueOnce(false);

      sseRouter._broadcastScanStarted('container-1');
      sseRouter._broadcastScanCompleted('container-1', 'success');
      const queuedDrain = res._listeners.drain;

      req._listeners.close();

      expect(res.off).toHaveBeenCalledWith('drain', expect.any(Function));
      expect(res._listeners.drain).toBeUndefined();
      queuedDrain();
      expect(res.write).toHaveBeenCalledTimes(1);
    });

    test('should use one shared heartbeat interval and clear it when the last client disconnects', () => {
      const handler = getHandler();
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

      const firstClient = connectSseClient(handler, '10.0.0.1');
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);

      const secondClient = connectSseClient(handler, '10.0.0.2');
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);

      clearIntervalSpy.mockClear();

      firstClient.req._listeners.close();
      expect(clearIntervalSpy).not.toHaveBeenCalled();

      secondClient.req._listeners.close();
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    });

    test('should clear heartbeat interval on disconnect', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);
      res.write.mockClear();

      // Simulate disconnect
      req._listeners.close();

      // Advance time — no more heartbeats should fire
      vi.advanceTimersByTime(30000);
      expect(res.write).not.toHaveBeenCalled();
    });

    test('should periodically sweep stale client and pending ack map entries', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const activeClient = sseRouter._activeSseClientRegistry.getByResponse(res);

      expect(activeClient).toBeDefined();
      expect(sseRouter._activeSseClientRegistry.sizeByToken()).toBe(1);

      // Simulate orphaned entries that were not cleaned up by connection events.
      sseRouter._clients.delete(res);
      (activeClient as any).connectedAtMs = Date.now() - 60 * 60 * 1000;
      sseRouter._pendingSelfUpdateAcks.set('op-stale-sweep', {
        operationId: 'op-stale-sweep',
        requiresAck: true,
        ackTimeoutMs: 1000,
        clientsAtEmit: 1,
        eligibleClientTokens: [],
        ackedClientIds: new Set<string>(),
        resolved: false,
        createdAtMs: Date.now() - 60 * 60 * 1000,
      } as any);

      vi.advanceTimersByTime(31 * 60 * 1000);

      expect(sseRouter._activeSseClientRegistry.sizeByResponse()).toBe(0);
      expect(sseRouter._activeSseClientRegistry.sizeByToken()).toBe(0);
      expect(sseRouter._pendingSelfUpdateAcks.has('op-stale-sweep')).toBe(false);
    });

    test('should sweep stale entries by response index only', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const activeClient = sseRouter._activeSseClientRegistry.getByResponse(res);

      expect(activeClient).toBeDefined();
      expect(sseRouter._activeSseClientRegistry.sizeByTokenHash()).toBe(1);

      // Simulate map drift where only the token-hash map retained the client.
      // Sweep should only consider response-indexed clients.
      sseRouter._clients.delete(res);
      sseRouter._activeSseClientRegistry.simulateTokenHashOnlyDrift(res);
      (activeClient as any).connectedAtMs = Date.now() - 60 * 60 * 1000;

      sseRouter._sweepStaleSseState(Date.now());

      expect(sseRouter._activeSseClientRegistry.sizeByTokenHash()).toBe(1);
    });

    test('should drop stale client when response is writableEnded', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const activeClient = sseRouter._activeSseClientRegistry.getByResponse(res);
      (activeClient as any).connectedAtMs = Date.now() - 60 * 60 * 1000;
      (res as any).writableEnded = true;

      sseRouter._sweepStaleSseState(Date.now());

      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(false);
      expect(sseRouter._clients.has(res)).toBe(false);
    });

    test('should drop stale client when response is writableFinished', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const activeClient = sseRouter._activeSseClientRegistry.getByResponse(res);
      (activeClient as any).connectedAtMs = Date.now() - 60 * 60 * 1000;
      (res as any).writableFinished = true;

      sseRouter._sweepStaleSseState(Date.now());

      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(false);
    });

    test('should drop stale client when response is destroyed', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const activeClient = sseRouter._activeSseClientRegistry.getByResponse(res);
      (activeClient as any).connectedAtMs = Date.now() - 60 * 60 * 1000;
      (res as any).destroyed = true;

      sseRouter._sweepStaleSseState(Date.now());

      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(false);
    });

    test('should drop closed responses immediately regardless of entry age', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const activeClient = sseRouter._activeSseClientRegistry.getByResponse(res);

      (activeClient as any).connectedAtMs = Date.now() - 1000;
      (res as any).writableEnded = true;

      sseRouter._sweepStaleSseState(Date.now());

      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(false);
      expect(sseRouter._clients.has(res)).toBe(false);
    });

    test('should keep active open responses that are not stale', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const activeClient = sseRouter._activeSseClientRegistry.getByResponse(res);

      expect(activeClient).toBeDefined();
      (activeClient as any).connectedAtMs = Date.now() - 1000;

      sseRouter._sweepStaleSseState(Date.now());

      expect(sseRouter._activeSseClientRegistry.hasByResponse(res)).toBe(true);
      expect(sseRouter._clients.has(res)).toBe(true);
    });
  });

  describe('per-IP connection limits', () => {
    test('should reject connections exceeding the per-IP limit', () => {
      const handler = getHandler();
      const ip = '192.168.1.1';

      // Fill up to the limit
      for (let i = 0; i < sseRouter._MAX_CONNECTIONS_PER_IP; i++) {
        const req = createSSERequest(ip);
        const res = createSSEResponse();
        handler(req, res);
      }

      // Next connection from the same IP should be rejected
      const rejectedReq = createSSERequest(ip);
      const rejectedRes = {
        ...createSSEResponse(),
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      };
      handler(rejectedReq, rejectedRes);

      expect(rejectedRes.status).toHaveBeenCalledWith(429);
      expect(rejectedRes.json).toHaveBeenCalledWith({
        error: 'Too many SSE connections',
        code: 'rate-limited',
      });
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.stringMatching(
          /^SSE per-IP connection limit reached for source IP hash h:[0-9a-f]{8} \(10\)$/,
        ),
      );
      expect(mockLoggerWarn).not.toHaveBeenCalledWith(expect.stringContaining(ip));
    });

    test('should count IPv6 clients in the same /64 against one per-IP limit', () => {
      const handler = getHandler();

      for (let i = 0; i < sseRouter._MAX_CONNECTIONS_PER_IP; i++) {
        handler(createSSERequest(`2001:db8:abcd:12::${i + 1}`), createSSEResponse());
      }

      const rejectedRes = {
        ...createSSEResponse(),
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      };
      handler(createSSERequest('2001:db8:abcd:12:ffff::9'), rejectedRes);

      expect(rejectedRes.status).toHaveBeenCalledWith(429);
    });

    test('should log raw source IP in rate-limit warning when DD_SSE_DEBUG_LOG_IP is enabled', () => {
      process.env.DD_SSE_DEBUG_LOG_IP = 'true';
      try {
        const handler = getHandler();
        const ip = '192.168.1.2';

        for (let i = 0; i < sseRouter._MAX_CONNECTIONS_PER_IP; i++) {
          handler(createSSERequest(ip), createSSEResponse());
        }

        const rejectedReq = createSSERequest(ip);
        const rejectedRes = {
          ...createSSEResponse(),
          status: vi.fn().mockReturnThis(),
          json: vi.fn(),
        };
        handler(rejectedReq, rejectedRes);

        expect(mockLoggerWarn).toHaveBeenCalledWith(
          'SSE per-IP connection limit reached for source IP 192.168.1.2 (10)',
        );
      } finally {
        delete process.env.DD_SSE_DEBUG_LOG_IP;
      }
    });

    test('should allow connections from different IPs independently', () => {
      const handler = getHandler();

      // Fill up one IP
      for (let i = 0; i < sseRouter._MAX_CONNECTIONS_PER_IP; i++) {
        handler(createSSERequest('10.0.0.1'), createSSEResponse());
      }

      // Another IP should still be allowed
      const req = createSSERequest('10.0.0.2');
      const res = createSSEResponse();
      handler(req, res);

      expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    });

    test('should decrement counter when client disconnects', () => {
      const handler = getHandler();
      const ip = '192.168.1.1';
      const req = createSSERequest(ip);
      const res = createSSEResponse();

      handler(req, res);
      expect(sseRouter._connectionsPerIp.get(ip)).toBe(1);
      expect(sseRouter._connectionsPerSession.get(`session-${ip}`)).toBe(1);

      // Simulate disconnect
      req._listeners.close();
      expect(sseRouter._connectionsPerIp.has(ip)).toBe(false);
      expect(sseRouter._connectionsPerSession.has(`session-${ip}`)).toBe(false);
    });

    test('should use unknown key when request ip is missing', () => {
      const handler = getHandler();
      const req = createSSERequest(null);
      const res = createSSEResponse();

      handler(req, res);

      expect(sseRouter._connectionsPerIp.get('unknown')).toBe(1);
      req._listeners.close();
    });

    test('should fallback session tracking key to ip when sessionID is missing', () => {
      const handler = getHandler();
      const req = createSSERequest('203.0.113.1', '');
      const res = createSSEResponse();

      handler(req, res);

      expect(sseRouter._connectionsPerSession.get('ip:203.0.113.1')).toBe(1);
      req._listeners.close();
    });

    test('should safely close when ip counter has already been removed', () => {
      const handler = getHandler();
      const ip = '192.168.1.1';
      const req = createSSERequest(ip);
      const res = createSSEResponse();

      handler(req, res);
      sseRouter._connectionsPerIp.delete(ip);

      expect(() => req._listeners.close()).not.toThrow();
      expect(sseRouter._connectionsPerIp.has(ip)).toBe(false);
    });

    test('should make cleanup idempotent when close is emitted multiple times', () => {
      const handler = getHandler();
      const req = createSSERequest('192.168.2.5');
      const res = createSSEResponse();

      handler(req, res);
      const closeHandler = req._listeners.close;

      expect(() => {
        closeHandler();
        closeHandler();
      }).not.toThrow();
      expect(sseRouter._connectionsPerIp.has('192.168.2.5')).toBe(false);
    });

    test('should decrement per-IP counter exactly once when both req.close and req.aborted fire on the same connection (#386)', () => {
      // Regression: double-teardown (req.close + req.aborted) must only decrement
      // the per-IP connection counter once, not twice (which would underflow / go negative).
      const handler = getHandler();
      const ip = '10.10.10.10';
      const req = createSSERequest(ip);
      const res = createSSEResponse();

      handler(req, res);
      expect(sseRouter._connectionsPerIp.get(ip)).toBe(1);

      // Fire close — first teardown path (one-shot listener consumes itself)
      req._listeners.close();
      // Counter must be decremented to 0 / removed after the first event
      expect(sseRouter._connectionsPerIp.has(ip)).toBe(false);

      // Fire aborted — second teardown path on the same connection.
      // Because listeners are registered with `once`, the handler no longer exists
      // and the counter must NOT underflow (go below 0 or be re-decremented).
      expect(() => req._listeners.aborted?.()).not.toThrow();
      // Counter must remain absent (not underflow to a negative number)
      expect(sseRouter._connectionsPerIp.has(ip)).toBe(false);
    });

    test('should remove client from set when registry entry is already gone', () => {
      const handler = getHandler();
      const req = createSSERequest('198.51.100.9');
      const res = createSSEResponse();

      handler(req, res);
      expect(sseRouter._clients.has(res)).toBe(true);

      // Simulate inconsistent state where the registry no longer has this response.
      sseRouter._activeSseClientRegistry.clear();
      req._listeners.close();

      expect(sseRouter._clients.has(res)).toBe(false);
      expect(sseRouter._connectionsPerIp.has('198.51.100.9')).toBe(false);
    });

    test('should allow new connection after disconnect frees a slot', () => {
      const handler = getHandler();
      const ip = '192.168.1.1';
      const requests = [];

      // Fill up to the limit
      for (let i = 0; i < sseRouter._MAX_CONNECTIONS_PER_IP; i++) {
        const req = createSSERequest(ip);
        const res = createSSEResponse();
        handler(req, res);
        requests.push(req);
      }

      // Disconnect one
      requests[0]._listeners.close();

      // New connection should now be accepted
      const newReq = createSSERequest(ip);
      const newRes = createSSEResponse();
      handler(newReq, newRes);

      expect(newRes.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    });

    test('should enforce session limit even when request ip changes', () => {
      const handler = getHandler();
      const sessionID = 'shared-session';

      for (let i = 0; i < sseRouter._MAX_CONNECTIONS_PER_SESSION; i++) {
        handler(createSSERequest(`10.0.0.${i + 1}`, sessionID), createSSEResponse());
      }

      const rejectedRes = {
        ...createSSEResponse(),
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      };
      handler(createSSERequest('203.0.113.11', sessionID), rejectedRes);

      expect(rejectedRes.status).toHaveBeenCalledWith(429);
      expect(rejectedRes.json).toHaveBeenCalledWith({
        error: 'Too many SSE connections',
        code: 'rate-limited',
      });
    });
  });

  describe('global connection limit', () => {
    afterEach(() => {
      delete process.env.DD_SSE_MAX_CLIENTS;
    });

    test('should reject connections when global limit is reached', () => {
      process.env.DD_SSE_MAX_CLIENTS = '2';
      const handler = getHandler();

      // Fill up to the global limit using distinct IPs and sessions
      connectSseClient(handler, '10.0.0.1');
      connectSseClient(handler, '10.0.0.2');

      // Third connection should be rejected regardless of IP/session
      const rejectedRes = {
        ...createSSEResponse(),
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      };
      handler(createSSERequest('10.0.0.3'), rejectedRes);

      expect(rejectedRes.status).toHaveBeenCalledWith(429);
      expect(rejectedRes.json).toHaveBeenCalledWith({
        error: 'Too many SSE connections',
        code: 'rate-limited',
      });
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.stringMatching(/^SSE global connection limit reached \(\d+\)$/),
      );
    });

    test('should allow connections when global limit is not reached', () => {
      process.env.DD_SSE_MAX_CLIENTS = '5';
      const handler = getHandler();

      connectSseClient(handler, '10.0.0.1');
      connectSseClient(handler, '10.0.0.2');

      const res = createSSEResponse();
      handler(createSSERequest('10.0.0.3'), res);

      expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    });

    test('should use default global limit of 500 when DD_SSE_MAX_CLIENTS is not set', () => {
      delete process.env.DD_SSE_MAX_CLIENTS;
      expect(sseRouter._getMaxClientsGlobal()).toBe(500);
    });

    test('should use DD_SSE_MAX_CLIENTS when set to a valid integer', () => {
      process.env.DD_SSE_MAX_CLIENTS = '100';
      expect(sseRouter._getMaxClientsGlobal()).toBe(100);
    });

    test('should fall back to default 500 when DD_SSE_MAX_CLIENTS is not a valid integer', () => {
      process.env.DD_SSE_MAX_CLIENTS = 'notanumber';
      expect(sseRouter._getMaxClientsGlobal()).toBe(500);
    });

    test('should fall back to default 500 when DD_SSE_MAX_CLIENTS is zero', () => {
      process.env.DD_SSE_MAX_CLIENTS = '0';
      expect(sseRouter._getMaxClientsGlobal()).toBe(500);
    });

    test('should fall back to default 500 when DD_SSE_MAX_CLIENTS is negative', () => {
      process.env.DD_SSE_MAX_CLIENTS = '-1';
      expect(sseRouter._getMaxClientsGlobal()).toBe(500);
    });
  });

  describe('event IDs and buffering', () => {
    test('buffered event gets id: line with bootId prefix', () => {
      const res = createSSEResponse();
      sseRouter._clients.add(res);

      sseRouter._broadcastScanStarted('container-1');

      const calls = res.write.mock.calls.map(([v]) => v);
      const eventCall = calls.find((v) => v.includes('dd:scan-started'));
      expect(eventCall).toBeDefined();
      expect(eventCall).toMatch(/^id: test-boot-id:1\nevent: dd:scan-started\ndata: /);
    });

    test('heartbeat does not get an id: line', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      res.write.mockClear();

      vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

      const heartbeatCall = res.write.mock.calls.find(([v]) => v.includes('dd:heartbeat'));
      expect(heartbeatCall).toBeDefined();
      expect(heartbeatCall[0]).toBe('event: dd:heartbeat\ndata: {}\n\n');
      expect(heartbeatCall[0]).not.toMatch(/^id:/);
    });

    test('per-client dd:connected does not get an id: line', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);

      const connectedCall = res.write.mock.calls.find(([v]) => v.includes('dd:connected'));
      expect(connectedCall).toBeDefined();
      expect(connectedCall[0]).toMatch(/^event: dd:connected\n/);
      expect(connectedCall[0]).not.toMatch(/^id:/);
    });

    test('broadcast counter increments consecutively across event types', () => {
      const res = createSSEResponse();
      sseRouter._clients.add(res);

      sseRouter._broadcastScanStarted('container-1');
      sseRouter._broadcastScanCompleted('container-1', 'success');

      const writes = res.write.mock.calls.map(([v]) => v);
      const scanStarted = writes.find((v) => v.includes('dd:scan-started'));
      const scanCompleted = writes.find((v) => v.includes('dd:scan-completed'));

      expect(scanStarted).toMatch(/^id: test-boot-id:1\n/);
      expect(scanCompleted).toMatch(/^id: test-boot-id:2\n/);
    });

    test('buffered events are pushed to the ring buffer', () => {
      const res = createSSEResponse();
      sseRouter._clients.add(res);

      sseRouter._broadcastScanStarted('container-42');

      expect(mockSseEventBuffer.push).toHaveBeenCalledWith(
        'test-boot-id:1',
        'dd:scan-started',
        { containerId: 'container-42' },
        expect.any(Number),
      );
    });

    test('broadcastWithId with ephemeral event name writes directly without id or buffer', () => {
      const res = createSSEResponse();
      sseRouter._clients.add(res);

      sseRouter._broadcastWithId('dd:heartbeat', { tick: 1 });

      const writes = res.write.mock.calls.map(([v]) => v);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toBe('event: dd:heartbeat\ndata: {"tick":1}\n\n');
      expect(writes[0]).not.toMatch(/^id:/);
      expect(mockSseEventBuffer.push).not.toHaveBeenCalled();
    });

    test('broadcastWithId with ephemeral event and null payload serializes as {}', () => {
      const res = createSSEResponse();
      sseRouter._clients.add(res);

      sseRouter._broadcastWithId('dd:heartbeat', null);

      const writes = res.write.mock.calls.map(([v]) => v);
      expect(writes[0]).toBe('event: dd:heartbeat\ndata: {}\n\n');
    });
  });

  describe('Last-Event-ID replay', () => {
    test('reconnect with valid Last-Event-ID replays buffered events then sends dd:connected', () => {
      const handler = getHandler();
      const req = createSSERequest();
      req.headers = {
        'last-event-id': 'test-boot-id:3',
      };

      const replayEvents = [
        {
          id: 'test-boot-id:4',
          event: 'dd:scan-started',
          data: { containerId: 'c1' },
          timestamp: Date.now(),
        },
        {
          id: 'test-boot-id:5',
          event: 'dd:container-updated',
          data: { id: 'c1' },
          timestamp: Date.now(),
        },
      ];
      mockSseEventBuffer.replaySince.mockReturnValueOnce({ kind: 'replay', events: replayEvents });

      const res = createSSEResponse();
      handler(req, res);

      const writes = res.write.mock.calls.map(([v]) => v);

      // The replayed events must appear before dd:connected
      const replayIdx4 = writes.findIndex((v) => v.includes('test-boot-id:4'));
      const replayIdx5 = writes.findIndex((v) => v.includes('test-boot-id:5'));
      const connectedIdx = writes.findIndex((v) => v.includes('dd:connected'));

      expect(replayIdx4).toBeGreaterThanOrEqual(0);
      expect(replayIdx5).toBeGreaterThan(replayIdx4);
      expect(connectedIdx).toBeGreaterThan(replayIdx5);

      expect(writes[replayIdx4]).toBe(
        'id: test-boot-id:4\nevent: dd:scan-started\ndata: {"containerId":"c1"}\n\n',
      );
    });

    test('replay and connected handshake share the response pressure state', () => {
      const handler = getHandler();
      const req = createSSERequest();
      req.headers = { 'last-event-id': 'test-boot-id:3' };
      mockSseEventBuffer.replaySince.mockReturnValueOnce({
        kind: 'replay',
        events: [
          {
            id: 'test-boot-id:4',
            event: 'dd:scan-started',
            data: { containerId: 'c1' },
            timestamp: Date.now(),
          },
          {
            id: 'test-boot-id:5',
            event: 'dd:scan-completed',
            data: { containerId: 'c1' },
            timestamp: Date.now(),
          },
        ],
      });
      const res = createSSEResponse();
      res.write.mockReturnValueOnce(false).mockReturnValue(true);

      handler(req, res);

      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.once.mock.calls.filter(([event]) => event === 'drain')).toHaveLength(1);

      res._listeners.drain();

      expect(res.write).toHaveBeenCalledTimes(3);
      expect(res.write.mock.calls[1][0]).toContain('test-boot-id:5');
      expect(res.write.mock.calls[2][0]).toContain('event: dd:connected');
    });

    test('stops replay immediately when the response disconnects during a replay write', () => {
      const handler = getHandler();
      const req = createSSERequest();
      req.headers = { 'last-event-id': 'test-boot-id:3' };
      mockSseEventBuffer.replaySince.mockReturnValueOnce({
        kind: 'replay',
        events: [
          {
            id: 'test-boot-id:4',
            event: 'dd:scan-started',
            data: { containerId: 'c1' },
            timestamp: Date.now(),
          },
        ],
      });
      const res = createSSEResponse();
      res.write.mockImplementationOnce(() => {
        req._listeners.close();
        return true;
      });

      handler(req, res);

      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.write.mock.calls[0][0]).toContain('test-boot-id:4');
      expect(sseRouter._clients.has(res)).toBe(false);
    });

    test('stops before the handshake when a resync write disconnects the response', () => {
      const handler = getHandler();
      const req = createSSERequest();
      req.headers = { 'last-event-id': 'old-boot-id:99' };
      mockSseEventBuffer.replaySince.mockReturnValueOnce({
        kind: 'resync-required',
        events: [],
      });
      const res = createSSEResponse();
      res.write.mockImplementationOnce(() => {
        req._listeners.close();
        return true;
      });

      handler(req, res);

      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.write.mock.calls[0][0]).toContain('dd:resync-required');
      expect(sseRouter._clients.has(res)).toBe(false);
    });

    test('does not retain a response disconnected during its connected handshake', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();
      res.write.mockImplementationOnce(() => {
        req._listeners.close();
        return true;
      });

      handler(req, res);

      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.write.mock.calls[0][0]).toContain('dd:connected');
      expect(sseRouter._clients.has(res)).toBe(false);
    });

    test('reconnect with no Last-Event-ID behaves exactly as today (no replay)', () => {
      const handler = getHandler();
      const req = createSSERequest();
      const res = createSSEResponse();

      handler(req, res);

      expect(mockSseEventBuffer.replaySince).not.toHaveBeenCalled();
      // Should still get dd:connected
      const connectedCall = res.write.mock.calls.find(([v]) => v.includes('dd:connected'));
      expect(connectedCall).toBeDefined();
    });

    test('reconnect with Last-Event-ID from different bootId emits dd:resync-required with boot-mismatch', () => {
      const handler = getHandler();
      const req = createSSERequest();
      req.headers = { 'last-event-id': 'old-boot-id:99' };

      mockSseEventBuffer.replaySince.mockReturnValueOnce({
        kind: 'resync-required',
        events: [],
      });

      const res = createSSEResponse();
      handler(req, res);

      const writes = res.write.mock.calls.map(([v]) => v);
      const resyncCall = writes.find((v) => v.includes('dd:resync-required'));
      expect(resyncCall).toBeDefined();
      expect(resyncCall).toContain('"reason":"boot-mismatch"');
      expect(resyncCall).toMatch(/^id: test-boot-id:1\n/);

      // dd:connected still sent after resync signal
      const connectedCall = writes.find((v) => v.includes('dd:connected'));
      expect(connectedCall).toBeDefined();
    });

    test('reconnect with evicted Last-Event-ID emits dd:resync-required with buffer-evicted', () => {
      const handler = getHandler();
      const req = createSSERequest();
      // Same bootId but old counter — buffer evicted it
      req.headers = { 'last-event-id': 'test-boot-id:1' };

      mockSseEventBuffer.replaySince.mockReturnValueOnce({
        kind: 'resync-required',
        events: [],
      });

      const res = createSSEResponse();
      handler(req, res);

      const writes = res.write.mock.calls.map(([v]) => v);
      const resyncCall = writes.find((v) => v.includes('dd:resync-required'));
      expect(resyncCall).toBeDefined();
      expect(resyncCall).toContain('"reason":"buffer-evicted"');
    });

    test('replay with empty events list does not flush before dd:connected', () => {
      const handler = getHandler();
      const req = createSSERequest();
      req.headers = { 'last-event-id': 'test-boot-id:5' };

      mockSseEventBuffer.replaySince.mockReturnValueOnce({ kind: 'replay', events: [] });

      const res = createSSEResponse();
      handler(req, res);

      // Should not have written any replay events, but dd:connected must be present
      const writes = res.write.mock.calls.map(([v]) => v);
      const connectedCall = writes.find((v) => v.includes('dd:connected'));
      expect(connectedCall).toBeDefined();
      // Only the dd:connected flush fires (empty replay list skips the extra flush)
      expect(res.flush).toHaveBeenCalledTimes(1);
    });
  });

  describe('broadcastSelfUpdate', () => {
    test('should send dd:self-update to all connected clients', () => {
      const handler = getHandler();
      const { res: res1 } = connectSseClient(handler, '10.0.0.1');
      const { res: res2 } = connectSseClient(handler, '10.0.0.2');

      sseRouter._broadcastSelfUpdate({
        opId: 'op-1',
      });

      expect(res1.write).toHaveBeenCalledWith(
        expect.stringContaining('\nevent: dd:self-update\ndata: '),
      );
      expect(res2.write).toHaveBeenCalledWith(
        expect.stringContaining('\nevent: dd:self-update\ndata: '),
      );
    });

    test('should handle empty client set', () => {
      // No clients connected — should not throw
      expect(() => sseRouter._broadcastSelfUpdate({ opId: 'op-2' })).not.toThrow();
    });

    test('should be triggered when self-update event fires', async () => {
      const handler = getHandler();
      // The registerSelfUpdateStarting callback should call broadcastSelfUpdate
      const registeredCallback = mockRegisterSelfUpdateStarting.mock.calls.at(-1)[0];

      const { res } = connectSseClient(handler);

      await registeredCallback({ opId: 'op-3' });

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining('\nevent: dd:self-update\ndata: '),
      );
    });

    test('should wait for ack when requiresAck is true', async () => {
      const handler = getHandler();
      const { clientId, clientToken } = connectSseClient(handler);

      const broadcastPromise = sseRouter._broadcastSelfUpdate({
        opId: 'op-ack-1',
        requiresAck: true,
        ackTimeoutMs: 1000,
      });

      expect(sseRouter._pendingSelfUpdateAcks.has('op-ack-1')).toBe(true);

      const ackHandler = getAckHandler();
      const req = {
        params: { operationId: 'op-ack-1' },
        body: { clientId, clientToken },
      };
      const jsonRes = createJsonResponse();
      ackHandler(req, jsonRes);

      await broadcastPromise;

      expect(jsonRes.status).toHaveBeenCalledWith(202);
      expect(jsonRes.json).toHaveBeenCalledWith({
        status: 'accepted',
        operationId: 'op-ack-1',
        ackedClients: 1,
        clientsAtEmit: 1,
      });
      expect(sseRouter._pendingSelfUpdateAcks.has('op-ack-1')).toBe(false);
    });

    test('should unblock on ack timeout', async () => {
      const handler = getHandler();
      connectSseClient(handler);

      const broadcastPromise = sseRouter._broadcastSelfUpdate({
        opId: 'op-ack-timeout',
        requiresAck: true,
        ackTimeoutMs: 500,
      });
      expect(sseRouter._pendingSelfUpdateAcks.has('op-ack-timeout')).toBe(true);

      vi.advanceTimersByTime(500);
      await broadcastPromise;

      expect(sseRouter._pendingSelfUpdateAcks.has('op-ack-timeout')).toBe(false);
    });

    test('should reject fabricated ACK client credentials and keep pending ACK active', async () => {
      const handler = getHandler();
      connectSseClient(handler);

      const broadcastPromise = sseRouter._broadcastSelfUpdate({
        opId: 'op-ack-invalid',
        requiresAck: true,
        ackTimeoutMs: 1000,
      });
      expect(sseRouter._pendingSelfUpdateAcks.has('op-ack-invalid')).toBe(true);

      const ackHandler = getAckHandler();
      const req = {
        params: { operationId: 'op-ack-invalid' },
        body: { clientId: 'fabricated-client', clientToken: 'fabricated-token' },
      };
      const jsonRes = createJsonResponse();
      ackHandler(req, jsonRes);

      expect(jsonRes.status).toHaveBeenCalledWith(403);
      expect(jsonRes.json).toHaveBeenCalledWith({
        status: 'rejected',
        operationId: 'op-ack-invalid',
        reason: 'invalid-or-expired-client-token',
        code: 'forbidden',
      });
      expect(sseRouter._pendingSelfUpdateAcks.has('op-ack-invalid')).toBe(true);

      vi.advanceTimersByTime(1000);
      await broadcastPromise;
      expect(sseRouter._pendingSelfUpdateAcks.has('op-ack-invalid')).toBe(false);
    });
  });

  describe('acknowledgeSelfUpdate', () => {
    test('should avoid rehashing each eligible token during ACK lookup', () => {
      const handler = getHandler();
      const connectedClients = Array.from({ length: 25 }, (_, index) =>
        connectSseClient(handler, `10.1.0.${index + 1}`),
      );
      const targetClient = connectedClients[connectedClients.length - 1];
      const eligibleClientTokens = connectedClients.map((client) => client.clientToken);

      sseRouter._pendingSelfUpdateAcks.set('op-efficient-lookup', {
        operationId: 'op-efficient-lookup',
        requiresAck: true,
        ackTimeoutMs: 1000,
        createdAtMs: Date.now(),
        clientsAtEmit: connectedClients.length,
        eligibleClientTokens: hashClientTokens(eligibleClientTokens),
        ackedClientIds: new Set<string>(),
        resolved: false,
      });
      const ackHandler = getAckHandler();
      const req = {
        params: { operationId: 'op-efficient-lookup' },
        body: { clientId: targetClient.clientId, clientToken: targetClient.clientToken },
      };
      const jsonRes = createJsonResponse();

      mockCreateHash.mockClear();
      ackHandler(req, jsonRes);

      expect(jsonRes.status).toHaveBeenCalledWith(202);
      expect(mockCreateHash).toHaveBeenCalledTimes(2);
    });

    test('should use timing-safe comparison for client tokens', () => {
      const handler = getHandler();
      const { clientId, clientToken } = connectSseClient(handler);
      sseRouter._pendingSelfUpdateAcks.set('op-timing-safe', {
        operationId: 'op-timing-safe',
        requiresAck: true,
        ackTimeoutMs: 1000,
        createdAtMs: Date.now(),
        clientsAtEmit: 1,
        eligibleClientTokens: hashClientTokens(['different-token']),
        ackedClientIds: new Set<string>(),
        resolved: false,
      });
      const ackHandler = getAckHandler();
      const req = {
        params: { operationId: 'op-timing-safe' },
        body: { clientId, clientToken },
      };
      const jsonRes = createJsonResponse();

      ackHandler(req, jsonRes);

      expect(jsonRes.status).toHaveBeenCalledWith(403);
      expect(jsonRes.json).toHaveBeenCalledWith({
        status: 'rejected',
        operationId: 'op-timing-safe',
        reason: 'client-not-bound-to-operation',
        code: 'forbidden',
      });
      expect(mockTimingSafeEqual).toHaveBeenCalled();
    });

    test('should return ignored for unknown operation', () => {
      const ackHandler = getAckHandler();
      const req = {
        params: { operationId: 'unknown-op' },
        body: { clientId: 'client-1', clientToken: 'token-1' },
      };
      const jsonRes = createJsonResponse();

      ackHandler(req, jsonRes);

      expect(jsonRes.status).toHaveBeenCalledWith(202);
      expect(jsonRes.json).toHaveBeenCalledWith({
        status: 'ignored',
        operationId: 'unknown-op',
        reason: 'no-pending-ack',
      });
    });

    test('should validate missing clientId', () => {
      const ackHandler = getAckHandler();
      const req = {
        params: { operationId: 'op-1' },
        body: {},
      };
      const jsonRes = createJsonResponse();

      ackHandler(req, jsonRes);

      expect(jsonRes.status).toHaveBeenCalledWith(400);
      expect(jsonRes.json).toHaveBeenCalledWith({
        error: 'clientId is required',
        code: 'bad-request',
      });
    });

    test('should validate missing clientToken', () => {
      const ackHandler = getAckHandler();
      const req = {
        params: { operationId: 'op-1' },
        body: { clientId: 'client-1' },
      };
      const jsonRes = createJsonResponse();

      ackHandler(req, jsonRes);

      expect(jsonRes.status).toHaveBeenCalledWith(400);
      expect(jsonRes.json).toHaveBeenCalledWith({
        error: 'clientToken is required',
        code: 'bad-request',
      });
    });

    test('should reject ACK from unknown client token', () => {
      const handler = getHandler();
      const { clientId } = connectSseClient(handler);
      sseRouter._pendingSelfUpdateAcks.set('op-unknown-client', {
        operationId: 'op-unknown-client',
        requiresAck: true,
        ackTimeoutMs: 1000,
        createdAtMs: Date.now(),
        clientsAtEmit: 1,
        eligibleClientTokens: hashClientTokens(['known-token']),
        ackedClientIds: new Set<string>(),
        resolved: false,
      });
      const ackHandler = getAckHandler();
      const req = {
        params: { operationId: 'op-unknown-client' },
        body: { clientId, clientToken: 'unknown-token' },
      };
      const jsonRes = createJsonResponse();

      ackHandler(req, jsonRes);

      expect(jsonRes.status).toHaveBeenCalledWith(403);
      expect(jsonRes.json).toHaveBeenCalledWith({
        status: 'rejected',
        operationId: 'op-unknown-client',
        reason: 'invalid-or-expired-client-token',
        code: 'forbidden',
      });
      expect(sseRouter._pendingSelfUpdateAcks.has('op-unknown-client')).toBe(true);
    });

    test('should perform a timing-safe compare even when client token is unknown', () => {
      const handler = getHandler();
      const { clientId } = connectSseClient(handler);
      sseRouter._pendingSelfUpdateAcks.set('op-constant-time', {
        operationId: 'op-constant-time',
        requiresAck: true,
        ackTimeoutMs: 1000,
        createdAtMs: Date.now(),
        clientsAtEmit: 1,
        eligibleClientTokens: hashClientTokens(['known-token']),
        ackedClientIds: new Set<string>(),
        resolved: false,
      });
      const ackHandler = getAckHandler();
      const req = {
        params: { operationId: 'op-constant-time' },
        body: { clientId, clientToken: 'unknown-token' },
      };
      const jsonRes = createJsonResponse();

      ackHandler(req, jsonRes);

      expect(mockTimingSafeEqual).toHaveBeenCalledTimes(1);
      expect(jsonRes.status).toHaveBeenCalledWith(403);
      expect(jsonRes.json).toHaveBeenCalledWith({
        status: 'rejected',
        operationId: 'op-constant-time',
        reason: 'invalid-or-expired-client-token',
        code: 'forbidden',
      });
    });
  });

  describe('broadcastScanStarted', () => {
    test('serializes correlated cumulative bulk progress in replayable completion events', () => {
      const res = createSSEResponse();
      sseRouter._clients.add(res);
      const progress = { requestId: 'a'.repeat(32), completedCount: 501, scheduledCount: 1200 };
      sseRouter._broadcastScanCompleted('c501', 'passed', 'cycle-1', progress);
      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining(
          JSON.stringify({
            containerId: 'c501',
            status: 'passed',
            cycleId: 'cycle-1',
            ...progress,
          }),
        ),
      );
      expect(res.write.mock.calls[0][0]).toContain('id: ');
    });

    test('includes optional bulk cycle identity in replayable scan events', () => {
      const res = createSSEResponse();
      sseRouter._clients.add(res);
      sseRouter._broadcastScanStarted('container-1', 'cycle-1');
      sseRouter._broadcastScanCompleted('container-1', 'passed', 'cycle-1');
      const writes = res.write.mock.calls.map(([value]) => String(value));
      expect(writes.filter((value) => value.includes('"cycleId":"cycle-1"'))).toHaveLength(2);
      expect(writes.every((value) => value.includes('id: '))).toBe(true);
    });

    test('should send dd:scan-started to all connected clients', () => {
      const res1 = createSSEResponse();
      const res2 = createSSEResponse();
      sseRouter._clients.add(res1);
      sseRouter._clients.add(res2);

      sseRouter._broadcastScanStarted('container-1');

      expect(res1.write).toHaveBeenCalledWith(
        expect.stringContaining('event: dd:scan-started\ndata: {"containerId":"container-1"}'),
      );
      expect(res2.write).toHaveBeenCalledWith(
        expect.stringContaining('event: dd:scan-started\ndata: {"containerId":"container-1"}'),
      );
    });

    test('should handle empty client set', () => {
      expect(() => sseRouter._broadcastScanStarted('container-1')).not.toThrow();
    });
  });

  describe('broadcastScanCompleted', () => {
    test('should send dd:scan-completed to all connected clients', () => {
      const res1 = createSSEResponse();
      const res2 = createSSEResponse();
      sseRouter._clients.add(res1);
      sseRouter._clients.add(res2);

      sseRouter._broadcastScanCompleted('container-1', 'success');

      expect(res1.write).toHaveBeenCalledWith(
        expect.stringContaining(
          'event: dd:scan-completed\ndata: {"containerId":"container-1","status":"success"}',
        ),
      );
      expect(res2.write).toHaveBeenCalledWith(
        expect.stringContaining(
          'event: dd:scan-completed\ndata: {"containerId":"container-1","status":"success"}',
        ),
      );
    });

    test('should handle empty client set', () => {
      expect(() => sseRouter._broadcastScanCompleted('container-1', 'error')).not.toThrow();
    });

    test('should include error status', () => {
      const res = createSSEResponse();
      sseRouter._clients.add(res);

      sseRouter._broadcastScanCompleted('container-1', 'error');

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining(
          'event: dd:scan-completed\ndata: {"containerId":"container-1","status":"error"}',
        ),
      );
    });
  });

  describe('container lifecycle broadcasts', () => {
    test('should broadcast dd:container-added when container-added event fires', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const onContainerAdded = mockRegisterContainerAdded.mock.calls.at(-1)[0];

      onContainerAdded({ id: 'container-1', name: 'nginx' });

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining(
          'event: dd:container-added\ndata: {"id":"container-1","name":"nginx"}',
        ),
      );
    });

    test('should broadcast dd:container-updated when container-updated event fires', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const onContainerUpdated = mockRegisterContainerUpdated.mock.calls.at(-1)[0];

      onContainerUpdated({ id: 'container-1', name: 'nginx' });

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining(
          'event: dd:container-updated\ndata: {"id":"container-1","name":"nginx"}',
        ),
      );
    });

    describe('transient scanning state', () => {
      beforeEach(() => {
        _resetContainerScanStateForTesting();
        mockGetContainerRaw.mockReset();
      });

      function containerUpdatedFrames(res: { write: { mock: { calls: unknown[][] } } }) {
        return res.write.mock.calls
          .map((call) => String(call[0]))
          .filter((frame) => frame.includes('event: dd:container-updated'));
      }

      test('announces scanning on dd:container-updated when a scan starts and clears it when it ends', () => {
        mockGetContainerRaw.mockReturnValue({ id: 'container-1', name: 'nginx' });
        const handler = getHandler();
        const { res } = connectSseClient(handler);

        const release = beginContainerScan('container-1');
        let frames = containerUpdatedFrames(res);
        expect(frames).toHaveLength(1);
        expect(frames[0]).toContain('"securityScanState":"scanning"');
        expect(frames[0]).toContain('"id":"container-1"');

        release();
        frames = containerUpdatedFrames(res);
        expect(frames).toHaveLength(2);
        expect(frames[1]).not.toContain('securityScanState');
      });

      test('announces only the first start and last finish of overlapping scans', () => {
        mockGetContainerRaw.mockReturnValue({ id: 'container-1', name: 'nginx' });
        const handler = getHandler();
        const { res } = connectSseClient(handler);

        const releaseFirst = beginContainerScan('container-1');
        const releaseSecond = beginContainerScan('container-1');
        releaseFirst();
        expect(containerUpdatedFrames(res)).toHaveLength(1);
        releaseSecond();
        expect(containerUpdatedFrames(res)).toHaveLength(2);
      });

      test('skips the broadcast when the container is no longer in the store', () => {
        mockGetContainerRaw.mockReturnValue(undefined);
        const handler = getHandler();
        const { res } = connectSseClient(handler);

        beginContainerScan('gone')();

        expect(containerUpdatedFrames(res)).toHaveLength(0);
      });

      test('keeps the scanning state on a regular container-updated event mid-scan', () => {
        const handler = getHandler();
        const { res } = connectSseClient(handler);
        const onContainerUpdated = mockRegisterContainerUpdated.mock.calls.at(-1)[0];
        mockGetContainerRaw.mockReturnValue(undefined);

        const release = beginContainerScan('container-1');
        onContainerUpdated({ id: 'container-1', name: 'nginx' });
        release();

        const frames = containerUpdatedFrames(res);
        expect(frames).toHaveLength(1);
        expect(frames[0]).toContain('"securityScanState":"scanning"');
      });
    });

    test('serves label-owned sources on a container event and never the declared layer', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const onContainerUpdated = mockRegisterContainerUpdated.mock.calls.at(-1)[0];

      onContainerUpdated({
        id: 'container-1',
        name: 'nginx',
        labelOwned: {
          v: 1,
          declared: { displayName: 'Secret declared' },
          declaredSources: {},
          sources: { displayName: 'override' },
        },
      });

      const frame = res.write.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(frame).toContain('"labelOwnedSources":{"displayName":"override"}');
      expect(frame).not.toContain('Secret declared');
      expect(frame).not.toContain('"labelOwned"');
    });

    test('should broadcast dd:container-removed when container-removed event fires', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const onContainerRemoved = mockRegisterContainerRemoved.mock.calls.at(-1)[0];

      onContainerRemoved({ id: 'container-1' });

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining('event: dd:container-removed\ndata: {"id":"container-1"}'),
      );
    });

    test('should broadcast dd:update-operation-changed when update-operation event fires', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const onUpdateOperationChanged = mockRegisterUpdateOperationChanged.mock.calls.at(-1)[0];

      onUpdateOperationChanged({
        operationId: 'op-1',
        containerName: 'nginx',
        status: 'failed',
        phase: 'failed',
      });

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining(
          'event: dd:update-operation-changed\ndata: {"operationId":"op-1","containerName":"nginx","status":"failed","phase":"failed"}',
        ),
      );
    });

    test('should broadcast unhealthy invalidation after audit subscribers', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const [onContainerUnhealthy, options] =
        mockRegisterContainerHealthTransition.mock.calls.at(-1);

      onContainerUnhealthy({
        containerName: 'nginx',
        container: { id: 'container-1', name: 'nginx', watcher: 'docker' },
        previousHealth: 'healthy',
        health: 'unhealthy',
      });

      expect(options).toEqual({ id: 'sse', order: 1000 });
      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining(
          'event: dd:container-unhealthy\ndata: {"containerName":"nginx","container":{"id":"container-1","name":"nginx","watcher":"docker"},"previousHealth":"healthy","health":"unhealthy"}',
        ),
      );
      expect(mockSseEventBuffer.push).toHaveBeenCalledWith(
        expect.any(String),
        'dd:container-unhealthy',
        expect.objectContaining({ containerName: 'nginx', health: 'unhealthy' }),
        expect.any(Number),
      );
    });

    test('should serialize null payloads as empty objects', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const onContainerAdded = mockRegisterContainerAdded.mock.calls.at(-1)[0];

      onContainerAdded(null);

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining('event: dd:container-added\ndata: {}'),
      );
    });

    test('should drop invalid event names before writing to the SSE stream', () => {
      const res = createSSEResponse();
      sseRouter._clients.add(res);

      sseRouter._broadcastContainerEvent('dd:container-added\ndata: injected', {
        id: 'container-1',
      });

      expect(res.write).not.toHaveBeenCalled();
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('Dropping invalid SSE container event name: dd:container-added'),
      );
    });
  });

  describe('buildUpdateAppliedSsePayload', () => {
    function getUpdateAppliedCallback() {
      getHandler();
      return mockRegisterContainerUpdateApplied.mock.calls.at(-1)[0];
    }

    function captureUpdateAppliedPayload(input: unknown): Record<string, unknown> {
      const res = createSSEResponse();
      sseRouter._clients.add(res);
      const callback = getUpdateAppliedCallback();
      callback(input);
      const writes = res.write.mock.calls.map(([v]) => v);
      const eventCall = writes.find((v) => v.includes('dd:update-applied'));
      if (!eventCall) throw new Error('dd:update-applied event not written');
      const dataSection = eventCall.split('\ndata: ')[1];
      return JSON.parse(dataSection.trim());
    }

    test('omits operationId when input has no operationId', () => {
      const result = captureUpdateAppliedPayload({ containerName: 'foo', containerId: 'bar' });
      expect(result).not.toHaveProperty('operationId');
    });

    test('includes operationId when input has one', () => {
      const result = captureUpdateAppliedPayload({ containerName: 'foo', operationId: 'op-1' });
      expect(result.operationId).toBe('op-1');
    });

    test('omits operationId when input has empty-string operationId', () => {
      const result = captureUpdateAppliedPayload({ containerName: 'foo', operationId: '' });
      expect(result).not.toHaveProperty('operationId');
    });

    test('tells the browser that a dry run replaced nothing', () => {
      const result = captureUpdateAppliedPayload({ containerName: 'foo', phase: 'dryrun' });
      expect(result.phase).toBe('dryrun');
    });

    test('adds no phase to an applied update', () => {
      const result = captureUpdateAppliedPayload({ containerName: 'foo' });
      expect(result).not.toHaveProperty('phase');
    });
  });

  describe('buildUpdateFailedSsePayload', () => {
    function getUpdateFailedCallback() {
      getHandler();
      return mockRegisterContainerUpdateFailed.mock.calls.at(-1)[0];
    }

    function captureUpdateFailedPayload(input: unknown): Record<string, unknown> {
      const res = createSSEResponse();
      sseRouter._clients.add(res);
      const callback = getUpdateFailedCallback();
      callback(input);
      const writes = res.write.mock.calls.map(([v]) => v);
      const eventCall = writes.find((v) => v.includes('dd:update-failed'));
      if (!eventCall) throw new Error('dd:update-failed event not written');
      const dataSection = eventCall.split('\ndata: ')[1];
      return JSON.parse(dataSection.trim());
    }

    test('omits operationId when input has no operationId', () => {
      const result = captureUpdateFailedPayload({
        containerName: 'foo',
        containerId: 'bar',
        error: 'boom',
        phase: 'pull',
      });
      expect(result).not.toHaveProperty('operationId');
    });
  });

  describe('eventsHandler Last-Event-ID from query param', () => {
    function createSSERequestWithQuery(
      ip = '127.0.0.1',
      sessionID = `session-${ip}`,
      query: Record<string, string> = {},
    ) {
      const base = createSSERequest(ip, sessionID);
      return { ...base, query };
    }

    test('reads last-event-id from query param when header is absent', () => {
      const handler = getHandler();
      const req = createSSERequestWithQuery('127.0.0.1', 'session-127.0.0.1', {
        'last-event-id': 'boot-1:5',
      });
      const res = createSSEResponse();

      handler(req, res);

      expect(mockSseEventBuffer.replaySince).toHaveBeenCalledWith('boot-1:5', expect.any(Number));
    });

    test('prefers header over query param when both are present', () => {
      const handler = getHandler();
      const req = createSSERequestWithQuery('127.0.0.1', 'session-127.0.0.1', {
        'last-event-id': 'boot-q:2',
      });
      req.headers = { 'last-event-id': 'boot-h:1' };
      const res = createSSEResponse();

      handler(req, res);

      expect(mockSseEventBuffer.replaySince).toHaveBeenCalledWith('boot-h:1', expect.any(Number));
      expect(mockSseEventBuffer.replaySince).not.toHaveBeenCalledWith(
        'boot-q:2',
        expect.any(Number),
      );
    });

    test('ignores empty-string query last-event-id', () => {
      const handler = getHandler();
      const req = createSSERequestWithQuery('127.0.0.1', 'session-127.0.0.1', {
        'last-event-id': '',
      });
      const res = createSSEResponse();

      handler(req, res);

      expect(mockSseEventBuffer.replaySince).not.toHaveBeenCalled();
    });

    test.each([
      ['no colon', 'foobar'],
      ['leading colon', ':5'],
      ['trailing colon (missing counter)', 'boot-1:'],
      ['non-integer counter', 'boot-1:abc'],
      ['negative counter', 'boot-1:-5'],
      ['floating-point counter', 'boot-1:1.5'],
      ['whitespace', 'boot 1:5'],
      ['html injection attempt', '<script>:1'],
    ])('ignores malformed query last-event-id (%s)', (_label, badValue) => {
      const handler = getHandler();
      const req = createSSERequestWithQuery('127.0.0.1', 'session-127.0.0.1', {
        'last-event-id': badValue,
      });
      const res = createSSEResponse();

      handler(req, res);

      expect(mockSseEventBuffer.replaySince).not.toHaveBeenCalled();
    });

    test('ignores malformed header but falls back to a valid query param', () => {
      const handler = getHandler();
      const req = createSSERequestWithQuery('127.0.0.1', 'session-127.0.0.1', {
        'last-event-id': 'boot-q:7',
      });
      req.headers = { 'last-event-id': '<script>' };
      const res = createSSEResponse();

      handler(req, res);

      expect(mockSseEventBuffer.replaySince).toHaveBeenCalledWith('boot-q:7', expect.any(Number));
    });

    test('ignores both inputs when both are malformed', () => {
      const handler = getHandler();
      const req = createSSERequestWithQuery('127.0.0.1', 'session-127.0.0.1', {
        'last-event-id': 'still-bad',
      });
      req.headers = { 'last-event-id': 'also-bad' };
      const res = createSSEResponse();

      handler(req, res);

      expect(mockSseEventBuffer.replaySince).not.toHaveBeenCalled();
    });
  });

  describe('agent lifecycle broadcasts', () => {
    test('should broadcast dd:agent-connected when agent-connected event fires', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const onAgentConnected = mockRegisterAgentConnected.mock.calls.at(-1)[0];

      onAgentConnected({ agentName: 'edge-1', reconnected: false });

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining(
          'event: dd:agent-connected\ndata: {"agentName":"edge-1","reconnected":false}',
        ),
      );
    });

    test('should broadcast dd:agent-disconnected when agent-disconnected event fires', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const onAgentDisconnected = mockRegisterAgentDisconnected.mock.calls.at(-1)[0];

      onAgentDisconnected({ agentName: 'edge-1', reason: 'SSE connection lost' });

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining(
          'event: dd:agent-disconnected\ndata: {"agentName":"edge-1","reason":"SSE connection lost"}',
        ),
      );
    });

    test('refreshes resource alerts without broadcasting the container snapshot', () => {
      const { res } = connectSseClient(getHandler());
      mockRegisterContainerResourceThreshold.mock.calls.at(-1)[0]({
        container: { name: 'private-test-name' },
      });
      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining('event: dd:resource-alert\ndata: {}'),
      );
      expect(JSON.stringify(res.write.mock.calls)).not.toContain('private-test-name');
    });

    test('should broadcast dd:gpu-alert when a GPU threshold event fires', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const onGpuThreshold = mockRegisterGpuThreshold.mock.calls.at(-1)[0];

      onGpuThreshold({ gpuId: 'nas:aaa' });

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining('event: dd:gpu-alert\ndata: {"gpuId":"nas:aaa"}'),
      );
    });

    test('should broadcast dd:agent-stats-changed when agent-stats-changed event fires', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler);
      const onAgentStatsChanged = mockRegisterAgentStatsChanged.mock.calls.at(-1)[0];

      onAgentStatsChanged({ agentName: 'edge-1' });

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining('event: dd:agent-stats-changed\ndata: {"agentName":"edge-1"}'),
      );
    });

    test('should register agent-stats-changed event handler on init', () => {
      sseRouter.init();
      expect(mockRegisterAgentStatsChanged).toHaveBeenCalledWith(expect.any(Function));
    });
  });

  test('broadcasts buffered preference invalidation with an id and empty payload', () => {
    const handler = getHandler();
    const { res } = connectSseClient(handler);
    sseRouter.broadcastPreferencesUpdated();
    const frame = res.write.mock.calls.at(-1)?.[0] as string;
    expect(frame).toContain('id: test-boot-id:');
    expect(frame).toContain('event: dd:preferences-updated');
    const payload = JSON.parse(frame.match(/data: (.+)\n/)?.[1] ?? '');
    expect(payload).toEqual({});
    expect(payload).not.toHaveProperty('username');
    expect(mockSseEventBuffer.push).toHaveBeenCalledWith(
      expect.any(String),
      'dd:preferences-updated',
      {},
      expect.any(Number),
    );
  });
  describe('a stream ends when the key that opened it does', () => {
    const KEY_PRINCIPAL = {
      kind: 'api-key',
      username: 'ci',
      keyId: 'child0000001',
      scopes: ['read'],
      parentKeyId: 'root00000001',
    };

    function validRecord(overrides = {}) {
      return { keyId: 'child0000001', revokedAt: null, expiresAt: null, ...overrides };
    }

    beforeEach(() => {
      // The key just authenticated, so the store has it. Connecting reads the
      // expiry off it once, which is sound because no verb edits a key.
      mockFindApiKeyById.mockReturnValue(validRecord());
    });

    test('records the key id on the client, and nothing for a session', () => {
      const handler = getHandler();
      const keyClient = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
      const sessionClient = connectSseClient(handler, '10.1.0.2', {
        kind: 'session',
        username: 'scott',
      });

      expect(sseRouter._activeSseClientRegistry.getByResponse(keyClient.res)?.apiKeyId).toBe(
        'child0000001',
      );
      expect(
        sseRouter._activeSseClientRegistry.getByResponse(sessionClient.res)?.apiKeyId,
      ).toBeUndefined();
    });

    test('revoking the parent closes the child key stream and leaves the session alone', () => {
      const handler = getHandler();
      const keyClient = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
      const sessionClient = connectSseClient(handler, '10.1.0.2', {
        kind: 'session',
        username: 'scott',
      });

      // What the store hands back for a parent revocation: the parent and every
      // key it minted, which is where the open stream's key shows up.
      const closed = sseRouter.closeSseClientsForRevokedApiKeys(['root00000001', 'child0000001']);

      expect(closed).toBe(1);
      expect(keyClient.res.destroy).toHaveBeenCalled();
      expect(sseRouter._clients.has(keyClient.res)).toBe(false);
      expect(sseRouter._activeSseClientRegistry.hasByResponse(keyClient.res)).toBe(false);
      expect(sseRouter._connectionsPerIp.has('10.1.0.1')).toBe(false);

      expect(sessionClient.res.destroy).not.toHaveBeenCalled();
      expect(sseRouter._clients.has(sessionClient.res)).toBe(true);
    });

    test('a stream a session opened is closed when that session is revoked, and no other', () => {
      const handler = getHandler();
      const mine = connectSseClient(handler, '10.1.0.2', { kind: 'session', username: 'scott' });
      const theirs = connectSseClient(handler, '10.1.0.3', { kind: 'session', username: 'scott' });
      const keyed = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);

      expect(sseRouter._activeSseClientRegistry.getByResponse(mine.res)?.sessionId).toBe(
        'session-10.1.0.2',
      );
      expect(
        sseRouter._activeSseClientRegistry.getByResponse(keyed.res)?.sessionId,
      ).toBeUndefined();

      const closed = sseRouter.closeSseClientsForRevokedSessions(new Set(['session-10.1.0.2']));

      expect(closed).toBe(1);
      expect(mine.res.destroy).toHaveBeenCalled();
      expect(sseRouter._clients.has(mine.res)).toBe(false);
      expect(sseRouter._connectionsPerIp.has('10.1.0.2')).toBe(false);
      expect(theirs.res.destroy).not.toHaveBeenCalled();
      expect(keyed.res.destroy).not.toHaveBeenCalled();
    });

    test('a session revocation reaches the stream through the shared session-stream hook', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler, '10.1.0.2', { kind: 'session', username: 'scott' });

      expect(closeStreamsForRevokedSessions(['session-10.1.0.2'])).toBe(1);
      expect(res.destroy).toHaveBeenCalled();
    });

    test('a session stream with no session id is not tracked by session', () => {
      const handler = getHandler();
      const req = createSSERequest('10.1.0.4', undefined, { kind: 'session', username: 'scott' });
      req.sessionID = undefined;
      const res = createSSEResponse();
      handler(req, res);

      expect(sseRouter._activeSseClientRegistry.getByResponse(res)?.sessionId).toBeUndefined();
    });

    test('revoking an unrelated key closes nothing, and an empty cascade is a no-op', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);

      expect(sseRouter.closeSseClientsForRevokedApiKeys(['someoneelse1'])).toBe(0);
      expect(sseRouter.closeSseClientsForRevokedApiKeys([])).toBe(0);
      expect(res.destroy).not.toHaveBeenCalled();
      expect(sseRouter._clients.has(res)).toBe(true);
    });

    test('the heartbeat drops a stream whose key expired', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
      mockFindApiKeyById.mockReturnValue(
        validRecord({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
      );
      res.write.mockClear();

      vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

      expect(mockFindApiKeyById).toHaveBeenCalledWith('child0000001');
      expect(res.destroy).toHaveBeenCalled();
      expect(res.write).not.toHaveBeenCalled();
      expect(sseRouter._clients.has(res)).toBe(false);
    });

    test.each([
      ['revoked out of band', validRecord({ revokedAt: '2026-09-01T00:00:00.000Z' })],
      ['deleted from the store', null],
    ])('the heartbeat drops a stream whose key was %s', (_label, record) => {
      const handler = getHandler();
      const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
      mockFindApiKeyById.mockReturnValue(record);
      res.write.mockClear();

      vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

      expect(res.destroy).toHaveBeenCalled();
      expect(sseRouter._clients.has(res)).toBe(false);
    });

    test('the heartbeat keeps a stream whose key is still valid', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
      mockFindApiKeyById.mockReturnValue(
        validRecord({ expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      );
      res.write.mockClear();

      vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

      expect(res.destroy).not.toHaveBeenCalled();
      expect(res.write).toHaveBeenCalledWith('event: dd:heartbeat\ndata: {}\n\n');
    });

    test('a broadcast between heartbeats does not reach a key that expired', () => {
      const handler = getHandler();
      mockFindApiKeyById.mockReturnValue(
        validRecord({ expiresAt: new Date(Date.now() + 5_000).toISOString() }),
      );
      const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
      res.write.mockClear();

      // Six seconds: past the expiry, nowhere near the 15-second heartbeat that
      // used to be the only thing checking it.
      vi.advanceTimersByTime(6_000);
      sseRouter._broadcastWithId('dd:container-added', { id: 'c1' });

      expect(res.write).not.toHaveBeenCalled();
      expect(res.destroy).toHaveBeenCalled();
      expect(sseRouter._clients.has(res)).toBe(false);
    });

    test('a broadcast still reaches a key that has not expired yet', () => {
      const handler = getHandler();
      mockFindApiKeyById.mockReturnValue(
        validRecord({ expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      );
      const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
      res.write.mockClear();

      vi.advanceTimersByTime(6_000);
      sseRouter._broadcastWithId('dd:container-added', { id: 'c1' });

      expect(res.destroy).not.toHaveBeenCalled();
      expect(res.write).toHaveBeenCalledTimes(1);
    });

    test('a key with no expiry keeps receiving broadcasts', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
      res.write.mockClear();

      vi.advanceTimersByTime(60 * 60 * 1000);
      sseRouter._broadcastWithId('dd:container-added', { id: 'c1' });

      expect(res.destroy).not.toHaveBeenCalled();
      expect(res.write).toHaveBeenCalled();
    });

    test.each([
      ['is gone from the store by the time it connects', null],
      [
        'carries an expiry that cannot be parsed',
        { keyId: 'child0000001', revokedAt: null, expiresAt: 'not-a-date' },
      ],
    ])('closes a stream whose key %s, on the first write', (_label, record) => {
      const handler = getHandler();
      mockFindApiKeyById.mockReturnValue(record);
      const req = createSSERequest('10.1.0.1', 'session-10.1.0.1', KEY_PRINCIPAL);
      const res = createSSEResponse();

      handler(req, res);

      expect(res.destroy).toHaveBeenCalled();
      expect(sseRouter._clients.has(res)).toBe(false);
      expect(res.write).not.toHaveBeenCalled();
    });

    describe('frames queued under backpressure', () => {
      function blockWithQueuedFrame(res: ReturnType<typeof createSSEResponse>) {
        res.write.mockClear();
        res.once.mockClear();
        res.write.mockImplementationOnce(() => false).mockImplementation(() => true);
        // The first blocks the socket, the second is retained behind it.
        sseRouter._broadcastScanStarted('container-1');
        sseRouter._broadcastScanCompleted('container-1', 'success');
        expect(res.write).toHaveBeenCalledTimes(1);
      }

      test('are dropped when the key expired while the socket was blocked', () => {
        // A slow client can stay blocked for as long as it likes, and the
        // drain writes straight to the socket without passing through the
        // per-frame check, so the queue would have been delivered to a dead
        // credential.
        const handler = getHandler();
        mockFindApiKeyById.mockReturnValue(
          validRecord({ expiresAt: new Date(Date.now() + 2_000).toISOString() }),
        );
        const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
        blockWithQueuedFrame(res);

        vi.setSystemTime(new Date(Date.now() + 5_000));
        res._listeners.drain();

        expect(res.write).toHaveBeenCalledTimes(1);
        expect(res.destroy).toHaveBeenCalled();
        expect(sseRouter._clients.has(res)).toBe(false);
      });

      test('are dropped when the key was revoked while the socket was blocked', () => {
        const handler = getHandler();
        const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
        blockWithQueuedFrame(res);

        mockFindApiKeyById.mockReturnValue(validRecord({ revokedAt: new Date().toISOString() }));
        res._listeners.drain();

        expect(res.write).toHaveBeenCalledTimes(1);
        expect(res.destroy).toHaveBeenCalled();
      });

      test('are dropped when the key vanished from the store while the socket was blocked', () => {
        const handler = getHandler();
        const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
        blockWithQueuedFrame(res);

        mockFindApiKeyById.mockReturnValue(null);
        res._listeners.drain();

        expect(res.write).toHaveBeenCalledTimes(1);
        expect(res.destroy).toHaveBeenCalled();
      });

      test('are dropped when the store gained an expiry while the socket was blocked', () => {
        const handler = getHandler();
        const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
        blockWithQueuedFrame(res);

        mockFindApiKeyById.mockReturnValue(
          validRecord({ expiresAt: new Date(Date.now() - 1_000).toISOString() }),
        );
        res._listeners.drain();

        expect(res.write).toHaveBeenCalledTimes(1);
        expect(res.destroy).toHaveBeenCalled();
      });

      test('are delivered when the key is still live', () => {
        const handler = getHandler();
        mockFindApiKeyById.mockReturnValue(
          validRecord({ expiresAt: new Date(Date.now() + 60_000).toISOString() }),
        );
        const { res } = connectSseClient(handler, '10.1.0.1', KEY_PRINCIPAL);
        blockWithQueuedFrame(res);

        res._listeners.drain();

        expect(res.write).toHaveBeenCalledTimes(2);
        expect(res.write.mock.calls[1][0]).toContain('event: dd:scan-completed');
        expect(res.destroy).not.toHaveBeenCalled();
      });

      test('are delivered to a response the registry never saw, without a store read', () => {
        const res = createSSEResponse();
        sseRouter._clients.add(res);
        blockWithQueuedFrame(res);

        mockFindApiKeyById.mockClear();
        res._listeners.drain();

        expect(mockFindApiKeyById).not.toHaveBeenCalled();
        expect(res.write).toHaveBeenCalledTimes(2);
      });
    });

    describe('the heartbeat asks about the session again', () => {
      const identity = {
        type: 'local',
        subjectId: 'a'.repeat(64),
        providerId: 'basic.default',
        assurance: 'password',
        factorVersion: 0,
        issuedAt: 1,
      };
      const { type: _type, ...storedIdentity } = identity;

      /** Rows that hold a user named after whoever opened the stream. */
      function storeSessionsOf(usernames: Record<string, string>) {
        mockGetSession.mockImplementation((sid: string) =>
          storedSession(sid, { username: usernames[sid] }),
        );
      }

      test('a stream whose session is still valid keeps its heartbeat', () => {
        const handler = getHandler();
        const local = connectSseClient(handler, '10.2.0.1', {
          kind: 'session',
          username: 'scott',
          identity,
        });
        const legacy = connectSseClient(handler, '10.2.0.2', { kind: 'session', username: 'jo' });
        mockGetSession.mockImplementation((sid: string) =>
          storedSession(
            sid,
            sid === 'session-10.2.0.1'
              ? { v: 2, kind: 'local', username: 'scott', ...storedIdentity }
              : { username: 'jo' },
          ),
        );
        local.res.write.mockClear();

        vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

        // The validator sees what the session's row holds, a legacy one included.
        expect(mockCheckSessionIdentity).toHaveBeenCalledWith({ username: 'scott', identity });
        expect(mockCheckSessionIdentity).toHaveBeenCalledWith({ username: 'jo' });
        expect(local.res.destroy).not.toHaveBeenCalled();
        expect(legacy.res.destroy).not.toHaveBeenCalled();
        expect(local.res.write).toHaveBeenCalledWith('event: dd:heartbeat\ndata: {}\n\n');
      });

      test('a stream whose session reads as stale is closed instead of sent a heartbeat, and no other', () => {
        const handler = getHandler();
        const gone = connectSseClient(handler, '10.2.0.1', {
          kind: 'session',
          username: 'scott',
        });
        const kept = connectSseClient(handler, '10.2.0.2', { kind: 'session', username: 'jo' });
        const anonymous = connectSseClient(handler, '10.2.0.3');
        storeSessionsOf({ 'session-10.2.0.1': 'scott', 'session-10.2.0.2': 'jo' });
        mockCheckSessionIdentity.mockImplementation((user: { username: string }) =>
          user.username === 'scott' ? 'stale' : 'valid',
        );
        gone.res.write.mockClear();

        vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

        expect(gone.res.destroy).toHaveBeenCalled();
        expect(gone.res.write).not.toHaveBeenCalled();
        expect(sseRouter._clients.has(gone.res)).toBe(false);
        expect(kept.res.destroy).not.toHaveBeenCalled();
        expect(anonymous.res.destroy).not.toHaveBeenCalled();
        expect(mockCheckSessionIdentity).toHaveBeenCalledTimes(2);
      });

      describe('when the store cannot answer', () => {
        const HEARTBEAT = 'event: dd:heartbeat\ndata: {}\n\n';

        test('a fault that passes leaves the stream open and its heartbeats flowing', () => {
          const handler = getHandler();
          const { res } = connectSseClient(handler, '10.2.1.1', {
            kind: 'session',
            username: 'scott',
          });
          res.write.mockClear();

          mockCheckSessionIdentity.mockReturnValue('unavailable');
          vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS * 3);
          mockCheckSessionIdentity.mockReturnValue('valid');
          vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

          expect(res.destroy).not.toHaveBeenCalled();
          expect(res.write.mock.calls).toEqual([
            [HEARTBEAT],
            [HEARTBEAT],
            [HEARTBEAT],
            [HEARTBEAT],
          ]);

          // The wait starts over, so three more unanswered heartbeats are waited out again.
          mockCheckSessionIdentity.mockReturnValue('unavailable');
          vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS * 3);
          expect(res.destroy).not.toHaveBeenCalled();
        });

        test('a fault that lasts closes the stream on the fourth unanswered heartbeat', () => {
          const handler = getHandler();
          const { res } = connectSseClient(handler, '10.2.1.2', {
            kind: 'session',
            username: 'scott',
          });
          const keyed = connectSseClient(handler, '10.2.1.3', KEY_PRINCIPAL);
          res.write.mockClear();
          mockCheckSessionIdentity.mockReturnValue('unavailable');

          vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS * 3);
          expect(res.destroy).not.toHaveBeenCalled();

          vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

          expect(res.destroy).toHaveBeenCalled();
          expect(sseRouter._clients.has(res)).toBe(false);
          // Closed instead of sent a fourth heartbeat.
          expect(res.write.mock.calls).toEqual([[HEARTBEAT], [HEARTBEAT], [HEARTBEAT]]);
          expect(keyed.res.destroy).not.toHaveBeenCalled();
        });

        test('a count does not outlive the heartbeat that kept it', () => {
          const handler = getHandler();
          const first = connectSseClient(handler, '10.2.1.4', {
            kind: 'session',
            username: 'scott',
          });
          mockCheckSessionIdentity.mockReturnValue('unavailable');
          vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS * 3);
          // The last client goes, and the heartbeat stops with it.
          first.req._listeners.close();
          expect(vi.getTimerCount()).toBe(1);

          const second = connectSseClient(handler, '10.2.1.4', {
            kind: 'session',
            username: 'scott',
          });
          vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS * 3);
          expect(second.res.destroy).not.toHaveBeenCalled();

          vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);
          expect(second.res.destroy).toHaveBeenCalled();
        });
      });

      test('a stream whose session row is gone is closed, though its identity would still pass', () => {
        const handler = getHandler();
        const gone = connectSseClient(handler, '10.2.0.1', { kind: 'session', username: 'scott' });
        const kept = connectSseClient(handler, '10.2.0.2', { kind: 'session', username: 'jo' });
        mockGetSession.mockImplementation((sid: string) =>
          sid === 'session-10.2.0.1' ? undefined : storedSession(sid),
        );
        gone.res.write.mockClear();
        kept.res.write.mockClear();

        vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

        expect(gone.res.destroy).toHaveBeenCalled();
        expect(gone.res.write).not.toHaveBeenCalled();
        expect(sseRouter._clients.has(gone.res)).toBe(false);
        expect(kept.res.destroy).not.toHaveBeenCalled();
        expect(kept.res.write).toHaveBeenCalledWith('event: dd:heartbeat\ndata: {}\n\n');
      });

      test('two streams of one session are asked about once', () => {
        const handler = getHandler();
        const req = createSSERequest('10.2.0.1', 'shared', { kind: 'session', username: 'scott' });
        handler(req, createSSEResponse());
        handler(
          createSSERequest('10.2.0.2', 'shared', { kind: 'session', username: 'scott' }),
          createSSEResponse(),
        );

        vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

        expect(mockGetSession.mock.calls).toEqual([['shared']]);
      });

      test('the verdict goes through the shared hook, so the session’s other streams close with it', () => {
        const closer = vi.fn(() => 0);
        registerSessionStreamCloser(closer);
        const handler = getHandler();
        connectSseClient(handler, '10.2.0.1', { kind: 'session', username: 'scott' });
        connectSseClient(handler, '10.2.0.2', { kind: 'session', username: 'jo' });
        storeSessionsOf({ 'session-10.2.0.1': 'scott', 'session-10.2.0.2': 'jo' });
        mockCheckSessionIdentity.mockImplementation((user: { username: string }) =>
          user.username === 'scott' ? 'stale' : 'valid',
        );

        vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

        expect(closer).toHaveBeenCalledTimes(1);
        expect(closer).toHaveBeenCalledWith(new Set(['session-10.2.0.1']));
      });
    });

    describe('a stream an Authorization: Basic header opened', () => {
      const SUBJECT = 'a'.repeat(64);
      const OTHER_SUBJECT = 'b'.repeat(64);
      const basicPrincipal = (subjectId: string) => ({
        kind: 'basic',
        username: 'scott',
        identity: {
          subjectId,
          providerId: 'basic.default',
          assurance: 'password',
          factorVersion: 0,
          issuedAt: 1,
        },
      });

      afterEach(() => {
        // Nothing of one test stays tracked into the next.
        closeStreamsForLocalSubjects([SUBJECT, OTHER_SUBJECT]);
      });

      test('is closed when its account stops being let in on a password, and nothing else is', () => {
        const handler = getHandler();
        const header = connectSseClient(handler, '10.3.0.1', basicPrincipal(SUBJECT));
        const otherAccount = connectSseClient(handler, '10.3.0.2', basicPrincipal(OTHER_SUBJECT));
        const session = connectSseClient(handler, '10.3.0.3', {
          kind: 'session',
          username: 'scott',
        });
        const keyed = connectSseClient(handler, '10.3.0.4', KEY_PRINCIPAL);
        // No session opened it, so the session id its request carried ends nothing.
        expect(closeStreamsForRevokedSessions(['session-10.3.0.1'])).toBe(0);
        expect(header.res.destroy).not.toHaveBeenCalled();

        expect(closeStreamsForLocalSubjects([SUBJECT])).toBe(1);

        expect(header.res.destroy).toHaveBeenCalled();
        expect(sseRouter._clients.has(header.res)).toBe(false);
        expect(sseRouter._activeSseClientRegistry.hasByResponse(header.res)).toBe(false);
        expect(sseRouter._connectionsPerIp.has('10.3.0.1')).toBe(false);
        expect(otherAccount.res.destroy).not.toHaveBeenCalled();
        expect(session.res.destroy).not.toHaveBeenCalled();
        expect(keyed.res.destroy).not.toHaveBeenCalled();
      });

      test('is forgotten once the client has gone, so a later enrollment finds nothing', () => {
        const handler = getHandler();
        const { req, res } = connectSseClient(handler, '10.3.0.5', basicPrincipal(SUBJECT));

        req._listeners.close();

        expect(closeStreamsForLocalSubjects([SUBJECT])).toBe(0);
        expect(res.destroy).not.toHaveBeenCalled();
      });

      test('is closed by the re-check once its account has a factor nothing announced', () => {
        const handler = getHandler();
        const header = connectSseClient(handler, '10.3.0.6', basicPrincipal(SUBJECT));
        const otherAccount = connectSseClient(handler, '10.3.0.7', basicPrincipal(OTHER_SUBJECT));
        vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);
        expect(header.res.destroy).not.toHaveBeenCalled();

        mockIsSecondFactorRequired.mockImplementation((subjectId: string) => subjectId === SUBJECT);
        vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

        expect(header.res.destroy).toHaveBeenCalled();
        expect(sseRouter._clients.has(header.res)).toBe(false);
        expect(otherAccount.res.destroy).not.toHaveBeenCalled();
      });
    });

    test('a session stream is never looked up in the key store', () => {
      const handler = getHandler();
      const { res } = connectSseClient(handler, '10.1.0.2', {
        kind: 'session',
        username: 'scott',
      });
      res.write.mockClear();

      vi.advanceTimersByTime(sseRouter._SSE_HEARTBEAT_INTERVAL_MS);

      expect(mockFindApiKeyById).not.toHaveBeenCalled();
      expect(res.write).toHaveBeenCalledWith('event: dd:heartbeat\ndata: {}\n\n');
    });
  });
});
