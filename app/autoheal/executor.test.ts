import path from 'node:path';
import * as event from '../event/index.js';
import { createCollections, episodeKey, listEpisodes } from '../store/autoheal-episode.js';
import { type Database, openDatabase } from '../store/db/driver.js';
import { migrate } from '../store/db/migrations.js';
import { createTemporaryStoreDirectory, removeTemporaryStoreDirectory } from '../test/sqlite-db.js';
import {
  AUTOHEAL_DEFER_MS,
  AUTOHEAL_MAX_CONCURRENT_RESTARTS,
  AUTOHEAL_MAX_RESTARTS_PER_MINUTE,
  init,
  shutdown,
} from './executor.js';

const mocks = vi.hoisted(() => ({
  log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  getContainer: vi.fn(),
  getActiveOperationByContainerId: vi.fn(),
  getActiveOperationByContainerIdentity: vi.fn(),
  isRollbackMonitorActive: vi.fn(),
  recordAuditEvent: vi.fn(),
  findDockerTriggerForContainer: vi.fn(),
  isAgentLifecycleUnsupported: vi.fn(),
  getAutohealDefaults: vi.fn(),
  getServerConfiguration: vi.fn(),
  getState: vi.fn(),
  restart: vi.fn(),
  inspect: vi.fn(),
  getDockerContainer: vi.fn(),
  getWatcher: vi.fn(),
}));

vi.mock('../log/index.js', () => ({ default: { child: () => mocks.log } }));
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
let gaveUpSpy: ReturnType<typeof vi.fn>;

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

