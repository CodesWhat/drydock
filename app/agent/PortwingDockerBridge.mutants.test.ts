import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { PortwingDockerBridge } from './PortwingDockerBridge.js';

const noContent = () => ({ statusCode: 204, headers: {}, body: Buffer.alloc(0) });

const bridges: PortwingDockerBridge[] = [];

async function startBridge(
  requestDockerApi: (...args: any[]) => unknown,
  options?: { maxRequestBodyBytes?: number },
) {
  const bridge = new PortwingDockerBridge({ requestDockerApi } as any, options);
  bridges.push(bridge);
  const endpoint = await bridge.start();
  return { bridge, endpoint };
}

function rawRequest(
  url: string,
  options: http.RequestOptions,
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, options, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.once('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    request.once('error', reject);
    if (body !== undefined) {
      request.write(body);
    }
    request.end();
  });
}

function rawWireRequest(port: number, lines: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(lines.join('\r\n'));
    });
    socket.once('error', reject);
    socket.once('close', () => resolve());
    socket.resume();
  });
}

function connectionOutcome(url: string, headers: Record<string, string>) {
  return new Promise<string>((resolve) => {
    const request = http.request(url, { headers, agent: false }, (response) => {
      response.resume();
      resolve(`status ${response.statusCode}`);
    });
    request.setTimeout(1500, () => {
      resolve('hung');
      request.destroy();
    });
    request.once('error', (error: Error) => resolve(error.message));
    request.end();
  });
}

function createMockResponse(overrides: Record<string, unknown> = {}) {
  return {
    headersSent: false,
    statusCode: 200,
    setHeader: vi.fn(),
    end: vi.fn(),
    writeHead: vi.fn(),
    destroy: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    ...overrides,
  };
}

async function callHandle(bridge: PortwingDockerBridge, request: unknown, response: unknown) {
  const internal = bridge as unknown as {
    handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  };
  await internal.handle(request as IncomingMessage, response as ServerResponse);
}

async function failureReason(failure: unknown) {
  const { endpoint } = await startBridge(vi.fn().mockRejectedValue(failure));
  const response = await fetch(`${endpoint.baseUrl}/v1.44/info`, {
    headers: { authorization: endpoint.authorization },
  });
  return { status: response.status, body: await response.json() };
}

