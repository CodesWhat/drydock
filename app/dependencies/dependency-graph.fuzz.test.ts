import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import {
  buildDependencyGraph,
  computeDependencyGraph,
  type DependencyEdge,
  type DependencyNode,
  parseDependencyRef,
  topologicalSort,
} from './dependency-graph.js';

// A container name or agent qualifier never contains ':' (the ref separator).
const segment = fc
  .string({ unit: 'binary', minLength: 1, maxLength: 24 })
  .map((s) => s.replaceAll(':', '_'));

describe('parseDependencyRef fuzz tests', () => {
  fcTest.prop([fc.string({ unit: 'binary', maxLength: 200 })])(
    'never throws and returns undefined or a well-formed ref',
    (raw) => {
      const ref = parseDependencyRef(raw);
      if (ref === undefined) {
        return;
      }
      expect(ref.name).not.toContain(':');
      if (ref.agent === undefined) {
        expect(ref.name).toBe(raw);
      } else {
        expect(ref.agent).not.toBe('');
        expect(ref.agent).not.toContain(':');
        expect(ref.name).not.toBe('');
        expect(`${ref.agent}:${ref.name}`).toBe(raw);
      }
    },
  );

  fcTest.prop([fc.string({ unit: 'grapheme', maxLength: 60 }), fc.nat({ max: 5000 })])(
    'survives very long and colon/at-sign heavy input',
    (chunk, repeat) => {
      expect(() => parseDependencyRef(chunk.repeat(repeat % 50))).not.toThrow();
      expect(() => parseDependencyRef(':'.repeat(repeat))).not.toThrow();
      expect(() => parseDependencyRef(`@${':@'.repeat(repeat)}`)).not.toThrow();
    },
  );

  fcTest.prop([segment])('a plain name round-trips without an agent', (name) => {
    expect(parseDependencyRef(name)).toEqual({ name });
  });

  fcTest.prop([segment, segment])(
    'a qualified ref round-trips to the same parts',
    (agent, name) => {
      expect(parseDependencyRef(`${agent}:${name}`)).toEqual({ agent, name });
    },
  );

  fcTest.prop([segment, segment])('the controller qualifier parses like any agent', (_a, name) => {
    expect(parseDependencyRef(`@controller:${name}`)).toEqual({ agent: '@controller', name });
  });

  fcTest.prop([
    fc.array(fc.string({ unit: 'binary', maxLength: 10 }), { minLength: 3, maxLength: 8 }),
  ])('three or more colon-separated parts are always rejected', (parts) => {
    expect(parseDependencyRef(parts.map((p) => p.replaceAll(':', '_')).join(':'))).toBeUndefined();
  });

  fcTest.prop([segment])('an empty side of a single colon is rejected', (name) => {
    expect(parseDependencyRef(`:${name}`)).toBeUndefined();
    expect(parseDependencyRef(`${name}:`)).toBeUndefined();
  });

  fcTest.prop([segment, segment])('whitespace and case are kept as written', (agent, name) => {
    expect(parseDependencyRef(` ${agent.toUpperCase()}: ${name} `)).toEqual({
      agent: ` ${agent.toUpperCase()}`,
      name: ` ${name} `,
    });
  });
});

const NAMES = ['a', 'b', 'c', 'd'];
const AGENTS = ['ag1', 'ag2'];

const refEntry = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(...NAMES) },
  {
    weight: 3,
    arbitrary: fc
      .tuple(fc.constantFrom(...AGENTS), fc.constantFrom(...NAMES))
      .map(([ag, n]) => `${ag}:${n}`),
  },
  { weight: 2, arbitrary: fc.constantFrom(...NAMES).map((n) => `@controller:${n}`) },
  {
    weight: 1,
    arbitrary: fc.constantFrom('ghost', '', ':a', 'a:', 'a:b:c', '@controller:', 'ag1:ghost'),
  },
  { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 20 }) },
);

const labelsArb = fc.option(
  fc.record(
    {
      'com.docker.compose.project': fc.constantFrom('p1', 'p2'),
      'com.docker.compose.service': fc.constantFrom(...NAMES),
    },
    { requiredKeys: [] },
  ),
  { nil: undefined },
);

