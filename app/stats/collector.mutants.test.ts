import { afterEach, describe, expect, test, vi } from 'vitest';
import { ddEnvVars } from '../configuration/index.js';
import { createContainerStatsCollector } from './collector.js';

const { mockLogger, mockChild } = vi.hoisted(() => {
  const logger = { trace: vi.fn(), warn: vi.fn() };
  return { mockLogger: logger, mockChild: vi.fn(() => logger) };
});

vi.mock('../log/index.js', () => ({
  default: { child: mockChild },
}));

type Handler = (payload?: unknown) => void;
type Timer = { fn: () => void; ms: number };

const STATS_PAYLOAD = {
  cpu_stats: {
    cpu_usage: { total_usage: 200, percpu_usage: [100, 100] },
    system_cpu_usage: 2000,
    online_cpus: 2,
  },
  memory_stats: { usage: 256, limit: 1024 },
};

function createStream(withCleanupHooks = true) {
  const listeners = new Map<string, Handler[]>();
  const stream = {
    on: vi.fn((event: string, handler: Handler) => {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
      return stream;
    }),
    emit(event: string, payload?: unknown) {
      for (const handler of listeners.get(event) ?? []) {
        handler(payload);
      }
    },
    ...(withCleanupHooks
      ? {
          removeAllListeners: vi.fn(() => listeners.clear()),
          destroy: vi.fn(),
        }
      : {}),
  };
  return stream;
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup(
  options: {
    containers?: Map<string, { id: string; name: string; watcher: string }>;
    watchers?: Record<string, unknown>;
    intervalSeconds?: number;
    historySize?: number | null;
    withNow?: boolean;
    nextStream?: () => unknown;
  } = {},
) {
  let nowMs = Date.parse('2026-03-14T12:00:00.000Z');
  const containers =
    options.containers ??
    new Map([
      ['c1', { id: 'c1', name: 'web', watcher: 'local' }],
      ['c2', { id: 'c2', name: 'api', watcher: 'local' }],
    ]);
  const streams: ReturnType<typeof createStream>[] = [];
  const stats = vi.fn(async () => {
    if (options.nextStream) {
      return options.nextStream();
    }
    const stream = createStream();
    streams.push(stream);
    return stream;
  });
  const getContainerApi = vi.fn(() => ({ stats }));
  const timeouts: Timer[] = [];
  const intervals: Timer[] = [];
  const setTimeoutFn = vi.fn((fn: () => void, ms: number) => {
    const timer = { fn, ms };
    timeouts.push(timer);
    return timer as never;
  });
  const clearTimeoutFn = vi.fn();
  const setIntervalFn = vi.fn((fn: () => void, ms: number) => {
    const timer = { fn, ms };
    intervals.push(timer);
    return timer as never;
  });
  const clearIntervalFn = vi.fn();
  const getContainerById = vi.fn((id: string) => containers.get(id));
  const collector = createContainerStatsCollector({
    getContainerById: getContainerById as never,
    getWatchers: () =>
      options.watchers ?? {
        'docker.local': { dockerApi: { getContainer: getContainerApi } },
      },
    intervalSeconds: options.intervalSeconds ?? 10,
    ...(options.historySize === null ? {} : { historySize: options.historySize ?? 3 }),
    ...(options.withNow === false ? {} : { now: () => nowMs }),
    setTimeoutFn: setTimeoutFn as never,
    clearTimeoutFn: clearTimeoutFn as never,
    setIntervalFn: setIntervalFn as never,
    clearIntervalFn: clearIntervalFn as never,
  });
  return {
    collector,
    containers,
    streams,
    stats,
    getContainerApi,
    getContainerById,
    timeouts,
    intervals,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

afterEach(() => {
  mockLogger.trace.mockClear();
  mockLogger.warn.mockClear();
  vi.useRealTimers();
});

describe('logger', () => {
  test('creates a child logger tagged with the stats.collector component', () => {
    expect(mockChild).toHaveBeenCalledWith({ component: 'stats.collector' });
  });
});

describe('watcher validation', () => {
  const dockerApiFunction = Object.assign(() => undefined, {
    dockerApi: { getContainer: vi.fn() },
  });

  test.each([
    ['a null watcher', null],
    ['a watcher without dockerApi', {}],
    ['a watcher with a null dockerApi', { dockerApi: null }],
    ['a dockerApi without getContainer', { dockerApi: {} }],
    ['a function that happens to carry a dockerApi', dockerApiFunction],
    ['a string', 'docker'],
  ])('%s is skipped without errors or a stats call', async (_label, watcher) => {
    const harness = setup({ watchers: { 'docker.local': watcher } });
    harness.collector.watch('c1');
    await flush();
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(harness.stats).not.toHaveBeenCalled();
    expect(dockerApiFunction.dockerApi.getContainer).not.toHaveBeenCalled();
  });

  test('a missing container never reaches the Docker API and never warns', async () => {
    const harness = setup({ containers: new Map() });
    harness.collector.watch('c1');
    await flush();
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(harness.getContainerApi).not.toHaveBeenCalled();
  });
});

describe('stream validation', () => {
  const functionWithOn = Object.assign(() => undefined, { on: vi.fn() });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'stream'],
    ['an object without on()', {}],
    ['a function that carries on()', functionWithOn],
  ])('%s is ignored without attaching or warning', async (_label, value) => {
    const harness = setup({ nextStream: () => value });
    const release = harness.collector.watch('c1');
    await flush();
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(functionWithOn.on).not.toHaveBeenCalled();
    release();
  });
});

