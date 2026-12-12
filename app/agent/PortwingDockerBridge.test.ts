import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import Dockerode from 'dockerode';
import { describe, expect, test, vi } from 'vitest';
import { DOCKER_API_OPERATIONS } from '../docker/api-surface.js';
import {
  AGENT_RESPONSE_TIMEOUT_MESSAGE,
  AgentConnectionLostError,
  AgentRequestTimeoutError,
  AgentResponseTimeoutError,
} from './AgentRequestTimeoutError.js';
import { PortwingDockerBridge } from './PortwingDockerBridge.js';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('PortwingDockerBridge', () => {
  test('start is idempotent and stop before start is a no-op', async () => {
    const bridge = new PortwingDockerBridge({ requestDockerApi: vi.fn() });

    await expect(bridge.stop()).resolves.toBeUndefined();
    const endpoint = await bridge.start();
    try {
      await expect(bridge.start()).resolves.toBe(endpoint);
    } finally {
      await bridge.stop();
    }
  });

  test('fails closed when the listening server does not expose a TCP address', async () => {
    const address = vi.spyOn(http.Server.prototype, 'address').mockReturnValueOnce(null);
    const bridge = new PortwingDockerBridge({ requestDockerApi: vi.fn() });

    try {
      await expect(bridge.start()).rejects.toThrow(
        'Unable to determine Portwing Docker bridge address',
      );
    } finally {
      address.mockRestore();
      await bridge.stop();
    }
  });

  test('propagates a loopback listen error', async () => {
    const listen = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (
      this: http.Server,
    ) {
      queueMicrotask(() => this.emit('error', new Error('loopback listen failed')));
      return this;
    });
    const bridge = new PortwingDockerBridge({ requestDockerApi: vi.fn() });

    try {
      await expect(bridge.start()).rejects.toThrow('loopback listen failed');
    } finally {
      listen.mockRestore();
      await bridge.stop();
    }
  });

  test('round-trips a real Dockerode version request with the bridge bearer header', async () => {
    const requestDockerApi = vi.fn().mockResolvedValue({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(
        JSON.stringify({
          Version: '27.1.1',
          ApiVersion: '1.46',
          MinAPIVersion: '1.24',
          GitCommit: 'test',
          GoVersion: 'go1.23',
          Os: 'linux',
          Arch: 'amd64',
          KernelVersion: '6.8',
          BuildTime: '2026-08-01T00:00:00Z',
        }),
      ),
    });
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();
    const dockerApi = new Dockerode({
      host: endpoint.host,
      port: endpoint.port,
      protocol: 'http',
      headers: { Authorization: endpoint.authorization },
    });

    try {
      await expect(dockerApi.version()).resolves.toEqual(
        expect.objectContaining({ Version: '27.1.1', ApiVersion: '1.46' }),
      );
      expect(requestDockerApi).toHaveBeenCalledWith(
        'GET',
        '/version',
        expect.any(Object),
        undefined,
        { signal: expect.any(AbortSignal) },
      );
    } finally {
      await bridge.stop();
    }
  });

  test('round-trips real Dockerode start, stop, restart, and inspect operations', async () => {
    const requestDockerApi = vi.fn((method: string, target: string) => {
      if (method === 'GET' && target === '/containers/c1/json') {
        return Promise.resolve({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ Id: 'c1', State: { Status: 'running' } })),
        });
      }
      return Promise.resolve({ statusCode: 204, headers: {}, body: Buffer.alloc(0) });
    });
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();
    const dockerApi = new Dockerode({
      host: endpoint.host,
      port: endpoint.port,
      protocol: 'http',
      headers: { Authorization: endpoint.authorization },
    });
    const container = dockerApi.getContainer('c1');

    try {
      await container.start();
      await container.stop();
      await container.restart();
      await expect(container.inspect()).resolves.toEqual(
        expect.objectContaining({ Id: 'c1', State: { Status: 'running' } }),
      );
      expect(requestDockerApi.mock.calls.map(([method, target]) => [method, target])).toEqual([
        ['POST', '/containers/c1/start'],
        ['POST', '/containers/c1/stop'],
        ['POST', '/containers/c1/restart'],
        ['GET', '/containers/c1/json'],
      ]);
    } finally {
      await bridge.stop();
    }
  });

  test('authenticates the local request and forwards the exact Docker target, headers, and body', async () => {
    const requestDockerApi = vi.fn().mockResolvedValue({
      statusCode: 201,
      headers: { 'content-type': 'application/json', 'x-docker-id': 'created' },
      body: Buffer.from('{"Id":"c1"}'),
    });
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      const response = await fetch(`${endpoint.baseUrl}/v1.44/containers/create?name=web%2Fblue`, {
        method: 'POST',
        headers: {
          authorization: endpoint.authorization,
          'content-type': 'application/json',
          'x-registry-auth': 'registry-token',
        },
        body: '{"Image":"nginx:latest"}',
      });

      expect(response.status).toBe(201);
      expect(response.headers.get('x-docker-id')).toBe('created');
      expect(await response.text()).toBe('{"Id":"c1"}');
      expect(requestDockerApi).toHaveBeenCalledWith(
        'POST',
        '/v1.44/containers/create?name=web%2Fblue',
        expect.objectContaining({
          'content-type': 'application/json',
          'x-registry-auth': 'registry-token',
        }),
        Buffer.from('{"Image":"nginx:latest"}'),
        { signal: expect.any(AbortSignal) },
      );
      expect(requestDockerApi.mock.calls[0][2]).not.toHaveProperty('authorization');
    } finally {
      await bridge.stop();
    }
  });

  test('rejects unauthenticated local callers before invoking the remote agent', async () => {
    const requestDockerApi = vi.fn();
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      const response = await fetch(`${endpoint.baseUrl}/v1.44/info`);
      expect(response.status).toBe(401);
      expect(requestDockerApi).not.toHaveBeenCalled();
    } finally {
      await bridge.stop();
    }
  });

  test('rejects a same-length incorrect bearer token with a constant-time comparison', async () => {
    const requestDockerApi = vi.fn();
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      const replacement = endpoint.authorization.endsWith('a') ? 'b' : 'a';
      const wrongAuthorization = `${endpoint.authorization.slice(0, -1)}${replacement}`;
      const response = await fetch(`${endpoint.baseUrl}/v1.44/info`, {
        headers: { authorization: wrongAuthorization },
      });
      expect(response.status).toBe(401);
      expect(requestDockerApi).not.toHaveBeenCalled();
    } finally {
      await bridge.stop();
    }
  });

  test('bounds request bodies and returns 413 without forwarding oversized payloads', async () => {
    const requestDockerApi = vi.fn();
    const bridge = new PortwingDockerBridge({ requestDockerApi }, { maxRequestBodyBytes: 4 });
    const endpoint = await bridge.start();

    try {
      const response = await fetch(`${endpoint.baseUrl}/v1.44/containers/create`, {
        method: 'POST',
        headers: { authorization: endpoint.authorization },
        body: '12345',
      });
      expect(response.status).toBe(413);
      expect(requestDockerApi).not.toHaveBeenCalled();
    } finally {
      await bridge.stop();
    }
  });

  test('contains an aborted request body without an unhandled rejection', async () => {
    const requestDockerApi = vi.fn();
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();
    const bodyReadStarted = deferred<void>();
    const bodyReadSettled = deferred<void>();
    const internal = bridge as unknown as {
      readBody: (request: IncomingMessage) => Promise<Buffer | undefined>;
    };
    const originalReadBody = internal.readBody.bind(bridge);
    const readBody = vi
      .spyOn(internal, 'readBody')
      .mockImplementation(async (request: IncomingMessage) => {
        bodyReadStarted.resolve(undefined);
        return originalReadBody(request).finally(() => {
          bodyReadSettled.resolve(undefined);
        });
      });

    try {
      const clientClosed = new Promise<void>((resolve) => {
        const request = http.request(`${endpoint.baseUrl}/v1.44/containers/create`, {
          method: 'POST',
          headers: {
            authorization: endpoint.authorization,
            'content-length': '10',
          },
        });
        request.once('error', () => resolve());
        request.flushHeaders();
        void bodyReadStarted.promise.then(() => {
          request.write('part');
          request.destroy(new Error('intentional client abort'));
        });
      });

      await clientClosed;
      await bodyReadSettled.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(readBody).toHaveBeenCalledOnce();
      expect(requestDockerApi).not.toHaveBeenCalled();
    } finally {
      readBody.mockRestore();
      await bridge.stop();
    }
  });

  test('keeps concurrent responses correlated when the remote requests complete out of order', async () => {
    const first = deferred<{
      statusCode: number;
      headers: Record<string, never>;
      body: Buffer;
    }>();
    const second = deferred<{
      statusCode: number;
      headers: Record<string, never>;
      body: Buffer;
    }>();
    const requestDockerApi = vi.fn((_, target: string) =>
      target.includes('/first/') ? first.promise : second.promise,
    );
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      const firstResponse = fetch(`${endpoint.baseUrl}/v1.44/containers/first/json`, {
        headers: { authorization: endpoint.authorization },
      });
      const secondResponse = fetch(`${endpoint.baseUrl}/v1.44/containers/second/json`, {
        headers: { authorization: endpoint.authorization },
      });
      await vi.waitFor(() => expect(requestDockerApi).toHaveBeenCalledTimes(2));

      second.resolve({ statusCode: 200, headers: {}, body: Buffer.from('second') });
      first.resolve({ statusCode: 200, headers: {}, body: Buffer.from('first') });

      expect(await (await firstResponse).text()).toBe('first');
      expect(await (await secondResponse).text()).toBe('second');
    } finally {
      await bridge.stop();
    }
  });

  test('maps transport failures to a bounded 502 response without leaking error detail', async () => {
    const requestDockerApi = vi.fn().mockRejectedValue(new Error('secret upstream detail'));
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      const response = await fetch(`${endpoint.baseUrl}/v1.44/info`, {
        headers: { authorization: endpoint.authorization },
      });
      expect(response.status).toBe(502);
      const body = await response.text();
      expect(body).toContain('Portwing Docker transport failed');
      expect(body).not.toContain('secret upstream detail');
    } finally {
      await bridge.stop();
    }
  });

  test('answers a controller-side response timeout with its own reason, 504 and message', async () => {
    const requestDockerApi = vi
      .fn()
      .mockRejectedValue(new AgentResponseTimeoutError('Request abc timed out after 80000ms'));
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      const response = await fetch(`${endpoint.baseUrl}/v1.44/containers/a/stop?t=60`, {
        method: 'POST',
        headers: { authorization: endpoint.authorization },
      });
      expect(response.status).toBe(504);
      expect(await response.json()).toEqual({
        message: AGENT_RESPONSE_TIMEOUT_MESSAGE,
        reason: 'response-timeout',
      });
    } finally {
      await bridge.stop();
    }
  });

  test('answers a connection that dropped after the request was sent with response-timeout and 504', async () => {
    const requestDockerApi = vi.fn().mockRejectedValue(new AgentConnectionLostError());
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      const response = await fetch(`${endpoint.baseUrl}/v1.44/containers/a/stop?t=60`, {
        method: 'POST',
        headers: { authorization: endpoint.authorization },
      });
      expect(response.status).toBe(504);
      expect(await response.json()).toEqual({
        message: AGENT_RESPONSE_TIMEOUT_MESSAGE,
        reason: 'response-timeout',
      });
    } finally {
      await bridge.stop();
    }
  });

  test('keeps an agent-reported request timeout on request-timeout', async () => {
    const requestDockerApi = vi.fn().mockRejectedValue(new AgentRequestTimeoutError());
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      const response = await fetch(`${endpoint.baseUrl}/v1.44/containers/a/stop?t=60`, {
        method: 'POST',
        headers: { authorization: endpoint.authorization },
      });
      expect(response.status).toBe(504);
      expect((await response.json()).reason).toBe('request-timeout');
    } finally {
      await bridge.stop();
    }
  });

  test.each([
    [
      'timeout',
      Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' }),
      504,
    ],
    [
      'timeout',
      Object.assign(new Error('timeout of 30000ms exceeded'), {
        code: 'ECONNABORTED',
        requestConnected: true,
      }),
      504,
    ],
    [
      'agent-unreachable',
      Object.assign(new Error('timeout of 30000ms exceeded'), {
        code: 'ECONNABORTED',
        requestConnected: false,
      }),
      502,
    ],
    [
      'agent-unreachable',
      Object.assign(new Error('getaddrinfo ENOTFOUND timeout-agent.internal'), {
        code: 'ENOTFOUND',
      }),
      502,
    ],
    [
      'agent-unreachable',
      Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      502,
    ],
    ['timeout', new Error('Request abc timed out after 30000ms'), 504],
    ['request-timeout', new AgentRequestTimeoutError('docker request exceeded 1m'), 504],
    [
      'agent-unreachable',
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      502,
    ],
    [
      'agent-unreachable',
      Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }),
      502,
    ],
    ['agent-unreachable', Object.assign(new Error('x'), { cause: { code: 'EAI_AGAIN' } }), 502],
    ['agent-unreachable', new Error('connection closed'), 502],
    ['bad-upstream-response', new Error('Malformed Docker API response from edge agent'), 502],
    ['bad-upstream-response', Object.assign(new Error('x'), { code: 'ERR_BAD_RESPONSE' }), 502],
    [
      'bad-upstream-response',
      Object.assign(new Error('Parse Error: Invalid character in Content-Length'), {
        code: 'HPE_INVALID_CONTENT_LENGTH',
      }),
      502,
    ],
    [
      'bad-upstream-response',
      Object.assign(new Error('x'), { cause: { code: 'HPE_INVALID_HEADER_TOKEN' } }),
      502,
    ],
    ['transport-failed', new Error('secret upstream detail'), 502],
    ['transport-failed', 'not an error', 502],
  ])(
    'classifies a %s failure as a JSON response with a reason',
    async (reason, failure, status) => {
      const requestDockerApi = vi.fn().mockRejectedValue(failure);
      const bridge = new PortwingDockerBridge({ requestDockerApi });
      const endpoint = await bridge.start();

      try {
        const response = await fetch(`${endpoint.baseUrl}/v1.44/images/prune`, {
          method: 'POST',
          headers: { authorization: endpoint.authorization },
        });
        expect(response.status).toBe(status);
        expect(response.headers.get('content-type')).toContain('application/json');
        expect(await response.json()).toEqual({
          message: 'Portwing Docker transport failed',
          reason,
        });
      } finally {
        await bridge.stop();
      }
    },
  );

  test('cancels the remote request when the Docker client goes away mid-flight', async () => {
    const started = deferred<AbortSignal>();
    const requestDockerApi = vi.fn(
      (_method: string, _target: string, _headers: unknown, _body: unknown, options: any) => {
        started.resolve(options.signal);
        return new Promise<never>((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      },
    );
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();
    const controller = new AbortController();

    try {
      const pending = fetch(`${endpoint.baseUrl}/v1.44/containers/c1/wait`, {
        method: 'POST',
        headers: { authorization: endpoint.authorization },
        signal: controller.signal,
      }).catch((error: unknown) => error);
      const signal = await started.promise;
      expect(signal.aborted).toBe(false);
      controller.abort();
      await pending;
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
    } finally {
      await bridge.stop();
    }
  });

  test('a finished request leaves nothing listening for a later close', async () => {
    const signals: AbortSignal[] = [];
    const requestDockerApi = vi.fn(
      (_method: string, _target: string, _headers: unknown, _body: unknown, options: any) => {
        signals.push(options.signal);
        return Promise.resolve({ statusCode: 204, headers: {}, body: Buffer.alloc(0) });
      },
    );
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      await fetch(`${endpoint.baseUrl}/v1.44/containers/c1/start`, {
        method: 'POST',
        headers: { authorization: endpoint.authorization },
      });
      await bridge.stop();
      expect(signals[0].aborted).toBe(false);
    } finally {
      await bridge.stop();
    }
  });

  test('classifies an invalid upstream status as a bad upstream response', async () => {
    const requestDockerApi = vi
      .fn()
      .mockResolvedValue({ statusCode: 700, headers: {}, body: Buffer.alloc(0) });
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      const response = await fetch(`${endpoint.baseUrl}/v1.44/info`, {
        headers: { authorization: endpoint.authorization },
      });
      expect(response.status).toBe(502);
      expect((await response.json()).reason).toBe('bad-upstream-response');
    } finally {
      await bridge.stop();
    }
  });

  test('rejects invalid upstream status codes and strips hop-by-hop response headers', async () => {
    const requestDockerApi = vi
      .fn()
      .mockResolvedValueOnce({ statusCode: 700, headers: {}, body: Buffer.alloc(0) })
      .mockResolvedValueOnce({
        statusCode: 200,
        headers: { connection: 'upgrade', 'x-forwarded-result': 'ok' },
        body: Buffer.from('ok'),
      });
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      const invalid = await fetch(`${endpoint.baseUrl}/v1.44/info`, {
        headers: { authorization: endpoint.authorization },
      });
      expect(invalid.status).toBe(502);

      const valid = await fetch(`${endpoint.baseUrl}/v1.44/info`, {
        headers: { authorization: endpoint.authorization },
      });
      expect(valid.status).toBe(200);
      expect(valid.headers.get('x-forwarded-result')).toBe('ok');
      expect(valid.headers.get('connection')).not.toBe('upgrade');
    } finally {
      await bridge.stop();
    }
  });

  test('normalizes array request headers and non-buffer request chunks', async () => {
    const requestDockerApi = vi.fn().mockResolvedValue({
      statusCode: 204,
      headers: {},
      body: Buffer.alloc(0),
    });
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();

    try {
      await new Promise<void>((resolve, reject) => {
        const request = http.request(
          `${endpoint.baseUrl}/v1.44/info`,
          {
            headers: {
              authorization: endpoint.authorization,
              'set-cookie': ['one=1', 'two=2'],
            },
          },
          (response) => {
            response.resume();
            response.once('end', resolve);
          },
        );
        request.once('error', reject);
        request.end();
      });
      expect(requestDockerApi).toHaveBeenCalledWith(
        'GET',
        '/v1.44/info',
        expect.objectContaining({ 'set-cookie': 'one=1, two=2' }),
        undefined,
        { signal: expect.any(AbortSignal) },
      );

      const readBody = bridge as unknown as {
        readBody: (request: AsyncIterable<string>) => Promise<Buffer | undefined>;
      };
      const syntheticRequest = {
        async *[Symbol.asyncIterator]() {
          yield 'text-chunk';
        },
      };
      await expect(readBody.readBody(syntheticRequest)).resolves.toEqual(Buffer.from('text-chunk'));
    } finally {
      await bridge.stop();
    }
  });

  test('defaults missing request method and URL in the internal request boundary', async () => {
    const requestDockerApi = vi.fn().mockResolvedValue({
      statusCode: 204,
      headers: {},
      body: Buffer.alloc(0),
    });
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();
    const request = {
      headers: { authorization: endpoint.authorization },
      method: undefined,
      url: undefined,
      async *[Symbol.asyncIterator]() {},
    } as unknown as IncomingMessage;
    const defaultedRequest = { ...request, url: '/info' } as unknown as IncomingMessage;
    const response = {
      headersSent: false,
      statusCode: 200,
      setHeader: vi.fn(),
      end: vi.fn(),
      writeHead: vi.fn(),
      destroy: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
    } as unknown as ServerResponse;

    try {
      const internal = bridge as unknown as {
        handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
      };
      await internal.handle(defaultedRequest, response);
      expect(requestDockerApi).toHaveBeenCalledWith('GET', '/info', {}, undefined, {
        signal: expect.any(AbortSignal),
      });

      // A missing URL defaults to `/`, which is not a Drydock route.
      requestDockerApi.mockClear();
      await internal.handle(request, response);
      expect(requestDockerApi).not.toHaveBeenCalled();
      expect(response.writeHead).toHaveBeenLastCalledWith(403, expect.any(Object));
      expect(response.end).toHaveBeenLastCalledWith(
        JSON.stringify({ message: 'drydock bridge: GET / is not allowed' }),
      );
    } finally {
      await bridge.stop();
    }
  });

  test('destroys a response when transport failure happens after headers are sent', async () => {
    const requestDockerApi = vi.fn().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: Buffer.from('partial'),
    });
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();
    const originalSetHeader = http.ServerResponse.prototype.setHeader;
    const setHeader = vi
      .spyOn(http.ServerResponse.prototype, 'setHeader')
      .mockImplementation(function (this: ServerResponse, name, value) {
        if (String(name).toLowerCase() === 'content-length') {
          this.flushHeaders();
          throw new Error('response failed after headers');
        }
        return originalSetHeader.call(this, name, value);
      });

    try {
      const response = await fetch(`${endpoint.baseUrl}/v1.44/info`, {
        headers: { authorization: endpoint.authorization },
      });
      await expect(response.arrayBuffer()).rejects.toThrow();
    } finally {
      setHeader.mockRestore();
      await bridge.stop();
    }
  });
});

