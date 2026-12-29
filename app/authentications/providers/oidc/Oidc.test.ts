import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import session from 'express-session';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ClientSecretPost, Configuration } from 'openid-client';
import { setRememberMe } from '../../../api/auth-remember-me.js';
import { createBasePathMiddleware } from '../../../api/base-path.js';
import { requireSameOriginForMutations } from '../../../api/csrf.js';
import * as configuration from '../../../configuration/index.js';

const { mockRecordAuthLogin, mockObserveAuthLoginDuration, mockUndiciFetch } = vi.hoisted(() => ({
  mockRecordAuthLogin: vi.fn(),
  mockObserveAuthLoginDuration: vi.fn(),
  mockUndiciFetch: vi.fn(),
}));

// The session limit validates stored legacy users against the TOTP store.
vi.mock('../../../store/totp.js', () => ({
  getSubjectVersion: vi.fn(() => 0),
  getFactorBySubject: vi.fn(() => undefined),
  hasEnrolledUsername: vi.fn(() => false),
}));

const { mockLinkOidcIdentity } = vi.hoisted(() => ({ mockLinkOidcIdentity: vi.fn() }));

vi.mock('../../../store/oidc-identity.js', () => ({
  linkOidcIdentity: mockLinkOidcIdentity,
}));

vi.mock('../../../prometheus/auth.js', () => ({
  recordAuthLogin: mockRecordAuthLogin,
  observeAuthLoginDuration: mockObserveAuthLoginDuration,
}));

// util/sleep uses node:timers/promises when given a signal, which fake timers
// don't control. Route it through the global setTimeout so these tests can
// still drive the lock wait deadline.
vi.mock('../../../util/sleep.js', () => ({
  sleep: (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    }),
}));

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: mockUndiciFetch,
  };
});

import { ExpiringKeySet, hashIdpValue, subjectLogoutKey } from './backchannel-logout.js';
import Oidc from './Oidc.js';
import { OIDC_DEFAULT_ROLE_VALUES } from './role-mapping.js';

const app = express();

const configurationValid = {
  clientid: '123465798',
  clientsecret: 'secret',
  discovery: 'https://idp/.well-known/openid-configuration',
  redirect: false,
  timeout: 5000,
};

async function createTemporaryCaFile(
  contents = '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n',
) {
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'oidc-ca-'));
  const caPath = path.join(tempDirectory, 'ca.pem');
  await writeFile(caPath, contents);
  return {
    caPath,
    cleanup: async () => rm(tempDirectory, { recursive: true, force: true }),
  };
}

// --- Factory helpers for repeated test fixtures ---

function createRes(overrides = {}) {
  return {
    json: vi.fn(),
    status: vi.fn().mockReturnThis(),
    send: vi.fn(),
    redirect: vi.fn(),
    ...overrides,
  };
}

function createReq(overrides = {}) {
  return {
    protocol: 'https',
    hostname: 'dd.example.com',
    ...overrides,
  };
}

function createSessionWithPending(pendingEntries: Record<string, any>) {
  return {
    oidc: {
      default: {
        pending: pendingEntries,
      },
    },
  };
}

function createPendingCheck(codeVerifier = 'code-verifier') {
  return { codeVerifier, createdAt: Date.now() };
}

function createCallbackReq(originalUrl: string, session: any) {
  return createReq({ originalUrl, session });
}

/** Make persisting the authenticated identity throw, as a store failure would. */
function failSessionPersistence(session: any, message: string) {
  Object.defineProperty(session, 'passport', {
    configurable: true,
    get: () => undefined,
    set: () => {
      throw new Error(message);
    },
  });
}

/** What a login with a `sub` of sub-1 records beside the user: the subject, issuer and client. */
const recordedIdp = {
  idpSubHash: hashIdpValue('sub-1'),
  idpIssHash: hashIdpValue('https://idp.example.com'),
  idpClientIdHash: hashIdpValue('123465798'),
};

/** Assert the callback persisted the identity under the session user key. */
function expectPersistedUser(session: any, username: string, extra: Record<string, string> = {}) {
  expect(Object.keys(session.passport)).toEqual(['user']);
  const { issuedAt, ...stored } = JSON.parse(session.passport.user);
  // The login time is the only part that moves.
  expect(issuedAt).toBeGreaterThan(Date.now() - 60_000);
  expect(issuedAt).toBeLessThanOrEqual(Date.now());
  expect(stored).toEqual({ v: 2, kind: 'oidc', username, providerId: oidc.getId(), ...extra });
}

/** Set up a successful grant + userInfo mock on the openidClientMock */
function mockSuccessfulGrant(mock: any) {
  mock.authorizationCodeGrant = vi.fn().mockResolvedValue({ access_token: 'token' });
  mock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });
}

/** Assert a 401 JSON error response */
function expect401Json(res: any, error = 'Authentication failed') {
  expect(res.status).toHaveBeenCalledWith(401);
  expect(res.json).toHaveBeenCalledWith({ error, code: 'unauthorized' });
}

/** Assert a 401 JSON error response with specific message */
function expect401JsonMessage(res: any, message: string) {
  expect(res.status).toHaveBeenCalledWith(401);
  expect(res.json).toHaveBeenCalledWith({ error: message, code: 'unauthorized' });
}

function expectDefaultRedirectPayload(res: any) {
  expect(res.json).toHaveBeenCalledWith({
    redirect: 'https://idp/auth',
    strictEndpoints: ['https://idp/auth'],
    allowedOrigins: ['https://idp', 'https://idp.example.com'],
  });
}

function getUndiciAgentOptions(dispatcher: unknown): Record<string, unknown> | undefined {
  if (!dispatcher || typeof dispatcher !== 'object') {
    return undefined;
  }

  const optionsSymbol = Object.getOwnPropertySymbols(dispatcher).find(
    (symbol) => symbol.description === 'options',
  );
  if (!optionsSymbol) {
    return undefined;
  }

  return (dispatcher as Record<symbol, unknown>)[optionsSymbol] as
    | Record<string, unknown>
    | undefined;
}

/** Perform a redirect flow and return the session with pending state */
async function performRedirect(oidcInstance: any, mock: any, session?: any) {
  const sess = session || { save: vi.fn((cb) => cb()) };
  const res = createRes();
  await oidcInstance.redirect(createReq({ session: sess }), res);
  return { session: sess, res };
}

let oidc;
let openidClientMock;

beforeEach(() => {
  vi.resetAllMocks();
  oidc = new Oidc();
  oidc.configuration = configurationValid;
  openidClientMock = {
    randomPKCECodeVerifier: vi.fn().mockReturnValue('code-verifier'),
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
    {
      issuer: 'https://idp.example.com',
      authorization_endpoint: 'https://idp/auth',
    },
    'dd-client',
    'dd-secret',
    ClientSecretPost('dd-secret'),
  );
  oidc.name = '';
  oidc.log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
  mockRecordAuthLogin.mockClear();
  mockObserveAuthLoginDuration.mockClear();
});

test('validateConfiguration should return validated configuration when valid', async () => {
  const previousPublicUrl = configuration.ddEnvVars.DD_PUBLIC_URL;
  configuration.ddEnvVars.DD_PUBLIC_URL = 'https://dd.example.com';
  try {
    const validatedConfiguration = oidc.validateConfiguration(configurationValid);
    expect(validatedConfiguration).toStrictEqual({
      bearer: false,
      ...configurationValid,
      insecure: false,
    });
  } finally {
    if (previousPublicUrl === undefined) {
      delete configuration.ddEnvVars.DD_PUBLIC_URL;
    } else {
      configuration.ddEnvVars.DD_PUBLIC_URL = previousPublicUrl;
    }
  }
});

test('validateConfiguration should throw error when invalid', async () => {
  const configuration = {};
  expect(() => {
    oidc.validateConfiguration(configuration);
  }).toThrowError('"discovery" is required');
});

test('validateConfiguration should require DD_PUBLIC_URL when OIDC is configured', async () => {
  const previousPublicUrl = configuration.ddEnvVars.DD_PUBLIC_URL;
  delete configuration.ddEnvVars.DD_PUBLIC_URL;
  try {
    expect(() => {
      oidc.validateConfiguration(configurationValid);
    }).toThrowError('DD_PUBLIC_URL must be set when OIDC authentication is configured');
  } finally {
    if (previousPublicUrl === undefined) {
      delete configuration.ddEnvVars.DD_PUBLIC_URL;
    } else {
      configuration.ddEnvVars.DD_PUBLIC_URL = previousPublicUrl;
    }
  }
});

test('validateConfiguration should allow optional logouturl override', async () => {
  const previousPublicUrl = configuration.ddEnvVars.DD_PUBLIC_URL;
  configuration.ddEnvVars.DD_PUBLIC_URL = 'https://dd.example.com';
  try {
    const configWithLogoutUrl = {
      ...configurationValid,
      logouturl: 'https://idp.example.com/logout',
    };
    const validatedConfiguration = oidc.validateConfiguration(configWithLogoutUrl);
    expect(validatedConfiguration).toStrictEqual({
      bearer: false,
      ...configWithLogoutUrl,
      insecure: false,
    });
  } finally {
    if (previousPublicUrl === undefined) {
      delete configuration.ddEnvVars.DD_PUBLIC_URL;
    } else {
      configuration.ddEnvVars.DD_PUBLIC_URL = previousPublicUrl;
    }
  }
});

test('validateConfiguration should reject non-http logouturl schemes', async () => {
  const previousPublicUrl = configuration.ddEnvVars.DD_PUBLIC_URL;
  configuration.ddEnvVars.DD_PUBLIC_URL = 'https://dd.example.com';
  try {
    expect(() => {
      oidc.validateConfiguration({
        ...configurationValid,
        logouturl: 'mailto:security@example.com',
      });
    }).toThrowError();
  } finally {
    if (previousPublicUrl === undefined) {
      delete configuration.ddEnvVars.DD_PUBLIC_URL;
    } else {
      configuration.ddEnvVars.DD_PUBLIC_URL = previousPublicUrl;
    }
  }
});

test('validateConfiguration should allow cafile and insecure TLS options', async () => {
  const previousPublicUrl = configuration.ddEnvVars.DD_PUBLIC_URL;
  configuration.ddEnvVars.DD_PUBLIC_URL = 'https://dd.example.com';
  try {
    const validatedConfiguration = oidc.validateConfiguration({
      ...configurationValid,
      cafile: '/certs/private-ca.pem',
      insecure: true,
    });
    expect(validatedConfiguration).toStrictEqual({
      bearer: false,
      ...configurationValid,
      cafile: '/certs/private-ca.pem',
      insecure: true,
    });
  } finally {
    if (previousPublicUrl === undefined) {
      delete configuration.ddEnvVars.DD_PUBLIC_URL;
    } else {
      configuration.ddEnvVars.DD_PUBLIC_URL = previousPublicUrl;
    }
  }
});

test('getAuthenticator should wire redirect/callback routes to oidc handlers', async () => {
  const appMock = {
    use: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
  };
  const redirectSpy = vi.spyOn(oidc, 'redirect').mockResolvedValue(undefined);
  const callbackSpy = vi.spyOn(oidc, 'callback').mockResolvedValue(undefined);

  oidc.getAuthenticator(appMock);

  const redirectHandler = appMock.get.mock.calls.find(([path]) => path.endsWith('/redirect'))[2];
  const callbackHandler = appMock.get.mock.calls.find(([path]) => path.endsWith('/cb'))[2];

  const req = createReq({ session: { save: vi.fn((cb) => cb()) } });
  const res = createRes();
  redirectHandler(req, res);
  callbackHandler(req, res);

  expect(redirectSpy).toHaveBeenCalledWith(req, res);
  expect(callbackSpy).toHaveBeenCalledWith(req, res);
});

describe('getAuthenticator / authenticateBearer', () => {
  function createAuthenticatorApp() {
    return { use: vi.fn(), get: vi.fn(), post: vi.fn() };
  }

  beforeEach(() => {
    oidc.type = 'oidc';
    oidc.name = 'default';
    oidc.configuration = { ...configurationValid, bearer: true };
  });

  test('declares its registry id and refuses to persist a session', () => {
    const authenticator = oidc.getAuthenticator(createAuthenticatorApp());

    expect(authenticator.id).toBe('oidc.default');
    expect(authenticator.persistsSession).toBe(false);
    // Every OIDC user is admin until group-to-role mapping exists.
    expect(authenticator.grantedRole).toStrictEqual({ role: 'admin', explicit: false });
    expect(authenticator.mapsRolesFromClaims).toBe(false);
  });

  test('declares the highest role its group mapping can grant', () => {
    oidc.configuration = { ...configurationValid, bearer: true, operatorgroup: 'ops' };
    const authenticator = oidc.getAuthenticator(createAuthenticatorApp());

    expect(authenticator.grantedRole).toStrictEqual({ role: 'operator', explicit: true });
    expect(authenticator.mapsRolesFromClaims).toBe(true);
  });

  test('a mapping that grants no role at all declares viewer so startup still checks admin', () => {
    oidc.configuration = { ...configurationValid, bearer: true, defaultrole: 'none' };
    const authenticator = oidc.getAuthenticator(createAuthenticatorApp());

    expect(authenticator.grantedRole).toStrictEqual({ role: 'viewer', explicit: true });
  });

  test('wires the redirect and callback routes exactly as the strategy did', () => {
    const appMock = createAuthenticatorApp();

    oidc.getAuthenticator(appMock);

    expect(appMock.get.mock.calls.map(([routePath]) => routePath)).toEqual([
      '/auth/oidc/default/redirect',
      '/auth/oidc/default/cb',
    ]);
    expect(appMock.get.mock.calls.map(([, middleware]) => typeof middleware)).toEqual([
      'function',
      'function',
    ]);
    expect(appMock.use).not.toHaveBeenCalled();
  });

  test('throws when no express app instance is supplied', () => {
    expect(() => oidc.getAuthenticator()).toThrowError(
      'OIDC strategy requires an express app instance',
    );
  });

  test('declines a request carrying no Authorization header', async () => {
    await expect(oidc.authenticateBearer({ headers: {} })).resolves.toBeUndefined();

    expect(oidc.log.debug).toHaveBeenCalledWith('No bearer token provided');
  });

  test('declines a request with no headers at all', async () => {
    await expect(oidc.authenticateBearer({})).resolves.toBeUndefined();
  });

  test('declines another scheme without inspecting it', async () => {
    const verifySpy = vi.spyOn(oidc, 'verify');

    await expect(
      oidc.authenticateBearer({ headers: { authorization: 'Basic abcdef' } }),
    ).resolves.toBeUndefined();
    expect(verifySpy).not.toHaveBeenCalled();
  });

  test('reads the first value of a repeated Authorization header', async () => {
    vi.spyOn(oidc, 'verify').mockImplementation(async (_accessToken, done) => {
      done(null, { username: 'user@example.com' });
    });

    await expect(
      oidc.authenticateBearer({ headers: { authorization: ['Bearer first', 'Bearer second'] } }),
    ).resolves.toEqual({ kind: 'oidc', username: 'user@example.com' });
    expect(oidc.verify).toHaveBeenCalledWith('first', expect.any(Function));
  });

  test('declines a repeated Authorization header whose first value is empty', async () => {
    await expect(
      oidc.authenticateBearer({ headers: { authorization: [''] } }),
    ).resolves.toBeUndefined();
  });

  test('declines when token verification reports an error', async () => {
    vi.spyOn(oidc, 'verify').mockImplementation(async (_accessToken, done) => {
      done(new Error('boom'));
    });

    await expect(
      oidc.authenticateBearer({ headers: { authorization: 'Bearer abcdef' } }),
    ).resolves.toBeUndefined();
    expect(oidc.log.warn).toHaveBeenCalledWith('Bearer token validation failed');
  });

  test('declines when token verification returns no user', async () => {
    vi.spyOn(oidc, 'verify').mockImplementation(async (_accessToken, done) => {
      done(null, false);
    });

    await expect(
      oidc.authenticateBearer({ headers: { authorization: 'Bearer abcdef' } }),
    ).resolves.toBeUndefined();
  });

  describe('with bearer disabled (default)', () => {
    beforeEach(() => {
      oidc.configuration = { ...configurationValid };
    });

    test('rejects a Bearer token without verifying it and names the env var', async () => {
      const verifySpy = vi.spyOn(oidc, 'verify');

      await expect(
        oidc.authenticateBearer({ headers: { authorization: 'Bearer abcdef' } }),
      ).resolves.toBeUndefined();
      expect(verifySpy).not.toHaveBeenCalled();
      expect(oidc.log.warn).toHaveBeenCalledWith(
        'OIDC bearer authentication is disabled; set DD_AUTH_OIDC_DEFAULT_BEARER=true',
      );
    });

    test('rate-limits the disabled warning', async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const headers = { authorization: 'Bearer abcdef' };

      await oidc.authenticateBearer({ headers });
      await oidc.authenticateBearer({ headers });
      expect(oidc.log.warn).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_000_000 + 5 * 60 * 1000);
      await oidc.authenticateBearer({ headers });
      expect(oidc.log.warn).toHaveBeenCalledTimes(2);
      nowSpy.mockRestore();
    });

    test('stays quiet when no Bearer header is sent', async () => {
      await expect(oidc.authenticateBearer({ headers: {} })).resolves.toBeUndefined();
      expect(oidc.log.warn).not.toHaveBeenCalled();
    });

    test('schema defaults bearer to false and accepts true', () => {
      expect(oidc.getConfigurationSchema().validate(configurationValid).value.bearer).toBe(false);
      expect(
        oidc.getConfigurationSchema().validate({ ...configurationValid, bearer: true }).value
          .bearer,
      ).toBe(true);
    });

    test('startup logs only when bearer is enabled', async () => {
      oidc.ensureClientInitialized = vi.fn().mockResolvedValue(undefined);
      await oidc.initAuthentication();
      expect(oidc.log.info).not.toHaveBeenCalledWith(expect.stringContaining('bearer'));

      oidc.configuration = { ...configurationValid, bearer: true };
      await oidc.initAuthentication();
      expect(oidc.log.info).toHaveBeenCalledWith(
        expect.stringContaining('OIDC bearer authentication is enabled'),
      );
    });

    test('maskConfiguration reports the bearer flag', () => {
      oidc.configuration = { ...configurationValid, bearer: false };
      expect(oidc.maskConfiguration()).toEqual(expect.objectContaining({ bearer: false }));
    });
  });

  test('resolves a validated bearer token to an oidc principal through the chain entry', async () => {
    vi.spyOn(oidc, 'verify').mockImplementation(async (_accessToken, done) => {
      done(null, { username: 'user@example.com' });
    });
    const authenticator = oidc.getAuthenticator(createAuthenticatorApp());

    await expect(
      authenticator.authenticate({ headers: { authorization: 'Bearer abcdef' } }),
    ).resolves.toEqual({ kind: 'oidc', username: 'user@example.com' });
    expect(oidc.log.debug).toHaveBeenCalledWith('Bearer token validated');
  });
});

test('getAuthenticator should enforce OIDC route rate limiting in express integration', async () => {
  const integrationApp = express();
  oidc.name = 'default';

  const redirectSpy = vi.spyOn(oidc, 'redirect').mockImplementation(async (_req, res) => {
    res.status(204).send();
  });
  vi.spyOn(oidc, 'callback').mockImplementation(async (_req, res) => {
    res.status(204).send();
  });

  oidc.getAuthenticator(integrationApp);

  const server = await new Promise<any>((resolve) => {
    const startedServer = integrationApp.listen(0, '127.0.0.1', () => resolve(startedServer));
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve(undefined)));
    });
    throw new Error('Unable to resolve test server address');
  }

  try {
    const baseUrl = `http://127.0.0.1:${address.port}`;
    let lastStatus = 0;
    for (let requestIndex = 0; requestIndex <= 50; requestIndex += 1) {
      const response = await fetch(`${baseUrl}/auth/oidc/default/redirect`);
      lastStatus = response.status;
      await response.arrayBuffer();
    }

    expect(lastStatus).toBe(429);
    expect(redirectSpy).toHaveBeenCalledTimes(50);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve(undefined)));
    });
  }
});

async function runOidcRememberFlow(remember: boolean): Promise<Response> {
  mockSuccessfulGrant(openidClientMock);
  openidClientMock.buildAuthorizationUrl = vi.fn((_client, options) => {
    const redirectUrl = new URL('https://idp/auth');
    redirectUrl.searchParams.set('state', options.state);
    return redirectUrl;
  });
  oidc.name = 'default';
  const integrationApp = express();
  integrationApp.use(
    session({
      secret: 'oidc-remember-test-secret',
      resave: false,
      saveUninitialized: false,
    }),
  );
  integrationApp.use(express.json());
  integrationApp.post('/auth/remember', requireSameOriginForMutations, setRememberMe);
  oidc.getAuthenticator(integrationApp);

  const server = await new Promise<any>((resolve) => {
    const startedServer = integrationApp.listen(0, '127.0.0.1', () => resolve(startedServer));
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve(undefined)));
    });
    throw new Error('Unable to resolve test server address');
  }

  try {
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const rememberResponse = await fetch(`${baseUrl}/auth/remember`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ remember }),
    });
    expect(rememberResponse.status).toBe(200);
    const rememberCookie = rememberResponse.headers.get('set-cookie')?.split(';')[0];
    expect(rememberCookie).toBeDefined();

    const redirectResponse = await fetch(`${baseUrl}/auth/oidc/default/redirect`, {
      headers: { Cookie: rememberCookie as string },
    });
    expect(redirectResponse.status).toBe(200);
    const redirectPayload = (await redirectResponse.json()) as { redirect: string };
    const redirectUrl = new URL(redirectPayload.redirect);
    const state = redirectUrl.searchParams.get('state');
    expect(state).toBeTruthy();

    const callbackResponse = await fetch(
      `${baseUrl}/auth/oidc/default/cb?code=abc&state=${encodeURIComponent(state as string)}`,
      { headers: { Cookie: rememberCookie as string }, redirect: 'manual' },
    );
    expect(callbackResponse.status).toBe(302);
    return callbackResponse;
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve(undefined)));
    });
  }
}

test('OIDC remember route survives redirect and callback with a persistent cookie', async () => {
  const callbackResponse = await runOidcRememberFlow(true);
  expect(callbackResponse.headers.get('set-cookie')).toMatch(/Expires=/i);
});

