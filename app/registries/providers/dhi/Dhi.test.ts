import { getVersion } from '../../../configuration/index.js';
import Dhi from './Dhi.js';

const USER_AGENT = `Drydock/${getVersion()}`;

// Test fixture credentials - not real secrets
const TEST_TOKEN = 'mytoken';
const TEST_PASSWORD = 'testpass';
const TEST_TOKEN_ALT = 'testtoken';

// Mock axios
vi.mock('axios', () => ({ default: vi.fn() }));

describe('DHI Registry', () => {
  let dhi;

  beforeEach(async () => {
    dhi = new Dhi();
    await dhi.register('registry', 'dhi', 'test', {});
    vi.clearAllMocks();
  });

  test('should create instance', async () => {
    expect(dhi).toBeDefined();
    expect(dhi).toBeInstanceOf(Dhi);
  });

  test('should have correct registry url after init', async () => {
    expect(dhi.configuration.url).toBe('https://dhi.io');
  });

  test('should match dhi registry', async () => {
    expect(dhi.match({ registry: { url: 'dhi.io' } })).toBe(true);
    expect(dhi.match({ registry: { url: 'sub.dhi.io' } })).toBe(true);
    expect(dhi.match({ registry: { url: 'docker.io' } })).toBe(false);
  });

  test.each(['evildhi.io', 'dhiXio', 'dhi.io.attacker.com'])(
    'match should reject the dhi.io lookalike %s',
    (registryUrl) => {
      expect(dhi.match({ registry: { url: registryUrl } })).toBe(false);
    },
  );

  test.each(['dhi.io', 'sub.dhi.io'])('match should still accept %s', (registryUrl) => {
    expect(dhi.match({ registry: { url: registryUrl } })).toBe(true);
  });

  test('should normalize image url without adding library prefix', async () => {
    const image = { name: 'python', registry: {} };
    const normalized = dhi.normalizeImage(image);
    expect(normalized.name).toBe('python');
    expect(normalized.registry.url).toBe('https://dhi.io/v2');
  });

  test('should initialize with token as password', async () => {
    const dhiWithToken = new Dhi();
    await dhiWithToken.register('registry', 'dhi', 'test', {
      login: 'mydockerid',
      token: TEST_TOKEN,
    });
    expect(dhiWithToken.configuration.password).toBe(TEST_TOKEN);
  });

  test('should authenticate with credentials', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { token: 'auth-token' } });

    dhi.getAuthCredentials = vi.fn().mockReturnValue('base64credentials');

    const image = { name: 'python' };
    const requestOptions = { headers: {} };

    const result = await dhi.authenticate(image, requestOptions);

    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://dhi.io/token?service=registry.docker.io&scope=repository%3Apython%3Apull&grant_type=password',
      maxRedirects: 0,
      maxContentLength: 1048576,
      timeout: 30000,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        Authorization: 'Basic base64credentials',
      },
    });
    expect(result.headers.Authorization).toBe('Bearer auth-token');
  });

  test('should authenticate without credentials', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { token: 'public-token' } });

    dhi.getAuthCredentials = vi.fn().mockReturnValue(null);

    const image = { name: 'python' };
    const requestOptions = { headers: {} };

    const result = await dhi.authenticate(image, requestOptions);

    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://dhi.io/token?service=registry.docker.io&scope=repository%3Apython%3Apull&grant_type=password',
      maxRedirects: 0,
      maxContentLength: 1048576,
      timeout: 30000,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
    });
    expect(result.headers.Authorization).toBe('Bearer public-token');
  });

  test('should reuse the DHI token until it expires', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { token: 'auth-token' } });
    dhi.getAuthCredentials = vi.fn().mockReturnValue('base64credentials');

    await dhi.authenticate({ name: 'python' }, { headers: {} });
    await dhi.authenticate({ name: 'python' }, { headers: {} });

    expect(axios).toHaveBeenCalledTimes(1);
  });

  test('should reject ambiguous auth configuration', async () => {
    expect(() =>
      dhi.validateConfiguration({
        login: 'user',
        password: TEST_PASSWORD,
        auth: 'dGVzdDp0ZXN0',
      }),
    ).toThrow();
  });

  test('should throw when dhi token response is missing token', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    const image = { name: 'python' };
    const requestOptions = { headers: {} };

    await expect(dhi.authenticate(image, requestOptions)).rejects.toThrow(
      'DHI token endpoint response does not contain token',
    );
  });

  test('should propagate network errors from authenticate', async () => {
    const { default: axios } = await import('axios');
    axios.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:443'));
    const image = { name: 'python' };

    await expect(dhi.authenticate(image, { headers: {} })).rejects.toThrow(
      'connect ECONNREFUSED 127.0.0.1:443',
    );
  });

  test('should propagate timeout errors from authenticate', async () => {
    const { default: axios } = await import('axios');
    axios.mockRejectedValue(new Error('timeout of 15000ms exceeded'));
    const image = { name: 'python' };

    await expect(dhi.authenticate(image, { headers: {} })).rejects.toThrow(
      'timeout of 15000ms exceeded',
    );
  });

  test('should propagate 429 rate limit errors from authenticate', async () => {
    const { default: axios } = await import('axios');
    const error = new Error('Request failed with status code 429');
    (error as any).response = { status: 429, headers: { 'retry-after': '0' } };
    axios.mockRejectedValue(error);
    const image = { name: 'python' };

    await expect(dhi.authenticate(image, { headers: {} })).rejects.toThrow(
      'Request failed with status code 429',
    );
  });

  test('should mask all configuration fields', async () => {
    dhi.configuration = {
      url: 'https://dhi.io',
      login: 'testuser',
      password: TEST_PASSWORD,
      token: TEST_TOKEN_ALT,
      auth: 'dGVzdDp0ZXN0',
    };
    const masked = dhi.maskConfiguration();
    expect(masked).toEqual({
      url: 'https://dhi.io',
      login: 'testuser',
      password: '[REDACTED]',
      token: '[REDACTED]',
      auth: '[REDACTED]',
    });
  });

  test('should pass httpsAgent to axios when insecure=true', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { token: 'auth-token' } });

    dhi.configuration = {
      url: 'https://dhi.io',
      insecure: true,
    };
    dhi.getAuthCredentials = vi.fn().mockReturnValue(null);

    await dhi.authenticate({ name: 'python' }, { headers: {} });

    expect(axios).toHaveBeenCalledWith(expect.objectContaining({ httpsAgent: expect.anything() }));
    const calledConfig = (axios as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(calledConfig.httpsAgent.options.rejectUnauthorized).toBe(false);
  });

  test('should NOT attach httpsAgent when no TLS config is set', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { token: 'auth-token' } });

    dhi.getAuthCredentials = vi.fn().mockReturnValue(null);

    await dhi.authenticate({ name: 'python' }, { headers: {} });

    const calledConfig = (axios as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(calledConfig.httpsAgent).toBeUndefined();
    expect(calledConfig.method).toBe('GET');
    expect(calledConfig.url).toContain('https://dhi.io/token');
  });

  test('should return httpsAgent in returned options when insecure=true', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: { token: 'auth-token' } });

    dhi.configuration = {
      url: 'https://dhi.io',
      insecure: true,
    };
    dhi.getAuthCredentials = vi.fn().mockReturnValue(null);

    const result = await dhi.authenticate({ name: 'python' }, { headers: {} });

    expect(result.httpsAgent).toBeDefined();
    expect((result.httpsAgent as any).options.rejectUnauthorized).toBe(false);
  });
});
