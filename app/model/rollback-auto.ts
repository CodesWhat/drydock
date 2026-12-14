import { getRollbackDefaults } from '../configuration/index.js';

/**
 * Whether post-update auto-rollback is on for a container: the
 * `dd.rollback.auto` label wins, otherwise the `DD_ROLLBACK_AUTO` default
 * applies. Mirrors RollbackMonitor.getConfig so the API reports what the
 * monitor will actually do.
 */
export function resolveEffectiveRollbackAuto(container: {
  labels?: Record<string, string>;
}): boolean {
  const label = container.labels?.['dd.rollback.auto'];
  return (label ?? String(getRollbackDefaults().auto)).toLowerCase() === 'true';
}
