import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ClientSecretPost, Configuration } from 'openid-client';
import { OIDC_DEFAULT_ROLE_VALUES } from './role-mapping.js';

const { mockRateLimit, mockUndiciFetch, mockEnforceSessionLimit } = vi.hoisted(() => ({
  mockRateLimit: vi.fn(() => 'rate-limit-middleware'),
  mockUndiciFetch: vi.fn(),
  mockEnforceSessionLimit: vi.fn(),
}));

vi.mock('express-rate-limit', () => ({ default: mockRateLimit }));
vi.mock('../../../prometheus/auth.js', () => ({
  recordAuthLogin: vi.fn(),
  observeAuthLoginDuration: vi.fn(),
}));
vi.mock('../../../util/session-limit.js', () => ({
  enforceConcurrentSessionLimit: mockEnforceSessionLimit,
}));
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, fetch: mockUndiciFetch };
});

import Oidc from './Oidc.js';

const baseConfiguration = {
  clientid: 'client-id-value',
  clientsecret: 'x'.repeat(24),
  discovery: 'https://idp/.well-known/openid-configuration',
  redirect: false,
  timeout: 5000,
};

function createRes() {
  return {
    json: vi.fn(),
    status: vi.fn().mockReturnThis(),
    send: vi.fn(),
    redirect: vi.fn(),
  };
}

function createReq(overrides = {}) {
  return { protocol: 'https', hostname: 'dd.example.com', ...overrides };
}

function getUndiciAgentOptions(dispatcher: unknown): Record<string, any> | undefined {
  if (!dispatcher || typeof dispatcher !== 'object') {
    return undefined;
  }
  const optionsSymbol = Object.getOwnPropertySymbols(dispatcher).find(
    (symbol) => symbol.description === 'options',
  );
  return optionsSymbol ? (dispatcher as Record<symbol, any>)[optionsSymbol] : undefined;
}

/** A session double that behaves like express-session: regenerate drops every stored key. */
function createSession(initial: Record<string, unknown> = {}) {
  const session: Record<string, any> = {
    ...initial,
    save: vi.fn((cb: (error?: unknown) => void) => cb()),
    regenerate: vi.fn(function (this: Record<string, any>, cb: (error?: unknown) => void) {
      for (const key of Object.keys(this)) {
        if (typeof this[key] !== 'function') {
          delete this[key];
        }
      }
      cb();
    }),
  };
  return session;
}

const STATE_A = 'state-aaaa-0001';
const STATE_B = 'state-bbbb-0002';

function pendingFor(...states: string[]) {
  return Object.fromEntries(
    states.map((state) => [
      state,
      { state, codeVerifier: `verifier-${state}`, createdAt: Date.now() },
    ]),
  );
}

let oidc: any;
let openidClientMock: any;

