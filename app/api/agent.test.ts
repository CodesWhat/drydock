import fs from 'node:fs';
import path from 'node:path';
import { createMockRequest, createMockResponse } from '../test/helpers.js';
import * as containerSummary from '../util/container-summary.js';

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
import { getContainersForStats } from '../store/container.js';
import * as agentRouter from './agent.js';

function createResponse() {
  return createMockResponse();
}

describe('Agent Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('rotation status exposes only the managed public key IDs', () => {
    const status = { enabled: true, current_key_id: '0123456789abcdef' };
    mockGetAgent.mockReturnValue({ getSigningKeyRotationStatus: vi.fn(() => status) });
    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find(
      (call) => call[0] === '/:name/key-rotation',
    )?.[1];
    expect(handler).toBeTypeOf('function');
    const response = createResponse();
    handler({ params: { name: 'remote' } }, response);
    expect(response.json).toHaveBeenCalledWith(status);
  });

  test.each(['rotate', 'abort'])(
    'allows a normal authenticated session to %s a managed key',
    async (action) => {
      const rotateSigningKey = vi.fn().mockResolvedValue({ current_key_id: '0123456789abcdef' });
      mockRecordAuditEvent.mockClear();
      mockGetAgent.mockReturnValue({
        name: 'remote',
        rotateSigningKey,
        getSigningKeyRotationStatus: () => ({ enabled: true }),
      });
      agentRouter.init();
      const handler = mockRouter.post.mock.calls.find(
        (call) => call[0] === '/:name/key-rotation',
      )?.[1];
      expect(handler).toBeTypeOf('function');
      const response = createResponse();
      await handler(
        {
          params: { name: 'remote' },
          body: { action },
          principal: { kind: 'session', username: 'operator' },
        },
        response,
      );
      expect(rotateSigningKey).toHaveBeenCalledWith(action);
      expect(response.json).toHaveBeenCalledWith({ current_key_id: '0123456789abcdef' });
      expect(mockRecordAuditEvent).toHaveBeenCalledWith({
        action: 'agent-key-changed',
        status: 'success',
        containerName: 'remote',
        details: `signing key ${action}`,
      });
    },
  );

  test('refuses API keys and recovery sessions before touching managed credentials', async () => {
    agentRouter.init();
    const handler = mockRouter.post.mock.calls.find(
      (call) => call[0] === '/:name/key-rotation',
    )?.[1];
    expect(handler).toBeTypeOf('function');
    for (const principal of [
      { kind: 'api-key', username: 'operator', keyId: 'key', scopes: ['admin', 'api-keys:manage'] },
      { kind: 'session', username: 'operator', identity: { type: 'local', assurance: 'recovery' } },
    ]) {
      const response = createResponse();
      await handler({ principal }, response);
      expect(response.status).toHaveBeenCalledWith(403);
    }
    expect(mockGetAgent).not.toHaveBeenCalled();
  });

  test('Edge handoff is accepted as pending until a replacement connection proves possession', async () => {
    const status = {
      phase: 'awaiting-reconnect',
      current_key_id: '0123456789abcdef',
      pending_key_id: 'fedcba9876543210',
    };
    mockGetAgent.mockReturnValue({
      getSigningKeyRotationStatus: () => ({ enabled: true }),
      rotateSigningKey: vi.fn().mockResolvedValue(status),
    });
    agentRouter.init();
    const handler = mockRouter.post.mock.calls.find(
      (call) => call[0] === '/:name/key-rotation',
    )?.[1];
    const response = createResponse();
    await handler({ params: { name: 'remote' }, body: { action: 'rotate' } }, response);
    expect(response.status).toHaveBeenCalledWith(202);
    expect(response.json).toHaveBeenCalledWith(status);
  });

  test('disabled managed rotation reports a conflict before attempting remote mutation', async () => {
    const rotateSigningKey = vi.fn();
    mockGetAgent.mockReturnValue({
      getSigningKeyRotationStatus: () => ({ enabled: false }),
      rotateSigningKey,
    });
    agentRouter.init();
    const handler = mockRouter.post.mock.calls.find(
      (call) => call[0] === '/:name/key-rotation',
    )?.[1];
    const response = createResponse();
    await handler({ params: { name: 'remote' }, body: { action: 'rotate' } }, response);
    expect(response.status).toHaveBeenCalledWith(409);
    expect(rotateSigningKey).not.toHaveBeenCalled();
  });

  test('missing rotation agents return 404 for reads and writes', async () => {
    mockGetAgent.mockReturnValue(undefined);
    agentRouter.init();
    for (const [method, body] of [
      ['get', undefined],
      ['post', { action: 'rotate' }],
    ] as const) {
      const handler = mockRouter[method].mock.calls.find(
        (call) => call[0] === '/:name/key-rotation',
      )?.[1];
      const response = createResponse();
      await handler({ params: { name: 'missing' }, body }, response);
      expect(response.status).toHaveBeenCalledWith(404);
    }
  });

  test.each([null, undefined, [], {}, { action: 'unknown' }, { action: 'rotate', extra: true }])(
    'invalid rotation action %j is refused before lookup',
    async (body) => {
      agentRouter.init();
      const handler = mockRouter.post.mock.calls.find(
        (call) => call[0] === '/:name/key-rotation',
      )?.[1];
      const response = createResponse();
      await handler({ params: { name: 'remote' }, body }, response);
      expect(response.status).toHaveBeenCalledWith(400);
      expect(mockGetAgent).not.toHaveBeenCalled();
    },
  );

  test('unconfirmed remote rotation returns a generic failure without private error details', async () => {
    mockGetAgent.mockReturnValue({
      getSigningKeyRotationStatus: () => ({ enabled: true }),
      rotateSigningKey: vi.fn().mockRejectedValue(new Error('PRIVATE KEY fixture')),
    });
    agentRouter.init();
    const handler = mockRouter.post.mock.calls.find(
      (call) => call[0] === '/:name/key-rotation',
    )?.[1];
    const response = createResponse();
    await handler({ params: { name: 'remote' }, body: { action: 'rotate' } }, response);
    expect(response.status).toHaveBeenCalledWith(502);
    expect(JSON.stringify(response.json.mock.calls)).not.toContain('PRIVATE KEY');
  });

  test('returns exact names before handshake without reading configuration, status or inventory', () => {
    const client = (name: string) => ({
      name,
      get config() {
        throw new Error('configuration must not be read');
      },
      get info() {
        throw new Error('status must not be read');
      },
    });
    getAgents.mockReturnValue([client('Local'), client('local'), client('Local')]);
    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find((call) => call[0] === '/roster')?.[1];
    expect(handler).toBeTypeOf('function');
    const response = createResponse();
    handler({}, response);
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({
      data: [{ name: 'Local' }, { name: 'local' }],
      total: 2,
    });
    expect(getContainersForStats).not.toHaveBeenCalled();
    getAgents.mockReturnValue([]);
    const emptyResponse = createResponse();
    handler({}, emptyResponse);
    expect(emptyResponse.json).toHaveBeenCalledWith({ data: [], total: 0 });
  });

  test('should register GET / route on init', () => {
    const router = agentRouter.init();
    expect(router.get).toHaveBeenCalledWith('/', expect.any(Function));
  });

  test.each([
    ['read', 200],
    ['admin', 200],
    ['containers:watch', 403],
    ['api-keys:manage', 403],
  ])('enforces existing %s scope on roster reads', (scope, status) => {
    getAgents.mockReturnValue([]);
    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find((call) => call[0] === '/roster')![1];
    const response = createResponse();
    handler(
      { principal: { kind: 'api-key', username: 'reader', keyId: 'key', scopes: [scope] } },
      response,
    );
    expect(response.status).toHaveBeenCalledWith(status);
    expect(getAgents).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  test('should register GET /:name/log/entries route on init', () => {
    agentRouter.init();
    expect(mockRouter.get).toHaveBeenCalledWith('/:name/log/entries', expect.any(Function));
  });

  test('should return mapped agent list', () => {
    getAgents.mockReturnValue([
      {
        name: 'agent-1',
        config: { host: 'localhost', port: 3000 },
        isConnected: true,
        info: {
          version: '1.5.0',
          build: '1.5.0-rc.9',
          os: 'linux',
          arch: 'x64',
          cpus: 8,
          memoryGb: 31.4,
          uptimeSeconds: 3600,
          hostMetricsUnavailable: true,
          lastSeen: '2026-02-28T10:00:00.000Z',
        },
        warnings: ['hook-labels-trusted'],
      },
      {
        name: 'agent-2',
        config: { host: 'remote', port: 4000 },
        isConnected: false,
        info: {},
      },
    ]);
    getContainersForStats.mockReturnValue([
      { id: 'c1', agent: 'agent-1', status: 'running', image: { id: 'img-a' } },
      { id: 'c2', agent: 'agent-1', status: 'exited', image: { id: 'img-b' } },
      { id: 'c3', agent: 'agent-1', status: 'running', image: { id: 'img-a' } },
    ]);

    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];

    const res = createResponse();
    handler({}, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          name: 'agent-1',
          host: 'localhost',
          port: 3000,
          connected: true,
          version: '1.5.0',
          build: '1.5.0-rc.9',
          os: 'linux',
          arch: 'x64',
          cpus: 8,
          memoryGb: 31.4,
          uptimeSeconds: 3600,
          hostMetricsUnavailable: true,
          lastSeen: '2026-02-28T10:00:00.000Z',
          warnings: ['hook-labels-trusted'],
          portwing: false,
          containers: { total: 3, running: 2, stopped: 1, updatesAvailable: 0 },
          images: 2,
        },
        {
          name: 'agent-2',
          host: 'remote',
          port: 4000,
          connected: false,
          portwing: false,
          containers: { total: 0, running: 0, stopped: 0, updatesAvailable: 0 },
          images: 0,
        },
      ],
      total: 2,
    });
    expect(getContainersForStats).toHaveBeenCalledTimes(1);
  });

  test('lists the pinned agent ID and the latest refusal reason', () => {
    const authFailure = {
      reason: 'signature-locked',
      message: 'signature-locked: explained',
      at: '2026-11-29T10:00:00.000Z',
    };
    getAgents.mockReturnValue([
      {
        name: 'agent-1',
        config: { host: 'localhost', port: 3000 },
        isConnected: false,
        info: {},
        isPortwing: true,
        audiencePin: { agentId: 'agent-a', source: 'pin' },
        authFailure,
      },
    ]);
    getContainersForStats.mockReturnValue([]);
    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
    const res = createResponse();
    handler({}, res);
    expect(res.json).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          audiencePin: { agentId: 'agent-a', source: 'pin' },
          authFailure,
        }),
      ],
      total: 1,
    });
  });

  test('should fetch containers once for agent list stats', () => {
    getAgents.mockReturnValue([
      {
        name: 'agent-1',
        config: { host: 'localhost', port: 3000 },
        isConnected: true,
        info: {},
      },
      {
        name: 'agent-2',
        config: { host: 'remote', port: 4000 },
        isConnected: false,
        info: {},
      },
    ]);
    getContainersForStats.mockReturnValue([]);

    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
    const res = createResponse();
    handler({}, res);

    expect(getContainersForStats).toHaveBeenCalledTimes(1);
  });

  test('should compute per-agent stats in a single pass regardless of agent count (#301 regression)', () => {
    // 10 agents × 60 containers = 600 rows. Pre-fix: 3 filter passes per
    // agent meant 10 × 3 × 60 = 1800 predicate evaluations. Post-fix: a
    // single pass over 600 containers. We can't measure flops directly in
    // a unit test, but we CAN assert the store is hit exactly once and the
    // response shape is correct no matter how many agents there are.
    const agents = Array.from({ length: 10 }, (_, i) => ({
      name: `agent-${i}`,
      config: { host: `host-${i}`, port: 3000 + i },
      isConnected: true,
      info: {},
    }));
    const containers = [];
    for (let i = 0; i < 10; i += 1) {
      for (let j = 0; j < 60; j += 1) {
        containers.push({
          id: `c-${i}-${j}`,
          agent: `agent-${i}`,
          status: j % 2 === 0 ? 'running' : 'exited',
          image: { id: `img-${i}-${j % 3}` },
          updateAvailable: j % 5 === 0,
        });
      }
    }
    getAgents.mockReturnValue(agents);
    getContainersForStats.mockReturnValue(containers);

    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
    const res = createResponse();
    handler({}, res);

    expect(getContainersForStats).toHaveBeenCalledTimes(1);

    const payload = res.json.mock.calls[0][0];
    expect(payload.total).toBe(10);
    for (const entry of payload.data) {
      expect(entry.containers.total).toBe(60);
      expect(entry.containers.running).toBe(30);
      expect(entry.containers.stopped).toBe(30);
      expect(entry.containers.updatesAvailable).toBe(12);
      expect(entry.images).toBe(3);
    }
  });

  test('should return empty array when no agents', () => {
    getAgents.mockReturnValue([]);

    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];

    const res = createResponse();
    handler({}, res);

    expect(res.json).toHaveBeenCalledWith({ data: [], total: 0 });
  });

  test('should compute container stats using status and image fallbacks', () => {
    getAgents.mockReturnValue([
      {
        name: 'agent-fallbacks',
        config: { host: 'localhost', port: 3000 },
        isConnected: true,
        info: {},
      },
    ]);
    getContainersForStats.mockReturnValue([
      { id: 'c1', agent: 'agent-fallbacks', status: undefined, image: { name: 'img-name' } },
      { id: 'c2', agent: 'agent-fallbacks', status: 'running', image: {} },
      { id: 'c3', agent: 'agent-fallbacks', status: null },
    ]);

    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
    const res = createResponse();
    handler({}, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          name: 'agent-fallbacks',
          containers: { total: 3, running: 1, stopped: 2, updatesAvailable: 0 },
          images: 3,
        }),
      ],
      total: 1,
    });
  });

  test('should ignore containers with non-string agent identifiers when grouping', () => {
    getAgents.mockReturnValue([
      {
        name: 'agent-typed',
        config: { host: 'localhost', port: 3000 },
        isConnected: true,
        info: {},
      },
    ]);
    getContainersForStats.mockReturnValue([
      { id: 'c1', agent: ['agent-typed'], status: 'running', image: { id: 'img-a' } },
      { id: 'c2', agent: undefined, status: 'running', image: { id: 'img-b' } },
    ]);

    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
    const res = createResponse();
    handler({}, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          name: 'agent-typed',
          containers: { total: 0, running: 0, stopped: 0, updatesAvailable: 0 },
          images: 0,
        }),
      ],
      total: 1,
    });
  });

  test('should fall back to empty stats when the stats map omits an agent bucket', () => {
    const statsSpy = vi
      .spyOn(containerSummary, 'buildContainerStatsByKey')
      .mockReturnValue(new Map());

    try {
      getAgents.mockReturnValue([
        {
          name: 'agent-missing-bucket',
          config: { host: 'localhost', port: 3000 },
          isConnected: true,
          info: {},
        },
      ]);
      getContainersForStats.mockReturnValue([
        { id: 'c1', agent: 'agent-missing-bucket', status: 'running', image: { id: 'img-a' } },
      ]);

      agentRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createResponse();

      handler({}, res);

      expect(res.json).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            name: 'agent-missing-bucket',
            containers: { total: 0, running: 0, stopped: 0, updatesAvailable: 0 },
            images: 0,
          }),
        ],
        total: 1,
      });
    } finally {
      statsSpy.mockRestore();
    }
  });

  test('should fall back to empty stats when an agent name changes after stats preallocation', () => {
    let nameReads = 0;
    getAgents.mockReturnValue([
      {
        get name() {
          nameReads += 1;
          return nameReads === 1 ? 'agent-indexed' : 'agent-live';
        },
        config: { host: 'localhost', port: 3000 },
        isConnected: true,
        info: {},
      },
    ]);
    getContainersForStats.mockReturnValue([]);

    agentRouter.init();
    const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
    const res = createResponse();
    handler({}, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          name: 'agent-live',
          containers: { total: 0, running: 0, stopped: 0, updatesAvailable: 0 },
          images: 0,
        }),
      ],
      total: 1,
    });
  });

  test('agent route handlers should declare typed req and res parameters', () => {
    const source = fs.readFileSync(path.resolve(__dirname, './agent.ts'), 'utf8');
    expect(source).toMatch(
      /function getAgentsList\s*\(\s*req:\s*Request(?:<[^>]+>)?\s*,\s*res:\s*Response(?:<[^>]+>)?\s*\)/,
    );
    expect(source).toMatch(
      /async function getAgentLogEntries\s*\(\s*req:\s*Request(?:<[^>]+>)?\s*,\s*res:\s*Response(?:<[^>]+>)?\s*,?\s*\)/,
    );
  });
});

