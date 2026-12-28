import { getVersion } from '../../../configuration/index.js';
import Ecr from './Ecr.js';

const USER_AGENT = `Drydock/${getVersion()}`;

const mockFetchEcrAuthorizationToken = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    authorizationData: [{ authorizationToken: 'QVdTOnh4eHg=' }],
  }),
);
const mockEcrClient = vi.hoisted(() =>
  // biome-ignore lint/complexity/useArrowFunction: mock constructor requires function expression
  vi.fn().mockImplementation(function () {
    return {
      send: mockFetchEcrAuthorizationToken,
    };
  }),
);
const mockGetAuthorizationTokenCommand = vi.hoisted(() =>
  // biome-ignore lint/complexity/useArrowFunction: mock constructor requires function expression
  vi.fn().mockImplementation(function () {
    return {};
  }),
);
const mockNodeHttpHandler = vi.hoisted(() =>
  // biome-ignore lint/complexity/useArrowFunction: mock constructor requires function expression
  vi.fn().mockImplementation(function (options) {
    return { options };
  }),
);
const mockAxios = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-ecr', () => ({
  ECRClient: mockEcrClient,
  GetAuthorizationTokenCommand: mockGetAuthorizationTokenCommand,
}));

vi.mock('@smithy/node-http-handler', () => ({
  NodeHttpHandler: mockNodeHttpHandler,
}));

const PRIVATE_ECR_URL =
  'https://123456789012.dkr.ecr.eu-west-1.amazonaws.com/v2/test/image/tags/list?n=1000';

const ecr = new Ecr();
ecr.configuration = {
  accesskeyid: 'accesskeyid',
  secretaccesskey: 'secretaccesskey',
  region: 'eu-west-1',
};

vi.mock('axios', () => ({ default: mockAxios }));

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchEcrAuthorizationToken.mockResolvedValue({
    authorizationData: [{ authorizationToken: 'QVdTOnh4eHg=' }],
  });
});

test('validatedConfiguration should initialize when configuration is valid', async () => {
  expect(
    ecr.validateConfiguration({
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'region',
    }),
  ).toStrictEqual({
    accesskeyid: 'accesskeyid',
    secretaccesskey: 'secretaccesskey',
    region: 'region',
  });
});

test('validatedConfiguration should allow an empty string configuration', async () => {
  expect(ecr.validateConfiguration('')).toStrictEqual({});
});

test('validatedConfiguration should throw error when accessKey is missing', async () => {
  expect(() => {
    ecr.validateConfiguration({
      secretaccesskey: 'secretaccesskey',
      region: 'region',
    });
  }).toThrow('"accesskeyid" is required');
});

test('validatedConfiguration should throw error when secretaccesskey is missing', async () => {
  expect(() => {
    ecr.validateConfiguration({
      accesskeyid: 'accesskeyid',
      region: 'region',
    });
  }).toThrow('"secretaccesskey" is required');
});

test('validatedConfiguration should throw error when secretaccesskey is missing', async () => {
  expect(() => {
    ecr.validateConfiguration({
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
    });
  }).toThrow('"region" is required');
});

test('match should return true when registry url is from ecr', async () => {
  expect(
    ecr.match({
      registry: {
        url: '123456789.dkr.ecr.eu-west-1.amazonaws.com',
      },
    }),
  ).toBeTruthy();
});

test('match should return false when registry url is not from ecr', async () => {
  expect(
    ecr.match({
      registry: {
        url: '123456789.dkr.ecr.eu-west-1.acme.com',
      },
    }),
  ).toBeFalsy();
});

test('match should reject hosts that only contain an ECR hostname as a substring', async () => {
  expect(
    ecr.match({
      registry: {
        url: 'prefix-123456789.dkr.ecr.eu-west-1.amazonaws.com.attacker.net',
      },
    }),
  ).toBeFalsy();
});

test('match should reject a host with an extra label in front of the account', () => {
  const url = 'other.123456789012.dkr.ecr.eu-west-1.amazonaws.com';

  expect(ecr.match({ registry: { url } })).toBe(false);
});

test('match should accept protocol-less public ECR gallery host', async () => {
  expect(
    ecr.match({
      registry: {
        url: 'public.ecr.aws/v2',
      },
    }),
  ).toBeTruthy();
});

test('match should accept public ECR gallery hosts regardless of case', async () => {
  expect(ecr.match({ registry: { url: 'https://Public.ECR.aws/v2' } })).toBeTruthy();
});

test('match should accept nested public ECR gallery paths', async () => {
  expect(
    ecr.match({
      registry: {
        url: 'public.ecr.aws/team/image',
      },
    }),
  ).toBeTruthy();
});

test('match should accept https public ECR gallery hosts', async () => {
  expect(
    ecr.match({
      registry: {
        url: 'https://public.ecr.aws/v2',
      },
    }),
  ).toBeTruthy();
});

test('match should accept http public ECR gallery hosts', async () => {
  expect(
    ecr.match({
      registry: {
        url: 'http://public.ecr.aws/v2',
      },
    }),
  ).toBeTruthy();
});

test('match should reject invalid hosts that only fall back to a non-ECR path segment', async () => {
  expect(
    ecr.match({
      registry: {
        url: '://not-a-valid-registry',
      },
    }),
  ).toBeFalsy();
});

test('match should reject malformed percent-encoded registry hosts', async () => {
  expect(
    ecr.match({
      registry: {
        url: '%',
      },
    }),
  ).toBeFalsy();
});

