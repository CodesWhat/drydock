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
// Leading slashes are kept with the prefix: `//user:pw@host` is protocol-relative userinfo.
const SCHEMELESS_USERINFO_PATTERN = /^(\s*[/\\]*)[^/\\?#]*@/;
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
    // The URL parser skips leading whitespace, so the anchored pattern has to as well.
    return URL_USERINFO_PATTERN.test(value.trimStart());
  }
}

export function hasUrlCredentials(value: string): boolean {
  return hasParsedUserinfo(value) || hasSchemelessUserinfo(value);
}

export function stripUrlCredentials(value: string): string {
  if (!hasUrlCredentials(value)) {
    return value;
  }
  if (!hasParsedUserinfo(value)) {
    return value.replace(SCHEMELESS_USERINFO_PATTERN, '$1');
  }
  // Textual strip keeps the rest of the value byte for byte (no normalised trailing slash).
  const stripped = value.replace(URL_USERINFO_PATTERN, '$1');
  if (!hasUrlCredentials(stripped)) {
    return stripped;
  }
  const trimmed = value.trimStart();
  const strippedTrimmed = trimmed.replace(URL_USERINFO_PATTERN, '$1');
  if (strippedTrimmed !== trimmed && !hasUrlCredentials(strippedTrimmed)) {
    return strippedTrimmed;
  }
  // The parser found userinfo the textual form missed (e.g. leading whitespace it ignores).
  // Reaching here means `value` parsed, so clear it on the parsed URL instead.
  const parsed = new URL(value);
  parsed.username = '';
  parsed.password = '';
  return parsed.href;
}

/**
 * An email address (`name@host`, no scheme, port, password or path). Registry configuration
 * carries them in fields like a service account's `clientemail`, where the part before the `@` is
 * an identity to show, not userinfo to strip.
 */
const EMAIL_SHAPED_PATTERN = /^[^\s:/\\?#@]+@[^\s:/\\?#@]+$/;

/** Option names that hold a URL or host, where an `@` really does introduce userinfo. */
const URL_OPTION_NAME_PATTERN = /url|uri|host|endpoint/i;

/**
 * Return a copy of `value` with userinfo stripped from every string it contains. Anything that
 * is not a string, array or plain object comes back unchanged. An email-shaped string is kept
 * unless it sits under an option whose name says it holds a URL or host.
 */
export function redactUrlCredentialsDeep(value: unknown, optionName?: string): unknown {
  if (typeof value === 'string') {
    if (
      EMAIL_SHAPED_PATTERN.test(value) &&
      !(optionName !== undefined && URL_OPTION_NAME_PATTERN.test(optionName))
    ) {
      return value;
    }
    return stripUrlCredentials(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactUrlCredentialsDeep(entry, optionName));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactUrlCredentialsDeep(entry, key)]),
    );
  }
  return value;
}