test('OIDC remember route survives redirect and callback with a session cookie', async () => {
  const callbackResponse = await runOidcRememberFlow(false);
  expect(callbackResponse.headers.get('set-cookie')).not.toMatch(/Expires=/i);
});

test('OIDC remember route rejects malformed preferences before creating a session', async () => {
  const integrationApp = express();
  integrationApp.use(
    session({
      secret: 'oidc-remember-invalid-test-secret',
      resave: false,
      saveUninitialized: false,
    }),
  );
  integrationApp.use(express.json());
  integrationApp.post('/auth/remember', requireSameOriginForMutations, setRememberMe);

  const server = await new Promise<any>((resolve) => {
    const startedServer = integrationApp.listen(0, '127.0.0.1', () => resolve(startedServer));
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve(undefined)));
    });
    throw new Error('Unable to resolve test server address');
  }

  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/auth/remember`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ remember: 'true' }),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'remember must be a boolean',
      code: 'bad-request',
    });
    expect(response.headers.get('set-cookie')).toBeNull();
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve(undefined)));
    });
  }
});

test('maskConfiguration should mask configuration secrets', async () => {
  expect(oidc.maskConfiguration()).toEqual({
    clientid: '[REDACTED]',
    clientsecret: '[REDACTED]',
    discovery: 'https://idp/.well-known/openid-configuration',
    redirect: false,
    timeout: 5000,
  });
});

test('maskConfiguration should include configured logouturl', async () => {
  oidc.configuration = {
    ...configurationValid,
    logouturl: 'https://idp.example.com/logout',
  };

  expect(oidc.maskConfiguration()).toEqual({
    clientid: '[REDACTED]',
    clientsecret: '[REDACTED]',
    discovery: 'https://idp/.well-known/openid-configuration',
    redirect: false,
    logouturl: 'https://idp.example.com/logout',
    timeout: 5000,
  });
});

test('maskConfiguration should mask configured cafile', async () => {
  oidc.configuration = {
    ...configurationValid,
    cafile: '/etc/ssl/private/oidc-ca.pem',
    insecure: true,
  };

  expect(oidc.maskConfiguration()).toEqual({
    clientid: '[REDACTED]',
    clientsecret: '[REDACTED]',
    discovery: 'https://idp/.well-known/openid-configuration',
    redirect: false,
    cafile: '[REDACTED]',
    insecure: true,
    timeout: 5000,
  });
});

test('getStrategyDescription should return strategy description', async () => {
  oidc.logoutUrl = 'https://idp/logout';
  expect(oidc.getStrategyDescription()).toEqual({
    type: 'oidc',
    name: oidc.name,
    redirect: false,
    logoutUrl: 'https://idp/logout',
  });
});

test('getStrategyDescription should fall back to configured logouturl when discovery has not set one', async () => {
  oidc.logoutUrl = undefined;
  oidc.configuration = {
    ...configurationValid,
    logouturl: 'https://idp.example.com/logout',
  };

  expect(oidc.getStrategyDescription()).toEqual({
    type: 'oidc',
    name: oidc.name,
    redirect: false,
    logoutUrl: 'https://idp.example.com/logout',
  });
});

test('getInitializedClient should throw when the client is not initialized', async () => {
  oidc.client = undefined;

  expect(() => oidc.getInitializedClient()).toThrowError('OIDC client is not initialized');
});

test('ensureClientInitialized should reuse an in-flight initialization promise', async () => {
  oidc.client = undefined;
  oidc.clientInitializationPromise = Promise.resolve();
  const discoverClientSpy = vi.spyOn(oidc, 'discoverClient');

  await oidc.ensureClientInitialized();

  expect(discoverClientSpy).not.toHaveBeenCalled();
});

test('ensureClientInitialized should preserve a newer initialization promise when an older attempt settles', async () => {
  oidc.client = undefined;
  let resolveDiscovery!: () => void;
  const discoveryPromise = new Promise<void>((resolve) => {
    resolveDiscovery = resolve;
  });
  const discoverClientSpy = vi
    .spyOn(oidc, 'discoverClient')
    .mockReturnValue(discoveryPromise as Promise<any>);

  const initialization = oidc.ensureClientInitialized();
  const replacementPromise = Promise.resolve();
  oidc.clientInitializationPromise = replacementPromise;
  resolveDiscovery();

  await initialization;

  expect(discoverClientSpy).toHaveBeenCalledTimes(1);
  expect(oidc.clientInitializationPromise).toBe(replacementPromise);
});

test('ensureClientInitialized should share a single discovery attempt across concurrent callers', async () => {
  oidc.client = undefined;
  let resolveDiscovery!: () => void;
  const discoveryPromise = new Promise<void>((resolve) => {
    resolveDiscovery = resolve;
  });
  const discoverClientSpy = vi
    .spyOn(oidc, 'discoverClient')
    .mockReturnValue(discoveryPromise as Promise<any>);

  const firstInitialization = oidc.ensureClientInitialized();
  const secondInitialization = oidc.ensureClientInitialized();
  resolveDiscovery();

  await expect(Promise.all([firstInitialization, secondInitialization])).resolves.toEqual([
    undefined,
    undefined,
  ]);
  expect(discoverClientSpy).toHaveBeenCalledTimes(1);
});

test('getAllowedAuthorizationRedirects should tolerate malformed urls and normalize root endpoint path', () => {
  oidc.configuration = {
    ...configurationValid,
    discovery: 'not-a-valid-url',
  };
  oidc.client = {
    serverMetadata: () => ({
      authorization_endpoint: 'https://idp.example.com/',
      issuer: 'not-a-valid-issuer-url',
    }),
  } as any;

  const redirects = oidc.getAllowedAuthorizationRedirects();

  expect(redirects.strictEndpoints.has('https://idp.example.com/')).toBe(true);
  expect(redirects.allowedOrigins.has('https://idp.example.com')).toBe(true);
});

test('getAllowedAuthorizationRedirects should return empty allowlists when metadata client is unavailable', () => {
  oidc.configuration = {
    ...configurationValid,
    discovery: 'not-a-valid-url',
  };
  oidc.client = undefined as any;

  const redirects = oidc.getAllowedAuthorizationRedirects();

  expect(redirects.strictEndpoints.size).toBe(0);
  expect(redirects.allowedOrigins.size).toBe(0);
});

test('isAllowedAuthorizationRedirect should reject non-http protocols', () => {
  const allowed = oidc.isAllowedAuthorizationRedirect(new URL('javascript:alert(1)'));
  expect(allowed).toBe(false);
});

test('isAllowedAuthorizationRedirect should require authorization endpoint metadata', () => {
  oidc.client = new Configuration(
    {
      issuer: 'https://issuer.example.com',
    },
    'dd-client',
    'dd-secret',
    ClientSecretPost('dd-secret'),
  );

  const allowed = oidc.isAllowedAuthorizationRedirect(new URL('https://idp/auth'));

  expect(allowed).toBe(false);
});

test('verify should return user on valid token', async () => {
  vi.spyOn(oidc, 'verifyBearerAccessToken').mockResolvedValue({});
  openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'test@example.com' });

  const done = vi.fn();
  await oidc.verify('valid-token', done);

  expect(done).toHaveBeenCalledWith(null, { username: 'test@example.com' });
});

test('verify should return false on invalid token', async () => {
  vi.spyOn(oidc, 'verifyBearerAccessToken').mockResolvedValue({});
  openidClientMock.fetchUserInfo = vi.fn().mockRejectedValue(new Error('Invalid token'));
  oidc.log = { warn: vi.fn() };

  const done = vi.fn();
  await oidc.verify('invalid-token', done);

  expect(done).toHaveBeenCalledWith(null, false);
});

test.each([
  [
    'email present',
    { email: 'user@example.com', sub: 'sub-123' },
    { username: 'user@example.com' },
  ],
  [
    'email absent, sub present',
    { sub: 'sub-abc-service-account' },
    { username: 'sub-abc-service-account' },
  ],
  ['email and sub both absent', {}, { username: 'unknown' }],
])(
  'getUserFromAccessToken should return correct user when %s',
  async (_label, mockUserInfo, expected) => {
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue(mockUserInfo);

    const user = await oidc.getUserFromAccessToken('token');
    expect(user).toEqual(expected);
  },
);

test('getUserFromAccessToken should pass skipSubjectCheck when no expectedSubject is provided (bearer path)', async () => {
  openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });

  await oidc.getUserFromAccessToken('bearer-token');

  expect(openidClientMock.fetchUserInfo).toHaveBeenCalledWith(
    oidc.client,
    'bearer-token',
    openidClientMock.skipSubjectCheck,
  );
});

test('getUserFromAccessToken should pass expectedSubject when provided (login path)', async () => {
  openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });

  await oidc.getUserFromAccessToken('access-token', 'sub-123');

  expect(openidClientMock.fetchUserInfo).toHaveBeenCalledWith(
    oidc.client,
    'access-token',
    'sub-123',
  );
});

test('getUserFromAccessToken should fall back to skipSubjectCheck when expectedSubject is an empty string', async () => {
  openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });

  await oidc.getUserFromAccessToken('access-token', '');

  expect(openidClientMock.fetchUserInfo).toHaveBeenCalledWith(
    oidc.client,
    'access-token',
    openidClientMock.skipSubjectCheck,
  );
});

test('redirect should persist oidc checks in session before responding', async () => {
  const save = vi.fn((cb) => cb());
  const req = createReq({ session: { save } });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(req.session.oidc.default).toBeDefined();
  expect(req.session.oidc.default.pending).toBeDefined();
  expect(Object.keys(req.session.oidc.default.pending)).toHaveLength(1);
  expect(
    req.session.oidc.default.pending[Object.keys(req.session.oidc.default.pending)[0]].codeVerifier,
  ).toBeDefined();
  expect(save).toHaveBeenCalledTimes(1);
  expectDefaultRedirectPayload(res);
  expect(res.status).not.toHaveBeenCalled();
});

test('redirect should preserve pending checks from concurrent requests on the same session', async () => {
  openidClientMock.randomPKCECodeVerifier = vi
    .fn()
    .mockReturnValueOnce('code-verifier-1')
    .mockReturnValueOnce('code-verifier-2');

  const persistedOidcState: any = {};
  const createSession = () => {
    const session: any = {
      oidc: JSON.parse(JSON.stringify(persistedOidcState.oidc || {})),
    };
    session.reload = vi.fn((cb) => {
      setTimeout(() => {
        session.oidc = JSON.parse(JSON.stringify(persistedOidcState.oidc || {}));
        cb();
      }, 0);
    });
    session.save = vi.fn((cb) => {
      setTimeout(() => {
        persistedOidcState.oidc = JSON.parse(JSON.stringify(session.oidc || {}));
        cb();
      }, 0);
    });
    return session;
  };

  const req1: any = createReq({ sessionID: 'shared-session-id', session: createSession() });
  const req2: any = createReq({ sessionID: 'shared-session-id', session: createSession() });
  const res1 = createRes();
  const res2 = createRes();

  await Promise.all([oidc.redirect(req1, res1), oidc.redirect(req2, res2)]);

  expect(Object.keys(persistedOidcState.oidc.default.pending)).toHaveLength(2);
  expect(res1.status).not.toHaveBeenCalled();
  expect(res2.status).not.toHaveBeenCalled();
});

test('redirect should redact sensitive query params in debug log', async () => {
  const urlWithSecrets = new URL(
    'https://idp/auth?redirect_uri=https%3A%2F%2Fdd.example.com%2Fcb&scope=openid&client_id=my-secret-id&code_challenge=abc123&state=xyz789&code_challenge_method=S256',
  );
  openidClientMock.buildAuthorizationUrl = vi.fn().mockReturnValue(urlWithSecrets);
  const req = createReq({ session: { save: vi.fn((cb) => cb()) } });
  const res = createRes();

  await oidc.redirect(req, res);

  const debugMsg = oidc.log.debug.mock.calls[0][0];
  expect(debugMsg).toContain('[REDACTED]');
  expect(debugMsg).not.toContain('my-secret-id');
  expect(debugMsg).not.toContain('abc123');
  expect(debugMsg).not.toContain('xyz789');
  expect(debugMsg).toContain('redirect_uri');
  expect(debugMsg).toContain('scope=openid');
});

test('redirect should redact sensitive params in warn log for rejected redirect', async () => {
  const urlWithSecrets = new URL(
    'https://evil.example.com/auth?client_id=my-secret-id&state=xyz789',
  );
  openidClientMock.buildAuthorizationUrl = vi.fn().mockReturnValue(urlWithSecrets);
  const req = createReq({ session: { save: vi.fn((cb) => cb()) } });
  const res = createRes();

  await oidc.redirect(req, res);

  const warnMsg = oidc.log.warn.mock.calls[0][0];
  expect(warnMsg).toContain('[REDACTED]');
  expect(warnMsg).not.toContain('my-secret-id');
  expect(warnMsg).not.toContain('xyz789');
});

test('redirect should redact malformed authorization urls in logs', async () => {
  openidClientMock.buildAuthorizationUrl = vi.fn().mockReturnValue({ href: '%' });
  const req = createReq({ session: { save: vi.fn((cb) => cb()) } });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(oidc.log.debug).toHaveBeenCalledWith(expect.stringContaining('[unparseable URL]'));
  expect(oidc.log.warn).toHaveBeenCalledWith(expect.stringContaining('[unparseable URL]'));
  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({
    error: 'Unable to initialize OIDC session',
    code: 'internal-error',
  });
});

test('redirect should reject unexpected authorization redirect host', async () => {
  openidClientMock.buildAuthorizationUrl = vi
    .fn()
    .mockReturnValue(new URL('https://evil.example.com/auth'));
  const req = createReq({ session: { save: vi.fn((cb) => cb()) } });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({
    error: 'Unable to initialize OIDC session',
    code: 'internal-error',
  });
});

test('redirect should reject non-http authorization redirect urls', async () => {
  openidClientMock.buildAuthorizationUrl = vi.fn().mockReturnValue(new URL('javascript:alert(1)'));
  const req = createReq({ session: { save: vi.fn((cb) => cb()) } });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({
    error: 'Unable to initialize OIDC session',
    code: 'internal-error',
  });
});

test('redirect should reject authorization redirects when authorization endpoint metadata is missing', async () => {
  oidc.client = new Configuration(
    {
      issuer: 'https://issuer.example.com',
    },
    'dd-client',
    'dd-secret',
    ClientSecretPost('dd-secret'),
  );
  openidClientMock.buildAuthorizationUrl = vi.fn().mockReturnValue(new URL('https://idp/auth'));
  const req = createReq({ session: { save: vi.fn((cb) => cb()) } });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({
    error: 'Unable to initialize OIDC session',
    code: 'internal-error',
  });
});

test('callback should fail with explicit message when callback state is missing', async () => {
  const session = createSessionWithPending({
    state1: createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC callback is missing state. Please retry authentication.');
});

test('callback should return explicit error when oidc checks are missing', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn();

  const req = createCallbackReq(undefined, {});
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session is missing or expired. Please retry authentication.');
});

test('callback should authenticate using matching state when multiple auth redirects are pending', async () => {
  openidClientMock.randomPKCECodeVerifier = vi
    .fn()
    .mockReturnValueOnce('code-verifier-1')
    .mockReturnValueOnce('code-verifier-2');
  mockSuccessfulGrant(openidClientMock);

  const session = { save: vi.fn((cb) => cb()) };
  const resRedirect = createRes();

  await oidc.redirect(createReq({ session }), resRedirect);
  await oidc.redirect(createReq({ session }), resRedirect);

  const stateByCodeVerifier = Object.fromEntries(
    Object.entries(session.oidc.default.pending).map(([state, check]: any) => [
      check.codeVerifier,
      state,
    ]),
  );
  const firstState = stateByCodeVerifier['code-verifier-1'];
  const secondState = stateByCodeVerifier['code-verifier-2'];

  const req = createCallbackReq(`/auth/oidc/default/cb?code=abc&state=${firstState}`, session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).toHaveBeenCalledWith(
    oidc.client,
    expect.any(URL),
    {
      pkceCodeVerifier: 'code-verifier-1',
      expectedState: firstState,
    },
  );
  expect(req.session.oidc.default.pending[firstState]).toBeUndefined();
  expect(req.session.oidc.default.pending[secondState]).toBeDefined();
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('callback should support legacy single-check session shape', async () => {
  mockSuccessfulGrant(openidClientMock);

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=legacy-state', {
    oidc: {
      default: {
        state: 'legacy-state',
        codeVerifier: 'legacy-code-verifier',
      },
    },
  });
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).toHaveBeenCalledWith(
    oidc.client,
    expect.any(URL),
    {
      pkceCodeVerifier: 'legacy-code-verifier',
      expectedState: 'legacy-state',
    },
  );
  expect(req.session.oidc.default).toBeUndefined();
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('callback should return explicit error when callback state does not match session checks', async () => {
  const session = createSessionWithPending({
    knownState: createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=unknown-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session state mismatch or expired. Please retry authentication.');
});

test('callback should reject when pending check guard reports a missing entry', async () => {
  const session = createSessionWithPending({
    knownState: createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=unknown-state', session);
  const res = createRes();
  const originalHasOwn = Object.hasOwn;
  const hasOwnSpy = vi
    .spyOn(Object, 'hasOwn')
    .mockImplementation((value: any, key: PropertyKey) => {
      if (key === 'unknown-state') {
        return true;
      }
      return originalHasOwn(value, key);
    });

  try {
    await oidc.callback(req, res);
  } finally {
    hasOwnSpy.mockRestore();
  }

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session state mismatch or expired. Please retry authentication.');
});

test('callback should reject malformed pending checks from session storage', async () => {
  const session = {
    oidc: {
      default: {
        pending: {
          'bad state': createPendingCheck('invalid-entry'),
          validstate: {
            state: 'different-state',
            codeVerifier: 'code-verifier',
            createdAt: Date.now(),
          },
        },
      },
    },
  };
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=validstate', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session state mismatch or expired. Please retry authentication.');
});

test('callback should reject state tokens shorter than 8 characters', async () => {
  const session = createSessionWithPending({
    a: createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=a', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC callback is missing state. Please retry authentication.');
});

test('callback should reject pending checks older than 5 minutes', async () => {
  const session = createSessionWithPending({
    'valid-state': {
      state: 'valid-state',
      codeVerifier: 'expired-code-verifier',
      createdAt: Date.now() - (5 * 60 * 1000 + 1),
    },
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session state mismatch or expired. Please retry authentication.');
});

test('callback should accept pending checks without numeric createdAt', async () => {
  mockSuccessfulGrant(openidClientMock);

  const session = {
    save: vi.fn((cb) => cb()),
    oidc: {
      default: {
        pending: {
          'valid-state': {
            codeVerifier: 'code-verifier-without-created-at',
          },
        },
      },
    },
  };
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).toHaveBeenCalledWith(
    oidc.client,
    expect.any(URL),
    {
      pkceCodeVerifier: 'code-verifier-without-created-at',
      expectedState: 'valid-state',
    },
  );
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('redirect should not wait forever when previous session lock never settles', async () => {
  vi.useFakeTimers();
  const originalMapGet = Map.prototype.get;
  let injectedNeverSettlingLock = false;
  const neverSettlingLock = new Promise<void>(() => undefined);
  const mapGetSpy = vi.spyOn(Map.prototype, 'get').mockImplementation(function (key) {
    if (!injectedNeverSettlingLock && key === 'never-settling-session-lock') {
      injectedNeverSettlingLock = true;
      return neverSettlingLock;
    }
    return originalMapGet.call(this, key);
  });

  try {
    const req = createReq({
      sessionID: 'never-settling-session-lock',
      session: {
        reload: vi.fn((cb) => cb()),
        save: vi.fn((cb) => cb()),
      },
    });
    const res = createRes();
    const redirectPromise = oidc.redirect(req, res);
    let settled = false;
    redirectPromise.finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(60 * 1000);
    await Promise.resolve();

    expect(settled).toBe(true);
    await redirectPromise;
    expectDefaultRedirectPayload(res);
    expect(res.status).not.toHaveBeenCalled();
  } finally {
    mapGetSpy.mockRestore();
    vi.useRealTimers();
  }
});

test('redirect should recover when a stale rejected lock promise exists', async () => {
  const originalMapGet = Map.prototype.get;
  let injectedRejectedLock = false;
  const mapGetSpy = vi.spyOn(Map.prototype, 'get').mockImplementation(function (key) {
    if (!injectedRejectedLock && key === 'stale-session-lock') {
      injectedRejectedLock = true;
      return Promise.reject(new Error('stale lock'));
    }
    return originalMapGet.call(this, key);
  });

  try {
    const req = createReq({
      sessionID: 'stale-session-lock',
      session: {
        reload: vi.fn((cb) => cb()),
        save: vi.fn((cb) => cb()),
      },
    });
    const res = createRes();

    await oidc.redirect(req, res);

    expectDefaultRedirectPayload(res);
    expect(res.status).not.toHaveBeenCalled();
  } finally {
    mapGetSpy.mockRestore();
  }
});

test('callback should proceed when session object disappears before cleanup', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({ access_token: 'token' });
  openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  openidClientMock.authorizationCodeGrant.mockImplementation(async () => {
    req.session = undefined;
    return { access_token: 'token' };
  });
  const res = createRes();

  await oidc.callback(req, res);

  expect(req.session).toBeUndefined();
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('callback should proceed when session key is removed before cleanup', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({ access_token: 'token' });
  openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });

  const session = {
    save: vi.fn((cb) => cb()),
    oidc: {
      default: {
        pending: {
          'valid-state': createPendingCheck(),
        },
      },
    },
  };
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  openidClientMock.authorizationCodeGrant.mockImplementation(async () => {
    delete req.session.oidc.default;
    return { access_token: 'token' };
  });
  const res = createRes();

  await oidc.callback(req, res);

  expect(req.session.oidc.default).toBeUndefined();
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('callback should preserve other oidc strategy checks when current strategy key disappears', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({ access_token: 'token' });
  openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });

  const session = {
    save: vi.fn((cb) => cb()),
    oidc: {
      default: {
        pending: {
          'valid-state': createPendingCheck(),
        },
      },
      other: {
        pending: {
          'other-state': createPendingCheck('other-code-verifier'),
        },
      },
    },
  };
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  openidClientMock.authorizationCodeGrant.mockImplementation(async () => {
    delete req.session.oidc.default;
    return { access_token: 'token' };
  });
  const res = createRes();

  await oidc.callback(req, res);

  expect(req.session.oidc.default).toBeUndefined();
  expect(req.session.oidc.other).toBeDefined();
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('callback should fall back to slash redirect when public url is empty', async () => {
  mockSuccessfulGrant(openidClientMock);

  const getPublicUrlSpy = vi
    .spyOn(configuration, 'getPublicUrl')
    .mockReturnValueOnce('https://dd.example.com')
    .mockReturnValueOnce('');

  try {
    const session = createSessionWithPending({
      'valid-state': createPendingCheck(),
    });
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    const res = createRes();

    await oidc.callback(req, res);

    expect(res.redirect).toHaveBeenCalledWith('/');
  } finally {
    getPublicUrlSpy.mockRestore();
  }
});

test.each([
  ['forwards the prefix', '/drydock'],
  ['strips the prefix', ''],
])(
  'callback keeps the base path in the token exchange URL when the proxy %s',
  async (_shape, upstreamPrefix) => {
    mockSuccessfulGrant(openidClientMock);
    const getPublicUrlSpy = vi
      .spyOn(configuration, 'getPublicUrl')
      .mockReturnValue('https://dd.example.com/drydock');

    try {
      const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
      const req = createCallbackReq(
        `${upstreamPrefix}/auth/oidc/default/cb?code=abc&state=valid-state`,
        session,
      );
      req.url = req.originalUrl;
      createBasePathMiddleware('/drydock')(req, {} as never, () => {});

      await oidc.callback(req, createRes());

      const callbackUrl = openidClientMock.authorizationCodeGrant.mock.calls[0][1] as URL;
      expect(callbackUrl.href).toBe(
        'https://dd.example.com/drydock/auth/oidc/default/cb?code=abc&state=valid-state',
      );
    } finally {
      getPublicUrlSpy.mockRestore();
    }
  },
);

test('callback should return 401 when login fails with error', async () => {
  mockSuccessfulGrant(openidClientMock);

  const { session } = await performRedirect(oidc, openidClientMock);

  const state = Object.keys(session.oidc.default.pending)[0];
  failSessionPersistence(session, 'login failed');
  const req = createCallbackReq(`/auth/oidc/default/cb?code=abc&state=${state}`, session);
  const res = createRes();

  await oidc.callback(req, res);

  expect401Json(res);
});

test('callback should redact sensitive token values from login error logs', async () => {
  mockSuccessfulGrant(openidClientMock);

  const { session } = await performRedirect(oidc, openidClientMock);

  const state = Object.keys(session.oidc.default.pending)[0];
  failSessionPersistence(
    session,
    'login failed: access_token=secret-access refresh_token=secret-refresh id_token=secret-id',
  );
  const req = createCallbackReq(`/auth/oidc/default/cb?code=abc&state=${state}`, session);
  const res = createRes();

  await oidc.callback(req, res);

  expect401Json(res);
  const warnMsg = oidc.log.warn.mock.calls.at(-1)?.[0];
  expect(warnMsg).toContain('[REDACTED]');
  expect(warnMsg).not.toContain('secret-access');
  expect(warnMsg).not.toContain('secret-refresh');
  expect(warnMsg).not.toContain('secret-id');
});

test('callback should evict oldest sessions when concurrent session cap is reached', async () => {
  mockSuccessfulGrant(openidClientMock);

  const getServerConfigurationSpy = vi.spyOn(configuration, 'getServerConfiguration');
  getServerConfigurationSpy.mockReturnValue({
    session: {
      maxconcurrentsessions: 2,
    },
  } as ReturnType<typeof configuration.getServerConfiguration>);

  try {
    const session = createSessionWithPending({
      'valid-state': createPendingCheck(),
    });
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    req.sessionID = 'current-session';
    req.sessionStore = {
      all: vi.fn((done) =>
        done(null, {
          'session-oldest': {
            passport: {
              user: JSON.stringify({ username: 'user@example.com' }),
            },
            cookie: {
              expires: '2026-01-01T00:00:00.000Z',
            },
          },
          'session-newer': {
            passport: {
              user: JSON.stringify({ username: 'user@example.com' }),
            },
            cookie: {
              expires: '2026-01-02T00:00:00.000Z',
            },
          },
          'other-user-session': {
            passport: {
              user: JSON.stringify({ username: 'other@example.com' }),
            },
            cookie: {
              expires: '2026-01-03T00:00:00.000Z',
            },
          },
        }),
      ),
      destroy: vi.fn((_sid, done) => done()),
    };
    const res = createRes();

    await oidc.callback(req, res);

    expect(req.sessionStore.destroy).toHaveBeenCalledTimes(1);
    expect(req.sessionStore.destroy).toHaveBeenCalledWith('session-oldest', expect.any(Function));
    expectPersistedUser(req.session, 'user@example.com');
    expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
  } finally {
    getServerConfigurationSpy.mockRestore();
  }
});

test('callback should set long-lived cookie when rememberMe is true', async () => {
  mockSuccessfulGrant(openidClientMock);

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  session.cookie = {};
  session.rememberMe = true;

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(req.session.cookie.maxAge).toBe(3600 * 1000 * 24 * 30);
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('callback should regenerate the session before completing login', async () => {
  mockSuccessfulGrant(openidClientMock);

  const regenerate = vi.fn((done) => done());
  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  session.regenerate = regenerate;

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(regenerate).toHaveBeenCalledTimes(1);
  expectPersistedUser(req.session, 'user@example.com');
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('callback should return 401 when session regeneration fails', async () => {
  mockSuccessfulGrant(openidClientMock);

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  session.regenerate = vi.fn((done) => done(new Error('session regenerate failed')));

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(session.regenerate).toHaveBeenCalledTimes(1);
  expect401Json(res);
});

test('callback should convert cookie to session cookie when rememberMe is false', async () => {
  mockSuccessfulGrant(openidClientMock);

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  session.cookie = { maxAge: 12345, expires: new Date() };
  session.rememberMe = false;

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(req.session.cookie.expires).toBe(false);
  expect(req.session.cookie.maxAge).toBeNull();
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('callback should return 401 when authorizationCodeGrant throws', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockRejectedValue(new Error('grant failed'));

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect401Json(res);
});

test('callback should redact sensitive token values from authorizationCodeGrant error logs', async () => {
  openidClientMock.authorizationCodeGrant = vi
    .fn()
    .mockRejectedValue(
      new Error(
        'grant failed: https://idp.example.com/callback?access_token=secret-access&refresh_token=secret-refresh&id_token=secret-id&state=secret-state',
      ),
    );

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect401Json(res);
  const warnMsg = oidc.log.warn.mock.calls.at(-1)?.[0];
  expect(warnMsg).toContain('[REDACTED]');
  expect(warnMsg).not.toContain('secret-access');
  expect(warnMsg).not.toContain('secret-refresh');
  expect(warnMsg).not.toContain('secret-id');
  expect(warnMsg).not.toContain('secret-state');
});

test('callback should return 401 when authorizationCodeGrant rejects with non-Error', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockRejectedValue(null);

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect401Json(res);
  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('Error when logging the user [unknown error]'),
  );
});

test.each([
  ['session is unavailable', {}],
  ['session save fails', { session: { save: vi.fn((cb) => cb(new Error('save failed'))) } }],
])('redirect should respond with 500 when %s', async (_label, reqOverrides) => {
  const req = createReq(reqOverrides);
  const res = createRes();

  await oidc.redirect(req, res);

  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({
    error: 'Unable to initialize OIDC session',
    code: 'internal-error',
  });
});

test('redirect should respond with 500 when session save throws non-Error', async () => {
  const req = createReq({
    session: {
      save: vi.fn(() => {
        throw null;
      }),
    },
  });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({
    error: 'Unable to initialize OIDC session',
    code: 'internal-error',
  });
  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('Unable to initialize OIDC session (unknown error)'),
  );
});

test('redirect should recover from session reload error by regenerating', async () => {
  const regenerate = vi.fn((cb) => cb());
  const save = vi.fn((cb) => cb());
  const req = createReq({
    session: {
      reload: vi.fn((cb) => cb(new Error('corrupt session'))),
      regenerate,
      save,
    },
  });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(regenerate).toHaveBeenCalledTimes(1);
  expectDefaultRedirectPayload(res);
  expect(res.status).not.toHaveBeenCalled();
});

test('redirect should recover from session reload error even without regenerate', async () => {
  const save = vi.fn((cb) => cb());
  const req = createReq({
    session: {
      reload: vi.fn((cb) => cb(new Error('corrupt session'))),
      save,
    },
  });
  const res = createRes();

  await oidc.redirect(req, res);

  expectDefaultRedirectPayload(res);
  expect(res.status).not.toHaveBeenCalled();
});

test('callback should return 401 when access_token is missing', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({});

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect401Json(res);
});

test('callback should pass id_token sub as expectedSubject to fetchUserInfo', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
    access_token: 'access-token',
    claims: () => ({ sub: 'verified-sub-from-idtoken' }),
  });
  openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.fetchUserInfo).toHaveBeenCalledWith(
    oidc.client,
    'access-token',
    'verified-sub-from-idtoken',
  );
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

describe('callback records the provider session for back-channel logout', () => {
  async function loginWithClaims(claims: Record<string, unknown> | undefined) {
    openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
      access_token: 'access-token',
      claims: () => claims,
    });
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });
    const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
    await oidc.callback(
      createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session),
      createRes(),
    );
    return JSON.parse((session as any).passport.user);
  }

  test('stores the ID token sid and sub on the session identity', async () => {
    const user = await loginWithClaims({ sub: 'idp-user-1', sid: 'idp-session-1' });
    expect(user).toMatchObject({
      idpSidHash: hashIdpValue('idp-session-1'),
      idpSubHash: hashIdpValue('idp-user-1'),
    });
    // The ids themselves are not kept on the session.
    expect(user).not.toHaveProperty('idpSid');
    expect(user).not.toHaveProperty('idpSub');
  });

  test('stores only the sub digest when the provider sends no sid', async () => {
    const user = await loginWithClaims({ sub: 'idp-user-1' });
    expect(user.idpSubHash).toBe(hashIdpValue('idp-user-1'));
    expect(user).not.toHaveProperty('idpSidHash');
  });

  test('stores the issuer and client for a login that has only a sid', async () => {
    const user = await loginWithClaims({ sid: 'idp-session-1' });
    expect(user).toMatchObject({
      idpSidHash: hashIdpValue('idp-session-1'),
      idpIssHash: hashIdpValue('https://idp.example.com'),
      idpClientIdHash: hashIdpValue('123465798'),
    });
    expect(user).not.toHaveProperty('idpSubHash');
  });

  test('stores neither when the ID token has no claims', async () => {
    const user = await loginWithClaims(undefined);
    expect(user).not.toHaveProperty('idpSidHash');
    expect(user).not.toHaveProperty('idpSubHash');
  });

  test('leaves out an id that is empty or not a string', async () => {
    const user = await loginWithClaims({ sub: 'idp-user-1', sid: '' });
    expect(user).not.toHaveProperty('idpSidHash');
    expect(user.idpSubHash).toBe(hashIdpValue('idp-user-1'));
    const numeric = await loginWithClaims({ sub: 42, sid: 7 });
    expect(numeric).not.toHaveProperty('idpSidHash');
    expect(numeric).not.toHaveProperty('idpSubHash');
  });

  test('stores the issuer and client the login was verified against, and when it completed', async () => {
    const before = Date.now();
    const user = await loginWithClaims({ sub: 'idp-user-1', sid: 'idp-session-1' });
    expect(user).toMatchObject({
      idpIssHash: hashIdpValue('https://idp.example.com'),
      idpClientIdHash: hashIdpValue('123465798'),
    });
    expect(user.issuedAt).toBeGreaterThanOrEqual(before);
    expect(user.issuedAt).toBeLessThanOrEqual(Date.now());
  });

  test('stores the issuer and client for a login that has only a sub', async () => {
    const user = await loginWithClaims({ sub: 'idp-user-1' });
    expect(user).toMatchObject({
      idpIssHash: hashIdpValue('https://idp.example.com'),
      idpClientIdHash: hashIdpValue('123465798'),
    });
  });

  test('stores no issuer or client when there is nothing for a logout to match', async () => {
    const user = await loginWithClaims(undefined);
    expect(user).not.toHaveProperty('idpIssHash');
    expect(user).not.toHaveProperty('idpClientIdHash');
    expect(typeof user.issuedAt).toBe('number');
  });

  test('stores a client id of any length, as a digest', async () => {
    const clientid = 'c'.repeat(5000);
    oidc.configuration = { ...oidc.configuration, clientid };
    const user = await loginWithClaims({ sub: 'idp-user-1' });
    expect(user.idpClientIdHash).toBe(hashIdpValue(clientid));
    expect(user.idpClientIdHash).toHaveLength(64);
    expect(user.idpIssHash).toBe(hashIdpValue('https://idp.example.com'));
  });

  test('stores an issuer of any length, as a digest', async () => {
    const issuer = `https://idp.example.com/${'i'.repeat(5000)}`;
    oidc.client = new Configuration(
      { issuer, authorization_endpoint: `${issuer}/auth`, jwks_uri: `${issuer}/jwks` },
      '123465798',
      'secret',
    );
    const user = await loginWithClaims({ sub: 'idp-user-1' });
    expect(user.idpIssHash).toBe(hashIdpValue(issuer));
  });

  describe('a sid or sub of any length', () => {
    test('is stored as a digest, so the session can still be found by a logout', async () => {
      const longSid = 's'.repeat(2000);
      const longSub = 'x'.repeat(2000);
      const user = await loginWithClaims({ sub: longSub, sid: longSid });

      expect(user.idpSidHash).toBe(hashIdpValue(longSid));
      expect(user.idpSubHash).toBe(hashIdpValue(longSub));
      expect(user.idpSidHash).toHaveLength(64);
      expect(user.idpSubHash).toHaveLength(64);
      expect(JSON.stringify(user)).not.toContain(longSid);
      expect(JSON.stringify(user)).not.toContain(longSub);
    });

    test('says nothing in the log when one is dropped for being empty or not a string', async () => {
      await loginWithClaims({ sub: 'idp-user-1', sid: '' });
      await loginWithClaims({ sub: 7, sid: 7 });
      expect(oidc.log.warn).not.toHaveBeenCalled();
    });
  });

  describe('a logout that arrived while the login was in flight', () => {
    async function loginAfterLogout(
      claims: Record<string, unknown>,
      markedSid: string | null,
      subjectLoggedOutAtMs?: number,
    ) {
      openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
        access_token: 'access-token',
        claims: () => claims,
      });
      openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });
      if (markedSid !== null) {
        oidc.logoutMarkers.add(
          ExpiringKeySet.keyFor('https://idp.example.com', markedSid),
          Date.now(),
          Date.now() + 60_000,
        );
      }
      if (subjectLoggedOutAtMs !== undefined) {
        oidc.logoutSubjectMarkers.add(
          subjectLogoutKey('https://idp.example.com', '123465798', 'idp-user-1'),
          Date.now(),
          Date.now() + 60_000,
          subjectLoggedOutAtMs,
        );
      }
      const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
      const res = createRes();
      await oidc.callback(
        createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session),
        res,
      );
      return { session: session as any, res };
    }

    test('refuses the login, writes no session and says so in the log', async () => {
      const { session, res } = await loginAfterLogout(
        { sub: 'idp-user-1', sid: 'idp-session-1' },
        'idp-session-1',
      );

      expect401Json(res);
      expect(res.redirect).not.toHaveBeenCalled();
      expect(session.passport).toBeUndefined();
      expect(oidc.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('already logged that session out'),
      );
    });

    test('lets a login of another provider session through', async () => {
      const { session, res } = await loginAfterLogout(
        { sub: 'idp-user-1', sid: 'idp-session-2' },
        'idp-session-1',
      );

      expect(res.redirect).toHaveBeenCalled();
      expect(session.passport).toBeDefined();
    });

    test('lets a login with no sid through', async () => {
      const { res } = await loginAfterLogout({ sub: 'idp-user-1' }, 'idp-session-1');

      expect(res.redirect).toHaveBeenCalled();
    });

    test('lets a login through once the marker has expired', async () => {
      openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
        access_token: 'access-token',
        claims: () => ({ sub: 'idp-user-1', sid: 'idp-session-1' }),
      });
      openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });
      oidc.logoutMarkers.add(
        ExpiringKeySet.keyFor('https://idp.example.com', 'idp-session-1'),
        Date.now() - 10_000,
        Date.now() - 1,
      );
      const res = createRes();
      await oidc.callback(
        createCallbackReq(
          '/auth/oidc/default/cb?code=abc&state=valid-state',
          createSessionWithPending({ 'valid-state': createPendingCheck() }),
        ),
        res,
      );

      expect(res.redirect).toHaveBeenCalled();
    });

    describe('a logout that named only the subject', () => {
      // The logout was issued at 1_700_000_000 s. With the 30 s of skew, an ID token
      // issued up to 1_700_000_030 s belongs to a login that began before it.
      const loggedOutAtMs = 1_700_000_000_000;
      const claimsIssuedAt = (iat: number | undefined) => ({
        sub: 'idp-user-1',
        ...(iat === undefined ? {} : { iat }),
      });

      test('refuses a login whose ID token was issued before the logout', async () => {
        const { session, res } = await loginAfterLogout(
          claimsIssuedAt(1_699_999_990),
          null,
          loggedOutAtMs,
        );

        expect401Json(res);
        expect(res.redirect).not.toHaveBeenCalled();
        expect(session.passport).toBeUndefined();
        expect(oidc.log.warn).toHaveBeenCalledWith(
          expect.stringContaining('already logged that user out'),
        );
      });

      test('refuses an ID token issued at the end of the skew window', async () => {
        const { res } = await loginAfterLogout(claimsIssuedAt(1_700_000_030), null, loggedOutAtMs);

        expect401Json(res);
      });

      test('lets a login through whose ID token was issued after the skew window', async () => {
        const { session, res } = await loginAfterLogout(
          claimsIssuedAt(1_700_000_031),
          null,
          loggedOutAtMs,
        );

        expect(res.redirect).toHaveBeenCalled();
        expect(session.passport).toBeDefined();
      });

      test('refuses an ID token with no iat, which can not be shown to be newer', async () => {
        const { res } = await loginAfterLogout(claimsIssuedAt(undefined), null, loggedOutAtMs);

        expect401Json(res);
      });

      test('lets another subject through', async () => {
        const { res } = await loginAfterLogout(
          { sub: 'idp-user-2', iat: 1_699_999_990 },
          null,
          loggedOutAtMs,
        );

        expect(res.redirect).toHaveBeenCalled();
      });

      test('lets a login with no sub through', async () => {
        const { res } = await loginAfterLogout({ iat: 1_699_999_990 }, null, loggedOutAtMs);

        expect(res.redirect).toHaveBeenCalled();
      });
    });
  });
});

