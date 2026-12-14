import { createMockResponse } from '../test/helpers.js';

const {
  mockRecordAuditEvent,
  mockRouter,
  mockGetNotificationRules,
  mockGetNotificationRule,
  mockUpdateNotificationRule,
  mockGetRegistryState,
  mockPreviewNotificationTemplates,
} = vi.hoisted(() => {
  const previewNotificationTemplates = vi.fn((ruleId, templates) => ({
    simpleTitle: templates.simpleTitle ?? `Default ${ruleId}`,
    simpleBody: templates.simpleBody ?? 'Default body',
    batchTitle: templates.batchTitle ?? 'Default batch',
  }));
  return {
    mockRecordAuditEvent: vi.fn(),
    mockRouter: { use: vi.fn(), get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn() },
    mockGetNotificationRules: vi.fn(() => [
      {
        id: 'update-available',
        name: 'Update Available',
        enabled: true,
        triggers: ['slack.ops', 'docker.update'],
        bellEnabled: true,
        bellThreshold: 'all',
        templates: {},
        description: 'When a container has a new version',
      },
    ]),
    mockGetNotificationRule: vi.fn((id) => (id === 'missing' ? undefined : { id })),
    mockUpdateNotificationRule: vi.fn((id, update) => ({
      id,
      name: 'Update Available',
      enabled: update.enabled ?? true,
      triggers: update.triggers ?? [],
      bellEnabled: update.bellEnabled ?? true,
      bellThreshold: update.bellThreshold ?? 'all',
      templates: update.templates ?? {},
      description: 'When a container has a new version',
    })),
    mockGetRegistryState: vi.fn(() => ({
      trigger: {
        'slack.ops': {
          type: 'slack',
          name: 'ops',
          previewNotificationTemplates,
        },
        'smtp.ops': { type: 'smtp', name: 'ops' },
        'docker.update': { type: 'docker', name: 'update' },
        'command.cleanup': {
          type: 'command',
          name: 'cleanup',
          previewNotificationTemplates,
        },
      },
    })),
    mockPreviewNotificationTemplates: previewNotificationTemplates,
  };
});

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('../store/notification', () => ({
  NOTIFICATION_BELL_THRESHOLDS: ['all', 'major', 'minor', 'patch'],
  getNotificationRules: mockGetNotificationRules,
  getNotificationRule: mockGetNotificationRule,
  updateNotificationRule: mockUpdateNotificationRule,
}));

vi.mock('../registry', () => ({
  getState: mockGetRegistryState,
}));

import * as notificationRouter from './notification.js';