function restartedIds(): string[] {
  return mocks.getDockerContainer.mock.calls.map(([id]) => id as string);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  for (const mock of Object.values(mocks.log)) {
    mock.mockReset();
  }
  containers.clear();
  pendingRestarts = [];
  mocks.getContainer.mockReset().mockImplementation((id: string) => containers.get(id));
  mocks.getActiveOperationByContainerId.mockReset().mockReturnValue(undefined);
  mocks.getActiveOperationByContainerIdentity.mockReset().mockReturnValue(undefined);
  mocks.isRollbackMonitorActive.mockReset().mockReturnValue(false);
  mocks.recordAuditEvent.mockReset();
  mocks.isAgentLifecycleUnsupported.mockReset().mockReturnValue(false);
  mocks.getAutohealDefaults.mockReset().mockReturnValue({
    enabled: false,
    delayMs: 30_000,
    maxRetries: 3,
    cooldownMs: 300_000,
  });
  mocks.getServerConfiguration.mockReset().mockReturnValue({ feature: { containeractions: true } });
  mocks.restart.mockReset().mockResolvedValue(undefined);
  mocks.inspect.mockReset().mockResolvedValue({ Config: { StopTimeout: 10 } });
  const handle = {
    restart: mocks.restart,
    inspect: mocks.inspect,
  };
  mocks.getDockerContainer.mockReset().mockReturnValue(handle);
  mocks.getWatcher.mockReset().mockReturnValue({
    dockerApi: { listContainers: async () => [], getContainer: mocks.getDockerContainer },
  });
  mocks.findDockerTriggerForContainer.mockReset().mockReturnValue({ getWatcher: mocks.getWatcher });
  mocks.getState.mockReset().mockReturnValue({ trigger: { 'docker.local': {} } });

  event.clearAllListenersForTests();
  restartedSpy = vi.fn();
  gaveUpSpy = vi.fn();
  event.registerAutohealRestarted(restartedSpy);
  event.registerAutohealGaveUp(gaveUpSpy);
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

describe('opt-in', () => {
  test('does nothing for a container that is not opted in', async () => {
    putContainer('c1', { labels: {} });

    await transition('unhealthy');
    await advance(60 * 60 * 1000);

    expect(mocks.restart).not.toHaveBeenCalled();
    expect(mocks.recordAuditEvent).not.toHaveBeenCalled();
  });

  test('a global enable covers a container with no labels, and dd.autoheal=false opts out', async () => {
    mocks.getAutohealDefaults.mockReturnValue({
      enabled: true,
      delayMs: 5_000,
      maxRetries: 3,
      cooldownMs: 60_000,
    });
    putContainer('c1', { labels: {} });
    putContainer('c2', { labels: { 'dd.autoheal': 'false' } });

    await transition('unhealthy', 'c1');
    await transition('unhealthy', 'c2');
    await advance(5_000);

    expect(restartedIds()).toEqual(['c1']);
  });

  test('ignores an unhealthy container that is gone from the store', async () => {
    await emitHealth('unhealthy');
    await advance(60_000);

    expect(mocks.restart).not.toHaveBeenCalled();
  });

  test('closes an open episode when the container opts out before the next event', async () => {
    const container = putContainer();
    await transition('unhealthy');

    container.labels = {};
    await transition('unhealthy');
    await advance(60_000);

    expect(mocks.restart).not.toHaveBeenCalled();
  });

  test('does not restart when the container opts out before the timer fires', async () => {
    const container = putContainer();
    await transition('unhealthy');

    container.labels = {};
    await advance(10_000);
    await advance(60_000);

    expect(mocks.restart).not.toHaveBeenCalled();
  });

  test('starting and none do not open an episode', async () => {
    putContainer('c1', { health: 'starting' });

    await emitHealth('starting');
    await emitHealth('none');
    await advance(60_000);

    expect(mocks.restart).not.toHaveBeenCalled();
  });
});

describe('delay and cancel', () => {
  test('restarts after the delay, not before, with the container stop timeout', async () => {
    putContainer();

    await transition('unhealthy');
    await advance(9_999);
    expect(mocks.restart).not.toHaveBeenCalled();

    await advance(1);
    expect(mocks.restart).toHaveBeenCalledTimes(1);
    expect(mocks.restart).toHaveBeenCalledWith({ t: 10 });
    expect(mocks.getDockerContainer).toHaveBeenCalledWith('c1');
  });

  test('a transition to healthy before the timer fires cancels the restart', async () => {
    putContainer();

    await transition('unhealthy');
    await advance(5_000);
    await transition('healthy');
    await advance(60 * 60 * 1000);

    expect(mocks.restart).not.toHaveBeenCalled();
    expect(gaveUpSpy).not.toHaveBeenCalled();
  });

  test('a repeated unhealthy event does not add a second timer', async () => {
    putContainer();

    await transition('unhealthy');
    await advance(5_000);
    await emitHealth('unhealthy');
    await advance(5_000);

    expect(mocks.restart).toHaveBeenCalledTimes(1);
  });

  test('does not restart when the container is no longer unhealthy at fire time', async () => {
    const container = putContainer();

    await transition('unhealthy');
    container.health = 'starting';
    await advance(10_000);
    await advance(60 * 60 * 1000);

    expect(mocks.restart).not.toHaveBeenCalled();
  });

  test('does not restart when the container left the store before the timer fired', async () => {
    putContainer();

    await transition('unhealthy');
    containers.delete('c1');
    await advance(10_000);
    await advance(60 * 60 * 1000);

    expect(mocks.restart).not.toHaveBeenCalled();
  });
});

describe('restart reporting', () => {
  test('logs, audits and announces a successful restart', async () => {
    putContainer();

    await transition('unhealthy');
    await advance(10_000);

    expect(mocks.log.info).toHaveBeenCalledWith(
      'Auto-heal restarting unhealthy container name-c1 (attempt 1)',
    );
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'autoheal-restart',
        status: 'success',
        container: expect.objectContaining({ id: 'c1' }),
      }),
    );
    expect(restartedSpy).toHaveBeenCalledWith({
      containerId: 'c1',
      containerName: 'name-c1',
      watcher: 'local',
      attempt: 1,
      success: true,
    });
  });

  test('audits a namespace sharer that could not restart after the owner', async () => {
    putContainer();
    let ownerStartedAt = '2026-01-01T00:00:00Z';
    const owner = {
      inspect: vi.fn(async () => ({
        Id: 'c1',
        Name: '/name-c1',
        State: { Running: true, StartedAt: ownerStartedAt },
      })),
      restart: vi.fn(async () => {
        ownerStartedAt = '2026-01-01T00:00:10Z';
      }),
    };
    const sidecar = {
      inspect: vi.fn().mockResolvedValue({
        Id: 'sidecar-id',
        Name: '/sidecar',
        HostConfig: { IpcMode: 'container:c1' },
        State: { Running: true, StartedAt: '2026-01-01T00:00:01Z' },
      }),
      restart: vi.fn().mockRejectedValue(new Error('namespace unavailable')),
    };
    mocks.getWatcher.mockReturnValue({
      dockerApi: {
        listContainers: async () => [{ Id: 'c1' }, { Id: 'sidecar-id' }],
        getContainer: (id: string) => (id === 'c1' ? owner : sidecar),
      },
    });

    await transition('unhealthy');
    await advance(10_000);

    expect(owner.restart.mock.invocationCallOrder[0]).toBeLessThan(
      sidecar.restart.mock.invocationCallOrder[0],
    );
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'autoheal-restart',
        details: expect.stringContaining('Unable to restart sidecar (namespace unavailable)'),
      }),
    );
  });

  test('a failed restart counts as an attempt and is logged, audited and announced', async () => {
    putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });
    mocks.restart.mockRejectedValue(new Error('boom'));

    await transition('unhealthy');
    await advance(10_000);

    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Auto-heal restart 1 of container name-c1 failed (boom)',
    );
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'autoheal-restart',
        status: 'error',
        details: 'Auto-heal restart 1 failed: boom',
      }),
    );
    expect(restartedSpy).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1, success: false, error: 'boom' }),
    );

    // The failed restart used the only retry, so the next check gives up.
    await advance(70_000);
    expect(mocks.restart).toHaveBeenCalledTimes(1);
    expect(gaveUpSpy).toHaveBeenCalledWith(expect.objectContaining({ attempts: 1 }));
  });

  test('a missing docker trigger is a failed attempt', async () => {
    putContainer();
    mocks.findDockerTriggerForContainer.mockReturnValue(undefined);

    await transition('unhealthy');
    await advance(10_000);

    expect(mocks.restart).not.toHaveBeenCalled();
    expect(restartedSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: 1,
        success: false,
        error: 'No docker trigger found for this container',
      }),
    );
  });

  test('a failing audit write or event handler does not stop the rest', async () => {
    putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });
    mocks.recordAuditEvent.mockImplementation(() => {
      throw new Error('audit down');
    });
    event.registerAutohealRestarted(
      () => {
        throw new Error('handler down');
      },
      { order: 1 },
    );
    event.registerAutohealGaveUp(
      () => {
        throw new Error('handler down');
      },
      { order: 1 },
    );

    await transition('unhealthy');
    await advance(10_000);
    await advance(70_000);

    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Auto-heal could not record the restart (audit down)',
    );
    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Auto-heal could not announce the restart (handler down)',
    );
    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Auto-heal could not record the give-up (audit down)',
    );
    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Auto-heal could not announce the give-up (handler down)',
    );
  });
});

