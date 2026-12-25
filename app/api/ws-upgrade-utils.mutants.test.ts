/**
 * Mutation-killing tests for `ws-upgrade-utils.ts`: forwarded header parsing, the bytes of a
 * refused upgrade, rate-limit keys for incomplete requests, and when the limiter sweeps.
 */
import net from 'node:net';
import {
  createFixedWindowRateLimiter,
  createIdentityAwareUpgradeRateLimitKeyResolver,
  getClientRateLimitKey,
  isSecureUpgradeRequest,
  writeUpgradeError,
} from './ws-upgrade-utils.js';

describe('forwarded headers', () => {
  test.each(['https , http', ', https', ' ,https'])(
    'reads the first non-blank value of X-Forwarded-Proto %j',
    (forwarded) => {
      const request = { headers: { 'x-forwarded-proto': forwarded }, socket: {} } as never;

      expect(isSecureUpgradeRequest(request, { trustproxy: true })).toBe(true);
    },
  );
});

describe('writeUpgradeError', () => {
  async function refusalBytes(status: number, message: string): Promise<string> {
    const server = net.createServer((socket) => writeUpgradeError(socket, status, message));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      return await new Promise<string>((resolve, reject) => {
        let received = '';
        const client = net.connect(port, '127.0.0.1');
        client.setEncoding('utf8');
        client.on('data', (chunk) => {
          received += chunk;
        });
        client.on('end', () => resolve(received));
        client.on('error', reject);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  test.each([
    [401, 'Unauthorized', 13],
    [429, 'Too Many Requests', 18],
  ])('sends a complete %i response', async (status, message, length) => {
    expect(await refusalBytes(status, message)).toBe(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${length}\r\n\r\n${message}\n`,
    );
  });
});

describe('getClientRateLimitKey', () => {
  const request = (remoteAddress: string, forwardedFor: string) =>
    ({ headers: { 'x-forwarded-for': forwardedFor }, socket: { remoteAddress } }) as never;

  test('accepts spaces between the entries of a trust list', () => {
    expect(
      getClientRateLimitKey(request('127.0.0.1', '1.1.1.1, 203.0.113.5, 10.0.0.9'), {
        trustproxy: '127.0.0.1, 10.0.0.0/8',
      }),
    ).toBe('ip:203.0.113.5');
  });

  test('a request with no socket is unknown', () => {
    expect(getClientRateLimitKey({ headers: {} } as never, { trustproxy: true })).toBe(
      'ip:unknown',
    );
  });

  test('a blank socket address is unknown whatever was forwarded', () => {
    expect(getClientRateLimitKey(request('   ', '203.0.113.5'), { trustproxy: true })).toBe(
      'ip:unknown',
    );
  });
});

describe('identity-aware upgrade keys', () => {
  test.each([
    ['no session', {}],
    ['a session with no passport', { session: {} }],
  ])('an authenticated upgrade with %s is charged to its address', (_name, extras) => {
    const resolver = createIdentityAwareUpgradeRateLimitKeyResolver({
      ratelimit: { identitykeying: true },
    });

    expect(resolver({ socket: { remoteAddress: '10.0.0.1' }, ...extras } as never, true)).toBe(
      'ip:10.0.0.1',
    );
  });
});

describe('createFixedWindowRateLimiter', () => {
  const NEVER = 999_999;
  let limiter: ReturnType<typeof createFixedWindowRateLimiter>;

  function create(options: Partial<Parameters<typeof createFixedWindowRateLimiter>[0]> = {}) {
    limiter = createFixedWindowRateLimiter({
      windowMs: 100,
      max: 1,
      cleanupIntervalMs: NEVER,
      sweepEvery: NEVER,
      ...options,
    });
    return limiter;
  }

  /** Winding the clock shows whether an expired window is still held or was swept. */
  const consumeAt = (time: number, key: string) => {
    vi.setSystemTime(time);
    return limiter.consume(key);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    limiter.destroy();
    vi.useRealTimers();
  });

  test.each([1, 2])('a table of %i is full at that size and drops the oldest', (maxEntries) => {
    create({ maxEntries });
    for (let index = 0; index <= maxEntries; index += 1) {
      expect(limiter.consume(`key-${index}`)).toBe(true);
    }

    expect(limiter.consume('key-0')).toBe(true);
  });

  test('a window ending at this very millisecond makes room before a live one is dropped', () => {
    create({ maxEntries: 2 });
    consumeAt(1000, 'live');
    consumeAt(0, 'due');
    consumeAt(100, 'new');

    expect(limiter.consume('live')).toBe(false);
  });

  test('after a sweep, the next window to end is still swept on time', () => {
    create({ maxEntries: 4, sweepEvery: 5 });
    consumeAt(200, 'oldest');
    consumeAt(150, 'ends-first');
    consumeAt(180, 'ends-second');
    consumeAt(0, 'swept');
    // Fifth call: sweeps `swept` and notes when the next window ends.
    expect(consumeAt(120, 'oldest')).toBe(false);
    consumeAt(200, 'filler');
    // Full again, with only `ends-first` over: it goes, and the oldest stays limited.
    consumeAt(260, 'new');

    expect(limiter.consume('oldest')).toBe(false);
  });

  test('the cleanup timer drops an expired window with no further traffic', () => {
    create({ cleanupIntervalMs: 500 });
    limiter.consume('a');
    vi.advanceTimersByTime(500);

    expect(consumeAt(0, 'a')).toBe(true);
  });

  test('every Nth call sweeps the expired windows', () => {
    create({ sweepEvery: 3 });
    consumeAt(0, 'a');
    consumeAt(200, 'b');
    consumeAt(200, 'c');

    expect(consumeAt(50, 'a')).toBe(true);
  });

  test('the calls in between leave other expired windows alone', () => {
    create({ sweepEvery: 3 });
    consumeAt(0, 'a');
    consumeAt(200, 'b');

    expect(consumeAt(50, 'a')).toBe(false);
  });
});