beforeEach(() => {
  vi.resetAllMocks();
  mockRateLimit.mockReturnValue('rate-limit-middleware');
  oidc = new Oidc();
  oidc.configuration = { ...baseConfiguration };
  openidClientMock = {
    randomPKCECodeVerifier: vi.fn().mockReturnValue('fresh-code-verifier'),
    calculatePKCECodeChallenge: vi.fn().mockResolvedValue('code-challenge'),
    buildAuthorizationUrl: vi.fn().mockReturnValue(new URL('https://idp/auth')),
    authorizationCodeGrant: vi.fn(),
    fetchUserInfo: vi.fn(),
    skipSubjectCheck: Symbol('skip-subject-check'),
    ClientSecretPost: vi.fn(),
    customFetch: Symbol('customFetch'),
    discovery: vi.fn(),
    buildEndSessionUrl: vi.fn(),
  };
  oidc.openidClient = openidClientMock;
  oidc.client = new Configuration(
    { issuer: 'https://idp.example.com', authorization_endpoint: 'https://idp/auth' },
    'dd-client',
    'y'.repeat(24),
    ClientSecretPost('y'.repeat(24)),
  );
  oidc.name = '';
  oidc.log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('error message redaction', () => {
  async function redacted(message: string) {
    oidc.log.warn.mockClear();
    oidc.verifyBearerAccessToken = vi.fn().mockRejectedValue(new Error(message));
    await oidc.verify('opaque-bearer-value', vi.fn());
    const logged = oidc.log.warn.mock.calls[0][0] as string;
    const prefix = 'Error when validating the user access token (';
    expect(logged.startsWith(prefix)).toBe(true);
    return logged.slice(prefix.length, -1);
  }

  test('redacts private IPv4 addresses in all three ranges, with and without a port', async () => {
    expect(
      await redacted(
        'connect 10.123.145.167:8443 refused; 10.123.145.167 ok; 172.31.200.201:65535 x; 172.16.200.201 w; 192.168.100.200:8080 y; 192.168.100.200 z',
      ),
    ).toBe(
      'connect [internal-addr] refused; [internal-addr] ok; [internal-addr] x; [internal-addr] w; [internal-addr] y; [internal-addr] z',
    );
  });

  test('leaves public addresses alone', async () => {
    expect(await redacted('connect 8.8.8.8:443 and 172.32.1.1 and 11.1.2.3')).toBe(
      'connect 8.8.8.8:443 and 172.32.1.1 and 11.1.2.3',
    );
  });

  test('redacts bearer credentials whatever the spacing and padding', async () => {
    expect(await redacted('Bearer   abc.def-ghi== end')).toBe('Bearer [REDACTED] end');
    expect(await redacted('Authorization: Bearer abc.def-ghi end')).toBe(
      'Authorization: Bearer [REDACTED] end',
    );
    expect(await redacted('bearer a1b2c3d4e5f6')).toBe('Bearer [REDACTED]');
  });

  test('redacts absolute paths with any number and length of segments', async () => {
    expect(await redacted('/var/lib/drydock/secret.json missing')).toBe('[path] missing');
    expect(await redacted('open /var/lib/drydock/secret.json failed')).toBe('open [path] failed');
    expect(await redacted('open /a/b/c/d/e f')).toBe('open [path] f');
    expect(await redacted('open /etc/ssl/certs/ca.pem and /opt/dd/cfg now')).toBe(
      'open [path] and [path] now',
    );
  });

  test('a path segment glued to a word is not an absolute path', async () => {
    expect(await redacted('see https://host.example/docs/page for details')).toBe(
      'see https://host.example/docs/page for details',
    );
  });

  test.each([
    ['http', 'http://[::1 oops'],
    ['https', 'https://[::1 oops'],
    ['uppercase scheme', 'HTTPS://[::1 oops'],
  ])('replaces an unparseable %s URL as a whole', async (_label, message) => {
    expect(await redacted(message)).toBe('[unparseable URL] oops');
  });

  test('keeps secrets out of URLs and assignments in the message', async () => {
    const message = await redacted(
      'GET https://idp.local/cb?code=abc123xyz&state=statevalue99&foo=1 and client_secret=hunter2value',
    );
    for (const secret of ['abc123xyz', 'statevalue99', 'hunter2value']) {
      expect(message).not.toContain(secret);
    }
    expect(message).toContain('foo=1');
  });
});

describe('bearer header handling', () => {
  beforeEach(() => {
    oidc.configuration = { ...baseConfiguration, bearer: true };
  });

  test.each([
    ['text before the scheme', 'Token Bearer abcdef'],
    ['a second token after the credential', 'Bearer abcdef ghijkl'],
    ['no credential', 'Bearer'],
    ['a different scheme', 'Basic abcdef'],
  ])('%s is not a bearer credential', async (_label, header) => {
    oidc.verify = vi.fn();
    await expect(oidc.authenticateBearer({ headers: { authorization: header } })).resolves.toBe(
      undefined,
    );
    expect(oidc.verify).not.toHaveBeenCalled();
  });

  test('extra spaces after the scheme still yield the credential', async () => {
    oidc.verify = vi.fn((_token: string, done: any) => done(null, { username: 'u' }));
    await oidc.authenticateBearer({ headers: { authorization: 'Bearer    abcdef' } });
    expect(oidc.verify).toHaveBeenCalledWith('abcdef', expect.any(Function));
  });

  test('uses the first of several Authorization header values', async () => {
    oidc.verify = vi.fn((_token: string, done: any) => done(null, { username: 'u' }));
    await oidc.authenticateBearer({
      headers: { authorization: ['Bearer first1', 'Bearer other'] },
    });
    expect(oidc.verify).toHaveBeenCalledWith('first1', expect.any(Function));
  });

  test('a validated token becomes an OIDC principal that carries a role only when one was resolved', async () => {
    oidc.verify = vi.fn((_token: string, done: any) => done(null, { username: 'plain' }));
    const plain = await oidc.authenticateBearer({ headers: { authorization: 'Bearer abcdef' } });
    expect(plain).toStrictEqual({ kind: 'oidc', username: 'plain' });

    oidc.verify = vi.fn((_token: string, done: any) =>
      done(null, { username: 'ranked', role: 'operator' }),
    );
    const ranked = await oidc.authenticateBearer({ headers: { authorization: 'Bearer abcdef' } });
    expect(ranked).toStrictEqual({ kind: 'oidc', username: 'ranked', role: 'operator' });
  });

  test('a rejected or empty verification resolves to no principal', async () => {
    oidc.verify = vi.fn((_token: string, done: any) => done(null, false));
    await expect(
      oidc.authenticateBearer({ headers: { authorization: 'Bearer abcdef' } }),
    ).resolves.toBeUndefined();
    oidc.verify = vi.fn((_token: string, done: any) => done(new Error('boom')));
    await expect(
      oidc.authenticateBearer({ headers: { authorization: 'Bearer abcdef' } }),
    ).resolves.toBeUndefined();
  });

  test('warns that bearer auth is disabled at most once per five minutes', async () => {
    oidc.configuration = { ...baseConfiguration, bearer: false };
    oidc.name = 'main';
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-03-01T00:00:00.000Z'));
    const disabledWarnings = () =>
      oidc.log.warn.mock.calls.filter(([message]: [string]) =>
        message.includes('bearer authentication is disabled'),
      );
    const request = { headers: { authorization: 'Bearer abcdef' } };

    await oidc.authenticateBearer(request);
    expect(disabledWarnings()).toHaveLength(1);
    expect(disabledWarnings()[0][0]).toContain('DD_AUTH_OIDC_MAIN_BEARER=true');

    vi.setSystemTime(Date.parse('2026-03-01T00:00:01.000Z'));
    await oidc.authenticateBearer(request);
    vi.setSystemTime(Date.parse('2026-03-01T00:04:59.999Z'));
    await oidc.authenticateBearer(request);
    expect(disabledWarnings()).toHaveLength(1);

    vi.setSystemTime(Date.parse('2026-03-01T00:05:00.000Z'));
    await oidc.authenticateBearer(request);
    expect(disabledWarnings()).toHaveLength(2);
  });
});

describe('configuration', () => {
  test('optional string settings may be set to an empty string', () => {
    const { error } = oidc.getConfigurationSchema().validate({
      ...baseConfiguration,
      beareraudiences: '',
      allowedemails: '',
      allowedemaildomains: '',
      requiredgroup: '',
      admingroup: '',
      operatorgroup: '',
      viewergroup: '',
    });
    expect(error).toBeUndefined();
  });

  test('a mistyped default role fails with the list of accepted values', () => {
    const { error } = oidc.getConfigurationSchema().validate({
      ...baseConfiguration,
      defaultrole: 'superuser',
    });
    expect(error?.message).toBe(
      `"defaultrole" must be one of ${OIDC_DEFAULT_ROLE_VALUES.join(', ')}`,
    );
  });

  test('registers a rate limited redirect and callback route pair', () => {
    oidc.name = 'main';
    const app = { use: vi.fn(), get: vi.fn(), post: vi.fn() };
    oidc.registerAuthenticationRoutes(app);

    expect(mockRateLimit).toHaveBeenCalledTimes(2);
    expect(mockRateLimit).toHaveBeenNthCalledWith(1, {
      windowMs: 15 * 60 * 1000,
      max: 50,
      skip: expect.any(Function),
      standardHeaders: true,
      legacyHeaders: false,
      validate: { xForwardedForHeader: false },
    });
    // The identity provider's calls have a bucket of their own.
    expect(mockRateLimit).toHaveBeenNthCalledWith(2, {
      windowMs: 15 * 60 * 1000,
      max: 300,
      standardHeaders: true,
      legacyHeaders: false,
      validate: { xForwardedForHeader: false },
    });
    expect(app.use).toHaveBeenCalledWith('/auth/oidc/main', 'rate-limit-middleware');
    expect(app.get.mock.calls.map(([route]: [string]) => route)).toEqual([
      '/auth/oidc/main/redirect',
      '/auth/oidc/main/cb',
    ]);
    expect(app.post.mock.calls.map(([route]: [string]) => route)).toEqual([
      '/auth/oidc/:provider/backchannel-logout',
    ]);

    const { skip } = mockRateLimit.mock.calls[0][0] as {
      skip: (req: { method: string; path: string }) => boolean;
    };
    expect(skip({ method: 'POST', path: '/backchannel-logout' })).toBe(true);
    expect(skip({ method: 'POST', path: '/backchannel-logout/' })).toBe(true);
    expect(skip({ method: 'GET', path: '/backchannel-logout' })).toBe(false);
    expect(skip({ method: 'POST', path: '/redirect' })).toBe(false);
    expect(skip({ method: 'GET', path: '/cb' })).toBe(false);

    oidc.redirect = vi.fn();
    oidc.callback = vi.fn();
    const req = {};
    const res = {};
    app.get.mock.calls[0][1](req, res);
    app.get.mock.calls[1][1](req, res);
    expect(oidc.redirect).toHaveBeenCalledWith(req, res);
    expect(oidc.callback).toHaveBeenCalledWith(req, res);
  });

  test('refuses to register routes without an app', () => {
    expect(() => oidc.registerAuthenticationRoutes(undefined)).toThrow(
      'OIDC strategy requires an express app instance',
    );
  });
});

describe('TLS settings for discovery', () => {
  async function discoverAndGetConnectOptions() {
    oidc.client = undefined;
    openidClientMock.discovery = vi.fn().mockResolvedValue({});
    openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));
    mockUndiciFetch.mockResolvedValue(new Response(null, { status: 200 }));
    await oidc.ensureClientInitialized();
    const customFetch = openidClientMock.discovery.mock.calls[0][4][openidClientMock.customFetch];
    await customFetch('https://idp/.well-known/openid-configuration', {});
    const init = mockUndiciFetch.mock.calls[0][1] as { dispatcher?: unknown };
    return getUndiciAgentOptions(init.dispatcher)?.connect as Record<string, unknown>;
  }

  test('insecure mode turns certificate verification off', async () => {
    oidc.configuration = { ...baseConfiguration, insecure: true };
    const connect = await discoverAndGetConnectOptions();
    expect(connect.rejectUnauthorized).toBe(false);
    expect(connect.ca).toBeUndefined();
  });

  test('a CA file alone adds the CA and leaves verification on', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oidc-mutants-'));
    try {
      const caPath = path.join(dir, 'ca.pem');
      await writeFile(caPath, 'ca-file-contents');
      oidc.configuration = { ...baseConfiguration, cafile: caPath, insecure: false };
      const connect = await discoverAndGetConnectOptions();
      expect(Buffer.from(connect.ca as Buffer).toString()).toBe('ca-file-contents');
      expect('rejectUnauthorized' in connect).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('no TLS settings means no custom fetch at all', async () => {
    oidc.client = undefined;
    openidClientMock.discovery = vi.fn().mockResolvedValue({});
    openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));
    await oidc.ensureClientInitialized();
    expect(openidClientMock.discovery.mock.calls[0][4]).toEqual({ timeout: 5 });
    expect(oidc.oidcFetch).toBeUndefined();
  });

  test('an unusable CA path fails discovery with the setting named in the message', async () => {
    oidc.client = undefined;
    oidc.configuration = { ...baseConfiguration, cafile: 'bad\0path' };
    await expect(oidc.ensureClientInitialized()).rejects.toThrow(
      'OIDC CA certificate path contains invalid null byte',
    );
    expect(openidClientMock.discovery).not.toHaveBeenCalled();
  });
});

