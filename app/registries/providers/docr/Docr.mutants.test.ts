import Docr from './Docr.js';

function makeDocr(configuration: Record<string, unknown>) {
  const docr = new Docr();
  docr.configuration = { ...configuration } as never;
  docr.init();
  return docr.configuration as Record<string, unknown>;
}

describe('Docr init', () => {
  test('always pins the DigitalOcean registry url', () => {
    expect(makeDocr({ url: 'https://elsewhere.example' }).url).toBe(
      'https://registry.digitalocean.com',
    );
  });

  test('keeps an existing password when no token is given', () => {
    expect(makeDocr({ password: 'plain-password' }).password).toBe('plain-password');
  });

  test('a token replaces the password', () => {
    expect(makeDocr({ token: 'the-token', password: 'old-password' }).password).toBe('the-token');
  });

  test('defaults the login to doctl for password auth', () => {
    expect(makeDocr({ password: 'plain-password' }).login).toBe('doctl');
  });

  test('defaults the login to doctl for token auth', () => {
    expect(makeDocr({ token: 'the-token' }).login).toBe('doctl');
  });

  test('keeps an explicit login', () => {
    expect(makeDocr({ password: 'plain-password', login: 'someone' }).login).toBe('someone');
  });

  test('does not invent a login without a password', () => {
    expect(makeDocr({}).login).toBeUndefined();
  });

  test('does not invent a login when only auth is set', () => {
    expect(makeDocr({ auth: 'ZG9jdGw6c2VjcmV0' }).login).toBeUndefined();
  });

  test('does not default the login when auth is set alongside a password', () => {
    expect(
      makeDocr({ auth: 'ZG9jdGw6c2VjcmV0', password: 'plain-password' }).login,
    ).toBeUndefined();
  });
});

describe('Docr maskConfiguration', () => {
  test('masks password, token and auth and leaves other fields alone', () => {
    const docr = new Docr();
    docr.configuration = {
      url: 'https://registry.digitalocean.com',
      login: 'doctl',
      password: 'p-value',
      token: 't-value',
      auth: 'YQ==',
    } as never;
    expect(docr.maskConfiguration()).toEqual({
      url: 'https://registry.digitalocean.com',
      login: 'doctl',
      password: '[REDACTED]',
      token: '[REDACTED]',
      auth: '[REDACTED]',
    });
  });
});
