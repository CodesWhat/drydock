import {
  hasUrlCredentials,
  redactUrlCredentialsDeep,
  stripUrlCredentials,
} from './url-credentials.js';

// Test fixture credentials - not real secrets
const USERINFO_URL = 'https://ci-user:s3cr3t-pass@registry.example.com:5000/path?x=1#frag';

describe('hasUrlCredentials', () => {
  test.each([
    ['user and password', 'https://user:pass@registry.example.com', true],
    ['user only', 'https://user@registry.example.com', true],
    ['empty user with password', 'https://:pass@registry.example.com', true],
    ['uppercase scheme', 'HTTPS://user:pass@registry.example.com', true],
    ['at sign inside the password', 'https://user:p@ss@registry.example.com', true],
    ['plain url', 'https://registry.example.com', false],
    ['url with port and path', 'http://localhost:5000/v2', false],
    ['at sign only in the path', 'https://registry.example.com/path@x', false],
    ['at sign only in the query', 'https://registry.example.com?mail=a@b', false],
    ['at sign only in the fragment', 'https://registry.example.com#a@b', false],
    ['not a url', 'registry.example.com', false],
    ['empty string', '', false],
  ])('%s', (_label, value, expected) => {
    expect(hasUrlCredentials(value)).toBe(expected);
  });
});

describe('stripUrlCredentials', () => {
  test('removes userinfo and keeps the rest of the url byte for byte', () => {
    expect(stripUrlCredentials(USERINFO_URL)).toBe(
      'https://registry.example.com:5000/path?x=1#frag',
    );
  });

  test('removes userinfo that contains an at sign', () => {
    expect(stripUrlCredentials('https://user:p@ss@registry.example.com')).toBe(
      'https://registry.example.com',
    );
  });

  test('leaves urls without userinfo untouched', () => {
    expect(stripUrlCredentials('https://registry.example.com/a@b')).toBe(
      'https://registry.example.com/a@b',
    );
  });
});

describe('redactUrlCredentialsDeep', () => {
  test('strips userinfo from every nested string and keeps other values', () => {
    const input = {
      url: USERINFO_URL,
      authurl: 'https://u:p@auth.example.com',
      insecure: true,
      count: 3,
      nothing: null,
      nested: { list: ['https://a:b@one.example.com', 'plain'] },
    };

    const result = redactUrlCredentialsDeep(input) as typeof input;

    expect(result).toEqual({
      url: 'https://registry.example.com:5000/path?x=1#frag',
      authurl: 'https://auth.example.com',
      insecure: true,
      count: 3,
      nothing: null,
      nested: { list: ['https://one.example.com', 'plain'] },
    });
    expect(JSON.stringify(result)).not.toContain('s3cr3t-pass');
  });

  test('does not mutate its input', () => {
    const input = { url: USERINFO_URL };
    redactUrlCredentialsDeep(input);
    expect(input.url).toBe(USERINFO_URL);
  });

  test('returns non-object values unchanged', () => {
    expect(redactUrlCredentialsDeep(undefined)).toBeUndefined();
    expect(redactUrlCredentialsDeep(5)).toBe(5);
    expect(redactUrlCredentialsDeep(USERINFO_URL)).toBe(
      'https://registry.example.com:5000/path?x=1#frag',
    );
  });
});
