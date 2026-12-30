import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import Apprise from './apprise/Apprise.js';
import Bark from './bark/Bark.js';
import Gotify from './gotify/Gotify.js';
import { rejectBodyDroppingRedirect, rejectCredentialRedirect } from './post-redirect-guard.js';
import Prowl from './prowl/Prowl.js';
import Rocketchat from './rocketchat/Rocketchat.js';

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

describe('credential redirects', () => {
  let other: Server;
  let otherBase: string;
  let otherRequests: number;
  let front: Server;
  let frontBase: string;
  let redirect: { status: number; location: string };

  beforeAll(async () => {
    other = createServer((req, res) => {
      otherRequests += 1;
      req.resume();
      req.on('end', () => res.end('{"id":1}'));
    });
    front = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url === '/final') {
          res.end('ok');
          return;
        }
        res.writeHead(redirect.status, { Location: redirect.location });
        res.end();
      });
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
    otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    frontBase = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => other.close(resolve));
    await new Promise((resolve) => front.close(resolve));
  });

  beforeEach(() => {
    otherRequests = 0;
    vi.stubEnv('NO_PROXY', '127.0.0.1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const senders: [string, () => Promise<unknown>][] = [
    [
      'Rocket.Chat',
      () => {
        const trigger = new Rocketchat();
        trigger.configuration = {
          url: frontBase,
          user: { id: 'user' },
          auth: { token: 'secret' },
          channel: '#updates',
        } as never;
        return trigger.postMessage('hello');
      },
    ],
    [
      'Gotify',
      () => {
        const trigger = new Gotify();
        trigger.configuration = { url: frontBase, token: 'secret', priority: 1 } as never;
        return trigger['createMessage']('title', 'hello');
      },
    ],
    [
      'Bark',
      () => {
        const trigger = new Bark();
        trigger.configuration = { url: frontBase, devicekey: 'secret' } as never;
        return trigger.sendMessage('title', 'hello');
      },
    ],
    [
      'Prowl',
      () => {
        const trigger = new Prowl();
        trigger.configuration = {
          url: frontBase,
          apikey: 'secret',
          priority: 0,
          application: 'Drydock',
        } as never;
        return trigger.sendMessage('title', 'hello');
      },
    ],
    [
      'Apprise',
      () => {
        const trigger = new Apprise();
        trigger.configuration = { url: frontBase, urls: 'mailto://user:secret@host' } as never;
        return trigger['sendNotification']('title', 'hello');
      },
    ],
  ];

  test.each(
    senders.flatMap(([name, send]) =>
      [301, 302, 303, 307, 308].map((status) => ({ name, send, status })),
    ),
  )('$name sends nothing to another host on a $status', async ({ send, status }) => {
    redirect = { status, location: `${otherBase}/collect` };
    await expect(send()).rejects.toThrow(`HTTP ${status} redirect would`);
    expect(otherRequests).toBe(0);
  });

  test('follows a 308 on the same host', async () => {
    redirect = { status: 308, location: '/final' };
    await expect(
      axios.post(
        `${frontBase}/start`,
        { message: 'hello' },
        {
          proxy: false,
          beforeRedirect: rejectCredentialRedirect,
        },
      ),
    ).resolves.toMatchObject({ data: 'ok' });
  });

  test.each([
    ['https://chat.example/a', 'http://chat.example/b', true],
    ['https://chat.example/a', 'https://sub.chat.example/b', true],
    ['http://chat.example/a', 'https://chat.example/b', false],
  ])('%s to %s, rejected: %s', (url, href, rejected) => {
    const check = () =>
      rejectCredentialRedirect(
        { method: 'POST', href },
        { statusCode: 308 },
        { method: 'POST', url },
      );
    if (rejected) {
      expect(check).toThrow('would send the credentials to another host or over plain HTTP');
    } else {
      expect(check).not.toThrow();
    }
  });
});