describe('authorization redirect allow-list', () => {
  test('ignores endpoints and issuers that are not http(s) URLs', () => {
    oidc.configuration = { ...baseConfiguration, discovery: 'ftp://idp/.well-known/openid' };
    oidc.client = {
      serverMetadata: () => ({
        authorization_endpoint: 'ftp://idp/auth',
        issuer: 'file:///issuer',
      }),
    };
    const { strictEndpoints, allowedOrigins } = oidc.getAllowedAuthorizationRedirects();
    expect([...strictEndpoints]).toEqual([]);
    expect([...allowedOrigins]).toEqual([]);
    expect(oidc.isAllowedAuthorizationRedirect(new URL('ftp://idp/auth'))).toBe(false);
  });

  test('allows exactly the advertised authorization endpoint, ignoring trailing slashes', () => {
    expect(oidc.isAllowedAuthorizationRedirect(new URL('https://idp/auth'))).toBe(true);
    expect(oidc.isAllowedAuthorizationRedirect(new URL('https://idp/auth/'))).toBe(true);
    expect(oidc.isAllowedAuthorizationRedirect(new URL('https://idp/auth/other'))).toBe(false);
    expect(oidc.isAllowedAuthorizationRedirect(new URL('http://idp/auth'))).toBe(false);
    expect(oidc.isAllowedAuthorizationRedirect(new URL('https://idp.evil/auth'))).toBe(false);
  });
});

