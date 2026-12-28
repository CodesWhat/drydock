/**
 * 24 hours of one-minute average and peak per GPU, and the identity of each GPU
 * seen in that time, so both survive a restart. Backed by the `gpu_history` and
 * `gpu_devices` tables; written once a minute in one transaction.
 */
import type { GpuVendor } from '../gpu/adapters.js';
import type { Database, Row } from './db/driver.js';

interface GpuStats {
  avg: number | null;
  peak: number | null;
}

export const GPU_HISTORY_FIELDS = ['utilization', 'memory', 'temperature', 'power'] as const;
export type GpuHistoryField = (typeof GPU_HISTORY_FIELDS)[number];

export interface GpuMinute extends Record<GpuHistoryField, GpuStats> {
  gpuId: string;
  /** Epoch milliseconds of the start of the minute. */
  minute: number;
}

export interface GpuDeviceRecord {
  gpuId: string;
  sourceName: string;
  key: string;
  vendor: GpuVendor;
  index: number | null;
  uuid: string | null;
  model: string | null;
  lastSeen: number;
}

/** The highest peak of a field and the minute it was in. */
export interface GpuPeak {
  value: number;
  minute: number;
}

export type GpuPeaks = Record<GpuHistoryField, GpuPeak | null>;

let db: Database | undefined;

/** Wire the store to the shared SQLite database. */
export function createCollections(database: Database): void {
  db = database;
}

const numberOrNull = (value: Row[string]) => (value === null ? null : Number(value));
const textOrNull = (value: Row[string]) => (value === null ? null : String(value));

export function writeGpuMinutes(
  minutes: readonly GpuMinute[],
  devices: readonly GpuDeviceRecord[],
  pruneBefore: number,
): void {
  if (!db) {
    return;
  }
  const database = db;
  database.transaction(() => {
    const insertMinute = database.prepare(
      `INSERT OR REPLACE INTO gpu_history (
         gpu_id, minute, utilization_avg, utilization_peak, memory_avg, memory_peak,
         temperature_avg, temperature_peak, power_avg, power_peak
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of minutes) {
      insertMinute.run(
        row.gpuId,
        row.minute,
        ...GPU_HISTORY_FIELDS.flatMap((field) => [row[field].avg, row[field].peak]),
      );
    }
    const upsertDevice = database.prepare(
      `INSERT OR REPLACE INTO gpu_devices (
         gpu_id, source, device_key, vendor, gpu_index, uuid, model, last_seen
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const device of devices) {
      upsertDevice.run(
        device.gpuId,
        device.sourceName,
        device.key,
        device.vendor,
        device.index,
        device.uuid,
        device.model,
        device.lastSeen,
      );
    }
    database.prepare('DELETE FROM gpu_history WHERE minute < ?').run(pruneBefore);
    database.prepare('DELETE FROM gpu_devices WHERE last_seen < ?').run(pruneBefore);
  }, 'immediate');
}

/** Ordered by GPU, then time. */
export function listGpuMinutes(since: number): GpuMinute[] {
  return (
    db?.prepare('SELECT * FROM gpu_history WHERE minute >= ? ORDER BY gpu_id, minute').all(since) ??
    []
  ).map((row) => ({
    gpuId: String(row.gpu_id),
    minute: Number(row.minute),
    ...(Object.fromEntries(
      GPU_HISTORY_FIELDS.map((field) => [
        field,
        { avg: numberOrNull(row[`${field}_avg`]), peak: numberOrNull(row[`${field}_peak`]) },
      ]),
    ) as Record<GpuHistoryField, GpuStats>),
  }));
}

export function listKnownGpus(since: number): Array<Omit<GpuDeviceRecord, 'gpuId'>> {
  return (
    db?.prepare('SELECT * FROM gpu_devices WHERE last_seen >= ? ORDER BY gpu_id').all(since) ?? []
  ).map((row) => ({
    sourceName: String(row.source),
    key: String(row.device_key),
    vendor: row.vendor as GpuVendor,
    index: numberOrNull(row.gpu_index),
    uuid: textOrNull(row.uuid),
    model: textOrNull(row.model),
    lastSeen: Number(row.last_seen),
  }));
}

export function getGpuPeaks(since: number): Map<string, GpuPeaks> {
  const peaks = new Map<string, GpuPeaks>();
  for (const field of GPU_HISTORY_FIELDS) {
    // With a single MAX, SQLite takes the other columns from the row that holds it.
    const rows =
      db
        ?.prepare(
          `SELECT gpu_id, minute, MAX(${field}_peak) AS value
           FROM gpu_history WHERE minute >= ? GROUP BY gpu_id`,
        )
        .all(since) ?? [];
    for (const row of rows) {
      const gpuId = String(row.gpu_id);
      const entry =
        peaks.get(gpuId) ??
        (Object.fromEntries(GPU_HISTORY_FIELDS.map((name) => [name, null])) as GpuPeaks);
      if (row.value !== null) {
        entry[field] = { value: Number(row.value), minute: Number(row.minute) };
      }
      peaks.set(gpuId, entry);
    }
  }
  return peaks;
}

/** Exposed for tests to reset module state between cases. */
export function clearCollectionForTesting(): void {
  db = undefined;
}
