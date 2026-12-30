/** Prefix of a network, PID or IPC mode that uses another container's namespace. */
export const NETWORK_NAMESPACE_PREFIX = 'container:';

/** The id or name of the container whose namespace a mode borrows. */
export function getNetworkNamespaceReference(networkMode: unknown): string | undefined {
  if (typeof networkMode !== 'string' || !networkMode.startsWith(NETWORK_NAMESPACE_PREFIX)) {
    return undefined;
  }
  return networkMode.slice(NETWORK_NAMESPACE_PREFIX.length) || undefined;
}