describe('Agent Log Entries Route', () => {
  let handler;

  beforeEach(() => {
    vi.clearAllMocks();
    agentRouter.init();
    handler = mockRouter.get.mock.calls.find((c) => c[0] === '/:name/log/entries')[1];
  });

  test('should return 404 when agent not found', async () => {
    mockGetAgent.mockReturnValue(undefined);

    const req = createMockRequest({ params: { name: 'nonexistent' } });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Agent not found', code: 'not-found' });
  });

  test('should return 501 for Portwing agents, which have no Drydock log route', async () => {
    mockGetAgent.mockReturnValue({ isConnected: true, isPortwing: true, getLogEntries: vi.fn() });

    const req = createMockRequest({ params: { name: 'agent-1' } });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(501);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Agent log entries are not supported for Portwing agents',
      code: 'not-implemented',
    });
  });

  test('should return 503 when agent is not connected', async () => {
    mockGetAgent.mockReturnValue({ isConnected: false });

    const req = createMockRequest({ params: { name: 'agent-1' } });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Agent is not connected',
      code: 'service-unavailable',
    });
  });

  test('should proxy log entries from connected agent', async () => {
    const mockEntries = [{ timestamp: 1000, level: 'info', component: 'test', msg: 'hello' }];
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockResolvedValue(mockEntries),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: { level: 'warn', tail: '50' },
    });
    const res = createResponse();

    await handler(req, res);

    const agent = mockGetAgent.mock.results[0].value;
    expect(agent.getLogEntries).toHaveBeenCalledWith({
      level: 'warn',
      component: undefined,
      tail: 50,
      since: undefined,
    });
    expect(res.json).toHaveBeenCalledWith([
      expect.objectContaining({
        ...mockEntries[0],
        displayTimestamp: expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\]$/u),
      }),
    ]);
  });

  test('should preserve agent-provided display timestamps', async () => {
    const entry = {
      timestamp: 1000,
      level: 'info',
      component: 'test',
      msg: 'hello',
      displayTimestamp: '[already formatted]',
    };
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockResolvedValue([entry]),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.json).toHaveBeenCalledWith([entry]);
  });

  test('should strip unexpected properties from agent log entries', async () => {
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockResolvedValue([
        {
          timestamp: 1000,
          level: 'info',
          component: 'test',
          msg: 'hello',
          displayTimestamp: '[already formatted]',
          secret: 'leak-me',
          nested: { leaked: true },
        },
      ]),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.json).toHaveBeenCalledWith([
      {
        timestamp: 1000,
        level: 'info',
        component: 'test',
        msg: 'hello',
        displayTimestamp: '[already formatted]',
      },
    ]);
  });

  test('should normalize entries with string timestamps', async () => {
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockResolvedValue([
        {
          timestamp: '2026-04-02T12:00:00.000Z',
          level: 'info',
          component: 'test',
          msg: 'hello',
        },
      ]),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    const result = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(result[0].timestamp).toBe('2026-04-02T12:00:00.000Z');
    expect(result[0].displayTimestamp).toBeDefined();
  });

  test('should drop non-finite numeric timestamps and non-string/non-number timestamp values', async () => {
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockResolvedValue([
        { timestamp: Number.POSITIVE_INFINITY, level: 'info', msg: 'inf' },
        { timestamp: { nested: true }, level: 'warn', msg: 'obj' },
      ]),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    const result = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(result[0].timestamp).toBeUndefined();
    expect(result[0].displayTimestamp).toBe('-');
    expect(result[1].timestamp).toBeUndefined();
  });

  test('should leave non-object log entries unchanged when normalizing arrays', async () => {
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockResolvedValue(['raw line', null]),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.json).toHaveBeenCalledWith(['raw line', null]);
  });

  test('should pass through non-array agent log payloads unchanged', async () => {
    const payload = { entries: [] };
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockResolvedValue(payload),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.json).toHaveBeenCalledWith(payload);
  });

  test('should pass all query params to agent', async () => {
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockResolvedValue([]),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: { level: 'error', component: 'docker', tail: '100', since: '5000' },
    });
    const res = createResponse();

    await handler(req, res);

    const agent = mockGetAgent.mock.results[0].value;
    expect(agent.getLogEntries).toHaveBeenCalledWith({
      level: 'error',
      component: 'docker',
      tail: 100,
      since: 5000,
    });
  });

  test('should return 400 when level query parameter is not allowlisted', async () => {
    const getLogEntries = vi.fn().mockResolvedValue([]);
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries,
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: { level: 'verbose' },
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid level query parameter',
      code: 'bad-request',
    });
    expect(getLogEntries).not.toHaveBeenCalled();
  });

  test.each([
    ['level', 123, 'Invalid level query parameter'],
    ['component', ['docker'], 'Invalid component query parameter'],
    ['tail', ['50'], 'Invalid tail query parameter'],
    ['since', ['1000'], 'Invalid since query parameter'],
  ])(
    'should return 400 when %s query parameter is not a string',
    async (param, value, expectedError) => {
      const getLogEntries = vi.fn().mockResolvedValue([]);
      mockGetAgent.mockReturnValue({
        isConnected: true,
        getLogEntries,
      });

      const req = createMockRequest({
        params: { name: 'agent-1' },
        query: { [param]: value },
      });
      const res = createResponse();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: expectedError, code: 'bad-request' });
      expect(getLogEntries).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['tail', 'abc', 'Invalid tail query parameter'],
    ['since', 'invalid', 'Invalid since query parameter'],
  ])(
    'should return 400 when %s query parameter is non-numeric',
    async (param, value, expectedError) => {
      // Before this fix, a non-numeric tail/since silently became NaN and was
      // forwarded to agent.getLogEntries(). AgentClient.getLogEntries only sets
      // the query param `if (options.tail)`, and NaN is falsy, so the malformed
      // value was silently dropped instead of surfacing as a 400 — matching the
      // level/component validation that already exists on this route.
      const getLogEntries = vi.fn().mockResolvedValue([]);
      mockGetAgent.mockReturnValue({
        isConnected: true,
        getLogEntries,
      });

      const req = createMockRequest({
        params: { name: 'agent-1' },
        query: { [param]: value },
      });
      const res = createResponse();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: expectedError, code: 'bad-request' });
      expect(getLogEntries).not.toHaveBeenCalled();
    },
  );

  test('should return 400 when tail query parameter has a numeric prefix followed by trailing characters', async () => {
    // Number.parseInt('25logs', 10) === 25, which used to slip past the finite check.
    const getLogEntries = vi.fn().mockResolvedValue([]);
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries,
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: { tail: '25logs' },
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid tail query parameter',
      code: 'bad-request',
    });
    expect(getLogEntries).not.toHaveBeenCalled();
  });

  test('should return 400 when since query parameter has a numeric prefix followed by trailing characters', async () => {
    // Number.parseInt('1000ms', 10) === 1000, which used to slip past the finite check.
    const getLogEntries = vi.fn().mockResolvedValue([]);
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries,
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: { since: '1000ms' },
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid since query parameter',
      code: 'bad-request',
    });
    expect(getLogEntries).not.toHaveBeenCalled();
  });

  test('should return 400 when tail query parameter is a digit string that exceeds Number.MAX_SAFE_INTEGER', async () => {
    // Passes the /^-?\d+$/ shape check but loses precision as a Number, so
    // Number.isSafeInteger must reject it.
    const getLogEntries = vi.fn().mockResolvedValue([]);
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries,
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: { tail: '99999999999999999999' },
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid tail query parameter',
      code: 'bad-request',
    });
    expect(getLogEntries).not.toHaveBeenCalled();
  });

  test.each([
    ['level', 'Invalid level query parameter'],
    ['component', 'Invalid component query parameter'],
    ['tail', 'Invalid tail query parameter'],
    ['since', 'Invalid since query parameter'],
  ])(
    'should return 400 when %s query parameter is an empty string',
    async (param, expectedError) => {
      // An empty string means the param was supplied with no value (e.g. `?tail=`),
      // which is distinct from the param being absent altogether. getValidatedLogInteger
      // used to guard with `if (!value)`, and '' is falsy, so it was treated the same as
      // "not supplied" and silently passed through as undefined instead of being rejected.
      const getLogEntries = vi.fn().mockResolvedValue([]);
      mockGetAgent.mockReturnValue({
        isConnected: true,
        getLogEntries,
      });

      const req = createMockRequest({
        params: { name: 'agent-1' },
        query: { [param]: '' },
      });
      const res = createResponse();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: expectedError, code: 'bad-request' });
      expect(getLogEntries).not.toHaveBeenCalled();
    },
  );

  test('should return 400 when component query parameter contains unsafe characters', async () => {
    const getLogEntries = vi.fn().mockResolvedValue([]);
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries,
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: { component: 'docker;rm -rf /' },
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid component query parameter',
      code: 'bad-request',
    });
    expect(getLogEntries).not.toHaveBeenCalled();
  });

  test('should return 502 with a generic error when agent getLogEntries fails', async () => {
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockRejectedValue(new Error('Connection refused')),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Failed to fetch logs from agent',
      code: 'bad-gateway',
    });
  });

  test('should return 502 with a generic error when agent throws a non-Error value', async () => {
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockRejectedValue('Connection refused'),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Failed to fetch logs from agent',
      code: 'bad-gateway',
    });
  });

  test('should return 502 with a generic error for string failures from getLogEntries', async () => {
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockRejectedValue('upstream unavailable'),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Failed to fetch logs from agent',
      code: 'bad-gateway',
    });
  });

  test('should return 502 with a generic error for numeric failures from getLogEntries', async () => {
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockRejectedValue(503),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Failed to fetch logs from agent',
      code: 'bad-gateway',
    });
  });

  test('should return 502 with a generic error for object failures from getLogEntries', async () => {
    mockGetAgent.mockReturnValue({
      isConnected: true,
      getLogEntries: vi.fn().mockRejectedValue({ code: 'E_UPSTREAM' }),
    });

    const req = createMockRequest({
      params: { name: 'agent-1' },
      query: {},
    });
    const res = createResponse();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Failed to fetch logs from agent',
      code: 'bad-gateway',
    });
  });
});

