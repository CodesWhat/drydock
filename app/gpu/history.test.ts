import * as store from '../store/gpu-history.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { createGpuHistory } from './history.js';
import type { GpuDevice } from './monitor.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

const T0 = Date.parse('2026-01-01T00:00:00.000Z');

function device(extra: Partial<GpuDevice> = {}): GpuDevice {
  return {
    id: 'nas:aaa',
    sourceName: 'nas',
    watcher: 'local',
    agent: null,
    vendor: 'NVIDIA',
    index: 0,
    uuid: 'GPU-aaa',
    model: 'NVIDIA L4',
    utilizationPercent: 10,
    memoryUsedBytes: 100,
    memoryTotalBytes: 1000,
    temperatureCelsius: 40,
    temperatureSensor: null,
    powerWatts: null,
    powerLimitWatts: null,
    encoderPercent: null,
    decoderPercent: null,
    holders: null,
    sampledAt: new Date(T0).toISOString(),
    stale: false,
    missing: false,
    ...extra,
  };
}

describe('createGpuHistory', () => {
  let time = T0;
  const clock = () => time;

  beforeEach(() => {
    time = T0;
    store.createCollections(createMigratedMemoryDatabase());
  });

  afterEach(() => {
    store.clearCollectionForTesting();
  });

  function sample(history: ReturnType<typeof createGpuHistory>, seconds: number, extra = {}) {
    time = T0 + seconds * 1000;
    history.record(device({ sampledAt: new Date(time).toISOString(), ...extra }));
  }

  test('writes a minute once it is over, with its average and peak', () => {
    const write = vi.spyOn(store, 'writeGpuMinutes');
    const history = createGpuHistory({ now: clock });
    sample(history, 0, { utilizationPercent: 10 });
    sample(history, 30, { utilizationPercent: 30, temperatureCelsius: null });
    history.flush();
    expect(write).not.toHaveBeenCalled();
    sample(history, 60, { utilizationPercent: 100 });
    history.flush();
    history.flush();
    expect(write).toHaveBeenCalledTimes(1);
    expect(store.listGpuMinutes(0)).toEqual([
      {
        gpuId: 'nas:aaa',
        minute: T0,
        utilization: { avg: 20, peak: 30 },
        memory: { avg: 100, peak: 100 },
        temperature: { avg: 40, peak: 40 },
        power: { avg: null, peak: null },
      },
    ]);
    expect(store.listKnownGpus(0)).toMatchObject([{ key: 'aaa', lastSeen: T0 + 60_000 }]);
    write.mockRestore();
  });

  test('keeps a minute it could not write and tries again', () => {
    const write = vi.spyOn(store, 'writeGpuMinutes').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const history = createGpuHistory({ now: clock });
    sample(history, 0);
    time = T0 + 60_000;
    history.flush();
    expect(store.listGpuMinutes(0)).toEqual([]);
    history.flush();
    expect(write).toHaveBeenCalledTimes(1);
    time = T0 + 120_000;
    history.flush();
    expect(store.listGpuMinutes(0)).toHaveLength(1);
    write.mockRestore();
  });

  test('drops old unwritten readings and identities after a prolonged write failure', () => {
    const write = vi.spyOn(store, 'writeGpuMinutes').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const history = createGpuHistory({ now: clock });
    sample(history, 0, { id: 'nas:gone' });
    time = T0 + 60_000;
    history.flush();

    sample(history, 3_600, { id: 'nas:live' });
    time = T0 + 3_660_000;
    history.flush();

    expect(store.listGpuMinutes(0).map(({ gpuId }) => gpuId)).toEqual(['nas:live']);
    expect(store.listKnownGpus(0).map(({ key }) => key)).toEqual(['live']);
    write.mockRestore();
  });

  test('gives one slot per minute for 1h, with gaps left empty', () => {
    const history = createGpuHistory({ now: clock });
    sample(history, 0, { powerWatts: 50 });
    sample(history, 120, { utilizationPercent: 70 });
    history.flush();
    const points = history.series(['nas:aaa', 'nas:none'], '1h').get('nas:aaa') ?? [];
    expect(points).toHaveLength(60);
    expect(points.at(-1)).toMatchObject({
      at: new Date(T0 + 120_000).toISOString(),
      utilizationPercent: 70,
    });
    expect(points.at(-2)).toEqual({
      at: new Date(T0 + 60_000).toISOString(),
      utilizationPercent: null,
      utilizationPeakPercent: null,
      memoryUsedBytes: null,
      memoryUsedPeakBytes: null,
      temperatureCelsius: null,
      temperaturePeakCelsius: null,
      powerWatts: null,
      powerPeakWatts: null,
    });
    expect(points.at(-3)).toMatchObject({ utilizationPercent: 10, powerPeakWatts: 50 });
    expect(history.series(['nas:none'], '1h').get('nas:none')?.[59].utilizationPercent).toBeNull();
  });

  test('gives five minute slots for 24h, averaging the averages and keeping the peak', () => {
    const history = createGpuHistory({ now: clock });
    sample(history, 0, { utilizationPercent: 10 });
    sample(history, 60, { utilizationPercent: 20 });
    sample(history, 75, { utilizationPercent: 25 });
    history.flush();
    const points = history.series(['nas:aaa'], '24h').get('nas:aaa') ?? [];
    expect(points).toHaveLength(288);
    expect(points.at(-1)).toMatchObject({
      at: new Date(T0).toISOString(),
      utilizationPercent: 16.3,
      utilizationPeakPercent: 25,
    });
  });

  test('gives 24 hour peaks that include the running minute', () => {
    const history = createGpuHistory({ now: clock });
    sample(history, 0, { utilizationPercent: 90, temperatureCelsius: null });
    sample(history, 60, { utilizationPercent: 20, temperatureCelsius: 70, powerWatts: 33 });
    history.flush();
    const minute = (offset: number) => new Date(T0 + offset).toISOString();
    expect(history.peaks().get('nas:aaa')).toEqual({
      utilizationPercent: 90,
      utilizationAt: minute(0),
      memoryUsedBytes: 100,
      memoryUsedAt: expect.any(String),
      temperatureCelsius: 70,
      temperatureAt: minute(60_000),
      powerWatts: 33,
      powerAt: minute(60_000),
    });
    sample(history, 90, { utilizationPercent: 99 });
    expect(history.peaks().get('nas:aaa')).toMatchObject({
      utilizationPercent: 99,
      utilizationAt: minute(60_000),
    });
    time = T0 + 90_000_000;
    history.flush();
    expect(history.peaks().get('nas:aaa')).toBeUndefined();
  });

  test('drops the last pending peak after a full day without a flush', () => {
    const history = createGpuHistory({ now: clock });
    sample(history, 0);
    expect(history.peaks().has('nas:aaa')).toBe(true);
    time = T0 + 25 * 60 * 60 * 1000;
    expect(history.peaks().has('nas:aaa')).toBe(false);
  });

  test('ages expired peaks out when the exporter stops producing samples', () => {
    const history = createGpuHistory({ now: clock });
    sample(history, 0, { utilizationPercent: 90 });
    sample(history, 60, { utilizationPercent: 20 });
    time = T0 + 120_000;
    history.flush();
    expect(history.peaks().get('nas:aaa')?.utilizationPercent).toBe(90);

    time = T0 + 24 * 60 * 60 * 1000 + 60_000;
    expect(history.peaks().get('nas:aaa')?.utilizationPercent).toBe(20);
  });

  test('has peaks for a GPU that has no written minute yet, with what it reports', () => {
    const history = createGpuHistory({ now: clock });
    sample(history, 0, { temperatureCelsius: null });
    expect(history.peaks().get('nas:aaa')).toMatchObject({
      utilizationPercent: 10,
      temperatureCelsius: null,
      temperatureAt: null,
      powerWatts: null,
      powerAt: null,
    });
  });

  test('advances chart windows when no more minutes are written during an outage', () => {
    const history = createGpuHistory({ now: clock });
    expect(history.version()).toBe(T0);
    sample(history, 0);
    time = T0 + 60_000;
    history.flush();
    expect(history.version()).toBe(T0 + 60_000);
    expect(history.series(['nas:aaa'], '1h').get('nas:aaa')?.slice(-2)).toMatchObject([
      { utilizationPercent: 10 },
      { utilizationPercent: null },
    ]);

    time = T0 + 60 * 60_000;
    history.flush();
    expect(history.version()).toBe(time);
    expect(
      history
        .series(['nas:aaa'], '1h')
        .get('nas:aaa')
        ?.every(({ utilizationPercent }) => utilizationPercent === null),
    ).toBe(true);
  });
});
