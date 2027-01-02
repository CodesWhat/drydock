const {
  mockGetContainer,
  mockUpdateContainer,
  mockGetState,
  mockInsertAudit,
  mockGetAuditCounter,
  mockGetAgent,
} = vi.hoisted(() => ({
  mockGetContainer: vi.fn(),
  mockUpdateContainer: vi.fn((c) => c),
  mockGetState: vi.fn(),
  mockInsertAudit: vi.fn(),
  mockGetAuditCounter: vi.fn(() => ({ inc: vi.fn() })),
  mockGetAgent: vi.fn(),
}));

vi.mock('../agent/manager.js', () => ({
  getAgent: mockGetAgent,
}));

vi.mock('../store/container.js', () => ({
  getContainer: mockGetContainer,
  updateContainer: mockUpdateContainer,
}));

vi.mock('../registry/index.js', () => ({
  getState: mockGetState,
}));

vi.mock('../store/audit.js', () => ({
  insertAudit: mockInsertAudit,
}));

vi.mock('../prometheus/audit.js', () => ({
  getAuditCounter: mockGetAuditCounter,
}));

vi.mock('../log/index.js', () => ({
  default: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })) },
}));

import { restartDependentContainer } from './dependency-restart.js';

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    name: 'tdarr-node',
    watcher: 'local',
    image: { name: 'tdarr-node' },
    ...overrides,
  };
}

