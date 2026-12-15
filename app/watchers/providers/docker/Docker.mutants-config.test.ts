// Mutation-testing follow-ups for Docker.ts: configuration schema, masking, logger
// bootstrap, instance defaults and small remote-auth helpers.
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
vi.mock('../../../registry/index.js');
vi.mock('../../../tag');
vi.mock('../../../util/parse-image-name.js');
vi.mock('../../../prometheus/watcher');
vi.mock('node:fs');
vi.mock('axios');
vi.mock('./maintenance.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./maintenance.js')>()),
  isInMaintenanceWindow: vi.fn(() => true),
  getNextMaintenanceWindow: vi.fn(() => undefined),
  hasNarrowMinuteField: vi.fn(() => false),
}));

import log from '../../../log/index.js';
import {
  createMockLog,
  setupDockerWatcherContainerSuite,
} from './Docker.containers.test.helpers.js';
import Docker from './Docker.js';

describe('Docker watcher mutation follow-ups: configuration and helpers', () => {
  let docker;

  setupDockerWatcherContainerSuite((state) => {
    docker = state.docker;
  });

  describe('instance defaults', () => {
    test('a fresh watcher starts with every runtime flag off', () => {
      const fresh = new Docker();
      expect(fresh.isDockerEventsListenerActive).toBe(false);
      expect(fresh.isCronWatchInProgress).toBe(false);
      expect(fresh.lastScanIncomplete).toBe(false);
      expect(fresh.cronWatchRescanIgnoreMaintenanceWindow).toBe(false);
      expect(fresh.cronWatchPendingDiscoveryRequested).toBe(false);
    });
  });

  describe('getConfigurationSchema', () => {
    const validate = (value: Record<string, unknown>) =>
      docker.getConfigurationSchema().validate(value);

    test('applies the documented defaults', () => {
      const { error, value } = validate({});
      expect(error).toBeUndefined();
      expect(value.socket).toBe('/var/run/docker.sock');
      expect(value.watchbydefault).toBe(true);
      expect(value.maintenancewindowtz).toBe('UTC');
      expect(value.jitter).toBe(60000);
      expect(value.cron).toBe('0 */6 * * *');
    });

    test('defaults auth.insecure to false and tag.family to strict', () => {
      const { error, value } = validate({ auth: {}, tag: { pin: {} } });
      expect(error).toBeUndefined();
      expect(value.auth.insecure).toBe(false);
      expect(value.tag.family).toBe('strict');
      expect(value.tag.pin.info).toBe(true);
    });

    test('accepts a zero or positive jitter and rejects a negative one', () => {
      expect(validate({ jitter: 100 }).error).toBeUndefined();
      expect(validate({ jitter: 0 }).error).toBeUndefined();
      expect(validate({ jitter: -1 }).error).toBeDefined();
    });

    test('accepts arbitrary keys inside the oidc auth block', () => {
      expect(
        validate({ auth: { oidc: { tokenurl: 'https://idp.example/token', extra: 1 } } }).error,
      ).toBeUndefined();
    });

    test('accepts both tag ceilings and both families', () => {
      expect(validate({ tag: { ceiling: 'major' } }).error).toBeUndefined();
      expect(validate({ tag: { ceiling: 'minor' } }).error).toBeUndefined();
      expect(validate({ tag: { ceiling: 'patch' } }).error).toBeDefined();
      expect(validate({ tag: { family: 'strict' } }).error).toBeUndefined();
      expect(validate({ tag: { family: 'loose' } }).error).toBeUndefined();
      expect(validate({ tag: { family: 'other' } }).error).toBeDefined();
    });

    test('accepts the same families and ceilings on an imgset entry', () => {
      const imgset = (tag: Record<string, unknown>) => ({ imgset: { app: { image: 'x', tag } } });
      expect(validate(imgset({ family: 'strict' })).error).toBeUndefined();
      expect(validate(imgset({ family: 'loose' })).error).toBeUndefined();
      expect(validate(imgset({ family: 'other' })).error).toBeDefined();
      expect(validate(imgset({ ceiling: 'major' })).error).toBeUndefined();
      expect(validate(imgset({ ceiling: 'minor' })).error).toBeUndefined();
      expect(validate(imgset({ ceiling: 'patch' })).error).toBeDefined();
    });

    test('allows the ssh-only fields over ssh and forbids them elsewhere', () => {
      const ssh = {
        protocol: 'ssh',
        host: 'remote',
        sshuser: 'deploy',
        sshhostkey: 'host-key',
      };
      expect(
        validate({
          ...ssh,
          sshpassword: 'pw',
          sshkeyfile: '/keys/id',
          sshpassphrase: 'phrase',
          sshagent: '/run/agent.sock',
        }).error,
      ).toBeUndefined();
      for (const field of ['sshpassword', 'sshkeyfile', 'sshpassphrase', 'sshagent']) {
        expect(
          validate({ protocol: 'http', host: 'remote', [field]: 'value' }).error,
        ).toBeDefined();
      }
    });
  });

  describe('maskConfiguration', () => {
    test('masks every oidc secret and leaves the rest readable', () => {
      docker.configuration = {
        socket: '/var/run/docker.sock',
        auth: {
          type: 'oidc',
          insecure: false,
          oidc: {
            tokenurl: 'https://idp.example/token',
            clientsecret: 'secret-a',
            accesstoken: 'secret-b',
            refreshtoken: 'secret-c',
          },
        },
      };
      const masked = docker.maskConfiguration();
      expect(masked.auth.oidc).toEqual({
        tokenurl: 'https://idp.example/token',
        clientsecret: '[REDACTED]',
        accesstoken: '[REDACTED]',
        refreshtoken: '[REDACTED]',
      });
    });

    test('reports no queued maintenance run when no window is configured', () => {
      docker.configuration = { socket: '/var/run/docker.sock' };
      docker.maintenanceWindowWatchQueued = true;
      expect(docker.maskConfiguration().maintenancewindowqueued).toBe(false);
    });

    test('reports the queued flag when a window is configured', () => {
      docker.configuration = {
        socket: '/var/run/docker.sock',
        maintenancewindow: '0 2 * * *',
        maintenancewindowtz: 'UTC',
      };
      docker.maintenanceWindowWatchQueued = true;
      expect(docker.maskConfiguration().maintenancewindowqueued).toBe(true);
    });
  });

  describe('warnIfNarrowMaintenanceWindow', () => {
    test('explains why a fixed minute field narrows the window', () => {
      docker.log = createMockLog();
      docker.configuration = { socket: '/var/run/docker.sock', maintenancewindow: '30 2 * * *' };

      docker.warnIfNarrowMaintenanceWindow();

      expect(docker.log.warn).toHaveBeenCalledWith(
        "Maintenance window '30 2 * * *' has a fixed minute field, so the window is only open during those exact minutes (cron is matched per minute, not as a range). Use '*' in the minute field to keep the window open for the whole hour(s), e.g. '* 2-3 * * *'.",
      );
    });

    test('stays quiet for a window that is not narrow', () => {
      docker.log = createMockLog();
      docker.configuration = { socket: '/var/run/docker.sock', maintenancewindow: '* 2 * * *' };

      docker.warnIfNarrowMaintenanceWindow();

      expect(docker.log.warn).not.toHaveBeenCalled();
    });
  });

  describe('isHttpsRemoteWatcher', () => {
    test.each([
      [{ protocol: 'https' }, true],
      [{ ca: 'ca-pem' }, true],
      [{ cert: 'cert-pem' }, true],
      [{ key: 'key-pem' }, true],
      [{ protocol: 'http' }, false],
      [{}, false],
    ])('%j -> %s', (options, expected) => {
      expect(docker.isHttpsRemoteWatcher(options)).toBe(expected);
    });
  });

  describe('isRemoteAuthInsecureModeEnabled', () => {
    test('is false without an auth block and only true for an explicit true', () => {
      docker.configuration = { socket: '/var/run/docker.sock' };
      expect(docker.isRemoteAuthInsecureModeEnabled()).toBe(false);
      docker.configuration = { socket: '/var/run/docker.sock', auth: { insecure: true } };
      expect(docker.isRemoteAuthInsecureModeEnabled()).toBe(true);
      docker.configuration = { socket: '/var/run/docker.sock', auth: { insecure: false } };
      expect(docker.isRemoteAuthInsecureModeEnabled()).toBe(false);
    });
  });

  describe('setRemoteAuthorizationHeader', () => {
    test('keeps the existing modem and its headers while adding Authorization', async () => {
      await docker.register('watcher', 'docker', 'test', {});
      docker.dockerApi.modem = { socketPath: '/keep/me', headers: { 'X-Existing': '1' } };

      docker.setRemoteAuthorizationHeader('Bearer abc');

      expect(docker.dockerApi.modem.socketPath).toBe('/keep/me');
      expect(docker.dockerApi.modem.headers).toEqual({
        'X-Existing': '1',
        Authorization: 'Bearer abc',
      });
    });

    test('creates the header map when the modem has none', async () => {
      await docker.register('watcher', 'docker', 'test', {});
      docker.dockerApi.modem = { socketPath: '/keep/me' };

      docker.setRemoteAuthorizationHeader('Bearer abc');

      expect(docker.dockerApi.modem).toEqual({
        socketPath: '/keep/me',
        headers: { Authorization: 'Bearer abc' },
      });
    });
  });

  describe('sleep', () => {
    test('resolves only after the requested delay', async () => {
      vi.useFakeTimers();
      const done = vi.fn();
      void docker.sleep(1000).then(done);

      await vi.advanceTimersByTimeAsync(999);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledTimes(1);
    });
  });

  describe('recordAliasFilterDecisions', () => {
    test('stores each decision for getRecentAliasFilterDecisions', () => {
      const decisions = [
        {
          timestamp: '2026-01-01T00:00:00.000Z',
          containerId: 'a',
          containerName: 'one',
          decision: 'allowed',
          reason: 'not-recreated-alias',
        },
        {
          timestamp: '2026-01-01T00:00:01.000Z',
          containerId: 'b',
          containerName: 'two',
          decision: 'skipped',
          reason: 'base-name-present-in-docker',
        },
      ];

      docker.recordAliasFilterDecisions(decisions);

      expect(docker.getRecentAliasFilterDecisions()).toEqual(decisions);
    });
  });

  describe('recreateDockerClient', () => {
    test('builds a new docker client', async () => {
      await docker.register('watcher', 'docker', 'test', {});
      const { default: mockDockerode } = await import('dockerode');
      (mockDockerode as unknown as ReturnType<typeof vi.fn>).mockClear();

      await docker.recreateDockerClient();

      expect(mockDockerode).toHaveBeenCalledTimes(1);
    });
  });

  describe('ensureLogger', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    test('scopes the logger to the watcher name', () => {
      const child = vi.spyOn(log, 'child').mockReturnValue(createMockLog() as never);
      docker.log = undefined;
      docker.name = 'edge';

      docker.ensureLogger();

      expect(child).toHaveBeenCalledWith({ component: 'watcher.docker.edge' });
    });

    test('falls back to the default component name for an unnamed watcher', () => {
      const child = vi.spyOn(log, 'child').mockReturnValue(createMockLog() as never);
      docker.log = undefined;
      docker.name = undefined;

      docker.ensureLogger();

      expect(child).toHaveBeenCalledWith({ component: 'watcher.docker.default' });
    });

    test('keeps an already initialised logger', () => {
      const child = vi.spyOn(log, 'child');
      const existing = createMockLog();
      docker.log = existing;

      docker.ensureLogger();

      expect(child).not.toHaveBeenCalled();
      expect(docker.log).toBe(existing);
    });

    test('the stderr fallback names the component and carries the init error', () => {
      vi.spyOn(log, 'child').mockImplementation(() => {
        throw new Error('log init failed');
      });
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      docker.log = undefined;
      docker.name = undefined;

      docker.ensureLogger();

      const payload = JSON.parse(`${stderr.mock.calls[0][0]}`);
      expect(payload.component).toBe('watcher.docker.default');
      expect(payload.context.error.message).toBe('log init failed');
    });

    test('survives a missing logger-failure counter', async () => {
      const mockPrometheus = await import('../../../prometheus/watcher.js');
      vi.spyOn(log, 'child').mockImplementation(() => {
        throw new Error('log init failed');
      });
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      mockPrometheus.getLoggerInitFailureCounter.mockReturnValue(undefined);
      docker.log = undefined;
      docker.name = 'edge';

      expect(() => docker.ensureLogger()).not.toThrow();
      expect(docker.log).toBeDefined();
    });

    test('counts the failure under the watcher type and name', async () => {
      const mockPrometheus = await import('../../../prometheus/watcher.js');
      vi.spyOn(log, 'child').mockImplementation(() => {
        throw new Error('log init failed');
      });
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const counter = { labels: vi.fn().mockReturnValue({ inc: vi.fn() }) };
      mockPrometheus.getLoggerInitFailureCounter.mockReturnValue(counter);
      docker.log = undefined;
      docker.name = 'edge';
      docker.type = undefined;

      docker.ensureLogger();

      expect(counter.labels).toHaveBeenCalledWith({ type: 'docker', name: 'edge' });
    });
  });
});
