vi.mock('../../store/session.js', () => ({ getSession: vi.fn() }));
vi.mock('../../store/api-key.js', () => ({ isApiKeyLive: vi.fn(() => true) }));

import logger from '../../log/index.js';
import { SSE_STALE_SWEEP_INTERVAL_MS } from '../sse-constants.js';
import { createStatsHandlers, createSummaryStatsHandlers } from './stats.js';

type Handler = (...args: unknown[]) => void;

/** A response with no optional flush hooks, like a plain node ServerResponse. */
function createBareResponse(extra: Record<string, unknown> = {}) {
  const listeners: Record<string, Handler> = {};
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    writeHead: vi.fn(),
    write: vi.fn().mockReturnValue(true),
    destroy: vi.fn(),
    on: vi.fn((event: string, handler: Handler) => {
      listeners[event] = handler;
    }),
    off: vi.fn((event: string, handler: Handler) => {
      if (listeners[event] === handler) {
        delete listeners[event];
      }
    }),
    emit(event: string, ...args: unknown[]) {
      listeners[event]?.(...args);
    },
    ...extra,
  };
}

function createRequest(params: Record<string, string> = {}) {
  const listeners: Record<string, Handler> = {};
  return {
    params,
    on: vi.fn((event: string, handler: Handler) => {
      listeners[event] = handler;
    }),
    emit(event: string, ...args: unknown[]) {
      listeners[event]?.(...args);
    },
  };
}

function createContainerHarness() {
  const unsubscribe = vi.fn();
  const releaseWatch = vi.fn();
  const handlers = createStatsHandlers({
    storeContainer: { getContainer: vi.fn((id: string) => ({ id, name: 'web' }) as never) },
    statsCollector: {
      watch: vi.fn(() => releaseWatch),
      touch: vi.fn(),
      subscribe: vi.fn(() => unsubscribe),
      getLatest: vi.fn(() => ({ containerId: 'c1', cpuPercent: 10 }) as never),
      getHistory: vi.fn(() => []),
    },
  });
  return { handlers, unsubscribe, releaseWatch };
}

function createSummaryHarness() {
  const unsubscribe = vi.fn();
  const aggregator = {
    getCurrent: vi.fn(() => ({ containers: 1 })),
    subscribe: vi.fn(() => unsubscribe),
  };
  const handlers = createSummaryStatsHandlers({ aggregator: aggregator as never });
  return { handlers, unsubscribe, aggregator };
}

function sweepCalls(spy: { mock: { calls: unknown[][]; results: { value: unknown }[] } }) {
  return spy.mock.calls
    .map((call, index) => ({ delay: call[1], handle: spy.mock.results[index].value }))
    .filter((entry) => entry.delay === SSE_STALE_SWEEP_INTERVAL_MS);
}

