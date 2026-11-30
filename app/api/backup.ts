import express, { type Request, type Response } from 'express';
import nocache from 'nocache';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { getPullAuthIfServed } from '../registries/registry-binding.js';
import * as registry from '../registry/index.js';
import * as storeBackup from '../store/backup.js';
import * as storeContainer from '../store/container.js';
import {
  cleanupCreatedContainerCandidate,
  getCreatedContainerCandidate,
} from '../triggers/providers/docker/created-container-candidate.js';
import {
  createContainerBackupScope,
  RollbackDigestRequiredError,
  resolveRollbackImageReference,
} from '../util/backup.js';
import { recordAuditEvent } from './audit-events.js';
import { requireDestructiveActionConfirmation } from './destructive-confirmation.js';
import {
  AGENT_LIFECYCLE_UNSUPPORTED_ERROR,
  findDockerTriggerForContainer,
  isAgentLifecycleUnsupported,
  NO_DOCKER_TRIGGER_FOUND_ERROR,
} from './docker-trigger.js';
import { sendErrorResponse } from './error-response.js';
import { handleContainerActionError } from './helpers.js';
import { scoped } from './route-scopes.js';

const log = logger.child({ component: 'backup' });
const PORTAINER_ROLLBACK_UNSUPPORTED_ERROR =
  'Portainer action triggers do not support manual rollback; configure a Docker action for rollback.';

function isPortainerOriginatedBackup(backup: { triggerName?: string }): boolean {
  return typeof backup.triggerName === 'string' && /(^|\.)portainer\./i.test(backup.triggerName);
}

const router = express.Router();

function getContainerBackupScope(container: Parameters<typeof createContainerBackupScope>[0]) {
  return createContainerBackupScope(container);
}

/**
 * The pullable image name (no tag) a backup of this container records, built
 * the same way the update path writes it. Undefined when the container's
 * registry can't name it.
 */
function getContainerBackupImageName(
  container: Parameters<typeof createContainerBackupScope>[0],
): string | undefined {
  const registryName = container.image?.registry?.name;
  const reg = registryName ? registry.getState()?.registry?.[registryName] : undefined;
  if (typeof reg?.getImageFullName !== 'function') {
    return undefined;
  }
  return reg.getImageFullName(container.image, '__TAG__').replace(/:__TAG__$/, '');
}

/**
 * Backups in a container's identity scope that were taken of the container's
 * own image. A backup written under the same identity key by a different image
 * (before an image-forged Compose identity was corrected) stays in the scope's
 * history but is never offered or restored into this container.
 */
function getOwnImageBackups(container: Parameters<typeof createContainerBackupScope>[0]) {
  const backups = storeBackup.getBackupsForContainer(getContainerBackupScope(container));
  const imageName = getContainerBackupImageName(container);
  return imageName === undefined
    ? backups
    : backups.filter((backup) => backup.imageName === imageName);
}

/**
 * Get all backups, optionally filtered by containerName query param.
 */
function getBackups(req: Request, res: Response) {
  const { containerName } = req.query;
  const backups = containerName
    ? storeBackup.getBackupsByName(containerName as string)
    : storeBackup.getAllBackups();

  res.status(200).json({
    data: backups,
    total: backups.length,
  });
}

/**
 * Get backups for a specific container.
 */
function getContainerBackups(req: Request, res: Response) {
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;

  const container = storeContainer.getContainer(id);
  if (!container) {
    sendErrorResponse(res, 404, 'Container not found');
    return;
  }

  const backups = getOwnImageBackups(container);
  res.status(200).json({
    data: backups,
    total: backups.length,
  });
}

/**
 * Rollback a container to its latest backup image.
 */
