import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createMockRequest, createMockResponse } from '../test/helpers.js';
import * as requestUpdate from '../updates/request-update.js';
import {
  getRouteRoleFloor,
  getRouteScope,
  ROLE_FLOOR_EXEMPT,
  SESSION_ONLY,
} from './route-scopes.js';

const {
  mockRouter,
  mockRateLimit,
  mockChild,
  mockGetWebhookConfiguration,
  mockGetContainers,
  mockGetState,
  mockInsertAudit,
  mockGetWebhookCounter,
  mockLogWarn,
} = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), post: vi.fn() },
  mockRateLimit: vi.fn(() => 'rate-limit-middleware'),
  mockChild: vi.fn(),
  mockGetWebhookConfiguration: vi.fn(),
  mockGetContainers: vi.fn(() => []),
  mockGetState: vi.fn(() => ({ watcher: {}, trigger: {} })),
  mockInsertAudit: vi.fn(),
  mockGetWebhookCounter: vi.fn(),
  mockLogWarn: vi.fn(),
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));
vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));
vi.mock('express-rate-limit', () => ({ default: mockRateLimit }));
vi.mock('../configuration/index.js', () => ({
  getWebhookConfiguration: mockGetWebhookConfiguration,
  getServerConfiguration: vi.fn(() => ({ feature: { containeractions: true } })),
  getVersion: vi.fn(() => 'test-version'),
}));
vi.mock('../store/container.js', () => ({ getContainers: mockGetContainers }));
vi.mock('../registry/index.js', () => ({ getState: mockGetState }));
vi.mock('../store/audit.js', () => ({ insertAudit: mockInsertAudit }));
vi.mock('../prometheus/audit.js', () => ({ getAuditCounter: vi.fn() }));
vi.mock('../prometheus/webhook.js', () => ({ getWebhookCounter: mockGetWebhookCounter }));
vi.mock('../prometheus/compatibility.js', () => ({ recordLegacyInput: vi.fn() }));
vi.mock('../log/index.js', () => ({
  default: {
    child: mockChild.mockImplementation(() => ({
      info: vi.fn(),
      warn: mockLogWarn,
      debug: vi.fn(),
      error: vi.fn(),
    })),
  },
}));
vi.mock('./container/handlers/common.js', () => ({
  resolveWatcherIdForContainer: vi.fn((c) =>
    c.agent ? `${c.agent}.docker.${c.watcher ?? 'local'}` : `docker.${c.watcher ?? 'local'}`,
  ),
}));

import * as webhookRouter from './webhook.js';

const SHARED = 's'.repeat(24);
const WATCHALL = 'a'.repeat(24);
const WATCH = 'w'.repeat(24);
const UPDATE = 'u'.repeat(24);

// The module-level logger is created at import, before any mock is cleared.
const loggerChildCalls = [...mockChild.mock.calls];

function getAuthMiddleware() {
  webhookRouter.init();
  return mockRouter.use.mock.calls[2][0];
}

function getHandler(path: string) {
  webhookRouter.init();
  return mockRouter.post.mock.calls.find((call) => call[0] === path)?.[1];
}

function configure(config: Record<string, unknown>) {
  mockGetWebhookConfiguration.mockReturnValue({ enabled: true, token: SHARED, ...config });
}

function authenticate(path: string, secret: string) {
  const next = vi.fn();
  const res = createMockResponse();
  getAuthMiddleware()(
    createMockRequest({ path, headers: { authorization: `Bearer ${secret}` } }),
    res,
    next,
  );
  return { next, res };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetContainers.mockReturnValue([]);
  mockGetState.mockReturnValue({ watcher: {}, trigger: {} });
  mockGetWebhookCounter.mockReturnValue({ inc: vi.fn() });
});

describe('module wiring', () => {
  test('logs under the webhook component', () => {
    expect(loggerChildCalls).toContainEqual([{ component: 'webhook' }]);
  });

  test('rate limits to 30 requests per 15 minutes with standard headers only', () => {
    webhookRouter.init();

    expect(mockRateLimit).toHaveBeenCalledWith({
      windowMs: 15 * 60 * 1000,
      max: 30,
      standardHeaders: true,
      legacyHeaders: false,
      validate: { xForwardedForHeader: false },
      handler: expect.any(Function),
    });
  });
});