describe('Notification Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('should initialize router with nocache and routes', () => {
    const router = notificationRouter.init();

    expect(router.use).toHaveBeenCalledWith('nocache-middleware');
    expect(router.get).toHaveBeenCalledWith('/', expect.any(Function));
    expect(router.patch).toHaveBeenCalledWith('/:id', expect.any(Function));
    expect(router.post).toHaveBeenCalledWith('/:id/preview', expect.any(Function));
    expect(router.get).toHaveBeenCalledTimes(1);
    expect(router.patch).toHaveBeenCalledTimes(1);
    expect(router.put).not.toHaveBeenCalled();
  });

  test('should return all notification rules', () => {
    notificationRouter.init();
    const handler = mockRouter.get.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler({}, res);

    expect(mockGetNotificationRules).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'update-available',
          name: 'Update Available',
          enabled: true,
          triggers: ['slack.ops'],
          bellEnabled: true,
          bellThreshold: 'all',
          templates: {},
          description: 'When a container has a new version',
        },
      ],
      total: 1,
    });
  });

  test('should handle missing trigger registry state when listing rules', () => {
    mockGetRegistryState.mockReturnValueOnce({});
    notificationRouter.init();
    const handler = mockRouter.get.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler({}, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          id: 'update-available',
          triggers: [],
        }),
      ],
      total: 1,
    });
  });

  test('should preserve falsy rules when store returns sparse entries', () => {
    mockGetNotificationRules.mockReturnValueOnce([undefined]);
    notificationRouter.init();
    const handler = mockRouter.get.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler({}, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ data: [undefined], total: 1 });
  });

  test('should normalize missing template maps in legacy response rows', () => {
    mockGetNotificationRules.mockReturnValueOnce([
      {
        id: 'update-available',
        name: 'Update Available',
        enabled: true,
        triggers: [],
        description: '',
      },
    ]);
    notificationRouter.init();
    const handler = mockRouter.get.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler({}, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [expect.objectContaining({ templates: {} })],
      total: 1,
    });
  });

  test('should update a notification rule when payload is valid', () => {
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: {
          enabled: false,
          triggers: ['smtp.ops', 'slack.ops'],
        },
      },
      res,
    );

    expect(mockUpdateNotificationRule).toHaveBeenCalledWith('update-available', {
      enabled: false,
      triggers: ['slack.ops', 'smtp.ops'],
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      id: 'update-available',
      name: 'Update Available',
      enabled: false,
      triggers: ['slack.ops', 'smtp.ops'],
      bellEnabled: true,
      bellThreshold: 'all',
      templates: {},
      description: 'When a container has a new version',
    });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'notification-rule-updated',
      status: 'success',
      containerName: 'notifications',
      details: 'rule=update-available; fields=enabled,triggers',
    });
  });

  test('should canonicalize shorthand trigger references when updating a notification rule', () => {
    mockGetRegistryState.mockReturnValueOnce({
      trigger: {
        'edge.pushover.mobile': { type: 'pushover', name: 'mobile' },
        'smtp.gmail': { type: 'smtp', name: 'gmail' },
      },
    });

    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: {
          triggers: ['mobile', 'smtp.gmail'],
        },
      },
      res,
    );

    expect(mockUpdateNotificationRule).toHaveBeenCalledWith('update-available', {
      triggers: ['edge.pushover.mobile', 'smtp.gmail'],
    });
    expect(res.json).toHaveBeenCalledWith({
      id: 'update-available',
      name: 'Update Available',
      enabled: true,
      triggers: ['edge.pushover.mobile', 'smtp.gmail'],
      bellEnabled: true,
      bellThreshold: 'all',
      templates: {},
      description: 'When a container has a new version',
    });
  });

  test('should expand shorthand trigger references when listing persisted rules', () => {
    mockGetRegistryState.mockReturnValueOnce({
      trigger: {
        'edge.pushover.mobile': { type: 'pushover', name: 'mobile' },
        'fallback.pushover.mobile': { type: 'pushover', name: 'mobile' },
      },
    });
    mockGetNotificationRules.mockReturnValueOnce([
      {
        id: 'update-available',
        name: 'Update Available',
        enabled: true,
        triggers: ['mobile'],
        bellEnabled: true,
        bellThreshold: 'all',
        templates: {},
        description: 'When a container has a new version',
      },
    ]);

    notificationRouter.init();
    const handler = mockRouter.get.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler({}, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'update-available',
          name: 'Update Available',
          enabled: true,
          triggers: ['edge.pushover.mobile', 'fallback.pushover.mobile'],
          bellEnabled: true,
          bellThreshold: 'all',
          templates: {},
          description: 'When a container has a new version',
        },
      ],
      total: 1,
    });
  });

  test('should reject unsupported trigger ids when updating a notification rule', () => {
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: {
          triggers: ['docker.update'],
        },
      },
      res,
    );

    expect(mockUpdateNotificationRule).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Unsupported notification triggers: docker.update',
      code: 'bad-request',
    });
  });

  test('should reject Command trigger ids when updating a notification rule', () => {
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: {
          triggers: ['command.cleanup'],
        },
      },
      res,
    );

    expect(mockUpdateNotificationRule).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Unsupported notification triggers: command.cleanup',
      code: 'bad-request',
    });
  });

  test('should update bell preferences and per-trigger templates', () => {
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();
    const templates = {
      'slack.ops': {
        simpleTitle: 'Update for ${container.name}',
        simpleBody: '${container.result.releaseNotes.body}',
      },
    };

    handler(
      {
        params: { id: 'update-available' },
        body: { bellEnabled: false, bellThreshold: 'major', templates },
      },
      res,
    );

    expect(mockUpdateNotificationRule).toHaveBeenCalledWith('update-available', {
      bellEnabled: false,
      bellThreshold: 'major',
      templates,
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('should reject template overrides for action or unknown triggers', () => {
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: { templates: { 'docker.update': { simpleTitle: 'Nope' } } },
      },
      res,
    );

    expect(mockUpdateNotificationRule).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Unsupported notification triggers: docker.update',
      code: 'bad-request',
    });
  });

  test('should reject template overrides for Command triggers', () => {
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: { templates: { 'command.cleanup': { simpleTitle: 'Nope' } } },
      },
      res,
    );

    expect(mockUpdateNotificationRule).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Unsupported notification triggers: command.cleanup',
      code: 'bad-request',
    });
  });

  test('should preview draft templates with the selected notification trigger', () => {
    notificationRouter.init();
    const handler = mockRouter.post.mock.calls.find((call) => call[0] === '/:id/preview')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: {
          triggerId: 'slack.ops',
          templates: { simpleTitle: 'Preview ${container.name}' },
        },
      },
      res,
    );

    expect(mockPreviewNotificationTemplates).toHaveBeenCalledWith('update-available', {
      simpleTitle: 'Preview ${container.name}',
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      simpleTitle: 'Preview ${container.name}',
      simpleBody: 'Default body',
      batchTitle: 'Default batch',
    });
  });

  test('should reject Command triggers when previewing templates', () => {
    notificationRouter.init();
    const handler = mockRouter.post.mock.calls.find((call) => call[0] === '/:id/preview')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: { triggerId: 'command.cleanup', templates: {} },
      },
      res,
    );

    expect(mockPreviewNotificationTemplates).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Unsupported notification trigger: command.cleanup',
      code: 'bad-request',
    });
  });

  test('should normalize preview notification rule ids before rendering', () => {
    mockPreviewNotificationTemplates.mockImplementationOnce((ruleId, templates) => {
      if (ruleId !== 'update-available') {
        throw new Error(`Unsupported notification rule: ${ruleId}`);
      }
      return {
        simpleTitle: templates.simpleTitle ?? `Default ${ruleId}`,
        simpleBody: templates.simpleBody ?? 'Default body',
        batchTitle: templates.batchTitle ?? 'Default batch',
      };
    });
    notificationRouter.init();
    const handler = mockRouter.post.mock.calls.find((call) => call[0] === '/:id/preview')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'Update-Available' },
        body: { triggerId: 'slack.ops', templates: {} },
      },
      res,
    );

    expect(mockPreviewNotificationTemplates).toHaveBeenCalledWith('update-available', {});
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      simpleTitle: 'Default update-available',
      simpleBody: 'Default body',
      batchTitle: 'Default batch',
    });
  });

  test('should return 404 when previewing an unknown notification rule', () => {
    notificationRouter.init();
    const handler = mockRouter.post.mock.calls.find((call) => call[0] === '/:id/preview')[1];
    const res = createMockResponse();

    handler({ params: { id: 'missing' }, body: { triggerId: 'slack.ops', templates: {} } }, res);

    expect(mockPreviewNotificationTemplates).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Notification rule not found',
      code: 'not-found',
    });
  });

  test('should validate preview payloads and trigger resolution', () => {
    notificationRouter.init();
    const handler = mockRouter.post.mock.calls.find((call) => call[0] === '/:id/preview')[1];

    const invalidResponse = createMockResponse();
    handler({ params: { id: 'update-available' }, body: {} }, invalidResponse);
    expect(invalidResponse.status).toHaveBeenCalledWith(400);

    const missingBodyResponse = createMockResponse();
    handler({ params: { id: 'update-available' } }, missingBodyResponse);
    expect(missingBodyResponse.status).toHaveBeenCalledWith(400);

    const unsupportedResponse = createMockResponse();
    handler(
      { params: { id: 'update-available' }, body: { triggerId: 'docker.update' } },
      unsupportedResponse,
    );
    expect(unsupportedResponse.json).toHaveBeenCalledWith({
      error: 'Unsupported notification trigger: docker.update',
      code: 'bad-request',
    });

    const incapableResponse = createMockResponse();
    handler(
      { params: { id: 'update-available' }, body: { triggerId: 'smtp.ops' } },
      incapableResponse,
    );
    expect(incapableResponse.json).toHaveBeenCalledWith({
      error: 'Notification trigger cannot render previews: smtp.ops',
      code: 'bad-request',
    });
  });

  test('should return 500 when preview rendering throws', () => {
    mockPreviewNotificationTemplates.mockImplementationOnce(() => {
      throw new Error('preview failed');
    });
    notificationRouter.init();
    const handler = mockRouter.post.mock.calls.find((call) => call[0] === '/:id/preview')[1];
    const res = createMockResponse();

    handler({ params: { id: 'update-available' }, body: { triggerId: 'slack.ops' } }, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Internal server error',
      code: 'internal-error',
    });
  });

  test('should reject invalid notification update payload', () => {
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: { enabled: 'yes' },
      },
      res,
    );

    expect(mockUpdateNotificationRule).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid request parameters',
      code: 'bad-request',
    });
  });

  test('should reject empty notification update payload when request body is undefined', () => {
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
      },
      res,
    );

    expect(mockUpdateNotificationRule).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid request parameters',
      code: 'bad-request',
    });
  });

  test('should return 404 when updating unknown rule id', () => {
    mockUpdateNotificationRule.mockReturnValueOnce(undefined);
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'missing' },
        body: { enabled: false },
      },
      res,
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Notification rule not found',
      code: 'not-found',
    });
  });

  test('should return 500 when store update throws', () => {
    mockUpdateNotificationRule.mockImplementationOnce(() => {
      throw new Error('update failure');
    });
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: { enabled: true },
      },
      res,
    );

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Internal server error',
      code: 'internal-error',
    });
  });

  test('should return 500 when store update throws a string', () => {
    mockUpdateNotificationRule.mockImplementationOnce(() => {
      throw 'update failure';
    });
    notificationRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id')[1];
    const res = createMockResponse();

    handler(
      {
        params: { id: 'update-available' },
        body: { enabled: true },
      },
      res,
    );

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Internal server error',
      code: 'internal-error',
    });
  });

  describe('payload edge handling', () => {
    function getHandlerFor(method: 'patch' | 'post', route: string) {
      notificationRouter.init();
      return mockRouter[method].mock.calls.find((call) => call[0] === route)[1];
    }

    test('strips unknown fields from a notification rule update', () => {
      const res = createMockResponse();

      getHandlerFor('patch', '/:id')(
        { params: { id: 'update-available' }, body: { enabled: false, unexpected: 'x' } },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockUpdateNotificationRule).toHaveBeenCalledWith('update-available', {
        enabled: false,
      });
    });

    test('lists every unsupported trigger in an update, comma separated', () => {
      const res = createMockResponse();

      getHandlerFor('patch', '/:id')(
        {
          params: { id: 'update-available' },
          body: { triggers: ['docker.update', 'nope.one'] },
        },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unsupported notification triggers: docker.update, nope.one',
        code: 'bad-request',
      });
    });

    test('lists every unsupported template trigger in an update, comma separated', () => {
      const res = createMockResponse();

      getHandlerFor('patch', '/:id')(
        {
          params: { id: 'update-available' },
          body: {
            templates: {
              'docker.update': { simpleTitle: 'a' },
              'nope.one': { simpleTitle: 'b' },
            },
          },
        },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unsupported notification triggers: docker.update, nope.one',
        code: 'bad-request',
      });
    });

    test('strips unknown fields from a preview request', () => {
      const res = createMockResponse();

      getHandlerFor('post', '/:id/preview')(
        {
          params: { id: 'update-available' },
          body: { triggerId: 'slack.ops', templates: { simpleTitle: 'Hi' }, unexpected: 'x' },
        },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPreviewNotificationTemplates).toHaveBeenCalledWith('update-available', {
        simpleTitle: 'Hi',
      });
    });

    test('rejects a preview request without a trigger id as invalid parameters', () => {
      const res = createMockResponse();

      getHandlerFor('post', '/:id/preview')({ params: { id: 'update-available' }, body: {} }, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Invalid request parameters',
        code: 'bad-request',
      });
      expect(mockGetNotificationRule).not.toHaveBeenCalled();
    });

    test('reports an unknown rule when a preview request carries no rule id', () => {
      const res = createMockResponse();
      mockGetNotificationRule.mockReturnValueOnce(undefined);

      getHandlerFor('post', '/:id/preview')(
        { params: {}, body: { triggerId: 'slack.ops', templates: {} } },
        res,
      );

      expect(mockGetNotificationRule).toHaveBeenCalledWith(undefined);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Notification rule not found',
        code: 'not-found',
      });
    });
  });
});