describe('retries, give-up and reset', () => {
  test('restarts up to max-retries, then gives up exactly once', async () => {
    putContainer();

    await transition('unhealthy');
    await advance(10_000);
    expect(mocks.restart).toHaveBeenCalledTimes(1);

    // The container passes through starting and comes back unhealthy.
    await transition('starting');
    await transition('unhealthy');
    await advance(70_000);
    expect(mocks.restart).toHaveBeenCalledTimes(2);
    expect(restartedSpy).toHaveBeenLastCalledWith(expect.objectContaining({ attempt: 2 }));
    expect(gaveUpSpy).not.toHaveBeenCalled();

    await advance(70_000);
    expect(mocks.restart).toHaveBeenCalledTimes(2);
    expect(gaveUpSpy).toHaveBeenCalledTimes(1);
    expect(gaveUpSpy).toHaveBeenCalledWith({
      containerId: 'c1',
      containerName: 'name-c1',
      watcher: 'local',
      attempts: 2,
      lastStatus: 'unhealthy',
      timestamp: '2026-01-01T00:02:30.000Z',
    });
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'autoheal-gave-up',
        status: 'error',
        details: 'Still unhealthy after 2 auto-heal restarts',
      }),
    );
    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Auto-heal is giving up on container name-c1 after 2 restarts; it is still unhealthy',
    );

    // Further unhealthy events and time change nothing until it recovers.
    await emitHealth('unhealthy');
    await advance(60 * 60 * 1000);
    expect(mocks.restart).toHaveBeenCalledTimes(2);
    expect(gaveUpSpy).toHaveBeenCalledTimes(1);
  });

  test('max-retries 0 never restarts and gives up after the delay', async () => {
    putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '0' } });

    await transition('unhealthy');
    await advance(10_000);

    expect(mocks.restart).not.toHaveBeenCalled();
    expect(gaveUpSpy).toHaveBeenCalledWith(expect.objectContaining({ attempts: 0 }));
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ details: 'Still unhealthy after 0 auto-heal restarts' }),
    );
  });

  test('a single restart before giving up reads in the singular', async () => {
    putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });

    await transition('unhealthy');
    await advance(10_000);
    await advance(70_000);

    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Auto-heal is giving up on container name-c1 after 1 restart; it is still unhealthy',
    );
  });

  test('a transition to healthy resets the counter for the next episode', async () => {
    putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });

    await transition('unhealthy');
    await advance(10_000);
    expect(restartedSpy).toHaveBeenLastCalledWith(expect.objectContaining({ attempt: 1 }));

    await transition('healthy');
    await advance(60 * 60 * 1000);
    expect(gaveUpSpy).not.toHaveBeenCalled();

    await transition('unhealthy');
    await advance(10_000);
    expect(mocks.restart).toHaveBeenCalledTimes(2);
    expect(restartedSpy).toHaveBeenLastCalledWith(expect.objectContaining({ attempt: 1 }));
    expect(gaveUpSpy).not.toHaveBeenCalled();
  });

  test('a healthy event closes a gave-up episode so the next one can restart', async () => {
    putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '0' } });

    await transition('unhealthy');
    await advance(10_000);
    expect(gaveUpSpy).toHaveBeenCalledTimes(1);

    await transition('healthy');
    await transition('unhealthy');
    await advance(10_000);
    expect(gaveUpSpy).toHaveBeenCalledTimes(2);
  });
});

describe('cooldown', () => {
  test('the next restart waits for the cooldown and then the delay', async () => {
    putContainer();

    await transition('unhealthy');
    await advance(10_000);
    expect(mocks.restart).toHaveBeenCalledTimes(1);

    await advance(2_000);
    await transition('starting');
    await advance(3_000);
    await transition('unhealthy');

    // Restarted at 10s: cooldown ends at 70s, the delay then runs to 80s.
    await advance(64_999);
    expect(mocks.restart).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mocks.restart).toHaveBeenCalledTimes(2);
  });

  test('a check that finds the container starting leaves the episode open for the next unhealthy', async () => {
    putContainer();

    await transition('unhealthy');
    await advance(10_000);
    await transition('starting');
    await advance(70_000);
    expect(mocks.restart).toHaveBeenCalledTimes(1);

    // Cooldown is long over at 100s, so only the delay applies.
    await advance(20_000);
    await transition('unhealthy');
    await advance(9_999);
    expect(mocks.restart).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mocks.restart).toHaveBeenCalledTimes(2);
    expect(restartedSpy).toHaveBeenLastCalledWith(expect.objectContaining({ attempt: 2 }));
  });
});

describe('global caps', () => {
  test('exports conservative caps', () => {
    expect(AUTOHEAL_MAX_CONCURRENT_RESTARTS).toBe(2);
    expect(AUTOHEAL_MAX_RESTARTS_PER_MINUTE).toBe(10);
    expect(AUTOHEAL_DEFER_MS).toBe(10_000);
  });

  test('restarts past the in-flight cap are deferred, not dropped', async () => {
    holdRestarts();
    for (const id of ['c1', 'c2', 'c3']) {
      putContainer(id);
      await transition('unhealthy', id);
    }

    await advance(10_000);
    expect(restartedIds()).toEqual(['c1', 'c2']);

    await advance(AUTOHEAL_DEFER_MS);
    expect(restartedIds()).toEqual(['c1', 'c2']);

    pendingRestarts[0].resolve();
    await advance(AUTOHEAL_DEFER_MS);
    expect(restartedIds()).toEqual(['c1', 'c2', 'c3']);
    expect(mocks.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('the global restart cap is full'),
    );
  });

  test('restarts past the per-minute cap are deferred until the window clears', async () => {
    const ids = Array.from({ length: 11 }, (_, index) => `c${index + 1}`);
    for (const id of ids) {
      putContainer(id, { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });
      await transition('unhealthy', id);
    }

    await advance(59_000);
    expect(mocks.restart).toHaveBeenCalledTimes(AUTOHEAL_MAX_RESTARTS_PER_MINUTE);
    expect(new Set(restartedIds()).size).toBe(10);

    await advance(41_000);
    expect(mocks.restart).toHaveBeenCalledTimes(11);
    expect(new Set(restartedIds()).size).toBe(11);
  });
});

