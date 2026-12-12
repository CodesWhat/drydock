import Ecr from './Ecr.js';

const mockSend = vi.hoisted(() => vi.fn());
const mockEcrClient = vi.hoisted(() =>
  // biome-ignore lint/complexity/useArrowFunction: mock constructor requires function expression
  vi.fn().mockImplementation(function () {
    return { send: mockSend };
  }),
);
const mockNodeHttpHandler = vi.hoisted(() =>
  // biome-ignore lint/complexity/useArrowFunction: mock constructor requires function expression
  vi.fn().mockImplementation(function (options) {
    return { options };
  }),
);

const mockGetAuthorizationTokenCommand = vi.hoisted(() =>
  // biome-ignore lint/complexity/useArrowFunction: mock constructor requires function expression
  vi.fn().mockImplementation(function () {
    return {};
  }),
);

vi.mock('@aws-sdk/client-ecr', () => ({
  ECRClient: mockEcrClient,
  GetAuthorizationTokenCommand: mockGetAuthorizationTokenCommand,
}));

vi.mock('@smithy/node-http-handler', () => ({
  NodeHttpHandler: mockNodeHttpHandler,
}));

function tokenResponse(authorizationToken?: string) {
  return { authorizationData: [{ authorizationToken }] };
}

function build(configuration: Record<string, unknown>) {
  const ecr = new Ecr();
  ecr.configuration = configuration as never;
  return ecr;
}