test('callback should return 401 when fetchUserInfo rejects due to sub mismatch', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
    access_token: 'access-token',
    claims: () => ({ sub: 'expected-sub' }),
  });
  openidClientMock.fetchUserInfo = vi
    .fn()
    .mockRejectedValue(new Error('sub mismatch: expected expected-sub, got attacker-sub'));

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect401Json(res);
});

test('callback should fall back to skipSubjectCheck when token set has no claims() method', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
    access_token: 'access-token',
  });
  openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.fetchUserInfo).toHaveBeenCalledWith(
    oidc.client,
    'access-token',
    openidClientMock.skipSubjectCheck,
  );
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('callback should fall back to skipSubjectCheck when claims() returns undefined', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
    access_token: 'access-token',
    claims: () => undefined,
  });
  openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });

  const session = createSessionWithPending({
    'valid-state': createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.fetchUserInfo).toHaveBeenCalledWith(
    oidc.client,
    'access-token',
    openidClientMock.skipSubjectCheck,
  );
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('initAuthentication should discover and configure client', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));
  openidClientMock.allowInsecureRequests = Symbol('allowInsecureRequests');

  await oidc.initAuthentication();

  const callArgs = openidClientMock.discovery.mock.calls[0];
  expect(callArgs[4].execute).toBeUndefined();
  expect(callArgs[4][openidClientMock.customFetch]).toBeUndefined();
  expect(oidc.logoutUrl).toBe('https://idp/logout');
});

test('initAuthentication should tolerate startup discovery failure and recover on a later redirect without restart', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  const mockClient = {
    serverMetadata: () => ({
      issuer: 'https://idp.example.com',
      authorization_endpoint: 'https://idp/auth',
    }),
  };
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValueOnce(new Error('idp unavailable during startup'))
    .mockResolvedValueOnce(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();
  expect(() => oidc.getAuthenticator(app)).not.toThrow();

  const req = createReq({
    session: {
      save: vi.fn((cb) => cb()),
    },
  });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(openidClientMock.discovery).toHaveBeenCalledTimes(2);
  expectDefaultRedirectPayload(res);
  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('Drydock will retry on the next authentication attempt'),
  );
});

test('initAuthentication should include the nested cause chain in the startup warning', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  const cause = Object.assign(new Error('getaddrinfo ENOTFOUND idp.example.com'), {
    code: 'ENOTFOUND',
  });
  const fetchError = Object.assign(new TypeError('fetch failed'), { cause });
  openidClientMock.discovery = vi.fn().mockRejectedValue(fetchError);

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  expect(oidc.log.warn).toHaveBeenCalledWith(expect.stringMatching(/fetch failed.*ENOTFOUND/));
});

test('validateConfiguration should reject removed HTTP discovery URLs', () => {
  configuration.ddEnvVars.DD_PUBLIC_URL = 'https://drydock.example.com';
  try {
    expect(() =>
      oidc.validateConfiguration({
        ...configurationValid,
        discovery: 'http://dex:5556/dex/.well-known/openid-configuration',
      }),
    ).toThrow(/discovery.*https/i);
  } finally {
    delete configuration.ddEnvVars.DD_PUBLIC_URL;
  }
});

test('initAuthentication should handle missing end session url', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockImplementation(() => {
    throw new Error('not supported');
  });

  await oidc.initAuthentication();

  expect(openidClientMock.discovery).toHaveBeenCalled();
  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('End session url is not supported'),
  );
});

