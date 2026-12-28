export const DEFAULT_OIDC_SCOPE = 'openid email profile';

/** RFC 6749 section 3.3 scope-token: printable ASCII without space, quote or backslash. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const MAX_SCOPE_TOKENS = 20;

export function splitOidcScope(value: string): string[] {
  return value.split(/\s+/).filter((token) => token !== '');
}

export type OidcScopeResult = { scope: string } | { error: string };

/**
 * Normalise a `SCOPE` value: tokens de-duplicated in order, `openid` always
 * present (prepended when the user left it out).
 */
export function parseOidcScope(value: string): OidcScopeResult {
  const tokens = [...new Set(splitOidcScope(value))];
  if (tokens.length === 0) {
    return { error: '"scope" must list at least one scope, for example "openid email profile"' };
  }
  const invalid = tokens.find((token) => !SCOPE_TOKEN.test(token));
  if (invalid !== undefined) {
    return { error: '"scope" contains a token that is not a valid RFC 6749 scope-token' };
  }
  if (!tokens.includes('openid')) {
    tokens.unshift('openid');
  }
  if (tokens.length > MAX_SCOPE_TOKENS) {
    return { error: `"scope" must list at most ${MAX_SCOPE_TOKENS} scopes` };
  }
  return { scope: tokens.join(' ') };
}
