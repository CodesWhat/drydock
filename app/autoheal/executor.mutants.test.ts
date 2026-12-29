/**
 * Mutation-testing pins for the auto-heal executor: the logger and subscription identity, the
 * episode key, the cleanup branches that must not throw into the catch-all handlers, the plural
 * and detail text of audit events, the rolling-window boundary and the removal-event guard.
 */
import * as event from '../event/index.js';
import { setWarnLogger } from '../log/warn.js';
import { init, shutdown } from './executor.js';

const mocks = vi.hoisted(() => ({
  child: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  getContainer: vi.fn(),
  getActiveOperationByContainerId: vi.fn(),
  getActiveOperationByContainerIdentity: vi.fn(),
  isRollbackMonitorActive: vi.fn(),
  recordAuditEvent: vi.fn(),
  findDockerTriggerForContainer: vi.fn(),
  isAgentLifecycleUnsupported: vi.fn(),
  containerStopArgsBestEffort: vi.fn(),
  getAutohealDefaults: vi.fn(),
  getServerConfiguration: vi.fn(),
  getState: vi.fn(),
  restart: vi.fn(),
  getDockerContainer: vi.fn(),
  getWatcher: vi.fn(),
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: (...args: unknown[]) => {
      mocks.child(...args);
      return mocks.log;
    },
  },
}));
vi.mock('../event/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../event/index.js')>();
  return {
    ...actual,
    registerContainerHealthStatusChange: vi.fn(
      (...args: Parameters<typeof actual.registerContainerHealthStatusChange>) =>
        actual.registerContainerHealthStatusChange(...args),
    ),
  };
});
vi.mock('../store/container.js', () => ({ getContainer: mocks.getContainer }));
vi.mock('../store/update-operation.js', () => ({
  getActiveOperationByContainerId: mocks.getActiveOperationByContainerId,
  getActiveOperationByContainerIdentity: mocks.getActiveOperationByContainerIdentity,
}));
vi.mock('../triggers/providers/docker/rollback-monitor-registry.js', () => ({
  isRollbackMonitorActive: mocks.isRollbackMonitorActive,
}));
vi.mock('../api/audit-events.js', () => ({ recordAuditEvent: mocks.recordAuditEvent }));
vi.mock('../api/docker-trigger.js', () => ({
  AGENT_LIFECYCLE_UNSUPPORTED_ERROR: 'agent lifecycle unsupported',
  NO_DOCKER_TRIGGER_FOUND_ERROR: 'No docker trigger found for this container',
  findDockerTriggerForContainer: mocks.findDockerTriggerForContainer,
  isAgentLifecycleUnsupported: mocks.isAgentLifecycleUnsupported,
}));
vi.mock('../agent/portwing-request-timeout.js', () => ({
  containerStopArgsBestEffort: mocks.containerStopArgsBestEffort,
}));
vi.mock('../configuration/index.js', () => ({
  getAutohealDefaults: mocks.getAutohealDefaults,
  getServerConfiguration: mocks.getServerConfiguration,
}));
vi.mock('../registry/index.js', () => ({ getState: mocks.getState }));

const BASE_LABELS = {
  'dd.autoheal': 'true',
  'dd.autoheal.delay': '10s',
  'dd.autoheal.cooldown': '60s',
  'dd.autoheal.max-retries': '2',
};

const containers = new Map<string, Record<string, unknown>>();
let pendingRestarts: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
let restartedSpy: ReturnType<typeof vi.fn>;
const policyWarn = vi.fn();
let uniqueCounter = 0;

function putContainer(id = 'c1', overrides: Record<string, unknown> = {}) {
  const container = {
    id,
    name: `name-${id}`,
    watcher: 'local',
    health: 'unhealthy',
    labels: { ...BASE_LABELS },
    ...overrides,
  };
  containers.set(id, container);
  return container;
}

function emitHealth(health: 'healthy' | 'unhealthy' | 'starting' | 'none', id = 'c1', extra = {}) {
  return event.emitContainerHealthStatusChange({
    containerId: id,
    containerName: `name-${id}`,
    watcher: 'local',
    previousHealth: 'none',
    health,
    timestamp: '2026-01-01T00:00:00.000Z',
    ...extra,
  });
}