test('initAuthentication should handle non-Error end session url failure', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockImplementation(() => {
    throw null;
  });

  await oidc.initAuthentication();

  expect(openidClientMock.discovery).toHaveBeenCalled();
  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('End session url is not supported (unknown error)'),
  );
});

test('initAuthentication should configure custom fetch when cafile is set', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  const { caPath, cleanup } = await createTemporaryCaFile();
  mockUndiciFetch.mockResolvedValue(new Response(null, { status: 200 }) as Response);
  oidc.configuration = {
    ...configurationValid,
    cafile: caPath,
  };
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));

  try {
    await oidc.initAuthentication();

    const callArgs = openidClientMock.discovery.mock.calls[0];
    const customFetch = callArgs[4][openidClientMock.customFetch];
    expect(typeof customFetch).toBe('function');

    await customFetch('https://idp.example.com/.well-known/openid-configuration', {
      method: 'GET',
    });
    expect(mockUndiciFetch).toHaveBeenCalledWith(
      'https://idp.example.com/.well-known/openid-configuration',
      expect.objectContaining({ dispatcher: expect.anything() }),
    );
    const requestInit = mockUndiciFetch.mock.calls[0][1] as { dispatcher?: unknown };
    expect(getUndiciAgentOptions(requestInit.dispatcher)).toEqual(
      expect.objectContaining({ allowH2: false }),
    );
  } finally {
    await cleanup();
  }
});

test('initAuthentication should configure custom fetch and warn when insecure TLS is enabled', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  mockUndiciFetch.mockResolvedValue(new Response(null, { status: 200 }) as Response);
  oidc.configuration = {
    ...configurationValid,
    insecure: true,
  };
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));

  await oidc.initAuthentication();

  expect(oidc.log.warn).toHaveBeenCalledWith(
    'TLS certificate verification disabled for OIDC - do not use in production',
  );

  const callArgs = openidClientMock.discovery.mock.calls[0];
  const customFetch = callArgs[4][openidClientMock.customFetch];
  expect(typeof customFetch).toBe('function');

  await customFetch('https://idp.example.com/.well-known/openid-configuration', {
    method: 'GET',
  });
  expect(mockUndiciFetch).toHaveBeenCalledWith(
    'https://idp.example.com/.well-known/openid-configuration',
    expect.objectContaining({ dispatcher: expect.anything() }),
  );
  const requestInit = mockUndiciFetch.mock.calls[0][1] as { dispatcher?: unknown };
  expect(getUndiciAgentOptions(requestInit.dispatcher)).toEqual(
    expect.objectContaining({ allowH2: false }),
  );
});

test('initAuthentication should use configured logouturl when end session url is unsupported', async () => {
  oidc.configuration = {
    ...configurationValid,
    logouturl: 'https://idp.example.com/logout',
  };
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockImplementation(() => {
    throw new Error('not supported');
  });

  await oidc.initAuthentication();

  expect(oidc.logoutUrl).toBe('https://idp.example.com/logout');
});

test('getSessionKey should return name when set', () => {
  oidc.name = 'my-oidc';
  expect(oidc.getSessionKey()).toBe('my-oidc');
});

test('callback should use req.url as fallback when originalUrl is missing', async () => {
  mockSuccessfulGrant(openidClientMock);

  const { session } = await performRedirect(oidc, openidClientMock);

  const state = Object.keys(session.oidc.default.pending)[0];
  const req = createReq({
    url: `/auth/oidc/default/cb?code=abc&state=${state}`,
    session,
    login: vi.fn((user, done) => done()),
  });
  const res = createRes();

  await oidc.callback(req, res);
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('redirect should return 500 when session regenerate also fails after reload error', async () => {
  const regenerate = vi.fn((cb) => cb(new Error('regenerate failed')));
  const save = vi.fn((cb) => cb());
  const req = createReq({
    session: {
      reload: vi.fn((cb) => cb(new Error('corrupt session'))),
      regenerate,
      save,
    },
  });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(regenerate).toHaveBeenCalledTimes(1);
  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({
    error: 'Unable to initialize OIDC session',
    code: 'internal-error',
  });
});

test('redirect should skip session lock when sessionID is empty', async () => {
  const save = vi.fn((cb) => cb());
  const req = createReq({ sessionID: '', session: { save } });
  const res = createRes();

  await oidc.redirect(req, res);

  expectDefaultRedirectPayload(res);
});

test('stale lock cleanup timer should delete session lock when operation outlives TTL', async () => {
  vi.useFakeTimers();
  const originalMapGet = Map.prototype.get;
  let injectedNeverSettlingLock = false;
  const neverSettlingLock = new Promise<void>(() => undefined);
  const mapGetSpy = vi.spyOn(Map.prototype, 'get').mockImplementation(function (key) {
    if (!injectedNeverSettlingLock && key === 'stale-ttl-session') {
      injectedNeverSettlingLock = true;
      return neverSettlingLock;
    }
    return originalMapGet.call(this, key);
  });

  // Track whether the lock map entry is deleted during the stale TTL window.
  const mapDeleteSpy = vi.spyOn(Map.prototype, 'delete');

  // Make session.reload never call back so the operation hangs indefinitely.
  // This keeps us inside `await operation()` past the 60s stale lock TTL.
  let resolveReload: ((error?: unknown) => void) | undefined;
  const req = createReq({
    sessionID: 'stale-ttl-session',
    session: {
      reload: vi.fn((cb) => {
        resolveReload = cb;
      }),
      save: vi.fn((cb) => cb()),
    },
  });
  const res = createRes();

  const redirectPromise = oidc.redirect(req, res);

  // Advance past the 10s wait timeout so the operation starts (but hangs on reload).
  await vi.advanceTimersByTimeAsync(10_000);

  // Clear the delete spy call history so we only track deletes from the stale timer.
  mapDeleteSpy.mockClear();

  // Advance to 60s total — the stale lock cleanup timer fires (lines 160-161).
  await vi.advanceTimersByTimeAsync(50_000);

  // The stale lock timer should have called oidcSessionLocks.delete('stale-ttl-session').
  expect(mapDeleteSpy).toHaveBeenCalledWith('stale-ttl-session');

  // Now let the reload callback resolve so the operation completes and the test finishes.
  resolveReload?.();
  await vi.advanceTimersByTimeAsync(0);
  await redirectPromise;

  expectDefaultRedirectPayload(res);

  mapGetSpy.mockRestore();
  mapDeleteSpy.mockRestore();
  vi.useRealTimers();
});

test('stale lock cleanup should not let a third redirect bypass a newer active lock', async () => {
  vi.useFakeTimers();

  let firstReload: ((error?: unknown) => void) | undefined;
  let secondReload: ((error?: unknown) => void) | undefined;
  const firstReq = createReq({
    sessionID: 'replaced-lock-session',
    session: {
      reload: vi.fn((cb) => {
        firstReload = cb;
      }),
      save: vi.fn((cb) => cb()),
    },
  });
  const secondReq = createReq({
    sessionID: 'replaced-lock-session',
    session: {
      reload: vi.fn((cb) => {
        secondReload = cb;
      }),
      save: vi.fn((cb) => cb()),
    },
  });
  const thirdReload = vi.fn((cb) => cb());
  const thirdReq = createReq({
    sessionID: 'replaced-lock-session',
    session: {
      reload: thirdReload,
      save: vi.fn((cb) => cb()),
    },
  });
  const firstRes = createRes();
  const secondRes = createRes();
  const thirdRes = createRes();

  try {
    const firstRedirectPromise = oidc.redirect(firstReq, firstRes);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1);
    const secondRedirectPromise = oidc.redirect(secondReq, secondRes);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(secondReload).toBeDefined();

    await vi.advanceTimersByTimeAsync(49_999);
    const thirdRedirectPromise = oidc.redirect(thirdReq, thirdRes);
    await vi.advanceTimersByTimeAsync(0);

    firstReload?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(thirdReload).not.toHaveBeenCalled();

    secondReload?.();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([firstRedirectPromise, secondRedirectPromise, thirdRedirectPromise]);

    expectDefaultRedirectPayload(firstRes);
    expectDefaultRedirectPayload(secondRes);
    expectDefaultRedirectPayload(thirdRes);
    expect(thirdReload).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test('callback should record oidc success metrics on successful authentication', async () => {
  mockSuccessfulGrant(openidClientMock);
  const { session } = await performRedirect(oidc, openidClientMock);
  const state = Object.keys(session.oidc.default.pending)[0];
  const req = createCallbackReq(`/auth/oidc/default/cb?code=abc&state=${state}`, session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(mockRecordAuthLogin).toHaveBeenCalledWith('success', 'oidc');
  expect(mockObserveAuthLoginDuration).toHaveBeenCalledWith('success', 'oidc', expect.any(Number));
});

test('callback should record oidc invalid metrics when callback state is missing', async () => {
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc', {
    oidc: {
      default: {
        pending: {
          'valid-state': createPendingCheck(),
        },
      },
    },
  });
  const res = createRes();

  await oidc.callback(req, res);

  expect401JsonMessage(res, 'OIDC callback is missing state. Please retry authentication.');
  expect(mockRecordAuthLogin).toHaveBeenCalledWith('invalid', 'oidc');
  expect(mockObserveAuthLoginDuration).toHaveBeenCalledWith('invalid', 'oidc', expect.any(Number));
});

test('callback should record oidc error metrics when session login fails', async () => {
  mockSuccessfulGrant(openidClientMock);
  const { session } = await performRedirect(oidc, openidClientMock);
  const state = Object.keys(session.oidc.default.pending)[0];
  failSessionPersistence(session, 'login failed');
  const req = createCallbackReq(`/auth/oidc/default/cb?code=abc&state=${state}`, session);
  const res = createRes();

  await oidc.callback(req, res);

  expect401Json(res);
  expect(mockRecordAuthLogin).toHaveBeenCalledWith('error', 'oidc');
  expect(mockObserveAuthLoginDuration).toHaveBeenCalledWith('error', 'oidc', expect.any(Number));
});

// --- sanitizeOidcErrorMessage redaction tests ---

test('sanitizeOidcErrorMessage should redact a 10.x.x.x private IP with port in warn log', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:2376'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('[internal-addr]');
  expect(warnCall).not.toContain('10.0.0.5');
});

test('sanitizeOidcErrorMessage should redact a 172.16-31.x.x private IP in warn log', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('connect ETIMEDOUT 172.20.10.1:443'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('[internal-addr]');
  expect(warnCall).not.toContain('172.20.10.1');
});

test('sanitizeOidcErrorMessage should redact a 192.168.x.x private IP in warn log', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('connect ECONNREFUSED 192.168.1.100:8080'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('[internal-addr]');
  expect(warnCall).not.toContain('192.168.1.100');
});

test('sanitizeOidcErrorMessage should not redact a public IP in warn log', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('connect ECONNREFUSED 8.8.8.8:53'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('8.8.8.8');
  expect(warnCall).not.toContain('[internal-addr]');
});

test('sanitizeOidcErrorMessage should redact an absolute filesystem path in warn log', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('error loading /etc/ssl/certs/ca-bundle.pem'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('[path]');
  expect(warnCall).not.toContain('/etc/ssl/certs/ca-bundle.pem');
});

test('sanitizeOidcErrorMessage should still redact token params and Bearer tokens in warn log', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(
      new Error('request failed client_secret=topsecret Authorization: Bearer abc123.token'),
    );

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).not.toContain('topsecret');
  expect(warnCall).not.toContain('abc123.token');
  expect(warnCall).toContain('[REDACTED]');
  expect(warnCall).toContain('Bearer [REDACTED]');
});

// --- Fix 2: sensitive data inside a nested cause chain ---

test('initAuthentication warn log should not expose secrets from a nested cause chain', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;

  // Cause carries a URL with client_secret and a Bearer token in the message
  const cause = new Error(
    'HTTP 401 Unauthorized: https://idp.example.com/token?client_secret=s3cr3t&grant_type=client_credentials Authorization: Bearer supersecrettoken99',
  );
  const fetchError = Object.assign(new TypeError('fetch failed'), { cause });
  openidClientMock.discovery = vi.fn().mockRejectedValue(fetchError);

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  expect(oidc.log.warn).toHaveBeenCalledOnce();
  const warnArg = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;

  // Secrets must not appear
  expect(warnArg).not.toContain('s3cr3t');
  expect(warnArg).not.toContain('supersecrettoken99');

  // Useful context must survive
  expect(warnArg).toContain('fetch failed');
  expect(warnArg).toContain('[REDACTED]');
});

// --- Constant value mutant killers ---

test('OIDC_CHECKS_TTL_MS should be 5 minutes: checks created 1 second ago are still valid', async () => {
  mockSuccessfulGrant(openidClientMock);

  const session = createSessionWithPending({
    'valid-state': {
      state: 'valid-state',
      codeVerifier: 'code-verifier',
      createdAt: Date.now() - 1000, // 1 second old, well within 5 minutes
    },
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).toHaveBeenCalled();
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('OIDC_CHECKS_TTL_MS should be 5 minutes: checks created exactly at TTL boundary are valid', async () => {
  mockSuccessfulGrant(openidClientMock);

  // 4 minutes and 59 seconds old - just inside the 5-minute TTL
  const session = createSessionWithPending({
    'valid-state': {
      state: 'valid-state',
      codeVerifier: 'code-verifier',
      createdAt: Date.now() - (5 * 60 * 1000 - 1000),
    },
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).toHaveBeenCalled();
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

// --- OIDC_STATE_PATTERN regex mutant killers ---

test('isValidStateToken: state token of exactly 8 characters is valid', async () => {
  mockSuccessfulGrant(openidClientMock);

  // exactly 8 chars - minimum length
  const session = createSessionWithPending({
    abcde123: {
      state: 'abcde123',
      codeVerifier: 'code-verifier',
      createdAt: Date.now(),
    },
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=abcde123', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).toHaveBeenCalled();
});

test('isValidStateToken: state token of 7 characters is invalid', async () => {
  const session = createSessionWithPending({
    abcde12: {
      state: 'abcde12',
      codeVerifier: 'code-verifier',
      createdAt: Date.now(),
    },
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=abcde12', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC callback is missing state. Please retry authentication.');
});

test('isValidStateToken: state token with characters outside allowed set is invalid', async () => {
  const session = createSessionWithPending({
    'abc!@#$%1': {
      state: 'abc!@#$%1',
      codeVerifier: 'code-verifier',
      createdAt: Date.now(),
    },
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=abc!@#$%1', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
});

// --- sanitizeOidcErrorMessage regex boundary tests ---

test('sanitizeOidcErrorMessage should redact sensitive query params from HTTPS URLs in error messages', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(
      new Error(
        'fetch failed: https://idp.example.com/token?client_secret=mysecret&grant_type=client_credentials',
      ),
    );

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).not.toContain('mysecret');
  expect(warnCall).toContain('[REDACTED]');
});

test('sanitizeOidcErrorMessage should also redact sensitive query params from HTTP URLs', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('fetch failed: http://idp.internal/auth?client_secret=mysecret'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).not.toContain('mysecret');
  expect(warnCall).toContain('[REDACTED]');
});

test('sanitizeOidcErrorMessage should not redact a plain message with no URLs', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  // A message with no URLs - should be passed through unchanged (modulo sanitizeLogParam)
  openidClientMock.discovery = vi.fn().mockRejectedValue(new Error('connection refused'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('connection refused');
});

test('sanitizeOidcErrorMessage should redact bearer tokens with allowed chars including plus and slash', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('auth failed: Bearer abc123.def+ghi/jkl='));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).not.toContain('abc123.def+ghi/jkl');
  expect(warnCall).toContain('Bearer [REDACTED]');
});

test('sanitizeOidcErrorMessage should NOT redact a bearer token that is not preceded by word boundary', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  // "XBearer token" should NOT be redacted - no word boundary before Bearer
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('scheme is XBearer abc123token'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('XBearer abc123token');
  expect(warnCall).not.toContain('Bearer [REDACTED]');
});

test('sanitizeOidcErrorMessage should redact 172.16.x.x IP (lower boundary of 172.16-31 range)', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('connect ECONNREFUSED 172.16.0.1:443'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('[internal-addr]');
  expect(warnCall).not.toContain('172.16.0.1');
});

test('sanitizeOidcErrorMessage should redact 172.31.x.x IP (upper boundary of 172.16-31 range)', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('connect ETIMEDOUT 172.31.255.255:8080'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('[internal-addr]');
  expect(warnCall).not.toContain('172.31.255.255');
});

test('sanitizeOidcErrorMessage should NOT redact 172.15.x.x IP (below private range)', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('connect ECONNREFUSED 172.15.0.1:443'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('172.15.0.1');
  expect(warnCall).not.toContain('[internal-addr]');
});

test('sanitizeOidcErrorMessage should NOT redact 172.32.x.x IP (above private range)', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('connect ECONNREFUSED 172.32.0.1:443'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('172.32.0.1');
  expect(warnCall).not.toContain('[internal-addr]');
});

test('sanitizeOidcErrorMessage should redact an absolute path with exactly two segments', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  openidClientMock.discovery = vi.fn().mockRejectedValue(new Error('error reading /etc/ca.pem'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('[path]');
  expect(warnCall).not.toContain('/etc/ca.pem');
});

test('sanitizeOidcErrorMessage should NOT redact a single-segment path like /foo', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  // "/foo" has only one segment — should NOT be redacted
  openidClientMock.discovery = vi
    .fn()
    .mockRejectedValue(new Error('path /nope cannot be resolved'));

  await expect(oidc.initAuthentication()).resolves.toBeUndefined();

  const warnCall = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  expect(warnCall).toContain('/nope');
  expect(warnCall).not.toContain('[path]');
});

// --- isNonEmptyString / isValidCheckEntry mutant killers ---

test('isNonEmptyString: empty string should fail validation as state token', async () => {
  const session = createSessionWithPending({
    '': {
      state: '',
      codeVerifier: 'code-verifier',
      createdAt: Date.now(),
    },
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC callback is missing state. Please retry authentication.');
});

// --- getMaxConcurrentSessionsPerUser edge cases ---

test('getMaxConcurrentSessionsPerUser should use default when session config key is absent', async () => {
  mockSuccessfulGrant(openidClientMock);
  const getServerConfigurationSpy = vi.spyOn(configuration, 'getServerConfiguration');
  getServerConfigurationSpy.mockReturnValue(
    {} as ReturnType<typeof configuration.getServerConfiguration>,
  );

  try {
    const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    req.sessionStore = {
      all: vi.fn((done) => done(null, {})),
      destroy: vi.fn((_sid, done) => done()),
    };
    const res = createRes();

    await oidc.callback(req, res);

    // No sessions to evict - just ensure it proceeds normally
    expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
  } finally {
    getServerConfigurationSpy.mockRestore();
  }
});

test('getMaxConcurrentSessionsPerUser should use default when maxconcurrentsessions is 0', async () => {
  mockSuccessfulGrant(openidClientMock);
  const getServerConfigurationSpy = vi.spyOn(configuration, 'getServerConfiguration');
  getServerConfigurationSpy.mockReturnValue({
    session: { maxconcurrentsessions: 0 },
  } as ReturnType<typeof configuration.getServerConfiguration>);

  try {
    const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    req.sessionStore = {
      all: vi.fn((done) => done(null, {})),
      destroy: vi.fn((_sid, done) => done()),
    };
    const res = createRes();

    await oidc.callback(req, res);

    expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
  } finally {
    getServerConfigurationSpy.mockRestore();
  }
});

test.each([0, -2])(
  'getMaxConcurrentSessionsPerUser falls back to the default cap of 5 when maxconcurrentsessions is %s',
  async (configured) => {
    mockSuccessfulGrant(openidClientMock);
    const getServerConfigurationSpy = vi.spyOn(configuration, 'getServerConfiguration');
    getServerConfigurationSpy.mockReturnValue({
      session: { maxconcurrentsessions: configured },
    } as ReturnType<typeof configuration.getServerConfiguration>);

    try {
      const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
      const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
      req.sessionID = 'current-session';
      const stored: Record<string, unknown> = {};
      for (let day = 1; day <= 6; day += 1) {
        stored[`session-${day}`] = {
          passport: { user: JSON.stringify({ username: 'user@example.com' }) },
          cookie: { expires: `2026-01-0${day}T00:00:00.000Z` },
        };
      }
      req.sessionStore = {
        all: vi.fn((done) => done(null, stored)),
        destroy: vi.fn((_sid, done) => done()),
      };
      const res = createRes();

      await oidc.callback(req, res);

      // 6 existing + the new login against a cap of 5 means the 2 oldest go.
      expect(req.sessionStore.destroy).toHaveBeenCalledTimes(2);
      expect(req.sessionStore.destroy).toHaveBeenCalledWith('session-1', expect.any(Function));
      expect(req.sessionStore.destroy).toHaveBeenCalledWith('session-2', expect.any(Function));
    } finally {
      getServerConfigurationSpy.mockRestore();
    }
  },
);

test('getMaxConcurrentSessionsPerUser should use default when maxconcurrentsessions is a float', async () => {
  mockSuccessfulGrant(openidClientMock);
  const getServerConfigurationSpy = vi.spyOn(configuration, 'getServerConfiguration');
  getServerConfigurationSpy.mockReturnValue({
    session: { maxconcurrentsessions: 2.5 },
  } as ReturnType<typeof configuration.getServerConfiguration>);

  try {
    const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    req.sessionStore = {
      all: vi.fn((done) => done(null, {})),
      destroy: vi.fn((_sid, done) => done()),
    };
    const res = createRes();

    await oidc.callback(req, res);

    expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
  } finally {
    getServerConfigurationSpy.mockRestore();
  }
});

test('getMaxConcurrentSessionsPerUser should use default when maxconcurrentsessions is a string', async () => {
  mockSuccessfulGrant(openidClientMock);
  const getServerConfigurationSpy = vi.spyOn(configuration, 'getServerConfiguration');
  getServerConfigurationSpy.mockReturnValue({
    session: { maxconcurrentsessions: '3' },
  } as ReturnType<typeof configuration.getServerConfiguration>);

  try {
    const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    req.sessionStore = {
      all: vi.fn((done) => done(null, {})),
      destroy: vi.fn((_sid, done) => done()),
    };
    const res = createRes();

    await oidc.callback(req, res);

    expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
  } finally {
    getServerConfigurationSpy.mockRestore();
  }
});

// --- validateConfiguration mutant killers ---

test('validateConfiguration should throw when DD_PUBLIC_URL is whitespace-only', async () => {
  const previousPublicUrl = configuration.ddEnvVars.DD_PUBLIC_URL;
  configuration.ddEnvVars.DD_PUBLIC_URL = '   ';
  try {
    expect(() => {
      oidc.validateConfiguration(configurationValid);
    }).toThrowError('DD_PUBLIC_URL must be set when OIDC authentication is configured');
  } finally {
    if (previousPublicUrl === undefined) {
      delete configuration.ddEnvVars.DD_PUBLIC_URL;
    } else {
      configuration.ddEnvVars.DD_PUBLIC_URL = previousPublicUrl;
    }
  }
});

test('validateConfiguration should throw when DD_PUBLIC_URL is a non-string value', async () => {
  const previousPublicUrl = configuration.ddEnvVars.DD_PUBLIC_URL;
  (configuration.ddEnvVars as any).DD_PUBLIC_URL = 42;
  try {
    expect(() => {
      oidc.validateConfiguration(configurationValid);
    }).toThrowError('DD_PUBLIC_URL must be set when OIDC authentication is configured');
  } finally {
    if (previousPublicUrl === undefined) {
      delete configuration.ddEnvVars.DD_PUBLIC_URL;
    } else {
      configuration.ddEnvVars.DD_PUBLIC_URL = previousPublicUrl;
    }
  }
});

// --- maskConfiguration mutant killers ---

test('maskConfiguration should include insecure=false when explicitly configured as boolean', async () => {
  oidc.configuration = {
    ...configurationValid,
    insecure: false,
  };

  const masked = oidc.maskConfiguration();
  expect(masked).toHaveProperty('insecure', false);
});

// --- discoverClient mutant killers ---

test('initAuthentication should log the discovery URL in debug message', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  oidc.configuration = {
    ...configurationValid,
    discovery: 'https://idp.example.com/.well-known/openid-configuration',
  };
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));

  await oidc.initAuthentication();

  expect(oidc.log.debug).toHaveBeenCalledWith(
    'Discovering configuration from https://idp.example.com/.well-known/openid-configuration',
  );
});

test('initAuthentication should compute timeout in whole seconds rounding up', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  oidc.configuration = {
    ...configurationValid,
    timeout: 1500, // 1.5s → ceil → 2s
  };
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));

  await oidc.initAuthentication();

  const callArgs = openidClientMock.discovery.mock.calls[0];
  expect(callArgs[4].timeout).toBe(2);
});

test('initAuthentication should pass exact integer timeout for round millisecond values', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  oidc.configuration = {
    ...configurationValid,
    timeout: 3000, // 3.0s → ceil → 3s
  };
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));

  await oidc.initAuthentication();

  const callArgs = openidClientMock.discovery.mock.calls[0];
  expect(callArgs[4].timeout).toBe(3);
});

