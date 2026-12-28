import type { Container } from '../types/container';
import { getContainerActionIdentityKey } from './container-action-key';
import { createNetworkResolver, getContainerNetworkScope } from './container-membership';

/**
 * Geometry of the network diagram, in units of --topology-unit (1rem). The styles and
 * the edge layer both read these, so edges meet their nodes at any font scale without
 * measuring the DOM.
 */
export const TOPOLOGY_UNITS = {
  row: 2,
  header: 2.125,
  /** Room inside an open stack above its header and below its last row. */
  padTop: 0.125,
  padBottom: 0.25,
  groupGap: 0.5625,
  /** Between two closed stacks on a big host. */
  closedGap: 0.25,
  /** The "Uses X's network" link under a dependent whose owner is in another stack. */
  link: 1.5,
  network: 3.75,
  /** One more line of text in a network node. */
  networkLine: 1.25,
  /** The note on the default bridge network. */
  networkNote: 1,
  networkGap: 0.75,
  /** The card standing in for the networks a single stack uses. */
  fold: 3.25,
} as const;

/** Sizes where the pointer is a finger, so every node is a 44px target. */
export const TOPOLOGY_TOUCH_UNITS = {
  ...TOPOLOGY_UNITS,
  row: 2.75,
  header: 2.75,
  link: 2.75,
} as const;

type TopologyUnits = typeof TOPOLOGY_UNITS | typeof TOPOLOGY_TOUCH_UNITS;

/** Above this many visible containers in a scope, stacks start collapsed. */
export const TOPOLOGY_COLLAPSE_THRESHOLD = 60;

export interface TopologyRow {
  key: string;
  container: Container;
  /** undefined when networks weren't reported for this container. */
  networks: string[] | undefined;
  /** Set when the container uses another container's network. */
  namespace?: {
    /** The owner's name; absent when the owner is gone. */
    name?: string;
    /** The owner's row, when it's among the visible containers. */
    key?: string;
    /** The owner is visible in another stack, so the row links to it. */
    linked: boolean;
  };
  /** How many containers use this one's network, shown or not. */
  usedBy?: number;
  /** Ids sharing one network namespace: the owner and the containers that use it. */
  family?: ReadonlySet<string>;
}

export interface TopologyGroup {
  key: string;
  /** '' for containers without a stack. */
  stack: string;
  rows: TopologyRow[];
  stopped: number;
  unhealthy: number;
  updates: number;
  /** The most significant pending update kind in the stack. */
  updateKind: Container['updateKind'];
}

export interface TopologyNetwork {
  key: string;
  name: string;
  containerCount: number;
  /** Every container on it, including the ones the filters hide. */
  totalCount: number;
  memberIds: ReadonlySet<string>;
  /** Distinct named stacks on the network, including the ones the filters hide. */
  stackCount: number;
  updates: number;
  rows: TopologyRow[];
}

export interface TopologyScope {
  key: string;
  agent: string;
  watcher: string;
  server: string;
  /** False when no container in the scope reports networks. */
  reported: boolean;
  containerCount: number;
  updates: number;
  stopped: number;
  unhealthy: number;
  groups: TopologyGroup[];
  networks: TopologyNetwork[];
}

export interface TopologyEdge {
  key: string;
  /** A row key, or the group key when the group is collapsed. */
  from: string;
  group: string;
  to: string;
  y1: number;
  y2: number;
}

export interface TopologyLayout {
  height: number;
  groups: { group: TopologyGroup; top: number; height: number; collapsed: boolean }[];
  networks: { network: TopologyNetwork; top: number; size: number }[];
  edges: TopologyEdge[];
  fold?: { top: number; size: number };
}

export interface TopologyTrace {
  /** Row, network and stack keys that stay at full strength. */
  nodes: Set<string>;
  /** Lines of what was picked. */
  own: Set<string>;
  /** Other lines into the same networks. */
  peers: Set<string>;
}

const UPDATE_KIND_RANK: Record<string, number> = { major: 4, minor: 3, patch: 2, digest: 1 };
const collator = new Intl.Collator();

function compareStacks(left: TopologyGroup, right: TopologyGroup): number {
  if (!left.stack || !right.stack) return Number(!left.stack) - Number(!right.stack);
  return collator.compare(left.stack, right.stack);
}

const compareRows = (a: TopologyRow, b: TopologyRow) =>
  collator.compare(a.container.name, b.container.name) || collator.compare(a.key, b.key);

