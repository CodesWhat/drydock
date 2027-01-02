import { createMockRequest, createMockResponse } from '../test/helpers.js';
import * as requestUpdate from '../updates/request-update.js';
import { toApiContainer } from './container/shared.js';
import { validateOpenApiJsonResponse } from './openapi-contract.js';

const {
  mockRouter,
  mockGetContainer,
  mockUpdateContainer,
  mockMarkPendingFreshStateAfterManualUpdate,
  mockGetState,
  mockGetAgent,
  mockInsertAudit,
  mockGetAuditCounter,
  mockGetContainerActionsCounter,
  mockGetServerConfiguration,
  mockMarkOperationTerminal,
} = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), post: vi.fn() },
  mockGetContainer: vi.fn(),
  mockUpdateContainer: vi.fn((c) => c),
  mockMarkPendingFreshStateAfterManualUpdate: vi.fn(),
  mockGetState: vi.fn(),
  mockGetAgent: vi.fn(),
  mockInsertAudit: vi.fn(),
  mockGetAuditCounter: vi.fn(),
  mockGetContainerActionsCounter: vi.fn(),
  mockGetServerConfiguration: vi.fn(() => ({ feature: { containeractions: true } })),
  mockMarkOperationTerminal: vi.fn(),
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('../store/container', () => ({
  getContainer: mockGetContainer,
  updateContainer: mockUpdateContainer,
  markPendingFreshStateAfterManualUpdate: mockMarkPendingFreshStateAfterManualUpdate,
}));

vi.mock('../registry', () => ({
  getState: mockGetState,
}));

vi.mock('../agent/manager', () => ({
  getAgent: mockGetAgent,
}));

vi.mock('../store/audit', () => ({
  insertAudit: mockInsertAudit,
}));

vi.mock('../prometheus/audit', () => ({
  getAuditCounter: mockGetAuditCounter,
}));

vi.mock('../prometheus/container-actions', () => ({
  getContainerActionsCounter: mockGetContainerActionsCounter,
}));

vi.mock('../configuration', () => ({
  getServerConfiguration: mockGetServerConfiguration,
  getVersion: vi.fn(() => 'test-version'),
  getCrossHostOrderingEnabled: vi.fn(() => false),
  isRelativeSecurityGateEnabled: vi.fn(() => false),
  getCrossHostWaitTimeoutMs: vi.fn((defaultMs: number) => defaultMs),
}));

vi.mock('../store/update-operation', () => ({
  listActiveOperations: vi.fn(() => []),
  insertOperation: vi.fn((op) => ({ id: op.id || 'op-mock', ...op })),
  updateOperation: vi.fn(),
  markOperationTerminal: mockMarkOperationTerminal,
  getOperationById: vi.fn(),
  getOperationsByContainerIdentity: vi.fn(() => []),
  getOperationsByContainerId: vi.fn(() => []),
  getInProgressOperationByContainerIdentity: vi.fn(),
  getInProgressOperationByContainerId: vi.fn(),
  getActiveOperationByContainerIdentity: vi.fn(),
  getActiveOperationByContainerId: vi.fn(),
  getRecentTerminalSucceededOperationByContainerIdentity: vi.fn(),
  hasOtherActiveOperationByContainerIdentity: vi.fn(() => false),
}));

vi.mock('../log', () => ({
  default: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })) },
}));

import { getUpdateLockSnapshot } from '../updates/update-locks.js';
import * as containerActionsRouter from './container-actions.js';

function getHandler(method, path) {
  containerActionsRouter.init();
  const call = mockRouter[method].mock.calls.find((c) => c[0] === path);
  return call[1];
}

async function flushAcceptedUpdateWork() {
  await Promise.resolve();
  await Promise.resolve();
}

function createDockerTrigger(overrides = {}) {
  const mockDockerContainer = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    restart: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Status: 'running' } }),
  };
  return {
    trigger: {
      type: 'docker',
      getWatcher: vi.fn(() => ({
        dockerApi: {
          listContainers: vi.fn().mockResolvedValue([]),
          getContainer: vi.fn(() => mockDockerContainer),
        },
      })),
      ...overrides,
    },
    dockerContainer: mockDockerContainer,
  };
}

