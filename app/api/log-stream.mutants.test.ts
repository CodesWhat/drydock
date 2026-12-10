vi.mock('../store/totp.js', () => ({
  getSubjectVersion: vi.fn(() => 0),
  getFactorBySubject: vi.fn(() => undefined),
  hasEnrolledUsername: vi.fn(() => false),
}));

vi.mock('../store/session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/session.js')>()),
  getSession: vi.fn((sid: string) => ({
    sid,
    expiresAt: Number.MAX_SAFE_INTEGER,
    data: JSON.stringify({ passport: { user: '{"username":"alice"}' } }),
  })),
}));

import { createSystemLogStreamGateway, parseSystemLogStreamQuery } from './log-stream.js';

function createUpgradeSocket() {
  return { destroyed: false, write: vi.fn(), destroy: vi.fn() };
}

function createUpgradeRequest(url: string) {
  return { url, headers: {}, socket: { remoteAddress: '127.0.0.1' } };
}

function authenticatingSessionMiddleware(req: any, _res: unknown, next: (error?: unknown) => void) {
  req.session = { passport: { user: '{"username":"alice"}' } };
  req.sessionID = 'session-1';
  next();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('parseSystemLogStreamQuery tail', () => {
  test('keeps a tail of zero and rejects a negative one', () => {
    expect(parseSystemLogStreamQuery(new URLSearchParams({ tail: '0' })).tail).toBe(0);
    expect(parseSystemLogStreamQuery(new URLSearchParams({ tail: '-1' })).tail).toBe(100);
    expect(parseSystemLogStreamQuery(new URLSearchParams({ tail: '25' })).tail).toBe(25);
  });
});

describe('upgrade route matching', () => {
  async function upgrade(url: string) {
    const handleUpgrade = vi.fn();
    const sessionMiddleware = vi.fn(authenticatingSessionMiddleware);
    const gateway = createSystemLogStreamGateway({
      sessionMiddleware,
      webSocketServer: { handleUpgrade },
      serverConfiguration: {},
    });
    const socket = createUpgradeSocket();
    await gateway.handleUpgrade(createUpgradeRequest(url) as any, socket as any, Buffer.alloc(0));
    return { socket, sessionMiddleware };
  }

  test.each([
    '/prefix/api/v1/log/stream',
    '/api/v1/log/stream/extra',
    '/api/v1/log/streams',
    '/prefix/api/log/stream',
    '/api/log/stream/extra',
    '/api/log/streams',
  ])('ignores %s without answering or authenticating', async (url) => {
    const { socket, sessionMiddleware } = await upgrade(url);
    expect(socket.write).not.toHaveBeenCalled();
    expect(sessionMiddleware).not.toHaveBeenCalled();
  });

  test('answers the removed unversioned path with 410 before any session work', async () => {
    const { socket, sessionMiddleware } = await upgrade('/api/log/stream?level=info');
    expect(String(socket.write.mock.calls[0][0])).toContain('410');
    expect(sessionMiddleware).not.toHaveBeenCalled();
  });
});

describe('upgrade authentication', () => {
  test('a throwing session middleware answers 401 without touching the rate limiter', async () => {
    const isRateLimited = vi.fn(() => false);
    const handleUpgrade = vi.fn();
    const gateway = createSystemLogStreamGateway({
      sessionMiddleware: (_req, _res, next) => next(new Error('store down')),
      webSocketServer: { handleUpgrade },
      isRateLimited,
      serverConfiguration: {},
    });
    const socket = createUpgradeSocket();
    await gateway.handleUpgrade(
      createUpgradeRequest('/api/v1/log/stream') as any,
      socket as any,
      Buffer.alloc(0),
    );
    expect(socket.write).toHaveBeenCalledTimes(1);
    expect(String(socket.write.mock.calls[0][0])).toContain('401');
    expect(isRateLimited).not.toHaveBeenCalled();
    expect(handleUpgrade).not.toHaveBeenCalled();
  });
});

describe('default rate limiter', () => {
  test('allows 1000 upgrades per 15 minute window, then limits until the window ends', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
    const gateway = createSystemLogStreamGateway({
      sessionMiddleware: authenticatingSessionMiddleware,
      webSocketServer: {
        handleUpgrade: (_req, _socket, _head, callback) =>
          callback({
            on: (event: string, listener: () => void) => {
              if (event === 'close') {
                listener();
              }
            },
            send: vi.fn(),
            close: vi.fn(),
          } as any),
      },
      serverConfiguration: {},
      getBackfillEntries: () => [],
      subscribeToEntries: () => () => {},
    });
    const attempt = async () => {
      const socket = createUpgradeSocket();
      await gateway.handleUpgrade(
        createUpgradeRequest('/api/v1/log/stream') as any,
        socket as any,
        Buffer.alloc(0),
      );
      return socket;
    };

    for (let index = 0; index < 1000; index += 1) {
      const socket = await attempt();
      expect(socket.write).not.toHaveBeenCalled();
    }
    const limited = await attempt();
    expect(String(limited.write.mock.calls[0][0])).toContain('429');

    vi.setSystemTime(new Date('2026-12-10T12:14:00.000Z'));
    const stillLimited = await attempt();
    expect(String(stillLimited.write.mock.calls[0][0])).toContain('429');

    vi.setSystemTime(new Date('2026-12-10T12:15:00.001Z'));
    const reopened = await attempt();
    expect(reopened.write).not.toHaveBeenCalled();
  });
});

