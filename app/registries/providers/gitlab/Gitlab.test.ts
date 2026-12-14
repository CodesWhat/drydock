import axios from 'axios';
import { getVersion } from '../../../configuration/index.js';
import Gitlab from './Gitlab.js';

const USER_AGENT = `Drydock/${getVersion()}`;

// Test fixture credentials - not real secrets
const TEST_TOKEN = 'abcdef';

let gitlab: Gitlab;

vi.mock('axios');

beforeEach(() => {
  gitlab = new Gitlab();
  gitlab.configuration = {
    url: 'https://registry.gitlab.com',
    authurl: 'https://gitlab.com',
    token: TEST_TOKEN,
  };
  vi.clearAllMocks();
});

test('validatedConfiguration should initialize when configuration is valid', async () => {
  expect(
    gitlab.validateConfiguration({
      token: TEST_TOKEN,
    }),
  ).toStrictEqual({
    url: 'https://registry.gitlab.com',
    authurl: 'https://gitlab.com',
    token: TEST_TOKEN,
  });
  expect(
    gitlab.validateConfiguration({
      url: 'https://registry.custom.com',
      authurl: 'https://custom.com',
      token: TEST_TOKEN,
    }),
  ).toStrictEqual({
    url: 'https://registry.custom.com',
    authurl: 'https://custom.com',
    token: TEST_TOKEN,
  });
});

test.each([
  ['url', { url: 'https://ci-user:s3cr3t-pass@registry.custom.com' }],
  ['authurl', { authurl: 'https://ci-user:s3cr3t-pass@custom.com' }],
  [
    'authurl with an uppercase scheme and no slashes',
    { authurl: 'HTTPS:ci-user:s3cr3t-pass@custom.com' },
  ],
  [
    'authurl with an uppercase scheme and one slash',
    { authurl: 'HTTPS:/ci-user:s3cr3t-pass@custom.com' },
  ],
])('validatedConfiguration should reject %s carrying userinfo', async (_field, override) => {
  // Test fixture credentials - not real secrets
  let message = '';
  try {
    gitlab.validateConfiguration({ token: TEST_TOKEN, ...override });
  } catch (error: any) {
    message = error.message;
  }
  expect(message).toContain('must not contain credentials');
  expect(message).not.toContain('s3cr3t-pass');
});

test('validatedConfiguration should throw error when no pam', async () => {
  expect(() => {
    gitlab.validateConfiguration({});
  }).toThrow('"token" is required');
});

test('maskConfiguration should mask configuration secrets', async () => {
  expect(gitlab.maskConfiguration()).toEqual({
    url: 'https://registry.gitlab.com',
    authurl: 'https://gitlab.com',
    token: '[REDACTED]',
  });
});

test('match should return true when registry url is from gitlab.com', async () => {
  expect(
    gitlab.match({
      registry: {
        url: 'registry.gitlab.com',
      },
    }),
  ).toBeTruthy();
});

test('match should return true when registry url is from custom gitlab', async () => {
  const gitlabCustom = new Gitlab();
  gitlabCustom.configuration = {
    url: 'https://registry.custom.com',
    authurl: 'https://custom.com',
    token: TEST_TOKEN,
  };
  expect(
    gitlabCustom.match({
      registry: {
        url: 'registry.custom.com',
      },
    }),
  ).toBeTruthy();
});

