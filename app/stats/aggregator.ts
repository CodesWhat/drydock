import logger from '../log/index.js';
import { getDockerWatcherRegistryId } from '../watchers/providers/docker/container-init.js';
import type { DockerContainerStats } from './calculation.js';
import { calculateContainerStatsSnapshot } from './calculation.js';
import { getStatsIntervalSeconds } from './config.js';

import {
  type ContainerResourceAlerts,
  hasResourceAlertRules,
  type ResourceAlertSample,
  type ResourceAlertTarget,
} from './resource-alerts.js';

const log = logger.child({ component: 'stats.aggregator' });

const DEFAULT_TOP_N = 5;

// Only the fields the tick reads, so the store's stats projection satisfies it.
type StatsContainer = ResourceAlertTarget;

interface ContainerStatsSummaryRow {
  id: string;
  name: string;
  cpuPercent: number;
  memoryUsageBytes: number;
  memoryLimitBytes: number;
  memoryPercent: number;
}

interface ContainerStatsSummary {
  timestamp: string;
  watchedCount: number;
  avgCpuPercent: number;
  totalMemoryUsageBytes: number;
  totalMemoryLimitBytes: number;
  totalMemoryPercent: number;
  topCpu: ContainerStatsSummaryRow[];
  topMemory: ContainerStatsSummaryRow[];
}

type SummaryListener = (summary: ContainerStatsSummary) => void;

export interface ContainerStatsAggregator {
  start(): void;
  stop(): void;
  getCurrent(): ContainerStatsSummary;
  subscribe(listener: SummaryListener): () => void;
}

interface DockerStatsSingleContainerApi {
  stats: (options: { stream: false; abortSignal: AbortSignal }) => Promise<DockerContainerStats>;
  inspect: (options: { abortSignal: AbortSignal }) => Promise<{
    Id?: string;
    State?: { Running?: boolean; StartedAt?: string };
  }>;
}

interface DockerStatsWatcherApi {
  dockerApi: {
    getContainer: (containerName: string) => DockerStatsSingleContainerApi;
  };
}

function isDockerStatsWatcherApi(watcher: unknown): watcher is DockerStatsWatcherApi {
  if (!watcher || typeof watcher !== 'object') {
    return false;
  }
  const dockerApi = (watcher as DockerStatsWatcherApi).dockerApi;
  return !!dockerApi && typeof dockerApi.getContainer === 'function';
}

export interface ContainerStatsAggregatorDependencies {
  getContainers: () => StatsContainer[];
  getWatchers: () => Record<string, unknown>;
  intervalSeconds?: number;
  topN?: number;
  resourceAlerts?: ContainerResourceAlerts;
  now?: () => number;
  setIntervalFn?: typeof globalThis.setInterval;
  clearIntervalFn?: typeof globalThis.clearInterval;
  fetchSnapshot?: (
    watcher: DockerStatsWatcherApi,
    containerName: string,
    signal: AbortSignal,
  ) => Promise<DockerContainerStats | null>;
}

function emptyContainerStatsSummary(timestamp: string): ContainerStatsSummary {
  return {
    timestamp,
    watchedCount: 0,
    avgCpuPercent: 0,
    totalMemoryUsageBytes: 0,
    totalMemoryLimitBytes: 0,
    totalMemoryPercent: 0,
    topCpu: [],
    topMemory: [],
  };
}

