import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { Options } from 'express-rate-limit';
import type { ConfigurationReloadResult } from '../configuration/file/reload.js';
import type { ConfigWriteOutcome } from '../configuration/file/write.js';
import type { ComponentReconcileResult } from '../registry/index.js';
import { getSettingsSchemaKeys } from '../store/settings.js';
import { createMockResponse } from '../test/helpers.js';
import { validateOpenApiJsonResponse } from './openapi-contract.js';
import { SESSION_ONLY_MESSAGE } from './route-scopes.js';

const SEEDED_SECRET = 'sentinel-secret-value-should-never-leak';

const {
  mockRouter,
  mockGetServerConfiguration,
  mockGetConfigFileInfo,
  mockDdEnvVars,
  mockConfigFileSources,
  mockReloadConfiguration,
  mockWriteConfigurationSection,
} = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn() },
  mockGetServerConfiguration: vi.fn(() => ({}) as Record<string, unknown>),
  mockGetConfigFileInfo: vi.fn(() => undefined as { path: string; modifiedAt: string } | undefined),
  mockDdEnvVars: {} as Record<string, string | undefined>,
  mockConfigFileSources: {} as Record<string, string>,
  mockReloadConfiguration: vi.fn(),
  mockWriteConfigurationSection: vi.fn(),
}));

const {
  mockEditSnapshot,
  mockWatcherEdits,
  mockTriggerSnapshot,
  mockTriggerEdits,
  mockActionSnapshot,
  mockActionEdits,
} = vi.hoisted(() => ({
  mockEditSnapshot: vi.fn(),
  mockWatcherEdits: vi.fn(),
  mockTriggerSnapshot: vi.fn(),
  mockTriggerEdits: vi.fn(),
  mockActionSnapshot: vi.fn(),
  mockActionEdits: vi.fn(),
}));
vi.mock('../configuration/file/editor.js', () => ({
  getWatcherEditSnapshot: mockEditSnapshot,
  writeWatcherEdits: mockWatcherEdits,
  getNotificationTriggerEditSnapshot: mockTriggerSnapshot,
  writeNotificationTriggerEdits: mockTriggerEdits,
  getActionEditSnapshot: mockActionSnapshot,
  writeActionEdits: mockActionEdits,
}));

const { mockImagesSnapshot, mockImagesWrite } = vi.hoisted(() => ({
  mockImagesSnapshot: vi.fn(),
  mockImagesWrite: vi.fn(),
}));
vi.mock('../configuration/file/editor-images.js', () => ({
  getWatcherImagesSnapshot: mockImagesSnapshot,
  writeWatcherImages: mockImagesWrite,
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('express-rate-limit', () => ({
  default: vi.fn((options: unknown) => ({ rateLimiter: options })),
}));

const mockLogger = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../log/index.js', () => ({ default: { child: () => mockLogger } }));
const mockRecordAuditEvent = vi.fn();
vi.mock('./audit-events.js', () => ({
  recordAuditEvent: (...args: any[]) => mockRecordAuditEvent(...args),
}));

// Partial mock: `openapi-contract.js` (imported below for the contract test)
// transitively imports this same module through `openapi.js`, and needs its
// other real exports (`getVersion`, etc). Only the three this router
// actually reads are overridden. `ddEnvVars`/`configFileSources` are shared,
// mutable objects (not reassigned per test) so `buildSections()`'s
// `Object.entries(ddEnvVars)` — read at request time, through the live
// binding — sees whatever a test populated in `beforeEach`.
vi.mock('../configuration/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../configuration/index.js')>();
  return {
    ...actual,
    getServerConfiguration: () => mockGetServerConfiguration(),
    ddEnvVars: mockDdEnvVars,
    configFileSources: mockConfigFileSources,
  };
});

vi.mock('../configuration/file/layer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../configuration/file/layer.js')>();
  return {
    ...actual,
    getConfigFileInfo: () => mockGetConfigFileInfo(),
  };
});

vi.mock('../configuration/file/reload.js', () => ({
  reloadConfiguration: () => mockReloadConfiguration(),
}));

vi.mock('../configuration/file/write.js', () => ({
  writeConfigurationSection: (...args: unknown[]) => mockWriteConfigurationSection(...args),
}));

import * as configRouter from './config.js';

function createResponse() {
  return createMockResponse();
}

const POST_PATHS = new Set(['/validate', '/reload']);

function getHandler(path: string) {
  if (POST_PATHS.has(path)) {
    return mockRouter.post.mock.calls.find((call) => call[0] === path)?.at(-1);
  }
  return mockRouter.get.mock.calls.find((call) => call[0] === path)?.at(-1);
}

// GET and PUT both register under the same '/:section' path string, so
// getHandler's GET/POST-only dispatch can't disambiguate them — a dedicated
// helper reads the PUT registration specifically.
function getPutHandler(path: string) {
  return mockRouter.put.mock.calls.find((call) => call[0] === path)?.at(-1);
}

function getPatchHandler(path: string) {
  return mockRouter.patch.mock.calls.find((call) => call[0] === path)?.at(-1);
}

const localIdentity = (assurance: 'password' | 'totp' | 'recovery') => ({
  type: 'local',
  subjectId: 's'.repeat(64),
  providerId: 'basic.default',
  assurance,
  factorVersion: 1,
  issuedAt: 1,
});
const RECOVERY_PRINCIPAL = {
  kind: 'session',
  username: 'scott',
  identity: localIdentity('recovery'),
};
const RECOVERY_REFUSAL = {
  error:
    'A session that signed in with a recovery code cannot change the configuration file. Sign in with a code from your authenticator app and try again.',
  code: 'forbidden',
  details: { reason: 'recovery-assurance' },
};
// Everyone a recovery-code session is not.
const OTHER_CALLERS: Array<[string, unknown]> = [
  [
    'a code from the authenticator app',
    { kind: 'session', username: 'scott', identity: localIdentity('totp') },
  ],
  [
    'a password and no factor',
    { kind: 'session', username: 'scott', identity: localIdentity('password') },
  ],
  ['an OIDC provider', { kind: 'session', username: 'scott', identity: { type: 'oidc' } }],
  ['a release before two-factor support', { kind: 'session', username: 'scott' }],
];

// A request that throws if a handler reads its parameters or its body: the
// recovery refusal is about who is asking, so it has to come before either.
function unreadRequest(principal: unknown) {
  return {
    principal,
    get params(): never {
      throw new Error('the parameters were read');
    },
    get body(): never {
      throw new Error('the body was read');
    },
  };
}

const ANONYMOUS_PRINCIPAL = { kind: 'anonymous', username: 'anonymous' };
const ANONYMOUS_REFUSAL = {
  error:
    'Anonymous access cannot change the configuration file. Sign in as a named user and try again.',
  code: 'forbidden',
  details: { reason: 'anonymous-enrollment' },
};

