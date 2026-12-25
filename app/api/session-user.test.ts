import {
  deserializeSessionUser,
  readSessionSubjectKey,
  readSessionUsername,
  serializeSessionUser,
  sessionSubjectKey,
} from './session-user.js';

const SUBJECT_ID = 'a'.repeat(64);

function v2Local(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 2,
    kind: 'local',
    username: 'alice',
    subjectId: SUBJECT_ID,
    providerId: 'basic.default',
    assurance: 'password',
    factorVersion: 0,
    issuedAt: 1_000,
    ...overrides,
  });
}

describe('deserializeSessionUser', () => {
  test('throws when input is not a string', () => {
    expect(() => deserializeSessionUser(42)).toThrow('Serialized user must be a JSON string');
    expect(() => deserializeSessionUser(null)).toThrow('Serialized user must be a JSON string');
    expect(() => deserializeSessionUser(undefined)).toThrow(
      'Serialized user must be a JSON string',
    );
    expect(() => deserializeSessionUser({ username: 'alice' })).toThrow(
      'Serialized user must be a JSON string',
    );
  });

  test('throws when input is malformed JSON', () => {
    expect(() => deserializeSessionUser('not-json')).toThrow('Serialized user JSON is malformed');
  });

  test('throws when parsed value fails schema validation (missing username)', () => {
    expect(() => deserializeSessionUser('{}')).toThrow();
  });

  test('throws when convert is effectively false: numeric username is rejected', () => {
    // If convert were true, Joi would coerce numbers to strings.
    // With convert: false, a numeric username should fail validation.
    expect(() => deserializeSessionUser('{"username": 42}')).toThrow();
  });

  test('throws when stripUnknown is effectively false: extra fields cause validation error', () => {
    // With stripUnknown: false and unknown(false), extra fields trigger an error.
    expect(() => deserializeSessionUser('{"username":"alice","extra":"field"}')).toThrow();
  });

  test('returns deserialized user with valid input', () => {
    const result = deserializeSessionUser('{"username":"alice"}');
    expect(result).toEqual({ username: 'alice' });
  });
});

describe('session user schema v2', () => {
  test('deserializes a local identity with its subject fields', () => {
    expect(deserializeSessionUser(v2Local())).toEqual({
      username: 'alice',
      identity: {
        type: 'local',
        subjectId: SUBJECT_ID,
        providerId: 'basic.default',
        assurance: 'password',
        factorVersion: 0,
        issuedAt: 1_000,
      },
    });
  });

  test('deserializes an OIDC identity carrying a mapped role', () => {
    expect(
      deserializeSessionUser('{"v":2,"kind":"oidc","username":"alice","role":"operator"}'),
    ).toEqual({ username: 'alice', identity: { type: 'oidc', role: 'operator' } });
  });

  test('rejects an OIDC identity with a role that does not exist', () => {
    expect(() =>
      deserializeSessionUser('{"v":2,"kind":"oidc","username":"alice","role":"root"}'),
    ).toThrow();
  });

  test('deserializes an OIDC identity', () => {
    expect(deserializeSessionUser('{"v":2,"kind":"oidc","username":"alice"}')).toEqual({
      username: 'alice',
      identity: { type: 'oidc' },
    });
  });

  test.each([
    ['an unknown version', v2Local({ v: 3 })],
    ['an unknown kind', v2Local({ kind: 'saml' })],
    ['a missing subject id', v2Local({ subjectId: undefined })],
    ['a subject id that is not a sha256 hex digest', v2Local({ subjectId: 'ABC' })],
    ['an empty provider id', v2Local({ providerId: '' })],
    ['an unknown assurance', v2Local({ assurance: 'sms' })],
    ['a negative factor version', v2Local({ factorVersion: -1 })],
    ['a fractional factor version', v2Local({ factorVersion: 1.5 })],
    ['a string factor version', v2Local({ factorVersion: '1' })],
    ['a negative issue time', v2Local({ issuedAt: -1 })],
    ['a fractional issue time', v2Local({ issuedAt: 1.5 })],
    ['a string issue time', v2Local({ issuedAt: '1000' })],
    ['an extra field', v2Local({ extra: true })],
    ['an empty username', v2Local({ username: '' })],
    [
      'an OIDC identity with subject fields',
      '{"v":2,"kind":"oidc","username":"a","subjectId":"x"}',
    ],
  ])('rejects %s', (_name, serialized) => {
    expect(() => deserializeSessionUser(serialized)).toThrow();
  });

  test('rejects a JSON value that is not an object', () => {
    expect(() => deserializeSessionUser('null')).toThrow('must be of type object');
    expect(() => deserializeSessionUser('[]')).toThrow();
    expect(() => deserializeSessionUser('"alice"')).toThrow();
  });
});

