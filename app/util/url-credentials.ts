/**
 * Userinfo (`user:password@`) after a scheme. The WHATWG URL parser (axios) and Joi `.uri()`
 * both accept special schemes with zero, one or two slashes (or backslashes) before the
 * authority, so the separator is optional here. The authority ends at the first `/`, `\`, `?`
 * or `#`, and userinfo runs up to the last `@` inside it, so an `@` in the password is still
 * covered and an `@` in the path, query or fragment is not mistaken for userinfo.
 */
const URL_USERINFO_PATTERN = /^([a-z][a-z0-9+.-]*:[/\\]*)[^/\\?#]*@/i;

export function hasUrlCredentials(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.username.length > 0 || parsed.password.length > 0;
  } catch {
    // Not parseable as an absolute URL: fall back to the textual form.
    return URL_USERINFO_PATTERN.test(value);
  }
}

export function stripUrlCredentials(value: string): string {
  if (!hasUrlCredentials(value)) {
    return value;
  }
  // Textual strip keeps the rest of the value byte for byte (no normalised trailing slash).
  const stripped = value.replace(URL_USERINFO_PATTERN, '$1');
  if (!hasUrlCredentials(stripped)) {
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
export function redactUrlCredentialsDeep(value: unknown): unknown {
  if (typeof value === 'string') {
    return stripUrlCredentials(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactUrlCredentialsDeep(entry));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactUrlCredentialsDeep(entry)]),
    );
  }
  return value;
}