async function rollbackContainer(req: Request, res: Response) {
  const id = req.params.id as string;

  const container = storeContainer.getContainer(id);
  if (!container) {
    sendErrorResponse(res, 404, 'Container not found');
    return;
  }

  const { backupId } = req.body || {};
  const backupScope = getContainerBackupScope(container);

  let backup;
  if (backupId) {
    backup = storeBackup.getBackup(backupId);
    if (!backup || !storeBackup.isBackupInScope(backup, backupScope)) {
      sendErrorResponse(res, 404, 'Backup not found for this container');
      return;
    }
    const imageName = getContainerBackupImageName(container);
    if (imageName !== undefined && backup.imageName !== imageName) {
      sendErrorResponse(res, 404, 'Backup not found for this container');
      return;
    }
  } else {
    const backups = getOwnImageBackups(container);
    if (backups.length === 0) {
      sendErrorResponse(res, 404, 'No backups found for this container');
      return;
    }
    backup = backups[0];
  }

  if (isAgentLifecycleUnsupported(container)) {
    sendErrorResponse(res, 501, AGENT_LIFECYCLE_UNSUPPORTED_ERROR);
    return;
  }

  const triggers = registry.getState().trigger;
  if (isPortainerOriginatedBackup(backup)) {
    sendErrorResponse(res, 409, PORTAINER_ROLLBACK_UNSUPPORTED_ERROR);
    return;
  }
  const trigger = findDockerTriggerForContainer(triggers, container, {
    triggerTypes: ['docker', 'dockercompose'],
  });
  if (!trigger) {
    const portainerTrigger = findDockerTriggerForContainer(triggers, container, {
      triggerTypes: ['portainer'],
    });
    if (portainerTrigger) {
      sendErrorResponse(res, 409, PORTAINER_ROLLBACK_UNSUPPORTED_ERROR);
      return;
    }
    sendErrorResponse(res, 404, NO_DOCKER_TRIGGER_FOUND_ERROR);
    return;
  }

  const latestBackup = backup;

  try {
    const watcher = trigger.getWatcher(container);
    const { dockerApi } = watcher;
    const reg = registry.getState().registry[container.image.registry.name];

    // Backups written before digest capture carry no imageDigest; resolve one
    // from the retained local image so a registry retag between the backup
    // and this rollback can't change what gets deployed (DR-43).
    const backupImage = await resolveRollbackImageReference(
      trigger,
      dockerApi,
      container,
      latestBackup,
      log,
    );

    // The rollback pulls `backupImage`, which was named by the registry in
    // effect when the backup was written, not by the container's current one.
    // The stored registry name selects the component, so it has to serve the
    // current registry and the reference has to land on that same host before
    // its credential goes anywhere.
    const auth = await getPullAuthIfServed(
      reg,
      container.image,
      () =>
        log.warn(
          `Registry "${sanitizeLogParam(container.image.registry.name)}" does not serve the image registry for container ${sanitizeLogParam(container.id)}; rolling back without registry credentials`,
        ),
      backupImage,
    );

    // Pull the backup image
    await trigger.pullImage(dockerApi, auth, backupImage, log);

    // Get current container (look up by name since the Docker ID may have
    // changed after the most recent update recreated the container)
    const currentContainer = await trigger.getCurrentContainer(dockerApi, { id: container.name });
    if (!currentContainer) {
      sendErrorResponse(res, 500, 'Container not found in Docker');
      return;
    }

    const currentContainerSpec = await trigger.inspectContainer(currentContainer, log);

    // Stop and remove current container
    await trigger.stopAndRemoveContainer(currentContainer, currentContainerSpec, container, log);

    // Recreate with backup image
    await trigger.recreateContainer(dockerApi, currentContainerSpec, backupImage, container, log);
    await trigger.recreateSharedNamespaceDependents?.(
      dockerApi,
      currentContainerSpec.Id,
      container.name,
      log,
      container,
    );

    recordAuditEvent({
      action: 'rollback',
      container,
      fromVersion: container.image?.tag?.value,
      toVersion: latestBackup.imageTag,
      status: 'success',
    });

    res.status(200).json({
      message: 'Container rolled back successfully',
      backup: latestBackup,
    });
  } catch (e: unknown) {
    if (e instanceof RollbackDigestRequiredError) {
      sendErrorResponse(res, 409, e.message);
      return;
    }
    // recreateContainer may have created a replacement before a later step
    // (e.g. an additional-network connect) failed. The prior container was
    // already stopped/removed above, so reclaim the orphan so it doesn't
    // squat the container name.
    await cleanupCreatedContainerCandidate(getCreatedContainerCandidate(e), container.name, log);
    handleContainerActionError({
      error: e,
      action: 'rollback',
      actionLabel: 'rolling back',
      id,
      container,
      log,
      res,
    });
  }
}

/**
 * Init Router.
 * @returns {*}
 */
export function init() {
  router.use(nocache());
  router.get('/backups', scoped('read', getBackups));
  router.get('/:id/backups', scoped('read', getContainerBackups));
  router.post(
    '/:id/rollback',
    requireDestructiveActionConfirmation('container-rollback'),
    scoped('containers:update', rollbackContainer),
  );
  return router;
}
