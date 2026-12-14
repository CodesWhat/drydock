import { getRollbackDefaults } from '../configuration/index.js';
import { parseEnvNonNegativeInteger } from '../util/parse.js';

export interface EffectiveRollback {
  auto: boolean;
  window: number;
  interval: number;
}

// A malformed or non-positive label falls back to the default, as
// RollbackMonitor.getConfig does (which also logs a warning).
function resolveDuration(label: string | undefined, fallback: number, name: string): number {
  if (label === undefined) {
    return fallback;
  }
  try {
    const parsed = parseEnvNonNegativeInteger(label, name);
    if (parsed !== undefined && parsed > 0) {
      return parsed;
    }
  } catch {
    // Invalid label: use the default.
  }
  return fallback;
}

/**
 * The post-update auto-rollback settings a container runs with: each
 * `dd.rollback.*` label wins over its `DD_ROLLBACK_*` default, one setting at a
 * time. Mirrors RollbackMonitor.getConfig so the API reports what the monitor
 * will actually do.
 */
export function resolveEffectiveRollback(container: {
  labels?: Record<string, string>;
}): EffectiveRollback {
  const defaults = getRollbackDefaults();
  const labels = container.labels;
  return {
    auto: (labels?.['dd.rollback.auto'] ?? String(defaults.auto)).toLowerCase() === 'true',
    window: resolveDuration(labels?.['dd.rollback.window'], defaults.window, 'dd.rollback.window'),
    interval: resolveDuration(
      labels?.['dd.rollback.interval'],
      defaults.interval,
      'dd.rollback.interval',
    ),
  };
}
