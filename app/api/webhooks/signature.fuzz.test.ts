import { createHmac } from 'node:crypto';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { verifyRegistryWebhookSignature } from './signature.js';

const sign = (secret: string, payload: Buffer | string) =>
  createHmac('sha256', secret).update(payload).digest('hex');

// Secrets are built at runtime so no credential-shaped literal lands in the repo.
const secretArb = fc.string({ minLength: 1, maxLength: 64 });
const payloadArb = fc.oneof(
  fc.string({ maxLength: 256 }),
  fc.uint8Array({ maxLength: 256 }).map((bytes) => Buffer.from(bytes)),
);
const HEX = '0123456789abcdef';

function flipHexChar(signature: string, index: number, replacement: number): string {
  const position = index % signature.length;
  const original = HEX.indexOf(signature[position]);
  const next = HEX[(original + 1 + (replacement % 15)) % 16];
  return `${signature.slice(0, position)}${next}${signature.slice(position + 1)}`;
}

describe('webhook signature fuzz tests', () => {
  it('accepts a signature computed with the secret', () => {
    const secret = 'x'.repeat(24);
    expect(
      verifyRegistryWebhookSignature({ payload: 'body', secret, signature: sign(secret, 'body') }),
    ).toEqual({ valid: true });
  });

  fcTest.prop([payloadArb, fc.string(), fc.option(fc.string(), { nil: undefined })])(
    'never throws on arbitrary payloads, secrets and signature headers',
    (payload, secret, signature) => {
      const result = verifyRegistryWebhookSignature({ payload, secret, signature });
      expect(typeof result.valid).toBe('boolean');
      if (!result.valid) {
        expect(['missing-secret', 'missing-signature', 'invalid-signature']).toContain(
          result.reason,
        );
      }
    },
  );

  fcTest.prop([payloadArb, fc.option(fc.string(), { nil: undefined })])(
    'an empty secret never verifies',
    (payload, signature) => {
      expect(verifyRegistryWebhookSignature({ payload, secret: '', signature })).toEqual({
        valid: false,
        reason: 'missing-secret',
      });
    },
  );

  fcTest.prop([
    secretArb,
    payloadArb,
    fc.constantFrom('', 'sha256=', 'SHA256=', 'Sha256='),
    fc.boolean(),
    fc.constantFrom('', ' ', '\t', '\n'),
  ])(
    'a signature computed with the secret verifies in every accepted spelling',
    (secret, payload, prefix, upper, padding) => {
      const hex = sign(secret, payload);
      const signature = `${padding}${prefix}${upper ? hex.toUpperCase() : hex}${padding}`;
      expect(verifyRegistryWebhookSignature({ payload, secret, signature })).toEqual({
        valid: true,
      });
    },
  );

  fcTest.prop([secretArb, payloadArb, fc.nat(), fc.nat()])(
    'a signature with one hex digit changed is rejected',
    (secret, payload, index, replacement) => {
      const signature = flipHexChar(sign(secret, payload), index, replacement);
      expect(verifyRegistryWebhookSignature({ payload, secret, signature }).valid).toBe(false);
    },
  );

  fcTest.prop([secretArb, payloadArb, fc.integer({ min: 0, max: 63 })])(
    'a truncated signature is rejected',
    (secret, payload, keep) => {
      const signature = sign(secret, payload).slice(0, keep);
      expect(verifyRegistryWebhookSignature({ payload, secret, signature }).valid).toBe(false);
    },
  );

  fcTest.prop([secretArb, payloadArb, fc.stringMatching(/^(?:[0-9a-f]{2})+$/)])(
    'a signature extended by whole bytes is rejected',
    (secret, payload, extra) => {
      const signature = `${sign(secret, payload)}${extra}`;
      expect(verifyRegistryWebhookSignature({ payload, secret, signature }).valid).toBe(false);
    },
  );

  fcTest.prop([secretArb, payloadArb, fc.string()])(
    'a signature that is not hex after the optional prefix is rejected',
    (secret, payload, noise) => {
      fc.pre(!/^[a-f0-9]+$/i.test(noise.trim()));
      const result = verifyRegistryWebhookSignature({ payload, secret, signature: noise });
      expect(result.valid).toBe(false);
    },
  );

  fcTest.prop([secretArb, secretArb, payloadArb])(
    'a signature computed with a different secret is rejected',
    (secret, otherSecret, payload) => {
      fc.pre(secret !== otherSecret);
      const signature = sign(otherSecret, payload);
      expect(verifyRegistryWebhookSignature({ payload, secret, signature }).valid).toBe(false);
    },
  );

  fcTest.prop([secretArb, payloadArb, payloadArb])(
    'a signature computed over a different payload is rejected',
    (secret, payload, otherPayload) => {
      fc.pre(Buffer.compare(Buffer.from(payload), Buffer.from(otherPayload)) !== 0);
      const signature = sign(secret, otherPayload);
      expect(verifyRegistryWebhookSignature({ payload, secret, signature }).valid).toBe(false);
    },
  );

  fcTest.prop([secretArb, payloadArb, fc.constantFrom(...HEX)])(
    'a signature with one extra trailing hex digit is rejected',
    (secret, payload, extra) => {
      const signature = `${sign(secret, payload)}${extra}`;
      expect(verifyRegistryWebhookSignature({ payload, secret, signature }).valid).toBe(false);
    },
  );
});
