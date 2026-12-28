import { createMockRequest, createMockResponse } from '../test/helpers.js';

const {
  mockRouter,
  mockGetContainer,
  mockUpdateContainer,
  mockGetState,
  mockGetAgent,
  mockInsertAudit,
  mockGetAuditCounter,
  mockGetContainerActionsCounter,
  mockGetServerConfiguration,
  mockRequestContainerUpdates,
  mockLog,
  childArguments,
} = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), post: vi.fn() },
  mockGetContainer: vi.fn(),
  mockUpdateContainer: vi.fn(),
  mockGetState: vi.fn(),
  mockGetAgent: vi.fn(),
  mockInsertAudit: vi.fn(),
  mockGetAuditCounter: vi.fn(),
  mockGetContainerActionsCounter: vi.fn(),
  mockGetServerConfiguration: vi.fn(),
  mockRequestContainerUpdates: vi.fn(),
  mockLog: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  childArguments: [] as unknown[],
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('../store/container', () => ({
  getContainer: mockGetContainer,
  updateContainer: mockUpdateContainer,
  markPendingFreshStateAfterManualUpdate: vi.fn(),
}));

vi.mock('../registry', () => ({ getState: mockGetState }));
vi.mock('../agent/manager', () => ({ getAgent: mockGetAgent }));
vi.mock('../store/audit', () => ({ insertAudit: mockInsertAudit }));
vi.mock('../prometheus/audit', () => ({ getAuditCounter: mockGetAuditCounter }));
vi.mock('../prometheus/container-actions', () => ({
  getContainerActionsCounter: mockGetContainerActionsCounter,
}));
vi.mock('../configuration', () => ({
  getServerConfiguration: mockGetServerConfiguration,
  getVersion: vi.fn(() => 'test-version'),
}));
vi.mock('../updates/request-update.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../updates/request-update.js')>()),
  requestContainerUpdates: mockRequestContainerUpdates,
}));
vi.mock('../store/update-operation', () => ({
  listActiveOperations: vi.fn(() => []),
  insertOperation: vi.fn((op) => ({ id: op.id || 'op-mock', ...op })),
  updateOperation: vi.fn(),
  markOperationTerminal: vi.fn(),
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
  default: {
    child: vi.fn((bindings: unknown) => {
      childArguments.push(bindings);
      return mockLog;
    }),
  },
}));

import * as containerActionsRouter from './container-actions.js';

function getHandler(path: string) {
  containerActionsRouter.init();
  const call = mockRouter.post.mock.calls.find((c) => c[0] === path);
  return call![1];
}

function createDockerTrigger(inspect: () => Promise<unknown>) {
  const dockerContainer = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    restart: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn(inspect),
  };
  return {
    trigger: {
      type: 'docker',
      getWatcher: vi.fn(() => ({ dockerApi: { getContainer: vi.fn(() => dockerContainer) } })),
    },
    dockerContainer,
  };
}

const container = { id: 'c1', name: 'nginx', image: { name: 'nginx' }, status: 'exited' };
let actionsInc: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: true } });
  mockUpdateContainer.mockImplementation((c) => c);
  mockGetAuditCounter.mockReturnValue({ inc: vi.fn() });
  actionsInc = vi.fn();
  mockGetContainerActionsCounter.mockReturnValue({ inc: actionsInc });
});

describe('module logger', () => {
  test('is a child logger named after the component', () => {
    expect(childArguments).toContainEqual({ component: 'container-actions' });
  });
});

