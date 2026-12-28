import type { Container } from '../types/container';
import { getContainerActionIdentityKey } from './container-action-key';

/** Mirrors app/model/container-group.ts, highest priority first. */
const STACK_LABELS = [
  'dd.group',
  'com.docker.compose.project',
  'com.docker.stack.namespace',
] as const;

type StackSource = Pick<Container, 'id' | 'identityKey' | 'name' | 'agent' | 'watcher' | 'labels'>;

/** The stack a container shows under, or '' for none. A manual group wins over labels. */
export function getContainerStack(
  container: Partial<StackSource>,
  manualGroups: Readonly<Record<string, string>> = {},
): string {
  const manual = manualGroups[getContainerActionIdentityKey(container)];
  if (manual) return manual;
  for (const label of STACK_LABELS) {
    const name = container.labels?.[label];
    if (typeof name === 'string') return name;
  }
  return '';
}

/**
 * The networks a container is attached to, deduplicated and sorted. `undefined` means
 * the source didn't report networks, which is different from being on none.
 */
export function getContainerNetworks(container: {
  details?: { networks?: readonly string[] };
}): string[] | undefined {
  const networks = container.details?.networks;
  // Docker lists "none" as a network; it connects the container to nothing.
  return networks && [...new Set(networks)].filter((name) => name && name !== 'none').sort();
}

type NetworkSource = {
  id: string;
  identityKey?: string;
  name: string;
  agent?: string;
  watcher?: string;
  details?: { networks?: readonly string[]; networkParent?: string };
};

export interface ResolvedNetworks<T> {
  /** undefined when networks weren't reported. */
  networks: string[] | undefined;
  /** The container whose network this one uses. */
  parent?: T;
  /** It uses another container's network, and that container isn't there. */
  missing?: true;
}

export function getContainerNetworkScope(
  container: Pick<NetworkSource, 'agent' | 'watcher'>,
): string {
  return JSON.stringify([container.agent ?? '', container.watcher ?? '']);
}

/**
 * Resolve each container's networks, following `network_mode: container:<ref>` to the
 * container that owns the namespace. Docker accepts an id, a short id or a name.
 */
export function createNetworkResolver<T extends NetworkSource>(containers: readonly T[]) {
  const hosts = new Map<string, T[]>();
  for (const container of containers) {
    const key = getContainerNetworkScope(container);
    const members = hosts.get(key);
    if (members) members.push(container);
    else hosts.set(key, [container]);
  }

  const find = (child: NetworkSource, reference: string) => {
    const members = hosts.get(getContainerNetworkScope(child)) ?? [];
    return (
      members.find((container) => container.id === reference) ??
      members.find((container) => container.identityKey?.endsWith(`::${reference}`)) ??
      members.find((container) => reference.length >= 12 && container.id.startsWith(reference)) ??
      members.find(
        (container) => !container.identityKey?.includes('::') && container.name === reference,
      )
    );
  };

  return (container: T): ResolvedNetworks<T> => {
    let owner = container;
    const seen = new Set([container]);
    while (owner.details?.networkParent) {
      const next = find(owner, owner.details.networkParent);
      if (!next || seen.has(next)) return { networks: [], missing: true };
      seen.add(next);
      owner = next;
    }
    const networks = getContainerNetworks(owner);
    return owner === container ? { networks } : { networks, parent: owner };
  };
}
