// Mutation-testing follow-ups for Docker.ts: init scheduling, deregistration, the
// maintenance-window queue, next-run reporting and the post-update fast resync.
const mockDdEnvVars = vi.hoisted(() => ({}) as Record<string, string | undefined>);
vi.mock('../../../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../configuration/index.js')>()),
  ddEnvVars: mockDdEnvVars,
}));
vi.mock('dockerode');
vi.mock('node-cron');
vi.mock('../../../util/debounce.js');
vi.mock('../../../event');
vi.mock('../../../store/container');
vi.mock('../../../model/container');
vi.mock('../../../prometheus/watcher');
vi.mock('../../../registry/index.js');
vi.mock('../../../tag');
vi.mock('../../../util/parse-image-name.js');
vi.mock('node:fs');
vi.mock('axios');
vi.mock('./maintenance.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./maintenance.js')>()),
  isInMaintenanceWindow: vi.fn(() => true),
  getNextMaintenanceWindow: vi.fn(() => undefined),
  hasNarrowMinuteField: vi.fn(() => false),
}));

import {
  createMockLog,
  setupDockerWatcherContainerSuite,
} from './Docker.containers.test.helpers.js';

const OIDC_DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

describe('Docker watcher mutation follow-ups: lifecycle', () => {
  let docker;
  let mockDockerApi;
  let cron;
  let event;
  let storeContainer;
  let maintenance;

  setupDockerWatcherContainerSuite((state) => {
    docker = state.docker;
    mockDockerApi = state.mockDockerApi;
  });

  beforeEach(async () => {
    cron = (await import('node-cron')).default;
    event = await import('../../../event/index.js');
    storeContainer = await import('../../../store/container.js');
    maintenance = await import('./maintenance.js');
  });

  // Registers (so the client is built), tears the first init down, then returns a watcher whose
  // next init() runs against a mock logger with stubbed scans and event listener.
  async function prepareForInit(configuration: Record<string, unknown> = {}) {
    vi.useFakeTimers();
    await docker.register('watcher', 'docker', 'test', configuration);
    await docker.deregisterComponent();
    docker.log = createMockLog();
    docker.watchFromCron = vi.fn().mockResolvedValue([]);
    docker.listenDockerEvents = vi.fn();
    vi.mocked(cron.schedule).mockClear();
  }

  describe('init', () => {
    test('logs the cron expression and schedules the scan with its jitter', async () => {
      await prepareForInit({ cron: '*/5 * * * *', jitter: 1234 });

      await docker.init();

      expect(docker.log.info).toHaveBeenCalledWith('Cron scheduled (*/5 * * * *)');
      expect(cron.schedule).toHaveBeenCalledWith('*/5 * * * *', expect.any(Function), {
        maxRandomDelay: 1234,
      });
    });

    const MIRRORS_IN_USE =
      "Using the daemon's registry mirrors for Docker Hub lookups (https://mirror.example.com)";

    test.each([
      ['reports the daemon registry mirrors it will use', {}, true],
      [
        'ignores the daemon mirrors when registrymirrors is false',
        { registrymirrors: false },
        false,
      ],
    ])('%s at startup', async (_name, configuration, used) => {
      await prepareForInit(configuration);
      mockDockerApi.info = vi
        .fn()
        .mockResolvedValue({ RegistryConfig: { Mirrors: ['https://mirror.example.com'] } });

      await docker.init();

      expect(vi.mocked(docker.log.info).mock.calls.some(([m]) => m === MIRRORS_IN_USE)).toBe(used);
    });

    test('warns once that a direct socket watcher is not behind a proxy', async () => {
      await prepareForInit({ socket: '/var/run/docker.sock' });

      await docker.init();

      const proxyWarnings = vi
        .mocked(docker.log.warn)
        .mock.calls.filter(([message]) => String(message).includes('socket proxy'));
      expect(proxyWarnings).toHaveLength(1);
      expect(proxyWarnings[0][0]).toContain('DD_WATCHER_TEST_PROXYWARNING=false');
    });

    test('does not warn when PROXYWARNING is false', async () => {
      await prepareForInit({ socket: '/var/run/docker.sock', proxywarning: false });

      await docker.init();

      expect(docker.log.warn).not.toHaveBeenCalledWith(expect.stringContaining('socket proxy'));
    });

    test('does not warn for a TCP host watcher', async () => {
      await prepareForInit({ host: 'socket-proxy', port: 2375 });

      await docker.init();

      expect(docker.log.warn).not.toHaveBeenCalledWith(expect.stringContaining('socket proxy'));
    });

    test('the cron tick scans with the schedule reason', async () => {
      await prepareForInit();
      await docker.init();

      const tick = vi.mocked(cron.schedule).mock.calls[0][1] as () => void;
      tick();

      expect(docker.watchFromCron).toHaveBeenCalledWith({ reason: 'schedule' });
    });

    test('scans once at startup with the startup reason after the start delay', async () => {
      await prepareForInit();
      await docker.init();

      await vi.advanceTimersByTimeAsync(999);
      expect(docker.watchFromCron).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(docker.watchFromCron).toHaveBeenCalledTimes(1);
      expect(docker.watchFromCron).toHaveBeenCalledWith({ reason: 'startup' });
    });

    test('starts the docker events listener only when watchevents is on', async () => {
      await prepareForInit({ watchevents: true });
      await docker.init();
      expect(docker.isDockerEventsListenerActive).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(docker.listenDockerEvents).toHaveBeenCalledTimes(1);
    });

    test('leaves the events listener off when watchevents is off', async () => {
      await prepareForInit({ watchevents: false });
      docker.isDockerEventsListenerActive = true;

      await docker.init();

      expect(docker.isDockerEventsListenerActive).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(docker.listenDockerEvents).not.toHaveBeenCalled();
    });

    test('defers a first-time OIDC device authorization to the first scheduled scan', async () => {
      await prepareForInit({
        host: 'remote.example',
        protocol: 'https',
        port: 2376,
        auth: { type: 'oidc', oidc: { deviceurl: 'https://idp.example/device' } },
      });
      docker.initWatcher = vi.fn();
      docker.ensureRemoteAuthHeaders = vi.fn();

      await docker.init();

      expect(docker.ensureRemoteAuthHeaders).not.toHaveBeenCalled();
      expect(docker.log.info).toHaveBeenCalledWith(
        'Remote watcher test needs first-time OIDC device authorization; deferring it to the first scheduled scan instead of blocking startup',
      );
    });

    test('refreshes remote auth before seeding and warns when that fails', async () => {
      await prepareForInit();
      docker.ensureRemoteAuthHeaders = vi.fn().mockRejectedValue(new Error('idp down'));

      await docker.init();

      expect(docker.ensureRemoteAuthHeaders).toHaveBeenCalledTimes(1);
      expect(docker.log.warn).toHaveBeenCalledWith(
        'Unable to refresh remote auth before seeding controller-local container ids (idp down)',
      );
    });
  });

  describe('wouldRefreshRequireInteractiveOidcDeviceFlow', () => {
    const interactive = {
      host: 'remote.example',
      socket: '/var/run/docker.sock',
      auth: { type: 'oidc', oidc: { deviceurl: 'https://idp.example/device' } },
    };
    const check = () => docker.wouldRefreshRequireInteractiveOidcDeviceFlow();

    test('is true for an uncached oidc watcher with a device url and no explicit grant', () => {
      docker.configuration = structuredClone(interactive);
      expect(check()).toBe(true);
    });

    test('is false without a remote host', () => {
      docker.configuration = { ...structuredClone(interactive), host: undefined };
      expect(check()).toBe(false);
    });

    test('is false without an auth block', () => {
      docker.configuration = { ...structuredClone(interactive), auth: undefined };
      expect(check()).toBe(false);
    });

    test('is false for a non-oidc auth type even when device settings are present', () => {
      docker.configuration = {
        ...structuredClone(interactive),
        auth: { type: 'basic', user: 'u', password: 'p', oidc: interactive.auth.oidc },
      };
      expect(check()).toBe(false);
    });

    test('is false while a cached access token is still valid', () => {
      docker.configuration = structuredClone(interactive);
      docker.remoteOidcAccessToken = 'x'.repeat(24);
      docker.remoteOidcAccessTokenExpiresAt = Date.now() + 3_600_000;
      expect(check()).toBe(false);
    });

    test('is false when no device url is configured', () => {
      docker.configuration = {
        ...structuredClone(interactive),
        auth: { type: 'oidc', oidc: { tokenurl: 'https://idp.example/token' } },
      };
      expect(check()).toBe(false);
    });

    test('is false when the grant type resolves to a non-interactive grant', () => {
      docker.configuration = {
        ...structuredClone(interactive),
        auth: {
          type: 'oidc',
          oidc: { deviceurl: 'https://idp.example/device', granttype: 'client_credentials' },
        },
      };
      expect(check()).toBe(false);
    });

    test('is false for an explicit device_code grant that has no device url', () => {
      docker.configuration = {
        ...structuredClone(interactive),
        auth: { type: 'oidc', oidc: { granttype: OIDC_DEVICE_GRANT } },
      };
      expect(check()).toBe(false);
    });

    test('is true for an explicit device_code grant', () => {
      docker.configuration = {
        ...structuredClone(interactive),
        auth: {
          type: 'oidc',
          oidc: { deviceurl: 'https://idp.example/device', granttype: OIDC_DEVICE_GRANT },
        },
      };
      expect(check()).toBe(true);
    });

    test('is false when a refresh token takes the grant over', () => {
      docker.configuration = structuredClone(interactive);
      docker.remoteOidcRefreshToken = 'r'.repeat(24);
      expect(check()).toBe(false);
    });
  });

  describe('deregisterComponent', () => {
    test('marks the watcher stopped and invalidates in-flight scans', async () => {
      await docker.register('watcher', 'docker', 'test', {});
      docker.isDockerEventsListenerActive = true;
      const before = docker.scanGeneration;

      await docker.deregisterComponent();

      expect(docker.isDockerEventsListenerActive).toBe(false);
      expect(docker.scanGeneration).toBe(before + 1);
    });

    test('cancels a pending docker events reconnect', async () => {
      vi.useFakeTimers();
      await docker.register('watcher', 'docker', 'test', {});
      const reconnect = vi.fn();
      docker.dockerEventsReconnectTimeout = setTimeout(reconnect, 500);

      await docker.deregisterComponent();
      await vi.advanceTimersByTimeAsync(1000);

      expect(reconnect).not.toHaveBeenCalled();
      expect(docker.dockerEventsReconnectTimeout).toBeUndefined();
    });

    test('destroys the live docker events stream', async () => {
      await docker.register('watcher', 'docker', 'test', {});
      const stream = { on: vi.fn(), removeAllListeners: vi.fn(), destroy: vi.fn() };
      docker.dockerEventsStream = stream;

      await docker.deregisterComponent();

      expect(stream.destroy).toHaveBeenCalledTimes(1);
      expect(docker.dockerEventsStream).toBeUndefined();
    });

    test('does not clear timers that were never armed', async () => {
      await docker.register('watcher', 'docker', 'test', {});
      docker.watchCronTimeout = undefined;
      docker.listenDockerEventsTimeout = undefined;
      docker.dockerEventsReconnectTimeout = undefined;
      const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

      await docker.deregisterComponent();

      expect(clearSpy).not.toHaveBeenCalledWith(undefined);
      clearSpy.mockRestore();
    });

    test('ignores a docker event that cannot be summarised', () => {
      docker.recentDockerEvents = [];
      docker.recordRecentDockerEvent(undefined);
      docker.recordRecentDockerEvent('not an event');
      expect(docker.recentDockerEvents).toEqual([]);
    });

    test('cleanupDockerEventsStream keeps the stream alive unless asked to destroy it', async () => {
      await docker.register('watcher', 'docker', 'test', {});
      const stream = { on: vi.fn(), removeAllListeners: vi.fn(), destroy: vi.fn() };
      docker.dockerEventsStream = stream;

      docker.cleanupDockerEventsStream();

      expect(stream.removeAllListeners).toHaveBeenCalled();
      expect(stream.destroy).not.toHaveBeenCalled();
    });
  });

  describe('maintenance window helpers', () => {
    beforeEach(() => {
      docker.configuration = {
        socket: '/var/run/docker.sock',
        cron: '0 * * * *',
        maintenancewindowtz: 'UTC',
      };
    });

    test('a watcher without a window is always open, whatever the helper says', () => {
      maintenance.isInMaintenanceWindow.mockReturnValue(false);
      expect(docker.isMaintenanceWindowOpen()).toBe(true);
    });

    test('a watcher without a window has no next window', () => {
      maintenance.getNextMaintenanceWindow.mockReturnValue(new Date('2026-01-01T02:00:00.000Z'));
      expect(docker.getNextMaintenanceWindowDate()).toBeUndefined();
    });

    test('a watcher without a cron has no next scheduled run', () => {
      docker.configuration.cron = '';
      cron.createTask.mockReturnValue({
        destroy: vi.fn(),
        timeMatcher: { getNextMatch: vi.fn().mockReturnValue(new Date('2026-01-01T02:00:00Z')) },
      });
      expect(docker.getNextScheduledRunDate()).toBeUndefined();
      expect(cron.createTask).not.toHaveBeenCalled();
    });

    test('a failing matcher drops the cached task so the next call rebuilds it', () => {
      const next = new Date('2026-01-01T02:00:00.000Z');
      cron.createTask
        .mockReturnValueOnce({
          destroy: vi.fn(),
          timeMatcher: {
            getNextMatch: vi.fn(() => {
              throw new Error('matcher broke');
            }),
          },
        })
        .mockReturnValueOnce({
          destroy: vi.fn(),
          timeMatcher: { getNextMatch: vi.fn().mockReturnValue(next) },
        });

      expect(docker.getNextScheduledRunDate()).toBeUndefined();
      expect(docker.getNextScheduledRunDate()).toEqual(next);
      expect(cron.createTask).toHaveBeenCalledTimes(2);
    });
  });

  describe('getNextRunAt under a scan-scoped maintenance window', () => {
    const next = new Date('2026-01-01T02:00:00.000Z');

    beforeEach(() => {
      docker.configuration = {
        socket: '/var/run/docker.sock',
        cron: '0 * * * *',
        maintenancewindow: '0 2 * * *',
        maintenancewindowtz: 'UTC',
        maintenancewindowscope: 'scan',
      };
      cron.createTask.mockReturnValue({
        destroy: vi.fn(),
        timeMatcher: { getNextMatch: vi.fn().mockReturnValue(next) },
      });
    });

    test('reports no next run while queued and the window has no next opening', () => {
      docker.maintenanceWindowWatchQueued = true;
      maintenance.getNextMaintenanceWindow.mockReturnValue(undefined);

      expect(docker.getNextRunAt()).toBeUndefined();
    });

    test('reports the next opening while a scan is queued', () => {
      docker.maintenanceWindowWatchQueued = true;
      const opening = new Date('2026-01-02T02:00:00.000Z');
      maintenance.getNextMaintenanceWindow.mockReturnValue(opening);

      expect(docker.getNextRunAt()).toBe(opening.toISOString());
    });

    test('reports no next run when the next cron tick is outside the window and no window follows', () => {
      maintenance.isInMaintenanceWindow.mockReturnValue(false);
      maintenance.getNextMaintenanceWindow.mockReturnValue(undefined);

      expect(docker.getNextRunAt()).toBeUndefined();
    });

    test('reports the next cron tick when it lands inside the window', () => {
      maintenance.isInMaintenanceWindow.mockReturnValue(true);

      expect(docker.getNextRunAt()).toBe(next.toISOString());
    });
  });

  describe('checkQueuedMaintenanceWindowWatch', () => {
    beforeEach(() => {
      docker.log = createMockLog();
      docker.watchFromCron = vi.fn().mockResolvedValue([]);
    });

    test('drops a queued flag when no window is configured', async () => {
      docker.configuration = { socket: '/var/run/docker.sock' };
      docker.maintenanceWindowWatchQueued = true;

      await docker.checkQueuedMaintenanceWindowWatch();

      expect(docker.maintenanceWindowWatchQueued).toBe(false);
      expect(docker.watchFromCron).not.toHaveBeenCalled();
    });

    test('does nothing when a window is configured but nothing is queued', async () => {
      docker.configuration = {
        socket: '/var/run/docker.sock',
        maintenancewindow: '0 2 * * *',
        maintenancewindowtz: 'UTC',
      };
      docker.maintenanceWindowWatchQueued = false;

      await docker.checkQueuedMaintenanceWindowWatch();

      expect(docker.watchFromCron).not.toHaveBeenCalled();
      expect(docker.log.info).not.toHaveBeenCalled();
    });

    test('runs the queued scan with the window override once the window opens', async () => {
      docker.configuration = {
        socket: '/var/run/docker.sock',
        maintenancewindow: '0 2 * * *',
        maintenancewindowtz: 'UTC',
      };
      docker.maintenanceWindowWatchQueued = true;
      maintenance.isInMaintenanceWindow.mockReturnValue(true);

      await docker.checkQueuedMaintenanceWindowWatch();

      expect(docker.log.info).toHaveBeenCalledWith(
        'Maintenance window opened - running queued update check',
      );
      expect(docker.watchFromCron).toHaveBeenCalledWith({
        ignoreMaintenanceWindow: true,
        reason: 'maintenance-window',
      });
    });
  });

  describe('maybeFastResyncAfterUpdate', () => {
    beforeEach(async () => {
      await docker.register('watcher', 'docker', 'test', {});
      docker.log = createMockLog();
      docker.watchContainer = vi.fn().mockResolvedValue({});
      storeContainer.getContainers.mockReturnValue([]);
      mockDockerApi.listContainers.mockClear();
      storeContainer.getContainers.mockClear();
    });

    test('ignores an update event that names no container', async () => {
      event.getContainerUpdateAppliedEventContainerName.mockReturnValue(undefined);

      await docker.maybeFastResyncAfterUpdate({});

      expect(storeContainer.getContainers).not.toHaveBeenCalled();
      expect(storeContainer.markPendingFreshStateAfterManualUpdate).not.toHaveBeenCalled();
      expect(docker.watchContainer).not.toHaveBeenCalled();
    });

    test('leaves the pending update alone after a dry run', async () => {
      event.getContainerUpdateAppliedEventContainerName.mockReturnValue('dashy');

      await docker.maybeFastResyncAfterUpdate({ containerName: 'dashy', phase: 'dryrun' });

      expect(storeContainer.getContainers).not.toHaveBeenCalled();
      expect(storeContainer.markPendingFreshStateAfterManualUpdate).not.toHaveBeenCalled();
      expect(docker.watchContainer).not.toHaveBeenCalled();
    });

    test('looks the container up among this watcher rows only', async () => {
      event.getContainerUpdateAppliedEventContainerName.mockReturnValue('dashy');

      await docker.maybeFastResyncAfterUpdate({});

      expect(storeContainer.getContainers).toHaveBeenCalledWith({ watcher: 'test' });
    });

    test('does not touch the store or scan when no row matches', async () => {
      event.getContainerUpdateAppliedEventContainerName.mockReturnValue('dashy');
      storeContainer.getContainers.mockReturnValue([{ id: 'x', name: 'other', watcher: 'test' }]);

      await expect(docker.maybeFastResyncAfterUpdate({})).resolves.toBeUndefined();

      expect(storeContainer.markPendingFreshStateAfterManualUpdate).not.toHaveBeenCalled();
      expect(mockDockerApi.listContainers).not.toHaveBeenCalled();
      expect(docker.watchContainer).not.toHaveBeenCalled();
    });

    test('skips the resync while a scan-scoped window is closed', async () => {
      docker.configuration.maintenancewindow = '0 2 * * *';
      docker.configuration.maintenancewindowscope = 'scan';
      maintenance.isInMaintenanceWindow.mockReturnValue(false);
      event.getContainerUpdateAppliedEventContainerName.mockReturnValue('dashy');
      storeContainer.getContainers.mockReturnValue([{ id: 'x', name: 'dashy', watcher: 'test' }]);

      await docker.maybeFastResyncAfterUpdate({});

      expect(storeContainer.markPendingFreshStateAfterManualUpdate).not.toHaveBeenCalled();
      expect(docker.watchContainer).not.toHaveBeenCalled();
    });

    test('a replacement lookup that finds nothing falls back quietly', async () => {
      event.getContainerUpdateAppliedEventContainerName.mockReturnValue('dashy');
      const row = { id: 'x', name: 'dashy', watcher: 'test' };
      storeContainer.getContainers.mockReturnValue([row]);
      mockDockerApi.listContainers.mockResolvedValue([
        { Id: 'other', Names: ['/dashy-extra'] },
        { Id: 'nameless' },
      ]);

      await docker.maybeFastResyncAfterUpdate({});

      expect(docker.log.debug).not.toHaveBeenCalled();
      expect(docker.watchContainer).toHaveBeenCalledWith(row, { emitBatchEvent: false });
    });

    test('a failed replacement lookup is reported at debug level', async () => {
      event.getContainerUpdateAppliedEventContainerName.mockReturnValue('dashy');
      storeContainer.getContainers.mockReturnValue([{ id: 'x', name: 'dashy', watcher: 'test' }]);
      mockDockerApi.listContainers.mockRejectedValue(new Error('socket hang up'));

      await docker.maybeFastResyncAfterUpdate({});

      expect(docker.log.debug).toHaveBeenCalledWith(
        'Unable to resolve the replacement container "dashy" (socket hang up)',
      );
    });
  });

  describe('schedulePendingDiscoverySettleWatch without a debounced watcher', () => {
    test('scans with the discovery-settle reason once the settle window passes', async () => {
      vi.useFakeTimers();
      await docker.register('watcher', 'docker', 'test', { watchevents: false });
      docker.watchFromCron = vi.fn().mockResolvedValue([]);
      docker.watchCronDebounced = undefined;
      docker.configuration.discoverysettlems = 5000;
      docker.pendingDiscoveries.set('abc', { firstSeenAtMs: Date.now(), name: 'svc' });

      docker.schedulePendingDiscoverySettleWatch();
      await vi.advanceTimersByTimeAsync(5000);

      expect(
        docker.watchFromCron.mock.calls.filter(([o]) => o.reason === 'discovery-settle'),
      ).toEqual([[{ reason: 'discovery-settle', scope: 'pending-discoveries' }]]);
    });
  });
});
