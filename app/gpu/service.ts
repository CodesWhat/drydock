/**
 * GPU monitoring on the controller: the monitor, its history and its alerts, and
 * the view of them the API serves. That view never carries a source's URL or
 * credentials.
 */
import { emitGpuThreshold } from '../event/index.js';
import * as storeContainer from '../store/container.js';
import * as gpuHistoryStore from '../store/gpu-history.js';
import * as notificationStore from '../store/notification.js';
import { createGpuAlertEvaluator, type GpuAlertEvaluator, type GpuBreach } from './alerts.js';
import { type GpuSourceConfiguration, getGpuConfiguration } from './config.js';
import {
  createGpuHistory,
  GPU_HISTORY_RETENTION_MS,
  type GpuHistory,
  type GpuHistoryPoint,
  type GpuHistoryRange,
  type GpuPeakValues,
} from './history.js';
import { getGpuLimits } from './limits.js';
import {
  type GpuContainerReference,
  type GpuUnmatchedContainer,
  matchGpuContainers,
} from './match.js';
import {
  createGpuMonitor,
  type GpuDevice,
  type GpuMonitor,
  type GpuSourceStatus,
} from './monitor.js';
import { createGpuScraper } from './scrape.js';

interface GpuViewDevice extends Omit<GpuDevice, 'sourceName' | 'watcher' | 'agent' | 'holders'> {
  host: { watcher: string; agent: string | null };
  /** Null where no limit applies. Rows over one are highlighted and alert. */
  limits: {
    utilizationPercent: number | null;
    memoryPercent: number | null;
    temperatureCelsius: number | null;
  };
  peak24h: GpuPeakValues;
  /** Values at or over their limit. `alertedAt` is null unless the alert rule is on. */
  over: GpuBreach[];
  /** The exporter says which container holds how much memory. */
  memoryAttributed: boolean;
  containers: GpuContainerReference[];
  history?: GpuHistoryPoint[];
}

export interface GpuView {
  data: GpuViewDevice[];
  sources: Array<GpuSourceStatus & { gpuCount: number; containerCount: number }>;
  /** GPU containers that are on no GPU here, and why. */
  unmatched: GpuUnmatchedContainer[];
  /** Changes when the time window of the GPU history advances. */
  historyVersion: number;
}

interface Running {
  monitor: GpuMonitor;
  history: GpuHistory;
  evaluator: GpuAlertEvaluator;
  sources: Map<string, GpuSourceConfiguration>;
}

let running: Running | undefined;

function match(devices: GpuDevice[], sources: GpuSourceStatus[]) {
  return matchGpuContainers({
    gpus: devices,
    containers: storeContainer.getContainersForGpu(),
    sources,
  });
}

function compareDevices(a: GpuDevice, b: GpuDevice): number {
  const byHost = (a.agent ?? '').localeCompare(b.agent ?? '') || a.watcher.localeCompare(b.watcher);
  const byIndex = (a.index ?? Number.MAX_SAFE_INTEGER) - (b.index ?? Number.MAX_SAFE_INTEGER);
  return byHost || a.vendor.localeCompare(b.vendor) || byIndex || a.id.localeCompare(b.id);
}

const NO_PEAKS: GpuPeakValues = {
  utilizationPercent: null,
  utilizationAt: null,
  memoryUsedBytes: null,
  memoryUsedAt: null,
  temperatureCelsius: null,
  temperatureAt: null,
  powerWatts: null,
  powerAt: null,
};

/** @param range include each GPU's history over this range */
export function getGpuView(range?: GpuHistoryRange): GpuView {
  const snapshot = running?.monitor.getSnapshot() ?? { devices: [], sources: [] };
  const { byGpu, unmatched } = match(snapshot.devices, snapshot.sources);
  const peaks = running?.history.peaks();
  const series = range
    ? running?.history.series(
        snapshot.devices.map((device) => device.id),
        range,
      )
    : undefined;

  const alerting = notificationStore.getNotificationRule('gpu-threshold')?.enabled === true;
  const data = [...snapshot.devices].sort(compareDevices).map((device): GpuViewDevice => {
    const { sourceName, watcher, agent, holders, ...reading } = device;
    // A device only exists while monitoring runs, and for a configured source.
    const { sources: configured, evaluator } = running as Running;
    const limits = getGpuLimits(
      configured.get(sourceName)?.alerts as GpuSourceConfiguration['alerts'],
      device.vendor,
    );
    return {
      ...reading,
      host: { watcher, agent },
      limits: {
        utilizationPercent: limits.utilization,
        memoryPercent: limits.memory,
        temperatureCelsius: limits.temperature,
      },
      peak24h: peaks?.get(device.id) ?? NO_PEAKS,
      over: evaluator
        .breaches(device.id)
        .map((breach) => (alerting ? breach : { ...breach, alertedAt: null })),
      memoryAttributed: holders !== null,
      containers: byGpu.get(device.id) as GpuContainerReference[],
      ...(series ? { history: series.get(device.id) } : {}),
    };
  });

  const sources = snapshot.sources.map((status) => {
    const own = snapshot.devices.filter((device) => device.sourceName === status.name);
    const matched = new Set(
      own.flatMap((device) =>
        (byGpu.get(device.id) as GpuContainerReference[]).map((container) => container.id),
      ),
    );
    return { ...status, gpuCount: own.length, containerCount: matched.size };
  });

  return { data, sources, unmatched, historyVersion: running?.history.version() ?? 0 };
}

/** Called after each scrape of any source. */
export function subscribeGpuUpdates(listener: () => void): () => void {
  return running?.monitor.subscribe(listener) ?? (() => undefined);
}

/**
 * Start scraping the configured sources. Does nothing without one.
 * @throws Error when a source setting or CA file is wrong
 */
export function initGpuMonitoring(): void {
  if (running) {
    return;
  }
  const { intervalSeconds, sources } = getGpuConfiguration();
  if (sources.length === 0) {
    return;
  }
  const history = createGpuHistory();
  const evaluator = createGpuAlertEvaluator({
    emit: emitGpuThreshold,
    getContainerNames: (gpuId) => {
      const { devices, sources: statuses } = monitor.getSnapshot();
      // Asked while a sample of that GPU is evaluated, so it is in the snapshot.
      const given = match(devices, statuses).byGpu.get(gpuId) as GpuContainerReference[];
      return given.map((container) => container.name);
    },
  });
  const monitor = createGpuMonitor({
    intervalSeconds,
    sources: sources.map((configuration) => ({
      configuration,
      scrape: createGpuScraper(configuration),
    })),
    known: gpuHistoryStore.listKnownGpus(Date.now() - GPU_HISTORY_RETENTION_MS),
    onSample: (device, source, state) => {
      if (state.fresh) {
        history.record(device);
      }
      evaluator.evaluate(device, source, state);
    },
    onSource: (status, source) => evaluator.evaluateSource(status, source),
  });
  // Registered first, so later listeners see the minute that was just written.
  monitor.subscribe(() => history.flush());
  evaluator.prune(sources);
  running = {
    monitor,
    history,
    evaluator,
    sources: new Map(sources.map((source) => [source.name, source])),
  };
  monitor.start();
}

export function shutdownGpuMonitoring(): void {
  running?.monitor.stop();
  running = undefined;
}
