import http, { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { createRejectedAsyncMethod } from '../../../test/notification-provider-mocks.js';
import Gotify from './Gotify.js';

const gotify = new Gotify();

const configurationValid = {
  url: 'http://xxx.com',
  token: 'xxx',
  priority: 2,
  mode: 'simple',
  threshold: 'all',
  once: true,
  auto: 'all',
  order: 100,
  simpletitle:
    '${isDigestUpdate ? container.notificationAgentPrefix + "New image available for container " + container.name + container.notificationWatcherSuffix + " (tag " + currentTag + ")" : container.notificationAgentPrefix + "New " + updateKindLabel + " found for container " + container.name + container.notificationWatcherSuffix}',
  simplebody:
    '${isDigestUpdate ? container.notificationAgentPrefix + "Container " + container.name + container.notificationWatcherSuffix + " running tag " + currentTag + " has a newer image available" + digestVersionNote : container.notificationAgentPrefix + "Container " + container.name + container.notificationWatcherSuffix + " running with " + container.updateKind.kind + " " + container.updateKind.localValue + " can be updated to " + container.updateKind.kind + " " + container.updateKind.remoteValue + updateKindNote}${container.securityFastLane ? " (security fast lane: fixes " + container.securityFastLane.fixedCount + " critical or high vulnerabilities)" : ""}${container.result && container.result.link ? "\\n" + container.result.link : ""}',

  batchtitle: '${containers.length} updates available',
  resolvenotifications: false,
  securitymode: 'simple',
  digestcron: '0 8 * * *',
};

beforeEach(async () => {
  vi.resetAllMocks();
});

test('validateConfiguration should return validated configuration when valid', async () => {
  const validatedConfiguration = gotify.validateConfiguration(configurationValid);
  expect(validatedConfiguration).toStrictEqual(configurationValid);
});

test('validateConfiguration should apply default configuration', async () => {
  const validatedConfiguration = gotify.validateConfiguration({
    url: configurationValid.url,
    token: configurationValid.token,
  });
  const { priority, ...expectedWithoutPriority } = configurationValid;
  expect(validatedConfiguration).toStrictEqual(expectedWithoutPriority);
});

test('validateConfiguration should throw error when invalid', async () => {
  const configuration = {
    url: 'git://xxx.com',
  };
  expect(() => {
    gotify.validateConfiguration(configuration);
  }).toThrow();
});

test('validateConfiguration should reject non-http webhook URLs', async () => {
  expect(() => {
    gotify.validateConfiguration({
      url: 'git://xxx.com',
      token: 'xxx',
    });
  }).toThrow();
});

test('maskConfiguration should mask sensitive data', async () => {
  gotify.configuration = configurationValid;
  expect(gotify.maskConfiguration()).toEqual({
    url: configurationValid.url,
    token: '[REDACTED]',
    priority: 2,
    mode: 'simple',
    threshold: 'all',
    once: true,
    auto: 'all',
    order: 100,
    simpletitle: configurationValid.simpletitle,
    simplebody: configurationValid.simplebody,
    batchtitle: configurationValid.batchtitle,
    resolvenotifications: false,
    securitymode: 'simple',
    digestcron: '0 8 * * *',
  });
});

interface Received {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: string;
}

describe('against a Gotify server', () => {
  let server: Server;
  let base: string;
  let received: Received[];
  let reply: { status: number; body: string; headers?: Record<string, string> };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(reply.status, { 'Content-Type': 'application/json', ...reply.headers });
        res.end(reply.body);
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
    reply = { status: 200, body: '{"id":42}' };
  });

  async function register(extra: Record<string, unknown> = {}) {
    const instance = new Gotify();
    await instance.register('trigger', 'gotify', 'test', {
      url: `${base}/sub/`,
      token: 'app-key',
      ...extra,
    });
    return instance;
  }

  const container = {
    name: 'container1',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
  };

  test('trigger should post the message with the app key and return the created message', async () => {
    const instance = await register({ priority: 2 });

    await expect(instance.trigger(container)).resolves.toEqual({ id: 42 });

    expect(received[0]).toMatchObject({ method: 'POST', url: '/sub/message' });
    expect(received[0].headers['x-gotify-key']).toBe('app-key');
    expect(JSON.parse(received[0].body)).toEqual({
      title: expect.stringContaining('container1'),
      message: expect.stringContaining('2.0.0'),
      priority: 2,
    });
  });

  test('trigger should leave out an unset priority', async () => {
    const instance = await register();

    await instance.trigger(container);

    expect(JSON.parse(received[0].body)).not.toHaveProperty('priority');
  });

  test('triggerBatch should post the batch message', async () => {
    const instance = await register();

    await instance.triggerBatch([container, { ...container, name: 'container2' }]);

    expect(JSON.parse(received[0].body).title).toBe('2 updates available');
  });

  test.each([400, 401, 500])(
    'trigger and triggerBatch should reject on HTTP %d',
    async (status) => {
      reply = { status, body: `{"error":"Unauthorized","errorCode":${status}}` };
      const instance = await register();

      await expect(instance.trigger(container)).rejects.toThrow(`status code ${status}`);
      await expect(instance.triggerBatch([container])).rejects.toThrow(`status code ${status}`);
    },
  );

  test('a failed request should not carry the credential in its error', async () => {
    reply = { status: 401, body: '{}' };
    const instance = await register({ clientcredential: 'client-key' });

    for (const request of [
      instance.trigger(container),
      instance.dismiss('watcher_container1', { id: 42 }),
    ]) {
      const error = await request.catch((e) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty('config');
      expect(error).not.toHaveProperty('request');
    }
  });

  test('trigger should reject a redirect that would drop the message', async () => {
    reply = { status: 301, body: '', headers: { Location: '/elsewhere' } };
    const instance = await register();

    await expect(instance.trigger(container)).rejects.toThrow('into a GET');
    expect(received).toHaveLength(1);
  });

  test.each([
    { status: 200, body: '<html>Sign in</html>' },
    { status: 200, body: '{}' },
    { status: 200, body: '{"id":"42"}' },
    { status: 204, body: '' },
  ])('trigger and triggerBatch should reject the response %j', async (response) => {
    reply = response;
    const instance = await register();

    await expect(instance.trigger(container)).rejects.toThrow('did not return a message id');
    await expect(instance.triggerBatch([container])).rejects.toThrow('did not return a message id');
  });

  test.each([301, 307, 308])(
    'dismiss should not take the client credential through a %d redirect',
    async (status) => {
      reply = { status, body: '', headers: { Location: `${base}/elsewhere` } };
      const instance = await register({ clientcredential: 'client-key' });

      await expect(instance.dismiss('watcher_container1', { id: 42 })).rejects.toThrow(
        `status code ${status}`,
      );
      expect(received).toHaveLength(1);
    },
  );

  test('a send should ignore HTTP_PROXY when the Node env proxy is off', async () => {
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:1');
    vi.stubEnv('http_proxy', 'http://127.0.0.1:1');
    vi.stubEnv('NO_PROXY', '');
    vi.stubEnv('no_proxy', '');
    const instance = await register();

    await expect(instance.trigger(container)).resolves.toEqual({ id: 42 });

    vi.unstubAllEnvs();
  });

  test('a send should use the Node env proxy when it is on', async () => {
    const previous = http.globalAgent;
    // What NODE_USE_ENV_PROXY=1 does to the global agent at startup.
    http.globalAgent = new http.Agent({ proxyEnv: { HTTP_PROXY: base } } as http.AgentOptions);
    try {
      const instance = await register({ url: 'http://gotify.invalid' });

      await expect(instance.trigger(container)).resolves.toEqual({ id: 42 });

      expect(received[0].url).toBe('http://gotify.invalid/message');
    } finally {
      http.globalAgent.destroy();
      http.globalAgent = previous;
    }
  });

  test('a send to an https server should use the Node env proxy when it is on', async () => {
    const previous = https.globalAgent;
    const tunnels: string[] = [];
    const onConnect = (req: http.IncomingMessage, socket: { destroy: () => void }) => {
      tunnels.push(req.url as string);
      socket.destroy();
    };
    server.on('connect', onConnect);
    https.globalAgent = new https.Agent({ proxyEnv: { HTTPS_PROXY: base } } as https.AgentOptions);
    try {
      const instance = await register({ url: 'https://gotify.invalid' });

      await expect(instance.trigger(container)).rejects.toThrow();

      expect(tunnels).toEqual(['gotify.invalid:443']);
    } finally {
      https.globalAgent.destroy();
      https.globalAgent = previous;
      server.off('connect', onConnect);
    }
  });

  test('an empty client credential should register, warn and leave messages in place', async () => {
    const instance = new Gotify();
    const warn = vi.fn();
    vi.spyOn(instance, 'initTrigger').mockImplementation(function initWithLogSpy(this: Gotify) {
      vi.spyOn(this.log, 'warn').mockImplementation(warn);
      Gotify.prototype.initTrigger.call(this);
    });
    await instance.register('trigger', 'gotify', 'empty', {
      url: base,
      token: 'app-key',
      clientcredential: '',
      resolvenotifications: true,
    });

    await instance.dismiss('watcher_container1', { id: 42 });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('CLIENTCREDENTIAL'));
    expect(received).toEqual([]);
    await instance.deregisterComponent();
  });

  test('dismiss should delete the message with the client credential', async () => {
    reply = { status: 200, body: '' };
    const instance = await register({ resolvenotifications: true, clientcredential: 'client-key' });

    await instance.dismiss('watcher_container1', { id: 42 });

    expect(received[0]).toMatchObject({ method: 'DELETE', url: '/sub/message/42' });
    expect(received[0].headers['x-gotify-key']).toBe('client-key');
    await instance.deregisterComponent();
  });

  test('dismiss should accept a message that is already gone', async () => {
    reply = { status: 404, body: '{"errorCode":404}' };
    const instance = await register({ clientcredential: 'client-key' });

    await expect(instance.dismiss('watcher_container1', { id: 42 })).resolves.toBeUndefined();
  });

  test.each([401, 500])('dismiss should reject on HTTP %d', async (status) => {
    reply = { status, body: '{"error":"nope"}' };
    const instance = await register({ clientcredential: 'client-key' });

    await expect(instance.dismiss('watcher_container1', { id: 42 })).rejects.toThrow(
      `status code ${status}`,
    );
  });

  test('dismiss should send nothing without a client credential', async () => {
    const instance = await register();

    await instance.dismiss('watcher_container1', { id: 42 });

    expect(received).toEqual([]);
  });

  test.each([{}, undefined])('dismiss should do nothing for the result %j', async (result) => {
    const instance = await register({ clientcredential: 'client-key' });

    await instance.dismiss('watcher_container1', result);

    expect(received).toEqual([]);
  });
});