describe('Container Actions Router', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockUpdateContainer.mockImplementation((c) => c);
    mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: true } });
    const mockAuditInc = vi.fn();
    mockGetAuditCounter.mockReturnValue({ inc: mockAuditInc });
    const mockActionsInc = vi.fn();
    mockGetContainerActionsCounter.mockReturnValue({ inc: mockActionsInc });
  });

  describe('init', () => {
    test('should register routes', () => {
      containerActionsRouter.init();
      expect(mockRouter.use).toHaveBeenCalledWith('nocache-middleware');
      expect(mockRouter.post).toHaveBeenCalledWith('/update', expect.any(Function));
      expect(mockRouter.post).toHaveBeenCalledWith('/:id/start', expect.any(Function));
      expect(mockRouter.post).toHaveBeenCalledWith('/:id/stop', expect.any(Function));
      expect(mockRouter.post).toHaveBeenCalledWith('/:id/restart', expect.any(Function));
      expect(mockRouter.post).toHaveBeenCalledWith('/:id/update', expect.any(Function));
    });
  });

  describe('startContainer', () => {
    test('should start container successfully', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger, dockerContainer } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(dockerContainer.start).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container started successfully',
        result: expect.any(Object),
      });
      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/containers/{id}/start',
        method: 'post',
        statusCode: '200',
        payload: res.json.mock.calls[0][0],
      });
      expect(contractValidation.valid).toBe(true);
      expect(contractValidation.errors).toStrictEqual([]);
    });

    test('should return 404 when container not found', async () => {
      mockGetContainer.mockReturnValue(undefined);

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'missing' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
    });

    test('should return 404 when no docker trigger found', async () => {
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'nginx' });
      mockGetState.mockReturnValue({ trigger: {} });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No docker trigger found'),
        code: 'not-found',
      });
    });

    test('should start an agent-owned container whose agent advertises controller docker transport', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        agent: 'edge-1',
        watcher: 'docker-watcher-1',
      };
      mockGetContainer.mockReturnValue(container);
      const { trigger, dockerContainer } = createDockerTrigger({ agent: 'edge-1' });
      mockGetState.mockReturnValue({ trigger: { 'docker.edge-1': trigger } });
      const hasControllerDockerTransport = vi.fn(
        (watcher: string) => watcher === 'docker-watcher-1',
      );
      mockGetAgent.mockReturnValue({ hasControllerDockerTransport });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(dockerContainer.start).toHaveBeenCalled();
      expect(hasControllerDockerTransport).toHaveBeenCalledWith('docker-watcher-1');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container started successfully',
        result: expect.any(Object),
      });
    });

    test('should return 404 when a capable agent has no docker trigger registered yet', async () => {
      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        agent: 'edge-1',
        watcher: 'edge-1',
      });
      mockGetState.mockReturnValue({ trigger: {} });
      mockGetAgent.mockReturnValue({ hasControllerDockerTransport: vi.fn(() => true) });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No docker trigger found'),
        code: 'not-found',
      });
    });

    test('should return 404, not 501, when the agent is unknown or disconnected', async () => {
      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        agent: 'edge-1',
        watcher: 'edge-1',
      });
      mockGetState.mockReturnValue({ trigger: {} });
      mockGetAgent.mockReturnValue(undefined);

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No docker trigger found'),
        code: 'not-found',
      });
    });

    test('should return 501 when the agent-owned container agent lacks controller docker transport', async () => {
      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        agent: 'edge-1',
        watcher: 'edge-1',
      });
      mockGetState.mockReturnValue({ trigger: {} });
      mockGetAgent.mockReturnValue({ hasControllerDockerTransport: vi.fn(() => false) });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(501);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining("container's agent connection"),
        code: 'not-implemented',
      });
    });

    test('should return 501, not 500, when a legacy incapable AgentTrigger is registered for the container', async () => {
      const legacyAgentTrigger = {
        type: 'docker',
        agent: 'edge-1',
        getWatcher: vi.fn(() => {
          throw new Error(
            'AgentTrigger docker.edge-1 cannot provide local Docker capability getWatcher; the agent does not advertise controller Docker transport',
          );
        }),
      };
      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        agent: 'edge-1',
        watcher: 'edge-1',
      });
      mockGetState.mockReturnValue({ trigger: { 'docker.edge-1': legacyAgentTrigger } });
      mockGetAgent.mockReturnValue({ hasControllerDockerTransport: vi.fn(() => false) });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(legacyAgentTrigger.getWatcher).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(501);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining("container's agent connection"),
        code: 'not-implemented',
      });
    });

    test('should return 403 when feature flag is disabled', async () => {
      mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: false } });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Container actions are disabled',
        code: 'forbidden',
      });
    });

    test('should return 500 when Docker API throws error', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger, dockerContainer } = createDockerTrigger();
      dockerContainer.start.mockRejectedValue(new Error('container already started'));
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to complete container action',
        code: 'internal-error',
      });
    });

    test('should stringify non-Error Docker API failures', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger, dockerContainer } = createDockerTrigger();
      dockerContainer.start.mockRejectedValue('start failed as string');
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to complete container action',
        code: 'internal-error',
      });
    });

    test('should insert audit entry on success', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockInsertAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'container-start',
          containerName: 'nginx',
          status: 'success',
        }),
      );
    });

    test('should insert audit entry on error', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger, dockerContainer } = createDockerTrigger();
      dockerContainer.start.mockRejectedValue(new Error('Docker error'));
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockInsertAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'container-start',
          status: 'error',
          details: 'Docker error',
        }),
      );
    });

    test('should increment counters on success', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const mockAuditInc = vi.fn();
      mockGetAuditCounter.mockReturnValue({ inc: mockAuditInc });
      const mockActionsInc = vi.fn();
      mockGetContainerActionsCounter.mockReturnValue({ inc: mockActionsInc });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockAuditInc).toHaveBeenCalledWith({ action: 'container-start' });
      expect(mockActionsInc).toHaveBeenCalledWith({ action: 'container-start' });
    });

    test('should return original container when status refresh lookups are unavailable', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer
        .mockReturnValueOnce(container)
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(undefined);
      const { trigger } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/start');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockUpdateContainer).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container started successfully',
        result: container,
      });
    });
  });

  describe('stop timeout passthrough', () => {
    test.each([
      ['stop', '/:id/stop'],
      ['restart', '/:id/restart'],
    ] as const)('%s passes the container StopTimeout as t', async (method, route) => {
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'db', image: { name: 'db' } });
      const { trigger, dockerContainer } = createDockerTrigger();
      dockerContainer.inspect.mockResolvedValue({
        State: { Status: 'running' },
        Config: { StopTimeout: 120 },
      });
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const res = createMockResponse();
      await getHandler('post', route)(createMockRequest({ params: { id: 'c1' } }), res);

      expect(dockerContainer[method]).toHaveBeenCalledWith({ t: 120 });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test.each([
      ['stop', '/:id/stop'],
      ['restart', '/:id/restart'],
    ] as const)(
      '%s sends no argument without a StopTimeout and refuses if inspection fails',
      async (method, route) => {
        mockGetContainer.mockReturnValue({ id: 'c1', name: 'db', image: { name: 'db' } });
        const { trigger, dockerContainer } = createDockerTrigger();
        mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

        await getHandler('post', route)(
          createMockRequest({ params: { id: 'c1' } }),
          createMockResponse(),
        );
        expect(dockerContainer[method]).toHaveBeenLastCalledWith();

        dockerContainer.inspect.mockRejectedValueOnce(new Error('inspect unavailable'));
        await getHandler('post', route)(
          createMockRequest({ params: { id: 'c1' } }),
          createMockResponse(),
        );
        expect(dockerContainer[method]).toHaveBeenCalledTimes(1);
      },
    );

    test('start does not inspect before acting', async () => {
      mockGetContainer.mockReturnValue({ id: 'c1', name: 'db', image: { name: 'db' } });
      const { trigger, dockerContainer } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      await getHandler('post', '/:id/start')(
        createMockRequest({ params: { id: 'c1' } }),
        createMockResponse(),
      );

      expect(dockerContainer.start).toHaveBeenCalledWith();
      expect(dockerContainer.inspect).toHaveBeenCalledOnce();
    });
  });

  function createOwnerWithSharers() {
    const { trigger, dockerContainer } = createDockerTrigger();
    const ownerId = 'c1';
    const before = '2026-01-01T00:00:00Z';
    const after = '2026-01-01T00:00:01Z';
    const order: string[] = [];
    const spec = (id: string, name: string, startedAt: string, HostConfig = {}) => ({
      Id: id,
      Name: `/${name}`,
      State: { Running: true, Status: 'running', StartedAt: startedAt },
      HostConfig,
    });
    let owner = spec(ownerId, 'nginx', before);
    dockerContainer.inspect.mockImplementation(async () => owner);
    dockerContainer.restart.mockImplementation(async () => {
      order.push(ownerId);
      owner = spec(ownerId, 'nginx', after);
    });
    const makeSharer = (id: string, name: string, source: string) => {
      const config = { NetworkMode: `container:${source}` };
      let snapshot = spec(id, name, before, config);
      return {
        inspect: vi.fn(async () => snapshot),
        restart: vi.fn(async () => {
          order.push(id);
          snapshot = spec(id, name, after, config);
        }),
      };
    };
    const sidecar = makeSharer('c2', 'sidecar', ownerId);
    const leaf = makeSharer('c3', 'leaf', 'c2');
    const byId = { c1: dockerContainer, c2: sidecar, c3: leaf };
    const dockerApi = {
      listContainers: vi.fn().mockResolvedValue([{ Id: 'c3' }, { Id: 'c2' }, { Id: ownerId }]),
      getContainer: vi.fn((id: string) => byId[id]),
    };
    trigger.getWatcher.mockReturnValue({ dockerApi });
    mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
    mockGetContainer.mockReturnValue({
      id: ownerId,
      name: 'nginx',
      watcher: 'local',
      image: { name: 'nginx' },
    });
    return { dockerApi, dockerContainer, sidecar, leaf, order };
  }

  test('restarts running sharers after the owner in namespace order', async () => {
    const { dockerContainer, sidecar, leaf, order } = createOwnerWithSharers();
    const heldDuringWrites: string[][] = [];
    for (const handle of [dockerContainer, sidecar, leaf]) {
      const restart = handle.restart.getMockImplementation()!;
      handle.restart.mockImplementation(async () => {
        heldDuringWrites.push(getUpdateLockSnapshot().held.sort());
        await restart();
      });
    }
    const res = createMockResponse();

    await getHandler('post', '/:id/restart')(createMockRequest({ params: { id: 'c1' } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(order).toEqual(['c1', 'c2', 'c3']);
    const expectedLocks = [
      'container:local:leaf',
      'container:local:nginx',
      'container:local:sidecar',
    ];
    expect(heldDuringWrites).toEqual([expectedLocks, expectedLocks, expectedLocks]);
    expect(getUpdateLockSnapshot().held).toEqual([]);
  });

  test('refuses a restart if a new running sharer appears before acquiring its lock', async () => {
    const { dockerApi, dockerContainer } = createOwnerWithSharers();
    dockerApi.listContainers.mockResolvedValueOnce([{ Id: 'c1' }]);
    const res = createMockResponse();

    await getHandler('post', '/:id/restart')(createMockRequest({ params: { id: 'c1' } }), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(dockerContainer.restart).not.toHaveBeenCalled();
  });

  test('does not restart a sharer that was already stopped', async () => {
    const { sidecar, leaf, order } = createOwnerWithSharers();
    leaf.inspect.mockResolvedValue({
      ...(await leaf.inspect()),
      State: { Running: false, Status: 'exited', StartedAt: '2026-01-01T00:00:00Z' },
    });
    const res = createMockResponse();

    await getHandler('post', '/:id/restart')(createMockRequest({ params: { id: 'c1' } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(order).toEqual(['c1', 'c2']);
    expect(sidecar.restart).toHaveBeenCalledOnce();
    expect(leaf.restart).not.toHaveBeenCalled();
  });

  test('names failed sharer restarts in the response and audit', async () => {
    const { sidecar, leaf } = createOwnerWithSharers();
    sidecar.restart.mockRejectedValue(new Error('namespace unavailable'));
    const res = createMockResponse();

    await getHandler('post', '/:id/restart')(createMockRequest({ params: { id: 'c1' } }), res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Unable to restart sidecar (namespace unavailable)'),
      }),
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.stringContaining('Skipped leaf'),
      }),
    );
    expect(leaf.restart).not.toHaveBeenCalled();
  });

  test('names running sharers in the response and audit when stopping their owner', async () => {
    const { order } = createOwnerWithSharers();
    const res = createMockResponse();

    await getHandler('post', '/:id/stop')(createMockRequest({ params: { id: 'c1' } }), res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringMatching(/sharing its network, PID or IPC namespace:.*sidecar.*leaf/),
      }),
    );
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.stringMatching(/sharing its network, PID or IPC namespace:.*sidecar.*leaf/),
      }),
    );
    expect(order).toEqual([]);
  });

  test.each(['stop', 'restart'])(
    'refuses to %s a container whose PID namespace Drydock is in',
    async (method) => {
      const { dockerContainer, sidecar } = createOwnerWithSharers();
      sidecar.inspect.mockResolvedValue({
        ...(await sidecar.inspect()),
        Name: '/drydock',
        Config: { Image: 'ghcr.io/codeswhat/drydock:latest' },
        HostConfig: { PidMode: 'container:c1' },
      });
      const res = createMockResponse();

      await getHandler('post', `/:id/${method}`)(createMockRequest({ params: { id: 'c1' } }), res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining("nginx can't be stopped or replaced by Drydock"),
        }),
      );
      expect(mockInsertAudit).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
      expect(dockerContainer[method]).not.toHaveBeenCalled();
    },
  );

  test.each(['stop', 'restart'])(
    'goes on with %s when a possible sharer cannot be inspected',
    async (method) => {
      const { dockerContainer, sidecar } = createOwnerWithSharers();
      sidecar.inspect.mockRejectedValue(new Error('access denied'));
      const res = createMockResponse();

      await getHandler('post', `/:id/${method}`)(createMockRequest({ params: { id: 'c1' } }), res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(dockerContainer[method]).toHaveBeenCalledTimes(1);
    },
  );

  describe('stopContainer', () => {
    test('should stop container successfully', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger, dockerContainer } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/stop');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(dockerContainer.stop).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container stopped successfully',
        result: expect.any(Object),
      });
    });

    test('should return 403 when feature flag is disabled', async () => {
      mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: false } });

      const handler = getHandler('post', '/:id/stop');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Container actions are disabled',
        code: 'forbidden',
      });
    });

    test('should return 500 when Docker API throws error', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger, dockerContainer } = createDockerTrigger();
      dockerContainer.stop.mockRejectedValue(new Error('stop failed'));
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/stop');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to complete container action',
        code: 'internal-error',
      });
    });
  });

  describe('restartContainer', () => {
    test('should restart container successfully', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger, dockerContainer } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/restart');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(dockerContainer.restart).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container restarted successfully',
        result: expect.any(Object),
      });
    });

    test('should return 403 when feature flag is disabled', async () => {
      mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: false } });

      const handler = getHandler('post', '/:id/restart');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Container actions are disabled',
        code: 'forbidden',
      });
    });

    test('should insert audit entry with correct action', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/restart');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(mockInsertAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'container-restart',
          status: 'success',
        }),
      );
    });

    test('should return 500 when Docker API throws error', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      mockGetContainer.mockReturnValue(container);
      const { trigger, dockerContainer } = createDockerTrigger();
      dockerContainer.restart.mockRejectedValue(new Error('restart failed'));
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/restart');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to complete container action',
        code: 'internal-error',
      });
    });
  });

  describe.each([
    {
      route: '/:id/start',
      method: 'start',
      auditAction: 'container-start',
      message: 'Container started successfully',
    },
    {
      route: '/:id/stop',
      method: 'stop',
      auditAction: 'container-stop',
      message: 'Container stopped successfully',
    },
    {
      route: '/:id/restart',
      method: 'restart',
      auditAction: 'container-restart',
      message: 'Container restarted successfully',
    },
  ] as const)('$method refresh failures', ({ route, method, auditAction, message }) => {
    test('keeps authoritative action success when inspect rejects', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      const latestContainer = { ...container, status: 'running' };
      mockGetContainer.mockReturnValueOnce(container).mockReturnValue(latestContainer);
      const { trigger, dockerContainer } = createDockerTrigger();
      dockerContainer[method].mockImplementationOnce(async () => {
        dockerContainer.inspect.mockRejectedValue(
          method === 'stop' ? 'inspect unavailable' : new Error('inspect unavailable'),
        );
      });
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
      const actionCounter = vi.fn();
      mockGetContainerActionsCounter.mockReturnValue({ inc: actionCounter });

      const handler = getHandler('post', route);
      const res = createMockResponse();
      await handler(createMockRequest({ params: { id: 'c1' } }), res);

      expect(dockerContainer[method]).toHaveBeenCalledOnce();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ message, result: latestContainer });
      expect(mockInsertAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: auditAction, status: 'success' }),
      );
      expect(mockInsertAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: auditAction, status: 'error' }),
      );
      expect(actionCounter).toHaveBeenCalledOnce();
    });

    test('serves the same redacted, projected container as the detail route', async () => {
      const stored = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        details: { env: [{ key: 'DB_PASSWORD', value: 'hunter2' }] },
      };
      mockGetContainer.mockReturnValue(stored);
      const { trigger } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
      const res = createMockResponse();

      await getHandler('post', route)(createMockRequest({ params: { id: 'c1' } }), res);

      const { result } = res.json.mock.calls[0][0];
      expect(result).toEqual(toApiContainer(stored));
      expect(JSON.stringify(result)).not.toContain('hunter2');
    });

    test('serves the projected label-owned sources, never the declared layer', async () => {
      const labelOwned = {
        v: 1,
        declared: { displayName: 'Declared' },
        declaredSources: { displayName: 'label' },
        sources: { displayName: 'override' },
      };
      const stored = { id: 'c1', name: 'nginx', image: { name: 'nginx' }, labelOwned };
      mockGetContainer.mockReturnValue(stored);
      const { trigger, dockerContainer } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
      for (const inspect of ['resolves', 'rejects'] as const) {
        if (inspect === 'rejects') {
          dockerContainer[method].mockImplementationOnce(async () => {
            dockerContainer.inspect.mockRejectedValue(new Error('inspect unavailable'));
          });
        }
        const res = createMockResponse();
        await getHandler('post', route)(createMockRequest({ params: { id: 'c1' } }), res);

        const { result } = res.json.mock.calls[0][0];
        expect(result.labelOwned).toBeUndefined();
        expect(result.labelOwnedSources).toEqual({ displayName: 'override' });
      }
    });

    test('keeps authoritative action success when refreshed state cannot be stored', async () => {
      const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' } };
      const preRefreshContainer = { ...container, status: 'stale' };
      const latestContainer = { ...container, status: 'running' };
      const expectedContainer = method === 'restart' ? container : latestContainer;
      mockGetContainer
        .mockReturnValueOnce(container)
        .mockReturnValueOnce(preRefreshContainer)
        .mockReturnValue(method === 'restart' ? undefined : latestContainer);
      mockUpdateContainer.mockImplementationOnce(() => {
        throw new Error('store unavailable');
      });
      const { trigger, dockerContainer } = createDockerTrigger();
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
      const actionCounter = vi.fn();
      mockGetContainerActionsCounter.mockReturnValue({ inc: actionCounter });

      const handler = getHandler('post', route);
      const res = createMockResponse();
      await handler(createMockRequest({ params: { id: 'c1' } }), res);

      expect(dockerContainer[method]).toHaveBeenCalledOnce();
      expect(dockerContainer.inspect).toHaveBeenCalledTimes(method === 'start' ? 1 : 2);
      expect(mockUpdateContainer).toHaveBeenCalledOnce();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ message, result: expectedContainer });
      expect(mockInsertAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: auditAction, status: 'success' }),
      );
      expect(mockInsertAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: auditAction, status: 'error' }),
      );
      expect(actionCounter).toHaveBeenCalledOnce();
    });
  });

  describe('updateContainer', () => {
    test('should accept update immediately and leave lifecycle side effects to event sinks', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        result: { digest: 'sha256:new' },
        updateAvailable: true,
      };
      const clearedContainer = {
        ...container,
        image: { name: 'nginx:latest' },
        result: undefined,
        updateAvailable: false,
      };
      mockGetContainer
        .mockReturnValueOnce(container) // initial lookup
        .mockReturnValueOnce(container) // post-trigger check (still has updateAvailable)
        .mockReturnValueOnce(clearedContainer); // after updateContainer clears flag
      mockUpdateContainer.mockReturnValue(clearedContainer);
      const mockTriggerFn = vi.fn().mockResolvedValue(undefined);
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container update accepted',
        operationId: expect.any(String),
      });
      const accepted = res.json.mock.calls[0][0];
      expect(mockTriggerFn).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1', name: 'nginx' }),
        expect.objectContaining({ operationId: accepted.operationId }),
      );
      await flushAcceptedUpdateWork();
      expect(mockUpdateContainer).not.toHaveBeenCalledWith(
        expect.objectContaining({ result: undefined, updateAvailable: false }),
      );
      expect(mockMarkPendingFreshStateAfterManualUpdate).not.toHaveBeenCalled();
      expect(mockInsertAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'container-update',
          containerName: 'nginx',
          status: 'success',
        }),
      );
      const contractValidation = validateOpenApiJsonResponse({
        path: '/api/v1/containers/{id}/update',
        method: 'post',
        statusCode: '202',
        payload: accepted,
      });
      expect(contractValidation.valid).toBe(true);
      expect(contractValidation.errors).toStrictEqual([]);
    });

    test('should ignore client-authored batch queue metadata on single accepted updates', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const mockTriggerFn = vi.fn().mockResolvedValue(undefined);
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
      const updateOperationStore = await import('../store/update-operation');

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({
        params: { id: 'c1' },
        body: {
          batchId: 'batch-1',
          queuePosition: 2,
          queueTotal: 4,
        },
      });
      const res = createMockResponse();
      await handler(req, res);

      expect(updateOperationStore.insertOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          containerId: 'c1',
          containerName: 'nginx',
          status: 'queued',
          phase: 'queued',
        }),
        expect.objectContaining({ skipChangeEvent: true }),
      );
      expect(updateOperationStore.insertOperation).not.toHaveBeenCalledWith(
        expect.objectContaining({
          batchId: expect.any(String),
        }),
        expect.anything(),
      );
    });

    test('should accept update immediately with a dockercompose trigger', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        result: { digest: 'sha256:new' },
        updateAvailable: true,
      };
      const clearedContainer = {
        ...container,
        image: { name: 'nginx:latest' },
        result: undefined,
        updateAvailable: false,
      };
      mockGetContainer
        .mockReturnValueOnce(container) // initial lookup
        .mockReturnValueOnce(container) // post-trigger check
        .mockReturnValueOnce(clearedContainer); // after clearing flag
      mockUpdateContainer.mockReturnValue(clearedContainer);
      const mockTriggerFn = vi.fn().mockResolvedValue(undefined);
      const trigger = {
        type: 'dockercompose',
        trigger: mockTriggerFn,
        getId: () => 'dockercompose.default',
      };
      mockGetState.mockReturnValue({ trigger: { 'dockercompose.default': trigger } });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(202);
      const accepted = res.json.mock.calls[0][0];
      expect(mockTriggerFn).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1', name: 'nginx' }),
        expect.objectContaining({ operationId: accepted.operationId }),
      );
      await flushAcceptedUpdateWork();
      expect(mockUpdateContainer).not.toHaveBeenCalledWith(
        expect.objectContaining({ result: undefined, updateAvailable: false }),
      );
      expect(mockMarkPendingFreshStateAfterManualUpdate).not.toHaveBeenCalled();
    });

    test('should not clear updateAvailable when the post-trigger container is already up to date', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      const updatedContainer = {
        ...container,
        image: { name: 'nginx:latest' },
        updateAvailable: false,
      };
      mockGetContainer
        .mockReturnValueOnce(container)
        .mockReturnValueOnce(updatedContainer)
        .mockReturnValueOnce(updatedContainer);
      const mockTriggerFn = vi.fn().mockResolvedValue(undefined);
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(202);
      const accepted = res.json.mock.calls[0][0];
      expect(mockTriggerFn).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1', name: 'nginx' }),
        expect.objectContaining({ operationId: accepted.operationId }),
      );
      await flushAcceptedUpdateWork();
      expect(mockUpdateContainer).not.toHaveBeenCalled();
    });

    test('should select the dockercompose trigger matching container compose labels', async () => {
      const container = {
        id: 'c1',
        name: 'apprise',
        image: { name: 'apprise' },
        updateAvailable: true,
        labels: {
          'com.docker.compose.project.config_files': '/opt/drydock/test/monitoring.yml',
        },
      };
      const updatedContainer = { ...container, image: { name: 'apprise:latest' } };
      mockGetContainer.mockReturnValueOnce(container).mockReturnValueOnce(updatedContainer);

      const mysqlTriggerFn = vi.fn().mockResolvedValue(undefined);
      const monitoringTriggerFn = vi.fn().mockResolvedValue(undefined);
      const mysqlTrigger = {
        type: 'dockercompose',
        configuration: { file: '/opt/drydock/test/mysql.yml' },
        getDefaultComposeFilePath: vi.fn(() => '/opt/drydock/test/mysql.yml'),
        getComposeFilesForContainer: vi.fn(() => ['/opt/drydock/test/monitoring.yml']),
        trigger: mysqlTriggerFn,
        getId: () => 'dockercompose.mysql',
      };
      const monitoringTrigger = {
        type: 'dockercompose',
        configuration: { file: '/opt/drydock/test/monitoring.yml' },
        getDefaultComposeFilePath: vi.fn(() => '/opt/drydock/test/monitoring.yml'),
        getComposeFilesForContainer: vi.fn(() => ['/opt/drydock/test/monitoring.yml']),
        trigger: monitoringTriggerFn,
        getId: () => 'dockercompose.monitoring',
      };
      mockGetState.mockReturnValue({
        trigger: {
          'dockercompose.mysql': mysqlTrigger,
          'dockercompose.monitoring': monitoringTrigger,
        },
      });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(202);
      const accepted = res.json.mock.calls[0][0];
      expect(monitoringTriggerFn).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1', name: 'apprise' }),
        expect.objectContaining({ operationId: accepted.operationId }),
      );
      expect(mysqlTriggerFn).not.toHaveBeenCalled();
      await flushAcceptedUpdateWork();
    });

    test('should return 404 when container not found', async () => {
      mockGetContainer.mockReturnValue(undefined);

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'missing' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
    });

    test('should return 400 when no update available', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: false,
      };
      mockGetContainer.mockReturnValue(container);

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'No update available for this container',
        code: 'bad-request',
      });
    });

    test('should return 409 when target is a temporary rollback -old container', async () => {
      const container = {
        id: 'c1',
        name: 'nginx-old-1773933154786',
        image: { name: 'nginx', tag: { value: '1.0.0' } },
        result: { tag: '1.1.0' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const mockTriggerFn = vi.fn().mockResolvedValue(undefined);
      const trigger = {
        type: 'docker',
        trigger: mockTriggerFn,
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.default',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('rollback container'),
        code: 'conflict',
      });
      expect(mockTriggerFn).not.toHaveBeenCalled();
    });

    test('should return 409 when update is blocked by a security scan', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx', tag: { value: '1.0.0' } },
        result: { tag: '1.1.0' },
        updateAvailable: true,
        security: {
          scan: {
            status: 'blocked',
          },
        },
      };
      mockGetContainer.mockReturnValue(container);
      const trigger = {
        type: 'docker',
        trigger: vi.fn(),
        agent: undefined,
        configuration: { threshold: 'all' },
        getId: () => 'docker.default',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('Security scan is blocking this update'),
        code: 'conflict',
      });
    });

    test('should return 409 when a fresh update operation is already active for the container', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const updateOperationStore = await import('../store/update-operation');
      (
        updateOperationStore.getActiveOperationByContainerId as ReturnType<typeof vi.fn>
      ).mockReturnValue({
        id: 'op-active',
        containerId: 'c1',
        containerName: 'nginx',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-09T12:00:00.000Z',
      });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(updateOperationStore.getActiveOperationByContainerId).toHaveBeenCalledWith('c1', {
        agent: undefined,
      });
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Container update already in progress',
        code: 'conflict',
      });
      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
    });

    test('should return 409 when a legacy queued update is already tracked by container name', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const updateOperationStore = await import('../store/update-operation');
      (
        updateOperationStore.getActiveOperationByContainerIdentity as ReturnType<typeof vi.fn>
      ).mockReturnValue({
        id: 'op-queued',
        containerName: 'nginx',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-09T12:00:00.000Z',
      });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(updateOperationStore.getActiveOperationByContainerId).toHaveBeenCalledWith('c1', {
        agent: undefined,
      });
      // No identityKey on the container fixture, so the identity-scoped lookup
      // is called with undefined — the guard inside it then never matches.
      expect(updateOperationStore.getActiveOperationByContainerIdentity).toHaveBeenCalledWith(
        undefined,
      );
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Container update already queued',
        code: 'conflict',
      });
    });

    test('should block a name-based operation whose container id is stale (post-recreate)', async () => {
      // Issue #410 Part A: after a container is recreated its id changes, so the
      // in-flight op's containerId no longer matches the live container. The by-id
      // lookup misses and the by-name fallback must still block the duplicate
      // request. Even when the recreated container reports no update available,
      // the active-operation gate fires before the updateAvailable check.
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: false,
      };
      mockGetContainer.mockReturnValue(container);
      const updateOperationStore = await import('../store/update-operation');
      (
        updateOperationStore.getActiveOperationByContainerIdentity as ReturnType<typeof vi.fn>
      ).mockReturnValue({
        id: 'op-stale-id',
        containerId: 'c0-pre-recreate',
        containerName: 'nginx',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-09T12:00:00.000Z',
      });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(updateOperationStore.getActiveOperationByContainerId).toHaveBeenCalledWith('c1', {
        agent: undefined,
      });
      // No identityKey on the container fixture, so the identity-scoped lookup
      // is called with undefined — the guard inside it then never matches.
      expect(updateOperationStore.getActiveOperationByContainerIdentity).toHaveBeenCalledWith(
        undefined,
      );
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Container update already queued',
        code: 'conflict',
      });
      expect(updateOperationStore.insertOperation).not.toHaveBeenCalled();
    });

    test('should return 404 when no docker trigger found', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      mockGetState.mockReturnValue({ trigger: {} });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('No docker trigger found'),
        code: 'not-found',
      });
    });

    test('should return 403 when feature flag is disabled', async () => {
      mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: false } });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Container actions are disabled',
        code: 'forbidden',
      });
    });

    test('should return 500 when update acceptance throws unexpectedly', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      mockGetState.mockReturnValue({
        trigger: {
          'docker.default': { type: 'docker', trigger: vi.fn() },
        },
      });
      const spy = vi
        .spyOn(requestUpdate, 'requestContainerUpdate')
        .mockRejectedValueOnce(new Error('accept blew up'));

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);
      spy.mockRestore();

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to accept container update',
        code: 'internal-error',
      });
    });

    test('should return 500 when update acceptance throws a non-Error value', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      mockGetState.mockReturnValue({
        trigger: {
          'docker.default': { type: 'docker', trigger: vi.fn() },
        },
      });
      const spy = vi
        .spyOn(requestUpdate, 'requestContainerUpdate')
        .mockRejectedValueOnce('accept blew up as string');

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);
      spy.mockRestore();

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to accept container update',
        code: 'internal-error',
      });
    });

    test('should accept update and let the lifecycle event sink record asynchronous trigger errors', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const mockTriggerFn = vi.fn().mockRejectedValue(new Error('pull failed'));
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container update accepted',
        operationId: expect.any(String),
      });
      await flushAcceptedUpdateWork();
      expect(mockInsertAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'container-update',
          status: 'error',
          details: 'pull failed',
        }),
      );
    });

    test('should mark a still-queued accepted update as failed when the trigger throws early', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const mockTriggerFn = vi.fn().mockRejectedValue(new Error('Security scan blocked update'));
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
      const updateOperationStore = await import('../store/update-operation');
      (updateOperationStore.getOperationById as ReturnType<typeof vi.fn>).mockImplementation(
        (id: string) => ({
          id,
          status: 'queued',
          phase: 'queued',
        }),
      );

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      const accepted = res.json.mock.calls[0][0];
      await flushAcceptedUpdateWork();

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        accepted.operationId,
        {
          status: 'failed',
          phase: 'failed',
          lastError: 'Security scan blocked update',
        },
      );
    });

    test('should stringify a still-queued accepted update failure when the trigger throws a string', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const mockTriggerFn = vi.fn().mockRejectedValue('Security scan blocked update');
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
      const updateOperationStore = await import('../store/update-operation');
      (updateOperationStore.getOperationById as ReturnType<typeof vi.fn>).mockImplementation(
        (id: string) => ({
          id,
          status: 'queued',
          phase: 'queued',
        }),
      );

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      const accepted = res.json.mock.calls[0][0];
      await flushAcceptedUpdateWork();

      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith(
        accepted.operationId,
        {
          status: 'failed',
          phase: 'failed',
          lastError: 'Security scan blocked update',
        },
      );
    });

    test('should not insert route-level audit entry on success', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const mockTriggerFn = vi.fn().mockResolvedValue(undefined);
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(202);
      await flushAcceptedUpdateWork();
      expect(mockInsertAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'container-update',
          containerName: 'nginx',
          status: 'success',
        }),
      );
    });

    test('should not insert route-level audit entry on error', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const mockTriggerFn = vi.fn().mockRejectedValue(new Error('Docker error'));
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(202);
      await flushAcceptedUpdateWork();
      expect(mockInsertAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'container-update',
          status: 'error',
          details: 'Docker error',
        }),
      );
    });

    test('should increment counters on success', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const mockTriggerFn = vi.fn().mockResolvedValue(undefined);
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const mockAuditInc = vi.fn();
      mockGetAuditCounter.mockReturnValue({ inc: mockAuditInc });
      const mockActionsInc = vi.fn();
      mockGetContainerActionsCounter.mockReturnValue({ inc: mockActionsInc });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(202);
      await flushAcceptedUpdateWork();
      expect(mockAuditInc).not.toHaveBeenCalledWith({ action: 'container-update' });
      expect(mockActionsInc).toHaveBeenCalledWith({ action: 'container-update' });
    });

    test('should stringify non-Error trigger failures after accepting the update request', async () => {
      const container = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      mockGetContainer.mockReturnValue(container);
      const mockTriggerFn = vi.fn().mockRejectedValue('update failed as string');
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/:id/update');
      const req = createMockRequest({ params: { id: 'c1' } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(202);
      await flushAcceptedUpdateWork();
      expect(mockInsertAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'container-update',
          status: 'error',
          details: 'update failed as string',
        }),
      );
    });
  });

  describe('updateContainers', () => {
    test('should return 403 when bulk updates are disabled', async () => {
      mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: false } });

      const handler = getHandler('post', '/update');
      const req = createMockRequest({ body: { containerIds: ['c1'] } });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Container actions are disabled',
        code: 'forbidden',
      });
    });

    test('should return 400 when bulk body is missing containerIds', async () => {
      const handler = getHandler('post', '/update');
      const req = createMockRequest({ body: undefined });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'containerIds must be a non-empty array of container ids',
        code: 'bad-request',
      });
    });

    test('should return 400 when bulk body normalizes to no valid ids', async () => {
      const handler = getHandler('post', '/update');
      const req = createMockRequest({
        body: { containerIds: [' ', '\n', 123, null] },
      });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'containerIds must be a non-empty array of container ids',
        code: 'bad-request',
      });
    });

    test('should return 400 when bulk containerIds is not an array', async () => {
      const handler = getHandler('post', '/update');
      const req = createMockRequest({
        body: { containerIds: 'nginx' },
      });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'containerIds must be a non-empty array of container ids',
        code: 'bad-request',
      });
    });

    test('should accept a bulk update request and return accepted and rejected containers', async () => {
      const nginx = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      const redis = {
        id: 'c2',
        name: 'redis',
        image: { name: 'redis' },
        updateAvailable: false,
      };
      mockGetContainer.mockImplementation((id: string) => {
        if (id === 'c1') {
          return nginx;
        }
        if (id === 'c2') {
          return redis;
        }
        return undefined;
      });
      const mockTriggerFn = vi.fn().mockResolvedValue(undefined);
      const trigger = { type: 'docker', trigger: mockTriggerFn, getId: () => 'docker.default' };
      mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });

      const handler = getHandler('post', '/update');
      const req = createMockRequest({
        body: {
          containerIds: ['c1', 'c2'],
        },
      });
      const res = createMockResponse();
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Container update requests processed',
        accepted: [
          {
            containerId: 'c1',
            containerName: 'nginx',
            operationId: expect.any(String),
          },
        ],
        rejected: [
          {
            containerId: 'c2',
            containerName: 'redis',
            statusCode: 400,
            message: 'No update available for this container',
          },
        ],
      });
      expect(mockTriggerFn).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1', name: 'nginx' }),
        expect.objectContaining({ operationId: expect.any(String) }),
      );
    });

    test('a key restricted to one watcher updates its own containers and rejects the rest as not found', async () => {
      const inScope = {
        id: 'c1',
        name: 'nginx',
        watcher: 'prod',
        image: { name: 'nginx' },
        updateAvailable: true,
      };
      const outOfScope = {
        id: 'c2',
        name: 'redis',
        watcher: 'dev',
        image: { name: 'redis' },
        updateAvailable: true,
      };
      mockGetContainer.mockImplementation((id: string) =>
        [inScope, outOfScope].find((container) => container.id === id),
      );
      const mockTriggerFn = vi.fn().mockResolvedValue(undefined);
      mockGetState.mockReturnValue({
        watcher: {},
        trigger: {
          'docker.default': {
            type: 'docker',
            trigger: mockTriggerFn,
            getId: () => 'docker.default',
          },
        },
      });

      const handler = getHandler('post', '/update');
      const res = createMockResponse();
      await handler(
        createMockRequest({
          body: { containerIds: ['c1', 'c2', 'missing'] },
          principal: {
            kind: 'api-key',
            username: 'bot',
            keyId: 'abcdef012345',
            scopes: ['containers:update'],
            parentKeyId: null,
            restrictions: { watchers: ['prod'] },
          },
        }),
        res,
      );

      expect(res.status).toHaveBeenCalledWith(200);
      const body = (res.json as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as {
        accepted: { containerId: string }[];
        rejected: unknown[];
      };
      expect(body.accepted.map((entry) => entry.containerId)).toEqual(['c1']);
      // An out-of-scope id is the same entry a nonexistent id gets.
      expect(body.rejected).toEqual([
        { containerId: 'c2', containerName: 'c2', statusCode: 404, message: 'Container not found' },
        {
          containerId: 'missing',
          containerName: 'missing',
          statusCode: 404,
          message: 'Container not found',
        },
      ]);
      expect(mockTriggerFn).toHaveBeenCalledTimes(1);
      expect(mockTriggerFn).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1' }),
        expect.anything(),
      );
    });

    test('should let lifecycle event sinks record bulk accepted updates that fail asynchronously', async () => {
      const nginx = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
        result: { digest: 'sha256:new' },
      };
      mockGetContainer.mockReturnValue(nginx);
      const mockTriggerFn = vi.fn().mockRejectedValue(new Error('bulk trigger failed'));
      mockGetState.mockReturnValue({
        trigger: {
          'docker.default': {
            type: 'docker',
            trigger: mockTriggerFn,
            getId: () => 'docker.default',
          },
        },
      });

      const handler = getHandler('post', '/update');
      const req = createMockRequest({
        body: {
          containerIds: ['c1'],
        },
      });
      const res = createMockResponse();
      await handler(req, res);
      await flushAcceptedUpdateWork();

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockInsertAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'container-update',
          status: 'error',
          details: 'bulk trigger failed',
        }),
      );
    });

    test('should dedupe bulk container ids and merge rejected entries from the update layer', async () => {
      const nginx = {
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
        result: { digest: 'sha256:new' },
      };
      const redis = {
        id: 'c2',
        name: 'redis',
        image: { name: 'redis' },
        updateAvailable: false,
      };
      mockGetContainer.mockImplementation((id: string) => {
        if (id === 'c1') {
          return nginx;
        }
        if (id === 'c2') {
          return redis;
        }
        return undefined;
      });
      mockGetState.mockReturnValue({
        trigger: {
          'docker.default': {
            type: 'docker',
            trigger: vi.fn().mockResolvedValue(undefined),
            getId: () => 'docker.default',
          },
        },
      });
      const handler = getHandler('post', '/update');
      const req = createMockRequest({
        body: {
          containerIds: ['c1', 'c1', 'c2', 'missing'],
        },
      });
      const res = createMockResponse();
      await handler(req, res);
      await flushAcceptedUpdateWork();

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          accepted: [
            expect.objectContaining({
              containerId: 'c1',
              containerName: 'nginx',
              operationId: expect.any(String),
            }),
          ],
          rejected: expect.arrayContaining([
            expect.objectContaining({
              containerId: 'missing',
              containerName: 'missing',
              statusCode: 404,
              message: 'Container not found',
            }),
            expect.objectContaining({
              containerId: 'c2',
              containerName: 'redis',
              statusCode: 400,
              message: 'No update available for this container',
            }),
          ]),
        }),
      );
    });

    test('should return 500 when bulk acceptance throws unexpectedly', async () => {
      const spy = vi
        .spyOn(requestUpdate, 'requestContainerUpdates')
        .mockRejectedValueOnce(new Error('bulk blew up'));

      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      });

      const handler = getHandler('post', '/update');
      const req = createMockRequest({ body: { containerIds: ['c1'] } });
      const res = createMockResponse();
      await handler(req, res);
      spy.mockRestore();

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to accept container updates',
        code: 'internal-error',
      });
    });

    test('should return 500 when bulk acceptance throws a non-Error value', async () => {
      const spy = vi
        .spyOn(requestUpdate, 'requestContainerUpdates')
        .mockRejectedValueOnce('bulk blew up as string');

      mockGetContainer.mockReturnValue({
        id: 'c1',
        name: 'nginx',
        image: { name: 'nginx' },
        updateAvailable: true,
      });

      const handler = getHandler('post', '/update');
      const req = createMockRequest({ body: { containerIds: ['c1'] } });
      const res = createMockResponse();
      await handler(req, res);
      spy.mockRestore();

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unable to accept container updates',
        code: 'internal-error',
      });
    });
  });
});
