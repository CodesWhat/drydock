import axios from 'axios';
import { expect, test, vi } from 'vitest';
import { getVersion } from '../../../configuration/index.js';
import Mau from './Mau.js';

const USER_AGENT = `Drydock/${getVersion()}`;

const TEST_TOKEN = 'abcdef';

let mau: Mau;

vi.mock('axios');

beforeEach(() => {
  mau = new Mau();
  mau.configuration = {
    url: 'https://dock.mau.dev',
    authurl: 'https://dock.mau.dev',
    token: TEST_TOKEN,
  };
  vi.clearAllMocks();
});

test('validatedConfiguration should initialize when configuration is empty string', async () => {
  expect(mau.validateConfiguration('')).toStrictEqual({});
});

test('validatedConfiguration should initialize when configuration is valid', async () => {
  expect(
    mau.validateConfiguration({
      token: TEST_TOKEN,
    }),
  ).toStrictEqual({
    url: 'https://dock.mau.dev',
    authurl: 'https://dock.mau.dev',
    token: TEST_TOKEN,
  });
});

test.each([
  ['url', { url: 'https://ci-user:s3cr3t-pass@dock.mau.dev' }],
  ['authurl', { authurl: 'https://ci-user:s3cr3t-pass@dock.mau.dev' }],
])('validatedConfiguration should reject %s carrying userinfo', async (_field, override) => {
  // Test fixture credentials - not real secrets
  let message = '';
  try {
    mau.validateConfiguration({ token: TEST_TOKEN, ...override });
  } catch (error: any) {
    message = error.message;
  }
  expect(message).toContain('must not contain credentials');
  expect(message).not.toContain('s3cr3t-pass');
});

test('maskConfiguration should mask token', async () => {
  expect(mau.maskConfiguration()).toEqual({
    url: 'https://dock.mau.dev',
    authurl: 'https://dock.mau.dev',
    token: '[REDACTED]',
  });
});

test('match should return true for dock.mau.dev', async () => {
  expect(
    mau.match({
      registry: {
        url: 'dock.mau.dev',
      },
    }),
  ).toBeTruthy();
});

test('match should return true for subdomains of dock.mau.dev', async () => {
  expect(
    mau.match({
      registry: {
        url: 'registry.dock.mau.dev',
      },
    }),
  ).toBeTruthy();
});

test('match should return false for other registries', async () => {
  expect(
    mau.match({
      registry: {
        url: 'registry.gitlab.com',
      },
    }),
  ).toBeFalsy();
});

test('match should return false and never throw when registry url is missing', async () => {
  expect(() => mau.match({ registry: { url: undefined } })).not.toThrow();
  expect(() => mau.match({})).not.toThrow();
  expect(mau.match({ registry: { url: undefined } })).toBe(false);
  expect(mau.match({})).toBe(false);
});

test('match should reject hostnames that bypass unescaped dot in regex', async () => {
  expect(mau.match({ registry: { url: 'dockXmauXdev' } })).toBe(false);
  expect(mau.match({ registry: { url: 'evil-dock.mau.dev.attacker.com' } })).toBe(false);
  expect(mau.match({ registry: { url: 'notdock.mau.dev' } })).toBe(false);
});

test('authenticate should perform request with token auth when token is configured', async () => {
  axios.mockImplementation(() => ({
    data: {
      token: 'token',
    },
  }));

  await expect(
    mau.authenticate(
      { name: 'team/image' },
      {
        headers: {},
      },
    ),
  ).resolves.toEqual({ headers: { Authorization: 'Bearer token' } });

  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      headers: expect.objectContaining({
        Authorization: `Basic ${Buffer.from(`:${TEST_TOKEN}`, 'utf-8').toString('base64')}`,
      }),
    }),
  );
});

test('authenticate should reuse the dock.mau.dev token until it expires', async () => {
  axios.mockResolvedValue({ data: { token: 'token' } });

  await mau.authenticate({ name: 'team/image' }, { headers: {} });
  await mau.authenticate({ name: 'team/image' }, { headers: {} });

  expect(axios).toHaveBeenCalledTimes(1);
});

test('authenticate should omit basic auth when token is not configured', async () => {
  const mauPublic = new Mau();
  mauPublic.configuration = {
    url: 'https://dock.mau.dev',
    authurl: 'https://dock.mau.dev',
  };

  axios.mockImplementation(() => ({
    data: {
      token: 'public-token',
    },
  }));

  await expect(
    mauPublic.authenticate(
      { name: 'team/image' },
      {
        headers: {},
      },
    ),
  ).resolves.toEqual({ headers: { Authorization: 'Bearer public-token' } });

  expect(axios).toHaveBeenCalledWith(
    expect.objectContaining({
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
    }),
  );
});

test('authenticate should throw when token endpoint returns empty response', async () => {
  axios.mockImplementation(() => ({
    data: {},
  }));

  await expect(
    mau.authenticate(
      { name: 'team/image' },
      {
        headers: {},
      },
    ),
  ).rejects.toThrow('does not contain token');
});

test('authenticate should propagate network errors', async () => {
  axios.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:443'));

  await expect(mau.authenticate({ name: 'team/image' }, { headers: {} })).rejects.toThrow(
    'connect ECONNREFUSED 127.0.0.1:443',
  );
});