describe('route declarations', () => {
  test.each(['/watch', '/watch/:containerName', '/update/:containerName'])(
    '%s is session-only and exempt from the human role floor',
    (path) => {
      const handler = getHandler(path);

      expect(getRouteScope(handler)).toBe(SESSION_ONLY);
      expect(getRouteRoleFloor(handler)).toBe(ROLE_FLOOR_EXEMPT);
    },
  );
});

describe('credential selection by endpoint', () => {
  const endpointTokens = { watchall: WATCHALL, watch: WATCH, update: UPDATE };

  test.each([
    ['/x/webhook/watch', WATCHALL],
    ['/x/api/webhook/watch', WATCHALL],
    ['/api/webhook/watch/web', WATCH],
    ['/X/Webhook/WATCH', WATCHALL],
    ['/x/webhook/watch/web', WATCH],
    ['/x/api/webhook/update/web', UPDATE],
  ])('%s demands its own endpoint credential, never the shared one', (path, expected) => {
    configure({ tokens: endpointTokens });

    const withShared = authenticate(path, SHARED);
    expect(withShared.res.status).toHaveBeenCalledWith(401);
    expect(withShared.next).not.toHaveBeenCalled();

    const withOwn = authenticate(path, expected);
    expect(withOwn.next).toHaveBeenCalledTimes(1);
  });

  test('an endpoint credential does not open a different endpoint', () => {
    configure({ tokens: endpointTokens });

    for (const [path, wrong] of [
      ['/watch', WATCH],
      ['/watch/web', UPDATE],
      ['/update/web', WATCHALL],
    ] as const) {
      const { next, res } = authenticate(path, wrong);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    }
  });

  test('a configuration with no endpoint credentials object falls back to the shared one', () => {
    configure({});

    const { next } = authenticate('/watch', SHARED);

    expect(next).toHaveBeenCalledTimes(1);
  });

  test('with only some endpoint credentials set the others fail closed', () => {
    configure({ tokens: { update: UPDATE } });

    for (const path of ['/watch', '/watch/web']) {
      const { next, res } = authenticate(path, SHARED);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(next).not.toHaveBeenCalled();
    }
    expect(authenticate('/update/web', UPDATE).next).toHaveBeenCalledTimes(1);
  });
});

