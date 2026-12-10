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

  it.each([
    ['HTTPS:/user:pass@registry.example/v2', 'HTTPS:/registry.example/v2'],
    ['HTTPS:user:pass@registry.example', 'HTTPS:registry.example'],
    ['HtTp:user:pass@registry.example:5000', 'HtTp:registry.example:5000'],
  ])('strips userinfo from a slashless scheme separator: %s', (input, expected) => {
    expect(redactUrlCredentialsDeep(input)).toBe(expected);
    expect(redactUrlCredentialsDeep({ authurl: input })).toEqual({ authurl: expected });
  });

  it.each([
    ['alice:s3cret@registry.example.com:5000', 'registry.example.com:5000'],
    ['alice@registry.example.com', 'registry.example.com'],
    ['alice:p@ss@registry.example.com/v2', 'registry.example.com/v2'],
    [' alice:s3cret@registry.example.com', ' registry.example.com'],
  ])('strips scheme-less userinfo: %s', (input, expected) => {
    expect(redactUrlCredentialsDeep(input)).toBe(expected);
    expect(redactUrlCredentialsDeep({ url: input })).toEqual({ url: expected });
  });

  it('strips scheme-less userinfo even when the https-prefixed form is not a parseable url', () => {
    expect(redactUrlCredentialsDeep('alice:s3cret@[bad-host')).toBe('[bad-host');
  });

  it('keeps a scheme-less url whose at sign is only in the path', () => {
    expect(redactUrlCredentialsDeep('registry.example.com:5000/a@b')).toBe(
      'registry.example.com:5000/a@b',
    );
  });

  it('keeps a slashless url whose at sign is only in the path', () => {
    expect(redactUrlCredentialsDeep('HTTPS:registry.example/a@b')).toBe(
      'HTTPS:registry.example/a@b',
    );
  });

  it('clears userinfo the parser sees but the textual form misses', () => {
    expect(redactUrlCredentialsDeep(' https://user:pass@registry.example/v2')).toBe(
      'https://registry.example/v2',
    );
  });

  it('leaves opaque values with an at sign untouched', () => {
    expect(redactUrlCredentialsDeep('mailto:ops@example.com')).toBe('mailto:ops@example.com');
  });

  it('strips userinfo from a value the URL parser rejects', () => {
    expect(redactUrlCredentialsDeep('https://user:pass@bad host/x')).toBe('https://bad host/x');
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

describe('redactUrlCredentialsDeep fallbacks', () => {
  const pw = ['secret', '99'].join('');

  it('strips userinfo from an indented URL whose host the URL parser rejects', () => {
    const out = redactUrlCredentialsDeep(`\n  http:a:${pw}@094`);
    expect(out).not.toContain(pw);
  });

  it('clears userinfo on the parsed URL when a tab inside the scheme hides it from the textual form', () => {
    const out = redactUrlCredentialsDeep(`ht\ttp://user:${pw}@registry.example/v2`);
    expect(out).not.toContain(pw);
    expect(out).toBe('http://registry.example/v2');
  });
});