describe('serializeSessionUser', () => {
  test('writes the legacy shape byte for byte when there is no identity', () => {
    expect(serializeSessionUser({ username: 'alice' })).toBe('{"username":"alice"}');
  });

  test('a session minted before the issue time existed reads as issued at 0', () => {
    expect(deserializeSessionUser(v2Local({ issuedAt: undefined })).identity).toMatchObject({
      issuedAt: 0,
    });
  });

  test('writes a deterministic v2 local payload', () => {
    const user = {
      username: 'alice',
      identity: {
        type: 'local' as const,
        subjectId: SUBJECT_ID,
        providerId: 'basic.default',
        assurance: 'password' as const,
        factorVersion: 0,
        issuedAt: 1_000,
      },
    };

    expect(serializeSessionUser(user)).toBe(v2Local());
    expect(deserializeSessionUser(serializeSessionUser(user))).toEqual(user);
  });

  test('writes the mapped role into a v2 OIDC payload', () => {
    const user = {
      username: 'alice',
      identity: { type: 'oidc' as const, role: 'viewer' as const },
    };
    expect(serializeSessionUser(user)).toBe(
      '{"v":2,"kind":"oidc","username":"alice","role":"viewer"}',
    );
    expect(deserializeSessionUser(serializeSessionUser(user))).toEqual(user);
  });

  test('round-trips the provider that minted an OIDC session', () => {
    const user = {
      username: 'alice',
      identity: { type: 'oidc' as const, providerId: 'oidc.partner' },
    };
    expect(serializeSessionUser(user)).toBe(
      '{"v":2,"kind":"oidc","username":"alice","providerId":"oidc.partner"}',
    );
    expect(deserializeSessionUser(serializeSessionUser(user))).toEqual(user);
    const mapped = {
      username: 'alice',
      identity: { type: 'oidc' as const, providerId: 'oidc.corp', role: 'viewer' as const },
    };
    expect(deserializeSessionUser(serializeSessionUser(mapped))).toEqual(mapped);
  });

  test('rejects an OIDC identity with an empty provider id', () => {
    expect(() =>
      deserializeSessionUser('{"v":2,"kind":"oidc","username":"alice","providerId":""}'),
    ).toThrow();
  });

  test('round-trips the linked identity an OIDC session carries', () => {
    const user = {
      username: 'alice',
      identity: {
        type: 'oidc' as const,
        providerId: 'oidc.partner',
        identityId: 'id-1',
        role: 'viewer' as const,
      },
    };
    expect(serializeSessionUser(user)).toBe(
      '{"v":2,"kind":"oidc","username":"alice","role":"viewer","providerId":"oidc.partner","identityId":"id-1"}',
    );
    expect(deserializeSessionUser(serializeSessionUser(user))).toEqual(user);
  });

  test('round-trips the provider session id and subject kept for back-channel logout', () => {
    const user = {
      username: 'alice',
      identity: {
        type: 'oidc' as const,
        providerId: 'oidc.partner',
        idpSidHash: 'c'.repeat(64),
        idpSubHash: 'd'.repeat(64),
      },
    };
    expect(serializeSessionUser(user)).toBe(
      `{"v":2,"kind":"oidc","username":"alice","providerId":"oidc.partner","idpSidHash":"${'c'.repeat(64)}","idpSubHash":"${'d'.repeat(64)}"}`,
    );
    expect(deserializeSessionUser(serializeSessionUser(user))).toEqual(user);
  });

  test('round-trips the issuer, client and login time a back-channel logout matches on', () => {
    const user = {
      username: 'alice',
      identity: {
        type: 'oidc' as const,
        providerId: 'oidc.partner',
        idpSidHash: 'c'.repeat(64),
        idpSubHash: 'd'.repeat(64),
        idpIssHash: 'a'.repeat(64),
        idpClientIdHash: 'b'.repeat(64),
        issuedAt: 1_700_000_000_000,
      },
    };
    expect(serializeSessionUser(user)).toBe(
      `{"v":2,"kind":"oidc","username":"alice","providerId":"oidc.partner","idpSidHash":"${'c'.repeat(64)}","idpSubHash":"${'d'.repeat(64)}","idpIssHash":"${'a'.repeat(64)}","idpClientIdHash":"${'b'.repeat(64)}","issuedAt":1700000000000}`,
    );
    expect(deserializeSessionUser(serializeSessionUser(user))).toEqual(user);
  });

  test('leaves the provider session ids off a session minted before they were kept', () => {
    const user = deserializeSessionUser('{"v":2,"kind":"oidc","username":"alice"}');
    expect(Object.hasOwn(user.identity as object, 'idpSidHash')).toBe(false);
    expect(Object.hasOwn(user.identity as object, 'idpSubHash')).toBe(false);
    expect(Object.hasOwn(user.identity as object, 'idpIssHash')).toBe(false);
    expect(Object.hasOwn(user.identity as object, 'idpClientIdHash')).toBe(false);
    expect(Object.hasOwn(user.identity as object, 'issuedAt')).toBe(false);
  });

  test('rejects an empty provider session id, subject, issuer or client', () => {
    for (const field of ['idpSidHash', 'idpSubHash', 'idpIssHash', 'idpClientIdHash']) {
      expect(() =>
        deserializeSessionUser(`{"v":2,"kind":"oidc","username":"alice","${field}":""}`),
      ).toThrow();
    }
  });

  test('rejects a login time that is not a whole, non-negative number', () => {
    for (const value of ['"x"', '-1', '1.5']) {
      expect(() =>
        deserializeSessionUser(`{"v":2,"kind":"oidc","username":"alice","issuedAt":${value}}`),
      ).toThrow();
    }
  });

  test('leaves the identity id off a session minted before ids were carried', () => {
    const user = deserializeSessionUser('{"v":2,"kind":"oidc","username":"alice"}');
    expect(user.identity).toEqual({ type: 'oidc' });
    expect(Object.hasOwn(user.identity as object, 'identityId')).toBe(false);
  });

  test('rejects an OIDC identity with an empty identity id', () => {
    expect(() =>
      deserializeSessionUser('{"v":2,"kind":"oidc","username":"alice","identityId":""}'),
    ).toThrow();
  });

  test('writes a v2 OIDC payload', () => {
    expect(serializeSessionUser({ username: 'alice', identity: { type: 'oidc' } })).toBe(
      '{"v":2,"kind":"oidc","username":"alice"}',
    );
  });
});

