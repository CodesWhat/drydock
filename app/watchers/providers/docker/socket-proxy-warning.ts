export const SOCKET_PROXY_DOCS_URL = 'https://getdrydock.com/docs/guides/socket-proxy';

interface WarnableLog {
  warn: (message: string) => void;
}

interface SocketProxyWarningConfiguration {
  name: string;
  socket: string;
  host?: string;
  proxywarning?: boolean;
}

/**
 * Warn once per watcher at startup when it talks to the Docker daemon
 * through a local Unix socket instead of a proxy endpoint. A watcher with a
 * `host` (http, https or ssh) is already going over the network, so it is
 * never warned. `DD_WATCHER_<NAME>_PROXYWARNING=false` silences it, for
 * example when the socket path is itself a sockguard listener. Kept in its
 * own module so Docker.ts only needs the import and a single call site.
 */
export function warnIfSocketNotProxied(
  configuration: SocketProxyWarningConfiguration,
  log: WarnableLog,
): void {
  if (configuration.host || configuration.proxywarning === false) {
    return;
  }
  log.warn(
    `Watcher '${configuration.name}' connects straight to the Docker socket (${configuration.socket}), ` +
      'which gives Drydock full control of the Docker daemon. Put a socket proxy such as ' +
      `sockguard in front of it and point the watcher at the proxy host. See ${SOCKET_PROXY_DOCS_URL}. ` +
      `To silence this warning, set DD_WATCHER_${configuration.name.toUpperCase()}_PROXYWARNING=false.`,
  );
}
