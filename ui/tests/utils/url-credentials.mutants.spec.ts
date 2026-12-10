import { redactUrlCredentialsDeep } from '@/utils/url-credentials';

// Fixture credentials are assembled at runtime so no literal secret sits in the source.
const USER = ['ci', 'user'].join('-');
const PASS = ['fixture', 'pass', '1'].join('-');

function redact(value: string): string {
  return redactUrlCredentialsDeep(value);
}

describe('redactUrlCredentialsDeep mutation guards', () => {
  it('strips a username with no password', () => {
    expect(redact(`https://${USER}@registry.example/v2`)).toBe('https://registry.example/v2');
  });

  it('strips a password with no username', () => {
    expect(redact(`https://:${PASS}@registry.example/v2`)).toBe('https://registry.example/v2');
  });

  it('strips a password with no username from a scheme-less value', () => {
    expect(redact(`:${PASS}@registry.example.com`)).toBe('registry.example.com');
  });

  it('keeps a value whose userinfo is empty', () => {
    expect(redact('@registry.example.com')).toBe('@registry.example.com');
    expect(redact('https://@registry.example.com/v2')).toBe('https://@registry.example.com/v2');
  });

  it('keeps an http value whose userinfo is empty', () => {
    expect(redact('http:@registry.example.com')).toBe('http:@registry.example.com');
  });

  it('keeps leading whitespace before an empty userinfo', () => {
    expect(redact(' @registry.example.com')).toBe(' @registry.example.com');
  });

  it('only treats an at sign in the authority as userinfo when the value does not parse', () => {
    expect(redact('bad host/a@b')).toBe('bad host/a@b');
  });

  it('strips scheme-less userinfo even when a later query carries an http scheme', () => {
    const value = `${USER}:${PASS}@registry.example/path?next=https://other.example`;
    const result = redact(value);
    expect(result).not.toContain(USER);
    expect(result).not.toContain(PASS);
    expect(result).toBe('registry.example/path?next=https://other.example');
  });

  it('strips scheme-less userinfo when the value carries a mailto marker later on', () => {
    const result = redact(`${USER}:${PASS}@registry.example/?r=mailto:ops`);
    expect(result).not.toContain(PASS);
  });

  it('strips percent-encoded userinfo', () => {
    const result = redact(`https://${USER}%40x:${PASS}%3Aq@registry.example/v2`);
    expect(result).toBe('https://registry.example/v2');
  });

  it('strips userinfo behind a backslash scheme separator', () => {
    const result = redact(`https:\\\\${USER}:${PASS}@registry.example\\v2`);
    expect(result).not.toContain(USER);
    expect(result).not.toContain(PASS);
  });

  it('strips userinfo split by tabs and newlines the parser discards', () => {
    const result = redact(`https://${USER}\t:${PASS}\n@registry.example/v2`);
    expect(result).not.toContain(USER);
    expect(result).not.toContain(PASS);
  });

  it('strips userinfo from an upper-case scheme', () => {
    expect(redact(`HTTPS://${USER}:${PASS}@registry.example`)).toBe('HTTPS://registry.example');
  });

  it('strips userinfo from every string in nested arrays and objects', () => {
    const input = {
      a: [`https://${USER}:${PASS}@one.example`, { b: `http://${USER}@two.example` }],
    };
    expect(redactUrlCredentialsDeep(input)).toEqual({
      a: ['https://one.example', { b: 'http://two.example' }],
    });
  });
});

describe('protocol-relative userinfo', () => {
  const pw = ['p', 'w'].join('');
  it.each([
    [`//u:${pw}@host/x`, '//host/x'],
    [`///u:${pw}@h`, '///h'],
    [` \t//u:${pw}@h`, ' \t//h'],
  ])('strips userinfo from %j', (input, expected) => {
    expect(redactUrlCredentialsDeep(input)).toBe(expected);
  });
});
