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
    ['uppercase scheme with one slash', 'HTTPS:/user:pass@registry.example', true],
    ['uppercase scheme with no slashes', 'HTTPS:user:pass@registry.example', true],
    ['mixed-case scheme with a port and no slashes', 'HtTp:user:pass@registry.example:5000', true],
    ['backslashes after the scheme', 'https:\\\\user:pass@registry.example', true],
    ['scheme-less user and password', 'alice:s3cret@registry.example.com:5000', true],
    ['scheme-less user and password without a port', 'alice:s3cret@registry.example.com', true],
    ['scheme-less user and password with a path', 'alice:s3cret@registry.example.com/v2', true],
    ['scheme-less user only', 'alice@registry.example.com:5000', true],
    ['scheme-less with an at sign inside the password', 'alice:p@ss@registry.example.com', true],
    ['scheme-less with leading whitespace', ' alice:s3cret@registry.example.com', true],
    ['scheme-less host and port', 'registry.example.com:5000', false],
    ['scheme-less host with an at sign only in the path', 'registry.example.com:5000/a@b', false],
    ['plain url', 'https://registry.example.com', false],
    ['url with port and path', 'http://localhost:5000/v2', false],
    ['at sign only in the path', 'https://registry.example.com/path@x', false],
    ['at sign only in the query', 'https://registry.example.com?mail=a@b', false],
    ['at sign only in the fragment', 'https://registry.example.com#a@b', false],
    ['at sign only in the path of a slashless url', 'HTTPS:registry.example/a@b', false],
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

  test.each([
    ['one slash', 'HTTPS:/user:pass@registry.example/v2?x=1', 'HTTPS:/registry.example/v2?x=1'],
    ['no slashes', 'HTTPS:user:pass@registry.example', 'HTTPS:registry.example'],
    [
      'no slashes with a port',
      'HTTP:user:pass@registry.example:5000',
      'HTTP:registry.example:5000',
    ],
    ['backslashes', 'https:\\\\user:pass@registry.example', 'https:\\\\registry.example'],
  ])(
    'removes userinfo from a slashless or malformed scheme separator: %s',
    (_label, input, expected) => {
      const result = stripUrlCredentials(input);
      expect(result).toBe(expected);
      expect(result).not.toContain('pass');
    },
  );

  test('clears userinfo the parser sees but the textual form misses', () => {
    expect(stripUrlCredentials(' https://user:pass@registry.example/v2')).toBe(
      'https://registry.example/v2',
    );
  });

  test('keeps the rest of an indented url byte for byte when clearing its userinfo', () => {
    expect(stripUrlCredentials(' https://user:pass@registry.example')).toBe(
      'https://registry.example',
    );
  });

  test('leaves non-http opaque values with an at sign untouched', () => {
    expect(stripUrlCredentials('mailto:ops@example.com')).toBe('mailto:ops@example.com');
  });

  test('strips userinfo from a value the URL parser rejects', () => {
    expect(stripUrlCredentials('https://user:pass@bad host/x')).toBe('https://bad host/x');
  });

  test.each([
    ['user and password', 'alice:s3cret@registry.example.com:5000', 'registry.example.com:5000'],
    ['user only', 'alice@registry.example.com', 'registry.example.com'],
    ['at sign in the password', 'alice:p@ss@registry.example.com/v2', 'registry.example.com/v2'],
    ['leading whitespace', ' alice:s3cret@registry.example.com', ' registry.example.com'],
  ])('removes scheme-less userinfo: %s', (_label, input, expected) => {
    const result = stripUrlCredentials(input);
    expect(result).toBe(expected);
    expect(result).not.toContain('alice');
    expect(result).not.toContain('s3cret');
  });

  test('leaves scheme-less urls without userinfo untouched', () => {
    expect(stripUrlCredentials('registry.example.com:5000/a@b')).toBe(
      'registry.example.com:5000/a@b',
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

  test('strips slashless uppercase-scheme userinfo from nested strings', () => {
    expect(
      redactUrlCredentialsDeep({
        authurl: 'HTTPS:user:pass@gitlab.example.com',
        list: ['HTTP:/u:p@a.example'],
      }),
    ).toEqual({ authurl: 'HTTPS:gitlab.example.com', list: ['HTTP:/a.example'] });
  });

  test('strips scheme-less userinfo from nested strings', () => {
    expect(
      redactUrlCredentialsDeep({
        url: 'alice:s3cret@registry.example.com:5000',
        list: ['bob:hunter2@auth.example.com'],
      }),
    ).toEqual({ url: 'registry.example.com:5000', list: ['auth.example.com'] });
  });

  test('keeps an email address in a non-URL option such as a service account clientemail', () => {
    expect(
      redactUrlCredentialsDeep({
        clientemail: 'gcr@drydock-test.iam.gserviceaccount.com',
        admins: ['ops@example.com'],
      }),
    ).toEqual({
      clientemail: 'gcr@drydock-test.iam.gserviceaccount.com',
      admins: ['ops@example.com'],
    });
  });

  test('still strips a bare user@host under an option that holds a URL or host', () => {
    expect(
      redactUrlCredentialsDeep({
        url: 'bob@registry.example.com',
        host: 'bob@registry.example.com',
      }),
    ).toEqual({ url: 'registry.example.com', host: 'registry.example.com' });
  });

  test('does not mutate its input', () => {
    const input = { url: USERINFO_URL };
    redactUrlCredentialsDeep(input);
    expect(input.url).toBe(USERINFO_URL);
  });

  test('returns non-object values unchanged', () => {
    expect(redactUrlCredentialsDeep(undefined)).toBeUndefined();
    expect(redactUrlCredentialsDeep(5)).toBe(5);
    expect(redactUrlCredentialsDeep('ops@example.com')).toBe('ops@example.com');
    expect(redactUrlCredentialsDeep(USERINFO_URL)).toBe(
      'https://registry.example.com:5000/path?x=1#frag',
    );
  });
});

describe('protocol-relative userinfo', () => {
  const secret = ['p', 'w'].join('');
  test.each([
    [`//u:${secret}@host/x`, '//host/x'],
    [`///u:${secret}@h`, '///h'],
    [` \t//u:${secret}@h`, ' \t//h'],
    [`\\\\u:${secret}@h/x`, '\\\\h/x'],
  ])('strips userinfo from %j', (input, expected) => {
    expect(hasUrlCredentials(input)).toBe(true);
    expect(stripUrlCredentials(input)).toBe(expected);
    expect(hasUrlCredentials(stripUrlCredentials(input))).toBe(false);
  });

  test('leaves a slash-led path with an @ alone', () => {
    expect(stripUrlCredentials('/path/a@b')).toBe('/path/a@b');
  });

  test('strips userinfo from an indented URL whose host the URL parser rejects', () => {
    const stripped = stripUrlCredentials('\n  http:a:secret99@094');
    expect(stripped).not.toContain('secret99');
    expect(hasUrlCredentials(stripped)).toBe(false);
  });

  test('clears userinfo on the parsed URL when a tab inside the scheme hides it from the textual form', () => {
    const stripped = stripUrlCredentials('ht\ttp://user:secret99@registry.example/v2');
    expect(stripped).not.toContain('secret99');
    expect(hasUrlCredentials(stripped)).toBe(false);
  });
});