describe('pending checks are normalised before a redirect stores a new one', () => {
  async function redirectWith(oidcSession: unknown, extra: Record<string, unknown> = {}) {
    const session = createSession(oidcSession === undefined ? {} : { oidc: oidcSession });
    const res = createRes();
    await oidc.redirect(createReq({ session, ...extra }), res);
    expect(res.status).not.toHaveBeenCalled();
    return session;
  }

  test('a null entry for this provider is treated as no checks', async () => {
    const session = await redirectWith({ default: null });
    expect(Object.values(session.oidc.default.pending)).toHaveLength(1);
  });

  test('keeps live checks, drops malformed ones, and stores the new check with a fresh verifier', async () => {
    const now = Date.now();
    const session = await redirectWith({
      default: {
        pending: {
          [STATE_A]: { state: STATE_A, codeVerifier: 'verifier-a', createdAt: now },
          short: { state: 'short', codeVerifier: 'verifier-short', createdAt: now },
          'bad!state-value': { codeVerifier: 'verifier-bad', createdAt: now },
          [STATE_B]: { state: STATE_B, codeVerifier: '', createdAt: now },
          'state-cccc-0003': { codeVerifier: 'verifier-c', createdAt: now },
          'state-dddd-0004': { state: '', codeVerifier: 'verifier-d', createdAt: now },
          'state-eeee-0005': {
            state: 'state-other-0006',
            codeVerifier: 'verifier-e',
            createdAt: now,
          },
        },
      },
    });
    const pending = session.oidc.default.pending as Record<string, any>;
    expect(Object.keys(pending).sort()).toEqual(
      [
        STATE_A,
        'state-cccc-0003',
        'state-dddd-0004',
        ...Object.keys(pending).filter((key) => key.length === 36),
      ].sort(),
    );
    expect(pending['state-dddd-0004'].state).toBe('state-dddd-0004');
    expect(pending['state-cccc-0003'].createdAt).toBe(now);
    const fresh = Object.values(pending).find(
      (check: any) => check.codeVerifier === 'fresh-code-verifier',
    );
    expect(fresh).toMatchObject({ codeVerifier: 'fresh-code-verifier' });
  });

  test('a check expires after five minutes and not a moment sooner', async () => {
    const now = Date.now();
    const session = await redirectWith({
      default: {
        pending: {
          [STATE_A]: { state: STATE_A, codeVerifier: 'v-a', createdAt: now - 5 * 60 * 1000 + 1000 },
          [STATE_B]: { state: STATE_B, codeVerifier: 'v-b', createdAt: now - 5 * 60 * 1000 - 1000 },
        },
      },
    });
    const keys = Object.keys(session.oidc.default.pending);
    expect(keys).toContain(STATE_A);
    expect(keys).not.toContain(STATE_B);
  });

  test('only the five newest checks are kept', async () => {
    const now = Date.now();
    const pending = Object.fromEntries(
      Array.from({ length: 6 }, (_, index) => {
        const state = `state-old-${index}-xx`;
        return [state, { state, codeVerifier: `v-${index}`, createdAt: now - 1000 + index }];
      }),
    );
    const session = await redirectWith({ default: { pending } });
    const keys = Object.keys(session.oidc.default.pending);
    expect(keys).toHaveLength(5);
    expect(keys).not.toContain('state-old-0-xx');
    expect(keys).not.toContain('state-old-1-xx');
  });

  test('a legacy single check is carried over when it has a valid state and verifier', async () => {
    const session = await redirectWith({
      default: { state: STATE_A, codeVerifier: 'legacy-verifier' },
    });
    expect(session.oidc.default.pending[STATE_A]).toMatchObject({
      codeVerifier: 'legacy-verifier',
    });
    const invalid = await redirectWith({
      default: { state: 'short', codeVerifier: 'legacy-verifier' },
    });
    expect(Object.keys(invalid.oidc.default.pending)).not.toContain('short');
    const empty = await redirectWith({ default: { state: STATE_A, codeVerifier: '' } });
    expect(Object.keys(empty.oidc.default.pending)).not.toContain(STATE_A);
  });

  test('a session id that is not a string takes no lock', async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const makeSession = () => {
      const session = createSession();
      session.save = vi.fn((cb: () => void) => {
        active += 1;
        peak = Math.max(peak, active);
        releases.push(() => {
          active -= 1;
          cb();
        });
      });
      return session;
    };
    const first = oidc.redirect(createReq({ session: makeSession(), sessionID: 42 }), createRes());
    const second = oidc.redirect(createReq({ session: makeSession(), sessionID: 42 }), createRes());
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(peak).toBe(2);
    releases.forEach((release) => release());
    await Promise.all([first, second]);
  });

  test('redirects for one session id are serialised, including a third that arrives mid-queue', async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const makeSession = () => {
      const session = createSession();
      session.save = vi.fn((cb: () => void) => {
        active += 1;
        peak = Math.max(peak, active);
        releases.push(() => {
          active -= 1;
          cb();
        });
      });
      return session;
    };
    const run = () =>
      oidc.redirect(
        createReq({ session: makeSession(), sessionID: 'shared-session-id' }),
        createRes(),
      );

    const first = run();
    const second = run();
    await vi.waitFor(() => expect(releases).toHaveLength(1));

    releases[0]();
    await first;
    await vi.waitFor(() => expect(releases).toHaveLength(2));

    // The second is mid-save and the first has finished: a third must still queue behind it.
    const third = run();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(releases).toHaveLength(2);

    releases[1]();
    await second;
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    releases[2]();
    await third;
    expect(peak).toBe(1);
  });

  test('the session lock works with timers that cannot be unref-ed', async () => {
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 1) as any);
    const clear = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => undefined);
    const session = createSession();
    const res = createRes();
    await oidc.redirect(createReq({ session, sessionID: 'plain-timer-session' }), res);
    expect(timer).toHaveBeenCalled();
    expect(clear).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ redirect: 'https://idp/auth' }),
    );
  });
});