describe('route scopes', () => {
  test('an API key without the control scope cannot start a container', async () => {
    mockGetContainer.mockReturnValue(container);
    const { trigger, dockerContainer } = createDockerTrigger(async () => ({}));
    mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
    const req = createMockRequest({
      params: { id: 'c1' },
      principal: { kind: 'api-key', scopes: ['read'], keyId: 'k1', name: 'k1' },
    });
    const res = createMockResponse();
    await getHandler('/:id/start')(req, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(dockerContainer.start).not.toHaveBeenCalled();
  });
});

describe('executeAction failure path', () => {
  test('logs the action label, answers 500 and counts the action when the docker call fails', async () => {
    mockGetContainer.mockReturnValue(container);
    const { trigger, dockerContainer } = createDockerTrigger(async () => ({}));
    dockerContainer.start.mockRejectedValue(new Error('daemon gone'));
    mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
    const res = createMockResponse();
    await getHandler('/:id/start')(createMockRequest({ params: { id: 'c1' } }), res);
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Error performing start on container c1 (daemon gone)',
    );
    expect(res.status).toHaveBeenCalledWith(500);
    expect(actionsInc).toHaveBeenCalledWith({ action: 'container-start' });
  });

  test('still answers when the actions counter is not registered', async () => {
    mockGetContainer.mockReturnValue(container);
    const { trigger, dockerContainer } = createDockerTrigger(async () => ({}));
    dockerContainer.stop.mockRejectedValue(new Error('boom'));
    mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
    mockGetContainerActionsCounter.mockReturnValue(undefined);
    const res = createMockResponse();
    await getHandler('/:id/stop')(createMockRequest({ params: { id: 'c1' } }), res);
    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe('executeAction status refresh', () => {
  async function runStart(inspect: () => Promise<unknown>, options: { counter?: boolean } = {}) {
    mockGetContainer.mockReturnValue(container);
    const { trigger } = createDockerTrigger(inspect);
    mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
    if (options.counter === false) {
      mockGetContainerActionsCounter.mockReturnValue(undefined);
    }
    const res = createMockResponse();
    await getHandler('/:id/start')(createMockRequest({ params: { id: 'c1' } }), res);
    return res;
  }

  test('writes the inspected status onto the stored container', async () => {
    const res = await runStart(async () => ({ State: { Status: 'running' } }));
    expect(mockUpdateContainer).toHaveBeenCalledWith({ ...container, status: 'running' });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(actionsInc).toHaveBeenCalledWith({ action: 'container-start' });
    expect(mockLog.warn).not.toHaveBeenCalled();
  });

  test('an empty inspect result is not an error and updates nothing', async () => {
    const res = await runStart(async () => undefined);
    expect(mockLog.warn).not.toHaveBeenCalled();
    expect(mockUpdateContainer).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('an inspect result without State is not an error and updates nothing', async () => {
    const res = await runStart(async () => ({}));
    expect(mockLog.warn).not.toHaveBeenCalled();
    expect(mockUpdateContainer).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('does not write a status when the container left the store during the action', async () => {
    mockGetContainer.mockReturnValueOnce(container).mockReturnValue(undefined);
    const { trigger } = createDockerTrigger(async () => ({ State: { Status: 'running' } }));
    mockGetState.mockReturnValue({ trigger: { 'docker.default': trigger } });
    const res = createMockResponse();
    await getHandler('/:id/start')(createMockRequest({ params: { id: 'c1' } }), res);
    expect(mockUpdateContainer).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('warns with the action and container id when the status refresh fails', async () => {
    const res = await runStart(async () => {
      throw new Error('inspect failed');
    });
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Container start succeeded but status refresh failed for c1 (inspect failed)',
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('succeeds without an actions counter', async () => {
    const res = await runStart(async () => ({ State: { Status: 'running' } }), {
      counter: false,
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe('bulk update', () => {
  function post(body: unknown) {
    const res = createMockResponse();
    return getHandler('/update')(createMockRequest({ body }), res).then(() => res);
  }

  test.each([
    ['null body', null],
    ['undefined body', undefined],
    ['string body', 'containerIds'],
    ['numeric body', 5],
    ['containerIds as a string', { containerIds: 'c1' }],
    ['containerIds as an object', { containerIds: { length: 1, 0: 'c1' } }],
    ['empty containerIds', { containerIds: [] }],
    ['only blank ids', { containerIds: ['', '  ', 7] }],
  ])('rejects %s with 400', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'containerIds must be a non-empty array of container ids',
      code: 'bad-request',
    });
    expect(mockRequestContainerUpdates).not.toHaveBeenCalled();
  });

  test('counts every accepted update with the container-update action', async () => {
    mockGetContainer.mockImplementation((id: string) => ({ id, name: id }));
    mockRequestContainerUpdates.mockResolvedValue({
      accepted: [
        { container: { id: 'c1', name: 'c1' }, operationId: 'op1' },
        { container: { id: 'c2', name: 'c2' }, operationId: 'op2' },
      ],
      rejected: [],
    });
    const res = await post({ containerIds: ['c1', 'c2'] });
    expect(actionsInc).toHaveBeenCalledTimes(2);
    expect(actionsInc).toHaveBeenNthCalledWith(1, { action: 'container-update' });
    expect(actionsInc).toHaveBeenNthCalledWith(2, { action: 'container-update' });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('accepts updates when the actions counter is not registered', async () => {
    mockGetContainer.mockImplementation((id: string) => ({ id, name: id }));
    mockRequestContainerUpdates.mockResolvedValue({
      accepted: [{ container: { id: 'c1', name: 'c1' }, operationId: 'op1' }],
      rejected: [],
    });
    mockGetContainerActionsCounter.mockReturnValue(undefined);
    const res = await post({ containerIds: ['c1'] });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('logs the failure reason when acceptance throws', async () => {
    mockGetContainer.mockImplementation((id: string) => ({ id, name: id }));
    mockRequestContainerUpdates.mockRejectedValue(new Error('queue exploded'));
    const res = await post({ containerIds: ['c1'] });
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Unexpected error accepting bulk updates (queue exploded)',
    );
    expect(res.status).toHaveBeenCalledWith(500);
  });
});