/** Move the stored container to a new health and announce it, like the store does. */
async function transition(
  health: 'healthy' | 'unhealthy' | 'starting' | 'none',
  id = 'c1',
  extra = {},
) {
  const stored = containers.get(id);
  if (stored) {
    stored.health = health;
  }
  await emitHealth(health, id, extra);
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** Make restarts hang until the test settles them. */
function holdRestarts() {
  mocks.restart.mockImplementation(
    () =>
      new Promise<void>((resolve, reject) => {
        pendingRestarts.push({ resolve, reject });
      }),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  for (const mock of Object.values(mocks.log)) {
    mock.mockReset();
  }
  policyWarn.mockReset();
  setWarnLogger({ warn: policyWarn });
  containers.clear();
  pendingRestarts = [];
  mocks.getContainer.mockReset().mockImplementation((id: string) => containers.get(id));
  mocks.getActiveOperationByContainerId.mockReset().mockReturnValue(undefined);
  mocks.getActiveOperationByContainerIdentity.mockReset().mockReturnValue(undefined);
  mocks.isRollbackMonitorActive.mockReset().mockReturnValue(false);
  mocks.recordAuditEvent.mockReset();
  mocks.isAgentLifecycleUnsupported.mockReset().mockReturnValue(false);
  mocks.containerStopArgsBestEffort.mockReset().mockResolvedValue([{ t: 10 }]);
  mocks.getAutohealDefaults.mockReset().mockReturnValue({
    enabled: false,
    delayMs: 30_000,
    maxRetries: 3,
    cooldownMs: 300_000,
  });
  mocks.getServerConfiguration.mockReset().mockReturnValue({ feature: { containeractions: true } });
  mocks.restart.mockReset().mockResolvedValue(undefined);
  const handle = { restart: mocks.restart, inspect: vi.fn() };
  mocks.getDockerContainer.mockReset().mockReturnValue(handle);
  mocks.getWatcher
    .mockReset()
    .mockReturnValue({ dockerApi: { getContainer: mocks.getDockerContainer } });
  mocks.findDockerTriggerForContainer.mockReset().mockReturnValue({ getWatcher: mocks.getWatcher });
  mocks.getState.mockReset().mockReturnValue({ trigger: { 'docker.local': {} } });

  event.clearAllListenersForTests();
  restartedSpy = vi.fn();
  event.registerAutohealRestarted(restartedSpy);
  init();
});

afterEach(async () => {
  for (const pending of pendingRestarts) {
    pending.resolve();
  }
  await advance(0);
  shutdown();
  vi.useRealTimers();
});

describe('module identity', () => {
  test('logs under the autoheal component', () => {
    expect(mocks.child).toHaveBeenCalledWith({ component: 'autoheal' });
  });

  test('subscribes to health changes under the autoheal handler id', () => {
    const register = vi.mocked(event.registerContainerHealthStatusChange);
    expect(register.mock.calls.at(-1)?.[1]).toStrictEqual({ id: 'autoheal' });
  });
});

describe('episode key', () => {
  test('the same container id seen through two agents opens two episodes', async () => {
    putContainer();

    await transition('unhealthy', 'c1', { agent: 'a1' });
    await transition('unhealthy', 'c1', { agent: 'a2' });

    expect(vi.getTimerCount()).toBe(2);
  });

  test('a removal with an empty agent closes the episode of a container with no agent', async () => {
    putContainer();
    await transition('unhealthy');
    expect(vi.getTimerCount()).toBe(1);

    await event.emitContainerRemoved({ id: 'c1', watcher: 'local', agent: '' });

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('removal guard', () => {
  test('a removal with no id closes nothing', async () => {
    putContainer('undefined');
    await transition('unhealthy', 'undefined');

    await event.emitContainerRemoved({ watcher: 'local' });

    expect(vi.getTimerCount()).toBe(1);
  });

  test('a removal with no watcher closes nothing', async () => {
    putContainer('c1', { watcher: 'undefined' });
    await transition('unhealthy', 'c1', { watcher: 'undefined' });

    await event.emitContainerRemoved({ id: 'c1' });

    expect(vi.getTimerCount()).toBe(1);
  });
});

describe('cleanup that must not throw', () => {
  test('a healthy event with no open episode is a quiet no-op', async () => {
    putContainer();

    await transition('healthy');

    expect(mocks.log.warn).not.toHaveBeenCalled();
  });

  test('starting and none schedule nothing', async () => {
    putContainer('c1', { health: 'starting' });

    await emitHealth('starting');
    await emitHealth('none');

    expect(vi.getTimerCount()).toBe(0);
  });

  test('an unhealthy event for a container gone from the store is a quiet no-op', async () => {
    await emitHealth('unhealthy');

    expect(mocks.log.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('an unhealthy event for a container gone from the store closes its open episode', async () => {
    putContainer();
    await transition('unhealthy');
    expect(vi.getTimerCount()).toBe(1);

    containers.delete('c1');
    await emitHealth('unhealthy');

    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.log.warn).not.toHaveBeenCalled();
  });

  test('an unhealthy event for a container that was never opted in schedules nothing', async () => {
    putContainer('c1', { labels: {} });

    await transition('unhealthy');

    expect(vi.getTimerCount()).toBe(0);
  });

  test('an unhealthy event after the container opts out closes its open episode', async () => {
    const container = putContainer();
    await transition('unhealthy');
    expect(vi.getTimerCount()).toBe(1);

    container.labels = {};
    await transition('unhealthy');

    expect(vi.getTimerCount()).toBe(0);
  });

  test('a timer that finds its container gone closes quietly', async () => {
    putContainer();
    await transition('unhealthy');

    containers.delete('c1');
    await advance(10_000);

    expect(mocks.log.warn).not.toHaveBeenCalled();
    expect(mocks.restart).not.toHaveBeenCalled();
  });

  test('a restart that finds its container gone from the store closes quietly', async () => {
    holdRestarts();
    putContainer();
    await transition('unhealthy');
    await advance(10_000);
    expect(mocks.restart).toHaveBeenCalledTimes(1);

    containers.delete('c1');
    pendingRestarts[0].resolve();
    await advance(0);

    expect(mocks.log.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a restart that finishes after the container opted out schedules nothing', async () => {
    holdRestarts();
    const container = putContainer();
    await transition('unhealthy');
    await advance(10_000);
    expect(mocks.restart).toHaveBeenCalledTimes(1);

    container.labels = {};
    pendingRestarts[0].resolve();
    await advance(0);

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('restart in flight', () => {
  test('another unhealthy event while the restart runs schedules nothing', async () => {
    holdRestarts();
    putContainer();
    await transition('unhealthy');
    await advance(10_000);
    expect(mocks.restart).toHaveBeenCalledTimes(1);

    await transition('unhealthy');

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('restart reporting', () => {
  test('a successful restart is audited with its attempt and announced without an error', async () => {
    putContainer();

    await transition('unhealthy');
    await advance(10_000);

    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'autoheal-restart',
        status: 'success',
        details: 'Auto-heal restart 1 of an unhealthy container',
      }),
    );
    expect(restartedSpy).toHaveBeenCalledTimes(1);
    const payload = restartedSpy.mock.calls[0][0];
    expect(payload).toMatchObject({ attempt: 1, success: true });
    expect(payload).not.toHaveProperty('error');
  });

  test('the give-up audit says "restart" for one attempt', async () => {
    putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });

    await transition('unhealthy');
    await advance(200_000);

    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'autoheal-gave-up',
        details: 'Still unhealthy after 1 auto-heal restart',
      }),
    );
  });

  test('the give-up audit says "restarts" for several attempts', async () => {
    putContainer();

    await transition('unhealthy');
    await advance(400_000);

    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'autoheal-gave-up',
        details: 'Still unhealthy after 2 auto-heal restarts',
      }),
    );
  });
});

describe('policy and blockers', () => {
  test('an invalid label warns with the container name', async () => {
    const name = `named-${++uniqueCounter}`;
    putContainer('c1', { name, labels: { ...BASE_LABELS, 'dd.autoheal.delay': `bogus-${name}` } });

    await transition('unhealthy');

    expect(policyWarn).toHaveBeenCalledWith(expect.stringContaining(`Container ${name}:`));
  });

  test('the update-operation lookup is scoped to the container agent', async () => {
    putContainer('c1', { agent: 'ag1' });

    await transition('unhealthy');
    await advance(10_000);

    expect(mocks.getActiveOperationByContainerId).toHaveBeenCalledWith('c1', { agent: 'ag1' });
  });

  test('an in-flight update is named in the hold message', async () => {
    mocks.getActiveOperationByContainerId.mockReturnValueOnce({ id: 'op1' });
    putContainer();

    await transition('unhealthy');
    await advance(10_000);

    expect(mocks.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('an update operation is in flight'),
    );
  });

  test('the post-update health monitor is named in the hold message', async () => {
    mocks.isRollbackMonitorActive.mockReturnValueOnce(true);
    putContainer();

    await transition('unhealthy');
    await advance(10_000);

    expect(mocks.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('the post-update health monitor is still watching'),
    );
  });
});

describe('per-minute window', () => {
  test('a restart that began exactly one window ago no longer counts', async () => {
    const ids = Array.from({ length: 11 }, (_, index) => `c${index + 1}`);
    for (const id of ids) {
      putContainer(id, { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });
      await transition('unhealthy', id);
    }

    await advance(10_000);
    expect(mocks.restart).toHaveBeenCalledTimes(10);

    await advance(59_999);
    expect(mocks.restart).toHaveBeenCalledTimes(10);

    await advance(1);
    expect(mocks.restart).toHaveBeenCalledTimes(11);
  });
});