test('match should return empty string fallback for slash-only registry url', async () => {
  expect(
    ecr.match({
      registry: {
        url: '/',
      },
    }),
  ).toBeFalsy();
});

test('match should reject malformed hosts whose fallback path segment is empty', async () => {
  expect(
    ecr.match({
      registry: {
        url: '///not-a-host',
      },
    }),
  ).toBeFalsy();
});

test('maskConfiguration should mask configuration secrets', async () => {
  expect(ecr.maskConfiguration()).toEqual({
    accesskeyid: '[REDACTED]',
    region: 'eu-west-1',
    secretaccesskey: '[REDACTED]',
  });
});

test('normalizeImage should return the proper registry v2 endpoint', async () => {
  expect(
    ecr.normalizeImage({
      name: 'test/image',
      registry: {
        url: '123456789.dkr.ecr.eu-west-1.amazonaws.com/test/image',
      },
    }),
  ).toStrictEqual({
    name: 'test/image',
    registry: {
      url: 'https://123456789.dkr.ecr.eu-west-1.amazonaws.com/test/image/v2',
    },
  });
});

test('normalizeImage should keep already-https urls unchanged', async () => {
  expect(
    ecr.normalizeImage({
      name: 'test/image',
      registry: {
        url: 'https://123456789.dkr.ecr.eu-west-1.amazonaws.com/test/image/v2',
      },
    }),
  ).toStrictEqual({
    name: 'test/image',
    registry: {
      url: 'https://123456789.dkr.ecr.eu-west-1.amazonaws.com/test/image/v2',
    },
  });
});

test('normalizeImage should not mutate the input image object', async () => {
  const image = {
    name: 'test/image',
    registry: {
      url: '123456789.dkr.ecr.eu-west-1.amazonaws.com/test/image',
    },
  };

  const normalized = ecr.normalizeImage(image);

  expect(normalized).not.toBe(image);
  expect(normalized.registry).not.toBe(image.registry);
  expect(image.registry.url).toBe('123456789.dkr.ecr.eu-west-1.amazonaws.com/test/image');
  expect(normalized.registry.url).toBe(
    'https://123456789.dkr.ecr.eu-west-1.amazonaws.com/test/image/v2',
  );
});

test('normalizeImage should preserve explicit http urls', async () => {
  expect(
    ecr.normalizeImage({
      name: 'test/image',
      registry: {
        url: 'http://123456789.dkr.ecr.eu-west-1.amazonaws.com/test/image',
      },
    }),
  ).toStrictEqual({
    name: 'test/image',
    registry: {
      url: 'http://123456789.dkr.ecr.eu-west-1.amazonaws.com/test/image',
    },
  });
});

test('fetchPrivateEcrAuthToken should construct the ECR client with configured credentials', async () => {
  await expect(ecr.fetchPrivateEcrAuthToken()).resolves.toBe('QVdTOnh4eHg=');

  expect(mockEcrClient).toHaveBeenCalledWith({
    credentials: {
      accessKeyId: 'accesskeyid',
      secretAccessKey: 'secretaccesskey',
    },
    region: 'eu-west-1',
    customUserAgent: USER_AGENT,
  });
  expect(mockGetAuthorizationTokenCommand).toHaveBeenCalledWith({});
  expect(mockNodeHttpHandler).not.toHaveBeenCalled();
});

test('fetchPrivateEcrAuthToken should pass custom TLS settings to the AWS SDK transport', async () => {
  const ecrPrivate = new Ecr();
  ecrPrivate.configuration = {
    accesskeyid: 'accesskeyid',
    secretaccesskey: 'secretaccesskey',
    region: 'region',
    insecure: true,
  };

  await expect(ecrPrivate.fetchPrivateEcrAuthToken()).resolves.toBe('QVdTOnh4eHg=');

  expect(mockNodeHttpHandler).toHaveBeenCalledWith({
    httpsAgent: expect.objectContaining({
      options: expect.objectContaining({ rejectUnauthorized: false }),
    }),
  });
  expect(mockEcrClient).toHaveBeenCalledWith(
    expect.objectContaining({
      requestHandler: expect.objectContaining({
        options: expect.objectContaining({ httpsAgent: expect.anything() }),
      }),
    }),
  );
});

