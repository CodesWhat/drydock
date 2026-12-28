/**
 * GPU alerts, one per GPU and metric.
 *
 * A value has to stay at or above its limit for the configured period to fire, and
 * then stay a margin below it for as long to recover, so a value hovering around
 * the limit sends nothing twice. Monitoring itself alerts too: a source that fails,
 * or a known GPU that its source stops reporting, for ten minutes.
 */
import type { GpuThresholdEventPayload } from '../event/index.js';
import logger from '../log/index.js';
import * as gpuAlertState from '../store/gpu-alert-state.js';
import { getErrorMessage } from '../util/error.js';
import type { GpuSourceConfiguration } from './config.js';
import { getGpuLimits } from './limits.js';
import type { GpuDevice, GpuSourceStatus } from './monitor.js';

const log = logger.child({ component: 'gpu.alerts' });

const GPU_RECOVERY_MARGIN_PERCENT = 5;
const GPU_RECOVERY_MARGIN_CELSIUS = 3;
export const GPU_MONITOR_FAILURE_MINUTES = 10;
const MONITOR_FAILURE_SECONDS = GPU_MONITOR_FAILURE_MINUTES * 60;

function memoryPercent({ memoryUsedBytes, memoryTotalBytes }: GpuDevice): number | null {
  if (memoryUsedBytes === null || !memoryTotalBytes) {
    return null;
  }
  return (memoryUsedBytes / memoryTotalBytes) * 100;
}

const METRICS = [
  {
    metric: 'utilization',
    margin: GPU_RECOVERY_MARGIN_PERCENT,
    read: (device: GpuDevice) => device.utilizationPercent,
  },
  { metric: 'memory', margin: GPU_RECOVERY_MARGIN_PERCENT, read: memoryPercent },
  {
    metric: 'temperature',
    margin: GPU_RECOVERY_MARGIN_CELSIUS,
    read: (device: GpuDevice) => device.temperatureCelsius,
  },
] as const;

function hostName({ watcher, agent }: { watcher: string; agent: string | null }): string {
  if (!agent) {
    return watcher;
  }
  return watcher === 'local' ? agent : `${agent}/${watcher}`;
}

type GpuLimitMetric = (typeof METRICS)[number]['metric'];

/** A value that is at or over its limit right now. */
export interface GpuBreach {
  metric: GpuLimitMetric;
  since: string;
  /** When the alert for it was raised. Null while the period is still running. */
  alertedAt: string | null;
}

export interface GpuAlertEvaluator {
  breaches(gpuId: string): GpuBreach[];
  evaluate(
    device: GpuDevice,
    source: GpuSourceConfiguration,
    state: { fresh: boolean; answered: boolean },
  ): void;
  evaluateSource(status: GpuSourceStatus, source: GpuSourceConfiguration): void;
  /** Drop the saved alerts of sources that are gone, which nothing could recover. */
  prune(sources: readonly GpuSourceConfiguration[]): void;
}

interface GpuAlertOptions {
  emit: (payload: GpuThresholdEventPayload) => Promise<void>;
  /** The containers given a GPU, by GPU id. */
  getContainerNames: (gpuId: string) => string[];
  now?: () => number;
}

type GpuMetric = (typeof METRICS)[number];

export function createGpuAlertEvaluator(options: GpuAlertOptions): GpuAlertEvaluator {
  return new AlertEvaluator(options);
}

class AlertEvaluator implements GpuAlertEvaluator {
  /** When each GPU and metric started counting towards a change of state. */
  private readonly since = new Map<string, number>();
  /** When each value went over its limit. Null records a dip while its alert is still active. */
  private readonly overSince = new Map<string, number | null>();
  private readonly now: () => number;

  constructor(private readonly options: GpuAlertOptions) {
    this.now = options.now ?? Date.now;
  }

  private trackBreach(
    gpuId: string,
    metric: GpuLimitMetric,
    over: boolean,
    forSeconds: number,
    firing: boolean,
  ): void {
    const key = JSON.stringify([gpuId, metric]);
    if (!over) {
      if (firing) this.overSince.set(key, null);
      else this.overSince.delete(key);
      return;
    }
    const previous = this.overSince.get(key);
    if (typeof previous === 'number') return;
    // Restore the start once after a restart, but a dip observed this run ends it.
    const firedAt =
      previous === undefined ? gpuAlertState.getGpuAlertFiredAt(gpuId, metric) : undefined;
    this.overSince.set(key, firedAt ? Date.parse(firedAt) - forSeconds * 1000 : this.now());
  }

  /** True once `counts` has held for `seconds` without a break. */
  private held(gpuId: string, metric: string, counts: boolean, seconds: number): boolean {
    const key = JSON.stringify([gpuId, metric]);
    if (!counts) {
      this.since.delete(key);
      return false;
    }
    const started = this.since.get(key) ?? this.now();
    this.since.set(key, started);
    if (this.now() - started < seconds * 1000) {
      return false;
    }
    this.since.delete(key);
    return true;
  }

