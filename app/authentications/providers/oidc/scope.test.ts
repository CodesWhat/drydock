import { DEFAULT_OIDC_SCOPE, parseOidcScope, splitOidcScope } from './scope.js';

describe('oidc scope', () => {
  test('the default is openid email profile', () => {
    expect(DEFAULT_OIDC_SCOPE).toBe('openid email profile');
  });

  test('splits on any whitespace and drops empties', () => {
    expect(splitOidcScope('  a \t b\n')).toEqual(['a', 'b']);
  });

  test('prepends openid, de-duplicates and keeps order', () => {
    expect(parseOidcScope('email groups email')).toEqual({ scope: 'openid email groups' });
  });

  test('rejects an empty value and bad tokens', () => {
    expect(parseOidcScope('  ')).toEqual({ error: expect.stringContaining('at least one') });
    expect(parseOidcScope('openid a"b')).toEqual({ error: expect.stringContaining('scope-token') });
  });

  test('allows exactly 20 tokens with openid and rejects 21', () => {
    const nineteen = Array.from({ length: 19 }, (_, i) => `s${i}`).join(' ');
    expect(parseOidcScope(`openid ${nineteen}`)).toEqual({ scope: `openid ${nineteen}` });
    expect(parseOidcScope(`openid ${nineteen} extra`)).toEqual({ error: expect.any(String) });
  });
});
