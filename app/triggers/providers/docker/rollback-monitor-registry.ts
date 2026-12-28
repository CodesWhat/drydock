import { buildContainerLockKey } from '../../../updates/update-locks.js';

interface MonitoredContainerReference {
  name: string;
  watcher: string;
}

interface ActiveMonitor {
  controller: AbortController;
  /** When the monitor's window ends, in epoch ms. Unset when the caller didn't say. */
  expiresAt?: number;
}

const activeMonitors = new Map<string, ActiveMonitor>();

/**
 * Track the monitor armed for a container so a later update or a manual
 * rollback can cancel it. A container has one live monitor: arming a new one
 * supersedes the old. `windowMs` is the monitor's window, so
 * `isRollbackMonitorActive` can tell a monitor that has run out from one still
 * watching.
 */
export function registerRollbackMonitor(
  container: MonitoredContainerReference,
  controller: AbortController,
  windowMs?: number,
): void {
  const key = buildContainerLockKey(container);
  activeMonitors.get(key)?.controller.abort();
  activeMonitors.set(key, {
    controller,
    ...(windowMs === undefined ? {} : { expiresAt: Date.now() + windowMs }),
  });
}

/**
 * Cancel the monitor watching a container, if any. Returns whether one was
 * active. A rollback already running is not interrupted; it checks the same
 * signal once it holds the update lock and stands down if it was cancelled
 * while queued.
 */
export function cancelRollbackMonitor(container: MonitoredContainerReference): boolean {
  const key = buildContainerLockKey(container);
  const monitor = activeMonitors.get(key);
  if (!monitor) {
    return false;
  }
  activeMonitors.delete(key);
  monitor.controller.abort();
  return true;
}

/**
 * Whether a post-update monitor is still watching a container: armed, not
 * cancelled, and inside its window. A monitor registered without a window
 * counts as watching until it is cancelled or superseded.
 */
export function isRollbackMonitorActive(container: MonitoredContainerReference): boolean {
  const key = buildContainerLockKey(container);
  const monitor = activeMonitors.get(key);
  if (!monitor) {
    return false;
  }
  if (monitor.controller.signal.aborted) {
    activeMonitors.delete(key);
    return false;
  }
  if (monitor.expiresAt !== undefined && Date.now() >= monitor.expiresAt) {
    activeMonitors.delete(key);
    return false;
  }
  return true;
}
