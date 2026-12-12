import Ocir from './Ocir.js';

function build(configuration: Record<string, unknown> = {}) {
  const ocir = new Ocir();
  ocir.configuration = configuration as never;
  return ocir;
}

function matches(url: string) {
  return build().match({ registry: { url } });
}

describe('Ocir mutation guards', () => {
  test('maskConfiguration redacts the auth field as well as the password', () => {
    const masked = build({
      login: 'tenancy/user',
      password: 'secret',
      auth: Buffer.from('tenancy/user:secret').toString('base64'),
    }).maskConfiguration();

    expect(masked).toStrictEqual({
      login: 'tenancy/user',
      password: '[REDACTED]',
      auth: '[REDACTED]',
    });
  });

  test('matches the bare ocir.io domain and nested regional subdomains', () => {
    expect(matches('ocir.io')).toBe(true);
    expect(matches('iad.ocir.io')).toBe(true);
    expect(matches('a.b.ocir.io')).toBe(true);
    expect(matches('IAD.OCIR.IO')).toBe(true);
  });

  test.each(['evilocir.io', 'my-ocir.io', 'ocir.io.example.org', 'us_east.ocir.io'])(
    'does not match %s',
    (url) => {
      expect(matches(url)).toBe(false);
    },
  );
});
