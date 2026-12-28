/**
 * What a client of the live update stream sees: the bytes and their order, when
 * it is closed, and what is left behind. The event bus, the ring buffer and the
 * session-stream registry are the real ones, in a fresh module each test.
 */
import { EventEmitter } from 'node:events';

const { mockRouter, mockFindApiKeyById, mockGetSession } = vi.hoisted(() => ({
  mockRouter: { get: vi.fn(), post: vi.fn() },
  mockFindApiKeyById: vi.fn(),
  mockGetSession: vi.fn(),
}));

vi.mock('express', () => ({ default: { Router: vi.fn(() => mockRouter) } }));
vi.mock('../log/index.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { default: { ...logger, child: () => logger } };
});
vi.mock('../store/api-key.js', () => ({
  findApiKeyById: mockFindApiKeyById,
  isApiKeyExpired: () => false,
  isApiKeyLive: () => true,
}));
vi.mock('../store/session.js', () => ({ getSession: mockGetSession }));
vi.mock('./totp-identity.js', () => ({
  checkSessionIdentity: () => 'valid',
  isSecondFactorRequired: () => false,
}));
vi.mock('./totp-orphans.js', () => ({ listOrphanedFactors: () => [] }));
vi.mock('./sse-container-enrichment.js', () => ({
  enrichContainerLifecyclePayloadWithEligibility: (payload: unknown) => payload,
}));

const HEARTBEAT_MS = 15_000;
const MINUTE_MS = 60_000;
/** How much a slow client may have waiting before it is disconnected. */
const QUEUE_LIMIT_BYTES = 256 * 1024;
const SIGNALS = ['SIGINT', 'SIGTERM'] as const;
const KEY_PRINCIPAL = {
  kind: 'api-key',
  username: 'ci',
  keyId: 'key-1',
  scopes: ['read'],
  parentKeyId: null,
};
const SESSION_PRINCIPAL = { kind: 'session', username: 'scott' };

let sse: typeof import('./sse.js');
let events: typeof import('../event/index.js');
let sessionStreams: typeof import('./session-streams.js');
let signalListeners: Record<string, unknown[]>;
let connections = 0;

/** A response that behaves like Node's: a real emitter, so `once` and `off` are strict. */
class FakeResponse extends EventEmitter {
  /** Every chunk written and every flush, in order. */
  log: string[] = [];
  /** What the next writes answer; `false` is a full socket. */
  answers: boolean[] = [];
  onWrite?: () => void;
  write = vi.fn((chunk: string) => {
    this.onWrite?.();
    this.log.push(chunk);
    return this.answers.shift() ?? true;
  });
  flush?: () => void = () => {
    this.log.push('flush');
  };
  writeHead = vi.fn();
  flushHeaders = vi.fn();
  destroy = vi.fn();
  status = vi.fn().mockReturnThis();
  json = vi.fn();

  /** Each log entry as the replayed or broadcast number, the event name, or `flush`. */
  get trace(): string[] {
    return this.log.map((entry) => {
      if (entry === 'flush') return entry;
      const number = /"n":(\d+)/.exec(entry);
      return number ? number[1] : /event: (\S+)/.exec(entry)![1];
    });
  }

  /** The data of the last frame written for one event. */
  data(eventName: string): Record<string, any> {
    const frame = this.log.findLast((entry) => entry.includes(`event: ${eventName}\n`));
    return JSON.parse(frame!.split('\ndata: ')[1]);
  }
}

interface RequestOptions {
  ip?: string;
  sessionID?: unknown;
  principal?: unknown;
  lastEventId?: string;
}

function createRequest(options: RequestOptions = {}) {
  connections += 1;
  return Object.assign(new EventEmitter(), {
    ip: options.ip ?? `10.9.0.${connections}`,
    sessionID: 'sessionID' in options ? options.sessionID : `session-${connections}`,
    principal: options.principal,
    headers: options.lastEventId ? { 'last-event-id': options.lastEventId } : {},
    query: {},
  });
}

function open(req = createRequest(), res = new FakeResponse()) {
  mockRouter.get.mock.calls[0][1](req, res);
  return { req, res };
}

