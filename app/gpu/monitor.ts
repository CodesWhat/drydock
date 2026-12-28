/**
 * Scrapes every configured exporter on one interval and holds what they said: the
 * latest reading per GPU and the state of each source. It can be seeded with the
 * GPUs seen before a restart, so a card that vanished across one is still noticed.
 */
import logger from '../log/index.js';
import { getErrorMessage } from '../util/error.js';
import { type GpuReading, MAX_GPUS_PER_SOURCE } from './adapters.js';
import type { GpuSourceConfiguration } from './config.js';
import { describeScrapeFailure, type GpuScrapeErrorCode } from './scrape.js';

const log = logger.child({ component: 'gpu.monitor' });

const GPU_STALE_AFTER_MISSES = 3;
const GPU_FORGET_AFTER_MS = 24 * 60 * 60 * 1000;

export interface GpuDevice extends Omit<GpuReading, 'key'> {
  /** `<source>:<uuid or index>` */
  id: string;
  sourceName: string;
  watcher: string;
  agent: string | null;
  sampledAt: string;
  /** Three scrapes in a row had no reading, so these values are the last known ones. */
  stale: boolean;
  /** Three answered scrapes in a row did not include this GPU. */
  missing: boolean;
}

/** A GPU seen before this process started. */
interface KnownGpu extends Pick<GpuReading, 'key' | 'vendor' | 'index' | 'uuid' | 'model'> {
  sourceName: string;
  lastSeen: number;
}

export interface GpuSourceStatus {
  name: string;
  watcher: string;
  agent: string | null;
  status: 'pending' | 'ok' | 'error';
  errorCode: GpuScrapeErrorCode | null;
  error: string | null;
  lastSuccessAt: string | null;
}

interface GpuSnapshot {
  devices: GpuDevice[];
  sources: GpuSourceStatus[];
}

export interface GpuMonitor {
  start(): void;
  stop(): void;
  /** Scrape every source that has no scrape in flight. */
  poll(): Promise<void>;
  getSnapshot(): GpuSnapshot;
  subscribe(listener: () => void): () => void;
}

export interface GpuMonitorOptions {
  intervalSeconds: number;
  sources: Array<{
    configuration: GpuSourceConfiguration;
    scrape: () => Promise<GpuReading[]>;
  }>;
  known?: readonly KnownGpu[];
  /** Called for every device of a source after each of its scrapes. */
  onSample?: (
    device: GpuDevice,
    source: GpuSourceConfiguration,
    /** `answered`: the scrape succeeded. `fresh`: it included this GPU. */
    state: { fresh: boolean; answered: boolean },
  ) => void;
  /** Called after each scrape of a source. */
  onSource?: (status: GpuSourceStatus, source: GpuSourceConfiguration) => void;
  now?: () => number;
  setIntervalFn?: typeof globalThis.setInterval;
  clearIntervalFn?: typeof globalThis.clearInterval;
}

interface TrackedDevice {
  reading: GpuReading;
  sampledAt: number;
  missed: number;
  /** Answered scrapes in a row without this GPU. */
  absent: number;
}

interface TrackedSource {
  configuration: GpuSourceConfiguration;
  scrape: () => Promise<GpuReading[]>;
  devices: Map<string, TrackedDevice>;
  status: GpuSourceStatus;
  inFlight: boolean;
}

function toDevice(source: TrackedSource, tracked: TrackedDevice): GpuDevice {
  const { key, ...reading } = tracked.reading;
  return {
    ...reading,
    id: `${source.configuration.name}:${key}`,
    sourceName: source.configuration.name,
    watcher: source.status.watcher,
    agent: source.status.agent,
    sampledAt: new Date(tracked.sampledAt).toISOString(),
    stale: tracked.missed >= GPU_STALE_AFTER_MISSES,
    missing: tracked.absent >= GPU_STALE_AFTER_MISSES,
  };
}

function record(source: TrackedSource, reading: GpuReading, at: number): void {
  source.devices.set(reading.key, { reading, sampledAt: at, missed: 0, absent: 0 });
}

/** A remembered GPU has an identity and no values until it answers. */
function remember(gpu: KnownGpu): TrackedDevice {
  const { key, vendor, index, uuid, model, lastSeen } = gpu;
  return {
    reading: {
      key,
      vendor,
      index,
      uuid,
      model,
      utilizationPercent: null,
      memoryUsedBytes: null,
      memoryTotalBytes: null,
      temperatureCelsius: null,
      powerWatts: null,
      powerLimitWatts: null,
      encoderPercent: null,
      decoderPercent: null,
      temperatureSensor: null,
      holders: null,
    },
    sampledAt: lastSeen,
    missed: GPU_STALE_AFTER_MISSES,
    absent: 0,
  };
}

