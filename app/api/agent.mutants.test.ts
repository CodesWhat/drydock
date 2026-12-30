import { createMockRequest, createMockResponse } from '../test/helpers.js';

const { mockRouter, mockGetAgent, mockRecordAuditEvent } = vi.hoisted(() => ({
  mockRecordAuditEvent: vi.fn(),
  mockRouter: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
  mockGetAgent: vi.fn(),
}));

vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('../agent', () => ({
  getAgents: vi.fn(() => []),
  getAgent: mockGetAgent,
}));

vi.mock('../store/container.js', () => ({
  getContainersRaw: vi.fn(() => []),
  getContainersForStats: vi.fn(() => []),
}));

import { getAgents } from '../agent/index.js';
import { AudiencePinUnavailableError } from '../agent/portwing-audience.js';
import { formatLogDisplayTimestamp } from '../log/display-timestamp.js';
import { getContainersForStats } from '../store/container.js';
import * as agentRouter from './agent.js';
import { getRouteRoleFloor, getRouteScope } from './route-scopes.js';

type Handler = (req: unknown, res: ReturnType<typeof createMockResponse>) => unknown;

function routeHandler(method: 'get' | 'post' | 'delete', path: string): Handler {
  agentRouter.init();
  const handler = mockRouter[method].mock.calls.find((call) => call[0] === path)?.[1];
  expect(handler).toBeTypeOf('function');
  return handler as Handler;
}

function lastJson(response: ReturnType<typeof createMockResponse>) {
  return (response.json as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];
}

const sessionPrincipal = { kind: 'session', username: 'operator' };
const recoveryPrincipal = {
  kind: 'session',
  username: 'operator',
  identity: { type: 'local', assurance: 'recovery' },
};

function apiKeyPrincipal(scopes: string[]) {
  return { kind: 'api-key', username: 'robot', keyId: 'abcdef012345', scopes };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAgents).mockReturnValue([]);
  vi.mocked(getContainersForStats).mockReturnValue([]);
});

describe('agent list projection', () => {
  const secret = 'x'.repeat(24);

  function listItem(agent: Record<string, unknown>) {
    vi.mocked(getAgents).mockReturnValue([agent] as never);
    const response = createMockResponse();
    routeHandler('get', '/')({}, response);
    return { response, item: lastJson(response).data[0] as Record<string, unknown> };
  }

  test('survives an agent that has not reported its info yet', () => {
    const { response, item } = listItem({
      name: 'fresh',
      config: { host: 'fresh.example.test', port: 3000 },
      isConnected: false,
    });

    expect(response.status).toHaveBeenCalledWith(200);
    expect(item.name).toBe('fresh');
    for (const field of [
      'version',
      'build',
      'os',
      'arch',
      'cpus',
      'memoryGb',
      'uptimeSeconds',
      'lastSeen',
      'logLevel',
      'pollInterval',
    ]) {
      expect(item[field]).toBeUndefined();
    }
  });

  test('passes through the log level and poll interval the agent reported', () => {
    const { item } = listItem({
      name: 'a',
      config: { host: 'h', port: 1 },
      isConnected: true,
      info: { logLevel: 'debug', pollInterval: 30 },
    });

    expect(item.logLevel).toBe('debug');
    expect(item.pollInterval).toBe(30);
  });

  test.each([
    [true, true],
    [false, false],
    [undefined, false],
    ['yes', false],
    [1, false],
  ])('reports isPortwing %j as portwing %j', (isPortwing, expected) => {
    const { item } = listItem({
      name: 'a',
      config: { host: 'h', port: 1 },
      isConnected: true,
      info: {},
      isPortwing,
    });

    expect(item.portwing).toBe(expected);
  });

  test('never hands out the agent secret or any connection credential', () => {
    const { response, item } = listItem({
      name: 'a',
      config: {
        host: 'h',
        port: 1,
        secret,
        secretfile: `/run/${secret}`,
        cafile: `/ca/${secret}`,
        certfile: `/cert/${secret}`,
        keyfile: `/key/${secret}`,
      },
      secret,
      isConnected: true,
      info: { version: '1' },
      audiencePin: { agentId: 'agent-a', source: 'pin' },
    });

    expect(JSON.stringify(lastJson(response))).not.toContain(secret);
    expect(Object.keys(item).sort()).toStrictEqual(
      [
        'arch',
        'audiencePin',
        'authFailure',
        'build',
        'connected',
        'containers',
        'cpus',
        'host',
        'hostMetricsUnavailable',
        'images',
        'lastSeen',
        'logLevel',
        'memoryGb',
        'name',
        'os',
        'pollInterval',
        'port',
        'portwing',
        'uptimeSeconds',
        'version',
        'warnings',
      ].sort(),
    );
  });

  test('counts a container only when its agent is a string equal to an agent name', () => {
    // Agent names are strings in production. A non-string name that equals a
    // non-string container.agent would be counted if the typeof guard went.
    vi.mocked(getContainersForStats).mockReturnValue([
      { id: 'c1', agent: 42, status: 'running', image: { id: 'img' } },
    ] as never);
    const { item } = listItem({
      name: 42,
      config: { host: 'h', port: 1 },
      isConnected: true,
      info: {},
    });

    expect(item.containers).toStrictEqual({
      total: 0,
      running: 0,
      stopped: 0,
      updatesAvailable: 0,
    });
  });
});

