/**
 * Turns the samples of each minute into one average and peak per GPU, writes the
 * finished minutes in one transaction, and reads them back as evenly spaced slots.
 * A slot with no sample stays empty, so a gap reads as a gap.
 */
import logger from '../log/index.js';
import * as store from '../store/gpu-history.js';
import { GPU_HISTORY_FIELDS, type GpuHistoryField, type GpuMinute } from '../store/gpu-history.js';
import { getErrorMessage } from '../util/error.js';
import type { GpuDevice } from './monitor.js';

const log = logger.child({ component: 'gpu.history' });

const MINUTE_MS = 60_000;
const GPU_HISTORY_RETRY_BUFFER_MS = 60 * MINUTE_MS;
export const GPU_HISTORY_RETENTION_MS = 24 * 60 * MINUTE_MS;

export const GPU_HISTORY_RANGES = {
  '1h': { slotMs: MINUTE_MS, slots: 60 },
  '24h': { slotMs: 5 * MINUTE_MS, slots: 288 },
} as const;
export type GpuHistoryRange = keyof typeof GPU_HISTORY_RANGES;

export interface GpuHistoryPoint {
  at: string;
  utilizationPercent: number | null;
  utilizationPeakPercent: number | null;
  memoryUsedBytes: number | null;
  memoryUsedPeakBytes: number | null;
  temperatureCelsius: number | null;
  temperaturePeakCelsius: number | null;
  powerWatts: number | null;
  powerPeakWatts: number | null;
}

/** Each highest value and when it happened, to the minute. */
export interface GpuPeakValues {
  utilizationPercent: number | null;
  utilizationAt: string | null;
  memoryUsedBytes: number | null;
  memoryUsedAt: string | null;
  temperatureCelsius: number | null;
  temperatureAt: string | null;
  powerWatts: number | null;
  powerAt: string | null;
}

const PEAK_KEYS = {
  utilization: ['utilizationPercent', 'utilizationAt'],
  memory: ['memoryUsedBytes', 'memoryUsedAt'],
  temperature: ['temperatureCelsius', 'temperatureAt'],
  power: ['powerWatts', 'powerAt'],
} as const satisfies Record<GpuHistoryField, readonly [keyof GpuPeakValues, keyof GpuPeakValues]>;

const POINT_KEYS: Record<GpuHistoryField, [keyof GpuHistoryPoint, keyof GpuHistoryPoint]> = {
  utilization: ['utilizationPercent', 'utilizationPeakPercent'],
  memory: ['memoryUsedBytes', 'memoryUsedPeakBytes'],
  temperature: ['temperatureCelsius', 'temperaturePeakCelsius'],
  power: ['powerWatts', 'powerPeakWatts'],
};

const READ: Record<GpuHistoryField, (device: GpuDevice) => number | null> = {
  utilization: (device) => device.utilizationPercent,
  memory: (device) => device.memoryUsedBytes,
  temperature: (device) => device.temperatureCelsius,
  power: (device) => device.powerWatts,
};

interface Accumulator {
  sum: number;
  count: number;
  peak: number;
}

interface Bucket {
  gpuId: string;
  minute: number;
  values: Partial<Record<GpuHistoryField, Accumulator>>;
}

const round = (value: number) => Math.round(value * 10) / 10;

function highest(a: number | null | undefined, b: number | null | undefined): number | null {
  const present = [a, b].filter((value): value is number => typeof value === 'number');
  return present.length > 0 ? Math.max(...present) : null;
}

function toMinute({ gpuId, minute, values }: Bucket): GpuMinute {
  const stats = (field: GpuHistoryField) => {
    const value = values[field];
    return value
      ? { avg: round(value.sum / value.count), peak: value.peak }
      : { avg: null, peak: null };
  };
  return {
    gpuId,
    minute,
    utilization: stats('utilization'),
    memory: stats('memory'),
    temperature: stats('temperature'),
    power: stats('power'),
  };
}

/** One point per slot; the average of the minute averages and the highest peak. */
function toSeries(minutes: GpuMinute[], start: number, slotMs: number, slots: number) {
  const grouped: GpuMinute[][] = Array.from({ length: slots }, () => []);
  for (const minute of minutes) {
    grouped[Math.floor((minute.minute - start) / slotMs)]?.push(minute);
  }
  return grouped.map((group, slot) => {
    const point = { at: new Date(start + slot * slotMs).toISOString() } as GpuHistoryPoint;
    for (const field of GPU_HISTORY_FIELDS) {
      const [avgKey, peakKey] = POINT_KEYS[field];
      const averages = group
        .map((minute) => minute[field].avg)
        .filter((value): value is number => value !== null);
      Object.assign(point, {
        [avgKey]:
          averages.length > 0
            ? round(averages.reduce((total, value) => total + value, 0) / averages.length)
            : null,
        [peakKey]: group.reduce<number | null>(
          (peak, minute) => highest(peak, minute[field].peak),
          null,
        ),
      });
    }
    return point;
  });
}

export interface GpuHistory {
  record(device: GpuDevice): void;
  /** Write the minutes that are over. */
  flush(): void;
  series(gpuIds: readonly string[], range: GpuHistoryRange): Map<string, GpuHistoryPoint[]>;
  /** The highest value of the last 24 hours, per GPU. */
  peaks(): Map<string, GpuPeakValues>;
  /** The current chart minute, including when the sources report nothing. */
  version(): number;
}

export function createGpuHistory({ now = Date.now }: { now?: () => number } = {}): GpuHistory {
  return new History(now);
}

const minuteOf = (time: number) => Math.floor(time / MINUTE_MS) * MINUTE_MS;