/** Rows by name, with a dependent right after an owner in the same stack. */
export function orderRows(rows: readonly TopologyRow[]): TopologyRow[] {
  const sorted = [...rows].sort(compareRows);
  const members = new Set(sorted.map((row) => row.key));
  const ownerIn = (row: TopologyRow) =>
    row.namespace?.key && members.has(row.namespace.key) ? row.namespace.key : undefined;
  const dependents = new Map<string, TopologyRow[]>();
  for (const row of sorted) {
    const owner = ownerIn(row);
    if (owner) dependents.set(owner, [...(dependents.get(owner) ?? []), row]);
  }
  return sorted
    .filter((row) => !ownerIn(row))
    .flatMap((row) => [row, ...(dependents.get(row.key) ?? [])]);
}

export const isUnhealthy = (container: Container) =>
  container.status === 'running' && container.health === 'unhealthy';

function summarize(group: TopologyGroup): TopologyGroup {
  group.rows = orderRows(group.rows);
  let rank = 0;
  for (const { container } of group.rows) {
    if (container.status !== 'running') group.stopped += 1;
    if (isUnhealthy(container)) group.unhealthy += 1;
    if (!container.newTag) continue;
    group.updates += 1;
    const next = UPDATE_KIND_RANK[container.updateKind ?? ''] ?? 0;
    if (next > rank) {
      rank = next;
      group.updateKind = container.updateKind;
    }
  }
  return group;
}

interface NetworkMembership {
  containers: Set<string>;
  stacks: Set<string>;
}

interface Membership {
  /** Membership on each network, by scope key then network name. */
  networks: Map<string, Map<string, NetworkMembership>>;
  /** Ids sharing an owner's namespace, by the owner's id. */
  families: Map<string, Set<string>>;
}

/** Who is on what, from every container, whatever the filters show. */
function collectMembership(
  all: readonly Container[],
  resolve: ReturnType<typeof createNetworkResolver<Container>>,
  stackOf: (container: Container) => string,
): Membership {
  const membership: Membership = { networks: new Map(), families: new Map() };
  for (const container of all) {
    const scopeKey = getContainerNetworkScope(container);
    let networks = membership.networks.get(scopeKey);
    if (!networks) {
      networks = new Map();
      membership.networks.set(scopeKey, networks);
    }
    const resolved = resolve(container);
    const stack = stackOf(container);
    for (const name of resolved.networks ?? []) {
      const members = networks.get(name) ?? {
        containers: new Set(),
        stacks: new Set(),
      };
      members.containers.add(container.id);
      if (stack) members.stacks.add(stack);
      networks.set(name, members);
    }
    if (!resolved.parent) continue;
    const owner = resolved.parent.id;
    const family = membership.families.get(owner) ?? new Set([owner]);
    membership.families.set(owner, family.add(container.id));
  }
  return membership;
}

function collectNetworks(
  scopeKey: string,
  groups: readonly TopologyGroup[],
  membership: ReadonlyMap<string, NetworkMembership>,
): TopologyNetwork[] {
  const networks = new Map<string, TopologyNetwork>();
  for (const group of groups) {
    for (const row of group.rows) {
      for (const name of row.networks ?? []) {
        let network = networks.get(name);
        if (!network) {
          const members = membership.get(name)!;
          network = {
            key: JSON.stringify(['network', scopeKey, name]),
            name,
            totalCount: members.containers.size,
            memberIds: members.containers,
            containerCount: 0,
            stackCount: members.stacks.size,
            updates: 0,
            rows: [],
          };
          networks.set(name, network);
        }
        network.containerCount += 1;
        if (row.container.newTag) network.updates += 1;
        network.rows.push(row);
      }
    }
  }
  return [...networks.values()].sort((a, b) => collator.compare(a.name, b.name));
}

interface PendingDependent {
  row: TopologyRow;
  stack: string;
  owner: Container;
}

/** Point each dependent at its owner's row, when the owner is visible. */
function linkDependents(
  pending: readonly PendingDependent[],
  placed: ReadonlyMap<string, { key: string; stack: string }>,
) {
  for (const { row, stack, owner } of pending) {
    const target = placed.get(owner.id);
    row.namespace = target
      ? { name: owner.name, key: target.key, linked: target.stack !== stack }
      : { name: owner.name, linked: false };
  }
}

interface ScopeEntry {
  scope: TopologyScope;
  stacks: Map<string, TopologyGroup>;
}