describe('agent log entries route', () => {
  function connectedAgent(entries: unknown = []) {
    const getLogEntries = vi.fn().mockResolvedValue(entries);
    mockGetAgent.mockReturnValue({ isConnected: true, getLogEntries });
    return getLogEntries;
  }

  async function request(query: Record<string, string> = {}, principal?: unknown) {
    const response = createMockResponse();
    await routeHandler('get', '/:name/log/entries')(
      createMockRequest({ params: { name: 'remote' }, query, principal } as never),
      response,
    );
    return response;
  }

  test.each(['/abc', ' abc', '!abc', 'abc/', 'abc def', 'a\nb', '../etc'])(
    'refuses component %j anywhere in the string, not only at the end',
    async (component) => {
      const getLogEntries = connectedAgent();

      const response = await request({ component });

      expect(response.status).toHaveBeenCalledWith(400);
      expect(lastJson(response)).toStrictEqual({
        error: 'Invalid component query parameter',
        code: 'bad-request',
      });
      expect(getLogEntries).not.toHaveBeenCalled();
    },
  );

  test.each(['api', 'store.api-key', 'a_b-c.1'])('accepts component %j', async (component) => {
    const getLogEntries = connectedAgent();

    const response = await request({ component });

    expect(response.status).not.toHaveBeenCalledWith(400);
    expect(getLogEntries).toHaveBeenCalledWith(expect.objectContaining({ component }));
  });

  test('an entry with nothing usable comes back as just a placeholder timestamp', async () => {
    connectedAgent([{}, { level: 3, message: null, timestamp: {} }]);

    const response = await request();

    expect(lastJson(response)).toStrictEqual([
      { displayTimestamp: '-' },
      { displayTimestamp: '-' },
    ]);
  });

  test('only the fields the agent actually sent are carried over', async () => {
    connectedAgent([{ level: 'info', msg: 'hello' }]);

    const response = await request();

    expect(lastJson(response)).toStrictEqual([
      { level: 'info', msg: 'hello', displayTimestamp: '-' },
    ]);
  });

  test('a blank display timestamp is replaced by one formatted from the timestamp', async () => {
    const timestamp = Date.UTC(2026, 0, 2, 3, 4, 5, 6);
    connectedAgent([
      { timestamp, displayTimestamp: '   ' },
      { displayTimestamp: '   ' },
      { displayTimestamp: '' },
    ]);

    const response = await request();

    expect(lastJson(response)).toStrictEqual([
      { timestamp, displayTimestamp: formatLogDisplayTimestamp(timestamp) },
      { displayTimestamp: '-' },
      { displayTimestamp: '-' },
    ]);
  });

  test('a non-blank display timestamp is kept untrimmed', async () => {
    connectedAgent([{ displayTimestamp: ' [10:00:00.000] ' }]);

    const response = await request();

    expect(lastJson(response)).toStrictEqual([{ displayTimestamp: ' [10:00:00.000] ' }]);
  });

  test.each([['containers:watch'], ['containers:update'], ['api-keys:manage']])(
    'refuses an API key holding only %s and never reaches the agent',
    async (scope) => {
      const getLogEntries = connectedAgent();

      const response = await request({}, apiKeyPrincipal([scope]));

      expect(response.status).toHaveBeenCalledWith(403);
      expect(getLogEntries).not.toHaveBeenCalled();
      expect(mockGetAgent).not.toHaveBeenCalled();
    },
  );

  test.each([['read'], ['admin']])('lets an API key holding %s read the logs', async (scope) => {
    const getLogEntries = connectedAgent();

    const response = await request({}, apiKeyPrincipal([scope]));

    expect(response.status).not.toHaveBeenCalledWith(403);
    expect(getLogEntries).toHaveBeenCalledTimes(1);
  });
});

