import { createLocalJWKSet, errors, exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  BACKCHANNEL_LOGOUT_EVENT,
  ExpiringKeySet,
  hashIdpValue,
  LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS,
  LOGOUT_TOKEN_MAX_AGE_SECONDS,
  LogoutTokenCapacityError,
  type LogoutTokenContext,
  LogoutTokenError,
  subjectLogoutKey,
  verifyLogoutToken,
} from './backchannel-logout.js';

const ISSUER = 'https://idp.example.com';
const CLIENT_ID = 'dd-client';
const SECRET = new TextEncoder().encode('a-client-secret-of-at-least-32-bytes!');

type Claims = Record<string, unknown>;

let privateKey: CryptoKey;
let strangerKey: CryptoKey;
let rs512Key: CryptoKey;
let getKey: ReturnType<typeof createLocalJWKSet>;
let jtiCounter = 0;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  strangerKey = (await generateKeyPair('RS256')).privateKey;
  rs512Key = (await generateKeyPair('RS512')).privateKey;
  getKey = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }],
  });
});

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A good logout token's claims; pass `undefined` for a claim to drop it. */
function claims(overrides: Claims = {}): Claims {
  jtiCounter += 1;
  const merged: Claims = {
    iss: ISSUER,
    aud: CLIENT_ID,
    iat: nowSeconds(),
    exp: nowSeconds() + 300,
    jti: `jti-${jtiCounter}`,
    events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
    sid: 'idp-session-1',
    ...overrides,
  };
  return Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined));
}

async function sign(payload: Claims, options: { alg?: string; key?: CryptoKey | Uint8Array } = {}) {
  const alg = options.alg ?? 'RS256';
  return new SignJWT(payload as never)
    .setProtectedHeader({ alg, kid: 'k1' })
    .sign(options.key ?? privateKey);
}

function context(overrides: Partial<LogoutTokenContext> = {}): LogoutTokenContext {
  return {
    issuer: ISSUER,
    clientId: CLIENT_ID,
    algorithm: 'RS256',
    key: getKey,
    replayCache: new ExpiringKeySet(),
    ...overrides,
  };
}

async function expectRefused(token: string, reasonPattern: RegExp, ctx = context()) {
  const error = await verifyLogoutToken(token, ctx).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(LogoutTokenError);
  expect((error as LogoutTokenError).reason).toMatch(reasonPattern);
  // Whatever the reason, it never carries the token.
  expect((error as LogoutTokenError).message).not.toContain(token);
  expect((error as LogoutTokenError).reason).not.toContain(token);
}

