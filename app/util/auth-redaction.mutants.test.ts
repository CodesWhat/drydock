import { describe, expect, test } from 'vitest';
import { scrubAuthorizationHeaderValues } from './auth-redaction.js';

// Fake credential values, assembled at runtime so no literal looks like a real key.
const secret = ['fixture', 'secret', 'value'].join('-');
const second = ['fixture', 'second', 'value'].join('-');
const R = '[REDACTED]';

describe('scrubAuthorizationHeaderValues mutation guards', () => {
  describe('where the Authorization value ends', () => {
    test('stops before a following credential field separated by one space', () => {
      expect(
        scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret} token=${second}`),
      ).toBe(`Authorization: Bearer ${R} token=${R}`);
    });

    test('stops before a following credential field separated by several spaces', () => {
      expect(
        scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret}  token=${second}`),
      ).toBe(`Authorization: Bearer ${R}  token=${R}`);
      expect(
        scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret}\t \ttoken=${second}`),
      ).toBe(`Authorization: Bearer ${R}\t \ttoken=${R}`);
    });

    test.each([
      ['bare token', 'token'],
      ['prefixed token', 'access_token'],
      ['hyphenated token', 'refresh-token'],
      ['compact api key', 'apikey'],
      ['hyphenated api key', 'api-key'],
      ['underscored api key', 'api_key'],
      ['registry auth', 'x-registry-auth'],
    ])('keeps a following %s field intact and redacts it separately', (_label, field) => {
      expect(
        scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret} ${field}=${second}`),
      ).toBe(`Authorization: Bearer ${R} ${field}=${R}`);
    });

    test('recognizes a following quoted field name', () => {
      expect(
        scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret} token":${second}`),
      ).toBe(`Authorization: Bearer ${R} token":${R}`);
    });

    test('recognizes a following field with whitespace around the separator', () => {
      expect(
        scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret} token  =  ${second}`),
      ).toBe(`Authorization: Bearer ${R} token  =  ${R}`);
      expect(
        scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret} token :${second}`),
      ).toBe(`Authorization: Bearer ${R} token :${R}`);
    });

    test('a word that merely starts with a credential field name does not end the value', () => {
      // "token-id" is not a field separator, so everything after the scheme is the secret.
      expect(
        scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret} token-id=${second}`),
      ).toBe(`Authorization: Bearer ${R}`);
    });

    test('stops at quotes, commas, semicolons, braces and brackets', () => {
      expect(scrubAuthorizationHeaderValues(`{"authorization":"Bearer ${secret}","x":1}`)).toBe(
        `{"authorization":"Bearer ${R}","x":1}`,
      );
      expect(scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret}, status=401`)).toBe(
        `Authorization: Bearer ${R}, status=401`,
      );
      expect(scrubAuthorizationHeaderValues(`[Authorization: Bearer ${secret}] next`)).toBe(
        `[Authorization: Bearer ${R}] next`,
      );
      expect(scrubAuthorizationHeaderValues(`{authorization: Bearer ${secret}} next`)).toBe(
        `{authorization: Bearer ${R}} next`,
      );
    });

    test('stops at a line break and leaves later lines alone', () => {
      expect(
        scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret}\r\nHost: example.test`),
      ).toBe(`Authorization: Bearer ${R}\r\nHost: example.test`);
      expect(scrubAuthorizationHeaderValues(`Authorization: Bearer ${secret}\nHost: x`)).toBe(
        `Authorization: Bearer ${R}\nHost: x`,
      );
    });
  });

  describe('the Authorization key itself', () => {
    test('does not treat a longer dotted key as an Authorization header', () => {
      expect(scrubAuthorizationHeaderValues('authorization.level=high')).toBe(
        'authorization.level=high',
      );
    });

    test.each([
      ['no space', `Authorization:Bearer ${secret}`, `Authorization:Bearer ${R}`],
      ['equals sign', `authorization=Bearer ${secret}`, `authorization=Bearer ${R}`],
      [
        'spaces around the colon',
        `Authorization  :  Bearer ${secret}`,
        `Authorization  :  Bearer ${R}`,
      ],
      ['upper case', `AUTHORIZATION = BASIC ${secret}`, `AUTHORIZATION = BASIC ${R}`],
      ['proxy header', `Proxy-Authorization: Basic ${secret}`, `Proxy-Authorization: Basic ${R}`],
      [
        'single quotes',
        `{'Authorization': 'Bearer ${secret}'}`,
        `{'Authorization': 'Bearer ${R}'}`,
      ],
      ['json', `{"Authorization":"Basic ${secret}"}`, `{"Authorization":"Basic ${R}"}`],
    ])('redacts the value with %s', (_label, input, expected) => {
      expect(scrubAuthorizationHeaderValues(input)).toBe(expected);
    });
  });

  describe('the credential scheme', () => {
    test('keeps only a leading Basic or Bearer scheme, in its original case', () => {
      expect(scrubAuthorizationHeaderValues(`Authorization: BEARER ${secret}`)).toBe(
        `Authorization: BEARER ${R}`,
      );
      expect(scrubAuthorizationHeaderValues(`Authorization: basic ${secret}`)).toBe(
        `Authorization: basic ${R}`,
      );
    });

    test('does not keep a Basic or Bearer word that is not the leading scheme', () => {
      expect(scrubAuthorizationHeaderValues(`Authorization: Custom bearer ${secret}`)).toBe(
        `Authorization: ${R}`,
      );
      expect(scrubAuthorizationHeaderValues(`Authorization: Custom basic ${secret}`)).toBe(
        `Authorization: ${R}`,
      );
    });

    test('does not mistake a scheme-like prefix of a longer word for the scheme', () => {
      expect(scrubAuthorizationHeaderValues(`Authorization: Bearerx ${secret}`)).toBe(
        `Authorization: ${R}`,
      );
    });

    test('preserves every leading whitespace character inside a quoted value', () => {
      expect(scrubAuthorizationHeaderValues(`authorization: "  Bearer ${secret}"`)).toBe(
        `authorization: "  Bearer ${R}"`,
      );
      expect(scrubAuthorizationHeaderValues(`authorization: "\t \tBasic ${secret}"`)).toBe(
        `authorization: "\t \tBasic ${R}"`,
      );
      expect(scrubAuthorizationHeaderValues(`authorization: "   ${secret}"`)).toBe(
        `authorization: "   ${R}"`,
      );
    });

    test('redacts a quoted value with leading whitespace even when no scheme follows', () => {
      const output = scrubAuthorizationHeaderValues(`authorization: "  ApiKey ${secret}"`);

      expect(output).toBe(`authorization: "  ${R}"`);
      expect(output).not.toContain(secret);
    });
  });

  describe('credential fields outside an Authorization header', () => {
    test('redacts a Bearer or Basic value including the space after the scheme', () => {
      expect(scrubAuthorizationHeaderValues(`token=Bearer ${secret}`)).toBe(`token=${R}`);
      expect(scrubAuthorizationHeaderValues(`token=Bearer  ${secret}`)).toBe(`token=${R}`);
      expect(scrubAuthorizationHeaderValues(`x-registry-auth=basic ${secret} next`)).toBe(
        `x-registry-auth=${R} next`,
      );
    });

    test('redacts quoted JSON credential fields', () => {
      const output = scrubAuthorizationHeaderValues(
        `{"access_token":"${secret}","api_key":"${second}","token":"${secret}"}`,
      );

      expect(output).toBe(`{"access_token":"${R}","api_key":"${R}","token":"${R}"}`);
      expect(output).not.toContain(secret);
      expect(output).not.toContain(second);
    });

    test('redacts single-quoted and spaced credential fields', () => {
      expect(scrubAuthorizationHeaderValues(`{'api_key': '${secret}'}`)).toBe(
        `{'api_key': '${R}'}`,
      );
      expect(scrubAuthorizationHeaderValues(`token : ${secret}`)).toBe(`token : ${R}`);
      expect(scrubAuthorizationHeaderValues(`token  =  ${secret}`)).toBe(`token  =  ${R}`);
    });

    test('redacts credential query parameters and stops at the next parameter', () => {
      expect(
        scrubAuthorizationHeaderValues(
          `GET https://registry.example.test/v2/?token=${secret}&scope=pull&api_key=${second}&x=1`,
        ),
      ).toBe(`GET https://registry.example.test/v2/?token=${R}&scope=pull&api_key=${R}&x=1`);
    });

    test('redacts credentials in a URL that also carries a query string', () => {
      const output = scrubAuthorizationHeaderValues(
        `failed: https://registry.example.test/token?service=x&access_token=${secret}`,
      );

      expect(output).toBe(
        `failed: https://registry.example.test/token?service=x&access_token=${R}`,
      );
    });

    test('does not redact fields whose name merely contains the word token after a separator', () => {
      expect(scrubAuthorizationHeaderValues('token-count=5 token.length=5')).toBe(
        'token-count=5 token.length=5',
      );
    });

    test('redacts a field name that ends in token regardless of prefix', () => {
      expect(scrubAuthorizationHeaderValues(`id_token=${secret} X-Auth-Token=${second}`)).toBe(
        `id_token=${R} X-Auth-Token=${R}`,
      );
    });

    test('leaves non-credential text untouched', () => {
      const text = 'Request failed with status code 401 for registry.example.test';

      expect(scrubAuthorizationHeaderValues(text)).toBe(text);
    });

    test('redacts every occurrence in a multi-line message', () => {
      const output = scrubAuthorizationHeaderValues(
        `first Authorization: Bearer ${secret}\nsecond authorization: Basic ${second}\nthird token=${secret}`,
      );

      expect(output).toBe(
        `first Authorization: Bearer ${R}\nsecond authorization: Basic ${R}\nthird token=${R}`,
      );
    });
  });

  describe('unterminated quoted values', () => {
    test.each(['"', "'"])(
      'an unterminated %s Authorization value is redacted to the end of the line without a closing quote',
      (quote) => {
        expect(
          scrubAuthorizationHeaderValues(`Authorization: ${quote}Bearer ${secret}\nnext line`),
        ).toBe(`Authorization: ${quote}Bearer ${R}\nnext line`);
        expect(scrubAuthorizationHeaderValues(`Authorization: ${quote}${secret}`)).toBe(
          `Authorization: ${quote}${R}`,
        );
      },
    );

    test.each(['"', "'"])(
      'an unterminated %s credential field value keeps its opening quote and adds no closing one',
      (quote) => {
        expect(scrubAuthorizationHeaderValues(`password=${quote}${secret}`)).toBe(
          `password=${quote}${R}`,
        );
        expect(scrubAuthorizationHeaderValues(`token: ${quote}${secret} tail`)).toBe(
          `token: ${quote}${R} tail`,
        );
      },
    );

    test.each(['"', "'"])('a closed %s value keeps both quotes', (quote) => {
      expect(scrubAuthorizationHeaderValues(`password=${quote}${secret}${quote}`)).toBe(
        `password=${quote}${R}${quote}`,
      );
      expect(
        scrubAuthorizationHeaderValues(`Authorization: ${quote}Bearer ${secret}${quote}`),
      ).toBe(`Authorization: ${quote}Bearer ${R}${quote}`);
    });
  });
});