describe('callback validation', () => {
  const callbackUrl = (state: string | undefined) =>
    `/auth/oidc/default/cb?code=abc${state === undefined ? '' : `&state=${encodeURIComponent(state)}`}`;

  function validate(state: string | undefined, pendingStates: string[]) {
    const session = createSession({ oidc: { default: { pending: pendingFor(...pendingStates) } } });
    const res = createRes();
    const result = oidc.validateCallbackData(
      createReq({ originalUrl: callbackUrl(state), session }),
      res,
      'default',
    );
    return { result, res };
  }

  test.each([
    ['seven characters', 'abcdefg'],
    ['a leading invalid character', '!abcdefgh'],
    ['a trailing invalid character', 'abcdefgh!'],
    ['an interior space', 'abcd efgh'],
    ['257 characters', 'a'.repeat(257)],
    ['nothing', ''],
  ])('a callback state of %s is refused as missing', (_label, state) => {
    const { result, res } = validate(state, [STATE_A, state]);
    expect(result).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'OIDC callback is missing state. Please retry authentication.',
      code: 'unauthorized',
    });
  });

  test('a callback with no state parameter at all is refused as missing', () => {
    const { result, res } = validate(undefined, [STATE_A]);
    expect(result).toBeUndefined();
    expect(res.json).toHaveBeenCalledWith({
      error: 'OIDC callback is missing state. Please retry authentication.',
      code: 'unauthorized',
    });
  });

  test.each([
    ['eight characters', 'abcdefgh'],
    ['256 characters', 'a'.repeat(256)],
    ['every allowed punctuation', 'A0._~-zZ9'],
  ])('a callback state of %s is accepted when it is pending', (_label, state) => {
    const { result } = validate(state, [state]);
    expect(result?.callbackState).toBe(state);
    expect(result?.oidcCheck.codeVerifier).toBe(`verifier-${state}`);
  });

  test('a well-formed state that was never issued is a mismatch', () => {
    const { result, res } = validate(STATE_B, [STATE_A]);
    expect(result).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'OIDC session state mismatch or expired. Please retry authentication.',
      code: 'unauthorized',
    });
  });

  test('an inherited property name is never a pending state', () => {
    const { result, res } = validate('constructor', [STATE_A]);
    expect(result).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('a callback without stored checks asks the user to restart', () => {
    const res = createRes();
    const result = oidc.validateCallbackData(
      createReq({ originalUrl: callbackUrl(STATE_A), session: {} }),
      res,
      'default',
    );
    expect(result).toBeUndefined();
    expect(res.json).toHaveBeenCalledWith({
      error: 'OIDC session is missing or expired. Please retry authentication.',
      code: 'unauthorized',
    });
  });

  test('the next checks leave other providers alone and drop the consumed state', () => {
    const session = {
      oidc: {
        default: { pending: pendingFor(STATE_A, STATE_B) },
        second: { pending: pendingFor('state-other-0009') },
      },
    };
    const next = oidc.buildNextOidcChecks(
      session,
      'default',
      pendingFor(STATE_A, STATE_B),
      STATE_A,
    );
    expect(Object.keys(next.default.pending)).toEqual([STATE_B]);
    expect(Object.keys(next.second.pending)).toEqual(['state-other-0009']);
  });

  test('consuming the only pending state removes the provider entry rather than leaving an empty one', () => {
    const session = { oidc: { default: { pending: pendingFor(STATE_A) }, second: {} } };
    const next = oidc.buildNextOidcChecks(session, 'default', pendingFor(STATE_A), STATE_A);
    expect(Object.keys(next)).toEqual(['second']);
  });

  test('with no stored provider entry there is nothing to rebuild', () => {
    expect(oidc.buildNextOidcChecks(undefined, 'default', pendingFor(STATE_B), STATE_A)).toEqual(
      {},
    );
    expect(oidc.buildNextOidcChecks({}, 'default', pendingFor(STATE_B), STATE_A)).toEqual({});
    expect(oidc.buildNextOidcChecks({ oidc: {} }, 'default', pendingFor(STATE_B), STATE_A)).toEqual(
      {},
    );
  });
});