function broadcast(payload: Record<string, unknown>) {
  sse._broadcastWithId('dd:container-added', payload);
}

/** Fill the socket so that everything after this waits for a drain. */
function block(res: FakeResponse) {
  res.answers = [false];
  broadcast({ n: 1 });
}

/**
 * What a frame costs on the wire around its padding. Measure before connecting
 * the client under test, so the probe's broadcast is not queued for it.
 */
function frameOverhead() {
  const probe = open().res;
  broadcast({ pad: '' });
  probe.emit('close');
  return Buffer.byteLength(probe.log.at(-2)!);
}

/** A broadcast whose frame is exactly this many bytes on the wire. */
function broadcastOfSize(bytes: number, overhead: number, filler = 'a') {
  const room = bytes - overhead;
  const width = Buffer.byteLength(filler);
  broadcast({ pad: filler.repeat(Math.floor(room / width)) + 'a'.repeat(room % width) });
}

function shutDown() {
  for (const signal of SIGNALS) {
    for (const listener of process.listeners(signal)) {
      if (!signalListeners[signal].includes(listener)) {
        listener(signal);
      }
    }
  }
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  mockRouter.get.mockClear();
  mockFindApiKeyById.mockReset();
  mockFindApiKeyById.mockReturnValue({ keyId: 'key-1', revokedAt: null, expiresAt: null });
  mockGetSession.mockReset();
  connections = 0;
  sse = await import('./sse.js');
  events = await import('../event/index.js');
  sessionStreams = await import('./session-streams.js');
  signalListeners = Object.fromEntries(
    SIGNALS.map((signal) => [signal, process.listeners(signal)]),
  );
  sse.init();
});

afterEach(() => {
  sse._resetInitializationStateForTests();
  vi.useRealTimers();
});

describe('a slow client', () => {
  test('that fills up again part-way through a drain waits for the next one, in order', () => {
    const { res } = open();
    block(res);
    broadcast({ n: 2 });
    broadcast({ n: 3 });
    res.log = [];

    res.answers = [false];
    res.emit('drain');
    broadcast({ n: 4 });
    expect(res.trace).toEqual(['2', 'flush']);

    res.emit('drain');
    expect(res.trace).toEqual(['2', 'flush', '3', 'flush', '4', 'flush']);
  });

  test.each([
    ['stays connected with exactly the limit waiting', [QUEUE_LIMIT_BYTES], 'a', 0],
    ['is dropped one byte over the limit', [QUEUE_LIMIT_BYTES + 1], 'a', 1],
    ['is dropped when two frames add up past the limit', [200_000, 100_000], 'a', 1],
    ['has multi-byte text counted in bytes', [QUEUE_LIMIT_BYTES + 1], 'é', 1],
  ])('%s', (_name, sizes, filler, disconnects) => {
    const overhead = frameOverhead();
    const { res } = open();
    block(res);

    for (const size of sizes) {
      broadcastOfSize(size, overhead, filler);
    }

    expect(res.destroy).toHaveBeenCalledTimes(disconnects);
  });

  test('gets its whole allowance back once the queue has drained', () => {
    const overhead = frameOverhead();
    const { res } = open();
    block(res);
    broadcastOfSize(200_000, overhead);
    res.emit('drain');

    block(res);
    broadcastOfSize(200_000, overhead);

    expect(res.destroy).not.toHaveBeenCalled();
  });

  test('that never filled up disconnects cleanly', () => {
    const { req, res } = open();

    expect(() => req.emit('close')).not.toThrow();
    expect(res.listenerCount('drain')).toBe(0);
  });
});

