import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  cancelRollbackMonitor,
  isRollbackMonitorActive,
  registerRollbackMonitor,
} from './rollback-monitor-registry.js';

const container = { name: 'registry-web', watcher: 'local' };

describe('rollback monitor registry', () => {
  test('cancelling aborts the registered monitor once', () => {
    const controller = new AbortController();
    registerRollbackMonitor(container, controller);

    expect(cancelRollbackMonitor(container)).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(cancelRollbackMonitor(container)).toBe(false);
  });

  test('arming a second monitor supersedes the first', () => {
    const first = new AbortController();
    const second = new AbortController();
    registerRollbackMonitor(container, first);
    registerRollbackMonitor(container, second);

    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    cancelRollbackMonitor(container);
  });

  test('monitors are keyed per watcher and name', () => {
    const controller = new AbortController();
    registerRollbackMonitor(container, controller);

    expect(cancelRollbackMonitor({ name: 'registry-web', watcher: 'other' })).toBe(false);
    expect(controller.signal.aborted).toBe(false);
    cancelRollbackMonitor(container);
  });

  describe('isRollbackMonitorActive', () => {
    afterEach(() => {
      cancelRollbackMonitor(container);
      vi.useRealTimers();
    });

    test('is false when nothing is armed', () => {
      expect(isRollbackMonitorActive(container)).toBe(false);
    });

    test('is true for a monitor registered without a window until it is cancelled', () => {
      registerRollbackMonitor(container, new AbortController());

      expect(isRollbackMonitorActive(container)).toBe(true);
      cancelRollbackMonitor(container);
      expect(isRollbackMonitorActive(container)).toBe(false);
    });

    test('is true inside the window and false once it has run out', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      registerRollbackMonitor(container, new AbortController(), 60_000);

      expect(isRollbackMonitorActive(container)).toBe(true);
      vi.setSystemTime(new Date('2026-01-01T00:00:59Z'));
      expect(isRollbackMonitorActive(container)).toBe(true);
      vi.setSystemTime(new Date('2026-01-01T00:01:00Z'));
      expect(isRollbackMonitorActive(container)).toBe(false);
      expect(cancelRollbackMonitor(container)).toBe(false);
    });

    test('is false once the controller was aborted', () => {
      const controller = new AbortController();
      registerRollbackMonitor(container, controller, 60_000);
      controller.abort();

      expect(isRollbackMonitorActive(container)).toBe(false);
      expect(cancelRollbackMonitor(container)).toBe(false);
    });
  });
});