// --- getAuthenticator / rateLimit config mutant killers ---

test('getAuthenticator should configure rate limiter with 50 max requests per window', async () => {
  const appMock = { use: vi.fn(), get: vi.fn(), post: vi.fn() };
  oidc.name = 'test-oidc';

  oidc.getAuthenticator(appMock);

  // The rate limiter sits on the redirect and callback routes themselves, one bucket for both
  const limiters = appMock.get.mock.calls.map(([, middleware]) => middleware);
  expect(limiters).toHaveLength(2);
  expect(limiters[0]).toEqual(expect.any(Function));
  expect(limiters[1]).toBe(limiters[0]);
  expect(appMock.use).not.toHaveBeenCalled();
});

// --- redirect flow specific debug log mutant killers ---

test('redirect should log "Build redirection url" debug message', async () => {
  const session = { save: vi.fn((cb) => cb()) };
  const req = createReq({ session });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(oidc.log.debug).toHaveBeenCalledWith(expect.stringContaining('Build redirection url'));
});

test('redirect should include the redirect_uri in the authorization URL build', async () => {
  const session = { save: vi.fn((cb) => cb()) };
  const req = createReq({ session });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(openidClientMock.buildAuthorizationUrl).toHaveBeenCalledWith(
    oidc.client,
    expect.objectContaining({
      redirect_uri: expect.stringContaining('/auth/oidc/'),
      scope: 'openid email profile',
      code_challenge_method: 'S256',
    }),
  );
});

test('redirect should use S256 as the code challenge method', async () => {
  const session = { save: vi.fn((cb) => cb()) };
  const req = createReq({ session });
  const res = createRes();

  await oidc.redirect(req, res);

  const buildArgs = openidClientMock.buildAuthorizationUrl.mock.calls[0][1];
  expect(buildArgs.code_challenge_method).toBe('S256');
});

// --- callback specific log message mutant killers ---

test('callback should log "Validate callback data" debug message', async () => {
  mockSuccessfulGrant(openidClientMock);
  const { session } = await performRedirect(oidc, openidClientMock);
  const state = Object.keys(session.oidc.default.pending)[0];
  const req = createCallbackReq(`/auth/oidc/default/cb?code=abc&state=${state}`, session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(oidc.log.debug).toHaveBeenCalledWith('Validate callback data');
});

test('callback should log "Get user info" debug message', async () => {
  mockSuccessfulGrant(openidClientMock);
  const { session } = await performRedirect(oidc, openidClientMock);
  const state = Object.keys(session.oidc.default.pending)[0];
  const req = createCallbackReq(`/auth/oidc/default/cb?code=abc&state=${state}`, session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(oidc.log.debug).toHaveBeenCalledWith('Get user info');
});

test('completeLogin should log "Persist the authenticated session" debug message', async () => {
  mockSuccessfulGrant(openidClientMock);
  const { session } = await performRedirect(oidc, openidClientMock);
  const state = Object.keys(session.oidc.default.pending)[0];
  const req = createCallbackReq(`/auth/oidc/default/cb?code=abc&state=${state}`, session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(oidc.log.debug).toHaveBeenCalledWith('Persist the authenticated session');
});

test('completeLogin should log "User authenticated => redirect to app" debug message', async () => {
  mockSuccessfulGrant(openidClientMock);
  const { session } = await performRedirect(oidc, openidClientMock);
  const state = Object.keys(session.oidc.default.pending)[0];
  const req = createCallbackReq(`/auth/oidc/default/cb?code=abc&state=${state}`, session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(oidc.log.debug).toHaveBeenCalledWith('User authenticated => redirect to app');
});

// --- validateCallbackData log message mutant killers ---

test('validateCallbackData should log specific warn message when oidc checks are missing', async () => {
  const req = createCallbackReq(undefined, {});
  const res = createRes();

  await oidc.callback(req, res);

  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('OIDC checks are missing from session for strategy'),
  );
  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('ask user to restart authentication'),
  );
});

test('validateCallbackData should use exact error response when oidc checks are missing', async () => {
  const req = createCallbackReq(undefined, {});
  const res = createRes();

  await oidc.callback(req, res);

  expect(res.json).toHaveBeenCalledWith({
    error: 'OIDC session is missing or expired. Please retry authentication.',
    code: 'unauthorized',
  });
});

test('validateCallbackData should log specific warn message when state is missing', async () => {
  const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('OIDC callback is missing state parameter for strategy'),
  );
});

test('validateCallbackData should use exact error response when state is missing', async () => {
  const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(res.json).toHaveBeenCalledWith({
    error: 'OIDC callback is missing state. Please retry authentication.',
    code: 'unauthorized',
  });
});

test('validateCallbackData should log specific warn message when state not found in pending checks', async () => {
  const session = createSessionWithPending({ 'known-state': createPendingCheck() });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=unknown-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('OIDC callback state not found in pending checks for strategy'),
  );
});

test('validateCallbackData should use exact error response when state not found', async () => {
  const session = createSessionWithPending({ 'known-state': createPendingCheck() });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=unknown-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(res.json).toHaveBeenCalledWith({
    error: 'OIDC session state mismatch or expired. Please retry authentication.',
    code: 'unauthorized',
  });
});

test('validateCallbackData should log specific warn message when state does not match check', async () => {
  // Force a state mismatch where hasOwn passes but state fields don't match
  const session = createSessionWithPending({
    'known-state': createPendingCheck(),
  });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=unknown-state', session);
  const originalHasOwn = Object.hasOwn;
  const hasOwnSpy = vi
    .spyOn(Object, 'hasOwn')
    .mockImplementation((value: any, key: PropertyKey) => {
      if (key === 'unknown-state') return true;
      return originalHasOwn(value, key);
    });
  const res = createRes();

  try {
    await oidc.callback(req, res);
  } finally {
    hasOwnSpy.mockRestore();
  }

  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining(
      'OIDC callback state does not match active session checks for strategy',
    ),
  );
});

// --- verify() log message mutant killer ---

test('verify should log specific error message on access token validation failure', async () => {
  vi.spyOn(oidc, 'verifyBearerAccessToken').mockResolvedValue({});
  openidClientMock.fetchUserInfo = vi.fn().mockRejectedValue(new Error('token expired'));

  const done = vi.fn();
  await oidc.verify('expired-token', done);

  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('Error when validating the user access token'),
  );
  expect(done).toHaveBeenCalledWith(null, false);
});

// --- callback should throw when access_token is missing  ---

test('callback should log the throw message when access_token is absent from token set', async () => {
  openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({});

  const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(oidc.log.warn).toHaveBeenCalledWith(
    expect.stringContaining('Access token is missing from OIDC authorization response'),
  );
  expect401Json(res);
});

// --- normalizePendingChecks and limitToMostRecent mutant killers ---

test('limitToMostRecent should keep exactly 5 checks when more than 5 are queued', async () => {
  openidClientMock.randomPKCECodeVerifier = vi
    .fn()
    .mockReturnValueOnce('code-verifier-1')
    .mockReturnValueOnce('code-verifier-2')
    .mockReturnValueOnce('code-verifier-3')
    .mockReturnValueOnce('code-verifier-4')
    .mockReturnValueOnce('code-verifier-5')
    .mockReturnValueOnce('code-verifier-6');

  const persistedState: any = {};
  const makeSession = () => {
    const session: any = {
      oidc: JSON.parse(JSON.stringify(persistedState.oidc || {})),
    };
    session.reload = vi.fn((cb) => {
      session.oidc = JSON.parse(JSON.stringify(persistedState.oidc || {}));
      cb();
    });
    session.save = vi.fn((cb) => {
      persistedState.oidc = JSON.parse(JSON.stringify(session.oidc || {}));
      cb();
    });
    return session;
  };

  // Issue 6 sequential redirects with deterministic createdAt timestamps
  let fakeTime = Date.now();
  const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
    fakeTime += 1000;
    return fakeTime;
  });
  try {
    for (let i = 0; i < 6; i++) {
      const session = makeSession();
      await oidc.redirect(createReq({ sessionID: 'shared-session', session }), createRes());
    }
  } finally {
    dateSpy.mockRestore();
  }

  // After 6 redirects through the same session store, only 5 should remain
  expect(Object.keys(persistedState.oidc.default.pending)).toHaveLength(5);
  // The 6th (most recent) code verifier should be present
  const codeVerifiers = Object.values(persistedState.oidc.default.pending).map(
    (check: any) => check.codeVerifier,
  );
  expect(codeVerifiers).toContain('code-verifier-6');
  expect(codeVerifiers).not.toContain('code-verifier-1');
});