  private send(payload: GpuThresholdEventPayload): void {
    if (payload.state === 'firing') {
      gpuAlertState.markGpuAlertFiring(payload.gpuId, payload.metric);
    } else {
      gpuAlertState.clearGpuAlert(payload.gpuId, payload.metric);
      this.overSince.delete(JSON.stringify([payload.gpuId, payload.metric]));
    }
    this.options.emit(payload).catch((error: unknown) => {
      log.warn(`GPU alert could not be sent (${getErrorMessage(error)})`);
    });
  }

  private describe(device: GpuDevice, source: GpuSourceConfiguration) {
    return {
      gpuId: device.id,
      gpuName: device.index === null ? 'GPU' : `GPU ${device.index}`,
      ...(device.model ? { model: device.model } : {}),
      host: hostName(device),
      source: source.name,
    };
  }

  private monitoring(metric: 'source' | 'missing', state: 'firing' | 'recovered') {
    return {
      state,
      metric,
      value: GPU_MONITOR_FAILURE_MINUTES,
      limit: GPU_MONITOR_FAILURE_MINUTES,
      forSeconds: MONITOR_FAILURE_SECONDS,
    };
  }

  private evaluateMissing(
    device: GpuDevice,
    source: GpuSourceConfiguration,
    { fresh, answered }: { fresh: boolean; answered: boolean },
  ): void {
    const firing = gpuAlertState.isGpuAlertFiring(device.id, 'missing');
    const due = this.held(
      device.id,
      'missing',
      answered && !fresh && !firing,
      MONITOR_FAILURE_SECONDS,
    );
    if (due || (fresh && firing)) {
      this.send({
        ...this.describe(device, source),
        ...this.monitoring('missing', fresh ? 'recovered' : 'firing'),
        containers: this.options.getContainerNames(device.id),
      });
    }
  }

  private evaluateLimits(device: GpuDevice, source: GpuSourceConfiguration): void {
    const limits = getGpuLimits(source.alerts, device.vendor);
    const { forSeconds } = source.alerts;
    for (const metric of METRICS) {
      this.evaluateLimit(device, source, metric, limits[metric.metric], forSeconds);
    }
  }

  private evaluateLimit(
    device: GpuDevice,
    source: GpuSourceConfiguration,
    { metric, margin, read }: GpuMetric,
    limit: number | null,
    forSeconds: number,
  ): void {
    const firing = gpuAlertState.isGpuAlertFiring(device.id, metric);
    if (limit === null) {
      this.trackBreach(device.id, metric, false, forSeconds, false);
      if (firing) gpuAlertState.clearGpuAlert(device.id, metric);
      return;
    }
    // Old values never alert, and never recover either.
    const value = device.stale ? null : read(device);
    const over = value !== null && value >= limit;
    this.trackBreach(device.id, metric, over, forSeconds, firing);
    const counts = firing ? recovering(value, metric, limit, margin) : over;
    if (this.held(device.id, metric, counts, forSeconds)) {
      this.send({
        ...this.describe(device, source),
        state: firing ? 'recovered' : 'firing',
        metric,
        value: Math.round((value as number) * 10) / 10,
        limit,
        forSeconds,
        containers: this.options.getContainerNames(device.id),
      });
    }
  }

  breaches(gpuId: string): GpuBreach[] {
    return METRICS.flatMap(({ metric }) => {
      const started = this.overSince.get(JSON.stringify([gpuId, metric]));
      return typeof started !== 'number'
        ? []
        : [
            {
              metric,
              since: new Date(started).toISOString(),
              alertedAt: gpuAlertState.getGpuAlertFiredAt(gpuId, metric) ?? null,
            },
          ];
    });
  }

  evaluate(
    device: GpuDevice,
    source: GpuSourceConfiguration,
    state: { fresh: boolean; answered: boolean },
  ): void {
    this.evaluateMissing(device, source, state);
    // A single missed scrape says nothing about the values either way.
    if (state.fresh || device.stale) {
      this.evaluateLimits(device, source);
    }
  }

  evaluateSource(status: GpuSourceStatus, source: GpuSourceConfiguration): void {
    const gpuId = `${source.name}:`;
    const firing = gpuAlertState.isGpuAlertFiring(gpuId, 'source');
    const failing = status.status === 'error';
    const due = this.held(gpuId, 'source', failing && !firing, MONITOR_FAILURE_SECONDS);
    if (due || (status.status === 'ok' && firing)) {
      this.send({
        gpuId,
        gpuName: `GPU source ${source.name}`,
        host: hostName(status),
        source: source.name,
        ...this.monitoring('source', due ? 'firing' : 'recovered'),
        ...(due && status.error ? { reason: status.error } : {}),
        containers: [],
      });
    }
  }

  prune(sources: readonly GpuSourceConfiguration[]): void {
    const names = new Set(sources.map((source) => source.name));
    for (const { gpuId, metric } of gpuAlertState.listFiringGpuAlerts()) {
      if (!names.has(gpuId.slice(0, gpuId.indexOf(':')))) {
        gpuAlertState.clearGpuAlert(gpuId, metric);
      }
    }
  }
}

function recovering(value: number | null, metric: GpuLimitMetric, limit: number, margin: number) {
  const recoveryLimit = metric === 'temperature' ? limit - margin : Math.max(0, limit - margin);
  return value !== null && value <= recoveryLimit;
}
