import * as gpuAlertState from '../store/gpu-alert-state.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { createGpuAlertEvaluator, GPU_MONITOR_FAILURE_MINUTES } from './alerts.js';
import type { GpuSourceConfiguration } from './config.js';
import type { GpuDevice, GpuSourceStatus } from './monitor.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

const source: GpuSourceConfiguration = {
  name: 'nas',
  url: 'http://nas/metrics',
  watcher: 'local',
  alerts: { utilization: 90, memory: 80, temperature: 85, forSeconds: 60 },
};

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
    utilizationPercent: 0,
    memoryUsedBytes: 0,
    memoryTotalBytes: 1000,
    temperatureCelsius: 40,
    temperatureSensor: null,
    powerWatts: null,
    powerLimitWatts: null,
    encoderPercent: null,
    decoderPercent: null,
    holders: null,
    sampledAt: '2026-01-01T00:00:00.000Z',
    stale: false,
    missing: false,
    ...extra,
  };
}

function status(state: GpuSourceStatus['status'], extra: Partial<GpuSourceStatus> = {}) {
  return {
    name: 'nas',
    watcher: 'local',
    agent: null,
    status: state,
    errorCode: state === 'error' ? ('refused' as const) : null,
    error: state === 'error' ? 'Connection refused.' : null,
    lastSuccessAt: null,
    ...extra,
  };
}

function setup() {
  let time = 0;
  const emit = vi.fn(async () => undefined);
  const getContainerNames = vi.fn(() => ['frigate', 'ollama']);
  const evaluator = createGpuAlertEvaluator({ emit, getContainerNames, now: () => time });
  return {
    emit,
    getContainerNames,
    evaluator,
    sample(seconds: number, extra: Partial<GpuDevice> = {}, settings = source, fresh = true) {
      time = seconds * 1000;
      evaluator.evaluate(device(extra), settings, { fresh, answered: fresh });
    },
    absent(seconds: number, answered: boolean, extra: Partial<GpuDevice> = {}) {
      time = seconds * 1000;
      evaluator.evaluate(device(extra), source, { fresh: false, answered });
    },
    scrape(seconds: number, state: GpuSourceStatus['status'], extra = {}) {
      time = seconds * 1000;
      evaluator.evaluateSource(status(state, extra), source);
    },
    states: () => emit.mock.calls.map(([payload]) => [payload.metric, payload.state]),
  };
}

beforeEach(() => {
  gpuAlertState.createCollections(createMigratedMemoryDatabase());
});

afterEach(() => {
  gpuAlertState.clearCollectionForTesting();
});

