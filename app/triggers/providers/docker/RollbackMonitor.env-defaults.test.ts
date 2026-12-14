import { afterEach, describe, expect, test, vi } from 'vitest';
import { ddEnvVars } from '../../../configuration/index.js';
import RollbackMonitor from './RollbackMonitor.js';

function createMonitor(warn = vi.fn()) {
  return {
    warn,
    monitor: new RollbackMonitor({
      getPreferredLabelValue: (labels, ddKey, wudKey) => labels?.[ddKey] ?? labels?.[wudKey],
      getLogger: () => ({ child: () => ({ warn }) }),
      getCurrentContainer: vi.fn(),
      inspectContainer: vi.fn(),
      startHealthMonitor: vi.fn(),
      resolveContainerBackupScope: vi.fn(),
    }),
  };
}

function config(labels: Record<string, string> = {}, warn?: ReturnType<typeof vi.fn>) {
  const { monitor } = createMonitor(warn);
  return monitor.getConfig({
    id: 'abc',
    name: 'web',
    watcher: 'local',
    labels,
    image: { registry: { name: 'hub' }, tag: { value: '1' } },
  });
}

afterEach(() => {
  delete ddEnvVars.DD_ROLLBACK_AUTO;
  delete ddEnvVars.DD_ROLLBACK_WINDOW;
  delete ddEnvVars.DD_ROLLBACK_INTERVAL;
});

describe('RollbackMonitor environment defaults', () => {
  test('behaves as before when no environment default is set', () => {
    expect(config()).toEqual({
      autoRollback: false,
      rollbackWindow: 300000,
      rollbackInterval: 10000,
    });
  });

  test('applies each environment default to a container with no labels', () => {
    ddEnvVars.DD_ROLLBACK_AUTO = 'true';
    ddEnvVars.DD_ROLLBACK_WINDOW = '60000';
    ddEnvVars.DD_ROLLBACK_INTERVAL = '2000';
    expect(config()).toEqual({
      autoRollback: true,
      rollbackWindow: 60000,
      rollbackInterval: 2000,
    });
  });

  test('each environment default applies on its own', () => {
    ddEnvVars.DD_ROLLBACK_WINDOW = '60000';
    expect(config()).toEqual({
      autoRollback: false,
      rollbackWindow: 60000,
      rollbackInterval: 10000,
    });
  });

  test('labels beat the environment, field by field', () => {
    ddEnvVars.DD_ROLLBACK_AUTO = 'true';
    ddEnvVars.DD_ROLLBACK_WINDOW = '60000';
    ddEnvVars.DD_ROLLBACK_INTERVAL = '2000';
    expect(config({ 'dd.rollback.window': '90000' })).toEqual({
      autoRollback: true,
      rollbackWindow: 90000,
      rollbackInterval: 2000,
    });
    expect(config({ 'dd.rollback.interval': '500' })).toEqual({
      autoRollback: true,
      rollbackWindow: 60000,
      rollbackInterval: 500,
    });
  });

  test('dd.rollback.auto=false opts a container out of a global enable', () => {
    ddEnvVars.DD_ROLLBACK_AUTO = 'true';
    expect(config({ 'dd.rollback.auto': 'false' }).autoRollback).toBe(false);
  });

  test('dd.rollback.auto=true opts a container in under a global disable', () => {
    ddEnvVars.DD_ROLLBACK_AUTO = 'false';
    expect(config({ 'dd.rollback.auto': 'true' }).autoRollback).toBe(true);
  });

  test('an invalid label falls back to the environment default and warns', () => {
    ddEnvVars.DD_ROLLBACK_WINDOW = '60000';
    ddEnvVars.DD_ROLLBACK_INTERVAL = '2000';
    const warn = vi.fn();
    expect(config({ 'dd.rollback.window': '0', 'dd.rollback.interval': 'abc' }, warn)).toEqual({
      autoRollback: false,
      rollbackWindow: 60000,
      rollbackInterval: 2000,
    });
    expect(warn).toHaveBeenCalledWith(
      'Invalid rollback window label value — using default 60000ms',
    );
    expect(warn).toHaveBeenCalledWith(
      'Invalid rollback interval label value — using default 2000ms',
    );
  });
});