const containerSetArb = fc
  .array(
    fc.record({
      name: fc.constantFrom(...NAMES),
      watcher: fc.constantFrom('w1', 'w2'),
      agent: fc.option(fc.constantFrom(...AGENTS), { nil: undefined }),
      labels: labelsArb,
      dependsOn: fc.option(fc.array(refEntry, { maxLength: 5 }), { nil: undefined }),
      dependsOnSource: fc.constantFrom('label', 'compose', 'override', undefined),
      dependsOnAction: fc.constantFrom('update', 'restart', undefined),
    }),
    { maxLength: 10 },
  )
  // Unique ids, duplicate names/watchers/agents allowed.
  .map((items) => items.map((item, index) => ({ id: `c${index}`, ...item }) as any));

const optionsArb = fc.record({ crossHostOrdering: fc.boolean() });

function waveIndex(waves: string[][]): Map<string, number> {
  const index = new Map<string, number>();
  waves.forEach((wave, i) => {
    for (const id of wave) {
      index.set(id, i);
    }
  });
  return index;
}

function cycleGroupOf(cycles: string[][]): Map<string, number> {
  const group = new Map<string, number>();
  cycles.forEach((cycle, i) => {
    for (const id of cycle) {
      group.set(id, i);
    }
  });
  return group;
}

describe('buildDependencyGraph / computeDependencyGraph fuzz tests', () => {
  fcTest.prop([containerSetArb, optionsArb])(
    'never throws and only produces edges between known nodes',
    (containers, options) => {
      const result = buildDependencyGraph(containers, options);
      const ids = new Set<string>(containers.map((c: { id: string }) => c.id));
      expect(result.nodes.map((n) => n.id)).toEqual(containers.map((c: { id: string }) => c.id));
      for (const edge of result.edges) {
        expect(ids.has(edge.from)).toBe(true);
        expect(ids.has(edge.to)).toBe(true);
        expect(edge.from).not.toBe(edge.to);
      }
      const keys = result.edges.map((e) => `${e.from}->${e.to}`);
      expect(new Set(keys).size).toBe(keys.length);
      for (const item of result.unresolved) {
        expect(ids.has(item.nodeId)).toBe(true);
      }
      for (const item of result.crossHostIgnored) {
        expect(ids.has(item.from)).toBe(true);
        expect(ids.has(item.to)).toBe(true);
      }
      for (const item of result.ambiguous) {
        expect(ids.has(item.nodeId)).toBe(true);
        expect(item.candidateIds.length).toBeGreaterThan(1);
        expect(item.candidateIds.every((id) => ids.has(id))).toBe(true);
        expect([...item.candidateIds].sort()).toEqual(item.candidateIds);
      }
    },
  );

  fcTest.prop([containerSetArb, optionsArb])(
    'with cross-host ordering off no ambiguous refs are ever reported',
    (containers) => {
      expect(buildDependencyGraph(containers, { crossHostOrdering: false }).ambiguous).toEqual([]);
    },
  );

  fcTest.prop([containerSetArb, optionsArb])(
    'schedules every node exactly once and orders every non-cycle edge',
    (containers, options) => {
      const result = computeDependencyGraph(containers, options);
      const { edges } = buildDependencyGraph(containers, options);
      const flat = result.waves.flat();
      expect([...flat].sort()).toEqual(containers.map((c: { id: string }) => c.id).sort());
      expect(result.waves.every((wave) => wave.length > 0)).toBe(true);

      const wave = waveIndex(result.waves);
      const group = cycleGroupOf(result.cycles);
      for (const edge of edges) {
        const sameCycle =
          group.has(edge.from) && group.has(edge.to) && group.get(edge.from) === group.get(edge.to);
        if (sameCycle) {
          expect(wave.get(edge.from)).toBe(wave.get(edge.to));
        } else {
          expect(wave.get(edge.to) as number).toBeLessThan(wave.get(edge.from) as number);
        }
      }
    },
  );

  fcTest.prop([containerSetArb, optionsArb])(
    'is deterministic and wave order does not depend on input order',
    (containers, options) => {
      const first = computeDependencyGraph(containers, options);
      expect(computeDependencyGraph(containers, options)).toEqual(first);
      const reversed = computeDependencyGraph([...containers].reverse(), options);
      expect(reversed.waves).toEqual(first.waves);
    },
  );
});