function scopeEntry(scopes: Map<string, ScopeEntry>, container: Container): ScopeEntry {
  const key = getContainerNetworkScope(container);
  const existing = scopes.get(key);
  if (existing) return existing;
  const entry: ScopeEntry = {
    scope: {
      key,
      agent: container.agent ?? '',
      watcher: container.watcher ?? '',
      server: container.server,
      reported: false,
      containerCount: 0,
      updates: 0,
      stopped: 0,
      unhealthy: 0,
      groups: [],
      networks: [],
    },
    stacks: new Map(),
  };
  scopes.set(key, entry);
  return entry;
}

function scopeStack({ scope, stacks }: ScopeEntry, stack: string): TopologyGroup {
  const existing = stacks.get(stack);
  if (existing) return existing;
  const group: TopologyGroup = {
    key: JSON.stringify(['stack', scope.key, stack]),
    stack,
    rows: [],
    stopped: 0,
    unhealthy: 0,
    updates: 0,
    updateKind: null,
  };
  stacks.set(stack, group);
  return group;
}

function summarizeScope({ scope, stacks }: ScopeEntry, membership: Membership): TopologyScope {
  scope.groups = [...stacks.values()].map(summarize).sort(compareStacks);
  scope.networks = collectNetworks(scope.key, scope.groups, membership.networks.get(scope.key)!);
  for (const group of scope.groups) {
    scope.updates += group.updates;
    scope.stopped += group.stopped;
    scope.unhealthy += group.unhealthy;
  }
  return scope;
}

/**
 * One scope per agent and watcher pair, each with its stacks and networks. `all` is every
 * container, so a dependent still resolves when its owner is filtered out.
 */
export function buildTopologyScopes(
  containers: readonly Container[],
  stackOf: (container: Container) => string,
  all: readonly Container[] = containers,
): TopologyScope[] {
  // The displayed projection can briefly get ahead of the inventory during a live update.
  const inventory = new Map(all.map((container) => [container.id, container]));
  for (const container of containers) inventory.set(container.id, container);
  const current = [...inventory.values()];
  const resolve = createNetworkResolver(current);
  const membership = collectMembership(current, resolve, stackOf);
  const placed = new Map<string, { key: string; stack: string }>();
  const pending: PendingDependent[] = [];
  const scopes = new Map<string, ScopeEntry>();
  const rowKeys = new Set<string>();
  for (const container of containers) {
    const entry = scopeEntry(scopes, container);
    const stack = stackOf(container);
    const group = scopeStack(entry, stack);
    // Keyed by identity, not id, so focus survives a recreate that changes the id.
    let key = JSON.stringify([
      'container',
      entry.scope.key,
      getContainerActionIdentityKey(container),
    ]);
    if (rowKeys.has(key)) key = JSON.stringify([key, container.id]);
    rowKeys.add(key);
    const resolved = resolve(container);
    const { networks } = resolved;
    if (networks) entry.scope.reported = true;
    entry.scope.containerCount += 1;
    const row: TopologyRow = { key, container, networks };
    if (resolved.missing) row.namespace = { linked: false };
    if (resolved.parent) pending.push({ row, stack, owner: resolved.parent });
    const family = membership.families.get(resolved.parent?.id ?? container.id);
    if (family) {
      row.family = family;
      if (!resolved.parent) row.usedBy = family.size - 1;
    }
    placed.set(container.id, { key, stack });
    group.rows.push(row);
  }
  linkDependents(pending, placed);

  return [...scopes.values()]
    .map((entry) => summarizeScope(entry, membership))
    .sort(
      (a, b) =>
        collator.compare(a.server, b.server) ||
        collator.compare(a.agent, b.agent) ||
        collator.compare(a.watcher, b.watcher),
    );
}

type PluralTranslateFn = (key: string, named: Record<string, unknown>, plural?: number) => string;

export const countContainers = (count: number, t: PluralTranslateFn) =>
  t('networkTopology.containerCount', { count }, count);

export const countUpdates = (count: number, t: PluralTranslateFn) =>
  t('networkTopology.updateCount', { count }, count);

/** The words on a network node or heading. Docker's built-in networks get plain names. */
export function describeNetwork(network: TopologyNetwork, t: PluralTranslateFn) {
  const builtIn =
    network.name === 'host'
      ? 'hostNetwork'
      : network.name === 'bridge'
        ? 'defaultBridge'
        : undefined;
  const title = builtIn ? t(`networkTopology.${builtIn}`, {}) : network.name;
  const note = network.name === 'bridge' ? t('networkTopology.defaultBridgeNote', {}) : '';
  let meta = countContainers(network.containerCount, t);
  if (network.containerCount < network.totalCount) {
    meta = t(
      'networkTopology.shownCount',
      { shown: network.containerCount, count: network.totalCount },
      network.totalCount,
    );
  } else if (isSharedNetwork(network)) {
    meta = t(
      'networkTopology.fromStacks',
      { containers: meta, count: network.stackCount },
      network.stackCount,
    );
  }
  const updates = network.updates ? countUpdates(network.updates, t) : '';
  return { title, note, meta, updates, all: [note, meta, updates].filter(Boolean).join(', ') };
}

