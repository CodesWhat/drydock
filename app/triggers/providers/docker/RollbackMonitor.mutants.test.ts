import { describe, expect, test, vi } from 'vitest';

import RollbackMonitor from './RollbackMonitor.js';
import { cancelRollbackMonitor } from './rollback-monitor-registry.js';

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'abc',
    name: 'web',
    watcher: 'local',
    labels: {} as Record<string, string>,
    image: {
      registry: { name: 'hub' },
      tag: { value: '1.2.3' },
      digest: { repo: 'sha256:abc' },
    },
    ...overrides,
  };
}

function createLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

function createMonitor(overrides: Record<string, unknown> = {}) {
  return new RollbackMonitor({
    getPreferredLabelValue: (labels, ddKey) => labels?.[ddKey],
    getLogger: () => ({ child: () => ({ warn: vi.fn() }) }),
    getCurrentContainer: vi.fn(async () => ({ id: 'new' })),
    inspectContainer: vi.fn(async () => ({ Id: 'new-id', State: { Health: {}, Running: true } })),
    startHealthMonitor: vi.fn(),
    getTriggerInstance: vi.fn(() => ({ marker: true })),
    resolveContainerBackupScope: vi.fn(() => ({
      containerName: 'web',
      containerIdentityKey: '::local::web',
    })),
    ...overrides,
  } as never);
}

function createWarnLogger() {
  const warn = vi.fn();
  return { warn, getLogger: () => ({ child: () => ({ warn }) }) };
}

describe('RollbackMonitor mutants: getConfig logger handling', () => {
  test('survives a root logger that is undefined', () => {
    const monitor = createMonitor({ getLogger: () => undefined });
    const config = monitor.getConfig(
      createContainer({ labels: { 'dd.rollback.window': 'bad', 'dd.rollback.liveness': 'bad' } }),
    );
    expect(config.rollbackWindow).toBe(300000);
  });

  test('survives a root logger without child()', () => {
    const monitor = createMonitor({ getLogger: () => ({}) });
    const config = monitor.getConfig(
      createContainer({ labels: { 'dd.rollback.interval': 'bad', 'dd.rollback.liveness': 'bad' } }),
    );
    expect(config.rollbackInterval).toBe(10000);
  });

  test('survives a child logger without warn()', () => {
    const monitor = createMonitor({ getLogger: () => ({ child: () => ({}) }) });
    const config = monitor.getConfig(
      createContainer({
        labels: {
          'dd.rollback.window': 'bad',
          'dd.rollback.interval': 'bad',
          'dd.rollback.liveness': 'bad',
        },
      }),
    );
    expect(config.rollbackWindow).toBe(300000);
    expect(config.rollbackInterval).toBe(10000);
  });

  test('survives a child() that returns undefined', () => {
    const monitor = createMonitor({ getLogger: () => ({ child: () => undefined }) });
    const config = monitor.getConfig(
      createContainer({ labels: { 'dd.rollback.window': 'bad', 'dd.rollback.liveness': 'bad' } }),
    );
    expect(config.rollbackWindow).toBe(300000);
  });
});