describe('chunk parsing', () => {
  test.each([
    ['null', null],
    ['zero', 0],
    ['false', false],
    ['an empty string', ''],
    ['undefined', undefined],
    ['whitespace', ' \n  \n'],
  ])('%s produces no snapshot', async (_label, chunk) => {
    const harness = setup();
    harness.collector.watch('c1');
    await flush();
    expect(() => harness.streams[0].emit('data', chunk)).not.toThrow();
    expect(harness.collector.getLatest('c1')).toBeUndefined();
    expect(harness.collector.getHistory('c1')).toStrictEqual([]);
  });

  test('a buffer holding two JSON lines and a broken one yields the two snapshots', async () => {
    const harness = setup({ intervalSeconds: 1, historySize: 5 });
    harness.collector.watch('c1');
    await flush();
    const first = JSON.stringify(STATS_PAYLOAD);
    harness.streams[0].emit('data', Buffer.from(`${first}\n{"broken"\n  \n`));
    expect(harness.collector.getHistory('c1')).toHaveLength(1);
    harness.advance(1000);
    harness.streams[0].emit('data', Buffer.from(`${first}\n`));
    expect(harness.collector.getHistory('c1')).toHaveLength(2);
  });
});

describe('sizing and clock defaults', () => {
  test('an explicit history size wins over the configured one', async () => {
    const previous = ddEnvVars.DD_STATS_HISTORY_SIZE;
    ddEnvVars.DD_STATS_HISTORY_SIZE = '50';
    try {
      const harness = setup({ intervalSeconds: 1, historySize: 2 });
      harness.collector.watch('c1');
      await flush();
      for (let i = 0; i < 4; i++) {
        harness.streams[0].emit('data', STATS_PAYLOAD);
        harness.advance(1000);
      }
      expect(harness.collector.getHistory('c1')).toHaveLength(2);
    } finally {
      if (previous === undefined) {
        delete ddEnvVars.DD_STATS_HISTORY_SIZE;
      } else {
        ddEnvVars.DD_STATS_HISTORY_SIZE = previous;
      }
    }
  });

  test('the configured history size applies when none is passed', async () => {
    const previous = ddEnvVars.DD_STATS_HISTORY_SIZE;
    ddEnvVars.DD_STATS_HISTORY_SIZE = '2';
    try {
      const harness = setup({ intervalSeconds: 1, historySize: null });
      harness.collector.watch('c1');
      await flush();
      for (let i = 0; i < 4; i++) {
        harness.streams[0].emit('data', STATS_PAYLOAD);
        harness.advance(1000);
      }
      expect(harness.collector.getHistory('c1')).toHaveLength(2);
    } finally {
      if (previous === undefined) {
        delete ddEnvVars.DD_STATS_HISTORY_SIZE;
      } else {
        ddEnvVars.DD_STATS_HISTORY_SIZE = previous;
      }
    }
  });

  test('without an injected clock the wall clock stamps and throttles samples', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-01T10:00:00.000Z'));
    const harness = setup({ withNow: false, intervalSeconds: 10, historySize: 5 });
    harness.collector.watch('c1');
    await flush();

    harness.streams[0].emit('data', STATS_PAYLOAD);
    expect(harness.collector.getLatest('c1')?.timestamp).toBe('2026-05-01T10:00:00.000Z');

    vi.setSystemTime(new Date('2026-05-01T10:00:01.000Z'));
    harness.streams[0].emit('data', STATS_PAYLOAD);
    expect(harness.collector.getHistory('c1')).toHaveLength(1);

    vi.setSystemTime(new Date('2026-05-01T10:00:10.000Z'));
    harness.streams[0].emit('data', STATS_PAYLOAD);
    expect(harness.collector.getHistory('c1')).toHaveLength(2);
  });
});

