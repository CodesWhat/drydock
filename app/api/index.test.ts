import http from 'node:http';
import type { AddressInfo } from 'node:net';

const {
  mockApp,
  mockRouter,
  mockFs,
  mockHttps,
  mockGetServerConfiguration,
  mockHttpServer,
  mockHttpsServer,
} = vi.hoisted(() => {
  const mockHttpServer = {
    on: vi.fn(),
    prependListener: vi.fn(),
  };
  const mockHttpsServer = {
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    listen: vi.fn((port, cb) => cb()),
  };
  const mockRouter = {
    use: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
  };
  return {
    mockApp: {
      disable: vi.fn(),
      set: vi.fn(),
      use: vi.fn(),
      listen: vi.fn((port, cb) => {
        cb();
        return mockHttpServer;
      }),
    },
    mockRouter,
    mockFs: {
      readFileSync: vi.fn(),
    },
    mockHttpServer,
    mockHttpsServer,
    mockHttps: {
      createServer: vi.fn(() => mockHttpsServer),
    },
    mockGetServerConfiguration: vi.fn(() => ({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    })),
  };
});
const mockLog = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
const mockDdEnvVars = vi.hoisted(() => ({}) as Record<string, string | undefined>);
const mockHelmet = vi.hoisted(() => vi.fn(() => 'helmet-middleware'));
const mockIsInternetlessModeEnabled = vi.hoisted(() => vi.fn(() => false));
const mockGetSessionMiddleware = vi.hoisted(() => vi.fn(() => vi.fn()));
const mockAttachContainerLogStreamWebSocketServer = vi.hoisted(() => vi.fn());
const mockAttachSystemLogStreamWebSocketServer = vi.hoisted(() => vi.fn());
const mockAttachPortwingWsServer = vi.hoisted(() => vi.fn());
const mockGetExperimentalPortwingEnabled = vi.hoisted(() => vi.fn(() => false));
const mockGetWudCardCompatEnabled = vi.hoisted(() => vi.fn(() => false));

vi.mock('node:fs', () => ({
  default: mockFs,
}));

vi.mock('node:https', () => ({
  default: mockHttps,
}));

vi.mock('express', () => ({
  default: Object.assign(
    vi.fn(() => mockApp),
    {
      json: vi.fn(() => 'json-middleware'),
      Router: vi.fn(() => mockRouter),
    },
  ),
}));

vi.mock('cors', () => ({
  default: vi.fn(() => 'cors-middleware'),
}));

vi.mock('compression', () => {
  const compression = vi.fn(() => 'compression-middleware');
  compression.filter = vi.fn(() => true);
  return { default: compression };
});

vi.mock('helmet', () => ({
  default: mockHelmet,
}));

vi.mock('../log', () => ({
  default: {
    child: vi.fn(() => mockLog),
  },
}));

vi.mock('./auth', () => ({
  init: vi.fn(),
  getSessionMiddleware: mockGetSessionMiddleware,
}));

// Real `./api` imports below would otherwise pull the exporter client, whose proxy
// agent extends the `node:https` this file mocks.
vi.mock('./gpu', () => ({
  init: vi.fn(() => ({})),
}));

vi.mock('./api', () => ({
  init: vi.fn(() => 'api-router'),
}));

vi.mock('./compat/wudcard', () => ({
  init: vi.fn(() => 'wudcard-compat-router'),
}));

vi.mock('./ui', () => ({
  init: vi.fn(() => 'ui-router'),
}));

vi.mock('./prometheus', () => ({
  init: vi.fn(() => 'prometheus-router'),
}));

const mockSetAuthReadyFn = vi.hoisted(() => vi.fn());
const mockIsAuthenticationReadyForIndex = vi.hoisted(() => vi.fn(() => false));

vi.mock('./health', () => ({
  init: vi.fn(() => 'health-router'),
  setAuthReadyFn: mockSetAuthReadyFn,
}));

vi.mock('./auth-strategies', () => ({
  isAuthenticationReady: mockIsAuthenticationReadyForIndex,
}));

vi.mock('./container/log-stream', () => ({
  attachContainerLogStreamWebSocketServer: mockAttachContainerLogStreamWebSocketServer,
}));

vi.mock('./log-stream', () => ({
  attachSystemLogStreamWebSocketServer: mockAttachSystemLogStreamWebSocketServer,
}));

vi.mock('./portwing-ws', () => ({
  attachPortwingWsServer: mockAttachPortwingWsServer,
}));

vi.mock('../configuration', () => ({
  getServerConfiguration: mockGetServerConfiguration,
  ddEnvVars: mockDdEnvVars,
  getExperimentalPortwingEnabled: mockGetExperimentalPortwingEnabled,
  getWudCardCompatEnabled: mockGetWudCardCompatEnabled,
}));

vi.mock('../store/settings', () => ({
  isInternetlessModeEnabled: mockIsInternetlessModeEnabled,
}));

function mockActualApiRouterStatsLifecycle() {
  const mockStatsAggregator = {
    start: vi.fn(),
    stop: vi.fn(),
    getCurrent: vi.fn(),
    subscribe: vi.fn(),
  };
  const mockCreateContainerStatsAggregator = vi.fn(() => mockStatsAggregator);
  const mockStatsHandlers = {
    getStatsSummary: vi.fn(),
    streamStatsSummary: vi.fn(),
  };

  vi.doUnmock('./api.js');
  vi.doUnmock('./stats.js');
  vi.doMock('../configuration/index.js', () => ({
    getServerConfiguration: mockGetServerConfiguration,
    ddEnvVars: mockDdEnvVars,
    getExperimentalPortwingEnabled: mockGetExperimentalPortwingEnabled,
    getWudCardCompatEnabled: mockGetWudCardCompatEnabled,
  }));
  vi.doMock('../stats/aggregator.js', () => ({
    createContainerStatsAggregator: mockCreateContainerStatsAggregator,
  }));
  vi.doMock('../store/container.js', () => ({
    getContainers: vi.fn(() => []),
  }));
  vi.doMock('../registry/index.js', () => ({
    getState: vi.fn(() => ({ watcher: {} })),
  }));
  vi.doMock('./container/stats.js', () => ({
    createSummaryStatsHandlers: vi.fn(() => mockStatsHandlers),
  }));
  vi.doMock('express-rate-limit', () => ({
    default: vi.fn(() => 'api-rate-limiter'),
  }));
  vi.doMock('./auth.js', () => ({
    init: vi.fn(),
    getSessionMiddleware: mockGetSessionMiddleware,
    requireAuthentication: vi.fn(),
  }));
  vi.doMock('./csrf.js', () => ({
    requireSameOriginForMutations: vi.fn(),
  }));
  vi.doMock('./error-response.js', () => ({
    sendRateLimitResponse: vi.fn(),
    sendErrorResponse: vi.fn(),
  }));
  vi.doMock('./json-content-type.js', () => ({
    requireJsonContentTypeForMutations: vi.fn(),
    shouldParseJsonBody: vi.fn(() => false),
  }));
  vi.doMock('./rate-limit-key.js', () => ({
    createAuthenticatedRouteRateLimitKeyGenerator: vi.fn(() => undefined),
    isIdentityAwareRateLimitKeyingEnabled: vi.fn(() => false),
  }));

  const routerModules = [
    './agent.js',
    './api-keys.js',
    './app.js',
    './approvals.js',
    './audit.js',
    './authentication.js',
    './backup.js',
    './builds.js',
    './cleanup.js',
    './config.js',
    './container.js',
    './container-actions.js',
    './container-dependencies.js',
    './debug.js',
    './dependency-groups.js',
    './group.js',
    './group-policy.js',
    './icons.js',
    './images.js',
    './internal-self-update.js',
    './log.js',
    './portwing.js',
    './portwing-enrollment-codes.js',
    './notification.js',
    './notification-outbox.js',
    './notification-silence.js',
    './operation.js',
    './preview.js',
    './preferences.js',
    './registry.js',
    './self-update.js',
    './server.js',
    './settings.js',
    './sse.js',
    './store.js',
    './totp-factor.js',
    './trigger.js',
    './update-operations.js',
    './users.js',
    './volumes.js',
    './watcher.js',
    './webhook.js',
    './webhooks.js',
  ];

  for (const modulePath of routerModules) {
    // An object, not a string sentinel: api.ts mounts these through
    // mountRouter, which records the mount path on the router it is handed.
    vi.doMock(modulePath, () => ({
      init: vi.fn(() => ({ router: `${modulePath}-router` })),
    }));
  }
  // Two routers in one module: the container-scoped routes and the top-level collection.
  vi.doMock('./label-override.js', () => ({
    init: vi.fn(() => ({ router: './label-override.js-router' })),
    initCollection: vi.fn(() => ({ router: './label-override.js-collection-router' })),
  }));

  vi.doMock('./trigger-routes.js', () => ({
    initActions: vi.fn(() => ({ router: './actions-router' })),
    initNotificationTriggers: vi.fn(() => ({ router: './notification-triggers-router' })),
    deprecateLegacyTriggerRoutes: vi.fn(),
  }));

  return { mockCreateContainerStatsAggregator, mockStatsAggregator };
}