export const isSharedNetwork = (network: TopologyNetwork) => network.stackCount > 1;

/** Above the threshold, stacks start closed and single-stack networks fold away. */
export const isBigScope = (scope: TopologyScope) =>
  scope.containerCount > TOPOLOGY_COLLAPSE_THRESHOLD;

export const visibleNetworks = (scope: TopologyScope, sharedOnly: boolean) =>
  sharedOnly ? scope.networks.filter(isSharedNetwork) : scope.networks;

export interface TopologyLayoutOptions {
  isCollapsed: (groupKey: string) => boolean;
  /** The networks to draw; the others get no node and no line. */
  networks?: readonly TopologyNetwork[];
  units?: TopologyUnits;
  /** Under 930px of diagram width, network nodes wrap onto more lines. */
  narrow?: boolean;
  big?: boolean;
  /** Leave room for the card that stands in for the folded networks. */
  fold?: boolean;
}

function networkSize(network: TopologyNetwork, narrow: boolean): number {
  const { network: base, networkNote, networkLine } = TOPOLOGY_UNITS;
  let size = base;
  if (network.name === 'bridge') size += networkNote + (narrow ? networkLine : 0);
  if (narrow && network.updates) size += networkLine;
  return size;
}

/** Stack the networks from the top, ordered by where their containers are to cross less. */
function placeNetworks(
  networks: readonly TopologyNetwork[],
  edges: readonly TopologyEdge[],
  narrow: boolean,
): { bottom: number; placed: TopologyLayout['networks'] } {
  const sums = new Map<string, { total: number; count: number }>();
  for (const edge of edges) {
    const sum = sums.get(edge.to) ?? { total: 0, count: 0 };
    sum.total += edge.y1;
    sum.count += 1;
    sums.set(edge.to, sum);
  }
  // Every network has at least one edge, so every network has a sum.
  const ordered = networks
    .map((network) => {
      const { total, count } = sums.get(network.key)!;
      return { network, center: total / count };
    })
    .sort((a, b) => a.center - b.center);
  // Level with the first row, under the first stack's header.
  let bottom: number = TOPOLOGY_UNITS.header;
  const placed = ordered.map(({ network }) => {
    const size = networkSize(network, narrow);
    const top = bottom;
    bottom += size + TOPOLOGY_UNITS.networkGap;
    return { network, size, top };
  });
  return { bottom, placed };
}

type ConnectGroup = (from: string, group: string, names: Iterable<string>, y1: number) => void;

function placeGroupRows(
  group: TopologyGroup,
  top: number,
  collapsed: boolean,
  units: TopologyUnits,
  connect: ConnectGroup,
): number {
  const { header, padTop, padBottom, row: rowSize, link } = units;
  if (collapsed) {
    const names = new Set(group.rows.flatMap((row) => row.networks ?? []));
    connect(group.key, group.key, [...names].sort(), top + header / 2);
    return header;
  }

  let height = header + padTop;
  for (const row of group.rows) {
    // A dependent shares its owner's line when the owner is on screen.
    const names = row.namespace?.key ? [] : (row.networks ?? []);
    connect(row.key, group.key, names, top + height + rowSize / 2);
    height += rowSize + (row.namespace?.linked ? link : 0);
  }
  return height + padBottom;
}

function placeGroups(
  scope: TopologyScope,
  options: {
    isCollapsed: TopologyLayoutOptions['isCollapsed'];
    units: TopologyUnits;
    big: boolean;
  },
  connect: ConnectGroup,
) {
  const { isCollapsed, units, big } = options;
  let top = 0;
  let bottom = 0;
  const groups = scope.groups.map((group) => {
    const collapsed = isCollapsed(group.key);
    const height = placeGroupRows(group, top, collapsed, units, connect);
    const placed = { group, top, height, collapsed };
    bottom = top + height;
    top = bottom + (big && collapsed ? units.closedGap : units.groupGap);
    return placed;
  });
  return { groups, bottom };
}

