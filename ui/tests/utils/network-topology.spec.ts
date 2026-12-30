import type { Container } from '@/types/container';
import {
  buildTopologyScopes,
  describeNetwork,
  isBigScope,
  layoutTopologyScope,
  sharingWith,
  TOPOLOGY_TOUCH_UNITS,
  TOPOLOGY_UNITS,
  traceTopology,
  visibleNetworks,
} from '@/utils/network-topology';

function container(name: string, overrides: Record<string, unknown> = {}): Container {
  const { stack, networks, networkParent, ...rest } = overrides;
  return {
    id: name,
    identityKey: `::local::${name}`,
    name,
    dockerName: name,
    icon: 'docker',
    status: 'running',
    server: 'Local',
    watcher: 'local',
    newTag: null,
    updateKind: null,
    labels: stack ? { 'com.docker.compose.project': stack as string } : {},
    details: {
      networks: networks as string[] | undefined,
      networkParent: networkParent as string | undefined,
    },
    ...rest,
  } as unknown as Container;
}

const stackOf = (item: Container) => String(item.labels?.['com.docker.compose.project'] ?? '');
const expanded = { isCollapsed: () => false };
const collapsed = { isCollapsed: () => true };

describe('buildTopologyScopes', () => {
  it('returns nothing for no containers', () => {
    expect(buildTopologyScopes([], stackOf)).toEqual([]);
  });

  it('counts a drawn container whose live patch arrived ahead of the inventory', () => {
    const before = container('one', { networks: ['old'] });
    const after = container('one', { networks: ['new'] });
    const arrived = container('two', { networks: ['new'] });
    const [scope] = buildTopologyScopes([after, arrived], stackOf, [before]);
    expect(scope?.networks).toEqual([
      expect.objectContaining({
        name: 'new',
        containerCount: 2,
        totalCount: 2,
      }),
    ]);
  });

  it('separates agent and watcher pairs, even with delimiter-like names', () => {
    const scopes = buildTopologyScopes(
      [
        container('one', { agent: 'a/b', watcher: 'c', server: 'a/b', networks: ['shared'] }),
        container('two', { agent: 'a', watcher: 'b/c', server: 'a', networks: ['shared'] }),
        container('three', { agent: 'a', watcher: 'other', server: 'a', networks: ['shared'] }),
      ],
      stackOf,
    );
    expect(scopes.map((scope) => [scope.agent, scope.watcher])).toEqual([
      ['a', 'b/c'],
      ['a', 'other'],
      ['a/b', 'c'],
    ]);
    expect(new Set(scopes.map((scope) => scope.key)).size).toBe(3);
    expect(new Set(scopes.map((scope) => scope.networks[0]!.key)).size).toBe(3);
  });

  it('sorts stacks by name with containers without a stack last', () => {
    const [scope] = buildTopologyScopes(
      [
        container('loose', { networks: ['bridge'] }),
        container('b', { stack: 'zeta', networks: [] }),
        container('a', { stack: 'alpha', networks: [] }),
      ],
      stackOf,
    );
    expect(scope!.groups.map((group) => group.stack)).toEqual(['alpha', 'zeta', '']);
  });

  it('sorts rows by name and summarizes state and updates per group', () => {
    const [scope] = buildTopologyScopes(
      [
        container('web', { stack: 'shop', newTag: '2', updateKind: 'patch' }),
        container('db', { stack: 'shop', status: 'stopped', newTag: '3', updateKind: 'major' }),
        container('api', { stack: 'shop', newTag: '4', updateKind: 'minor' }),
        container('odd', { stack: 'shop', newTag: '5', updateKind: 'digest' }),
        container('new', { stack: 'other', newTag: '5' }),
      ],
      stackOf,
    );
    const shop = scope!.groups.find((group) => group.stack === 'shop')!;
    expect(shop.rows.map((row) => row.container.name)).toEqual(['api', 'db', 'odd', 'web']);
    expect(shop).toMatchObject({ stopped: 1, updates: 4, updateKind: 'major' });
    expect(scope!.groups.find((group) => group.stack === 'other')).toMatchObject({
      stopped: 0,
      updates: 1,
      updateKind: null,
    });
  });

  it('counts containers and stacks per network, ignoring the no-stack group', () => {
    const [scope] = buildTopologyScopes(
      [
        container('a', { stack: 'one', networks: ['proxy', 'one_default'] }),
        container('b', { stack: 'two', networks: ['proxy'] }),
        container('c', { networks: ['proxy'] }),
      ],
      stackOf,
    );
    expect(
      scope!.networks.map(({ name, containerCount, stackCount }) => ({
        name,
        containerCount,
        stackCount,
      })),
    ).toEqual([
      { name: 'one_default', containerCount: 1, stackCount: 1 },
      { name: 'proxy', containerCount: 3, stackCount: 2 },
    ]);
  });

  it('classifies shared networks from the full inventory on each watcher', () => {
    const shown = container('web', {
      stack: 'shop',
      networks: ['proxy', 'internal'],
    });
    const hidden = container('grafana', {
      stack: 'metrics',
      networks: ['proxy'],
    });
    const elsewhere = container('remote', {
      watcher: 'another-watcher',
      stack: 'elsewhere',
      networks: ['proxy', 'internal'],
    });
    const [scope] = buildTopologyScopes([shown], stackOf, [shown, hidden, elsewhere]);

    expect(visibleNetworks(scope!, true)).toMatchObject([
      { name: 'proxy', totalCount: 2, containerCount: 1, stackCount: 2 },
    ]);
    expect(scope!.networks.find(({ name }) => name === 'internal')?.stackCount).toBe(1);
  });

  it('marks a scope unreported only when no container reports networks', () => {
    const scopes = buildTopologyScopes(
      [
        container('old', { agent: 'old-agent', server: 'old-agent' }),
        container('new', { agent: 'new-agent', server: 'new-agent', networks: [] }),
        container('mixed', { agent: 'new-agent', server: 'new-agent' }),
      ],
      stackOf,
    );
    expect(scopes.map((scope) => [scope.agent, scope.reported])).toEqual([
      ['new-agent', true],
      ['old-agent', false],
    ]);
  });

  it('keeps row keys unique when two containers share an identity', () => {
    const [scope] = buildTopologyScopes(
      [container('web', { id: '1' }), container('web', { id: '2' })],
      stackOf,
    );
    expect(new Set(scope!.groups[0]!.rows.map((row) => row.key)).size).toBe(2);
  });

  it('keeps a row key across a recreate that changes the container id', () => {
    const key = (id: string) =>
      buildTopologyScopes([container('web', { id })], stackOf)[0]!.groups[0]!.rows[0]!.key;
    expect(key('before')).toBe(key('after'));
  });

  it('scopes a container that names no watcher', () => {
    const [scope] = buildTopologyScopes([container('web', { watcher: undefined })], stackOf);
    expect(scope!.watcher).toBe('');
  });

  it('does not mutate its input', () => {
    const networks = Object.freeze(['b', 'a', 'b']);
    const input = Object.freeze([container('web', { networks })]);
    expect(() => buildTopologyScopes(input, stackOf)).not.toThrow();
  });
});

