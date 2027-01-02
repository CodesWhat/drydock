/**
 * What a caller of the configuration API sees, over a loopback listener with the
 * real router, limiters, key flattening and redaction. The editors, the reload
 * and the section writer are replaced so that each outcome can be forced, and the
 * audit store so that its entries can be read.
 */
import http from 'node:http';
import express from 'express';
import { configFileSources, ddEnvVars } from '../configuration/index.js';
import * as configRouter from './config.js';
import type { PrincipalCarrier } from './principal.js';

const { audit, reload, write, editor } = vi.hoisted(() => ({
  audit: vi.fn(),
  reload: vi.fn(),
  write: vi.fn(),
  editor: {
    getWatcherEditSnapshot: vi.fn(),
    getNotificationTriggerEditSnapshot: vi.fn(),
    getActionEditSnapshot: vi.fn(),
    writeWatcherEdits: vi.fn(),
    writeNotificationTriggerEdits: vi.fn(),
    writeActionEdits: vi.fn(),
  },
}));
vi.mock('./audit-events.js', () => ({ recordAuditEvent: audit }));
vi.mock('../configuration/file/reload.js', () => ({ reloadConfiguration: reload }));
vi.mock('../configuration/file/write.js', () => ({ writeConfigurationSection: write }));
vi.mock('../configuration/file/editor.js', () => editor);

const EDITORS = [
  {
    route: 'watchers',
    label: 'watcher configuration editor',
    read: editor.getWatcherEditSnapshot,
    save: editor.writeWatcherEdits,
    edit: 'Watcher configuration',
    failure: 'Unable to save watcher configuration',
  },
  {
    route: 'triggers',
    label: 'notification policy editor',
    read: editor.getNotificationTriggerEditSnapshot,
    save: editor.writeNotificationTriggerEdits,
    edit: 'Notification policy',
    failure: 'Unable to save notification policy configuration',
  },
  {
    route: 'actions',
    label: 'action policy editor',
    read: editor.getActionEditSnapshot,
    save: editor.writeActionEdits,
    edit: 'Action policy',
    failure: 'Unable to save action policy configuration',
  },
];

function auditEntry(action: string, status: 'info' | 'error', details: string) {
  return { action, containerName: 'diagnostics', status, details };
}

