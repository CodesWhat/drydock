import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createContainerStatsAggregator } from './aggregator.js';

const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  child: vi.fn(),
  calculate: vi.fn(),
}));

vi.mock('../log/index.js', () => {
  mocks.child.mockImplementation(() => ({
    info: vi.fn(),
    warn: mocks.warn,
    debug: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
  }));
  return { default: { child: mocks.child } };
});

vi.mock('./calculation.js', () => ({
  calculateContainerStatsSnapshot: mocks.calculate,
}));

const childCallsAtImport = [...mocks.child.mock.calls];

interface Row {
  cpuPercent: number;
  memoryUsageBytes: number;
  memoryLimitBytes: number;
  memoryPercent: number;
}

function stubSnapshots(byId: Record<string, Partial<Row>>) {
  mocks.calculate.mockImplementation((id: string) => ({
    containerId: id,
    cpuPercent: 0,
    memoryUsageBytes: 0,
    memoryLimitBytes: 0,
    memoryPercent: 0,
    ...byId[id],
  }));
}

function okWatcher() {
  return { dockerApi: { getContainer: vi.fn() } };
}

function build(options: {
  containers: Array<{ id: string; name: string; watcher: string; agent?: string }>;
  watchers: Record<string, unknown>;
  fetchSnapshot?: (watcher: unknown, name: string) => Promise<unknown>;
  topN?: number;
  now?: () => number;
}) {
  let tick: (() => void) | undefined;
  const aggregator = createContainerStatsAggregator({
    getContainers: () => options.containers as never,
    getWatchers: () => options.watchers,
    intervalSeconds: 5,
    topN: options.topN,
    now: options.now ?? (() => Date.parse('2026-03-14T12:00:00.000Z')),
    setIntervalFn: ((cb: () => void) => {
      tick = cb;
      return 1;
    }) as never,
    clearIntervalFn: (() => {}) as never,
    fetchSnapshot: (options.fetchSnapshot ?? (async () => ({}))) as never,
  });
  aggregator.start();
  const runTick = async () => {
    tick?.();
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
  };
  return { aggregator, runTick };
}

beforeEach(() => {
  mocks.warn.mockClear();
  mocks.calculate.mockReset();
});

describe('aggregator logger', () => {
  test('creates a child logger tagged with the aggregator component', () => {
    expect(childCallsAtImport).toContainEqual([{ component: 'stats.aggregator' }]);
  });
});

