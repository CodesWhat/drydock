import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { SELF_UPDATE_FINALIZE_SECRET_HEADER } from '../../../api/internal-self-update.js';
import {
  finalizeSelfUpdateOperation,
  postFinalizeCallback,
  type SelfUpdateFinalizeClientConfig,
} from './self-update-finalize-client.js';

interface Seen {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

async function startServer(statusFor: (call: number) => number) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.statusCode = statusFor(seen.length);
      res.end('ok');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { seen, url: `http://127.0.0.1:${port}/api/internal/finalize?probe=1` };
}

function config(
  url: string,
  overrides: Partial<SelfUpdateFinalizeClientConfig> = {},
): SelfUpdateFinalizeClientConfig {
  return {
    finalizeUrl: url,
    finalizeSecret: ['fin', 'alize', '-secret'].join(''),
    operationId: 'op-1',
    status: 'succeeded',
    timeoutMs: 2_000,
    retryIntervalMs: 5,
    ...overrides,
  };
}

describe('postFinalizeCallback request', () => {
  test('posts JSON to the url path and query with the secret header', async () => {
    const { seen, url } = await startServer(() => 200);
    const cfg = config(url);
    await postFinalizeCallback(cfg);
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe('/api/internal/finalize?probe=1');
    expect(seen[0].headers['content-type']).toBe('application/json');
    expect(seen[0].headers[SELF_UPDATE_FINALIZE_SECRET_HEADER]).toBe(cfg.finalizeSecret);
    expect(JSON.parse(seen[0].body)).toEqual({ operationId: 'op-1', status: 'succeeded' });
    expect(seen[0].body).toBe('{"operationId":"op-1","status":"succeeded"}');
  });

  test('includes phase and lastError only when set, and sends the byte length', async () => {
    const { seen, url } = await startServer(() => 200);
    await postFinalizeCallback(
      config(url, { status: 'failed', phase: 'pull', lastError: 'no space left — déjà' }),
    );
    expect(JSON.parse(seen[0].body)).toEqual({
      operationId: 'op-1',
      status: 'failed',
      phase: 'pull',
      lastError: 'no space left — déjà',
    });
    expect(seen[0].headers['content-length']).toBe(String(Buffer.byteLength(seen[0].body)));
    expect(Buffer.byteLength(seen[0].body)).toBeGreaterThan(seen[0].body.length);
  });

  test('omits an empty phase and an empty lastError', async () => {
    const { seen, url } = await startServer(() => 200);
    await postFinalizeCallback(config(url, { phase: '', lastError: '' }));
    expect(Object.keys(JSON.parse(seen[0].body))).toEqual(['operationId', 'status']);
  });
});

describe('postFinalizeCallback response', () => {
  test.each([200, 201, 204, 299])('accepts status %d', async (status) => {
    const { url } = await startServer(() => status);
    await expect(postFinalizeCallback(config(url))).resolves.toBeUndefined();
  });

  test.each([300, 301, 401, 403, 404, 500])('rejects status %d', async (status) => {
    const { url } = await startServer(() => status);
    await expect(postFinalizeCallback(config(url))).rejects.toThrow(
      `Finalize callback rejected with status ${status}`,
    );
  });

  test('rejects when the server is unreachable', async () => {
    const { url } = await startServer(() => 200);
    const dead = new URL(url);
    await Promise.all(
      servers
        .splice(0)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    await expect(postFinalizeCallback(config(dead.toString()))).rejects.toThrow();
  });
});

describe('finalizeSelfUpdateOperation', () => {
  test('retries until the callback is accepted', async () => {
    const { seen, url } = await startServer((call) => (call < 3 ? 503 : 200));
    await expect(finalizeSelfUpdateOperation(config(url))).resolves.toBeUndefined();
    expect(seen).toHaveLength(3);
  });

  test('a zero timeout makes no attempt and reports the timeout', async () => {
    const { seen, url } = await startServer(() => 200);
    await expect(finalizeSelfUpdateOperation(config(url, { timeoutMs: 0 }))).rejects.toThrow(
      'Timed out waiting for self-update finalize callback',
    );
    expect(seen).toHaveLength(0);
  });

  test('throws the last callback error once the deadline passes', async () => {
    const { seen, url } = await startServer(() => 500);
    await expect(
      finalizeSelfUpdateOperation(config(url, { timeoutMs: 60, retryIntervalMs: 10 })),
    ).rejects.toThrow('Finalize callback rejected with status 500');
    expect(seen.length).toBeGreaterThanOrEqual(2);
  });
});
