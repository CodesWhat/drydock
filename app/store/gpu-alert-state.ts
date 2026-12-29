/**
 * Which GPU threshold alerts are firing, so a restart does not send one again.
 * Backed by the `gpu_alert_state` table: a row is a firing alert, and recovering
 * deletes it. The rows are few and read on every sample, so they are held in a Set.
 */
import type { Database } from './db/driver.js';

export type GpuAlertMetric = 'utilization' | 'memory' | 'temperature' | 'source' | 'missing';

export interface FiringGpuAlert {
  gpuId: string;
  metric: GpuAlertMetric;
}

let db: Database | undefined;
let firing = new Map<string, FiringGpuAlert & { firedAt: string }>();

const key = (gpuId: string, metric: GpuAlertMetric) => JSON.stringify([gpuId, metric]);

/** Wire the store to the shared SQLite database and load what is firing. */
export function createCollections(database: Database): void {
  db = database;
  firing = new Map(
    database
      .prepare('SELECT gpu_id, metric, fired_at FROM gpu_alert_state ORDER BY gpu_id, metric')
      .all()
      .map((row) => {
        const alert = {
          gpuId: String(row.gpu_id),
          metric: row.metric as GpuAlertMetric,
          firedAt: String(row.fired_at),
        };
        return [key(alert.gpuId, alert.metric), alert] as const;
      }),
  );
}

export function isGpuAlertFiring(gpuId: string, metric: GpuAlertMetric): boolean {
  return firing.has(key(gpuId, metric));
}

export function listFiringGpuAlerts(): FiringGpuAlert[] {
  return [...firing.values()].map(({ gpuId, metric }) => ({ gpuId, metric }));
}

/** When the alert that is firing was raised. */
export function getGpuAlertFiredAt(gpuId: string, metric: GpuAlertMetric): string | undefined {
  return firing.get(key(gpuId, metric))?.firedAt;
}

export function markGpuAlertFiring(gpuId: string, metric: GpuAlertMetric): void {
  if (isGpuAlertFiring(gpuId, metric)) {
    return;
  }
  const firedAt = new Date().toISOString();
  db?.prepare('INSERT INTO gpu_alert_state (gpu_id, metric, fired_at) VALUES (?, ?, ?)').run(
    gpuId,
    metric,
    firedAt,
  );
  firing.set(key(gpuId, metric), { gpuId, metric, firedAt });
}

export function clearGpuAlert(gpuId: string, metric: GpuAlertMetric): void {
  db?.prepare('DELETE FROM gpu_alert_state WHERE gpu_id = ? AND metric = ?').run(gpuId, metric);
  firing.delete(key(gpuId, metric));
}

/** Exposed for tests to reset module state between cases. */
export function clearCollectionForTesting(): void {
  db = undefined;
  firing = new Map();
}