/** Drop what has been gone for an hour, and the longest gone beyond the per-source cap. */
function evict(source: TrackedSource, at: number): void {
  const newestFirst = [...source.devices.entries()].sort(
    ([, a], [, b]) => b.sampledAt - a.sampledAt,
  );
  newestFirst.forEach(([key, device], position) => {
    if (position >= MAX_GPUS_PER_SOURCE || at - device.sampledAt > GPU_FORGET_AFTER_MS) {
      source.devices.delete(key);
    }
  });
}

function trackSources(
  { sources, known = [] }: GpuMonitorOptions,
  startedAt: number,
): TrackedSource[] {
  return sources.map(({ configuration, scrape }) => ({
    configuration,
    scrape,
    devices: new Map(
      known
        .filter(
          (gpu) =>
            gpu.sourceName === configuration.name &&
            startedAt - gpu.lastSeen <= GPU_FORGET_AFTER_MS,
        )
        .map((gpu) => [gpu.key, remember(gpu)]),
    ),
    inFlight: false,
    status: {
      name: configuration.name,
      watcher: configuration.watcher,
      agent: configuration.agent ?? null,
      status: 'pending',
      errorCode: null,
      error: null,
      lastSuccessAt: null,
    },
  }));
}

export function createGpuMonitor(options: GpuMonitorOptions): GpuMonitor {
  return new Monitor(options);
}

class Monitor implements GpuMonitor {
  private readonly tracked: TrackedSource[];
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof globalThis.setInterval> | undefined;
  private generation = 0;
  private readonly now: () => number;
  private readonly setIntervalFn: typeof globalThis.setInterval;
  private readonly clearIntervalFn: typeof globalThis.clearInterval;

  constructor(private readonly options: GpuMonitorOptions) {
    this.now = options.now ?? Date.now;
    this.setIntervalFn = options.setIntervalFn ?? globalThis.setInterval;
    this.clearIntervalFn = options.clearIntervalFn ?? globalThis.clearInterval;
    this.tracked = trackSources(options, this.now());
  }

  private run(label: string, callback: () => void): void {
    try {
      callback();
    } catch (error: unknown) {
      log.warn(`GPU ${label} failed (${getErrorMessage(error)})`);
    }
  }

  private apply(source: TrackedSource, readings: GpuReading[], at: number): void {
    for (const reading of readings) {
      record(source, reading, at);
    }
    if (source.status.status === 'error') {
      log.info(`GPU source ${source.status.name} answers again`);
    }
    Object.assign(source.status, {
      status: 'ok',
      errorCode: null,
      error: null,
      lastSuccessAt: new Date(at).toISOString(),
    });
  }

  private fail(source: TrackedSource, error: unknown): void {
    const failure = describeScrapeFailure(error);
    // One line per outage, not one per interval.
    if (source.status.errorCode !== failure.code) {
      log.warn(`GPU source ${source.status.name} failed: ${failure.message}`);
    }
    Object.assign(source.status, {
      status: 'error',
      errorCode: failure.code,
      error: failure.message,
    });
  }

  private publish(source: TrackedSource, fresh: ReadonlySet<string>, answered: boolean): void {
    this.run('source handling', () =>
      this.options.onSource?.({ ...source.status }, source.configuration),
    );
    for (const [key, device] of source.devices) {
      if (!fresh.has(key)) {
        device.missed += 1;
        device.absent += answered ? 1 : 0;
      }
      this.run('sample handling', () =>
        this.options.onSample?.(toDevice(source, device), source.configuration, {
          fresh: fresh.has(key),
          answered,
        }),
      );
    }
    for (const listener of this.listeners) {
      this.run('listener', listener);
    }
  }

  private async scrapeSource(source: TrackedSource): Promise<void> {
    if (source.inFlight) {
      return;
    }
    source.inFlight = true;
    const started = this.generation;
    let readings: GpuReading[] = [];
    let failure: { error: unknown } | undefined;
    try {
      readings = await source.scrape();
    } catch (error: unknown) {
      failure = { error };
    }
    source.inFlight = false;
    if (started !== this.generation) {
      return;
    }
    const at = this.now();
    if (failure) {
      this.fail(source, failure.error);
    } else {
      this.apply(source, readings, at);
    }
    evict(source, at);
    this.publish(source, new Set(readings.map((reading) => reading.key)), !failure);
  }

  async poll(): Promise<void> {
    await Promise.all(this.tracked.map((source) => this.scrapeSource(source)));
  }

  start(): void {
    if (this.timer !== undefined || this.tracked.length === 0) {
      return;
    }
    this.timer = this.setIntervalFn(() => void this.poll(), this.options.intervalSeconds * 1000);
    this.timer.unref?.();
    void this.poll();
  }

  stop(): void {
    this.generation += 1;
    if (this.timer !== undefined) {
      this.clearIntervalFn(this.timer);
      this.timer = undefined;
    }
    this.listeners.clear();
  }

  getSnapshot(): GpuSnapshot {
    return {
      devices: this.tracked.flatMap((source) =>
        [...source.devices.values()].map((device) => toDevice(source, device)),
      ),
      sources: this.tracked.map((source) => ({ ...source.status })),
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