test('register should warn when resolving notifications without a client credential', async () => {
  const instance = new Gotify();
  const warn = vi.fn();
  vi.spyOn(instance, 'initTrigger').mockImplementation(function initWithLogSpy(this: Gotify) {
    vi.spyOn(this.log, 'warn').mockImplementation(warn);
    Gotify.prototype.initTrigger.call(this);
  });

  await instance.register('trigger', 'gotify', 'test', {
    url: 'http://gotify.example.com',
    token: 'app-key',
    resolvenotifications: true,
  });

  expect(warn).toHaveBeenCalledWith(expect.stringContaining('CLIENTCREDENTIAL'));
  await instance.deregisterComponent();
});

test.each([
  { resolvenotifications: false },
  { resolvenotifications: true, clientcredential: 'client-key' },
])('register should not warn for %j', async (extra) => {
  const instance = new Gotify();
  const warn = vi.fn();
  instance.log = { warn } as unknown as Gotify['log'];
  instance.configuration = extra as unknown as Gotify['configuration'];

  instance.initTrigger();

  expect(warn).not.toHaveBeenCalled();
});

test('maskConfiguration should mask the client credential', () => {
  gotify.configuration = { ...configurationValid, clientcredential: 'client-key' };

  expect(gotify.maskConfiguration()).toMatchObject({
    token: '[REDACTED]',
    clientcredential: '[REDACTED]',
  });
});

test('createRejectedAsyncMethod passes through an Error argument unchanged', async () => {
  const cause = new Error('pre-built error');
  const rejectedFn = createRejectedAsyncMethod(cause);
  await expect(rejectedFn()).rejects.toBe(cause);
});
