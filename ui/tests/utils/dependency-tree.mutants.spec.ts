import type { DependencyGraph } from '@/types/container';
import { buildDependencyAdjacency } from '@/utils/dependency-graph-view';
import { buildDependencyTrees } from '@/utils/dependency-tree';

function adjacencyOf(edges: Array<[string, string]>) {
  const ids = new Set(edges.flat());
  const graph: DependencyGraph = {
    nodes: [...ids].map((id) => ({ id, name: id, displayName: id })),
    edges: edges.map(([from, to]) => ({ from, to, action: 'update', source: 'label' })),
    cycles: [],
    unresolved: [],
    crossHostIgnored: [],
  };
  return buildDependencyAdjacency(graph);
}

describe('buildDependencyTrees mutants', () => {
  it('leaves dependents that are not in the visible list out of the tree', () => {
    // hidden depends on app and is listed before web in the adjacency, but is filtered out of the view.
    const adjacency = adjacencyOf([
      ['hidden', 'app'],
      ['web', 'app'],
    ]);

    const trees = buildDependencyTrees(adjacency, ['app', 'web']);

    expect(trees.components).toEqual([
      {
        rootIds: ['app'],
        entries: [
          { id: 'app', depth: 0 },
          { id: 'web', depth: 1 },
        ],
      },
    ]);
    expect(trees.ungroupedIds).toEqual([]);
  });

  it('does not walk into a hidden dependent of a nested parent', () => {
    const adjacency = adjacencyOf([
      ['db', 'volume'],
      ['app', 'db'],
      ['ghost', 'db'],
    ]);

    const trees = buildDependencyTrees(adjacency, ['volume', 'db', 'app']);

    expect(trees.components[0].entries).toEqual([
      { id: 'volume', depth: 0 },
      { id: 'db', depth: 1 },
      { id: 'app', depth: 2 },
    ]);
  });
});
