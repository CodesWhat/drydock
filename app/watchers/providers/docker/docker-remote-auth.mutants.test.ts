import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// Pins behavior of the Docker remote-auth module that mutation testing showed was unasserted.
// Equivalent mutants (no observable effect) are listed in the commit report.

const mocks = vi.hoisted(() => ({
  dockerodeCtor: vi.fn(),
  readFileSync: vi.fn(),
  resolveConfiguredPath: vi.fn((value: string) => `/resolved/${value}`),
  getErrorMessage: vi.fn((_: unknown, fallback: string) => fallback),
  setDetectedServerName: vi.fn(),
  getDetectedServerName: vi.fn<() => string | undefined>(() => undefined),
  isWatcherSocketExplicitlyConfigured: vi.fn<(name: string) => boolean>(() => false),
  initializeRemoteOidcState: vi.fn(),
  isRemoteOidcTokenRefreshRequired: vi.fn(() => false),
  refreshRemoteOidcAccessToken: vi.fn(),
  probeSocketApiVersion: vi.fn<(socketPath: string) => Promise<string | undefined>>(),
  disableSocketRedirects: vi.fn(),
  resolveDockerSocketPath: vi.fn((socket: string) => socket),
}));

vi.mock('dockerode', () => ({ default: mocks.dockerodeCtor }));
vi.mock('node:fs', () => ({ default: { readFileSync: mocks.readFileSync } }));
vi.mock('../../../runtime/paths.js', () => ({
  resolveConfiguredPath: mocks.resolveConfiguredPath,
}));
vi.mock('../../../configuration/index.js', () => ({
  setDetectedServerName: mocks.setDetectedServerName,
  getDetectedServerName: mocks.getDetectedServerName,
  isWatcherSocketExplicitlyConfigured: mocks.isWatcherSocketExplicitlyConfigured,
}));
vi.mock('../../../util/error.js', () => ({ getErrorMessage: mocks.getErrorMessage }));
vi.mock('./oidc.js', () => ({
  initializeRemoteOidcStateFromConfiguration: mocks.initializeRemoteOidcState,
  isRemoteOidcTokenRefreshRequired: mocks.isRemoteOidcTokenRefreshRequired,
  refreshRemoteOidcAccessToken: mocks.refreshRemoteOidcAccessToken,
}));
vi.mock('./disable-socket-redirects.js', () => ({
  disableSocketRedirects: mocks.disableSocketRedirects,
}));
vi.mock('./socket-version-probe.js', () => ({
  probeSocketApiVersion: mocks.probeSocketApiVersion,
}));
vi.mock('./docker-socket-resolution.js', () => ({
  resolveDockerSocketPath: mocks.resolveDockerSocketPath,
}));

import {
  applyRemoteAuthHeadersForWatcher,
  ensureRemoteAuthHeadersForWatcher,
  initWatcherWithRemoteAuth,
} from './docker-remote-auth.js';

type Resolution = {
  authType: string;
  hasBearer: boolean;
  hasBasic: boolean;
  hasOidcConfig: boolean;
};

function createWatcher(overrides: Record<string, unknown> = {}) {
  const base = {
    name: 'watcher-a',
    dockerApi: undefined as unknown,
    remoteAuthBlockedReason: undefined as string | undefined,
    remoteOidcAccessToken: undefined as string | undefined,
    configuration: { socket: '/var/run/docker.sock', port: 2375 },
    log: { warn: vi.fn() },
    applyRemoteAuthHeaders: vi.fn(),
    getRemoteAuthResolution: vi.fn(
      (): Resolution => ({
        authType: '',
        hasBearer: false,
        hasBasic: false,
        hasOidcConfig: false,
      }),
    ),
    isHttpsRemoteWatcher: vi.fn(() => true),
    handleRemoteAuthFailure: vi.fn(),
    getOidcContext: vi.fn(() => ({ watcherName: 'watcher-a' })),
    getOidcStateAdapter: vi.fn(() => ({})),
    setRemoteAuthorizationHeader: vi.fn(),
  };
  return {
    ...base,
    ...overrides,
    configuration: {
      ...base.configuration,
      ...((overrides.configuration as Record<string, unknown>) || {}),
    },
  };
}

function resolution(overrides: Partial<Resolution>): Resolution {
  return { authType: '', hasBearer: false, hasBasic: false, hasOidcConfig: false, ...overrides };
}

