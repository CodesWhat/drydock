import { createLocalJWKSet, errors, exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  BACKCHANNEL_LOGOUT_EVENT,
  LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS,
  LOGOUT_TOKEN_MAX_AGE_SECONDS,
  type LogoutTokenContext,
  LogoutTokenError,
  LogoutTokenReplayCache,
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
    replayCache: new LogoutTokenReplayCache(),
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

  test('accepts an audience array that contains the client', async () => {
    await expect(
      verifyLogoutToken(await sign(claims({ aud: ['other', CLIENT_ID] })), context()),
    ).resolves.toBeDefined();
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
    const cache = new LogoutTokenReplayCache();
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
    const token = await sign(claims({ iat: stale }));
    await expect(
      verifyLogoutToken(token, context({ now: () => new Date((stale + 5) * 1000) })),
    ).resolves.toBeDefined();
  });
});

describe('LogoutTokenReplayCache', () => {
  test('refuses a key it holds and takes one it does not', () => {
    const cache = new LogoutTokenReplayCache(10, 1000);
    expect(cache.claim('a', 0)).toBe(true);
    expect(cache.claim('a', 1)).toBe(false);
    expect(cache.claim('b', 1)).toBe(true);
  });

  test('forgets a key after its lifetime', () => {
    const cache = new LogoutTokenReplayCache(10, 1000);
    cache.claim('a', 0);
    cache.claim('b', 500);
    expect(cache.claim('a', 999)).toBe(false);
    expect(cache.claim('a', 1000)).toBe(true);
    expect(cache.claim('b', 1499)).toBe(false);
    expect(cache.claim('b', 1500)).toBe(true);
  });

  test('never holds more than its limit, and drops the oldest first', () => {
    const cache = new LogoutTokenReplayCache(3, 60_000);
    for (const key of ['a', 'b', 'c', 'd', 'e']) {
      cache.claim(key, 0);
      expect(cache.size).toBeLessThanOrEqual(3);
    }
    expect(cache.size).toBe(3);
    expect(cache.claim('e', 0)).toBe(false);
    expect(cache.claim('c', 0)).toBe(false);
    expect(cache.claim('a', 0)).toBe(true);
  });

  test('stays bounded under a flood of distinct ids', () => {
    const cache = new LogoutTokenReplayCache(100, 60_000);
    for (let index = 0; index < 5000; index += 1) {
      cache.claim(`jti-${index}`, index);
    }
    expect(cache.size).toBe(100);
  });

  test('lets a forgotten key be claimed again', () => {
    const cache = new LogoutTokenReplayCache(10, 1000);
    cache.claim('a', 0);
    cache.forget('a');
    expect(cache.claim('a', 1)).toBe(true);
  });

  test('keys by a fixed-size digest of issuer and jti', () => {
    const short = LogoutTokenReplayCache.keyFor(ISSUER, 'j');
    const long = LogoutTokenReplayCache.keyFor(ISSUER, 'j'.repeat(20_000));
    expect(short).toHaveLength(64);
    expect(long).toHaveLength(64);
    expect(LogoutTokenReplayCache.keyFor('https://a', 'x')).not.toBe(
      LogoutTokenReplayCache.keyFor('https://b', 'x'),
    );
    expect(LogoutTokenReplayCache.keyFor('a', 'bc')).not.toBe(
      LogoutTokenReplayCache.keyFor('ab', 'c'),
    );
  });
});
