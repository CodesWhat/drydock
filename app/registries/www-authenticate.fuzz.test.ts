import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { parseBearerChallenge } from './www-authenticate.js';

const prototypeKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

function quote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

const paramValue = fc.string({ unit: 'binary', maxLength: 60 });
const nonEmptyValue = paramValue.filter((value) => value.length > 0);

describe('registries/www-authenticate fuzz tests', () => {
  it('parses a canonical Docker Hub challenge', () => {
    expect(
      parseBearerChallenge(
        'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"',
      ),
    ).toEqual({
      realm: 'https://auth.docker.io/token',
      service: 'registry.docker.io',
      scope: 'repository:library/nginx:pull',
    });
  });

  fcTest.prop([fc.string({ unit: 'binary', maxLength: 300 })])(
    'never throws and only returns a challenge with a non-empty realm',
    (header) => {
      const result = parseBearerChallenge(header);
      if (result !== undefined) {
        expect(typeof result.realm).toBe('string');
        expect(result.realm.length).toBeGreaterThan(0);
        expect(result.service === undefined || typeof result.service === 'string').toBe(true);
        expect(result.scope === undefined || typeof result.scope === 'string').toBe(true);
        expect(
          Object.keys(result).every((key) => ['realm', 'service', 'scope'].includes(key)),
        ).toBe(true);
      }
    },
  );

  fcTest.prop([fc.anything()])('never throws on non-string header values', (header) => {
    expect(() => parseBearerChallenge(header as string | undefined)).not.toThrow();
  });

  fcTest.prop([
    nonEmptyValue,
    fc.option(paramValue, { nil: undefined }),
    fc.option(paramValue, { nil: undefined }),
  ])(
    'round-trips quoted realm, service and scope, including quotes and backslashes',
    (realm, service, scope) => {
      const params = [`realm=${quote(realm)}`];
      if (service !== undefined) params.push(`service=${quote(service)}`);
      if (scope !== undefined) params.push(`scope=${quote(scope)}`);
      const result = parseBearerChallenge(`Bearer ${params.join(',')}`);
      expect(result).toEqual({
        realm,
        ...(service === undefined ? {} : { service }),
        ...(scope === undefined ? {} : { scope }),
      });
    },
  );

  fcTest.prop([nonEmptyValue, fc.constantFrom('bearer', 'BEARER', 'Bearer', 'bEaReR')])(
    'matches the Bearer scheme case-insensitively and finds it behind another challenge',
    (realm, scheme) => {
      const result = parseBearerChallenge(
        `Basic realm="registry", ${scheme} realm=${quote(realm)}`,
      );
      expect(result?.realm).toBe(realm);
    },
  );

  fcTest.prop([nonEmptyValue])('ignores a Basic-only challenge', (realm) => {
    expect(parseBearerChallenge(`Basic realm=${quote(realm)}`)).toBeUndefined();
  });

  fcTest.prop([
    fc.constantFrom('__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty'),
    fc.string({ maxLength: 20 }),
  ])('does not pollute Object.prototype through hostile parameter names', (key, value) => {
    const header = `Bearer ${key}=${quote(value)},realm="https://auth.example/token",${key}={"polluted":true}`;
    const result = parseBearerChallenge(header);
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeKeysBefore);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(result ?? {})).toBe(Object.prototype);
    expect(result?.realm).toBe('https://auth.example/token');
  });
});