describe('layoutTopologyScope', () => {
  const { row, header, padTop, padBottom, groupGap, closedGap, network, networkGap } =
    TOPOLOGY_UNITS;
  const open = (rows: number) => padTop + header + rows * row + padBottom;

  it('places rows under their group header and draws one edge per membership', () => {
    const [scope] = buildTopologyScopes(
      [
        container('a', { stack: 'one', networks: ['x'] }),
        container('b', { stack: 'one', networks: ['x', 'y'] }),
        container('c', { stack: 'two', networks: ['y'] }),
      ],
      stackOf,
    );
    const layout = layoutTopologyScope(scope!, expanded);
    expect(layout.groups.map(({ top, height }) => [top, height])).toEqual([
      [0, open(2)],
      [open(2) + groupGap, open(1)],
    ]);
    expect(layout.edges).toHaveLength(4);
    expect(layout.edges[0]!.y1).toBeCloseTo(padTop + header + row / 2);
    expect(layout.edges[1]!.y1).toBeCloseTo(padTop + header + row + row / 2);
    for (const edge of layout.edges) {
      const target = layout.networks.find((placed) => placed.network.key === edge.to)!;
      expect(edge.y2).toBeCloseTo(target.top + target.size / 2);
    }
  });

  it('draws one edge per network from a collapsed group header', () => {
    const [scope] = buildTopologyScopes(
      [
        container('a', { stack: 'one', networks: ['x', 'y'] }),
        container('b', { stack: 'one', networks: ['x'] }),
      ],
      stackOf,
    );
    const layout = layoutTopologyScope(scope!, collapsed);
    expect(layout.groups[0]).toMatchObject({ top: 0, height: header, collapsed: true });
    expect(layout.edges.map((edge) => edge.from)).toEqual([
      scope!.groups[0]!.key,
      scope!.groups[0]!.key,
    ]);
    expect(layout.edges.every((edge) => edge.y1 === header / 2)).toBe(true);
  });

  it('packs networks from the top, ordered by the average position of their containers', () => {
    const [scope] = buildTopologyScopes(
      [
        container('a', { stack: 'one', networks: ['zzz'] }),
        container('b', { stack: 'two', networks: ['aaa'] }),
        container('c', { stack: 'three', networks: ['mmm'] }),
      ],
      (item) => ({ a: '1', b: '3', c: '2' })[item.name]!,
    );
    const layout = layoutTopologyScope(scope!, expanded);
    expect(layout.networks.map((placed) => placed.network.name)).toEqual(['zzz', 'mmm', 'aaa']);
    expect(layout.networks.map((placed) => placed.top)).toEqual([
      header,
      header + network + networkGap,
      header + 2 * (network + networkGap),
    ]);
  });

  it('grows taller than the stacks when the networks need more room', () => {
    const [scope] = buildTopologyScopes(
      [container('a', { networks: ['n1', 'n2', 'n3', 'n4'] })],
      stackOf,
    );
    const layout = layoutTopologyScope(scope!, collapsed);
    expect(layout.height).toBeCloseTo(header + 4 * network + 3 * networkGap);
  });

  it('keeps room for the fold card under the last network', () => {
    const [scope] = buildTopologyScopes([container('a', { networks: ['n1'] })], stackOf);
    const layout = layoutTopologyScope(scope!, { ...collapsed, fold: true });
    expect(layout.fold).toEqual({
      top: header + network + networkGap,
      size: TOPOLOGY_UNITS.fold,
    });
    expect(layout.height).toBeCloseTo(header + network + networkGap + TOPOLOGY_UNITS.fold);
    expect(layoutTopologyScope(scope!, collapsed).fold).toBeUndefined();
    expect(layoutTopologyScope(scope!, { ...collapsed, networks: [], fold: true }).fold?.top).toBe(
      header,
    );
  });

  it('sets closed stacks closer together on a big host', () => {
    const [scope] = buildTopologyScopes(
      [container('a', { stack: 'one' }), container('b', { stack: 'two' })],
      stackOf,
    );
    expect(layoutTopologyScope(scope!, collapsed).groups[1]!.top).toBe(header + groupGap);
    expect(layoutTopologyScope(scope!, { ...collapsed, big: true }).groups[1]!.top).toBe(
      header + closedGap,
    );
    expect(layoutTopologyScope(scope!, { ...expanded, big: true }).groups[1]!.top).toBe(
      open(1) + groupGap,
    );
  });

  it('draws nothing for a row whose networks were not reported', () => {
    const [scope] = buildTopologyScopes(
      [container('a'), container('b', { networks: ['x'] })],
      stackOf,
    );
    expect(layoutTopologyScope(scope!, expanded).edges).toHaveLength(1);
    expect(layoutTopologyScope(scope!, collapsed).edges).toHaveLength(1);
  });

  it('has no edges and no networks for containers without networks', () => {
    const [scope] = buildTopologyScopes([container('a', { networks: [] })], stackOf);
    const layout = layoutTopologyScope(scope!, expanded);
    expect(layout.networks).toEqual([]);
    expect(layout.edges).toEqual([]);
    expect(layout.height).toBeCloseTo(open(1));
  });
});