describe('configuration API responses', () => {
  let server: http.Server;
  let baseUrl: string;
  let envSnapshot: Record<string, string | undefined>;
  let sourcesSnapshot: Record<string, string>;
  // Each limiter is keyed by client address, so a request gets an address of its
  // own unless a test is counting against one.
  let addressSerial = 0;

  beforeAll(async () => {
    const app = express();
    app.set('trust proxy', true);
    app.use(express.json());
    app.use((req, _res, next) => {
      if (req.get('X-Test-Principal') === 'admin-key') {
        (req as PrincipalCarrier).principal = {
          kind: 'api-key',
          scopes: ['admin'],
        } as unknown as PrincipalCarrier['principal'];
      }
      next();
    });
    app.use('/api/v1/config', configRouter.init());
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback listener');
    baseUrl = `http://127.0.0.1:${address.port}/api/v1/config`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    vi.resetAllMocks();
    envSnapshot = { ...ddEnvVars };
    sourcesSnapshot = { ...configFileSources };
    for (const key of Object.keys(ddEnvVars)) delete ddEnvVars[key];
  });

  afterEach(() => {
    for (const key of Object.keys(ddEnvVars)) delete ddEnvVars[key];
    Object.assign(ddEnvVars, envSnapshot);
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    Object.assign(configFileSources, sourcesSnapshot);
  });

  function request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    addressSerial += 1;
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': `10.0.${addressSerial >> 8}.${addressSerial & 255}`,
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function send(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) {
    const response = await request(method, path, body, headers);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  function putAsApiKey(section: string, body: unknown) {
    return send('PUT', `/${section}`, body, { 'X-Test-Principal': 'admin-key' });
  }

  function written(section: string) {
    return {
      kind: 'written',
      section,
      changedKeys: [],
      restartRequired: false,
      reload: { applied: true, diff: { changed: [], reload: [], restart: [] } },
    };
  }

  describe('an API key writing a section', () => {
    test.each([
      ['action', { command: 'id' }],
      ['notification', { command: 'id' }],
      ['action', { command: { backup: { cmd: 'id' } } }],
      ['notification', { command: { backup: { cmd: 'id' } } }],
      ['action', { Command_backup: { cmd: 'id' } }],
      ['security', { command: '/tmp/scanner' }],
      ['security', { trivy: { command: '/tmp/scanner' } }],
      ['security', { args: '-o /tmp/out' }],
      ['security', { trivy: { args: '-o /tmp/out' } }],
      ['security', { trivy: { args: { _file: '/run/secrets/args' } } }],
    ])('is refused for %s %j, which would run or steer a program', async (section, body) => {
      const response = await putAsApiKey(section, body);

      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({
        details: { reason: 'api-key-command-configuration' },
      });
      expect(write).not.toHaveBeenCalled();
    });

    test.each([
      ['notification', { discord: { hook: { dd_action_command: 'x' } } }],
      ['server', { dd_security_command: 'x' }],
      ['server', { dd_security_args: 'x' }],
    ])('is allowed for %s %j, which only has the text later in the name', async (section, body) => {
      write.mockResolvedValue(written(section));

      const response = await putAsApiKey(section, body);

      expect(response.status).toBe(200);
      expect(write).toHaveBeenCalledWith(section, body);
    });
  });

  describe('the effective configuration', () => {
    test('nests by lowercased name and ignores empty segments', async () => {
      Object.assign(ddEnvVars, {
        DD_SERVER__TLS_ENABLED: 'true',
        DD_STORE_: 'no-setting-name',
        DD__LOG_LEVEL: 'debug',
      });

      const response = await send('GET', '/');

      expect(response.body.sections).toStrictEqual({
        server: { tls: { enabled: 'true' } },
        log: { level: 'debug' },
      });
    });

    test('redacts a sensitive setting whose variable name is written in mixed case', async () => {
      ddEnvVars.DD_SERVER_PaT = 'mixed-case-sentinel';

      const response = await send('GET', '/');

      expect(response.body.sections).toStrictEqual({ server: { pat: '[REDACTED]' } });
    });

    test('redacts a webhook address whatever the case of its variable name', async () => {
      ddEnvVars.DD_NOTIFICATION_DISCORD_A_URL = 'https://example.com/a-sentinel';
      ddEnvVars.DD_NOTIFICATION_DISCORD_B_Url = 'https://example.com/b-sentinel';

      const response = await send('GET', '/');

      expect(response.body.sections.notification).toStrictEqual({
        discord: { a: { url: '[REDACTED]' }, b: { url: '[REDACTED]' } },
      });
    });
  });

  test('a reload audits every count it applied', async () => {
    const entries = (count: number) => Array.from({ length: count }, (_, index) => `${index}`);
    reload.mockResolvedValue({
      applied: true,
      errors: [],
      reconcile: {
        added: entries(1),
        changed: entries(2),
        removed: entries(3),
        unchanged: entries(4),
        errors: entries(5),
      },
      orphanedRules: entries(6),
    });

    await send('POST', '/reload');

    expect(audit.mock.calls).toStrictEqual([
      [
        auditEntry(
          'config-reloaded',
          'info',
          'Reloaded configuration: applied (added 1, changed 2, removed 3, unchanged 4, ' +
            'errors 5, orphaned notification rule references 6)',
        ),
      ],
    ]);
  });

  describe('a refused or failed section write', () => {
    test('lists every environment-owned key, in the response and the audit entry', async () => {
      write.mockResolvedValue({
        kind: 'env-sourced',
        section: 'server',
        keys: ['DD_SERVER_PORT', 'DD_SERVER_FEATURE_DELETE'],
      });

      const response = await send('PUT', '/server', { port: 1 });

      expect(response.status).toBe(409);
      expect(response.body.error).toBe(
        'Cannot write section "server": the following keys are set by the environment and would ' +
          'not take effect: DD_SERVER_PORT, DD_SERVER_FEATURE_DELETE',
      );
      expect(audit).toHaveBeenCalledWith(
        auditEntry(
          'config-written',
          'error',
          'Wrote configuration section "server": refused ' +
            '(env-sourced keys: DD_SERVER_PORT, DD_SERVER_FEATURE_DELETE)',
        ),
      );
    });

    test('says where to mount a configuration file when there is none', async () => {
      write.mockResolvedValue({ kind: 'no-file', section: 'server' });

      const response = await send('PUT', '/server', { port: 1 });

      expect(response.status).toBe(409);
      expect(response.body.error).toBe(
        'No configuration file exists to write to. Mount one at /config/drydock.yml ' +
          '(or wherever DD_CONFIG_FILE points) before writing a section through this endpoint.',
      );
    });

    test.each([
      [
        'another system error code',
        Object.assign(new Error('gone /private/path'), { code: 'ENOENT' }),
      ],
      ['an error without a code', new Error('broke at /private/path')],
    ])('gives the generic message with no code or path for %s', async (_label, error) => {
      write.mockRejectedValue(error);

      const response = await send('PUT', '/server', { port: 1 });

      expect(response.status).toBe(500);
      expect(response.body).toStrictEqual({
        error: 'Unable to write the configuration section',
        code: 'internal-error',
      });
      expect(audit.mock.calls).toStrictEqual([
        [auditEntry('config-written', 'error', 'Configuration write failed')],
      ]);
    });
  });

  describe.each(EDITORS)('the $route editor', ({ route, label, read, save, edit, failure }) => {
    const path = `/editor/${route}`;
    const outcome = () => ({
      status: 200,
      saved: true,
      applied: false,
      changedKeys: ['DD_FIRST', 'DD_SECOND'],
      errors: [] as unknown[],
    });
    const details = `${edit} edit: saved=true, applied=false; changed keys: DD_FIRST, DD_SECOND`;

    test('audits a read under its own name', async () => {
      read.mockResolvedValue({ revision: route });

      const response = await send('GET', path);

      expect(response).toStrictEqual({ status: 200, body: { revision: route } });
      expect(audit.mock.calls).toStrictEqual([
        [auditEntry('config-read', 'info', `Read the ${label}`)],
      ]);
    });

    test('names itself when the read fails', async () => {
      read.mockRejectedValue(new Error('unreadable'));

      const response = await send('GET', path);

      expect(response.status).toBe(500);
      expect(response.body.error).toBe(`Unable to read the ${label}`);
    });

    test('audits an edit with every changed key', async () => {
      save.mockResolvedValue(outcome());

      const response = await send('PATCH', path, {});

      expect(response.status).toBe(200);
      expect(response.body).not.toHaveProperty('code');
      expect(audit.mock.calls).toStrictEqual([[auditEntry('config-written', 'error', details)]]);
    });

    test('tells the caller when the outcome could not be audited', async () => {
      save.mockResolvedValue(outcome());
      audit.mockImplementation(() => {
        throw new Error('audit store down');
      });

      const response = await send('PATCH', path, {});

      expect(response.status).toBe(200);
      expect(response.body.errors).toStrictEqual([
        {
          path: 'document',
          envKey: 'DD_CONFIG_FILE',
          message: 'Configuration outcome could not be audited',
        },
      ]);
    });

    test('adds an error code to a 400 outcome', async () => {
      save.mockResolvedValue({ ...outcome(), status: 400, saved: false });

      const response = await send('PATCH', path, {});

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('bad-request');
    });

    test('names itself when the save throws', async () => {
      save.mockRejectedValue(new Error('broke'));

      const response = await send('PATCH', path, {});

      expect(response.status).toBe(500);
      expect(response.body.error).toBe(failure);
    });
  });

  test.each([
    ['read', 'GET', '/', 'Config read rate limit exceeded. Max 5 per 60 seconds.'],
    ['validate', 'POST', '/validate', 'Config validate rate limit exceeded. Max 5 per 60 seconds.'],
    ['reload', 'POST', '/reload', 'Config reload rate limit exceeded. Max 5 per 60 seconds.'],
    ['write', 'PUT', '/server', 'Config write rate limit exceeded. Max 5 per 60 seconds.'],
  ])(
    'the %s limiter refuses the sixth call in a minute and sends standard headers only',
    async (_name, method, path, message) => {
      const headers = { 'X-Forwarded-For': '192.0.2.1' };
      const body = method === 'GET' ? undefined : {};
      reload.mockResolvedValue({ applied: false, errors: [] });
      write.mockResolvedValue({ kind: 'no-file', section: 'server' });

      const allowed: number[] = [];
      for (let call = 0; call < 5; call += 1) {
        const response = await request(method, path, body, headers);
        allowed.push(response.status);
        await response.text();
      }
      const limited = await request(method, path, body, headers);

      expect(allowed).not.toContain(429);
      expect(limited.status).toBe(429);
      expect(limited.headers.get('content-type')).toMatch(/^application\/json/);
      expect(await limited.json()).toEqual({ error: message, code: 'rate-limited' });
      expect(limited.headers.get('ratelimit-limit')).toBe('5');
      expect(limited.headers.get('x-ratelimit-limit')).toBeNull();
    },
  );
});