describe('PortwingDockerBridge mutation coverage', () => {
  afterEach(async () => {
    for (const bridge of bridges.splice(0)) {
      await bridge.stop();
    }
    vi.restoreAllMocks();
  });

  describe('hop-by-hop request headers', () => {
    test('never reach the agent, while ordinary headers do', async () => {
      const requestDockerApi = vi.fn().mockResolvedValue(noContent());
      const { endpoint } = await startBridge(requestDockerApi);

      await rawWireRequest(endpoint.port, [
        'GET /v1.44/info HTTP/1.1',
        `Host: 127.0.0.1:${endpoint.port}`,
        `Authorization: ${endpoint.authorization}`,
        'X-Ordinary: kept',
        'Connection: close',
        'Keep-Alive: timeout=5',
        'Proxy-Authenticate: none',
        'Proxy-Authorization: none',
        'TE: trailers',
        'Trailer: x-checksum',
        'Upgrade: h2c',
        '',
        '',
      ]);
      await rawRequest(
        `${endpoint.baseUrl}/v1.44/containers/create`,
        { method: 'POST', headers: { authorization: endpoint.authorization } },
        'chunked-body',
      );
      await rawRequest(
        `${endpoint.baseUrl}/v1.44/containers/create`,
        {
          method: 'POST',
          headers: { authorization: endpoint.authorization, 'content-length': '4' },
        },
        'body',
      );

      expect(requestDockerApi).toHaveBeenCalledTimes(3);
      const forwarded = requestDockerApi.mock.calls.map(([, , headers]) => headers);
      expect(forwarded[0]).toHaveProperty('x-ordinary', 'kept');
      const sentNames = new Set(forwarded.flatMap((headers) => Object.keys(headers)));
      for (const name of [
        'authorization',
        'connection',
        'content-length',
        'host',
        'keep-alive',
        'proxy-authenticate',
        'proxy-authorization',
        'te',
        'trailer',
        'transfer-encoding',
        'upgrade',
      ]) {
        expect(sentNames.has(name), name).toBe(false);
      }
    });

    test('a header without a value is dropped instead of forwarded as undefined', async () => {
      const requestDockerApi = vi.fn().mockResolvedValue(noContent());
      const { bridge, endpoint } = await startBridge(requestDockerApi);
      const request = {
        headers: {
          authorization: endpoint.authorization,
          'x-missing': undefined,
          'x-present': 'yes',
        },
        method: 'GET',
        url: '/v1.44/info',
        async *[Symbol.asyncIterator]() {},
      };

      await callHandle(bridge, request, createMockResponse());

      const headers = requestDockerApi.mock.calls[0][2];
      expect(headers).toEqual({ 'x-present': 'yes' });
      expect(Object.hasOwn(headers, 'x-missing')).toBe(false);
    });
  });

  describe('transport failure classification', () => {
    test.each(['ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ERR_NETWORK'])(
      'maps the %s error code to agent-unreachable',
      async (code) => {
        const { status, body } = await failureReason(Object.assign(new Error('x'), { code }));
        expect(status).toBe(502);
        expect(body.reason).toBe('agent-unreachable');
      },
    );

    test('maps ERR_FR_MAX_BODY_LENGTH_EXCEEDED to bad-upstream-response', async () => {
      const { status, body } = await failureReason(
        Object.assign(new Error('x'), { code: 'ERR_FR_MAX_BODY_LENGTH_EXCEEDED' }),
      );
      expect(status).toBe(502);
      expect(body.reason).toBe('bad-upstream-response');
    });

    test('matches maxContentLength anywhere in the message', async () => {
      const { body } = await failureReason(new Error('agent hit maxContentLength of 100'));
      expect(body.reason).toBe('bad-upstream-response');
    });

    test.each(['agent said: Malformed Docker API response', 'agent said: Invalid upstream status'])(
      'only treats "%s" as bad-upstream-response at the start of the message',
      async (message) => {
        const { status, body } = await failureReason(new Error(message));
        expect(status).toBe(502);
        expect(body.reason).toBe('transport-failed');
      },
    );

    test('reads a code three errors deep but no further', async () => {
      const code = { code: 'ECONNREFUSED' };
      const third = await failureReason(
        Object.assign(new Error('x'), { cause: { cause: { ...code } } }),
      );
      expect(third.body.reason).toBe('agent-unreachable');

      const fourth = await failureReason(
        Object.assign(new Error('x'), { cause: { cause: { cause: { ...code } } } }),
      );
      expect(fourth.status).toBe(502);
      expect(fourth.body.reason).toBe('transport-failed');
    });

    test('a null cause ends the walk instead of throwing', async () => {
      const { status, body } = await failureReason(Object.assign(new Error('x'), { cause: null }));
      expect(status).toBe(502);
      expect(body).toEqual({
        message: 'Portwing Docker transport failed',
        reason: 'transport-failed',
      });
    });
  });

  describe('upstream status validation', () => {
    test.each([99, 200.5, Number.NaN, '200', 600])(
      'rejects the upstream status %s as bad-upstream-response',
      async (statusCode) => {
        const { endpoint } = await startBridge(
          vi.fn().mockResolvedValue({ statusCode, headers: {}, body: Buffer.alloc(0) }),
        );
        const response = await fetch(`${endpoint.baseUrl}/v1.44/info`, {
          headers: { authorization: endpoint.authorization },
        });
        expect(response.status).toBe(502);
        expect((await response.json()).reason).toBe('bad-upstream-response');
      },
    );

    test('passes the upper boundary status 599 through', async () => {
      const { endpoint } = await startBridge(
        vi.fn().mockResolvedValue({ statusCode: 599, headers: {}, body: Buffer.from('edge') }),
      );
      const response = await fetch(`${endpoint.baseUrl}/v1.44/info`, {
        headers: { authorization: endpoint.authorization },
      });
      expect(response.status).toBe(599);
      expect(await response.text()).toBe('edge');
    });

    test('accepts the lower boundary status 100 without a transport failure', async () => {
      const requestDockerApi = vi.fn().mockResolvedValue({
        statusCode: 100,
        headers: {},
        body: Buffer.from('x'),
      });
      const { bridge, endpoint } = await startBridge(requestDockerApi);
      const response = createMockResponse();

      await callHandle(
        bridge,
        {
          headers: { authorization: endpoint.authorization },
          method: 'GET',
          url: '/v1.44/info',
          async *[Symbol.asyncIterator]() {},
        },
        response,
      );

      expect(response.writeHead).not.toHaveBeenCalled();
      expect(response.statusCode).toBe(100);
      expect(response.end).toHaveBeenCalledWith(Buffer.from('x'));
    });
  });

  describe('local rejections', () => {
    test('a missing credential gets a plain-text 401 with a body', async () => {
      const { endpoint } = await startBridge(vi.fn());
      const response = await fetch(`${endpoint.baseUrl}/v1.44/info`);
      expect(response.status).toBe(401);
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(await response.text()).toBe('Unauthorized');
    });

    test('an oversized body gets a plain-text 413 with a body', async () => {
      const { endpoint } = await startBridge(vi.fn(), { maxRequestBodyBytes: 4 });
      const response = await fetch(`${endpoint.baseUrl}/v1.44/containers/create`, {
        method: 'POST',
        headers: { authorization: endpoint.authorization },
        body: '12345',
      });
      expect(response.status).toBe(413);
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(await response.text()).toBe('Docker API request body exceeds the bridge limit');
    });

    test('a body exactly at the limit is forwarded', async () => {
      const requestDockerApi = vi.fn().mockResolvedValue(noContent());
      const { endpoint } = await startBridge(requestDockerApi, { maxRequestBodyBytes: 4 });
      const response = await fetch(`${endpoint.baseUrl}/v1.44/containers/create`, {
        method: 'POST',
        headers: { authorization: endpoint.authorization },
        body: '1234',
      });
      expect(response.status).toBe(204);
      expect(requestDockerApi.mock.calls[0][3]).toEqual(Buffer.from('1234'));
    });
  });

  describe('failure after the response started', () => {
    test('destroys the response without writing a second one', async () => {
      const requestDockerApi = vi.fn().mockResolvedValue({
        statusCode: 200,
        headers: {},
        body: Buffer.from('partial'),
      });
      const { bridge, endpoint } = await startBridge(requestDockerApi);
      const response = createMockResponse({
        headersSent: true,
        setHeader: vi.fn(() => {
          throw new Error('write failed');
        }),
      });

      await callHandle(
        bridge,
        {
          headers: { authorization: endpoint.authorization },
          method: 'GET',
          url: '/v1.44/info',
          async *[Symbol.asyncIterator]() {},
        },
        response,
      );

      expect(response.destroy).toHaveBeenCalledTimes(1);
      expect(response.writeHead).not.toHaveBeenCalled();
      expect(response.end).not.toHaveBeenCalled();
    });

    test('a handler that rejects tears the connection down', async () => {
      const { bridge, endpoint } = await startBridge(vi.fn());
      vi.spyOn(bridge as any, 'handle').mockRejectedValue(new Error('handler blew up'));

      const outcome = await connectionOutcome(`${endpoint.baseUrl}/v1.44/info`, {
        authorization: endpoint.authorization,
      });

      expect(outcome).toBe('socket hang up');
    });
  });

  describe('lifecycle', () => {
    test('listens on the loopback interface only and drops its startup error listener', async () => {
      const { bridge } = await startBridge(vi.fn());
      const server = (bridge as unknown as { server: http.Server }).server;

      expect(server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
      expect(server.listenerCount('error')).toBe(0);
    });

    test('tracks open sockets, forgets closed ones, and stop destroys the rest', async () => {
      let rejectPending: ((error: Error) => void) | undefined;
      const requestDockerApi = vi.fn(
        () =>
          new Promise<never>((_resolve, reject) => {
            rejectPending = reject;
          }),
      );
      const { bridge, endpoint } = await startBridge(requestDockerApi);
      const sockets = (bridge as unknown as { sockets: Set<unknown> }).sockets;
      const port = (endpoint as { port: number }).port;

      const abandoned = new Promise<void>((resolve) => {
        const request = http.request(`${endpoint.baseUrl}/v1.44/containers/c1/wait`, {
          method: 'POST',
          agent: false,
          headers: { authorization: endpoint.authorization },
        });
        request.once('error', () => resolve());
        request.end();
        void vi
          .waitFor(() => expect(requestDockerApi).toHaveBeenCalledTimes(1))
          .then(() => {
            expect(sockets.size).toBe(1);
            request.destroy();
          });
      });
      await abandoned;
      await vi.waitFor(() => expect(sockets.size).toBe(0));
      rejectPending?.(new Error('aborted'));

      const held = new Promise<void>((resolve) => {
        const request = http.request(`${endpoint.baseUrl}/v1.44/containers/c2/wait`, {
          method: 'POST',
          agent: false,
          headers: { authorization: endpoint.authorization },
        });
        request.once('error', () => resolve());
        request.end();
      });
      await vi.waitFor(() => expect(requestDockerApi).toHaveBeenCalledTimes(2));
      expect(sockets.size).toBe(1);

      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopped = await Promise.race([
        bridge.stop().then(() => 'stopped'),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve('hung'), 2000);
        }),
      ]);
      clearTimeout(timer);

      expect(stopped).toBe('stopped');
      await held;
      expect(sockets.size).toBe(0);

      const refused = await new Promise<string>((resolve) => {
        const probe = http.request({ host: '127.0.0.1', port, agent: false }, () =>
          resolve('connected'),
        );
        probe.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
        probe.end();
      });
      expect(refused).toBe('ECONNREFUSED');
      rejectPending?.(new Error('aborted'));
    });

    test('start after stop opens a fresh working endpoint', async () => {
      const requestDockerApi = vi.fn().mockResolvedValue(noContent());
      const { bridge, endpoint: first } = await startBridge(requestDockerApi);
      await bridge.stop();

      const second = await bridge.start();

      expect(second).not.toBe(first);
      const response = await fetch(`${second.baseUrl}/v1.44/info`, {
        headers: { authorization: second.authorization },
      });
      expect(response.status).toBe(204);
      expect(bridgeAddress(bridge).port).toBe(second.port);
    });
  });
});

function bridgeAddress(bridge: PortwingDockerBridge): AddressInfo {
  const server = (bridge as unknown as { server: http.Server }).server;
  return server.address() as AddressInfo;
}
