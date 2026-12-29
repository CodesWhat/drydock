import type { GpuReading } from './adapters.js';
import { createGpuMonitor, type GpuDevice } from './monitor.js';
import { GpuScrapeError } from './scrape.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

function reading(key = 'aaa', extra: Partial<GpuReading> = {}): GpuReading {
  return {
    key,
    vendor: 'NVIDIA',
    index: 0,
    uuid: `GPU-${key}`,
    model: 'NVIDIA L4',
    utilizationPercent: 10,
    memoryUsedBytes: 100,
    memoryTotalBytes: 1000,
    temperatureCelsius: 40,
    powerWatts: null,
    powerLimitWatts: null,
    encoderPercent: null,
    decoderPercent: null,
    temperatureSensor: null,
    holders: null,
    ...extra,
  };
}

const configuration = (name: string, extra = {}) => ({
  name,
  url: 'http://secret-host/metrics',
  watcher: 'local',
  password: 's3cret',
  alerts: { forSeconds: 300 },
  ...extra,
});

function setup(...scrapes: Array<() => Promise<GpuReading[]>>) {
  let time = Date.parse('2026-01-01T00:00:00.000Z');
  const sampled: Array<{ device: GpuDevice; fresh: boolean; answered: boolean }> = [];
  const statuses: string[] = [];
  const monitor = createGpuMonitor({
    intervalSeconds: 15,
    sources: scrapes.map((scrape, position) => ({
      configuration: configuration(`s${position}`, position > 0 ? { agent: 'edge' } : {}),
      scrape,
    })),
    now: () => time,
    onSample: (device, _source, state) => sampled.push({ device, ...state }),
    onSource: (status) => statuses.push(`${status.name} ${status.status}`),
  });
  return {
    monitor,
    sampled,
    statuses,
    advance: (ms: number) => {
      time += ms;
    },
    async tick(ms = 15_000) {
      time += ms;
      await monitor.poll();
    },
  };
}