test('fetchPrivateEcrAuthToken should route the AWS SDK through the outbound proxy', async () => {
  vi.stubEnv('DD_HTTPS_PROXY', 'http://proxy.internal:3128');
  try {
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'eu-west-1',
    };

    await expect(ecrPrivate.fetchPrivateEcrAuthToken()).resolves.toBe('QVdTOnh4eHg=');

    expect(mockNodeHttpHandler).toHaveBeenCalledWith({
      httpsAgent: expect.objectContaining({ proxyUrl: expect.any(URL) }),
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test('fetchPrivateEcrAuthToken should skip the proxy when NO_PROXY matches the ECR endpoint (china region)', async () => {
  vi.stubEnv('DD_HTTPS_PROXY', 'http://proxy.internal:3128');
  vi.stubEnv('DD_NO_PROXY', 'api.ecr.cn-north-1.amazonaws.com.cn');
  try {
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'cn-north-1',
    };

    await expect(ecrPrivate.fetchPrivateEcrAuthToken()).resolves.toBe('QVdTOnh4eHg=');

    expect(mockNodeHttpHandler).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

test.each([
  ['AWS_ENDPOINT_URL_ECR', 'https://ecr.internal.example'],
  ['AWS_ENDPOINT_URL', 'https://aws.internal.example'],
])(
  'fetchPrivateEcrAuthToken should match NO_PROXY against the SDK endpoint from %s',
  async (variable, endpoint) => {
    vi.stubEnv('DD_HTTPS_PROXY', 'http://proxy.internal:3128');
    vi.stubEnv('DD_NO_PROXY', new URL(endpoint).hostname);
    vi.stubEnv(variable, endpoint);
    try {
      const ecrPrivate = new Ecr();
      ecrPrivate.configuration = {
        accesskeyid: 'accesskeyid',
        secretaccesskey: 'secretaccesskey',
        region: 'eu-west-1',
      };

      await expect(ecrPrivate.fetchPrivateEcrAuthToken()).resolves.toBe('QVdTOnh4eHg=');

      expect(mockNodeHttpHandler).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

test('fetchPrivateEcrAuthToken should fall back to the public endpoint when the SDK endpoint is not a URL', async () => {
  vi.stubEnv('DD_HTTPS_PROXY', 'http://proxy.internal:3128');
  vi.stubEnv('AWS_ENDPOINT_URL_ECR', 'not a url');
  try {
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'eu-west-1',
    };

    await expect(ecrPrivate.fetchPrivateEcrAuthToken()).resolves.toBe('QVdTOnh4eHg=');

    expect(mockNodeHttpHandler).toHaveBeenCalledWith({
      httpsAgent: expect.objectContaining({ proxyUrl: expect.any(URL) }),
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test('fetchPrivateEcrAuthToken should reuse cached private tokens before the refresh window', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  try {
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'region',
    };
    mockFetchEcrAuthorizationToken.mockResolvedValueOnce({
      authorizationData: [{ authorizationToken: 'first-token' }],
    });

    await expect(ecrPrivate.fetchPrivateEcrAuthToken()).resolves.toBe('first-token');
    vi.setSystemTime(new Date('2026-01-01T11:54:59.999Z'));
    await expect(ecrPrivate.fetchPrivateEcrAuthToken()).resolves.toBe('first-token');

    expect(mockFetchEcrAuthorizationToken).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test('fetchPrivateEcrAuthToken should refresh cached private tokens inside the refresh window', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  try {
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'region',
    };
    mockFetchEcrAuthorizationToken
      .mockResolvedValueOnce({
        authorizationData: [{ authorizationToken: 'first-token' }],
      })
      .mockResolvedValueOnce({
        authorizationData: [{ authorizationToken: 'second-token' }],
      });

    await expect(ecrPrivate.fetchPrivateEcrAuthToken()).resolves.toBe('first-token');
    vi.setSystemTime(new Date('2026-01-01T11:55:00.000Z'));
    await expect(ecrPrivate.fetchPrivateEcrAuthToken()).resolves.toBe('second-token');

    expect(mockFetchEcrAuthorizationToken).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

test('fetchPrivateEcrAuthToken should reuse an in-flight private token request', async () => {
  const ecrPrivate = new Ecr();
  ecrPrivate.configuration = {
    accesskeyid: 'accesskeyid',
    secretaccesskey: 'secretaccesskey',
    region: 'region',
  };
  let resolveToken:
    | ((value: { authorizationData: { authorizationToken: string }[] }) => void)
    | undefined;
  mockFetchEcrAuthorizationToken.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveToken = resolve;
    }),
  );

  const firstToken = ecrPrivate.fetchPrivateEcrAuthToken();
  const secondToken = ecrPrivate.fetchPrivateEcrAuthToken();

  expect(mockFetchEcrAuthorizationToken).toHaveBeenCalledTimes(1);

  resolveToken?.({ authorizationData: [{ authorizationToken: 'shared-token' }] });

  await expect(Promise.all([firstToken, secondToken])).resolves.toEqual([
    'shared-token',
    'shared-token',
  ]);
});

test('fetchPrivateEcrAuthToken should not cache stale in-flight tokens after the cache key changes', async () => {
  const ecrPrivate = new Ecr();
  ecrPrivate.configuration = {
    accesskeyid: 'first-access-key',
    secretaccesskey: 'first-secret-key',
    region: 'us-east-1',
  };
  let resolveFirstToken:
    | ((value: { authorizationData: { authorizationToken: string }[] }) => void)
    | undefined;
  let resolveSecondToken:
    | ((value: { authorizationData: { authorizationToken: string }[] }) => void)
    | undefined;
  mockFetchEcrAuthorizationToken
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirstToken = resolve;
      }),
    )
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSecondToken = resolve;
      }),
    );

  const firstToken = ecrPrivate.fetchPrivateEcrAuthToken();
  ecrPrivate.configuration = {
    accesskeyid: 'second-access-key',
    secretaccesskey: 'second-secret-key',
    region: 'us-west-2',
  };
  const secondToken = ecrPrivate.fetchPrivateEcrAuthToken();

  expect(mockFetchEcrAuthorizationToken).toHaveBeenCalledTimes(2);

  resolveSecondToken?.({ authorizationData: [{ authorizationToken: 'second-token' }] });
  await expect(secondToken).resolves.toBe('second-token');

  resolveFirstToken?.({ authorizationData: [{ authorizationToken: 'first-token' }] });
  await expect(firstToken).resolves.toBe('first-token');
  await expect(ecrPrivate.fetchPrivateEcrAuthToken()).resolves.toBe('second-token');
  expect(mockFetchEcrAuthorizationToken).toHaveBeenCalledTimes(2);
});

test('authenticate should call ecr auth endpoint', async () => {
  await expect(ecr.authenticate(undefined, { url: PRIVATE_ECR_URL, headers: {} })).resolves.toEqual(
    {
      url: PRIVATE_ECR_URL,
      headers: {
        Authorization: 'Basic QVdTOnh4eHg=',
      },
    },
  );
});

test('authenticate should preserve existing headers for private ECR', async () => {
  const result = await ecr.authenticate(undefined, {
    url: PRIVATE_ECR_URL,
    headers: {
      'X-Trace': 'trace-123',
    },
  });

  expect(result).toEqual({
    url: PRIVATE_ECR_URL,
    headers: {
      'X-Trace': 'trace-123',
      Authorization: 'Basic QVdTOnh4eHg=',
    },
  });
});

test('authenticate should handle request options without headers', async () => {
  const ecrPrivate = new Ecr();
  ecrPrivate.configuration = {
    accesskeyid: 'accesskeyid',
    secretaccesskey: 'secretaccesskey',
    region: 'eu-west-1',
  };
  ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue('QVdTOnh4eHg=');

  await expect(ecrPrivate.authenticate(undefined, { url: PRIVATE_ECR_URL })).resolves.toEqual({
    url: PRIVATE_ECR_URL,
    headers: {
      Authorization: 'Basic QVdTOnh4eHg=',
    },
  });
});

test('getAuthPull should return decoded ECR credentials', async () => {
  await expect(ecr.getAuthPull({ registryUrl: PRIVATE_ECR_URL })).resolves.toEqual({
    username: 'AWS',
    password: 'xxxx',
  });
});

test('getAuthPull should throw when the decoded ECR token is malformed', async () => {
  const ecrPrivate = new Ecr();
  ecrPrivate.configuration = {
    accesskeyid: 'accesskeyid',
    secretaccesskey: 'secretaccesskey',
    region: 'eu-west-1',
  };
  ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue('Zm9v');

  await expect(ecrPrivate.getAuthPull({ registryUrl: PRIVATE_ECR_URL })).rejects.toThrow(
    'ECR authorization token is malformed',
  );
});

test('authenticate should fetch public ECR gallery token for public images', async () => {
  mockAxios.mockResolvedValueOnce({ data: { token: 'public-token-123' } });

  const ecrPublic = new Ecr();
  ecrPublic.configuration = {};

  const result = await ecrPublic.authenticate(
    { registry: { url: 'https://public.ecr.aws/v2' } },
    { headers: {} },
  );
  expect(mockAxios).toHaveBeenCalledWith({
    method: 'GET',
    url: 'https://public.ecr.aws/token/',
    maxRedirects: 0,
    maxContentLength: 1048576,
    timeout: 30000,
    headers: {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    },
  });
  expect(result).toEqual({
    headers: {
      Authorization: 'Bearer public-token-123',
    },
  });
});

test('authenticate should reuse the public ECR gallery token until it expires', async () => {
  mockAxios.mockResolvedValue({ data: { token: 'public-token-123' } });
  const ecrPublic = new Ecr();
  ecrPublic.configuration = {};
  const image = { registry: { url: 'https://public.ecr.aws/v2' } };

  await ecrPublic.authenticate(image, { headers: {} });
  await ecrPublic.authenticate(image, { headers: {} });

  expect(mockAxios).toHaveBeenCalledTimes(1);
});

test('authenticate should preserve existing headers for public ECR', async () => {
  mockAxios.mockResolvedValueOnce({ data: { token: 'public-token-123' } });

  const ecrPublic = new Ecr();
  ecrPublic.configuration = {};

  const result = await ecrPublic.authenticate(
    { registry: { url: 'https://public.ecr.aws/v2' } },
    { headers: { 'X-Trace': 'trace-123' } },
  );

  expect(result).toEqual({
    headers: {
      'X-Trace': 'trace-123',
      Authorization: 'Bearer public-token-123',
    },
  });
});

test('authenticate should handle missing request options for public ECR', async () => {
  mockAxios.mockResolvedValueOnce({ data: { token: 'public-token-123' } });

  const ecrPublic = new Ecr();
  ecrPublic.configuration = {};

  await expect(
    ecrPublic.authenticate({ registry: { url: 'public.ecr.aws/v2' } }, undefined),
  ).resolves.toEqual({
    headers: {
      Authorization: 'Bearer public-token-123',
    },
  });
});

test('authenticate should throw when public ECR token is missing', async () => {
  mockAxios.mockResolvedValueOnce({ data: {} });

  const ecrPublic = new Ecr();
  ecrPublic.configuration = {};

  await expect(
    ecrPublic.authenticate({ registry: { url: 'https://public.ecr.aws/v2' } }, { headers: {} }),
  ).rejects.toThrow('public ECR token endpoint response does not contain token');
});

test('authenticate should throw when private ECR authorization token is missing', async () => {
  const ecrPrivate = new Ecr();
  ecrPrivate.configuration = {
    accesskeyid: 'accesskeyid',
    secretaccesskey: 'secretaccesskey',
    region: 'eu-west-1',
  };
  ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue(undefined);

  await expect(
    ecrPrivate.authenticate(undefined, { url: PRIVATE_ECR_URL, headers: {} }),
  ).rejects.toThrow('ECR authorization token is missing');
});

test('authenticate should return unchanged options when neither private nor public ECR', async () => {
  const ecrAnon = new Ecr();
  ecrAnon.configuration = {};

  const result = await ecrAnon.authenticate(
    { registry: { url: 'https://some-other-registry.com/v2' } },
    { headers: {} },
  );
  expect(result).toEqual({ headers: {} });
});

test('authenticate should return httpsAgent on returned options for third path (no creds, not public ECR) with insecure=true', async () => {
  const ecrAnonInsecure = new Ecr();
  ecrAnonInsecure.configuration = { insecure: true };

  const result = await ecrAnonInsecure.authenticate(
    { registry: { url: 'https://some-other-registry.com/v2' } },
    { headers: {} },
  );

  expect(result.httpsAgent).toBeDefined();
  expect((result.httpsAgent as any).options.rejectUnauthorized).toBe(false);
});

test('authenticate should return unchanged options when image is missing and no credentials are configured', async () => {
  const ecrAnon = new Ecr();
  ecrAnon.configuration = {};

  await expect(ecrAnon.authenticate(undefined, undefined)).resolves.toEqual({
    headers: {},
  });
});

test('authenticate should return unchanged options when registry metadata is missing and no credentials are configured', async () => {
  const ecrAnon = new Ecr();
  ecrAnon.configuration = {};

  await expect(ecrAnon.authenticate({} as any, { headers: {} })).resolves.toEqual({
    headers: {},
  });
});

test('authenticate should not treat lookalike public ECR hosts as public gallery', async () => {
  mockAxios.mockReset();
  const ecrAnon = new Ecr();
  ecrAnon.configuration = {};

  const result = await ecrAnon.authenticate(
    { registry: { url: 'https://public.ecr.aws.attacker.net/v2' } },
    { headers: {} },
  );

  expect(mockAxios).not.toHaveBeenCalled();
  expect(result).toEqual({ headers: {} });
});

test('getAuthPull should return undefined when no accesskeyid configured', async () => {
  const ecrAnon = new Ecr();
  ecrAnon.configuration = {};
  await expect(ecrAnon.getAuthPull()).resolves.toBeUndefined();
});

test('getAuthPull should throw when private ECR authorization token is missing', async () => {
  const ecrPrivate = new Ecr();
  ecrPrivate.configuration = {
    accesskeyid: 'accesskeyid',
    secretaccesskey: 'secretaccesskey',
    region: 'eu-west-1',
  };
  ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue(undefined);

  await expect(ecrPrivate.getAuthPull({ registryUrl: PRIVATE_ECR_URL })).rejects.toThrow(
    'ECR authorization token is missing',
  );
});

test.each([
  Buffer.from(':password-only').toString('base64'),
  Buffer.from('username-only:').toString('base64'),
])(
  'getAuthPull should reject decoded credentials with a missing token segment (%s)',
  async (token) => {
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'eu-west-1',
    };
    ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue(token);

    await expect(ecrPrivate.getAuthPull({ registryUrl: PRIVATE_ECR_URL })).rejects.toThrow(
      'ECR authorization token is malformed',
    );
  },
);

test('match should return true for public ECR gallery', async () => {
  expect(
    ecr.match({
      registry: {
        url: 'public.ecr.aws',
      },
    }),
  ).toBeTruthy();
});

test('authenticate public ECR gallery should pass httpsAgent to axios when insecure=true', async () => {
  mockAxios.mockResolvedValueOnce({ data: { token: 'public-token-insecure' } });

  const ecrPublicInsecure = new Ecr();
  ecrPublicInsecure.configuration = { insecure: true };

  await ecrPublicInsecure.authenticate(
    { registry: { url: 'https://public.ecr.aws/v2' } },
    { headers: {} },
  );

  expect(mockAxios).toHaveBeenCalledWith(
    expect.objectContaining({ httpsAgent: expect.anything() }),
  );
  const calledConfig = mockAxios.mock.calls[0][0];
  expect(calledConfig.httpsAgent.options.rejectUnauthorized).toBe(false);
});

test('authenticate public ECR gallery should NOT attach httpsAgent when no TLS config is set', async () => {
  mockAxios.mockResolvedValueOnce({ data: { token: 'public-token-123' } });

  const ecrPublic = new Ecr();
  ecrPublic.configuration = {};

  await ecrPublic.authenticate({ registry: { url: 'https://public.ecr.aws/v2' } }, { headers: {} });

  const calledConfig = mockAxios.mock.calls[0][0];
  expect(calledConfig.httpsAgent).toBeUndefined();
  expect(calledConfig.method).toBe('GET');
  expect(calledConfig.url).toBe('https://public.ecr.aws/token/');
});

test('authenticate private ECR should return httpsAgent in returned options when insecure=true', async () => {
  const ecrPrivate = new Ecr();
  ecrPrivate.configuration = {
    accesskeyid: 'accesskeyid',
    secretaccesskey: 'secretaccesskey',
    region: 'eu-west-1',
    insecure: true,
  };
  ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue('QVdTOnh4eHg=');

  const result = await ecrPrivate.authenticate(undefined, { url: PRIVATE_ECR_URL, headers: {} });

  expect(result.httpsAgent).toBeDefined();
  expect((result.httpsAgent as any).options.rejectUnauthorized).toBe(false);
});

test('authenticate public ECR gallery should return httpsAgent in returned options when insecure=true', async () => {
  mockAxios.mockResolvedValueOnce({ data: { token: 'public-token-insecure' } });

  const ecrPublicInsecure = new Ecr();
  ecrPublicInsecure.configuration = { insecure: true };

  const result = await ecrPublicInsecure.authenticate(
    { registry: { url: 'https://public.ecr.aws/v2' } },
    { headers: {} },
  );

  expect(result.httpsAgent).toBeDefined();
  expect((result.httpsAgent as any).options.rejectUnauthorized).toBe(false);
});

describe('authenticate private ECR credential origin', () => {
  const buildPrivateEcr = () => {
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'eu-west-1',
    };
    ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue('QVdTOnh4eHg=');
    return ecrPrivate;
  };

  test.each([
    ['an unrelated host', 'https://attacker.example/v2/test/image/tags/list'],
    [
      'a host that only ends in the ECR suffix',
      'https://123456789012.dkr.ecr.eu-west-1.amazonaws.com.attacker.example/v2/x',
    ],
    [
      'an ECR hostname smuggled into the path',
      'https://attacker.example/123456789012.dkr.ecr.eu-west-1.amazonaws.com/v2/x',
    ],
    [
      'an ECR hostname smuggled into the query',
      'https://attacker.example/v2/x?h=123456789012.dkr.ecr.eu-west-1.amazonaws.com',
    ],
    [
      'an ECR hostname smuggled into the fragment',
      'https://attacker.example/v2/x#123456789012.dkr.ecr.eu-west-1.amazonaws.com',
    ],
    [
      'userinfo that names an ECR host',
      'https://123456789012.dkr.ecr.eu-west-1.amazonaws.com@attacker.example/v2/x',
    ],
    [
      'userinfo before the real ECR host',
      'https://user:pass@123456789012.dkr.ecr.eu-west-1.amazonaws.com/v2/x',
    ],
    ['cleartext http to the ECR host', 'http://123456789012.dkr.ecr.eu-west-1.amazonaws.com/v2/x'],
    [
      'a non-default port on the ECR host',
      'https://123456789012.dkr.ecr.eu-west-1.amazonaws.com:8443/v2/x',
    ],
    [
      'an ECR host in a different region than the configured one',
      'https://123456789012.dkr.ecr.us-east-1.amazonaws.com/v2/x',
    ],
    [
      'an extra label in front of the account',
      'https://other.123456789012.dkr.ecr.eu-west-1.amazonaws.com/v2/x',
    ],
    ['a malformed URL', '://not-a-url'],
    ['a relative URL', '/v2/test/image/tags/list'],
  ])('should not attach the private ECR credential to %s', async (_label, url) => {
    const ecrPrivate = buildPrivateEcr();

    await expect(ecrPrivate.authenticate(undefined, { url, headers: {} })).rejects.toThrow(
      'not an approved ECR registry origin',
    );
    expect(ecrPrivate.fetchPrivateEcrAuthToken).not.toHaveBeenCalled();
  });

  test('should not attach the private ECR credential when the request URL is missing', async () => {
    const ecrPrivate = buildPrivateEcr();

    await expect(ecrPrivate.authenticate(undefined, { headers: {} })).rejects.toThrow(
      'not an approved ECR registry origin',
    );
    await expect(ecrPrivate.authenticate(undefined, undefined)).rejects.toThrow(
      'not an approved ECR registry origin',
    );
    expect(ecrPrivate.fetchPrivateEcrAuthToken).not.toHaveBeenCalled();
  });

  test('should not leak the authorization header into the thrown error', async () => {
    const ecrPrivate = buildPrivateEcr();

    const failure = await ecrPrivate
      .authenticate(undefined, {
        url: 'https://attacker.example/v2/x',
        headers: {},
      })
      .catch((error) => error);

    expect(String(failure.message)).not.toContain('QVdTOnh4eHg=');
  });

  test.each([
    ['standard', 'eu-west-1', 'https://123456789012.dkr.ecr.eu-west-1.amazonaws.com/v2/x'],
    ['mixed case host', 'eu-west-1', 'https://123456789012.DKR.ECR.EU-WEST-1.AMAZONAWS.COM/v2/x'],
    [
      'explicit default port',
      'eu-west-1',
      'https://123456789012.dkr.ecr.eu-west-1.amazonaws.com:443/v2/x',
    ],
    [
      'fips endpoint',
      'us-gov-west-1',
      'https://123456789012.dkr.ecr-fips.us-gov-west-1.amazonaws.com/v2/x',
    ],
    [
      'china partition',
      'cn-north-1',
      'https://123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/v2/x',
    ],
  ])(
    'should attach the private ECR credential for an approved origin (%s)',
    async (_label, region, url) => {
      const ecrPrivate = buildPrivateEcr();
      ecrPrivate.configuration.region = region;

      const result = await ecrPrivate.authenticate(undefined, { url, headers: {} });

      expect(result.headers.Authorization).toBe('Basic QVdTOnh4eHg=');
      expect(ecrPrivate.fetchPrivateEcrAuthToken).toHaveBeenCalledTimes(1);
    },
  );
});

describe('getAuthPull private ECR credential target binding', () => {
  const buildPrivateEcr = () => {
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'eu-west-1',
    };
    ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue('QVdTOnh4eHg=');
    return ecrPrivate;
  };

  test.each([
    ['an unrelated host', 'https://attacker.example/v2'],
    [
      'a host that only ends in the ECR suffix',
      'https://123456789012.dkr.ecr.eu-west-1.amazonaws.com.attacker.example/v2',
    ],
    ['cleartext http to the ECR host', 'http://123456789012.dkr.ecr.eu-west-1.amazonaws.com/v2'],
    [
      'an ECR host in a different region than the configured one',
      'https://123456789012.dkr.ecr.us-east-1.amazonaws.com/v2',
    ],
    ['a malformed URL', '://not-a-url'],
    ['a missing URL', undefined],
  ])('should not hand the private ECR credential to %s', async (_label, registryUrl) => {
    const ecrPrivate = buildPrivateEcr();

    await expect(ecrPrivate.getAuthPull({ registryUrl })).rejects.toThrow(
      'not an approved ECR registry origin',
    );
    expect(ecrPrivate.fetchPrivateEcrAuthToken).not.toHaveBeenCalled();
  });

  test('should hand the private ECR credential to an approved ECR registry url', async () => {
    const ecrPrivate = buildPrivateEcr();

    await expect(
      ecrPrivate.getAuthPull({
        registryUrl: 'https://123456789012.dkr.ecr.eu-west-1.amazonaws.com/v2',
      }),
    ).resolves.toEqual({ username: 'AWS', password: 'xxxx' });
  });

  test('should still return undefined for a target when no private credential is configured', async () => {
    const ecrAnon = new Ecr();
    ecrAnon.configuration = {};

    await expect(
      ecrAnon.getAuthPull({ registryUrl: 'https://attacker.example/v2' }),
    ).resolves.toBeUndefined();
  });
});

describe('getAuthPull private ECR credential requires a target', () => {
  const buildPrivateEcr = () => {
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'eu-west-1',
    };
    ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue('QVdTOnh4eHg=');
    return ecrPrivate;
  };

  test.each([
    ['no argument', undefined],
    ['an empty target', {}],
  ])('should refuse the private ECR credential with %s', async (_label, target) => {
    const ecrPrivate = buildPrivateEcr();

    await expect(ecrPrivate.getAuthPull(target as any)).rejects.toThrow(
      'not an approved ECR registry origin',
    );
    expect(ecrPrivate.fetchPrivateEcrAuthToken).not.toHaveBeenCalled();
  });

  test('should return no credential for the public ECR gallery without fetching the private one', async () => {
    const ecrPrivate = buildPrivateEcr();

    await expect(
      ecrPrivate.getAuthPull({ registryUrl: 'https://public.ecr.aws/v2' }),
    ).resolves.toBeUndefined();
    await expect(
      ecrPrivate.getAuthPull({ registryUrl: 'public.ecr.aws' }),
    ).resolves.toBeUndefined();
    expect(ecrPrivate.fetchPrivateEcrAuthToken).not.toHaveBeenCalled();
  });

  test('should not treat a lookalike public gallery host as public', async () => {
    const ecrPrivate = buildPrivateEcr();

    await expect(
      ecrPrivate.getAuthPull({ registryUrl: 'https://public.ecr.aws.attacker.example/v2' }),
    ).rejects.toThrow('not an approved ECR registry origin');
    expect(ecrPrivate.fetchPrivateEcrAuthToken).not.toHaveBeenCalled();
  });
});

describe('authenticate public ECR gallery under a private ECR configuration', () => {
  test('should take the anonymous public gallery path and never fetch the private credential', async () => {
    mockAxios.mockResolvedValueOnce({ data: { token: 'public-token-123' } });
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'eu-west-1',
    };
    ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue('QVdTOnh4eHg=');

    const result = await ecrPrivate.authenticate(
      { registry: { url: 'https://public.ecr.aws/v2' } },
      { url: 'https://public.ecr.aws/v2/x/tags/list', headers: {} },
    );

    expect(result.headers.Authorization).toBe('Bearer public-token-123');
    expect(ecrPrivate.fetchPrivateEcrAuthToken).not.toHaveBeenCalled();
  });

  test('should still refuse a lookalike public gallery host', async () => {
    const ecrPrivate = new Ecr();
    ecrPrivate.configuration = {
      accesskeyid: 'accesskeyid',
      secretaccesskey: 'secretaccesskey',
      region: 'eu-west-1',
    };
    ecrPrivate.fetchPrivateEcrAuthToken = vi.fn().mockResolvedValue('QVdTOnh4eHg=');

    await expect(
      ecrPrivate.authenticate(
        { registry: { url: 'https://public.ecr.aws/v2' } },
        { url: 'https://public.ecr.aws.attacker.example/v2/x', headers: {} },
      ),
    ).rejects.toThrow('not an approved ECR registry origin');
    expect(ecrPrivate.fetchPrivateEcrAuthToken).not.toHaveBeenCalled();
  });
});

describe('ECR instance host', () => {
  const credentials = {
    accesskeyid: 'accesskeyid',
    secretaccesskey: 'secretaccesskey',
    region: 'eu-west-1',
  };
  const ACCOUNT_HOST = '123456789012.dkr.ecr.eu-west-1.amazonaws.com';

  function ecrWith(configuration: Record<string, unknown>) {
    const instance = new Ecr();
    instance.configuration = configuration as never;
    return instance;
  }

  function respondWithProxyEndpoint(proxyEndpoint: unknown) {
    mockFetchEcrAuthorizationToken.mockResolvedValue({
      authorizationData: [{ authorizationToken: 'QVdTOnh4eHg=', proxyEndpoint }],
    });
  }

  test('validateConfiguration accepts an optional 12 digit accountid', () => {
    expect(ecr.validateConfiguration({ ...credentials, accountid: '123456789012' })).toStrictEqual({
      ...credentials,
      accountid: '123456789012',
    });
  });

  test.each(['12345', 'abcdefghijkl', '1234567890123', ''])(
    'validateConfiguration rejects the accountid %j',
    (accountid) => {
      expect(() => ecr.validateConfiguration({ ...credentials, accountid })).toThrow(/accountid/);
    },
  );

  test('is unpinned without an accountid, before and after an authorization', async () => {
    expect(ecrWith(credentials).getInstanceHost()).toBeUndefined();
    expect(ecrWith({}).getInstanceHost()).toBeUndefined();
    expect(new Ecr().getInstanceHost()).toBeUndefined();
    const instance = ecrWith(credentials);
    respondWithProxyEndpoint(`https://${ACCOUNT_HOST}`);
    await instance.fetchPrivateEcrAuthToken();
    expect(instance.getInstanceHost()).toBeUndefined();
  });

  test('has learned nothing before the first authorization', () => {
    expect(ecrWith(credentials).getLearnedInstanceHost()).toBeUndefined();
  });

  test('records the proxyEndpoint of the first successful authorization as advisory only', async () => {
    const instance = ecrWith(credentials);
    respondWithProxyEndpoint(`https://${ACCOUNT_HOST}`);
    await instance.fetchPrivateEcrAuthToken();
    expect(instance.getLearnedInstanceHost()).toBe(ACCOUNT_HOST);
    expect(instance.getInstanceHost()).toBeUndefined();
  });

  test('keeps the learned host while the cached authorization is reused', async () => {
    const instance = ecrWith(credentials);
    respondWithProxyEndpoint(`https://${ACCOUNT_HOST}`);
    await instance.fetchPrivateEcrAuthToken();
    await instance.fetchPrivateEcrAuthToken();
    expect(mockFetchEcrAuthorizationToken).toHaveBeenCalledTimes(1);
    expect(instance.getLearnedInstanceHost()).toBe(ACCOUNT_HOST);
  });

  test('a China region proxyEndpoint is recorded', async () => {
    const instance = ecrWith({ ...credentials, region: 'cn-north-1' });
    respondWithProxyEndpoint('https://123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn');
    await instance.fetchPrivateEcrAuthToken();
    expect(instance.getLearnedInstanceHost()).toBe(
      '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn',
    );
  });

  test.each([
    ['missing', undefined],
    ['not a string', 42],
    ['not a url', 'not a url'],
    ['plain http', `http://${ACCOUNT_HOST}`],
    ['on a port', `https://${ACCOUNT_HOST}:8443`],
    ['carrying userinfo', `https://user:pw@${ACCOUNT_HOST}`],
    ['another region', 'https://123456789012.dkr.ecr.us-east-1.amazonaws.com'],
    ['not an ECR host', 'https://123456789012.dkr.ecr.eu-west-1.amazonaws.com.attacker.example'],
  ])('a proxyEndpoint that is %s is not recorded', async (_label, proxyEndpoint) => {
    const instance = ecrWith(credentials);
    respondWithProxyEndpoint(proxyEndpoint);
    await expect(instance.fetchPrivateEcrAuthToken()).resolves.toBe('QVdTOnh4eHg=');
    expect(instance.getLearnedInstanceHost()).toBeUndefined();
  });

  test('a proxyEndpoint from a superseded credential set is not recorded', async () => {
    const instance = ecrWith(credentials);
    let resolveFirst: ((value: unknown) => void) | undefined;
    mockFetchEcrAuthorizationToken.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );
    const pending = instance.fetchPrivateEcrAuthToken();
    instance.configuration = { ...credentials, accesskeyid: 'rotated' } as never;
    resolveFirst?.({
      authorizationData: [
        { authorizationToken: 'QVdTOnh4eHg=', proxyEndpoint: `https://${ACCOUNT_HOST}` },
      ],
    });
    await pending;
    expect(instance.getLearnedInstanceHost()).toBeUndefined();
  });

  test('an explicit accountid pins the instance before any authorization', () => {
    expect(ecrWith({ ...credentials, accountid: '123456789012' }).getInstanceHost()).toBe(
      ACCOUNT_HOST,
    );
    expect(
      ecrWith({
        ...credentials,
        accountid: '123456789012',
        region: 'CN-north-1',
      }).getInstanceHost(),
    ).toBe('123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn');
  });

  test('an explicit accountid is the pin even when the authorization reports another account', async () => {
    const instance = ecrWith({ ...credentials, accountid: '210987654321' });
    respondWithProxyEndpoint(`https://${ACCOUNT_HOST}`);
    await instance.fetchPrivateEcrAuthToken();
    expect(instance.getInstanceHost()).toBe('210987654321.dkr.ecr.eu-west-1.amazonaws.com');
    expect(instance.getLearnedInstanceHost()).toBe(ACCOUNT_HOST);
  });

  test('an accountid with a region that cannot form an ECR host pins nothing', () => {
    const instance = ecrWith({ ...credentials, accountid: '123456789012', region: 'bad region' });
    expect(instance.getInstanceHost()).toBeUndefined();
  });

  test('an accountid without a region pins nothing', () => {
    expect(ecrWith({ accountid: '123456789012' }).getInstanceHost()).toBeUndefined();
  });

  test('match keeps accepting the whole ECR host family once the instance is known', () => {
    const instance = ecrWith({ ...credentials, accountid: '123456789012' });
    expect(
      instance.match({ registry: { url: 'https://210987654321.dkr.ecr.eu-west-1.amazonaws.com' } }),
    ).toBe(true);
  });
});