describe('Agent audience pin route', () => {
  function getHandler() {
    agentRouter.init();
    const handler = mockRouter.delete.mock.calls.find((c) => c[0] === '/:name/audience-pin')?.[1];
    expect(handler).toBeTypeOf('function');
    return handler;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('clears the pin, audits it and reports the old and new agent ID', async () => {
    const clearAudiencePin = vi
      .fn()
      .mockResolvedValue({ previous: 'agent-a', audience: 'agent-b' });
    mockGetAgent.mockReturnValue({ name: 'remote', clearAudiencePin });
    const response = createResponse();
    await getHandler()(
      { params: { name: 'remote' }, principal: { kind: 'session', username: 'operator' } },
      response,
    );
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({
      cleared: true,
      previous: 'agent-a',
      audience: 'agent-b',
    });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'agent-key-changed',
      status: 'success',
      containerName: 'remote',
      details: 'Portwing agent ID pin cleared',
    });
  });

  test('reports cleared false when there was no pin', async () => {
    mockGetAgent.mockReturnValue({
      name: 'remote',
      clearAudiencePin: vi.fn().mockResolvedValue({}),
    });
    const response = createResponse();
    await getHandler()({ params: { name: 'remote' } }, response);
    expect(response.json).toHaveBeenCalledWith({ cleared: false });
  });

  test('answers 404 for an unknown agent', async () => {
    mockGetAgent.mockReturnValue(undefined);
    const response = createResponse();
    await getHandler()({ params: { name: 'nope' } }, response);
    expect(response.status).toHaveBeenCalledWith(404);
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('answers 409 with the reason when the agent has no clearable pin', async () => {
    mockGetAgent.mockReturnValue({
      name: 'remote',
      clearAudiencePin: vi
        .fn()
        .mockRejectedValue(new AudiencePinUnavailableError('configured', 'set by config')),
    });
    const response = createResponse();
    await getHandler()({ params: { name: 'remote' } }, response);
    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'set by config' }));
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('answers 500 without leaking the failure when the pin file cannot be changed', async () => {
    mockGetAgent.mockReturnValue({
      name: 'remote',
      clearAudiencePin: vi.fn().mockRejectedValue(new Error('EACCES /store/secret-path')),
    });
    const response = createResponse();
    await getHandler()({ params: { name: 'remote' } }, response);
    expect(response.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(response.json.mock.calls)).not.toContain('secret-path');
  });

  test('refuses a recovery-assurance session before looking anything up', async () => {
    const response = createResponse();
    await getHandler()(
      {
        params: { name: 'remote' },
        principal: {
          kind: 'session',
          username: 'operator',
          identity: { type: 'local', assurance: 'recovery' },
        },
      },
      response,
    );
    expect(response.status).toHaveBeenCalledWith(403);
    expect(mockGetAgent).not.toHaveBeenCalled();
  });
});