describe('threshold alerts', () => {
  test('fires once after the limit has held for the whole period', () => {
    const { sample, emit, states } = setup();
    sample(0, { temperatureCelsius: 85 });
    sample(45, { temperatureCelsius: 90 });
    expect(emit).not.toHaveBeenCalled();
    sample(60, { temperatureCelsius: 86 });
    sample(75, { temperatureCelsius: 95 });
    expect(states()).toEqual([['temperature', 'firing']]);
    expect(emit).toHaveBeenCalledWith({
      state: 'firing',
      gpuId: 'nas:aaa',
      gpuName: 'GPU 0',
      model: 'NVIDIA L4',
      host: 'local',
      source: 'nas',
      metric: 'temperature',
      value: 86,
      limit: 85,
      forSeconds: 60,
      containers: ['frigate', 'ollama'],
    });
  });

  test('starts the period again after a dip below the limit', () => {
    const { sample, emit } = setup();
    sample(0, { utilizationPercent: 95 });
    sample(30, { utilizationPercent: 50 });
    sample(45, { utilizationPercent: 95 });
    sample(90, { utilizationPercent: 95 });
    expect(emit).not.toHaveBeenCalled();
    sample(105, { utilizationPercent: 95 });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  test.each([
    [
      'utilization',
      { utilizationPercent: 90 },
      { utilizationPercent: 86 },
      { utilizationPercent: 85 },
    ],
    ['memory', { memoryUsedBytes: 800 }, { memoryUsedBytes: 760 }, { memoryUsedBytes: 750 }],
    [
      'temperature',
      { temperatureCelsius: 85 },
      { temperatureCelsius: 83 },
      { temperatureCelsius: 82 },
    ],
  ])('recovers %s once it has stayed far enough below', (metric, over, near, clear) => {
    const { sample, states } = setup();
    sample(0, over);
    sample(60, over);
    sample(120, near);
    sample(300, near);
    sample(315, clear);
    sample(360, clear);
    expect(states()).toEqual([[metric, 'firing']]);
    sample(375, clear);
    sample(450, clear);
    expect(states()).toEqual([
      [metric, 'firing'],
      [metric, 'recovered'],
    ]);
  });

  test.each([
    ['utilization', { utilization: 1 }, { utilizationPercent: 1 }, { utilizationPercent: 0 }],
    ['memory', { memory: 1 }, { memoryUsedBytes: 10 }, { memoryUsedBytes: 0 }],
  ] as const)(
    'recovers the %s alert at zero when the limit is smaller than its recovery margin',
    (metric, limit, over, clear) => {
      const { sample, states } = setup();
      const settings = { ...source, alerts: { ...limit, forSeconds: 60 } };
      sample(0, over, settings);
      sample(60, over, settings);
      sample(90, clear, settings);
      sample(149, clear, settings);
      expect(states()).toEqual([[metric, 'firing']]);
      sample(150, clear, settings);
      sample(180, over, settings);
      sample(240, over, settings);
      expect(states()).toEqual([
        [metric, 'firing'],
        [metric, 'recovered'],
        [metric, 'firing'],
      ]);
    },
  );

  test('uses the default memory and NVIDIA temperature limits', () => {
    const { sample, states } = setup();
    const defaults = { ...source, alerts: { forSeconds: 0 } };
    sample(0, { utilizationPercent: 100, memoryUsedBytes: 940, temperatureCelsius: 83 }, defaults);
    expect(states()).toEqual([]);
    sample(1, { utilizationPercent: 100, memoryUsedBytes: 950, temperatureCelsius: 84 }, defaults);
    expect(states()).toEqual([
      ['memory', 'firing'],
      ['temperature', 'firing'],
    ]);
  });

  test('has no default temperature limit for AMD', () => {
    const { sample, states } = setup();
    sample(0, { vendor: 'AMD', temperatureCelsius: 110 }, { ...source, alerts: { forSeconds: 0 } });
    expect(states()).toEqual([]);
  });

  test('drops a firing alert without a message once its limit is turned off', () => {
    const { sample, emit } = setup();
    gpuAlertState.markGpuAlertFiring('nas:aaa', 'memory');
    sample(0, {}, { ...source, alerts: { memory: 0, forSeconds: 0 } });
    expect(gpuAlertState.listFiringGpuAlerts()).toEqual([]);
    expect(emit).not.toHaveBeenCalled();
  });

  test('never judges stale or unreported values', () => {
    const { sample, emit } = setup();
    sample(0, { temperatureCelsius: 90, memoryUsedBytes: 900 });
    sample(30, { temperatureCelsius: 90, stale: true }, source, false);
    sample(60, { temperatureCelsius: 90 });
    sample(90, { temperatureCelsius: null, memoryTotalBytes: null });
    sample(120, { temperatureCelsius: 90, memoryUsedBytes: 900, memoryTotalBytes: 0 });
    expect(emit).not.toHaveBeenCalled();
    sample(150, { memoryUsedBytes: null });
    expect(emit).not.toHaveBeenCalled();
  });

  test('keeps counting through one missed scrape', () => {
    const { sample, emit } = setup();
    sample(0, { temperatureCelsius: 90 });
    sample(30, { temperatureCelsius: 90 }, source, false);
    sample(60, { temperatureCelsius: 90 });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  test('does not repeat an alert that was sent before a restart', () => {
    const first = setup();
    first.sample(0, { temperatureCelsius: 90 });
    first.sample(60, { temperatureCelsius: 90 });
    const second = setup();
    second.evaluator.prune([source]);
    second.sample(1000, { temperatureCelsius: 90 });
    second.sample(1100, { temperatureCelsius: 90 });
    expect(second.emit).not.toHaveBeenCalled();
  });

  test('forgets the alerts of a source that is no longer configured', () => {
    gpuAlertState.markGpuAlertFiring('nas:aaa', 'temperature');
    gpuAlertState.markGpuAlertFiring('nas:', 'source');
    gpuAlertState.markGpuAlertFiring('old:aaa', 'memory');
    setup().evaluator.prune([source]);
    expect(
      gpuAlertState
        .listFiringGpuAlerts()
        .map((alert) => alert.gpuId)
        .sort(),
    ).toEqual(['nas:', 'nas:aaa']);
  });

  test.each([
    [{ index: null, agent: 'edge', model: null }, 'GPU', 'edge'],
    [{ index: 3, agent: 'edge', watcher: 'second' }, 'GPU 3', 'edge/second'],
  ])('names the GPU and host for %j', (extra, gpuName, host) => {
    const { sample, emit } = setup();
    sample(0, { ...extra, temperatureCelsius: 90 }, { ...source, alerts: { forSeconds: 0 } });
    expect(emit.mock.calls[0][0]).toMatchObject({ gpuName, host });
  });

  test('rounds the value it reports', () => {
    const { sample, emit } = setup();
    sample(
      0,
      { memoryUsedBytes: 2, memoryTotalBytes: 3 },
      { ...source, alerts: { memory: 50, temperature: 0, forSeconds: 0 } },
    );
    expect(emit.mock.calls[0][0].value).toBe(66.7);
  });

  test('says since when a value has been over its limit, and when the alert went', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T09:00:00.000Z'));
    const { sample, evaluator } = setup();
    expect(evaluator.breaches('nas:aaa')).toEqual([]);
    sample(10, { temperatureCelsius: 90, memoryUsedBytes: 900 });
    expect(evaluator.breaches('nas:aaa')).toEqual([
      { metric: 'memory', since: new Date(10_000).toISOString(), alertedAt: null },
      { metric: 'temperature', since: new Date(10_000).toISOString(), alertedAt: null },
    ]);
    sample(70, { temperatureCelsius: 90 });
    expect(evaluator.breaches('nas:aaa')).toEqual([
      {
        metric: 'temperature',
        since: new Date(10_000).toISOString(),
        alertedAt: '2026-01-01T09:00:00.000Z',
      },
    ]);
    // Inside the recovery margin the alert still fires, but the value is not over.
    sample(80, { temperatureCelsius: 83 });
    expect(evaluator.breaches('nas:aaa')).toEqual([]);
    vi.useRealTimers();
  });

  test('starts a new breach on recrossing the limit while the original alert is still firing', () => {
    const { sample, evaluator, emit } = setup();
    sample(10, { temperatureCelsius: 90 });
    sample(70, { temperatureCelsius: 90 });
    sample(80, { temperatureCelsius: 83 });
    expect(evaluator.breaches('nas:aaa')).toEqual([]);
    sample(90, { temperatureCelsius: 90 });
    expect(evaluator.breaches('nas:aaa')).toEqual([
      {
        metric: 'temperature',
        since: new Date(90_000).toISOString(),
        alertedAt: expect.any(String),
      },
    ]);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  test('works out how long a firing value has been over after a restart', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T09:00:00.000Z'));
    gpuAlertState.markGpuAlertFiring('nas:aaa', 'temperature');
    const { sample, evaluator } = setup();
    sample(0, { temperatureCelsius: 90 });
    expect(evaluator.breaches('nas:aaa')).toEqual([
      {
        metric: 'temperature',
        since: '2026-01-01T08:59:00.000Z',
        alertedAt: '2026-01-01T09:00:00.000Z',
      },
    ]);
    vi.useRealTimers();
  });

  test('drops the breach of a stale GPU and of a limit that is off', () => {
    const { sample, evaluator } = setup();
    sample(0, { temperatureCelsius: 90 });
    sample(10, { temperatureCelsius: 90, stale: true }, source, false);
    expect(evaluator.breaches('nas:aaa')).toEqual([]);
    sample(20, { temperatureCelsius: 90 });
    sample(
      30,
      { temperatureCelsius: 90 },
      { ...source, alerts: { temperature: 0, forSeconds: 0 } },
    );
    expect(evaluator.breaches('nas:aaa')).toEqual([]);
  });

  test('logs a failed send and keeps the alert marked', async () => {
    const emit = vi.fn(async () => {
      throw new Error('boom');
    });
    const evaluator = createGpuAlertEvaluator({ emit, getContainerNames: () => [] });
    evaluator.evaluate(
      device({ temperatureCelsius: 90 }),
      { ...source, alerts: { forSeconds: 0 } },
      { fresh: true, answered: true },
    );
    await Promise.resolve();
    expect(gpuAlertState.isGpuAlertFiring('nas:aaa', 'temperature')).toBe(true);
  });
});

describe('monitoring alerts', () => {
  const wait = GPU_MONITOR_FAILURE_MINUTES * 60;

  test('reports a source that has failed for 10 minutes, then that it is back', () => {
    const { scrape, emit, states } = setup();
    scrape(0, 'error');
    scrape(wait - 1, 'error');
    expect(emit).not.toHaveBeenCalled();
    scrape(wait, 'error');
    scrape(wait + 60, 'error');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenLastCalledWith({
      state: 'firing',
      gpuId: 'nas:',
      gpuName: 'GPU source nas',
      host: 'local',
      source: 'nas',
      metric: 'source',
      value: 10,
      limit: 10,
      forSeconds: wait,
      reason: 'Connection refused.',
      containers: [],
    });
    scrape(wait + 75, 'ok');
    scrape(wait + 90, 'ok');
    expect(states()).toEqual([
      ['source', 'firing'],
      ['source', 'recovered'],
    ]);
    expect(emit.mock.calls[1][0].reason).toBeUndefined();
  });

  test('starts the 10 minutes again after a good scrape', () => {
    const { scrape, emit } = setup();
    scrape(0, 'error');
    scrape(300, 'ok');
    scrape(301, 'error', { agent: 'edge' });
    scrape(600, 'error');
    expect(emit).not.toHaveBeenCalled();
  });

  test('does not repeat a source alert after a restart', () => {
    gpuAlertState.markGpuAlertFiring('nas:', 'source');
    const { scrape, emit } = setup();
    scrape(0, 'error');
    scrape(wait, 'error');
    expect(emit).not.toHaveBeenCalled();
  });

  test('reports a GPU missing for 10 minutes while its source answers', () => {
    const { absent, sample, emit, states } = setup();
    absent(0, true);
    absent(wait - 1, true);
    expect(emit).not.toHaveBeenCalled();
    absent(wait, true, { missing: true, stale: true });
    absent(wait + 15, true);
    expect(states()).toEqual([['missing', 'firing']]);
    expect(emit.mock.calls[0][0]).toMatchObject({
      gpuId: 'nas:aaa',
      gpuName: 'GPU 0',
      value: 10,
      containers: ['frigate', 'ollama'],
    });
    sample(wait + 30);
    expect(states()).toEqual([
      ['missing', 'firing'],
      ['missing', 'recovered'],
    ]);
  });

  test('does not count time in which the source did not answer', () => {
    const { absent, emit } = setup();
    absent(0, true);
    absent(300, false);
    absent(wait, true);
    absent(wait + 599, true);
    expect(emit).not.toHaveBeenCalled();
    absent(wait + 600, true);
    expect(emit).toHaveBeenCalledTimes(1);
  });
});
