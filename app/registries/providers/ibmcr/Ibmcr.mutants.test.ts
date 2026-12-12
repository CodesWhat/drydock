import { describe, expect, test } from 'vitest';
import Ibmcr from './Ibmcr.js';

function build(configuration: Record<string, unknown> = {}) {
  const ibmcr = new Ibmcr();
  ibmcr.configuration = configuration as never;
  return ibmcr;
}

function matches(url: string) {
  return build().match({ registry: { url } });
}

const validAuth = Buffer.from('user:secret', 'utf-8').toString('base64');

describe('Ibmcr mutation guards', () => {
  describe('configuration schema', () => {
    const ibmcr = build();

    test('accepts an empty string and a plain string', () => {
      // an empty string is valid but the base class normalizes falsy values to {}
      expect(ibmcr.validateConfiguration('' as never)).toStrictEqual({});
      expect(ibmcr.validateConfiguration('anything' as never)).toBe('anything');
      expect(() => ibmcr.validateConfiguration(5 as never)).toThrow();
    });

    test('accepts a base64 auth and an empty auth', () => {
      expect(ibmcr.validateConfiguration({ auth: validAuth })).toStrictEqual({ auth: validAuth });
      expect(ibmcr.validateConfiguration({ auth: '' })).toStrictEqual({ auth: '' });
    });

    test('rejects an auth that is not base64', () => {
      expect(() => ibmcr.validateConfiguration({ auth: '!!not base64!!' })).toThrow();
    });

    test('requires login and password together', () => {
      expect(() => ibmcr.validateConfiguration({ login: 'user' })).toThrow();
      expect(() => ibmcr.validateConfiguration({ password: 'secret' })).toThrow();
    });

    test('rejects auth combined with login, password or apikey', () => {
      expect(() =>
        ibmcr.validateConfiguration({ login: 'user', password: 'secret', auth: validAuth }),
      ).toThrow();
      expect(() => ibmcr.validateConfiguration({ apikey: 'key', auth: validAuth })).toThrow();
    });

    test('rejects apikey combined with password or login', () => {
      expect(() => ibmcr.validateConfiguration({ apikey: 'key', password: 'secret' })).toThrow();
      expect(() => ibmcr.validateConfiguration({ apikey: 'key', login: 'user' })).toThrow();
      expect(() =>
        ibmcr.validateConfiguration({ apikey: 'key', login: 'user', password: 'secret' }),
      ).toThrow();
    });

    test('rejects unknown keys', () => {
      expect(() => ibmcr.validateConfiguration({ nope: 'x' })).toThrow();
    });

    describe('every forbidden credential pair is reported on its own', () => {
      // Several pairs are also covered by the login/password pairing rule, so a
      // plain throw can't tell them apart. Collect every violation instead.
      function violations(configuration: Record<string, unknown>): string[] {
        const { error } = ibmcr.getConfigurationSchema().validate(configuration, {
          abortEarly: false,
        });
        const messages: string[] = [];
        const collect = (details: { message: string; context?: { details?: unknown } }[]) => {
          for (const detail of details) {
            messages.push(detail.message);
            if (Array.isArray(detail.context?.details)) {
              collect(detail.context.details as never);
            }
          }
        };
        collect((error?.details ?? []) as never);
        return messages;
      }

      const everything = {
        login: 'user',
        password: 'secret',
        apikey: 'key',
        auth: validAuth,
      };

      test.each([
        ['login', 'auth'],
        ['password', 'auth'],
        ['apikey', 'auth'],
        ['apikey', 'password'],
        ['apikey', 'login'],
      ])('forbids %s together with %s', (key, peer) => {
        expect(violations(everything)).toContain(`"${key}" conflict with forbidden peer "${peer}"`);
      });
    });
  });

  describe('init', () => {
    test('does nothing without an apikey', () => {
      const ibmcr = build({ login: 'user', password: 'secret' });
      ibmcr.init();
      expect(ibmcr.configuration).toStrictEqual({ login: 'user', password: 'secret' });
    });

    test('does nothing with an empty configuration', () => {
      const ibmcr = build({});
      ibmcr.init();
      expect(ibmcr.configuration).toStrictEqual({});
    });

    test('does not overwrite an existing password', () => {
      const ibmcr = build({ apikey: 'key', login: 'user', password: 'secret' });
      ibmcr.init();
      expect(ibmcr.configuration).toStrictEqual({
        apikey: 'key',
        login: 'user',
        password: 'secret',
      });
    });

    test('does not map the apikey when an auth is present', () => {
      const ibmcr = build({ apikey: 'key', auth: validAuth });
      ibmcr.init();
      expect(ibmcr.configuration).toStrictEqual({ apikey: 'key', auth: validAuth });
    });

    test('does not touch a password-only configuration', () => {
      const ibmcr = build({ password: 'secret' });
      ibmcr.init();
      expect(ibmcr.configuration).toStrictEqual({ password: 'secret' });
    });

    test('maps the apikey to iamapikey credentials', () => {
      const ibmcr = build({ apikey: 'key' });
      ibmcr.init();
      expect(ibmcr.configuration).toStrictEqual({
        apikey: 'key',
        login: 'iamapikey',
        password: 'key',
      });
    });
  });

  test('maskConfiguration redacts password, auth and apikey and leaves login visible', () => {
    const ibmcr = build({ login: 'user', password: 'secret', auth: validAuth, apikey: 'key' });
    expect(ibmcr.maskConfiguration()).toStrictEqual({
      login: 'user',
      password: '[REDACTED]',
      auth: '[REDACTED]',
      apikey: '[REDACTED]',
    });
  });

  describe('match', () => {
    test('matches the bare icr.io domain and regional subdomains', () => {
      expect(matches('icr.io')).toBe(true);
      expect(matches('us.icr.io')).toBe(true);
      expect(matches('private.eu-de.icr.io')).toBe(true);
      expect(matches('US.ICR.IO')).toBe(true);
    });

    test('does not match hostnames that merely end in icr.io', () => {
      expect(matches('myicr.io')).toBe(false);
      expect(matches('evilicr.io')).toBe(false);
      expect(matches('us.icr.io.example.org')).toBe(false);
    });

    test('does not match hostnames that merely start with icr.io', () => {
      expect(matches('icr.io.example.org')).toBe(false);
      expect(matches('icr.ioo')).toBe(false);
    });

    test('does not match a hostname with an invalid label character before the domain', () => {
      expect(matches('us_east.icr.io')).toBe(false);
    });
  });

  test('normalizeImage appends the v2 endpoint', () => {
    expect(
      build().normalizeImage({ name: 'ns/repo', registry: { url: 'us.icr.io' } }),
    ).toStrictEqual({ name: 'ns/repo', registry: { url: 'https://us.icr.io/v2' } });
  });

  test('authenticate uses the configured auth value when present', async () => {
    const ibmcr = build({ auth: validAuth });
    await expect(
      ibmcr.authenticate({ registry: { url: 'us.icr.io' } }, { headers: {} }),
    ).resolves.toStrictEqual({ headers: { Authorization: `Basic ${validAuth}` } });
  });
});
