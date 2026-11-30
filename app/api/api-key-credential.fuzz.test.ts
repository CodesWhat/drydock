import { createHash } from 'node:crypto';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import {
  API_KEY_PATTERN,
  API_KEY_PREFIX,
  hashApiKeySecret,
  parseApiKey,
} from '../store/api-key.js';
import { extractApiKeyCredential } from './api-key-credential.js';

const hex12 = fc.stringMatching(/^[0-9a-f]{12}$/);
const secret43 = fc.stringMatching(/^[A-Za-z0-9_-]{43}$/);

describe('api key credential fuzz tests', () => {
  it('parses a well-formed credential', () => {
    const credential = `${API_KEY_PREFIX}0123456789ab_${'A'.repeat(43)}`;
    expect(parseApiKey(credential)).toEqual({ keyId: '0123456789ab', secret: 'A'.repeat(43) });
  });

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 200 })])(
    'parseApiKey never throws and only accepts the exact credential shape',
    (value) => {
      const parsed = parseApiKey(value);
      if (parsed === null) {
        expect(API_KEY_PATTERN.test(value)).toBe(false);
      } else {
        expect(`${API_KEY_PREFIX}${parsed.keyId}_${parsed.secret}`).toBe(value);
      }
    },
  );

  fcTest.prop([hex12, secret43])(
    'parseApiKey round-trips generated credentials',
    (keyId, secret) => {
      expect(parseApiKey(`${API_KEY_PREFIX}${keyId}_${secret}`)).toEqual({ keyId, secret });
    },
  );

  fcTest.prop([hex12, secret43, fc.constantFrom('\n', ' ', '\t', '\0', 'x'), fc.boolean()])(
    'parseApiKey rejects credentials with anything around them',
    (keyId, secret, junk, leading) => {
      const credential = `${API_KEY_PREFIX}${keyId}_${secret}`;
      expect(parseApiKey(leading ? `${junk}${credential}` : `${credential}${junk}`)).toBeNull();
    },
  );

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 100 })])(
    'hashApiKeySecret is a deterministic base64 sha256',
    (secret) => {
      const hash = hashApiKeySecret(secret);
      expect(hash).toBe(createHash('sha256').update(secret, 'utf8').digest('base64'));
      expect(Buffer.from(hash, 'base64')).toHaveLength(32);
    },
  );

  fcTest.prop([fc.anything()])(
    'extractApiKeyCredential never throws on arbitrary authorization header values',
    (authorization) => {
      const credential = extractApiKeyCredential({ headers: { authorization } });
      expect(credential === undefined || credential.startsWith(API_KEY_PREFIX)).toBe(true);
    },
  );

  // Express always hands over a request object; headers is the only field read.
  fcTest.prop([fc.record({ headers: fc.anything() }, { requiredKeys: [] })])(
    'extractApiKeyCredential never throws on request-shaped carriers',
    (carrier) => {
      expect(() =>
        extractApiKeyCredential(carrier as Parameters<typeof extractApiKeyCredential>[0]),
      ).not.toThrow();
    },
  );

  fcTest.prop([
    hex12,
    secret43,
    fc.constantFrom('Bearer', 'bearer', 'BEARER', 'bEaReR'),
    fc.constantFrom('', ' ', '  ', '\t'),
    fc.constantFrom('', ' ', '\t'),
    fc.boolean(),
  ])(
    'extractApiKeyCredential recovers a presented key from any scheme casing and spacing',
    (keyId, secret, scheme, extraBefore, extraAfter, asArray) => {
      const credential = `${API_KEY_PREFIX}${keyId}_${secret}`;
      const header = `${scheme} ${extraBefore}${credential}${extraAfter}`;
      const authorization = asArray ? [header, 'Bearer other'] : header;
      expect(extractApiKeyCredential({ headers: { authorization } })).toBe(credential);
    },
  );

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 80 }), hex12, secret43])(
    'extractApiKeyCredential ignores non-Bearer schemes',
    (scheme, keyId, secret) => {
      fc.pre(scheme.toLowerCase() !== 'bearer' && !scheme.includes(' '));
      const header = `${scheme} ${API_KEY_PREFIX}${keyId}_${secret}`;
      expect(extractApiKeyCredential({ headers: { authorization: header } })).toBeUndefined();
    },
  );
});
