import axios from 'axios';
import { getVersion } from '../../../configuration/index.js';
import Lscr from './Lscr.js';

const USER_AGENT = `Drydock/${getVersion()}`;

vi.mock('axios');

// Pass-through withRetry; no-op acquireToken — unit tests don't need real retry/rate-limiting
vi.mock('../../http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => requestFn()),
}));
vi.mock('../../token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

let lscr;

beforeEach(() => {
  vi.clearAllMocks();
  axios.mockReset();
  axios.mockResolvedValue({ data: { token: 'xxxxx' } });
  lscr = new Lscr();
  lscr.configuration = {
    username: 'user',
    token: 'token',
  };
});

test('validatedConfiguration should initialize when auth configuration is valid', async () => {
  expect(
    lscr.validateConfiguration({
      username: 'user',
      token: 'token',
    }),
  ).toStrictEqual({
    username: 'user',
    token: 'token',
  });
});

test('validatedConfiguration should initialize when anonymous configuration is valid', async () => {
  expect(lscr.validateConfiguration('')).toStrictEqual({});
  expect(lscr.validateConfiguration(undefined)).toStrictEqual({});
});

test('validatedConfiguration should throw error when configuration is missing', async () => {
  expect(() => {
    lscr.validateConfiguration({});
  }).toThrow();
});

test('match should return true when registry url is from lscr', async () => {
  expect(
    lscr.match({
      registry: {
        url: 'lscr.io',
      },
    }),
  ).toBeTruthy();
});

test('match should return false when registry url is not from lscr', async () => {
  expect(
    lscr.match({
      registry: {
        url: 'wrong.io',
      },
    }),
  ).toBeFalsy();
});

test('normalizeImage should return the proper registry v2 endpoint', async () => {
  expect(
    lscr.normalizeImage({
      name: 'test/image',
      registry: {
        url: 'lscr.io/test/image',
      },
    }),
  ).toStrictEqual({
    name: 'test/image',
    registry: {
      url: 'https://lscr.io/test/image/v2',
    },
  });
});

test('authenticate should propagate network errors', async () => {
  axios.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:443'));
  lscr.configuration = { username: 'test-user', token: 'test-token' };
  const image = { name: 'linuxserver/sonarr' };
  const requestOptions = {
    headers: {},
    url: 'https://lscr.io/v2/linuxserver/sonarr/manifests/latest',
  };

  await expect(lscr.authenticate(image, requestOptions)).rejects.toThrow(
    'connect ECONNREFUSED 127.0.0.1:443',
  );
});

test('authenticate should propagate timeout errors', async () => {
  axios.mockRejectedValue(new Error('timeout of 15000ms exceeded'));
  lscr.configuration = { username: 'test-user', token: 'test-token' };
  const image = { name: 'linuxserver/sonarr' };
  const requestOptions = {
    headers: {},
    url: 'https://lscr.io/v2/linuxserver/sonarr/manifests/latest',
  };

  await expect(lscr.authenticate(image, requestOptions)).rejects.toThrow(
    'timeout of 15000ms exceeded',
  );
});

test('authenticate should propagate 429 rate limit errors', async () => {
  const error = new Error('Request failed with status code 429');
  (error as any).response = { status: 429 };
  axios.mockRejectedValue(error);
  lscr.configuration = { username: 'test-user', token: 'test-token' };
  const image = { name: 'linuxserver/sonarr' };
  const requestOptions = {
    headers: {},
    url: 'https://lscr.io/v2/linuxserver/sonarr/manifests/latest',
  };

  await expect(lscr.authenticate(image, requestOptions)).rejects.toThrow(
    'Request failed with status code 429',
  );
});

test('should authenticate against ghcr.io token endpoint for lscr.io images', async () => {
  lscr.configuration = { username: 'test-user', token: 'test-token' };
  const image = { name: 'linuxserver/sonarr' };
  const requestOptions = {
    headers: {},
    url: 'https://lscr.io/v2/linuxserver/sonarr/manifests/latest',
  };

  const result = await lscr.authenticate(image, requestOptions);

  const expectedBasic = Buffer.from('test-user:test-token', 'utf-8').toString('base64');
  expect(axios).toHaveBeenCalledWith({
    method: 'GET',
    url: 'https://ghcr.io/token?service=ghcr.io&scope=repository%3Alinuxserver%2Fsonarr%3Apull',
    maxRedirects: 0,
    maxContentLength: 1048576,
    timeout: 30000,
    headers: {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      Authorization: `Basic ${expectedBasic}`,
    },
  });
  expect(result.headers.Authorization).toBe('Bearer xxxxx');
});

test.each(['evillscr.io', 'lscrXio', 'lscr.io.attacker.com'])(
  'match should reject the lscr.io lookalike %s',
  (registryUrl) => {
    expect(lscr.match({ registry: { url: registryUrl } })).toBe(false);
  },
);

test.each(['lscr.io'])('match should still accept %s', (registryUrl) => {
  expect(lscr.match({ registry: { url: registryUrl } })).toBe(true);
});