describe('folding private networks', () => {
  const [scope] = buildTopologyScopes(
    [
      container('a', { stack: 'one', networks: ['proxy', 'one_default'] }),
      container('b', { stack: 'two', networks: ['proxy'] }),
    ],
    stackOf,
  );
  const names = (sharedOnly: boolean) =>
    visibleNetworks(scope!, sharedOnly).map((network) => network.name);

  it('keeps every network unless only shared ones are asked for', () => {
    expect(names(false)).toEqual(['one_default', 'proxy']);
    expect(names(true)).toEqual(['proxy']);
  });

  it('draws lines only to the networks it is given', () => {
    const layout = layoutTopologyScope(scope!, {
      ...expanded,
      networks: visibleNetworks(scope!, true),
    });
    expect(layout.networks.map((placed) => placed.network.name)).toEqual(['proxy']);
    expect(layout.edges).toHaveLength(2);
  });

  it('calls a host big above 60 containers', () => {
    const scopeOfSize = (count: number) =>
      buildTopologyScopes(
        Array.from({ length: count }, (_, index) => container(`c${index}`)),
        stackOf,
      )[0]!;
    expect(isBigScope(scopeOfSize(60))).toBe(false);
    expect(isBigScope(scopeOfSize(61))).toBe(true);
  });
});

