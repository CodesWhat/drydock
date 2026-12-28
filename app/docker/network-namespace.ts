/** `HostConfig.NetworkMode` prefix of a container that uses another container's network. */
export const NETWORK_NAMESPACE_PREFIX = 'container:';

/** The id or name of the container whose network namespace a network mode borrows. */
export function getNetworkNamespaceReference(networkMode: unknown): string | undefined {
  if (typeof networkMode !== 'string' || !networkMode.startsWith(NETWORK_NAMESPACE_PREFIX)) {
    return undefined;
  }
  return networkMode.slice(NETWORK_NAMESPACE_PREFIX.length) || undefined;
}
