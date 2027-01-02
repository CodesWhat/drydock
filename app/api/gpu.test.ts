import { once } from 'node:events';
import express from 'express';
import * as service from '../gpu/service.js';
import { init } from './gpu.js';

vi.mock('../gpu/service.js', () => ({
  getGpuView: vi.fn((range) => ({ data: [], range: range ?? null })),
  subscribeGpuUpdates: vi.fn(() => () => undefined),
}));
vi.mock('./route-scopes.js', () => ({ scoped: vi.fn((_scope, handler) => handler) }));

function app() {
  const server = express();
  server.use('/gpus', init());
  return server;
}

// The address fetch uses, so another suite's server can't hold the same port there.
async function listen() {
  const server = app().listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function get(url: string) {
  const server = await listen();
  try {
    const { port } = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}${url}`);
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
      body: (await response.json()) as Record<string, unknown>,
    };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

describe('GPU API', () => {
  test.each([
    ['/gpus', '1h'],
    ['/gpus?range=1h', '1h'],
    ['/gpus?range=24h', '24h'],
  ])('GET %s answers with the %s history', async (url, range) => {
    const response = await get(url);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: [], range });
    expect(response.cacheControl).toContain('no-store');
  });

  test.each(['/gpus?range=7d', '/gpus?range=1h&range=24h', '/gpus?range='])(
    'GET %s is refused',
    async (url) => {
      const response = await get(url);
      expect(response.status).toBe(400);
      expect(response.body.error).toBe('range must be 1h or 24h');
    },
  );

  test('streams the current view without history, then each update', async () => {
    let update: () => void = () => undefined;
    const unsubscribe = vi.fn();
    vi.mocked(service.subscribeGpuUpdates).mockImplementation((listener) => {
      update = listener;
      return unsubscribe;
    });
    const server = await listen();
    try {
      const { port } = server.address() as { port: number };
      const controller = new AbortController();
      const response = await fetch(`http://127.0.0.1:${port}/gpus/stream`, {
        signal: controller.signal,
      });
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const read = async () => new TextDecoder().decode((await reader.read()).value);
      expect(await read()).toBe('event: dd:gpus\ndata: {"data":[],"range":null}\n\n');
      vi.mocked(service.getGpuView).mockReturnValueOnce({ data: [1] } as never);
      update();
      expect(await read()).toBe('event: dd:gpus\ndata: {"data":[1]}\n\n');
      controller.abort();
      await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalled());
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