describe('traceTopology', () => {
  const [scope] = buildTopologyScopes(
    [
      container('grafana', { stack: 'mon', networks: ['mon', 'proxy'] }),
      container('loki', { stack: 'mon', networks: ['mon'] }),
      container('traefik', { stack: 'edge', networks: ['proxy'] }),
      container('radarr', { stack: 'media', networks: ['media'] }),
    ],
    stackOf,
  );
  const rows = scope!.groups.flatMap((group) => group.rows);
  const rowOf = (name: string) => rows.find((row) => row.container.name === name)!;
  const groupOf = (stack: string) => scope!.groups.find((group) => group.stack === stack)!;
  const networkOf = (name: string) => scope!.networks.find((network) => network.name === name)!;
  const layout = layoutTopologyScope(scope!, expanded);
  const edge = (from: string, network: string) =>
    layout.edges.find(
      (item) => item.from === rowOf(from).key && item.to === networkOf(network).key,
    )!.key;

  it('keeps every container on a shared network lit and splits own lines from the rest', () => {
    const trace = traceTopology(layout.edges, scope!, rowOf('grafana').key)!;
    expect(trace.nodes).toEqual(
      new Set([
        rowOf('grafana').key,
        rowOf('loki').key,
        rowOf('traefik').key,
        groupOf('mon').key,
        groupOf('edge').key,
        networkOf('mon').key,
        networkOf('proxy').key,
      ]),
    );
    expect(trace.own).toEqual(new Set([edge('grafana', 'mon'), edge('grafana', 'proxy')]));
    expect(trace.peers).toEqual(new Set([edge('loki', 'mon'), edge('traefik', 'proxy')]));
  });

  it('counts who shares a network with a container', () => {
    expect(sharingWith(scope!, rowOf('grafana'))).toEqual(new Set(['loki', 'traefik']));
    expect(sharingWith(scope!, rowOf('radarr'))).toEqual(new Set());
  });

  it('traces a network to its members only', () => {
    const trace = traceTopology(layout.edges, scope!, networkOf('mon').key)!;
    expect(trace.nodes).toEqual(
      new Set([networkOf('mon').key, rowOf('grafana').key, rowOf('loki').key, groupOf('mon').key]),
    );
    expect(trace.own).toEqual(new Set([edge('grafana', 'mon'), edge('loki', 'mon')]));
    expect(trace.peers.size).toBe(0);
  });

  it('traces a whole stack from its header', () => {
    const trace = traceTopology(layout.edges, scope!, groupOf('mon').key)!;
    expect(trace.own.size).toBe(3);
    expect(trace.peers).toEqual(new Set([edge('traefik', 'proxy')]));
    expect(trace.nodes.has(rowOf('radarr').key)).toBe(false);
  });

  it('splits the lines of collapsed stacks the same way', () => {
    const closed = new Set(scope!.groups.map((group) => group.key));
    const shut = layoutTopologyScope(scope!, collapsed);
    const trace = traceTopology(shut.edges, scope!, rowOf('grafana').key, closed)!;
    expect(trace.own.size).toBe(2);
    expect(trace.peers.size).toBe(1);
    expect(trace.nodes.has(groupOf('media').key)).toBe(false);
  });

  it('keeps the selected row lit when its watcher has no network data', () => {
    const [unreported] = buildTopologyScopes([container('old')], stackOf);
    const row = unreported!.groups[0]!.rows[0]!;
    expect(traceTopology([], unreported!, row.key)?.nodes.has(row.key)).toBe(true);
  });

  it('traces nothing for a node that is gone', () => {
    expect(traceTopology(layout.edges, scope!, 'unknown')).toBeUndefined();
  });
});