function cap(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function sortDesc(
  a: ContainerStatsSummaryRow,
  b: ContainerStatsSummaryRow,
  key: 'cpuPercent' | 'memoryPercent',
): number {
  const diff = b[key] - a[key];
  if (diff !== 0) {
    return diff;
  }
  return a.name.localeCompare(b.name);
}

function defaultFetchSnapshot(
  watcher: DockerStatsWatcherApi,
  containerName: string,
  abortSignal: AbortSignal,
): Promise<DockerContainerStats> {
  return watcher.dockerApi.getContainer(containerName).stats({ stream: false, abortSignal });
}

interface AggregatorRuntime {
  getContainers: () => StatsContainer[];
  getWatchers: () => Record<string, unknown>;
  intervalMs: number;
  topN: number;
  resourceAlerts?: ContainerResourceAlerts;
  now: () => number;
  setIntervalFn: typeof globalThis.setInterval;
  clearIntervalFn: typeof globalThis.clearInterval;
  fetchSnapshot: (
    watcher: DockerStatsWatcherApi,
    containerName: string,
    signal: AbortSignal,
  ) => Promise<DockerContainerStats | null>;
  previousPayloads: Map<
    string,
    { payload: DockerContainerStats; startedAt?: string; verified: boolean }
  >;
  current: ContainerStatsSummary;
  listeners: Set<SummaryListener>;
  timer?: ReturnType<typeof globalThis.setInterval>;
  activeTick?: Set<AbortController>;
}

async function pollContainer(
  runtime: AggregatorRuntime,
  pending: Set<AbortController>,
  container: StatsContainer,
  watcher: DockerStatsWatcherApi,
) {
  const request = new AbortController();
  pending.add(request);
  const cancelled = new Promise<void>((resolve) => {
    request.signal.onabort = () => resolve();
  });
  const canAlert = runtime.resourceAlerts !== undefined && hasResourceAlertRules(container);
  let payload: DockerContainerStats | null = null;
  let observedAt = runtime.now();
  let verifiedRun: string | null | undefined = canAlert ? null : undefined;
  const read = async () => {
    const stats = await runtime.fetchSnapshot(watcher, container.name, request.signal);
    if (request.signal.aborted) {
      return;
    }
    payload = stats;
    observedAt = runtime.now();
    if (canAlert && stats) {
      verifiedRun = await verifyAlertRun(container.id, stats, watcher, request.signal);
    }
  };
  // A non-streaming Docker sample may itself take more than a second. Both
  // reads share this deadline so checking a run never extends the tick.
  const deadline = setTimeout(() => request.abort(), cap(runtime.intervalMs * 0.8, 2500, 10000));
  try {
    await Promise.race([read(), cancelled]);
  } catch {
    // Keep a usable summary sample if only the alert's inspect failed.
  } finally {
    clearTimeout(deadline);
    pending.delete(request);
  }
  return { container, payload, observedAt, verifiedRun };
}

type PollResult = Awaited<ReturnType<typeof pollContainer>>;

async function verifyAlertRun(
  containerId: string,
  payload: DockerContainerStats,
  watcher: DockerStatsWatcherApi,
  abortSignal: AbortSignal,
): Promise<string | null> {
  if (payload.id !== undefined && payload.id !== containerId) {
    return null;
  }
  const readAt = Date.parse(payload.read ?? '');
  if (!Number.isFinite(readAt)) {
    return null;
  }
  const inspection = await watcher.dockerApi.getContainer(containerId).inspect({ abortSignal });
  if (inspection.Id !== containerId || inspection.State?.Running !== true) {
    return null;
  }
  const startedAt = inspection.State.StartedAt;
  if (!startedAt || startedAt.startsWith('0001-')) {
    return null;
  }
  // Docker timestamps share the daemon's clock. A sample in the same millisecond
  // as the start has no reliably established ordering.
  return readAt > Date.parse(startedAt) ? startedAt : null;
}

function buildSample(runtime: AggregatorRuntime, result: PollResult): ResourceAlertSample | null {
  const { container, payload, observedAt, verifiedRun } = result;
  // A by-name request can return a replacement between discovery and sampling.
  if (payload === null || (payload.id !== undefined && payload.id !== container.id)) {
    return null;
  }
  const last = runtime.previousPayloads.get(container.id);
  const startedAt = verifiedRun ?? container.details?.startedAt ?? last?.startedAt;
  const previousFromVerifiedRun =
    !verifiedRun || Date.parse(last?.payload.read ?? '') > Date.parse(verifiedRun);
  const previous =
    (last?.startedAt && last.startedAt !== startedAt) || !previousFromVerifiedRun
      ? undefined
      : last?.payload;
  const snapshot = calculateContainerStatsSnapshot(container.id, payload, previous, observedAt);
  // Summary deltas only need two valid stats reads. Alert deltas also need
  // consecutive inspections of the same run.
  runtime.previousPayloads.set(container.id, {
    payload,
    startedAt,
    verified: Boolean(verifiedRun),
  });
  return {
    snapshot,
    raw: payload,
    previous: verifiedRun && !last?.verified ? undefined : previous,
    verifiedRun: verifiedRun ?? undefined,
  };
}

function collectTargets(runtime: AggregatorRuntime) {
  const containers = runtime.getContainers();
  const watchers = runtime.getWatchers();
  runtime.resourceAlerts?.retainTargets(containers);

  const targets: Array<{ container: StatsContainer; watcher: DockerStatsWatcherApi }> = [];
  for (const container of containers) {
    const watcherId = getDockerWatcherRegistryId(container.watcher, container.agent ?? undefined); // #386
    const watcher = watchers[watcherId];
    if (isDockerStatsWatcherApi(watcher)) {
      targets.push({ container, watcher });
    } else {
      runtime.resourceAlerts?.evaluate(container, undefined, runtime.now(), runtime.intervalMs);
    }
  }

  return targets;
}

async function pollAndEvaluate(
  runtime: AggregatorRuntime,
  pending: Set<AbortController>,
  container: StatsContainer,
  watcher: DockerStatsWatcherApi,
) {
  const result = await pollContainer(runtime, pending, container, watcher);
  if (runtime.activeTick !== pending) {
    return undefined;
  }
  const sample = buildSample(runtime, result);
  const alertSample = result.verifiedRun === null ? undefined : (sample ?? undefined);
  runtime.resourceAlerts?.evaluate(container, alertSample, runtime.now(), runtime.intervalMs);
  if (!sample) {
    runtime.previousPayloads.delete(container.id);
  }
  return sample ? { container, snapshot: sample.snapshot } : undefined;
}

async function runTick(runtime: AggregatorRuntime): Promise<void> {
  if (runtime.activeTick) {
    return;
  }

  const pending = new Set<AbortController>();
  runtime.activeTick = pending;
  try {
    const reports = await Promise.all(
      collectTargets(runtime).map(({ container, watcher }) =>
        pollAndEvaluate(runtime, pending, container, watcher),
      ),
    );

    if (runtime.activeTick !== pending) {
      return;
    }

    const rows: ContainerStatsSummaryRow[] = [];
    const sampledIds = new Set<string>();
    for (const report of reports) {
      if (report) {
        const { container, snapshot } = report;
        sampledIds.add(container.id);
        rows.push({
          id: container.id,
          name: container.name,
          cpuPercent: snapshot.cpuPercent,
          memoryUsageBytes: snapshot.memoryUsageBytes,
          memoryLimitBytes: snapshot.memoryLimitBytes,
          memoryPercent: snapshot.memoryPercent,
        });
      }
    }

    const watchedCount = rows.length;
    const avgCpuPercent =
      watchedCount > 0
        ? cap(rows.reduce((sum, r) => sum + r.cpuPercent, 0) / watchedCount, 0, 100)
        : 0;
    const totalMemoryUsageBytes = rows.reduce((sum, r) => sum + r.memoryUsageBytes, 0);
    const totalMemoryLimitBytes = rows.reduce((sum, r) => sum + r.memoryLimitBytes, 0);
    const totalMemoryPercent =
      totalMemoryLimitBytes > 0
        ? cap((totalMemoryUsageBytes / totalMemoryLimitBytes) * 100, 0, 100)
        : 0;

    const topCpu = [...rows].sort((a, b) => sortDesc(a, b, 'cpuPercent')).slice(0, runtime.topN);
    const topMemory = [...rows]
      .sort((a, b) => sortDesc(a, b, 'memoryPercent'))
      .slice(0, runtime.topN);

    const summary: ContainerStatsSummary = {
      timestamp: new Date(runtime.now()).toISOString(),
      watchedCount,
      avgCpuPercent,
      totalMemoryUsageBytes,
      totalMemoryLimitBytes,
      totalMemoryPercent,
      topCpu,
      topMemory,
    };

    runtime.current = summary;

    for (const listener of runtime.listeners) {
      try {
        listener(summary);
      } catch (err: unknown) {
        log.warn({ err }, 'Stats aggregator listener threw');
      }
    }

    for (const id of runtime.previousPayloads.keys()) {
      if (!sampledIds.has(id)) {
        runtime.previousPayloads.delete(id);
      }
    }
  } finally {
    if (runtime.activeTick === pending) runtime.activeTick = undefined;
  }
}

function unrefTimer(timer: ReturnType<typeof globalThis.setInterval>): void {
  const maybeUnref = (timer as { unref?: unknown }).unref;
  if (typeof maybeUnref === 'function') {
    maybeUnref.call(timer);
  }
}

export function createContainerStatsAggregator(
  deps: ContainerStatsAggregatorDependencies,
): ContainerStatsAggregator {
  const now = deps.now ?? (() => Date.now());
  const runtime: AggregatorRuntime = {
    getContainers: deps.getContainers,
    getWatchers: deps.getWatchers,
    intervalMs: Math.max(1, deps.intervalSeconds ?? getStatsIntervalSeconds()) * 1000,
    topN: deps.topN ?? DEFAULT_TOP_N,
    resourceAlerts: deps.resourceAlerts,
    now,
    setIntervalFn: deps.setIntervalFn ?? globalThis.setInterval,
    clearIntervalFn: deps.clearIntervalFn ?? globalThis.clearInterval,
    fetchSnapshot: deps.fetchSnapshot ?? defaultFetchSnapshot,
    previousPayloads: new Map(),
    current: emptyContainerStatsSummary(new Date(now()).toISOString()),
    listeners: new Set(),
  };

  return {
    start() {
      if (runtime.timer !== undefined) {
        return;
      }
      runtime.timer = runtime.setIntervalFn(() => {
        void runTick(runtime).catch((err: unknown) => {
          log.warn({ err }, 'Stats aggregator tick failed');
        });
      }, runtime.intervalMs);
      unrefTimer(runtime.timer);
    },

    stop() {
      if (runtime.timer !== undefined) {
        runtime.clearIntervalFn(runtime.timer);
        runtime.timer = undefined;
      }
      for (const request of runtime.activeTick ?? []) request.abort();
      runtime.activeTick = undefined;
      runtime.listeners.clear();
      runtime.previousPayloads.clear();
      runtime.resourceAlerts?.clear();
    },

    getCurrent() {
      return runtime.current;
    },

    subscribe(listener: SummaryListener) {
      runtime.listeners.add(listener);
      return () => {
        runtime.listeners.delete(listener);
      };
    },
  };
}
