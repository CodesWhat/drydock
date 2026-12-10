import http from 'node:http';
import { afterEach, describe, expect, test } from 'vitest';
import { probeSocketApiVersion } from './socket-version-probe.js';

const MAX_BODY_BYTES = 64 * 1024;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

describe('probeSocketApiVersion mutant killers', () => {
  const servers: http.Server[] = [];

  async function serve(handler: Handler): Promise<string> {
    const socketPath = `/tmp/drydock-mut-probe-${process.pid}-${Math.random().toString(36).slice(2)}.sock`;
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    return socketPath;
  }

  afterEach(async () => {
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers.length = 0;
  });

  function json(res: http.ServerResponse, status: number, body: unknown, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }

  test('issues a GET request', async () => {
    const methods: Array<string | undefined> = [];
    const socketPath = await serve((req, res) => {
      methods.push(req.method);
      json(res, 200, { ApiVersion: '1.44' });
    });

    await expect(probeSocketApiVersion(socketPath)).resolves.toBe('1.44');

    expect(methods).toEqual(['GET']);
  });

  test('follows exactly one redirect hop, never a chain', async () => {
    const urls: Array<string | undefined> = [];
    const socketPath = await serve((req, res) => {
      urls.push(req.url);
      if (urls.length <= 5) {
        res.writeHead(302, { Location: `/hop${urls.length}` });
        res.end();
        return;
      }
      json(res, 200, { ApiVersion: 'too-deep' });
    });

    await expect(probeSocketApiVersion(socketPath)).resolves.toBeUndefined();

    expect(urls).toEqual(['/version', '/hop1']);
  });

  test('does not follow a Location header on a success response', async () => {
    const urls: Array<string | undefined> = [];
    const socketPath = await serve((req, res) => {
      urls.push(req.url);
      if (req.url === '/version') {
        json(res, 200, { ApiVersion: 'from-200' }, { Location: '/elsewhere' });
        return;
      }
      json(res, 200, { ApiVersion: 'from-redirect' });
    });

    await expect(probeSocketApiVersion(socketPath)).resolves.toBe('from-200');

    expect(urls).toEqual(['/version']);
  });

  test('does not follow a redirect status that has no Location header', async () => {
    const urls: Array<string | undefined> = [];
    const socketPath = await serve((req, res) => {
      urls.push(req.url);
      json(res, 302, { ApiVersion: 'from-302' });
    });

    await expect(probeSocketApiVersion(socketPath)).resolves.toBe('from-302');

    expect(urls).toEqual(['/version']);
  });

  test.each([
    [300, 'from-redirect'],
    [399, 'from-redirect'],
    [299, 'from-body'],
    [400, 'from-body'],
  ])('status %i with a Location header resolves to %s', async (status, expected) => {
    const socketPath = await serve((req, res) => {
      if (req.url === '/version') {
        json(res, status, { ApiVersion: 'from-body' }, { Location: '/target' });
        return;
      }
      json(res, 200, { ApiVersion: 'from-redirect' });
    });

    await expect(probeSocketApiVersion(socketPath)).resolves.toBe(expected);
  });

  test('accepts a body of exactly the size cap', async () => {
    const prefix = '{"ApiVersion":"1.44","pad":"';
    const suffix = '"}';
    const padding = 'x'.repeat(MAX_BODY_BYTES - prefix.length - suffix.length);
    const body = `${prefix}${padding}${suffix}`;
    expect(body.length).toBe(MAX_BODY_BYTES);
    const socketPath = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    });

    await expect(probeSocketApiVersion(socketPath)).resolves.toBe('1.44');
  });

  test('rejects a body one byte over the size cap', async () => {
    const prefix = '{"ApiVersion":"1.44","pad":"';
    const suffix = '"}';
    const padding = 'x'.repeat(MAX_BODY_BYTES - prefix.length - suffix.length + 1);
    const socketPath = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(`${prefix}${padding}${suffix}`);
    });

    await expect(probeSocketApiVersion(socketPath)).resolves.toBeUndefined();
  });
});
