import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import log from '../log/index.js';
import BaseRegistry from './BaseRegistry.js';
import Registry from './Registry.js';

// Exploit-shaped coverage: a real HTTP server plays a compromised registry or token
// endpoint and answers with bodies larger than the configured decoded-byte limits. The
// real axios client talks to it, so the limit is exercised end to end rather than mocked.
// The limits are shrunk so the tests stay fast; configuration.test.ts pins the defaults.
vi.mock('./configuration.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./configuration.js')>()),
  REGISTRY_MAX_RESPONSE_BYTES: 4096,
  REGISTRY_AUTH_MAX_RESPONSE_BYTES: 1024,
}));

vi.mock('./token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 1000, burst: 1000 })),
}));

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

let server: http.Server;
let handler: Handler;
let requestCount: number;

function baseUrl() {
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function oversizedJson(bytes: number) {
  return JSON.stringify({ tags: [], padding: 'a'.repeat(bytes) });
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requestCount += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requestCount = 0;
});

class TestRegistry extends Registry {
  override async authenticate(_image: unknown, requestOptions: Record<string, unknown>) {
    return requestOptions;
  }
}

class TestBaseRegistry extends BaseRegistry {}

function createRegistry() {
  const registry = new TestRegistry();
  registry.log = log;
  return registry;
}

describe('registry data requests', () => {
  test('parses a response within the limit', async () => {
    handler = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: 'image', tags: ['1', '2'] }));
    };
    const data = await createRegistry().callRegistry({
      image: {} as never,
      url: `${baseUrl()}/v2/image/tags/list`,
    });
    expect(data).toEqual({ name: 'image', tags: ['1', '2'] });
  });

  test('cancels an oversized body without retrying', async () => {
    handler = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(oversizedJson(64 * 1024));
    };
    await expect(
      createRegistry().callRegistry({
        image: {} as never,
        url: `${baseUrl()}/v2/image/tags/list`,
      }),
    ).rejects.toThrow(/maxContentLength size of 4096 exceeded/);
    expect(requestCount).toBe(1);
  });

  test('limits decoded bytes, not the compressed size on the wire', async () => {
    const decodedBytes = 4 * 1024 * 1024;
    const compressed = zlib.gzipSync(oversizedJson(decodedBytes));
    expect(compressed.length).toBeLessThan(decodedBytes / 100);
    handler = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.setHeader('content-encoding', 'gzip');
      res.end(compressed);
    };
    await expect(
      createRegistry().callRegistry({
        image: {} as never,
        url: `${baseUrl()}/v2/image/manifests/latest`,
      }),
    ).rejects.toThrow(/maxContentLength size of 4096 exceeded/);
    expect(requestCount).toBe(1);
  });

  test('stops reading an unbounded chunked body', async () => {
    let serverStoppedWriting = false;
    handler = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.write('{"padding":"');
      const timer = setInterval(() => res.write('a'.repeat(1024)), 1);
      res.on('close', () => {
        serverStoppedWriting = true;
        clearInterval(timer);
      });
    };
    await expect(
      createRegistry().callRegistry({
        image: {} as never,
        url: `${baseUrl()}/v2/image/tags/list`,
      }),
    ).rejects.toThrow(/maxContentLength size of 4096 exceeded/);
    await vi.waitFor(() => expect(serverStoppedWriting).toBe(true));
    expect(requestCount).toBe(1);
  });
});

describe('bearer token endpoint', () => {
  function createBaseRegistry() {
    const registry = new TestBaseRegistry();
    registry.log = log;
    return registry;
  }

  test('accepts a token response within the limit', async () => {
    handler = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ token: 'abc' }));
    };
    const result = await createBaseRegistry().authenticateBearerFromAuthUrl(
      { headers: {}, url: `${baseUrl()}/v2/image/manifests/latest` },
      `${baseUrl()}/token`,
    );
    expect((result.headers as Record<string, string>).Authorization).toBe('Bearer abc');
  });

  test('fails closed on an oversized token response without retrying', async () => {
    handler = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ token: 'abc', padding: 'a'.repeat(64 * 1024) }));
    };
    await expect(
      createBaseRegistry().authenticateBearerFromAuthUrl(
        { headers: {}, url: `${baseUrl()}/v2/image/manifests/latest` },
        `${baseUrl()}/token`,
      ),
    ).rejects.toThrow(/token request failed \(maxContentLength size of 1024 exceeded\)/);
    expect(requestCount).toBe(1);
  });

  test('limits decoded bytes of a compressed token response', async () => {
    const compressed = zlib.gzipSync(
      JSON.stringify({ token: 'abc', padding: 'a'.repeat(4 * 1024 * 1024) }),
    );
    handler = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.setHeader('content-encoding', 'gzip');
      res.end(compressed);
    };
    await expect(
      createBaseRegistry().authenticateBearerFromAuthUrl(
        { headers: {}, url: `${baseUrl()}/v2/image/manifests/latest` },
        `${baseUrl()}/token`,
      ),
    ).rejects.toThrow(/maxContentLength size of 1024 exceeded/);
    expect(requestCount).toBe(1);
  });
});