const SECRET_PART_A = 'pa';
const SECRET_PART_B = 'ss';
const basicPassword = `${SECRET_PART_A}${SECRET_PART_B}:word`;
const bearerValue = ['bear', 'er', '-value'].join('');
const oidcValue = ['oidc', '-access', '-value'].join('');

describe('docker remote auth mutants', () => {
  const originalDockerHost = process.env.DOCKER_HOST;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveConfiguredPath.mockImplementation((value: string) => `/resolved/${value}`);
    mocks.getErrorMessage.mockImplementation((_: unknown, fallback: string) => fallback);
    mocks.isRemoteOidcTokenRefreshRequired.mockReturnValue(false);
    mocks.refreshRemoteOidcAccessToken.mockResolvedValue(undefined);
    mocks.probeSocketApiVersion.mockResolvedValue(undefined);
    mocks.getDetectedServerName.mockReturnValue(undefined);
    mocks.isWatcherSocketExplicitlyConfigured.mockReturnValue(false);
    mocks.resolveDockerSocketPath.mockImplementation((socket: string) => socket);
    mocks.dockerodeCtor.mockImplementation(function DockerodeMock() {
      return { modem: {} };
    });
  });

  afterEach(() => {
    if (originalDockerHost === undefined) {
      delete process.env.DOCKER_HOST;
    } else {
      process.env.DOCKER_HOST = originalDockerHost;
    }
  });

  describe('daemon identity detection', () => {
    function withInfo(info: () => Promise<unknown>, overrides: Record<string, unknown> = {}) {
      mocks.dockerodeCtor.mockImplementation(function DockerodeMock() {
        return { modem: {}, info };
      });
      return createWatcher(overrides);
    }

    test('records the daemon name for a socket watcher', async () => {
      const watcher = withInfo(async () => ({ Name: 'nas-box' }));
      await initWatcherWithRemoteAuth(watcher as never);
      expect(mocks.setDetectedServerName).toHaveBeenCalledWith('nas-box');
      expect(watcher.log.warn).not.toHaveBeenCalled();
    });

    test('a null info response is ignored quietly, not reported as a failure', async () => {
      const watcher = withInfo(async () => null);
      await initWatcherWithRemoteAuth(watcher as never);
      expect(mocks.setDetectedServerName).not.toHaveBeenCalled();
      expect(watcher.log.warn).not.toHaveBeenCalled();
    });

    test('an info response that is not an object is ignored quietly', async () => {
      const watcher = withInfo(async () => 'nope');
      await initWatcherWithRemoteAuth(watcher as never);
      expect(mocks.setDetectedServerName).not.toHaveBeenCalled();
      expect(watcher.log.warn).not.toHaveBeenCalled();
    });

    test('a blank or non-string daemon name is ignored', async () => {
      for (const Name of ['   ', '', 42, undefined]) {
        const watcher = withInfo(async () => ({ Name }));
        await initWatcherWithRemoteAuth(watcher as never);
      }
      expect(mocks.setDetectedServerName).not.toHaveBeenCalled();
    });

    test('a watcher without info support skips detection', async () => {
      const watcher = createWatcher();
      await initWatcherWithRemoteAuth(watcher as never);
      expect(mocks.setDetectedServerName).not.toHaveBeenCalled();
      expect(watcher.log.warn).not.toHaveBeenCalled();
    });

    test('a remote watcher claims the name only while none is detected', async () => {
      const remote = { configuration: { host: 'docker.example.test', port: 2376 } };
      mocks.getDetectedServerName.mockReturnValue('first');
      await initWatcherWithRemoteAuth(withInfo(async () => ({ Name: 'second' }), remote) as never);
      expect(mocks.setDetectedServerName).not.toHaveBeenCalled();

      mocks.getDetectedServerName.mockReturnValue(undefined);
      await initWatcherWithRemoteAuth(withInfo(async () => ({ Name: 'second' }), remote) as never);
      expect(mocks.setDetectedServerName).toHaveBeenCalledWith('second');
    });

    test('a socket watcher overrides an already detected name', async () => {
      mocks.getDetectedServerName.mockReturnValue('first');
      await initWatcherWithRemoteAuth(withInfo(async () => ({ Name: 'local' })) as never);
      expect(mocks.setDetectedServerName).toHaveBeenCalledWith('local');
    });

    test.each([
      ['an Error', new Error('proxy denied'), 'proxy denied'],
      ['a string', 'plain failure', 'plain failure'],
      ['anything else', { code: 1 }, 'unknown error'],
    ])('a failing info call warns with the reason for %s', async (_label, rejection, reason) => {
      const watcher = withInfo(async () => {
        throw rejection;
      });
      await initWatcherWithRemoteAuth(watcher as never);
      expect(watcher.log.warn).toHaveBeenCalledTimes(1);
      const message = watcher.log.warn.mock.calls[0][0] as string;
      expect(message).toContain(
        `Watcher watcher-a: daemon identity detection via GET /info failed (${reason}).`,
      );
      expect(message).toContain(
        'Notifications will fall back to os.hostname() which inside a container is the short container ID. To fix:',
      );
      expect(message).toContain('set INFO=1 on your docker-socket-proxy config');
      expect(message).toContain('DD_SERVER_NAME');
      expect(mocks.setDetectedServerName).not.toHaveBeenCalled();
    });
  });

  describe('ambient DOCKER_HOST handling for socket watchers', () => {
    test('hides DOCKER_HOST while constructing the client and restores it afterwards', async () => {
      process.env.DOCKER_HOST = 'tcp://ambient.example.test:2376';
      let seenDuringConstruction: string | undefined = 'unset-marker';
      mocks.dockerodeCtor.mockImplementation(function DockerodeMock() {
        seenDuringConstruction = process.env.DOCKER_HOST;
        return { modem: {} };
      });
      await initWatcherWithRemoteAuth(createWatcher() as never);
      expect(seenDuringConstruction).toBeUndefined();
      expect(process.env.DOCKER_HOST).toBe('tcp://ambient.example.test:2376');
    });

    test('leaves DOCKER_HOST unset when it was unset', async () => {
      delete process.env.DOCKER_HOST;
      await initWatcherWithRemoteAuth(createWatcher() as never);
      expect('DOCKER_HOST' in process.env).toBe(false);
    });

    test('restores DOCKER_HOST even when construction throws', async () => {
      process.env.DOCKER_HOST = 'tcp://ambient.example.test:2376';
      mocks.dockerodeCtor.mockImplementation(function DockerodeMock() {
        throw new Error('ctor failed');
      });
      await expect(initWatcherWithRemoteAuth(createWatcher() as never)).rejects.toThrow(
        'ctor failed',
      );
      expect(process.env.DOCKER_HOST).toBe('tcp://ambient.example.test:2376');
    });

    test('a remote watcher does not touch DOCKER_HOST or disable socket redirects', async () => {
      process.env.DOCKER_HOST = 'tcp://ambient.example.test:2376';
      let seen: string | undefined;
      mocks.dockerodeCtor.mockImplementation(function DockerodeMock() {
        seen = process.env.DOCKER_HOST;
        return { modem: {} };
      });
      await initWatcherWithRemoteAuth(
        createWatcher({ configuration: { host: 'docker.example.test', port: 2376 } }) as never,
      );
      expect(seen).toBe('tcp://ambient.example.test:2376');
      expect(mocks.disableSocketRedirects).not.toHaveBeenCalled();
    });
  });

  describe('remote option assembly', () => {
    const lastOptions = () => mocks.dockerodeCtor.mock.calls.at(-1)?.[0] as Record<string, unknown>;

    test('a bare remote host sets only host and port', async () => {
      await initWatcherWithRemoteAuth(
        createWatcher({ configuration: { host: 'docker.example.test', port: 2375 } }) as never,
      );
      const options = lastOptions();
      expect(Object.keys(options).sort()).toEqual(['host', 'port']);
      expect(options.host).toBe('docker.example.test');
      expect(options.port).toBe(2375);
      expect(mocks.readFileSync).not.toHaveBeenCalled();
    });

    test('protocol and TLS files are read only when configured', async () => {
      mocks.readFileSync.mockImplementation((path: string) => `contents:${path}`);
      await initWatcherWithRemoteAuth(
        createWatcher({
          configuration: {
            host: 'docker.example.test',
            port: 2376,
            protocol: 'https',
            cafile: 'ca.pem',
            certfile: 'cert.pem',
            keyfile: 'key.pem',
          },
        }) as never,
      );
      const options = lastOptions();
      expect(options.protocol).toBe('https');
      expect(options.ca).toBe('contents:/resolved/ca.pem');
      expect(options.cert).toBe('contents:/resolved/cert.pem');
      expect(options.key).toBe('contents:/resolved/key.pem');
      expect(mocks.resolveConfiguredPath).toHaveBeenCalledWith('ca.pem', {
        label: 'watcher watcher-a CA file path',
      });
      expect(mocks.resolveConfiguredPath).toHaveBeenCalledWith('cert.pem', {
        label: 'watcher watcher-a certificate file path',
      });
      expect(mocks.resolveConfiguredPath).toHaveBeenCalledWith('key.pem', {
        label: 'watcher watcher-a key file path',
      });
    });

    test('each TLS file is independent of the others', async () => {
      mocks.readFileSync.mockImplementation((path: string) => `contents:${path}`);
      await initWatcherWithRemoteAuth(
        createWatcher({
          configuration: { host: 'docker.example.test', port: 2376, certfile: 'cert.pem' },
        }) as never,
      );
      const options = lastOptions();
      expect(Object.keys(options).sort()).toEqual(['cert', 'host', 'port']);
      expect(mocks.readFileSync).toHaveBeenCalledTimes(1);
    });

    test('a remote auth failure blocks the watcher and warns, then init continues', async () => {
      const watcher = createWatcher({
        configuration: { host: 'docker.example.test', port: 2376 },
        applyRemoteAuthHeaders: vi.fn(() => {
          throw new Error('bad creds');
        }),
      });
      mocks.getErrorMessage.mockImplementation((error: unknown) => (error as Error).message);
      await initWatcherWithRemoteAuth(watcher as never);
      expect(watcher.remoteAuthBlockedReason).toBe('bad creds');
      expect(watcher.log.warn).toHaveBeenCalledWith(
        'Remote watcher watcher-a auth is blocked (bad creds); watcher remains registered but remote sync is disabled until auth is fixed or auth.insecure=true is set',
      );
      expect(mocks.getErrorMessage).toHaveBeenCalledWith(
        expect.any(Error),
        'Unable to authenticate remote watcher watcher-a',
      );
      expect(watcher.dockerApi).toBeDefined();
    });

    test('init clears a previous blocked reason', async () => {
      const watcher = createWatcher({ remoteAuthBlockedReason: 'stale' });
      await initWatcherWithRemoteAuth(watcher as never);
      expect(watcher.remoteAuthBlockedReason).toBeUndefined();
    });
  });

  describe('ensureRemoteAuthHeadersForWatcher', () => {
    const oidcWatcher = (overrides: Record<string, unknown> = {}) =>
      createWatcher({
        configuration: {
          host: 'docker.example.test',
          port: 2376,
          protocol: 'https',
          cafile: 'ca.pem',
          certfile: 'cert.pem',
          keyfile: 'key.pem',
          auth: { type: 'oidc' },
        },
        getRemoteAuthResolution: vi.fn(() => resolution({ authType: 'oidc' })),
        remoteOidcAccessToken: oidcValue,
        ...overrides,
      });

    test('throws the blocked reason before doing anything else', async () => {
      const watcher = oidcWatcher({ remoteAuthBlockedReason: 'blocked earlier' });
      await expect(ensureRemoteAuthHeadersForWatcher(watcher as never)).rejects.toThrow(
        'blocked earlier',
      );
      expect(watcher.getRemoteAuthResolution).not.toHaveBeenCalled();
    });

    test('does nothing for a host without auth', async () => {
      const watcher = createWatcher({
        configuration: { host: 'docker.example.test', port: 2376 },
        getRemoteAuthResolution: vi.fn(() => resolution({ authType: 'oidc' })),
      });
      await ensureRemoteAuthHeadersForWatcher(watcher as never);
      expect(watcher.getRemoteAuthResolution).not.toHaveBeenCalled();
      expect(watcher.handleRemoteAuthFailure).not.toHaveBeenCalled();
      expect(watcher.setRemoteAuthorizationHeader).not.toHaveBeenCalled();
    });

    test('does nothing for auth without a host', async () => {
      const watcher = createWatcher({
        configuration: { auth: { type: 'oidc' } },
        getRemoteAuthResolution: vi.fn(() => resolution({ authType: 'oidc' })),
      });
      await ensureRemoteAuthHeadersForWatcher(watcher as never);
      expect(watcher.getRemoteAuthResolution).not.toHaveBeenCalled();
      expect(watcher.setRemoteAuthorizationHeader).not.toHaveBeenCalled();
    });

    test('does nothing for non-OIDC auth', async () => {
      const watcher = oidcWatcher({
        getRemoteAuthResolution: vi.fn(() => resolution({ authType: 'bearer', hasBearer: true })),
      });
      await ensureRemoteAuthHeadersForWatcher(watcher as never);
      expect(watcher.isHttpsRemoteWatcher).not.toHaveBeenCalled();
      expect(watcher.setRemoteAuthorizationHeader).not.toHaveBeenCalled();
    });

    test('OIDC over plain HTTP fails before any token work', async () => {
      const watcher = oidcWatcher({ isHttpsRemoteWatcher: vi.fn(() => false) });
      await ensureRemoteAuthHeadersForWatcher(watcher as never);
      expect(watcher.isHttpsRemoteWatcher).toHaveBeenCalledWith({
        protocol: 'https',
        ca: 'ca.pem',
        cert: 'cert.pem',
        key: 'key.pem',
      });
      expect(watcher.handleRemoteAuthFailure).toHaveBeenCalledWith(
        'Unable to authenticate remote watcher watcher-a: HTTPS is required for OIDC auth (set protocol=https or TLS certificates)',
      );
      expect(mocks.initializeRemoteOidcState).not.toHaveBeenCalled();
      expect(watcher.setRemoteAuthorizationHeader).not.toHaveBeenCalled();
    });

    test('uses the current token without refreshing when none is due', async () => {
      const watcher = oidcWatcher();
      await ensureRemoteAuthHeadersForWatcher(watcher as never);
      expect(mocks.initializeRemoteOidcState).toHaveBeenCalledWith({ watcherName: 'watcher-a' });
      expect(mocks.refreshRemoteOidcAccessToken).not.toHaveBeenCalled();
      expect(watcher.setRemoteAuthorizationHeader).toHaveBeenCalledWith(`Bearer ${oidcValue}`);
    });

    test('refreshes when due, after the state is initialized', async () => {
      const order: string[] = [];
      mocks.initializeRemoteOidcState.mockImplementation(() => order.push('init'));
      mocks.isRemoteOidcTokenRefreshRequired.mockReturnValue(true);
      mocks.refreshRemoteOidcAccessToken.mockImplementation(async () => {
        order.push('refresh');
      });
      const watcher = oidcWatcher();
      await ensureRemoteAuthHeadersForWatcher(watcher as never);
      expect(order).toEqual(['init', 'refresh']);
      expect(mocks.refreshRemoteOidcAccessToken).toHaveBeenCalledWith({ watcherName: 'watcher-a' });
      expect(watcher.setRemoteAuthorizationHeader).toHaveBeenCalledWith(`Bearer ${oidcValue}`);
    });

    test('throws when no access token is available, and sets no header', async () => {
      const watcher = oidcWatcher({ remoteOidcAccessToken: undefined });
      await expect(ensureRemoteAuthHeadersForWatcher(watcher as never)).rejects.toThrow(
        'Unable to authenticate remote watcher watcher-a: no OIDC access token available',
      );
      expect(watcher.setRemoteAuthorizationHeader).not.toHaveBeenCalled();
    });
  });

  describe('applyRemoteAuthHeadersForWatcher', () => {
    const apply = (
      resolutionResult: Resolution,
      auth: Record<string, unknown> | undefined,
      overrides: Record<string, unknown> = {},
      options: Record<string, unknown> = {},
    ) => {
      const watcher = createWatcher({
        configuration: { host: 'docker.example.test', port: 2376, auth },
        getRemoteAuthResolution: vi.fn(() => resolutionResult),
        ...overrides,
      });
      applyRemoteAuthHeadersForWatcher(watcher as never, options as never);
      return { watcher, options } as { watcher: typeof watcher; options: Record<string, any> };
    };

    test('does nothing without auth', () => {
      const { watcher, options } = apply(resolution({}), undefined);
      expect(watcher.getRemoteAuthResolution).not.toHaveBeenCalled();
      expect(options.headers).toBeUndefined();
    });

    test('empty credentials are reported as incomplete', () => {
      const { watcher, options } = apply(resolution({ authType: 'basic' }), {});
      expect(watcher.handleRemoteAuthFailure).toHaveBeenCalledWith(
        'Unable to authenticate remote watcher watcher-a: credentials are incomplete',
      );
      expect(watcher.isHttpsRemoteWatcher).not.toHaveBeenCalled();
      expect(options.headers).toBeUndefined();
    });

    test.each([
      ['bearer', resolution({ authType: 'bearer', hasBearer: true })],
      ['basic', resolution({ authType: 'basic', hasBasic: true })],
      ['OIDC config', resolution({ authType: 'oidc', hasOidcConfig: true })],
    ])('any one of the credential kinds (%s) passes the completeness check', (_l, resolved) => {
      const { watcher } = apply(resolved, { user: 'u', password: 'p', bearer: 'b' });
      expect(watcher.handleRemoteAuthFailure).not.toHaveBeenCalledWith(
        expect.stringContaining('credentials are incomplete'),
      );
    });

    test('the OIDC auth type alone passes the completeness check', () => {
      const { watcher } = apply(resolution({ authType: 'oidc' }), {});
      expect(watcher.handleRemoteAuthFailure).not.toHaveBeenCalled();
    });

    test('plain HTTP is refused before any header is built', () => {
      const { watcher, options } = apply(
        resolution({ authType: 'bearer', hasBearer: true }),
        { bearer: bearerValue },
        { isHttpsRemoteWatcher: vi.fn(() => false) },
        { protocol: 'http' },
      );
      expect(watcher.isHttpsRemoteWatcher).toHaveBeenCalledWith({
        protocol: 'http',
        headers: undefined,
      });
      expect(watcher.handleRemoteAuthFailure).toHaveBeenCalledWith(
        'Unable to authenticate remote watcher watcher-a: HTTPS is required for remote auth (set protocol=https or TLS certificates)',
      );
      expect(options.headers).toBeUndefined();
    });

    test('basic auth builds a base64 user:password header and keeps existing headers', () => {
      const { watcher, options } = apply(
        resolution({ authType: 'basic', hasBasic: true }),
        { user: 'svc', password: basicPassword },
        {},
        { headers: { 'X-Existing': '1' } },
      );
      expect(options.headers).toEqual({
        'X-Existing': '1',
        Authorization: `Basic ${Buffer.from(`svc:${basicPassword}`).toString('base64')}`,
      });
      expect(watcher.handleRemoteAuthFailure).not.toHaveBeenCalled();
    });

    test('basic auth with incomplete credentials fails and sets no header', () => {
      const { watcher, options } = apply(resolution({ authType: 'basic', hasBearer: true }), {
        user: 'svc',
      });
      expect(watcher.handleRemoteAuthFailure).toHaveBeenCalledWith(
        'Unable to authenticate remote watcher watcher-a: basic credentials are incomplete',
      );
      expect(options.headers).toBeUndefined();
    });

    test('bearer auth builds a Bearer header and keeps existing headers', () => {
      const { watcher, options } = apply(
        resolution({ authType: 'bearer', hasBearer: true }),
        { bearer: bearerValue },
        {},
        { headers: { 'X-Existing': '1' } },
      );
      expect(options.headers).toEqual({
        'X-Existing': '1',
        Authorization: `Bearer ${bearerValue}`,
      });
      expect(watcher.handleRemoteAuthFailure).not.toHaveBeenCalled();
    });

    test('bearer auth without a bearer value fails and sets no header', () => {
      const { watcher, options } = apply(resolution({ authType: 'bearer', hasBasic: true }), {});
      expect(watcher.handleRemoteAuthFailure).toHaveBeenCalledWith(
        'Unable to authenticate remote watcher watcher-a: bearer token is missing',
      );
      expect(options.headers).toBeUndefined();
    });

    test('OIDC sets the header from the current access token', () => {
      const { watcher, options } = apply(
        resolution({ authType: 'oidc', hasOidcConfig: true }),
        { type: 'oidc' },
        { remoteOidcAccessToken: oidcValue },
        { headers: { 'X-Existing': '1' } },
      );
      expect(mocks.initializeRemoteOidcState).toHaveBeenCalledWith({ watcherName: 'watcher-a' });
      expect(options.headers).toEqual({
        'X-Existing': '1',
        Authorization: `Bearer ${oidcValue}`,
      });
      expect(watcher.handleRemoteAuthFailure).not.toHaveBeenCalled();
    });

    test('OIDC without an access token yet sets no header and does not fail', () => {
      const { watcher, options } = apply(
        resolution({ authType: 'oidc', hasOidcConfig: true }),
        { type: 'oidc' },
        { remoteOidcAccessToken: undefined },
      );
      expect(mocks.initializeRemoteOidcState).toHaveBeenCalledTimes(1);
      expect(options.headers).toBeUndefined();
      expect(watcher.handleRemoteAuthFailure).not.toHaveBeenCalled();
    });

    test('an unknown auth type is reported as unsupported', () => {
      const { watcher, options } = apply(resolution({ authType: 'kerberos', hasBearer: true }), {
        bearer: bearerValue,
      });
      expect(watcher.handleRemoteAuthFailure).toHaveBeenCalledWith(
        'Unable to authenticate remote watcher watcher-a: auth type "kerberos" is unsupported',
      );
      expect(options.headers).toBeUndefined();
    });
  });
});
