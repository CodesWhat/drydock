import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import {
  clearCollectionForTesting,
  createCollections,
  getGpuPeaks,
  listGpuMinutes,
  listKnownGpus,
  writeGpuMinutes,
} from './gpu-history.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

const stats = (avg: number | null, peak = avg) => ({ avg, peak });

function minute(gpuId: string, at: number, value: number | null = 10) {
  return {
    gpuId,
    minute: at,
    utilization: stats(value, value === null ? null : value + 5),
    memory: stats(1000),
    temperature: stats(40, 45),
    power: stats(null),
  };
}

const device = {
  gpuId: 'nas:aaa',
  sourceName: 'nas',
  key: 'aaa',
  vendor: 'NVIDIA' as const,
  index: 0,
  uuid: 'GPU-aaa',
  model: 'NVIDIA L4',
  lastSeen: 120_000,
};

describe('store/gpu-history', () => {
  let db: Database;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    createCollections(db);
  });

  afterEach(() => {
    clearCollectionForTesting();
    db.close();
  });

  test('writes minutes and devices, and reads them back', () => {
    writeGpuMinutes(
      [minute('nas:aaa', 60_000), minute('nas:aaa', 120_000, null)],
      [device, { ...device, gpuId: 'nas:bbb', key: 'bbb', index: null, uuid: null, model: null }],
      0,
    );
    expect(listGpuMinutes(0)).toEqual([
      minute('nas:aaa', 60_000),
      minute('nas:aaa', 120_000, null),
    ]);
    expect(listGpuMinutes(90_000)).toHaveLength(1);
    expect(listKnownGpus(0)).toEqual([
      {
        sourceName: 'nas',
        key: 'aaa',
        vendor: 'NVIDIA',
        index: 0,
        uuid: 'GPU-aaa',
        model: 'NVIDIA L4',
        lastSeen: 120_000,
      },
      {
        sourceName: 'nas',
        key: 'bbb',
        vendor: 'NVIDIA',
        index: null,
        uuid: null,
        model: null,
        lastSeen: 120_000,
      },
    ]);
  });

  test('replaces a minute written twice and updates a device', () => {
    writeGpuMinutes([minute('nas:aaa', 60_000)], [device], 0);
    writeGpuMinutes([minute('nas:aaa', 60_000, 80)], [{ ...device, lastSeen: 180_000 }], 0);
    expect(listGpuMinutes(0)).toEqual([minute('nas:aaa', 60_000, 80)]);
    expect(listKnownGpus(0)).toMatchObject([{ lastSeen: 180_000 }]);
  });

  test('prunes what is older than the cut-off in the same write', () => {
    writeGpuMinutes([minute('nas:aaa', 60_000)], [device], 0);
    writeGpuMinutes([minute('nas:bbb', 600_000)], [], 300_000);
    expect(listGpuMinutes(0).map((row) => row.gpuId)).toEqual(['nas:bbb']);
    expect(listKnownGpus(0)).toEqual([]);
  });

  test('gives the highest peak of each GPU since a time', () => {
    writeGpuMinutes(
      [
        minute('nas:aaa', 60_000, 90),
        minute('nas:aaa', 120_000, 10),
        minute('nas:bbb', 120_000, null),
      ],
      [],
      0,
    );
    expect(getGpuPeaks(0).get('nas:aaa')).toEqual({
      utilization: { value: 95, minute: 60_000 },
      memory: { value: 1000, minute: expect.any(Number) },
      temperature: { value: 45, minute: expect.any(Number) },
      power: null,
    });
    expect(getGpuPeaks(0).get('nas:bbb')?.utilization).toBeNull();
    expect(getGpuPeaks(90_000).get('nas:aaa')?.utilization).toEqual({
      value: 15,
      minute: 120_000,
    });
  });

  test('is empty and writes nothing before the store is wired', () => {
    clearCollectionForTesting();
    writeGpuMinutes([minute('nas:aaa', 60_000)], [device], 0);
    expect(listGpuMinutes(0)).toEqual([]);
    expect(listKnownGpus(0)).toEqual([]);
    expect(getGpuPeaks(0)).toEqual(new Map());
  });
});