export function layoutTopologyScope(
  scope: TopologyScope,
  {
    isCollapsed,
    networks = scope.networks,
    units = TOPOLOGY_UNITS,
    narrow = false,
    big = false,
    fold = false,
  }: TopologyLayoutOptions,
): TopologyLayout {
  const networkKeys = new Map(networks.map((network) => [network.name, network.key]));
  const edges: TopologyEdge[] = [];
  const connect = (from: string, group: string, names: Iterable<string>, y1: number) => {
    for (const name of names) {
      const to = networkKeys.get(name);
      if (to) edges.push({ key: JSON.stringify([from, name]), from, group, to, y1, y2: 0 });
    }
  };

  const { groups, bottom: stacksHeight } = placeGroups(scope, { isCollapsed, units, big }, connect);
  const { bottom, placed } = placeNetworks(networks, edges, narrow);
  const centers = new Map(placed.map((entry) => [entry.network.key, entry.top + entry.size / 2]));
  for (const edge of edges) edge.y2 = centers.get(edge.to)!;
  const card = fold ? { top: bottom, size: TOPOLOGY_UNITS.fold } : undefined;
  const networksHeight = card ? card.top + card.size : bottom - TOPOLOGY_UNITS.networkGap;
  return {
    height: Math.max(stacksHeight, networksHeight),
    groups,
    networks: placed,
    edges,
    fold: card,
  };
}

/** Ids of the other containers on any network of this one, or in its namespace. */
export function sharingWith(scope: TopologyScope, row: TopologyRow): Set<string> {
  const ids = new Set(row.family);
  for (const network of scope.networks) {
    if (!row.networks?.includes(network.name)) continue;
    for (const id of network.memberIds) ids.add(id);
  }
  ids.delete(row.container.id);
  return ids;
}

/** The rows the trace starts from, and the networks it follows. */
function traceStart(scope: TopologyScope, activeKey: string) {
  const rows = scope.groups.flatMap((group) => group.rows);
  const network = scope.networks.find((entry) => entry.key === activeKey);
  if (network) {
    return {
      picked: rows.filter((row) => row.networks?.includes(network.name)),
      names: new Set([network.name]),
      ids: network.memberIds,
    };
  }
  const row = rows.find((entry) => entry.key === activeKey);
  const picked = row
    ? rows.filter((other) => other === row || row.family?.has(other.container.id))
    : scope.groups.find((entry) => entry.key === activeKey)?.rows;
  if (!picked) return undefined;
  const ids = new Set<string>();
  for (const entry of picked) {
    ids.add(entry.container.id);
    for (const id of sharingWith(scope, entry)) ids.add(id);
  }
  return { picked, names: new Set(picked.flatMap((entry) => entry.networks ?? [])), ids };
}

function traceNodes(
  groups: readonly TopologyGroup[],
  start: { picked: readonly TopologyRow[]; ids: ReadonlySet<string> },
  targets: ReadonlySet<string>,
  collapsed: ReadonlySet<string>,
) {
  const nodes = new Set(targets);
  const standIns = new Set<string>();
  const chosen = new Set(start.picked);
  for (const group of groups) {
    const closed = collapsed.has(group.key);
    for (const row of group.rows) {
      if (start.ids.has(row.container.id) || chosen.has(row)) nodes.add(row.key).add(group.key);
      if (chosen.has(row)) standIns.add(closed ? group.key : (row.namespace?.key ?? row.key));
    }
  }
  return { nodes, standIns };
}

/**
 * What stays at full strength while `activeKey` (a row, a network or a stack) is traced:
 * every container sharing a network with it. A dependent draws through its owner's lines,
 * and a collapsed stack's header stands in for its rows.
 */
export function traceTopology(
  edges: readonly TopologyEdge[],
  scope: TopologyScope,
  activeKey: string,
  collapsed: ReadonlySet<string> = new Set(),
): TopologyTrace | undefined {
  const start = traceStart(scope, activeKey);
  if (!start) return undefined;
  const { names } = start;
  const targets = new Set(
    scope.networks.filter((network) => names.has(network.name)).map((network) => network.key),
  );

  const { nodes, standIns } = traceNodes(scope.groups, start, targets, collapsed);

  const own = new Set<string>();
  const peers = new Set<string>();
  for (const edge of edges) {
    if (!targets.has(edge.to)) continue;
    // A network's own lines are all of them.
    (targets.has(activeKey) || standIns.has(edge.from) ? own : peers).add(edge.key);
  }
  return { nodes, own, peers };
}