// At least one node so every generated edge endpoint exists.
const nodeCount = fc.integer({ min: 1, max: 12 });

function nodesOf(count: number): DependencyNode[] {
  return Array.from({ length: count }, (_, i) => ({ id: `n${i}`, name: `name${i % 3}` }));
}

function edgesOf(pairs: [number, number][], count: number): DependencyEdge[] {
  return pairs.map(([from, to]) => ({
    from: `n${from % Math.max(count, 1)}`,
    to: `n${to % Math.max(count, 1)}`,
    action: 'update',
    source: 'label',
  }));
}

const pairsArb = fc.array(fc.tuple(fc.nat({ max: 40 }), fc.nat({ max: 40 })), { maxLength: 30 });

describe('topologicalSort fuzz tests', () => {
  fcTest.prop([nodeCount, pairsArb, fc.array(fc.string({ maxLength: 4 }), { maxLength: 3 })])(
    'never throws, even with edges to unknown nodes and self loops',
    (count, pairs, junk) => {
      const edges = [
        ...edgesOf(pairs, count),
        ...junk.map(
          (id) =>
            ({
              from: id,
              to: `n${id.length}`,
              action: 'update',
              source: 'label',
            }) as DependencyEdge,
        ),
      ];
      expect(() => topologicalSort(nodesOf(count), edges)).not.toThrow();
    },
  );

  fcTest.prop([nodeCount, pairsArb])(
    'partitions the nodes and keeps cycle members together, in the same wave',
    (count, pairs) => {
      const nodes = nodesOf(count);
      const edges = edgesOf(pairs, count);
      const { waves, cycles } = topologicalSort(nodes, edges);
      expect([...waves.flat()].sort()).toEqual(nodes.map((n) => n.id).sort());

      const wave = waveIndex(waves);
      const group = cycleGroupOf(cycles);
      // A node is in at most one reported cycle.
      expect(group.size).toBe(cycles.flat().length);
      for (const cycle of cycles) {
        expect(new Set(cycle.map((id) => wave.get(id))).size).toBe(1);
      }
      for (const edge of edges) {
        if (edge.from === edge.to) {
          expect(group.has(edge.from)).toBe(true);
          continue;
        }
        const sameCycle = group.has(edge.from) && group.get(edge.from) === group.get(edge.to);
        if (sameCycle) {
          continue;
        }
        expect(wave.get(edge.to) as number).toBeLessThan(wave.get(edge.from) as number);
      }
    },
  );

  fcTest.prop([nodeCount, pairsArb])(
    'an edge set that only points at lower indexes has no cycles',
    (count, pairs) => {
      const dag = pairs
        .map(([a, b]) => [a % Math.max(count, 1), b % Math.max(count, 1)])
        .filter(([from, to]) => from > to)
        .map(
          ([from, to]) =>
            ({
              from: `n${from}`,
              to: `n${to}`,
              action: 'update',
              source: 'label',
            }) as DependencyEdge,
        );
      expect(topologicalSort(nodesOf(count), dag).cycles).toEqual([]);
    },
  );

  fcTest.prop([fc.integer({ min: 2, max: 12 })])(
    'a ring of any size is reported as one cycle',
    (size) => {
      const edges = Array.from({ length: size }, (_, i) => ({
        from: `n${i}`,
        to: `n${(i + 1) % size}`,
        action: 'update',
        source: 'label',
      })) as DependencyEdge[];
      const { waves, cycles } = topologicalSort(nodesOf(size), edges);
      expect(cycles).toHaveLength(1);
      expect([...cycles[0]].sort()).toEqual(
        nodesOf(size)
          .map((n) => n.id)
          .sort(),
      );
      expect(waves).toHaveLength(1);
    },
  );

  it('is deterministic for the same input', () => {
    const nodes = nodesOf(6);
    const edges = edgesOf(
      [
        [0, 1],
        [1, 2],
        [2, 0],
        [3, 2],
        [4, 5],
      ],
      6,
    );
    expect(topologicalSort(nodes, edges)).toEqual(topologicalSort(nodes, edges));
  });
});
