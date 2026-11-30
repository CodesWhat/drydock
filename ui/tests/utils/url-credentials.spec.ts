import { redactUrlCredentialsDeep } from '@/utils/url-credentials';

describe('redactUrlCredentialsDeep', () => {
  // Test fixture credentials - not real secrets
  it('strips userinfo from nested strings and keeps the rest of the url', () => {
    const input = {
      url: 'https://ci-user:s3cr3t-pass@registry.example.com:5000/path?x=1#frag',
      list: ['https://u:p@one.example.com', 'plain', 3, null, true],
      nested: { authurl: 'https://:only-pass@auth.example.com' },
    };

    expect(redactUrlCredentialsDeep(input)).toEqual({
      url: 'https://registry.example.com:5000/path?x=1#frag',
      list: ['https://one.example.com', 'plain', 3, null, true],
      nested: { authurl: 'https://auth.example.com' },
    });
  });

  it('keeps an at sign that is not part of userinfo', () => {
    expect(redactUrlCredentialsDeep('https://registry.example.com/a@b')).toBe(
      'https://registry.example.com/a@b',
    );
  });

  it('strips userinfo that contains an at sign', () => {
    expect(redactUrlCredentialsDeep('https://user:p@ss@registry.example.com')).toBe(
      'https://registry.example.com',
    );
  });

  it('does not mutate its input', () => {
    const input = { url: 'https://u:p@registry.example.com' };
    redactUrlCredentialsDeep(input);
    expect(input.url).toBe('https://u:p@registry.example.com');
  });

  it('returns primitives and undefined unchanged', () => {
    expect(redactUrlCredentialsDeep(undefined)).toBeUndefined();
    expect(redactUrlCredentialsDeep(7)).toBe(7);
  });
});
