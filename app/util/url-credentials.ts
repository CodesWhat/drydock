/**
 * Userinfo (`user:password@`) after a scheme. The WHATWG URL parser (axios) and Joi `.uri()`
 * both accept special schemes with zero, one or two slashes (or backslashes) before the
 * authority, so the separator is optional here. The authority ends at the first `/`, `\`, `?`
 * or `#`, and userinfo runs up to the last `@` inside it, so an `@` in the password is still
 * covered and an `@` in the path, query or fragment is not mistaken for userinfo.
 */
const URL_USERINFO_PATTERN = /^([a-z][a-z0-9+.-]*:[/\\]*)[^/\\?#]*@/i;

/**
 * Scheme-less userinfo (`user:password@host[:port]`). Joi `.uri()` reads it as scheme `user` with
 * an opaque path and the URL parser sees no username, yet the registry init prepends `https://`
 * to any value not starting with `http`, which turns it into a working credential-bearing URL.
 * Values that already start with an http(s) scheme are covered by the parsed check. `mailto:` is
 * the one opaque scheme where `name@host` is an address rather than credentials.
 */
const SCHEMELESS_USERINFO_PATTERN = /^(\s*)[^/\\?#]*@/;
const URL_LIKE_KEY_PATTERN = /url|uri|host|endpoint|registry|server|domain/i;
const HTTP_SCHEME_PATTERN = /^\s*(?:https?:|mailto:)/i;

function hasSchemelessUserinfo(value: string): boolean {
  if (HTTP_SCHEME_PATTERN.test(value)) {
    return false;
  }
  const prefixed = `https://${value.trim()}`;
  try {
    const parsed = new URL(prefixed);
    return parsed.username.length > 0 || parsed.password.length > 0;
  } catch {
    return SCHEMELESS_USERINFO_PATTERN.test(value);
  }
}

function hasParsedUserinfo(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.username.length > 0 || parsed.password.length > 0;
  } catch {
    // Not parseable as an absolute URL: fall back to the textual form.
    return URL_USERINFO_PATTERN.test(value);
  }
}

export function hasUrlCredentials(value: string, allowSchemeless = true): boolean {
  return hasParsedUserinfo(value) || (allowSchemeless && hasSchemelessUserinfo(value));
}

export function stripUrlCredentials(value: string, allowSchemeless = true): string {
  if (!hasUrlCredentials(value, allowSchemeless)) {
    return value;
  }
  if (!hasParsedUserinfo(value)) {
    return value.replace(SCHEMELESS_USERINFO_PATTERN, '$1');
  }
  // Textual strip keeps the rest of the value byte for byte (no normalised trailing slash).
  const stripped = value.replace(URL_USERINFO_PATTERN, '$1');
  if (!hasUrlCredentials(stripped, allowSchemeless)) {
    return stripped;
  }
  // The parser found userinfo the textual form missed (e.g. leading whitespace it ignores).
  // Reaching here means `value` parsed, so clear it on the parsed URL instead.
  const parsed = new URL(value);
  parsed.username = '';
  parsed.password = '';
  return parsed.href;
}

/**
 * Return a copy of `value` with userinfo stripped from every string it contains. Anything that
 * is not a string, array or plain object comes back unchanged.
 */
export function redactUrlCredentialsDeep(value: unknown, urlLikeKey = false): unknown {
  if (typeof value === 'string') {
    // Scheme-less `name@host` is only read as credentials under URL-like keys, so an email
    // field such as a service account address is left alone.
    return stripUrlCredentials(value, urlLikeKey);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactUrlCredentialsDeep(entry, urlLikeKey));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        redactUrlCredentialsDeep(entry, URL_LIKE_KEY_PATTERN.test(key)),
      ]),
    );
  }
  return value;
}