describe('RollbackMonitor mutants: getConfig label lookups', () => {
  test('asks for each rollback label by its exact dd key with the child logger', () => {
    const lookups: Array<[string | undefined, unknown]> = [];
    const childLogger = { warn: vi.fn() };
    const monitor = createMonitor({
      getLogger: () => ({ child: () => childLogger }),
      getPreferredLabelValue: (_labels: unknown, ddKey: string, logger: unknown) => {
        lookups.push([ddKey, logger]);
        return undefined;
      },
    });
    monitor.getConfig(createContainer());
    expect(lookups.map(([key]) => key).sort()).toStrictEqual([
      'dd.rollback.auto',
      'dd.rollback.interval',
      'dd.rollback.liveness',
      'dd.rollback.window',
    ]);
    for (const [, logger] of lookups) {
      expect(logger).toBe(childLogger);
    }
  });

  test('an empty window or interval label falls back to the default and warns', () => {
    const { warn, getLogger } = createWarnLogger();
    const monitor = createMonitor({ getLogger });
    const config = monitor.getConfig(
      createContainer({ labels: { 'dd.rollback.window': '', 'dd.rollback.interval': '  ' } }),
    );
    expect(config.rollbackWindow).toBe(300000);
    expect(config.rollbackInterval).toBe(10000);
    expect(warn.mock.calls.map((call) => call[0])).toStrictEqual([
      'Invalid rollback window label value — using default 300000ms',
      'Invalid rollback interval label value — using default 10000ms',
    ]);
  });

  test('absent window and interval labels use the defaults without warning', () => {
    const { warn, getLogger } = createWarnLogger();
    const monitor = createMonitor({ getLogger });
    const config = monitor.getConfig(createContainer());
    expect(config).toStrictEqual({
      autoRollback: false,
      rollbackWindow: 300000,
      rollbackInterval: 10000,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  test('a zero window label is rejected as invalid', () => {
    const { warn, getLogger } = createWarnLogger();
    const monitor = createMonitor({ getLogger });
    const config = monitor.getConfig(createContainer({ labels: { 'dd.rollback.window': '0' } }));
    expect(config.rollbackWindow).toBe(300000);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Invalid rollback window label value — using default 300000ms',
    );
  });

  test('auto only turns on for the string true, case-insensitively', () => {
    const monitor = createMonitor();
    expect(
      monitor.getConfig(createContainer({ labels: { 'dd.rollback.auto': 'TRUE' } })).autoRollback,
    ).toBe(true);
    expect(
      monitor.getConfig(createContainer({ labels: { 'dd.rollback.auto': 'yes' } })).autoRollback,
    ).toBe(false);
    expect(monitor.getConfig(createContainer()).autoRollback).toBe(false);
  });
});

describe('RollbackMonitor mutants: liveness label', () => {
  test('omits the livenessWindow key entirely when nothing configures it', () => {
    const monitor = createMonitor();
    const config = monitor.getConfig(createContainer());
    expect('livenessWindow' in config).toBe(false);
  });

  test('absent label does not warn and uses the action default', () => {
    const { warn, getLogger } = createWarnLogger();
    const monitor = createMonitor({ getLogger });
    const config = monitor.getConfig(createContainer(), 45000);
    expect(config.livenessWindow).toBe(45000);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a valid label wins over the action default, including zero', () => {
    const monitor = createMonitor();
    expect(
      monitor.getConfig(createContainer({ labels: { 'dd.rollback.liveness': '9000' } }), 45000)
        .livenessWindow,
    ).toBe(9000);
    expect(
      monitor.getConfig(createContainer({ labels: { 'dd.rollback.liveness': '0' } }), 45000)
        .livenessWindow,
    ).toBe(0);
  });

  test.each(['', '   ', 'soon', '-5', '1.5'])(
    'label %j falls back to the action default and warns once',
    (rawLabel) => {
      const { warn, getLogger } = createWarnLogger();
      const monitor = createMonitor({ getLogger });
      const config = monitor.getConfig(
        createContainer({ labels: { 'dd.rollback.liveness': rawLabel } }),
        45000,
      );
      expect(config.livenessWindow).toBe(45000);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'Invalid rollback liveness label value — using the action default',
      );
    },
  );

  test('an invalid label with no action default leaves liveness off', () => {
    const { getLogger } = createWarnLogger();
    const monitor = createMonitor({ getLogger });
    const config = monitor.getConfig(
      createContainer({ labels: { 'dd.rollback.liveness': 'soon' } }),
    );
    expect('livenessWindow' in config).toBe(false);
  });
});

describe('RollbackMonitor mutants: start gating', () => {
  const autoConfig = { autoRollback: true, rollbackWindow: 1000, rollbackInterval: 100 };

  test('does nothing when neither auto rollback nor liveness is on', async () => {
    const getCurrentContainer = vi.fn();
    const monitor = createMonitor({ getCurrentContainer });
    await monitor.start(
      {},
      createContainer(),
      { autoRollback: false, rollbackWindow: 1, rollbackInterval: 1, livenessWindow: 0 },
      createLog(),
    );
    expect(getCurrentContainer).not.toHaveBeenCalled();
  });

  test('a missing recreated container warns and stops', async () => {
    const log = createLog();
    const inspectContainer = vi.fn();
    const monitor = createMonitor({
      getCurrentContainer: vi.fn(async () => undefined),
      inspectContainer,
    });
    await monitor.start({}, createContainer(), autoConfig, log);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      'Cannot find recreated container by name — skipping health monitoring',
    );
    expect(inspectContainer).not.toHaveBeenCalled();
  });

  test.each(['exited', 'created', 'dead'])(
    'a container recorded as %s is not monitored even if the replacement runs',
    async (status) => {
      const log = createLog();
      const startHealthMonitor = vi.fn();
      const monitor = createMonitor({
        startHealthMonitor,
        inspectContainer: vi.fn(async () => ({ Id: 'n', State: { Health: {}, Running: true } })),
      });
      await monitor.start({}, createContainer({ status }), autoConfig, log);
      expect(startHealthMonitor).not.toHaveBeenCalled();
      expect(log.info).toHaveBeenCalledExactlyOnceWith(
        'Container was not running before the update — skipping rollback monitoring',
      );
    },
  );

  test.each(['running', 'restarting', 'paused'])(
    'a container recorded as %s is monitored even if the replacement reports stopped',
    async (status) => {
      const startHealthMonitor = vi.fn();
      const monitor = createMonitor({
        startHealthMonitor,
        inspectContainer: vi.fn(async () => ({ Id: 'n', State: { Health: {}, Running: false } })),
      });
      await monitor.start({}, createContainer({ status }), autoConfig, createLog());
      expect(startHealthMonitor).toHaveBeenCalledOnce();
    },
  );

  test('without a status, a replacement reporting Running=false is not monitored', async () => {
    const log = createLog();
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({
      startHealthMonitor,
      inspectContainer: vi.fn(async () => ({ Id: 'n', State: { Health: {}, Running: false } })),
    });
    await monitor.start({}, createContainer(), autoConfig, log);
    expect(startHealthMonitor).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledOnce();
  });

  test('an unknown status falls through to the replacement state', async () => {
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({
      startHealthMonitor,
      inspectContainer: vi.fn(async () => ({ Id: 'n', State: { Health: {}, Running: false } })),
    });
    await monitor.start({}, createContainer({ status: 'removing' }), autoConfig, createLog());
    expect(startHealthMonitor).not.toHaveBeenCalled();
  });

  test('a replacement spec without a State block is treated as running', async () => {
    const log = createLog();
    const monitor = createMonitor({ inspectContainer: vi.fn(async () => ({ Id: 'n' })) });
    await monitor.start({}, createContainer(), autoConfig, log);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      'Auto-rollback enabled but container has no HEALTHCHECK defined — skipping health monitoring',
    );
  });

  test('a replacement State without Running is treated as running', async () => {
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({
      startHealthMonitor,
      inspectContainer: vi.fn(async () => ({ Id: 'n', State: { Health: {} } })),
    });
    await monitor.start({}, createContainer(), autoConfig, createLog());
    expect(startHealthMonitor).toHaveBeenCalledOnce();
  });

  test('an inspect that returns nothing warns about the missing healthcheck', async () => {
    const log = createLog();
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({
      startHealthMonitor,
      inspectContainer: vi.fn(async () => undefined),
    });
    await monitor.start({}, createContainer(), { ...autoConfig, livenessWindow: 5000 }, log);
    expect(startHealthMonitor).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      'Auto-rollback enabled but container has no HEALTHCHECK defined — skipping health monitoring',
    );
  });

  test('liveness only: a container with a healthcheck is left alone', async () => {
    const log = createLog();
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({ startHealthMonitor });
    await monitor.start(
      {},
      createContainer(),
      { autoRollback: false, rollbackWindow: 1000, rollbackInterval: 100, livenessWindow: 5000 },
      log,
    );
    expect(startHealthMonitor).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  test('liveness watch passes the baseline restart count and the liveness window', async () => {
    const log = createLog();
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({
      startHealthMonitor,
      inspectContainer: vi.fn(async () => ({ Id: 'n', RestartCount: 3, State: { Running: true } })),
    });
    await monitor.start(
      {},
      createContainer(),
      { autoRollback: false, rollbackWindow: 1000, rollbackInterval: 100, livenessWindow: 5000 },
      log,
    );
    expect(startHealthMonitor).toHaveBeenCalledOnce();
    expect(startHealthMonitor.mock.calls[0][0]).toMatchObject({
      containerId: 'n',
      window: 5000,
      interval: 100,
      mode: 'liveness',
      baselineRestartCount: 3,
      wasRunning: true,
    });
    expect(log.info).toHaveBeenCalledExactlyOnceWith(
      'Container has no HEALTHCHECK — starting liveness watch (window=5000ms, interval=100ms)',
    );
  });

  test('liveness watch baseline defaults to zero restarts', async () => {
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({
      startHealthMonitor,
      inspectContainer: vi.fn(async () => ({ Id: 'n', State: { Running: true } })),
    });
    await monitor.start(
      {},
      createContainer(),
      { autoRollback: false, rollbackWindow: 1000, rollbackInterval: 100, livenessWindow: 5000 },
      createLog(),
    );
    expect(startHealthMonitor.mock.calls[0][0].baselineRestartCount).toBe(0);
  });

  test('a health monitor carries no liveness mode fields', async () => {
    const startHealthMonitor = vi.fn();
    const log = createLog();
    const monitor = createMonitor({ startHealthMonitor });
    await monitor.start({}, createContainer(), autoConfig, log);
    const options = startHealthMonitor.mock.calls[0][0];
    expect('mode' in options).toBe(false);
    expect('baselineRestartCount' in options).toBe(false);
    expect(options.window).toBe(1000);
    expect(log.info).toHaveBeenCalledExactlyOnceWith(
      'Starting health monitor (window=1000ms, interval=100ms)',
    );
  });
});

describe('RollbackMonitor mutants: monitor registration', () => {
  const autoConfig = { autoRollback: true, rollbackWindow: 1000, rollbackInterval: 100 };

  test('a missing controller does not displace the monitor already registered', async () => {
    const container = createContainer({ name: 'registry-guard' });
    const first = new AbortController();
    const startHealthMonitor = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(undefined);
    const monitor = createMonitor({ startHealthMonitor });
    await monitor.start({}, container, autoConfig, createLog());
    await monitor.start({}, container, autoConfig, createLog());
    expect(first.signal.aborted).toBe(false);
    expect(cancelRollbackMonitor(container)).toBe(true);
    expect(first.signal.aborted).toBe(true);
  });

  test('the failing tag falls back to the current tag when no remote value is known', async () => {
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({ startHealthMonitor });
    await monitor.start({}, createContainer(), autoConfig, createLog());
    expect(startHealthMonitor.mock.calls[0][0]).toMatchObject({
      backupImageTag: '1.2.3',
      backupImageDigest: 'sha256:abc',
    });
  });

  test('the failing tag prefers the update remote value', async () => {
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({ startHealthMonitor });
    await monitor.start(
      {},
      createContainer({ updateKind: { remoteValue: '2.0.0' } }),
      autoConfig,
      createLog(),
    );
    expect(startHealthMonitor.mock.calls[0][0].backupImageTag).toBe('2.0.0');
  });

  test('a container without a digest passes an undefined backup digest', async () => {
    const startHealthMonitor = vi.fn();
    const monitor = createMonitor({ startHealthMonitor });
    await monitor.start(
      {},
      createContainer({ image: { registry: { name: 'hub' }, tag: { value: '1' } } }),
      autoConfig,
      createLog(),
    );
    expect(startHealthMonitor.mock.calls[0][0].backupImageDigest).toBeUndefined();
  });
});
