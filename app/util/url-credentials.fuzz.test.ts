import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { redactUrlCredentialsDeep as uiRedactUrlCredentialsDeep } from '../../ui/src/utils/url-credentials.js';
import {
  hasUrlCredentials,
  redactUrlCredentialsDeep,
  stripUrlCredentials,
} from './url-credentials.js';

const secretChar = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(...'abcdefghijXYZ0123456789-_.~!$&*+=;%:') },
  { weight: 1, arbitrary: fc.constantFrom('é', '日', '😀', 'ß') },
);
const userArb = fc
  .array(secretChar, { minLength: 1, maxLength: 12 })
  .map((chars) => chars.join('').replaceAll(':', 'c'));
const passwordArb = fc.array(secretChar, { minLength: 6, maxLength: 20 }).map((c) => c.join(''));

const alnum = fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789');
const wordArb = fc.array(alnum, { minLength: 1, maxLength: 8 }).map((c) => c.join(''));

const randomSchemeArb = fc
  .tuple(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'), fc.array(alnum, { maxLength: 6 }))
  .map(([head, rest]) => `${head}${rest.join('')}:`);
const slashesArb = fc
  .array(fc.constantFrom('/', '\\'), { maxLength: 3 })
  .map((chars) => chars.join(''));
// Special schemes (and no scheme, which the registry init turns into https) take any run of
// slashes before the authority. A random non-special scheme only has an authority after `//`;
// with one slash or none the userinfo-looking text is a path, so it isn't a credential.
const prefixArb = fc.oneof(
  fc
    .tuple(fc.constantFrom('http:', 'https:', ''), slashesArb)
    .map(([scheme, slashes]) => `${scheme}${slashes}`),
  randomSchemeArb.map((scheme) => `${scheme}//`),
);
const leadingWhitespaceArb = fc.constantFrom('', '', ' ', '\t', '\n  ');

interface Parts {
  password: string;
  rest: string;
  url: string;
}

const urlPartsArb: fc.Arbitrary<Parts> = fc
  .record({
    ws: leadingWhitespaceArb,
    prefix: prefixArb,
    user: userArb,
    password: passwordArb,
    host: wordArb,
    port: fc.option(fc.nat({ max: 65535 }), { nil: undefined }),
    path: fc.option(wordArb, { nil: undefined }),
    query: fc.option(wordArb, { nil: undefined }),
    fragment: fc.option(wordArb, { nil: undefined }),
  })
  .map((p) => {
    const rest = [
      p.host,
      p.port === undefined ? '' : `:${p.port}`,
      p.path === undefined ? '' : `/${p.path}`,
      p.query === undefined ? '' : `?${p.query}`,
      p.fragment === undefined ? '' : `#${p.fragment}`,
    ].join('');
    return {
      password: p.password,
      rest,
      url: `${p.ws}${p.prefix}${p.user}:${p.password}@${rest}`,
    };
  });

const anyString = fc.string({ unit: 'binary', maxLength: 200 });

type Json = string | Json[] | { [key: string]: Json };

function nestedArb(leaf: fc.Arbitrary<string>): fc.Arbitrary<Json> {
  return fc.letrec<{ node: Json }>((tie) => ({
    node: fc.oneof(
      { depthSize: 'small', maxDepth: 3 },
      leaf,
      fc.array(tie('node'), { maxLength: 3 }),
      fc.dictionary(wordArb, tie('node'), { maxKeys: 3 }),
    ),
  })).node;
}

describe('util/url-credentials fuzz tests', () => {
  fcTest.prop([urlPartsArb])('stripUrlCredentials leaves no userinfo behind', ({ url }) => {
    expect(hasUrlCredentials(stripUrlCredentials(url))).toBe(false);
  });

  fcTest.prop([urlPartsArb])(
    'stripUrlCredentials removes the generated password',
    ({ password, rest, url }) => {
      fc.pre(!rest.includes(password));
      expect(stripUrlCredentials(url)).not.toContain(password);
    },
  );

  fcTest.prop([anyString])('stripUrlCredentials is idempotent', (value) => {
    const once = stripUrlCredentials(value);
    expect(stripUrlCredentials(once)).toBe(once);
  });

  fcTest.prop([urlPartsArb.map((p) => p.url)])(
    'stripUrlCredentials is idempotent on URLs',
    (value) => {
      const once = stripUrlCredentials(value);
      expect(stripUrlCredentials(once)).toBe(once);
    },
  );

  fcTest.prop([anyString])('never throws for arbitrary strings', (value) => {
    expect(() => hasUrlCredentials(value)).not.toThrow();
    expect(() => stripUrlCredentials(value)).not.toThrow();
    expect(() => redactUrlCredentialsDeep(value)).not.toThrow();
  });

  fcTest.prop([anyString.map((value) => value.replaceAll('@', ''))])(
    'a string with no @ comes back unchanged',
    (value) => {
      expect(stripUrlCredentials(value)).toBe(value);
    },
  );

  fcTest.prop([
    fc
      .array(urlPartsArb, { minLength: 1, maxLength: 6 })
      .chain((parts) =>
        nestedArb(fc.constantFrom(...parts.map((p) => p.url))).map(
          (tree) => [parts, tree] as const,
        ),
      ),
  ])('redactUrlCredentialsDeep leaves no password in nested output', ([parts, tree]) => {
    const input = [tree, ...parts.map((p) => p.url)];
    const output = JSON.stringify(redactUrlCredentialsDeep(input));
    for (const part of parts) {
      if (!part.rest.includes(part.password)) {
        expect(output).not.toContain(part.password);
      }
    }
  });

  // The UI keeps its own copy of the stripper for its last-known cache. On a plain string it
  // has to agree with the server.
  fcTest.prop([
    fc.oneof(
      anyString,
      urlPartsArb.map((p) => p.url),
    ),
  ])('the UI copy gives the same result as the app on a plain string', (value) => {
    expect(uiRedactUrlCredentialsDeep(value)).toBe(stripUrlCredentials(value));
  });
});