describe('declared access for every agent route', () => {
  test.each([
    ['get', '/', 'read', undefined],
    ['get', '/roster', 'read', undefined],
    ['get', '/:name/log/entries', 'read', undefined],
    ['get', '/:name/key-rotation', 'session-only', 'admin'],
    ['post', '/:name/key-rotation', 'session-only', 'admin'],
    ['delete', '/:name/audience-pin', 'session-only', 'admin'],
  ] as const)('%s %s declares scope %s and role floor %s', (method, path, scope, role) => {
    const handler = routeHandler(method, path);

    expect(getRouteScope(handler)).toBe(scope);
    expect(getRouteRoleFloor(handler)).toBe(role);
  });
});

describe('session-only agent routes refuse API keys', () => {
  const routes = [
    ['get', '/:name/key-rotation', undefined],
    ['post', '/:name/key-rotation', { action: 'rotate' }],
    ['delete', '/:name/audience-pin', undefined],
  ] as const;

  test.each(routes)(
    '%s %s answers 403 to an admin key and never looks the agent up',
    async (method, path, body) => {
      const response = createMockResponse();

      await routeHandler(method, path)(
        {
          params: { name: 'remote' },
          body,
          principal: apiKeyPrincipal(['admin', 'api-keys:manage']),
        },
        response,
      );

      expect(response.status).toHaveBeenCalledWith(403);
      expect(mockGetAgent).not.toHaveBeenCalled();
      expect(mockRecordAuditEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'agent-key-changed' }),
      );
    },
  );
});

