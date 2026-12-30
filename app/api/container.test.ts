import { createMockResponse } from '../test/helpers.js';

const { mockRouter } = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), get: vi.fn(), post: vi.fn(), delete: vi.fn(), patch: vi.fn() },
}));
const mockGenerateImageSbom = vi.hoisted(() => vi.fn());
const mockScanImageForVulnerabilities = vi.hoisted(() => vi.fn());
const mockVerifyImageSignature = vi.hoisted(() => vi.fn());
const mockBroadcastScanStarted = vi.hoisted(() => vi.fn());
const mockBroadcastScanCompleted = vi.hoisted(() => vi.fn());
const mockEmitSecurityAlert = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockEmitSecurityScanCycleComplete = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const capturedSbomStorageRoot = vi.hoisted(() => ({ current: undefined as string | undefined }));
const mockCreateSbomStorage = vi.hoisted(() =>
  vi.fn((options: { rootDir: string }) => {
    capturedSbomStorageRoot.current = options.rootDir;
    return {
      writeDocument: vi.fn(async ({ format, document }) => ({
        key: `sbom/${'a'.repeat(64)}/${'b'.repeat(64)}/${format}.json`,
        sha256: 'b'.repeat(64),
        bytes: Buffer.byteLength(JSON.stringify(document)),
      })),
      readDocument: vi.fn(),
    };
  }),
);
const mockGetOperationsByContainerName = vi.hoisted(() => vi.fn());
const mockCreateAuthenticatedRouteRateLimitKeyGenerator = vi.hoisted(() => vi.fn(() => undefined));
const mockIsIdentityAwareRateLimitKeyingEnabled = vi.hoisted(() => vi.fn(() => false));
const { mockCreateContainerStatsCollector, capturedContainerStatsCollectorDependencies } =
  vi.hoisted(() => {
    const captured = {
      current: undefined as
        | { getContainerById: (id: string) => unknown; getWatchers: () => Record<string, unknown> }
        | undefined,
    };

    return {
      mockCreateContainerStatsCollector: vi.fn((dependencies: unknown) => {
        captured.current = dependencies as {
          getContainerById: (id: string) => unknown;
          getWatchers: () => Record<string, unknown>;
        };
        return {
          watch: vi.fn(() => vi.fn()),
          touch: vi.fn(),
          subscribe: vi.fn(() => vi.fn()),
          getLatest: vi.fn(() => undefined),
          getHistory: vi.fn(() => []),
        };
      }),
      capturedContainerStatsCollectorDependencies: captured,
    };
  });

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('express-rate-limit', () => ({ default: vi.fn(() => 'rate-limit-middleware') }));

vi.mock('../store/container', () => ({
  getContainers: vi.fn(() => []),
  getContainersForStats: vi.fn(() => []),
  getContainersRaw: vi.fn(() => []),
  getContainerCount: vi.fn(() => 0),
  getContainer: vi.fn(),
  getContainerRaw: vi.fn(),
  updateContainer: vi.fn((container) => container),
  deleteContainer: vi.fn(),
}));

vi.mock('../store/settings', () => ({ getUpdateMode: vi.fn(() => 'auto') }));

vi.mock('../store/audit', () => ({
  insertAudit: vi.fn(),
  getRecentEntries: vi.fn(() => []),
}));

vi.mock('../store/update-operation', () => ({
  listActiveOperations: vi.fn(() => []),
  getOperationsByContainerIdentity: (...args: unknown[]) =>
    mockGetOperationsByContainerName(...args),
  getOperationsByContainerId: vi.fn(() => []),
  getOperationById: vi.fn(() => undefined),
  getInProgressOperationByContainerIdentity: vi.fn(() => undefined),
  getInProgressOperationByContainerId: vi.fn(() => undefined),
  getActiveOperationByContainerIdentity: vi.fn(() => undefined),
  getActiveOperationByContainerId: vi.fn(() => undefined),
  getRecentTerminalSucceededOperationByContainerIdentity: vi.fn(() => undefined),
  hasOtherActiveOperationByContainerIdentity: vi.fn(() => false),
  toApiUpdateOperation: (op: Record<string, unknown>) => {
    const { container: _container, ...rest } = op;
    return rest;
  },
}));

vi.mock('../store/index', () => ({
  getConfiguration: vi.fn(() => ({ path: '/tmp/drydock-validated-store', file: 'dd.json' })),
}));

vi.mock('../registry', () => ({
  getState: vi.fn(() => ({
    watcher: {},
    trigger: {},
  })),
}));

vi.mock('../configuration', () => ({
  getVersion: vi.fn(() => '1.0.0'),
  getCrossHostOrderingEnabled: vi.fn(() => false),
  getCrossHostWaitTimeoutMs: vi.fn((defaultMs: number) => defaultMs),
  getRollbackDefaults: vi.fn(() => ({ auto: false, window: 300000, interval: 10000 })),
  getCosignTrustPolicyConfiguration: vi.fn(() => ({
    identityRegexp: '',
    issuerRegexp: '',
    unconfigured: 'verify',
    keysDir: '',
  })),
  getStoreConfiguration: vi.fn(() => ({ path: '/tmp/drydock-unvalidated-store' })),
  getServerConfiguration: vi.fn(() => ({
    feature: { delete: true },
  })),
  getSecurityConfiguration: vi.fn(() => ({
    enabled: false,
    scanner: undefined,
    signature: { verify: false },
    sbom: { enabled: false, formats: [] },
  })),
}));

vi.mock('./component', () => ({
  mapComponentsToList: vi.fn(() => []),
}));

vi.mock('../security/scan', () => ({
  generateImageSbom: (...args: unknown[]) => mockGenerateImageSbom(...args),
  scanImageForVulnerabilities: (...args: unknown[]) => mockScanImageForVulnerabilities(...args),
  verifyImageSignature: (...args: unknown[]) => mockVerifyImageSignature(...args),
  SECURITY_SBOM_FORMATS: ['spdx-json', 'cyclonedx-json'],
  clearDigestScanCache: vi.fn(),
  getDigestScanCacheSize: vi.fn().mockReturnValue(0),
  updateDigestScanCache: vi.fn(),
  scanImageWithDedup: async (options: { image: string; auth?: unknown }) => ({
    scanResult: await mockScanImageForVulnerabilities({ image: options.image, auth: options.auth }),
    fromCache: false,
  }),
}));

vi.mock('../security/scheduler', () => ({ getSchedulerScanIntervalMs: () => 86_400_000 }));

vi.mock('../security/runtime', () => ({
  getTrivyDatabaseStatus: vi.fn(async () => ({ updatedAt: '2026-04-01T00:00:00.000Z' })),
}));

vi.mock('../security/sbom-storage', () => ({
  createSbomStorage: mockCreateSbomStorage,
}));

vi.mock('../triggers/providers/Trigger', () => ({
  __esModule: true,
  default: {
    parseIncludeOrIncludeTriggerString: vi.fn((str) => ({ id: str })),
    doesReferenceMatchId: vi.fn(() => false),
    isRollbackContainer: vi.fn(() => false),
  },
}));

vi.mock('../log', () => ({ default: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn() })) } }));

vi.mock('../agent/manager', () => ({
  getAgent: vi.fn(),
}));

vi.mock('../event/index.js', () => ({
  emitSecurityAlert: (...args: unknown[]) => mockEmitSecurityAlert(...args),
  emitSecurityScanCycleComplete: (...args: unknown[]) => mockEmitSecurityScanCycleComplete(...args),
}));

vi.mock('../stats/collector.js', () => ({
  createContainerStatsCollector: (...args: unknown[]) => mockCreateContainerStatsCollector(...args),
}));

vi.mock('./rate-limit-key.js', () => ({
  createAuthenticatedRouteRateLimitKeyGenerator: mockCreateAuthenticatedRouteRateLimitKeyGenerator,
  isIdentityAwareRateLimitKeyingEnabled: mockIsIdentityAwareRateLimitKeyingEnabled,
}));

vi.mock('./sse', () => ({
  broadcastScanStarted: (...args: unknown[]) => mockBroadcastScanStarted(...args),
  broadcastScanCompleted: (...args: unknown[]) => mockBroadcastScanCompleted(...args),
}));

import rateLimit from 'express-rate-limit';
import { getAgent } from '../agent/manager.js';
import { getSecurityConfiguration, getServerConfiguration } from '../configuration/index.js';
import * as registry from '../registry/index.js';
import * as auditStore from '../store/audit.js';
import * as storeContainer from '../store/container.js';
import Trigger from '../triggers/providers/Trigger.js';
import { mapComponentsToList } from './component.js';
import { createCrudHandlers } from './container/crud.js';
import * as containerRouter from './container.js';
import { validateOpenApiJsonResponse } from './openapi-contract.js';

function createResponse() {
  return createMockResponse();
}

function getHandler(method, path) {
  containerRouter.init();
  const call = mockRouter[method].mock.calls.find((c) => c[0] === path);
  return call[call.length - 1];
}

/** Helper: invoke deleteContainer with a given container id and return the response mock */
async function callDeleteContainer(id = 'c1') {
  const res = createResponse();
  await containerRouter.deleteContainer({ params: { id } }, res);
  return res;
}

/** Helper: set up a remote container with a mock agent and call deleteContainer */
async function callDeleteRemoteContainer(agentSetup) {
  storeContainer.getContainer.mockReturnValue({ id: 'c1', agent: 'remote' });
  if (agentSetup) {
    getAgent.mockReturnValue({ isConnected: true, ...agentSetup });
  } else {
    getAgent.mockReturnValue(undefined);
  }
  return callDeleteContainer();
}

/** Helper: invoke the runTrigger handler (3-segment route) */
async function callRunTrigger(params) {
  const handler = getHandler('post', '/:id/triggers/:triggerType/:triggerName');
  const res = createResponse();
  await handler({ params }, res);
  return res;
}

/** Helper: invoke patchContainerUpdatePolicy handler */
function callUpdatePolicy(container, body) {
  storeContainer.getContainer.mockReturnValue(container);
  containerRouter.init();
  const route = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id/update-policy');
  const handler = route[1];
  const res = createResponse();
  handler({ params: { id: container?.id ?? 'missing' }, body }, res);
  return res;
}

/** Helper: invoke watchContainer handler */
async function callWatchContainer(id = 'c1') {
  const handler = getHandler('post', '/:id/watch');
  const res = createResponse();
  await handler({ params: { id } }, res);
  return res;
}

/** Helper: invoke the scanAll handler */
async function callScanAll(body) {
  const handler = getHandler('post', '/scan-all');
  const res = createResponse();
  const req = { body, on: vi.fn() };
  await handler(req, res);
  return { req, res };
}

/** Helper: set up trigger filter test scenario */
async function callGetContainerTriggers(container, triggers) {
  storeContainer.getContainer.mockReturnValue(container);
  mapComponentsToList.mockReturnValue(triggers);
  const res = createResponse();
  await containerRouter.getContainerTriggers({ params: { id: container.id } }, res);
  return res;
}

/** Extract the triggers array from a response json call */
function getTriggersFromResponse(res) {
  const payload = res.json.mock.calls[0][0];
  return payload.data;
}

/** Get the updatePolicy from the first updateContainer call */
function getUpdatedPolicy() {
  return storeContainer.updateContainer.mock.calls[0][0].updatePolicy;
}

async function waitForBulkScanCycleComplete() {
  await vi.waitFor(() => {
    expect(mockEmitSecurityScanCycleComplete).toHaveBeenCalled();
  });
}