describe('deleted-container state sweep', () => {
  test.each([
    [1, 15_000],
    [10, 30_000],
  ])('with a %is interval the sweep runs every %i ms', (intervalSeconds, expectedMs) => {
    const harness = setup({ intervalSeconds });
    harness.collector.subscribe('c1', vi.fn());
    expect(harness.setIntervalFn).toHaveBeenCalledTimes(1);
    expect(harness.intervals[0].ms).toBe(expectedMs);
  });

  test('a listener keeps its state alive until it unsubscribes', () => {
    const harness = setup({ containers: new Map() });
    const unsubscribe = harness.collector.subscribe('c1', vi.fn());
    harness.collector.getLatest('c1');
    expect(harness.clearIntervalFn).not.toHaveBeenCalled();

    unsubscribe();
    expect(harness.clearIntervalFn).toHaveBeenCalledTimes(1);
    expect(harness.clearIntervalFn).toHaveBeenCalledWith(harness.intervals[0]);

    harness.collector.subscribe('c1', vi.fn());
    expect(harness.setIntervalFn).toHaveBeenCalledTimes(2);
  });

  test('a start still in flight keeps the state of a released, deleted container', async () => {
    let resolveStream!: (stream: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveStream = resolve;
    });
    const harness = setup({ nextStream: () => pending });
    harness.getContainerById.mockReset();
    harness.getContainerById.mockReturnValueOnce({ id: 'c1', name: 'web', watcher: 'local' });
    harness.getContainerById.mockReturnValue(undefined);

    const release = harness.collector.watch('c1');
    await flush();
    release();
    expect(harness.clearIntervalFn).not.toHaveBeenCalled();

    const lateStream = createStream();
    resolveStream(lateStream);
    await flush();
    expect(lateStream.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(lateStream.destroy).toHaveBeenCalledTimes(1);
    expect(lateStream.on).not.toHaveBeenCalled();
    expect(harness.clearIntervalFn).toHaveBeenCalledTimes(1);
  });

  test('a late stream without cleanup hooks is dropped without a warning', async () => {
    let resolveStream!: (stream: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveStream = resolve;
    });
    const harness = setup({ nextStream: () => pending });
    const release = harness.collector.watch('c1');
    await flush();
    release();
    const lateStream = createStream(false);
    resolveStream(lateStream);
    await flush();
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(lateStream.on).not.toHaveBeenCalled();
  });

  test('the periodic sweep prunes only the states whose container is gone', () => {
    const harness = setup();
    const unsubscribeOne = harness.collector.subscribe('c1', vi.fn());
    const unsubscribeTwo = harness.collector.subscribe('c2', vi.fn());
    unsubscribeOne();
    unsubscribeTwo();
    // Both containers still exist, so both inactive states are kept for now.
    expect(harness.clearIntervalFn).not.toHaveBeenCalled();

    harness.containers.delete('c1');
    harness.intervals[0].fn();
    // c2 is still known to the store, so the sweep timer has to stay armed.
    expect(harness.clearIntervalFn).not.toHaveBeenCalled();

    harness.containers.delete('c2');
    harness.intervals[0].fn();
    expect(harness.clearIntervalFn).toHaveBeenCalledTimes(1);
  });

  test('a state still owned by a listener survives the sweep', () => {
    const harness = setup({ containers: new Map() });
    harness.collector.subscribe('c1', vi.fn());
    harness.intervals[0].fn();
    expect(harness.clearIntervalFn).not.toHaveBeenCalled();
  });
});