describe('shared network namespaces', () => {
  const { row, header, link, padTop, padBottom } = TOPOLOGY_UNITS;
  const vpn = container('vpn', { stack: 'vpn', networks: ['tunnel'] });
  const sibling = container('a-sibling', { stack: 'vpn', networks: [], networkParent: 'vpn' });
  const remote = container('remote', { stack: 'media', networks: [], networkParent: 'vpn' });
  const orphan = container('orphan', { stack: 'media', networks: [], networkParent: 'gone' });
  const peer = container('peer', { stack: 'other', networks: ['tunnel'] });

  const scopeOf = (visible = [vpn, sibling, remote, orphan], all = visible) =>
    buildTopologyScopes(visible, stackOf, all)[0]!;
  const rowOf = (scope: ReturnType<typeof scopeOf>, name: string) =>
    scope.groups.flatMap((group) => group.rows).find((item) => item.container.name === name)!;

  it('indents a dependent under its owner and gives it the owner networks', () => {
    const scope = scopeOf();
    const group = scope.groups.find((entry) => entry.stack === 'vpn')!;
    expect(group.rows.map((item) => item.container.name)).toEqual(['vpn', 'a-sibling']);
    expect(rowOf(scope, 'a-sibling')).toMatchObject({
      networks: ['tunnel'],
      namespace: { name: 'vpn', key: rowOf(scope, 'vpn').key, linked: false },
    });
    expect(rowOf(scope, 'remote').namespace).toMatchObject({ name: 'vpn', linked: true });
    expect(rowOf(scope, 'orphan')).toMatchObject({ networks: [], namespace: { linked: false } });
    expect(rowOf(scope, 'orphan').namespace?.name).toBeUndefined();
    expect(scope.networks).toMatchObject([{ name: 'tunnel', containerCount: 3, stackCount: 2 }]);
  });

  it('says how many containers use an owner, counting hidden ones', () => {
    expect(rowOf(scopeOf(), 'vpn').usedBy).toBe(2);
    expect(rowOf(scopeOf([vpn], [vpn, sibling]), 'vpn').usedBy).toBe(1);
    expect(rowOf(scopeOf(), 'remote').usedBy).toBeUndefined();
  });

  it('draws only the owner edge, and gives a link row its own line', () => {
    const scope = scopeOf();
    const layout = layoutTopologyScope(scope, expanded);
    expect(layout.edges.map((edge) => edge.from)).toEqual([rowOf(scope, 'vpn').key]);
    const media = layout.groups.find((entry) => entry.group.stack === 'media')!;
    expect(media.height).toBeCloseTo(padTop + header + row + row + link + padBottom);
  });

  it('lets a dependent draw its own edges when the owner is filtered out', () => {
    const scope = scopeOf([remote], [vpn, remote]);
    expect(rowOf(scope, 'remote').namespace).toEqual({ name: 'vpn', linked: false });
    expect(layoutTopologyScope(scope, expanded).edges).toHaveLength(1);
  });

  it('traces the whole namespace from any of its containers', () => {
    const scope = scopeOf([vpn, sibling, remote, orphan, peer]);
    const layout = layoutTopologyScope(scope, expanded);
    const network = scope.networks[0]!.key;
    const lit = ['vpn', 'a-sibling', 'remote', 'peer'].map((name) => rowOf(scope, name).key);
    for (const name of ['vpn', 'a-sibling', 'remote']) {
      const trace = traceTopology(layout.edges, scope, rowOf(scope, name).key)!;
      expect([...trace.nodes]).toEqual(expect.arrayContaining([...lit, network]));
      expect([...trace.own]).toEqual([
        layout.edges.find((edge) => edge.from === rowOf(scope, 'vpn').key)!.key,
      ]);
      expect(trace.peers.size).toBe(1);
      expect(sharingWith(scope, rowOf(scope, name)).size).toBe(3);
    }
  });

  it('keeps a namespace together even when it has no network', () => {
    const bare = container('bare', { stack: 'vpn', networks: [] });
    const child = container('child', { stack: 'vpn', networks: [], networkParent: 'bare' });
    const scope = scopeOf([bare, child]);
    expect(sharingWith(scope, rowOf(scope, 'bare'))).toEqual(new Set(['child']));
  });

  it('traces through a collapsed owner stack', () => {
    const scope = scopeOf();
    const vpnGroup = scope.groups.find((entry) => entry.stack === 'vpn')!;
    const closed = new Set([vpnGroup.key]);
    const layout = layoutTopologyScope(scope, { isCollapsed: (key) => closed.has(key) });
    const trace = traceTopology(layout.edges, scope, rowOf(scope, 'remote').key, closed)!;
    expect(trace.own.size).toBe(1);
    expect(trace.nodes.has(vpnGroup.key)).toBe(true);
  });
});