describe('match host equality', () => {
  const matchWith = (configuredUrl: string, imageUrl: any) => {
    const g = new Gitlab();
    g.configuration = { url: configuredUrl, authurl: 'https://gitlab.com', token: TEST_TOKEN };
    return g.match({ registry: { url: imageUrl } });
  };

  test.each([
    ['https://registry.gitlab.example.com', 'registry.gitlab.example.com'],
    ['registry.gitlab.example.com', 'https://registry.gitlab.example.com'],
    ['https://registry.gitlab.example.com/', 'registry.gitlab.example.com'],
    ['https://registry.gitlab.example.com/some/path', 'registry.gitlab.example.com'],
    ['https://Registry.GitLab.Example.com', 'registry.gitlab.example.com'],
    ['https://registry.gitlab.example.com', 'REGISTRY.GITLAB.EXAMPLE.COM'],
    ['https://registry.gitlab.example.com:5050', 'registry.gitlab.example.com:5050'],
    ['https://registry.gitlab.example.com:443', 'registry.gitlab.example.com'],
  ])('matches %s against %s', (configuredUrl, imageUrl) => {
    expect(matchWith(configuredUrl, imageUrl)).toBe(true);
  });

  test.each([
    ['https://registry.gitlab.example.com', 'gitlab.example.com'],
    ['https://registry.gitlab.example.com', 'example.com'],
    ['https://gitlab.example.com', 'registry.gitlab.example.com'],
    ['https://registry.gitlab.example.com:5050', 'registry.gitlab.example.com'],
    ['https://registry.gitlab.example.com', 'registry.gitlab.example.com:5050'],
    ['https://registry.gitlab.example.com:5050', 'registry.gitlab.example.com:5051'],
    ['https://registry.gitlab.example.com', 'registry.gitlab.example.com.evil.com'],
    ['https://registry.gitlab.example.com', 'evilregistry.gitlab.example.com'],
    ['https://registry.gitlab.example.com', 'http://'],
    ['https://registry.gitlab.example.com', ''],
    ['https://registry.gitlab.example.com', 'bad host'],
    ['not a url ::', 'registry.gitlab.example.com'],
  ])('does not match %s against %s', (configuredUrl, imageUrl) => {
    expect(matchWith(configuredUrl, imageUrl)).toBe(false);
  });

  test('does not match when the image has no registry url', () => {
    expect(matchWith('https://registry.gitlab.com', undefined)).toBe(false);
    const g = new Gitlab();
    g.configuration = {
      url: 'https://registry.gitlab.com',
      authurl: 'https://gitlab.com',
      token: TEST_TOKEN,
    };
    expect(g.match({})).toBe(false);
  });

  test('does not match when no url is configured', () => {
    const g = new Gitlab();
    g.configuration = { authurl: 'https://gitlab.com', token: TEST_TOKEN };
    expect(g.match({ registry: { url: 'registry.gitlab.com' } })).toBe(false);
  });

  test('default registry still matches registry.gitlab.com', () => {
    expect(matchWith('https://registry.gitlab.com', 'registry.gitlab.com')).toBe(true);
    expect(matchWith('https://registry.gitlab.com', 'gitlab.com')).toBe(false);
  });
});

test('authenticate should perform authenticate request', async () => {
  axios.mockImplementation(() => ({
    data: {
      token: 'token',
    },
  }));
  await expect(
    gitlab.authenticate(
      {},
      {
        headers: {},
      },
    ),
  ).resolves.toEqual({ headers: { Authorization: 'Bearer token' } });
});

test('authenticate should reuse the GitLab token until it expires', async () => {
  axios.mockResolvedValue({ data: { token: 'token' } });

  await gitlab.authenticate({ name: 'group/project' }, { headers: {} });
  await gitlab.authenticate({ name: 'group/project' }, { headers: {} });

  expect(axios).toHaveBeenCalledTimes(1);
});

test('authenticate should encode scope query parameter', async () => {
  axios.mockImplementation(() => ({
    data: {
      token: 'token',
    },
  }));

  await gitlab.authenticate(
    { name: 'group/project' },
    {
      headers: {},
    },
  );

  expect(axios).toHaveBeenCalledWith({
    method: 'GET',
    url: 'https://gitlab.com/jwt/auth?service=container_registry&scope=repository%3Agroup%2Fproject%3Apull',
    maxRedirects: 0,
    maxContentLength: 1048576,
    timeout: 30000,
    headers: {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      Authorization: `Basic ${Buffer.from(`:${TEST_TOKEN}`).toString('base64')}`,
    },
  });
});

test('authenticate should reject a plaintext token endpoint before sending the configured PAT', async () => {
  axios.mockResolvedValue({ data: { token: 'must-not-be-used' } });
  const plaintextGitlab = new Gitlab();
  plaintextGitlab.configuration = {
    url: 'https://registry.gitlab.example.com',
    authurl: 'http://gitlab.example.com',
    token: TEST_TOKEN,
  };

  await expect(
    plaintextGitlab.authenticate(
      { name: 'group/project' },
      {
        headers: {},
        url: 'https://registry.gitlab.example.com/v2/group/project/manifests/latest',
      },
    ),
  ).rejects.toThrow('uses plaintext HTTP');
  expect(axios).not.toHaveBeenCalled();
});

