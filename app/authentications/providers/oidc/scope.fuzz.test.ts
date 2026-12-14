import { fc, test as fcTest } from '@fast-check/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as configuration from '../../../configuration/index.js';

vi.mock('../../../store/totp.js', () => ({
  getSubjectVersion: vi.fn(() => 0),
  getFactorBySubject: vi.fn(() => undefined),
  hasEnrolledUsername: vi.fn(() => false),
}));

vi.mock('../../../prometheus/auth.js', () => ({
  recordAuthLogin: vi.fn(),
  observeAuthLoginDuration: vi.fn(),
}));

import Oidc from './Oidc.js';
import { DEFAULT_OIDC_SCOPE, parseOidcScope, splitOidcScope } from './scope.js';

/** RFC 6749 section 3.3 scope-token, restated here so the oracle doesn't share the code under test. */
const RFC_6749_SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const MAX_TOKENS = 20;

const validToken = fc.stringMatching(/^[\x21\x23-\x5B\x5D-\x7E]{1,12}$/);
const scopeWord = fc.oneof(
  { weight: 3, arbitrary: validToken },
  {
    weight: 2,
    arbitrary: fc.constantFrom('openid', 'email', 'profile', 'groups', 'offline_access'),
  },
  { weight: 1, arbitrary: fc.constantFrom('a"b', 'a\\b', 'café', 'a\u0000b', '\u007f', ' x') },
);
const separator = fc.constantFrom(' ', '  ', '\t', '\n', '\r\n', ' ', ' ', '﻿', ' \t ');
const scopeValue = fc
  .tuple(
    fc.array(separator, { maxLength: 1 }),
    fc.array(fc.tuple(scopeWord, separator), { maxLength: 26 }),
  )
  .map(
    ([lead, words]) => `${lead.join('')}${words.map(([word, sep]) => `${word}${sep}`).join('')}`,
  );

function oracle(value: string): { scope: string } | { error: true } {
  const tokens = [...new Set(value.split(/\s+/).filter((token) => token !== ''))];
  if (tokens.length === 0 || tokens.some((token) => !RFC_6749_SCOPE_TOKEN.test(token))) {
    return { error: true };
  }
  const withOpenid = tokens.includes('openid') ? tokens : ['openid', ...tokens];
  return withOpenid.length > MAX_TOKENS ? { error: true } : { scope: withOpenid.join(' ') };
}

describe('oidc scope fuzz tests', () => {
  it('normalizes the default scope unchanged', () => {
    expect(parseOidcScope(DEFAULT_OIDC_SCOPE)).toEqual({ scope: DEFAULT_OIDC_SCOPE });
  });

  fcTest.prop([fc.string({ maxLength: 300 })])(
    'parseOidcScope never throws and returns exactly one of scope or error',
    (value) => {
      const result = parseOidcScope(value);
      expect(Object.keys(result)).toHaveLength(1);
      if ('scope' in result) {
        expect(typeof result.scope).toBe('string');
      } else {
        expect(result.error.length).toBeGreaterThan(0);
      }
    },
  );

  fcTest.prop([fc.oneof(fc.string({ unit: 'binary', maxLength: 200 }), scopeValue)], {
    numRuns: 300,
  })('accepted scopes are openid-bearing, duplicate-free, at most 20 RFC 6749 tokens', (value) => {
    const result = parseOidcScope(value);
    fc.pre('scope' in result);
    const tokens = (result as { scope: string }).scope.split(' ');
    expect(tokens).toContain('openid');
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(tokens.length).toBeLessThanOrEqual(MAX_TOKENS);
    for (const token of tokens) {
      expect(token).toMatch(RFC_6749_SCOPE_TOKEN);
    }
    // openid leads when the user left it out.
    if (!splitOidcScope(value).includes('openid')) {
      expect(tokens[0]).toBe('openid');
    }
    // Every input token survives in order.
    const inputTokens = [...new Set(splitOidcScope(value))];
    expect(tokens.filter((token) => inputTokens.includes(token))).toEqual(inputTokens);
  });

  fcTest.prop([scopeValue], { numRuns: 300 })(
    'parseOidcScope accepts and rejects exactly what the RFC 6749 oracle does',
    (value) => {
      const result = parseOidcScope(value);
      const expected = oracle(value);
      if ('scope' in expected) {
        expect(result).toEqual(expected);
      } else {
        expect('error' in result).toBe(true);
      }
    },
  );

  fcTest.prop([fc.array(validToken, { minLength: 1, maxLength: 30 })])(
    'the 20-token limit counts a prepended openid',
    (tokens) => {
      const unique = [...new Set(tokens)];
      const result = parseOidcScope(unique.join(' '));
      const total = unique.includes('openid') ? unique.length : unique.length + 1;
      expect('scope' in result).toBe(total <= MAX_TOKENS);
    },
  );

  fcTest.prop([fc.array(validToken, { minLength: 1, maxLength: 19 })])(
    'normalizing an accepted scope again changes nothing',
    (tokens) => {
      const first = parseOidcScope(tokens.join(' '));
      fc.pre('scope' in first);
      expect(parseOidcScope((first as { scope: string }).scope)).toEqual(first);
    },
  );

  describe('through the OIDC configuration schema', () => {
    let previousPublicUrl: unknown;

    beforeEach(() => {
      previousPublicUrl = configuration.ddEnvVars.DD_PUBLIC_URL;
      configuration.ddEnvVars.DD_PUBLIC_URL = 'https://dd.example.com';
    });

    afterEach(() => {
      if (previousPublicUrl === undefined) {
        delete configuration.ddEnvVars.DD_PUBLIC_URL;
      } else {
        configuration.ddEnvVars.DD_PUBLIC_URL = previousPublicUrl as string;
      }
    });

    function validate(scope: string) {
      const oidc = new Oidc();
      oidc.log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } as never;
      return oidc.validateConfiguration({
        clientid: 'dd-client',
        clientsecret: 'secret',
        discovery: 'https://idp.example.com/.well-known/openid-configuration',
        redirect: false,
        timeout: 5000,
        scope,
      } as never);
    }

    fcTest.prop([fc.oneof(fc.string({ maxLength: 120 }), scopeValue)], { numRuns: 200 })(
      'a rejected scope throws a configuration error that names scope, never anything else',
      (value) => {
        const expected = parseOidcScope(value);
        let validated: { scope?: string } | undefined;
        let failure: unknown;
        try {
          validated = validate(value);
        } catch (error) {
          failure = error;
        }
        if ('scope' in expected) {
          expect(failure).toBeUndefined();
          expect(validated?.scope).toBe(expected.scope);
        } else {
          expect(failure).toBeInstanceOf(Error);
          expect((failure as Error).message).toMatch(/scope/);
        }
      },
    );
  });
});
