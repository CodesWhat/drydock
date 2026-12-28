import logger from '../../log/index.js';
import { sanitizeLogParam } from '../../log/sanitize.js';
import { type Container, isFileSourcedContainer } from '../../model/container.js';
import { getErrorMessage } from '../../util/error.js';
import { getWatchReportError } from '../../watchers/watch-outcome.js';
import type { RegistryWebhookReference } from './parsers/types.js';
import {
  findContainersForImageReferences,
  type RegistryOriginComponents,
  type RegistryWebhookProvider,
} from './registry-origin.js';

export { findContainersForImageReferences };

interface RegistryWebhookWatcher {
  watchContainer: (container: Container) => Promise<unknown>;
}

export interface RegistryWebhookDispatchResult {
  referencesMatched: number;
  containersMatched: number;
  checksTriggered: number;
  checksFailed: number;
  watchersMissing: number;
}

interface RunRegistryWebhookDispatchInput {
  references: RegistryWebhookReference[];
  provider?: RegistryWebhookProvider;
  registries?: RegistryOriginComponents;
  containers: Container[];
  watchers: Record<string, RegistryWebhookWatcher>;
  markContainerFresh: (containerId: string) => void;
  clearContainerFresh?: (containerId: string) => void;
}

const log = logger.child({ component: 'api.webhooks.registry-dispatch' });

function resolveWatcherIdForContainer(container: Container): string {
  let watcherId = `${isFileSourcedContainer(container) ? 'file' : 'docker'}.${container.watcher}`;
  if (container.agent) {
    watcherId = `${container.agent}.${watcherId}`;
  }
  return watcherId;
}

export async function runRegistryWebhookDispatch({
  references,
  provider,
  registries,
  containers,
  watchers,
  markContainerFresh,
  clearContainerFresh,
}: RunRegistryWebhookDispatchInput): Promise<RegistryWebhookDispatchResult> {
  const matchingContainers = findContainersForImageReferences(
    containers,
    references,
    provider,
    registries,
  );

  let checksTriggered = 0;
  let checksFailed = 0;
  let watchersMissing = 0;

  // A failed check leaves the container to the next scheduled poll, including when an
  // earlier webhook had already marked it fresh.
  const recordFailedCheck = (container: Container, watcherId: string, message: string) => {
    checksFailed += 1;
    clearContainerFresh?.(container.id);
    log.warn(
      `Error triggering immediate registry webhook check for container ${sanitizeLogParam(
        container.id,
      )} via watcher ${sanitizeLogParam(watcherId)} (${sanitizeLogParam(message)})`,
    );
  };

  await Promise.all(
    matchingContainers.map(async (container) => {
      const watcherId = resolveWatcherIdForContainer(container);
      const watcher = watchers[watcherId];
      if (!watcher || typeof watcher.watchContainer !== 'function') {
        watchersMissing += 1;
        return;
      }

      try {
        const checkError = getWatchReportError(await watcher.watchContainer(container));
        if (checkError !== undefined) {
          recordFailedCheck(container, watcherId, checkError);
          return;
        }
        checksTriggered += 1;
        markContainerFresh(container.id);
      } catch (error) {
        recordFailedCheck(container, watcherId, getErrorMessage(error));
      }
    }),
  );

  return {
    referencesMatched: references.length,
    containersMatched: matchingContainers.length,
    checksTriggered,
    checksFailed,
    watchersMissing,
  };
}
