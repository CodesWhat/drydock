import { HttpResponse, http } from 'msw';
import type { OperationsSummary, OperationsSummaryRange } from '@/services/operations';
import { containers } from '../data/containers';
import { dependencyEdges } from '../data/dependencies';
import {
  allOperations,
  cancelOperation,
  type DemoContainer,
  getOperation,
  startOperation,
  updateRejection,
  viewOperation,
} from '../data/operations';
import { confirmationMissing, errorResponse } from './errors';
import { readJsonRecord } from './json';

const BULK_MAX_IDS = 200;

function findContainer(id: string | readonly string[] | undefined): DemoContainer | undefined {
  return containers.find((container) => container.id === id);
}

function buildGraph() {
  const byName = new Map(containers.map((container) => [container.name, container]));
  const edges = dependencyEdges.flatMap((edge) => {
    const from = byName.get(edge.from);
    const to = byName.get(edge.to);
    return from && to
      ? [{ from: from.id, to: to.id, action: edge.action, source: edge.source }]
      : [];
  });
  return { edges };
}

function connectedComponent(rootId: string): Set<string> {
  const { edges } = buildGraph();
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const edge of edges) {
      for (const [near, far] of [
        [edge.from, edge.to],
        [edge.to, edge.from],
      ]) {
        if (near === current && !seen.has(far)) {
          seen.add(far);
          queue.push(far);
        }
      }
    }
  }
  return seen;
}

function buildWaves(rootId: string) {
  const { edges } = buildGraph();
  const members = [...connectedComponent(rootId)];
  const waveOf = new Map<string, number>();
  const resolve = (id: string, trail: Set<string>): number => {
    const known = waveOf.get(id);
    if (known !== undefined) return known;
    if (trail.has(id)) return 0;
    trail.add(id);
    const dependencies = edges.filter((edge) => edge.from === id).map((edge) => edge.to);
    const wave = dependencies.length
      ? 1 + Math.max(...dependencies.map((dep) => resolve(dep, trail)))
      : 0;
    waveOf.set(id, wave);
    return wave;
  };
  for (const id of members) resolve(id, new Set());
  const actionKind = (id: string): 'update' | 'restart' => {
    const outgoing = edges.filter((edge) => edge.from === id);
    return outgoing.length > 0 && outgoing.every((edge) => edge.action === 'restart')
      ? 'restart'
      : 'update';
  };
  const waveCount = Math.max(...waveOf.values()) + 1;
  return Array.from({ length: waveCount }, (_, index) => ({
    index,
    containers: members
      .filter((id) => waveOf.get(id) === index)
      .map((id) => {
        const container = findContainer(id);
        return { id, name: container?.name ?? id, actionKind: actionKind(id) };
      }),
  }));
}