describe('updates and the post-update window', () => {
  test.each([
    [
      'an update operation for the container id',
      () => mocks.getActiveOperationByContainerId.mockReturnValue({ id: 'op' }),
      () => mocks.getActiveOperationByContainerId.mockReturnValue(undefined),
    ],
    [
      'an update operation for the container identity',
      () => mocks.getActiveOperationByContainerIdentity.mockReturnValue({ id: 'op' }),
      () => mocks.getActiveOperationByContainerIdentity.mockReturnValue(undefined),
    ],
    [
      'the post-update health monitor',
      () => mocks.isRollbackMonitorActive.mockReturnValue(true),
      () => mocks.isRollbackMonitorActive.mockReturnValue(false),
    ],
  ])('holds the restart while %s is active, then runs it', async (_name, block, unblock) => {
    putContainer('c1', { identityKey: 'local:name-c1' });
    block();

    await transition('unhealthy');
    await advance(10_000);
    await advance(AUTOHEAL_DEFER_MS);
    expect(mocks.restart).not.toHaveBeenCalled();
    expect(mocks.log.debug).toHaveBeenCalledWith(expect.stringContaining('checking again in'));

    unblock();
    await advance(AUTOHEAL_DEFER_MS);
    expect(mocks.restart).toHaveBeenCalledTimes(1);
    expect(restartedSpy).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }));
    expect(mocks.getActiveOperationByContainerId).toHaveBeenCalledWith('c1', { agent: undefined });
    expect(mocks.getActiveOperationByContainerIdentity).toHaveBeenCalledWith('local:name-c1');
    expect(mocks.isRollbackMonitorActive).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'name-c1', watcher: 'local' }),
    );
  });

  test('a held restart does not count as an attempt', async () => {
    putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });
    mocks.getActiveOperationByContainerId.mockReturnValue({ id: 'op' });

    await transition('unhealthy');
    await advance(10_000 + 5 * AUTOHEAL_DEFER_MS);
    expect(gaveUpSpy).not.toHaveBeenCalled();

    mocks.getActiveOperationByContainerId.mockReturnValue(undefined);
    await advance(AUTOHEAL_DEFER_MS);
    expect(mocks.restart).toHaveBeenCalledTimes(1);
  });
});

describe('Docker already restarting the container', () => {
  test.each([
    ['a local container', {}, {}],
    [
      'an agent container',
      { agent: 'edge', watcher: 'edge.docker.local' },
      { agent: 'edge', watcher: 'edge.docker.local' },
    ],
  ])(
    'leaves %s alone while its status is restarting, then restarts once it clears',
    async (_name, containerOverrides, eventExtra) => {
      const container = putContainer('c1', {
        ...containerOverrides,
        status: 'running',
        labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' },
      });

      await transition('unhealthy', 'c1', eventExtra);
      // A die event and the restart policy: the store now reports Docker restarting it.
      container.status = 'restarting';
      await advance(10_000 + 5 * AUTOHEAL_DEFER_MS);

      expect(mocks.restart).not.toHaveBeenCalled();
      expect(restartedSpy).not.toHaveBeenCalled();
      expect(gaveUpSpy).not.toHaveBeenCalled();
      expect(mocks.log.debug).toHaveBeenCalledWith(
        expect.stringContaining('Docker is already restarting it'),
      );

      // Docker finished restarting it and it is still unhealthy.
      container.status = 'running';
      await advance(AUTOHEAL_DEFER_MS);

      expect(mocks.restart).toHaveBeenCalledTimes(1);
      expect(restartedSpy).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }));
    },
  );
});