describe('readSessionUsername', () => {
  test.each([
    ['a legacy string', '{"username":"alice"}'],
    ['a v2 local string', v2Local()],
    ['a v2 OIDC string', '{"v":2,"kind":"oidc","username":"alice"}'],
    ['a stored object', { username: 'alice' }],
    ['a stored v2 object', JSON.parse(v2Local())],
  ])('reads the username from %s', (_name, raw) => {
    expect(readSessionUsername(raw)).toBe('alice');
  });

  test.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['malformed JSON', 'not-json'],
    ['a JSON array', '[]'],
    ['an empty username', '{"username":""}'],
    ['a numeric username', '{"username":42}'],
    ['a schema-invalid v2 payload', v2Local({ assurance: 'sms' })],
  ])('returns undefined for %s', (_name, raw) => {
    expect(readSessionUsername(raw)).toBeUndefined();
  });
});

describe('session subject keys', () => {
  test('groups an OIDC session by its identity, not its username', () => {
    expect(sessionSubjectKey('alice', 'id-1')).toBe('identity:id-1');
    expect(sessionSubjectKey('alice')).toBe('user:alice');
  });

  test('an identity id can never be spelled by a username', () => {
    expect(sessionSubjectKey('identity:id-1')).not.toBe(sessionSubjectKey('x', 'id-1'));
  });

  test.each([
    [
      'an OIDC session with an identity',
      '{"v":2,"kind":"oidc","username":"alice","identityId":"id-1"}',
      'identity:id-1',
    ],
    ['an OIDC session without one', '{"v":2,"kind":"oidc","username":"alice"}', 'user:alice'],
    ['a legacy session', '{"username":"alice"}', 'user:alice'],
    ['a v2 local session', v2Local(), 'user:alice'],
    [
      'a stored object',
      { v: 2, kind: 'oidc', username: 'alice', identityId: 'id-2' },
      'identity:id-2',
    ],
  ])('reads the key from %s', (_name, raw, expected) => {
    expect(readSessionSubjectKey(raw)).toBe(expected);
  });

  test.each([
    ['undefined', undefined],
    ['malformed JSON', 'not-json'],
    ['an empty username', '{"username":""}'],
  ])('returns undefined for %s', (_name, raw) => {
    expect(readSessionSubjectKey(raw)).toBeUndefined();
  });
});
