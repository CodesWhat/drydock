// Userinfo (`user:password@`) in a URL authority. The authority ends at the first `/`, `?` or
// `#`, and userinfo runs up to the last `@` inside it.
const URL_USERINFO_PATTERN = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i;

/**
 * Return a copy of `value` with userinfo stripped from every string it contains. The server
 * already strips it; this keeps a credential-bearing URL out of the last-known cache when an
 * older server or an entry saved by an earlier build still carries one.
 */
export function redactUrlCredentialsDeep<T>(value: T): T;
export function redactUrlCredentialsDeep(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(URL_USERINFO_PATTERN, '$1');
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