test('resolveBearerChallengeOptions should use configured token credentials', async () => {
  axios.mockImplementation(() => ({
    data: {
      token: 'challenge-token',
    },
  }));

  const result = await (gitlab as any).resolveBearerChallengeOptions(
    {
      headers: {},
      url: 'https://registry.gitlab.com/v2/group/project/manifests/latest',
    },
    'Bearer realm="https://gitlab.com/jwt/auth",service="container_registry",scope="repository:group/project:pull"',
    { name: 'group/project' },
  );

  expect(axios).toHaveBeenCalledWith({
    method: 'GET',
    url: 'https://gitlab.com/jwt/auth?service=container_registry&scope=repository%3Agroup%2Fproject%3Apull',
    maxRedirects: 0,
    maxContentLength: 1048576,
    timeout: 30000,
    headers: {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      Authorization: `Basic ${Buffer.from(`:${TEST_TOKEN}`).toString('base64')}`,
    },
  });
  expect(result.headers.Authorization).toBe('Bearer challenge-token');
});

test('authenticate should throw when token response is missing token', async () => {
  axios.mockImplementation(() => ({
    data: {},
  }));

  await expect(
    gitlab.authenticate(
      {},
      {
        headers: {},
      },
    ),
  ).rejects.toThrow('GitLab token endpoint response does not contain token');
});

test('authenticate should propagate network errors', async () => {
  axios.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:443'));

  await expect(gitlab.authenticate({}, { headers: {} })).rejects.toThrow(
    'connect ECONNREFUSED 127.0.0.1:443',
  );
});

test('authenticate should propagate timeout errors', async () => {
  axios.mockRejectedValue(new Error('timeout of 15000ms exceeded'));

  await expect(gitlab.authenticate({}, { headers: {} })).rejects.toThrow(
    'timeout of 15000ms exceeded',
  );
});

test('authenticate should propagate 401 errors', async () => {
  const error = new Error('Request failed with status code 401');
  (error as any).response = { status: 401 };
  axios.mockRejectedValue(error);

  await expect(gitlab.authenticate({}, { headers: {} })).rejects.toThrow(
    'Request failed with status code 401',
  );
});

test('authenticate should propagate 429 rate limit errors', async () => {
  const error = new Error('Request failed with status code 429');
  (error as any).response = { status: 429, headers: { 'retry-after': '0' } };
  axios.mockRejectedValue(error);

  await expect(gitlab.authenticate({}, { headers: {} })).rejects.toThrow(
    'Request failed with status code 429',
  );
});

test('normalizeImage should return the proper registry v2 endpoint', async () => {
  expect(
    gitlab.normalizeImage({
      name: 'test/image',
      registry: {
        url: 'registry.gitlab.com',
      },
    }),
  ).toStrictEqual({
    name: 'test/image',
    registry: {
      url: 'https://registry.gitlab.com/v2',
    },
  });
});

test('getAuthPull should return pam', async () => {
  await expect(gitlab.getAuthPull()).resolves.toEqual({
    username: '',
    password: gitlab.configuration.token,
  });
});

test('authenticate should pass httpsAgent to axios when insecure=true', async () => {
  axios.mockImplementation(() => ({ data: { token: 'token' } }));

  const gitlabInsecure = new Gitlab();
  gitlabInsecure.configuration = {
    url: 'https://registry.gitlab.com',
    authurl: 'https://gitlab.com',
    token: TEST_TOKEN,
    insecure: true,
  };

  await gitlabInsecure.authenticate({ name: 'group/project' }, { headers: {} });

  expect(axios).toHaveBeenCalledWith(expect.objectContaining({ httpsAgent: expect.anything() }));
  const calledConfig = (axios as ReturnType<typeof vi.fn>).mock.calls[0][0];
  expect(calledConfig.httpsAgent.options.rejectUnauthorized).toBe(false);
});

test('authenticate should NOT attach httpsAgent when no TLS config is set', async () => {
  axios.mockImplementation(() => ({ data: { token: 'token' } }));

  await gitlab.authenticate({ name: 'group/project' }, { headers: {} });

  const calledConfig = (axios as ReturnType<typeof vi.fn>).mock.calls[0][0];
  expect(calledConfig.httpsAgent).toBeUndefined();
  expect(calledConfig.method).toBe('GET');
  expect(calledConfig.headers.Authorization).toContain('Basic ');
});

test('authenticate should return httpsAgent in returned options when insecure=true', async () => {
  axios.mockImplementation(() => ({ data: { token: 'token' } }));

  const gitlabInsecure = new Gitlab();
  gitlabInsecure.configuration = {
    url: 'https://registry.gitlab.com',
    authurl: 'https://gitlab.com',
    token: TEST_TOKEN,
    insecure: true,
  };

  const result = await gitlabInsecure.authenticate({ name: 'group/project' }, { headers: {} });

  expect(result.httpsAgent).toBeDefined();
  expect((result.httpsAgent as any).options.rejectUnauthorized).toBe(false);
});
