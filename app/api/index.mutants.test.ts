const {
  mockApp,
  mockHttpServer,
  mockHttpsServer,
  mockHttps,
  mockFs,
  mockLog,
  mockLoggerChild,
  mockGetServerConfiguration,
  mockDdEnvVars,
  mockCompression,
  mockCors,
  mockHelmet,
  mockAuthState,
  mockAuthInit,
  mockCreateBasePathMiddleware,
  mockStripBasePathFromUpgrade,
  mockResolveConfiguredPath,
  mockCreateFixedWindowRateLimiter,
  mockRecordLegacyInput,
  mockBuildLegacyApiAliasKey,
  mockLogLegacyApiAliasHit,
  mockAttachContainerLogStream,
  mockAttachSystemLogStream,
  mockAttachPortwing,
  mockSetAuthReadyFn,
} = vi.hoisted(() => {
  const mockHttpServer = { on: vi.fn(), prependListener: vi.fn() };
  const mockHttpsServer = {
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    listen: vi.fn((_port: number, cb: () => void) => cb()),
  };
  const mockLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    mockHttpServer,
    mockHttpsServer,
    mockApp: {
      disable: vi.fn(),
      set: vi.fn(),
      use: vi.fn(),
      listen: vi.fn((_port: number, cb: () => void) => {
        cb();
        return mockHttpServer;
      }),
    },
    mockHttps: { createServer: vi.fn(() => mockHttpsServer) },
    mockFs: { readFileSync: vi.fn() },
    mockLog,
    mockLoggerChild: vi.fn(() => mockLog),
    mockGetServerConfiguration: vi.fn(),
    mockDdEnvVars: {} as Record<string, string | undefined>,
    mockCompression: Object.assign(
      vi.fn((_options: unknown) => 'compression-middleware'),
      { filter: vi.fn(() => true) },
    ),
    mockCors: vi.fn((_options: unknown) => 'cors-middleware'),
    mockHelmet: vi.fn((_options: unknown) => 'helmet-middleware'),
    mockAuthState: { sessionMiddleware: undefined as unknown },
    mockAuthInit: vi.fn(),
    mockCreateBasePathMiddleware: vi.fn(() => 'base-path-middleware'),
    mockStripBasePathFromUpgrade: vi.fn(),
    mockResolveConfiguredPath: vi.fn((path: string) => `/resolved${path}`),
    mockCreateFixedWindowRateLimiter: vi.fn(),
    mockRecordLegacyInput: vi.fn(),
    mockBuildLegacyApiAliasKey: vi.fn(() => 'legacy-key'),
    mockLogLegacyApiAliasHit: vi.fn(),
    mockAttachContainerLogStream: vi.fn(),
    mockAttachSystemLogStream: vi.fn(),
    mockAttachPortwing: vi.fn(),
    mockSetAuthReadyFn: vi.fn(),
  };
});