describe('scope, group and network counts', () => {
  it('counts updates, stopped and unhealthy containers', () => {
    const [scope] = buildTopologyScopes(
      [
        container('a', { stack: 's', networks: ['x'], health: 'unhealthy', newTag: '2' }),
        container('b', { stack: 's', networks: ['x'], status: 'stopped', health: 'unhealthy' }),
        container('c', { networks: ['x'], health: 'healthy' }),
      ],
      stackOf,
    );
    expect(scope).toMatchObject({ containerCount: 3, updates: 1, stopped: 1, unhealthy: 1 });
    expect(scope!.groups[0]).toMatchObject({ updates: 1, stopped: 1, unhealthy: 1 });
    expect(scope!.networks[0]).toMatchObject({ updates: 1 });
  });

  it('remembers how many containers a network has when some are filtered out', () => {
    const shown = container('a', { networks: ['x'] });
    const hidden = container('b', { networks: ['x'] });
    const elsewhere = container('c', { agent: 'far', networks: ['x'] });
    const [scope] = buildTopologyScopes([shown], stackOf, [shown, hidden, elsewhere]);
    expect(scope!.networks[0]).toMatchObject({ containerCount: 1, totalCount: 2 });
  });
});

describe('tall network nodes', () => {
  const { network, networkNote, networkLine } = TOPOLOGY_UNITS;
  const [scope] = buildTopologyScopes(
    [container('a', { stack: 'one', networks: ['bridge', 'proxy'], newTag: '2' })],
    stackOf,
  );
  const sizes = (narrow: boolean) =>
    Object.fromEntries(
      layoutTopologyScope(scope!, { ...expanded, narrow }).networks.map((placed) => [
        placed.network.name,
        placed.size,
      ]),
    );

  it('makes room for the default bridge note', () => {
    expect(sizes(false)).toEqual({ proxy: network, bridge: network + networkNote });
  });

  it('gives updates and a wrapped note their own lines when the diagram is narrow', () => {
    expect(sizes(true)).toEqual({
      proxy: network + networkLine,
      bridge: network + networkNote + 2 * networkLine,
    });
  });
});

describe('touch sizes', () => {
  it('lays rows out at 44px targets', () => {
    const [scope] = buildTopologyScopes([container('a', { stack: 's', networks: ['x'] })], stackOf);
    const units = TOPOLOGY_TOUCH_UNITS;
    const layout = layoutTopologyScope(scope!, { ...expanded, units });
    expect(layout.groups[0]!.height).toBe(
      units.padTop + units.header + units.row + units.padBottom,
    );
    expect(units.row * 16).toBeGreaterThanOrEqual(44);
  });
});

describe('describeNetwork', () => {
  const t = (key: string, named: Record<string, unknown>) =>
    [key.replace('networkTopology.', ''), ...Object.values(named)].join(' ');
  const on = (name: string, stack: string) =>
    container(`${name}-${stack}`, { stack, networks: [name] });
  const describeFirst = (visible: Container[], all = visible) =>
    describeNetwork(buildTopologyScopes(visible, stackOf, all)[0]!.networks[0]!, t);

  it('counts containers, and stacks once it is shared', () => {
    expect(describeFirst([on('x', 'one')]).meta).toBe('containerCount 1');
    expect(describeFirst([on('x', 'one'), on('x', 'two')]).meta).toBe(
      'fromStacks containerCount 2 2',
    );
  });

  it('says how many are shown when the filters hide some', () => {
    const all = [on('x', 'one'), on('x', 'two')];
    expect(describeFirst([all[0]!], all).meta).toBe('shownCount 1 2');
  });

  it('names the built-in networks plainly', () => {
    expect(describeFirst([on('host', 'one')]).title).toBe('hostNetwork');
    expect(describeFirst([on('constructor', 'one')]).title).toBe('constructor');
    expect(describeFirst([on('bridge', 'one')])).toMatchObject({
      title: 'defaultBridge',
      note: 'defaultBridgeNote',
      all: 'defaultBridgeNote, containerCount 1',
    });
  });
});
