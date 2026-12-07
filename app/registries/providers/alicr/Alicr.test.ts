import axios from 'axios';
import Alicr from './Alicr.js';

vi.mock('axios');

const alicr = new Alicr();
alicr.configuration = {
  login: 'drydock',
  password: 'token',
};

test('validatedConfiguration should accept login/password', async () => {
  expect(
    alicr.validateConfiguration({
      login: 'drydock',
      password: 'token',
    }),
  ).toStrictEqual({
    login: 'drydock',
    password: 'token',
  });
});

test('match should return true for Alibaba CR domains', async () => {
  expect(
    alicr.match({
      registry: {
        url: 'registry.cn-hangzhou.aliyuncs.com',
      },
    }),
  ).toBeTruthy();
  expect(
    alicr.match({
      registry: {
        url: 'crpi-abc123.cn-hangzhou.personal.cr.aliyuncs.com',
      },
    }),
  ).toBeTruthy();
});

test('match should return true for Alibaba CR domains with protocol', async () => {
  expect(
    alicr.match({
      registry: {
        url: 'https://registry-intl.cn-hangzhou.aliyuncs.com/v2',
      },
    }),
  ).toBeTruthy();
});

test('match should return false for non-Alibaba domains', async () => {
  expect(
    alicr.match({
      registry: {
        url: 'ghcr.io',
      },
    }),
  ).toBeFalsy();
});

test('normalizeImage should return proper v2 endpoint', async () => {
  expect(
    alicr.normalizeImage({
      name: 'namespace/repository',
      registry: {
        url: 'registry.cn-hangzhou.aliyuncs.com',
      },
    }),
  ).toStrictEqual({
    name: 'namespace/repository',
    registry: {
      url: 'https://registry.cn-hangzhou.aliyuncs.com/v2',
    },
  });
});

test('maskConfiguration should mask credentials', async () => {
  expect(alicr.maskConfiguration()).toEqual({
    login: 'drydock',
    password: '[REDACTED]',
  });
});

test('match should gracefully handle malformed registry URLs', async () => {
  expect(
    alicr.match({
      registry: {
        url: '%',
      },
    }),
  ).toBeFalsy();
});

test('authenticate should set basic auth header', async () => {
  await expect(
    alicr.authenticate(
      {
        name: 'namespace/repository',
        registry: { url: 'registry.cn-hangzhou.aliyuncs.com' },
      },
      { headers: {} },
    ),
  ).resolves.toEqual({
    headers: {
      Authorization: `Basic ${Buffer.from('drydock:token', 'utf-8').toString('base64')}`,
    },
  });
});

describe('Bearer challenge', () => {
  const image = {
    name: 'namespace/repository',
    registry: { url: 'https://registry.cn-hangzhou.aliyuncs.com/v2' },
  };
  const requestOptions = {
    headers: {},
    url: 'https://registry.cn-hangzhou.aliyuncs.com/v2/namespace/repository/tags/list',
  };
  const basic = Buffer.from('drydock:token', 'utf-8').toString('base64');

  beforeEach(() => {
    axios.mockReset();
  });

  test('should exchange credentials at the regional dockerauth realm', async () => {
    axios.mockResolvedValueOnce({ data: { token: 'ali-bearer' } });

    const result = await (alicr as any).resolveBearerChallengeOptions(
      requestOptions,
      'Bearer realm="https://dockerauth.cn-hangzhou.aliyuncs.com/auth",service="registry.aliyuncs.com:cn-hangzhou:26842",scope="repository:namespace/repository:pull"',
      image,
    );

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringMatching(/^https:\/\/dockerauth\.cn-hangzhou\.aliyuncs\.com\/auth\?/),
        headers: expect.objectContaining({ Authorization: `Basic ${basic}` }),
      }),
    );
    expect(result.headers.Authorization).toBe('Bearer ali-bearer');
  });

  test('should accept the international dockerauth-intl realm', async () => {
    axios.mockResolvedValueOnce({ data: { token: 'ali-bearer' } });

    const result = await (alicr as any).resolveBearerChallengeOptions(
      {
        headers: {},
        url: 'https://registry-intl.ap-southeast-1.aliyuncs.com/v2/namespace/repository/tags/list',
      },
      'Bearer realm="https://dockerauth-intl.ap-southeast-1.aliyuncs.com/auth",service="registry.aliyuncs.com:ap-southeast-1:26842",scope="repository:namespace/repository:pull"',
      { ...image, registry: { url: 'https://registry-intl.ap-southeast-1.aliyuncs.com/v2' } },
    );

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringMatching(
          /^https:\/\/dockerauth-intl\.ap-southeast-1\.aliyuncs\.com\/auth\?/,
        ),
      }),
    );
    expect(result.headers.Authorization).toBe('Bearer ali-bearer');
  });

  test('should accept a realm on the cr.aliyuncs.com instance domain', async () => {
    axios.mockResolvedValueOnce({ data: { token: 'ali-bearer' } });

    const result = await (alicr as any).resolveBearerChallengeOptions(
      requestOptions,
      'Bearer realm="https://crpi-abc123.cn-hangzhou.personal.cr.aliyuncs.com/v2/token",service="registry"',
      image,
    );

    expect(result.headers.Authorization).toBe('Bearer ali-bearer');
  });

  test('should not send credentials to an unrelated realm host', async () => {
    const result = await (alicr as any).resolveBearerChallengeOptions(
      requestOptions,
      'Bearer realm="https://evil.example.com/auth",service="x"',
      image,
    );

    expect(result).toBeUndefined();
    expect(axios).not.toHaveBeenCalled();
  });

  test('should not trust a lookalike aliyuncs.com suffix host', async () => {
    const result = await (alicr as any).resolveBearerChallengeOptions(
      requestOptions,
      'Bearer realm="https://dockerauth.cn-hangzhou.aliyuncs.com.evil.example/auth",service="x"',
      image,
    );

    expect(result).toBeUndefined();
    expect(axios).not.toHaveBeenCalled();
  });

  test('should fall back to the base host check for an unparseable realm', () => {
    expect(() =>
      (alicr as any).validateAuthUrlHost('not a url', { url: requestOptions.url }),
    ).toThrow();
  });

  test('should reject a plaintext http realm on an Alibaba host', () => {
    expect(() =>
      (alicr as any).validateAuthUrlHost('http://dockerauth.cn-hangzhou.aliyuncs.com/auth', {
        url: requestOptions.url,
      }),
    ).toThrow();
  });
});
