import * as event from '../../../event/index.js';
import log from '../../../log/index.js';
import { getErrorMessage } from '../../../util/error.js';

const rollbackEventsLog = log.child({ component: 'rollback-events' });

export interface RollbackEventContainer {
  id?: string;
  name: string;
  watcher: string;
  agent?: unknown;
}

interface RollbackOutcomeDetails {
  container: RollbackEventContainer;
  trigger: event.ContainerRollbackTrigger;
  /** The version the rollback restored, or tried to. */
  restoredVersion: string;
  /** The version the update moved the container to, the one the rollback undoes. */
  attemptedVersion: string;
  reason: string;
}

/**
 * Tell the rest of Drydock how a health-check rollback ended. Both rollback
 * paths (the post-update window monitor and the update-time health gate) report
 * through here. Fire-and-forget: a slow or broken notification handler must not
 * hold the container lock or turn a finished rollback into an error.
 */
export function announceRollbackOutcome(
  outcome: 'rolled-back' | 'failed',
  details: RollbackOutcomeDetails,
): void {
  const { container } = details;
  const payload: event.ContainerRollbackEventPayload = {
    containerId: container.id ?? '',
    containerName: container.name,
    watcher: container.watcher,
    agent:
      typeof container.agent === 'string' && container.agent !== '' ? container.agent : undefined,
    fromVersion: details.restoredVersion,
    toVersion: details.attemptedVersion,
    trigger: details.trigger,
    reason: details.reason,
    timestamp: new Date().toISOString(),
  };
  try {
    const emitted =
      outcome === 'rolled-back'
        ? event.emitContainerRolledBack(payload)
        : event.emitContainerRollbackFailed(payload);
    Promise.resolve(emitted).catch((error: unknown) => warnNotAnnounced(container.name, error));
  } catch (error: unknown) {
    warnNotAnnounced(container.name, error);
  }
}

function warnNotAnnounced(containerName: string, error: unknown): void {
  rollbackEventsLog.warn(
    `Cannot announce rollback outcome for ${containerName}: ${getErrorMessage(error)}`,
  );
}
