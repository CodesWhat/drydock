import * as agentManager from '../agent/manager.js';
import * as registry from '../registry/index.js';
import * as storeContainer from '../store/container.js';
import * as containerSummary from '../util/container-summary.js';
import * as watcherRouter from './watcher.js';

vi.mock('../registry/index.js', () => ({
  getState: vi.fn(),
}));

vi.mock('../agent/manager.js', () => ({
  getAgent: vi.fn(),
}));

vi.mock('../store/container.js', () => ({
  getContainersRaw: vi.fn(() => []),
  getContainersForStats: vi.fn(() => []),
}));

const EMPTY_WATCHER_STATS = {
  containers: { total: 0, running: 0, stopped: 0, updatesAvailable: 0 },
  images: 0,
};

function createMockResponse() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  };
}

describe('Watcher Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('getWatchers should return local watcher metadata', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'docker.local': {
          type: 'docker',
          name: 'local',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({ nextRunAt: '2026-04-09T13:00:00.000Z' })),
        },
      },
    });

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'docker.local',
          type: 'docker',
          name: 'local',
          configuration: { cron: '0 * * * *' },
          agent: undefined,
          metadata: { nextRunAt: '2026-04-09T13:00:00.000Z', ...EMPTY_WATCHER_STATS },
        },
      ],
      total: 1,
      limit: 0,
      offset: 0,
      hasMore: false,
    });
  });

  test('getWatchers should fall back to empty metadata and stats when local metadata is missing', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'docker.local': {
          type: 'docker',
          name: 'local',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => undefined),
        },
      },
    });

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'docker.local',
          type: 'docker',
          name: 'local',
          configuration: { cron: '0 * * * *' },
          agent: undefined,
          metadata: { ...EMPTY_WATCHER_STATS },
        },
      ],
      total: 1,
      limit: 0,
      offset: 0,
      hasMore: false,
    });
  });

  test('getWatchers should merge fresh metadata from agent-backed watchers', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'edge.docker.remote': {
          type: 'docker',
          name: 'remote',
          agent: 'edge',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
      },
    });
    agentManager.getAgent.mockReturnValue({
      getWatcherSnapshot: vi.fn().mockReturnValue({
        type: 'docker',
        name: 'remote',
        configuration: { cron: '*/15 * * * *' },
        metadata: { nextRunAt: '2026-04-09T12:45:00.000Z' },
      }),
    });

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'edge.docker.remote',
          type: 'docker',
          name: 'remote',
          configuration: { cron: '*/15 * * * *' },
          agent: 'edge',
          metadata: { nextRunAt: '2026-04-09T12:45:00.000Z', ...EMPTY_WATCHER_STATS },
        },
      ],
      total: 1,
      limit: 0,
      offset: 0,
      hasMore: false,
    });
  });

  test('getWatchers should fall back to empty stats when no containers match the watcher registry id', async () => {
    // Stats are keyed by registry id (e.g. "edge.docker.remote") not watcher.name.
    // getContainersForStats returns [] by default, so stats bucket is empty.
    registry.getState.mockReturnValue({
      watcher: {
        'edge.docker.remote': {
          type: 'docker',
          name: 'remote',
          agent: 'edge',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => undefined),
        },
      },
    });
    agentManager.getAgent.mockReturnValue({
      getWatcherSnapshot: vi.fn().mockReturnValue({
        type: 'docker',
        name: 'remote',
        configuration: { cron: '*/15 * * * *' },
      }),
    });

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'edge.docker.remote',
          type: 'docker',
          name: 'remote',
          configuration: { cron: '*/15 * * * *' },
          agent: 'edge',
          metadata: { ...EMPTY_WATCHER_STATS },
        },
      ],
      total: 1,
      limit: 0,
      offset: 0,
      hasMore: false,
    });
  });

  test('getWatcher should return a specific agent-backed watcher with refreshed metadata', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'edge.docker.remote': {
          type: 'docker',
          name: 'remote',
          agent: 'edge',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
      },
    });
    agentManager.getAgent.mockReturnValue({
      getWatcherSnapshot: vi.fn().mockReturnValue({
        type: 'docker',
        name: 'remote',
        configuration: { cron: '*/15 * * * *' },
        metadata: { nextRunAt: '2026-04-09T12:45:00.000Z' },
      }),
    });

    const res = createMockResponse();
    await watcherRouter.getWatcher(
      { params: { type: 'docker', name: 'remote', agent: 'edge' } },
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      id: 'edge.docker.remote',
      type: 'docker',
      name: 'remote',
      configuration: { cron: '*/15 * * * *' },
      agent: 'edge',
      metadata: { nextRunAt: '2026-04-09T12:45:00.000Z', ...EMPTY_WATCHER_STATS },
    });
  });

  test('getWatcher should fall back to empty stats when containers have non-string watcher fields', async () => {
    // Stats are keyed by registry id ("docker.primary"). Containers with non-string
    // watcher fields are skipped by the getKey function, so the bucket stays empty.
    registry.getState.mockReturnValue({
      watcher: {
        'docker.primary': {
          type: 'docker',
          name: 'primary',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
      },
    });
    storeContainer.getContainersForStats.mockReturnValue([
      { id: 'c1', watcher: ['primary'], status: 'running', image: { id: 'img-a' } },
      { id: 'c2', watcher: null, status: 'running', image: { id: 'img-b' } },
    ]);

    const res = createMockResponse();
    await watcherRouter.getWatcher({ params: { type: 'docker', name: 'primary' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      id: 'docker.primary',
      type: 'docker',
      name: 'primary',
      configuration: { cron: '0 * * * *' },
      agent: undefined,
      metadata: { ...EMPTY_WATCHER_STATS },
    });
  });

  test('getWatcher should return 404 when watcher is missing', async () => {
    registry.getState.mockReturnValue({ watcher: {} });

    const res = createMockResponse();
    await watcherRouter.getWatcher({ params: { type: 'docker', name: 'missing' } }, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Component not found', code: 'not-found' });
  });

  test('getWatchers should sort, paginate, and report hasMore', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'docker.zeta': {
          type: 'docker',
          name: 'zeta',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({ nextRunAt: '2026-04-09T13:00:00.000Z' })),
        },
        'docker.alpha': {
          type: 'docker',
          name: 'alpha',
          configuration: { cron: '*/5 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '*/5 * * * *' })),
          getMetadata: vi.fn(() => ({ nextRunAt: '2026-04-09T12:05:00.000Z' })),
        },
        'slack.notify': {
          type: 'slack',
          name: 'notify',
          configuration: { channel: '#ops' },
          maskConfiguration: vi.fn(() => ({ channel: '#ops' })),
          getMetadata: vi.fn(() => ({ ready: true })),
        },
      },
    });

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: { limit: '1', offset: '1' } }, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'docker.zeta',
          type: 'docker',
          name: 'zeta',
          configuration: { cron: '0 * * * *' },
          agent: undefined,
          metadata: { nextRunAt: '2026-04-09T13:00:00.000Z', ...EMPTY_WATCHER_STATS },
        },
      ],
      total: 3,
      limit: 1,
      offset: 1,
      hasMore: true,
    });
  });

  test('getWatchers should return an empty page when offset exceeds result count', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'docker.local': {
          type: 'docker',
          name: 'local',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({ nextRunAt: '2026-04-09T13:00:00.000Z' })),
        },
      },
    });

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: { offset: '5' } }, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [],
      total: 1,
      limit: 0,
      offset: 5,
      hasMore: false,
    });
  });

  test('getWatchers should return an empty list when the registry has no watcher map', async () => {
    registry.getState.mockReturnValue({});

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      data: [],
      total: 0,
      limit: 0,
      offset: 0,
      hasMore: false,
    });
  });

  test('getWatchers should ignore containers with non-string watcher identifiers when grouping', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'docker.primary': {
          type: 'docker',
          name: 'primary',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
      },
    });
    storeContainer.getContainersForStats.mockReturnValue([
      { id: 'c1', watcher: ['primary'], status: 'running', image: { id: 'img-a' } },
      { id: 'c2', watcher: undefined, status: 'running', image: { id: 'img-b' } },
    ]);

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'docker.primary',
          type: 'docker',
          name: 'primary',
          configuration: { cron: '0 * * * *' },
          agent: undefined,
          metadata: { ...EMPTY_WATCHER_STATS },
        },
      ],
      total: 1,
      limit: 0,
      offset: 0,
      hasMore: false,
    });
  });

  test('getWatchers should fall back to empty stats when the stats map omits a watcher bucket', async () => {
    const statsSpy = vi
      .spyOn(containerSummary, 'buildContainerStatsByKey')
      .mockReturnValue(new Map());

    try {
      registry.getState.mockReturnValue({
        watcher: {
          'docker.nometa': {
            type: 'docker',
            name: 'nometa',
            configuration: { cron: '0 * * * *' },
            maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          },
        },
      });
      storeContainer.getContainersForStats.mockReturnValue([
        { id: 'c1', watcher: 'nometa', status: 'running', image: { id: 'img-a' } },
      ]);

      const res = createMockResponse();
      await watcherRouter.getWatchers({ query: {} }, res);

      expect(res.json).toHaveBeenCalledWith({
        data: [
          {
            id: 'docker.nometa',
            type: 'docker',
            name: 'nometa',
            configuration: { cron: '0 * * * *' },
            agent: undefined,
            metadata: { ...EMPTY_WATCHER_STATS },
          },
        ],
        total: 1,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
    } finally {
      statsSpy.mockRestore();
    }
  });

  test('getWatchers should fall back to local metadata when no agent client is available', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'edge.docker.remote': {
          type: 'docker',
          name: 'remote',
          agent: 'edge',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({ nextRunAt: '2026-04-09T13:00:00.000Z' })),
        },
      },
    });
    agentManager.getAgent.mockReturnValue(undefined);

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'edge.docker.remote',
          type: 'docker',
          name: 'remote',
          configuration: { cron: '0 * * * *' },
          agent: 'edge',
          metadata: { nextRunAt: '2026-04-09T13:00:00.000Z', ...EMPTY_WATCHER_STATS },
        },
      ],
      total: 1,
      limit: 0,
      offset: 0,
      hasMore: false,
    });
  });

  test('getWatchers should keep fallback configuration when remote refresh omits fields', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'edge.docker.remote': {
          type: 'docker',
          name: 'remote',
          agent: 'edge',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({ nextRunAt: '2026-04-09T13:00:00.000Z' })),
        },
      },
    });
    agentManager.getAgent.mockReturnValue({
      getWatcherSnapshot: vi.fn().mockReturnValue({
        type: 'docker',
        name: 'remote',
      }),
    });

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'edge.docker.remote',
          type: 'docker',
          name: 'remote',
          configuration: { cron: '0 * * * *' },
          agent: 'edge',
          metadata: { nextRunAt: '2026-04-09T13:00:00.000Z', ...EMPTY_WATCHER_STATS },
        },
      ],
      total: 1,
      limit: 0,
      offset: 0,
      hasMore: false,
    });
  });

  test('getWatchers should fall back when agent snapshot cache is empty', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'edge.docker.remote': {
          type: 'docker',
          name: 'remote',
          agent: 'edge',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({ nextRunAt: '2026-04-09T13:00:00.000Z' })),
        },
      },
    });
    agentManager.getAgent.mockReturnValue({
      getWatcherSnapshot: vi.fn().mockReturnValue(undefined),
    });

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.json).toHaveBeenCalledWith({
      data: [
        {
          id: 'edge.docker.remote',
          type: 'docker',
          name: 'remote',
          configuration: { cron: '0 * * * *' },
          agent: 'edge',
          metadata: { nextRunAt: '2026-04-09T13:00:00.000Z', ...EMPTY_WATCHER_STATS },
        },
      ],
      total: 1,
      limit: 0,
      offset: 0,
      hasMore: false,
    });
  });

  test('init should wire all watcher routes to the exported handlers', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'docker.local': {
          type: 'docker',
          name: 'local',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({ nextRunAt: '2026-04-09T13:00:00.000Z' })),
        },
        'edge.docker.remote': {
          type: 'docker',
          name: 'remote',
          agent: 'edge',
          configuration: { cron: '*/15 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '*/15 * * * *' })),
          getMetadata: vi.fn(() => ({ nextRunAt: '2026-04-09T12:45:00.000Z' })),
        },
      },
    });
    agentManager.getAgent.mockReturnValue({
      getWatcherSnapshot: vi.fn().mockReturnValue({
        type: 'docker',
        name: 'remote',
        configuration: { cron: '*/15 * * * *' },
        metadata: { nextRunAt: '2026-04-09T12:45:00.000Z' },
      }),
    });

    const router = watcherRouter.init() as unknown as {
      stack: Array<{
        route?: {
          path: string;
          stack: Array<{ handle: (req: unknown, res: unknown) => unknown }>;
        };
      }>;
    };

    const listLayer = router.stack.find((layer) => layer.route?.path === '/');
    const watcherLayer = router.stack.find((layer) => layer.route?.path === '/:type/:name');
    const agentWatcherLayer = router.stack.find(
      (layer) => layer.route?.path === '/:type/:name/:agent',
    );
    if (!listLayer?.route || !watcherLayer?.route || !agentWatcherLayer?.route) {
      throw new Error('Expected watcher routes to be registered');
    }

    const listRes = createMockResponse();
    await listLayer.route.stack[0].handle({ query: {} }, listRes);
    await Promise.resolve();
    await Promise.resolve();
    expect(listRes.status).toHaveBeenCalledWith(200);

    const watcherRes = createMockResponse();
    await watcherLayer.route.stack[0].handle(
      { params: { type: 'docker', name: 'local' } },
      watcherRes,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(watcherRes.status).toHaveBeenCalledWith(200);

    const agentWatcherRes = createMockResponse();
    await agentWatcherLayer.route.stack[0].handle(
      { params: { type: 'docker', name: 'remote', agent: 'edge' } },
      agentWatcherRes,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(agentWatcherRes.status).toHaveBeenCalledWith(200);
  });

  test('getWatchers should populate per-watcher container and image stats from store (#301)', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'docker.primary': {
          type: 'docker',
          name: 'primary',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
        'docker.secondary': {
          type: 'docker',
          name: 'secondary',
          configuration: { cron: '*/5 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '*/5 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
      },
    });
    storeContainer.getContainersForStats.mockReturnValue([
      {
        id: 'c1',
        watcher: 'primary',
        status: 'running',
        updateAvailable: true,
        image: { id: 'img-a', name: 'nginx:1' },
      },
      {
        id: 'c2',
        watcher: 'primary',
        status: 'exited',
        updateAvailable: false,
        image: { id: 'img-a', name: 'nginx:1' },
      },
      {
        id: 'c3',
        watcher: 'primary',
        status: 'running',
        updateAvailable: false,
        image: { id: 'img-b', name: 'grafana:10' },
      },
      {
        id: 'c4',
        watcher: 'secondary',
        status: 'running',
        updateAvailable: false,
        image: { id: 'img-c', name: 'redis:7' },
      },
      {
        id: 'c5',
        watcher: 'unrelated',
        status: 'running',
        updateAvailable: false,
        image: { id: 'img-z', name: 'other:1' },
      },
    ]);

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    const primary = payload.data.find((item) => item.id === 'docker.primary');
    const secondary = payload.data.find((item) => item.id === 'docker.secondary');

    expect(primary.metadata).toEqual({
      containers: { total: 3, running: 2, stopped: 1, updatesAvailable: 1 },
      images: 2,
    });
    expect(secondary.metadata).toEqual({
      containers: { total: 1, running: 1, stopped: 0, updatesAvailable: 0 },
      images: 1,
    });
  });

  test('getWatcher should populate stats for the single watcher and skip unrelated containers (#301)', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'docker.primary': {
          type: 'docker',
          name: 'primary',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
      },
    });
    storeContainer.getContainersForStats.mockReturnValue([
      {
        id: 'c1',
        watcher: 'primary',
        status: 'running',
        updateAvailable: true,
        image: { id: 'img-a' },
      },
      {
        id: 'c2',
        watcher: 'other',
        status: 'running',
        updateAvailable: true,
        image: { id: 'img-z' },
      },
    ]);

    const res = createMockResponse();
    await watcherRouter.getWatcher({ params: { type: 'docker', name: 'primary' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.metadata).toEqual({
      containers: { total: 1, running: 1, stopped: 0, updatesAvailable: 1 },
      images: 1,
    });
  });

  test('getWatcher should ignore containers with non-string watcher identifiers when grouping', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'docker.primary': {
          type: 'docker',
          name: 'primary',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
      },
    });
    storeContainer.getContainersForStats.mockReturnValue([
      { id: 'c1', watcher: ['primary'], status: 'running', image: { id: 'img-a' } },
      { id: 'c2', watcher: null, status: 'running', image: { id: 'img-b' } },
    ]);

    const res = createMockResponse();
    await watcherRouter.getWatcher({ params: { type: 'docker', name: 'primary' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      id: 'docker.primary',
      type: 'docker',
      name: 'primary',
      configuration: { cron: '0 * * * *' },
      agent: undefined,
      metadata: { ...EMPTY_WATCHER_STATS },
    });
  });

  // #386 — cross-agent container contamination
  test('getWatchers should isolate stats per watcher when controller and agent share the name "local"', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'docker.local': {
          type: 'docker',
          name: 'local',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
        'ml.docker.local': {
          type: 'docker',
          name: 'local',
          agent: 'ml',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
      },
    });
    agentManager.getAgent.mockReturnValue(undefined);
    storeContainer.getContainersForStats.mockReturnValue([
      // controller-local containers: no agent field
      {
        id: 'c1',
        watcher: 'local',
        status: 'running',
        updateAvailable: false,
        image: { id: 'img-a' },
      },
      {
        id: 'c2',
        watcher: 'local',
        status: 'exited',
        updateAvailable: true,
        image: { id: 'img-b' },
      },
      // agent "ml" containers: agent = 'ml'
      {
        id: 'c3',
        watcher: 'local',
        agent: 'ml',
        status: 'running',
        updateAvailable: true,
        image: { id: 'img-c' },
      },
    ]);

    const res = createMockResponse();
    await watcherRouter.getWatchers({ query: {} }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    const controller = payload.data.find((item) => item.id === 'docker.local');
    const mlAgent = payload.data.find((item) => item.id === 'ml.docker.local');

    // Controller watcher sees only its own 2 containers, not the agent's
    expect(controller.metadata).toEqual({
      containers: { total: 2, running: 1, stopped: 1, updatesAvailable: 1 },
      images: 2,
    });
    // ml agent watcher sees only its own 1 container, not the controller's
    expect(mlAgent.metadata).toEqual({
      containers: { total: 1, running: 1, stopped: 0, updatesAvailable: 1 },
      images: 1,
    });
  });

  test('getWatcher should isolate stats for an agent-owned watcher vs a controller watcher with the same name', async () => {
    registry.getState.mockReturnValue({
      watcher: {
        'ml.docker.local': {
          type: 'docker',
          name: 'local',
          agent: 'ml',
          configuration: { cron: '0 * * * *' },
          maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
          getMetadata: vi.fn(() => ({})),
        },
      },
    });
    agentManager.getAgent.mockReturnValue(undefined);
    storeContainer.getContainersForStats.mockReturnValue([
      // This container belongs to the controller watcher "local" (no agent)
      {
        id: 'c1',
        watcher: 'local',
        status: 'running',
        updateAvailable: false,
        image: { id: 'img-a' },
      },
      // This container belongs to the ml agent watcher "local"
      {
        id: 'c2',
        watcher: 'local',
        agent: 'ml',
        status: 'running',
        updateAvailable: true,
        image: { id: 'img-b' },
      },
    ]);

    const res = createMockResponse();
    await watcherRouter.getWatcher({ params: { type: 'docker', name: 'local', agent: 'ml' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    // The ml agent watcher sees only c2, not c1 (which has no agent prefix)
    expect(payload.metadata).toEqual({
      containers: { total: 1, running: 1, stopped: 0, updatesAvailable: 1 },
      images: 1,
    });
  });

  test('getWatcher should fall back to empty stats when the stats map omits the watcher bucket', async () => {
    const statsSpy = vi
      .spyOn(containerSummary, 'buildContainerStatsByKey')
      .mockReturnValue(new Map());

    try {
      registry.getState.mockReturnValue({
        watcher: {
          'docker.primary': {
            type: 'docker',
            name: 'primary',
            configuration: { cron: '0 * * * *' },
            maskConfiguration: vi.fn(() => ({ cron: '0 * * * *' })),
            getMetadata: vi.fn(() => ({})),
          },
        },
      });
      storeContainer.getContainersForStats.mockReturnValue([
        { id: 'c1', watcher: 'primary', status: 'running', image: { id: 'img-a' } },
      ]);

      const res = createMockResponse();
      await watcherRouter.getWatcher({ params: { type: 'docker', name: 'primary' } }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        id: 'docker.primary',
        type: 'docker',
        name: 'primary',
        configuration: { cron: '0 * * * *' },
        agent: undefined,
        metadata: { ...EMPTY_WATCHER_STATS },
      });
    } finally {
      statsSpy.mockRestore();
    }
  });

  describe('pagination and agent-less containers', () => {
    const makeWatcher = (name: string) => ({
      type: 'docker',
      name,
      configuration: {},
      maskConfiguration: vi.fn(() => ({})),
      getMetadata: vi.fn(() => ({})),
    });
    const threeWatchers = () => ({
      watcher: {
        'docker.a': makeWatcher('a'),
        'docker.b': makeWatcher('b'),
        'docker.c': makeWatcher('c'),
      },
    });

    test('skips the offset when no limit is given', async () => {
      registry.getState.mockReturnValue(threeWatchers());
      const res = createMockResponse();
      await watcherRouter.getWatchers({ query: { offset: '1' } }, res);

      const payload = res.json.mock.calls[0][0];
      expect(payload.data.map((item) => item.id)).toEqual(['docker.b', 'docker.c']);
      expect(payload.hasMore).toBe(false);
    });

    test('reports no more pages when the limit exceeds the remaining items', async () => {
      registry.getState.mockReturnValue(threeWatchers());
      const res = createMockResponse();
      await watcherRouter.getWatchers({ query: { limit: '10' } }, res);

      const payload = res.json.mock.calls[0][0];
      expect(payload.data).toHaveLength(3);
      expect(payload.hasMore).toBe(false);
    });

    test('reports no more pages when the page ends exactly at the last item', async () => {
      registry.getState.mockReturnValue(threeWatchers());
      const res = createMockResponse();
      await watcherRouter.getWatchers({ query: { limit: '2', offset: '1' } }, res);

      const payload = res.json.mock.calls[0][0];
      expect(payload.data.map((item) => item.id)).toEqual(['docker.b', 'docker.c']);
      expect(payload.hasMore).toBe(false);
    });

    const emptyAgentContainer = {
      id: 'c1',
      watcher: 'local',
      agent: '',
      status: 'running',
      updateAvailable: false,
      image: { id: 'img-a' },
    };

    test('getWatchers counts containers with an empty agent against the controller watcher', async () => {
      registry.getState.mockReturnValue({ watcher: { 'docker.local': makeWatcher('local') } });
      storeContainer.getContainersForStats.mockReturnValue([emptyAgentContainer]);
      const res = createMockResponse();
      await watcherRouter.getWatchers({ query: {} }, res);

      expect(res.json.mock.calls[0][0].data[0].metadata).toEqual({
        containers: { total: 1, running: 1, stopped: 0, updatesAvailable: 0 },
        images: 1,
      });
    });

    test('getWatcher counts containers with an empty agent against the controller watcher', async () => {
      registry.getState.mockReturnValue({ watcher: { 'docker.local': makeWatcher('local') } });
      storeContainer.getContainersForStats.mockReturnValue([emptyAgentContainer]);
      const res = createMockResponse();
      await watcherRouter.getWatcher({ params: { type: 'docker', name: 'local' } }, res);

      expect(res.json.mock.calls[0][0].metadata).toEqual({
        containers: { total: 1, running: 1, stopped: 0, updatesAvailable: 0 },
        images: 1,
      });
    });
  });
});