describe('Container Router', () => {
  test('uses the validated store path for SBOM storage', () => {
    expect(capturedSbomStorageRoot.current).toBe('/tmp/drydock-validated-store');
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    mockIsIdentityAwareRateLimitKeyingEnabled.mockReturnValue(false);
    mockCreateAuthenticatedRouteRateLimitKeyGenerator.mockReturnValue(undefined);
    mockGenerateImageSbom.mockResolvedValue({
      generator: 'trivy',
      image: 'registry.example.com/test/app:1.2.3',
      generatedAt: '2026-02-15T12:00:00.000Z',
      status: 'generated',
      formats: ['spdx-json'],
      documents: {
        'spdx-json': { SPDXID: 'SPDXRef-DOCUMENT' },
      },
    });
  });

  describe('init', () => {
    test('should register all routes', () => {
      const router = containerRouter.init();
      expect(router.use).toHaveBeenCalledWith('nocache-middleware');
      expect(router.get).toHaveBeenCalledWith('/', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/summary', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/recent-status', expect.any(Function));
      expect(router.post).toHaveBeenCalledWith('/watch', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/:id', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/:id/release-notes', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/stats', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/:id/stats', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/:id/stats/stream', expect.any(Function));
      expect(router.delete).toHaveBeenCalledWith(
        '/:id',
        expect.any(Function),
        expect.any(Function),
      );
      expect(router.get).toHaveBeenCalledWith('/:id/triggers', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/:id/effective-policy', expect.any(Function));
      expect(router.post).toHaveBeenCalledWith(
        '/:id/triggers/:triggerType/:triggerName',
        'rate-limit-middleware',
        expect.any(Function),
      );
      expect(router.post).toHaveBeenCalledWith(
        '/:id/triggers/:triggerType/:triggerName/:triggerAgent',
        'rate-limit-middleware',
        expect.any(Function),
      );
      expect(router.patch).toHaveBeenCalledWith('/:id/update-policy', expect.any(Function));
      expect(router.post).toHaveBeenCalledWith('/:id/watch', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/:id/vulnerabilities', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/:id/sbom', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/:id/update-operations', expect.any(Function));
      expect(router.post).toHaveBeenCalledWith(
        '/:id/env/reveal',
        'rate-limit-middleware',
        expect.any(Function),
      );
      expect(router.post).toHaveBeenCalledWith(
        '/:id/scan',
        'rate-limit-middleware',
        expect.any(Function),
      );
      expect(router.get).toHaveBeenCalledWith('/:id/logs', expect.any(Function));
    });

    test('registers legacy aggregate stats compatibility route before id routes', async () => {
      const handler = getHandler('get', '/stats');
      const res = createResponse();

      await handler({} as any, res);

      expect(res.status).toHaveBeenCalledWith(410);
      expect(res.json).toHaveBeenCalledWith({
        error:
          'GET /api/v1/containers/stats has been removed. Use GET /api/v1/stats/summary for aggregate stats or GET /api/v1/containers/:id/stats for per-container stats.',
        migration: {
          aggregate: '/api/v1/stats/summary',
          container: '/api/v1/containers/:id/stats',
        },
        code: 'gone',
      });
    });

    test('should require destructive confirmation header on delete route', () => {
      containerRouter.init();
      const deleteRoute = mockRouter.delete.mock.calls.find((c) => c[0] === '/:id');
      const confirmationMiddleware = deleteRoute?.[1];

      const req = { headers: {} };
      const res = createResponse();
      const next = vi.fn();
      confirmationMiddleware(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(428);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Confirmation required: X-DD-Confirm-Action=container-delete',
        code: 'precondition-required',
      });
    });

    test('should disable xForwardedForHeader validation on scan rate-limiter', () => {
      containerRouter.init();
      const rateLimitOptions = rateLimit.mock.calls[0][0];
      expect(rateLimitOptions.validate).toEqual({ xForwardedForHeader: false });
    });

    test.each([
      ['bulk scan', 0, { max: 1, message: 'Bulk scan rate limit exceeded. Max 1 per 60 seconds.' }],
      ['single container scan', 3, { max: 30 }],
    ])('should rate limit the %s endpoint', (_label, index, limit) => {
      containerRouter.init();
      expect(rateLimit.mock.calls[index][0]).toEqual({
        windowMs: 60_000,
        standardHeaders: true,
        legacyHeaders: false,
        validate: { xForwardedForHeader: false },
        handler: expect.any(Function),
        ...limit,
      });
    });

    test('should cap manual trigger runs per caller', () => {
      containerRouter.init();
      expect(rateLimit.mock.calls[1][0]).toEqual(
        expect.objectContaining({ windowMs: 60_000, max: 60 }),
      );
    });

    test('should enforce strict rate limit on env reveal endpoint', () => {
      containerRouter.init();
      const envRevealRateLimitOptions = rateLimit.mock.calls[2][0];
      expect(envRevealRateLimitOptions).toEqual(
        expect.objectContaining({
          windowMs: 60_000,
          max: 10,
          standardHeaders: true,
          legacyHeaders: false,
          validate: { xForwardedForHeader: false },
        }),
      );
    });

    test('should include identity-aware key generator in env reveal and scan rate limiters when enabled', () => {
      const keyGenerator = vi.fn(() => 'session:test');
      mockIsIdentityAwareRateLimitKeyingEnabled.mockReturnValue(true);
      mockCreateAuthenticatedRouteRateLimitKeyGenerator.mockReturnValue(keyGenerator);

      containerRouter.init();

      for (const call of rateLimit.mock.calls.slice(1)) {
        expect(call[0]).toEqual(
          expect.objectContaining({
            keyGenerator,
          }),
        );
      }
    });

    test('should wire stats collector dependencies to store and registry state', () => {
      expect(capturedContainerStatsCollectorDependencies.current).toBeDefined();
      const dependencies = capturedContainerStatsCollectorDependencies.current!;
      const container = { id: 'container-1' };

      storeContainer.getContainer.mockReturnValue(container as any);
      expect(dependencies.getContainerById('container-1')).toBe(container);

      registry.getState.mockReturnValue({
        watcher: undefined,
        trigger: {},
      } as any);
      expect(dependencies.getWatchers()).toEqual({});

      const watchers = { 'docker.local': {} };
      registry.getState.mockReturnValue({ watcher: watchers, trigger: {} } as any);
      expect(dependencies.getWatchers()).toBe(watchers);
    });
  });

  describe('getContainers', () => {
    const visibleContainersStoreQuery = (query: Record<string, unknown> = {}) => ({
      excludeRollbackContainers: true,
      ...query,
    });
    const defaultStorePagination = (limit: number, offset: number) => ({
      limit,
      offset,
      sort: expect.any(Function),
    });

    function expectDefaultStoreSortBehavior() {
      const pagination = storeContainer.getContainers.mock.calls.at(-1)?.[1];
      expect(pagination?.sort?.([{ name: 'zulu' }, { name: 'alpha' }] as any)).toEqual([
        { name: 'alpha' },
        { name: 'zulu' },
      ]);
    }

    test('should return containers from store', () => {
      storeContainer.getContainers.mockReturnValue([{ id: 'c1' }]);
      const handler = getHandler('get', '/');
      const res = createResponse();
      handler({ query: {} }, res);

      expect(storeContainer.getContainers).toHaveBeenCalledWith(
        visibleContainersStoreQuery(),
        defaultStorePagination(0, 0),
      );
      expectDefaultStoreSortBehavior();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [expect.objectContaining({ id: 'c1' })],
        total: 1,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
    });

    test('should tolerate non-object query payloads', () => {
      storeContainer.getContainers.mockReturnValue([{ id: 'c1' }]);
      const handler = getHandler('get', '/');
      const res = createResponse();
      handler({ query: '' }, res);

      expect(storeContainer.getContainers).toHaveBeenCalledWith(
        visibleContainersStoreQuery(),
        defaultStorePagination(0, 0),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [expect.objectContaining({ id: 'c1' })],
        total: 1,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
    });

    test('should exclude vulnerability arrays from list payload by default', () => {
      storeContainer.getContainers.mockReturnValue([
        {
          id: 'c1',
          security: {
            scan: {
              scanner: 'trivy',
              image: 'docker.io/library/nginx:1.0.0',
              scannedAt: '2026-02-01T00:00:00.000Z',
              status: 'blocked',
              blockSeverities: ['HIGH'],
              blockingCount: 1,
              summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 0 },
              vulnerabilities: [{ id: 'CVE-1', severity: 'HIGH' }],
            },
            updateScan: {
              scanner: 'trivy',
              image: 'docker.io/library/nginx:1.0.1',
              scannedAt: '2026-02-01T00:10:00.000Z',
              status: 'passed',
              blockSeverities: ['HIGH'],
              blockingCount: 0,
              summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
              vulnerabilities: [{ id: 'CVE-2', severity: 'LOW' }],
            },
          },
        },
      ]);

      const handler = getHandler('get', '/');
      const res = createResponse();
      handler({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            id: 'c1',
            security: expect.objectContaining({
              scan: expect.objectContaining({ vulnerabilities: [] }),
              updateScan: expect.objectContaining({ vulnerabilities: [] }),
            }),
          }),
        ],
        total: 1,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
    });

    test('should keep vulnerability arrays when includeVulnerabilities=true', () => {
      const container = {
        id: 'c1',
        security: {
          scan: {
            scanner: 'trivy',
            image: 'docker.io/library/nginx:1.0.0',
            scannedAt: '2026-02-01T00:00:00.000Z',
            status: 'blocked',
            blockSeverities: ['HIGH'],
            blockingCount: 1,
            summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 0 },
            vulnerabilities: [{ id: 'CVE-1', severity: 'HIGH' }],
          },
        },
      };
      storeContainer.getContainers.mockReturnValue([container]);

      const handler = getHandler('get', '/');
      const res = createResponse();
      handler({ query: { includeVulnerabilities: 'true' } }, res);

      expect(storeContainer.getContainers).toHaveBeenCalledWith(
        visibleContainersStoreQuery(),
        defaultStorePagination(0, 0),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            id: 'c1',
            security: expect.objectContaining({
              scan: expect.objectContaining({
                vulnerabilities: [{ id: 'CVE-1', severity: 'HIGH' }],
              }),
            }),
          }),
        ],
        total: 1,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
    });

    test('should preserve missing scan/updateScan fields when vulnerability arrays are stripped', () => {
      storeContainer.getContainers.mockReturnValue([
        {
          id: 'c1',
          security: {},
        },
      ]);

      const handler = getHandler('get', '/');
      const res = createResponse();
      handler({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            id: 'c1',
            security: expect.objectContaining({
              scan: undefined,
              updateScan: undefined,
            }),
          }),
        ],
        total: 1,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
    });

    test('should apply limit and offset pagination and ignore control params in store query', () => {
      const containers = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }];
      storeContainer.getContainerCount.mockReturnValue(containers.length);
      storeContainer.getContainers.mockImplementation((_query, pagination) => {
        if (!pagination) {
          return containers;
        }
        const { limit, offset } = pagination;
        if (limit === 0) {
          return containers.slice(offset);
        }
        return containers.slice(offset, offset + limit);
      });

      const handler = getHandler('get', '/');
      const res = createResponse();
      handler(
        {
          query: {
            watcher: 'docker',
            includeVulnerabilities: 'false',
            limit: '1',
            offset: '1',
          },
        },
        res,
      );

      expect(storeContainer.getContainers).toHaveBeenCalledWith(
        visibleContainersStoreQuery({ watcher: 'docker' }),
        defaultStorePagination(1, 1),
      );
      expect(storeContainer.getContainerCount).toHaveBeenCalledWith(
        visibleContainersStoreQuery({ watcher: 'docker' }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [expect.objectContaining({ id: 'c2' })],
        total: 3,
        limit: 1,
        offset: 1,
        hasMore: true,
        _links: {
          self: '/api/v1/containers?watcher=docker&includeVulnerabilities=false&limit=1&offset=1',
          next: '/api/v1/containers?watcher=docker&includeVulnerabilities=false&limit=1&offset=2',
        },
      });
    });

    test('should apply offset when limit is zero', () => {
      const containers = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }];
      storeContainer.getContainerCount.mockReturnValue(containers.length);
      storeContainer.getContainers.mockImplementation((_query, pagination) => {
        if (!pagination) {
          return containers;
        }
        const { limit, offset } = pagination;
        if (limit === 0) {
          return containers.slice(offset);
        }
        return containers.slice(offset, offset + limit);
      });

      const handler = getHandler('get', '/');
      const res = createResponse();
      handler(
        {
          query: {
            watcher: 'docker',
            limit: '0',
            offset: '2',
          },
        },
        res,
      );

      expect(storeContainer.getContainers).toHaveBeenCalledWith(
        visibleContainersStoreQuery({ watcher: 'docker' }),
        defaultStorePagination(0, 2),
      );
      expect(storeContainer.getContainerCount).toHaveBeenCalledWith(
        visibleContainersStoreQuery({ watcher: 'docker' }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [expect.objectContaining({ id: 'c3' }), expect.objectContaining({ id: 'c4' })],
        total: 4,
        limit: 0,
        offset: 2,
        hasMore: false,
      });
    });

    test('should redact container runtime environment variable values', () => {
      const container = {
        id: 'c1',
        details: {
          ports: ['8080:8080'],
          volumes: ['/tmp:/tmp'],
          env: [
            { key: 'DB_PASSWORD', value: 'super-secret-password' },
            { key: 'API_TOKEN', value: 'abcdef' },
          ],
        },
      };
      storeContainer.getContainers.mockReturnValue([container]);

      const handler = getHandler('get', '/');
      const res = createResponse();
      handler({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            id: 'c1',
            details: {
              ports: ['8080:8080'],
              volumes: ['/tmp:/tmp'],
              env: [
                { key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true },
                { key: 'API_TOKEN', value: '[REDACTED]', sensitive: true },
              ],
            },
          }),
        ],
        total: 1,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
      expect(container.details.env[0].value).toBe('super-secret-password');
    });
  });

  describe('getContainerSummary', () => {
    test('should return lightweight sidebar badge summary without vulnerability arrays', () => {
      storeContainer.getContainersForStats.mockReturnValue([
        {
          id: 'c1',
          status: 'running',
          security: {
            scan: {
              summary: { critical: 1, high: 0 },
              vulnerabilities: [{ id: 'CVE-2026-0001' }],
            },
          },
        },
        {
          id: 'c2',
          status: 'exited',
          security: {
            scan: {
              summary: { critical: 0, high: 2 },
              vulnerabilities: [{ id: 'CVE-2026-0002' }],
            },
          },
        },
        {
          id: 'c3',
          status: 'paused',
          security: {
            scan: {
              summary: { critical: 0, high: 0 },
              vulnerabilities: [{ id: 'CVE-2026-0003' }],
            },
          },
        },
      ]);

      const handler = getHandler('get', '/summary');
      const res = createResponse();
      handler({ query: {} }, res);

      expect(storeContainer.getContainersForStats).toHaveBeenCalledWith({});
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        containers: {
          total: 3,
          running: 1,
          stopped: 2,
          updatesAvailable: 0,
        },
        security: {
          issues: 2,
        },
        hotUpdates: 0,
        matureUpdates: 0,
      });
      expect(res.json.mock.calls[0][0]).not.toHaveProperty('vulnerabilities');
    });

    test('should treat missing status and missing scan summary as zero values', () => {
      storeContainer.getContainersForStats.mockReturnValue([
        {
          id: 'c1',
        },
        {
          id: 'c2',
          status: 'running',
          security: {
            scan: {
              summary: { critical: 0, high: 1 },
            },
          },
        },
      ]);

      const handler = getHandler('get', '/summary');
      const res = createResponse();
      handler({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        containers: {
          total: 2,
          running: 1,
          stopped: 1,
          updatesAvailable: 0,
        },
        security: {
          issues: 1,
        },
        hotUpdates: 0,
        matureUpdates: 0,
      });
    });
  });

  describe('getContainerRecentStatus', () => {
    test('should return the latest status per container using recent audit entries', () => {
      auditStore.getRecentEntries.mockReturnValue([
        {
          containerName: 'api',
          containerIdentityKey: 'edge-a::docker-prod::api',
          action: 'update-failed',
        },
        {
          containerName: 'api',
          containerIdentityKey: 'edge-a::docker-prod::api',
          action: 'update-applied',
        },
        {
          containerName: 'worker',
          containerIdentityKey: 'edge-b::docker-prod::worker',
          action: 'update-applied',
        },
        {
          containerName: 'cache',
          containerIdentityKey: '::local::cache',
          action: 'update-available',
        },
        { containerName: 'ignore-me', action: 'container-update' },
      ]);

      const handler = getHandler('get', '/recent-status');
      const res = createResponse();
      handler({ query: {} }, res);

      expect(auditStore.getRecentEntries).toHaveBeenCalledWith(100);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        statuses: {
          api: 'failed',
          cache: 'pending',
          worker: 'updated',
        },
        statusesByIdentity: {
          '::local::cache': 'pending',
          'edge-a::docker-prod::api': 'failed',
          'edge-b::docker-prod::worker': 'updated',
        },
      });
      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/containers/recent-status',
        method: 'get',
        statusCode: '200',
        payload: res.json.mock.calls[0][0],
      });
      expect(contractValidation.valid).toBe(true);
      expect(contractValidation.errors).toStrictEqual([]);
    });

    test('should ignore invalid entries and empty container names', () => {
      auditStore.getRecentEntries.mockReturnValue([
        null,
        { action: 'update-failed' },
        { containerName: ' ', action: 'update-failed' },
        { containerName: 'trim-me', action: 'update-applied' },
        {
          containerName: 'duplicate-name',
          containerIdentityKey: 'edge-a::docker-a::duplicate-name',
          action: 'update-failed',
        },
        {
          containerName: 'duplicate-name',
          containerIdentityKey: 'edge-b::docker-b::duplicate-name',
          action: 'update-applied',
        },
      ]);

      const handler = getHandler('get', '/recent-status');
      const res = createResponse();
      handler({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        statuses: {
          'duplicate-name': 'failed',
          'trim-me': 'updated',
        },
        statusesByIdentity: {
          'edge-a::docker-a::duplicate-name': 'failed',
          'edge-b::docker-b::duplicate-name': 'updated',
        },
      });
    });

    test('should trim whitespace around container identity keys', () => {
      auditStore.getRecentEntries.mockReturnValue([
        {
          containerName: 'api',
          containerIdentityKey: '  edge-a::docker-prod::api \n',
          action: 'update-failed',
        },
      ]);

      const handler = getHandler('get', '/recent-status');
      const res = createResponse();
      handler({ query: {} }, res);

      expect(res.json).toHaveBeenCalledWith({
        statuses: { api: 'failed' },
        statusesByIdentity: { 'edge-a::docker-prod::api': 'failed' },
      });
    });

    test('should return empty statuses when recent entries is not an array', () => {
      auditStore.getRecentEntries.mockReturnValue(undefined);

      const handler = getHandler('get', '/recent-status');
      const res = createResponse();
      handler({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ statuses: {}, statusesByIdentity: {} });
    });
  });

  describe('getContainersFromStore', () => {
    test('should delegate to store getContainers', () => {
      storeContainer.getContainers.mockReturnValue([{ id: 'c1' }]);
      const result = containerRouter.getContainersFromStore({ watcher: 'docker' });
      expect(storeContainer.getContainers).toHaveBeenCalledWith({ watcher: 'docker' });
      expect(result).toEqual([{ id: 'c1' }]);
    });

    test('should pass pagination options when provided', () => {
      storeContainer.getContainers.mockReturnValue([{ id: 'c1' }]);
      const result = containerRouter.getContainersFromStore(
        { watcher: 'docker' },
        { limit: 10, offset: 20 },
      );
      expect(storeContainer.getContainers).toHaveBeenCalledWith(
        { watcher: 'docker' },
        { limit: 10, offset: 20 },
      );
      expect(result).toEqual([{ id: 'c1' }]);
    });

    test('should translate an API sort mode into a store sort callback', () => {
      storeContainer.getContainers.mockReturnValue([{ id: 'c2', name: 'beta' }]);

      containerRouter.getContainersFromStore(
        { watcher: 'docker' },
        { limit: 1, offset: 0, sort: '-name' },
      );

      const storePagination = storeContainer.getContainers.mock.calls[0][1];
      expect(storePagination).toEqual({
        limit: 1,
        offset: 0,
        sort: expect.any(Function),
      });
      expect(
        storePagination.sort([
          { id: 'c1', name: 'alpha' },
          { id: 'c2', name: 'beta' },
        ]),
      ).toEqual([
        { id: 'c2', name: 'beta' },
        { id: 'c1', name: 'alpha' },
      ]);
    });
  });

  describe('getContainerCountFromStore', () => {
    test('should delegate to store getContainerCount', () => {
      storeContainer.getContainerCount.mockReturnValue(7);
      const result = containerRouter.getContainerCountFromStore({ watcher: 'docker' });
      expect(storeContainer.getContainerCount).toHaveBeenCalledWith({ watcher: 'docker' });
      expect(result).toBe(7);
    });
  });

  describe('getContainer', () => {
    test('should return container when found', () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1', name: 'test' });
      const handler = getHandler('get', '/:id');
      const res = createResponse();
      handler({ params: { id: 'c1' } }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1', name: 'test' }));
      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/containers/{id}',
        method: 'get',
        statusCode: '200',
        payload: res.json.mock.calls[0][0],
      });
      expect(contractValidation.valid).toBe(true);
      expect(contractValidation.errors).toStrictEqual([]);
    });

    test('should redact runtime environment variable values when container is found', () => {
      const container = {
        id: 'c1',
        name: 'test',
        details: {
          ports: ['8080:8080'],
          volumes: ['/tmp:/tmp'],
          env: [{ key: 'AWS_SECRET_ACCESS_KEY', value: 'top-secret' }],
        },
      };
      storeContainer.getContainer.mockReturnValue(container);
      const handler = getHandler('get', '/:id');
      const res = createResponse();
      handler({ params: { id: 'c1' } }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'c1',
          name: 'test',
          details: {
            ports: ['8080:8080'],
            volumes: ['/tmp:/tmp'],
            env: [{ key: 'AWS_SECRET_ACCESS_KEY', value: '[REDACTED]', sensitive: true }],
          },
        }),
      );
      expect(container.details.env[0].value).toBe('top-secret');
    });

    test('should return 404 when container not found', () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id');
      const res = createResponse();
      handler({ params: { id: 'missing' } }, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should use first id when route param id is an array', () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id');
      const res = createResponse();
      handler({ params: { id: ['c1', 'ignored'] } }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('c1');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should default id to empty string when route param id array is empty', () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id');
      const res = createResponse();
      handler({ params: { id: [] } }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should default id to empty string when route param id is missing', () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id');
      const res = createResponse();
      handler({ params: {} }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('');
      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('getContainerUpdateOperations', () => {
    test('should return 404 when container not found', () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id/update-operations');
      const res = createResponse();
      handler({ params: { id: 'missing' } }, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(mockGetOperationsByContainerName).not.toHaveBeenCalled();
    });

    test('should return operations for container name', () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1', name: 'nginx' });
      const operations = [
        {
          id: 'op-1',
          status: 'rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'health_gate_failed',
          updatedAt: '2026-02-28T10:00:00.000Z',
        },
        {
          id: 'op-2',
          status: 'succeeded',
          phase: 'succeeded',
          updatedAt: '2026-02-28T09:00:00.000Z',
        },
      ];
      mockGetOperationsByContainerName.mockReturnValue(operations);

      const handler = getHandler('get', '/:id/update-operations');
      const res = createResponse();
      handler({ params: { id: 'c1' } }, res);

      // No identityKey on the container fixture, so the identity-scoped lookup
      // is called with undefined; the legacy rows still merge in since none
      // of them carry a containerId field.
      expect(mockGetOperationsByContainerName).toHaveBeenCalledWith(undefined);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: operations,
        total: operations.length,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
    });

    test('should apply limit and offset pagination to update operations', () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1', name: 'nginx' });
      const operations = [{ id: 'op-1' }, { id: 'op-2' }, { id: 'op-3' }];
      mockGetOperationsByContainerName.mockReturnValue(operations);

      const handler = getHandler('get', '/:id/update-operations');
      const res = createResponse();
      handler(
        {
          params: { id: 'c1' },
          query: { limit: '1', offset: '1' },
        },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [{ id: 'op-2' }],
        total: 3,
        limit: 1,
        offset: 1,
        hasMore: true,
        _links: {
          self: '/api/v1/containers/c1/update-operations?limit=1&offset=1',
          next: '/api/v1/containers/c1/update-operations?limit=1&offset=2',
        },
      });
    });
  });

  describe('getContainerVulnerabilities', () => {
    test('should return 404 when container not found', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id/vulnerabilities');
      const res = createResponse();
      handler({ params: { id: 'missing' } }, res);
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should return empty payload when container has no scan result', async () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      const handler = getHandler('get', '/:id/vulnerabilities');
      const res = createResponse();
      handler({ params: { id: 'c1' } }, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        scanner: undefined,
        scannedAt: undefined,
        status: 'not-scanned',
        blockSeverities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
        vulnerabilities: [],
      });
    });

    test('should return scan payload when available', async () => {
      const scan = {
        scanner: 'trivy',
        status: 'blocked',
        blockingCount: 2,
        vulnerabilities: [{ id: 'CVE-123', severity: 'HIGH' }],
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        security: { scan },
      });
      const handler = getHandler('get', '/:id/vulnerabilities');
      const res = createResponse();
      handler({ params: { id: 'c1' } }, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(scan);
    });

    test('should use first id when vulnerabilities route param id is an array', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id/vulnerabilities');
      const res = createResponse();
      handler({ params: { id: ['c1', 'ignored'] } }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('c1');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should default vulnerability id to empty string when route param id array is empty', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id/vulnerabilities');
      const res = createResponse();
      handler({ params: { id: [] } }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should default vulnerability id to empty string when route param id is missing', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id/vulnerabilities');
      const res = createResponse();
      handler({ params: {} }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('');
      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('getContainerSbom', () => {
    beforeEach(() => {
      // SBOM endpoint requires enabled scanner; individual tests override as needed.
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });
    });

    afterEach(() => {
      getSecurityConfiguration.mockReturnValue({
        enabled: false,
        scanner: undefined,
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });
    });

    test('should return 503 when security scanner is disabled', async () => {
      getSecurityConfiguration.mockReturnValue({
        enabled: false,
        scanner: undefined,
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: {} }, res);
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scanner is not configured',
        code: 'service-unavailable',
      });
    });

    test('should return 404 when container not found', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'missing' }, query: {} }, res);
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should return 400 for unsupported sbom format', async () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: { format: 'foo' } }, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('Unsupported SBOM format'),
        code: 'bad-request',
      });
    });

    test('should return existing sbom document when available in container security state', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        security: {
          sbom: {
            generator: 'trivy',
            image: 'registry.example.com/test/app:1.2.3',
            generatedAt: '2026-02-15T12:00:00.000Z',
            status: 'generated',
            formats: ['spdx-json'],
            documents: {
              'spdx-json': { SPDXID: 'SPDXRef-DOCUMENT' },
            },
          },
        },
      });
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: {} }, res);
      expect(mockGenerateImageSbom).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        generator: 'trivy',
        image: 'registry.example.com/test/app:1.2.3',
        generatedAt: '2026-02-15T12:00:00.000Z',
        format: 'spdx-json',
        document: { SPDXID: 'SPDXRef-DOCUMENT' },
        error: undefined,
      });
    });

    test('should generate sbom when existing sbom is generated but lacks requested format', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
        },
        security: {
          sbom: {
            generator: 'trivy',
            image: 'my-registry/test/app:1.2.3',
            generatedAt: '2026-02-15T12:00:00.000Z',
            status: 'generated',
            formats: ['spdx-json'],
            documents: {
              'spdx-json': { SPDXID: 'SPDXRef-DOCUMENT' },
            },
          },
        },
      });
      mockGenerateImageSbom.mockResolvedValue({
        generator: 'trivy',
        image: 'my-registry/test/app:1.2.3',
        generatedAt: '2026-02-15T12:00:00.000Z',
        status: 'generated',
        formats: ['cyclonedx-json'],
        documents: {
          'cyclonedx-json': { bomFormat: 'CycloneDX' },
        },
      });
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: { format: 'cyclonedx-json' } }, res);
      expect(mockGenerateImageSbom).toHaveBeenCalledWith(
        expect.objectContaining({ formats: ['cyclonedx-json'] }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        generator: 'trivy',
        image: 'my-registry/test/app:1.2.3',
        generatedAt: '2026-02-15T12:00:00.000Z',
        format: 'cyclonedx-json',
        document: { bomFormat: 'CycloneDX' },
        error: undefined,
      });
    });

    test('should generate and persist sbom when not cached', async () => {
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: {},
        registry: {
          hub: {
            getImageFullName: vi.fn(() => 'my-registry.example/test/app:1.2.3'),
            getAuthPull: vi.fn(async () => ({ username: 'user', password: 'token' })),
            match: vi.fn(() => true),
          },
        },
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry.example' },
          name: 'test/app',
          tag: { value: '1.2.3' },
        },
        security: {},
      });
      storeContainer.getContainerRaw.mockImplementation(() => storeContainer.getContainer());
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: { format: 'spdx-json' } }, res);
      expect(mockGenerateImageSbom).toHaveBeenCalledWith(
        expect.objectContaining({
          image: 'my-registry.example/test/app:1.2.3',
          auth: { username: 'user', password: 'token' },
          formats: ['spdx-json'],
        }),
      );
      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            sbom: expect.objectContaining({
              status: 'generated',
            }),
          }),
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should return 500 when generated sbom is invalid', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
        },
      });
      mockGenerateImageSbom.mockResolvedValue({
        generator: 'trivy',
        image: 'my-registry/test/app:1.2.3',
        generatedAt: '2026-02-15T12:00:00.000Z',
        status: 'error',
        formats: ['spdx-json'],
        documents: {},
        error: 'scanner unavailable',
      });
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: {} }, res);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Error generating SBOM',
        code: 'internal-error',
      });
    });

    test('should fallback to composed image name when registry helper is missing', async () => {
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: {},
        registry: {},
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'fallback-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
        },
      });
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: {} }, res);
      expect(mockGenerateImageSbom).toHaveBeenCalledWith(
        expect.objectContaining({
          image: 'fallback-registry/test/app:1.2.3',
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should continue sbom generation when registry auth lookup throws', async () => {
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: {},
        registry: {
          hub: {
            getAuthPull: vi.fn(async () => {
              throw new Error('auth lookup failed');
            }),
          },
        },
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'fallback-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
        },
      });
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: {} }, res);
      expect(mockGenerateImageSbom).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: undefined,
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should return 500 when sbom result is generated but document is missing for requested format', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
        },
      });
      mockGenerateImageSbom.mockResolvedValue({
        generator: 'trivy',
        image: 'my-registry/test/app:1.2.3',
        generatedAt: '2026-02-15T12:00:00.000Z',
        status: 'generated',
        formats: ['spdx-json'],
        documents: {},
      });
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: {} }, res);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('Error generating SBOM'),
        code: 'internal-error',
      });
    });

    test('should return 500 when sbom generation throws', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
        },
      });
      mockGenerateImageSbom.mockRejectedValue(new Error('generator crashed'));
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: {} }, res);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Error generating SBOM',
        code: 'internal-error',
      });
    });

    test('should return 500 when sbom generation throws a non-error value', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
        },
      });
      mockGenerateImageSbom.mockRejectedValue(null);
      const handler = getHandler('get', '/:id/sbom');
      const res = createResponse();
      await handler({ params: { id: 'c1' }, query: {} }, res);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Error generating SBOM',
        code: 'internal-error',
      });
    });
  });

  describe('revealContainerEnv', () => {
    async function callRevealContainerEnv(id = 'c1') {
      const handler = getHandler('post', '/:id/env/reveal');
      const res = createResponse();
      await handler({ params: { id }, principal: { kind: 'session', username: 'scott' } }, res);
      return res;
    }

    test('should return live env vars read from the docker watcher', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'test-container',
        watcher: 'local',
        image: { name: 'nginx' },
        details: { ports: [], volumes: [], env: [{ key: 'DB_PASSWORD', value: '[REDACTED]' }] },
      });
      registry.getState.mockReturnValue({
        watcher: {
          'docker.local': {
            dockerApi: {
              getContainer: vi.fn(() => ({
                inspect: async () => ({
                  Config: { Env: ['DB_PASSWORD=super-secret', 'PATH=/usr/local/bin'] },
                }),
              })),
            },
          },
        },
        trigger: {},
      } as any);

      const res = await callRevealContainerEnv();

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        env: [
          { key: 'DB_PASSWORD', value: 'super-secret', sensitive: true },
          { key: 'PATH', value: '/usr/local/bin', sensitive: false },
        ],
      });
    });

    test('should refuse an anonymous caller without touching docker', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'test-container',
        watcher: 'local',
        image: { name: 'nginx' },
        details: { ports: [], volumes: [], env: [] },
      });
      const getContainer = vi.fn();
      registry.getState.mockReturnValue({
        watcher: { 'docker.local': { dockerApi: { getContainer } } },
        trigger: {},
      } as any);
      const handler = getHandler('post', '/:id/env/reveal');
      const res = createResponse();

      await handler(
        { params: { id: 'c1' }, principal: { kind: 'anonymous', username: 'anonymous' } },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(getContainer).not.toHaveBeenCalled();
    });

    test('should return 404 when container is not found', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);

      const res = await callRevealContainerEnv('nonexistent');

      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('createCrudHandlers', () => {
    test('revealContainerEnv should return 501 when raw-env dependencies are unavailable', async () => {
      const handlers = createCrudHandlers({
        storeApi: {
          getContainersFromStore: vi.fn(() => []),
          getContainerCountFromStore: vi.fn(() => 0),
          storeContainer: {
            getContainer: vi.fn(),
            deleteContainer: vi.fn(),
          },
          updateOperationStore: {
            getOperationsByContainerIdentity: vi.fn(() => []),
            getOperationsByContainerId: vi.fn(() => []),
            getInProgressOperationByContainerIdentity: vi.fn(() => undefined),
            getInProgressOperationByContainerId: vi.fn(() => undefined),
            getActiveOperationByContainerIdentity: vi.fn(() => undefined),
            getActiveOperationByContainerId: vi.fn(() => undefined),
          },
        },
        agentApi: {
          getServerConfiguration: vi.fn(() => ({ feature: { delete: true } })),
          getAgent: vi.fn(),
          getWatchers: vi.fn(() => ({})),
        },
        errorApi: {
          getErrorMessage: vi.fn(() => 'error'),
          getErrorStatusCode: vi.fn(() => undefined),
        },
        securityApi: {
          redactContainerRuntimeEnv: vi.fn((container) => container),
          redactContainersRuntimeEnv: vi.fn((containers) => containers),
        },
      });

      const res = createResponse();
      await handlers.revealContainerEnv(
        { params: { id: 'c1' }, principal: { kind: 'session', username: 'scott' } },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(501);
    });
  });

  const SCAN_DIGEST = `sha256:${'a'.repeat(64)}`;

  describe('scanAll', () => {
    test('should resolve all containers from the store when bulk scan has no containerIds', async () => {
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        scan: { concurrency: 4 },
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });
      storeContainer.getContainers.mockReturnValue([]);

      const { req, res } = await callScanAll();
      await waitForBulkScanCycleComplete();

      expect(req.on).toHaveBeenCalledWith('close', expect.any(Function));
      expect(storeContainer.getContainers).toHaveBeenCalledWith({});
      expect(storeContainer.getContainer).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          cycleId: expect.any(String),
          scheduledCount: 0,
        }),
      );
    });

    test('should resolve requested containers by id for the bulk scan route', async () => {
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        scan: { concurrency: 4 },
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        watcher: 'local',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        security: {},
      });
      mockScanImageForVulnerabilities.mockResolvedValue({
        status: 'scanned',
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
        vulnerabilities: [],
      });

      // Write-back re-reads the current store record before persisting the result.
      storeContainer.getContainerRaw.mockImplementation(() => storeContainer.getContainer());

      const { res } = await callScanAll({ containerIds: ['c1'] });
      await waitForBulkScanCycleComplete();

      expect(storeContainer.getContainer).toHaveBeenCalledWith('c1');
      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1' }),
        undefined,
      );
      expect(storeContainer.getContainers).not.toHaveBeenCalled();
      expect(mockScanImageForVulnerabilities).toHaveBeenCalledWith(
        expect.objectContaining({
          image: `my-registry/test/app@${SCAN_DIGEST}`,
        }),
      );
      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          cycleId: expect.any(String),
          scheduledCount: 1,
        }),
      );
    });
  });

  describe('scanContainer', () => {
    /** Helper: invoke scanContainer handler */
    async function callScanContainer(id = 'c1') {
      const handler = getHandler('post', '/:id/scan');
      const res = createResponse();
      await handler({ params: { id } }, res);
      return res;
    }

    beforeEach(() => {
      // Write-back re-fetches the current store record via getContainerRaw
      // rather than trusting the pre-scan snapshot (see security.ts
      // persistAndBroadcast). None of these tests simulate a concurrent
      // watcher poll, so mirror whatever getContainer was set up to return.
      storeContainer.getContainerRaw.mockImplementation(() => storeContainer.getContainer());
    });

    test('should return 404 when container not found', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const res = await callScanContainer('missing');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should return 400 when security scanner not configured', async () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      getSecurityConfiguration.mockReturnValue({
        enabled: false,
        scanner: undefined,
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });
      const res = await callScanContainer();
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scanner is not configured',
        code: 'bad-request',
      });
    });

    test('should return 409 image-not-pinned without scanning when the image has no pinned digest', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: 'latest' },
        },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'image-not-pinned',
          details: { reason: 'image-not-pinned' },
        }),
      );
      expect(mockScanImageForVulnerabilities).not.toHaveBeenCalled();
      expect(mockBroadcastScanStarted).not.toHaveBeenCalled();
    });

    test('should return 400 when scanner provider is unsupported', async () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'other',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });
      const res = await callScanContainer();
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scanner is not configured',
        code: 'bad-request',
      });
    });

    test('should scan update candidate image when updateKind is present', async () => {
      const scanResult = {
        status: 'scanned',
        vulnerabilities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      };
      mockScanImageForVulnerabilities.mockResolvedValue(scanResult);
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: {},
        registry: {
          hub: {
            getImageFullName: vi.fn(
              (image, tag) =>
                `my-registry.example/${image.name}${tag.startsWith('sha256:') ? '@' : ':'}${tag}`,
            ),
            getAuthPull: vi.fn(async () => ({ username: 'user', password: 'token' })),
            match: vi.fn(() => true),
          },
        },
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry.example' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        updateKind: { kind: 'tag', remoteValue: '2.0.0' },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(mockBroadcastScanStarted).toHaveBeenCalledWith('c1');
      expect(mockScanImageForVulnerabilities).toHaveBeenCalledWith(
        expect.objectContaining({
          image: `my-registry.example/test/app@${SCAN_DIGEST}`,
          auth: { username: 'user', password: 'token' },
        }),
      );
      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: {
              ...scanResult,
              image: 'my-registry.example/test/app:1.2.3',
              imageDigest: SCAN_DIGEST,
            },
          }),
        }),
      );
      expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c1', 'scanned');
      expect(mockEmitSecurityAlert).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should redact runtime environment variable values in scan response', async () => {
      const scanResult = {
        status: 'scanned',
        vulnerabilities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      };
      mockScanImageForVulnerabilities.mockResolvedValue(scanResult);
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: {},
        registry: {
          hub: {
            getImageFullName: vi.fn(
              (image, tag) =>
                `my-registry/${image.name}${tag.startsWith('sha256:') ? '@' : ':'}${tag}`,
            ),
            getAuthPull: vi.fn(async () => ({ username: 'user', password: 'token' })),
            match: vi.fn(() => true),
          },
        },
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        details: {
          ports: [],
          volumes: [],
          env: [{ key: 'DD_API_KEY', value: 'keep-secret' }],
        },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          details: {
            ports: [],
            volumes: [],
            env: [{ key: 'DD_API_KEY', value: '[REDACTED]', sensitive: true }],
          },
        }),
      );
    });

    test('should emit security-alert event when scan finds high/critical vulnerabilities', async () => {
      const scanResult = {
        status: 'blocked',
        vulnerabilities: [],
        blockingCount: 2,
        summary: { unknown: 0, low: 0, medium: 3, high: 1, critical: 1 },
      };
      mockScanImageForVulnerabilities.mockResolvedValue(scanResult);
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: {},
        registry: {
          hub: {
            getImageFullName: vi.fn(
              (image, tag) =>
                `my-registry/${image.name}${tag.startsWith('sha256:') ? '@' : ':'}${tag}`,
            ),
            getAuthPull: vi.fn(async () => ({ username: 'user', password: 'token' })),
            match: vi.fn(() => true),
          },
        },
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        watcher: 'local',
        name: 'nginx',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        updateKind: { kind: 'tag', remoteValue: '2.0.0' },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(mockEmitSecurityAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          containerName: 'local_nginx',
          status: 'blocked',
          blockingCount: 2,
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should scan current local tag even when no update candidate exists', async () => {
      const scanResult = { status: 'scanned', vulnerabilities: [] };
      mockScanImageForVulnerabilities.mockResolvedValue(scanResult);
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: {},
        registry: {
          hub: {
            getImageFullName: vi.fn(
              (image, tag) =>
                `my-registry/${image.name}${tag.startsWith('sha256:') ? '@' : ':'}${tag}`,
            ),
            getAuthPull: vi.fn(async () => ({ username: 'user', password: 'token' })),
            match: vi.fn(() => true),
          },
        },
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(mockScanImageForVulnerabilities).toHaveBeenCalledWith(
        expect.objectContaining({ image: `my-registry/test/app@${SCAN_DIGEST}` }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should run signature verification when configured', async () => {
      const scanResult = { status: 'scanned', vulnerabilities: [] };
      const signatureResult = { status: 'verified' };
      mockScanImageForVulnerabilities.mockResolvedValue(scanResult);
      mockVerifyImageSignature.mockResolvedValue(signatureResult);
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: true },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(mockVerifyImageSignature).toHaveBeenCalled();
      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: { ...scanResult, image: 'my-registry/test/app:1.2.3', imageDigest: SCAN_DIGEST },
            signature: signatureResult,
          }),
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should generate SBOM when configured', async () => {
      const scanResult = { status: 'scanned', vulnerabilities: [] };
      const sbomResult = { status: 'generated', documents: {} };
      mockScanImageForVulnerabilities.mockResolvedValue(scanResult);
      mockGenerateImageSbom.mockResolvedValue(sbomResult);
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: true, formats: ['spdx-json'] },
      });

      const res = await callScanContainer();

      expect(mockGenerateImageSbom).toHaveBeenCalledWith(
        expect.objectContaining({
          formats: ['spdx-json'],
        }),
      );
      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: { ...scanResult, image: 'my-registry/test/app:1.2.3', imageDigest: SCAN_DIGEST },
            sbom: expect.objectContaining({
              status: 'generated',
              documents: undefined,
              documentRefs: {},
            }),
          }),
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should scan container without pre-existing security property', async () => {
      const scanResult = { status: 'scanned', vulnerabilities: [] };
      mockScanImageForVulnerabilities.mockResolvedValue(scanResult);
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: { ...scanResult, image: 'my-registry/test/app:1.2.3', imageDigest: SCAN_DIGEST },
          }),
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should scan with undefined auth when registry has no matching entry', async () => {
      const scanResult = { status: 'scanned', vulnerabilities: [] };
      mockScanImageForVulnerabilities.mockResolvedValue(scanResult);
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: {},
        registry: {
          'other-registry': {
            getImageFullName: vi.fn(),
            getAuthPull: vi.fn(),
          },
        },
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(mockScanImageForVulnerabilities).toHaveBeenCalledWith(
        expect.objectContaining({
          image: `my-registry/test/app@${SCAN_DIGEST}`,
          auth: undefined,
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should return 500 on scan failure', async () => {
      mockScanImageForVulnerabilities.mockRejectedValue(new Error('scan engine crashed'));
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(mockBroadcastScanStarted).toHaveBeenCalledWith('c1');
      expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c1', 'error');
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scan failed',
        code: 'internal-error',
      });
    });

    test('should return 500 on scan failure when rejection is not an Error instance', async () => {
      mockScanImageForVulnerabilities.mockRejectedValue({ code: 'E_SCAN_DOWN' });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(mockBroadcastScanStarted).toHaveBeenCalledWith('c1');
      expect(mockBroadcastScanCompleted).toHaveBeenCalledWith('c1', 'error');
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scan failed',
        code: 'internal-error',
      });
    });

    test('should scan both current and update images when update is available', async () => {
      const currentScanResult = {
        status: 'scanned',
        vulnerabilities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      };
      const updateScanResult = {
        status: 'scanned',
        vulnerabilities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 1, medium: 0, high: 0, critical: 0 },
      };
      mockScanImageForVulnerabilities
        .mockResolvedValueOnce(currentScanResult)
        .mockResolvedValueOnce(updateScanResult);
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: {},
        registry: {
          hub: {
            getImageFullName: vi.fn(
              (image, tag) =>
                `my-registry/${image.name}${tag.startsWith('sha256:') ? '@' : ':'}${tag}`,
            ),
            getAuthPull: vi.fn(async () => ({ username: 'user', password: 'token' })),
            match: vi.fn(() => true),
          },
        },
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        updateAvailable: true,
        result: { tag: '2.0.0' },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(mockScanImageForVulnerabilities).toHaveBeenCalledTimes(2);
      expect(mockScanImageForVulnerabilities).toHaveBeenCalledWith(
        expect.objectContaining({ image: `my-registry/test/app@${SCAN_DIGEST}` }),
      );
      expect(mockScanImageForVulnerabilities).toHaveBeenCalledWith(
        expect.objectContaining({ image: 'my-registry/test/app:2.0.0' }),
      );
      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: {
              ...currentScanResult,
              image: 'my-registry/test/app:1.2.3',
              imageDigest: SCAN_DIGEST,
            },
            updateScan: updateScanResult,
          }),
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should clear stale update scan data when no update is available', async () => {
      const scanResult = {
        status: 'scanned',
        vulnerabilities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      };
      mockScanImageForVulnerabilities.mockResolvedValue(scanResult);
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        updateAvailable: false,
        security: { updateScan: { status: 'old' } },
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(mockScanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: { ...scanResult, image: 'my-registry/test/app:1.2.3', imageDigest: SCAN_DIGEST },
            updateScan: undefined,
            updateSignature: undefined,
            updateSbom: undefined,
          }),
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should persist current scan even when update scan fails', async () => {
      const currentScanResult = {
        status: 'scanned',
        vulnerabilities: [],
        blockingCount: 0,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
      };
      mockScanImageForVulnerabilities
        .mockResolvedValueOnce(currentScanResult)
        .mockRejectedValueOnce(new Error('update scan failed'));
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: {},
        registry: {
          hub: {
            getImageFullName: vi.fn(
              (image, tag) =>
                `my-registry/${image.name}${tag.startsWith('sha256:') ? '@' : ':'}${tag}`,
            ),
            getAuthPull: vi.fn(async () => undefined),
          },
        },
      });
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: SCAN_DIGEST },
        },
        updateAvailable: true,
        result: { tag: '2.0.0' },
        security: {},
      });
      getSecurityConfiguration.mockReturnValue({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const res = await callScanContainer();

      expect(storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: {
              ...currentScanResult,
              image: 'my-registry/test/app:1.2.3',
              imageDigest: SCAN_DIGEST,
            },
          }),
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('deleteContainer', () => {
    test('should return 403 when delete feature is disabled', async () => {
      getServerConfiguration.mockReturnValue({ feature: { delete: false } });
      const res = await callDeleteContainer();
      expect(res.status).toHaveBeenCalledWith(403);
    });

    test('should return 404 when container not found', async () => {
      getServerConfiguration.mockReturnValue({ feature: { delete: true } });
      storeContainer.getContainer.mockReturnValue(undefined);
      const res = await callDeleteContainer();
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should delete local container and return 204', async () => {
      getServerConfiguration.mockReturnValue({ feature: { delete: true } });
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      const res = await callDeleteContainer();
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c1');
      expect(res.sendStatus).toHaveBeenCalledWith(204);
    });

    test('should delete the stored record when the agent is not connected', async () => {
      getServerConfiguration.mockReturnValue({ feature: { delete: true } });
      const res = await callDeleteRemoteContainer(undefined);
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c1');
      expect(res.sendStatus).toHaveBeenCalledWith(204);
    });

    test('should delete remote container successfully', async () => {
      getServerConfiguration.mockReturnValue({ feature: { delete: true } });
      const mockAgentObj = { deleteContainer: vi.fn().mockResolvedValue(undefined) };
      const res = await callDeleteRemoteContainer(mockAgentObj);
      expect(mockAgentObj.deleteContainer).toHaveBeenCalledWith('c1');
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c1');
      expect(res.sendStatus).toHaveBeenCalledWith(204);
    });

    test('should handle 404 from agent delete and still clean up', async () => {
      getServerConfiguration.mockReturnValue({ feature: { delete: true } });
      const error = new Error('Not found');
      error.response = { status: 404 };
      const mockAgentObj = { deleteContainer: vi.fn().mockRejectedValue(error) };
      const res = await callDeleteRemoteContainer(mockAgentObj);
      expect(storeContainer.deleteContainer).toHaveBeenCalledWith('c1');
      expect(res.sendStatus).toHaveBeenCalledWith(204);
    });

    test('should return 500 on agent delete error (non-404)', async () => {
      getServerConfiguration.mockReturnValue({ feature: { delete: true } });
      const error = new Error('Server error');
      error.response = { status: 500 };
      const mockAgentObj = { deleteContainer: vi.fn().mockRejectedValue(error) };
      const res = await callDeleteRemoteContainer(mockAgentObj);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('Error deleting container on agent'),
        code: 'internal-error',
      });
    });

    test('should return 500 on non-error rejection from agent delete', async () => {
      getServerConfiguration.mockReturnValue({ feature: { delete: true } });
      const mockAgentObj = { deleteContainer: vi.fn().mockRejectedValue(null) };
      const res = await callDeleteRemoteContainer(mockAgentObj);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('unknown error'),
        code: 'internal-error',
      });
    });

    test('should handle agent delete error without response', async () => {
      getServerConfiguration.mockReturnValue({ feature: { delete: true } });
      const error = new Error('Network error');
      const mockAgentObj = { deleteContainer: vi.fn().mockRejectedValue(error) };
      const res = await callDeleteRemoteContainer(mockAgentObj);
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  describe('watchContainers', () => {
    test('should watch all watchers and return containers', async () => {
      const mockWatcher = { watch: vi.fn().mockResolvedValue(undefined) };
      registry.getState.mockReturnValue({
        watcher: { 'docker.local': mockWatcher },
        trigger: {},
      });
      storeContainer.getContainers.mockReturnValue([{ id: 'c1' }]);

      const handler = getHandler('post', '/watch');
      const res = createResponse();
      await handler({ query: {} }, res);

      expect(mockWatcher.watch).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should return 500 when watcher fails', async () => {
      const mockWatcher = { watch: vi.fn().mockRejectedValue(new Error('watch failed')) };
      registry.getState.mockReturnValue({
        watcher: { 'docker.local': mockWatcher },
        trigger: {},
      });

      const handler = getHandler('post', '/watch');
      const res = createResponse();
      await handler({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('watch failed'),
        code: 'internal-error',
      });
    });
  });

  describe('getContainerTriggers', () => {
    test('should return 404 when container not found', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const res = createResponse();
      await containerRouter.getContainerTriggers({ params: { id: 'missing' } }, res);
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should return associated triggers for container', async () => {
      const res = await callGetContainerTriggers({ id: 'c1' }, [
        { type: 'slack', name: 'default', configuration: {} },
      ]);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: expect.any(Array),
        total: 1,
        unassociatedTriggers: [],
        notificationSkips: [],
      });
    });

    test('should filter triggers with notificationTriggerInclude', async () => {
      Trigger.parseIncludeOrIncludeTriggerString.mockReturnValue({ id: 'slack.default' });
      Trigger.doesReferenceMatchId.mockImplementation((ref, id) => ref === id);
      const res = await callGetContainerTriggers(
        { id: 'c1', notificationTriggerInclude: 'slack.default' },
        [
          { type: 'slack', name: 'default', configuration: {} },
          { type: 'email', name: 'default', configuration: {} },
        ],
      );

      expect(res.status).toHaveBeenCalledWith(200);
      const triggers = getTriggersFromResponse(res);
      expect(triggers).toHaveLength(1);
      expect(triggers[0].type).toBe('slack');
    });

    test('should filter triggers with notificationTriggerExclude', async () => {
      Trigger.parseIncludeOrIncludeTriggerString.mockReturnValue({ id: 'slack.default' });
      Trigger.doesReferenceMatchId.mockImplementation((ref, id) => ref === id);
      const res = await callGetContainerTriggers(
        { id: 'c1', notificationTriggerExclude: 'slack.default' },
        [
          { type: 'slack', name: 'default', configuration: {} },
          { type: 'email', name: 'default', configuration: {} },
        ],
      );

      expect(res.status).toHaveBeenCalledWith(200);
      const triggers = getTriggersFromResponse(res);
      expect(triggers).toHaveLength(1);
      expect(triggers[0].type).toBe('email');
    });

    test('should exclude remote triggers for different agent', async () => {
      const res = await callGetContainerTriggers({ id: 'c1', agent: 'agent-1' }, [
        { type: 'slack', name: 'default', configuration: {}, agent: 'agent-2' },
      ]);
      expect(getTriggersFromResponse(res)).toHaveLength(0);
    });

    test('should exclude local docker triggers for remote containers', async () => {
      const res = await callGetContainerTriggers({ id: 'c1', agent: 'agent-1' }, [
        { type: 'docker', name: 'default', configuration: {} },
        { type: 'dockercompose', name: 'default', configuration: {} },
      ]);
      expect(getTriggersFromResponse(res)).toHaveLength(0);
    });

    test('should include triggers with matching include threshold', async () => {
      Trigger.parseIncludeOrIncludeTriggerString.mockReturnValue({
        id: 'slack.default',
        threshold: 'all',
      });
      Trigger.doesReferenceMatchId.mockReturnValue(true);
      const res = await callGetContainerTriggers(
        { id: 'c1', notificationTriggerInclude: 'slack.default(all)' },
        [{ type: 'slack', name: 'default', configuration: {} }],
      );

      const triggers = getTriggersFromResponse(res);
      expect(triggers).toHaveLength(1);
      expect(triggers[0].configuration.threshold).toBe('all');
    });
  });

  describe('runTrigger', () => {
    test('should return 404 when container not found', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const res = await callRunTrigger({
        id: 'missing',
        triggerType: 'slack',
        triggerName: 'default',
      });
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
    });

    test.each(['docker', 'dockercompose'])(
      'should return 400 for local %s trigger on remote container',
      async (triggerType) => {
        storeContainer.getContainer.mockReturnValue({ id: 'c1', agent: 'remote' });
        const res = await callRunTrigger({ id: 'c1', triggerType, triggerName: 'restart' });
        expect(res.status).toHaveBeenCalledWith(400);
      },
    );

    test('should return 404 when trigger not found', async () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      registry.getState.mockReturnValue({ watcher: {}, trigger: {} });
      const res = await callRunTrigger({ id: 'c1', triggerType: 'slack', triggerName: 'default' });
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Trigger not found', code: 'not-found' });
    });

    test('should run trigger successfully', async () => {
      const mockTrigger = {
        type: 'slack',
        name: 'default',
        trigger: vi.fn().mockResolvedValue(undefined),
      };
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      registry.getState.mockReturnValue({ watcher: {}, trigger: { 'slack.default': mockTrigger } });
      const res = await callRunTrigger({ id: 'c1', triggerType: 'slack', triggerName: 'default' });
      expect(mockTrigger.trigger).toHaveBeenCalledWith({ id: 'c1' });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should return 500 when trigger execution fails', async () => {
      const mockTrigger = {
        type: 'slack',
        name: 'default',
        trigger: vi.fn().mockRejectedValue(new Error('trigger error')),
      };
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      registry.getState.mockReturnValue({ watcher: {}, trigger: { 'slack.default': mockTrigger } });
      const res = await callRunTrigger({ id: 'c1', triggerType: 'slack', triggerName: 'default' });
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'trigger error',
        code: 'internal-error',
      });
    });

    test('should use triggerAgent in trigger id when provided', async () => {
      const mockTrigger = {
        type: 'slack',
        name: 'default',
        agent: 'myagent',
        trigger: vi.fn().mockResolvedValue(undefined),
      };
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      registry.getState.mockReturnValue({
        watcher: {},
        trigger: { 'myagent.slack.default': mockTrigger },
      });
      const handler = getHandler('post', '/:id/triggers/:triggerType/:triggerName/:triggerAgent');
      const res = createResponse();
      await handler(
        {
          params: {
            id: 'c1',
            triggerAgent: 'myagent',
            triggerType: 'slack',
            triggerName: 'default',
          },
        },
        res,
      );
      expect(mockTrigger.trigger).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should use first id when runTrigger route param id is an array', async () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1' });
      registry.getState.mockReturnValue({ watcher: {}, trigger: {} });
      const res = await callRunTrigger({
        id: ['c1', 'ignored'],
        triggerType: 'slack',
        triggerName: 'default',
      });

      expect(storeContainer.getContainer).toHaveBeenCalledWith('c1');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should default trigger id to empty string when route param id array is empty', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const res = await callRunTrigger({
        id: [],
        triggerType: 'slack',
        triggerName: 'default',
      });

      expect(storeContainer.getContainer).toHaveBeenCalledWith('');
      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('watchContainer', () => {
    test('should return 404 when container not found', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const res = await callWatchContainer('missing');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should return 500 when watcher not found', async () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1', watcher: 'local' });
      registry.getState.mockReturnValue({ watcher: {}, trigger: {} });
      const res = await callWatchContainer();
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No provider found'),
        code: 'internal-error',
      });
    });

    test('should use agent prefix for watcher id when container has agent', async () => {
      storeContainer.getContainer.mockReturnValue({ id: 'c1', watcher: 'local', agent: 'remote' });
      registry.getState.mockReturnValue({ watcher: {}, trigger: {} });
      const res = await callWatchContainer();
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('remote.docker.local'),
        code: 'internal-error',
      });
    });

    test('should watch container successfully', async () => {
      const mockWatcher = {
        watchContainer: vi.fn().mockResolvedValue({
          container: {
            id: 'c1',
            result: {},
            details: {
              ports: [],
              volumes: [],
              env: [{ key: 'API_TOKEN', value: 'token-value' }],
            },
          },
        }),
      };
      storeContainer.getContainer.mockReturnValue({ id: 'c1', watcher: 'local' });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });
      const res = await callWatchContainer();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        id: 'c1',
        result: {},
        details: {
          ports: [],
          volumes: [],
          env: [{ key: 'API_TOKEN', value: '[REDACTED]', sensitive: true }],
        },
      });
    });

    test('should return 500 when watch fails', async () => {
      const mockWatcher = {
        watchContainer: vi.fn().mockRejectedValue(new Error('watch error')),
      };
      storeContainer.getContainer.mockReturnValue({ id: 'c1', watcher: 'local' });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });
      const res = await callWatchContainer();
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Error when watching container c1',
        code: 'internal-error',
      });
    });

    test('should check getContainers and return 404 when container not in list', async () => {
      const mockWatcher = {
        getContainers: vi.fn().mockResolvedValue([{ id: 'other' }]),
        watchContainer: vi.fn(),
      };
      storeContainer.getContainer.mockReturnValue({ id: 'c1', watcher: 'local' });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });
      const res = await callWatchContainer();
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should proceed when container is found in getContainers list', async () => {
      const refreshedContainer = { id: 'c1', watcher: 'local', health: 'unhealthy' };
      const mockWatcher = {
        getContainers: vi.fn().mockResolvedValue([refreshedContainer]),
        watchContainer: vi.fn().mockResolvedValue({ container: refreshedContainer }),
      };
      const storedContainer = { id: 'c1', watcher: 'local', health: 'healthy' };
      storeContainer.getContainer.mockReturnValue(storedContainer);
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });
      const res = await callWatchContainer();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockWatcher.watchContainer).toHaveBeenCalledWith(refreshedContainer, {
        emitBatchEvent: true,
      });
      expect(res.json).toHaveBeenCalledWith(refreshedContainer);
    });
  });

  describe('getContainerLogs', () => {
    /** Build a Docker multiplexed stream buffer (8-byte header + payload per frame). */
    function dockerStreamBuffer(text, stream = 1) {
      const payload = Buffer.from(text, 'utf-8');
      const header = Buffer.alloc(8);
      header[0] = stream;
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    }

    /** Helper: invoke getContainerLogs handler */
    async function callGetContainerLogs(id = 'c1', query = {}, requestOverrides = {}) {
      const handler = getHandler('get', '/:id/logs');
      const res = createResponse();
      await handler({ params: { id }, query, ...requestOverrides }, res);
      return res;
    }

    test('should return 404 when container not found', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const res = await callGetContainerLogs('missing');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should return logs for local container', async () => {
      const logText = '2024-01-01T00:00:00Z log line 1\n2024-01-01T00:00:01Z log line 2';
      const mockLogs = dockerStreamBuffer(logText);
      const mockDockerContainer = { logs: vi.fn().mockResolvedValue(mockLogs) };
      const mockWatcher = {
        dockerApi: { getContainer: vi.fn().mockReturnValue(mockDockerContainer) },
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });

      const res = await callGetContainerLogs('c1');

      expect(mockWatcher.dockerApi.getContainer).toHaveBeenCalledWith('my-container');
      expect(mockDockerContainer.logs).toHaveBeenCalledWith({
        stdout: true,
        stderr: true,
        tail: 1000,
        since: 0,
        timestamps: true,
        follow: false,
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/plain; charset=utf-8');
      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        'attachment; filename="my-container-logs.txt"',
      );
      expect(res.send).toHaveBeenCalledWith(logText);
    });

    test('should demux logs when docker API returns a non-Buffer payload', async () => {
      const logText = 'plain logs';
      const mockLogs = new Uint8Array(dockerStreamBuffer(logText));
      const mockDockerContainer = { logs: vi.fn().mockResolvedValue(mockLogs) };
      const mockWatcher = {
        dockerApi: { getContainer: vi.fn().mockReturnValue(mockDockerContainer) },
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });

      const res = await callGetContainerLogs('c1');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.send).toHaveBeenCalledWith(logText);
    });

    test('should ignore truncated docker stream frames', async () => {
      const truncatedHeader = Buffer.alloc(8);
      truncatedHeader[0] = 1;
      truncatedHeader.writeUInt32BE(20, 4);
      const truncatedFrame = Buffer.concat([truncatedHeader, Buffer.from('short')]);

      const mockDockerContainer = { logs: vi.fn().mockResolvedValue(truncatedFrame) };
      const mockWatcher = {
        dockerApi: { getContainer: vi.fn().mockReturnValue(mockDockerContainer) },
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });

      const res = await callGetContainerLogs('c1');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.send).toHaveBeenCalledWith('');
    });

    test('should pass query params to docker logs', async () => {
      const mockLogs = dockerStreamBuffer('log');
      const mockDockerContainer = { logs: vi.fn().mockResolvedValue(mockLogs) };
      const mockWatcher = {
        dockerApi: { getContainer: vi.fn().mockReturnValue(mockDockerContainer) },
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });

      await callGetContainerLogs('c1', {
        stdout: 'false',
        stderr: 'true',
        tail: '50',
        since: '1700000000',
        timestamps: 'false',
      });

      expect(mockDockerContainer.logs).toHaveBeenCalledWith({
        stdout: false,
        stderr: true,
        tail: 50,
        since: 1700000000,
        timestamps: false,
        follow: false,
      });
    });

    test('should parse array query params for tail and timestamps', async () => {
      const mockLogs = dockerStreamBuffer('log');
      const mockDockerContainer = { logs: vi.fn().mockResolvedValue(mockLogs) };
      const mockWatcher = {
        dockerApi: { getContainer: vi.fn().mockReturnValue(mockDockerContainer) },
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });

      await callGetContainerLogs('c1', { tail: ['42'], timestamps: ['true'] });

      expect(mockDockerContainer.logs).toHaveBeenCalledWith({
        stdout: true,
        stderr: true,
        tail: 42,
        since: 0,
        timestamps: true,
        follow: false,
      });
    });

    test('should fall back to default tail when query tail is invalid', async () => {
      const mockLogs = dockerStreamBuffer('log');
      const mockDockerContainer = { logs: vi.fn().mockResolvedValue(mockLogs) };
      const mockWatcher = {
        dockerApi: { getContainer: vi.fn().mockReturnValue(mockDockerContainer) },
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });

      await callGetContainerLogs('c1', { tail: 'not-a-number' });

      expect(mockDockerContainer.logs).toHaveBeenCalledWith({
        stdout: true,
        stderr: true,
        tail: 1000,
        since: 0,
        timestamps: true,
        follow: false,
      });
    });

    test('should parse explicit timestamps=true query param', async () => {
      const mockLogs = dockerStreamBuffer('log');
      const mockDockerContainer = { logs: vi.fn().mockResolvedValue(mockLogs) };
      const mockWatcher = {
        dockerApi: { getContainer: vi.fn().mockReturnValue(mockDockerContainer) },
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });

      await callGetContainerLogs('c1', { timestamps: 'true' });

      expect(mockDockerContainer.logs).toHaveBeenCalledWith({
        stdout: true,
        stderr: true,
        tail: 1000,
        since: 0,
        timestamps: true,
        follow: false,
      });
    });

    test('should fall back to default timestamps when value is not true/false', async () => {
      const mockLogs = dockerStreamBuffer('log');
      const mockDockerContainer = { logs: vi.fn().mockResolvedValue(mockLogs) };
      const mockWatcher = {
        dockerApi: { getContainer: vi.fn().mockReturnValue(mockDockerContainer) },
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });

      await callGetContainerLogs('c1', { timestamps: 'sometimes' });

      expect(mockDockerContainer.logs).toHaveBeenCalledWith({
        stdout: true,
        stderr: true,
        tail: 1000,
        since: 0,
        timestamps: true,
        follow: false,
      });
    });

    test('should proxy through agent for agent containers', async () => {
      const mockAgent = { getContainerLogs: vi.fn().mockResolvedValue({ logs: 'agent logs' }) };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
        agent: 'remote',
      });
      getAgent.mockReturnValue(mockAgent);

      const res = await callGetContainerLogs('c1', { stdout: 'false' });

      expect(mockAgent.getContainerLogs).toHaveBeenCalledWith('c1', {
        tail: 1000,
        since: 0,
        timestamps: true,
        stdout: false,
        stderr: true,
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.send).toHaveBeenCalledWith('agent logs');
    });

    test('should gzip log download when client accepts gzip', async () => {
      const logText = 'compressed logs';
      const mockLogs = dockerStreamBuffer(logText);
      const mockDockerContainer = { logs: vi.fn().mockResolvedValue(mockLogs) };
      const mockWatcher = {
        dockerApi: { getContainer: vi.fn().mockReturnValue(mockDockerContainer) },
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'gzip me',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });

      const res = await callGetContainerLogs('c1', {}, { headers: { 'accept-encoding': 'gzip' } });

      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        'attachment; filename="gzip_me-logs.txt.gz"',
      );
      expect(res.setHeader).toHaveBeenCalledWith('Content-Encoding', 'gzip');
      expect(res.send).toHaveBeenCalledWith(expect.any(Buffer));
    });

    test('should return 500 when agent not found for agent container', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
        agent: 'remote',
      });
      getAgent.mockReturnValue(undefined);

      const res = await callGetContainerLogs('c1');

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('Agent remote not found'),
        code: 'internal-error',
      });
    });

    test('should return 500 when agent call fails', async () => {
      const mockAgent = { getContainerLogs: vi.fn().mockRejectedValue(new Error('agent error')) };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
        agent: 'remote',
      });
      getAgent.mockReturnValue(mockAgent);

      const res = await callGetContainerLogs('c1');

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to fetch container logs',
        code: 'internal-error',
      });
    });

    test('should return 500 when watcher not found', async () => {
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: {}, trigger: {} });

      const res = await callGetContainerLogs('c1');

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No watcher found'),
        code: 'internal-error',
      });
    });

    test('should return 500 when docker API fails', async () => {
      const mockDockerContainer = { logs: vi.fn().mockRejectedValue(new Error('docker error')) };
      const mockWatcher = {
        dockerApi: { getContainer: vi.fn().mockReturnValue(mockDockerContainer) },
      };
      storeContainer.getContainer.mockReturnValue({
        id: 'c1',
        name: 'my-container',
        watcher: 'local',
      });
      registry.getState.mockReturnValue({ watcher: { 'docker.local': mockWatcher }, trigger: {} });

      const res = await callGetContainerLogs('c1');

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to fetch container logs',
        code: 'internal-error',
      });
    });

    test('should use first id when logs route param id is an array', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id/logs');
      const res = createResponse();
      await handler({ params: { id: ['c1', 'ignored'] }, query: {} }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('c1');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should default logs id to empty string when route param id array is empty', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id/logs');
      const res = createResponse();
      await handler({ params: { id: [] }, query: {} }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should default logs id to empty string when route param id is missing', async () => {
      storeContainer.getContainer.mockReturnValue(undefined);
      const handler = getHandler('get', '/:id/logs');
      const res = createResponse();
      await handler({ params: {}, query: {} }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('');
      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('patchContainerUpdatePolicy', () => {
    test('should return 404 when container not found', () => {
      const res = callUpdatePolicy(undefined, { action: 'clear' });
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should return 400 when no action provided', () => {
      const res = callUpdatePolicy({ id: 'c1' }, {});
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: 'Action is required', code: 'bad-request' });
    });

    test('should use first id when update-policy route param id is an array', () => {
      containerRouter.init();
      const route = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id/update-policy');
      const handler = route[1];
      const res = createResponse();

      storeContainer.getContainer.mockReturnValue(undefined);
      handler({ params: { id: ['c1', 'ignored'] }, body: { action: 'clear' } }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('c1');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should default update-policy id to empty string when route param id array is empty', () => {
      containerRouter.init();
      const route = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id/update-policy');
      const handler = route[1];
      const res = createResponse();

      storeContainer.getContainer.mockReturnValue(undefined);
      handler({ params: { id: [] }, body: { action: 'clear' } }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should default update-policy id to empty string when route param id is missing', () => {
      containerRouter.init();
      const route = mockRouter.patch.mock.calls.find((call) => call[0] === '/:id/update-policy');
      const handler = route[1];
      const res = createResponse();

      storeContainer.getContainer.mockReturnValue(undefined);
      handler({ params: {}, body: { action: 'clear' } }, res);

      expect(storeContainer.getContainer).toHaveBeenCalledWith('');
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('should handle missing body', () => {
      const res = callUpdatePolicy({ id: 'c1' }, undefined);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    test('should treat function bodies as empty action payload objects', () => {
      const body = Object.assign(() => undefined, { action: 'clear' });
      const res = callUpdatePolicy(
        {
          id: 'c1',
          updatePolicy: { skipTags: ['2.0.0'] },
        },
        body,
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(getUpdatedPolicy()).toBeUndefined();
    });

    test('should return 400 for unknown action', () => {
      const res = callUpdatePolicy({ id: 'c1' }, { action: 'unknown-action' });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('Unknown action'),
        code: 'bad-request',
      });
    });

    test('should skip current tag update', () => {
      const res = callUpdatePolicy(
        { id: 'c1', updateKind: { kind: 'tag', remoteValue: '2.0.0' }, result: { tag: '2.0.0' } },
        { action: 'skip-current' },
      );
      expect(getUpdatedPolicy()).toEqual({ skipTags: ['2.0.0'] });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should redact runtime environment variable values in update-policy response', () => {
      const res = callUpdatePolicy(
        {
          id: 'c1',
          updateKind: { kind: 'tag', remoteValue: '2.0.0' },
          result: { tag: '2.0.0' },
          details: {
            ports: ['8080:8080'],
            volumes: ['/tmp:/tmp'],
            env: [{ key: 'DB_PASSWORD', value: 'super-secret' }],
          },
        },
        { action: 'skip-current' },
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          details: {
            ports: ['8080:8080'],
            volumes: ['/tmp:/tmp'],
            env: [{ key: 'DB_PASSWORD', value: '[REDACTED]', sensitive: true }],
          },
        }),
      );
    });

    test('should skip current digest update', () => {
      callUpdatePolicy(
        {
          id: 'c1',
          updateKind: { kind: 'digest', remoteValue: 'sha256:abc' },
          result: { digest: 'sha256:abc' },
        },
        { action: 'skip-current' },
      );
      expect(getUpdatedPolicy()).toEqual({ skipDigests: ['sha256:abc'] });
    });

    test('should fall back to result.tag when remoteValue is missing', () => {
      callUpdatePolicy(
        { id: 'c1', updateKind: { kind: 'tag' }, result: { tag: '3.0.0' } },
        { action: 'skip-current' },
      );
      expect(getUpdatedPolicy()).toEqual({ skipTags: ['3.0.0'] });
    });

    test('should fall back to result.digest when remoteValue is missing', () => {
      callUpdatePolicy(
        { id: 'c1', updateKind: { kind: 'digest' }, result: { digest: 'sha256:def' } },
        { action: 'skip-current' },
      );
      expect(getUpdatedPolicy()).toEqual({ skipDigests: ['sha256:def'] });
    });

    test('should return 400 when updateKind is unknown', () => {
      const res = callUpdatePolicy(
        { id: 'c1', updateKind: { kind: 'unknown' }, result: { tag: '2.0.0' } },
        { action: 'skip-current' },
      );
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No current update available'),
        code: 'bad-request',
      });
    });

    test('should return 400 when no update value available', () => {
      const res = callUpdatePolicy(
        { id: 'c1', updateKind: { kind: 'tag' }, result: {} },
        { action: 'skip-current' },
      );
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No update value available'),
        code: 'bad-request',
      });
    });

    test('should clear skip tags and digests', () => {
      const res = callUpdatePolicy(
        { id: 'c1', updatePolicy: { skipTags: ['2.0.0'], skipDigests: ['sha256:abc'] } },
        { action: 'clear-skips' },
      );
      expect(getUpdatedPolicy()).toBeUndefined();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should remove an individual skipped tag', () => {
      const res = callUpdatePolicy(
        {
          id: 'c1',
          updatePolicy: { skipTags: ['2.0.0', '3.0.0'], skipDigests: ['sha256:abc'] },
        },
        { action: 'remove-skip', kind: 'tag', value: '2.0.0' },
      );
      expect(getUpdatedPolicy()).toEqual({ skipTags: ['3.0.0'], skipDigests: ['sha256:abc'] });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should remove the last skipped tag and drop skipTags from policy', () => {
      const res = callUpdatePolicy(
        {
          id: 'c1',
          updatePolicy: { skipTags: ['2.0.0'], skipDigests: ['sha256:abc'] },
        },
        { action: 'remove-skip', kind: 'tag', value: '2.0.0' },
      );
      expect(getUpdatedPolicy()).toEqual({ skipDigests: ['sha256:abc'] });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should remove an individual skipped digest and normalize empty policy fields', () => {
      const res = callUpdatePolicy(
        {
          id: 'c1',
          updatePolicy: { skipDigests: ['sha256:abc'] },
        },
        { action: 'remove-skip', kind: 'digest', value: 'sha256:abc' },
      );
      expect(getUpdatedPolicy()).toBeUndefined();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should remove one skipped digest and keep remaining digests', () => {
      const res = callUpdatePolicy(
        {
          id: 'c1',
          updatePolicy: { skipDigests: ['sha256:abc', 'sha256:def', 'sha256:def'] },
        },
        { action: 'remove-skip', kind: 'digest', value: 'sha256:abc' },
      );
      expect(getUpdatedPolicy()).toEqual({ skipDigests: ['sha256:def'] });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should keep policy stable when remove-skip tag runs with no skipTags array', () => {
      const res = callUpdatePolicy(
        {
          id: 'c1',
          updatePolicy: { skipDigests: ['sha256:abc'] },
        },
        { action: 'remove-skip', kind: 'tag', value: '2.0.0' },
      );
      expect(getUpdatedPolicy()).toEqual({ skipDigests: ['sha256:abc'] });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should keep policy stable when remove-skip digest runs with no skipDigests array', () => {
      const res = callUpdatePolicy(
        {
          id: 'c1',
          updatePolicy: { skipTags: ['2.0.0'] },
        },
        { action: 'remove-skip', kind: 'digest', value: 'sha256:abc' },
      );
      expect(getUpdatedPolicy()).toEqual({ skipTags: ['2.0.0'] });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test.each([
      ['kind is missing', { action: 'remove-skip', value: '2.0.0' }],
      ['kind is invalid', { action: 'remove-skip', kind: 'unknown', value: '2.0.0' }],
      ['value is missing', { action: 'remove-skip', kind: 'tag' }],
      ['value is empty', { action: 'remove-skip', kind: 'digest', value: '' }],
    ])('should return 400 when remove-skip payload is invalid: %s', (_label, body) => {
      const res = callUpdatePolicy({ id: 'c1', updatePolicy: { skipTags: ['2.0.0'] } }, body);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('remove-skip'),
        code: 'bad-request',
      });
    });

    test('should snooze with default 7 days', () => {
      const res = callUpdatePolicy({ id: 'c1' }, { action: 'snooze' });
      expect(getUpdatedPolicy().snoozeUntil).toBeDefined();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should snooze with custom days', () => {
      const res = callUpdatePolicy({ id: 'c1' }, { action: 'snooze', days: 30 });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should snooze with custom snoozeUntil date', () => {
      callUpdatePolicy({ id: 'c1' }, { action: 'snooze', snoozeUntil: '2099-01-01T00:00:00.000Z' });
      expect(getUpdatedPolicy().snoozeUntil).toBe('2099-01-01T00:00:00.000Z');
    });

    test.each([
      ['days is 0', { action: 'snooze', days: 0 }],
      ['days > 365', { action: 'snooze', days: 400 }],
      ['invalid snoozeUntil date', { action: 'snooze', snoozeUntil: 'not-a-date' }],
    ])('should return 400 when %s', (_label, body) => {
      const res = callUpdatePolicy({ id: 'c1' }, body);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    test('should remove snoozeUntil on unsnooze', () => {
      const res = callUpdatePolicy(
        { id: 'c1', updatePolicy: { snoozeUntil: '2099-01-01T00:00:00.000Z' } },
        { action: 'unsnooze' },
      );
      expect(getUpdatedPolicy()).toBeUndefined();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should clear entire update policy', () => {
      const res = callUpdatePolicy(
        {
          id: 'c1',
          updatePolicy: { skipTags: ['2.0.0'], snoozeUntil: '2099-01-01T00:00:00.000Z' },
        },
        { action: 'clear' },
      );
      expect(getUpdatedPolicy()).toBeUndefined();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('should handle existing policy with dedup and valid data on skip-current', () => {
      callUpdatePolicy(
        {
          id: 'c1',
          updateKind: { kind: 'tag', remoteValue: '3.0.0' },
          updatePolicy: {
            skipTags: ['1.0.0', '1.0.0', 123],
            skipDigests: ['sha256:abc', 'sha256:abc'],
            snoozeUntil: '2099-06-15T00:00:00.000Z',
          },
        },
        { action: 'skip-current' },
      );
      const policy = getUpdatedPolicy();
      expect(policy.skipTags).toEqual(['1.0.0', '3.0.0']);
      expect(policy.skipDigests).toEqual(['sha256:abc']);
      expect(policy.snoozeUntil).toBe('2099-06-15T00:00:00.000Z');
    });

    test('should ignore invalid snoozeUntil in existing policy', () => {
      callUpdatePolicy(
        { id: 'c1', updatePolicy: { snoozeUntil: 'not-a-date' } },
        { action: 'unsnooze' },
      );
      expect(getUpdatedPolicy()).toBeUndefined();
    });

    test('should normalize empty skip arrays out of update policy', () => {
      callUpdatePolicy(
        {
          id: 'c1',
          updatePolicy: {
            skipTags: [],
            skipDigests: [],
            snoozeUntil: '2099-01-01T00:00:00.000Z',
          },
        },
        { action: 'unsnooze' },
      );
      expect(getUpdatedPolicy()).toBeUndefined();
    });
  });
});

describe('GET /:id/effective-policy', () => {
  test('serves the container effective policy from the store, the registry and the update mode', () => {
    storeContainer.getContainer.mockReturnValue({
      id: 'c1',
      labels: { 'dd.group': 'payments' },
      details: { env: [{ key: 'API_SECRET', value: 'shh' }] }, // gitleaks:allow — fixture value
    });
    const handler = getHandler('get', '/:id/effective-policy');
    const res = createResponse();

    handler({ params: { id: 'c1' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.group).toEqual({
      name: 'payments',
      label: 'dd.group',
      policyId: null,
      revision: null,
    });
    expect(body.actions.updateMode).toEqual({ value: 'auto', source: 'global', global: 'auto' });
    expect(JSON.stringify(body)).not.toContain('shh');
  });

  test('is 404 for a container the store does not know', () => {
    storeContainer.getContainer.mockReturnValue(undefined);
    const res = createResponse();

    getHandler('get', '/:id/effective-policy')({ params: { id: 'missing' } }, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});
