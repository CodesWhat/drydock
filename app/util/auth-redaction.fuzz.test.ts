import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { scrubAuthorizationHeaderValues } from './auth-redaction.js';

const token68Char = fc.constantFrom(
  ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~+/',
);
const secretArb = fc
  .array(token68Char, { minLength: 8, maxLength: 40 })
  .map((chars) => `${chars.join('')}=`.replace(/\/+=$/, '='));
const quotedSecretArb = fc
  .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789,;:=+/ '), {
    minLength: 8,
    maxLength: 40,
  })
  .map((chars) => chars.join('').trim())
  .filter((value) => value.length >= 8);

const schemeArb = fc.oneof(
  fc.constantFrom('Basic', 'Bearer', 'Digest', 'AWS4-HMAC-SHA256'),
  fc
    .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'), { minLength: 3, maxLength: 8 })
    .map((chars) => chars.join('')),
);
const caseArb = fc.array(fc.boolean(), { minLength: 40, maxLength: 40 });
function recase(text: string, flags: boolean[]): string {
  return [...text]
    .map((char, i) => (flags[i % flags.length] ? char.toUpperCase() : char.toLowerCase()))
    .join('');
}
const spaceArb = fc.constantFrom(' ', '  ', '\t', ' \t ');
const sepArb = fc.constantFrom(':', '=', ' : ', ': ', ' = ');
// Escapes only quotes and backslashes, so a generated tab stays a real tab instead of becoming
// the two characters `\t`.
function quote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

const surroundArb = fc.constantFrom(
  (name: string, sep: string, value: string) => `GET /v2/ failed ${name}${sep}${value}`,
  (name: string, _sep: string, value: string) => `{"headers":{"${name}":${quote(value)}}}`,
  (name: string, sep: string, value: string) => quote(`${name}${sep}${value}`),
  (name: string, sep: string, value: string) => `before\n${name}${sep}${value}\nafter`,
  (name: string, sep: string, value: string) => `${name}${sep}${value}`,
);

// Basic and Bearer carry a token68. The other schemes carry comma separated parameters, so
// their secret also comes in the quoted-string form.
const lineArb = fc
  .record({
    scheme: schemeArb,
    token: secretArb,
    quotedSecret: quotedSecretArb,
    quoted: fc.boolean(),
    flags: caseArb,
    gap: spaceArb,
    sep: sepArb,
    wrap: surroundArb,
  })
  .map((p) => {
    const isTokenScheme = /^(basic|bearer)$/i.test(p.scheme);
    const useQuoted = p.quoted && !isTokenScheme;
    const secret = useQuoted ? p.quotedSecret : p.token;
    const params = useQuoted ? `response="${secret}"` : secret;
    const value = `${recase(p.scheme, p.flags)}${p.gap}${params}`;
    return { secret, text: p.wrap(recase('authorization', p.flags), p.sep, value) };
  });

const anyString = fc.string({ unit: 'binary', maxLength: 300 });

function elapsed(input: string): number {
  const start = performance.now();
  scrubAuthorizationHeaderValues(input);
  return performance.now() - start;
}

describe('util/auth-redaction fuzz tests', () => {
  fcTest.prop([lineArb])(
    'the generated secret does not survive an Authorization line',
    ({ secret, text }) => {
      expect(scrubAuthorizationHeaderValues(text)).not.toContain(secret);
    },
  );

  fcTest.prop([anyString])('never throws', (value) => {
    expect(() => scrubAuthorizationHeaderValues(value)).not.toThrow();
  });

  fcTest.prop([anyString])('is idempotent on arbitrary strings', (value) => {
    const once = scrubAuthorizationHeaderValues(value);
    expect(scrubAuthorizationHeaderValues(once)).toBe(once);
  });

  fcTest.prop([lineArb])('is idempotent on Authorization lines', ({ text }) => {
    const once = scrubAuthorizationHeaderValues(text);
    expect(scrubAuthorizationHeaderValues(once)).toBe(once);
  });

  const adversarial: Array<[string, string]> = [
    ['authorization: ', 'authorization: '.repeat(Math.ceil(20000 / 15))],
    ['password=', 'password='.repeat(Math.ceil(20000 / 9))],
    ['Authorization: Bearer ', 'Authorization: Bearer '.repeat(Math.ceil(20000 / 22))],
    ['whitespace run', `authorization: ${' '.repeat(20000)}`],
    ['dash run', `token=${'a-'.repeat(10000)}`],
    ['quote run', `authorization: "${'\\"'.repeat(10000)}`],
    ['userinfo run', `https://${'a:'.repeat(10000)}`],
  ];
  it.each(adversarial)('stays fast on a 20k-char input of repeated %s', (_name, input) => {
    expect(input.length).toBeGreaterThanOrEqual(20000);
    expect(elapsed(input)).toBeLessThan(200);
  });
});