describe('Config Router', () => {
  test('the image list editor shares the editor limiters and refuses anyone below admin', async () => {
    configRouter.init();
    const route = '/editor/watchers/:name/images';
    const get = mockRouter.get.mock.calls.find(([path]) => path === route);
    const patch = mockRouter.patch.mock.calls.find(([path]) => path === route);
    expect(get?.[1]).toBe(
      mockRouter.get.mock.calls.find(([path]) => path === '/editor/watchers')?.[1],
    );
    expect(patch?.[1]).toBe(
      mockRouter.patch.mock.calls.find(([path]) => path === '/editor/watchers')?.[1],
    );
    const denied = [
      [get?.at(-1), { kind: 'api-key', scopes: ['admin'] }],
      [get?.at(-1), { kind: 'session', username: 'v', role: 'operator' }],
      [patch?.at(-1), { kind: 'api-key', scopes: ['read'] }],
      [patch?.at(-1), { kind: 'session', username: 'o', role: 'operator' }],
      [patch?.at(-1), { kind: 'session', username: 'v', role: 'viewer' }],
    ];
    for (const [handler, principal] of denied) {
      const res = createResponse();
      await handler({ principal, params: { name: 'staging' }, body: {} }, res);
      expect(res.status).toHaveBeenCalledWith(403);
    }
    expect(mockImagesSnapshot).not.toHaveBeenCalled();
    expect(mockImagesWrite).not.toHaveBeenCalled();

    mockImagesWrite.mockResolvedValueOnce({
      status: 200,
      saved: true,
      applied: true,
      added: [],
      changed: [],
      removed: [],
      errors: [],
    });
    const res = createResponse();
    await patch?.at(-1)(
      {
        principal: { kind: 'session', username: 'a', role: 'admin' },
        params: { name: 'staging' },
        body: { revision: 'x', changes: [] },
      },
      res,
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockImagesWrite).toHaveBeenCalledWith('staging', { revision: 'x', changes: [] });
  });
  test('action editor keeps shared limiters and session-only/admin boundaries', async () => {
    configRouter.init();
    const get = mockRouter.get.mock.calls.find(([path]) => path === '/editor/actions');
    const patch = mockRouter.patch.mock.calls.find(([path]) => path === '/editor/actions');
    expect(get?.[1]).toBe(
      mockRouter.get.mock.calls.find(([path]) => path === '/editor/watchers')?.[1],
    );
    expect(patch?.[1]).toBe(
      mockRouter.patch.mock.calls.find(([path]) => path === '/editor/triggers')?.[1],
    );
    for (const [handler, scopes] of [
      [get?.at(-1), ['admin']],
      [patch?.at(-1), ['read']],
    ]) {
      const res = createResponse();
      await handler({ principal: { kind: 'api-key', scopes } }, res);
      expect(res.status).toHaveBeenCalledWith(403);
    }
  });
  test('action editor reads only the safe projection', async () => {
    mockActionSnapshot.mockResolvedValueOnce({ available: false, actions: [] });
    configRouter.init();
    const res = createResponse();
    await getHandler('/editor/actions')({}, res);
    expect(res.json).toHaveBeenCalledWith({ available: false, actions: [] });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ details: 'Read the action policy editor' }),
    );
  });
  test.each([true, false])(
    'action editor preserves saved/applied=%s and audit failures',
    async (applied) => {
      mockActionEdits.mockResolvedValueOnce({
        status: 200,
        saved: true,
        applied,
        changedKeys: ['DD_ACTION_DOCKER_PRIVATE_AUTO'],
        restartRequired: [],
        errors: [],
      });
      configRouter.init();
      mockRecordAuditEvent.mockImplementationOnce(() => {
        throw new Error('private-audit');
      });
      const res = createResponse();
      await mockRouter.patch.mock.calls.find(([path]) => path === '/editor/actions')?.at(-1)(
        { body: { private: 'private-input' }, principal: { kind: 'api-key', scopes: ['admin'] } },
        res,
      );
      expect(res.json.mock.calls[0][0]).toMatchObject({
        saved: true,
        applied,
        errors: [{ message: 'Configuration outcome could not be audited' }],
      });
      expect(JSON.stringify(mockRecordAuditEvent.mock.calls)).not.toContain('private-input');
    },
  );
  test.each(['get', 'patch'])('action editor sanitizes %s failures', async (method) => {
    const mock = method === 'get' ? mockActionSnapshot : mockActionEdits;
    mock.mockRejectedValueOnce(new Error('private-sentinel'));
    configRouter.init();
    const res = createResponse();
    const handler =
      method === 'get'
        ? getHandler('/editor/actions')
        : mockRouter.patch.mock.calls.find(([path]) => path === '/editor/actions')?.at(-1);
    await handler({ body: {} }, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('private-sentinel');
    expect(
      validateOpenApiJsonResponse({
        path: '/api/v1/config/editor/actions',
        method: method === 'get' ? 'get' : 'patch',
        statusCode: '500',
        payload: res.json.mock.calls[0][0],
      }),
    ).toEqual({ valid: true, errors: [] });
  });
  test('action editor returns a structured writer refusal at 500 without replacing it', async () => {
    const outcome = {
      saved: false,
      applied: false,
      changedKeys: [],
      restartRequired: [],
      errors: [
        {
          path: 'document',
          envKey: 'DD_CONFIG_FILE',
          message: 'Unable to save action policy configuration',
        },
      ],
    };
    mockActionEdits.mockResolvedValueOnce({ status: 500, ...outcome });
    configRouter.init();
    const res = createResponse();
    await mockRouter.patch.mock.calls.find(([path]) => path === '/editor/actions')?.at(-1)(
      { body: {} },
      res,
    );
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ ...outcome, code: 'internal-error' });
    expect(
      validateOpenApiJsonResponse({
        path: '/api/v1/config/editor/actions',
        method: 'patch',
        statusCode: '500',
        payload: res.json.mock.calls[0][0],
      }),
    ).toEqual({ valid: true, errors: [] });
  });
  test('notification editor shares limiters and keeps session-only reads and admin writes', async () => {
    configRouter.init();
    const get = mockRouter.get.mock.calls.find(([path]) => path === '/editor/triggers');
    const patch = mockRouter.patch.mock.calls.find(([path]) => path === '/editor/triggers');
    expect(get?.at(-1)).toEqual(expect.any(Function));
    expect(patch?.at(-1)).toEqual(expect.any(Function));
    expect(get?.[1]).toBe(
      mockRouter.get.mock.calls.find(([path]) => path === '/editor/watchers')?.[1],
    );
    expect(patch?.[1]).toBe(
      mockRouter.patch.mock.calls.find(([path]) => path === '/editor/watchers')?.[1],
    );
    for (const [handler, scopes] of [
      [get?.at(-1), ['admin']],
      [patch?.at(-1), ['read']],
    ]) {
      const res = createResponse();
      await handler({ principal: { kind: 'api-key', scopes } }, res);
      expect(res.status).toHaveBeenCalledWith(403);
    }
  });

  test('notification editor returns only its safe snapshot and audits the read', async () => {
    mockTriggerSnapshot.mockResolvedValueOnce({ available: false, triggers: [] });
    configRouter.init();
    const res = createResponse();
    await getHandler('/editor/triggers')({}, res);
    expect(res.json).toHaveBeenCalledWith({ available: false, triggers: [] });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'config-read' }),
    );
  });

  test.each([true, false])(
    'notification editor keeps saved and applied distinct: %s',
    async (applied) => {
      mockTriggerEdits.mockResolvedValueOnce({
        status: 200,
        saved: true,
        applied,
        changedKeys: ['DD_NOTIFICATION_DISCORD_PRIVATE_ONCE'],
        errors: [],
        restartRequired: [],
      });
      configRouter.init();
      const res = createResponse();
      await mockRouter.patch.mock.calls.find(([path]) => path === '/editor/triggers')?.at(-1)(
        {
          body: { private: 'private-sentinel' },
          principal: { kind: 'api-key', scopes: ['admin'] },
        },
        res,
      );
      expect(res.json.mock.calls[0][0]).toMatchObject({ saved: true, applied });
      expect(JSON.stringify(mockRecordAuditEvent.mock.calls)).not.toContain('private-sentinel');
    },
  );

  test.each(['get', 'patch'])('notification editor sanitizes %s failures', async (method) => {
    mockTriggerSnapshot.mockRejectedValueOnce(new Error('private-sentinel'));
    mockTriggerEdits.mockRejectedValueOnce(new Error('private-sentinel'));
    configRouter.init();
    const res = createResponse();
    const handler =
      method === 'get'
        ? getHandler('/editor/triggers')
        : mockRouter.patch.mock.calls.find(([path]) => path === '/editor/triggers')?.at(-1);
    await handler({ body: {} }, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('private-sentinel');
    mockTriggerSnapshot.mockReset();
    mockTriggerEdits.mockReset();
  });
  test('registers the editor behind the existing read/write limiters and session/admin scopes', async () => {
    configRouter.init();
    const get = mockRouter.get.mock.calls.find(([path]) => path === '/editor/watchers');
    const patch = mockRouter.patch.mock.calls.find(([path]) => path === '/editor/watchers');
    expect(get?.at(-1)).toEqual(expect.any(Function));
    expect(patch?.at(-1)).toEqual(expect.any(Function));
    expect(get?.[1]).toBe(mockRouter.get.mock.calls.find(([path]) => path === '/')?.[1]);
    expect(patch?.[1]).toBe(mockRouter.put.mock.calls.find(([path]) => path === '/:section')?.[1]);
    const readRes = createResponse();
    await get?.at(-1)({ principal: { kind: 'api-key', scopes: ['admin'] } }, readRes);
    expect(readRes.status).toHaveBeenCalledWith(403);
    const writeRes = createResponse();
    await patch?.at(-1)({ principal: { kind: 'api-key', scopes: ['read'] } }, writeRes);
    expect(writeRes.status).toHaveBeenCalledWith(403);
  });

  test('returns and audits only the safe editor snapshot', async () => {
    mockEditSnapshot.mockResolvedValueOnce({ available: false, watchers: [] });
    configRouter.init();
    const res = createResponse();
    await getHandler('/editor/watchers')({}, res);
    expect(res.json).toHaveBeenCalledWith({ available: false, watchers: [] });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'config-read' }),
    );
  });

  test.each([true, false])(
    'reports editor saved/applied outcomes without value-bearing audit data: %s',
    async (applied) => {
      mockWatcherEdits.mockResolvedValueOnce({
        status: 200,
        saved: true,
        applied,
        changedKeys: ['DD_WATCHER_LOCAL_CRON'],
        errors: [],
        restartRequired: [],
      });
      configRouter.init();
      const res = createResponse();
      const request = {
        principal: { kind: 'api-key', scopes: ['admin'] },
        body: { private: 'private-sentinel' },
      };
      await mockRouter.patch.mock.calls.find(([path]) => path === '/editor/watchers')?.at(-1)(
        request,
        res,
      );
      expect(mockWatcherEdits).toHaveBeenCalledWith(request.body);
      expect(res.json).toHaveBeenCalledWith({
        saved: true,
        applied,
        changedKeys: ['DD_WATCHER_LOCAL_CRON'],
        errors: [],
        restartRequired: [],
      });
      expect(JSON.stringify(mockRecordAuditEvent.mock.calls)).not.toContain('private-sentinel');
    },
  );

  test.each(['get', 'patch'])('sanitizes editor %s handler failures', async (method) => {
    mockEditSnapshot.mockRejectedValueOnce(new Error('private-sentinel'));
    mockWatcherEdits.mockRejectedValueOnce(new Error('private-sentinel'));
    configRouter.init();
    const res = createResponse();
    const handler =
      method === 'get'
        ? getHandler('/editor/watchers')
        : mockRouter.patch.mock.calls.find(([path]) => path === '/editor/watchers')?.at(-1);
    await handler({ body: {} }, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('private-sentinel');
    mockEditSnapshot.mockReset();
    mockWatcherEdits.mockReset();
  });

  test('does not misreport a saved editor write if audit recording fails afterward', async () => {
    mockWatcherEdits.mockResolvedValueOnce({
      status: 200,
      saved: true,
      applied: true,
      changedKeys: [],
      errors: [],
      restartRequired: [],
    });
    mockRecordAuditEvent.mockImplementationOnce(() => {
      throw new Error('private-sentinel');
    });
    configRouter.init();
    const res = createResponse();
    await mockRouter.patch.mock.calls.find(([path]) => path === '/editor/watchers')?.at(-1)(
      { body: {} },
      res,
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({
      saved: true,
      applied: true,
      errors: [{ message: 'Configuration outcome could not be audited' }],
    });
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('private-sentinel');
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerConfiguration.mockReturnValue({});
    mockGetConfigFileInfo.mockReturnValue(undefined);
    mockReloadConfiguration.mockReset();
    mockWriteConfigurationSection.mockReset();

    for (const key of Object.keys(mockDdEnvVars)) {
      delete mockDdEnvVars[key];
    }
    for (const key of Object.keys(mockConfigFileSources)) {
      delete mockConfigFileSources[key];
    }

    // A spread of sections, deliberately including some the original
    // five-name list never had (auth, store), a secret resolved through a
    // `_file` node in production (registry token), one single-segment key
    // (DD_VERSION) that names no section at all, a non-DD_-prefixed stray
    // key (defensive: real `ddEnvVars` never carries one, but the filter
    // exists precisely so it wouldn't be reported if it did), and a DD_ key
    // with an explicitly-undefined value (same "unset" convention `ddEnvVars`
    // uses everywhere else).
    Object.assign(mockDdEnvVars, {
      DD_SERVER_PORT: '3000',
      DD_WATCHER_LOCAL_SOCKET: '/var/run/docker.sock',
      DD_REGISTRY_GHCR_PRIVATE_USERNAME: 'scott',
      DD_REGISTRY_GHCR_PRIVATE_TOKEN: SEEDED_SECRET,
      DD_ACTION_DOCKER_LOCAL_PRUNE: 'true',
      DD_NOTIFICATION_SLACK_MYSLACK_CHANNEL: '#updates',
      DD_NOTIFICATION_SLACK_MYSLACK_TOKEN: SEEDED_SECRET,
      DD_AUTH_BASIC_JOHN_HASH: SEEDED_SECRET,
      DD_STORE_PATH: '/store/dd.json',
      DD_VERSION: '1.8.0',
      NOT_A_DD_VAR: 'ignored',
      DD_UNSET_KEY: undefined,
    });
    Object.assign(mockConfigFileSources, {
      DD_SERVER_PORT: 'env',
      DD_REGISTRY_GHCR_PRIVATE_TOKEN: 'file',
    });
  });

  test.each(['/', '/:section'])(
    'redacts provider-specific credentials before flattening their context away: %s',
    (route) => {
      const credentials = {
        DD_NOTIFICATION_PUSHOVER_PRIVATE_USER: 'pushover-private-sentinel',
        DD_NOTIFICATION_TELEGRAM_PRIVATE_CHATID: 'telegram-private-sentinel',
        DD_NOTIFICATION_ROCKETCHAT_PRIVATE_ID: 'rocketchat-private-sentinel',
        DD_NOTIFICATION_APPRISE_PRIVATE_URLS: 'apprise-private-sentinel',
      };
      Object.assign(mockDdEnvVars, credentials, {
        DD_NOTIFICATION_SMTP_PUBLIC_USER: 'mailbox@example.com',
      });
      configRouter.init();
      const res = createResponse();
      getHandler(route)({ params: { section: 'notification' } }, res);
      expect(res.status).toHaveBeenCalledWith(200);
      const serialized = JSON.stringify(res.json.mock.calls[0][0]);
      for (const credential of Object.values(credentials)) {
        expect(serialized).not.toContain(credential);
      }
      expect(serialized).toContain('mailbox@example.com');
      expect(serialized).toContain('[REDACTED]');
    },
  );

  test.each(['/', '/:section'])(
    'redacts GitLab pipeline variable values under ordinary names: %s',
    (route) => {
      Object.assign(mockDdEnvVars, {
        DD_NOTIFICATION_GITLABPIPELINE_CI_VARIABLES_STAGING_DEPLOY: 'gitlab-variable-sentinel',
        DD_NOTIFICATION_GITLABPIPELINE_CI_VARIABLES_REGION: 'gitlab-variable-sentinel-2',
        DD_NOTIFICATION_GITLABPIPELINE_CI_REF: 'release-branch',
      });
      configRouter.init();
      const res = createResponse();
      getHandler(route)({ params: { section: 'notification' } }, res);
      expect(res.status).toHaveBeenCalledWith(200);
      const serialized = JSON.stringify(res.json.mock.calls[0][0]);
      expect(serialized).not.toContain('gitlab-variable-sentinel');
      expect(serialized).toContain('release-branch');
      expect(serialized).toContain('"staging"');
    },
  );

  test.each(['/', '/:section'])(
    'redacts GitLab pipeline variables under a mixed-case provider or collection segment: %s',
    (route) => {
      Object.assign(mockDdEnvVars, {
        DD_NOTIFICATION_GitlabPipeline_CI_VARIABLES_FOO: 'gitlab-segment-sentinel-a',
        DD_NOTIFICATION_GITLABPIPELINE_CI_VariAbles_BAR: 'gitlab-segment-sentinel-b',
        DD_NOTIFICATION_gitlabPIPELINE_CI_VARIABLES_BAZ: 'gitlab-segment-sentinel-c',
      });
      configRouter.init();
      const res = createResponse();
      getHandler(route)({ params: { section: 'notification' } }, res);
      expect(res.status).toHaveBeenCalledWith(200);
      const serialized = JSON.stringify(res.json.mock.calls[0][0]);
      expect(serialized).not.toContain('gitlab-segment-sentinel');
    },
  );

  test.each(['/', '/:section'])(
    'redacts credentials embedded in an HTTP trigger proxy URL: %s',
    (route) => {
      Object.assign(mockDdEnvVars, {
        DD_NOTIFICATION_HTTP_X_PROXY: 'http://user:proxy-private-sentinel@proxy.local:3128',
        DD_NOTIFICATION_HTTP_X_AUTH_PASSWORD: 'auth-private-sentinel',
      });
      configRouter.init();
      const res = createResponse();
      getHandler(route)({ params: { section: 'notification' } }, res);
      const serialized = JSON.stringify(res.json.mock.calls[0][0]);
      expect(serialized).not.toContain('proxy-private-sentinel');
      expect(serialized).not.toContain('auth-private-sentinel');
    },
  );

  test('registers nocache middleware and rate-limited, session-only GET routes', () => {
    const router = configRouter.init();
    expect(router.use).toHaveBeenCalledWith('nocache-middleware');
    expect(router.get).toHaveBeenCalledWith(
      '/',
      { rateLimiter: expect.objectContaining({ windowMs: 60_000, max: 5 }) },
      expect.any(Function),
    );
    expect(router.get).toHaveBeenCalledWith(
      '/:section',
      { rateLimiter: expect.objectContaining({ windowMs: 60_000, max: 5 }) },
      expect.any(Function),
    );
    expect(router.post).toHaveBeenCalledWith(
      '/validate',
      { rateLimiter: expect.objectContaining({ windowMs: 60_000, max: 5 }) },
      expect.any(Function),
    );
  });

  test.each([
    ['read', 'get', '/:section'],
    ['validate', 'post', '/validate'],
    ['reload', 'post', '/reload'],
    ['write', 'put', '/:section'],
  ] as const)('returns a JSON 429 for the config %s limiter', async (operation, method, path) => {
    configRouter.init();
    const [, { rateLimiter: options }] = mockRouter[method].mock.calls.find(
      ([route]) => route === path,
    ) as [string, { rateLimiter: Partial<Options> }];
    const { default: express } = await vi.importActual<typeof import('express')>('express');
    const { default: rateLimit } =
      await vi.importActual<typeof import('express-rate-limit')>('express-rate-limit');
    const app = express();
    app.get('/', rateLimit(options), (_req, res) => res.status(204).end());
    function request() {
      const socket = new Socket();
      Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
      const req = new IncomingMessage(socket);
      req.method = 'GET';
      req.url = '/';
      const res = new ServerResponse(req);
      return new Promise<{ status: number; contentType: unknown; body: string }>((resolve) => {
        vi.spyOn(res, 'end').mockImplementation((body) => {
          resolve({ status: res.statusCode, contentType: res.getHeader('content-type'), body });
          return res;
        });
        app(req, res);
      });
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await request()).status).toBe(204);
    }
    const limited = await request();
    expect(limited.status).toBe(429);
    expect(limited.contentType).toMatch(/^application\/json/);
    expect(JSON.parse(limited.body)).toEqual({
      error: `Config ${operation} rate limit exceeded. Max 5 per 60 seconds.`,
      code: 'rate-limited',
    });
  });

  test('POST /validate rejects an API key without admin scope', async () => {
    configRouter.init();
    const handler = getHandler('/validate');
    const res = createResponse();

    await handler({ principal: { kind: 'api-key', scopes: ['read'] }, body: {} }, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('POST /validate is reachable by an API key holding admin', async () => {
    configRouter.init();
    const handler = getHandler('/validate');
    const res = createResponse();

    await handler({ principal: { kind: 'api-key', scopes: ['admin'] }, body: {} }, res);

    // Scope enforcement is what this test is about — an admin key reaches
    // the handler at all (200, not 403), whatever the seeded, deliberately
    // validation-hostile fixture data above (SEEDED_SECRET is not a real
    // argon2 hash) makes the actual `valid` verdict. config-validate.test.ts
    // exercises the validation outcomes themselves against a clean env.
    expect(res.status).toHaveBeenCalledWith(200);
    expect((res.json as any).mock.calls[0][0].valid).toEqual(expect.any(Boolean));
  });

  test('keys the rate limit by identity when identity keying is enabled', () => {
    mockGetServerConfiguration.mockReturnValue({ ratelimit: { identitykeying: true } });

    configRouter.init();

    const limiterOptions = mockRouter.get.mock.calls.find((call) => call[0] === '/')?.[1];
    expect(limiterOptions.rateLimiter.keyGenerator).toEqual(expect.any(Function));
  });

  test('GET / returns the effective configuration, derived from every DD_* prefix present', async () => {
    configRouter.init();
    const handler = getHandler('/');
    const res = createResponse();

    await handler({}, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.json as any).mock.calls[0][0];
    expect(payload).toEqual({
      file: { present: false },
      sections: {
        server: { port: '3000' },
        watcher: { local: { socket: '/var/run/docker.sock' } },
        registry: { ghcr: { private: { username: 'scott', token: '[REDACTED]' } } },
        action: { docker: { local: { prune: 'true' } } },
        // `channel` is not a sensitive key name under the generic key-name
        // redactor (`app/debug/redact.ts`) the way it was under the
        // component-specific trigger-infrastructure redactor this router no
        // longer uses — every section is redacted the same way now, so
        // `channel` passes through unredacted here.
        notification: { slack: { myslack: { channel: '#updates', token: '[REDACTED]' } } },
        auth: { basic: { john: { hash: '[REDACTED]' } } },
        store: { path: '/store/dd.json' },
      },
      sources: {
        DD_SERVER_PORT: 'env',
        DD_REGISTRY_GHCR_PRIVATE_TOKEN: 'file',
      },
      restartRequired: [],
    });
  });

  test('a DD_* key with no segment past the section name is not reported as a section', async () => {
    configRouter.init();
    const handler = getHandler('/');
    const res = createResponse();

    await handler({}, res);

    const payload = (res.json as any).mock.calls[0][0];
    expect(payload.sections.version).toBeUndefined();
  });

  test('GET / never contains the seeded secret anywhere in the response body', async () => {
    configRouter.init();
    const handler = getHandler('/');
    const res = createResponse();

    await handler({}, res);

    const payload = (res.json as any).mock.calls[0][0];
    expect(JSON.stringify(payload)).not.toContain(SEEDED_SECRET);
  });

  test('GET / reports file.present true with path and modifiedAt when a file was loaded', async () => {
    mockGetConfigFileInfo.mockReturnValue({
      path: '/config/drydock.yml',
      modifiedAt: '2026-09-07T00:00:00.000Z',
    });

    configRouter.init();
    const handler = getHandler('/');
    const res = createResponse();

    await handler({}, res);

    const payload = (res.json as any).mock.calls[0][0];
    expect(payload.file).toStrictEqual({
      present: true,
      path: '/config/drydock.yml',
      modifiedAt: '2026-09-07T00:00:00.000Z',
    });
  });

  test('records a config-read audit entry before the body is sent', async () => {
    configRouter.init();
    const handler = getHandler('/');
    const res = createResponse();

    await handler({}, res);

    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'config-read',
      containerName: 'diagnostics',
      status: 'info',
      details: 'Read the effective configuration',
    });
  });

  test('fails GET / with a 500 when building the response throws', async () => {
    configRouter.init();
    const handler = getHandler('/');
    const res = createResponse();
    mockGetConfigFileInfo.mockImplementationOnce(() => {
      throw new Error('boom');
    });

    await handler({}, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Unable to build the effective configuration',
      code: 'internal-error',
    });
  });

  test('GET /:section returns a known section', async () => {
    configRouter.init();
    const handler = getHandler('/:section');
    const res = createResponse();

    await handler({ params: { section: 'watcher' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect((res.json as any).mock.calls[0][0]).toStrictEqual({
      local: { socket: '/var/run/docker.sock' },
    });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'config-read',
      containerName: 'diagnostics',
      status: 'info',
      details: 'Read the "watcher" configuration section',
    });
  });

  test('GET /:section returns a section beyond the original five, with redaction applied', async () => {
    configRouter.init();
    const handler = getHandler('/:section');
    const res = createResponse();

    await handler({ params: { section: 'auth' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect((res.json as any).mock.calls[0][0]).toStrictEqual({
      basic: { john: { hash: '[REDACTED]' } },
    });
  });

  test('GET /:section 404s for an unknown section and records no audit entry', async () => {
    configRouter.init();
    const handler = getHandler('/:section');
    const res = createResponse();

    await handler({ params: { section: 'nope' } }, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Unknown configuration section',
      code: 'not-found',
    });
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('fails GET /:section with a 500 when building the response throws', async () => {
    configRouter.init();
    const handler = getHandler('/:section');
    const res = createResponse();
    mockGetConfigFileInfo.mockImplementationOnce(() => {
      throw new Error('boom');
    });

    await handler({ params: { section: 'server' } }, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Unable to build the effective configuration',
      code: 'internal-error',
    });
  });

  test('GET / is denied to an API key, even one holding admin', async () => {
    configRouter.init();
    const handler = getHandler('/');
    const res = createResponse();

    await handler({ principal: { kind: 'api-key', scopes: ['admin'] } }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: SESSION_ONLY_MESSAGE, code: 'forbidden' });
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('GET /:section is denied to an API key, even one holding admin', async () => {
    configRouter.init();
    const handler = getHandler('/:section');
    const res = createResponse();

    await handler(
      { params: { section: 'server' }, principal: { kind: 'api-key', scopes: ['admin'] } },
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: SESSION_ONLY_MESSAGE, code: 'forbidden' });
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('GET / response satisfies the OpenAPI contract', async () => {
    configRouter.init();
    const handler = getHandler('/');
    const res = createResponse();

    await handler({}, res);

    const contractValidation = validateOpenApiJsonResponse({
      path: '/api/v1/config',
      method: 'get',
      statusCode: '200',
      payload: (res.json as any).mock.calls[0][0],
    });
    expect(contractValidation.valid).toBe(true);
    expect(contractValidation.errors).toStrictEqual([]);
  });

  test('GET /:section response satisfies the OpenAPI contract', async () => {
    configRouter.init();
    const handler = getHandler('/:section');
    const res = createResponse();

    await handler({ params: { section: 'watcher' } }, res);

    const contractValidation = validateOpenApiJsonResponse({
      path: '/api/v1/config/{section}',
      method: 'get',
      statusCode: '200',
      payload: (res.json as any).mock.calls[0][0],
    });
    expect(contractValidation.valid).toBe(true);
    expect(contractValidation.errors).toStrictEqual([]);
  });

  test('a key present in a section but absent from sources reports no source', async () => {
    // `mockConfigFileSources` (seeded in beforeEach) only tracks
    // DD_SERVER_PORT and DD_REGISTRY_GHCR_PRIVATE_TOKEN — standing in for
    // the two real cases where a section key can appear without a `sources`
    // entry: a Joi default (never in the merged env at all, so this generic
    // derivation wouldn't produce it either) and a `_file`-resolved secret
    // (`sources` is keyed by the base name `replaceSecrets` writes the
    // resolved value under, never the `..._FILE` spelling). Either way, this
    // never invents a third "default" source value — the section value
    // shows up, `sources` simply omits it.
    configRouter.init();
    const handler = getHandler('/');
    const res = createResponse();

    await handler({}, res);

    const payload = (res.json as any).mock.calls[0][0];
    expect(payload.sections.watcher).toStrictEqual({ local: { socket: '/var/run/docker.sock' } });
    expect(payload.sources.DD_WATCHER_LOCAL_SOCKET).toBeUndefined();
  });

  test('the reported section keys never intersect the settings store schema keys', async () => {
    configRouter.init();
    const handler = getHandler('/');
    const res = createResponse();

    await handler({}, res);

    const payload = (res.json as any).mock.calls[0][0];
    const configSectionKeys = new Set(Object.keys(payload.sections));
    for (const settingsKey of getSettingsSchemaKeys()) {
      expect(configSectionKeys.has(settingsKey)).toBe(false);
    }
  });

  describe('POST /reload', () => {
    function reconcileResult(overrides: Partial<ComponentReconcileResult> = {}) {
      return {
        added: [],
        changed: [],
        removed: [],
        unchanged: [],
        errors: [],
        ...overrides,
      };
    }

    test('registers a rate-limited admin route', () => {
      configRouter.init();
      expect(mockRouter.post).toHaveBeenCalledWith(
        '/reload',
        { rateLimiter: expect.objectContaining({ windowMs: 60_000, max: 5 }) },
        expect.any(Function),
      );
    });

    test('rejects an API key without admin scope', async () => {
      configRouter.init();
      const handler = getHandler('/reload');
      const res = createResponse();

      await handler({ principal: { kind: 'api-key', scopes: ['read'] } }, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockReloadConfiguration).not.toHaveBeenCalled();
    });

    test('is reachable by an API key holding admin', async () => {
      mockReloadConfiguration.mockResolvedValue({
        applied: true,
        errors: [],
        diff: { changed: [], reload: [], restart: [] },
        reconcile: reconcileResult(),
      });
      configRouter.init();
      const handler = getHandler('/reload');
      const res = createResponse();

      await handler({ principal: { kind: 'api-key', scopes: ['admin'] } }, res);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('returns the applied result with a reconcile summary and records an info audit entry', async () => {
      mockReloadConfiguration.mockResolvedValue({
        applied: true,
        errors: [],
        diff: {
          changed: ['DD_NOTIFICATION_DISCORD_MYHOOK_URL'],
          reload: ['notification'],
          restart: [],
        },
        reconcile: reconcileResult({ added: ['trigger:discord.myhook'] }),
        orphanedRules: [],
      });
      configRouter.init();
      const handler = getHandler('/reload');
      const res = createResponse();

      await handler({}, res);

      expect(res.status).toHaveBeenCalledWith(200);
      const payload = (res.json as any).mock.calls[0][0];
      expect(payload).toStrictEqual({
        applied: true,
        errors: [],
        diff: {
          changed: ['DD_NOTIFICATION_DISCORD_MYHOOK_URL'],
          reload: ['notification'],
          restart: [],
        },
        reconcile: { added: 1, changed: 0, removed: 0, unchanged: 0, errors: 0 },
        orphanedRules: [],
      });
      expect(mockRecordAuditEvent).toHaveBeenCalledWith({
        action: 'config-reloaded',
        containerName: 'diagnostics',
        status: 'info',
        details: expect.stringContaining('applied'),
      });
    });

    test('surfaces orphaned notification rule references in the applied result', async () => {
      mockReloadConfiguration.mockResolvedValue({
        applied: true,
        errors: [],
        diff: {
          changed: ['DD_NOTIFICATION_DISCORD_MYHOOK_URL'],
          reload: ['notification'],
          restart: [],
        },
        reconcile: reconcileResult({ removed: ['trigger:slack.ops'] }),
        orphanedRules: [{ ruleId: 'update-available', triggerId: 'slack.ops' }],
      });
      configRouter.init();
      const handler = getHandler('/reload');
      const res = createResponse();

      await handler({}, res);

      const payload = (res.json as any).mock.calls[0][0];
      expect(payload.orphanedRules).toEqual([
        { ruleId: 'update-available', triggerId: 'slack.ops' },
      ]);
      expect(mockRecordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.stringContaining('orphaned notification rule references 1'),
        }),
      );
    });

    test('returns a refused result with no reconcile summary and records an error audit entry', async () => {
      mockReloadConfiguration.mockResolvedValue({
        applied: false,
        errors: [{ path: 'security.scanner', envKey: 'DD_SECURITY_SCANNER', message: 'bad' }],
        diff: { changed: [], reload: [], restart: [] },
      });
      configRouter.init();
      const handler = getHandler('/reload');
      const res = createResponse();

      await handler({}, res);

      expect(res.status).toHaveBeenCalledWith(200);
      const payload = (res.json as any).mock.calls[0][0];
      expect(payload.applied).toBe(false);
      expect(payload.reconcile).toBeUndefined();
      expect(payload.orphanedRules).toBeUndefined();
      expect(mockRecordAuditEvent).toHaveBeenCalledWith({
        action: 'config-reloaded',
        containerName: 'diagnostics',
        status: 'error',
        details: expect.stringContaining('refused'),
      });
    });

    test('fails with a 500 when the reload engine throws', async () => {
      mockReloadConfiguration.mockRejectedValue(new Error('boom'));
      configRouter.init();
      const handler = getHandler('/reload');
      const res = createResponse();

      await handler({}, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to reload the configuration',
        code: 'internal-error',
      });
    });

    test('applied response satisfies the OpenAPI contract', async () => {
      mockReloadConfiguration.mockResolvedValue({
        applied: true,
        errors: [],
        diff: {
          changed: ['DD_NOTIFICATION_DISCORD_MYHOOK_URL'],
          reload: ['notification'],
          restart: [],
        },
        reconcile: reconcileResult({ added: ['trigger:discord.myhook'] }),
        orphanedRules: [{ ruleId: 'update-available', triggerId: 'slack.ops' }],
      });
      configRouter.init();
      const handler = getHandler('/reload');
      const res = createResponse();

      await handler({}, res);

      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/config/reload',
        method: 'post',
        statusCode: '200',
        payload: (res.json as any).mock.calls[0][0],
      });
      expect(contractValidation.valid).toBe(true);
      expect(contractValidation.errors).toStrictEqual([]);
    });

    test('refused response satisfies the OpenAPI contract', async () => {
      mockReloadConfiguration.mockResolvedValue({
        applied: false,
        errors: [{ path: 'security.scanner', envKey: 'DD_SECURITY_SCANNER', message: 'bad' }],
        diff: { changed: [], reload: [], restart: [] },
      });
      configRouter.init();
      const handler = getHandler('/reload');
      const res = createResponse();

      await handler({}, res);

      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/config/reload',
        method: 'post',
        statusCode: '200',
        payload: (res.json as any).mock.calls[0][0],
      });
      expect(contractValidation.valid).toBe(true);
      expect(contractValidation.errors).toStrictEqual([]);
    });
  });

  describe('PUT /:section', () => {
    function defaultReloadResult(): ConfigurationReloadResult {
      return {
        applied: true,
        errors: [],
        diff: { changed: [], reload: [], restart: [] },
        reconcile: reconcileResult(),
        orphanedRules: [],
      };
    }

    function reconcileResult(overrides: Partial<ComponentReconcileResult> = {}) {
      return {
        added: [],
        changed: [],
        removed: [],
        unchanged: [],
        errors: [],
        ...overrides,
      };
    }

    function writtenOutcome(
      overrides: Partial<Extract<ConfigWriteOutcome, { kind: 'written' }>> = {},
    ) {
      return {
        kind: 'written' as const,
        section: 'notification',
        changedKeys: ['DD_NOTIFICATION_DISCORD_MYHOOK_URL'],
        restartRequired: false,
        reload: defaultReloadResult(),
        ...overrides,
      };
    }

    test('registers a rate-limited admin route', () => {
      configRouter.init();
      expect(mockRouter.put).toHaveBeenCalledWith(
        '/:section',
        { rateLimiter: expect.objectContaining({ windowMs: 60_000, max: 5 }) },
        expect.any(Function),
      );
    });

    test('rejects an API key without admin scope', async () => {
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler(
        { params: { section: 'notification' }, principal: { kind: 'api-key', scopes: ['read'] } },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockWriteConfigurationSection).not.toHaveBeenCalled();
    });

    test('is reachable by an API key holding admin', async () => {
      mockWriteConfigurationSection.mockResolvedValue(writtenOutcome());
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler(
        {
          params: { section: 'notification' },
          body: { discord: { myhook: { url: 'https://new.example/hook' } } },
          principal: { kind: 'api-key', scopes: ['admin'] },
        },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('a written outcome returns 200 with the section, changed keys, and reload summary', async () => {
      mockWriteConfigurationSection.mockResolvedValue(
        writtenOutcome({
          reload: {
            ...defaultReloadResult(),
            reconcile: reconcileResult({ added: ['trigger:discord.myhook'] }),
          },
        }),
      );
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();
      const body = { discord: { myhook: { url: 'https://new.example/hook' } } };

      await handler({ params: { section: 'notification' }, body }, res);

      expect(mockWriteConfigurationSection).toHaveBeenCalledWith('notification', body);
      expect(res.status).toHaveBeenCalledWith(200);
      const payload = (res.json as any).mock.calls[0][0];
      expect(payload).toStrictEqual({
        applied: true,
        section: 'notification',
        changedKeys: ['DD_NOTIFICATION_DISCORD_MYHOOK_URL'],
        restartRequired: false,
        reload: {
          applied: true,
          diff: { changed: [], reload: [], restart: [] },
          reconcile: { added: 1, changed: 0, removed: 0, unchanged: 0, errors: 0 },
          orphanedRules: [],
        },
      });
      expect(mockRecordAuditEvent).toHaveBeenCalledWith({
        action: 'config-written',
        containerName: 'diagnostics',
        status: 'info',
        details: expect.stringContaining('1 key(s) changed'),
      });
    });

    test('reports restart required in the audit details when the section is restart-only', async () => {
      mockWriteConfigurationSection.mockResolvedValue(writtenOutcome({ restartRequired: true }));
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler({ params: { section: 'server' }, body: { port: 4000 } }, res);

      const payload = (res.json as any).mock.calls[0][0];
      expect(payload.restartRequired).toBe(true);
      expect(mockRecordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ details: expect.stringContaining('restart required') }),
      );
    });

    test('a no-file outcome refuses with 409 and records an error audit entry, never a value', async () => {
      mockWriteConfigurationSection.mockResolvedValue({
        kind: 'no-file',
        section: 'notification',
      });
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler({ params: { section: 'notification' }, body: {} }, res);

      expect(res.status).toHaveBeenCalledWith(409);
      const payload = (res.json as any).mock.calls[0][0];
      expect(payload.error).toContain('No configuration file exists');
      expect(mockRecordAuditEvent).toHaveBeenCalledWith({
        action: 'config-written',
        containerName: 'diagnostics',
        status: 'error',
        details: expect.stringContaining('no configuration file exists'),
      });
    });

    test('an invalid outcome refuses with 400 and the Joi-shaped errors, file untouched', async () => {
      mockWriteConfigurationSection.mockResolvedValue({
        kind: 'invalid',
        section: 'security',
        errors: [{ path: 'security.scanner', envKey: 'DD_SECURITY_SCANNER', message: 'bad' }],
      });
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler({ params: { section: 'security' }, body: { scanner: 'bogus' } }, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        errors: [{ path: 'security.scanner', envKey: 'DD_SECURITY_SCANNER', message: 'bad' }],
        code: 'bad-request',
      });
      expect(mockRecordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'error',
          details: expect.stringContaining('1 error(s)'),
        }),
      );
    });

    test('an env-sourced outcome refuses with 409 naming the offending keys, never their values', async () => {
      mockWriteConfigurationSection.mockResolvedValue({
        kind: 'env-sourced',
        section: 'notification',
        keys: ['DD_NOTIFICATION_DISCORD_MYHOOK_URL'],
      });
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler(
        {
          params: { section: 'notification' },
          body: { discord: { myhook: { url: 'https://new.example/hook' } } },
        },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(409);
      const payload = (res.json as any).mock.calls[0][0];
      expect(payload.error).toContain('DD_NOTIFICATION_DISCORD_MYHOOK_URL');
      expect(payload.error).not.toContain('https://new.example/hook');
      const auditCall = mockRecordAuditEvent.mock.calls[0][0];
      expect(auditCall.details).not.toContain('https://new.example/hook');
    });

    // The engine resolves the name (trimmed, lowercased) and runs every check
    // against that. The response and the audit entry name what it resolved, not
    // the spelling in the URL.
    describe('with the section spelled " AUTH " in the URL', () => {
      async function put(outcome: ConfigWriteOutcome) {
        mockWriteConfigurationSection.mockResolvedValue(outcome);
        configRouter.init();
        const res = createResponse();
        await getPutHandler('/:section')({ params: { section: ' AUTH ' }, body: {} }, res);
        return res;
      }

      test('a write names the section the engine wrote in the response and the audit entry', async () => {
        const res = await put(
          writtenOutcome({
            section: 'auth',
            changedKeys: ['DD_AUTH_BASIC_EVE_HASH', 'DD_AUTH_BASIC_EVE_USER'],
            restartRequired: true,
          }),
        );

        expect(mockWriteConfigurationSection).toHaveBeenCalledWith(' AUTH ', {});
        expect(res.status).toHaveBeenCalledWith(200);
        expect((res.json as any).mock.calls[0][0]).toMatchObject({
          section: 'auth',
          changedKeys: ['DD_AUTH_BASIC_EVE_HASH', 'DD_AUTH_BASIC_EVE_USER'],
          restartRequired: true,
        });
        expect(mockRecordAuditEvent).toHaveBeenCalledWith({
          action: 'config-written',
          containerName: 'diagnostics',
          status: 'info',
          details: 'Wrote configuration section "auth": 2 key(s) changed (restart required)',
        });
      });

      test.each([
        [
          { kind: 'no-file', section: 'auth' },
          409,
          'Wrote configuration section "auth": refused (no configuration file exists)',
          undefined,
        ],
        [
          {
            kind: 'invalid',
            section: 'auth',
            errors: [{ path: 'auth.basic', envKey: 'DD_AUTH_BASIC', message: 'bad' }],
          },
          400,
          'Wrote configuration section "auth": refused (1 error(s))',
          undefined,
        ],
        [
          { kind: 'env-sourced', section: 'auth', keys: ['DD_AUTH_BASIC_EVE_HASH'] },
          409,
          'Wrote configuration section "auth": refused (env-sourced keys: DD_AUTH_BASIC_EVE_HASH)',
          'Cannot write section "auth": the following keys are set by the environment and would not take effect: DD_AUTH_BASIC_EVE_HASH',
        ],
        [
          { kind: 'db-owned', section: 'settings' },
          409,
          'Wrote configuration section "settings": refused (DB-owned section)',
          'Section "settings" is managed through PATCH /api/v1/settings, not the configuration file.',
        ],
      ] as Array<[ConfigWriteOutcome, number, string, string | undefined]>)(
        'a refusal names the section the engine resolved: %j',
        async (outcome, status, details, error) => {
          const res = await put(outcome);

          expect(res.status).toHaveBeenCalledWith(status);
          expect(mockRecordAuditEvent).toHaveBeenCalledWith({
            action: 'config-written',
            containerName: 'diagnostics',
            status: 'error',
            details,
          });
          const payload = (res.json as any).mock.calls[0][0];
          expect(JSON.stringify(payload)).not.toContain(' AUTH ');
          if (error) {
            expect(payload).toStrictEqual({ error, code: 'conflict' });
          }
        },
      );
    });

    describe('from a session that signed in with a recovery code', () => {
      const newAccount = { basic: { eve: { user: 'eve', hash: 'argon2id$...' } } };

      async function put(section: string, principal: unknown, body: unknown = newAccount) {
        mockWriteConfigurationSection.mockResolvedValue(writtenOutcome());
        configRouter.init();
        const res = createResponse();
        await getPutHandler('/:section')({ params: { section }, body, principal }, res);
        return res;
      }

      // Every section, not only `auth`: `server` holds the webhook and metrics
      // credentials, `registry` and `agent` hold theirs, and a command action
      // runs whatever it is given. Names the engine would answer 400 or 409 for
      // are refused the same way, because the engine is never asked.
      test.each([
        ['auth'],
        ['AUTH'],
        [' Auth '],
        ['server'],
        ['notification'],
        ['registry'],
        ['agent'],
        ['action'],
        ['banana'],
        ['auth_basic_eve'],
        ['a-b'],
        ['settings'],
        [''],
      ])(
        'cannot write the %j section: 403 with the reason, nothing written or audited',
        async (section) => {
          const res = await put(section, RECOVERY_PRINCIPAL);

          expect(res.status).toHaveBeenCalledWith(403);
          expect(res.json).toHaveBeenCalledWith(RECOVERY_REFUSAL);
          expect(mockWriteConfigurationSection).not.toHaveBeenCalled();
          expect(mockRecordAuditEvent).not.toHaveBeenCalled();
        },
      );

      test('is refused before the section name or the body is read', async () => {
        configRouter.init();
        const res = createResponse();

        await getPutHandler('/:section')(unreadRequest(RECOVERY_PRINCIPAL), res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith(RECOVERY_REFUSAL);
        expect(mockWriteConfigurationSection).not.toHaveBeenCalled();
        expect(
          validateOpenApiJsonResponse({
            path: '/api/v1/config/{section}',
            method: 'put',
            statusCode: '403',
            payload: (res.json as any).mock.calls[0][0],
          }),
        ).toEqual({ valid: true, errors: [] });
      });

      test.each(OTHER_CALLERS)(
        'a caller that signed in with %s still writes a section',
        async (_name, principal) => {
          const res = await put('auth', principal);

          expect(mockWriteConfigurationSection).toHaveBeenCalledWith('auth', newAccount);
          expect(res.status).toHaveBeenCalledWith(200);
        },
      );
    });

    describe('from an API key', () => {
      const newAccount = { basic: { eve: { user: 'eve', hash: 'argon2id$...' } } };
      const ADMIN_KEY = { kind: 'api-key', username: 'ci', scopes: ['admin'] };
      const API_KEY_AUTH_REFUSAL = {
        error:
          'An API key cannot change the authentication configuration. Sign in with a user session and try again.',
        code: 'forbidden',
        details: { reason: 'api-key-auth-configuration' },
      };

      async function put(section: string, principal: unknown, body: unknown = newAccount) {
        mockWriteConfigurationSection.mockResolvedValue(writtenOutcome());
        configRouter.init();
        const res = createResponse();
        await getPutHandler('/:section')({ params: { section }, body, principal }, res);
        return res;
      }

      // The identity section, spelled every way the engine resolves to `auth`:
      // an admin key must not leave an account behind that outlives the key.
      test.each([['auth'], ['AUTH'], [' Auth '], ['\tauth\n']])(
        'cannot write the %j section: 403 with the reason, nothing written or audited',
        async (section) => {
          const res = await put(section, ADMIN_KEY);

          expect(res.status).toHaveBeenCalledWith(403);
          expect(res.json).toHaveBeenCalledWith(API_KEY_AUTH_REFUSAL);
          expect(mockWriteConfigurationSection).not.toHaveBeenCalled();
          expect(mockRecordAuditEvent).not.toHaveBeenCalled();
          expect(
            validateOpenApiJsonResponse({
              path: '/api/v1/config/{section}',
              method: 'put',
              statusCode: '403',
              payload: (res.json as any).mock.calls[0][0],
            }),
          ).toEqual({ valid: true, errors: [] });
        },
      );

      test('a key that holds every scope is refused as well', async () => {
        const res = await put('auth', {
          kind: 'api-key',
          username: 'ci',
          scopes: ['admin', 'api-keys:manage'],
        });

        expect(res.status).toHaveBeenCalledWith(403);
        expect(mockWriteConfigurationSection).not.toHaveBeenCalled();
      });

      test.each([['server'], ['notification'], ['registry'], ['watcher'], ['action']])(
        'still writes the %j section',
        async (section) => {
          const res = await put(section, ADMIN_KEY);

          expect(mockWriteConfigurationSection).toHaveBeenCalledWith(section, newAccount);
          expect(res.status).toHaveBeenCalledWith(200);
        },
      );

      const COMMAND_REFUSAL = {
        error:
          'An API key cannot write a command action, a scanner command or scanner arguments. Sign in with a user session and try again.',
        code: 'forbidden',
        details: { reason: 'api-key-command-configuration' },
      };

      // A command action runs `/bin/sh -c` with drydock's privileges, and a
      // scanner `command` is an exec path: either one lets a key rewrite
      // drydock.yml's auth section from the shell and keep a login after the key
      // is gone. The check reads the flattened env keys the writer would produce,
      // so every spelling that lands on one is refused.
      test.each([
        ['action', { command: { x: { cmd: 'id' } } }],
        ['ACTION', { Command: { x: { cmd: 'id' } } }],
        ['notification', { command: { x: { cmd: 'id' } } }],
        ['NOTIFICATION', { Command: { x: { cmd: 'id' } } }],
        [' notification ', { COMMAND: { x: { cmd: 'id' } } }],
        [' action ', { COMMAND: { x: { cmd: 'id' } } }],
        ['action', { command_x: { cmd: 'id' } }],
        ['action', { command: { x: { cmd: { _file: '/run/secrets/cmd' } } } }],
        ['action', { docker: { ok: {} }, command: { x: { cmd: 'id' } } }],
        ['security', { trivy: { command: '/tmp/evil' } }],
        ['security', { grype: { command: '/tmp/evil' } }],
        ['security', { cosign: { COMMAND: '/tmp/evil' } }],
        ['security', { syft: { command: '/tmp/evil' } }],
        ['security', { trivy_command: '/tmp/evil' }],
        ['security', { trivy: { args: '["-ftemplate","-o/etc/drydock.yml"]' } }],
        ['security', { trivy: { ARGS: '--template x' } }],
        ['security', { syft: { args: '["-o","x"]' } }],
        ['security', { grype: { args: '["-o","x"]' } }],
        ['security', { trivy_args: '--template x' }],
      ])(
        'cannot write %j with %j: 403 with the reason, nothing written or audited',
        async (section, body) => {
          const res = await put(section, ADMIN_KEY, body);

          expect(res.status).toHaveBeenCalledWith(403);
          expect(res.json).toHaveBeenCalledWith(COMMAND_REFUSAL);
          expect(mockWriteConfigurationSection).not.toHaveBeenCalled();
          expect(mockRecordAuditEvent).not.toHaveBeenCalled();
          expect(
            validateOpenApiJsonResponse({
              path: '/api/v1/config/{section}',
              method: 'put',
              statusCode: '403',
              payload: (res.json as any).mock.calls[0][0],
            }),
          ).toEqual({ valid: true, errors: [] });
        },
      );

      test.each([
        ['action', { docker: { local: { prune: 'true' } } }],
        ['security', { scanner: 'trivy', trivy: { timeout: 30000 } }],
        ['notification', { slack: { x: { token: 'abc' } } }],
        ['action', { dockercompose: { x: { file: '/c.yml' } } }],
      ])('still writes %j with %j', async (section, body) => {
        const res = await put(section, ADMIN_KEY, body);

        expect(mockWriteConfigurationSection).toHaveBeenCalledWith(section, body);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      test('a body that does not flatten is left to the engine to answer', async () => {
        const body = { command: ['not', 'a', 'mapping'] };
        await put('action', ADMIN_KEY, body);

        expect(mockWriteConfigurationSection).toHaveBeenCalledWith('action', body);
      });

      test('a user session can still write a command action', async () => {
        const body = { command: { x: { cmd: 'id' } } };
        const res = await put('action', { kind: 'session', username: 'scott' }, body);

        expect(mockWriteConfigurationSection).toHaveBeenCalledWith('action', body);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      test('names that are not the auth section are left to the engine', async () => {
        const res = await put('auth_basic_eve', ADMIN_KEY);

        expect(mockWriteConfigurationSection).toHaveBeenCalledWith('auth_basic_eve', newAccount);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      test('a recovery-code session is still refused with the recovery reason first', async () => {
        const res = await put('auth', RECOVERY_PRINCIPAL);

        expect(res.json).toHaveBeenCalledWith(RECOVERY_REFUSAL);
      });
    });

    test('a db-owned outcome refuses with 409 pointing at PATCH /api/v1/settings', async () => {
      mockWriteConfigurationSection.mockResolvedValue({ kind: 'db-owned', section: 'settings' });
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler({ params: { section: 'settings' }, body: { updateMode: 'auto' } }, res);

      expect(res.status).toHaveBeenCalledWith(409);
      const payload = (res.json as any).mock.calls[0][0];
      expect(payload.error).toContain('PATCH /api/v1/settings');
    });

    test('fails with a 500 when the write engine throws', async () => {
      mockWriteConfigurationSection.mockRejectedValue(new Error('boom'));
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler({ params: { section: 'notification' }, body: {} }, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to write the configuration section',
        code: 'internal-error',
      });
    });

    test.each(['EBUSY', 'EROFS', 'EACCES', 'EPERM'])(
      'names a read-only or busy configuration file (%s), logs it and audits it without leaking the path',
      async (code) => {
        mockWriteConfigurationSection.mockRejectedValue(
          Object.assign(new Error(`${code}: rename '/config/drydock.yml.tmp'`), { code }),
        );
        configRouter.init();
        const handler = getPutHandler('/:section');
        const res = createResponse();

        await handler({ params: { section: 'notification' }, body: {} }, res);

        expect(res.status).toHaveBeenCalledWith(500);
        const payload = (res.json as any).mock.calls[0][0];
        expect(payload.error).toContain('read-only or busy');
        expect(payload.error).toContain(code);
        expect(payload.error).not.toContain('/config');
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining(code));
        expect(mockRecordAuditEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'config-written',
            status: 'error',
            details: `Configuration write failed (${code})`,
          }),
        );
      },
    );

    test('logs and audits a generic write failure with the generic message', async () => {
      mockWriteConfigurationSection.mockRejectedValue(new Error('boom'));
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler({ params: { section: 'notification' }, body: {} }, res);

      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
      expect(mockRecordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'error', details: 'Configuration write failed' }),
      );
    });

    test('answers the generic message when the write engine rejects with a non-error', async () => {
      mockWriteConfigurationSection.mockRejectedValue('boom');
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler({ params: { section: 'notification' }, body: {} }, res);

      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to write the configuration section',
        code: 'internal-error',
      });
    });

    test('still answers 500 when the audit event cannot be recorded after a write failure', async () => {
      mockWriteConfigurationSection.mockRejectedValue(new Error('boom'));
      mockRecordAuditEvent.mockImplementation(() => {
        throw new Error('audit down');
      });
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler({ params: { section: 'notification' }, body: {} }, res);

      expect(res.status).toHaveBeenCalledWith(500);
      mockRecordAuditEvent.mockReset();
    });

    test('answers for a completed write when only the audit event cannot be recorded', async () => {
      mockWriteConfigurationSection.mockResolvedValue(writtenOutcome());
      mockRecordAuditEvent.mockImplementationOnce(() => {
        throw new Error('audit down');
      });
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler({ params: { section: 'notification' }, body: {} }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('audit down'));
    });

    test('a written response satisfies the OpenAPI contract', async () => {
      mockWriteConfigurationSection.mockResolvedValue(writtenOutcome());
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler(
        {
          params: { section: 'notification' },
          body: { discord: { myhook: { url: 'https://new.example/hook' } } },
        },
        res,
      );

      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/config/{section}',
        method: 'put',
        statusCode: '200',
        payload: (res.json as any).mock.calls[0][0],
      });
      expect(contractValidation.valid).toBe(true);
      expect(contractValidation.errors).toStrictEqual([]);
    });

    test('an invalid response satisfies the OpenAPI contract', async () => {
      mockWriteConfigurationSection.mockResolvedValue({
        kind: 'invalid',
        section: 'security',
        errors: [{ path: 'security.scanner', envKey: 'DD_SECURITY_SCANNER', message: 'bad' }],
      });
      configRouter.init();
      const handler = getPutHandler('/:section');
      const res = createResponse();

      await handler({ params: { section: 'security' }, body: { scanner: 'bogus' } }, res);

      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/config/{section}',
        method: 'put',
        statusCode: '400',
        payload: (res.json as any).mock.calls[0][0],
      });
      expect(contractValidation.valid).toBe(true);
      expect(contractValidation.errors).toStrictEqual([]);
    });
  });

  describe('anonymous access', () => {
    test.each(['auth', 'AUTH', 'server', 'banana', ''])(
      'cannot write the %j section: 403 with the reason, before the body is read, nothing written or audited',
      async (section) => {
        configRouter.init();
        const res = createResponse();

        await getPutHandler('/:section')(
          {
            principal: ANONYMOUS_PRINCIPAL,
            params: { section },
            get body(): never {
              throw new Error('the body was read');
            },
          },
          res,
        );

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith(ANONYMOUS_REFUSAL);
        expect(mockWriteConfigurationSection).not.toHaveBeenCalled();
        expect(mockRecordAuditEvent).not.toHaveBeenCalled();
        expect(
          validateOpenApiJsonResponse({
            path: '/api/v1/config/{section}',
            method: 'put',
            statusCode: '403',
            payload: (res.json as any).mock.calls[0][0],
          }),
        ).toEqual({ valid: true, errors: [] });
      },
    );

    test.each(['watchers', 'triggers', 'actions'] as const)(
      'cannot save through the %s editor: 403 with the reason, nothing written or audited',
      async (editor) => {
        configRouter.init();
        const res = createResponse();

        await getPatchHandler(`/editor/${editor}`)(unreadRequest(ANONYMOUS_PRINCIPAL), res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith(ANONYMOUS_REFUSAL);
        expect(mockWatcherEdits).not.toHaveBeenCalled();
        expect(mockTriggerEdits).not.toHaveBeenCalled();
        expect(mockActionEdits).not.toHaveBeenCalled();
        expect(mockRecordAuditEvent).not.toHaveBeenCalled();
      },
    );

    test('can still read the configuration', async () => {
      configRouter.init();
      const res = createResponse();

      await getHandler('/:section')(
        { params: { section: 'server' }, principal: ANONYMOUS_PRINCIPAL },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('the editors and the reads, from a session that signed in with a recovery code', () => {
    const EDITORS = [
      ['watchers', mockWatcherEdits, mockEditSnapshot],
      ['triggers', mockTriggerEdits, mockTriggerSnapshot],
      ['actions', mockActionEdits, mockActionSnapshot],
    ] as const;

    test.each(EDITORS)(
      'cannot save through the %s editor: 403 with the reason, before the body is read, nothing written or audited',
      async (editor, writer) => {
        configRouter.init();
        const res = createResponse();

        await getPatchHandler(`/editor/${editor}`)(unreadRequest(RECOVERY_PRINCIPAL), res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith(RECOVERY_REFUSAL);
        expect(writer).not.toHaveBeenCalled();
        expect(mockRecordAuditEvent).not.toHaveBeenCalled();
        expect(
          validateOpenApiJsonResponse({
            path: `/api/v1/config/editor/${editor}`,
            method: 'patch',
            statusCode: '403',
            payload: (res.json as any).mock.calls[0][0],
          }),
        ).toEqual({ valid: true, errors: [] });
      },
    );

    test.each(EDITORS)('can still open the %s editor', async (editor, _writer, reader) => {
      reader.mockResolvedValueOnce({ available: false });
      configRouter.init();
      const res = createResponse();

      await getHandler(`/editor/${editor}`)({ principal: RECOVERY_PRINCIPAL }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ available: false });
    });

    test.each(['/', '/:section'])('can still read the configuration: GET %s', async (route) => {
      configRouter.init();
      const res = createResponse();

      await getHandler(route)(
        { params: { section: 'server' }, principal: RECOVERY_PRINCIPAL },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(200);
    });

    describe.each(OTHER_CALLERS)('a caller that signed in with %s', (_name, principal) => {
      test.each(EDITORS)('still saves through the %s editor', async (editor, writer) => {
        writer.mockResolvedValueOnce({
          status: 200,
          saved: true,
          applied: true,
          changedKeys: [],
          restartRequired: [],
          errors: [],
        });
        configRouter.init();
        const res = createResponse();
        const body = { revision: 'r', changes: [] };

        await getPatchHandler(`/editor/${editor}`)({ body, principal }, res);

        expect(writer).toHaveBeenCalledWith(body);
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });
  });
});
