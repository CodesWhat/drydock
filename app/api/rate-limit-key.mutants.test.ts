import type { AuthenticatedPrincipal } from './principal.js';
import {
  getAuthenticatedRouteRateLimitKey,
  getIpRateLimitKey,
  isIdentityAwareRateLimitKeyingEnabled,
} from './rate-limit-key.js';

describe('rate-limit-key mutants', () => {
  test('a basic principal never buckets on the session id carried by the request', () => {
    const key = getAuthenticatedRouteRateLimitKey({
      ip: '198.51.100.7',
      sessionID: 'pre-auth-session',
      principal: { kind: 'basic', username: 'alice' } as AuthenticatedPrincipal,
    });
    expect(key).toBe('user:alice');
  });

  test('an oidc principal never buckets on the session id carried by the request', () => {
    const key = getAuthenticatedRouteRateLimitKey({
      ip: '198.51.100.7',
      sessionID: 'pre-auth-session',
      principal: { kind: 'oidc', username: 'carol' } as AuthenticatedPrincipal,
    });
    expect(key).toBe('user:carol');
  });

  test('a session principal buckets on its own session id, not its username', () => {
    const key = getAuthenticatedRouteRateLimitKey({
      ip: '198.51.100.7',
      sessionID: '  sid-1  ',
      principal: { kind: 'session', username: 'alice' } as AuthenticatedPrincipal,
    });
    expect(key).toBe('session:sid-1');
  });

  test('two api keys sharing a display name get separate buckets', () => {
    const principalFor = (keyId: string) =>
      ({
        kind: 'api-key',
        username: 'automation',
        keyId,
        scopes: [],
        parentKeyId: null,
      }) as AuthenticatedPrincipal;
    const a = getAuthenticatedRouteRateLimitKey({
      ip: '198.51.100.7',
      sessionID: 'same-session',
      principal: principalFor('key-a'),
    });
    const b = getAuthenticatedRouteRateLimitKey({
      ip: '198.51.100.7',
      sessionID: 'same-session',
      principal: principalFor('key-b'),
    });
    expect(a).toBe('apikey:key-a');
    expect(b).toBe('apikey:key-b');
  });

  test('a whitespace-only username falls back to the ip bucket', () => {
    expect(
      getAuthenticatedRouteRateLimitKey({
        ip: '198.51.100.7',
        principal: { kind: 'basic', username: '   ' } as AuthenticatedPrincipal,
      }),
    ).toBe('ip:198.51.100.7');
  });

  test('a whitespace-only ip falls through to the socket address', () => {
    expect(getIpRateLimitKey({ ip: '   ', socket: { remoteAddress: ' 203.0.113.9 ' } })).toBe(
      'ip:203.0.113.9',
    );
  });

  test('a whitespace-only ip and no socket address is the unknown bucket', () => {
    expect(getIpRateLimitKey({ ip: '   ', socket: { remoteAddress: '  ' } })).toBe('ip:unknown');
  });

  test('identity keying is off for a missing or non-object configuration', () => {
    expect(isIdentityAwareRateLimitKeyingEnabled(null)).toBe(false);
    expect(isIdentityAwareRateLimitKeyingEnabled(undefined)).toBe(false);
    expect(isIdentityAwareRateLimitKeyingEnabled('on' as unknown as Record<string, unknown>)).toBe(
      false,
    );
  });

  test('identity keying needs identitykeying to be exactly true', () => {
    expect(isIdentityAwareRateLimitKeyingEnabled({ ratelimit: { identitykeying: true } })).toBe(
      true,
    );
    expect(isIdentityAwareRateLimitKeyingEnabled({ ratelimit: { identitykeying: 'true' } })).toBe(
      false,
    );
    expect(isIdentityAwareRateLimitKeyingEnabled({})).toBe(false);
  });
});
