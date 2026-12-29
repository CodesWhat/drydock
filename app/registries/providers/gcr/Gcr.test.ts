import { getVersion } from '../../../configuration/index.js';
import Gcr from './Gcr.js';

const USER_AGENT = `Drydock/${getVersion()}`;

// Test fixture credentials - not real secrets
const TEST_CLIENT_EMAIL = 'accesskeyid';
const TEST_PRIVATE_KEY = 'secretaccesskey';

vi.mock('axios', () => ({
  default: vi.fn().mockImplementation(() => ({
    data: { token: 'xxxxx' },
  })),
}));

// Pass-through withRetry; no-op acquireToken — unit tests don't need real retry/rate-limiting
vi.mock('../../http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => requestFn()),
}));
vi.mock('../../token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

let gcr;

beforeEach(() => {
  vi.clearAllMocks();
  gcr = new Gcr();
  gcr.configuration = {
    clientemail: TEST_CLIENT_EMAIL,
    privatekey: TEST_PRIVATE_KEY,
  };
});

test('validatedConfiguration should initialize when configuration is valid', async () => {
  expect(
    gcr.validateConfiguration({
      clientemail: TEST_CLIENT_EMAIL,
      privatekey: TEST_PRIVATE_KEY,
    }),
  ).toStrictEqual({
    clientemail: TEST_CLIENT_EMAIL,
    privatekey: TEST_PRIVATE_KEY,
  });
});

test('validatedConfiguration should throw error when configuration is missing', async () => {
  expect(() => {
    gcr.validateConfiguration({});
  }).toThrow('"clientemail" is required');
});

test('maskConfiguration should mask configuration secrets', async () => {
  expect(gcr.maskConfiguration()).toEqual({
    clientemail: TEST_CLIENT_EMAIL,
    privatekey: '[REDACTED]',
  });
});

test('match should return true when registry url is from gcr', async () => {
  expect(
    gcr.match({
      registry: {
        url: 'gcr.io',
      },
    }),
  ).toBeTruthy();
  expect(
    gcr.match({
      registry: {
        url: 'us.gcr.io',
      },
    }),
  ).toBeTruthy();
  expect(
    gcr.match({
      registry: {
        url: 'eu.gcr.io',
      },
    }),
  ).toBeTruthy();
  expect(
    gcr.match({
      registry: {
        url: 'asia.gcr.io',
      },
    }),
  ).toBeTruthy();
});

test('match should return false when registry url is not from gcr', async () => {
  expect(
    gcr.match({
      registry: {
        url: 'grr.io',
      },
    }),
  ).toBeFalsy();
});

test('normalizeImage should return the proper registry v2 endpoint', async () => {
  expect(
    gcr.normalizeImage({
      name: 'test/image',
      registry: {
        url: 'eu.gcr.io/test/image',
      },
    }),
  ).toStrictEqual({
    name: 'test/image',
    registry: {
      url: 'https://eu.gcr.io/test/image/v2',
    },
  });
});

test('authenticate should call gcr auth endpoint', async () => {
  await expect(gcr.authenticate({}, { headers: {} })).resolves.toEqual({
    headers: {
      Authorization: 'Bearer xxxxx',
    },
  });
});

test('authenticate should return unchanged options when no clientemail configured', async () => {
  const gcrAnon = new Gcr();
  gcrAnon.configuration = {};
  const result = await gcrAnon.authenticate({}, { headers: {} });
  expect(result).toEqual({ headers: {} });
});

test('authenticate anonymous with insecure=true should return httpsAgent on the returned options', async () => {
  const gcrAnonInsecure = new Gcr();
  gcrAnonInsecure.configuration = { insecure: true };

  const result = await gcrAnonInsecure.authenticate({}, { headers: {} });

  expect(result.httpsAgent).toBeDefined();
  expect((result.httpsAgent as any).options.rejectUnauthorized).toBe(false);
});

test('authenticate should throw actionable error when configured credentials are rejected with 403', async () => {
  const { default: axios } = await import('axios');
  const gcrWithCreds = new Gcr();
  await gcrWithCreds.register('registry', 'gcr', 'test', {
    clientemail: TEST_CLIENT_EMAIL,
    privatekey: TEST_PRIVATE_KEY,
  });
  axios.mockRejectedValueOnce(new Error('Request failed with status code 403'));

  await expect(
    gcrWithCreds.authenticate({ name: 'project/image' }, { headers: {} }),
  ).rejects.toThrow(
    /Authentication failed for registry gcr\.test \(HTTP 403\): GCR credentials were rejected/,
  );

  const expectedBasic = Buffer.from(
    `_json_key:${JSON.stringify({
      client_email: TEST_CLIENT_EMAIL,
      private_key: TEST_PRIVATE_KEY,
    })}`,
    'utf-8',
  ).toString('base64');
  expect(axios).toHaveBeenCalledTimes(1);
  expect(axios).toHaveBeenCalledWith({
    method: 'GET',
    url: 'https://gcr.io/v2/token?scope=repository:project/image:pull',
    maxRedirects: 0,
    maxContentLength: 1048576,
    timeout: 30000,
    headers: {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      Authorization: `Basic ${expectedBasic}`,
    },
  });
});

test('resolveBearerChallengeOptions should use configured service account credentials', async () => {
  const { default: axios } = await import('axios');
  axios.mockImplementationOnce(() => ({
    data: { access_token: 'challenge-token' },
  }));

  const result = await (gcr as any).resolveBearerChallengeOptions(
    {
      headers: {},
      url: 'https://gcr.io/v2/project/image/manifests/latest',
    },
    'Bearer realm="https://gcr.io/v2/token",service="gcr.io",scope="repository:project/image:pull"',
    { name: 'project/image' },
  );

  const expectedBasic = Buffer.from(
    `_json_key:${JSON.stringify({
      client_email: TEST_CLIENT_EMAIL,
      private_key: TEST_PRIVATE_KEY,
    })}`,
    'utf-8',
  ).toString('base64');
  expect(axios).toHaveBeenCalledWith({
    method: 'GET',
    url: 'https://gcr.io/v2/token?service=gcr.io&scope=repository%3Aproject%2Fimage%3Apull',
    maxRedirects: 0,
    maxContentLength: 1048576,
    timeout: 30000,
    headers: {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      Authorization: `Basic ${expectedBasic}`,
    },
  });
  expect(result.headers.Authorization).toBe('Bearer challenge-token');
});

test('authenticate should throw when gcr token is missing', async () => {
  const { default: axios } = await import('axios');
  axios.mockImplementationOnce(() => ({
    data: {},
  }));

  await expect(gcr.authenticate({}, { headers: {} })).rejects.toThrow(
    'GCR token endpoint response does not contain token',
  );
});

test('authenticate should propagate network errors', async () => {
  const { default: axios } = await import('axios');
  axios.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:443'));

  await expect(gcr.authenticate({}, { headers: {} })).rejects.toThrow(
    'connect ECONNREFUSED 127.0.0.1:443',
  );
});

test('authenticate should propagate timeout errors', async () => {
  const { default: axios } = await import('axios');
  axios.mockRejectedValueOnce(new Error('timeout of 15000ms exceeded'));

  await expect(gcr.authenticate({}, { headers: {} })).rejects.toThrow(
    'timeout of 15000ms exceeded',
  );
});

test('authenticate should propagate 429 rate limit errors', async () => {
  const { default: axios } = await import('axios');
  const error = new Error('Request failed with status code 429');
  (error as any).response = { status: 429 };
  axios.mockRejectedValueOnce(error);

  await expect(gcr.authenticate({}, { headers: {} })).rejects.toThrow(
    'Request failed with status code 429',
  );
});

test('getAuthPull should return credentials', async () => {
  const result = await gcr.getAuthPull();
  expect(result).toEqual({
    username: '_json_key',
    password: JSON.stringify({
      client_email: TEST_CLIENT_EMAIL,
      private_key: TEST_PRIVATE_KEY,
    }),
  });
});

test('getAuthPull should return undefined when clientemail is missing', async () => {
  const gcrAnon = new Gcr();
  gcrAnon.configuration = {};
  const result = await gcrAnon.getAuthPull();
  expect(result).toBeUndefined();
});

test('getAuthPull should return undefined when only privatekey is set', async () => {
  const gcrPartial = new Gcr();
  gcrPartial.configuration = { privatekey: TEST_PRIVATE_KEY };
  const result = await gcrPartial.getAuthPull();
  expect(result).toBeUndefined();
});

test('getAuthPull should return undefined when only clientemail is set', async () => {
  const gcrPartial = new Gcr();
  gcrPartial.configuration = { clientemail: TEST_CLIENT_EMAIL };
  const result = await gcrPartial.getAuthPull();
  expect(result).toBeUndefined();
});

test.each(['evilgcr.io', 'gcrXio', 'gcr.io.attacker.com'])(
  'match should reject the gcr.io lookalike %s',
  (registryUrl) => {
    expect(gcr.match({ registry: { url: registryUrl } })).toBe(false);
  },
);

test.each(['gcr.io', 'eu.gcr.io', 'us.gcr.io', 'asia.gcr.io'])(
  'match should still accept %s',
  (registryUrl) => {
    expect(gcr.match({ registry: { url: registryUrl } })).toBe(true);
  },
);
