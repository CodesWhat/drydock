import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { rejectBodyDroppingRedirect } from './post-redirect-guard.js';

let server: Server;
let base: string;
let received: { method?: string; body: string }[];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const status = /^\/redirect\/(\d{3})$/.exec(req.url ?? '')?.[1];
      if (status) {
        res.writeHead(Number(status), { Location: '/final' });
        res.end();
        return;
      }
      received.push({ method: req.method, body });
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  received = [];
});

function send(method: string, status: number) {
  return axios({
    method,
    url: `${base}/redirect/${status}`,
    data: method === 'GET' ? undefined : { message: 'hello' },
    proxy: false,
    beforeRedirect: rejectBodyDroppingRedirect,
  });
}

test.each([
  ['POST', 301],
  ['POST', 302],
  ['POST', 303],
  ['PUT', 303],
])('rejects a %s answered with %d before the GET is sent', async (method, status) => {
  await expect(send(method, status)).rejects.toThrow(
    `HTTP ${status} redirect would turn the ${method} into a GET and drop the message`,
  );
  expect(received).toEqual([]);
});

test.each([
  ['POST', 307],
  ['POST', 308],
  ['PUT', 301],
])('follows a %s answered with %d with its body', async (method, status) => {
  await expect(send(method, status)).resolves.toMatchObject({ data: 'ok' });
  expect(received).toEqual([{ method, body: '{"message":"hello"}' }]);
});

test('follows a redirected GET', async () => {
  await expect(send('GET', 302)).resolves.toMatchObject({ data: 'ok' });
});
