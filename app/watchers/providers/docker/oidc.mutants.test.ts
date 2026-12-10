import axios from 'axios';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  appendOidcRequestBodyFields,
  applyRemoteOidcTokenPayload,
  buildDeviceCodeTokenRequest,
  buildTokenRequestBody,
  createMutableOidcState,
  determineGrantType,
  getOidcGrantType,
  getRemoteAuthResolution,
  handleTokenErrorResponse,
  initializeRemoteOidcStateFromConfiguration,
  isRemoteOidcTokenRefreshRequired,
  type MutableOidcState,
  OIDC_ACCESS_TOKEN_PATHS,
  OIDC_ACCESS_TOKEN_REFRESH_WINDOW_MS,
  OIDC_AUDIENCE_PATHS,
  OIDC_CLIENT_ID_PATHS,
  OIDC_CLIENT_SECRET_PATHS,
  OIDC_DEFAULT_ACCESS_TOKEN_TTL_MS,
  OIDC_DEFAULT_TIMEOUT_MS,
  OIDC_DEVICE_POLL_INTERVAL_MS,
  OIDC_DEVICE_POLL_TIMEOUT_MS,
  OIDC_DEVICE_URL_PATHS,
  OIDC_EXPIRES_IN_PATHS,
  OIDC_GRANT_TYPE_PATHS,
  OIDC_REFRESH_TOKEN_PATHS,
  OIDC_RESOURCE_PATHS,
  OIDC_SCOPE_PATHS,
  OIDC_TIMEOUT_PATHS,
  OIDC_TOKEN_ENDPOINT_PATHS,
  type OidcContext,
  performDeviceCodeFlow,
  pollDeviceCodeToken,
  refreshRemoteOidcAccessToken,
} from './oidc.js';

vi.mock('axios', () => ({
  default: {
    post: vi.fn(),
  },
}));

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const FORM_HEADERS = { 'Content-Type': 'application/x-www-form-urlencoded' };

// Fake secrets are built at runtime so no credential-shaped literal sits in the repo.
const CLIENT_SECRET = 's'.repeat(24);
const ACCESS_SECRET = 'a'.repeat(24);
const REFRESH_SECRET = 'r'.repeat(24);

const mockPost = vi.mocked(axios.post);

type Config = Record<string, string | number | undefined>;

function normalizeNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function createContext(config: Config = {}, overrides: Partial<OidcContext> = {}) {
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const sleep = vi.fn(async (_ms: number) => {});
  const state: MutableOidcState = {};
  const context: OidcContext = {
    watcherName: 'w1',
    log,
    state,
    getOidcAuthString: (paths) => {
      for (const path of paths) {
        const value = config[path];
        if (typeof value === 'string') {
          return value;
        }
      }
      return undefined;
    },
    getOidcAuthNumber: (paths) => {
      for (const path of paths) {
        const value = config[path];
        if (typeof value === 'number') {
          return value;
        }
      }
      return undefined;
    },
    normalizeNumber,
    sleep,
    ...overrides,
  };
  return { context, log, sleep, state };
}

function createSpiedState(initial: MutableOidcState = {}) {
  const backing: Record<string, unknown> = { ...initial };
  const setters = {
    accessToken: vi.fn(),
    refreshToken: vi.fn(),
    accessTokenExpiresAt: vi.fn(),
    deviceCodeCompleted: vi.fn(),
  };
  const state = {} as MutableOidcState;
  for (const key of Object.keys(setters) as (keyof typeof setters)[]) {
    Object.defineProperty(state, key, {
      get: () => backing[key],
      set: (value: unknown) => {
        setters[key](value);
        backing[key] = value;
      },
      enumerable: true,
    });
  }
  return { state, setters, backing };
}

function loggedText(...logs: { mock: { calls: unknown[][] } }[]) {
  return logs.map((log) => JSON.stringify(log.mock.calls)).join('\n');
}