describe('verifyLogoutToken', () => {
  test('accepts a token that names a session id', async () => {
    const verified = await verifyLogoutToken(await sign(claims()), context());
    expect(verified.sid).toBe('idp-session-1');
    expect(verified.sub).toBeUndefined();
  });

  test('accepts a token that names only a subject', async () => {
    const verified = await verifyLogoutToken(
      await sign(claims({ sid: undefined, sub: 'user-1' })),
      context(),
    );
    expect(verified.sid).toBeUndefined();
    expect(verified.sub).toBe('user-1');
  });

  test('keeps both when the token names both', async () => {
    const verified = await verifyLogoutToken(await sign(claims({ sub: 'user-1' })), context());
    expect(verified).toMatchObject({ sid: 'idp-session-1', sub: 'user-1' });
  });

  test('accepts an audience array that contains the client, with azp naming it', async () => {
    await expect(
      verifyLogoutToken(
        await sign(claims({ aud: ['other', CLIENT_ID], azp: CLIENT_ID })),
        context(),
      ),
    ).resolves.toBeDefined();
  });

  test('refuses an audience array that leaves the client out', async () => {
    await expectRefused(await sign(claims({ aud: ['other', 'another'], azp: CLIENT_ID })), /aud/);
  });

  test('accepts a token that has not expired', async () => {
    await expect(
      verifyLogoutToken(await sign(claims({ exp: nowSeconds() + 600 })), context()),
    ).resolves.toBeDefined();
  });

  test('accepts an iat inside the clock tolerance', async () => {
    const iat = nowSeconds() + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS - 5;
    await expect(verifyLogoutToken(await sign(claims({ iat })), context())).resolves.toBeDefined();
  });

  test('verifies an HS256 token against a secret key', async () => {
    const token = await sign(claims(), { alg: 'HS256', key: SECRET });
    await expect(
      verifyLogoutToken(token, context({ algorithm: 'HS256', key: SECRET })),
    ).resolves.toBeDefined();
  });

  test('refuses a token signed by another key', async () => {
    await expectRefused(
      await sign(claims(), { key: strangerKey }),
      /JWS_SIGNATURE_VERIFICATION_FAILED/,
    );
  });

  test('refuses a token with a tampered payload', async () => {
    const [header, , signature] = (await sign(claims())).split('.');
    const forged = Buffer.from(JSON.stringify(claims({ sid: 'someone-else' }))).toString(
      'base64url',
    );
    await expectRefused(`${header}.${forged}.${signature}`, /JWS_SIGNATURE_VERIFICATION_FAILED/);
  });

  test('refuses alg none', async () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const token = `${encode({ alg: 'none' })}.${encode(claims())}.`;
    await expectRefused(token, /^jwt:/);
  });

  test('refuses an algorithm other than the configured one', async () => {
    await expectRefused(
      await sign(claims(), { alg: 'RS512', key: rs512Key }),
      /JOSE_ALG_NOT_ALLOWED/,
    );
  });

  test('refuses a symmetric token when an asymmetric algorithm is configured', async () => {
    await expectRefused(await sign(claims(), { alg: 'HS256', key: SECRET }), /^jwt:/);
  });

  test('refuses text that is not a JWT', async () => {
    await expectRefused('not-a-jwt', /^jwt:/);
  });

  test('refuses another issuer', async () => {
    await expectRefused(await sign(claims({ iss: 'https://evil.example.com' })), /:iss$/);
  });

  test('refuses a missing issuer', async () => {
    await expectRefused(await sign(claims({ iss: undefined })), /:iss$/);
  });

  test('refuses another audience', async () => {
    await expectRefused(await sign(claims({ aud: 'someone-else' })), /:aud$/);
    await expectRefused(await sign(claims({ aud: ['a', 'b'] })), /:aud$/);
  });

  test('refuses a missing iat', async () => {
    await expectRefused(await sign(claims({ iat: undefined })), /:iat$/);
  });

  test('refuses an iat in the future', async () => {
    await expectRefused(await sign(claims({ iat: nowSeconds() + 3600 })), /:iat$/);
  });

  test('refuses an iat older than the max age', async () => {
    const iat =
      nowSeconds() - LOGOUT_TOKEN_MAX_AGE_SECONDS - LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS - 10;
    await expectRefused(await sign(claims({ iat })), /JWT_EXPIRED:iat$/);
  });

  test('refuses an expired token', async () => {
    const iat = nowSeconds() - 120;
    await expectRefused(await sign(claims({ iat, exp: iat + 10 })), /JWT_EXPIRED:exp$/);
  });

  test('refuses a missing jti', async () => {
    await expectRefused(await sign(claims({ jti: undefined })), /:jti$/);
  });

  test('refuses a jti that is not a string', async () => {
    await expectRefused(await sign(claims({ jti: 12 })), /jti-invalid/);
    await expectRefused(await sign(claims({ jti: '' })), /jti-invalid/);
  });

  test('refuses a jti it has seen', async () => {
    const ctx = context();
    const token = await sign(claims({ jti: 'same-jti' }));
    await verifyLogoutToken(token, ctx);
    await expectRefused(token, /jti-replayed/, ctx);
  });

  test('accepts the same jti from a different issuer', async () => {
    const cache = new ExpiringKeySet();
    await verifyLogoutToken(await sign(claims({ jti: 'shared' })), context({ replayCache: cache }));
    const otherIssuer = 'https://other-idp.example.com';
    await expect(
      verifyLogoutToken(
        await sign(claims({ jti: 'shared', iss: otherIssuer })),
        context({ issuer: otherIssuer, replayCache: cache }),
      ),
    ).resolves.toBeDefined();
  });

  test('does not remember the jti of a token it refused', async () => {
    const ctx = context();
    await expectRefused(await sign(claims({ jti: 'kept', nonce: 'n' })), /nonce-present/, ctx);
    await expect(
      verifyLogoutToken(await sign(claims({ jti: 'kept' })), ctx),
    ).resolves.toBeDefined();
  });

  test('refuses a token with no events', async () => {
    await expectRefused(await sign(claims({ events: undefined })), /events-invalid/);
  });

  test('refuses events that lack the back-channel logout member', async () => {
    await expectRefused(
      await sign(claims({ events: { 'http://schemas.openid.net/event/other': {} } })),
      /events-invalid/,
    );
  });

  test('refuses events that are not a JSON object', async () => {
    for (const events of ['text', 12, null, [BACKCHANNEL_LOGOUT_EVENT]]) {
      await expectRefused(await sign(claims({ events })), /events-invalid/);
    }
  });

  test('refuses a back-channel logout member that is not a JSON object', async () => {
    for (const member of ['text', 1, true, null, [], undefined]) {
      await expectRefused(
        await sign(claims({ events: { [BACKCHANNEL_LOGOUT_EVENT]: member } })),
        /events-invalid/,
      );
    }
  });

  // The literal URI from Back-Channel Logout 1.0 section 2.4, not the module's constant.
  test('takes the specification event URI and no other', async () => {
    const events = { 'http://schemas.openid.net/event/backchannel-logout': {} };
    await expect(
      verifyLogoutToken(await sign(claims({ events })), context()),
    ).resolves.toBeDefined();
    await expectRefused(await sign(claims({ events: { '': {} } })), /events-invalid/);
  });

  test('names the failed check by code, with a claim only when there is one', async () => {
    await expectRefused(
      await sign(claims(), { key: strangerKey }),
      /^jwt:ERR_JWS_SIGNATURE_VERIFICATION_FAILED$/,
    );
    await expectRefused(
      await sign(claims({ aud: 'someone-else' })),
      /^jwt:ERR_JWT_CLAIM_VALIDATION_FAILED:aud$/,
    );
  });

  test('refuses a token with neither sid nor sub', async () => {
    await expectRefused(await sign(claims({ sid: undefined })), /sid-and-sub-missing/);
  });

  test('refuses a sid or sub that is not a non-empty string', async () => {
    await expectRefused(await sign(claims({ sid: 5 })), /sid-invalid/);
    await expectRefused(await sign(claims({ sid: '' })), /sid-invalid/);
    await expectRefused(await sign(claims({ sub: ['a'] })), /sub-invalid/);
  });

  test('refuses a token that carries a nonce', async () => {
    await expectRefused(await sign(claims({ nonce: 'abc' })), /nonce-present/);
    await expectRefused(await sign(claims({ nonce: null })), /nonce-present/);
  });

  test('passes on a key set that could not be fetched, which is not the token being bad', async () => {
    const brokenKeys = (() => Promise.reject(new TypeError('fetch failed'))) as never;
    await expect(
      verifyLogoutToken(await sign(claims()), context({ key: brokenKeys })),
    ).rejects.toThrow('fetch failed');
    const timedOut = (() => Promise.reject(new errors.JWKSTimeout())) as never;
    await expect(
      verifyLogoutToken(await sign(claims()), context({ key: timedOut })),
    ).rejects.toBeInstanceOf(errors.JWKSTimeout);
  });

  test('uses the injected clock', async () => {
    const stale = nowSeconds() - 3600;
    const token = await sign(claims({ iat: stale, exp: stale + 300 }));
    await expect(
      verifyLogoutToken(token, context({ now: () => new Date((stale + 5) * 1000) })),
    ).resolves.toBeDefined();
  });

  test('refuses a token with no exp', async () => {
    await expectRefused(await sign(claims({ exp: undefined })), /:exp$/);
  });

  test('refuses several audiences unless azp names the client', async () => {
    const aud = ['other', CLIENT_ID];
    await expectRefused(await sign(claims({ aud })), /azp-invalid/);
    await expectRefused(await sign(claims({ aud, azp: 'other' })), /azp-invalid/);
    await expect(
      verifyLogoutToken(await sign(claims({ aud, azp: CLIENT_ID })), context()),
    ).resolves.toBeDefined();
  });

  test('wants no azp for a single audience', async () => {
    await expect(
      verifyLogoutToken(await sign(claims({ aud: [CLIENT_ID], azp: 'other' })), context()),
    ).resolves.toBeDefined();
    await expect(
      verifyLogoutToken(await sign(claims({ aud: CLIENT_ID })), context()),
    ).resolves.toBeDefined();
  });

  describe('keeping a jti until the token can no longer be accepted', () => {
    const startMs = Date.now();
    const at = (offsetSeconds: number) => () => new Date(startMs + offsetSeconds * 1000);

    test('a token with a future iat is still a replay 330 seconds after it arrived', async () => {
      const nowSec = Math.floor(startMs / 1000);
      const iat = nowSec + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS - 5;
      const token = await sign(claims({ iat, exp: nowSec + 3600 }));
      const ctx = context({ now: at(0) });
      await verifyLogoutToken(token, ctx);

      // The age check still takes it: 340 - 25 seconds is inside max age plus tolerance.
      await expectRefused(token, /jti-replayed/, { ...ctx, now: at(340) });
      // The last second the age check still takes it.
      await expectRefused(token, /jti-replayed/, { ...ctx, now: at(355) });
      // Once the age check refuses it too, the table has nothing left to remember.
      await expectRefused(token, /JWT_EXPIRED:iat$/, { ...ctx, now: at(357) });
    });

    test('a token that expires early is forgotten with it', async () => {
      const nowSec = Math.floor(startMs / 1000);
      const ctx = context({ now: at(0) });
      await verifyLogoutToken(await sign(claims({ iat: nowSec, exp: nowSec + 60 })), ctx);
      const soonest = ctx.replayCache.retryAfterSeconds(startMs);
      expect(soonest).toBe(60 + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS + 1);
    });

    test('reports when nothing could accept the token any more', async () => {
      const nowSec = Math.floor(startMs / 1000);
      const verified = await verifyLogoutToken(
        await sign(claims({ iat: nowSec, exp: nowSec + 60 })),
        context({ now: at(0) }),
      );
      expect(verified.expiresAtMs).toBe(
        (nowSec + 60 + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS + 1) * 1000,
      );
    });
  });

  describe('when the replay table is full', () => {
    test('refuses with the time to wait instead of dropping a live entry', async () => {
      const cache = new ExpiringKeySet(2);
      const nowMs = Date.now();
      cache.add('x', nowMs, nowMs + 90_000);
      cache.add('y', nowMs, nowMs + 200_000);

      const error = await verifyLogoutToken(
        await sign(claims()),
        context({ replayCache: cache }),
      ).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(LogoutTokenCapacityError);
      expect((error as LogoutTokenCapacityError).retryAfterSeconds).toBeGreaterThanOrEqual(89);
      expect((error as LogoutTokenCapacityError).retryAfterSeconds).toBeLessThanOrEqual(90);
      expect(cache.size).toBe(2);
    });

    test('takes the token once expired entries have made room', async () => {
      const cache = new ExpiringKeySet(2);
      const nowMs = Date.now();
      cache.add('x', nowMs - 10_000, nowMs - 1);
      cache.add('y', nowMs - 10_000, nowMs - 1);

      await expect(
        verifyLogoutToken(await sign(claims()), context({ replayCache: cache })),
      ).resolves.toBeDefined();
    });
  });
});

