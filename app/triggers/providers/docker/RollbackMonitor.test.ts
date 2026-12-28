import { describe, expect, test, vi } from 'vitest';

import RollbackMonitor from './RollbackMonitor.js';
import { cancelRollbackMonitor } from './rollback-monitor-registry.js';

function createLogger() {
  return {
    child: vi.fn(() => ({ warn: vi.fn() })),
  };
}

function createContainer(overrides = {}) {
  return {
    name: 'web',
    watcher: 'local',
    identityKey: '::local::web',
    image: {
      tag: { value: '1.2.3' },
      digest: { repo: 'sha256:abc' },
    },
    labels: {},
    ...overrides,
  };
}

function createMonitor(overrides = {}) {
  return new RollbackMonitor({
    getPreferredLabelValue: (labels, ddKey, wudKey) => labels?.[ddKey] ?? labels?.[wudKey],
    getLogger: () => ({ child: () => ({ warn: vi.fn() }) }),
    getCurrentContainer: vi.fn(),
    inspectContainer: vi.fn(),
    startHealthMonitor: vi.fn(),
    getTriggerInstance: vi.fn(() => ({ marker: true })),
    resolveContainerBackupScope: vi.fn(() => ({
      containerName: 'web',
      containerIdentityKey: '::local::web',
    })),
    ...overrides,
  });
}