describe('createGpuMonitor', () => {
  test('starts with its sources pending and no devices', () => {
    const { monitor } = setup(async () => []);
    expect(monitor.getSnapshot()).toEqual({
      devices: [],
      sources: [
        {
          name: 's0',
          watcher: 'local',
          agent: null,
          status: 'pending',
          errorCode: null,
          error: null,
          lastSuccessAt: null,
        },
      ],
    });
  });

  test('records devices and the source state', async () => {
    const { monitor, tick } = setup(async () => [reading()]);
    await tick();
    await tick();
    const { devices, sources } = monitor.getSnapshot();
    expect(sources[0]).toMatchObject({ status: 'ok', lastSuccessAt: '2026-01-01T00:00:30.000Z' });
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({
      id: 's0:aaa',
      sourceName: 's0',
      watcher: 'local',
      agent: null,
      stale: false,
      missing: false,
      sampledAt: '2026-01-01T00:00:30.000Z',
    });
  });

  test('turns a device stale after three missed scrapes and keeps its last values', async () => {
    let fail = false;
    const { monitor, tick, sampled, statuses } = setup(async () => {
      if (fail) {
        throw new GpuScrapeError('refused');
      }
      return [reading()];
    });
    await tick();
    fail = true;
    await tick();
    await tick();
    expect(monitor.getSnapshot().devices[0].stale).toBe(false);
    await tick();
    const { devices, sources } = monitor.getSnapshot();
    expect(devices[0]).toMatchObject({ stale: true, temperatureCelsius: 40 });
    expect(devices[0].sampledAt).toBe('2026-01-01T00:00:15.000Z');
    expect(sources[0]).toMatchObject({
      status: 'error',
      errorCode: 'refused',
      lastSuccessAt: '2026-01-01T00:00:15.000Z',
    });
    expect(sources[0].error).toContain('Connection refused');
    expect(devices[0].missing).toBe(false);
    expect(sampled.map((entry) => [entry.fresh, entry.answered, entry.device.stale])).toEqual([
      [true, true, false],
      [false, false, false],
      [false, false, false],
      [false, false, true],
    ]);
    expect(statuses).toEqual(['s0 ok', 's0 error', 's0 error', 's0 error']);
  });

  test('marks a device that good scrapes no longer report as missing', async () => {
    let cards = [reading('aaa'), reading('bbb', { index: 1 })];
    const { monitor, tick } = setup(async () => cards);
    await tick();
    cards = [reading('aaa')];
    await tick();
    await tick();
    expect(monitor.getSnapshot().devices.map((device) => device.missing)).toEqual([false, false]);
    await tick();
    expect(monitor.getSnapshot().devices.map((device) => [device.stale, device.missing])).toEqual([
      [false, false],
      [true, true],
    ]);
    cards = [reading('aaa'), reading('bbb', { index: 1 })];
    await tick();
    expect(monitor.getSnapshot().devices.map((device) => device.missing)).toEqual([false, false]);
  });

  test('remembers the GPUs known before a restart', async () => {
    let time = Date.parse('2026-01-01T12:00:00.000Z');
    const identity = { vendor: 'NVIDIA' as const, index: 1, uuid: 'GPU-old', model: 'NVIDIA L4' };
    const monitor = createGpuMonitor({
      intervalSeconds: 15,
      sources: [{ configuration: configuration('s0'), scrape: async () => [reading()] }],
      now: () => time,
      known: [
        { sourceName: 's0', key: 'old', ...identity, lastSeen: time - 60_000 },
        { sourceName: 's0', key: 'ancient', ...identity, lastSeen: time - 90_000_000 },
        { sourceName: 'gone', key: 'other', ...identity, lastSeen: time },
      ],
    });
    expect(monitor.getSnapshot().devices).toEqual([
      expect.objectContaining({
        id: 's0:old',
        stale: true,
        missing: false,
        temperatureCelsius: null,
        holders: null,
        sampledAt: '2026-01-01T11:59:00.000Z',
      }),
    ]);
    for (let count = 0; count < 3; count += 1) {
      time += 15_000;
      await monitor.poll();
    }
    expect(monitor.getSnapshot().devices.map((device) => [device.id, device.missing])).toEqual([
      ['s0:old', true],
      ['s0:aaa', false],
    ]);
  });

  test('keeps a missing device listed for 24 hours', async () => {
    let cards = [reading()];
    const { monitor, tick } = setup(async () => cards);
    await tick();
    cards = [reading('bbb')];
    await tick(86_400_000);
    expect(monitor.getSnapshot().devices).toHaveLength(2);
    await tick();
    expect(monitor.getSnapshot().devices.map((device) => device.id)).toEqual(['s0:bbb']);
  });

  test('does not grow without bound when the ids keep changing', async () => {
    let round = 0;
    const { monitor, tick } = setup(async () => {
      round += 1;
      return Array.from({ length: 40 }, (_, index) => reading(`r${round}-${index}`, { index }));
    });
    await tick();
    await tick();
    await tick();
    const ids = monitor.getSnapshot().devices.map((device) => device.id);
    expect(ids).toHaveLength(64);
    expect(ids.filter((id) => id.startsWith('s0:r3-'))).toHaveLength(40);
  });

  test('keeps one scrape in flight per source and never blocks the others', async () => {
    let release: (value: GpuReading[]) => void = () => undefined;
    const slow = vi.fn(
      () =>
        new Promise<GpuReading[]>((resolve) => {
          release = resolve;
        }),
    );
    const fast = vi.fn(async () => [reading('fff')]);
    const { monitor } = setup(slow, fast);
    const first = monitor.poll();
    await vi.waitFor(() => expect(monitor.getSnapshot().devices).toHaveLength(1));
    await monitor.poll();
    expect(slow).toHaveBeenCalledTimes(1);
    expect(fast).toHaveBeenCalledTimes(2);
    release([reading()]);
    await first;
    expect(monitor.getSnapshot().devices.map((device) => [device.id, device.agent])).toEqual([
      ['s0:aaa', null],
      ['s1:fff', 'edge'],
    ]);
  });

  test('clears the error once the source answers again', async () => {
    let fail = true;
    const { monitor, tick } = setup(async () => {
      if (fail) {
        throw new GpuScrapeError('dns');
      }
      return [reading()];
    });
    await tick();
    await tick();
    fail = false;
    await tick();
    expect(monitor.getSnapshot().sources[0]).toMatchObject({
      status: 'ok',
      errorCode: null,
      error: null,
    });
  });

  test('describes an unexpected failure without repeating it', async () => {
    const { monitor, tick } = setup(async () => {
      throw new Error('s3cret');
    });
    await tick();
    const [source] = monitor.getSnapshot().sources;
    expect(source.errorCode).toBe('failed');
    expect(JSON.stringify(monitor.getSnapshot())).not.toMatch(/s3cret|secret-host/);
  });

  test('tells subscribers after each scrape, and survives one that throws', async () => {
    const { monitor, tick } = setup(async () => [reading()]);
    const listener = vi.fn();
    monitor.subscribe(() => {
      throw new Error('boom');
    });
    const unsubscribe = monitor.subscribe(listener);
    await tick();
    unsubscribe();
    await tick();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('keeps running when a hook throws', async () => {
    const monitor = createGpuMonitor({
      intervalSeconds: 15,
      sources: [{ configuration: configuration('s0'), scrape: async () => [reading()] }],
      onSample: () => {
        throw new Error('boom');
      },
      onSource: () => {
        throw new Error('boom');
      },
    });
    await monitor.poll();
    expect(monitor.getSnapshot().devices).toHaveLength(1);
  });

  test('scrapes on start and on each interval until stopped', async () => {
    vi.useFakeTimers();
    try {
      const scrape = vi.fn(async () => [reading()]);
      const monitor = createGpuMonitor({
        intervalSeconds: 15,
        sources: [{ configuration: configuration('s0'), scrape }],
      });
      monitor.start();
      monitor.start();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(scrape).toHaveBeenCalledTimes(3);
      monitor.stop();
      monitor.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scrape).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test('drops the result of a scrape that outlives stop', async () => {
    let release: (value: GpuReading[]) => void = () => undefined;
    const { monitor } = setup(
      () =>
        new Promise<GpuReading[]>((resolve) => {
          release = resolve;
        }),
    );
    const polling = monitor.poll();
    monitor.stop();
    release([reading()]);
    await polling;
    expect(monitor.getSnapshot().devices).toEqual([]);
  });

  test('starts no timer without sources', () => {
    const setIntervalFn = vi.fn();
    createGpuMonitor({ intervalSeconds: 15, sources: [], setIntervalFn }).start();
    expect(setIntervalFn).not.toHaveBeenCalled();
  });
});