describe('callback flow', () => {
  function stubGrant(claims: Record<string, unknown> | undefined = { sub: 'subject-1' }) {
    openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
      access_token: 'granted-access-value',
      claims: claims === undefined ? undefined : () => claims,
    });
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });
  }

  const callbackReq = (state: string, session: Record<string, any>) =>
    createReq({
      originalUrl: `/auth/oidc/default/cb?code=abc&state=${state}`,
      session,
      sessionID: 'current-session',
      sessionStore: {},
    });

  test('exchanges the code with the stored verifier and the callback state, then consumes the state', async () => {
    stubGrant();
    const session = createSession({
      rememberMe: true,
      oidc: { default: { pending: pendingFor(STATE_A, STATE_B) } },
    });
    const req = callbackReq(STATE_A, session);
    const res = createRes();

    await oidc.callback(req, res);

    expect(openidClientMock.authorizationCodeGrant).toHaveBeenCalledWith(
      oidc.client,
      expect.any(URL),
      { pkceCodeVerifier: `verifier-${STATE_A}`, expectedState: STATE_A },
    );
    expect(session.regenerate).toHaveBeenCalledTimes(1);
    expect(Object.keys(session.oidc.default.pending)).toEqual([STATE_B]);
    expect(session.rememberMe).toBe(true);
    expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
    expect(req.principal).toStrictEqual({
      kind: 'oidc',
      username: 'user@example.com',
      providerId: oidc.getId(),
      idpSub: 'subject-1',
      idpIss: 'https://idp.example.com',
      idpClientId: 'client-id-value',
      issuedAt: expect.any(Number),
    });
  });

  test('the last pending state leaves no provider entry behind and a replay is refused', async () => {
    stubGrant();
    const session = createSession({ oidc: { default: { pending: pendingFor(STATE_A) } } });
    await oidc.callback(callbackReq(STATE_A, session), createRes());
    expect(session.oidc).toBeUndefined();

    const replay = createRes();
    await oidc.callback(callbackReq(STATE_A, session), replay);
    expect(replay.status).toHaveBeenCalledWith(401);
    expect(openidClientMock.authorizationCodeGrant).toHaveBeenCalledTimes(1);
  });

  test('a failed state check never reaches the token endpoint and records no login', async () => {
    stubGrant();
    const session = createSession({ oidc: { default: { pending: pendingFor(STATE_A) } } });
    const res = createRes();
    await oidc.callback(callbackReq(STATE_B, session), res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
    expect(openidClientMock.fetchUserInfo).not.toHaveBeenCalled();
    expect(session.regenerate).not.toHaveBeenCalled();
    expect(session.passport).toBeUndefined();
  });

  test('a callback without a state never reaches the token endpoint even when the grant would succeed', async () => {
    stubGrant();
    const session = createSession({ oidc: { default: { pending: pendingFor(STATE_A) } } });
    const res = createRes();
    await oidc.callback(
      createReq({
        originalUrl: '/auth/oidc/default/cb?code=abc',
        session,
        sessionID: 'current-session',
        sessionStore: {},
      }),
      res,
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
    expect(session.regenerate).not.toHaveBeenCalled();
    expect(session.passport).toBeUndefined();
  });

  test('a stored check whose own state differs from the key it sits under is never honoured', async () => {
    stubGrant();
    const session = createSession({
      oidc: {
        default: {
          pending: {
            [STATE_A]: { state: STATE_B, codeVerifier: 'forged-verifier', createdAt: Date.now() },
          },
        },
      },
    });
    const res = createRes();
    await oidc.callback(callbackReq(STATE_A, session), res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'OIDC session state mismatch or expired. Please retry authentication.',
      code: 'unauthorized',
    });
    expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
    expect(session.passport).toBeUndefined();
  });

  test('a legacy single check only answers to its own state', async () => {
    stubGrant();
    const session = createSession({
      oidc: { default: { state: STATE_A, codeVerifier: 'legacy-verifier' } },
    });
    const res = createRes();
    await oidc.callback(callbackReq(STATE_B, session), res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  });

  test('a grant without an access token is an authentication failure', async () => {
    openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({});
    const session = createSession({ oidc: { default: { pending: pendingFor(STATE_A) } } });
    const res = createRes();
    await oidc.callback(callbackReq(STATE_A, session), res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: 'Authentication failed', code: 'unauthorized' });
    expect(session.regenerate).not.toHaveBeenCalled();
    expect(session.passport).toBeUndefined();
  });

  test('the per-user session cap is applied with the configured limit, or five when it is unusable', async () => {
    stubGrant();
    const session = createSession({ oidc: { default: { pending: pendingFor(STATE_A) } } });
    await oidc.callback(callbackReq(STATE_A, session), createRes());
    expect(mockEnforceSessionLimit).toHaveBeenCalledWith({
      username: 'user@example.com',
      maxConcurrentSessions: 5,
      sessionStore: {},
      currentSessionId: 'current-session',
    });
  });

  test('persisting the callback session without any session is a no-op after the regenerate step', async () => {
    await expect(
      oidc.persistCallbackSession({ session: undefined }, 'default', {}, STATE_A, undefined),
    ).resolves.toBeUndefined();
  });

  test('a session with leftover checks for other providers keeps them after regenerate', async () => {
    const session = createSession({
      oidc: { default: { pending: pendingFor(STATE_A) }, second: { pending: pendingFor(STATE_B) } },
    });
    await oidc.persistCallbackSession({ session }, 'default', pendingFor(STATE_A), STATE_A, false);
    expect(Object.keys(session.oidc)).toEqual(['second']);
    expect(session.rememberMe).toBe(false);
  });

  test('persisting with nothing left leaves the regenerated session without an oidc key', async () => {
    const session = createSession({ oidc: { default: { pending: pendingFor(STATE_A) } } });
    await oidc.persistCallbackSession(
      { session },
      'default',
      pendingFor(STATE_A),
      STATE_A,
      undefined,
    );
    expect(session.oidc).toBeUndefined();
    expect('rememberMe' in session).toBe(false);
  });
});