describe('replay after a reconnect', () => {
  function bufferTwoEvents() {
    broadcast({ n: 1 });
    broadcast({ n: 2 });
    return createRequest({ lastEventId: `${sse._bootId}:0` });
  }

  test('flushes once after the replayed events, then after the handshake', () => {
    const { res } = open(bufferTwoEvents());

    expect(res.trace).toEqual(['1', '2', 'flush', 'dd:connected', 'flush']);
  });

  test('queues behind a full socket and flushes only the handshake when it drains', () => {
    const res = new FakeResponse();
    res.answers = [false];
    open(bufferTwoEvents(), res);
    expect(res.trace).toEqual(['1']);

    res.emit('drain');

    expect(res.trace).toEqual(['1', '2', 'dd:connected', 'flush']);
  });

  test('writes nothing more to a client that went away part-way through', () => {
    const req = bufferTwoEvents();
    const res = new FakeResponse();
    res.onWrite = () => req.emit('close');

    open(req, res);

    expect(res.trace).toEqual(['1']);
  });

  test('delivers everything to a response that cannot flush', () => {
    const res = new FakeResponse();
    res.flush = undefined;
    open(bufferTwoEvents(), res);
    res.answers = [false];
    broadcast({ n: 3 });
    broadcast({ n: 4 });

    res.emit('drain');

    expect(res.trace).toEqual(['1', '2', 'dd:connected', '3', '4']);
  });

  test.each(['scan', 'updateScan'] as const)(
    'replays security.%s as it was when the event was sent',
    (field) => {
      const scan = () => ({ status: 'passed', vulnerabilities: [{ id: 'CVE-1' }] });
      const container = {
        id: 'c1',
        name: 'nginx',
        security: { scan: scan(), updateScan: scan() },
      };
      events.emitContainerAdded(container as never);
      container.security[field].status = 'blocked';

      const { res } = open(createRequest({ lastEventId: `${sse._bootId}:0` }));

      expect(res.data('dd:container-added').security[field]).toEqual({
        status: 'passed',
        vulnerabilities: [],
      });
    },
  );
});

test('a heartbeat is written without a flush', () => {
  const { res } = open();
  res.log = [];

  vi.advanceTimersByTime(HEARTBEAT_MS);

  expect(res.trace).toEqual(['dd:heartbeat']);
});

test('a key stream is closed at the instant its key expires', () => {
  mockFindApiKeyById.mockReturnValue({
    keyId: 'key-1',
    revokedAt: null,
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
  });
  const { res } = open(createRequest({ principal: KEY_PRINCIPAL }));
  res.log = [];
  vi.advanceTimersByTime(4_999);
  broadcast({ n: 1 });

  vi.advanceTimersByTime(1);
  broadcast({ n: 2 });

  expect(res.trace).toEqual(['1', 'flush']);
  expect(res.destroy).toHaveBeenCalledTimes(1);
});

describe('which streams the heartbeat asks the session store about', () => {
  test.each([[''], [42], [null]])(
    'a session principal whose session id is %j has no session to end',
    (sessionID) => {
      const { res } = open(createRequest({ sessionID, principal: SESSION_PRINCIPAL }));

      vi.advanceTimersByTime(HEARTBEAT_MS);

      expect(res.destroy).not.toHaveBeenCalled();
      expect(res.trace.at(-1)).toBe('dd:heartbeat');
    },
  );

  test('an anonymous stream is never reported to other streams as a revoked session', () => {
    const closer = vi.fn(() => 0);
    sessionStreams.registerSessionStreamCloser(closer);
    open();

    vi.advanceTimersByTime(HEARTBEAT_MS);

    expect(closer).not.toHaveBeenCalled();
  });
});

describe('connection limits', () => {
  test('a blank session id does not pool unrelated clients into one budget', () => {
    const accepted = Array.from({ length: 11 }, () => open(createRequest({ sessionID: '   ' })));

    for (const { res } of accepted) {
      expect(res.writeHead).toHaveBeenCalledWith(200, expect.anything());
    }
  });

  test.each([
    ['address', { ip: '10.8.0.1' }],
    ['session', { sessionID: 'shared' }],
  ])(
    'a disconnect reported by both request and response frees one slot for the %s',
    (_name, shared) => {
      const connect = () => open(createRequest(shared));
      const [first] = Array.from({ length: 10 }, connect);
      expect(connect().res.status).toHaveBeenCalledWith(429);

      first.req.emit('close');
      first.res.emit('close');

      expect(connect().res.writeHead).toHaveBeenCalledWith(200, expect.anything());
      expect(connect().res.status).toHaveBeenCalledWith(429);
    },
  );
});