describe('ambiguous container names', () => {
  const ambiguous = [
    { name: 'dup', watcher: 'w1', agent: undefined },
    { name: 'dup', watcher: 'w2', agent: null },
    { name: 'dup', watcher: 'w3', agent: '' },
    { name: 'dup', watcher: 'w4', agent: 'edge' },
  ];

  test.each(['/watch/:containerName', '/update/:containerName'])(
    '%s lists every source and says how to disambiguate',
    async (path) => {
      mockGetContainers.mockReturnValue(ambiguous);
      const res = createMockResponse();

      await getHandler(path)(createMockRequest({ params: { containerName: 'dup' } }), res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error:
          'Ambiguous container name: matches multiple sources (agent=__local__,watcher=w1; agent=__local__,watcher=w2; agent=__local__,watcher=w3; agent=edge,watcher=w4). Add ?agent=__local__ for controller-local containers, or use ?agent= and/or ?watcher= to disambiguate.',
        code: 'conflict',
      });
    },
  );

  test.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty string', ''],
  ])('?agent=__local__ selects a container whose agent is %s', async (_label, agent) => {
    const local = { name: 'dup', watcher: 'local', agent, image: { name: 'nginx' } };
    const remote = { name: 'dup', watcher: 'local', agent: 'edge', image: { name: 'nginx' } };
    mockGetContainers.mockReturnValue([remote, local]);
    const watchContainer = vi.fn().mockResolvedValue(undefined);
    mockGetState.mockReturnValue({ watcher: { 'docker.local': { watchContainer } }, trigger: {} });
    const res = createMockResponse();

    await getHandler('/watch/:containerName')(
      createMockRequest({ params: { containerName: 'dup' }, query: { agent: '__local__' } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(watchContainer).toHaveBeenCalledWith(local);
  });
});

describe('failures are audited and counted', () => {
  const container = { name: 'web', watcher: 'local', image: { name: 'nginx' } };

  test('watch-all failure records the wildcard container and the watch-all counter', async () => {
    const inc = vi.fn();
    mockGetWebhookCounter.mockReturnValue({ inc });
    mockGetState.mockReturnValue({
      watcher: { 'docker.local': { watch: vi.fn().mockRejectedValue(new Error('no luck')) } },
      trigger: {},
    });
    const res = createMockResponse();

    await getHandler('/watch')(createMockRequest(), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'webhook-watch',
        containerName: '*',
        status: 'error',
        details: 'no luck',
      }),
    );
    expect(inc).toHaveBeenCalledWith({ action: 'watch-all' });
  });

  test('watch-all failure still answers when the counter is not registered', async () => {
    mockGetWebhookCounter.mockReturnValue(undefined);
    mockGetState.mockReturnValue({
      watcher: { 'docker.local': { watch: vi.fn().mockRejectedValue(new Error('no luck')) } },
      trigger: {},
    });
    const res = createMockResponse();

    await getHandler('/watch')(createMockRequest(), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Error triggering watch cycle',
      code: 'internal-error',
    });
  });

  test('watch-all success reports how many watchers it triggered', async () => {
    mockGetState.mockReturnValue({
      watcher: {
        'docker.a': { watch: vi.fn().mockResolvedValue(undefined) },
        'docker.b': { watch: vi.fn().mockResolvedValue(undefined) },
      },
      trigger: {},
    });

    await getHandler('/watch')(createMockRequest(), createMockResponse());

    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'success', details: 'Triggered 2 watcher(s)' }),
    );
  });

  test('a failing container watch is audited and counted as watch-container', async () => {
    const inc = vi.fn();
    mockGetWebhookCounter.mockReturnValue({ inc });
    mockGetContainers.mockReturnValue([container]);
    mockGetState.mockReturnValue({
      watcher: { 'docker.local': { watchContainer: vi.fn().mockRejectedValue(new Error('down')) } },
      trigger: {},
    });
    const res = createMockResponse();

    await getHandler('/watch/:containerName')(
      createMockRequest({ params: { containerName: 'web' } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(500);
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'webhook-watch-container',
        containerName: 'web',
        status: 'error',
        details: 'down',
      }),
    );
    expect(inc).toHaveBeenCalledWith({ action: 'watch-container' });
    expect(mockLogWarn).toHaveBeenCalledWith('Error watching container web (down)');
  });

  test('a failing container update is audited and counted as update-container', async () => {
    const inc = vi.fn();
    mockGetWebhookCounter.mockReturnValue({ inc });
    mockGetContainers.mockReturnValue([container]);
    const spy = vi
      .spyOn(requestUpdate, 'requestContainerUpdate')
      .mockRejectedValueOnce(new Error('boom'));
    const res = createMockResponse();

    try {
      await getHandler('/update/:containerName')(
        createMockRequest({ params: { containerName: 'web' } }),
        res,
      );
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Error updating container web',
      code: 'internal-error',
    });
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'webhook-update',
        containerName: 'web',
        status: 'error',
        details: 'boom',
      }),
    );
    expect(inc).toHaveBeenCalledWith({ action: 'update-container' });
    expect(mockLogWarn).toHaveBeenCalledWith('Error updating container web (boom)');
  });

  test('a failing container update still answers when the counter is not registered', async () => {
    mockGetWebhookCounter.mockReturnValue(undefined);
    mockGetContainers.mockReturnValue([container]);
    const spy = vi
      .spyOn(requestUpdate, 'requestContainerUpdate')
      .mockRejectedValueOnce(new Error('boom'));
    const res = createMockResponse();

    try {
      await getHandler('/update/:containerName')(
        createMockRequest({ params: { containerName: 'web' } }),
        res,
      );
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toHaveBeenCalledWith(500);
  });

  test('a failing container watch still answers when the counter is not registered', async () => {
    mockGetWebhookCounter.mockReturnValue(undefined);
    mockGetContainers.mockReturnValue([container]);
    mockGetState.mockReturnValue({
      watcher: { 'docker.local': { watchContainer: vi.fn().mockRejectedValue(new Error('down')) } },
      trigger: {},
    });
    const res = createMockResponse();

    await getHandler('/watch/:containerName')(
      createMockRequest({ params: { containerName: 'web' } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(500);
  });
});
