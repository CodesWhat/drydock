import { randomBytes } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { describe, expect, test, vi } from 'vitest';
import { type BearerBindingContext, verifyBearerBinding } from './bearer-binding.js';

const ISSUER = 'https://idp.example.com';
const CLIENT_ID = 'dd-client';
const NOW = 1_800_000_000;

const base: BearerBindingContext = { issuer: ISSUER, clientId: CLIENT_ID, audiences: [] };

function introspecting(claims: Record<string, unknown>, extra: Partial<BearerBindingContext> = {}) {
  const introspect = vi.fn().mockResolvedValue(claims);
  return { context: { ...base, introspect, nowSeconds: () => NOW, ...extra }, introspect };
}

const ALGORITHMS: Array<[string, Record<string, unknown> | undefined]> = [
  ['RS256', undefined],
  ['RS384', undefined],
  ['RS512', undefined],
  ['PS256', undefined],
  ['PS384', undefined],
  ['PS512', undefined],
  ['ES256', undefined],
  ['ES384', undefined],
  ['ES512', undefined],
  ['EdDSA', { crv: 'Ed25519' }],
];

describe('accepted signing algorithms', () => {
  test.each(ALGORITHMS)('accepts a %s signed access token', async (alg, options) => {
    const pair = await generateKeyPair(alg, { extractable: true, ...options });
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg };
    const getKey = createLocalJWKSet({ keys: [jwk] });
    const token = await new SignJWT({ aud: CLIENT_ID })
      .setProtectedHeader({ alg, kid: 'k1' })
      .setIssuer(ISSUER)
      .setSubject('user-1')
      .setExpirationTime('5m')
      .sign(pair.privateKey);
    await expect(verifyBearerBinding(token, { ...base, getKey })).resolves.toEqual({
      subject: 'user-1',
    });
  });

  test('rejects a symmetric HS256 token even when the key set would verify it', async () => {
    const secret = randomBytes(32);
    const getKey = vi.fn().mockResolvedValue(secret);
    const token = await new SignJWT({ aud: CLIENT_ID })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(ISSUER)
      .setExpirationTime('5m')
      .sign(secret);
    await expect(verifyBearerBinding(token, { ...base, getKey })).rejects.toThrow();
  });
});

describe('JWT clock tolerance', () => {
  async function signed(exp: number) {
    const pair = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' };
    const getKey = createLocalJWKSet({ keys: [jwk] });
    const token = await new SignJWT({ aud: CLIENT_ID })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setExpirationTime(exp)
      .sign(pair.privateKey);
    return { token, getKey };
  }

  test('defaults to 30 seconds of tolerance', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const recent = await signed(nowSeconds - 10);
    await expect(
      verifyBearerBinding(recent.token, { ...base, getKey: recent.getKey }),
    ).resolves.toBeDefined();
    const old = await signed(nowSeconds - 120);
    await expect(verifyBearerBinding(old.token, { ...base, getKey: old.getKey })).rejects.toThrow();
  });

  test('an explicit tolerance replaces the default', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const recent = await signed(nowSeconds - 10);
    await expect(
      verifyBearerBinding(recent.token, {
        ...base,
        getKey: recent.getKey,
        clockToleranceSeconds: 0,
      }),
    ).rejects.toThrow();
    const older = await signed(nowSeconds - 100);
    await expect(
      verifyBearerBinding(older.token, {
        ...base,
        getKey: older.getKey,
        clockToleranceSeconds: 300,
      }),
    ).resolves.toBeDefined();
  });
});

describe('JWT detection', () => {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url');

  test('a four-part token is opaque and goes to introspection', async () => {
    const { context, introspect } = introspecting({ active: true, aud: CLIENT_ID });
    const getKey = vi.fn();
    await verifyBearerBinding(`${header}.a.b.c`, { ...context, getKey });
    expect(introspect).toHaveBeenCalledTimes(1);
    expect(getKey).not.toHaveBeenCalled();
  });

  test('a three-part token with a garbage header is opaque and goes to introspection', async () => {
    const { context, introspect } = introspecting({ active: true, aud: CLIENT_ID });
    const getKey = vi.fn();
    await verifyBearerBinding('not.a.jwt', { ...context, getKey });
    expect(introspect).toHaveBeenCalledWith('not.a.jwt');
    expect(getKey).not.toHaveBeenCalled();
  });

  test('a two-part token with a valid header is opaque', async () => {
    const { context, introspect } = introspecting({ active: true, aud: CLIENT_ID });
    await verifyBearerBinding(`${header}.sig`, { ...context, getKey: vi.fn() });
    expect(introspect).toHaveBeenCalledTimes(1);
  });
});