describe('removal and shutdown', () => {
  test('a removed container cancels its pending restart', async () => {
    putContainer();

    await transition('unhealthy');
    event.emitContainerRemoved({ id: 'c1', watcher: 'local' });
    await advance(60 * 60 * 1000);

    expect(mocks.restart).not.toHaveBeenCalled();
  });

  test('a removal event without an id or watcher is ignored', async () => {
    putContainer();

    await transition('unhealthy');
    event.emitContainerRemoved({ watcher: 'local' });
    event.emitContainerRemoved({ id: 'c1' });
    await advance(10_000);

    expect(mocks.restart).toHaveBeenCalledTimes(1);
  });

  test('a removal drops the episode so a new container with the same id starts fresh', async () => {
    putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });

    await transition('unhealthy');
    await advance(10_000);
    event.emitContainerRemoved({ id: 'c1', watcher: 'local' });
    await advance(60 * 60 * 1000);
    expect(gaveUpSpy).not.toHaveBeenCalled();

    await transition('unhealthy');
    await advance(10_000);
    expect(restartedSpy).toHaveBeenLastCalledWith(expect.objectContaining({ attempt: 1 }));
  });

  test('shutdown clears pending timers and stops listening', async () => {
    putContainer();

    await transition('unhealthy');
    shutdown();
    await advance(60 * 60 * 1000);
    expect(mocks.restart).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(event.getLegacyListenerCountForTests('dd:container-removed')).toBe(0);

    await transition('unhealthy');
    await advance(60 * 60 * 1000);
    expect(mocks.restart).not.toHaveBeenCalled();
  });

  describe('reopening a persisted episode', () => {
    let directory: string;
    let database: Database;
    let databasePath: string;

    beforeEach(() => {
      directory = createTemporaryStoreDirectory();
      databasePath = path.join(directory, 'dd.sqlite');
      database = openDatabase(databasePath);
      migrate(database);
      createCollections(database);
      mocks.inspect.mockResolvedValue({
        Id: 'c1',
        Name: '/name-c1',
        State: { Running: true, Health: { Status: 'unhealthy' } },
      });
    });

    afterEach(() => {
      shutdown();
      createCollections(undefined);
      database.close();
      removeTemporaryStoreDirectory(directory);
    });

    function restartController() {
      shutdown();
      database.close();
      database = openDatabase(databasePath);
      createCollections(database);
      init();
    }

    test('restores the original deadline without another health transition', async () => {
      putContainer();
      await transition('unhealthy');
      await advance(4_000);

      restartController();
      await advance(5_999);
      expect(mocks.restart).not.toHaveBeenCalled();
      await advance(1);

      expect(mocks.restart).toHaveBeenCalledTimes(1);
      expect(restartedSpy).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }));
    });

    test('restores the cooldown and attempt cap, including a completed give-up', async () => {
      putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });
      await transition('unhealthy');
      await advance(10_000);
      await advance(20_000);

      restartController();
      await advance(49_999);
      expect(gaveUpSpy).not.toHaveBeenCalled();
      await advance(1);
      expect(gaveUpSpy).toHaveBeenCalledTimes(1);

      restartController();
      await advance(60 * 60 * 1000);
      expect(mocks.restart).toHaveBeenCalledTimes(1);
      expect(gaveUpSpy).toHaveBeenCalledTimes(1);
      expect(listEpisodes()).toEqual([expect.objectContaining({ attempts: 1, gaveUp: true })]);

      await transition('healthy');
      expect(listEpisodes()).toEqual([]);
      await transition('unhealthy');
      await advance(10_000);
      expect(mocks.restart).toHaveBeenCalledTimes(2);
      expect(restartedSpy).toHaveBeenLastCalledWith(expect.objectContaining({ attempt: 1 }));
    });

    test('checks live health before resuming an overdue restart', async () => {
      putContainer();
      await transition('unhealthy');
      mocks.inspect.mockResolvedValue({
        Id: 'c1',
        Name: '/name-c1',
        State: { Running: true, Health: { Status: 'healthy' } },
      });
      shutdown();
      await advance(15_000);

      restartController();
      await advance(1);

      expect(mocks.inspect).toHaveBeenCalled();
      expect(mocks.restart).not.toHaveBeenCalled();
      expect(listEpisodes()).toEqual([]);
    });

    test.each(['ownership change', 'removal'])('discards stale state after %s', async (change) => {
      putContainer();
      await transition('unhealthy');
      if (change === 'ownership change') {
        putContainer('c1', { agent: 'elsewhere' });
      } else {
        containers.delete('c1');
      }

      restartController();
      await advance(10_000);

      expect(mocks.inspect).not.toHaveBeenCalled();
      expect(mocks.restart).not.toHaveBeenCalled();
      expect(listEpisodes()).toEqual([]);
    });

    test('skips corrupt episode rows and records saved under the wrong owner', async () => {
      putContainer();
      await transition('unhealthy');
      const insert = database.prepare('INSERT INTO store_metadata VALUES (?, ?, ?)');
      const key = episodeKey({ id: 'c2', watcher: 'local' });
      insert.run('autoheal-episode:broken', '{', '2027-01-02');
      insert.run(`autoheal-episode:${key}`, JSON.stringify(listEpisodes()[0]), '2027-01-02');

      restartController();
      await advance(10_000);

      expect(mocks.restart).toHaveBeenCalledTimes(1);
      expect(listEpisodes()).toEqual([expect.objectContaining({ containerId: 'c1' })]);
    });

    test.each([false, true])(
      'preserves the saved cooldown and retry cap through a database outage (exhausted=%s)',
      async (exhausted) => {
        putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' } });
        await transition('unhealthy');
        await advance(exhausted ? 80_000 : 15_000);
        const [record] = listEpisodes();
        shutdown();
        database.close();

        init();
        expect(mocks.log.warn).toHaveBeenCalledWith(
          expect.stringContaining('Auto-heal could not restore episodes'),
        );
        database = openDatabase(databasePath);
        createCollections(database);
        await transition('starting');
        await transition('unhealthy');
        expect(listEpisodes()).toEqual([record]);

        await advance(exhausted ? 80_000 : 65_000);
        expect(mocks.restart).toHaveBeenCalledTimes(1);
        expect(gaveUpSpy).toHaveBeenCalledTimes(1);
      },
    );

    test.each(['healthy', 'removed'])(
      'closes a saved episode during startup if the container is %s',
      async (what) => {
        putContainer();
        await transition('unhealthy');
        shutdown();
        database.close();
        init();

        if (what === 'healthy') {
          await transition('healthy');
          await transition('unhealthy');
        } else {
          containers.delete('c1');
          await event.emitContainerRemoved({ id: 'c1', watcher: 'local' });
        }

        database = openDatabase(databasePath);
        createCollections(database);
        await advance(AUTOHEAL_DEFER_MS);
        if (what === 'healthy') {
          expect(listEpisodes()[0]?.nextCheckAt).toBe(Date.now() + 10_000);
        } else {
          expect(listEpisodes()).toEqual([]);
        }
        expect(mocks.restart).not.toHaveBeenCalled();
      },
    );

    test.each([false, true])(
      'uses the later of persisted completion or Docker start time (controller saw completion=%s)',
      async (completed) => {
        putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.cooldown': '10s' } });
        holdRestarts();
        const startedAt = new Date(Date.now() + 25_000).toISOString();
        await transition('unhealthy');
        await advance(10_000);
        if (completed) {
          await advance(20_000);
          pendingRestarts[0].resolve();
          await advance(0);
          restartController();
        } else {
          shutdown();
          pendingRestarts[0].resolve();
          await advance(20_000);
          restartController();
        }
        mocks.inspect.mockResolvedValue({
          Id: 'c1',
          Name: '/name-c1',
          State: { Running: true, StartedAt: startedAt, Health: { Status: 'unhealthy' } },
        });

        await advance(completed ? 19_999 : 14_999);
        expect(mocks.restart).toHaveBeenCalledTimes(1);
        await advance(1);
        expect(mocks.restart).toHaveBeenCalledTimes(2);
      },
    );

    test.each(['starting', 'restarting'])(
      'defers a restored restart if Docker is %s',
      async (state) => {
        putContainer();
        await transition('unhealthy');
        mocks.inspect.mockResolvedValueOnce({
          Id: 'c1',
          Name: '/name-c1',
          State: {
            Running: true,
            Restarting: state === 'restarting',
            Health: { Status: state === 'restarting' ? 'unhealthy' : 'starting' },
          },
        });

        restartController();
        await advance(10_000);

        expect(mocks.restart).not.toHaveBeenCalled();
        expect(listEpisodes()[0]?.attempts).toBe(0);
        await advance(AUTOHEAL_DEFER_MS);
        expect(mocks.restart).toHaveBeenCalledTimes(1);
      },
    );

    test('deletes restored state if Docker reports the original disappeared', async () => {
      putContainer();
      await transition('unhealthy');
      mocks.inspect.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 404 }));

      restartController();
      await advance(10_000);

      expect(mocks.restart).not.toHaveBeenCalled();
      expect(listEpisodes()).toEqual([]);
    });

    test('waits for the agent transport before resuming the episode', async () => {
      putContainer('c1', { agent: 'edge' });
      await transition('unhealthy', 'c1', { agent: 'edge' });
      mocks.isAgentLifecycleUnsupported.mockReturnValueOnce(true);

      restartController();
      await advance(10_000);
      expect(mocks.restart).not.toHaveBeenCalled();
      await advance(AUTOHEAL_DEFER_MS);
      expect(mocks.restart).toHaveBeenCalledTimes(1);
    });

    test('keeps the first timer if the initial episode write fails', async () => {
      putContainer();
      database.exec('PRAGMA query_only = ON');
      await transition('unhealthy');
      expect(mocks.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Auto-heal could not handle a health change'),
      );
      database.exec('PRAGMA query_only = OFF');

      await advance(10_000);
      expect(mocks.restart).toHaveBeenCalledTimes(1);
    });

    test('durably records an attempt before restarting', async () => {
      putContainer();
      await transition('unhealthy');
      database.exec('PRAGMA query_only = ON');

      await advance(10_000);
      expect(mocks.restart).not.toHaveBeenCalled();
      expect(listEpisodes()[0]?.attempts).toBe(0);

      database.exec('PRAGMA query_only = OFF');
      await advance(AUTOHEAL_DEFER_MS);
      expect(restartedSpy).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }));
    });

    test('retries saving exhausted state before announcing the give-up', async () => {
      putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '0' } });
      await transition('unhealthy');
      database.exec('PRAGMA query_only = ON');

      await advance(10_000);
      expect(gaveUpSpy).not.toHaveBeenCalled();

      database.exec('PRAGMA query_only = OFF');
      await advance(AUTOHEAL_DEFER_MS);
      expect(gaveUpSpy).toHaveBeenCalledTimes(1);
      expect(listEpisodes()[0]?.gaveUp).toBe(true);
    });

    test.each(['1', '0'])(
      'does not keep a cancelled episode waiting for Docker with %s retries',
      async (retries) => {
        putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': retries } });
        await transition('unhealthy');
        let finishInspect!: (inspection: unknown) => void;
        mocks.inspect.mockReturnValueOnce(
          new Promise((resolve) => {
            finishInspect = resolve;
          }),
        );

        restartController();
        await advance(10_000);
        await transition('healthy');
        finishInspect({
          Id: 'c1',
          Name: '/name-c1',
          State: { Running: true, Health: { Status: 'unhealthy' } },
        });
        await advance(AUTOHEAL_DEFER_MS);

        expect(mocks.restart).not.toHaveBeenCalled();
        expect(gaveUpSpy).not.toHaveBeenCalled();
        expect(listEpisodes()).toEqual([]);
      },
    );

    test('defers a restored restart when an update starts during inspection', async () => {
      putContainer();
      await transition('unhealthy');
      const currentInspect = mocks.inspect.getMockImplementation();
      mocks.inspect.mockImplementationOnce(async () => {
        mocks.getActiveOperationByContainerId.mockReturnValue({ id: 'update' });
        return currentInspect?.();
      });

      restartController();
      await advance(10_000);
      expect(mocks.restart).not.toHaveBeenCalled();
      expect(listEpisodes()[0]?.attempts).toBe(0);
      mocks.getActiveOperationByContainerId.mockReturnValue(undefined);
      await advance(AUTOHEAL_DEFER_MS);
      expect(mocks.restart).toHaveBeenCalledTimes(1);
    });

    test('honors an opt-out that arrives during a restored restart check', async () => {
      const container = putContainer();
      await transition('unhealthy');
      const currentInspect = mocks.inspect.getMockImplementation();
      mocks.inspect.mockImplementationOnce(async () => {
        container.labels = {};
        return currentInspect?.();
      });

      restartController();
      await advance(10_000);
      expect(mocks.restart).not.toHaveBeenCalled();
      await advance(AUTOHEAL_DEFER_MS);
      expect(listEpisodes()).toEqual([]);
    });

    test('a late inspect failure after shutdown leaves no retry behind', async () => {
      putContainer();
      await transition('unhealthy');
      let failInspect!: (error: Error) => void;
      mocks.inspect.mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          failInspect = reject;
        }),
      );

      restartController();
      await advance(10_000);
      shutdown();
      failInspect(new Error('watcher disconnected'));
      await advance(AUTOHEAL_DEFER_MS);

      expect(mocks.restart).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    test.each(['starting', 'healthy', 'removed', 'error'])(
      'rechecks a restored give-up if inspected health is %s',
      async (status) => {
        putContainer('c1', { labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '0' } });
        await transition('unhealthy');
        if (status === 'removed' || status === 'error') {
          mocks.inspect.mockRejectedValueOnce(
            Object.assign(new Error(status), {
              statusCode: status === 'removed' ? 404 : 500,
            }),
          );
        } else {
          mocks.inspect.mockResolvedValueOnce({
            Id: 'c1',
            State: { Running: true, Health: { Status: status } },
          });
        }

        restartController();
        await advance(10_000);
        expect(gaveUpSpy).not.toHaveBeenCalled();
        await advance(AUTOHEAL_DEFER_MS);
        expect(gaveUpSpy).toHaveBeenCalledTimes(
          status === 'starting' || status === 'error' ? 1 : 0,
        );
      },
    );

    test('waits for a watch transport to return before consuming an attempt', async () => {
      putContainer();
      await transition('unhealthy');
      mocks.getWatcher.mockImplementationOnce(() => {
        throw new Error('Docker connection unavailable');
      });

      restartController();
      await advance(10_000);
      expect(mocks.restart).not.toHaveBeenCalled();
      expect(listEpisodes()).toEqual([expect.objectContaining({ attempts: 0 })]);
      await advance(AUTOHEAL_DEFER_MS);
      expect(mocks.restart).toHaveBeenCalledTimes(1);
      expect(restartedSpy).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }));
    });
  });

  test('init is idempotent', async () => {
    init();
    init();
    putContainer();

    await transition('unhealthy');
    await advance(10_000);

    expect(event.getLegacyListenerCountForTests('dd:container-removed')).toBe(1);
    expect(mocks.restart).toHaveBeenCalledTimes(1);
  });

  test('a restart that finishes after shutdown schedules nothing', async () => {
    holdRestarts();
    putContainer();

    await transition('unhealthy');
    await advance(10_000);
    shutdown();
    pendingRestarts[0].resolve();
    await advance(60 * 60 * 1000);

    expect(mocks.restart).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('restarts that overlap other events', () => {
  test('a healthy event during a restart closes the episode and schedules nothing', async () => {
    holdRestarts();
    putContainer();

    await transition('unhealthy');
    await advance(10_000);
    await transition('healthy');
    pendingRestarts[0].resolve();
    await advance(60 * 60 * 1000);

    expect(mocks.restart).toHaveBeenCalledTimes(1);
    expect(gaveUpSpy).not.toHaveBeenCalled();
    expect(restartedSpy).toHaveBeenCalledTimes(1);
  });

  test('an unhealthy event during a restart does not start a second one', async () => {
    holdRestarts();
    putContainer();

    await transition('unhealthy');
    await advance(10_000);
    await emitHealth('unhealthy');
    await advance(60 * 60 * 1000);
    expect(mocks.restart).toHaveBeenCalledTimes(1);

    pendingRestarts[0].resolve();
    await advance(70_000);
    expect(mocks.restart).toHaveBeenCalledTimes(2);
  });

  test('a new episode waits for the restart still running from the closed one', async () => {
    holdRestarts();
    putContainer();

    await transition('unhealthy');
    await advance(10_000);
    await transition('healthy');
    await transition('unhealthy');
    await advance(10_000);
    expect(mocks.restart).toHaveBeenCalledTimes(1);
    expect(mocks.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('a restart of it is already running'),
    );

    pendingRestarts[0].resolve();
    await advance(AUTOHEAL_DEFER_MS);
    expect(mocks.restart).toHaveBeenCalledTimes(2);
  });

  test('a container removed during a restart ends the episode', async () => {
    holdRestarts();
    putContainer();

    await transition('unhealthy');
    await advance(10_000);
    containers.delete('c1');
    pendingRestarts[0].resolve();
    await advance(60 * 60 * 1000);

    expect(mocks.restart).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a container that opts out during a restart ends the episode', async () => {
    holdRestarts();
    const container = putContainer();

    await transition('unhealthy');
    await advance(10_000);
    container.labels = {};
    pendingRestarts[0].resolve();
    await advance(60 * 60 * 1000);

    expect(mocks.restart).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('agent and local routing', () => {
  test('restarts a local container through the docker trigger found for it', async () => {
    const container = putContainer();

    await transition('unhealthy');
    await advance(10_000);

    expect(mocks.findDockerTriggerForContainer).toHaveBeenCalledWith(
      { 'docker.local': {} },
      container,
    );
    expect(mocks.getWatcher).toHaveBeenCalledWith(container);
    expect(mocks.isAgentLifecycleUnsupported).toHaveBeenCalledWith(container);
  });

  test('restarts an agent container through the same path and reports its agent', async () => {
    const container = putContainer('c1', {
      agent: 'edge',
      watcher: 'edge.docker.local',
      labels: { ...BASE_LABELS, 'dd.autoheal.max-retries': '1' },
    });

    await transition('unhealthy', 'c1', { agent: 'edge', watcher: 'edge.docker.local' });
    await advance(10_000);

    expect(mocks.findDockerTriggerForContainer).toHaveBeenCalledWith(
      { 'docker.local': {} },
      container,
    );
    expect(mocks.restart).toHaveBeenCalledTimes(1);
    expect(restartedSpy).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'edge', watcher: 'edge.docker.local' }),
    );

    await advance(70_000);
    expect(gaveUpSpy).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'edge', watcher: 'edge.docker.local' }),
    );
  });

  test('removing an agent container cancels its restart', async () => {
    putContainer('c1', { agent: 'edge', watcher: 'edge.docker.local' });

    await transition('unhealthy', 'c1', { agent: 'edge', watcher: 'edge.docker.local' });
    event.emitContainerRemoved({ id: 'c1', watcher: 'edge.docker.local', agent: 'edge' });
    await advance(60_000);

    expect(mocks.restart).not.toHaveBeenCalled();
  });

  test('skips an agent container whose agent has no controller Docker transport', async () => {
    putContainer('c1', { agent: 'edge', watcher: 'edge.docker.local' });
    mocks.isAgentLifecycleUnsupported.mockReturnValue(true);

    await transition('unhealthy', 'c1', { agent: 'edge', watcher: 'edge.docker.local' });
    await advance(60 * 60 * 1000);

    expect(mocks.restart).not.toHaveBeenCalled();
    expect(gaveUpSpy).not.toHaveBeenCalled();
    expect(mocks.log.debug).toHaveBeenCalledWith(
      'Auto-heal skipping container name-c1: agent lifecycle unsupported',
    );
  });

  test('skips every container when container actions are disabled', async () => {
    putContainer();
    mocks.getServerConfiguration.mockReturnValue({ feature: { containeractions: false } });

    await transition('unhealthy');
    await advance(60 * 60 * 1000);

    expect(mocks.restart).not.toHaveBeenCalled();
    expect(mocks.log.debug).toHaveBeenCalledWith(
      'Auto-heal skipping container name-c1: container actions are disabled',
    );
  });
});