vi.mock('node:fs', () => ({ default: mockFs }));
vi.mock('node:https', () => ({ default: mockHttps }));
vi.mock('express', () => ({ default: vi.fn(() => mockApp) }));
vi.mock('cors', () => ({ default: mockCors }));
vi.mock('compression', () => ({ default: mockCompression }));
vi.mock('helmet', () => ({ default: mockHelmet }));
vi.mock('../log', () => ({ default: { child: mockLoggerChild } }));
vi.mock('../runtime/paths', () => ({ resolveConfiguredPath: mockResolveConfiguredPath }));
vi.mock('../configuration', () => ({
  getServerConfiguration: mockGetServerConfiguration,
  ddEnvVars: mockDdEnvVars,
  getExperimentalPortwingEnabled: vi.fn(() => false),
  getWudCardCompatEnabled: vi.fn(() => false),
}));
vi.mock('../prometheus/compatibility', () => ({ recordLegacyInput: mockRecordLegacyInput }));
vi.mock('../store/settings', () => ({ isInternetlessModeEnabled: vi.fn(() => false) }));
vi.mock('./api', () => ({ init: vi.fn(() => 'api-router') }));
vi.mock('./auth', () => ({
  init: mockAuthInit,
  get getSessionMiddleware() {
    return mockAuthState.sessionMiddleware;
  },
}));
vi.mock('./auth-strategies', () => ({ isAuthenticationReady: vi.fn(() => true) }));
vi.mock('./base-path', () => ({
  createBasePathMiddleware: mockCreateBasePathMiddleware,
  stripBasePathFromUpgrade: mockStripBasePathFromUpgrade,
}));
vi.mock('./compat/wudcard', () => ({ init: vi.fn(() => 'wudcard-router') }));
vi.mock('./container/log-stream', () => ({
  attachContainerLogStreamWebSocketServer: mockAttachContainerLogStream,
}));
vi.mock('./health', () => ({
  init: vi.fn(() => 'health-router'),
  setAuthReadyFn: mockSetAuthReadyFn,
}));
vi.mock('./legacy-alias-diagnostics', () => ({
  buildLegacyApiAliasKey: mockBuildLegacyApiAliasKey,
  logLegacyApiAliasHit: mockLogLegacyApiAliasHit,
}));
vi.mock('./log-stream', () => ({
  attachSystemLogStreamWebSocketServer: mockAttachSystemLogStream,
}));
vi.mock('./portwing-ws', () => ({ attachPortwingWsServer: mockAttachPortwing }));
vi.mock('./prometheus', () => ({ init: vi.fn(() => 'prometheus-router') }));
vi.mock('./ui', () => ({ init: vi.fn(() => 'ui-router') }));
vi.mock('./ws-upgrade-utils', () => ({
  createFixedWindowRateLimiter: mockCreateFixedWindowRateLimiter,
}));

type Middleware = (...args: any[]) => unknown;

const BASE_CONFIGURATION = { enabled: true, port: 3000, cors: {}, tls: {} };

async function startApi(overrides: Record<string, unknown> = {}) {
  mockGetServerConfiguration.mockReturnValue({ ...BASE_CONFIGURATION, ...overrides });
  vi.resetModules();
  const indexModule = await import('./index.js');
  await indexModule.init();
}

function mountedAt(path: string): Middleware[] {
  return mockApp.use.mock.calls
    .filter((call) => call[0] === path)
    .map((call) => call[1] as Middleware);
}

function findMiddlewareByName(name: string): Middleware | undefined {
  return mockApp.use.mock.calls
    .map((call) => call[0])
    .find((handler) => typeof handler === 'function' && handler.name === name);
}

function trustProxyCalls() {
  return mockApp.set.mock.calls.filter((call) => call[0] === 'trust proxy');
}

function jsonResponse() {
  return { status: vi.fn().mockReturnThis(), json: vi.fn(), on: vi.fn() };
}