describe('watcher shape guard', () => {
  test('skips a function watcher even when it carries a docker api', async () => {
    stubSnapshots({});
    const fnWatcher = Object.assign(() => {}, { dockerApi: { getContainer: vi.fn() } });
    const fetchSnapshot = vi.fn(async () => ({}));
    const { aggregator, runTick } = build({
      containers: [{ id: 'f', name: 'f', watcher: 'fn' }],
      watchers: { 'docker.fn': fnWatcher },
      fetchSnapshot,
    });
    await runTick();
    expect(fetchSnapshot).not.toHaveBeenCalled();
    expect(aggregator.getCurrent().watchedCount).toBe(0);
  });

  test.each([
    ['null', null],
    ['an empty object', {}],
    ['a dockerApi without getContainer', { dockerApi: {} }],
    ['a dockerApi whose getContainer is not a function', { dockerApi: { getContainer: 'x' } }],
    ['a string', 'docker'],
  ])('skips a watcher that is %s without failing the tick', async (_label, bad) => {
    stubSnapshots({ good: { cpuPercent: 10 } });
    const fetchSnapshot = vi.fn(async () => ({}));
    const { aggregator, runTick } = build({
      containers: [
        { id: 'bad', name: 'bad', watcher: 'broken' },
        { id: 'good', name: 'good', watcher: 'local' },
      ],
      watchers: { 'docker.broken': bad, 'docker.local': okWatcher() },
      fetchSnapshot,
    });
    await runTick();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    expect(fetchSnapshot).toHaveBeenCalledWith(expect.anything(), 'good', expect.any(AbortSignal));
    expect(aggregator.getCurrent().watchedCount).toBe(1);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  test('resolves agent-scoped watchers by their registry id', async () => {
    stubSnapshots({});
    const fetchSnapshot = vi.fn(async () => ({}));
    const { aggregator, runTick } = build({
      containers: [{ id: 'a', name: 'a', watcher: 'local', agent: 'edge' }],
      watchers: { 'edge.docker.local': okWatcher() },
      fetchSnapshot,
    });
    await runTick();
    expect(aggregator.getCurrent().watchedCount).toBe(1);
  });
});

describe('default snapshot fetch', () => {
  test('returns no row when the stats call rejects', async () => {
    stubSnapshots({});
    const stats = vi.fn().mockRejectedValue(new Error('boom'));
    const getContainer = vi.fn(() => ({ stats }));
    let tick: (() => void) | undefined;
    const aggregator = createContainerStatsAggregator({
      getContainers: () => [{ id: 'c', name: 'web', watcher: 'local' }] as never,
      getWatchers: () => ({ 'docker.local': { dockerApi: { getContainer } } }),
      intervalSeconds: 5,
      now: () => 1_000,
      setIntervalFn: ((cb: () => void) => {
        tick = cb;
        return 1;
      }) as never,
    });
    aggregator.start();
    tick?.();
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    expect(getContainer).toHaveBeenCalledWith('web');
    expect(stats).toHaveBeenCalledWith({ stream: false, abortSignal: expect.any(AbortSignal) });
    expect(mocks.calculate).not.toHaveBeenCalled();
    expect(aggregator.getCurrent().watchedCount).toBe(0);
    aggregator.stop();
  });

  test('returns the daemon payload when the stats call resolves', async () => {
    stubSnapshots({});
    const payload = { memory_stats: { usage: 1, limit: 2 } };
    const getContainer = vi.fn(() => ({ stats: vi.fn().mockResolvedValue(payload) }));
    let tick: (() => void) | undefined;
    const aggregator = createContainerStatsAggregator({
      getContainers: () => [{ id: 'c', name: 'web', watcher: 'local' }] as never,
      getWatchers: () => ({ 'docker.local': { dockerApi: { getContainer } } }),
      intervalSeconds: 5,
      now: () => 1_000,
      setIntervalFn: ((cb: () => void) => {
        tick = cb;
        return 1;
      }) as never,
    });
    aggregator.start();
    tick?.();
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    expect(mocks.calculate).toHaveBeenCalledWith('c', payload, undefined, 1_000);
    expect(aggregator.getCurrent().watchedCount).toBe(1);
    aggregator.stop();
  });
});

describe('null payloads', () => {
  test('are dropped before any snapshot is calculated or remembered', async () => {
    stubSnapshots({});
    const { aggregator, runTick } = build({
      containers: [{ id: 'c', name: 'web', watcher: 'local' }],
      watchers: { 'docker.local': okWatcher() },
      fetchSnapshot: async () => null,
    });
    await runTick();
    expect(mocks.calculate).not.toHaveBeenCalled();
    expect(aggregator.getCurrent().watchedCount).toBe(0);
  });
});

describe('stop during an in-flight tick', () => {
  test('leaves the current summary untouched', async () => {
    stubSnapshots({ c: { cpuPercent: 50 } });
    let release: (value: unknown) => void = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let nowMs = 1_000;
    const { aggregator, runTick } = build({
      containers: [{ id: 'c', name: 'web', watcher: 'local' }],
      watchers: { 'docker.local': okWatcher() },
      fetchSnapshot: () => gate,
      now: () => nowMs,
    });
    const before = aggregator.getCurrent();
    await runTick();
    nowMs = 9_000;
    aggregator.stop();
    release({});
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    expect(aggregator.getCurrent()).toBe(before);
    expect(aggregator.getCurrent().timestamp).toBe(new Date(1_000).toISOString());
  });
});

describe('summary math', () => {
  test('averages cpu across watched containers instead of multiplying', async () => {
    stubSnapshots({ a: { cpuPercent: 10 }, b: { cpuPercent: 20 } });
    const { aggregator, runTick } = build({
      containers: [
        { id: 'a', name: 'a', watcher: 'local' },
        { id: 'b', name: 'b', watcher: 'local' },
      ],
      watchers: { 'docker.local': okWatcher() },
    });
    await runTick();
    expect(aggregator.getCurrent().avgCpuPercent).toBe(15);
  });
});

describe('listeners', () => {
  test('a throwing listener is logged and does not block the next one', async () => {
    stubSnapshots({});
    const { aggregator, runTick } = build({
      containers: [{ id: 'a', name: 'a', watcher: 'local' }],
      watchers: { 'docker.local': okWatcher() },
    });
    const error = new Error('listener failed');
    const good = vi.fn();
    aggregator.subscribe(() => {
      throw error;
    });
    aggregator.subscribe(good);
    await runTick();
    expect(good).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledWith({ err: error }, 'Stats aggregator listener threw');
  });
});

describe('previous payload retention', () => {
  test('forgets containers that disappeared so a returning one starts fresh', async () => {
    stubSnapshots({});
    const containers = [
      { id: 'a', name: 'a', watcher: 'local' },
      { id: 'b', name: 'b', watcher: 'local' },
    ];
    const payloadFor = (name: string) => ({ tag: name });
    const { runTick } = build({
      containers,
      watchers: { 'docker.local': okWatcher() },
      fetchSnapshot: async (_w, name) => payloadFor(name),
    });
    await runTick();
    // b is dropped, a stays
    containers.splice(1, 1);
    await runTick();
    mocks.calculate.mockClear();
    containers.push({ id: 'b', name: 'b', watcher: 'local' });
    await runTick();
    const byId = new Map(mocks.calculate.mock.calls.map((call) => [call[0], call[2]]));
    expect(byId.get('a')).toEqual({ tag: 'a' });
    expect(byId.get('b')).toBeUndefined();
  });

  test('keeps the previous payload of containers that are still present', async () => {
    stubSnapshots({});
    const { runTick } = build({
      containers: [{ id: 'a', name: 'a', watcher: 'local' }],
      watchers: { 'docker.local': okWatcher() },
      fetchSnapshot: async () => ({ tag: 'same' }),
    });
    await runTick();
    await runTick();
    expect(mocks.calculate.mock.calls[1][2]).toEqual({ tag: 'same' });
  });
});

describe('tick failures', () => {
  test('are logged and the next tick still runs', async () => {
    stubSnapshots({});
    const error = new Error('containers unavailable');
    let fail = true;
    let tick: (() => void) | undefined;
    const failing = createContainerStatsAggregator({
      getContainers: () => {
        if (fail) {
          throw error;
        }
        return [{ id: 'a', name: 'a', watcher: 'local' }] as never;
      },
      getWatchers: () => ({ 'docker.local': okWatcher() }),
      intervalSeconds: 5,
      setIntervalFn: ((cb: () => void) => {
        tick = cb;
        return 1;
      }) as never,
      fetchSnapshot: (async () => ({})) as never,
    });
    failing.start();
    tick?.();
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    expect(mocks.warn).toHaveBeenCalledWith({ err: error }, 'Stats aggregator tick failed');
    fail = false;
    tick?.();
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    expect(failing.getCurrent().watchedCount).toBe(1);
  });
});
