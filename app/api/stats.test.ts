const {
  mockRouter,
  mockGetContainers,
  mockGetContainersRaw,
  mockGetContainer,
  mockRegistryState,
  mockAggregator,
  mockHandlers,
} = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), get: vi.fn() },
  mockGetContainers: vi.fn(() => []),
  mockGetContainersRaw: vi.fn(() => []),
  mockGetContainer: vi.fn(),
  mockRegistryState: vi.fn(() => ({ watcher: {} })),
  mockAggregator: { start: vi.fn(), stop: vi.fn(), getCurrent: vi.fn(), subscribe: vi.fn() },
  mockHandlers: {
    getStatsSummary: vi.fn(),
    streamStatsSummary: vi.fn(),
  },
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('../store/container.js', () => ({
  getContainers: mockGetContainers,
  getContainersRaw: mockGetContainersRaw,
  getContainer: mockGetContainer,
}));

vi.mock('../registry/index.js', () => ({
  getState: mockRegistryState,
}));

vi.mock('../stats/aggregator.js', () => ({
  createContainerStatsAggregator: vi.fn(() => mockAggregator),
}));

vi.mock('./container/stats.js', () => ({
  createSummaryStatsHandlers: vi.fn(() => mockHandlers),
}));

import { createContainerStatsAggregator } from '../stats/aggregator.js';
import { calculateContainerStatsSnapshot } from '../stats/calculation.js';
import { createSummaryStatsHandlers } from './container/stats.js';
import { getRouteScope } from './route-scopes.js';
import * as statsRouter from './stats.js';

describe('Stats Router', () => {
  beforeEach(() => {
    statsRouter.stopStatsAggregation();
    vi.clearAllMocks();
  });

  test('does not create or start the aggregator at module load', () => {
    expect(createContainerStatsAggregator).not.toHaveBeenCalled();
    expect(mockAggregator.start).not.toHaveBeenCalled();
  });

  test('init() starts the aggregator', () => {
    statsRouter.init();

    expect(createContainerStatsAggregator).toHaveBeenCalledTimes(1);
    expect(mockAggregator.start).toHaveBeenCalledTimes(1);
  });

  test('init() reuses the started aggregator', () => {
    statsRouter.init();
    statsRouter.init();

    expect(createContainerStatsAggregator).toHaveBeenCalledTimes(1);
    expect(mockAggregator.start).toHaveBeenCalledTimes(1);
  });

  test('init() starts a fresh aggregator again after the aggregation was stopped', () => {
    statsRouter.init();
    statsRouter.stopStatsAggregation();
    expect(mockAggregator.stop).toHaveBeenCalledTimes(1);

    statsRouter.init();

    expect(createContainerStatsAggregator).toHaveBeenCalledTimes(2);
    expect(mockAggregator.start).toHaveBeenCalledTimes(2);
  });

  test('init() passes store + registry accessors to the aggregator factory', () => {
    statsRouter.init();

    expect(createContainerStatsAggregator).toHaveBeenCalledWith({
      getContainers: expect.any(Function),
      getWatchers: expect.any(Function),
      resourceAlerts: expect.objectContaining({
        evaluate: expect.any(Function),
        retainTargets: expect.any(Function),
        clear: expect.any(Function),
      }),
    });
    const args = vi.mocked(createContainerStatsAggregator).mock.calls[0]?.[0];
    args?.getContainers();
    expect(mockGetContainersRaw).toHaveBeenCalled();
    expect(mockGetContainers).not.toHaveBeenCalled();
    args?.getWatchers();
    expect(mockRegistryState).toHaveBeenCalled();
  });

  test('checks the current store record only after a labelled container reaches its limit', () => {
    statsRouter.init();
    const args = vi.mocked(createContainerStatsAggregator).mock.calls[0][0];
    const target = {
      id: 'c1',
      name: 'web',
      watcher: 'local',
      status: 'running' as const,
      labels: { 'dd.alert.memory': '80', 'dd.alert.for': '0' },
    };
    const raw = { memory_stats: { usage: 85, limit: 100 } };
    const snapshot = calculateContainerStatsSnapshot(target.id, raw, undefined, 0);
    mockGetContainer.mockReturnValueOnce(undefined);
    args.resourceAlerts!.evaluate(target, { raw, snapshot }, 0, 10000);
    expect(mockGetContainer).toHaveBeenCalledExactlyOnceWith('c1');
  });

  test('getWatchers falls back to empty object when registry state has no watcher field', () => {
    statsRouter.init();

    mockRegistryState.mockReturnValueOnce({} as unknown as { watcher: Record<string, unknown> });
    const args = vi.mocked(createContainerStatsAggregator).mock.calls[0]?.[0];
    expect(args?.getWatchers()).toEqual({});
  });

  test('init() builds summary handlers with the aggregator', () => {
    statsRouter.init();

    expect(createSummaryStatsHandlers).toHaveBeenCalledWith({ aggregator: mockAggregator });
  });

  test('init() registers /summary and /summary/stream at read scope and applies nocache', () => {
    const router = statsRouter.init();
    expect(router).toBe(mockRouter);
    expect(mockRouter.use).toHaveBeenCalledWith('nocache-middleware');

    const registered = new Map<string, (...args: never[]) => unknown>(
      mockRouter.get.mock.calls as [string, (...args: never[]) => unknown][],
    );
    expect([...registered.keys()]).toStrictEqual(['/summary', '/summary/stream']);
    expect(getRouteScope(registered.get('/summary'))).toBe('read');
    expect(getRouteScope(registered.get('/summary/stream'))).toBe('read');

    registered.get('/summary')?.('req' as never, 'res' as never);
    expect(mockHandlers.getStatsSummary).toHaveBeenCalledWith('req', 'res');
    registered.get('/summary/stream')?.('req' as never, 'res' as never);
    expect(mockHandlers.streamStatsSummary).toHaveBeenCalledWith('req', 'res');
  });
});
