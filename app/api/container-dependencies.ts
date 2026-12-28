import express, { type Request, type Response } from 'express';
import nocache from 'nocache';
import { getCrossHostOrderingEnabled } from '../configuration/index.js';
import {
  buildDependencyGraph,
  collectContainerIdsWithResolvedDependsOn,
  type DependencyEdge,
  type DependencyNode,
  getConnectedComponentIds,
  resolveDependencyActionKind,
  topologicalSort,
} from '../dependencies/dependency-graph.js';
import type { Container } from '../model/container.js';
import * as storeContainer from '../store/container.js';
import { sendErrorResponse } from './error-response.js';
import { scoped } from './route-scopes.js';

const router = express.Router();

/**
 * With cross-host ordering on, name the agent on each end of an edge and say
 * whether it spans hosts. A controller-local container has no agent, so its
 * side is omitted. With the flag off the edges are returned untouched.
 */
function serializeEdges(
  edges: DependencyEdge[],
  nodes: DependencyNode[],
  crossHostOrdering: boolean,
) {
  if (!crossHostOrdering) {
    return edges;
  }
  const agentById = new Map(nodes.map((node) => [node.id, node.agent]));
  return edges.map((edge) => {
    const fromAgent = agentById.get(edge.from);
    const toAgent = agentById.get(edge.to);
    return {
      ...edge,
      ...(fromAgent === undefined ? {} : { fromAgent }),
      ...(toAgent === undefined ? {} : { toAgent }),
      crossHost: (fromAgent ?? '') !== (toAgent ?? ''),
    };
  });
}

/**
 * GET /dependencies — full resolved dependency graph over every listed
 * container (design §4). Thin serializer over the pure graph engine
 * (dependency-graph.ts) — no duplicate resolution logic lives here.
 */
function getContainerDependencies(_req: Request, res: Response) {
  // Same container set as the list handler (rollback containers hidden), so
  // dependencyCount on list rows always agrees with this graph's edges.
  const containers = storeContainer.getContainers({ excludeRollbackContainers: true });
  const crossHostOrdering = getCrossHostOrderingEnabled();
  const { nodes, edges, unresolved, ambiguous, crossHostIgnored } = buildDependencyGraph(
    containers,
    { crossHostOrdering },
  );
  const { cycles } = topologicalSort(nodes, edges);
  const containerById = new Map<string, Container>(
    containers.map((container) => [container.id, container]),
  );

  res.status(200).json({
    nodes: nodes.map((node) => {
      const container = containerById.get(node.id);
      return {
        id: node.id,
        name: node.name,
        // Stryker disable next-line OptionalChaining: every node is built from `containers`, so the lookup always hits; the `?.` only satisfies the Map type
        displayName: container?.displayName ?? node.name,
        // Stryker disable next-line OptionalChaining: same always-hit lookup as displayName above
        watcher: container?.watcher,
        agent: node.agent,
      };
    }),
    edges: serializeEdges(edges, nodes, crossHostOrdering),
    cycles,
    unresolved,
    ambiguous,
    crossHostIgnored,
  });
}

/**
 * The subgraph relevant to a dependency chain rooted at `rootId`: every
 * container in the same weakly-connected component (dependencies AND
 * dependents, transitively), scoped to the full container list so the wave
 * structure below is exactly what runAcceptedContainerUpdates would compute
 * for this same set (design §4 "preview always matches what actually runs").
 */
function resolveDependencyChain(rootId: string): {
  chainContainers: Container[];
  unresolved: ReturnType<typeof buildDependencyGraph>['unresolved'];
  ambiguous: ReturnType<typeof buildDependencyGraph>['ambiguous'];
  cycles: string[][];
} {
  const graphOptions = { crossHostOrdering: getCrossHostOrderingEnabled() };
  const allContainers = storeContainer.getContainers();
  const full = buildDependencyGraph(allContainers, graphOptions);
  const componentIds = getConnectedComponentIds(rootId, full.edges);
  const chainContainers = allContainers.filter((container) => componentIds.has(container.id));

  const scoped = buildDependencyGraph(chainContainers, graphOptions);
  const { cycles } = topologicalSort(scoped.nodes, scoped.edges);

  // An ambiguous ref's candidates sit outside the chain (it has no edge), so
  // the scoped pass can only see it as unresolved. Report it from the full
  // graph instead, once.
  const ambiguous = full.ambiguous.filter((entry) => componentIds.has(entry.nodeId));
  const ambiguousKeys = new Set(ambiguous.map((entry) => `${entry.nodeId}\u0000${entry.target}`));
  const unresolved = scoped.unresolved.filter(
    (entry) => !ambiguousKeys.has(`${entry.nodeId}\u0000${entry.missingTarget}`),
  );

  return { chainContainers, unresolved, ambiguous, cycles };
}

/**
 * POST /:id/update-chain-preview — dry-run wave preview (design §4). Calls
 * the exact same buildDependencyGraph/topologicalSort pair
 * runAcceptedContainerUpdates dispatches from, over the exact same
 * connected-component subgraph a real dependency-group update would use, so
 * the preview can never drift from what actually runs.
 */
function previewUpdateChain(req: Request, res: Response) {
  const id = req.params.id as string;
  const target = storeContainer.getContainer(id);
  if (!target) {
    sendErrorResponse(res, 404, 'Container not found');
    return;
  }

  const { chainContainers, unresolved, ambiguous, cycles } = resolveDependencyChain(id);
  const containerById = new Map<string, Container>(
    chainContainers.map((container) => [container.id, container]),
  );
  const crossHostOrdering = getCrossHostOrderingEnabled();
  const { nodes, edges } = buildDependencyGraph(chainContainers, { crossHostOrdering });
  const { waves } = topologicalSort(nodes, edges);
  const containerIdsWithResolvedDependsOn = collectContainerIdsWithResolvedDependsOn(edges);

  res.status(200).json({
    waves: waves.map((wave, index) => ({
      index,
      containers: wave.map((containerId) => {
        const container = containerById.get(containerId);
        return {
          id: containerId,
          // Stryker disable next-line OptionalChaining: every wave id comes from chainContainers, so the lookup always hits
          name: container?.name,
          // Stryker disable StringLiteral: unreachable fallback, see the v8 ignore below
          /* v8 ignore next -- defensive only: containerById is built from the
             same chainContainers set buildDependencyGraph/topologicalSort ran
             over, so every wave containerId always has a match. */
          actionKind: container
            ? resolveDependencyActionKind(container, containerIdsWithResolvedDependsOn)
            : 'update',
          // Stryker restore StringLiteral
          // Stryker disable next-line OptionalChaining: the container always exists here, see above
          ...(crossHostOrdering && container?.agent ? { agent: container.agent } : {}),
        };
      }),
    })),
    ...(crossHostOrdering ? { edges: serializeEdges(edges, nodes, true) } : {}),
    warnings: { cycles, unresolved, ambiguous },
  });
}

/**
 * Init Router.
 * @returns {*}
 */
export function init() {
  router.use(nocache());
  router.get('/dependencies', scoped('read', getContainerDependencies));
  router.post('/:id/update-chain-preview', scoped('containers:watch', previewUpdateChain));
  return router;
}

export { resolveDependencyChain };
