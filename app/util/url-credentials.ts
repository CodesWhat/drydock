/**
 * Userinfo (`user:password@`) embedded in a URL authority. The authority ends at the first
 * `/`, `?` or `#`, and userinfo runs up to the last `@` inside it, so an `@` in the password
 * is still covered and an `@` in the path, query or fragment is not mistaken for userinfo.
 */
const URL_USERINFO_PATTERN = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i;

export function hasUrlCredentials(value: string): boolean {
  return URL_USERINFO_PATTERN.test(value);
}

export function stripUrlCredentials(value: string): string {
  return value.replace(URL_USERINFO_PATTERN, '$1');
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