test('limitToMostRecent should sort checks by createdAt descending', async () => {
  mockSuccessfulGrant(openidClientMock);

  // Create 3 checks with known createdAt values (old first, then newer)
  const now = Date.now();
  const session = {
    oidc: {
      default: {
        pending: {
          'state-oldest': { state: 'state-oldest', codeVerifier: 'cv-1', createdAt: now - 3000 },
          'state-middle': { state: 'state-middle', codeVerifier: 'cv-2', createdAt: now - 2000 },
          'state-newest': { state: 'state-newest', codeVerifier: 'cv-3', createdAt: now - 1000 },
        },
      },
    },
    save: vi.fn((cb) => cb()),
  };

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=state-newest', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).toHaveBeenCalledWith(
    oidc.client,
    expect.any(URL),
    expect.objectContaining({ pkceCodeVerifier: 'cv-3' }),
  );
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

// --- buildNextOidcChecks mutant killers ---

test('buildNextOidcChecks should return empty object when session has no oidc field', () => {
  const result = oidc.buildNextOidcChecks({ cookie: {} }, 'default', {}, 'state1');
  expect(Object.keys(result)).toHaveLength(0);
});

test('buildNextOidcChecks should preserve other strategy keys when clearing current strategy', () => {
  const session = {
    oidc: {
      'other-strategy': {
        pending: {
          'other-state': { state: 'other-state', codeVerifier: 'cv', createdAt: Date.now() },
        },
      },
      default: {
        pending: { state1: { state: 'state1', codeVerifier: 'cv1', createdAt: Date.now() } },
      },
    },
  };
  const pendingChecks = {
    state1: { state: 'state1', codeVerifier: 'cv1', createdAt: Date.now() },
  };

  const result = oidc.buildNextOidcChecks(session, 'default', pendingChecks, 'state1');

  // 'default' key removed; 'other-strategy' preserved
  expect(result).not.toHaveProperty('default');
  expect(result).toHaveProperty('other-strategy');
});

test('buildNextOidcChecks should set remaining checks under sessionKey when not all checks are consumed', () => {
  const session = {
    oidc: {
      default: {
        pending: {
          state1: { state: 'state1', codeVerifier: 'cv1', createdAt: Date.now() },
          state2: { state: 'state2', codeVerifier: 'cv2', createdAt: Date.now() },
        },
      },
    },
  };
  const pendingChecks = {
    state1: { state: 'state1', codeVerifier: 'cv1', createdAt: Date.now() },
    state2: { state: 'state2', codeVerifier: 'cv2', createdAt: Date.now() },
  };

  const result = oidc.buildNextOidcChecks(session, 'default', pendingChecks, 'state1');

  expect(result).toHaveProperty('default');
  expect((result.default as any).pending).toHaveProperty('state2');
  expect((result.default as any).pending).not.toHaveProperty('state1');
});

// --- persistCallbackSession mutant killers ---

test('persistCallbackSession should not set oidc on session when nextOidcChecks is empty', async () => {
  mockSuccessfulGrant(openidClientMock);

  const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
  session.save = vi.fn((cb) => cb());
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  // After consuming the only pending check, the oidc key for 'default' should be gone
  expect(req.session?.oidc?.default).toBeUndefined();
});

test('persistCallbackSession should restore rememberMe on the regenerated session', async () => {
  mockSuccessfulGrant(openidClientMock);

  // Simulate a realistic session regeneration that replaces req.session with a new object
  const originalSession: any = createSessionWithPending({ 'valid-state': createPendingCheck() });
  originalSession.rememberMe = true;
  originalSession.save = vi.fn((cb) => cb());

  const newSession: any = {
    save: vi.fn((cb) => cb()),
  };

  originalSession.regenerate = vi.fn((cb) => {
    // Simulate Express session regeneration: req.session is replaced
    req.session = newSession;
    cb();
  });

  const req = createCallbackReq(
    '/auth/oidc/default/cb?code=abc&state=valid-state',
    originalSession,
  );
  const res = createRes();

  await oidc.callback(req, res);

  // After regeneration, the NEW session should have rememberMe restored
  expect(req.session?.rememberMe).toBe(true);
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('persistCallbackSession should restore rememberMe=false on regenerated session', async () => {
  mockSuccessfulGrant(openidClientMock);

  const originalSession: any = createSessionWithPending({ 'valid-state': createPendingCheck() });
  originalSession.rememberMe = false;
  originalSession.save = vi.fn((cb) => cb());

  const newSession: any = {
    save: vi.fn((cb) => cb()),
  };

  originalSession.regenerate = vi.fn((cb) => {
    req.session = newSession;
    cb();
  });

  const req = createCallbackReq(
    '/auth/oidc/default/cb?code=abc&state=valid-state',
    originalSession,
  );
  const res = createRes();

  await oidc.callback(req, res);

  // rememberMe=false must survive session regeneration
  expect(req.session?.rememberMe).toBe(false);
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

test('persistCallbackSession should not set rememberMe when preference is undefined after regeneration', async () => {
  mockSuccessfulGrant(openidClientMock);

  const originalSession: any = createSessionWithPending({ 'valid-state': createPendingCheck() });
  // No rememberMe set on session
  originalSession.save = vi.fn((cb) => cb());

  const newSession: any = {
    save: vi.fn((cb) => cb()),
  };

  originalSession.regenerate = vi.fn((cb) => {
    req.session = newSession;
    cb();
  });

  const req = createCallbackReq(
    '/auth/oidc/default/cb?code=abc&state=valid-state',
    originalSession,
  );
  const res = createRes();

  await oidc.callback(req, res);

  // rememberMe should remain unset on the new session (the property must not exist at all,
  // not just be undefined — distinguishes "not set" from "explicitly set to undefined")
  expect(req.session).not.toHaveProperty('rememberMe');
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

// --- redirect session initialization mutant killers ---

test('redirect should initialize oidc field on session when it is absent', async () => {
  const session = { save: vi.fn((cb) => cb()) };
  // session.oidc is initially undefined
  const req = createReq({ session });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(req.session.oidc).toBeDefined();
  expect(typeof req.session.oidc).toBe('object');
});

test('redirect should initialize oidc field on session when it is null', async () => {
  const session = { oidc: null, save: vi.fn((cb) => cb()) };
  const req = createReq({ session });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(req.session.oidc).toBeDefined();
  expect(typeof req.session.oidc).toBe('object');
});

// --- callback session oidc optional chaining mutant killers ---

test('validateCallbackData should return undefined when session has no oidc field', async () => {
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', {});
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session is missing or expired. Please retry authentication.');
});

test('validateCallbackData should return undefined when session oidc has no entry for strategy key', async () => {
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', {
    oidc: { 'other-strategy': {} },
  });
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session is missing or expired. Please retry authentication.');
});

// --- getAllowedAuthorizationRedirects issuer URL mutant killers ---

test('getAllowedAuthorizationRedirects should include issuer origin in allowedOrigins', () => {
  oidc.client = {
    serverMetadata: () => ({
      authorization_endpoint: 'https://auth.idp.example.com/authorize',
      issuer: 'https://issuer.idp.example.com',
    }),
  } as any;
  oidc.configuration = {
    ...configurationValid,
    discovery: 'https://idp.example.com/.well-known/openid-configuration',
  };

  const { allowedOrigins } = oidc.getAllowedAuthorizationRedirects();

  expect(allowedOrigins.has('https://issuer.idp.example.com')).toBe(true);
  expect(allowedOrigins.has('https://auth.idp.example.com')).toBe(true);
  expect(allowedOrigins.has('https://idp.example.com')).toBe(true);
});

// --- normalizePathname mutant killers ---

test('getAllowedAuthorizationRedirects should strip trailing slash from authorization endpoint path', () => {
  oidc.client = {
    serverMetadata: () => ({
      authorization_endpoint: 'https://idp.example.com/auth/',
      issuer: 'https://idp.example.com',
    }),
  } as any;
  oidc.configuration = configurationValid;

  const { strictEndpoints } = oidc.getAllowedAuthorizationRedirects();

  expect(strictEndpoints.has('https://idp.example.com/auth')).toBe(true);
  expect(strictEndpoints.has('https://idp.example.com/auth/')).toBe(false);
});

test('getAllowedAuthorizationRedirects should normalize root path to slash', () => {
  oidc.client = {
    serverMetadata: () => ({
      authorization_endpoint: 'https://idp.example.com/',
      issuer: 'https://idp.example.com',
    }),
  } as any;
  oidc.configuration = configurationValid;

  const { strictEndpoints } = oidc.getAllowedAuthorizationRedirects();

  expect(strictEndpoints.has('https://idp.example.com/')).toBe(true);
});

// --- isNonEmptyString: empty codeVerifier in pending check ---

test('collectValidChecks should reject a pending check with an empty codeVerifier', async () => {
  const session = {
    oidc: {
      default: {
        pending: {
          'valid-state': {
            state: 'valid-state',
            codeVerifier: '', // empty string should be rejected
            createdAt: Date.now(),
          },
        },
      },
    },
  };
  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session state mismatch or expired. Please retry authentication.');
});

// --- parseHttpUrl protocol check ---

test('parseHttpUrl should reject ftp: protocol URLs in getAllowedAuthorizationRedirects', () => {
  oidc.configuration = {
    ...configurationValid,
    discovery: 'ftp://idp.example.com/openid',
  };
  oidc.client = undefined as any;

  const { strictEndpoints, allowedOrigins } = oidc.getAllowedAuthorizationRedirects();

  expect(strictEndpoints.size).toBe(0);
  expect(allowedOrigins.size).toBe(0);
});

test('isAllowedAuthorizationRedirect should allow https authorization redirect', () => {
  const allowed = oidc.isAllowedAuthorizationRedirect(new URL('https://idp/auth'));
  expect(allowed).toBe(true);
});

test('isAllowedAuthorizationRedirect should allow http authorization redirect', () => {
  oidc.client = {
    serverMetadata: () => ({
      authorization_endpoint: 'http://idp.local/auth',
      issuer: 'http://idp.local',
    }),
  } as any;
  oidc.configuration = configurationValid;

  const allowed = oidc.isAllowedAuthorizationRedirect(new URL('http://idp.local/auth'));
  expect(allowed).toBe(true);
});

test('isAllowedAuthorizationRedirect should reject ftp: protocol', () => {
  const allowed = oidc.isAllowedAuthorizationRedirect(new URL('ftp://idp/auth'));
  expect(allowed).toBe(false);
});

// --- getMaxConcurrentSessionsPerUser: minimum value = 1 ---

test('getMaxConcurrentSessionsPerUser should use value of 1 when configured', async () => {
  mockSuccessfulGrant(openidClientMock);
  const getServerConfigurationSpy = vi.spyOn(configuration, 'getServerConfiguration');
  getServerConfigurationSpy.mockReturnValue({
    session: { maxconcurrentsessions: 1 },
  } as ReturnType<typeof configuration.getServerConfiguration>);

  try {
    // With maxconcurrentsessions=1, a second existing session should be evicted
    const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    req.sessionID = 'current-session';
    req.sessionStore = {
      all: vi.fn((done) =>
        done(null, {
          'session-to-evict': {
            passport: { user: JSON.stringify({ username: 'user@example.com' }) },
            cookie: { expires: '2026-01-01T00:00:00.000Z' },
          },
        }),
      ),
      destroy: vi.fn((_sid, done) => done()),
    };
    const res = createRes();

    await oidc.callback(req, res);

    // With limit of 1, the existing session should be evicted
    expect(req.sessionStore.destroy).toHaveBeenCalledWith('session-to-evict', expect.any(Function));
    expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
  } finally {
    getServerConfigurationSpy.mockRestore();
  }
});

// --- redirect: session null check and lock key determination ---

test('redirect should warn and return 500 when req.session is null', async () => {
  const req = createReq({ session: null });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(oidc.log.warn).toHaveBeenCalledWith(
    'Unable to initialize OIDC checks because no session is available',
  );
  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({
    error: 'Unable to initialize OIDC session',
    code: 'internal-error',
  });
});

test('redirect should use session lock when sessionID is a non-empty string', async () => {
  const save = vi.fn((cb) => cb());
  const reload = vi.fn((cb) => cb());
  const req = createReq({
    sessionID: 'real-session-id',
    session: { reload, save },
  });
  const res = createRes();

  await oidc.redirect(req, res);

  // reload should be called as part of lock-guarded persistOidcChecks
  expect(reload).toHaveBeenCalledTimes(1);
  expectDefaultRedirectPayload(res);
});

test('redirect should use session lock when sessionID is a numeric-looking string', async () => {
  const save = vi.fn((cb) => cb());
  const req = createReq({
    sessionID: '12345678',
    session: { save },
  });
  const res = createRes();

  await oidc.redirect(req, res);

  expectDefaultRedirectPayload(res);
});

// --- redirect: oidc session initialization from non-object ---

test('redirect should reset oidc field when it is not an object', async () => {
  const session = { oidc: 'invalid-string', save: vi.fn((cb) => cb()) };
  const req = createReq({ session });
  const res = createRes();

  await oidc.redirect(req, res);

  expect(typeof req.session.oidc).toBe('object');
  expectDefaultRedirectPayload(res);
});

// --- redirect: session lock key undefined path ---

test('redirect should skip session lock when sessionID is a number', async () => {
  const save = vi.fn((cb) => cb());
  const req = createReq({ sessionID: 999 as any, session: { save } });
  const res = createRes();

  await oidc.redirect(req, res);

  expectDefaultRedirectPayload(res);
});

// --- validateCallbackData: req.session optional chaining ---

test('validateCallbackData should handle null session gracefully', async () => {
  const req = createReq({
    url: '/auth/oidc/default/cb?code=abc&state=valid-state',
    session: null,
    login: vi.fn(),
  });
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session is missing or expired. Please retry authentication.');
});

// --- buildNextOidcChecks: empty nextOidcChecks early return ---

test('buildNextOidcChecks should return empty object when session.oidc is empty', () => {
  const result = oidc.buildNextOidcChecks(
    { oidc: {} },
    'default',
    { state1: { state: 'state1', codeVerifier: 'cv', createdAt: Date.now() } },
    'state1',
  );
  expect(Object.keys(result)).toHaveLength(0);
});

// --- persistCallbackSession: Object.keys nextOidcChecks length check ---

test('persistCallbackSession should set session.oidc when nextOidcChecks has remaining entries', async () => {
  mockSuccessfulGrant(openidClientMock);

  const session = {
    oidc: {
      default: {
        pending: {
          'state-to-consume': {
            state: 'state-to-consume',
            codeVerifier: 'cv1',
            createdAt: Date.now(),
          },
          'state-remaining': {
            state: 'state-remaining',
            codeVerifier: 'cv2',
            createdAt: Date.now(),
          },
        },
      },
    },
    save: vi.fn((cb) => cb()),
  };

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=state-to-consume', session);
  const res = createRes();

  await oidc.callback(req, res);

  // The remaining check should still be in session.oidc
  expect(req.session?.oidc).toBeDefined();
  expect((req.session?.oidc as any)?.default?.pending?.['state-remaining']).toBeDefined();
  expect((req.session?.oidc as any)?.default?.pending?.['state-to-consume']).toBeUndefined();
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

// --- getElapsedSeconds: arithmetic integrity ---

test('recordLoginMetrics should record a non-negative duration for success', async () => {
  const startedAt = process.hrtime.bigint();
  oidc.recordLoginMetrics('success', startedAt);

  expect(mockObserveAuthLoginDuration).toHaveBeenCalledWith('success', 'oidc', expect.any(Number));
  const duration = mockObserveAuthLoginDuration.mock.calls[0][2];
  expect(duration).toBeGreaterThanOrEqual(0);
  expect(duration).toBeLessThan(10); // should be sub-second
});

// --- collectValidChecks: TTL boundary with <= vs < operator ---

test('collectValidChecks should accept a check created exactly at TTL boundary', async () => {
  mockSuccessfulGrant(openidClientMock);

  const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1000000000000);
  try {
    const session = {
      oidc: {
        default: {
          pending: {
            'valid-state': {
              state: 'valid-state',
              codeVerifier: 'code-verifier',
              createdAt: 1000000000000 - 5 * 60 * 1000, // exactly at the TTL boundary
            },
          },
        },
      },
      save: vi.fn((cb) => cb()),
    };
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    const res = createRes();

    await oidc.callback(req, res);

    // At exactly the TTL boundary (<=), the check should be valid
    expect(openidClientMock.authorizationCodeGrant).toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
  } finally {
    dateSpy.mockRestore();
  }
});

test('collectValidChecks should reject a check that is 1ms past the TTL', async () => {
  const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1000000000000);
  try {
    const session = createSessionWithPending({
      'valid-state': {
        state: 'valid-state',
        codeVerifier: 'code-verifier',
        createdAt: 1000000000000 - 5 * 60 * 1000 - 1, // 1ms past TTL
      },
    });
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    const res = createRes();

    await oidc.callback(req, res);

    expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
    expect401JsonMessage(
      res,
      'OIDC session state mismatch or expired. Please retry authentication.',
    );
  } finally {
    dateSpy.mockRestore();
  }
});

// --- getAllowedAuthorizationRedirects: serverMetadata function check ---

test('getAllowedAuthorizationRedirects should handle client with non-function serverMetadata', () => {
  oidc.client = { serverMetadata: 'not-a-function' } as any;
  oidc.configuration = configurationValid;

  const { strictEndpoints } = oidc.getAllowedAuthorizationRedirects();

  expect(strictEndpoints.size).toBe(0);
});

// --- normalizePendingChecks: non-object rawChecks in redirect ---

test('normalizePendingChecks should handle non-null non-object oidc entry (e.g., number)', async () => {
  mockSuccessfulGrant(openidClientMock);

  // Provide a valid 8-char state that passes OIDC_STATE_PATTERN
  const session = {
    oidc: {
      default: 42, // non-null, non-object value (normalizePendingChecks should handle it)
    },
    save: vi.fn((cb) => cb()),
  };

  const req = createReq({ session });
  const res = createRes();

  // redirect will call normalizePendingChecks with 42 as rawChecks
  await oidc.redirect(req, res);

  // Should still succeed by initializing fresh oidc state
  expectDefaultRedirectPayload(res);
});

// --- normalizePendingChecks: null rawChecks (line 250 null check) ---

test('normalizePendingChecks should handle null oidc session entry (e.g., oidc.default = null)', async () => {
  mockSuccessfulGrant(openidClientMock);

  // Provide a null value for the session key — normalizePendingChecks(null) should return empty record
  const session = {
    oidc: {
      default: null, // explicitly null
    },
    save: vi.fn((cb) => cb()),
  };

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  // null session entry = missing checks => authentication error
  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session is missing or expired. Please retry authentication.');
});

// --- normalizePendingChecks: pending: null (line 256 null guard) ---

test('normalizePendingChecks should treat pending: null as empty and fall back to legacy format', async () => {
  mockSuccessfulGrant(openidClientMock);

  // pending field is explicitly null — should not be treated as object
  const session = {
    oidc: {
      default: { pending: null, state: null, codeVerifier: null },
    },
    save: vi.fn((cb) => cb()),
  };

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  // null pending + null state/codeVerifier = empty checks => state mismatch error
  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session state mismatch or expired. Please retry authentication.');
});

// --- normalizePathname: multi-trailing-slash (line 180 /\/+$/ vs /\/$/) ---

test('getAllowedAuthorizationRedirects should strip multiple trailing slashes from authorization endpoint path', () => {
  oidc.client = {
    serverMetadata: () => ({
      authorization_endpoint: 'https://idp.example.com/auth//',
      issuer: 'https://idp.example.com',
    }),
  } as any;
  oidc.configuration = configurationValid;

  const { strictEndpoints } = oidc.getAllowedAuthorizationRedirects();

  // Double trailing slash must be fully stripped to '/auth'
  expect(strictEndpoints.has('https://idp.example.com/auth')).toBe(true);
  expect(strictEndpoints.has('https://idp.example.com/auth/')).toBe(false);
  expect(strictEndpoints.has('https://idp.example.com/auth//')).toBe(false);
});

// --- persistCallbackSession: preserves other strategy when consuming all checks from default ---

test('persistCallbackSession should preserve other strategy keys when all default checks are consumed', async () => {
  mockSuccessfulGrant(openidClientMock);

  const session: any = {
    oidc: {
      default: {
        pending: {
          'valid-state': {
            state: 'valid-state',
            codeVerifier: 'code-verifier',
            createdAt: Date.now(),
          },
        },
      },
      'other-strategy': {
        pending: {
          'other-state': { state: 'other-state', codeVerifier: 'other-cv', createdAt: Date.now() },
        },
      },
    },
    save: vi.fn((cb) => cb()),
  };

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  // 'default' key should be removed; 'other-strategy' must remain
  expect(req.session?.oidc).toBeDefined();
  expect(req.session?.oidc).not.toHaveProperty('default');
  expect(req.session?.oidc).toHaveProperty('other-strategy');
  expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
});

// --- getConfigurationSchema: redirect default is false (line 407) ---

test('getConfigurationSchema should default redirect to false', () => {
  const previousPublicUrl = configuration.ddEnvVars.DD_PUBLIC_URL;
  configuration.ddEnvVars.DD_PUBLIC_URL = 'https://dd.example.com';
  try {
    const validated = oidc.validateConfiguration({
      discovery: 'https://idp.example.com/.well-known/openid-configuration',
      clientid: 'wud-client',
      clientsecret: 'wud-secret',
      timeout: 5000,
      // redirect is deliberately omitted — must default to false
    } as any);

    expect(validated.redirect).toBe(false);
  } finally {
    if (previousPublicUrl === undefined) {
      delete configuration.ddEnvVars.DD_PUBLIC_URL;
    } else {
      configuration.ddEnvVars.DD_PUBLIC_URL = previousPublicUrl;
    }
  }
});

// --- discoverClient: cafile block sets connect.ca (line 460 block statement) ---

test('initAuthentication should set connect.ca option when cafile is configured', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  const { caPath, cleanup } = await createTemporaryCaFile();
  mockUndiciFetch.mockResolvedValue(new Response(null, { status: 200 }) as Response);
  oidc.configuration = {
    ...configurationValid,
    cafile: caPath,
    insecure: false,
  };
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));

  try {
    await oidc.initAuthentication();

    const callArgs = openidClientMock.discovery.mock.calls[0];
    const customFetch = callArgs[4][openidClientMock.customFetch];
    await customFetch('https://idp.example.com/.well-known/openid-configuration', {
      method: 'GET',
    });

    const requestInit = mockUndiciFetch.mock.calls[0][1] as { dispatcher?: unknown };
    const agentOptions = getUndiciAgentOptions(requestInit.dispatcher);
    const connectOptions = agentOptions?.connect as Record<string, unknown> | undefined;
    // The CA certificate buffer must be present in the connect options
    expect(connectOptions?.ca).toBeDefined();
    // rejectUnauthorized must NOT be false since insecure=false
    expect(connectOptions?.rejectUnauthorized).not.toBe(false);
  } finally {
    await cleanup();
  }
});

// --- discoverClient: insecure=false must NOT set rejectUnauthorized=false (line 466/468) ---

test('initAuthentication should NOT set rejectUnauthorized=false when insecure is false', async () => {
  oidc.client = undefined;
  oidc.logoutUrl = undefined;
  const { caPath, cleanup } = await createTemporaryCaFile();
  mockUndiciFetch.mockResolvedValue(new Response(null, { status: 200 }) as Response);
  oidc.configuration = {
    ...configurationValid,
    cafile: caPath,
    insecure: false,
  };
  const mockClient = {};
  openidClientMock.discovery = vi.fn().mockResolvedValue(mockClient);
  openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));

  try {
    await oidc.initAuthentication();

    const callArgs = openidClientMock.discovery.mock.calls[0];
    const customFetch = callArgs[4][openidClientMock.customFetch];
    await customFetch('https://idp.example.com/.well-known/openid-configuration', {
      method: 'GET',
    });

    const requestInit = mockUndiciFetch.mock.calls[0][1] as { dispatcher?: unknown };
    const agentOptions = getUndiciAgentOptions(requestInit.dispatcher);
    const connectOptions = agentOptions?.connect as Record<string, unknown> | undefined;
    // With insecure=false, TLS verification should NOT be disabled
    expect(connectOptions?.rejectUnauthorized).not.toBe(false);
    // The warn about disabled TLS must NOT appear
    expect(oidc.log.warn).not.toHaveBeenCalledWith(
      'TLS certificate verification disabled for OIDC - do not use in production',
    );
  } finally {
    await cleanup();
  }
});

// --- reloadSessionIfPossible: reload success must NOT trigger regenerate (line 316) ---

test('redirect should not call regenerate when session reload succeeds', async () => {
  const regenerate = vi.fn((cb) => cb());
  const save = vi.fn((cb) => cb());
  const req = createReq({
    sessionID: 'session-abc',
    session: {
      reload: vi.fn((cb) => cb(null)), // success — no error
      regenerate,
      save,
    },
  });
  const res = createRes();

  await oidc.redirect(req, res);

  // reload succeeded => regenerate must NOT have been called
  expect(regenerate).not.toHaveBeenCalled();
  expectDefaultRedirectPayload(res);
});

// --- isValidCheckEntry: null check value (lines 198-200) ---

test('callback should reject pending check with null value', async () => {
  const session = {
    oidc: {
      default: {
        pending: {
          'valid-state': null, // null check entry — must be rejected by isValidCheckEntry
        },
      },
    },
    save: vi.fn((cb) => cb()),
  };

  const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
  const res = createRes();

  await oidc.callback(req, res);

  expect(openidClientMock.authorizationCodeGrant).not.toHaveBeenCalled();
  expect401JsonMessage(res, 'OIDC session state mismatch or expired. Please retry authentication.');
});

// --- bearer audience / client binding ---

describe('bearer token binding', () => {
  const ISSUER = 'https://idp.example.com';
  let signingKey: CryptoKey;
  let localJwks: ReturnType<typeof createLocalJWKSet>;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    signingKey = pair.privateKey;
    localJwks = createLocalJWKSet({
      keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }],
    });
  });

  function setMetadata(extra: Record<string, unknown>) {
    oidc.client = new Configuration(
      { issuer: ISSUER, authorization_endpoint: 'https://idp/auth', ...extra },
      'dd-client',
      'dd-secret',
      ClientSecretPost('dd-secret'),
    );
    oidc.configuration = { ...configurationValid, clientid: 'dd-client', bearer: true };
  }

  function signToken(claims: Record<string, unknown>, issuer = ISSUER) {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(issuer)
      .setSubject('user-1')
      .setExpirationTime('5m')
      .sign(signingKey);
  }

  function authenticate(token: string) {
    oidc.type = 'oidc';
    oidc.name = 'default';
    return oidc.authenticateBearer({ headers: { authorization: `Bearer ${token}` } });
  }

  beforeEach(() => {
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });
    openidClientMock.tokenIntrospection = vi.fn();
    setMetadata({ jwks_uri: `${ISSUER}/jwks` });
    vi.spyOn(oidc, 'getBearerKeyResolver').mockReturnValue(localJwks);
  });

  test('accepts a JWT with a matching aud and maps identity through userinfo with the token subject', async () => {
    const token = await signToken({ aud: 'dd-client' });

    await expect(authenticate(token)).resolves.toEqual({
      kind: 'oidc',
      username: 'user@example.com',
    });
    expect(openidClientMock.fetchUserInfo).toHaveBeenCalledWith(oidc.client, token, 'user-1');
  });

  test('accepts a JWT with a matching azp', async () => {
    const token = await signToken({ aud: 'account', azp: 'dd-client' });

    await expect(authenticate(token)).resolves.toEqual({
      kind: 'oidc',
      username: 'user@example.com',
    });
  });

  test('rejects a token minted for a foreign client without calling userinfo', async () => {
    const token = await signToken({ aud: 'other-client', azp: 'other-client' });

    await expect(authenticate(token)).resolves.toBeUndefined();
    expect(openidClientMock.fetchUserInfo).not.toHaveBeenCalled();
    expect(oidc.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('not issued for this client'),
    );
  });

  test('rejects a token from a different issuer', async () => {
    const token = await signToken({ aud: 'dd-client' }, 'https://evil.example.com');

    await expect(authenticate(token)).resolves.toBeUndefined();
    expect(openidClientMock.fetchUserInfo).not.toHaveBeenCalled();
  });

  test('accepts a configured extra audience', async () => {
    oidc.configuration = {
      ...configurationValid,
      clientid: 'dd-client',
      bearer: true,
      beareraudiences: ' api://drydock, ,other ',
    };
    const token = await signToken({ aud: 'api://drydock' });

    await expect(authenticate(token)).resolves.toEqual({
      kind: 'oidc',
      username: 'user@example.com',
    });
  });

  test('getBearerAudiences is empty when the setting is absent', () => {
    expect(oidc.getBearerAudiences()).toEqual([]);
  });

  test('accepts an opaque token that introspects as active for this client', async () => {
    setMetadata({ introspection_endpoint: `${ISSUER}/introspect` });
    openidClientMock.tokenIntrospection.mockResolvedValue({
      active: true,
      client_id: 'dd-client',
      sub: 'svc-1',
    });

    await expect(authenticate('opaque-token')).resolves.toEqual({
      kind: 'oidc',
      username: 'user@example.com',
    });
    expect(openidClientMock.tokenIntrospection).toHaveBeenCalledWith(oidc.client, 'opaque-token');
    expect(openidClientMock.fetchUserInfo).toHaveBeenCalledWith(
      oidc.client,
      'opaque-token',
      'svc-1',
    );
  });

  test('rejects an opaque token that introspects as inactive', async () => {
    setMetadata({ introspection_endpoint: `${ISSUER}/introspect` });
    openidClientMock.tokenIntrospection.mockResolvedValue({ active: false });

    await expect(authenticate('opaque-token')).resolves.toBeUndefined();
    expect(openidClientMock.fetchUserInfo).not.toHaveBeenCalled();
  });

  test('rejects with a clear log when the IdP has no jwks_uri or introspection_endpoint', async () => {
    setMetadata({});

    await expect(authenticate('opaque-token')).resolves.toBeUndefined();
    expect(openidClientMock.fetchUserInfo).not.toHaveBeenCalled();
    expect(oidc.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('no usable jwks_uri or introspection_endpoint'),
    );
  });

  test('the session callback flow does not go through bearer binding', async () => {
    const bind = vi.spyOn(oidc, 'verifyBearerAccessToken');
    const session = {
      oidc: {
        default: {
          pending: {
            'state-abcdef123': {
              state: 'state-abcdef123',
              codeVerifier: 'v',
              createdAt: Date.now(),
            },
          },
        },
      },
      save: vi.fn((cb) => cb()),
      regenerate: vi.fn((cb) => cb()),
      reload: vi.fn((cb) => cb()),
    };
    oidc.name = 'default';
    openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
      access_token: 'opaque-session-token',
      claims: () => ({ sub: 'sub-1' }),
    });
    const res = createRes();

    await oidc.callback(
      createCallbackReq('/auth/oidc/default/cb?code=abc&state=state-abcdef123', session),
      res,
    );

    expect(bind).not.toHaveBeenCalled();
    expect(openidClientMock.fetchUserInfo).toHaveBeenCalled();
  });

  describe('getBearerKeyResolver', () => {
    beforeEach(() => {
      vi.mocked(oidc.getBearerKeyResolver).mockRestore();
    });

    test('creates a resolver once per jwks uri and reuses it', () => {
      const first = oidc.getBearerKeyResolver(`${ISSUER}/jwks`);
      expect(oidc.getBearerKeyResolver(`${ISSUER}/jwks`)).toBe(first);
      expect(oidc.getBearerKeyResolver(`${ISSUER}/jwks-2`)).not.toBe(first);
    });

    test('routes JWKS fetches through the configured custom fetch', async () => {
      const oidcFetch = vi.fn().mockResolvedValue(
        new globalThis.Response(JSON.stringify({ keys: [] }), {
          headers: { 'content-type': 'application/json' },
        }),
      );
      oidc.oidcFetch = oidcFetch;
      const getKey = oidc.getBearerKeyResolver(`${ISSUER}/jwks`);
      const token = await signToken({ aud: 'dd-client' });

      await expect(
        getKey({ alg: 'RS256', kid: 'k1' } as never, { payload: '', signature: '' } as never),
      ).rejects.toThrow();
      expect(oidcFetch).toHaveBeenCalled();
      expect(token).toBeTruthy();
    });
  });

  test('maskConfiguration includes the bearer audiences setting', () => {
    oidc.configuration = { ...configurationValid, beareraudiences: 'api://drydock' };

    expect(oidc.maskConfiguration()).toEqual(
      expect.objectContaining({ beareraudiences: 'api://drydock' }),
    );
  });

  test('schema accepts the bearer audiences setting', () => {
    expect(
      oidc.getConfigurationSchema().validate({
        ...configurationValid,
        beareraudiences: 'api://drydock',
      }).error,
    ).toBeUndefined();
  });
});