describe('the stale sweep', () => {
  test('leaves a healthy client connected however long it has been', () => {
    const { res } = open();
    vi.advanceTimersByTime(31 * MINUTE_MS);
    res.log = [];

    broadcast({ n: 1 });

    expect(res.trace).toEqual(['1', 'flush']);
  });

  test.each([
    [5, 1],
    [25, 1],
    [30, 0],
  ])(
    '%i minutes after a handshake write threw, ending that session closes %i stream(s)',
    (minutes, held) => {
      const res = new FakeResponse();
      res.onWrite = () => {
        throw new Error('write failed');
      };
      const req = createRequest({ sessionID: 'half-open', principal: SESSION_PRINCIPAL });
      expect(() => open(req, res)).toThrow('write failed');

      vi.advanceTimersByTime(minutes * MINUTE_MS);

      expect(sse.closeSseClientsForRevokedSessions(new Set(['half-open']))).toBe(held);
    },
  );
});

describe('start and shutdown', () => {
  test.each(SIGNALS)('starting twice listens for %s once', (signal) => {
    sse.init();

    expect(process.listeners(signal)).toHaveLength(signalListeners[signal].length + 1);
  });

  test('starting twice keeps one sweep timer', () => {
    sse.init();

    expect(vi.getTimerCount()).toBe(1);
  });

  test('shutdown drops what a slow client had queued and leaves no listener or timer', () => {
    const { res } = open();
    block(res);
    broadcast({ n: 2 });
    res.log = [];

    shutDown();
    res.emit('drain');

    expect(res.log).toEqual([]);
    expect(res.listenerCount('drain')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a key revoked during shutdown still has its stream closed', () => {
    const { res } = open(createRequest({ principal: KEY_PRINCIPAL }));
    shutDown();

    expect(sse.closeSseClientsForRevokedApiKeys(['key-1'])).toBe(1);
    expect(res.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('what goes into an event', () => {
  test('an applied update announced by name alone carries that name and a time', async () => {
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
    const { res } = open();

    await events.emitContainerUpdateApplied('nginx');

    expect(res.data('dd:update-applied')).toEqual({
      containerName: 'nginx',
      timestamp: '2026-01-02T03:04:05.000Z',
    });
  });

  test('an empty container id on the container falls back to the event’s own', async () => {
    const { res } = open();

    await events.emitContainerUpdateApplied({
      containerName: 'nginx',
      containerId: 'top-level',
      container: { id: '' },
    } as never);

    expect(res.data('dd:update-applied').containerId).toBe('top-level');
  });

  test.each([[''], [7], [undefined]])(
    'a new container id of %j is left out of an applied update',
    async (newContainerId) => {
      const { res } = open();

      await events.emitContainerUpdateApplied({
        containerName: 'nginx',
        newContainerId,
      } as never);

      expect(res.data('dd:update-applied')).not.toHaveProperty('newContainerId');
    },
  );

  test.each([
    ['operationId', ''],
    ['operationId', 7],
    ['rollbackReason', ''],
    ['rollbackReason', null],
    ['rollbackReason', undefined],
  ])('a failed update leaves out %s when it is %j', async (field, value) => {
    const { res } = open();

    await events.emitContainerUpdateFailed({
      containerName: 'nginx',
      error: 'boom',
      [field]: value,
    } as never);

    expect(res.data('dd:update-failed')).not.toHaveProperty(field);
  });

  test('a failed update with no phase sends an empty one', async () => {
    const { res } = open();

    await events.emitContainerUpdateFailed({ containerName: 'nginx', error: 'boom' });

    expect(res.data('dd:update-failed').phase).toBe('');
  });

  test('an approval reaches the stream after the subscribers that act on it', async () => {
    const order: string[] = [];
    const { res } = open();
    res.onWrite = () => order.push('stream');
    events.registerApprovalEvent(() => {
      order.push('subscriber');
    });

    await events.emitApprovalEvent({
      kind: 'created',
      id: 'approval-1',
      containerId: 'c1',
      containerName: 'nginx',
      pendingCount: 1,
    } as never);

    expect(order).toEqual(['subscriber', 'stream']);
  });
});