describe('ExpiringKeySet', () => {
  test('refuses a key it holds and takes one it does not', () => {
    const cache = new ExpiringKeySet(10);
    expect(cache.add('a', 0, 1000)).toBe('added');
    expect(cache.add('a', 1, 1000)).toBe('present');
    expect(cache.add('b', 1, 1000)).toBe('added');
  });

  test('forgets each key at its own expiry', () => {
    const cache = new ExpiringKeySet(10);
    cache.add('a', 0, 1000);
    cache.add('b', 0, 3000);
    expect(cache.has('a', 999)).toBe(true);
    expect(cache.has('a', 1000)).toBe(false);
    expect(cache.add('a', 1000, 5000)).toBe('added');
    expect(cache.has('b', 2999)).toBe(true);
    expect(cache.has('b', 3000)).toBe(false);
  });

  test('never evicts a live key: a full set says so', () => {
    const cache = new ExpiringKeySet(3);
    for (const key of ['a', 'b', 'c']) {
      expect(cache.add(key, 0, 60_000)).toBe('added');
    }
    expect(cache.add('d', 1, 60_000)).toBe('full');
    expect(cache.size).toBe(3);
    expect(cache.has('a', 1)).toBe(true);
    expect(cache.has('d', 1)).toBe(false);
  });

  test('makes room from expired keys before it is full', () => {
    const cache = new ExpiringKeySet(3);
    cache.add('a', 0, 100);
    cache.add('b', 0, 60_000);
    cache.add('c', 0, 200);
    expect(cache.add('d', 1000, 60_000)).toBe('added');
    expect(cache.size).toBe(2);
    expect(cache.has('b', 1000)).toBe(true);
    expect(cache.has('d', 1000)).toBe(true);
  });

  test('makes room from a key that expires at this very moment', () => {
    const cache = new ExpiringKeySet(1);
    cache.add('a', 0, 100);
    expect(cache.add('b', 100, 200)).toBe('added');
    expect(cache.size).toBe(1);
  });

  test('stays bounded under a flood of distinct ids', () => {
    const cache = new ExpiringKeySet(100);
    for (let index = 0; index < 5000; index += 1) {
      cache.add(`jti-${index}`, 0, 60_000);
    }
    expect(cache.size).toBe(100);
  });

  test('says how long until the soonest key frees a place', () => {
    const cache = new ExpiringKeySet(2);
    cache.add('a', 0, 40_500);
    cache.add('b', 0, 90_000);
    expect(cache.retryAfterSeconds(0)).toBe(41);
    expect(cache.retryAfterSeconds(40_499)).toBe(1);
    expect(cache.retryAfterSeconds(90_000)).toBe(1);
  });

  test('keeps a number with each key and gives it back only while the key is live', () => {
    const cache = new ExpiringKeySet(10);
    cache.add('a', 0, 1000, 42);
    cache.add('b', 0, 1000);
    expect(cache.get('a', 999)).toBe(42);
    expect(cache.get('b', 999)).toBe(0);
    expect(cache.get('a', 1000)).toBeUndefined();
    expect(cache.get('missing', 0)).toBeUndefined();
  });

  test('marks a live key again by keeping the later value and the later expiry', () => {
    const cache = new ExpiringKeySet(10);
    expect(cache.mark('a', 0, 1000, 50)).toBe('added');
    expect(cache.mark('a', 10, 5000, 30)).toBe('present');
    expect(cache.get('a', 10)).toBe(50);
    expect(cache.has('a', 4999)).toBe(true);
    expect(cache.mark('a', 20, 800, 90)).toBe('present');
    expect(cache.get('a', 20)).toBe(90);
    expect(cache.has('a', 4999)).toBe(true);
  });

  test('marks an expired key as a new one', () => {
    const cache = new ExpiringKeySet(10);
    cache.mark('a', 0, 1000, 50);
    expect(cache.mark('a', 1000, 3000, 10)).toBe('added');
    expect(cache.get('a', 1000)).toBe(10);
  });

  test('says when it is full of live keys instead of marking', () => {
    const cache = new ExpiringKeySet(1);
    cache.mark('a', 0, 60_000, 1);
    expect(cache.mark('b', 1, 60_000, 2)).toBe('full');
    expect(cache.has('b', 1)).toBe(false);
  });

  test('lets a forgotten key be added again', () => {
    const cache = new ExpiringKeySet(10);
    cache.add('a', 0, 1000);
    cache.forget('a');
    expect(cache.add('a', 1, 1000)).toBe('added');
  });

  test('keys a subject by issuer, client and sub, apart from one another', () => {
    const key = subjectLogoutKey('https://idp', 'client', 'sub-1');
    expect(key).toHaveLength(64);
    expect(subjectLogoutKey('https://idp', 'client', 'sub-2')).not.toBe(key);
    expect(subjectLogoutKey('https://idp', 'other', 'sub-1')).not.toBe(key);
    expect(subjectLogoutKey('https://other', 'client', 'sub-1')).not.toBe(key);
    expect(subjectLogoutKey('a', 'bc', 'd')).not.toBe(subjectLogoutKey('ab', 'c', 'd'));
    expect(subjectLogoutKey('a', 'b', 'cd')).not.toBe(subjectLogoutKey('a', 'bc', 'd'));
  });

  test('hashes a value of any length to a fixed-size digest', () => {
    expect(hashIdpValue('x')).toHaveLength(64);
    expect(hashIdpValue('x'.repeat(100_000))).toHaveLength(64);
    expect(hashIdpValue('x')).toBe(hashIdpValue('x'));
    expect(hashIdpValue('x')).not.toBe(hashIdpValue('y'));
  });

  test('keys by a fixed-size digest of issuer and value', () => {
    const short = ExpiringKeySet.keyFor(ISSUER, 'j');
    const long = ExpiringKeySet.keyFor(ISSUER, 'j'.repeat(20_000));
    expect(short).toHaveLength(64);
    expect(long).toHaveLength(64);
    expect(ExpiringKeySet.keyFor('https://a', 'x')).not.toBe(
      ExpiringKeySet.keyFor('https://b', 'x'),
    );
    expect(ExpiringKeySet.keyFor('a', 'bc')).not.toBe(ExpiringKeySet.keyFor('ab', 'c'));
  });
});