describe('docker oidc mutation hardening', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    mockPost.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('constants', () => {
    test('timing constants carry their documented values', () => {
      expect(OIDC_ACCESS_TOKEN_REFRESH_WINDOW_MS).toBe(30_000);
      expect(OIDC_DEFAULT_ACCESS_TOKEN_TTL_MS).toBe(300_000);
      expect(OIDC_DEFAULT_TIMEOUT_MS).toBe(5000);
      expect(OIDC_DEVICE_POLL_INTERVAL_MS).toBe(5000);
      expect(OIDC_DEVICE_POLL_TIMEOUT_MS).toBe(300_000);
    });

    test('configuration path lists carry their documented keys in order', () => {
      expect(OIDC_TOKEN_ENDPOINT_PATHS).toEqual([
        'tokenurl',
        'tokenendpoint',
        'token_url',
        'token_endpoint',
        'token.url',
        'token.endpoint',
      ]);
      expect(OIDC_CLIENT_ID_PATHS).toEqual(['clientid', 'client_id', 'client.id']);
      expect(OIDC_CLIENT_SECRET_PATHS).toEqual(['clientsecret', 'client_secret', 'client.secret']);
      expect(OIDC_SCOPE_PATHS).toEqual(['scope']);
      expect(OIDC_RESOURCE_PATHS).toEqual(['resource']);
      expect(OIDC_AUDIENCE_PATHS).toEqual(['audience']);
      expect(OIDC_GRANT_TYPE_PATHS).toEqual(['granttype', 'grant_type']);
      expect(OIDC_ACCESS_TOKEN_PATHS).toEqual(['accesstoken', 'access_token']);
      expect(OIDC_REFRESH_TOKEN_PATHS).toEqual(['refreshtoken', 'refresh_token']);
      expect(OIDC_EXPIRES_IN_PATHS).toEqual(['expiresin', 'expires_in']);
      expect(OIDC_TIMEOUT_PATHS).toEqual(['timeout']);
      expect(OIDC_DEVICE_URL_PATHS).toEqual([
        'deviceurl',
        'deviceendpoint',
        'device_url',
        'device_endpoint',
        'device.url',
        'device.endpoint',
        'device_authorization_endpoint',
      ]);
    });
  });

  describe('createMutableOidcState descriptors', () => {
    test('every credential-bearing property is non-enumerable and non-configurable', () => {
      const state = createMutableOidcState({
        getAccessToken: () => ACCESS_SECRET,
        setAccessToken: () => {},
        getRefreshToken: () => REFRESH_SECRET,
        setRefreshToken: () => {},
        getAccessTokenExpiresAt: () => 1,
        setAccessTokenExpiresAt: () => {},
        getDeviceCodeCompleted: () => true,
        setDeviceCodeCompleted: () => {},
      });

      for (const key of ['accessToken', 'refreshToken', 'accessTokenExpiresAt']) {
        const descriptor = Object.getOwnPropertyDescriptor(state, key);
        expect(descriptor?.enumerable, key).toBe(false);
        expect(descriptor?.configurable, key).toBe(false);
      }
      const completed = Object.getOwnPropertyDescriptor(state, 'deviceCodeCompleted');
      expect(completed?.enumerable).toBe(false);
      expect(completed?.configurable).toBe(false);

      const toJson = Object.getOwnPropertyDescriptor(state, 'toJSON');
      expect(toJson?.enumerable).toBe(false);
      expect(toJson?.configurable).toBe(false);

      const inspect = Object.getOwnPropertyDescriptor(
        state,
        Symbol.for('nodejs.util.inspect.custom'),
      );
      expect(inspect?.enumerable).toBe(false);
      expect(inspect?.configurable).toBe(false);

      expect(Object.keys(state)).toEqual([]);
      expect(JSON.stringify(state)).not.toContain(ACCESS_SECRET);
      expect(JSON.stringify(state)).not.toContain(REFRESH_SECRET);
    });
  });

  describe('token error payload parsing', () => {
    const log = { debug: vi.fn() };

    test('null and non-object error shapes fall back to the generic message', () => {
      expect(() => handleTokenErrorResponse(null, 1000, { watcherName: 'w', log })).toThrow(
        'OIDC device authorization for w failed: null',
      );
      expect(() =>
        handleTokenErrorResponse({ response: null }, 1000, { watcherName: 'w', log }),
      ).toThrow('OIDC device authorization for w failed: [object Object]');
      expect(() =>
        handleTokenErrorResponse({ response: { data: null } }, 1000, { watcherName: 'w', log }),
      ).toThrow('OIDC device authorization for w failed: [object Object]');
    });

    test('a function-typed data value is not read as an error payload', () => {
      const data = Object.assign(() => {}, { error: 'access_denied' });
      expect(() =>
        handleTokenErrorResponse({ response: { data } }, 1000, { watcherName: 'w', log }),
      ).toThrow('OIDC device authorization for w failed: [object Object]');
    });

    test('expired_token and access_denied raise their specific failures', () => {
      expect(() =>
        handleTokenErrorResponse({ response: { data: { error: 'expired_token' } } }, 1000, {
          watcherName: 'w',
          log,
        }),
      ).toThrow('OIDC device authorization for w failed: device code expired before user');
      expect(() =>
        handleTokenErrorResponse({ response: { data: { error: 'access_denied' } } }, 1000, {
          watcherName: 'w',
          log,
        }),
      ).toThrow('OIDC device authorization for w failed: user denied the authorization request');
    });
  });

  describe('getRemoteAuthResolution', () => {
    const getFirstConfigString = vi.fn((value: unknown, paths: string[]) => {
      const record = value as Record<string, string> | undefined;
      for (const path of paths) {
        if (typeof record?.[path] === 'string') {
          return record[path];
        }
      }
      return undefined;
    });

    test('tolerates an undefined auth block', () => {
      expect(getRemoteAuthResolution(undefined, getFirstConfigString)).toEqual({
        authType: '',
        hasBearer: false,
        hasBasic: false,
        hasOidcConfig: false,
      });
    });

    test('basic auth needs both user and password', () => {
      expect(getRemoteAuthResolution({ user: 'u' }, getFirstConfigString).hasBasic).toBe(false);
      expect(getRemoteAuthResolution({ password: 'p' }, getFirstConfigString).hasBasic).toBe(false);
      expect(getRemoteAuthResolution({ user: 'u', password: 'p' }, getFirstConfigString)).toEqual({
        authType: 'basic',
        hasBearer: false,
        hasBasic: true,
        hasOidcConfig: false,
      });
    });

    test('an explicit type is lowercased and wins over detection', () => {
      expect(
        getRemoteAuthResolution({ type: 'OIDC', bearer: 'b' }, getFirstConfigString).authType,
      ).toBe('oidc');
    });

    test('oidc detection considers the token endpoint, access token and refresh token keys', () => {
      expect(
        getRemoteAuthResolution(
          { oidc: { token_endpoint: 'https://idp/token' } },
          getFirstConfigString,
        ).authType,
      ).toBe('oidc');
      expect(
        getRemoteAuthResolution({ oidc: { access_token: ACCESS_SECRET } }, getFirstConfigString)
          .authType,
      ).toBe('oidc');
      expect(
        getRemoteAuthResolution({ oidc: { refresh_token: REFRESH_SECRET } }, getFirstConfigString)
          .authType,
      ).toBe('oidc');
      expect(getRemoteAuthResolution({ oidc: {} }, getFirstConfigString).authType).toBe('');
    });
  });

  describe('initializeRemoteOidcStateFromConfiguration', () => {
    test('seeds the state from configuration with an absolute expiry', () => {
      const { context, state } = createContext({
        accesstoken: ACCESS_SECRET,
        refreshtoken: REFRESH_SECRET,
        expiresin: 120,
      });
      initializeRemoteOidcStateFromConfiguration(context);
      expect(state.accessToken).toBe(ACCESS_SECRET);
      expect(state.refreshToken).toBe(REFRESH_SECRET);
      expect(state.accessTokenExpiresAt).toBe(Date.now() + 120_000);
    });

    test('an expires_in of zero still produces an expiry', () => {
      const { context, state } = createContext({ accesstoken: ACCESS_SECRET, expiresin: 0 });
      initializeRemoteOidcStateFromConfiguration(context);
      expect(state.accessTokenExpiresAt).toBe(Date.now());
    });

    test('never overwrites credentials already held in state', () => {
      const { state, setters } = createSpiedState({
        accessToken: 'held-access',
        refreshToken: 'held-refresh',
        accessTokenExpiresAt: 5,
      });
      const { context } = createContext({
        accesstoken: ACCESS_SECRET,
        refreshtoken: REFRESH_SECRET,
        expiresin: 120,
      });
      context.state = state;
      initializeRemoteOidcStateFromConfiguration(context);
      expect(setters.accessToken).not.toHaveBeenCalled();
      expect(setters.refreshToken).not.toHaveBeenCalled();
      expect(setters.accessTokenExpiresAt).not.toHaveBeenCalled();
      expect(state.accessToken).toBe('held-access');
      expect(state.accessTokenExpiresAt).toBe(5);
    });

    test('writes nothing when nothing is configured', () => {
      const { state, setters } = createSpiedState();
      const { context } = createContext({});
      context.state = state;
      initializeRemoteOidcStateFromConfiguration(context);
      expect(setters.accessToken).not.toHaveBeenCalled();
      expect(setters.refreshToken).not.toHaveBeenCalled();
      expect(setters.accessTokenExpiresAt).not.toHaveBeenCalled();
    });

    test('expires_in without an access token does not set an expiry', () => {
      const { state, setters } = createSpiedState();
      const { context } = createContext({ expiresin: 120 });
      context.state = state;
      initializeRemoteOidcStateFromConfiguration(context);
      expect(setters.accessTokenExpiresAt).not.toHaveBeenCalled();
    });

    test('an access token without expires_in does not set an expiry', () => {
      const { state, setters } = createSpiedState();
      const { context } = createContext({ accesstoken: ACCESS_SECRET });
      context.state = state;
      initializeRemoteOidcStateFromConfiguration(context);
      expect(setters.accessToken).toHaveBeenCalledWith(ACCESS_SECRET);
      expect(setters.accessTokenExpiresAt).not.toHaveBeenCalled();
    });
  });

  describe('getOidcGrantType', () => {
    test('trims and lowercases a configured grant type', () => {
      expect(getOidcGrantType({ configuredGrantType: '  Client_Credentials  ' })).toBe(
        'client_credentials',
      );
      expect(getOidcGrantType({ configuredGrantType: 'REFRESH_TOKEN' })).toBe('refresh_token');
    });

    test('a whitespace-only grant type is treated as unset', () => {
      expect(getOidcGrantType({ configuredGrantType: '   ', refreshToken: 'r' })).toBe(
        'refresh_token',
      );
      expect(getOidcGrantType({ configuredGrantType: '   ' })).toBe('client_credentials');
    });

    test('defaults to client_credentials without refresh token or device url', () => {
      expect(getOidcGrantType({})).toBe('client_credentials');
      expect(getOidcGrantType({ deviceUrl: '' })).toBe('client_credentials');
    });

    test('a device url selects the device code grant', () => {
      expect(getOidcGrantType({ deviceUrl: 'https://idp/device' })).toBe(DEVICE_GRANT);
    });
  });

  describe('isRemoteOidcTokenRefreshRequired', () => {
    test('refresh is required exactly at the end of the refresh window', () => {
      const now = 1_000_000;
      const atBoundary = now + OIDC_ACCESS_TOKEN_REFRESH_WINDOW_MS;
      expect(
        isRemoteOidcTokenRefreshRequired(
          { accessToken: 'a', accessTokenExpiresAt: atBoundary },
          now,
        ),
      ).toBe(true);
      expect(
        isRemoteOidcTokenRefreshRequired(
          { accessToken: 'a', accessTokenExpiresAt: atBoundary + 1 },
          now,
        ),
      ).toBe(false);
    });

    test('defaults the clock to Date.now()', () => {
      const soon = Date.now() + OIDC_ACCESS_TOKEN_REFRESH_WINDOW_MS - 1;
      expect(
        isRemoteOidcTokenRefreshRequired({ accessToken: 'a', accessTokenExpiresAt: soon }),
      ).toBe(true);
    });
  });

  describe('determineGrantType', () => {
    test('client_credentials is accepted silently', () => {
      const { context, log } = createContext({ granttype: 'client_credentials' });
      expect(determineGrantType(context)).toEqual({ grantType: 'client_credentials' });
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('refresh_token with a stored refresh token is accepted silently', () => {
      const { context, log, state } = createContext({});
      state.refreshToken = REFRESH_SECRET;
      expect(determineGrantType(context)).toEqual({ grantType: 'refresh_token' });
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('refresh_token without a stored refresh token falls back once', () => {
      const { context, log } = createContext({ granttype: 'refresh_token' });
      expect(determineGrantType(context)).toEqual({ grantType: 'client_credentials' });
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledWith(
        'OIDC refresh token is missing for w1; fallback to client_credentials grant',
      );
    });

    test('device code grant with a url returns the url', () => {
      const { context, log } = createContext({
        granttype: DEVICE_GRANT,
        deviceurl: 'https://idp/device',
      });
      expect(determineGrantType(context)).toEqual({
        grantType: DEVICE_GRANT,
        deviceUrl: 'https://idp/device',
      });
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('device code grant without a url falls back once with its own message', () => {
      const { context, log } = createContext({ granttype: DEVICE_GRANT });
      expect(determineGrantType(context)).toEqual({ grantType: 'client_credentials' });
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledWith(
        'OIDC device authorization URL is missing for w1; fallback to client_credentials',
      );
    });

    test('an unsupported grant type falls back once and names the grant', () => {
      const { context, log } = createContext({ granttype: 'Password' });
      expect(determineGrantType(context)).toEqual({ grantType: 'client_credentials' });
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledWith(
        'OIDC grant type "password" is unsupported for w1; fallback to client_credentials',
      );
    });
  });

  describe('request body building', () => {
    test('absent parameters add no fields at all', () => {
      const body = new URLSearchParams();
      appendOidcRequestBodyFields(body, {});
      expect(body.toString()).toBe('');
    });

    test('an empty client secret is not sent even when secrets are allowed', () => {
      const body = new URLSearchParams();
      appendOidcRequestBodyFields(body, { clientId: 'cid', clientSecret: '' }, true);
      expect(body.has('client_secret')).toBe(false);
      expect(body.get('client_id')).toBe('cid');
    });

    test('the client secret is withheld when the caller opts out', () => {
      const body = new URLSearchParams();
      appendOidcRequestBodyFields(body, { clientId: 'cid', clientSecret: CLIENT_SECRET }, false);
      expect(body.has('client_secret')).toBe(false);
      expect(body.toString()).not.toContain(CLIENT_SECRET);
    });

    test('each optional field is written under its OAuth name', () => {
      const body = new URLSearchParams();
      appendOidcRequestBodyFields(body, {
        clientId: 'cid',
        clientSecret: CLIENT_SECRET,
        scope: 'openid',
        audience: 'aud',
        resource: 'res',
      });
      expect(Object.fromEntries(body)).toEqual({
        client_id: 'cid',
        client_secret: CLIENT_SECRET,
        scope: 'openid',
        audience: 'aud',
        resource: 'res',
      });
    });

    test.each([
      ['clientId', 'client_id'],
      ['scope', 'scope'],
      ['audience', 'audience'],
      ['resource', 'resource'],
    ])('an absent %s writes no %s field', (key, field) => {
      const body = new URLSearchParams();
      appendOidcRequestBodyFields(body, {
        clientId: 'cid',
        scope: 'openid',
        audience: 'aud',
        resource: 'res',
        [key]: undefined,
      });
      expect(body.has(field)).toBe(false);
      expect(body.toString()).not.toContain('undefined');
    });

    test('refresh_token is only sent for the refresh_token grant', () => {
      expect(
        buildTokenRequestBody('client_credentials', {}, REFRESH_SECRET).has('refresh_token'),
      ).toBe(false);
      expect(buildTokenRequestBody('refresh_token', {}, undefined).toString()).toBe(
        'grant_type=refresh_token',
      );
      expect(buildTokenRequestBody('refresh_token', {}, '').has('refresh_token')).toBe(false);
      expect(buildTokenRequestBody('refresh_token', {}, REFRESH_SECRET).get('refresh_token')).toBe(
        REFRESH_SECRET,
      );
    });

    test('client_credentials body carries the client secret', () => {
      const body = buildTokenRequestBody('client_credentials', {
        clientId: 'cid',
        clientSecret: CLIENT_SECRET,
      });
      expect(Object.fromEntries(body)).toEqual({
        grant_type: 'client_credentials',
        client_id: 'cid',
        client_secret: CLIENT_SECRET,
      });
    });

    test('device-code poll body carries grant, code and client credentials', () => {
      expect(Object.fromEntries(buildDeviceCodeTokenRequest('dc', 'cid', CLIENT_SECRET))).toEqual({
        grant_type: DEVICE_GRANT,
        device_code: 'dc',
        client_id: 'cid',
        client_secret: CLIENT_SECRET,
      });
      expect(buildDeviceCodeTokenRequest('dc', undefined, undefined).toString()).toBe(
        `grant_type=${encodeURIComponent(DEVICE_GRANT)}&device_code=dc`,
      );
    });
  });

  describe('applyRemoteOidcTokenPayload', () => {
    const options = { watcherName: 'w1', normalizeNumber };

    test('an undefined payload raises the missing access_token error', () => {
      expect(() => applyRemoteOidcTokenPayload({}, undefined as never, options)).toThrow(
        'Unable to refresh OIDC token for w1: token endpoint response does not contain access_token',
      );
    });

    test('a payload without access_token returns false when allowed and throws otherwise', () => {
      const { state, setters } = createSpiedState();
      expect(
        applyRemoteOidcTokenPayload(state, {}, { ...options, allowMissingAccessToken: true }),
      ).toBe(false);
      expect(setters.accessToken).not.toHaveBeenCalled();
      expect(() => applyRemoteOidcTokenPayload(state, {}, options)).toThrow(
        'Unable to refresh OIDC token for w1: token endpoint response does not contain access_token',
      );
    });

    test('a missing refresh_token keeps the one already held', () => {
      const { state, setters } = createSpiedState({ refreshToken: REFRESH_SECRET });
      applyRemoteOidcTokenPayload(state, { access_token: ACCESS_SECRET, expires_in: 60 }, options);
      expect(setters.refreshToken).not.toHaveBeenCalled();
      expect(state.refreshToken).toBe(REFRESH_SECRET);
    });

    test('expires_in drives an absolute expiry in milliseconds', () => {
      const { state } = createSpiedState();
      applyRemoteOidcTokenPayload(state, { access_token: ACCESS_SECRET, expires_in: 120 }, options);
      expect(state.accessTokenExpiresAt).toBe(Date.now() + 120_000);
    });

    test('a missing expires_in falls back to the default five minute TTL', () => {
      const { state } = createSpiedState();
      applyRemoteOidcTokenPayload(state, { access_token: ACCESS_SECRET }, options);
      expect(state.accessTokenExpiresAt).toBe(Date.now() + 300_000);
    });

    test('an expires_in of zero expires immediately', () => {
      const { state } = createSpiedState();
      applyRemoteOidcTokenPayload(state, { access_token: ACCESS_SECRET, expires_in: 0 }, options);
      expect(state.accessTokenExpiresAt).toBe(Date.now());
    });

    test('device completion is only flagged when requested', () => {
      const { state, setters } = createSpiedState();
      expect(applyRemoteOidcTokenPayload(state, { access_token: ACCESS_SECRET }, options)).toBe(
        true,
      );
      expect(setters.deviceCodeCompleted).not.toHaveBeenCalled();
      applyRemoteOidcTokenPayload(
        state,
        { access_token: ACCESS_SECRET },
        { ...options, markDeviceCodeCompleted: true },
      );
      expect(setters.deviceCodeCompleted).toHaveBeenCalledWith(true);
    });
  });

  describe('refreshRemoteOidcAccessToken', () => {
    test('throws when the token endpoint is not configured', async () => {
      const { context } = createContext({});
      await expect(refreshRemoteOidcAccessToken(context)).rejects.toThrow(
        'Unable to refresh OIDC token for w1: missing auth.oidc token endpoint',
      );
      expect(mockPost).not.toHaveBeenCalled();
    });

    test('client_credentials posts a form body to the token endpoint and stores the result', async () => {
      mockPost.mockResolvedValueOnce({
        data: { access_token: ACCESS_SECRET, refresh_token: REFRESH_SECRET, expires_in: 90 },
      });
      const { context, state } = createContext({
        tokenurl: 'https://idp/token',
        clientid: 'cid',
        clientsecret: CLIENT_SECRET,
        scope: 'openid',
        audience: 'aud',
        resource: 'res',
        timeout: 1234,
      });

      await refreshRemoteOidcAccessToken(context);

      expect(mockPost).toHaveBeenCalledTimes(1);
      const [url, body, options] = mockPost.mock.calls[0];
      expect(url).toBe('https://idp/token');
      expect(Object.fromEntries(new URLSearchParams(body as string))).toEqual({
        grant_type: 'client_credentials',
        client_id: 'cid',
        client_secret: CLIENT_SECRET,
        scope: 'openid',
        audience: 'aud',
        resource: 'res',
      });
      expect(options).toEqual({ headers: FORM_HEADERS, timeout: 1234 });
      expect(state.accessToken).toBe(ACCESS_SECRET);
      expect(state.refreshToken).toBe(REFRESH_SECRET);
      expect(state.accessTokenExpiresAt).toBe(Date.now() + 90_000);
    });

    test('uses the default timeout when none is configured', async () => {
      mockPost.mockResolvedValueOnce({ data: { access_token: ACCESS_SECRET } });
      const { context } = createContext({ tokenurl: 'https://idp/token' });
      await refreshRemoteOidcAccessToken(context);
      expect(mockPost.mock.calls[0][2]).toEqual({ headers: FORM_HEADERS, timeout: 5000 });
    });

    test('refresh_token grant sends the stored refresh token', async () => {
      mockPost.mockResolvedValueOnce({ data: { access_token: ACCESS_SECRET } });
      const { context, state } = createContext({ tokenurl: 'https://idp/token' });
      state.refreshToken = REFRESH_SECRET;
      await refreshRemoteOidcAccessToken(context);
      expect(Object.fromEntries(new URLSearchParams(mockPost.mock.calls[0][1] as string))).toEqual({
        grant_type: 'refresh_token',
        refresh_token: REFRESH_SECRET,
      });
    });

    test('a token endpoint response without data raises the missing access_token error', async () => {
      mockPost.mockResolvedValueOnce(undefined);
      const { context } = createContext({ tokenurl: 'https://idp/token' });
      await expect(refreshRemoteOidcAccessToken(context)).rejects.toThrow(
        'Unable to refresh OIDC token for w1: token endpoint response does not contain access_token',
      );
    });

    test('a failed token request propagates and leaves the state untouched', async () => {
      mockPost.mockRejectedValueOnce(new Error('connect refused'));
      const { context, state } = createContext({ tokenurl: 'https://idp/token' });
      await expect(refreshRemoteOidcAccessToken(context)).rejects.toThrow('connect refused');
      expect(state.accessToken).toBeUndefined();
    });

    test('a device grant runs the device flow and does not post a plain token request first', async () => {
      mockPost
        .mockResolvedValueOnce({
          data: { device_code: 'dc', user_code: 'UC', verification_uri: 'v' },
        })
        .mockResolvedValueOnce({ data: { access_token: ACCESS_SECRET } });
      const { context, state, sleep } = createContext({
        tokenurl: 'https://idp/token',
        deviceurl: 'https://idp/device',
        clientid: 'cid',
        clientsecret: CLIENT_SECRET,
        scope: 'openid',
        audience: 'aud',
        resource: 'res',
        timeout: 777,
      });

      await refreshRemoteOidcAccessToken(context);

      expect(mockPost).toHaveBeenCalledTimes(2);
      expect(mockPost.mock.calls[0][0]).toBe('https://idp/device');
      expect(Object.fromEntries(new URLSearchParams(mockPost.mock.calls[0][1] as string))).toEqual({
        client_id: 'cid',
        scope: 'openid',
        audience: 'aud',
        resource: 'res',
      });
      expect(mockPost.mock.calls[0][2]).toEqual({ headers: FORM_HEADERS, timeout: 777 });
      expect(mockPost.mock.calls[1][0]).toBe('https://idp/token');
      expect(Object.fromEntries(new URLSearchParams(mockPost.mock.calls[1][1] as string))).toEqual({
        grant_type: DEVICE_GRANT,
        device_code: 'dc',
        client_id: 'cid',
        client_secret: CLIENT_SECRET,
      });
      expect(mockPost.mock.calls[1][2]).toEqual({ headers: FORM_HEADERS, timeout: 777 });
      expect(sleep).toHaveBeenCalledWith(5000);
      expect(state.accessToken).toBe(ACCESS_SECRET);
      expect(state.deviceCodeCompleted).toBe(true);
    });
  });

  describe('performDeviceCodeFlow', () => {
    const flowOptions = {
      tokenEndpoint: 'https://idp/token',
      clientId: 'cid',
      clientSecret: CLIENT_SECRET,
    };

    function queueFlow(devicePayload: Record<string, unknown>) {
      mockPost
        .mockResolvedValueOnce({ data: devicePayload })
        .mockResolvedValueOnce({ data: { access_token: ACCESS_SECRET } });
    }

    test('the device authorization request never carries the client secret', async () => {
      queueFlow({ device_code: 'dc', user_code: 'UC', verification_uri: 'https://v' });
      const { context } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', flowOptions);
      const body = mockPost.mock.calls[0][1] as string;
      expect(body).not.toContain('client_secret');
      expect(body).not.toContain(CLIENT_SECRET);
      expect(mockPost.mock.calls[0][2]).toEqual({ headers: FORM_HEADERS, timeout: 5000 });
    });

    test('rejects a device response without a device_code', async () => {
      mockPost.mockResolvedValueOnce({ data: { user_code: 'UC' } });
      const { context } = createContext();
      await expect(
        performDeviceCodeFlow(context, 'https://idp/device', flowOptions),
      ).rejects.toThrow(
        'OIDC device authorization for w1 failed: response does not contain device_code',
      );
      expect(mockPost).toHaveBeenCalledTimes(1);
    });

    test('a device response without data is treated as missing device_code', async () => {
      mockPost.mockResolvedValueOnce(undefined);
      const { context } = createContext();
      await expect(
        performDeviceCodeFlow(context, 'https://idp/device', flowOptions),
      ).rejects.toThrow('response does not contain device_code');
    });

    test('the complete verification uri wins over everything else', async () => {
      queueFlow({
        device_code: 'dc',
        user_code: 'UC',
        verification_uri: 'https://v',
        verification_uri_complete: 'https://v?code=UC',
      });
      const { context, log } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', flowOptions);
      expect(log.info).toHaveBeenNthCalledWith(
        1,
        'OIDC device authorization for w1: visit https://v?code=UC to authorize this device',
      );
    });

    test('the url spelling of the complete verification uri is accepted', async () => {
      queueFlow({ device_code: 'dc', verification_url_complete: 'https://v?x=1' });
      const { context, log } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', flowOptions);
      expect(log.info).toHaveBeenNthCalledWith(
        1,
        'OIDC device authorization for w1: visit https://v?x=1 to authorize this device',
      );
    });

    test('verification_uri with a user code logs both', async () => {
      queueFlow({ device_code: 'dc', user_code: 'UC', verification_uri: 'https://v' });
      const { context, log } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', flowOptions);
      expect(log.info).toHaveBeenNthCalledWith(
        1,
        'OIDC device authorization for w1: visit https://v and enter code UC',
      );
    });

    test('verification_url is used when verification_uri is absent', async () => {
      queueFlow({ device_code: 'dc', user_code: 'UC', verification_url: 'https://legacy' });
      const { context, log } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', flowOptions);
      expect(log.info).toHaveBeenNthCalledWith(
        1,
        'OIDC device authorization for w1: visit https://legacy and enter code UC',
      );
    });

    test('verification_uri wins over verification_url when both are present', async () => {
      queueFlow({
        device_code: 'dc',
        user_code: 'UC',
        verification_uri: 'https://primary',
        verification_url: 'https://legacy',
      });
      const { context, log } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', flowOptions);
      expect(log.info).toHaveBeenNthCalledWith(
        1,
        'OIDC device authorization for w1: visit https://primary and enter code UC',
      );
    });

    test('a user code without a verification uri logs N/A for the uri', async () => {
      queueFlow({ device_code: 'dc', user_code: 'UC' });
      const { context, log } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', flowOptions);
      expect(log.info).toHaveBeenNthCalledWith(
        1,
        'OIDC device authorization for w1: user_code=UC, verification_uri=N/A',
      );
    });

    test('a verification uri without a user code logs N/A for the code', async () => {
      queueFlow({ device_code: 'dc', verification_uri: 'https://v' });
      const { context, log } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', flowOptions);
      expect(log.info).toHaveBeenNthCalledWith(
        1,
        'OIDC device authorization for w1: user_code=N/A, verification_uri=https://v',
      );
    });

    test('neither code nor uri logs N/A for both', async () => {
      queueFlow({ device_code: 'dc' });
      const { context, log } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', flowOptions);
      expect(log.info).toHaveBeenNthCalledWith(
        1,
        'OIDC device authorization for w1: user_code=N/A, verification_uri=N/A',
      );
    });

    test('server interval and expiry drive the poll cadence and the timeout message', async () => {
      mockPost.mockResolvedValueOnce({
        data: { device_code: 'dc', interval: 2, expires_in: 10 },
      });
      mockPost.mockRejectedValue({ response: { data: { error: 'authorization_pending' } } });
      const { context } = createContext(
        {},
        {
          sleep: vi.fn(async (ms: number) => {
            vi.advanceTimersByTime(ms);
          }),
        },
      );
      await expect(
        performDeviceCodeFlow(context, 'https://idp/device', flowOptions),
      ).rejects.toThrow('OIDC device authorization for w1 failed: polling timed out after 10000ms');
      expect(context.sleep).toHaveBeenCalledTimes(5);
      expect(context.sleep).toHaveBeenCalledWith(2000);
    });

    test('defaults to a five second interval and five minute timeout', async () => {
      mockPost.mockResolvedValueOnce({ data: { device_code: 'dc' } });
      mockPost.mockRejectedValue({ response: { data: { error: 'authorization_pending' } } });
      const { context } = createContext(
        {},
        {
          sleep: vi.fn(async (ms: number) => {
            vi.advanceTimersByTime(ms);
          }),
        },
      );
      await expect(
        performDeviceCodeFlow(context, 'https://idp/device', flowOptions),
      ).rejects.toThrow('polling timed out after 300000ms');
      expect(context.sleep).toHaveBeenCalledTimes(60);
      expect(context.sleep).toHaveBeenCalledWith(5000);
    });

    test('a configured timeout reaches the device request', async () => {
      queueFlow({ device_code: 'dc' });
      const { context } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', { ...flowOptions, timeout: 4321 });
      expect(mockPost.mock.calls[0][2]).toEqual({ headers: FORM_HEADERS, timeout: 4321 });
    });

    test('logs never contain the client secret or issued tokens', async () => {
      mockPost
        .mockResolvedValueOnce({
          data: { device_code: 'dc', user_code: 'UC', verification_uri: 'https://v' },
        })
        .mockRejectedValueOnce({
          response: { data: { error: 'slow_down' } },
          config: { data: `client_secret=${CLIENT_SECRET}` },
        })
        .mockResolvedValueOnce({
          data: { access_token: ACCESS_SECRET, refresh_token: REFRESH_SECRET },
        });
      const { context, log } = createContext();
      await performDeviceCodeFlow(context, 'https://idp/device', flowOptions);
      const text = loggedText(log.info, log.warn, log.debug);
      for (const secret of [CLIENT_SECRET, ACCESS_SECRET, REFRESH_SECRET]) {
        expect(text).not.toContain(secret);
      }
    });
  });

  describe('pollDeviceCodeToken', () => {
    const pollOptions = {
      tokenEndpoint: 'https://idp/token',
      deviceCode: 'dc',
      clientId: 'cid',
      clientSecret: CLIENT_SECRET,
      pollIntervalMs: 1000,
      pollTimeoutMs: 60_000,
    };

    test('posts a form-encoded poll request with the default timeout', async () => {
      mockPost.mockResolvedValueOnce({ data: { access_token: ACCESS_SECRET } });
      const { context } = createContext();
      await pollDeviceCodeToken(context, pollOptions);
      expect(mockPost).toHaveBeenCalledWith(
        'https://idp/token',
        buildDeviceCodeTokenRequest('dc', 'cid', CLIENT_SECRET).toString(),
        { headers: FORM_HEADERS, timeout: 5000 },
      );
    });

    test('a configured timeout is passed through', async () => {
      mockPost.mockResolvedValueOnce({ data: { access_token: ACCESS_SECRET } });
      const { context } = createContext();
      await pollDeviceCodeToken(context, { ...pollOptions, timeout: 999 });
      expect(mockPost.mock.calls[0][2]).toEqual({ headers: FORM_HEADERS, timeout: 999 });
    });

    test('success stores the tokens, flags completion and logs once', async () => {
      mockPost.mockResolvedValueOnce({
        data: { access_token: ACCESS_SECRET, refresh_token: REFRESH_SECRET, expires_in: 30 },
      });
      const { context, state, log, sleep } = createContext();
      await pollDeviceCodeToken(context, pollOptions);
      expect(sleep).toHaveBeenCalledWith(1000);
      expect(state.accessToken).toBe(ACCESS_SECRET);
      expect(state.refreshToken).toBe(REFRESH_SECRET);
      expect(state.accessTokenExpiresAt).toBe(Date.now() + 30_000);
      expect(state.deviceCodeCompleted).toBe(true);
      expect(log.info).toHaveBeenCalledTimes(1);
      expect(log.info).toHaveBeenCalledWith(
        'OIDC device authorization for w1 completed successfully',
      );
      expect(loggedText(log.info, log.warn, log.debug)).not.toContain(ACCESS_SECRET);
    });

    test('a 200 response without access_token keeps polling', async () => {
      mockPost
        .mockResolvedValueOnce({ data: {} })
        .mockResolvedValueOnce({ data: { access_token: ACCESS_SECRET } });
      const { context, sleep, state } = createContext();
      await pollDeviceCodeToken(context, pollOptions);
      expect(sleep).toHaveBeenCalledTimes(2);
      expect(state.accessToken).toBe(ACCESS_SECRET);
    });

    test('slow_down widens the interval for later polls', async () => {
      mockPost
        .mockRejectedValueOnce({ response: { data: { error: 'slow_down' } } })
        .mockRejectedValueOnce({ response: { data: { error: 'authorization_pending' } } })
        .mockResolvedValueOnce({ data: { access_token: ACCESS_SECRET } });
      const { context, sleep } = createContext();
      await pollDeviceCodeToken(context, pollOptions);
      expect(sleep.mock.calls.map((call) => call[0])).toEqual([1000, 6000, 6000]);
    });

    test('a fatal token error aborts polling', async () => {
      mockPost.mockRejectedValueOnce({ response: { data: { error: 'access_denied' } } });
      const { context, sleep } = createContext();
      await expect(pollDeviceCodeToken(context, pollOptions)).rejects.toThrow(
        'user denied the authorization request',
      );
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    test('a zero timeout expires before any request is made', async () => {
      const { context, sleep } = createContext();
      await expect(
        pollDeviceCodeToken(context, { ...pollOptions, pollTimeoutMs: 0 }),
      ).rejects.toThrow('OIDC device authorization for w1 failed: polling timed out after 0ms');
      expect(sleep).not.toHaveBeenCalled();
      expect(mockPost).not.toHaveBeenCalled();
    });

    test('cancellation before the first sleep and after the sleep both abort', async () => {
      const cancelled = createContext({}, { isDeviceCodePollingCancelled: () => true });
      await expect(pollDeviceCodeToken(cancelled.context, pollOptions)).rejects.toThrow(
        'OIDC device authorization for w1 cancelled because watcher was deregistered',
      );
      expect(cancelled.sleep).not.toHaveBeenCalled();

      let cancelledNow = false;
      const afterSleep = createContext(
        {},
        {
          isDeviceCodePollingCancelled: () => cancelledNow,
          sleep: vi.fn(async () => {
            cancelledNow = true;
          }),
        },
      );
      await expect(pollDeviceCodeToken(afterSleep.context, pollOptions)).rejects.toThrow(
        'cancelled because watcher was deregistered',
      );
      expect(mockPost).not.toHaveBeenCalled();
    });

    test('cancellation while the token request is in flight discards the response', async () => {
      let cancelledNow = false;
      mockPost.mockImplementationOnce(async () => {
        cancelledNow = true;
        return { data: { access_token: ACCESS_SECRET } };
      });
      const { context, state } = createContext(
        {},
        { isDeviceCodePollingCancelled: () => cancelledNow },
      );
      await expect(pollDeviceCodeToken(context, pollOptions)).rejects.toThrow(
        'cancelled because watcher was deregistered',
      );
      expect(state.accessToken).toBeUndefined();
    });
  });
});
