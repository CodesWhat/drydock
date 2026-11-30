import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import type { SessionUser } from './auth-types.js';
import {
  deserializeSessionUser,
  readSessionUsername,
  serializeSessionUser,
} from './session-user.js';

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

const username = fc.string({ minLength: 1, maxLength: 40 });
const subjectId = fc.stringMatching(/^[0-9a-f]{64}$/);

const sessionUser: fc.Arbitrary<SessionUser> = fc.oneof(
  username.map((name) => ({ username: name })),
  username.map((name) => ({ username: name, identity: { type: 'oidc' as const } })),
  fc.record({
    username,
    identity: fc.record({
      type: fc.constant('local' as const),
      subjectId,
      providerId: fc.string({ minLength: 1, maxLength: 20 }),
      assurance: fc.constantFrom('password' as const, 'totp' as const, 'recovery' as const),
      factorVersion: fc.nat({ max: 1000 }),
      issuedAt: fc.nat({ max: 2 ** 40 }),
    }),
  }),
);

describe('api/session-user fuzz tests', () => {
  it('reads the legacy username shape', () => {
    expect(deserializeSessionUser('{"username":"admin"}')).toEqual({ username: 'admin' });
  });

  fcTest.prop([sessionUser])(
    'serialize then deserialize round-trips every session shape',
    (user) => {
      expect(deserializeSessionUser(serializeSessionUser(user))).toEqual(user);
    },
  );

  fcTest.prop([sessionUser])('readSessionUsername agrees with the serialized user', (user) => {
    expect(readSessionUsername(serializeSessionUser(user))).toBe(user.username);
    expect(readSessionUsername(JSON.parse(serializeSessionUser(user)))).toBe(user.username);
  });

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 200 })])(
    'deserializeSessionUser only throws a plain Error and readSessionUsername never throws',
    (serialized) => {
      try {
        const user = deserializeSessionUser(serialized);
        expect(typeof user.username).toBe('string');
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).name).toBe('Error');
      }
      const name = readSessionUsername(serialized);
      expect(name === undefined || typeof name === 'string').toBe(true);
    },
  );

  fcTest.prop([fc.jsonValue()])(
    'deserializeSessionUser only throws a plain Error on arbitrary JSON',
    (value) => {
      try {
        deserializeSessionUser(JSON.stringify(value));
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).name).toBe('Error');
      }
      expect(() => readSessionUsername(value)).not.toThrow();
    },
  );

  fcTest.prop([fc.anything()])('readSessionUsername never throws on any value', (value) => {
    const name = readSessionUsername(value);
    expect(name === undefined || typeof name === 'string').toBe(true);
  });

  it('never lets a __proto__ or constructor key reach the parsed user', () => {
    // JSON.parse makes "__proto__" an own data key, which joi's object schema
    // skips rather than rejecting. The parser only copies named fields, so the
    // hostile key is dropped and the result stays a plain, unpolluted user.
    const dropped = [
      ['{"__proto__":{"polluted":true},"username":"a"}', { username: 'a' }],
      [
        '{"v":2,"kind":"oidc","username":"a","__proto__":{"polluted":true}}',
        { username: 'a', identity: { type: 'oidc' } },
      ],
    ] as const;
    for (const [payload, expected] of dropped) {
      const user = deserializeSessionUser(payload);
      expect(user).toEqual(expected);
      expect(Object.getPrototypeOf(user)).toBe(Object.prototype);
      expect(readSessionUsername(payload)).toBe('a');
    }

    const rejected =
      '{"v":2,"kind":"local","username":"a","constructor":{"prototype":{"polluted":true}}}';
    expect(() => deserializeSessionUser(rejected)).toThrow();
    expect(readSessionUsername(rejected)).toBeUndefined();
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
