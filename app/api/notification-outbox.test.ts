import { createMockResponse } from '../test/helpers.js';

const {
  mockRecordAuditEvent,
  mockRouter,
  mockFindAllOutboxEntries,
  mockFindOutboxEntriesByStatus,
  mockGetOutboxEntry,
  mockRequeueDeadLetterEntry,
  mockRemoveOutboxEntry,
  mockGetState,
} = vi.hoisted(() => ({
  mockRecordAuditEvent: vi.fn(),
  mockGetState: vi.fn(() => ({ trigger: {} as Record<string, { type: string }> })),
  mockRouter: {
    use: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
  mockFindAllOutboxEntries: vi.fn(() => [
    {
      id: 'entry-1',
      eventName: 'update-available',
      payload: {},
      triggerId: 'slack.ops',
      attempts: 5,
      maxAttempts: 5,
      nextAttemptAt: '2026-01-01T00:00:00.000Z',
      status: 'dead-letter',
      createdAt: '2026-01-01T00:00:00.000Z',
      failedAt: '2026-01-01T01:00:00.000Z',
    },
    {
      id: 'entry-2',
      eventName: 'update-available',
      payload: {},
      triggerId: 'slack.ops',
      attempts: 0,
      maxAttempts: 5,
      nextAttemptAt: '2026-01-01T00:00:00.000Z',
      status: 'pending',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ]),
  mockFindOutboxEntriesByStatus: vi.fn((status: string) => {
    if (status === 'dead-letter') {
      return [
        {
          id: 'entry-1',
          eventName: 'update-available',
          payload: {},
          triggerId: 'slack.ops',
          attempts: 5,
          maxAttempts: 5,
          nextAttemptAt: '2026-01-01T00:00:00.000Z',
          status: 'dead-letter',
          createdAt: '2026-01-01T00:00:00.000Z',
          failedAt: '2026-01-01T01:00:00.000Z',
        },
      ];
    }
    if (status === 'pending') {
      return [
        {
          id: 'entry-2',
          eventName: 'update-available',
          payload: {},
          triggerId: 'slack.ops',
          attempts: 0,
          maxAttempts: 5,
          nextAttemptAt: '2026-01-01T00:00:00.000Z',
          status: 'pending',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ];
    }
    return [];
  }),
  mockGetOutboxEntry: vi.fn((id: string) => {
    if (id === 'entry-1') {
      return {
        id: 'entry-1',
        eventName: 'update-available',
        payload: {},
        triggerId: 'slack.ops',
        attempts: 5,
        maxAttempts: 5,
        nextAttemptAt: '2026-01-01T00:00:00.000Z',
        status: 'dead-letter',
        createdAt: '2026-01-01T00:00:00.000Z',
        failedAt: '2026-01-01T01:00:00.000Z',
      };
    }
    return undefined;
  }),
  mockRequeueDeadLetterEntry: vi.fn((id: string) => {
    if (id === 'entry-1') {
      return {
        id: 'entry-1',
        eventName: 'update-available',
        payload: {},
        triggerId: 'slack.ops',
        attempts: 0,
        maxAttempts: 5,
        nextAttemptAt: '2026-01-01T00:00:00.000Z',
        status: 'pending',
        createdAt: '2026-01-01T00:00:00.000Z',
      };
    }
    return undefined;
  }),
  mockRemoveOutboxEntry: vi.fn((id: string) => id === 'entry-1'),
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('../store/notification-outbox', () => ({
  findAllOutboxEntries: mockFindAllOutboxEntries,
  findOutboxEntriesByStatus: mockFindOutboxEntriesByStatus,
  getOutboxEntry: mockGetOutboxEntry,
  requeueDeadLetterEntry: mockRequeueDeadLetterEntry,
  removeOutboxEntry: mockRemoveOutboxEntry,
}));

vi.mock('../registry/index.js', () => ({ getState: mockGetState }));

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

import * as outboxRouter from './notification-outbox.js';

describe('Notification Outbox Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetState.mockImplementation(() => ({ trigger: {} }));
  });

  test('should initialize router with nocache and routes', () => {
    const router = outboxRouter.init();

    expect(router.use).toHaveBeenCalledWith('nocache-middleware');
    expect(router.get).toHaveBeenCalledWith('/', expect.any(Function));
    expect(router.post).toHaveBeenCalledWith('/:id/retry', expect.any(Function));
    expect(router.delete).toHaveBeenCalledWith('/:id', expect.any(Function));
  });

  describe('GET /', () => {
    test('returns dead-letter entries by default (no status param)', () => {
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();

      handler({ query: {} }, res);

      expect(mockFindAllOutboxEntries).toHaveBeenCalledTimes(1);
      expect(mockFindOutboxEntriesByStatus).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      const body = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(body.data).toHaveLength(1);
      expect(body.data[0].status).toBe('dead-letter');
      expect(body.total).toBe(1);
      expect(body.counts).toEqual({ pending: 1, delivered: 0, deadLetter: 1 });
    });

    test('returns pending entries when status=pending', () => {
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();

      handler({ query: { status: 'pending' } }, res);

      const body = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(body.data).toHaveLength(1);
      expect(body.data[0].status).toBe('pending');
      expect(body.total).toBe(1);
    });

    test('returns delivered entries when status=delivered', () => {
      mockFindAllOutboxEntries.mockReturnValueOnce([
        {
          id: 'entry-delivered',
          eventName: 'update-available',
          payload: {
            containerId: 'c1',
            agentName: 'agent-a',
            reason: 'Authorization: Bearer payload-token',
            status: true,
            blockingCount: 2,
            container: {
              id: 'c1',
              name: 'web',
              image: 'not-an-image-record',
              ignored: { nested: 'secret' },
            },
          },
          triggerId: 'slack.ops',
          attempts: 1,
          maxAttempts: 5,
          nextAttemptAt: '2026-01-01T00:00:00.000Z',
          status: 'delivered',
          lastError: { message: 'not a string' },
          createdAt: '2026-01-01T00:00:00.000Z',
          deliveredAt: '2026-01-01T00:01:00.000Z',
        },
        {
          id: 'entry-ignored-status',
          eventName: 'update-available',
          payload: null,
          triggerId: 'slack.ops',
          attempts: 0,
          maxAttempts: 5,
          nextAttemptAt: '2026-01-01T00:00:00.000Z',
          status: 'unknown',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ] as any);
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();

      handler({ query: { status: 'delivered' } }, res);

      const body = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({
        id: 'entry-delivered',
        payload: {
          containerId: 'c1',
          agentName: 'agent-a',
          reason: 'Authorization: Bearer [REDACTED]',
          status: true,
          blockingCount: 2,
          container: {
            id: 'c1',
            name: 'web',
          },
        },
        lastError: { message: 'not a string' },
      });
      expect(JSON.stringify(body)).not.toContain('payload-token');
      expect(JSON.stringify(body)).not.toContain('secret');
      expect(body.total).toBe(1);
      expect(body.counts).toEqual({ pending: 0, delivered: 1, deadLetter: 0 });
    });

    test('returns dead-letter entries when status=dead-letter', () => {
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();

      handler({ query: { status: 'dead-letter' } }, res);

      const body = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(body.data[0].status).toBe('dead-letter');
    });

    test('returns an empty payload object for malformed outbox payloads', () => {
      mockFindAllOutboxEntries.mockReturnValueOnce([
        {
          id: 'entry-malformed-payload',
          eventName: 'update-available',
          payload: null,
          triggerId: 'slack.ops',
          attempts: 5,
          maxAttempts: 5,
          nextAttemptAt: '2026-01-01T00:00:00.000Z',
          status: 'dead-letter',
          createdAt: '2026-01-01T00:00:00.000Z',
          failedAt: '2026-01-01T01:00:00.000Z',
        },
      ] as any);
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();

      handler({ query: { status: 'dead-letter' } }, res);

      const body = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(body.data[0]).toMatchObject({
        id: 'entry-malformed-payload',
        payload: {},
      });
    });

    test('omits container payloads when no safe summary fields remain', () => {
      mockFindAllOutboxEntries.mockReturnValueOnce([
        {
          id: 'entry-empty-container-summary',
          eventName: 'update-available',
          payload: {
            container: {
              image: {
                name: 42,
                tag: { value: false },
                registry: { token: 'registry-secret' },
              },
              details: { token: 'container-secret' },
            },
          },
          triggerId: 'slack.ops',
          attempts: 5,
          maxAttempts: 5,
          nextAttemptAt: '2026-01-01T00:00:00.000Z',
          status: 'dead-letter',
          createdAt: '2026-01-01T00:00:00.000Z',
          failedAt: '2026-01-01T01:00:00.000Z',
        },
        {
          id: 'entry-empty-container-summary-missing-tag',
          eventName: 'update-available',
          payload: {
            container: {
              image: {
                registry: { token: 'missing-tag-secret' },
              },
            },
          },
          triggerId: 'slack.ops',
          attempts: 5,
          maxAttempts: 5,
          nextAttemptAt: '2026-01-01T00:00:00.000Z',
          status: 'dead-letter',
          createdAt: '2026-01-01T00:00:00.000Z',
          failedAt: '2026-01-01T01:00:00.000Z',
        },
      ] as any);
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();

      handler({ query: { status: 'dead-letter' } }, res);

      const body = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(body.data).toHaveLength(2);
      expect(body.data.map((entry: { payload: unknown }) => entry.payload)).toEqual([{}, {}]);
      expect(JSON.stringify(body)).not.toContain('registry-secret');
      expect(JSON.stringify(body)).not.toContain('container-secret');
      expect(JSON.stringify(body)).not.toContain('missing-tag-secret');
    });

    test('scrubs lastError and strips full container payloads before responding', () => {
      mockFindAllOutboxEntries.mockReturnValueOnce([
        {
          id: 'entry-sensitive',
          eventName: 'update-failed',
          payload: {
            container: {
              id: 'container-1',
              name: 'web',
              displayName: 'Web',
              watcher: 'local',
              status: 'running',
              image: {
                name: 'library/nginx',
                tag: { value: '1.25', semver: true },
                registry: { name: 'hub', url: 'https://registry-1.docker.io/v2' },
              },
              details: {
                env: [
                  { key: 'API_TOKEN', value: 'container-secret-token' },
                  { key: 'Authorization', value: 'Bearer container-secret-header' },
                ],
              },
              labels: {
                'com.example.secret': 'label-secret',
              },
            },
            containerName: 'web',
          },
          triggerId: 'webhook.ops',
          attempts: 5,
          maxAttempts: 5,
          nextAttemptAt: '2026-01-01T00:00:00.000Z',
          status: 'dead-letter',
          lastError: 'HTTP 401 Authorization: Bearer provider-secret-token',
          createdAt: '2026-01-01T00:00:00.000Z',
          failedAt: '2026-01-01T01:00:00.000Z',
        },
      ]);
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();

      handler({ query: { status: 'dead-letter' } }, res);

      const body = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      const responseJson = JSON.stringify(body);
      expect(body.data[0]).toMatchObject({
        id: 'entry-sensitive',
        payload: {
          containerName: 'web',
          container: {
            id: 'container-1',
            name: 'web',
            displayName: 'Web',
            watcher: 'local',
            status: 'running',
            image: {
              name: 'library/nginx',
              tag: '1.25',
            },
          },
        },
        lastError: 'HTTP 401 Authorization: Bearer [REDACTED]',
      });
      expect(responseJson).not.toContain('container-secret-token');
      expect(responseJson).not.toContain('container-secret-header');
      expect(responseJson).not.toContain('label-secret');
      expect(responseJson).not.toContain('provider-secret-token');
    });

    test('returns 400 for invalid status param', () => {
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();

      handler({ query: { status: 'bad-status' } }, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Invalid status query parameter. Must be one of: pending, delivered, dead-letter',
        code: 'bad-request',
      });
    });

    test('returns 400 for repeated status query params', () => {
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();

      handler({ query: { status: ['pending', 'dead-letter'] } }, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Invalid status query parameter. Must be one of: pending, delivered, dead-letter',
        code: 'bad-request',
      });
    });

    test('does not reflect long invalid status values in the 400 response body', () => {
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();
      const invalidStatus = `bad-${'x'.repeat(256)}`;

      handler({ query: { status: invalidStatus } }, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Invalid status query parameter. Must be one of: pending, delivered, dead-letter',
        code: 'bad-request',
      });
      expect(JSON.stringify(res.body)).not.toContain(invalidStatus);
    });

    test('returns 500 when store throws', () => {
      mockFindAllOutboxEntries.mockImplementationOnce(() => {
        throw new Error('store failure');
      });
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();

      handler({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Internal server error',
        code: 'internal-error',
      });
    });
  });

  describe('POST /:id/retry', () => {
    test('requeues a dead-letter entry and returns 200 with the updated entry', () => {
      outboxRouter.init();
      const handler = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
      const res = createMockResponse();

      handler({ params: { id: 'entry-1' } }, res);

      expect(mockRequeueDeadLetterEntry).toHaveBeenCalledWith('entry-1');
      expect(res.status).toHaveBeenCalledWith(200);
      const body = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(body.id).toBe('entry-1');
      expect(body.status).toBe('pending');
      expect(mockRecordAuditEvent).toHaveBeenCalledWith({
        action: 'notification-outbox-updated',
        status: 'success',
        containerName: 'notifications',
        details: 'retried entry=entry-1',
      });
    });

    test('still lets an API key holding only triggers:test retry a dead-letter entry', () => {
      mockGetState.mockReturnValue({ trigger: { 'slack.ops': { type: 'slack' } } });
      outboxRouter.init();
      const handler = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
      const res = createMockResponse();

      handler(
        {
          params: { id: 'entry-1' },
          principal: {
            kind: 'api-key',
            username: 'notify-bot',
            keyId: 'k1',
            scopes: ['triggers:test'],
          },
        },
        res,
      );

      expect(mockRequeueDeadLetterEntry).toHaveBeenCalledWith('entry-1');
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('returns 404 when entry not found or not dead-letter', () => {
      outboxRouter.init();
      const handler = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
      const res = createMockResponse();

      handler({ params: { id: 'missing' } }, res);

      expect(mockRequeueDeadLetterEntry).toHaveBeenCalledWith('missing');
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Outbox entry not found or not in dead-letter status',
        code: 'not-found',
      });
    });

    describe('action-category triggers', () => {
      const commandEntry = {
        id: 'entry-cmd',
        eventName: 'update-applied',
        payload: { container: { id: 'c1' } },
        triggerId: 'command.deploy',
        attempts: 5,
        maxAttempts: 5,
        nextAttemptAt: '2026-01-01T00:00:00.000Z',
        status: 'dead-letter',
        createdAt: '2026-01-01T00:00:00.000Z',
      };

      function retryHandler() {
        outboxRouter.init();
        return mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
      }

      function apiKeyRequest(scopes: string[], id = 'entry-cmd') {
        return {
          params: { id },
          principal: { kind: 'api-key', keyId: 'abcdef012345', name: 'ci', scopes },
        };
      }

      const defaultGetOutboxEntry = mockGetOutboxEntry.getMockImplementation();
      const defaultRequeue = mockRequeueDeadLetterEntry.getMockImplementation();

      afterEach(() => {
        mockGetOutboxEntry.mockImplementation(defaultGetOutboxEntry);
        mockRequeueDeadLetterEntry.mockImplementation(defaultRequeue);
        mockGetState.mockReturnValue({ trigger: {} });
      });

      beforeEach(() => {
        mockGetOutboxEntry.mockImplementation((id: string) =>
          id === 'entry-cmd' ? commandEntry : defaultGetOutboxEntry?.(id),
        );
        mockRequeueDeadLetterEntry.mockImplementation((id: string) =>
          id === 'entry-cmd'
            ? { ...commandEntry, attempts: 0, status: 'pending' }
            : defaultRequeue?.(id),
        );
        mockGetState.mockReturnValue({ trigger: { 'command.deploy': { type: 'command' } } });
      });

      test.each([
        ['command', 'command.deploy'],
        ['docker', 'docker.local'],
        ['dockercompose', 'dockercompose.stack'],
        ['portainer', 'portainer.main'],
      ])(
        'a triggers:test-only key gets 403 retrying a %s entry and nothing is requeued',
        (type, triggerId) => {
          mockGetOutboxEntry.mockImplementation(() => ({ ...commandEntry, triggerId }));
          mockGetState.mockReturnValue({ trigger: { [triggerId]: { type } } });
          const res = createMockResponse();

          retryHandler()(apiKeyRequest(['triggers:test']), res);

          expect(res.status).toHaveBeenCalledWith(403);
          expect(mockRequeueDeadLetterEntry).not.toHaveBeenCalled();
        },
      );

      test('a key holding containers:update and triggers:test can retry a command entry', () => {
        const res = createMockResponse();

        retryHandler()(apiKeyRequest(['triggers:test', 'containers:update']), res);

        expect(mockRequeueDeadLetterEntry).toHaveBeenCalledWith('entry-cmd');
        expect(res.status).toHaveBeenCalledWith(200);
      });

      test('fails closed when the entry trigger is no longer registered', () => {
        mockGetState.mockReturnValue({ trigger: {} });
        const res = createMockResponse();

        retryHandler()(apiKeyRequest(['triggers:test']), res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(mockRequeueDeadLetterEntry).not.toHaveBeenCalled();
      });

      test('a triggers:test-only key can still retry a notification entry', () => {
        mockGetState.mockReturnValue({ trigger: { 'slack.ops': { type: 'slack' } } });
        const res = createMockResponse();

        retryHandler()(apiKeyRequest(['triggers:test'], 'entry-1'), res);

        expect(mockRequeueDeadLetterEntry).toHaveBeenCalledWith('entry-1');
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    test('returns 500 when store throws', () => {
      mockRequeueDeadLetterEntry.mockImplementationOnce(() => {
        throw new Error('retry failure');
      });
      outboxRouter.init();
      const handler = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
      const res = createMockResponse();

      handler({ params: { id: 'entry-1' } }, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Internal server error',
        code: 'internal-error',
      });
    });

    describe('action and CI rebuild entries', () => {
      const apiKeyReq = (scopes: string[], id = 'entry-ci') => ({
        params: { id },
        principal: { kind: 'api-key', keyId: 'abcdef012345', name: 'ci', scopes },
      });
      const deadLetterEntry = (id: string, triggerId: string) => ({
        id,
        eventName: 'update-available',
        payload: {},
        triggerId,
        attempts: 5,
        maxAttempts: 5,
        nextAttemptAt: '2026-01-01T00:00:00.000Z',
        status: 'dead-letter',
        createdAt: '2026-01-01T00:00:00.000Z',
      });

      test.each([
        ['githubdispatch.ci'],
        ['gitlabpipeline.ci'],
        ['docker.local'],
        ['dockercompose.stack'],
        ['command.script'],
        ['edge.githubdispatch.ci'],
      ])('refuses a triggers:test-only key retrying %s', (triggerId) => {
        mockGetOutboxEntry.mockReturnValueOnce(deadLetterEntry('entry-ci', triggerId) as never);
        outboxRouter.init();
        const handler = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
        const res = createMockResponse();

        handler(apiKeyReq(['triggers:test']), res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(mockRequeueDeadLetterEntry).not.toHaveBeenCalled();
      });

      test('allows a containers:update key to retry a CI rebuild entry', () => {
        mockGetOutboxEntry.mockReturnValueOnce(
          deadLetterEntry('entry-ci', 'githubdispatch.ci') as never,
        );
        mockRequeueDeadLetterEntry.mockReturnValueOnce({
          ...deadLetterEntry('entry-ci', 'githubdispatch.ci'),
          status: 'pending',
        } as never);
        outboxRouter.init();
        const handler = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
        const res = createMockResponse();

        handler(apiKeyReq(['triggers:test', 'containers:update']), res);

        expect(mockRequeueDeadLetterEntry).toHaveBeenCalledWith('entry-ci');
        expect(res.status).toHaveBeenCalledWith(200);
      });

      test('still lets a triggers:test-only key retry a notification entry', () => {
        mockGetState.mockReturnValue({ trigger: { 'slack.ops': { type: 'slack' } } });
        mockGetOutboxEntry.mockReturnValueOnce(deadLetterEntry('entry-1', 'slack.ops') as never);
        outboxRouter.init();
        const handler = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
        const res = createMockResponse();

        handler(apiKeyReq(['triggers:test'], 'entry-1'), res);

        expect(mockRequeueDeadLetterEntry).toHaveBeenCalledWith('entry-1');
        expect(res.status).toHaveBeenCalledWith(200);
      });

      test('classifies by the registered trigger type when it is registered', () => {
        mockGetOutboxEntry.mockReturnValueOnce(
          deadLetterEntry('entry-ci', 'slack.docker') as never,
        );
        mockGetState.mockImplementation(() => ({ trigger: { 'slack.docker': { type: 'slack' } } }));
        mockRequeueDeadLetterEntry.mockReturnValueOnce({
          ...deadLetterEntry('entry-ci', 'slack.docker'),
          status: 'pending',
        } as never);
        outboxRouter.init();
        const handler = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
        const res = createMockResponse();

        handler(apiKeyReq(['triggers:test']), res);

        expect(res.status).toHaveBeenCalledWith(200);
      });

      test('a session principal is not scope-checked', () => {
        mockGetOutboxEntry.mockReturnValueOnce(
          deadLetterEntry('entry-ci', 'githubdispatch.ci') as never,
        );
        mockRequeueDeadLetterEntry.mockReturnValueOnce({
          ...deadLetterEntry('entry-ci', 'githubdispatch.ci'),
          status: 'pending',
        } as never);
        outboxRouter.init();
        const handler = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
        const res = createMockResponse();

        handler({ params: { id: 'entry-ci' }, principal: { kind: 'session', username: 'a' } }, res);

        expect(res.status).toHaveBeenCalledWith(200);
      });
    });
  });

  describe('DELETE /:id', () => {
    test('removes an entry and returns 204', () => {
      outboxRouter.init();
      const handler = mockRouter.delete.mock.calls.find((c) => c[0] === '/:id')[1];
      const res = createMockResponse();

      handler({ params: { id: 'entry-1' } }, res);

      expect(mockGetOutboxEntry).toHaveBeenCalledWith('entry-1');
      expect(mockRemoveOutboxEntry).toHaveBeenCalledWith('entry-1');
      expect(res.status).toHaveBeenCalledWith(204);
      expect(mockRecordAuditEvent).toHaveBeenCalledWith({
        action: 'notification-outbox-updated',
        status: 'success',
        containerName: 'notifications',
        details: 'deleted entry=entry-1',
      });
    });

    test('refuses an API key that only holds triggers:test and leaves the entry queued', () => {
      outboxRouter.init();
      const handler = mockRouter.delete.mock.calls.find((c) => c[0] === '/:id')[1];
      const res = createMockResponse();

      handler(
        {
          params: { id: 'entry-1' },
          principal: {
            kind: 'api-key',
            username: 'notify-bot',
            keyId: 'k1',
            scopes: ['triggers:test'],
          },
        },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockGetOutboxEntry).not.toHaveBeenCalled();
      expect(mockRemoveOutboxEntry).not.toHaveBeenCalled();
    });

    test('lets an admin API key remove an entry', () => {
      outboxRouter.init();
      const handler = mockRouter.delete.mock.calls.find((c) => c[0] === '/:id')[1];
      const res = createMockResponse();

      handler(
        {
          params: { id: 'entry-1' },
          principal: { kind: 'api-key', username: 'ops', keyId: 'k2', scopes: ['admin'] },
        },
        res,
      );

      expect(mockRemoveOutboxEntry).toHaveBeenCalledWith('entry-1');
      expect(res.status).toHaveBeenCalledWith(204);
    });

    test('returns 404 when entry does not exist', () => {
      outboxRouter.init();
      const handler = mockRouter.delete.mock.calls.find((c) => c[0] === '/:id')[1];
      const res = createMockResponse();

      handler({ params: { id: 'missing' } }, res);

      expect(mockGetOutboxEntry).toHaveBeenCalledWith('missing');
      expect(mockRemoveOutboxEntry).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Outbox entry not found', code: 'not-found' });
    });

    test('returns 500 when store throws', () => {
      mockGetOutboxEntry.mockImplementationOnce(() => {
        throw new Error('lookup failure');
      });
      outboxRouter.init();
      const handler = mockRouter.delete.mock.calls.find((c) => c[0] === '/:id')[1];
      const res = createMockResponse();

      handler({ params: { id: 'entry-1' } }, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Internal server error',
        code: 'internal-error',
      });
    });
  });

  describe('payload and trigger registry edges', () => {
    const baseEntry = {
      id: 'entry-edge',
      eventName: 'update-available',
      triggerId: 'slack.ops',
      attempts: 5,
      maxAttempts: 5,
      nextAttemptAt: '2026-01-01T00:00:00.000Z',
      status: 'dead-letter',
      createdAt: '2026-01-01T00:00:00.000Z',
      failedAt: '2026-01-01T01:00:00.000Z',
    };

    function listPayload(payload: unknown) {
      mockFindAllOutboxEntries.mockReturnValueOnce([{ ...baseEntry, payload }] as any);
      outboxRouter.init();
      const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const res = createMockResponse();
      handler({ query: { status: 'dead-letter' } }, res);
      return (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0].data[0].payload;
    }

    test('keeps only string, number and boolean values of the allowed fields', () => {
      const payload = listPayload({
        containerId: null,
        containerName: ['a'],
        reason: { nested: 'x' },
        status: false,
        blockingCount: 3,
        agentName: 'agent-a',
      });

      expect(payload).toStrictEqual({ status: false, blockingCount: 3, agentName: 'agent-a' });
    });

    test('leaves the container key out when there is no container summary', () => {
      const payload = listPayload({ containerId: 'c1' });

      expect(Object.keys(payload)).toEqual(['containerId']);
    });

    test('fails closed when the registry state carries no trigger map', () => {
      mockGetState.mockReturnValue({});
      mockGetOutboxEntry.mockReturnValueOnce({
        ...baseEntry,
        payload: {},
        triggerId: 'command.deploy',
      } as any);
      outboxRouter.init();
      const handler = mockRouter.post.mock.calls.find((c) => c[0] === '/:id/retry')[1];
      const res = createMockResponse();

      handler(
        {
          params: { id: 'entry-edge' },
          principal: {
            kind: 'api-key',
            keyId: 'abcdef012345',
            name: 'ci',
            scopes: ['triggers:test'],
          },
        },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockRequeueDeadLetterEntry).not.toHaveBeenCalled();
    });
  });
});