describe('key rotation responses', () => {
  const rotateBody = { action: 'rotate' };

  async function rotate(
    agent: Record<string, unknown> | undefined,
    body: unknown = rotateBody,
    principal: unknown = sessionPrincipal,
  ) {
    mockGetAgent.mockReturnValue(agent);
    const response = createMockResponse();
    await routeHandler('post', '/:name/key-rotation')(
      { params: { name: 'remote' }, body, principal },
      response,
    );
    return response;
  }

  test('a recovery session is told which action it cannot take', async () => {
    const response = await rotate(undefined, rotateBody, recoveryPrincipal);

    expect(response.status).toHaveBeenCalledWith(403);
    expect(lastJson(response).error).toContain('cannot rotate agent keys.');
    expect(mockGetAgent).not.toHaveBeenCalled();
  });

  test('a malformed action is named in the 400 body', async () => {
    const response = await rotate(undefined, { action: 'nope' });

    expect(response.status).toHaveBeenCalledWith(400);
    expect(lastJson(response)).toStrictEqual({
      error: 'Provide action rotate or abort',
      code: 'bad-request',
    });
  });

  test('an unknown agent answers 404 with a body', async () => {
    const response = await rotate(undefined);

    expect(response.status).toHaveBeenCalledWith(404);
    expect(lastJson(response)).toStrictEqual({ error: 'Agent not found', code: 'not-found' });
  });

  test('an agent without managed rotation answers 409 with the reason', async () => {
    const response = await rotate({
      name: 'remote',
      getSigningKeyRotationStatus: () => ({ enabled: false }),
      rotateSigningKey: vi.fn(),
    });

    expect(response.status).toHaveBeenCalledWith(409);
    expect(lastJson(response)).toStrictEqual({
      error: 'Managed key rotation is not enabled for this agent',
      code: 'conflict',
    });
  });

  test('a failed rotation answers 502 without the underlying error', async () => {
    const response = await rotate({
      name: 'remote',
      getSigningKeyRotationStatus: () => ({ enabled: true }),
      rotateSigningKey: vi.fn().mockRejectedValue(new Error('secret-detail-from-the-agent')),
    });

    expect(response.status).toHaveBeenCalledWith(502);
    expect(lastJson(response)).toStrictEqual({
      error: 'Key rotation could not be confirmed. Check rotation status before retrying.',
      code: 'bad-gateway',
    });
  });

  test.each([
    [{ phase: 'awaiting-reconnect' }, 202],
    [{ phase: 'complete' }, 200],
    [{ phase: undefined }, 200],
    [{ current_key_id: '0123456789abcdef' }, 200],
  ])('answers %j with status %i', async (result, status) => {
    const response = await rotate({
      name: 'remote',
      getSigningKeyRotationStatus: () => ({ enabled: true }),
      rotateSigningKey: vi.fn().mockResolvedValue(result),
    });

    expect(response.status).toHaveBeenCalledWith(status);
    expect(response.status).toHaveBeenCalledTimes(1);
    expect(lastJson(response)).toStrictEqual(result);
  });

  test('a read of the rotation status for an unknown agent answers 404 with a body', async () => {
    mockGetAgent.mockReturnValue(undefined);
    const response = createMockResponse();

    routeHandler('get', '/:name/key-rotation')({ params: { name: 'missing' } }, response);

    expect(response.status).toHaveBeenCalledWith(404);
    expect(lastJson(response)).toStrictEqual({ error: 'Agent not found', code: 'not-found' });
  });
});

describe('audience pin responses', () => {
  async function clear(agent: unknown, principal: unknown = sessionPrincipal) {
    mockGetAgent.mockReturnValue(agent);
    const response = createMockResponse();
    await routeHandler('delete', '/:name/audience-pin')(
      { params: { name: 'remote' }, principal },
      response,
    );
    return response;
  }

  test('a recovery session is told which action it cannot take', async () => {
    const response = await clear(undefined, recoveryPrincipal);

    expect(response.status).toHaveBeenCalledWith(403);
    expect(lastJson(response).error).toContain('cannot clear an agent ID pin.');
    expect(mockGetAgent).not.toHaveBeenCalled();
  });

  test('an unknown agent answers 404 with a body', async () => {
    const response = await clear(undefined);

    expect(response.status).toHaveBeenCalledWith(404);
    expect(lastJson(response)).toStrictEqual({ error: 'Agent not found', code: 'not-found' });
  });

  test('an unclearable pin answers 409 with its own reason', async () => {
    const response = await clear({
      name: 'remote',
      clearAudiencePin: vi
        .fn()
        .mockRejectedValue(new AudiencePinUnavailableError('configured', 'no pin here')),
    });

    expect(response.status).toHaveBeenCalledWith(409);
    expect(lastJson(response)).toStrictEqual({ error: 'no pin here', code: 'conflict' });
  });

  test('any other failure answers 500 with a fixed message', async () => {
    const response = await clear({
      name: 'remote',
      clearAudiencePin: vi.fn().mockRejectedValue(new Error('EACCES /var/lib/pin-file')),
    });

    expect(response.status).toHaveBeenCalledWith(500);
    expect(lastJson(response)).toStrictEqual({
      error: 'The agent ID pin could not be cleared. Check the pin file.',
      code: 'internal-error',
    });
  });
});