describe('callback access policy', () => {
  function runCallback(
    config: Record<string, unknown>,
    userInfo: Record<string, unknown>,
    idClaims?: Record<string, unknown>,
  ) {
    oidc.configuration = { ...configurationValid, ...config };
    openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
      access_token: 'access-token',
      claims: () => ({ sub: 'sub-1', ...idClaims }),
    });
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ sub: 'sub-1', ...userInfo });
    const session: any = createSessionWithPending({ 'valid-state': createPendingCheck() });
    session.regenerate = vi.fn((done) => done());
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    const res = createRes();
    return oidc.callback(req, res).then(() => ({ req, res, session }));
  }

  function expectDenied({ res, session }: any) {
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: 'Access denied', code: 'forbidden' });
    expect(res.redirect).not.toHaveBeenCalled();
    expect(session.regenerate).not.toHaveBeenCalled();
    expect(session.passport).toBeUndefined();
    expect(mockRecordAuthLogin).toHaveBeenCalledWith('invalid', 'oidc');
    const logged = JSON.stringify(oidc.log.warn.mock.calls);
    expect(logged).toContain('denied by access policy');
    expect(logged).not.toContain('access-token');
    expect(logged).not.toContain('user@example.com');
  }

  test('behaves as before when no policy option is set', async () => {
    const result = await runCallback({}, { email: 'user@example.com' });
    expectPersistedUser(result.session, 'user@example.com', recordedIdp);
    expect(result.res.redirect).toHaveBeenCalled();
  });

  test('allows an allowlisted email', async () => {
    const result = await runCallback(
      { allowedemails: 'USER@example.com' },
      { email: 'user@example.com', email_verified: true },
    );
    expectPersistedUser(result.session, 'user@example.com', recordedIdp);
    expect(result.res.redirect).toHaveBeenCalled();
  });

  test('allows an allowlisted domain', async () => {
    const result = await runCallback(
      { allowedemaildomains: 'example.com' },
      { email: 'user@example.com', email_verified: true },
    );
    expect(result.res.redirect).toHaveBeenCalled();
  });

  test('denies an allowlisted domain when the IdP omits email_verified', async () => {
    expectDenied(
      await runCallback({ allowedemaildomains: 'example.com' }, { email: 'user@example.com' }),
    );
  });

  test('allowunverifiedemail admits an allowlisted domain when the IdP omits email_verified', async () => {
    const result = await runCallback(
      { allowedemaildomains: 'example.com', allowunverifiedemail: true },
      { email: 'user@example.com' },
    );
    expect(result.res.redirect).toHaveBeenCalled();
  });

  test('does not pair a userinfo email with email_verified from the id token', async () => {
    expectDenied(
      await runCallback(
        { allowedemails: 'admin@example.com' },
        { email: 'admin@example.com' },
        { email: 'attacker@evil.test', email_verified: true },
      ),
    );
  });

  test('keeps the id token email_verified when userinfo repeats the same email', async () => {
    const result = await runCallback(
      { allowedemails: 'user@example.com' },
      { email: 'user@example.com' },
      { email: 'user@example.com', email_verified: true },
    );
    expect(result.res.redirect).toHaveBeenCalled();
  });

  test('keeps the id token email and email_verified when userinfo has no email', async () => {
    const result = await runCallback(
      { allowedemails: 'user@example.com' },
      {},
      { email: 'user@example.com', email_verified: true },
    );
    expect(result.res.redirect).toHaveBeenCalled();
  });

  test('denies an email that is not allowlisted without creating a session', async () => {
    expectDenied(
      await runCallback({ allowedemails: 'other@example.com' }, { email: 'user@example.com' }),
    );
  });

  test('denies an unverified email', async () => {
    expectDenied(
      await runCallback(
        { allowedemaildomains: 'example.com' },
        { email: 'user@example.com', email_verified: false },
      ),
    );
  });

  test('denies when the required group claim is missing', async () => {
    expectDenied(await runCallback({ requiredgroup: 'dd' }, { email: 'user@example.com' }));
  });

  test('allows a required group from an array claim', async () => {
    const result = await runCallback(
      { requiredgroup: 'dd' },
      { email: 'user@example.com', groups: ['a', 'dd'] },
    );
    expect(result.res.redirect).toHaveBeenCalled();
  });

  test('allows a required group from a string claim on a custom claim name', async () => {
    const result = await runCallback(
      { requiredgroup: 'dd', groupclaim: 'roles' },
      { email: 'user@example.com', roles: 'a,dd' },
    );
    expect(result.res.redirect).toHaveBeenCalled();
  });

  test('denies when the group is not in the claim', async () => {
    expectDenied(
      await runCallback({ requiredgroup: 'dd' }, { email: 'user@example.com', groups: ['x'] }),
    );
  });

  test('reads the group claim from the id token when userinfo omits it', async () => {
    const result = await runCallback(
      { requiredgroup: 'dd' },
      { email: 'user@example.com' },
      { groups: ['dd'] },
    );
    expect(result.res.redirect).toHaveBeenCalled();
  });

  test('schema accepts allowunverifiedemail and leaves it unset by default', () => {
    const { error, value } = oidc.getConfigurationSchema().validate(configurationValid);
    expect(error).toBeUndefined();
    expect(value.allowunverifiedemail).toBeUndefined();
    expect(
      oidc.getConfigurationSchema().validate({ ...configurationValid, allowunverifiedemail: true })
        .error,
    ).toBeUndefined();
  });

  test('maskConfiguration keeps the policy fields readable', () => {
    oidc.configuration = {
      ...configurationValid,
      allowedemails: 'a@b.test',
      allowedemaildomains: 'b.test',
      allowunverifiedemail: true,
      requiredgroup: 'dd',
      groupclaim: 'roles',
      requireemailverified: true,
    };
    expect(oidc.maskConfiguration()).toMatchObject({
      allowunverifiedemail: true,
      requireemailverified: true,
      allowedemails: 'a@b.test',
      allowedemaildomains: 'b.test',
      requiredgroup: 'dd',
      groupclaim: 'roles',
    });
  });

  test('bearer verify rejects a user the policy denies', async () => {
    oidc.configuration = { ...configurationValid, requiredgroup: 'dd' };
    vi.spyOn(oidc, 'verifyBearerAccessToken').mockResolvedValue({ subject: 'sub-1' } as never);
    openidClientMock.fetchUserInfo = vi
      .fn()
      .mockResolvedValue({ sub: 'sub-1', email: 'user@example.com' });
    const done = vi.fn();
    await oidc.verify('access-token', done);
    expect(done).toHaveBeenCalledWith(null, false);
  });
});

describe('group-to-role mapping', () => {
  function runLogin(
    config: Record<string, unknown>,
    userInfo: Record<string, unknown>,
    idClaims?: Record<string, unknown>,
  ) {
    oidc.configuration = { ...configurationValid, ...config };
    openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
      access_token: 'access-token',
      claims: () => ({ sub: 'sub-1', ...idClaims }),
    });
    openidClientMock.fetchUserInfo = vi
      .fn()
      .mockResolvedValue({ sub: 'sub-1', email: 'user@example.com', ...userInfo });
    const session: any = createSessionWithPending({ 'valid-state': createPendingCheck() });
    session.regenerate = vi.fn((done) => done());
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    const res = createRes();
    return oidc.callback(req, res).then(() => ({ req, res, session }));
  }

  function storedRole(session: any): unknown {
    return JSON.parse(session.passport.user).role;
  }

  test('stores no role when nothing is mapped, so the user stays admin', async () => {
    const { session } = await runLogin({}, { groups: ['anything'] });
    expectPersistedUser(session, 'user@example.com', recordedIdp);
  });

  test('the highest matching role wins', async () => {
    const config = { admingroup: 'dd-admins', operatorgroup: 'dd-ops', viewergroup: 'dd-view' };
    expect(
      storedRole((await runLogin(config, { groups: ['dd-view', 'dd-ops', 'dd-admins'] })).session),
    ).toBe('admin');
    expect(storedRole((await runLogin(config, { groups: ['dd-view', 'dd-ops'] })).session)).toBe(
      'operator',
    );
    expect(storedRole((await runLogin(config, { groups: ['dd-view'] })).session)).toBe('viewer');
  });

  test('an unmatched user gets viewer when groups are mapped and no default is set', async () => {
    const { session } = await runLogin({ admingroup: 'dd-admins' }, { groups: ['other'] });
    expect(storedRole(session)).toBe('viewer');
  });

  test('an unmatched user gets the configured default role', async () => {
    const { session } = await runLogin(
      { admingroup: 'dd-admins', defaultrole: 'operator' },
      { groups: ['other'] },
    );
    expect(storedRole(session)).toBe('operator');
  });

  test('a default role alone applies to everyone', async () => {
    const { session } = await runLogin({ defaultrole: 'viewer' }, { groups: ['dd-admins'] });
    expect(storedRole(session)).toBe('viewer');
  });

  test('a default role of none denies an unmatched user without a session', async () => {
    const { res, session } = await runLogin(
      { admingroup: 'dd-admins', defaultrole: 'none' },
      { groups: ['other'] },
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.redirect).not.toHaveBeenCalled();
    expect(session.regenerate).not.toHaveBeenCalled();
    expect(session.passport).toBeUndefined();
  });

  test('a default role of none still admits a matching user', async () => {
    const { session } = await runLogin(
      { operatorgroup: 'dd-ops', defaultrole: 'none' },
      { groups: ['dd-ops'] },
    );
    expect(storedRole(session)).toBe('operator');
  });

  test('group names are case sensitive', async () => {
    const { session } = await runLogin({ admingroup: 'DD-Admins' }, { groups: ['dd-admins'] });
    expect(storedRole(session)).toBe('viewer');
  });

  test('a group claim can be a string and a variable can list several groups', async () => {
    const { session } = await runLogin({ operatorgroup: 'ops, sre' }, { groups: 'dev sre' });
    expect(storedRole(session)).toBe('operator');
  });

  test('reads the claim named by groupclaim, from the ID token too', async () => {
    const { session } = await runLogin(
      { admingroup: 'dd-admins', groupclaim: 'roles' },
      {},
      { roles: ['dd-admins'] },
    );
    expect(storedRole(session)).toBe('admin');
  });

  test('a role change shows up on the next login', async () => {
    const config = { admingroup: 'dd-admins' };
    expect(storedRole((await runLogin(config, { groups: ['dd-admins'] })).session)).toBe('admin');
    expect(storedRole((await runLogin(config, { groups: [] })).session)).toBe('viewer');
  });

  test('puts the role on the principal of the login', async () => {
    const { req } = await runLogin({ admingroup: 'dd-admins' }, { groups: [] });
    expect(req.principal).toEqual({
      kind: 'oidc',
      username: 'user@example.com',
      providerId: oidc.getId(),
      role: 'viewer',
      ...recordedIdp,
      issuedAt: expect.any(Number),
    });
  });

  test('a bearer token carries the mapped role', async () => {
    oidc.configuration = { ...configurationValid, bearer: true, operatorgroup: 'ops' };
    vi.spyOn(oidc, 'verifyBearerAccessToken').mockResolvedValue({ subject: 'sub-1' } as never);
    openidClientMock.fetchUserInfo = vi
      .fn()
      .mockResolvedValue({ sub: 'sub-1', email: 'user@example.com', groups: ['ops'] });

    await expect(
      oidc.authenticateBearer({ headers: { authorization: 'Bearer abc' } }),
    ).resolves.toEqual({ kind: 'oidc', username: 'user@example.com', role: 'operator' });
  });

  test('a bearer token with no matching group and a default of none is rejected', async () => {
    oidc.configuration = {
      ...configurationValid,
      bearer: true,
      operatorgroup: 'ops',
      defaultrole: 'none',
    };
    vi.spyOn(oidc, 'verifyBearerAccessToken').mockResolvedValue({ subject: 'sub-1' } as never);
    openidClientMock.fetchUserInfo = vi
      .fn()
      .mockResolvedValue({ sub: 'sub-1', email: 'user@example.com', groups: [] });

    await expect(
      oidc.authenticateBearer({ headers: { authorization: 'Bearer abc' } }),
    ).resolves.toBeUndefined();
  });

  test('requiredgroup still runs before the mapping', async () => {
    const { res } = await runLogin(
      { requiredgroup: 'dd', admingroup: 'dd-admins' },
      { groups: ['dd-admins'] },
    );
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('the schema accepts the mapping, in any case for the default role', () => {
    const result = oidc.getConfigurationSchema().validate({
      ...configurationValid,
      admingroup: 'a',
      operatorgroup: 'b',
      viewergroup: 'c',
      defaultrole: ' None ',
    });
    expect(result.error).toBeUndefined();
    expect(result.value.defaultrole).toBe('none');
  });

  test('the schema rejects a default role that is not a role', () => {
    const result = oidc.getConfigurationSchema().validate({
      ...configurationValid,
      defaultrole: 'root',
    });
    expect(result.error?.message).toContain('"defaultrole" must be one of');
  });

  test('maskConfiguration reports the mapping', () => {
    oidc.configuration = {
      ...configurationValid,
      admingroup: 'a',
      operatorgroup: 'b',
      viewergroup: 'c',
      defaultrole: 'viewer',
    };
    expect(oidc.maskConfiguration()).toEqual(
      expect.objectContaining({
        admingroup: 'a',
        operatorgroup: 'b',
        viewergroup: 'c',
        defaultrole: 'viewer',
      }),
    );
  });
});

describe('idtokensignedalg', () => {
  const withPublicUrl = <T>(fn: () => T): T => {
    const previous = configuration.ddEnvVars.DD_PUBLIC_URL;
    configuration.ddEnvVars.DD_PUBLIC_URL = 'https://dd.example.com';
    try {
      return fn();
    } finally {
      if (previous === undefined) {
        delete configuration.ddEnvVars.DD_PUBLIC_URL;
      } else {
        configuration.ddEnvVars.DD_PUBLIC_URL = previous;
      }
    }
  };

  test('accepts ES256 and leaves it unset by default', () => {
    withPublicUrl(() => {
      expect(
        oidc.validateConfiguration({ ...configurationValid, idtokensignedalg: 'ES256' } as any)
          .idtokensignedalg,
      ).toBe('ES256');
      expect(oidc.validateConfiguration(configurationValid as any).idtokensignedalg).toBe(
        undefined,
      );
    });
  });

  test('rejects unsupported algorithms', () => {
    withPublicUrl(() => {
      expect(() =>
        oidc.validateConfiguration({ ...configurationValid, idtokensignedalg: 'none' } as any),
      ).toThrow();
    });
  });

  test('maskConfiguration exposes the configured algorithm', () => {
    oidc.configuration = { ...configurationValid, idtokensignedalg: 'ES256' } as any;
    expect(oidc.maskConfiguration().idtokensignedalg).toBe('ES256');
  });

  test('discovery passes id_token_signed_response_alg client metadata', async () => {
    oidc.configuration = { ...configurationValid, idtokensignedalg: 'ES256' } as any;
    openidClientMock.discovery = vi.fn().mockResolvedValue({});
    openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));
    oidc.client = undefined;
    await oidc.initAuthentication();
    expect(openidClientMock.discovery.mock.calls[0][2]).toEqual({
      client_secret: 'secret',
      id_token_signed_response_alg: 'ES256',
    });
  });

  test('discovery keeps the plain client secret when unset', async () => {
    oidc.configuration = { ...configurationValid } as any;
    openidClientMock.discovery = vi.fn().mockResolvedValue({});
    openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));
    oidc.client = undefined;
    await oidc.initAuthentication();
    expect(openidClientMock.discovery.mock.calls[0][2]).toBe('secret');
  });
});

