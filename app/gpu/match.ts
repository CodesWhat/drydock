/**
 * Which containers belong on which GPU. Two facts say so: the inspect data says
 * which cards a container was handed, and an exporter that attributes processes
 * says which container holds how much memory. Nothing is guessed: an assignment
 * that does not identify a card matches none, unless its host has exactly one card
 * of that vendor, and a container ID has to match exactly on the same host.
 */
import type { ContainerGpuAssignment } from '../model/container.js';
import { type GpuMemoryHolder, type GpuVendor, normalizeGpuUuid } from './adapters.js';

export interface GpuHostKey {
  watcher: string;
  agent: string | null;
}

interface MatchableGpu extends GpuHostKey {
  id: string;
  vendor: GpuVendor;
  index: number | null;
  uuid: string | null;
  holders: GpuMemoryHolder[] | null;
  stale: boolean;
}

export interface GpuContainerCandidate {
  id: string;
  name: string;
  watcher: string;
  agent?: string;
  status?: string;
  gpus?: ContainerGpuAssignment[];
}

export interface GpuContainerReference {
  id: string;
  name: string;
  /** GPU memory this container holds on the card, when the exporter says. */
  memoryBytes?: number;
}

/**
 * `no-source`: nothing scrapes its host. `unidentified`: the assignment names no
 * particular card. `not-reported`: the card it names is not in the exporter output.
 */
type GpuUnmatchedReason = 'no-source' | 'unidentified' | 'not-reported';

export interface GpuUnmatchedContainer extends GpuHostKey {
  id: string;
  name: string;
  reason: GpuUnmatchedReason;
}

/** States in which a container holds nothing on the card. */
const RELEASED_STATES: ReadonlySet<string> = new Set(['created', 'exited', 'dead', 'removing']);

const SHORT_ID_LENGTH = 12;

function hostKey(watcher: string, agent: string | null | undefined): string {
  return JSON.stringify([agent ?? '', watcher]);
}

function selects(assignment: ContainerGpuAssignment, gpu: MatchableGpu, peers: number): boolean {
  if (assignment.vendor !== gpu.vendor) {
    return false;
  }
  switch (assignment.by) {
    case 'all':
      return true;
    case 'index':
      return gpu.index === Number(assignment.value);
    case 'count':
      return gpu.index !== null && gpu.index < Number(assignment.value);
    case 'uuid':
      return (
        gpu.uuid !== null &&
        normalizeGpuUuid(gpu.uuid) === normalizeGpuUuid(String(assignment.value))
      );
    default:
      return peers === 1;
  }
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) {
      group.push(item);
    } else {
      groups.set(key(item), [item]);
    }
  }
  return groups;
}

/** Bytes per container of this host, for the holders whose ID names exactly one. */
function heldBytes(
  holders: readonly GpuMemoryHolder[],
  containers: readonly GpuContainerCandidate[],
): Map<GpuContainerCandidate, number> {
  const held = new Map<GpuContainerCandidate, number>();
  for (const { containerId, bytes } of holders) {
    const named = containers.filter((container) =>
      containerId.length === SHORT_ID_LENGTH
        ? container.id.startsWith(containerId)
        : container.id === containerId,
    );
    if (named.length === 1) {
      held.set(named[0], (held.get(named[0]) ?? 0) + bytes);
    }
  }
  return held;
}

function compareReferences(a: GpuContainerReference, b: GpuContainerReference): number {
  return (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1) || a.name.localeCompare(b.name);
}

function unmatchedReason(
  assignments: readonly ContainerGpuAssignment[],
  onHost: readonly MatchableGpu[],
): GpuUnmatchedReason {
  const ambiguous = assignments.some(
    (assignment) =>
      assignment.by === 'unknown' &&
      onHost.filter((gpu) => gpu.vendor === assignment.vendor).length > 1,
  );
  return ambiguous ? 'unidentified' : 'not-reported';
}

function referencesForGpu(
  gpu: MatchableGpu,
  containers: readonly GpuContainerCandidate[],
  onHost: readonly MatchableGpu[],
  matched: Set<GpuContainerCandidate>,
): GpuContainerReference[] {
  const peers = onHost.filter((other) => other.vendor === gpu.vendor).length;
  const held = heldBytes(gpu.stale ? [] : (gpu.holders ?? []), containers);
  const references: GpuContainerReference[] = [];
  for (const container of containers) {
    const memoryBytes = held.get(container);
    const available = !RELEASED_STATES.has(container.status ?? '');
    const given =
      available && (container.gpus ?? []).some((assignment) => selects(assignment, gpu, peers));
    if (!given && memoryBytes === undefined) continue;
    matched.add(container);
    references.push({
      id: container.id,
      name: container.name,
      ...(memoryBytes === undefined ? {} : { memoryBytes }),
    });
  }
  return references.sort(compareReferences);
}

export function matchGpuContainers({
  gpus,
  containers,
  sources,
}: {
  gpus: readonly MatchableGpu[];
  containers: readonly GpuContainerCandidate[];
  /** The hosts that are scraped, whether or not they have answered. */
  sources: readonly GpuHostKey[];
}): {
  /** Per GPU id: holders biggest first, then the rest by name. */
  byGpu: Map<string, GpuContainerReference[]>;
  unmatched: GpuUnmatchedContainer[];
} {
  const gpusByHost = groupBy(gpus, (gpu) => hostKey(gpu.watcher, gpu.agent));
  const containersByHost = groupBy(containers, (container) =>
    hostKey(container.watcher, container.agent),
  );
  const sourceHosts = new Set(sources.map((source) => hostKey(source.watcher, source.agent)));
  const byGpu = new Map<string, GpuContainerReference[]>(gpus.map((gpu) => [gpu.id, []]));
  const matched = new Set<GpuContainerCandidate>();

  for (const [host, onHost] of gpusByHost) {
    const local = containersByHost.get(host) ?? [];
    for (const gpu of onHost) {
      byGpu.set(gpu.id, referencesForGpu(gpu, local, onHost, matched));
    }
  }

  const unmatched: GpuUnmatchedContainer[] = [];
  for (const container of containers) {
    const { id, name, watcher, agent, gpus: assignments, status } = container;
    if (!assignments?.length || matched.has(container) || RELEASED_STATES.has(status ?? '')) {
      continue;
    }
    const host = hostKey(watcher, agent);
    unmatched.push({
      id,
      name,
      watcher,
      agent: agent ?? null,
      reason: sourceHosts.has(host)
        ? unmatchedReason(assignments, gpusByHost.get(host) ?? [])
        : 'no-source',
    });
  }
  return { byGpu, unmatched: unmatched.sort((a, b) => a.name.localeCompare(b.name)) };
}