describe('PortwingDockerBridge route allowlist', () => {
  // fetch() normalizes `..` and rewrites the target, so the raw request line is
  // sent with node:http, which leaves the path alone.
  function rawRequest(
    endpoint: { host: string; port: number; authorization: string },
    method: string,
    target: string,
    authorized = true,
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: endpoint.host,
          port: endpoint.port,
          method,
          path: target,
          agent: false,
          headers: authorized ? { authorization: endpoint.authorization } : {},
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.once('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      request.once('error', reject);
      request.end();
    });
  }

  async function startBridge() {
    const requestDockerApi = vi.fn().mockResolvedValue({
      statusCode: 200,
      headers: {},
      body: Buffer.from('ok'),
    });
    const bridge = new PortwingDockerBridge({ requestDockerApi });
    const endpoint = await bridge.start();
    return { bridge, endpoint, requestDockerApi };
  }

  const concrete = (template: string) =>
    template.replace('{name}', 'ghcr.io/owner/repo:1.2.3').replace('{id}', 'abc123');

  const allowedRoutes = Object.entries(DOCKER_API_OPERATIONS).flatMap(([operation, entry]) =>
    entry.endpoints.map((endpoint) => ({
      operation,
      method: endpoint.method,
      path: concrete(endpoint.path),
    })),
  );

  test.each(allowedRoutes)(
    'forwards $method $path ($operation), with and without a version prefix',
    async ({ method, path }) => {
      const { bridge, endpoint, requestDockerApi } = await startBridge();
      try {
        for (const target of [path, `/v1.44${path}?x=1`]) {
          const response = await rawRequest(endpoint, method, target);
          expect(response.status, target).toBe(200);
          expect(response.body).toBe('ok');
          expect(requestDockerApi).toHaveBeenLastCalledWith(
            method,
            target,
            expect.any(Object),
            undefined,
            { signal: expect.any(AbortSignal) },
          );
        }
        expect(requestDockerApi).toHaveBeenCalledTimes(2);
      } finally {
        await bridge.stop();
      }
    },
  );

  test.each([
    ['POST', '/v1.44/swarm/init', '/v1.44/swarm/init'],
    ['GET', '/swarm', '/swarm'],
    ['GET', '/plugins', '/plugins'],
    ['POST', '/build?t=x', '/build'],
    ['GET', '/volumes/x', '/volumes/x'],
    ['DELETE', '/volumes', '/volumes'],
    ['POST', '/volumes/create', '/volumes/create'],
    ['POST', '/containers/abc123/update', '/containers/abc123/update'],
    ['GET', '/containers/abc123/export', '/containers/abc123/export'],
    ['GET', '/images/get', '/images/get'],
    // Allowed with POST, so the wrong method alone is a denial.
    ['GET', '/containers/abc123/start', '/containers/abc123/start'],
  ])('denies %s %s with 403', async (method, target, deniedPath) => {
    const { bridge, endpoint, requestDockerApi } = await startBridge();
    try {
      const response = await rawRequest(endpoint, method, target);
      expect(response.status).toBe(403);
      expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
      expect(JSON.parse(response.body)).toEqual({
        message: `drydock bridge: ${method} ${deniedPath} is not allowed`,
      });
      expect(requestDockerApi).not.toHaveBeenCalled();
    } finally {
      await bridge.stop();
    }
  });

  test.each([
    '/containers/abc123/../../swarm',
    '/v1.44/containers/../plugins',
    '/containers/abc123%2F..%2F..%2Fswarm/json',
    '/containers/%2e%2e/json',
    '/containers/abc123/json%2f..%2f..%2fswarm',
    '/containers//json',
    '/containers/a\\b/json',
  ])('denies the traversal attempt %s', async (target) => {
    const { bridge, endpoint, requestDockerApi } = await startBridge();
    try {
      const response = await rawRequest(endpoint, 'GET', target);
      expect(response.status).toBe(403);
      expect(JSON.parse(response.body).message).toMatch(/^drydock bridge: GET .* is not allowed$/);
      expect(requestDockerApi).not.toHaveBeenCalled();
    } finally {
      await bridge.stop();
    }
  });

  test('checks the bearer credential before the allowlist', async () => {
    const { bridge, endpoint, requestDockerApi } = await startBridge();
    try {
      const response = await rawRequest(endpoint, 'GET', '/swarm', false);
      expect(response.status).toBe(401);
      expect(requestDockerApi).not.toHaveBeenCalled();
    } finally {
      await bridge.stop();
    }
  });

  test('keeps serving allowed requests after a denied one on the same bridge', async () => {
    const { bridge, endpoint, requestDockerApi } = await startBridge();
    try {
      expect((await rawRequest(endpoint, 'POST', '/build')).status).toBe(403);
      expect((await rawRequest(endpoint, 'GET', '/v1.44/version')).status).toBe(200);
      expect(requestDockerApi).toHaveBeenCalledTimes(1);
    } finally {
      await bridge.stop();
    }
  });

  test('round-trips real Dockerode image inspect and container remove through the allowlist', async () => {
    const { bridge, endpoint, requestDockerApi } = await startBridge();
    const dockerApi = new Dockerode({
      host: endpoint.host,
      port: endpoint.port,
      protocol: 'http',
      headers: { Authorization: endpoint.authorization },
    });
    requestDockerApi.mockImplementation((method: string) =>
      Promise.resolve(
        method === 'DELETE'
          ? { statusCode: 204, headers: {}, body: Buffer.alloc(0) }
          : {
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: Buffer.from('{"Id":"sha256:1"}'),
            },
      ),
    );
    try {
      await dockerApi.getImage('ghcr.io/owner/repo:1.2.3').inspect();
      await dockerApi.getContainer('c1').remove({ force: true });
      expect(requestDockerApi.mock.calls.map(([method, target]) => [method, target])).toEqual([
        ['GET', '/images/ghcr.io/owner/repo:1.2.3/json'],
        ['DELETE', '/containers/c1?force=true'],
      ]);
    } finally {
      await bridge.stop();
    }
  });
});
