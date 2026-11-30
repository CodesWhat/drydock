/**
 * Canonical `host[:port]` of a registry URL or bare host, lowercased, with the
 * scheme, path and default port dropped. Used to decide whether two registry
 * references point at the same server before a credential is bound to it.
 */
export function getRegistryAuthority(value: string): string {
  const withProtocol = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const parsedUrl = new URL(withProtocol);
    const hostname = parsedUrl.hostname.toLowerCase();
    const isDefaultHttpPort = parsedUrl.protocol === 'http:' && parsedUrl.port === '80';
    const isDefaultHttpsPort = parsedUrl.protocol === 'https:' && parsedUrl.port === '443';
    if (!parsedUrl.port || isDefaultHttpPort || isDefaultHttpsPort) {
      return hostname;
    }
    return `${hostname}:${parsedUrl.port}`;
  } catch {
    return value
      .replace(/^https?:\/\//i, '')
      .split('/')[0]
      .toLowerCase();
  }
}
