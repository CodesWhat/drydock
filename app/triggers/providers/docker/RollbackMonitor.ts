import { getRollbackDefaults } from '../../../configuration/index.js';
import type { ContainerBackupScope } from '../../../util/backup.js';
import { parseEnvNonNegativeInteger } from '../../../util/parse.js';
import { resolveFunctionDependencies } from './dependency-constructor.js';
import { readWithDeadline } from './docker-read-deadline.js';
import { registerRollbackMonitor } from './rollback-monitor-registry.js';

type RollbackMonitorLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

type RollbackMonitorRootLogger = {
  child?: (bindings?: Record<string, unknown>) => { warn?: (message: string) => void } | undefined;
};

type RollbackContainer = {
  id: string;
  name: string;
  watcher: string;
  agent?: string;
  identityKey?: string;
  /** Docker state the watcher recorded before the update ran. */
  status?: string;
  labels: Record<string, string>;
  image: {
    // Not read here, declared because the rollback the health monitor performs
    // is a trigger lifecycle call against this container and the compose
    // action reads the registry name off it (DR-101).
    registry: { name: string };
    tag: { value: string };
    digest?: { repo?: string };
  };
  updateKind?: {
    remoteValue?: string | null;
  };
};

type RollbackConfig = {
  autoRollback: boolean;
  rollbackWindow: number;
  rollbackInterval: number;
  /**
   * Opt-in liveness watch (ms) for containers without a HEALTHCHECK. Absent or
   * 0 leaves such containers unmonitored.
   */
  livenessWindow?: number;
};

type RollbackMonitorDependencies = {
  getPreferredLabelValue: (
    labels: Record<string, string> | undefined,
    ddKey: string,
    logger?: unknown,
  ) => string | undefined;
  getLogger: () => RollbackMonitorRootLogger | undefined;
  getCurrentContainer: (dockerApi: unknown, query: { id: string }) => Promise<unknown>;
  inspectContainer: (
    container: unknown,
    logContainer: RollbackMonitorLogger,
  ) => Promise<
    | { Id: string; RestartCount?: number; State?: { Health?: unknown; Running?: boolean } }
    | undefined
  >;
  startHealthMonitor: (options: {
    dockerApi: unknown;
    container: RollbackContainer;
    containerId: string;
    containerName: string;
    backupImageTag: string;
    backupImageDigest?: string;
    backupScope: ContainerBackupScope;
    window: number;
    interval: number;
    mode?: 'health' | 'liveness';
    baselineRestartCount?: number;
    wasRunning?: boolean;
    triggerInstance: unknown;
    log: RollbackMonitorLogger;
  }) => AbortController | undefined;
  getTriggerInstance: () => unknown;
  resolveContainerBackupScope: (container: RollbackContainer) => ContainerBackupScope;
};

type RollbackMonitorConstructorOptions = Omit<
  RollbackMonitorDependencies,
  'getLogger' | 'getTriggerInstance'
> & {
  getLogger?: RollbackMonitorDependencies['getLogger'];
  getTriggerInstance?: RollbackMonitorDependencies['getTriggerInstance'];
};

const REQUIRED_ROLLBACK_MONITOR_DEPENDENCY_KEYS = [
  'getPreferredLabelValue',
  'getCurrentContainer',
  'inspectContainer',
  'startHealthMonitor',
  'resolveContainerBackupScope',
] as const;

function parsePositiveDurationLabel(
  rawValue: string | undefined,
  labelName: string,
  defaultValue: number,
  warningMessage: string,
  logger: { warn?: (message: string) => void } | undefined,
): number {
  try {
    const parsedValue = parseEnvNonNegativeInteger(rawValue ?? String(defaultValue), labelName);
    if (parsedValue !== undefined && parsedValue > 0) {
      return parsedValue;
    }
  } catch {
    // Fall through to the existing default-and-warn behavior.
  }

  logger?.warn?.(warningMessage);
  return defaultValue;
}

class RollbackMonitor {
  getPreferredLabelValue: RollbackMonitorDependencies['getPreferredLabelValue'];

  getLogger: RollbackMonitorDependencies['getLogger'];