describe('claim mapping', () => {
  test('a role is part of the user only when the claims resolve one', async () => {
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });
    await expect(oidc.getUserFromAccessToken('access-value', 'subject-1')).resolves.toStrictEqual({
      username: 'user@example.com',
    });

    oidc.configuration = {
      ...baseConfiguration,
      groupclaim: 'groups',
      admingroup: 'dd-admins',
    };
    openidClientMock.fetchUserInfo = vi
      .fn()
      .mockResolvedValue({ email: 'admin@example.com', groups: ['dd-admins'] });
    await expect(oidc.getUserFromAccessToken('access-value', 'subject-1')).resolves.toStrictEqual({
      username: 'admin@example.com',
      role: 'admin',
    });
  });

  test('the username falls back from email to subject to unknown', async () => {
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ sub: 'only-sub' });
    await expect(oidc.getUserFromAccessToken('access-value', 'only-sub')).resolves.toMatchObject({
      username: 'only-sub',
    });
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({});
    await expect(oidc.getUserFromAccessToken('access-value', 'x')).resolves.toMatchObject({
      username: 'unknown',
    });
  });

  test('the userinfo subject must match the expected subject, and is not checked only when none is known', async () => {
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'a@example.com' });
    await oidc.getUserFromAccessToken('access-value', 'expected-sub');
    expect(openidClientMock.fetchUserInfo).toHaveBeenLastCalledWith(
      oidc.client,
      'access-value',
      'expected-sub',
    );
    await oidc.getUserFromAccessToken('access-value', '');
    expect(openidClientMock.fetchUserInfo).toHaveBeenLastCalledWith(
      oidc.client,
      'access-value',
      openidClientMock.skipSubjectCheck,
    );
    await oidc.getUserFromAccessToken('access-value', undefined);
    expect(openidClientMock.fetchUserInfo).toHaveBeenLastCalledWith(
      oidc.client,
      'access-value',
      openidClientMock.skipSubjectCheck,
    );
  });

  test('an ID token email_verified claim does not vouch for a different userinfo email', async () => {
    oidc.configuration = { ...baseConfiguration, allowedemaildomains: 'example.com' };
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'mallory@example.com' });
    await expect(
      oidc.getUserFromAccessToken('access-value', 'sub', {
        email: 'alice@example.com',
        email_verified: true,
      }),
    ).rejects.toThrow();
  });
});