function deferredToken() {
  let resolve: (value: ReturnType<typeof tokenResponse>) => void = () => undefined;
  const promise = new Promise<ReturnType<typeof tokenResponse>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const REGISTRY_URL = 'https://123456789012.dkr.ecr.eu-west-1.amazonaws.com/v2';

beforeEach(() => {
  vi.clearAllMocks();
  mockSend.mockReset();
  mockSend.mockResolvedValue(tokenResponse('default-token'));
});

describe('private ECR auth token cache key', () => {
  test('keeps the access key, secret and region apart so shifted values never collide', () => {
    const first = build({ accesskeyid: 'ab', secretaccesskey: 'c', region: 'us-east-1' });
    const second = build({ accesskeyid: 'a', secretaccesskey: 'bc', region: 'us-east-1' });

    expect(first.getPrivateEcrAuthTokenCacheKey()).not.toBe(
      second.getPrivateEcrAuthTokenCacheKey(),
    );
  });

  test('a credential change on the same instance never reuses the previous credential token', async () => {
    const ecr = build({ accesskeyid: 'ab', secretaccesskey: 'c', region: 'us-east-1' });
    mockSend
      .mockResolvedValueOnce(tokenResponse('token-for-ab-c'))
      .mockResolvedValueOnce(tokenResponse('token-for-a-bc'));

    await expect(ecr.fetchPrivateEcrAuthToken()).resolves.toBe('token-for-ab-c');
    ecr.configuration = { accesskeyid: 'a', secretaccesskey: 'bc', region: 'us-east-1' };

    await expect(ecr.fetchPrivateEcrAuthToken()).resolves.toBe('token-for-a-bc');
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  test('a region change on the same instance fetches a fresh token', async () => {
    const ecr = build({ accesskeyid: 'key', secretaccesskey: 'secret', region: 'us-east-1' });
    mockSend
      .mockResolvedValueOnce(tokenResponse('token-east'))
      .mockResolvedValueOnce(tokenResponse('token-west'));

    await expect(ecr.fetchPrivateEcrAuthToken()).resolves.toBe('token-east');
    ecr.configuration = { accesskeyid: 'key', secretaccesskey: 'secret', region: 'us-west-2' };

    await expect(ecr.fetchPrivateEcrAuthToken()).resolves.toBe('token-west');
  });
});

describe('private ECR auth token caching', () => {
  test.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('does not cache an %s authorization token', async (_label, blankToken) => {
    const ecr = build({ accesskeyid: 'key', secretaccesskey: 'secret', region: 'us-east-1' });
    mockSend
      .mockResolvedValueOnce(tokenResponse(blankToken))
      .mockResolvedValueOnce(tokenResponse('real-token'));

    await expect(ecr.fetchPrivateEcrAuthToken()).resolves.toBe(blankToken);
    await expect(ecr.fetchPrivateEcrAuthToken()).resolves.toBe('real-token');

    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  test('returns an undefined token without caching or throwing', async () => {
    const ecr = build({ accesskeyid: 'key', secretaccesskey: 'secret', region: 'us-east-1' });
    mockSend
      .mockResolvedValueOnce(tokenResponse(undefined))
      .mockResolvedValueOnce(tokenResponse('real-token'));

    await expect(ecr.fetchPrivateEcrAuthToken()).resolves.toBeUndefined();
    await expect(ecr.fetchPrivateEcrAuthToken()).resolves.toBe('real-token');
  });

  test('an older request finishing does not drop the newer in-flight request for the new credentials', async () => {
    const ecr = build({ accesskeyid: 'key-a', secretaccesskey: 'secret-a', region: 'us-east-1' });
    const first = deferredToken();
    const second = deferredToken();
    mockSend.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const firstFetch = ecr.fetchPrivateEcrAuthToken();
    ecr.configuration = { accesskeyid: 'key-b', secretaccesskey: 'secret-b', region: 'us-east-1' };
    const secondFetch = ecr.fetchPrivateEcrAuthToken();
    first.resolve(tokenResponse('token-a'));
    await expect(firstFetch).resolves.toBe('token-a');

    const thirdFetch = ecr.fetchPrivateEcrAuthToken();
    expect(mockSend).toHaveBeenCalledTimes(2);

    second.resolve(tokenResponse('token-b'));
    await expect(Promise.all([secondFetch, thirdFetch])).resolves.toEqual(['token-b', 'token-b']);
  });
});

describe('private ECR SDK transport', () => {
  test('matches NO_PROXY against the standard endpoint host for the configured region', async () => {
    vi.stubEnv('DD_HTTPS_PROXY', 'http://proxy.internal:3128');
    vi.stubEnv('DD_NO_PROXY', 'api.ecr.eu-west-1.amazonaws.com');
    // An inherited endpoint override would change the host NO_PROXY is matched against.
    vi.stubEnv('AWS_ENDPOINT_URL_ECR', undefined);
    vi.stubEnv('AWS_ENDPOINT_URL', undefined);
    try {
      const ecr = build({ accesskeyid: 'key', secretaccesskey: 'secret', region: 'eu-west-1' });

      await ecr.fetchPrivateEcrAuthToken();

      expect(mockNodeHttpHandler).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('still proxies the SDK when NO_PROXY names a different region endpoint', async () => {
    vi.stubEnv('DD_HTTPS_PROXY', 'http://proxy.internal:3128');
    vi.stubEnv('DD_NO_PROXY', 'api.ecr.us-east-1.amazonaws.com');
    // An inherited endpoint override would change the host NO_PROXY is matched against.
    vi.stubEnv('AWS_ENDPOINT_URL_ECR', undefined);
    vi.stubEnv('AWS_ENDPOINT_URL', undefined);
    try {
      const ecr = build({ accesskeyid: 'key', secretaccesskey: 'secret', region: 'eu-west-1' });

      await ecr.fetchPrivateEcrAuthToken();

      expect(mockNodeHttpHandler).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('does not throw when no region is configured', async () => {
    vi.stubEnv('DD_HTTPS_PROXY', 'http://proxy.internal:3128');
    try {
      const ecr = build({ accesskeyid: 'key', secretaccesskey: 'secret' });

      await expect(ecr.fetchPrivateEcrAuthToken()).resolves.toBe('default-token');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('isApprovedPrivateEcrRequestUrl without a matching registry', () => {
  test('refuses a non-ECR host without throwing', () => {
    const ecr = build({ accesskeyid: 'key', secretaccesskey: 'secret', region: 'eu-west-1' });

    expect(ecr.isApprovedPrivateEcrRequestUrl('https://registry.example.com/v2/x')).toBe(false);
  });

  test('refuses every ECR host when no region is configured', () => {
    const ecr = build({ accesskeyid: 'key', secretaccesskey: 'secret' });

    expect(() => ecr.isApprovedPrivateEcrRequestUrl(`${REGISTRY_URL}/x`)).not.toThrow();
    expect(ecr.isApprovedPrivateEcrRequestUrl(`${REGISTRY_URL}/x`)).toBe(false);
  });
});

describe('getAuthPull rejects an incomplete decoded credential', () => {
  test.each([
    ['an empty password', 'AWS:'],
    ['an empty username', ':secret'],
    ['an extra separator', 'AWS:one:two'],
  ])('throws for %s', async (_label, decoded) => {
    const ecr = build({ accesskeyid: 'key', secretaccesskey: 'secret', region: 'eu-west-1' });
    ecr.fetchPrivateEcrAuthToken = vi
      .fn()
      .mockResolvedValue(Buffer.from(decoded).toString('base64'));

    await expect(ecr.getAuthPull({ registryUrl: REGISTRY_URL })).rejects.toThrow(
      'ECR authorization token is malformed',
    );
  });
});
