import { createMockRequest, createMockResponse } from '../test/helpers.js';
import { validateOpenApiJsonResponse } from './openapi-contract.js';

const { mockRouter, mockGetContainer, mockGetContainers, mockCrossHostOrdering } = vi.hoisted(
  () => ({
    mockRouter: { use: vi.fn(), get: vi.fn(), post: vi.fn() },
    mockGetContainer: vi.fn(),
    mockGetContainers: vi.fn(),
    mockCrossHostOrdering: vi.fn(() => false),
  }),
);

vi.mock('../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../configuration/index.js')>()),
  getCrossHostOrderingEnabled: mockCrossHostOrdering,
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('../store/container.js', () => ({
  getContainer: mockGetContainer,
  getContainers: mockGetContainers,
}));

import * as containerDependenciesRouter from './container-dependencies.js';

function getHandler(method: 'get' | 'post', path: string) {
  containerDependenciesRouter.init();
  const call = mockRouter[method].mock.calls.find((c) => c[0] === path);
  return call?.[1];
}

function makeContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: overrides.id ?? overrides.name,
    name: overrides.name,
    displayName: overrides.name,
    watcher: 'local',
    ...overrides,
  };
}

describe('Container Dependencies Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCrossHostOrdering.mockReturnValue(false);
  });

  describe('cross-host qualified references', () => {
    const web = () => makeContainer({ id: 'web', name: 'web', dependsOn: ['edge-1:db'] });
    const dbOn = (id: string, watcher = 'remote') =>
      makeContainer({ id, name: 'db', agent: 'edge-1', watcher });

    test('GET /dependencies keeps the edge in crossHostIgnored while the flag is off', () => {
      mockGetContainers.mockReturnValue([web(), dbOn('db-1')]);
      const res = createMockResponse();
      getHandler('get', '/dependencies')(createMockRequest(), res);
      const payload = res.json.mock.calls[0][0];
      expect(payload.edges).toEqual([]);
      expect(payload.crossHostIgnored).toEqual([{ from: 'web', to: 'db-1' }]);
      expect(payload.ambiguous).toEqual([]);
    });

    test('GET /dependencies returns the cross-host edge with the flag on', () => {
      mockCrossHostOrdering.mockReturnValue(true);
      mockGetContainers.mockReturnValue([web(), dbOn('db-1')]);
      const res = createMockResponse();
      getHandler('get', '/dependencies')(createMockRequest(), res);
      const payload = res.json.mock.calls[0][0];
      expect(payload.edges).toEqual([
        expect.objectContaining({ from: 'web', to: 'db-1', action: 'update' }),
      ]);
      expect(payload.crossHostIgnored).toEqual([]);
    });

    test('GET /dependencies serializes ambiguous refs and matches the OpenAPI contract', () => {
      mockCrossHostOrdering.mockReturnValue(true);
      mockGetContainers.mockReturnValue([web(), dbOn('db-1'), dbOn('db-2', 'other')]);
      const res = createMockResponse();
      getHandler('get', '/dependencies')(createMockRequest(), res);
      const payload = res.json.mock.calls[0][0];
      expect(payload.ambiguous).toEqual([
        { nodeId: 'web', target: 'edge-1:db', candidateIds: ['db-1', 'db-2'] },
      ]);
      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/containers/dependencies',
        method: 'get',
        statusCode: '200',
        payload,
      });
      expect(contractValidation.errors).toStrictEqual([]);
      expect(contractValidation.valid).toBe(true);
    });

    test('update-chain-preview orders a cross-host pair with the flag on and warns on ambiguity', () => {
      mockCrossHostOrdering.mockReturnValue(true);
      const app = makeContainer({
        id: 'app',
        name: 'app',
        dependsOn: ['edge-1:db', 'edge-1:cache'],
      });
      const containers = [
        app,
        dbOn('db-1'),
        makeContainer({ id: 'cache-1', name: 'cache', agent: 'edge-1', watcher: 'remote' }),
        makeContainer({ id: 'cache-2', name: 'cache', agent: 'edge-1', watcher: 'other' }),
      ];
      mockGetContainer.mockReturnValue(app);
      mockGetContainers.mockReturnValue(containers);
      const res = createMockResponse();
      getHandler('post', '/:id/update-chain-preview')(
        createMockRequest({ params: { id: 'app' } }),
        res,
      );
      const payload = res.json.mock.calls[0][0];
      expect(
        payload.waves.map((wave: { containers: { id: string }[] }) =>
          wave.containers.map((c) => c.id),
        ),
      ).toEqual([['db-1'], ['app']]);
      expect(payload.warnings.unresolved).toEqual([]);
      expect(payload.warnings.ambiguous).toEqual([
        { nodeId: 'app', target: 'edge-1:cache', candidateIds: ['cache-1', 'cache-2'] },
      ]);
      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/containers/{id}/update-chain-preview',
        method: 'post',
        statusCode: '200',
        payload,
      });
      expect(contractValidation.errors).toStrictEqual([]);
      expect(contractValidation.valid).toBe(true);
    });

    test('GET /dependencies names the agent on each end of an edge with the flag on', () => {
      mockCrossHostOrdering.mockReturnValue(true);
      const local = makeContainer({ id: 'cache', name: 'cache' });
      const app = makeContainer({
        id: 'app',
        name: 'app',
        agent: 'edge-2',
        watcher: 'remote2',
        dependsOn: ['edge-1:db', '@controller:cache'],
      });
      mockGetContainers.mockReturnValue([app, dbOn('db-1'), local]);
      const res = createMockResponse();
      getHandler('get', '/dependencies')(createMockRequest(), res);
      const payload = res.json.mock.calls[0][0];
      expect(payload.edges).toEqual([
        expect.objectContaining({
          from: 'app',
          to: 'db-1',
          fromAgent: 'edge-2',
          toAgent: 'edge-1',
          crossHost: true,
        }),
        {
          from: 'app',
          to: 'cache',
          action: 'update',
          source: 'label',
          fromAgent: 'edge-2',
          crossHost: true,
        },
      ]);
      expect(
        validateOpenApiJsonResponse({
          path: '/api/v1/containers/dependencies',
          method: 'get',
          statusCode: '200',
          payload,
        }).errors,
      ).toStrictEqual([]);
    });

    test('GET /dependencies marks same-host edges crossHost false with the flag on', () => {
      mockCrossHostOrdering.mockReturnValue(true);
      mockGetContainers.mockReturnValue([
        makeContainer({ id: 'web', name: 'web', dependsOn: ['db'] }),
        makeContainer({ id: 'db', name: 'db' }),
      ]);
      const res = createMockResponse();
      getHandler('get', '/dependencies')(createMockRequest(), res);
      expect(res.json.mock.calls[0][0].edges).toEqual([
        { from: 'web', to: 'db', action: 'update', source: 'label', crossHost: false },
      ]);
    });

    test('GET /dependencies leaves edges untouched with the flag off', () => {
      mockGetContainers.mockReturnValue([
        makeContainer({ id: 'web', name: 'web', dependsOn: ['db'] }),
        makeContainer({ id: 'db', name: 'db' }),
      ]);
      const res = createMockResponse();
      getHandler('get', '/dependencies')(createMockRequest(), res);
      expect(res.json.mock.calls[0][0].edges).toEqual([
        { from: 'web', to: 'db', action: 'update', source: 'label' },
      ]);
    });

    test('update-chain-preview adds edges and wave agents with the flag on', () => {
      mockCrossHostOrdering.mockReturnValue(true);
      const app = makeContainer({ id: 'app', name: 'app', dependsOn: ['edge-1:db'] });
      mockGetContainer.mockReturnValue(app);
      mockGetContainers.mockReturnValue([app, dbOn('db-1')]);
      const res = createMockResponse();
      getHandler('post', '/:id/update-chain-preview')(
        createMockRequest({ params: { id: 'app' } }),
        res,
      );
      const payload = res.json.mock.calls[0][0];
      expect(payload.waves).toEqual([
        {
          index: 0,
          containers: [{ id: 'db-1', name: 'db', actionKind: 'update', agent: 'edge-1' }],
        },
        { index: 1, containers: [{ id: 'app', name: 'app', actionKind: 'update' }] },
      ]);
      expect(payload.edges).toEqual([
        {
          from: 'app',
          to: 'db-1',
          action: 'update',
          source: 'label',
          toAgent: 'edge-1',
          crossHost: true,
        },
      ]);
      expect(
        validateOpenApiJsonResponse({
          path: '/api/v1/containers/{id}/update-chain-preview',
          method: 'post',
          statusCode: '200',
          payload,
        }).errors,
      ).toStrictEqual([]);
    });

    test('update-chain-preview leaves the pair unordered with the flag off', () => {
      mockGetContainer.mockReturnValue(web());
      mockGetContainers.mockReturnValue([web(), dbOn('db-1')]);
      const res = createMockResponse();
      getHandler('post', '/:id/update-chain-preview')(
        createMockRequest({ params: { id: 'web' } }),
        res,
      );
      const payload = res.json.mock.calls[0][0];
      expect(payload.waves).toEqual([
        { index: 0, containers: [{ id: 'web', name: 'web', actionKind: 'update' }] },
      ]);
    });

    test('GET /dependencies leaves out the agent keys for a controller-local end', () => {
      mockCrossHostOrdering.mockReturnValue(true);
      mockGetContainers.mockReturnValue([
        makeContainer({
          id: 'app',
          name: 'app',
          agent: 'edge-2',
          dependsOn: ['@controller:cache'],
        }),
        makeContainer({ id: 'cache', name: 'cache' }),
        makeContainer({ id: 'web', name: 'web', dependsOn: ['edge-2:app'] }),
      ]);
      const res = createMockResponse();
      getHandler('get', '/dependencies')(createMockRequest(), res);
      const edges = res.json.mock.calls[0][0].edges;
      expect(edges).toStrictEqual([
        {
          from: 'app',
          to: 'cache',
          action: 'update',
          source: 'label',
          fromAgent: 'edge-2',
          crossHost: true,
        },
        {
          from: 'web',
          to: 'app',
          action: 'update',
          source: 'label',
          toAgent: 'edge-2',
          crossHost: true,
        },
      ]);
    });

    test('update-chain-preview names the agent only with the flag on and only for agent containers', () => {
      const app = makeContainer({ id: 'app', name: 'app', agent: 'edge-1', dependsOn: ['db'] });
      const db = makeContainer({ id: 'db', name: 'db', agent: 'edge-1' });
      mockGetContainer.mockReturnValue(app);
      mockGetContainers.mockReturnValue([app, db]);

      const off = createMockResponse();
      getHandler('post', '/:id/update-chain-preview')(
        createMockRequest({ params: { id: 'app' } }),
        off,
      );
      expect(off.json.mock.calls[0][0].waves).toStrictEqual([
        { index: 0, containers: [{ id: 'db', name: 'db', actionKind: 'update' }] },
        { index: 1, containers: [{ id: 'app', name: 'app', actionKind: 'update' }] },
      ]);
      expect(off.json.mock.calls[0][0]).not.toHaveProperty('edges');

      mockCrossHostOrdering.mockReturnValue(true);
      const localApp = makeContainer({ id: 'app', name: 'app', dependsOn: ['db'] });
      const localDb = makeContainer({ id: 'db', name: 'db' });
      mockGetContainer.mockReturnValue(localApp);
      mockGetContainers.mockReturnValue([localApp, localDb]);
      const on = createMockResponse();
      getHandler('post', '/:id/update-chain-preview')(
        createMockRequest({ params: { id: 'app' } }),
        on,
      );
      expect(on.json.mock.calls[0][0].waves).toStrictEqual([
        { index: 0, containers: [{ id: 'db', name: 'db', actionKind: 'update' }] },
        { index: 1, containers: [{ id: 'app', name: 'app', actionKind: 'update' }] },
      ]);
    });

    test('update-chain-preview reports only the ambiguous refs inside the chain', () => {
      mockCrossHostOrdering.mockReturnValue(true);
      const app = makeContainer({ id: 'app', name: 'app', dependsOn: ['edge-1:cache'] });
      const other = makeContainer({ id: 'other', name: 'other', dependsOn: ['edge-1:cache'] });
      mockGetContainer.mockReturnValue(app);
      mockGetContainers.mockReturnValue([
        app,
        other,
        makeContainer({ id: 'cache-1', name: 'cache', agent: 'edge-1', watcher: 'remote' }),
        makeContainer({ id: 'cache-2', name: 'cache', agent: 'edge-1', watcher: 'other' }),
      ]);
      const res = createMockResponse();
      getHandler('post', '/:id/update-chain-preview')(
        createMockRequest({ params: { id: 'app' } }),
        res,
      );
      expect(res.json.mock.calls[0][0].warnings.ambiguous).toEqual([
        { nodeId: 'app', target: 'edge-1:cache', candidateIds: ['cache-1', 'cache-2'] },
      ]);
    });
  });

  describe('init', () => {
    test('registers GET /dependencies and POST /:id/update-chain-preview', () => {
      containerDependenciesRouter.init();
      expect(mockRouter.use).toHaveBeenCalledWith('nocache-middleware');
      expect(mockRouter.get).toHaveBeenCalledWith('/dependencies', expect.any(Function));
      expect(mockRouter.post).toHaveBeenCalledWith(
        '/:id/update-chain-preview',
        expect.any(Function),
      );
    });
  });

  describe('GET /dependencies', () => {
    test('builds the graph from the listed containers, excluding rollback containers', () => {
      mockGetContainers.mockReturnValue([]);
      getHandler('get', '/dependencies')(createMockRequest(), createMockResponse());
      expect(mockGetContainers).toHaveBeenCalledWith({ excludeRollbackContainers: true });
    });

    test('edges match what the list handler counts when rollback containers are hidden', () => {
      const db = makeContainer({ id: 'db', name: 'db' });
      const api = makeContainer({ id: 'api', name: 'api', dependsOn: ['db'] });
      const rollback = makeContainer({ id: 'api-old', name: 'api-old', dependsOn: ['db'] });
      mockGetContainers.mockImplementation((query?: Record<string, unknown>) =>
        query?.excludeRollbackContainers === true ? [db, api] : [db, api, rollback],
      );
      const res = createMockResponse();
      getHandler('get', '/dependencies')(createMockRequest(), res);
      const payload = res.json.mock.calls[0][0];
      expect(payload.nodes.map((n: { id: string }) => n.id).sort()).toEqual(['api', 'db']);
      expect(payload.edges).toHaveLength(1);
    });

    test('returns the full resolved graph with node metadata and cycle detection', () => {
      const db = makeContainer({ id: 'db', name: 'db' });
      const api = makeContainer({ id: 'api', name: 'api', dependsOn: ['db'] });
      mockGetContainers.mockReturnValue([db, api]);

      const handler = getHandler('get', '/dependencies');
      const req = createMockRequest();
      const res = createMockResponse();
      handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      const payload = res.json.mock.calls[0][0];
      expect(payload.nodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'db', name: 'db', displayName: 'db', watcher: 'local' }),
          expect.objectContaining({ id: 'api', name: 'api', displayName: 'api' }),
        ]),
      );
      expect(payload.edges).toEqual([
        expect.objectContaining({ from: 'api', to: 'db', action: 'update', source: 'label' }),
      ]);
      expect(payload.cycles).toEqual([]);
      expect(payload.unresolved).toEqual([]);
      expect(payload.crossHostIgnored).toEqual([]);

      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/containers/dependencies',
        method: 'get',
        statusCode: '200',
        payload,
      });
      expect(contractValidation.valid).toBe(true);
      expect(contractValidation.errors).toStrictEqual([]);
    });

    test('reports an unresolved dependsOn target and a detected cycle', () => {
      const a = makeContainer({ id: 'a', name: 'a', dependsOn: ['b'] });
      const b = makeContainer({ id: 'b', name: 'b', dependsOn: ['a'] });
      const ghost = makeContainer({ id: 'ghost', name: 'ghost', dependsOn: ['missing'] });
      mockGetContainers.mockReturnValue([a, b, ghost]);

      const handler = getHandler('get', '/dependencies');
      const req = createMockRequest();
      const res = createMockResponse();
      handler(req, res);

      const payload = res.json.mock.calls[0][0];
      expect(payload.unresolved).toEqual([{ nodeId: 'ghost', missingTarget: 'missing' }]);
      expect(payload.cycles).toEqual([['a', 'b']]);
    });

    test('falls back to the node name for displayName when the container has none set', () => {
      const noDisplayName = { id: 'orphan', name: 'orphan', watcher: 'local' };
      mockGetContainers.mockReturnValue([noDisplayName]);

      const handler = getHandler('get', '/dependencies');
      const req = createMockRequest();
      const res = createMockResponse();
      handler(req, res);

      const payload = res.json.mock.calls[0][0];
      expect(payload.nodes[0]).toEqual(
        expect.objectContaining({ id: 'orphan', displayName: 'orphan' }),
      );
    });
  });

  describe('POST /:id/update-chain-preview', () => {
    test('returns 404 when the container does not exist', () => {
      mockGetContainer.mockReturnValue(undefined);
      const handler = getHandler('post', '/:id/update-chain-preview');
      const req = createMockRequest({ params: { id: 'missing' } });
      const res = createMockResponse();
      handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
    });

    test('returns the ordered wave list for the requested container dependency chain, excluding unrelated containers', () => {
      const db = makeContainer({ id: 'db', name: 'db' });
      const api = makeContainer({ id: 'api', name: 'api', dependsOn: ['db'] });
      const proxy = makeContainer({
        id: 'proxy',
        name: 'proxy',
        dependsOn: ['api'],
        dependsOnAction: 'restart',
      });
      const unrelated = makeContainer({ id: 'redis', name: 'redis' });
      mockGetContainer.mockReturnValue(db);
      mockGetContainers.mockReturnValue([db, api, proxy, unrelated]);

      const handler = getHandler('post', '/:id/update-chain-preview');
      const req = createMockRequest({ params: { id: 'db' } });
      const res = createMockResponse();
      handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      const payload = res.json.mock.calls[0][0];
      expect(payload.waves).toEqual([
        { index: 0, containers: [{ id: 'db', name: 'db', actionKind: 'update' }] },
        { index: 1, containers: [{ id: 'api', name: 'api', actionKind: 'update' }] },
        { index: 2, containers: [{ id: 'proxy', name: 'proxy', actionKind: 'restart' }] },
      ]);
      expect(payload.warnings).toEqual({ cycles: [], unresolved: [], ambiguous: [] });

      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/containers/{id}/update-chain-preview',
        method: 'post',
        statusCode: '200',
        payload,
      });
      expect(contractValidation.valid).toBe(true);
      expect(contractValidation.errors).toStrictEqual([]);
    });

    test('scopes the preview to the connected component when previewing from a mid-chain container', () => {
      const db = makeContainer({ id: 'db', name: 'db' });
      const api = makeContainer({ id: 'api', name: 'api', dependsOn: ['db'] });
      const unrelated = makeContainer({ id: 'redis', name: 'redis' });
      mockGetContainer.mockReturnValue(api);
      mockGetContainers.mockReturnValue([db, api, unrelated]);

      const handler = getHandler('post', '/:id/update-chain-preview');
      const req = createMockRequest({ params: { id: 'api' } });
      const res = createMockResponse();
      handler(req, res);

      const payload = res.json.mock.calls[0][0];
      const allIds = payload.waves.flatMap((wave: { containers: { id: string }[] }) =>
        wave.containers.map((c) => c.id),
      );
      expect(allIds.sort()).toEqual(['api', 'db']);
    });

    test('reports cycles and unresolved targets scoped to the chain in warnings', () => {
      const a = makeContainer({ id: 'a', name: 'a', dependsOn: ['b', 'missing'] });
      const b = makeContainer({ id: 'b', name: 'b', dependsOn: ['a'] });
      mockGetContainer.mockReturnValue(a);
      mockGetContainers.mockReturnValue([a, b]);

      const handler = getHandler('post', '/:id/update-chain-preview');
      const req = createMockRequest({ params: { id: 'a' } });
      const res = createMockResponse();
      handler(req, res);

      const payload = res.json.mock.calls[0][0];
      expect(payload.warnings.cycles).toEqual([['a', 'b']]);
      expect(payload.warnings.unresolved).toEqual([{ nodeId: 'a', missingTarget: 'missing' }]);
    });
  });
});