describe('fail-closed paths', () => {
  test('rejects when neither a key set nor introspection is available', async () => {
    await expect(verifyBearerBinding('opaque', base)).rejects.toThrow(
      /cannot be verified: the IdP advertises no usable jwks_uri or introspection_endpoint/,
    );
  });

  test('rejects an opaque token when only a key set exists', async () => {
    await expect(verifyBearerBinding('opaque', { ...base, getKey: vi.fn() })).rejects.toThrow(
      /cannot be verified/,
    );
  });

  test('rejects a JWT when only introspection is missing and no key set exists', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url');
    await expect(verifyBearerBinding(`${header}.e30.sig`, base)).rejects.toThrow(
      /cannot be verified/,
    );
  });

  test('introspection failures propagate', async () => {
    const introspect = vi.fn().mockRejectedValue(new Error('introspection down'));
    await expect(verifyBearerBinding('opaque', { ...base, introspect })).rejects.toThrow(
      'introspection down',
    );
  });
});

describe('introspection claims', () => {
  test.each([
    ['missing', undefined],
    ['false', false],
    ['the string "true"', 'true'],
    ['1', 1],
  ])('rejects when active is %s', async (_label, active) => {
    const { context } = introspecting({ active, aud: CLIENT_ID });
    await expect(verifyBearerBinding('opaque', context)).rejects.toThrow(
      'OIDC bearer token is not active',
    );
  });

  test('rejects a different issuer and accepts a missing or matching one', async () => {
    await expect(
      verifyBearerBinding(
        'opaque',
        introspecting({ active: true, aud: CLIENT_ID, iss: 'https://evil.example.com' }).context,
      ),
    ).rejects.toThrow('OIDC bearer token issuer does not match');
    await expect(
      verifyBearerBinding(
        'opaque',
        introspecting({ active: true, aud: CLIENT_ID, iss: ISSUER }).context,
      ),
    ).resolves.toBeDefined();
    await expect(
      verifyBearerBinding('opaque', introspecting({ active: true, aud: CLIENT_ID }).context),
    ).resolves.toBeDefined();
  });

  test('a non-string iss is not compared', async () => {
    await expect(
      verifyBearerBinding(
        'opaque',
        introspecting({ active: true, aud: CLIENT_ID, iss: 42 }).context,
      ),
    ).resolves.toBeDefined();
  });

  test('exp is honoured to the second with the default 30 second tolerance', async () => {
    const claims = { active: true, aud: CLIENT_ID, exp: NOW - 30 };
    const expired = introspecting(claims, { nowSeconds: () => NOW }).context;
    await expect(verifyBearerBinding('opaque', expired)).rejects.toThrow(
      'OIDC bearer token is expired',
    );
    const stillValid = introspecting(claims, { nowSeconds: () => NOW - 1 }).context;
    await expect(verifyBearerBinding('opaque', stillValid)).resolves.toBeDefined();
  });

  test('a token that expired but is within tolerance is accepted, one in the future too', async () => {
    const claims = { active: true, aud: CLIENT_ID, exp: NOW };
    await expect(
      verifyBearerBinding('opaque', introspecting(claims, { nowSeconds: () => NOW }).context),
    ).resolves.toBeDefined();
    await expect(
      verifyBearerBinding('opaque', introspecting(claims, { nowSeconds: () => NOW + 29 }).context),
    ).resolves.toBeDefined();
    await expect(
      verifyBearerBinding('opaque', introspecting(claims, { nowSeconds: () => NOW + 30 }).context),
    ).rejects.toThrow('OIDC bearer token is expired');
  });

  test('exp tolerance comes from the context when set', async () => {
    const claims = { active: true, aud: CLIENT_ID, exp: NOW - 5 };
    await expect(
      verifyBearerBinding('opaque', introspecting(claims, { clockToleranceSeconds: 0 }).context),
    ).rejects.toThrow('OIDC bearer token is expired');
    await expect(
      verifyBearerBinding('opaque', introspecting(claims, { clockToleranceSeconds: 10 }).context),
    ).resolves.toBeDefined();
  });

  test('uses the wall clock when no clock is injected', async () => {
    const introspect = vi.fn().mockResolvedValue({ active: true, aud: CLIENT_ID, exp: 1 });
    await expect(verifyBearerBinding('opaque', { ...base, introspect })).rejects.toThrow(
      'OIDC bearer token is expired',
    );
    const future = vi.fn().mockResolvedValue({
      active: true,
      aud: CLIENT_ID,
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    await expect(
      verifyBearerBinding('opaque', { ...base, introspect: future }),
    ).resolves.toBeDefined();
  });

  test('a non-numeric exp is ignored', async () => {
    const { context } = introspecting({ active: true, aud: CLIENT_ID, exp: '1' });
    await expect(verifyBearerBinding('opaque', context)).resolves.toBeDefined();
  });

  test('nbf is honoured to the second with the 30 second tolerance', async () => {
    const claims = { active: true, aud: CLIENT_ID, nbf: NOW + 30 };
    await expect(
      verifyBearerBinding('opaque', introspecting(claims, { nowSeconds: () => NOW }).context),
    ).resolves.toBeDefined();
    await expect(
      verifyBearerBinding('opaque', introspecting(claims, { nowSeconds: () => NOW - 1 }).context),
    ).rejects.toThrow('OIDC bearer token is not yet valid');
  });

  test('a token whose nbf has passed is accepted', async () => {
    const claims = { active: true, aud: CLIENT_ID, nbf: NOW - 1000 };
    await expect(
      verifyBearerBinding('opaque', introspecting(claims).context),
    ).resolves.toBeDefined();
    await expect(
      verifyBearerBinding(
        'opaque',
        introspecting({ ...claims, nbf: NOW }, { nowSeconds: () => NOW }).context,
      ),
    ).resolves.toBeDefined();
  });

  test('nbf tolerance comes from the context when set', async () => {
    const claims = { active: true, aud: CLIENT_ID, nbf: NOW + 5 };
    await expect(
      verifyBearerBinding('opaque', introspecting(claims, { clockToleranceSeconds: 0 }).context),
    ).rejects.toThrow('OIDC bearer token is not yet valid');
  });
});

describe('client binding', () => {
  test('accepts an extra configured audience', async () => {
    const { context } = introspecting(
      { active: true, aud: ['other', 'extra-aud'] },
      { audiences: ['extra-aud'] },
    );
    await expect(verifyBearerBinding('opaque', context)).resolves.toBeDefined();
  });

  test('accepts azp or client_id as the client', async () => {
    await expect(
      verifyBearerBinding('opaque', introspecting({ active: true, azp: CLIENT_ID }).context),
    ).resolves.toBeDefined();
    await expect(
      verifyBearerBinding('opaque', introspecting({ active: true, client_id: CLIENT_ID }).context),
    ).resolves.toBeDefined();
  });

  test('rejects a token minted for someone else', async () => {
    await expect(
      verifyBearerBinding(
        'opaque',
        introspecting({ active: true, aud: ['other'], azp: 'other', client_id: 'other' }).context,
      ),
    ).rejects.toThrow('OIDC bearer token was not issued for this client');
    await expect(
      verifyBearerBinding('opaque', introspecting({ active: true }).context),
    ).rejects.toThrow('OIDC bearer token was not issued for this client');
  });

  test('a malformed aud neither matches nor throws when azp names the client', async () => {
    await expect(
      verifyBearerBinding(
        'opaque',
        introspecting({ active: true, aud: 42, azp: CLIENT_ID }).context,
      ),
    ).resolves.toBeDefined();
    await expect(
      verifyBearerBinding(
        'opaque',
        introspecting({ active: true, aud: { nested: CLIENT_ID } }).context,
      ),
    ).rejects.toThrow('OIDC bearer token was not issued for this client');
  });

  test('non-string audience entries never match', async () => {
    await expect(
      verifyBearerBinding('opaque', introspecting({ active: true, aud: [7, null, ['x']] }).context),
    ).rejects.toThrow('OIDC bearer token was not issued for this client');
  });

  test('an unrelated sentinel value in aud does not bind the token', async () => {
    const context = { ...base, clientId: 'Stryker was here', introspect: vi.fn() };
    context.introspect.mockResolvedValue({ active: true, aud: 42 });
    await expect(verifyBearerBinding('opaque', context)).rejects.toThrow(
      'OIDC bearer token was not issued for this client',
    );
  });

  test('a JWT must also be bound to the client', async () => {
    const pair = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' };
    const getKey = createLocalJWKSet({ keys: [jwk] });
    const token = await new SignJWT({ aud: 'someone-else' })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setExpirationTime('5m')
      .sign(pair.privateKey);
    await expect(verifyBearerBinding(token, { ...base, getKey })).rejects.toThrow(
      'OIDC bearer token was not issued for this client',
    );
  });

  test('a JWT from a different issuer is rejected', async () => {
    const pair = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' };
    const getKey = createLocalJWKSet({ keys: [jwk] });
    const token = await new SignJWT({ aud: CLIENT_ID })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer('https://evil.example.com')
      .setExpirationTime('5m')
      .sign(pair.privateKey);
    await expect(verifyBearerBinding(token, { ...base, getKey })).rejects.toThrow();
  });
});

describe('subject', () => {
  test.each([
    ['an empty string', ''],
    ['a number', 12],
    ['an object', { id: 1 }],
    ['missing', undefined],
  ])('is undefined when sub is %s', async (_label, sub) => {
    const { context } = introspecting({ active: true, aud: CLIENT_ID, sub });
    await expect(verifyBearerBinding('opaque', context)).resolves.toEqual({ subject: undefined });
  });

  test('is the sub string otherwise', async () => {
    const { context } = introspecting({ active: true, aud: CLIENT_ID, sub: 'user-9' });
    await expect(verifyBearerBinding('opaque', context)).resolves.toEqual({ subject: 'user-9' });
  });

  test('a JWT without a usable sub yields no subject', async () => {
    const pair = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' };
    const getKey = createLocalJWKSet({ keys: [jwk] });
    const token = await new SignJWT({ aud: CLIENT_ID, sub: 12 })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setExpirationTime('5m')
      .sign(pair.privateKey);
    await expect(verifyBearerBinding(token, { ...base, getKey })).resolves.toEqual({
      subject: undefined,
    });
  });
});