describe('RollbackMonitor', () => {
  test('constructor provides default logger and trigger-instance fallbacks', () => {
    const monitor = new RollbackMonitor({
      getPreferredLabelValue: () => undefined,
      getCurrentContainer: vi.fn(),
      inspectContainer: vi.fn(),
      startHealthMonitor: vi.fn(),
      resolveContainerBackupScope: vi.fn(),
    });

    expect(monitor.getLogger()).toBeUndefined();
    expect(monitor.getTriggerInstance()).toBeUndefined();
  });

  test('constructor should throw when required dependencies are missing', () => {
    expect(() => new RollbackMonitor({} as never)).toThrow(
      'RollbackMonitor requires dependency "getPreferredLabelValue"',
    );
  });

  test('getConfig parses rollback labels and applies defaults for invalid values', () => {
    const logger = createLogger();
    const monitor = createMonitor({
      getLogger: () => logger,
    });

    const config = monitor.getConfig(
      createContainer({
        labels: {
          'dd.rollback.auto': 'TrUe',
          'dd.rollback.window': '120000',
          'dd.rollback.interval': '5000',
        },
      }),
    );

    expect(config).toEqual({
      autoRollback: true,
      rollbackWindow: 120000,
      rollbackInterval: 5000,
    });

    const configWithInvalidValues = monitor.getConfig(
      createContainer({
        labels: {
          'dd.rollback.auto': 'false',
          'dd.rollback.window': '0',
          'dd.rollback.interval': 'NaN',
        },
      }),
    );

    expect(configWithInvalidValues).toEqual({
      autoRollback: false,
      rollbackWindow: 300000,
      rollbackInterval: 10000,
    });

    const warnCalls = logger.child.mock.results
      .map((result) => result.value?.warn)
      .filter(Boolean)
      .flatMap((warnSpy) => warnSpy.mock.calls.map((call) => call[0]));
    expect(warnCalls).toContain('Invalid rollback window label value — using default 300000ms');
    expect(warnCalls).toContain('Invalid rollback interval label value — using default 10000ms');
  });

  test('getConfig rejects partially numeric rollback labels', () => {
    const logger = createLogger();
    const monitor = createMonitor({
      getLogger: () => logger,
    });

    const config = monitor.getConfig(
      createContainer({
        labels: {
          'dd.rollback.window': '120000ms',
          'dd.rollback.interval': '5.5',
        },
      }),
    );

    expect(config.rollbackWindow).toBe(300000);
    expect(config.rollbackInterval).toBe(10000);

    const warnCalls = logger.child.mock.results
      .map((result) => result.value?.warn)
      .filter(Boolean)
      .flatMap((warnSpy) => warnSpy.mock.calls.map((call) => call[0]));
    expect(warnCalls).toContain('Invalid rollback window label value — using default 300000ms');
    expect(warnCalls).toContain('Invalid rollback interval label value — using default 10000ms');
  });

  test('start should no-op when auto-rollback is disabled', async () => {
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({
      getCurrentContainer: vi.fn(),
      startHealthMonitor,
    });

    await monitor.start(
      {},
      createContainer(),
      { autoRollback: false },
      { info: vi.fn(), warn: vi.fn() },
    );

    expect(startHealthMonitor).not.toHaveBeenCalled();
  });

  test('start should warn when recreated container cannot be found', async () => {
    const warn = vi.fn();
    const getCurrentContainer = vi.fn().mockResolvedValue(undefined);
    const monitor = createMonitor({
      getCurrentContainer,
    });

    await monitor.start(
      {},
      createContainer(),
      { autoRollback: true, rollbackWindow: 1, rollbackInterval: 1 },
      { info: vi.fn(), warn },
    );

    expect(getCurrentContainer).toHaveBeenCalledWith({}, { id: 'web' });
    expect(warn).toHaveBeenCalledWith(
      'Cannot find recreated container by name — skipping health monitoring',
    );
  });

  test('start should warn when recreated container has no healthcheck', async () => {
    const warn = vi.fn();
    const newContainer = { id: 'new-container' };
    const monitor = createMonitor({
      getCurrentContainer: vi.fn().mockResolvedValue(newContainer),
      inspectContainer: vi.fn().mockResolvedValue({ Id: 'new-container', State: {} }),
    });

    await monitor.start(
      {},
      createContainer(),
      { autoRollback: true, rollbackWindow: 60_000, rollbackInterval: 5_000 },
      { info: vi.fn(), warn },
    );

    expect(warn).toHaveBeenCalledWith(
      'Auto-rollback enabled but container has no HEALTHCHECK defined — skipping health monitoring',
    );
  });

  test('start should launch health monitor with rollback parameters when container is healthy-check capable', async () => {
    const info = vi.fn();
    const startHealthMonitor = vi.fn();
    const getTriggerInstance = vi.fn(() => ({ triggerMarker: true }));
    const newContainer = { id: 'new-container' };
    const monitor = createMonitor({
      getCurrentContainer: vi.fn().mockResolvedValue(newContainer),
      inspectContainer: vi.fn().mockResolvedValue({
        Id: 'new-container-id',
        State: { Health: { Status: 'starting' } },
      }),
      startHealthMonitor,
      getTriggerInstance,
    });

    // The compose action resolves the service to roll back from this
    // container's registry, watcher and labels, so the monitor has to receive
    // it whole rather than a name and the replacement's id (DR-101).
    const container = createContainer({
      image: { registry: { name: 'hub' }, tag: { value: '1.0.0' }, digest: {} },
      updateKind: { remoteValue: '2.0.0' },
    });

    await monitor.start(
      { api: true },
      container,
      { autoRollback: true, rollbackWindow: 120_000, rollbackInterval: 3_000 },
      { info, warn: vi.fn() },
    );

    expect(info).toHaveBeenCalledWith('Starting health monitor (window=120000ms, interval=3000ms)');
    expect(startHealthMonitor).toHaveBeenCalledWith({
      dockerApi: { api: true },
      container,
      containerId: 'new-container-id',
      containerName: 'web',
      backupImageTag: '2.0.0',
      backupImageDigest: undefined,
      backupScope: {
        containerName: 'web',
        containerIdentityKey: '::local::web',
      },
      window: 120_000,
      interval: 3_000,
      wasRunning: true,
      triggerInstance: { triggerMarker: true },
      log: { info, warn: expect.any(Function) },
    });
    expect(getTriggerInstance).toHaveBeenCalledTimes(1);
  });

  test('start should use current image tag when update kind has no remote value', async () => {
    const startHealthMonitor = vi.fn();
    const newContainer = { id: 'new-container' };
    const monitor = createMonitor({
      getCurrentContainer: vi.fn().mockResolvedValue(newContainer),
      inspectContainer: vi.fn().mockResolvedValue({
        Id: 'new-container-id',
        State: { Health: { Status: 'starting' } },
      }),
      startHealthMonitor,
    });

    await monitor.start(
      { api: true },
      createContainer({
        image: { tag: { value: '1.2.3' }, digest: {} },
        updateKind: undefined,
      }),
      { autoRollback: true, rollbackWindow: 120_000, rollbackInterval: 3_000 },
      { info: vi.fn(), warn: vi.fn() },
    );

    expect(startHealthMonitor).toHaveBeenCalledWith(
      expect.objectContaining({
        backupImageTag: '1.2.3',
      }),
    );
  });

  test.each([
    ['another container', { Id: 'newer-container', State: { Health: {}, Running: true } }],
    ['nothing readable', undefined],
  ])('arms nothing when the name now holds %s', async (_name, spec) => {
    const startHealthMonitor = vi.fn();
    const logContainer = { info: vi.fn(), warn: vi.fn() };
    const monitor = createMonitor({
      getCurrentContainer: vi.fn().mockResolvedValue({}),
      inspectContainer: vi.fn().mockResolvedValue(spec),
      startHealthMonitor,
    });

    await monitor.start(
      {},
      createContainer(),
      { autoRollback: true, rollbackWindow: 1000, rollbackInterval: 100 },
      logContainer,
      'replacement-id',
    );

    expect(startHealthMonitor).not.toHaveBeenCalled();
    expect(logContainer.warn).toHaveBeenCalledWith(
      'The recreated container has been replaced again — skipping health monitoring',
    );
  });

  test('gives up on a replacement inspect that never answers', async () => {
    vi.useFakeTimers();
    try {
      const monitor = createMonitor({
        getCurrentContainer: vi.fn().mockResolvedValue({}),
        inspectContainer: vi.fn(() => new Promise<never>(() => {})),
      });
      const started = monitor.start(
        {},
        createContainer(),
        { autoRollback: true, rollbackWindow: 1000, rollbackInterval: 100 },
        { info: vi.fn(), warn: vi.fn() },
        'replacement-id',
      );
      const refused = expect(started).rejects.toThrow('did not answer within 30000ms');
      await vi.advanceTimersByTimeAsync(30_000);
      await refused;
    } finally {
      vi.useRealTimers();
    }
  });

  test('arms the monitor on the expected replacement', async () => {
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({
      getCurrentContainer: vi.fn().mockResolvedValue({}),
      inspectContainer: vi
        .fn()
        .mockResolvedValue({ Id: 'replacement-id', State: { Health: {}, Running: true } }),
      startHealthMonitor,
    });

    await monitor.start(
      {},
      createContainer(),
      { autoRollback: true, rollbackWindow: 1000, rollbackInterval: 100 },
      { info: vi.fn(), warn: vi.fn() },
      'replacement-id',
    );

    expect(startHealthMonitor).toHaveBeenCalledWith(
      expect.objectContaining({ containerId: 'replacement-id' }),
    );
  });

  describe('liveness watch', () => {
    const noHealthcheckSpec = { Id: 'new-container-id', RestartCount: 2, State: { Running: true } };

    function createLivenessMonitor(spec: unknown) {
      const startHealthMonitor = vi.fn();
      const monitor = createMonitor({
        getCurrentContainer: vi.fn().mockResolvedValue({ id: 'new-container' }),
        inspectContainer: vi.fn().mockResolvedValue(spec),
        startHealthMonitor,
      });
      return { monitor, startHealthMonitor };
    }

    test('getConfig reads the liveness label and falls back to the action option', () => {
      const monitor = createMonitor();

      expect(monitor.getConfig(createContainer()).livenessWindow).toBeUndefined();
      expect(monitor.getConfig(createContainer(), 45_000).livenessWindow).toBe(45_000);
      expect(
        monitor.getConfig(createContainer({ labels: { 'dd.rollback.liveness': '30000' } }), 45_000)
          .livenessWindow,
      ).toBe(30_000);
      expect(
        monitor.getConfig(createContainer({ labels: { 'dd.rollback.liveness': '0' } }), 45_000)
          .livenessWindow,
      ).toBe(0);
    });

    test('getConfig warns and uses the action option for a malformed liveness label', () => {
      const warn = vi.fn();
      const monitor = createMonitor({ getLogger: () => ({ child: () => ({ warn }) }) });

      const config = monitor.getConfig(
        createContainer({ labels: { 'dd.rollback.liveness': 'soon' } }),
        45_000,
      );

      expect(config.livenessWindow).toBe(45_000);
      expect(warn).toHaveBeenCalledWith(
        'Invalid rollback liveness label value — using the action default',
      );
    });

    test('starts a liveness watch for a container without a healthcheck', async () => {
      const info = vi.fn();
      const { monitor, startHealthMonitor } = createLivenessMonitor(noHealthcheckSpec);

      await monitor.start(
        {},
        createContainer(),
        {
          autoRollback: false,
          rollbackWindow: 300_000,
          rollbackInterval: 5_000,
          livenessWindow: 30_000,
        },
        { info, warn: vi.fn() },
      );

      expect(startHealthMonitor).toHaveBeenCalledWith(
        expect.objectContaining({
          containerId: 'new-container-id',
          window: 30_000,
          interval: 5_000,
          mode: 'liveness',
          baselineRestartCount: 2,
        }),
      );
      expect(info).toHaveBeenCalledWith(expect.stringContaining('liveness watch (window=30000ms'));
    });

    test('baselines the restart count at 0 when the inspection omits it', async () => {
      const { monitor, startHealthMonitor } = createLivenessMonitor({
        Id: 'new-container-id',
        State: { Running: true },
      });

      await monitor.start(
        {},
        createContainer(),
        {
          autoRollback: false,
          rollbackWindow: 300_000,
          rollbackInterval: 5_000,
          livenessWindow: 30_000,
        },
        { info: vi.fn(), warn: vi.fn() },
      );

      expect(startHealthMonitor).toHaveBeenCalledWith(
        expect.objectContaining({ baselineRestartCount: 0 }),
      );
    });

    test('leaves a container with a healthcheck alone when only liveness is enabled', async () => {
      const { monitor, startHealthMonitor } = createLivenessMonitor({
        Id: 'new-container-id',
        State: { Health: { Status: 'starting' } },
      });

      await monitor.start(
        {},
        createContainer(),
        {
          autoRollback: false,
          rollbackWindow: 300_000,
          rollbackInterval: 5_000,
          livenessWindow: 30_000,
        },
        { info: vi.fn(), warn: vi.fn() },
      );

      expect(startHealthMonitor).not.toHaveBeenCalled();
    });

    test('keeps the health monitor for a healthcheck container even with liveness set', async () => {
      const { monitor, startHealthMonitor } = createLivenessMonitor({
        Id: 'new-container-id',
        State: { Health: { Status: 'starting' } },
      });

      await monitor.start(
        {},
        createContainer(),
        {
          autoRollback: true,
          rollbackWindow: 300_000,
          rollbackInterval: 5_000,
          livenessWindow: 30_000,
        },
        { info: vi.fn(), warn: vi.fn() },
      );

      const call = startHealthMonitor.mock.calls[0][0];
      expect(call.window).toBe(300_000);
      expect(call.mode).toBeUndefined();
    });

    test('still skips a no-healthcheck container when liveness is unset', async () => {
      const warn = vi.fn();
      const { monitor, startHealthMonitor } = createLivenessMonitor(noHealthcheckSpec);

      await monitor.start(
        {},
        createContainer(),
        { autoRollback: true, rollbackWindow: 300_000, rollbackInterval: 5_000, livenessWindow: 0 },
        { info: vi.fn(), warn },
      );

      expect(startHealthMonitor).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Auto-rollback enabled but container has no HEALTHCHECK defined — skipping health monitoring',
      );
    });

    describe('pre-update running state', () => {
      const config = {
        autoRollback: false,
        rollbackWindow: 300_000,
        rollbackInterval: 5_000,
        livenessWindow: 30_000,
      };

      test.each(['exited', 'created', 'dead'])(
        'does not arm for a container that was %s before the update',
        async (status) => {
          const info = vi.fn();
          const { monitor, startHealthMonitor } = createLivenessMonitor({
            Id: 'new-container-id',
            State: { Running: false },
          });

          await monitor.start({}, createContainer({ status }), config, { info, warn: vi.fn() });

          expect(startHealthMonitor).not.toHaveBeenCalled();
          expect(info).toHaveBeenCalledWith(
            'Container was not running before the update — skipping rollback monitoring',
          );
        },
      );

      test.each(['running', 'restarting', 'paused'])(
        'arms for a container that was %s before the update, even if the replacement already died',
        async (status) => {
          const { monitor, startHealthMonitor } = createLivenessMonitor({
            Id: 'new-container-id',
            State: { Running: false },
          });

          await monitor.start({}, createContainer({ status }), config, {
            info: vi.fn(),
            warn: vi.fn(),
          });

          expect(startHealthMonitor).toHaveBeenCalledWith(
            expect.objectContaining({ mode: 'liveness', wasRunning: true }),
          );
        },
      );

      test('without a usable status, an explicitly stopped replacement means it was stopped', async () => {
        const { monitor, startHealthMonitor } = createLivenessMonitor({
          Id: 'new-container-id',
          State: { Running: false },
        });

        await monitor.start({}, createContainer({ status: 'unknown' }), config, {
          info: vi.fn(),
          warn: vi.fn(),
        });

        expect(startHealthMonitor).not.toHaveBeenCalled();
      });

      test('registers the monitor so a later update can cancel it', async () => {
        const controller = new AbortController();
        const startHealthMonitor = vi.fn().mockReturnValue(controller);
        const monitor = createMonitor({
          getCurrentContainer: vi.fn().mockResolvedValue({ id: 'new-container' }),
          inspectContainer: vi
            .fn()
            .mockResolvedValue({ Id: 'new-container-id', State: { Running: true } }),
          startHealthMonitor,
        });

        await monitor.start({}, createContainer({ status: 'running' }), config, {
          info: vi.fn(),
          warn: vi.fn(),
        });

        expect(cancelRollbackMonitor({ name: 'web', watcher: 'local' })).toBe(true);
        expect(controller.signal.aborted).toBe(true);
      });
    });
  });
});
