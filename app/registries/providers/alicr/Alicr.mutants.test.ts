import Alicr from './Alicr.js';

vi.mock('axios');

function createAlicr(configuration: Record<string, unknown> = {}) {
  const alicr = new Alicr();
  alicr.configuration = { login: 'drydock', password: 'secret-value', ...configuration };
  return alicr;
}

const requestOptions = { url: 'https://registry.example.test/v2/ns/repo/tags/list' };

function realmAccepted(realm: string): boolean {
  try {
    (createAlicr() as any).validateAuthUrlHost(realm, requestOptions);
    return true;
  } catch {
    return false;
  }
}

function matches(url: string): boolean {
  return Boolean(createAlicr().match({ registry: { url } }));
}

describe('Alicr maskConfiguration mutants', () => {
  test('masks the auth field as well as the password', () => {
    const masked = createAlicr({ auth: 'dXNlcjpwYXNz' }).maskConfiguration() as Record<
      string,
      unknown
    >;
    expect(masked.password).toBe('[REDACTED]');
    expect(masked.auth).toBe('[REDACTED]');
    expect(masked.login).toBe('drydock');
  });
});

describe('Alicr match mutants', () => {
  test.each([
    'registry.cn-hangzhou.aliyuncs.com',
    'registry-intl.ap-southeast-1.aliyuncs.com',
    'REGISTRY.CN-HANGZHOU.ALIYUNCS.COM',
    'cr.aliyuncs.com',
    'crpi-abc123.cn-hangzhou.personal.cr.aliyuncs.com',
    'a.b.cr.aliyuncs.com',
    'cr.aliyuncs.com.cn',
    'foo.cr.aliyuncs.com.cn',
    'FOO.CR.ALIYUNCS.COM',
  ])('matches %s', (host) => {
    expect(matches(host)).toBe(true);
  });

  test.each([
    'myregistry.cn-hangzhou.aliyuncs.com',
    'registry.cn-hangzhou.aliyuncs.com.evil.example',
    'registry.cn.hangzhou.aliyuncs.com',
    'registryxcn-hangzhou.aliyuncs.com',
    'registry.cn-hangzhouxaliyuncs.com',
    'registry.cn-hangzhou.aliyuncsxcom',
    'registry-intl-intl.cn-hangzhou.aliyuncs.com',
    'evilcr.aliyuncs.com',
    'cr.aliyuncs.com.evil.example',
    'cr.aliyuncs.com.cn.evil.example',
    'cr.aliyuncs.comx',
    'crxaliyuncs.com',
    'cr.aliyuncsxcom',
    'cr.aliyuncs.cn',
    'ghcr.io',
  ])('does not match %s', (host) => {
    expect(matches(host)).toBe(false);
  });
});

describe('Alicr auth realm trust mutants', () => {
  test.each([
    'https://dockerauth.cn-hangzhou.aliyuncs.com/auth',
    'https://dockerauth-intl.ap-southeast-1.aliyuncs.com/auth',
    'https://dockerauth-vpc.cn-hangzhou.aliyuncs.com/auth',
    'https://dockerauth-intl-vpc.ap-southeast-1.aliyuncs.com/auth',
    'https://DOCKERAUTH.CN-HANGZHOU.ALIYUNCS.COM/auth',
    'https://cr.aliyuncs.com/token',
    'https://crpi-abc123.cn-hangzhou.personal.cr.aliyuncs.com/v2/token',
    'https://a.b.cr.aliyuncs.com/token',
    'https://cr.aliyuncs.com.cn/token',
    'https://foo.cr.aliyuncs.com.cn/token',
  ])('trusts %s', (realm) => {
    expect(realmAccepted(realm)).toBe(true);
  });

  test.each([
    'https://xdockerauth.cn-hangzhou.aliyuncs.com/auth',
    'https://dockerauth.cn-hangzhou.aliyuncs.com.evil.example/auth',
    'https://dockerauth.cn.hangzhou.aliyuncs.com/auth',
    'https://dockerauthxcn-hangzhou.aliyuncs.com/auth',
    'https://dockerauth.cn-hangzhouxaliyuncs.com/auth',
    'https://dockerauth.cn-hangzhou.aliyuncsxcom/auth',
    'https://dockerauth-intl-intl.cn-hangzhou.aliyuncs.com/auth',
    'https://dockerauth-vpc-vpc.cn-hangzhou.aliyuncs.com/auth',
    'https://dockerauth.aliyuncs.com/auth',
    'https://evilcr.aliyuncs.com/token',
    'https://cr.aliyuncs.com.evil.example/token',
    'https://cr.aliyuncs.com.cn.evil.example/token',
    'https://cr.aliyuncs.comx/token',
    'https://crxaliyuncs.com/token',
    'https://cr.aliyuncsxcom/token',
    'https://cr.aliyuncs.cn/token',
    'https://evil.example/cr.aliyuncs.com',
  ])('does not trust %s', (realm) => {
    expect(realmAccepted(realm)).toBe(false);
  });

  test('never trusts a plaintext realm even on an Alibaba host', () => {
    expect(realmAccepted('http://cr.aliyuncs.com/token')).toBe(false);
    expect(realmAccepted('ftp://dockerauth.cn-hangzhou.aliyuncs.com/auth')).toBe(false);
  });
});
