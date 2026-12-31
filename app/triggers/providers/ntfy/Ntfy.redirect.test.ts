import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Ntfy from './Ntfy.js';

let start: Server;
let other: Server;
let startUrl: string;
let otherUrl: string;
let callsToOther: number;
let seenHeader: string | string[] | undefined;

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  other = createServer((req, res) => {
    callsToOther += 1;
    req.resume();
    res.end('{"id":"unexpected"}');
  });
  otherUrl = await listen(other);
  start = createServer((req, res) => {
    req.resume();
    switch (req.url) {
      case '/external':
        res.writeHead(307, { Location: otherUrl });
        break;
      case '/same-origin':
        res.writeHead(308, { Location: '/publish' });
        break;
      case '/drops-body':
        res.writeHead(302, { Location: '/publish' });
        break;
      default:
        seenHeader = req.headers['x-custom-auth'];
        res.setHeader('Content-Type', 'application/json');
        res.end('{"id":"published"}');
        return;
    }
    res.end();
  });
  startUrl = await listen(start);
});

afterAll(async () => {
  await Promise.all(
    [start, other].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

beforeEach(() => {
  vi.stubEnv('NO_PROXY', '127.0.0.1');
  callsToOther = 0;
  seenHeader = undefined;
});

afterEach(() => vi.unstubAllEnvs());

function publish(path: string) {
  const ntfy = new Ntfy();
  ntfy.configuration = ntfy.validateConfiguration({
    url: `${startUrl}${path}`,
    auth: { headers: '{"X-Custom-Auth":"fixture-credential"}' },
  });
  return ntfy.sendHttpRequest({ topic: 'abc', message: 'hello' });
}

test('blocks a redirect to a different port before it can receive custom headers', async () => {
  await expect(publish('/external')).rejects.toThrow('would send ntfy headers to another origin');
  expect(callsToOther).toBe(0);
});

test('keeps custom headers on a same-origin redirect that preserves the message', async () => {
  await expect(publish('/same-origin')).resolves.toEqual({ id: 'published' });
  expect(seenHeader).toBe('fixture-credential');
});

test('still blocks a same-origin redirect that would drop the message', async () => {
  await expect(publish('/drops-body')).rejects.toThrow('drop the message');
  expect(seenHeader).toBeUndefined();
});
