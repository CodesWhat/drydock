import { createHmac } from 'node:crypto';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import type { RegistryWebhookAuthMode } from '../../configuration/index.js';
import {
  authenticateRegistryWebhook,
  redactRegistryWebhookPath,
  staticSecretsMatch,
} from './registry-auth.js';

const MODES: RegistryWebhookAuthMode[] = ['path', 'query', 'bearer', 'hmac'];
const sign = (secret: string, payload: string) =>
  createHmac('sha256', secret).update(payload).digest('hex');

// Secrets are built at runtime so no credential-shaped literal lands in the repo.
const secretArb = fc.string({ minLength: 1, maxLength: 48 });
const modesArb = fc.subarray(MODES);
const maybeStringArb = fc.option(fc.string({ maxLength: 64 }), { nil: undefined });

describe('registry webhook auth fuzz tests', () => {
  it('accepts a matching static secret on an allowed path mode', () => {
    const secret = 'x'.repeat(24);
    expect(
      authenticateRegistryWebhook({
        modes: ['path'],
        staticSecret: secret,
        hmacSecret: '',
        payload: '',
        signature: undefined,
        pathSecret: secret,
        querySecret: undefined,
        authorizationHeader: undefined,
      }),
    ).toEqual({ status: 'ok', mode: 'path' });
  });

  fcTest.prop([fc.string(), fc.string()])(
    'staticSecretsMatch is equality, and an empty expected value never matches',
    (candidate, expected) => {
      expect(staticSecretsMatch(candidate, expected)).toBe(
        expected !== '' && candidate === expected,
      );
      expect(staticSecretsMatch(candidate, '')).toBe(false);
    },
  );

  fcTest.prop([
    modesArb,
    fc.string(),
    fc.string(),
    fc.oneof(
      fc.string(),
      fc.uint8Array().map((bytes) => Buffer.from(bytes)),
    ),
    maybeStringArb,
    maybeStringArb,
    fc.anything(),
    maybeStringArb,
  ])(
    'never throws on arbitrary credentials, headers and bodies',
    (
      modes,
      staticSecret,
      hmacSecret,
      payload,
      signature,
      pathSecret,
      querySecret,
      authorizationHeader,
    ) => {
      const result = authenticateRegistryWebhook({
        modes,
        staticSecret,
        hmacSecret,
        payload,
        signature,
        pathSecret,
        querySecret,
        authorizationHeader,
      });
      expect(['ok', 'missing', 'invalid']).toContain(result.status);
      if (result.status === 'ok') {
        expect(modes).toContain(result.mode);
      }
    },
  );

  fcTest.prop([
    secretArb,
    secretArb,
    maybeStringArb,
    maybeStringArb,
    fc.anything(),
    maybeStringArb,
    fc.string(),
  ])(
    'a wrong static credential never authenticates through path, query or bearer',
    (
      staticSecret,
      hmacSecret,
      pathSecret,
      signature,
      querySecret,
      authorizationHeader,
      payload,
    ) => {
      const bearer = authorizationHeader?.startsWith('Bearer ')
        ? authorizationHeader.slice('Bearer '.length).trim()
        : undefined;
      fc.pre(pathSecret !== staticSecret);
      fc.pre(querySecret !== staticSecret);
      fc.pre(bearer !== staticSecret);
      const result = authenticateRegistryWebhook({
        modes: ['path', 'query', 'bearer'],
        staticSecret,
        hmacSecret,
        payload,
        signature,
        pathSecret,
        querySecret,
        authorizationHeader,
      });
      expect(result.status).not.toBe('ok');
    },
  );

  fcTest.prop([secretArb, secretArb, fc.string(), fc.nat(), fc.nat({ max: 15 })])(
    'an hmac signature forged without the secret is rejected, and the same one under the secret is accepted',
    (hmacSecret, otherSecret, payload, index, shift) => {
      fc.pre(hmacSecret !== otherSecret);
      const forged = sign(otherSecret, payload);
      const base = {
        modes: ['hmac'] as RegistryWebhookAuthMode[],
        staticSecret: '',
        hmacSecret,
        payload,
        pathSecret: undefined,
        querySecret: undefined,
        authorizationHeader: undefined,
      };
      expect(authenticateRegistryWebhook({ ...base, signature: forged }).status).toBe('invalid');

      const valid = sign(hmacSecret, payload);
      expect(authenticateRegistryWebhook({ ...base, signature: valid })).toEqual({
        status: 'ok',
        mode: 'hmac',
      });
      const position = index % valid.length;
      const original = Number.parseInt(valid[position], 16);
      const changed = ((original + 1 + (shift % 15)) % 16).toString(16);
      const mutated = `${valid.slice(0, position)}${changed}${valid.slice(position + 1)}`;
      fc.pre(mutated !== valid);
      expect(authenticateRegistryWebhook({ ...base, signature: mutated }).status).toBe('invalid');
    },
  );

  fcTest.prop([secretArb, secretArb, fc.string(), fc.constantFrom(...MODES)])(
    'a valid credential for a mode the provider does not allow behaves as if absent',
    (staticSecret, hmacSecret, payload, disabled) => {
      const modes = MODES.filter((mode) => mode !== disabled);
      const result = authenticateRegistryWebhook({
        modes,
        staticSecret,
        hmacSecret,
        payload,
        signature: sign(hmacSecret, payload),
        pathSecret: staticSecret,
        querySecret: staticSecret,
        authorizationHeader: `Bearer ${staticSecret}`,
      });
      expect(result.status).toBe('ok');
      if (result.status === 'ok') {
        expect(result.mode).not.toBe(disabled);
      }
      const none = authenticateRegistryWebhook({
        modes: [],
        staticSecret,
        hmacSecret,
        payload,
        signature: sign(hmacSecret, payload),
        pathSecret: staticSecret,
        querySecret: staticSecret,
        authorizationHeader: `Bearer ${staticSecret}`,
      });
      expect(none.status).toBe('missing');
    },
  );

  fcTest.prop([fc.option(fc.string(), { nil: undefined })])(
    'redactRegistryWebhookPath never throws and drops the query string',
    (url) => {
      const redacted = redactRegistryWebhookPath(url);
      expect(redacted).not.toContain('?');
    },
  );

  fcTest.prop([
    fc.stringMatching(/^[a-z]{1,8}$/),
    fc.stringMatching(/^[A-Za-z0-9_-]{1,32}$/),
    fc.string(),
  ])('a secret path segment never survives redaction', (provider, secret, query) => {
    const redacted = redactRegistryWebhookPath(`/webhooks/registry/${provider}/${secret}?${query}`);
    expect(redacted).toBe(`/webhooks/registry/${provider}/***`);
  });
});