test('authenticate should propagate timeout errors', async () => {
  axios.mockRejectedValue(new Error('timeout of 15000ms exceeded'));

  await expect(mau.authenticate({ name: 'team/image' }, { headers: {} })).rejects.toThrow(
    'timeout of 15000ms exceeded',
  );
});

test('authenticate should propagate 429 rate limit errors', async () => {
  const error = new Error('Request failed with status code 429');
  (error as any).response = { status: 429, headers: { 'retry-after': '0' } };
  axios.mockRejectedValue(error);

  await expect(mau.authenticate({ name: 'team/image' }, { headers: {} })).rejects.toThrow(
    'Request failed with status code 429',
  );
});

test('normalizeImage should return the proper registry v2 endpoint', async () => {
  expect(
    mau.normalizeImage({
      name: 'test/image',
      registry: {
        url: 'dock.mau.dev',
      },
    }),
  ).toStrictEqual({
    name: 'test/image',
    registry: {
      url: 'https://dock.mau.dev/v2',
    },
  });
});

test('getAuthPull should return undefined when no token is configured', async () => {
  const mauPublic = new Mau();
  mauPublic.configuration = {
    url: 'https://dock.mau.dev',
    authurl: 'https://dock.mau.dev',
  };
  await expect(mauPublic.getAuthPull()).resolves.toBeUndefined();
});

test('getAuthPull should return username/password when token is configured', async () => {
  await expect(mau.getAuthPull()).resolves.toEqual({
    username: '',
    password: TEST_TOKEN,
  });
});

test('init should default url/authurl when configuration is undefined', async () => {
  const mauDefault = new Mau();
  mauDefault.configuration = undefined;

  mauDefault.init();

  expect(mauDefault.configuration).toEqual({
    url: 'https://dock.mau.dev',
    authurl: 'https://dock.mau.dev',
  });
});

test('init should keep an object configuration instead of resetting it to defaults', async () => {
  const mauCustom = new Mau();
  mauCustom.configuration = {
    url: 'https://dock.example.test',
    authurl: 'https://auth.example.test',
    token: TEST_TOKEN,
  };
  await mauCustom.init();
  expect(mauCustom.configuration).toStrictEqual({
    url: 'https://dock.example.test',
    authurl: 'https://auth.example.test',
    token: TEST_TOKEN,
  });
});

test('init should convert string configuration to object defaults', async () => {
  const mauString = new Mau();
  mauString.configuration = 'legacy-string-config';

  mauString.init();

  expect(mauString.configuration).toEqual({
    url: 'https://dock.mau.dev',
    authurl: 'https://dock.mau.dev',
  });
});

test('authenticate should pass httpsAgent to axios when insecure=true', async () => {
  axios.mockImplementation(() => ({ data: { token: 'token' } }));

  const mauInsecure = new Mau();
  mauInsecure.configuration = {
    url: 'https://dock.mau.dev',
    authurl: 'https://dock.mau.dev',
    token: TEST_TOKEN,
    insecure: true,
  };

  await mauInsecure.authenticate({ name: 'team/image' }, { headers: {} });

  expect(axios).toHaveBeenCalledWith(expect.objectContaining({ httpsAgent: expect.anything() }));
  const calledConfig = (axios as ReturnType<typeof vi.fn>).mock.calls[0][0];
  expect(calledConfig.httpsAgent.options.rejectUnauthorized).toBe(false);
});

test('authenticate should NOT attach httpsAgent when no TLS config is set', async () => {
  axios.mockImplementation(() => ({ data: { token: 'token' } }));

  await mau.authenticate({ name: 'team/image' }, { headers: {} });

  const calledConfig = (axios as ReturnType<typeof vi.fn>).mock.calls[0][0];
  expect(calledConfig.httpsAgent).toBeUndefined();
  expect(calledConfig.method).toBe('GET');
  expect(calledConfig.headers.Authorization).toContain('Basic ');
});

test('authenticate should return httpsAgent in returned options when insecure=true', async () => {
  axios.mockImplementation(() => ({ data: { token: 'token' } }));

  const mauInsecure = new Mau();
  mauInsecure.configuration = {
    url: 'https://dock.mau.dev',
    authurl: 'https://dock.mau.dev',
    token: TEST_TOKEN,
    insecure: true,
  };

  const result = await mauInsecure.authenticate({ name: 'team/image' }, { headers: {} });

  expect(result.httpsAgent).toBeDefined();
  expect((result.httpsAgent as any).options.rejectUnauthorized).toBe(false);
});

test('authenticate should percent-encode special characters in image name within scope parameter', async () => {
  axios.mockImplementation(() => ({ data: { token: 'token' } }));

  await mau.authenticate({ name: 'team/image&evil=1' }, { headers: {} });

  const calledConfig = (axios as ReturnType<typeof vi.fn>).mock.calls[0][0];
  expect(calledConfig.url).toContain(
    `scope=${encodeURIComponent('repository:team/image&evil=1:pull')}`,
  );
  expect(calledConfig.url).not.toContain('&evil=1');
});
