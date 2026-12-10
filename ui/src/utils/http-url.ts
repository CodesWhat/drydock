/** True for an absolute http(s) URL with a host, the only links a release note may use.
 * Parses the raw value, as callers render it in an href: no trimming. */
export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