class History implements GpuHistory {
  private readonly pending = new Map<string, Bucket>();
  private readonly devices = new Map<string, store.GpuDeviceRecord>();
  private retryAfter = 0;
  private writtenPeaks: { since: number; values: Map<string, store.GpuPeaks> } | undefined;

  constructor(private readonly now: () => number) {}

  record(device: GpuDevice): void {
    const at = Date.parse(device.sampledAt);
    const minute = minuteOf(at);
    const bucketKey = JSON.stringify([device.id, minute]);
    const bucket = this.pending.get(bucketKey) ?? { gpuId: device.id, minute, values: {} };
    for (const field of GPU_HISTORY_FIELDS) {
      const value = READ[field](device);
      if (value !== null) {
        const current = bucket.values[field] ?? { sum: 0, count: 0, peak: value };
        bucket.values[field] = {
          sum: current.sum + value,
          count: current.count + 1,
          peak: Math.max(current.peak, value),
        };
      }
    }
    this.pending.set(bucketKey, bucket);
    this.devices.set(device.id, {
      gpuId: device.id,
      sourceName: device.sourceName,
      key: device.id.slice(device.sourceName.length + 1),
      vendor: device.vendor,
      index: device.index,
      uuid: device.uuid,
      model: device.model,
      lastSeen: at,
    });
  }

  flush(): void {
    const at = this.now();
    if (at < this.retryAfter) {
      return;
    }
    const current = minuteOf(at);
    if (this.retryAfter > 0) this.dropOutsideBuffer(current);
    const finished = [...this.pending].filter(([, bucket]) => bucket.minute < current);
    if (finished.length === 0) {
      return;
    }
    try {
      store.writeGpuMinutes(
        finished.map(([, bucket]) => toMinute(bucket)),
        [...this.devices.values()],
        current - GPU_HISTORY_RETENTION_MS,
      );
    } catch (error: unknown) {
      this.retryAfter = at + MINUTE_MS;
      log.warn(`GPU history could not be written (${getErrorMessage(error)})`);
      return;
    }
    for (const [bucketKey] of finished) {
      this.pending.delete(bucketKey);
    }
    this.devices.clear();
    this.retryAfter = 0;
    this.writtenPeaks = undefined;
  }

  private dropOutsideBuffer(current: number): void {
    // Keep a short outage recoverable without letting failing writes grow for days.
    const oldest = current - GPU_HISTORY_RETRY_BUFFER_MS;
    for (const [key, bucket] of this.pending) {
      if (bucket.minute < oldest) this.pending.delete(key);
    }
    for (const [id, device] of this.devices) {
      if (device.lastSeen < oldest) this.devices.delete(id);
    }
  }

  series(gpuIds: readonly string[], range: GpuHistoryRange): Map<string, GpuHistoryPoint[]> {
    const { slotMs, slots } = GPU_HISTORY_RANGES[range];
    const end = Math.floor(this.now() / slotMs) * slotMs;
    const start = end - (slots - 1) * slotMs;
    const byGpu = new Map<string, GpuMinute[]>(gpuIds.map((id) => [id, []]));
    for (const minute of [
      ...store.listGpuMinutes(start),
      ...[...this.pending.values()].map(toMinute),
    ]) {
      byGpu.get(minute.gpuId)?.push(minute);
    }
    return new Map(
      [...byGpu].map(([id, minutes]) => [id, toSeries(minutes, start, slotMs, slots)]),
    );
  }

  peaks(): Map<string, GpuPeakValues> {
    const since = minuteOf(this.now()) - GPU_HISTORY_RETENTION_MS;
    if (this.writtenPeaks?.since !== since) {
      this.writtenPeaks = { since, values: store.getGpuPeaks(since) };
    }
    const highestPeaks = this.collectPeaks(since, this.writtenPeaks.values);
    return new Map(
      [...highestPeaks].map(([gpuId, values]) => [
        gpuId,
        Object.fromEntries(
          GPU_HISTORY_FIELDS.flatMap((field) => {
            const [valueKey, atKey] = PEAK_KEYS[field];
            const peak = values[field];
            return [
              [valueKey, peak?.value ?? null],
              [atKey, peak ? new Date(peak.minute).toISOString() : null],
            ];
          }),
        ) as unknown as GpuPeakValues,
      ]),
    );
  }

  private collectPeaks(
    since: number,
    writtenPeaks: ReadonlyMap<string, store.GpuPeaks>,
  ): Map<string, store.GpuPeaks> {
    const highestPeaks = new Map<string, store.GpuPeaks>();
    for (const [gpuId, values] of writtenPeaks) {
      for (const field of GPU_HISTORY_FIELDS) {
        addPeak(highestPeaks, gpuId, field, values[field]);
      }
    }
    for (const { gpuId, minute, values } of this.pending.values()) {
      if (minute < since) continue;
      for (const field of GPU_HISTORY_FIELDS) {
        const value = values[field];
        addPeak(highestPeaks, gpuId, field, value ? { value: value.peak, minute } : null);
      }
    }
    return highestPeaks;
  }

  version(): number {
    return minuteOf(this.now());
  }
}

function addPeak(
  peaks: Map<string, store.GpuPeaks>,
  gpuId: string,
  field: GpuHistoryField,
  peak: store.GpuPeak | null,
): void {
  const current =
    peaks.get(gpuId) ??
    (Object.fromEntries(GPU_HISTORY_FIELDS.map((name) => [name, null])) as store.GpuPeaks);
  if (peak && peak.value > (current[field]?.value ?? -Infinity)) {
    current[field] = peak;
  }
  peaks.set(gpuId, current);
}