describe('completing a login', () => {
  test('the principal carries a role only when the user has one', () => {
    const session = createSession();
    const req = createReq({ session }) as any;
    const before = Date.now();
    oidc.completeLogin(req, createRes(), { username: 'plain' }, process.hrtime.bigint());
    expect(req.principal).toStrictEqual({
      kind: 'oidc',
      username: 'plain',
      providerId: oidc.getId(),
      issuedAt: expect.any(Number),
    });
    expect(req.principal.issuedAt).toBeGreaterThanOrEqual(before);
    expect(req.principal.issuedAt).toBeLessThanOrEqual(Date.now());

    const ranked = createReq({ session: createSession() }) as any;
    oidc.completeLogin(
      ranked,
      createRes(),
      { username: 'ranked', role: 'viewer' },
      process.hrtime.bigint(),
    );
    expect(ranked.principal).toStrictEqual({
      kind: 'oidc',
      username: 'ranked',
      providerId: oidc.getId(),
      role: 'viewer',
      issuedAt: expect.any(Number),
    });
  });
});

describe('scope and group claim messages', () => {
  test('an empty scope fails with a message naming the default scope', () => {
    const { error } = oidc.getConfigurationSchema().validate({
      ...baseConfiguration,
      scope: '',
    });
    expect(error?.message).toBe(
      '"scope" must list at least one scope, for example "openid email profile"',
    );
  });

  test('the missing groups claim warning names the scope and claim remedies', () => {
    oidc.configuration = { ...baseConfiguration, admingroup: 'dd-admins' };
    oidc.warnIfGroupClaimMissing({});
    expect(oidc.log.warn).toHaveBeenCalledTimes(1);
    expect(oidc.log.warn).toHaveBeenCalledWith(
      'OIDC group options are set but the groups claim is missing from the first login; ' +
        'your IdP may need the groups scope, e.g. DD_AUTH_OIDC_<name>_SCOPE="openid email profile groups", ' +
        'or GROUPCLAIM may name a different claim',
    );
  });
});
