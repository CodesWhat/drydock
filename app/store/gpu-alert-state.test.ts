import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import {
  clearCollectionForTesting,
  clearGpuAlert,
  createCollections,
  getGpuAlertFiredAt,
  isGpuAlertFiring,
  listFiringGpuAlerts,
  markGpuAlertFiring,
} from './gpu-alert-state.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

describe('store/gpu-alert-state', () => {
  let db: Database;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    createCollections(db);
  });

  afterEach(() => {
    clearCollectionForTesting();
    db.close();
  });

  test('keeps what is firing across a restart', () => {
    markGpuAlertFiring('nas:aaa', 'temperature');
    markGpuAlertFiring('nas:aaa', 'temperature');
    markGpuAlertFiring('nas:aaa', 'memory');
    createCollections(db);
    expect(isGpuAlertFiring('nas:aaa', 'temperature')).toBe(true);
    expect(isGpuAlertFiring('nas:aaa', 'utilization')).toBe(false);
    expect(listFiringGpuAlerts()).toEqual([
      { gpuId: 'nas:aaa', metric: 'memory' },
      { gpuId: 'nas:aaa', metric: 'temperature' },
    ]);
  });

  test('keeps when each alert fired, not when it was last seen', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    markGpuAlertFiring('nas:aaa', 'memory');
    vi.setSystemTime(new Date('2026-01-01T01:00:00.000Z'));
    markGpuAlertFiring('nas:aaa', 'memory');
    createCollections(db);
    expect(getGpuAlertFiredAt('nas:aaa', 'memory')).toBe('2026-01-01T00:00:00.000Z');
    expect(getGpuAlertFiredAt('nas:aaa', 'utilization')).toBeUndefined();
    vi.useRealTimers();
  });

  test('forgets a recovered alert', () => {
    markGpuAlertFiring('nas:aaa', 'memory');
    clearGpuAlert('nas:aaa', 'memory');
    createCollections(db);
    expect(listFiringGpuAlerts()).toEqual([]);
  });

  test('only remembers in memory before the store is wired', () => {
    clearCollectionForTesting();
    markGpuAlertFiring('a', 'memory');
    expect(isGpuAlertFiring('a', 'memory')).toBe(true);
    clearGpuAlert('a', 'memory');
    expect(isGpuAlertFiring('a', 'memory')).toBe(false);
  });
});
