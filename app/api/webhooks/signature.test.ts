import { createHmac } from 'node:crypto';
import { verifyRegistryWebhookSignature } from './signature.js';

function signPayload(payload: Buffer, secret: string) {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

describe('verifyRegistryWebhookSignature', () => {
  test('returns valid=true for a correct signature', () => {
    const payload = Buffer.from('{"event":"push"}');
    const secret = 'super-secret';
    const signature = `sha256=${signPayload(payload, secret)}`;

    expect(
      verifyRegistryWebhookSignature({
        payload,
        secret,
        signature,
      }),
    ).toStrictEqual({ valid: true });
  });

  test('returns valid=false for an incorrect signature', () => {
    const payload = Buffer.from('{"event":"push"}');

    expect(
      verifyRegistryWebhookSignature({
        payload,
        secret: 'super-secret',
        signature: 'sha256=0000',
      }),
    ).toStrictEqual({ valid: false, reason: 'invalid-signature' });
  });

  test('returns missing-signature when signature is not provided', () => {
    const payload = Buffer.from('{"event":"push"}');

    expect(
      verifyRegistryWebhookSignature({
        payload,
        secret: 'super-secret',
        signature: undefined,
      }),
    ).toStrictEqual({ valid: false, reason: 'missing-signature' });
  });

  test('treats blank signatures as missing', () => {
    const payload = Buffer.from('{"event":"push"}');

    expect(
      verifyRegistryWebhookSignature({
        payload,
        secret: 'super-secret',
        signature: '   ',
      }),
    ).toStrictEqual({ valid: false, reason: 'missing-signature' });
  });

  test('returns missing-secret when secret is not configured', () => {
    const payload = Buffer.from('{"event":"push"}');

    expect(
      verifyRegistryWebhookSignature({
        payload,
        secret: '',
        signature: 'sha256=abcd',
      }),
    ).toStrictEqual({ valid: false, reason: 'missing-secret' });
  });

  test('accepts raw hex signatures without the sha256= prefix', () => {
    const payload = Buffer.from('{"event":"push"}');
    const secret = 'super-secret';
    const signature = signPayload(payload, secret);

    expect(
      verifyRegistryWebhookSignature({
        payload,
        secret,
        signature,
      }),
    ).toStrictEqual({ valid: true });
  });

  test('returns invalid-signature for same-length but mismatched signatures', () => {
    const payload = Buffer.from('{"event":"push"}');
    const secret = 'super-secret';
    const signature = signPayload(payload, secret);
    const mismatchedSignature = `${signature.slice(0, -1)}${signature.endsWith('0') ? '1' : '0'}`;

    expect(
      verifyRegistryWebhookSignature({
        payload,
        secret,
        signature: `sha256=${mismatchedSignature}`,
      }),
    ).toStrictEqual({ valid: false, reason: 'invalid-signature' });
  });

  test('treats malformed non-hex signatures as missing signatures', () => {
    const payload = Buffer.from('{"event":"push"}');

    expect(
      verifyRegistryWebhookSignature({
        payload,
        secret: 'super-secret',
        signature: 'sha256=this-is-not-hex',
      }),
    ).toStrictEqual({ valid: false, reason: 'missing-signature' });
  });

  test('rejects a valid signature followed by one extra hex digit', () => {
    const payload = Buffer.from('{"event":"push"}');
    const secret = 'super-secret';
    const signature = signPayload(payload, secret);

    expect(
      verifyRegistryWebhookSignature({ payload, secret, signature: `${signature}a` }),
    ).toStrictEqual({ valid: false, reason: 'invalid-signature' });
    expect(
      verifyRegistryWebhookSignature({ payload, secret, signature: `sha256=${signature}0` }),
    ).toStrictEqual({ valid: false, reason: 'invalid-signature' });
  });

  test('rejects a valid signature followed by a non-hex character', () => {
    const payload = Buffer.from('{"event":"push"}');
    const secret = 'super-secret';
    const signature = signPayload(payload, secret);

    expect(
      verifyRegistryWebhookSignature({ payload, secret, signature: `${signature}g` }).valid,
    ).toBe(false);
  });

  test.each([
    ['before', (hex: string) => `zz${hex}`],
    ['after', (hex: string) => `${hex}zz`],
  ])('treats hex with junk %s it as a missing signature', (_name, wrap) => {
    const payload = Buffer.from('{"event":"push"}');
    const secret = 'super-secret';

    expect(
      verifyRegistryWebhookSignature({
        payload,
        secret,
        signature: `sha256=${wrap(signPayload(payload, secret))}`,
      }),
    ).toStrictEqual({ valid: false, reason: 'missing-signature' });
  });
});