describe('errors stay contained', () => {
  test('a store failure while handling an event is logged, not thrown', async () => {
    mocks.getContainer.mockImplementation(() => {
      throw new Error('store down');
    });

    await expect(emitHealth('unhealthy')).resolves.toBeUndefined();

    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Auto-heal could not handle a health change (store down)',
    );
  });

  test('retries the initial unhealthy read without another event', async () => {
    putContainer();
    mocks.getContainer.mockImplementationOnce(() => {
      throw new Error('store down');
    });

    await transition('unhealthy');
    await advance(AUTOHEAL_DEFER_MS + 9_999);
    expect(mocks.restart).not.toHaveBeenCalled();
    await advance(1);
    expect(restartedSpy).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }));
  });

  test.each(['healthy', 'removed', 'different agent', 'starting', 'shutdown'])(
    'drops a deferred unhealthy read after %s',
    async (what) => {
      putContainer();
      mocks.getContainer.mockImplementationOnce(() => {
        throw new Error('store down');
      });

      await transition('unhealthy');
      if (what === 'healthy') {
        await transition('healthy');
      } else if (what === 'removed') {
        await event.emitContainerRemoved({ id: 'c1', watcher: 'local' });
      } else if (what === 'different agent') {
        putContainer('c1', { agent: 'other' });
      } else if (what === 'starting') {
        await transition('starting');
      } else {
        shutdown();
      }
      await advance(AUTOHEAL_DEFER_MS + 10_000);
      expect(mocks.restart).not.toHaveBeenCalled();
    },
  );

  test('retries a transient store failure without waiting for a new health event', async () => {
    putContainer();

    await transition('unhealthy');
    mocks.getContainer.mockImplementationOnce(() => {
      throw new Error('store down');
    });
    await advance(10_000);

    expect(mocks.log.warn).toHaveBeenCalledWith(
      'Auto-heal check failed for container c1 (store down)',
    );
    expect(mocks.restart).not.toHaveBeenCalled();

    await advance(AUTOHEAL_DEFER_MS);
    expect(mocks.restart).toHaveBeenCalledTimes(1);
    expect(restartedSpy).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }));
  });

  test('a healthy transition cancels a check deferred by a store read error', async () => {
    putContainer();
    await transition('unhealthy');
    mocks.getContainer.mockImplementationOnce(() => {
      throw new Error('store down');
    });
    await advance(10_000);
    await transition('healthy');
    await advance(AUTOHEAL_DEFER_MS);
    expect(mocks.restart).not.toHaveBeenCalled();
  });

  test('preserves cooldown when the post-restart store read fails', async () => {
    putContainer();
    holdRestarts();
    await transition('unhealthy');
    await advance(10_000);
    await advance(5_000);

    mocks.getContainer.mockImplementationOnce(() => {
      throw new Error('store down');
    });
    pendingRestarts[0].resolve();

    await advance(69_999);
    expect(mocks.restart).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mocks.restart).toHaveBeenCalledTimes(2);
  });
});
