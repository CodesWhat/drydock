import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import {
  getBasicAuthorizationFailureStatus,
  isBasicAuthorizationHeader,
  parseBasicAuthorization,
} from './basic-authorization.js';

const encode = (value: string | Uint8Array) => Buffer.from(value).toString('base64');

const scheme = fc.mixedCase(fc.constant('basic'));
// Whole graphemes only: a lone surrogate has no UTF-8 form to round-trip.
const text = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 40 });
const userid = text.map((value) => value.replaceAll(':', '_'));
const password = fc.oneof(
  text,
  fc
    .array(fc.constantFrom(':', 'a', ' ', 'é', '😀'), {
      minLength: 1,
      maxLength: 12,
    })
    .map((parts) => parts.join('')),
);

const anyHeader = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 100 }),
  fc
    .tuple(
      fc.oneof(scheme, fc.constantFrom('Bearer', 'Basicx', 'xBasic', '', ' ')),
      fc.array(
        fc.oneof(
          fc.string({ unit: 'binary', maxLength: 30 }),
          fc.uint8Array({ maxLength: 40 }).map(encode),
          fc.string({ maxLength: 20 }).map(encode),
          fc.constant(''),
        ),
        { maxLength: 3 },
      ),
    )
    .map(([name, rest]) => [name, ...rest].join(' ')),
);

describe('Basic authorization header fuzz tests', () => {
  it('keeps the documented example', () => {
    expect(parseBasicAuthorization(`Basic ${encode('alice:sec:ret')}`)).toEqual({
      outcome: 'credentials',
      userid: 'alice',
      password: 'sec:ret',
    });
  });

  fcTest.prop([fc.oneof(fc.anything(), anyHeader)])(
    'any header value gives one of the three outcomes without throwing',
    (header) => {
      const result = parseBasicAuthorization(header);
      expect(['absent', 'malformed', 'credentials']).toContain(result.outcome);
      expect(getBasicAuthorizationFailureStatus(header)).toBe(
        result.outcome === 'malformed' ? 400 : undefined,
      );
      if (typeof header !== 'string') {
        expect(result.outcome).toBe('absent');
        expect(isBasicAuthorizationHeader(header)).toBe(false);
      }
    },
  );

  fcTest.prop([scheme, userid, password])(
    'an encoded user and password round-trip, colons and non-ASCII included',
    (name, user, secret) => {
      expect(parseBasicAuthorization(`${name} ${encode(`${user}:${secret}`)}`)).toEqual({
        outcome: 'credentials',
        userid: user,
        password: secret,
      });
    },
  );

  fcTest.prop([anyHeader])(
    'credentials come only from a header the lockout also reads as Basic',
    (header) => {
      const result = parseBasicAuthorization(header);
      if (result.outcome !== 'credentials') {
        return;
      }
      expect(isBasicAuthorizationHeader(header)).toBe(true);
      expect(result.userid).not.toBe('');
      expect(result.userid).not.toContain(':');
      expect(result.password).not.toBe('');
    },
  );

  fcTest.prop([scheme, fc.string({ unit: 'grapheme', maxLength: 40 })])(
    'a credential with no colon is malformed',
    (name, value) => {
      const header = `${name} ${encode(value.replaceAll(':', ''))}`;
      expect(parseBasicAuthorization(header)).toEqual({ outcome: 'malformed' });
    },
  );

  fcTest.prop([scheme, fc.string({ unit: 'grapheme', maxLength: 40 }), fc.boolean()])(
    'an empty user or password is absent',
    (name, value, emptyUser) => {
      const credential = emptyUser ? `:${value}` : `${value.replaceAll(':', '_')}:`;
      expect(parseBasicAuthorization(`${name} ${encode(credential)}`)).toEqual({
        outcome: 'absent',
      });
    },
  );

  fcTest.prop([
    fc
      .string({ unit: 'binary', minLength: 1, maxLength: 60 })
      .map((value) => value.replaceAll(' ', '')),
  ])('a one-word header is malformed whatever it says', (value) => {
    fc.pre(value !== '');
    expect(parseBasicAuthorization(value)).toEqual({ outcome: 'malformed' });
    expect(isBasicAuthorizationHeader(value)).toBe(false);
  });
});