// The index module reads configuration at module level, so we must
// re-import after setting the desired mock return value.
describe('API Index', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApp.disable.mockClear();
    mockApp.set.mockClear();
    mockApp.use.mockClear();
    mockApp.listen.mockClear();
    mockRouter.use.mockClear();
    mockRouter.get.mockClear();
    mockHttpServer.on.mockClear();
    mockHttpServer.prependListener.mockClear();
    mockHttpsServer.listen.mockClear();
    mockHttpsServer.on.mockClear();
    mockHelmet.mockClear();
    mockIsInternetlessModeEnabled.mockReturnValue(false);
    mockGetSessionMiddleware.mockReset();
    mockGetSessionMiddleware.mockReturnValue(vi.fn());
    mockAttachContainerLogStreamWebSocketServer.mockClear();
    mockAttachSystemLogStreamWebSocketServer.mockClear();
    mockAttachPortwingWsServer.mockClear();
    mockGetExperimentalPortwingEnabled.mockReturnValue(false);
    mockGetWudCardCompatEnabled.mockReturnValue(false);
    Object.keys(mockDdEnvVars).forEach((key) => delete mockDdEnvVars[key]);
  });

  test.each([
    ['HTTP', {}],
    ['HTTPS', { enabled: true, key: '/key.pem', cert: '/cert.pem' }],
  ])('should log the port and exit when the %s port is in use', async (protocol, tls) => {
    mockGetServerConfiguration.mockReturnValue({ enabled: true, port: 3000, cors: {}, tls });
    const inUse = new Error('listen EADDRINUSE');
    if (protocol === 'HTTPS') {
      mockHttpsServer.listen.mockImplementationOnce(() =>
        mockHttpsServer.once.mock.lastCall?.[1](inUse),
      );
    } else {
      mockApp.listen.mockImplementationOnce((_port, cb) => cb(inUse));
    }
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });
    vi.resetModules();
    const indexRouter = await import('./index.js');

    await expect(indexRouter.init()).rejects.toThrow('process.exit');

    expect(exit).toHaveBeenCalledWith(1);
    expect(mockLog.error).toHaveBeenCalledWith(
      `Server cannot listen on port 3000 (${protocol}): listen EADDRINUSE`,
    );
    expect(mockLog.info).not.toHaveBeenCalledWith(expect.stringContaining('listening on port'));
    exit.mockRestore();
  });

  test('should not start server when disabled', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: false,
      port: 3000,
      cors: {},
      tls: {},
    });

    // Re-import to pick up the new configuration
    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    // auth.init should not have been called since server is disabled
    // We need to check the freshly imported auth mock
    const freshAuth = await import('./auth.js');
    expect(freshAuth.init).not.toHaveBeenCalled();
  });

  test('should strip DD_SERVER_BASEPATH from requests and websocket upgrades', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      basepath: '/drydock',
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const stripMiddleware = mockApp.use.mock.calls
      .map(([handler]) => handler)
      .find((handler) => typeof handler === 'function' && handler.length === 3);
    const req = { url: '/drydock/api/v1/app' };
    const next = vi.fn();
    stripMiddleware(req, {}, next);
    expect(req.url).toBe('/api/v1/app');
    expect(next).toHaveBeenCalled();

    expect(mockHttpServer.prependListener).toHaveBeenCalledWith('upgrade', expect.any(Function));
    const upgrade = { url: '/drydock/api/v1/log/stream' };
    mockHttpServer.prependListener.mock.calls[0][1](upgrade);
    expect(upgrade.url).toBe('/api/v1/log/stream');
  });

  test('should not register base path handling without DD_SERVER_BASEPATH', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      basepath: '',
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockHttpServer.prependListener).not.toHaveBeenCalled();
  });

  test('should start HTTP server when enabled', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetExperimentalPortwingEnabled.mockReturnValue(true);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.listen).toHaveBeenCalledWith(3000, expect.any(Function));
    expect(mockAttachContainerLogStreamWebSocketServer).toHaveBeenCalledWith({
      server: mockHttpServer,
      sessionMiddleware: expect.any(Function),
      serverConfiguration: expect.objectContaining({ enabled: true }),
      isRateLimited: expect.any(Function),
    });
    expect(mockAttachSystemLogStreamWebSocketServer).toHaveBeenCalledWith({
      server: mockHttpServer,
      sessionMiddleware: expect.any(Function),
      serverConfiguration: expect.objectContaining({ enabled: true }),
      isRateLimited: expect.any(Function),
    });
    expect(mockAttachPortwingWsServer).toHaveBeenCalledWith({
      server: mockHttpServer,
      serverConfiguration: expect.objectContaining({ enabled: true }),
      isRateLimited: expect.any(Function),
    });
  });

  test('should share a single rate limiter across both WebSocket log stream gateways', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const containerIsRateLimited =
      mockAttachContainerLogStreamWebSocketServer.mock.calls[0][0].isRateLimited;
    const systemIsRateLimited =
      mockAttachSystemLogStreamWebSocketServer.mock.calls[0][0].isRateLimited;
    expect(containerIsRateLimited).toBe(systemIsRateLimited);
  });

  test('should give the Portwing gateway its own rate limiter, separate from the log streams', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetExperimentalPortwingEnabled.mockReturnValue(true);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const logStreamIsRateLimited =
      mockAttachContainerLogStreamWebSocketServer.mock.calls[0][0].isRateLimited;
    const portwingIsRateLimited = mockAttachPortwingWsServer.mock.calls[0][0].isRateLimited;
    expect(portwingIsRateLimited).not.toBe(logStreamIsRateLimited);

    // Exhausting the Portwing bucket for one address leaves the log streams alone.
    let portwingLimited = false;
    let admitted = 0;
    for (let i = 0; i < 100_000 && !portwingLimited; i += 1) {
      portwingLimited = portwingIsRateLimited('ip:203.0.113.5');
      if (!portwingLimited) {
        admitted += 1;
      }
    }
    expect(portwingLimited).toBe(true);
    // Never tighter than the shared 1000 per 15 minutes it used to sit behind.
    expect(admitted).toBeGreaterThanOrEqual(1000);
    expect(logStreamIsRateLimited('ip:203.0.113.5')).toBe(false);
  });

  test('isRateLimited callback should execute and report allowed traffic for a fresh key', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const isRateLimited =
      mockAttachContainerLogStreamWebSocketServer.mock.calls[0][0].isRateLimited;
    expect(isRateLimited('127.0.0.1')).toBe(false);
  });

  test('should start HTTP server when TLS is explicitly disabled', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: { enabled: false },
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.listen).toHaveBeenCalledWith(3000, expect.any(Function));
    expect(mockHttps.createServer).not.toHaveBeenCalled();
  });

  test('should not start HTTPS server when tls.enabled is truthy but not boolean true', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {
        enabled: 'true' as unknown as boolean,
        key: '/path/to/key',
        cert: '/path/to/cert',
      },
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.listen).toHaveBeenCalledWith(3000, expect.any(Function));
    expect(mockFs.readFileSync).not.toHaveBeenCalled();
    expect(mockHttps.createServer).not.toHaveBeenCalled();
  });

  test('should enable CORS when configured', async () => {
    mockDdEnvVars.DD_SERVER_CORS_ORIGIN = 'https://example.com';
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {
        enabled: true,
        origin: 'https://example.com',
        methods: 'GET,POST',
      },
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.use).toHaveBeenCalledWith('cors-middleware');
  });

  test('should throw when CORS is enabled without DD_SERVER_CORS_ORIGIN', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {
        enabled: true,
        origin: '*',
        methods: 'GET,POST',
      },
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await expect(indexRouter.init()).rejects.toThrow(
      'DD_SERVER_CORS_ORIGIN must be configured when CORS is enabled',
    );
    expect(mockApp.use).not.toHaveBeenCalledWith('cors-middleware');
  });

  test('should allow explicit wildcard CORS origin only when DD_SERVER_CORS_ORIGIN is set', async () => {
    mockDdEnvVars.DD_SERVER_CORS_ORIGIN = '*';
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {
        enabled: true,
        origin: '*',
        methods: 'GET,POST',
      },
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.use).toHaveBeenCalledWith('cors-middleware');
  });

  test('should allow explicit trusted CORS origin when DD_SERVER_CORS_ORIGIN is set', async () => {
    mockDdEnvVars.DD_SERVER_CORS_ORIGIN = 'https://example.com';
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {
        enabled: true,
        origin: 'https://example.com',
        methods: 'GET,POST',
      },
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.use).toHaveBeenCalledWith('cors-middleware');
  });

  test('should NOT log the removed "Unversioned /api/* path is deprecated" startup warning (removed in v1.6.0)', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: { enabled: false },
      tls: { enabled: false },
      compression: { enabled: false },
      trustproxy: false,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockLog.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('Unversioned /api/* path is deprecated'),
    );
  });

  test('should mount all routers', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.use).toHaveBeenCalledWith('/health', 'health-router');
    expect(mockApp.use).toHaveBeenCalledWith('/api/v1', 'api-router');
    expect(mockApp.use).toHaveBeenCalledWith('/metrics', 'prometheus-router');
    expect(mockApp.use).toHaveBeenCalledWith('/', 'ui-router');
    // The removed unversioned /api/* alias is no longer mounted as a router
    // — only the legacy-usage tracker and the 410 tombstone (both plain
    // functions) mount at '/api'.
    expect(mockApp.use).not.toHaveBeenCalledWith('/api', 'api-router');
    const apiFunctionMountCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    expect(apiFunctionMountCalls).toHaveLength(2);
  });

  test('should NOT mount the wud-card compat router when DD_COMPAT_WUDCARD is disabled (default)', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.use).not.toHaveBeenCalledWith('/api', 'wudcard-compat-router');
    expect(mockLog.info).not.toHaveBeenCalledWith(
      expect.stringContaining('wud-card compatibility enabled'),
    );
    // Flag off: no router (string mock return value) is ever mounted at
    // '/api' anymore — just the legacy-alias usage tracker and the 410
    // tombstone, both plain functions.
    const apiRouterMountCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/api' && typeof call[1] === 'string',
    );
    expect(apiRouterMountCalls).toEqual([]);
    const apiCallsInOrder = mockApp.use.mock.calls.filter((call) => call[0] === '/api');
    expect(apiCallsInOrder).toEqual([
      ['/api', expect.any(Function)],
      ['/api', expect.any(Function)],
    ]);
  });

  test('should record a removed-path hit under a bounded resource key, not the raw path', async () => {
    // Removed paths embed live ids, so keying by req.path would grow the
    // legacy-input map and its Prometheus series without bound.
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    const compatibility = await import('../prometheus/compatibility.js');
    await indexRouter.init();

    // Middleware mounted at '/api' (the deprecated alias), not '/api/v1'.
    const aliasTrackingCall = mockApp.use.mock.calls.find(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    expect(aliasTrackingCall).toBeDefined();
    const trackLegacyApiAliasUsage = aliasTrackingCall[1];

    const finishHandlers = [];
    const res = {
      statusCode: 410,
      on: vi.fn((event, cb) => {
        if (event === 'finish') finishHandlers.push(cb);
      }),
    };
    const req = { path: '/containers/abc123/stats', baseUrl: '/api' };
    const next = vi.fn();
    trackLegacyApiAliasUsage(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.on).toHaveBeenCalledWith('finish', expect.any(Function));

    // Recording only happens once the response actually completes.
    const summaryBeforeFinish = compatibility.getLegacyInputSummary();
    expect(summaryBeforeFinish.api.keys).toHaveLength(0);

    finishHandlers.forEach((cb) => cb());

    const summary = compatibility.getLegacyInputSummary();
    expect(summary.api.keys).toContain('/api/containers/* via none');
    expect(summary.api.total).toBe(1);
  });

  test('should record a bounded "unmatched" key when a removed path is answered with 410', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    const compatibility = await import('../prometheus/compatibility.js');
    await indexRouter.init();

    const aliasTrackingCall = mockApp.use.mock.calls.find(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    const trackLegacyApiAliasUsage = aliasTrackingCall[1];

    const finishHandlers = [];
    const res = {
      statusCode: 410,
      on: vi.fn((event, cb) => {
        if (event === 'finish') finishHandlers.push(cb);
      }),
    };
    const req = { path: '/containers/abc123', baseUrl: '/api' };
    const next = vi.fn();
    trackLegacyApiAliasUsage(req, res, next);
    finishHandlers.forEach((cb) => cb());

    const summary = compatibility.getLegacyInputSummary();
    // Allowlisted first segment only, never the id, plus the client class.
    expect(summary.api.keys).toContain('/api/containers/* via none');
    expect(summary.api.keys.join(' ')).not.toContain('abc123');
    expect(summary.api.lastSeen?.['/api/containers/* via none']).toEqual(expect.any(String));
  });

  test('should log the caller once per resource and client for removed-alias hits', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const tracking = mockApp.use.mock.calls.find(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    )[1];

    const finishHandlers = [];
    const res = {
      statusCode: 410,
      on: vi.fn((event, cb) => {
        if (event === 'finish') finishHandlers.push(cb);
      }),
    };
    const req = {
      method: 'GET',
      path: '/containers/abc123',
      originalUrl: '/api/containers/abc123?x=1',
      ip: '10.1.2.3',
      baseUrl: '/api',
      headers: { 'user-agent': 'Homepage/1.0' },
    };
    tracking(req, res, vi.fn());
    tracking(req, res, vi.fn());
    finishHandlers.forEach((cb) => cb());

    const logged = mockLog.info.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('Removed unversioned API path hit'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('/api/containers/abc123');
    expect(logged[0]).not.toContain('x=1');
    expect(logged[0]).toContain('10.1.2.3');
  });

  test('should NOT record /api/v1/* fallthrough (unmatched method/path in the v1 router) as legacy-alias usage', async () => {
    // The v1 router's catch-all is GET-only, so a non-GET request to an
    // unmatched /api/v1/* path never resolves inside the /api/v1 mount at
    // all — Express falls through past it and back into this '/api'-mounted
    // middleware with req.path rewritten relative to the '/api' mount point
    // (e.g. '/v1/bogus'). That must never be recorded as unversioned-alias
    // usage — it's real /api/v1 traffic, just an unmatched verb/path.
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    const compatibility = await import('../prometheus/compatibility.js');
    await indexRouter.init();

    const aliasTrackingCall = mockApp.use.mock.calls.find(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    expect(aliasTrackingCall).toBeDefined();
    const trackLegacyApiAliasUsage = aliasTrackingCall[1];

    const next = vi.fn();
    trackLegacyApiAliasUsage({ path: '/v1/bogus' }, {}, next);
    expect(next).toHaveBeenCalled();

    const nextForBareV1 = vi.fn();
    trackLegacyApiAliasUsage({ path: '/v1' }, {}, nextForBareV1);
    expect(nextForBareV1).toHaveBeenCalled();

    const summary = compatibility.getLegacyInputSummary();
    expect(summary.api.keys).not.toContain('/v1/bogus');
    expect(summary.api.keys).not.toContain('/v1');
  });

  test('should mount the wud-card compat router at /api before the removed-alias tombstone when DD_COMPAT_WUDCARD is enabled', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(true);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.use).toHaveBeenCalledWith('/api', 'wudcard-compat-router');
    expect(mockLog.info).toHaveBeenCalledWith(
      'wud-card compatibility enabled at /api (DD_COMPAT_WUDCARD=true)',
    );

    const apiMountCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/api' && typeof call[1] === 'string',
    );
    // Compat router mounts before the 410 tombstone so the whitelisted
    // routes are answered by the shared apiRouter instance instead of
    // falling through to the tombstone.
    expect(apiMountCalls).toEqual([['/api', 'wudcard-compat-router']]);

    // The legacy-alias usage tracking middleware mounts BEFORE the compat
    // router (not between it and the tombstone): the compat router now
    // answers its whitelisted requests itself, via the shared apiRouter
    // instance, without calling next() into anything mounted after it — so
    // tracking has to run first for every /api request, whitelisted or not,
    // to still be counted.
    const apiCallsInOrder = mockApp.use.mock.calls.filter((call) => call[0] === '/api');
    expect(apiCallsInOrder).toEqual([
      ['/api', expect.any(Function)],
      ['/api', 'wudcard-compat-router'],
      ['/api', expect.any(Function)],
    ]);
  });

  test('mounts the wud-card compat router with the SAME apiRouter instance used at /api/v1, not a second/independent one (shared rate limiter)', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(true);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    const apiRouter = await import('./api.js');
    const wudCardCompatRouter = await import('./compat/wudcard.js');
    await indexRouter.init();

    // apiRouter.init() is called exactly once — index.ts builds a single
    // instance and reuses it for both mounts, instead of the compat router
    // building a second, independent one internally.
    expect(apiRouter.init).toHaveBeenCalledOnce();
    const versionedApiRouter = (apiRouter.init as ReturnType<typeof vi.fn>).mock.results[0].value;

    expect(mockApp.use).toHaveBeenCalledWith('/api/v1', versionedApiRouter);
    expect(wudCardCompatRouter.init).toHaveBeenCalledWith(versionedApiRouter);
  });

  test('real Express: with DD_COMPAT_WUDCARD on, only requests answered with 410 count as legacy-alias usage', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(true);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    const compatibility = await import('../prometheus/compatibility.js');
    await indexRouter.init();

    const apiFunctionCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    const tracking = apiFunctionCalls[0][1];
    const tombstone = apiFunctionCalls[apiFunctionCalls.length - 1][1];

    const realExpress = (await vi.importActual('express')) as typeof import('express');
    const { createWudCardCompatMiddleware } = (await vi.importActual(
      './compat/wudcard.js',
    )) as typeof import('./compat/wudcard.js');
    const v1Router = realExpress.Router();
    v1Router.use((req, res, next) => {
      if (req.headers.authorization !== 'Basic ok') {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      next();
    });
    v1Router.get('/containers', (_req, res) => {
      res.json({ data: [{ id: 'c1' }], total: 1 });
    });

    // Registered before the tracker, so its 'finish' listener has run too by
    // the time the awaiting test resumes.
    const finished: Promise<void>[] = [];
    const app = realExpress.default();
    app.use((_req, res, next) => {
      finished.push(new Promise((resolve) => res.on('finish', () => resolve())));
      next();
    });
    app.use('/api', tracking);
    app.use('/api', createWudCardCompatMiddleware(v1Router));
    app.use('/api', tombstone);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const request = async (path: string, headers: Record<string, string> = {}) => {
      const res = await fetch(`${baseUrl}${path}`, { headers });
      const body = await res.json();
      await Promise.all(finished);
      return { status: res.status, body };
    };

    try {
      const served = await request('/api/containers', { authorization: 'Basic ok' });
      expect(served).toEqual({ status: 200, body: [{ id: 'c1' }] });
      expect(compatibility.getLegacyInputSummary().api.total).toBe(0);

      const refused = await request('/api/containers');
      expect(refused.status).toBe(401);
      expect(compatibility.getLegacyInputSummary().api.total).toBe(0);

      const removed = await request('/api/settings', { authorization: 'Basic ok' });
      expect(removed.status).toBe(410);
      expect(compatibility.getLegacyInputSummary().api.total).toBe(1);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  test('real Express /api/v1 isolation: a fully-handled /api/v1 request never reaches a router mounted at /api afterward', async () => {
    // This file mocks 'express' file-wide for the tests above (they assert
    // *mount order* via the mock's recorded calls). That leaves the actual
    // claim those tests rely on — that Express's own prefix routing stops
    // trying later-mounted routers once an earlier one fully answers a
    // request — resting on manual reasoning rather than an executed
    // assertion. Prove it here with the real, unmocked express package,
    // mirroring registerRoutes()'s real mount order (/api/v1 before /api,
    // which is where the wud-card compat router mounts when the flag is
    // ON): a router mounted at /api afterward must never even see traffic
    // that /api/v1 fully handles.
    const realExpress = (await vi.importActual('express')) as typeof import('express');

    const containerEnvelope = {
      data: [{ id: 'c1' }],
      total: 1,
      limit: 0,
      offset: 0,
      hasMore: false,
    };
    const v1Router = realExpress.Router();
    v1Router.get('/containers', (_req, res) => {
      res.json(containerEnvelope);
    });

    const apiMountSpy = vi.fn();
    const apiMountedRouter = realExpress.Router();
    apiMountedRouter.use((req, _res, next) => {
      apiMountSpy(req.method, req.path);
      next();
    });
    apiMountedRouter.get('/containers', (_req, res) => {
      res.json(['should-never-be-reached']);
    });

    const app = realExpress.default();
    app.use('/api/v1', v1Router);
    app.use('/api', apiMountedRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const v1Res = await fetch(`${baseUrl}/api/v1/containers`);
      expect(v1Res.status).toBe(200);
      expect(await v1Res.json()).toEqual(containerEnvelope);
      expect(apiMountSpy).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  test('real Express: a non-whitelisted /api/* request returns 410 JSON (not 404, not SPA HTML) when DD_COMPAT_WUDCARD is disabled', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const apiFunctionCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    expect(apiFunctionCalls).toHaveLength(2);
    const tombstone = apiFunctionCalls[apiFunctionCalls.length - 1][1];

    const realExpress = (await vi.importActual('express')) as typeof import('express');
    const app = realExpress.default();
    app.use('/api', tombstone);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const expectedBody = {
      error: 'The unversioned /api/* path was removed in v1.6.0. Use /api/v1/* instead.',
      code: 'gone',
      details: {
        canonicalBasePath: '/api/v1',
        compat:
          'WUD-era clients (wud-card, Homepage whatsupdocker widget) can enable DD_COMPAT_WUDCARD',
        docs: 'https://getdrydock.com/docs/deprecations#unversioned-api-paths',
      },
    };

    try {
      const getRes = await fetch(`${baseUrl}/api/containers`);
      expect(getRes.status).toBe(410);
      expect(getRes.headers.get('content-type')).toMatch(/application\/json/);
      expect(await getRes.json()).toEqual(expectedBody);

      const postRes = await fetch(`${baseUrl}/api/containers`, { method: 'POST' });
      expect(postRes.status).toBe(410);
      expect(await postRes.json()).toEqual(expectedBody);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  test('real Express: whitelisted wud-card endpoints still serve via the compat router while a non-whitelisted /api route still 410s when DD_COMPAT_WUDCARD is enabled', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(true);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const apiFunctionCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    expect(apiFunctionCalls).toHaveLength(2);
    const tombstone = apiFunctionCalls[apiFunctionCalls.length - 1][1];

    // Real wud-card compat middleware (unmocked — this file mocks
    // './compat/wudcard' file-wide) bound to a minimal stand-in internal
    // router, exactly like compat/wudcard.ts's own init() binds it to a
    // real apiRouter.init() instance.
    const realWudcard = (await vi.importActual(
      './compat/wudcard.js',
    )) as typeof import('./compat/wudcard.js');
    const realExpress = (await vi.importActual('express')) as typeof import('express');
    const internalApiRouter = realExpress.Router();
    internalApiRouter.get('/containers', (_req, res) => {
      res.json({ data: ['whitelisted-hit'], total: 1 });
    });
    const compatMiddleware = realWudcard.createWudCardCompatMiddleware(internalApiRouter);

    const app = realExpress.default();
    app.use('/api', compatMiddleware);
    app.use('/api', tombstone);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      // GET /containers is on the wud-card whitelist and gets reshaped to a
      // bare array — answered by the compat router, never reaching the
      // tombstone.
      const whitelistedRes = await fetch(`${baseUrl}/api/containers`);
      expect(whitelistedRes.status).toBe(200);
      expect(await whitelistedRes.json()).toEqual(['whitelisted-hit']);

      // GET /registries is not on the wud-card whitelist, so it falls
      // through the compat router and hits the 410 tombstone.
      const nonWhitelistedRes = await fetch(`${baseUrl}/api/registries`);
      expect(nonWhitelistedRes.status).toBe(410);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  test('real Express: GET /api/auth/methods is no longer registered and is answered by the removed-alias tombstone', async () => {
    // Regression trap, flipped for the v1.7.0 removal: app/api/auth.ts used
    // to register this route directly on the app via auth.init(app), which
    // registerRoutes() calls BEFORE any /api mount — so as long as that
    // registration existed, it always won over anything mounted at '/api'
    // afterward, including the 410 tombstone. That registration is gone as
    // of v1.7.0 (see DEPRECATIONS.md), so nothing shadows the tombstone for
    // this path anymore and a request now falls all the way through to it.
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const apiFunctionCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    const tombstone = apiFunctionCalls[apiFunctionCalls.length - 1][1];

    const realExpress = (await vi.importActual('express')) as typeof import('express');
    const app = realExpress.default();
    // No standalone /api/auth/methods registration anymore — the tombstone
    // is the only thing that can answer this path.
    app.use('/api', tombstone);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const res = await fetch(`${baseUrl}/api/auth/methods`);
      expect(res.status).toBe(410);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  test('real Express: /api/v1/* traffic is never reached by the removed-alias tombstone mounted at /api', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const apiFunctionCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    const tombstone = apiFunctionCalls[apiFunctionCalls.length - 1][1];

    const realExpress = (await vi.importActual('express')) as typeof import('express');
    const v1Router = realExpress.Router();
    v1Router.get('/containers', (_req, res) => {
      res.json({ data: [], total: 0 });
    });

    const app = realExpress.default();
    app.use('/api/v1', v1Router);
    app.use('/api', tombstone);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const res = await fetch(`${baseUrl}/api/v1/containers`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: [], total: 0 });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  test('real Express: a non-GET request to a GET-only /api/v1/* route falls through the tombstone to a 404, not a false 410', async () => {
    // Regression trap: app/api/api.ts's catch-all is GET-only, and dozens of
    // real v1 endpoints (e.g. app/api/app.ts's GET /) only register a single
    // HTTP verb. A DELETE (or any unsupported method) to such a route never
    // resolves inside the /api/v1 mount and falls through into the '/api'
    // chain with req.path like '/v1/app' — that must reach a genuine 404,
    // never the removed-unversioned-alias 410.
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const apiFunctionCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    const tombstone = apiFunctionCalls[apiFunctionCalls.length - 1][1];

    const realExpress = (await vi.importActual('express')) as typeof import('express');
    const v1Router = realExpress.Router();
    // Mirrors app/api/app.ts registering only `router.get('/', getAppInfos)`.
    v1Router.get('/app', (_req, res) => {
      res.json({ version: '1.6.0' });
    });

    const app = realExpress.default();
    app.use('/api/v1', v1Router);
    app.use('/api', tombstone);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const res = await fetch(`${baseUrl}/api/v1/app`, { method: 'DELETE' });
      expect(res.status).toBe(404);
      expect(res.status).not.toBe(410);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  test('real Express: the legacy-alias usage tracker still records a hit for a request the tombstone answers with 410', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetWudCardCompatEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    const compatibility = await import('../prometheus/compatibility.js');
    await indexRouter.init();

    const apiFunctionCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/api' && typeof call[1] === 'function',
    );
    const tracking = apiFunctionCalls[0][1];
    const tombstone = apiFunctionCalls[apiFunctionCalls.length - 1][1];

    const realExpress = (await vi.importActual('express')) as typeof import('express');
    const app = realExpress.default();
    app.use('/api', tracking);
    app.use('/api', tombstone);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const res = await fetch(`${baseUrl}/api/containers`);
      expect(res.status).toBe(410);

      // res.on('finish') fires once the response is fully flushed, which
      // can land a tick after fetch() resolves — poll briefly instead of
      // asserting immediately.
      let summary = compatibility.getLegacyInputSummary();
      for (let attempt = 0; attempt < 20 && summary.api.total < 1; attempt += 1) {
        await new Promise((resolve) => {
          setTimeout(resolve, 25);
        });
        summary = compatibility.getLegacyInputSummary();
      }
      expect(summary.api.total).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  test('should skip mounting UI router when DD_SERVER_UI_ENABLED=false', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      ui: { enabled: false },
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.use).toHaveBeenCalledWith('/health', 'health-router');
    expect(mockApp.use).toHaveBeenCalledWith('/api/v1', 'api-router');
    expect(mockApp.use).not.toHaveBeenCalledWith('/api', 'api-router');
    expect(mockApp.use).toHaveBeenCalledWith('/metrics', 'prometheus-router');
    expect(mockApp.use).not.toHaveBeenCalledWith('/', 'ui-router');
    // A plain function is mounted at '/' instead, so headless deployments get
    // a JSON 404 for UI paths rather than falling through to Express's own
    // bare HTML 404.
    const rootFunctionMountCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/' && typeof call[1] === 'function',
    );
    expect(rootFunctionMountCalls).toHaveLength(1);
  });

  test('real Express: UI paths return a JSON 404 explaining DD_SERVER_UI_ENABLED=false, while /api/v1 and /health are unaffected', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      ui: { enabled: false },
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const rootFunctionMountCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/' && typeof call[1] === 'function',
    );
    expect(rootFunctionMountCalls).toHaveLength(1);
    const sendUiDisabledResponse = rootFunctionMountCalls[0][1];

    const realExpress = (await vi.importActual('express')) as typeof import('express');
    const healthRouter = realExpress.Router();
    healthRouter.get('/', (_req, res) => {
      res.json({ status: 'ok' });
    });
    const v1Router = realExpress.Router();
    v1Router.get('/containers', (_req, res) => {
      res.json({ data: [] });
    });

    const app = realExpress.default();
    app.use('/health', healthRouter);
    app.use('/api/v1', v1Router);
    app.use('/', sendUiDisabledResponse);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const expectedBody = {
      error:
        'The web UI is disabled (DD_SERVER_UI_ENABLED=false); the API remains available under /api/v1',
      code: 'not-found',
    };

    try {
      const rootRes = await fetch(`${baseUrl}/`);
      expect(rootRes.status).toBe(404);
      expect(rootRes.headers.get('content-type')).toMatch(/application\/json/);
      expect(await rootRes.json()).toEqual(expectedBody);

      const containersPageRes = await fetch(`${baseUrl}/containers`);
      expect(containersPageRes.status).toBe(404);
      expect(containersPageRes.headers.get('content-type')).toMatch(/application\/json/);
      expect(await containersPageRes.json()).toEqual(expectedBody);

      const v1Res = await fetch(`${baseUrl}/api/v1/containers`);
      expect(v1Res.status).toBe(200);
      expect(await v1Res.json()).toEqual({ data: [] });

      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ status: 'ok' });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  test('real Express: sendUiDisabledResponse lets unmatched API, health, and metrics paths fall through instead of returning the UI-disabled body', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      ui: { enabled: false },
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const rootFunctionMountCalls = mockApp.use.mock.calls.filter(
      (call) => call[0] === '/' && typeof call[1] === 'function',
    );
    expect(rootFunctionMountCalls).toHaveLength(1);
    const sendUiDisabledResponse = rootFunctionMountCalls[0][1];

    const realExpress = (await vi.importActual('express')) as typeof import('express');
    const app = realExpress.default();
    // No /health, /api/v1, or /metrics routers mounted ahead of it — mirrors
    // an unmatched request falling through all of them, exactly like the
    // real mount order in registerRoutes.
    app.use('/', sendUiDisabledResponse);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      // Unmatched non-GET /api/v1 path (e.g. the /api/v1 router's GET-only
      // catch-all never resolving DELETE /api/v1/app) — startsWith branch.
      const deleteRes = await fetch(`${baseUrl}/api/v1/app`, { method: 'DELETE' });
      expect(deleteRes.status).toBe(404);
      expect(await deleteRes.text()).not.toContain('The web UI is disabled');

      // Path exactly '/api' — equal branch.
      const apiRes = await fetch(`${baseUrl}/api`);
      expect(apiRes.status).toBe(404);
      expect(await apiRes.text()).not.toContain('The web UI is disabled');

      // Path under '/health' — startsWith branch.
      const healthRes = await fetch(`${baseUrl}/health/foo`);
      expect(healthRes.status).toBe(404);
      expect(await healthRes.text()).not.toContain('The web UI is disabled');

      // Path exactly '/metrics' — equal branch.
      const metricsRes = await fetch(`${baseUrl}/metrics`);
      expect(metricsRes.status).toBe(404);
      expect(await metricsRes.text()).not.toContain('The web UI is disabled');

      // Sanity check: an actual UI path still gets the JSON UI-disabled body.
      const uiRes = await fetch(`${baseUrl}/some-ui-path`);
      expect(uiRes.status).toBe(404);
      expect(uiRes.headers.get('content-type')).toMatch(/application\/json/);
      const uiBody = (await uiRes.json()) as { error: string };
      expect(uiBody.error).toContain('The web UI is disabled');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  test('should not mount legacy error-response normalization middleware', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const functionMiddlewareNames = mockApp.use.mock.calls
      .filter((call) => typeof call[0] === 'function')
      .map((call) => call[0].name);
    expect(functionMiddlewareNames).not.toContain('normalizeErrorResponsePayload');
  });

  test('should enable helmet security headers with CSP allowing Iconify CDN', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockHelmet).toHaveBeenCalledWith({
      strictTransportSecurity: false,
      crossOriginEmbedderPolicy: { policy: 'require-corp' },
      contentSecurityPolicy: {
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"],
          'style-src-attr': ["'unsafe-inline'"],
          'img-src': ["'self'", 'data:'],
          'font-src': ["'self'", 'data:'],
          'connect-src': [
            "'self'",
            'https://api.iconify.design',
            'https://api.simplesvg.com',
            'https://api.unisvg.com',
          ],
          'upgrade-insecure-requests': null,
        },
      },
    });
    expect(mockApp.use).toHaveBeenCalledWith('helmet-middleware');
  });

  async function renderHelmetHeaders(frameancestors?: string[]) {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      ...(frameancestors ? { frameancestors } : {}),
    });
    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const helmetOptions = mockHelmet.mock.calls.at(-1)?.[0];
    const actualHelmet = (await vi.importActual<{ default: (options: unknown) => any }>('helmet'))
      .default;
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (name: string, value: string) => {
        headers[name.toLowerCase()] = value;
      },
      removeHeader: (name: string) => {
        delete headers[name.toLowerCase()];
      },
    };
    actualHelmet(helmetOptions)({}, res, () => undefined);
    return { helmetOptions, headers };
  }

  test('should keep frame-ancestors self and X-Frame-Options SAMEORIGIN when no frame ancestors are configured', async () => {
    const { helmetOptions, headers } = await renderHelmetHeaders();

    expect(helmetOptions).not.toHaveProperty('xFrameOptions');
    expect(helmetOptions.contentSecurityPolicy.directives).not.toHaveProperty('frame-ancestors');
    expect(headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(headers['content-security-policy']).toContain("frame-ancestors 'self'");
    expect(headers['content-security-policy']).not.toContain("frame-ancestors 'self' ");
    expect(mockLog.info).not.toHaveBeenCalledWith(expect.stringContaining('Embedding in iframes'));
  });

  test('should keep default framing headers when the frame ancestors list is empty', async () => {
    const { headers } = await renderHelmetHeaders([]);

    expect(headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(headers['content-security-policy']).toContain("frame-ancestors 'self'");
  });

  test('should allow configured frame ancestors in CSP and drop X-Frame-Options', async () => {
    const { headers } = await renderHelmetHeaders([
      'https://ha.example.com',
      'https://*.example.org:8443',
    ]);

    expect(headers['x-frame-options']).toBeUndefined();
    expect(headers['content-security-policy']).toContain(
      "frame-ancestors 'self' https://ha.example.com https://*.example.org:8443",
    );
    // Everything else in the policy is unchanged.
    expect(headers['content-security-policy']).toContain("default-src 'self'");
    expect(headers['content-security-policy']).toContain("script-src 'self'");
    expect(headers['cross-origin-embedder-policy']).toBe('require-corp');
    expect(mockLog.info).toHaveBeenCalledWith(
      'Embedding in iframes is allowed from: https://ha.example.com, https://*.example.org:8443',
    );
  });

  test('should not allow Iconify CDN in CSP connect-src when internetless mode is enabled', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockIsInternetlessModeEnabled.mockReturnValue(true);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockHelmet).toHaveBeenCalledWith({
      strictTransportSecurity: false,
      crossOriginEmbedderPolicy: { policy: 'require-corp' },
      contentSecurityPolicy: {
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"],
          'style-src-attr': ["'unsafe-inline'"],
          'img-src': ["'self'", 'data:'],
          'font-src': ["'self'", 'data:'],
          'connect-src': ["'self'"],
          'upgrade-insecure-requests': null,
        },
      },
    });
  });

  test('should enable HSTS and upgrade-insecure-requests when TLS is enabled', async () => {
    mockFs.readFileSync.mockReturnValueOnce('key-content').mockReturnValueOnce('cert-content');
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: { enabled: true, key: '/path/to/key', cert: '/path/to/cert' },
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockHelmet).toHaveBeenCalledWith({
      strictTransportSecurity: true,
      crossOriginEmbedderPolicy: { policy: 'require-corp' },
      contentSecurityPolicy: {
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"],
          'style-src-attr': ["'unsafe-inline'"],
          'img-src': ["'self'", 'data:'],
          'font-src': ["'self'", 'data:'],
          'connect-src': [
            "'self'",
            'https://api.iconify.design',
            'https://api.simplesvg.com',
            'https://api.unisvg.com',
          ],
          'upgrade-insecure-requests': [],
        },
      },
    });
  });

  test('should enable compression by default', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      compression: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.use).toHaveBeenCalledWith('compression-middleware');
  });

  test('compression filter should skip SSE routes and defer to default filter otherwise', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      compression: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    const compressionModule = await import('compression');
    await indexRouter.init();

    const compressionOptions = compressionModule.default.mock.calls[0][0];
    expect(compressionOptions.filter({ path: '/api/events/stream', headers: {} }, {})).toBe(false);
    expect(compressionOptions.filter({ path: '/api/v1/events/stream', headers: {} }, {})).toBe(
      false,
    );
    expect(compressionOptions.filter({ path: '/events/ui', headers: {} }, {})).toBe(false);
    expect(
      compressionOptions.filter(
        { path: '/api/containers', headers: { accept: 'text/event-stream' } },
        {},
      ),
    ).toBe(false);
    expect(compressionOptions.filter({ path: '/api/containers', headers: {} }, {})).toBe(true);
    expect(compressionModule.default.filter).toHaveBeenCalledWith(
      { path: '/api/containers', headers: {} },
      {},
    );
  });

  test('should disable compression when configured', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      compression: { enabled: false },
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const compressionCall = mockApp.use.mock.calls.find((c) => c[0] === 'compression-middleware');
    expect(compressionCall).toBeUndefined();
  });

  test('should not register a global json parser middleware', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.use).not.toHaveBeenCalledWith('json-middleware');
  });

  test('setAuthReadyFn should be wired before auth.init so /health gates on authenticator registration', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    const freshAuth = await import('./auth.js');
    const freshHealth = await import('./health.js');
    await indexRouter.init();

    // setAuthReadyFn must be called and must precede auth.init
    expect(freshHealth.setAuthReadyFn).toHaveBeenCalledOnce();
    const setAuthReadyFnCallOrder = freshHealth.setAuthReadyFn.mock.invocationCallOrder[0];
    const authInitCallOrder = freshAuth.init.mock.invocationCallOrder[0];
    expect(setAuthReadyFnCallOrder).toBeLessThan(authInitCallOrder);
  });

  test('the readiness fn passed to setAuthReadyFn should reflect authenticator chain liveness', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    // Chain holds nothing that can authenticate a caller yet
    mockIsAuthenticationReadyForIndex.mockReturnValue(false);

    const indexRouter = await import('./index.js');
    const freshHealth = await import('./health.js');
    await indexRouter.init();

    const readinessFn = freshHealth.setAuthReadyFn.mock.calls[0][0];
    // Empty chain → not ready
    expect(readinessFn()).toBe(false);

    // A registered authenticator → ready
    mockIsAuthenticationReadyForIndex.mockReturnValue(true);
    expect(readinessFn()).toBe(true);
  });

  test('should register helmet middleware before auth init', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    const freshAuth = await import('./auth.js');
    await indexRouter.init();

    const helmetCallIndex = mockApp.use.mock.calls.findIndex((c) => c[0] === 'helmet-middleware');
    expect(helmetCallIndex).toBeGreaterThanOrEqual(0);

    const helmetCallOrder = mockApp.use.mock.invocationCallOrder[helmetCallIndex];
    const authInitCallOrder = freshAuth.init.mock.invocationCallOrder[0];
    expect(helmetCallOrder).toBeLessThan(authInitCallOrder);
  });

  test('should set Permissions-Policy header via custom middleware', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    // Find the middleware function that sets Permissions-Policy
    const permissionsPolicyMiddleware = mockApp.use.mock.calls
      .filter((call) => typeof call[0] === 'function' && call[0].length === 3)
      .map((call) => call[0])
      .find((fn) => {
        const mockRes = { setHeader: vi.fn() };
        fn({}, mockRes, vi.fn());
        return mockRes.setHeader.mock.calls.some((c) => c[0] === 'Permissions-Policy');
      });

    expect(permissionsPolicyMiddleware).toBeDefined();

    const mockRes = { setHeader: vi.fn() };
    const mockNext = vi.fn();
    permissionsPolicyMiddleware({}, mockRes, mockNext);

    expect(mockRes.setHeader).toHaveBeenCalledWith(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()',
    );
    expect(mockNext).toHaveBeenCalled();
  });

  test('should not set trust proxy when default (false)', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: false,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.set).not.toHaveBeenCalledWith('trust proxy', expect.anything());
    expect(mockApp.set).toHaveBeenCalledWith('json replacer', expect.any(Function));
  });

  test('should set trust proxy when configured as hop count', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: 1,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.set).toHaveBeenCalledWith('trust proxy', 1);
  });

  test('should set trust proxy when configured as true', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: true,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.set).toHaveBeenCalledWith('trust proxy', true);
  });

  test('should warn when trustproxy is boolean true (XFF spoofing risk)', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: true,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('trust proxy is set to boolean true'),
    );
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('DD_SERVER_TRUSTPROXY=1'));
  });

  test('should not warn when trustproxy is a hop count number', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: 1,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const trustProxyWarning = mockLog.warn.mock.calls.find((args) =>
      args[0]?.includes?.('trust proxy is set to boolean true'),
    );
    expect(trustProxyWarning).toBeUndefined();
  });

  test('should not warn when trustproxy is false', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: false,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const trustProxyWarning = mockLog.warn.mock.calls.find((args) =>
      args[0]?.includes?.('trust proxy is set to boolean true'),
    );
    expect(trustProxyWarning).toBeUndefined();
  });

  const initWithTrustProxyDisabled = async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: false,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const middlewareCall = mockApp.use.mock.calls.find(
      (call) => typeof call[0] === 'function' && call[0].name === 'warnOnReverseProxyProtoMismatch',
    );
    return middlewareCall?.[0];
  };

  const countReverseProxyWarnings = () =>
    mockLog.warn.mock.calls.filter((args) => args[0]?.includes?.('X-Forwarded-Proto: https'))
      .length;

  test('should warn once when trust proxy disabled but proxy forwards https', async () => {
    const middleware = await initWithTrustProxyDisabled();
    expect(middleware).toBeDefined();

    const next = vi.fn();
    const req = {
      protocol: 'http',
      get: (header: string) =>
        header.toLowerCase() === 'x-forwarded-proto' ? 'https, http' : undefined,
    };

    middleware(req, {}, next);
    middleware(req, {}, next);

    expect(countReverseProxyWarnings()).toBe(1);
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('DD_SERVER_TRUSTPROXY=1'));
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('csrf-validation-failed-403-behind-a-reverse-proxy'),
    );
    expect(next).toHaveBeenCalledTimes(2);
  });

  test('should not warn about proxy mismatch when X-Forwarded-Proto is absent or http', async () => {
    const middleware = await initWithTrustProxyDisabled();
    const next = vi.fn();

    middleware({ protocol: 'http', get: () => undefined }, {}, next);
    middleware({ protocol: 'http', get: () => 'http' }, {}, next);

    expect(countReverseProxyWarnings()).toBe(0);
    expect(next).toHaveBeenCalledTimes(2);
  });

  test('should not warn about proxy mismatch when the request is already https', async () => {
    const middleware = await initWithTrustProxyDisabled();
    const next = vi.fn();

    middleware({ protocol: 'https', get: () => 'https' }, {}, next);

    expect(countReverseProxyWarnings()).toBe(0);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('should not register reverse-proxy proto-mismatch middleware when trust proxy enabled', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: 1,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const middlewareCall = mockApp.use.mock.calls.find(
      (call) => typeof call[0] === 'function' && call[0].name === 'warnOnReverseProxyProtoMismatch',
    );
    expect(middlewareCall).toBeUndefined();
  });

  test('trustproxy=0 (number) should register warning middleware and warn on https-forwarded-proto request', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: 0,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const middlewareCall = mockApp.use.mock.calls.find(
      (call) => typeof call[0] === 'function' && call[0].name === 'warnOnReverseProxyProtoMismatch',
    );
    expect(middlewareCall).toBeDefined();
    expect(mockApp.set).not.toHaveBeenCalledWith('trust proxy', expect.anything());

    const middleware = middlewareCall[0];
    const next = vi.fn();
    const req = {
      protocol: 'http',
      get: (header: string) => (header.toLowerCase() === 'x-forwarded-proto' ? 'https' : undefined),
    };
    middleware(req, {}, next);

    expect(
      mockLog.warn.mock.calls.filter((args) => args[0]?.includes?.('X-Forwarded-Proto: https')),
    ).toHaveLength(1);
    expect(next).toHaveBeenCalledOnce();
  });

  test('trustproxy="0" (string) should register warning middleware and warn on https-forwarded-proto request', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: '0',
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const middlewareCall = mockApp.use.mock.calls.find(
      (call) => typeof call[0] === 'function' && call[0].name === 'warnOnReverseProxyProtoMismatch',
    );
    expect(middlewareCall).toBeDefined();
    expect(mockApp.set).not.toHaveBeenCalledWith('trust proxy', expect.anything());

    const middleware = middlewareCall[0];
    const next = vi.fn();
    const req = {
      protocol: 'http',
      get: (header: string) => (header.toLowerCase() === 'x-forwarded-proto' ? 'https' : undefined),
    };
    middleware(req, {}, next);

    expect(
      mockLog.warn.mock.calls.filter((args) => args[0]?.includes?.('X-Forwarded-Proto: https')),
    ).toHaveLength(1);
    expect(next).toHaveBeenCalledOnce();
  });

  test('trustproxy="10.0.0.0/8" (CIDR string) should be treated as enabled: no warning middleware, app.set called', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: '10.0.0.0/8',
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    const middlewareCall = mockApp.use.mock.calls.find(
      (call) => typeof call[0] === 'function' && call[0].name === 'warnOnReverseProxyProtoMismatch',
    );
    expect(middlewareCall).toBeUndefined();
    expect(mockApp.set).toHaveBeenCalledWith('trust proxy', '10.0.0.0/8');
  });

  test('should set json replacer', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
      trustproxy: false,
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockApp.set).toHaveBeenCalledWith('json replacer', expect.any(Function));

    // Test the json replacer function
    const replacerCall = mockApp.set.mock.calls.find((c) => c[0] === 'json replacer');
    const replacer = replacerCall[1];
    expect(replacer('key', undefined)).toBeNull();
    expect(replacer('key', 'value')).toBe('value');
    expect(replacer('key', 0)).toBe(0);
  });

  test('should start HTTPS server when TLS enabled', async () => {
    mockFs.readFileSync.mockReturnValueOnce('key-content').mockReturnValueOnce('cert-content');
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {
        enabled: true,
        key: '/path/to/key',
        cert: '/path/to/cert',
      },
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockFs.readFileSync).toHaveBeenCalledWith('/path/to/key');
    expect(mockFs.readFileSync).toHaveBeenCalledWith('/path/to/cert');
    expect(mockHttps.createServer).toHaveBeenCalledWith(
      { key: 'key-content', cert: 'cert-content' },
      mockApp,
    );
  });

  test('should throw when TLS key file cannot be read', async () => {
    mockFs.readFileSync.mockImplementation(() => {
      throw new Error('File not found');
    });
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {
        enabled: true,
        key: '/bad/path',
        cert: '/path/to/cert',
      },
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await expect(indexRouter.init()).rejects.toThrow('File not found');
  });

  test('should throw when TLS cert file cannot be read', async () => {
    mockFs.readFileSync.mockReturnValueOnce('key-content').mockImplementationOnce(() => {
      throw new Error('Cert not found');
    });
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {
        enabled: true,
        key: '/path/to/key',
        cert: '/bad/cert',
      },
    });

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await expect(indexRouter.init()).rejects.toThrow('Cert not found');
  });

  test('global error handler should use err.status and keep message generic', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    await import('./index.js').then((m) => m.init());

    const errorHandler = mockApp.use.mock.calls.find(
      (call) => typeof call[0] === 'function' && call[0].length === 4,
    )?.[0];
    expect(errorHandler).toBeDefined();

    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const err = { status: 422, message: 'Validation failed' };
    errorHandler(err, {}, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(422);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Internal server error',
      code: 'unprocessable',
    });
  });

  test('global error handler should default to 500 and generic message', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    await import('./index.js').then((m) => m.init());

    const errorHandler = mockApp.use.mock.calls.find(
      (call) => typeof call[0] === 'function' && call[0].length === 4,
    )?.[0];
    expect(errorHandler).toBeDefined();

    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    errorHandler({}, {}, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Internal server error',
      code: 'internal-error',
    });
  });

  test('global error handler logs an unexplained error, and only repeats an already explained one at debug', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });

    vi.resetModules();
    await import('./index.js').then((m) => m.init());

    const errorHandler = mockApp.use.mock.calls.find(
      (call) => typeof call[0] === 'function' && call[0].length === 4,
    )?.[0];
    mockLog.error.mockClear();
    mockLog.debug.mockClear();

    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    errorHandler(
      { status: 503, message: 'Local sign-in is refused', alreadyLogged: true },
      {},
      res,
      vi.fn(),
    );

    expect(mockLog.error).not.toHaveBeenCalled();
    expect(mockLog.debug).toHaveBeenCalledWith('Refused request: Local sign-in is refused');
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Internal server error',
      code: 'service-unavailable',
    });

    errorHandler({ status: 503, message: 'something nobody explained' }, {}, res, vi.fn());

    expect(mockLog.error).toHaveBeenCalledWith('Unhandled error: something nobody explained');
  });

  test('importing the API router module does not start stats polling before router init', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    vi.resetModules();
    const { mockCreateContainerStatsAggregator, mockStatsAggregator } =
      mockActualApiRouterStatsLifecycle();

    const apiRouter = await import('./api.js');

    expect(mockCreateContainerStatsAggregator).not.toHaveBeenCalled();
    expect(mockStatsAggregator.start).not.toHaveBeenCalled();

    apiRouter.init();

    expect(mockCreateContainerStatsAggregator).toHaveBeenCalledTimes(1);
    expect(mockStatsAggregator.start).toHaveBeenCalledTimes(1);
  });

  test('DD_SERVER_ENABLED=false does not start stats polling', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: false,
      port: 3000,
      cors: {},
      tls: {},
    });
    vi.resetModules();
    const { mockCreateContainerStatsAggregator, mockStatsAggregator } =
      mockActualApiRouterStatsLifecycle();

    const indexRouter = await import('./index.js');

    expect(mockCreateContainerStatsAggregator).not.toHaveBeenCalled();
    expect(mockStatsAggregator.start).not.toHaveBeenCalled();

    await indexRouter.init();

    expect(mockCreateContainerStatsAggregator).not.toHaveBeenCalled();
    expect(mockStatsAggregator.start).not.toHaveBeenCalled();
  });

  test('should attach Portwing WS server when DD_EXPERIMENTAL_PORTWING is enabled', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetExperimentalPortwingEnabled.mockReturnValue(true);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockAttachPortwingWsServer).toHaveBeenCalledWith({
      server: mockHttpServer,
      serverConfiguration: expect.objectContaining({ enabled: true }),
      isRateLimited: expect.any(Function),
    });
    expect(mockLog.info).toHaveBeenCalledWith('portwing/1.0 edge endpoint enabled by default');
  });

  test('should NOT attach Portwing WS server when DD_EXPERIMENTAL_PORTWING is disabled', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetExperimentalPortwingEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockAttachPortwingWsServer).not.toHaveBeenCalled();
  });

  test('should log info that portwing endpoint is disabled when DD_EXPERIMENTAL_PORTWING is false', async () => {
    mockGetServerConfiguration.mockReturnValue({
      enabled: true,
      port: 3000,
      cors: {},
      tls: {},
    });
    mockGetExperimentalPortwingEnabled.mockReturnValue(false);

    vi.resetModules();
    const indexRouter = await import('./index.js');
    await indexRouter.init();

    expect(mockLog.info).toHaveBeenCalledWith(
      'portwing/1.0 edge endpoint disabled by DD_EXPERIMENTAL_PORTWING=false',
    );
  });
});