function bumpPatch(tag: string): string {
  const match = /^(v?)(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return match ? `${match[1]}${match[2]}.${match[3]}.${Number(match[4]) + 1}` : tag;
}

function demoHistory(range: OperationsSummaryRange): OperationsSummary {
  const dayMs = 86_400_000;
  const now = Date.now();
  const count = Number.parseInt(range, 10);
  const start = (Math.floor(now / dayMs) - count + 1) * dayMs;
  const days = Array.from({ length: count }, (_, index) => {
    const at = start + index * dayMs;
    const day = at / dayMs;
    return {
      date: new Date(at).toISOString().slice(0, 10),
      applied: (day * 7) % 5,
      rolledBack: Number(day % 13 === 0),
      failed: Number(day % 9 === 0),
    };
  });
  for (const op of allOperations()) {
    const result = viewOperation(op);
    if (!result.completedAt) continue;
    const bucket = days[Math.floor((Date.parse(result.completedAt) - start) / dayMs)];
    if (!bucket) continue;
    if (result.status === 'rolled-back') bucket.rolledBack++;
    if (result.status === 'succeeded') bucket.applied++;
  }
  const totals = days.reduce(
    (sum, day) => ({
      applied: sum.applied + day.applied,
      rolledBack: sum.rolledBack + day.rolledBack,
      failed: sum.failed + day.failed,
    }),
    { applied: 0, rolledBack: 0, failed: 0 },
  );
  return {
    range,
    from: new Date(start).toISOString(),
    to: new Date(now).toISOString(),
    days,
    totals,
  };
}

export const containerOpsHandlers = [
  http.get('/api/v1/operations/summary', ({ request }) => {
    const range = new URL(request.url).searchParams.get('range') ?? '30d';
    if (range !== '7d' && range !== '30d' && range !== '90d') {
      return errorResponse(400, 'range must be one of 7d, 30d, 90d');
    }
    return HttpResponse.json(demoHistory(range));
  }),
  http.post('/api/v1/containers/update', async ({ request }) => {
    const body = await readJsonRecord(request);
    const ids = body?.containerIds;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > BULK_MAX_IDS ||
      !ids.every((id) => typeof id === 'string' && id.length > 0)
    ) {
      return errorResponse(
        400,
        `Invalid containerIds; expected a non-empty array of at most ${BULK_MAX_IDS} container ids`,
      );
    }
    const accepted: Array<{ containerId: string; containerName: string; operationId: string }> = [];
    const rejected: Array<{
      containerId: string;
      containerName: string;
      statusCode: number;
      message: string;
    }> = [];
    for (const id of new Set(ids as string[])) {
      const container = findContainer(id);
      const rejection = container && updateRejection(container);
      if (!container) {
        rejected.push({
          containerId: id,
          containerName: id,
          statusCode: 404,
          message: 'Container not found',
        });
      } else if (rejection) {
        rejected.push({ containerId: id, containerName: container.name, ...rejection });
      } else {
        accepted.push({
          containerId: id,
          containerName: container.name,
          operationId: startOperation(container),
        });
      }
    }
    return HttpResponse.json({
      message: 'Container update requests processed',
      accepted,
      rejected,
    });
  }),

  http.get('/api/v1/update-operations/:id', ({ params }) => {
    const stored = getOperation(String(params.id));
    if (!stored) return errorResponse(404, 'Operation not found');
    return HttpResponse.json(viewOperation(stored));
  }),

  http.post('/api/v1/operations/:id/cancel', ({ params }) => {
    const stored = getOperation(String(params.id));
    if (!stored) return errorResponse(404, 'Operation not found');
    const current = viewOperation(stored);
    if (current.status !== 'queued' && current.status !== 'in-progress') {
      return errorResponse(409, 'Operation is not active', { status: current.status });
    }
    cancelOperation(stored);
    return HttpResponse.json(
      { data: viewOperation(stored) },
      { status: current.status === 'queued' ? 200 : 202 },
    );
  }),

  http.get('/api/v1/containers/dependencies', () =>
    HttpResponse.json({
      nodes: containers.map((container) => ({
        id: container.id,
        name: container.name,
        displayName: container.displayName,
        watcher: container.watcher,
      })),
      edges: buildGraph().edges,
      cycles: [],
      unresolved: [],
      crossHostIgnored: [],
    }),
  ),

  http.post('/api/v1/containers/:id/update-chain-preview', ({ params }) => {
    if (!findContainer(params.id)) return errorResponse(404, 'Container not found');
    return HttpResponse.json({
      waves: buildWaves(String(params.id)),
      warnings: { cycles: [], unresolved: [] },
    });
  }),

  http.post('/api/v1/dependency-groups/:rootId/update', async ({ params, request }) => {
    if (confirmationMissing(request, 'dependency-group-update')) {
      return errorResponse(
        428,
        'Confirmation required: X-DD-Confirm-Action=dependency-group-update',
      );
    }
    const rootId = String(params.rootId);
    if (!findContainer(rootId)) return errorResponse(404, 'Container not found');
    const body = await readJsonRecord(request);
    const expected = body?.expectedContainerIds;
    if (
      expected !== undefined &&
      (!Array.isArray(expected) || !expected.every((id) => typeof id === 'string'))
    ) {
      return errorResponse(400, 'Invalid expectedContainerIds; expected an array of container ids');
    }
    const waves = buildWaves(rootId);
    const chainIds = waves.flatMap((wave) => wave.containers.map((entry) => entry.id));
    if (
      Array.isArray(expected) &&
      (expected.length !== chainIds.length || !chainIds.every((id) => expected.includes(id)))
    ) {
      return errorResponse(409, 'The dependency chain changed since it was previewed');
    }
    const accepted: Array<Record<string, unknown>> = [];
    const rejected: Array<Record<string, unknown>> = [];
    for (const wave of waves) {
      for (const entry of wave.containers) {
        const container = findContainer(entry.id);
        if (!container) continue;
        const restartOnly = entry.actionKind === 'restart';
        const rejection = updateRejection(container, restartOnly);
        if (!rejection) {
          accepted.push({
            containerId: entry.id,
            containerName: entry.name,
            operationId: startOperation(container, restartOnly),
            wave: wave.index,
            actionKind: entry.actionKind,
          });
        } else {
          rejected.push({ containerId: entry.id, containerName: entry.name, ...rejection });
        }
      }
    }
    return HttpResponse.json({
      message: 'Dependency group update requests processed',
      accepted,
      rejected,
    });
  }),

  http.post('/api/v1/containers/scan-all', async ({ request }) => {
    const body = await readJsonRecord(request);
    const requestId = typeof body?.requestId === 'string' ? body.requestId : undefined;
    return HttpResponse.json({
      cycleId: `demo-scan-${Date.now()}`,
      scheduledCount: containers.filter((container) => container.status === 'running').length,
      ...(requestId ? { requestId } : {}),
    });
  }),

  http.get('/api/v1/containers/:id/intermediate-release-notes', ({ params, request }) => {
    const container = findContainer(params.id);
    if (!container) return errorResponse(404, 'Container not found');
    const url = new URL(request.url);
    const from = url.searchParams.get('from')?.trim() ?? '';
    if (from === '') return errorResponse(400, "Query parameter 'from' is required");
    const to = url.searchParams.get('to')?.trim() || container.result?.tag || '';
    if (to === '') {
      return errorResponse(
        422,
        "Cannot determine target tag: provide 'to' or ensure the container has a pending update",
      );
    }
    const tags = [...new Set([bumpPatch(from), to])].filter((tag) => tag !== from);
    return HttpResponse.json({
      releaseNotes: tags.map((tag, index) => ({
        title: `${container.displayName} ${tag}`,
        body: `Demo release notes for ${container.displayName}\n\n- Changes since ${from}`,
        url: `https://github.com/CodesWhat/drydock/releases/tag/v${tag}`,
        publishedAt: new Date(Date.now() - (tags.length - index) * 86_400_000).toISOString(),
        provider: 'github',
      })),
      hiddenCount: 0,
    });
  }),
];