  getCurrentContainer: RollbackMonitorDependencies['getCurrentContainer'];

  inspectContainer: RollbackMonitorDependencies['inspectContainer'];

  startHealthMonitor: RollbackMonitorDependencies['startHealthMonitor'];

  getTriggerInstance: RollbackMonitorDependencies['getTriggerInstance'];

  resolveContainerBackupScope: RollbackMonitorDependencies['resolveContainerBackupScope'];

  constructor(options: RollbackMonitorConstructorOptions) {
    const dependencies = resolveFunctionDependencies<RollbackMonitorDependencies>(options, {
      requiredKeys: REQUIRED_ROLLBACK_MONITOR_DEPENDENCY_KEYS,
      defaults: {
        getLogger: () => undefined,
        getTriggerInstance: () => undefined,
      },
      componentName: 'RollbackMonitor',
    });
    Object.assign(this, dependencies);
  }

  getConfig(container: RollbackContainer, defaultLivenessWindow?: number): RollbackConfig {
    const logger = this.getLogger()?.child?.({});
    // DD_ROLLBACK_* env defaults sit beneath the labels, field by field.
    const defaults = getRollbackDefaults();
    const rollbackWindow = parsePositiveDurationLabel(
      this.getPreferredLabelValue(container.labels, 'dd.rollback.window', logger),
      'dd.rollback.window',
      defaults.window,
      `Invalid rollback window label value — using default ${defaults.window}ms`,
      logger,
    );
    const rollbackInterval = parsePositiveDurationLabel(
      this.getPreferredLabelValue(container.labels, 'dd.rollback.interval', logger),
      'dd.rollback.interval',
      defaults.interval,
      `Invalid rollback interval label value — using default ${defaults.interval}ms`,
      logger,
    );

    const livenessWindow = this.parseLivenessWindow(
      this.getPreferredLabelValue(container.labels, 'dd.rollback.liveness', logger),
      defaultLivenessWindow,
      logger,
    );

    return {
      autoRollback:
        (
          this.getPreferredLabelValue(container.labels, 'dd.rollback.auto', logger) ??
          String(defaults.auto)
        ).toLowerCase() === 'true',
      rollbackWindow,
      rollbackInterval,
      ...(livenessWindow === undefined ? {} : { livenessWindow }),
    };
  }

  /**
   * The container label wins over the action option. `0` turns the watch off
   * for a container even when the action enables it; a malformed label falls
   * back to the action option with a warning.
   */
  private parseLivenessWindow(
    rawLabel: string | undefined,
    defaultValue: number | undefined,
    logger: { warn?: (message: string) => void } | undefined,
  ): number | undefined {
    if (rawLabel !== undefined) {
      try {
        const parsed = parseEnvNonNegativeInteger(rawLabel, 'dd.rollback.liveness');
        if (parsed !== undefined) {
          return parsed;
        }
      } catch {
        // Fall through to the warn-and-default behavior.
      }
      logger?.warn?.('Invalid rollback liveness label value — using the action default');
    }
    return defaultValue;
  }