describe('survivor killers: redaction, state checks, locks and config', () => {
  async function sanitizedMessage(message: string): Promise<string> {
    oidc.client = undefined;
    oidc.logoutUrl = undefined;
    openidClientMock.discovery = vi.fn().mockRejectedValue(new Error(message));
    await oidc.initAuthentication();
    const warning = (oidc.log.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    const prefix = 'OIDC discovery unavailable during startup (';
    const suffix = '). Drydock will retry on the next authentication attempt.';
    expect(warning.startsWith(prefix)).toBe(true);
    expect(warning.endsWith(suffix)).toBe(true);
    return warning.slice(prefix.length, warning.length - suffix.length);
  }

  function withPublicUrl<T>(fn: () => T): T {
    const previous = configuration.ddEnvVars.DD_PUBLIC_URL;
    configuration.ddEnvVars.DD_PUBLIC_URL = 'https://dd.example.com';
    try {
      return fn();
    } finally {
      if (previous === undefined) {
        delete configuration.ddEnvVars.DD_PUBLIC_URL;
      } else {
        configuration.ddEnvVars.DD_PUBLIC_URL = previous;
      }
    }
  }

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  function gatedSession(gate?: { promise: Promise<void> }) {
    return {
      reload: vi.fn((cb: () => void) => cb()),
      save: vi.fn((cb: () => void) => {
        if (gate) {
          void gate.promise.then(() => cb());
        } else {
          cb();
        }
      }),
    };
  }

  describe('error message redaction', () => {
    test('redacts http URLs that cannot be parsed, up to the next whitespace', async () => {
      expect(await sanitizedMessage('GET http://[::1 failed')).toBe('GET [unparseable URL] failed');
    });

    test('redacts a multi-space Bearer credential in full', async () => {
      expect(await sanitizedMessage('a Bearer   abcdef123456== b')).toBe('a Bearer [REDACTED] b');
    });

    test('redacts a full single-space Bearer credential, not just its first character', async () => {
      expect(await sanitizedMessage('a Bearer abcdef123456 b')).toBe('a Bearer [REDACTED] b');
    });

    test('redacts every private IPv4 range with multi-digit octets and optional ports', async () => {
      expect(
        await sanitizedMessage('10.111.222.133:8443 192.168.111.222 172.20.111.222:8443 end'),
      ).toBe('[internal-addr] [internal-addr] [internal-addr] end');
    });

    test('redacts the full port of a private address', async () => {
      expect(await sanitizedMessage('connect 10.1.2.3:44321 refused')).toBe(
        'connect [internal-addr] refused',
      );
    });

    test('redacts an absolute path at the start of the message, whole', async () => {
      expect(await sanitizedMessage('/var/lib/drydock/store/dd.sqlite is locked')).toBe(
        '[path] is locked',
      );
    });

    test('redacts a multi-segment absolute path after whitespace, whole', async () => {
      expect(await sanitizedMessage('open /var/lib/drydock/store/dd.sqlite failed')).toBe(
        'open [path] failed',
      );
    });
  });

  describe('OIDC state and pending check validation', () => {
    function validate(state: string, pending: Record<string, any>) {
      const session = createSessionWithPending(pending);
      const req = createCallbackReq(`/auth/oidc/default/cb?code=abc&state=${state}`, session);
      const res = createRes();
      const result = oidc.validateCallbackData(req, res, 'default');
      return { result, res };
    }

    const MISSING_STATE = {
      error: 'OIDC callback is missing state. Please retry authentication.',
      code: 'unauthorized',
    };
    const MISMATCH = {
      error: 'OIDC session state mismatch or expired. Please retry authentication.',
      code: 'unauthorized',
    };

    test('rejects a state with an invalid prefix as malformed', () => {
      const { result, res } = validate('%21%21abcdefgh', { 'valid-state': createPendingCheck() });
      expect(result).toBeUndefined();
      expect(res.json).toHaveBeenCalledWith(MISSING_STATE);
    });

    test('rejects a state with an invalid suffix as malformed', () => {
      const { result, res } = validate('abcdefgh%21%21', { 'valid-state': createPendingCheck() });
      expect(result).toBeUndefined();
      expect(res.json).toHaveBeenCalledWith(MISSING_STATE);
    });

    test('enforces the 8 to 256 character bounds on state', () => {
      const short = validate('abcdefg', { abcdefg: createPendingCheck() });
      expect(short.result).toBeUndefined();
      expect(short.res.json).toHaveBeenCalledWith(MISSING_STATE);

      const min = validate('abcdefgh', { abcdefgh: createPendingCheck() });
      expect(min.result?.callbackState).toBe('abcdefgh');

      const max = 'a'.repeat(256);
      expect(validate(max, { [max]: createPendingCheck() }).result?.callbackState).toBe(max);

      const long = 'a'.repeat(257);
      const tooLong = validate(long, { [long]: createPendingCheck() });
      expect(tooLong.result).toBeUndefined();
      expect(tooLong.res.json).toHaveBeenCalledWith(MISSING_STATE);
    });

    test('drops a pending check whose code verifier is an empty string', () => {
      const { result, res } = validate('valid-state', {
        'valid-state': { codeVerifier: '', createdAt: Date.now() },
      });
      expect(result).toBeUndefined();
      expect(res.json).toHaveBeenCalledWith(MISMATCH);
    });

    test('treats an empty stored state as absent and keys on the map key', () => {
      const { result } = validate('valid-state', {
        'valid-state': { state: '', codeVerifier: 'verifier', createdAt: Date.now() },
      });
      expect(result?.oidcCheck.state).toBe('valid-state');
      expect(result?.oidcCheck.codeVerifier).toBe('verifier');
    });

    test('drops a pending check that is not a plain object', () => {
      const check = Object.assign(() => undefined, {
        codeVerifier: 'verifier',
        createdAt: Date.now(),
      });
      const { result, res } = validate('valid-state', { 'valid-state': check });
      expect(result).toBeUndefined();
      expect(res.json).toHaveBeenCalledWith(MISMATCH);
    });

    test('redirect tolerates a null stored entry for the strategy', async () => {
      const session: any = { save: vi.fn((cb) => cb()), oidc: { default: null } };
      const res = createRes();
      await oidc.redirect(createReq({ session }), res);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ redirect: 'https://idp/auth' }),
      );
      expect(Object.keys(session.oidc.default.pending)).toHaveLength(1);
    });
  });

  describe('buildNextOidcChecks and persistCallbackSession', () => {
    const pending = {
      first: { state: 'first', codeVerifier: 'v1', createdAt: 1 },
      second: { state: 'second', codeVerifier: 'v2', createdAt: 2 },
    };

    test('returns an empty record when the session has no oidc entry', () => {
      expect(oidc.buildNextOidcChecks({}, 'default', pending, 'first')).toEqual({});
      expect(oidc.buildNextOidcChecks(undefined, 'default', pending, 'first')).toEqual({});
    });

    test('returns an empty record when the session oidc entry is not an object', () => {
      expect(oidc.buildNextOidcChecks({ oidc: 'abc' } as any, 'default', pending, 'first')).toEqual(
        {},
      );
    });

    test('does not create an oidc entry on a session that had none', async () => {
      const session: any = { save: vi.fn((cb) => cb()) };
      await oidc.persistCallbackSession(
        createReq({ session }),
        'default',
        pending,
        'first',
        undefined,
      );
      expect(session.oidc).toBeUndefined();
    });
  });

  describe('session lock chaining', () => {
    test('a finishing lock does not release a later waiter, and cleans up its own entry', async () => {
      const deleteSpy = vi.spyOn(Map.prototype, 'delete');
      try {
        const gate1 = deferred();
        const gate2 = deferred();
        const gate3 = deferred();
        const s1 = gatedSession(gate1);
        const s2 = gatedSession(gate2);
        const s3 = gatedSession(gate3);
        const sid = 'chain-session';
        const p1 = oidc.redirect(createReq({ sessionID: sid, session: s1 }), createRes());
        await flush();
        const p2 = oidc.redirect(createReq({ sessionID: sid, session: s2 }), createRes());
        await flush();
        expect(s1.reload).toHaveBeenCalledTimes(1);
        expect(s2.reload).not.toHaveBeenCalled();

        gate1.resolve();
        await flush();
        await p1;
        expect(s2.reload).toHaveBeenCalledTimes(1);
        expect(deleteSpy).not.toHaveBeenCalledWith(sid);

        const p3 = oidc.redirect(createReq({ sessionID: sid, session: s3 }), createRes());
        await flush();
        expect(s3.reload).not.toHaveBeenCalled();

        gate2.resolve();
        await flush();
        await p2;
        expect(s3.reload).toHaveBeenCalledTimes(1);

        gate3.resolve();
        await p3;
        expect(deleteSpy).toHaveBeenCalledWith(sid);
      } finally {
        deleteSpy.mockRestore();
      }
    });

    test('requests without a session id are not serialized', async () => {
      const gate = deferred();
      const s1 = gatedSession(gate);
      const s2 = gatedSession();
      const p1 = oidc.redirect(createReq({ session: s1 }), createRes());
      await flush();
      const p2 = oidc.redirect(createReq({ session: s2 }), createRes());
      await flush();
      expect(s2.reload).toHaveBeenCalledTimes(1);
      await p2;
      gate.resolve();
      await p1;
    });

    test('a numeric session id does not take the session lock', async () => {
      const gate = deferred();
      const s1 = gatedSession(gate);
      const s2 = gatedSession();
      const p1 = oidc.redirect(createReq({ sessionID: 999, session: s1 }), createRes());
      await flush();
      const p2 = oidc.redirect(createReq({ sessionID: 999, session: s2 }), createRes());
      await flush();
      expect(s2.reload).toHaveBeenCalledTimes(1);
      await p2;
      gate.resolve();
      await p1;
    });
  });

  describe('concurrent session limit configuration', () => {
    test.each([0, -2])('maxconcurrentsessions=%s falls back to the default cap', async (value) => {
      mockSuccessfulGrant(openidClientMock);
      const spy = vi.spyOn(configuration, 'getServerConfiguration');
      spy.mockReturnValue({
        session: { maxconcurrentsessions: value },
      } as ReturnType<typeof configuration.getServerConfiguration>);
      try {
        const session = createSessionWithPending({ 'valid-state': createPendingCheck() });
        const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
        req.sessionID = 'current-session';
        const stored = (expires: string) => ({
          passport: { user: JSON.stringify({ username: 'user@example.com' }) },
          cookie: { expires },
        });
        req.sessionStore = {
          all: vi.fn((done) =>
            done(null, {
              'session-a': stored('2026-01-01T00:00:00.000Z'),
              'session-b': stored('2026-01-02T00:00:00.000Z'),
            }),
          ),
          destroy: vi.fn((_sid, done) => done()),
        };
        const res = createRes();

        await oidc.callback(req, res);

        expect(req.sessionStore.destroy).not.toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledWith('https://dd.example.com');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('bearer header parsing', () => {
    beforeEach(() => {
      oidc.configuration = { ...configurationValid, bearer: true };
    });

    test('logs the strategy execution at debug level', async () => {
      await oidc.authenticateBearer({ headers: {} });
      expect(oidc.log.debug).toHaveBeenCalledWith('Executing oidc strategy');
    });

    test('ignores a Bearer that is not at the start of the header', async () => {
      const verify = vi.spyOn(oidc, 'verify');
      await expect(
        oidc.authenticateBearer({ headers: { authorization: 'Basic Bearer abcdef' } }),
      ).resolves.toBeUndefined();
      expect(verify).not.toHaveBeenCalled();
    });

    test('ignores a header with trailing content after the credential', async () => {
      const verify = vi.spyOn(oidc, 'verify');
      await expect(
        oidc.authenticateBearer({ headers: { authorization: 'Bearer abc def' } }),
      ).resolves.toBeUndefined();
      expect(verify).not.toHaveBeenCalled();
    });

    test('accepts several spaces between the scheme and the credential', async () => {
      const verify = vi
        .spyOn(oidc, 'verify')
        .mockImplementation(async (_token, done) => done(null, { username: 'u' }));
      await expect(
        oidc.authenticateBearer({ headers: { authorization: 'Bearer   abcdef' } }),
      ).resolves.toBeDefined();
      expect(verify).toHaveBeenCalledWith('abcdef', expect.any(Function));
    });

    test('omits the role key when the user has no role', async () => {
      vi.spyOn(oidc, 'verify').mockImplementation(async (_token, done) =>
        done(null, { username: 'u' }),
      );
      const principal = await oidc.authenticateBearer({
        headers: { authorization: 'Bearer abcdef' },
      });
      expect(principal).toStrictEqual({ kind: 'oidc', username: 'u' });
    });

    test('does not repeat the disabled warning just inside the interval', async () => {
      oidc.configuration = { ...configurationValid, bearer: false };
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const headers = { authorization: 'Bearer abcdef' };
      await oidc.authenticateBearer({ headers });
      nowSpy.mockReturnValue(1_000_000 + 5 * 60 * 1000 - 1);
      await oidc.authenticateBearer({ headers });
      expect(oidc.log.warn).toHaveBeenCalledTimes(1);
      nowSpy.mockRestore();
    });
  });

  describe('identity shape', () => {
    test('completeLogin leaves role off the principal when the user has none', () => {
      oidc.type = 'oidc';
      oidc.name = 'default';
      const req: any = createReq({ session: {} });
      oidc.completeLogin(req, createRes(), { username: 'u' }, 0n);
      expect(Object.hasOwn(req.principal, 'role')).toBe(false);
    });

    test('getUserFromAccessToken leaves role off the user when none is mapped', async () => {
      openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ email: 'user@example.com' });
      const user = await oidc.getUserFromAccessToken('access', 'sub-1');
      expect(Object.hasOwn(user, 'role')).toBe(false);
    });
  });

  describe('configuration', () => {
    test.each([
      'beareraudiences',
      'allowedemails',
      'allowedemaildomains',
      'requiredgroup',
      'admingroup',
      'operatorgroup',
      'viewergroup',
    ])('accepts an empty %s', (key) => {
      withPublicUrl(() => {
        expect(() =>
          oidc.validateConfiguration({ ...configurationValid, [key]: '' } as any),
        ).not.toThrow();
      });
    });

    test('rejects an unknown defaultrole with the allowed values in the message', () => {
      withPublicUrl(() => {
        expect(() =>
          oidc.validateConfiguration({ ...configurationValid, defaultrole: 'bogus' } as any),
        ).toThrowError(`"defaultrole" must be one of ${OIDC_DEFAULT_ROLE_VALUES.join(', ')}`);
      });
    });

    test('maskConfiguration does not invent an insecure key', () => {
      oidc.configuration = { ...configurationValid } as any;
      expect(Object.hasOwn(oidc.maskConfiguration(), 'insecure')).toBe(false);
    });

    test('names the CA certificate path in its validation error', async () => {
      oidc.client = undefined;
      oidc.configuration = { ...configurationValid, cafile: '   ' } as any;
      await oidc.initAuthentication();
      expect(oidc.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('OIDC CA certificate path cannot be empty'),
      );
    });

    test('insecure mode disables certificate verification on the dispatcher', async () => {
      oidc.client = undefined;
      oidc.logoutUrl = undefined;
      mockUndiciFetch.mockResolvedValue(new Response(null, { status: 200 }) as Response);
      oidc.configuration = { ...configurationValid, insecure: true } as any;
      openidClientMock.discovery = vi.fn().mockResolvedValue({});
      openidClientMock.buildEndSessionUrl = vi.fn().mockReturnValue(new URL('https://idp/logout'));
      await oidc.initAuthentication();
      const customFetch = openidClientMock.discovery.mock.calls[0][4][openidClientMock.customFetch];
      await customFetch('https://idp.example.com/.well-known/openid-configuration', {});
      const init = mockUndiciFetch.mock.calls[0][1] as { dispatcher?: unknown };
      const options = getUndiciAgentOptions(init.dispatcher) as {
        connect?: Record<string, unknown>;
      };
      expect(options.connect?.rejectUnauthorized).toBe(false);
    });
  });

  describe('rate limiter', () => {
    async function hit() {
      const server = express();
      oidc.name = 'default';
      oidc.getAuthenticator(server as any);
      const listener = await new Promise<http.Server>((resolve) => {
        const s = server.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const { port } = listener.address() as AddressInfo;
        return await new Promise<http.IncomingMessage>((resolve, reject) => {
          http
            .get(
              {
                host: '127.0.0.1',
                port,
                path: '/auth/oidc/default/cb',
                agent: false,
                headers: { 'x-forwarded-for': '203.0.113.9' },
              },
              (response) => {
                response.resume();
                resolve(response);
              },
            )
            .on('error', reject);
        });
      } finally {
        listener.closeAllConnections();
        listener.close();
      }
    }

    test('sends standard headers for 50 requests per 15 minutes and no legacy headers', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const response = await hit();
        expect(response.headers['ratelimit-limit']).toBe('50');
        expect(Number(response.headers['ratelimit-reset'])).toBeGreaterThan(890);
        expect(Number(response.headers['ratelimit-reset'])).toBeLessThanOrEqual(900);
        expect(response.headers['x-ratelimit-limit']).toBeUndefined();
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });
});

describe('identity linking (OIDC-SUBJECT-KEY)', () => {
  function runLogin(config: Record<string, unknown>, userInfo: Record<string, unknown>) {
    oidc.configuration = { ...configurationValid, ...config };
    openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
      access_token: 'access-token',
      claims: () => ({ sub: 'sub-1' }),
    });
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue({ sub: 'sub-1', ...userInfo });
    const session: any = createSessionWithPending({ 'valid-state': createPendingCheck() });
    session.regenerate = vi.fn((done) => done());
    const req = createCallbackReq('/auth/oidc/default/cb?code=abc&state=valid-state', session);
    const res = createRes();
    return oidc.callback(req, res).then(() => ({ req, res, session }));
  }

  test('a login links the issuer, subject and username before the session is written', async () => {
    const { res, session } = await runLogin({}, { email: 'user@example.com' });

    expect(mockLinkOidcIdentity).toHaveBeenCalledTimes(1);
    expect(mockLinkOidcIdentity).toHaveBeenCalledWith({
      issuer: 'https://idp.example.com',
      subject: 'sub-1',
      username: 'user@example.com',
    });
    expectPersistedUser(session, 'user@example.com', recordedIdp);
    expect(res.redirect).toHaveBeenCalled();
  });

  test('the username falls back to the subject when there is no email', async () => {
    await runLogin({}, {});

    expect(mockLinkOidcIdentity).toHaveBeenCalledWith({
      issuer: 'https://idp.example.com',
      subject: 'sub-1',
      username: 'sub-1',
    });
  });

  test('a bearer request links the subject its token was verified for', async () => {
    oidc.configuration = { ...configurationValid, bearer: true };
    vi.spyOn(oidc, 'verifyBearerAccessToken').mockResolvedValue({ subject: 'sub-9' } as never);
    openidClientMock.fetchUserInfo = vi
      .fn()
      .mockResolvedValue({ sub: 'sub-9', email: 'bearer@example.com' });

    await expect(
      oidc.authenticateBearer({ headers: { authorization: 'Bearer abcdef' } }),
    ).resolves.toEqual({ kind: 'oidc', username: 'bearer@example.com' });

    expect(mockLinkOidcIdentity).toHaveBeenCalledWith({
      issuer: 'https://idp.example.com',
      subject: 'sub-9',
      username: 'bearer@example.com',
    });
  });

  test.each([
    ['no sub', { email: 'user@example.com' }],
    ['an empty sub', { sub: '', email: 'user@example.com' }],
    ['a non-string sub', { sub: 42, email: 'user@example.com' }],
  ])('links nothing when userinfo has %s', async (_label, userInfo) => {
    openidClientMock.fetchUserInfo = vi.fn().mockResolvedValue(userInfo);

    await expect(oidc.getUserFromAccessToken('token')).resolves.toMatchObject({
      username: 'user@example.com',
    });

    expect(mockLinkOidcIdentity).not.toHaveBeenCalled();
  });

  test('a user the access policy denies gets no identity', async () => {
    const { res } = await runLogin(
      { allowedemails: 'other@example.com' },
      { email: 'user@example.com' },
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockLinkOidcIdentity).not.toHaveBeenCalled();
  });

  test('the session records the identity the login linked', async () => {
    mockLinkOidcIdentity.mockReturnValue({ id: 'identity-1' });

    const { req, res, session } = await runLogin({}, { email: 'user@example.com' });

    expect(res.redirect).toHaveBeenCalled();
    expect(req.principal).toMatchObject({
      kind: 'oidc',
      username: 'user@example.com',
      identityId: 'identity-1',
    });
    expect(JSON.parse(session.passport.user)).toMatchObject({
      kind: 'oidc',
      username: 'user@example.com',
      identityId: 'identity-1',
    });
  });

  test('the concurrent session limit counts the linked identity, not the username', async () => {
    mockLinkOidcIdentity.mockReturnValue({ id: 'identity-1' });
    const serverConfigurationSpy = vi.spyOn(configuration, 'getServerConfiguration');
    serverConfigurationSpy.mockReturnValue({
      session: { maxconcurrentsessions: 2 },
    } as ReturnType<typeof configuration.getServerConfiguration>);
    const stored = (username: string, identityId: string | undefined, expires: string) => ({
      passport: {
        user: JSON.stringify({
          v: 2,
          kind: 'oidc',
          username,
          providerId: 'oidc.default',
          ...(identityId === undefined ? {} : { identityId }),
        }),
      },
      cookie: { expires },
    });
    try {
      oidc.configuration = { ...configurationValid };
      openidClientMock.authorizationCodeGrant = vi.fn().mockResolvedValue({
        access_token: 'access-token',
        claims: () => ({ sub: 'sub-1' }),
      });
      openidClientMock.fetchUserInfo = vi
        .fn()
        .mockResolvedValue({ sub: 'sub-1', email: 'user@example.com' });
      const session: any = createSessionWithPending({ 'valid-state': createPendingCheck() });
      session.regenerate = vi.fn((done) => done());
      const req: any = createCallbackReq(
        '/auth/oidc/default/cb?code=abc&state=valid-state',
        session,
      );
      req.sessionID = 'sid-new';
      req.sessionStore = {
        all: vi.fn((done) =>
          done(null, {
            // The same identity under its former name, and a second one.
            'same-oldest': stored('old-name@example.com', 'identity-1', '2026-01-01T00:00:00.000Z'),
            'same-newer': stored('user@example.com', 'identity-1', '2026-01-02T00:00:00.000Z'),
            // A different subject that holds the same name now.
            'namesake-session': stored(
              'user@example.com',
              'identity-2',
              '2026-01-03T00:00:00.000Z',
            ),
          }),
        ),
        get: vi.fn((_sid, done) => done(null, { passport: { user: '{"username":"x"}' } })),
        destroy: vi.fn((_sid, done) => done()),
      };

      await oidc.callback(req, createRes());

      expect(req.principal.identityId).toBe('identity-1');
      expect(req.sessionStore.destroy).toHaveBeenCalledTimes(1);
      expect(req.sessionStore.destroy).toHaveBeenCalledWith('same-oldest', expect.any(Function));
    } finally {
      serverConfigurationSpy.mockRestore();
    }
  });

  test('a bearer principal carries the identity its token linked', async () => {
    mockLinkOidcIdentity.mockReturnValue({ id: 'identity-9' });
    oidc.configuration = { ...configurationValid, bearer: true };
    vi.spyOn(oidc, 'verifyBearerAccessToken').mockResolvedValue({ subject: 'sub-9' } as never);
    openidClientMock.fetchUserInfo = vi
      .fn()
      .mockResolvedValue({ sub: 'sub-9', email: 'bearer@example.com' });

    await expect(
      oidc.authenticateBearer({ headers: { authorization: 'Bearer abcdef' } }),
    ).resolves.toEqual({ kind: 'oidc', username: 'bearer@example.com', identityId: 'identity-9' });
  });

  test('a user the store could not link carries no identity id', async () => {
    mockLinkOidcIdentity.mockReturnValue(undefined);
    openidClientMock.fetchUserInfo = vi
      .fn()
      .mockResolvedValue({ sub: 'sub-1', email: 'user@example.com' });

    const user = await oidc.getUserFromAccessToken('token', 'sub-1');

    expect(Object.hasOwn(user, 'identityId')).toBe(false);
  });

  test('a store failure while linking fails the login instead of falling back to the username', async () => {
    mockLinkOidcIdentity.mockImplementation(() => {
      throw new Error('database is locked');
    });

    const { res, session } = await runLogin({}, { email: 'user@example.com' });

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.redirect).not.toHaveBeenCalled();
    expect(session.passport).toBeUndefined();
  });
});

describe('configurable scope', () => {
  function validateWithPublicUrl(scope: unknown) {
    const previousPublicUrl = configuration.ddEnvVars.DD_PUBLIC_URL;
    configuration.ddEnvVars.DD_PUBLIC_URL = 'https://dd.example.com';
    try {
      return oidc.validateConfiguration({ ...configurationValid, scope } as never);
    } finally {
      if (previousPublicUrl === undefined) {
        delete configuration.ddEnvVars.DD_PUBLIC_URL;
      } else {
        configuration.ddEnvVars.DD_PUBLIC_URL = previousPublicUrl;
      }
    }
  }

  async function requestedScope(config: Record<string, unknown>) {
    oidc.configuration = { ...configurationValid, ...config } as never;
    await oidc.redirect(createReq({ session: { save: vi.fn((cb) => cb()) } }), createRes());
    return openidClientMock.buildAuthorizationUrl.mock.calls[0][1].scope;
  }

  test('sends the default scope when SCOPE is unset', async () => {
    expect(await requestedScope({})).toBe('openid email profile');
  });

  test('passes a custom scope through to the authorization URL', async () => {
    const validated = validateWithPublicUrl('openid email profile groups');
    expect(await requestedScope({ scope: validated.scope })).toBe('openid email profile groups');
  });

  test('prepends openid when it is missing and logs it at debug', () => {
    expect(validateWithPublicUrl('email groups').scope).toBe('openid email groups');
    expect(oidc.log.debug).toHaveBeenCalledWith(expect.stringContaining('openid'));
  });

  test('keeps openid where it is and stays quiet when it is present', () => {
    expect(validateWithPublicUrl('groups openid').scope).toBe('groups openid');
    expect(oidc.log.debug).not.toHaveBeenCalled();
  });

  test('removes duplicate scopes', () => {
    expect(validateWithPublicUrl('openid  groups groups openid').scope).toBe('openid groups');
  });

  test.each([
    ['an empty value', ''],
    ['a blank value', '   '],
    ['a token with a double quote', 'openid "groups"'],
    ['a token with a backslash', 'openid gro\\ups'],
    ['a non-ASCII token', 'openid gröups'],
    ['more than 20 tokens', Array.from({ length: 21 }, (_, i) => `s${i}`).join(' ')],
  ])('rejects %s', (_label, scope) => {
    expect(() => validateWithPublicUrl(scope)).toThrow(/scope/);
  });

  test('counts openid toward the 20 token limit when it is prepended', () => {
    expect(() =>
      validateWithPublicUrl(Array.from({ length: 20 }, (_, i) => `s${i}`).join(' ')),
    ).toThrow(/at most 20/);
  });

  describe('missing groups claim warning', () => {
    async function login(config: Record<string, unknown>, claims: Record<string, unknown>) {
      oidc.configuration = { ...configurationValid, ...config } as never;
      openidClientMock.fetchUserInfo = vi
        .fn()
        .mockResolvedValue({ sub: 'sub-1', email: 'user@example.com', ...claims });
      await oidc.getUserFromAccessToken('access-token', 'sub-1');
    }

    test.each([
      ['requiredgroup', { requiredgroup: 'dd' }],
      ['admingroup', { admingroup: 'dd' }],
      ['operatorgroup', { operatorgroup: 'dd' }],
      ['viewergroup', { viewergroup: 'dd' }],
    ])('warns once when %s is set and the claim is absent', async (_label, config) => {
      const anyGroup = { ...config, defaultrole: 'viewer' };
      await login(anyGroup, {}).catch(() => undefined);
      await login(anyGroup, {}).catch(() => undefined);
      expect(oidc.log.warn).toHaveBeenCalledTimes(1);
      expect(oidc.log.warn).toHaveBeenCalledWith(expect.stringContaining('_SCOPE'));
    });

    test('does not warn when the claim is present', async () => {
      await login({ admingroup: 'dd' }, { groups: [] });
      expect(oidc.log.warn).not.toHaveBeenCalled();
    });

    test('checks the configured claim name', async () => {
      await login({ admingroup: 'dd', groupclaim: 'roles' }, { groups: ['dd'] });
      expect(oidc.log.warn).toHaveBeenCalledTimes(1);
    });

    test('does not warn when no group option is set', async () => {
      await login({ defaultrole: 'viewer' }, {});
      expect(oidc.log.warn).not.toHaveBeenCalled();
    });

    test('only checks the first login', async () => {
      await login({ admingroup: 'dd' }, { groups: ['dd'] });
      await login({ admingroup: 'dd' }, {});
      expect(oidc.log.warn).not.toHaveBeenCalled();
    });
  });
});