function createDockerTrigger(overrides: Record<string, unknown> = {}) {
  const mockDockerContainer = {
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

describe('restartDependentContainer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateContainer.mockImplementation((c) => c);
    mockGetAuditCounter.mockReturnValue({ inc: vi.fn() });
    mockGetAgent.mockReturnValue(undefined);
  });

  test('restarts the container via its docker trigger and records a success audit event', async () => {
    const { trigger, dockerContainer } = createDockerTrigger();
    mockGetState.mockReturnValue({ trigger: { docker1: trigger } });
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    await restartDependentContainer(container as never);

    expect(dockerContainer.restart).toHaveBeenCalled();
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'container-restart', status: 'success' }),
    );
  });

  test('restarts the identified replacement after the stored ID disappears', async () => {
    const { trigger, dockerContainer } = createDockerTrigger();
    const stale = {
      ...dockerContainer,
      inspect: vi.fn().mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 404 })),
      restart: vi.fn().mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 404 })),
    };
    const getContainer = vi.fn((id: string) => (id === 'c1' ? stale : dockerContainer));
    trigger.getWatcher.mockReturnValue({
      dockerApi: { listContainers: vi.fn().mockResolvedValue([]), getContainer },
    });
    Object.assign(trigger, { getCurrentContainer: vi.fn().mockResolvedValue(dockerContainer) });
    dockerContainer.inspect.mockResolvedValue({
      Id: 'c2',
      Name: '/tdarr-node',
      State: { Status: 'running' },
    });
    mockGetState.mockReturnValue({ trigger: { docker1: trigger } });

    await restartDependentContainer(createContainer() as never);

    expect(getContainer).toHaveBeenCalledWith('c2');
    expect(stale.restart).not.toHaveBeenCalled();
    expect(dockerContainer.restart).toHaveBeenCalledOnce();
  });

  test.each([
    { Name: '/tdarr-node' },
    { Id: 'c1', Name: '/tdarr-node' },
    { Id: 'c2', Name: '/another-app' },
  ])('refuses an unproven replacement %j', async (replacement) => {
    const { trigger, dockerContainer } = createDockerTrigger();
    const gone = Object.assign(new Error('gone'), { statusCode: 404 });
    dockerContainer.inspect.mockRejectedValue(gone);
    const candidate = {
      inspect: vi.fn().mockResolvedValue(replacement),
      restart: vi.fn(),
    };
    Object.assign(trigger, { getCurrentContainer: vi.fn().mockResolvedValue(candidate) });
    mockGetState.mockReturnValue({ trigger: { docker1: trigger } });

    await expect(restartDependentContainer(createContainer() as never)).rejects.toBe(gone);
    expect(dockerContainer.restart).not.toHaveBeenCalled();
    expect(candidate.restart).not.toHaveBeenCalled();
  });

  test('passes the container StopTimeout as t so a slow stop is not cut off', async () => {
    const { trigger, dockerContainer } = createDockerTrigger();
    dockerContainer.inspect.mockResolvedValue({
      State: { Status: 'running' },
      Config: { StopTimeout: 90 },
    });
    mockGetState.mockReturnValue({ trigger: { docker1: trigger } });
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    await restartDependentContainer(container as never);

    expect(dockerContainer.restart).toHaveBeenCalledWith({ t: 90 });
  });

  test('refuses to restart when the pre-restart inspect fails', async () => {
    const { trigger, dockerContainer } = createDockerTrigger();
    dockerContainer.inspect.mockRejectedValueOnce(new Error('inspect failed'));
    mockGetState.mockReturnValue({ trigger: { docker1: trigger } });
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    await expect(restartDependentContainer(container as never)).rejects.toThrow('inspect failed');

    expect(dockerContainer.restart).not.toHaveBeenCalled();
  });

  test('refreshes the stored container status from the post-restart inspect result', async () => {
    const { trigger } = createDockerTrigger();
    mockGetState.mockReturnValue({ trigger: { docker1: trigger } });
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    await restartDependentContainer(container as never);

    expect(mockUpdateContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1', status: 'running' }),
    );
  });

  test('throws when no docker trigger is configured for the container', async () => {
    mockGetState.mockReturnValue({ trigger: {} });
    const container = createContainer();

    await expect(restartDependentContainer(container as never)).rejects.toThrow(
      'No docker trigger found for this container',
    );
  });

  test('rejects an unsupported agent lifecycle before looking up its registered trigger watcher', async () => {
    const getWatcher = vi.fn(() => {
      throw new Error('legacy AgentTrigger cannot provide a local watcher');
    });
    mockGetState.mockReturnValue({
      trigger: {
        'docker.edge-1': {
          type: 'docker',
          agent: 'edge-1',
          getWatcher,
        },
      },
    });
    mockGetAgent.mockReturnValue({ hasControllerDockerTransport: vi.fn(() => false) });
    const container = createContainer({ agent: 'edge-1', watcher: 'edge-1' });

    await expect(restartDependentContainer(container as never)).rejects.toThrow(
      "Lifecycle actions (start/stop/restart) are not supported over this container's agent connection",
    );
    expect(getWatcher).not.toHaveBeenCalled();
  });

  test('does not fail the restart when the post-restart status refresh throws', async () => {
    const { trigger, dockerContainer } = createDockerTrigger();
    dockerContainer.restart.mockImplementationOnce(async () => {
      dockerContainer.inspect.mockRejectedValue(new Error('inspect failed'));
    });
    mockGetState.mockReturnValue({ trigger: { docker1: trigger } });
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    await expect(restartDependentContainer(container as never)).resolves.toBeUndefined();
    expect(mockInsertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'container-restart', status: 'success' }),
    );
  });

  test('does not fail the restart when the post-restart status refresh throws a non-Error value', async () => {
    const { trigger, dockerContainer } = createDockerTrigger();
    dockerContainer.restart.mockImplementationOnce(async () => {
      dockerContainer.inspect.mockRejectedValue('boom');
    });
    mockGetState.mockReturnValue({ trigger: { docker1: trigger } });
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    await expect(restartDependentContainer(container as never)).resolves.toBeUndefined();
  });

  test('skips the store refresh when inspect reports no status', async () => {
    const { trigger, dockerContainer } = createDockerTrigger();
    dockerContainer.inspect.mockResolvedValue({ State: {} });
    mockGetState.mockReturnValue({ trigger: { docker1: trigger } });
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    await restartDependentContainer(container as never);

    expect(mockUpdateContainer).not.toHaveBeenCalled();
  });

  test('skips the store refresh when the container is no longer in the store', async () => {
    const { trigger } = createDockerTrigger();
    mockGetState.mockReturnValue({ trigger: { docker1: trigger } });
    const container = createContainer();
    mockGetContainer.mockReturnValue(undefined);

    await restartDependentContainer(container as never);

    expect(mockUpdateContainer).not.toHaveBeenCalled();
  });
});