describe('api/container/stats mutation guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe('responses without optional flush hooks', () => {
    test('container stream writes the snapshot without flush or flushHeaders', () => {
      const { handlers } = createContainerHarness();
      const res = createBareResponse();

      expect(() =>
        handlers.streamContainerStats(createRequest({ id: 'c1' }) as never, res as never),
      ).not.toThrow();

      expect(res.write).toHaveBeenCalledWith(
        `event: dd:container-stats\ndata: ${JSON.stringify({ containerId: 'c1', cpuPercent: 10 })}\n\n`,
      );
    });

    test('summary stream writes the snapshot without flush or flushHeaders', () => {
      const { handlers } = createSummaryHarness();
      const res = createBareResponse();

      expect(() =>
        handlers.streamStatsSummary(createRequest() as never, res as never),
      ).not.toThrow();

      expect(res.write).toHaveBeenCalledWith(
        `event: dd:stats-summary\ndata: ${JSON.stringify({ containers: 1 })}\n\n`,
      );
    });

    test('flush and flushHeaders are still called when the response has them', () => {
      const { handlers } = createSummaryHarness();
      const res = createBareResponse({ flush: vi.fn(), flushHeaders: vi.fn() });

      handlers.streamStatsSummary(createRequest() as never, res as never);

      expect(res.flushHeaders).toHaveBeenCalledTimes(1);
      expect(res.flush).toHaveBeenCalledTimes(1);
    });
  });

  describe('logger child', () => {
    test('container stream logs under the container-stats component', () => {
      const childSpy = vi.spyOn(logger, 'child');
      const { handlers } = createContainerHarness();

      handlers.streamContainerStats(
        createRequest({ id: 'c1' }) as never,
        createBareResponse() as never,
      );

      expect(childSpy).toHaveBeenCalledWith({ component: 'container-stats' });
    });

    test('summary stream logs under the container-stats component', () => {
      const childSpy = vi.spyOn(logger, 'child');
      const { handlers } = createSummaryHarness();

      handlers.streamStatsSummary(createRequest() as never, createBareResponse() as never);

      expect(childSpy).toHaveBeenCalledWith({ component: 'container-stats' });
    });
  });

  describe('disconnect events', () => {
    test.each([
      ['req', 'close'],
      ['req', 'aborted'],
      ['res', 'close'],
      ['res', 'error'],
    ])('container stream cleans up on %s %s', (target, event) => {
      const { handlers, unsubscribe, releaseWatch } = createContainerHarness();
      const req = createRequest({ id: 'c1' });
      const res = createBareResponse();
      handlers.streamContainerStats(req as never, res as never);

      (target === 'req' ? req : res).emit(event);

      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(releaseWatch).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['req', 'close'],
      ['req', 'aborted'],
      ['res', 'close'],
      ['res', 'error'],
    ])('summary stream cleans up on %s %s', (target, event) => {
      const { handlers, unsubscribe } = createSummaryHarness();
      const req = createRequest();
      const res = createBareResponse();
      handlers.streamStatsSummary(req as never, res as never);

      (target === 'req' ? req : res).emit(event);

      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
  });

  describe('stall timeout bookkeeping', () => {
    test('cleanup without a stalled write does not clear any timeout', () => {
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const { handlers } = createContainerHarness();
      const req = createRequest({ id: 'c1' });
      handlers.streamContainerStats(req as never, createBareResponse() as never);

      req.emit('close');

      expect(clearTimeoutSpy).not.toHaveBeenCalled();
    });

    test('cleanup after a backpressured write clears the stall timeout exactly once', () => {
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const { handlers } = createContainerHarness();
      const req = createRequest({ id: 'c1' });
      const res = createBareResponse({ write: vi.fn().mockReturnValue(false) });
      handlers.streamContainerStats(req as never, res as never);

      req.emit('close');

      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('summary stale sweep', () => {
    test.each([['writableEnded'], ['writableFinished'], ['destroyed']])(
      'a client whose response reports %s is swept',
      (flag) => {
        const { handlers, unsubscribe } = createSummaryHarness();
        const res = createBareResponse({
          writableEnded: false,
          writableFinished: false,
          destroyed: false,
        });
        handlers.streamStatsSummary(createRequest() as never, res as never);

        vi.advanceTimersByTime(SSE_STALE_SWEEP_INTERVAL_MS);
        expect(unsubscribe).not.toHaveBeenCalled();

        (res as Record<string, unknown>)[flag] = true;
        vi.advanceTimersByTime(SSE_STALE_SWEEP_INTERVAL_MS);

        expect(unsubscribe).toHaveBeenCalledTimes(1);
      },
    );

    test('a client whose response carries no state flags is left alone', () => {
      const { handlers, unsubscribe } = createSummaryHarness();
      handlers.streamStatsSummary(createRequest() as never, createBareResponse() as never);

      vi.advanceTimersByTime(SSE_STALE_SWEEP_INTERVAL_MS * 3);

      expect(unsubscribe).not.toHaveBeenCalled();
    });

    test('one sweep timer serves every connected client', () => {
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      const { handlers } = createSummaryHarness();
      handlers.streamStatsSummary(createRequest() as never, createBareResponse() as never);
      handlers.streamStatsSummary(createRequest() as never, createBareResponse() as never);
      handlers.streamStatsSummary(createRequest() as never, createBareResponse() as never);

      expect(sweepCalls(setIntervalSpy)).toHaveLength(1);
    });

    test('the sweep keeps running while other clients remain and stops with the last one', () => {
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
      const { handlers, unsubscribe } = createSummaryHarness();
      const resA = createBareResponse();
      const resB = createBareResponse();
      handlers.streamStatsSummary(createRequest() as never, resA as never);
      handlers.streamStatsSummary(createRequest() as never, resB as never);
      const [sweep] = sweepCalls(setIntervalSpy);

      resA.emit('close');
      expect(clearIntervalSpy).not.toHaveBeenCalledWith(sweep.handle);

      // The surviving timer still sweeps the second client.
      (resB as Record<string, unknown>).writableEnded = true;
      vi.advanceTimersByTime(SSE_STALE_SWEEP_INTERVAL_MS);

      expect(unsubscribe).toHaveBeenCalledTimes(2);
      expect(clearIntervalSpy.mock.calls.filter(([h]) => h === sweep.handle)).toHaveLength(1);
      expect(clearIntervalSpy).not.toHaveBeenCalledWith(undefined);
    });

    test('the last client leaving clears the sweep timer and a new client starts a fresh one', () => {
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
      const { handlers } = createSummaryHarness();
      const res = createBareResponse();
      handlers.streamStatsSummary(createRequest() as never, res as never);
      const [first] = sweepCalls(setIntervalSpy);

      res.emit('close');

      expect(clearIntervalSpy).toHaveBeenCalledWith(first.handle);

      handlers.streamStatsSummary(createRequest() as never, createBareResponse() as never);
      expect(sweepCalls(setIntervalSpy)).toHaveLength(2);
    });

    test('a sweep that removes the only client clears the timer once and never clears undefined', () => {
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
      const { handlers } = createSummaryHarness();
      const res = createBareResponse({ writableEnded: true });
      handlers.streamStatsSummary(createRequest() as never, res as never);
      const [sweep] = sweepCalls(setIntervalSpy);

      vi.advanceTimersByTime(SSE_STALE_SWEEP_INTERVAL_MS);

      expect(clearIntervalSpy.mock.calls.filter(([h]) => h === sweep.handle)).toHaveLength(1);
      expect(clearIntervalSpy).not.toHaveBeenCalledWith(undefined);
    });
  });
});