describe('API index mutation pins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.keys(mockDdEnvVars).forEach((key) => delete mockDdEnvVars[key]);
    mockAuthState.sessionMiddleware = vi.fn();
    mockCompression.filter.mockReturnValue(true);
    mockFs.readFileSync.mockImplementation((path: string) => Buffer.from(`content:${path}`));
    mockCreateFixedWindowRateLimiter.mockImplementation(() => ({ consume: vi.fn(() => true) }));
  });

  test('scopes its logger to the api component', async () => {
    await startApi();

    expect(mockLoggerChild).toHaveBeenCalledWith({ component: 'api' });
  });

  test('logs at debug level that the API and UI are disabled', async () => {
    await startApi({ enabled: false });

    expect(mockLog.debug).toHaveBeenCalledWith('API/UI disabled');
    expect(mockApp.listen).not.toHaveBeenCalled();
  });

  test('logs at debug level which port the API and UI start on', async () => {
    await startApi({ port: 4321 });

    expect(mockLog.debug).toHaveBeenCalledWith(
      'API/UI enabled => Start Http listener on port 4321',
    );
  });

  test('hides the x-powered-by header', async () => {
    await startApi();

    expect(mockApp.disable).toHaveBeenCalledWith('x-powered-by');
  });

  describe('compression', () => {
    test('defaults the threshold to 1024 when none is configured', async () => {
      await startApi();

      expect(mockCompression.mock.calls[0][0]).toMatchObject({ threshold: 1024 });
    });

    test.each([2048, 0])('honours a configured threshold of %i', async (threshold) => {
      await startApi({ compression: { enabled: true, threshold } });

      expect(mockCompression.mock.calls[0][0]).toMatchObject({ threshold });
    });

    test('does not mount compression when disabled', async () => {
      await startApi({ compression: { enabled: false } });

      expect(mockCompression).not.toHaveBeenCalled();
    });

    test('skips event-stream requests and delegates everything else', async () => {
      await startApi();
      const { filter } = mockCompression.mock.calls[0][0] as { filter: Middleware };
      const res = {};

      expect(filter({ headers: { accept: 'text/event-stream' }, path: '/x' }, res)).toBe(false);
      expect(filter({ headers: { accept: 'text/html, text/event-stream' }, path: '/x' }, res)).toBe(
        false,
      );
      expect(mockCompression.filter).not.toHaveBeenCalled();

      expect(filter({ headers: { accept: 'application/json' }, path: '/api/v1/app' }, res)).toBe(
        true,
      );
      expect(mockCompression.filter).toHaveBeenCalledTimes(1);

      mockCompression.filter.mockReturnValue(false);
      expect(filter({ headers: {}, path: '/api/v1/app' }, res)).toBe(false);
    });

    test('tolerates a request with no headers object', async () => {
      await startApi();
      const { filter } = mockCompression.mock.calls[0][0] as { filter: Middleware };

      expect(filter({ path: '/api/v1/app' }, {})).toBe(true);
    });

    test.each(['/api/events/x', '/api/v1/events/x', '/events/x'])(
      'skips the event path %s',
      async (path) => {
        await startApi();
        const { filter } = mockCompression.mock.calls[0][0] as { filter: Middleware };

        expect(filter({ headers: {}, path }, {})).toBe(false);
      },
    );
  });

  describe('cors', () => {
    const corsConfiguration = { enabled: true, origin: 'https://ui.test', methods: 'GET,POST' };

    test('is not mounted when disabled', async () => {
      await startApi({ cors: { enabled: false } });

      expect(mockCors).not.toHaveBeenCalled();
    });

    test.each([undefined, '', '   '])(
      'refuses to start with CORS on and DD_SERVER_CORS_ORIGIN %j',
      async (origin) => {
        mockDdEnvVars.DD_SERVER_CORS_ORIGIN = origin;

        await expect(startApi({ cors: corsConfiguration })).rejects.toThrow(
          'DD_SERVER_CORS_ORIGIN must be configured when CORS is enabled',
        );
        expect(mockCors).not.toHaveBeenCalled();
      },
    );

    test('mounts cors with the configured origin and methods and warns', async () => {
      mockDdEnvVars.DD_SERVER_CORS_ORIGIN = 'https://ui.test';

      await startApi({ cors: corsConfiguration });

      expect(mockCors).toHaveBeenCalledWith({ origin: 'https://ui.test', methods: 'GET,POST' });
      expect(mockApp.use).toHaveBeenCalledWith('cors-middleware');
      expect(mockLog.warn).toHaveBeenCalledWith(
        `CORS is enabled, please make sure that the provided configuration is not a security breech (${JSON.stringify(corsConfiguration)})`,
      );
    });
  });

  describe('trust proxy', () => {
    test.each([false, 0, -1, '0', '', '   ', 'false', 'FALSE', ' False ', undefined])(
      'treats %j as disabled and installs the proto-mismatch warning',
      async (trustproxy) => {
        await startApi({ trustproxy });

        expect(trustProxyCalls()).toHaveLength(0);
        expect(findMiddlewareByName('warnOnReverseProxyProtoMismatch')).toBeDefined();
        expect(mockLog.warn).not.toHaveBeenCalled();
      },
    );

    test.each([1, 2, '1', 'loopback', 'TRUE', ' 2 '])(
      'treats %j as enabled and hands it to express',
      async (trustproxy) => {
        await startApi({ trustproxy });

        expect(trustProxyCalls()).toEqual([['trust proxy', trustproxy]]);
        expect(findMiddlewareByName('warnOnReverseProxyProtoMismatch')).toBeUndefined();
        expect(mockLog.warn).not.toHaveBeenCalled();
      },
    );

    test('boolean true is enabled and warns that every hop is trusted', async () => {
      await startApi({ trustproxy: true });

      expect(trustProxyCalls()).toEqual([['trust proxy', true]]);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'trust proxy is set to boolean true, which trusts ALL X-Forwarded-For hops. ' +
          'Clients can spoof req.ip and evade per-IP login lockout. ' +
          'Operators behind a single proxy should set DD_SERVER_TRUSTPROXY=1 (the exact hop count) instead.',
      );
    });

    describe('proto mismatch diagnostic', () => {
      const expectedWarning =
        'Detected "X-Forwarded-Proto: https" but DD_SERVER_TRUSTPROXY is not set. ' +
        'drydock treats its own origin as http:// while browsers send https://, so ' +
        'every state-changing request (manual update, recheck, scan) is rejected with ' +
        '403 "CSRF validation failed". Set DD_SERVER_TRUSTPROXY=1 (the number of proxy ' +
        'hops) to resolve this. ' +
        'See https://getdrydock.com/docs/faq#csrf-validation-failed-403-behind-a-reverse-proxy';

      async function diagnostic() {
        await startApi({ trustproxy: false });
        return findMiddlewareByName('warnOnReverseProxyProtoMismatch') as Middleware;
      }

      function request(protocol: string, forwardedProto: string | undefined) {
        return { protocol, get: vi.fn(() => forwardedProto) };
      }

      test.each(['https', 'HTTPS', ' https ', 'https, http', 'https,http'])(
        'warns once for X-Forwarded-Proto %j over plain http',
        async (forwardedProto) => {
          const middleware = await diagnostic();
          const next = vi.fn();

          middleware(request('http', forwardedProto), {}, next);
          middleware(request('http', forwardedProto), {}, next);

          expect(mockLog.warn).toHaveBeenCalledTimes(1);
          expect(mockLog.warn).toHaveBeenCalledWith(expectedWarning);
          expect(next).toHaveBeenCalledTimes(2);
        },
      );

      test.each([
        ['http', 'http'],
        ['http', undefined],
        ['http', 'http, https'],
        ['https', 'https'],
      ])('stays quiet for protocol %s with X-Forwarded-Proto %j', async (protocol, forwarded) => {
        const middleware = await diagnostic();
        const next = vi.fn();

        middleware(request(protocol, forwarded), {}, next);

        expect(mockLog.warn).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('base path', () => {
    test('is not stripped when no base path is configured', async () => {
      await startApi({ basepath: '' });

      expect(mockCreateBasePathMiddleware).not.toHaveBeenCalled();
      expect(mockHttpServer.prependListener).not.toHaveBeenCalled();
    });

    test('is stripped first when configured', async () => {
      await startApi({ basepath: '/drydock' });

      expect(mockCreateBasePathMiddleware).toHaveBeenCalledWith('/drydock');
      const firstUse = mockApp.use.mock.calls[0][0];
      expect(firstUse).toBe('base-path-middleware');
      const upgradeListener = mockHttpServer.prependListener.mock.calls[0][1];
      const request = { url: '/drydock/x' };
      upgradeListener(request);
      expect(mockStripBasePathFromUpgrade).toHaveBeenCalledWith(request, '/drydock');
    });
  });

  describe('route mounting', () => {
    test('mounts security headers, then auth, then the routers in a fixed order', async () => {
      await startApi();

      const mountOrder = mockApp.use.mock.calls.map((call) =>
        typeof call[0] === 'string' ? call[0] : (call[0] as Middleware).name || 'anonymous',
      );
      expect(mountOrder).toEqual([
        'warnOnReverseProxyProtoMismatch',
        'helmet-middleware',
        'anonymous', // Permissions-Policy
        'compression-middleware',
        '/health',
        '/api/v1',
        '/api',
        '/api',
        '/metrics',
        '/',
        'anonymous', // JSON error handler
      ]);
      expect(mockAuthInit).toHaveBeenCalledWith(mockApp);
      expect(mockAuthInit.mock.invocationCallOrder[0]).toBeLessThan(
        mockApp.use.mock.invocationCallOrder[mountOrder.indexOf('/health')],
      );
      expect(mockSetAuthReadyFn.mock.invocationCallOrder[0]).toBeLessThan(
        mockAuthInit.mock.invocationCallOrder[0],
      );
    });

    test('announces and answers for a disabled UI after every API mount', async () => {
      await startApi({ ui: { enabled: false } });

      expect(mockLog.info).toHaveBeenCalledWith('UI router disabled by DD_SERVER_UI_ENABLED=false');
      const [uiDisabled] = mountedAt('/');
      expect(typeof uiDisabled).toBe('function');
      const mountPaths = mockApp.use.mock.calls.map((call) => call[0]);
      expect(mountPaths.at(-2)).toBe('/');
    });

    test.each(['/api', '/api/v1/x', '/health', '/health/live', '/metrics', '/metrics/x'])(
      'a disabled UI lets %s fall through',
      async (path) => {
        await startApi({ ui: { enabled: false } });
        const [uiDisabled] = mountedAt('/');
        const next = vi.fn();
        const res = jsonResponse();

        uiDisabled({ path }, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(res.status).not.toHaveBeenCalled();
      },
    );

    test.each(['/', '/login', '/apix', '/healthz', '/metricsx'])(
      'a disabled UI answers %s with a JSON 404',
      async (path) => {
        await startApi({ ui: { enabled: false } });
        const [uiDisabled] = mountedAt('/');
        const next = vi.fn();
        const res = jsonResponse();

        uiDisabled({ path }, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({
          error:
            'The web UI is disabled (DD_SERVER_UI_ENABLED=false); the API remains available under /api/v1',
          code: 'not-found',
        });
      },
    );

    describe('unversioned /api alias', () => {
      async function aliasMiddlewares() {
        await startApi();
        const [tracker, tombstone] = mountedAt('/api');
        return { tracker, tombstone };
      }

      test.each(['/v1', '/v1/containers'])('tracker leaves %s untracked', async (path) => {
        const { tracker } = await aliasMiddlewares();
        const res = jsonResponse();
        const next = vi.fn();

        tracker({ path }, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(res.on).not.toHaveBeenCalled();
      });

      test('tracker records and logs a 410 once the response finishes', async () => {
        const { tracker } = await aliasMiddlewares();
        const res = { ...jsonResponse(), statusCode: 410 };
        const next = vi.fn();
        const req = { path: '/containers' };

        tracker(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(mockRecordLegacyInput).not.toHaveBeenCalled();
        expect(res.on).toHaveBeenCalledWith('finish', expect.any(Function));
        res.on.mock.calls[0][1]();
        expect(mockBuildLegacyApiAliasKey).toHaveBeenCalledWith(req);
        expect(mockRecordLegacyInput).toHaveBeenCalledWith('api', 'legacy-key');
        expect(mockLogLegacyApiAliasHit).toHaveBeenCalledWith(req);
      });

      test.each([200, 401, 403, 404, 429])(
        'tracker neither records nor logs a %i response',
        async (statusCode) => {
          const { tracker } = await aliasMiddlewares();
          const res = { ...jsonResponse(), statusCode };

          tracker({ path: '/containers' }, res, vi.fn());
          res.on.mock.calls[0][1]();

          expect(mockRecordLegacyInput).not.toHaveBeenCalled();
          expect(mockLogLegacyApiAliasHit).not.toHaveBeenCalled();
        },
      );

      test.each(['/v1', '/v1/app'])('tombstone lets %s continue to the v1 mount', async (path) => {
        const { tombstone } = await aliasMiddlewares();
        const res = jsonResponse();
        const next = vi.fn();

        tombstone({ path }, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(res.status).not.toHaveBeenCalled();
      });

      test.each(['/', '/containers', '/v10', '/v1x/containers'])(
        'tombstone answers 410 for %s',
        async (path) => {
          const { tombstone } = await aliasMiddlewares();
          const res = jsonResponse();
          const next = vi.fn();

          tombstone({ path }, res, next);

          expect(next).not.toHaveBeenCalled();
          expect(res.status).toHaveBeenCalledWith(410);
          expect(res.json).toHaveBeenCalledWith({
            error: 'The unversioned /api/* path was removed in v1.6.0. Use /api/v1/* instead.',
            details: {
              canonicalBasePath: '/api/v1',
              compat:
                'WUD-era clients (wud-card, Homepage whatsupdocker widget) can enable DD_COMPAT_WUDCARD',
              docs: 'https://getdrydock.com/docs/deprecations#unversioned-api-paths',
            },
            code: 'gone',
          });
        },
      );
    });
  });

  describe('servers', () => {
    const tlsConfiguration = {
      enabled: true,
      key: '/cfg/key.pem',
      cert: '/cfg/cert.pem',
    };

    test('logs when the plain HTTP listener is up', async () => {
      await startApi();

      expect(mockLog.info).toHaveBeenCalledWith('Server listening on port 3000 (HTTP)');
    });

    test('resolves, reads and serves the configured TLS key and certificate', async () => {
      await startApi({ tls: tlsConfiguration });

      expect(mockResolveConfiguredPath).toHaveBeenCalledWith('/cfg/key.pem', {
        label: 'TLS key path',
      });
      expect(mockResolveConfiguredPath).toHaveBeenCalledWith('/cfg/cert.pem', {
        label: 'TLS cert path',
      });
      expect(mockHttps.createServer).toHaveBeenCalledWith(
        {
          key: Buffer.from('content:/resolved/cfg/key.pem'),
          cert: Buffer.from('content:/resolved/cfg/cert.pem'),
        },
        mockApp,
      );
      expect(mockHttpsServer.listen).toHaveBeenCalledWith(3000, expect.any(Function));
      expect(mockLog.info).toHaveBeenCalledWith('Server listening on port 3000 (HTTPS)');
      expect(mockApp.listen).not.toHaveBeenCalled();
    });

    test.each([
      ['key', '/resolved/cfg/key.pem'],
      ['cert', '/resolved/cfg/cert.pem'],
    ])('logs and rethrows when the TLS %s file cannot be read', async (label, path) => {
      const failure = new Error('permission denied');
      mockFs.readFileSync.mockImplementation((requested: string) => {
        if (requested === path) {
          throw failure;
        }
        return Buffer.from('ok');
      });

      await expect(startApi({ tls: tlsConfiguration })).rejects.toBe(failure);

      expect(mockLog.error).toHaveBeenCalledWith(
        `Unable to read the ${label} file under ${path} (permission denied)`,
      );
      expect(mockHttps.createServer).not.toHaveBeenCalled();
    });
  });

  describe('websocket gateways', () => {
    test('builds the shared and portwing rate limiters with their windows', async () => {
      await startApi();

      expect(mockCreateFixedWindowRateLimiter).toHaveBeenNthCalledWith(1, {
        windowMs: 900_000,
        max: 1000,
      });
      expect(mockCreateFixedWindowRateLimiter).toHaveBeenNthCalledWith(2, {
        windowMs: 900_000,
        max: 3000,
      });
    });

    test('passes the session middleware to both log-stream gateways', async () => {
      const sessionMiddleware = vi.fn();
      mockAuthState.sessionMiddleware = vi.fn(() => sessionMiddleware);

      await startApi();

      expect(mockAttachContainerLogStream.mock.calls[0][0].sessionMiddleware).toBe(
        sessionMiddleware,
      );
      expect(mockAttachSystemLogStream.mock.calls[0][0].sessionMiddleware).toBe(sessionMiddleware);
    });

    test('starts without a session middleware factory', async () => {
      mockAuthState.sessionMiddleware = undefined;

      await startApi();

      expect(mockAttachContainerLogStream.mock.calls[0][0].sessionMiddleware).toBeUndefined();
      expect(mockAttachSystemLogStream.mock.calls[0][0].sessionMiddleware).toBeUndefined();
    });
  });
});