  /** `expectedContainerId`, when given, is the only container the monitor may be armed for. */
  async start(
    dockerApi: unknown,
    container: RollbackContainer,
    rollbackConfig: RollbackConfig,
    logContainer: RollbackMonitorLogger,
    expectedContainerId?: string,
  ) {
    const livenessWindow = rollbackConfig.livenessWindow ?? 0;
    if (!rollbackConfig.autoRollback && livenessWindow <= 0) {
      return;
    }

    const newContainer = await this.getCurrentContainer(dockerApi, { id: container.name });
    if (newContainer == null) {
      logContainer.warn('Cannot find recreated container by name — skipping health monitoring');
      return;
    }

    const inspection = this.inspectContainer(newContainer, logContainer);
    // A recreation from a build arms this under its update lock, which a stalled read must
    // not keep.
    const newContainerSpec = await (expectedContainerId === undefined
      ? inspection
      : readWithDeadline(inspection, 'Inspect of recreated container'));
    if (expectedContainerId !== undefined && newContainerSpec?.Id !== expectedContainerId) {
      logContainer.warn(
        'The recreated container has been replaced again — skipping health monitoring',
      );
      return;
    }
    if (!this.wasRunningBeforeUpdate(container, newContainerSpec)) {
      // A rollback restores the pre-update running state, and a container that
      // was stopped before the update is stopped now by design. Watching it
      // would roll back on the first poll.
      logContainer.info(
        'Container was not running before the update — skipping rollback monitoring',
      );
      return;
    }
    const hasHealthcheck = !!newContainerSpec?.State?.Health;
    if (hasHealthcheck && !rollbackConfig.autoRollback) {
      // The liveness watch is only for containers without a healthcheck.
      return;
    }
    if (!hasHealthcheck && livenessWindow > 0 && newContainerSpec) {
      this.startLivenessWatch(
        dockerApi,
        container,
        newContainerSpec,
        rollbackConfig,
        livenessWindow,
        logContainer,
      );
      return;
    }
    if (!hasHealthcheck) {
      logContainer.warn(
        'Auto-rollback enabled but container has no HEALTHCHECK defined — skipping health monitoring',
      );
      return;
    }

    const newContainerId = newContainerSpec.Id;

    logContainer.info(
      `Starting health monitor (window=${rollbackConfig.rollbackWindow}ms, interval=${rollbackConfig.rollbackInterval}ms)`,
    );
    this.startMonitor(dockerApi, container, newContainerId, rollbackConfig, {
      window: rollbackConfig.rollbackWindow,
      logContainer,
    });
  }

  private wasRunningBeforeUpdate(
    container: RollbackContainer,
    newContainerSpec: { State?: { Running?: boolean } } | undefined,
  ): boolean {
    const status = container.status;
    if (status === 'exited' || status === 'created' || status === 'dead') {
      return false;
    }
    if (status === 'running' || status === 'restarting' || status === 'paused') {
      return true;
    }
    // No usable status: the recreate only starts the replacement when the old
    // container was running, so an explicitly stopped replacement means it
    // wasn't.
    return newContainerSpec?.State?.Running !== false;
  }

  private startLivenessWatch(
    dockerApi: unknown,
    container: RollbackContainer,
    newContainerSpec: { Id: string; RestartCount?: number },
    rollbackConfig: RollbackConfig,
    livenessWindow: number,
    logContainer: RollbackMonitorLogger,
  ) {
    logContainer.info(
      `Container has no HEALTHCHECK — starting liveness watch (window=${livenessWindow}ms, interval=${rollbackConfig.rollbackInterval}ms)`,
    );
    this.startMonitor(dockerApi, container, newContainerSpec.Id, rollbackConfig, {
      window: livenessWindow,
      logContainer,
      liveness: { baselineRestartCount: newContainerSpec.RestartCount ?? 0 },
    });
  }

  private startMonitor(
    dockerApi: unknown,
    container: RollbackContainer,
    newContainerId: string,
    rollbackConfig: RollbackConfig,
    options: {
      window: number;
      logContainer: RollbackMonitorLogger;
      liveness?: { baselineRestartCount: number };
    },
  ) {
    const failingImageTag = container.updateKind?.remoteValue ?? container.image.tag.value;
    const controller = this.startHealthMonitor({
      dockerApi,
      // The whole container, not just its name and the replacement's id: a
      // rollback runs through the trigger's own recreate, which for compose
      // resolves the service from this container's registry, watcher and
      // labels (DR-101).
      container,
      containerId: newContainerId,
      containerName: container.name,
      backupImageTag: failingImageTag,
      backupImageDigest: container.image.digest?.repo,
      backupScope: this.resolveContainerBackupScope(container),
      window: options.window,
      interval: rollbackConfig.rollbackInterval,
      ...(options.liveness
        ? { mode: 'liveness' as const, baselineRestartCount: options.liveness.baselineRestartCount }
        : {}),
      // Only a running container is monitored, and a rollback puts it back
      // the way it was.
      wasRunning: true,
      triggerInstance: this.getTriggerInstance(),
      log: options.logContainer,
    });
    if (controller) {
      registerRollbackMonitor(container, controller, options.window);
    }
  }
}

export default RollbackMonitor;