describe('stream lifecycle', () => {
  test('releasing a watch clears a pending reconnect timer and nothing else', async () => {
    const harness = setup();
    const release = harness.collector.watch('c1');
    await flush();
    expect(harness.clearTimeoutFn).not.toHaveBeenCalled();

    harness.streams[0].emit('close');
    expect(harness.setTimeoutFn).toHaveBeenCalledTimes(1);
    const retry = harness.timeouts[0];
    expect(retry.ms).toBe(1000);

    release();
    expect(harness.clearTimeoutFn).toHaveBeenCalledTimes(1);
    expect(harness.clearTimeoutFn).toHaveBeenCalledWith(retry);

    // The clear hook is a no-op here, so the timer still fires: with no watcher left
    // it must not open another stream.
    retry.fn();
    await flush();
    expect(harness.stats).toHaveBeenCalledTimes(1);
  });

  test('releasing a watch with no reconnect pending does not touch the timers', async () => {
    const harness = setup();
    const release = harness.collector.watch('c1');
    await flush();
    release();
    expect(harness.clearTimeoutFn).not.toHaveBeenCalled();
    expect(harness.streams[0].destroy).toHaveBeenCalledTimes(1);
    expect(harness.streams[0].removeAllListeners).toHaveBeenCalledTimes(1);
  });

  test('a close that arrives after the last watcher left schedules nothing', async () => {
    const stream = createStream(false);
    const harness = setup({ nextStream: () => stream });
    const release = harness.collector.watch('c1');
    await flush();
    release();
    stream.emit('close');
    stream.emit('error', new Error('late'));
    expect(harness.setTimeoutFn).not.toHaveBeenCalled();
  });

  test('a burst of error, close and end on a stream that keeps its listeners schedules one reconnect', async () => {
    const stream = createStream(false);
    const harness = setup({ nextStream: () => stream });
    harness.collector.watch('c1');
    await flush();

    stream.emit('error', new Error('socket hang up'));
    stream.emit('close');
    stream.emit('end');

    expect(harness.setTimeoutFn).toHaveBeenCalledTimes(1);
    expect(harness.timeouts[0].ms).toBe(1000);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
  });

  test('the reconnect delay doubles per failure and caps at one minute', async () => {
    const harness = setup();
    harness.collector.watch('c1');
    await flush();

    const delays: number[] = [];
    for (let attempt = 0; attempt < 9; attempt++) {
      harness.streams[attempt].emit('close');
      delays.push(harness.timeouts[attempt].ms);
      harness.timeouts[attempt].fn();
      await flush();
    }
    expect(delays).toStrictEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  });

  test('a healthy chunk resets the reconnect delay to the base', async () => {
    const harness = setup();
    harness.collector.watch('c1');
    await flush();

    harness.streams[0].emit('close');
    harness.timeouts[0].fn();
    await flush();
    harness.streams[1].emit('close');
    expect(harness.timeouts[1].ms).toBe(2000);
    harness.timeouts[1].fn();
    await flush();

    harness.streams[2].emit('data', STATS_PAYLOAD);
    harness.streams[2].emit('close');
    expect(harness.timeouts[2].ms).toBe(1000);
  });

  test('a second watch on a streaming container does not open another stream', async () => {
    const harness = setup();
    harness.collector.watch('c1');
    harness.collector.watch('c1');
    await flush();
    harness.collector.watch('c1');
    await flush();
    expect(harness.stats).toHaveBeenCalledTimes(1);
  });
});

describe('REST touch', () => {
  test('touching twice before expiry arms the release timer at the touch TTL and survives a stale firing', async () => {
    const harness = setup();
    harness.collector.touch('c1');
    await flush();
    harness.collector.touch('c1');

    expect(harness.timeouts.map((timer) => timer.ms)).toStrictEqual([30_000, 30_000]);
    expect(harness.clearTimeoutFn).toHaveBeenCalledTimes(1);
    expect(harness.clearTimeoutFn).toHaveBeenCalledWith(harness.timeouts[0]);
    expect(harness.stats).toHaveBeenCalledTimes(1);

    // The clear hook is a no-op, so both timers fire. The first releases the touch;
    // the second finds nothing left to release and must not throw.
    harness.timeouts[0].fn();
    expect(harness.streams[0].destroy).toHaveBeenCalledTimes(1);
    expect(() => harness.timeouts[1].fn()).not.toThrow();
  });
});