describe('streaming to a socket', () => {
  function open(webSocket: Record<string, unknown>) {
    let listener: ((entry: any) => void) | undefined;
    const unsubscribe = vi.fn();
    const gateway = createSystemLogStreamGateway({
      sessionMiddleware: authenticatingSessionMiddleware,
      webSocketServer: {
        handleUpgrade: (_req, _socket, _head, callback) => callback(webSocket as any),
      },
      serverConfiguration: {},
      getBackfillEntries: () => [],
      subscribeToEntries: (next) => {
        listener = next;
        return unsubscribe;
      },
    });
    const done = gateway.handleUpgrade(
      createUpgradeRequest('/api/v1/log/stream') as any,
      createUpgradeSocket() as any,
      Buffer.alloc(0),
    );
    return { emit: (entry: any) => listener!(entry), unsubscribe, done };
  }

  const entry = { timestamp: 1_800_000_000_000, level: 'info', component: 'drydock', msg: 'hello' };
  const CAP = 2 * 1024 * 1024;

  function createSocket(extra: Record<string, unknown> = {}) {
    const handlers = new Map<string, () => void>();
    const webSocket = {
      on: vi.fn((event: string, handler: () => void) => handlers.set(event, handler)),
      send: vi.fn(),
      close: vi.fn(),
      bufferedAmount: 0,
      ...extra,
    };
    return { webSocket, handlers };
  }

  async function ready(handlers: Map<string, () => void>) {
    await vi.waitFor(() => expect(handlers.has('close')).toBe(true));
  }

  test('sends while the buffer is at or under the cap, and drops over it', async () => {
    const { webSocket, handlers } = createSocket();
    const stream = open(webSocket);
    await ready(handlers);

    webSocket.bufferedAmount = 1024;
    stream.emit(entry);
    expect(webSocket.send).toHaveBeenCalledTimes(1);

    webSocket.bufferedAmount = CAP;
    stream.emit(entry);
    expect(webSocket.send).toHaveBeenCalledTimes(2);

    webSocket.bufferedAmount = CAP + 1;
    stream.emit(entry);
    expect(webSocket.send).toHaveBeenCalledTimes(2);

    handlers.get('close')!();
    await stream.done;
  });

  test('closes with a policy violation after three consecutive drops and stops listening', async () => {
    const { webSocket, handlers } = createSocket();
    const stream = open(webSocket);
    await ready(handlers);

    webSocket.bufferedAmount = CAP + 1;
    stream.emit(entry);
    stream.emit(entry);
    expect(webSocket.close).not.toHaveBeenCalled();
    stream.emit(entry);
    expect(webSocket.close).toHaveBeenCalledWith(1008, 'Policy Violation: send buffer exceeded');
    expect(stream.unsubscribe).toHaveBeenCalledTimes(1);
    await stream.done;
  });

  test('a send between drops resets the consecutive count', async () => {
    const { webSocket, handlers } = createSocket();
    const stream = open(webSocket);
    await ready(handlers);

    webSocket.bufferedAmount = CAP + 1;
    stream.emit(entry);
    stream.emit(entry);
    webSocket.bufferedAmount = 0;
    stream.emit(entry);
    webSocket.bufferedAmount = CAP + 1;
    stream.emit(entry);
    stream.emit(entry);
    expect(webSocket.close).not.toHaveBeenCalled();

    handlers.get('close')!();
    await stream.done;
  });

  test('a failed send ends the stream and unsubscribes', async () => {
    const { webSocket, handlers } = createSocket();
    const stream = open(webSocket);
    await ready(handlers);

    webSocket.send.mockImplementation(() => {
      throw new Error('socket gone');
    });
    stream.emit(entry);
    expect(stream.unsubscribe).toHaveBeenCalledTimes(1);
    await stream.done;
  });

  test('a client disconnect unsubscribes, detaches both listeners and resolves', async () => {
    const off = vi.fn();
    const { webSocket, handlers } = createSocket({ off });
    const stream = open(webSocket);
    await ready(handlers);

    handlers.get('close')!();
    await stream.done;
    expect(stream.unsubscribe).toHaveBeenCalledTimes(1);
    expect(off).toHaveBeenCalledWith('close', handlers.get('close'));
    expect(off).toHaveBeenCalledWith('error', handlers.get('error'));
  });

  test('a socket error also cleans up, once, even when the socket has no off()', async () => {
    const { webSocket, handlers } = createSocket();
    const stream = open(webSocket);
    await ready(handlers);

    handlers.get('error')!();
    handlers.get('close')!();
    await stream.done;
    expect(stream.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
