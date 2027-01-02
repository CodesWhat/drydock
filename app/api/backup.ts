import express, { type Request, type Response } from 'express';
import nocache from 'nocache';
import { getServerConfiguration } from '../configuration/index.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { getPullAuthIfServed } from '../registries/registry-binding.js';
import * as registry from '../registry/index.js';
import * as storeBackup from '../store/backup.js';
import * as storeContainer from '../store/container.js';
import {
  cleanupCreatedContainerCandidate,
  getCreatedContainerCandidate,
  isComposeRollbackFailed,
} from '../triggers/providers/docker/created-container-candidate.js';
import { RedactedCreateConfigError } from '../triggers/providers/docker/redacted-create-config.js';
import { cancelRollbackMonitor } from '../triggers/providers/docker/rollback-monitor-registry.js';
import {
  finishRollbackOperation,
  NativeRollbackOriginalRestoredError,
  NativeRollbackRecoveryDeferredError,
  recordDependentFailures,
  resyncAfterRollback,
  startRollbackOperation,
} from '../triggers/providers/docker/rollback-operation.js';
import {
  getRunningVersionTarget,
  recordUpdateRollback,
} from '../triggers/providers/docker/rollback-state.js';
import {
  describeNamespaceOwnerOutage,
  findNamespaceOwnerOutage,
  getDrydockPidNamespaceRefusal,
  type NamespaceOwnerOutage,
  recordSharedNamespaceSharers,
} from '../triggers/providers/docker/SharedNamespaceDependents.js';
import { acquireDockerHostUpdates, dockerHostKey } from '../updates/docker-host-activity.js';
import { buildContainerLockKey, withContainerUpdateLocks } from '../updates/update-locks.js';
import {
  createContainerBackupScope,
  RollbackDigestRequiredError,
  resolveRollbackImageReference,
} from '../util/backup.js';
import { getErrorMessage, getErrorStatusCode } from '../util/error.js';
import parseImageName from '../util/parse-image-name.js';
import { recordAuditEvent } from './audit-events.js';
import { requireDestructiveActionConfirmation } from './destructive-confirmation.js';
import {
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
const DRY_RUN_ROLLBACK_UNSUPPORTED_ERROR =
  "This container's update action is in dry-run mode, so it can't be rolled back. Turn off DRYRUN on the action to roll back.";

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

class ContainerReplacedError extends Error {
  constructor() {
    super(
      'The container was replaced while the rollback was being prepared, so nothing was rolled back. Check the running version and try again.',
    );
    this.name = 'ContainerReplacedError';
  }
}

class NamespaceOwnerDownError extends Error {
  constructor(outage: NamespaceOwnerOutage) {
    super(
      `Nothing was rolled back: ${describeNamespaceOwnerOutage(outage)}, so the old version could not be started.`,
    );
    this.name = 'NamespaceOwnerDownError';
  }
}

type StoredContainer = NonNullable<ReturnType<typeof storeContainer.getContainer>>;

/** Whether a container was created from an image id, in full or short, which names no repository. */
function isImageIdReference(reference: string, imageId: string | undefined): boolean {
  return reference.startsWith('sha256:') || Boolean(imageId?.startsWith(`sha256:${reference}`));
}

/**
 * The version a rollback undoes, in the shape the stored row has. Right after an
 * update the store can still hold the previous container's row, so a container
 * it doesn't know is named by the image reference it was created from.
 */
function getUndoneVersion(
  container: StoredContainer,
  running: { Id?: string; Image?: string; Config?: { Image?: string } },
): Parameters<typeof getRunningVersionTarget>[0] | undefined {
  if (running.Id === container.id) {
    return container;
  }
  const reference = running.Config?.Image;
  if (!reference || isImageIdReference(reference, running.Image)) {
    return undefined;
  }
  const { path, tag, digest } = parseImageName(reference);
  if (!path) {
    return undefined;
  }
  return {
    image: {
      tag: { value: tag ?? (digest ? undefined : 'latest') },
      digest: { watch: digest !== undefined, value: digest },
    },
  };
}

const COMPOSE_IDENTITY_LABELS = ['com.docker.compose.project', 'com.docker.compose.service'];

const getRepository = (name: string | undefined) => name?.replace(/^library\//, '');

/**
 * Whether what now runs under the row's name is a different app. Registry hosts
 * and Docker Hub's spellings don't count, and an image named by its id or not
 * readably named says nothing.
 */
function isAnotherApp(
  container: StoredContainer,
  running: {
    Image?: string;
    Config?: { Image?: string; Labels?: Record<string, string> };
  },
): boolean {
  const differs = (stored: string | undefined, current: string | undefined) =>
    Boolean(stored && current) && stored !== current;
  const labels = running.Config?.Labels;
  if (
    COMPOSE_IDENTITY_LABELS.some((label) => differs(container.labels?.[label], labels?.[label]))
  ) {
    return true;
  }
  const reference = running.Config?.Image;
  // An image id reference parses to no name of its own.
  if (!reference || isImageIdReference(reference, running.Image)) {
    return false;
  }
  const stored = getRepository(container.image.name);
  return (
    !stored?.startsWith('sha256:') && differs(stored, getRepository(parseImageName(reference).path))
  );
}

/**
 * Rollback a container to its latest backup image.
 */
async function rollbackContainer(req: Request, res: Response) {
  // A rollback stops and recreates the container, so it is gated like every
  // other container write.
  if (!getServerConfiguration().feature.containeractions) {
    sendErrorResponse(res, 403, 'Container actions are disabled');
    return;
  }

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
    sendErrorResponse(
      res,
      501,
      `Manual rollback is not supported over this container's agent connection (${container.agent}). The agent must advertise controller Docker transport.`,
    );
    return;
  }

  const triggers = registry.getState().trigger;
  if (isPortainerOriginatedBackup(backup)) {
    sendErrorResponse(res, 409, PORTAINER_ROLLBACK_UNSUPPORTED_ERROR);
    return;
  }
  // A dry-run action must change nothing, and a Compose one would rewrite the file
  // and leave the container running, so only a live action can roll back.
  const liveTriggers = Object.fromEntries(
    Object.entries(triggers).filter(
      ([, candidate]) => !(candidate.configuration as { dryrun?: boolean } | undefined)?.dryrun,
    ),
  );
  const trigger = findDockerTriggerForContainer(liveTriggers, container, {
    triggerTypes: ['docker', 'dockercompose'],
  });
  if (!trigger) {
    const dryRunTrigger = findDockerTriggerForContainer(triggers, container, {
      triggerTypes: ['docker', 'dockercompose'],
    });
    if (dryRunTrigger) {
      sendErrorResponse(res, 409, DRY_RUN_ROLLBACK_UNSUPPORTED_ERROR);
      return;
    }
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
  let operationId: string | undefined;
  let sharerFailures: string[] | undefined;
  let autoRemoveRollback = false;
  let releaseHost: (() => void) | undefined;

  try {
    const watcher = trigger.getWatcher(container);
    const { dockerApi } = watcher;
    const reg = registry.getState().registry[container.image.registry.name];

    const inspectHandle = async (reference: string) => {
      const handle = await trigger.getCurrentContainer(dockerApi, { id: reference });
      return handle ? { handle, spec: await trigger.inspectContainer(handle, log) } : undefined;
    };
    // Looked up by name since the Docker ID may have changed after the most
    // recent update recreated the container.
    const inspectRunning = () => inspectHandle(container.name);
    // A name can move to a newer container, an id can't, so what gets stopped
    // and removed is taken by the inspected id.
    const takeById = async (id: string) => {
      let taken: Awaited<ReturnType<typeof inspectHandle>>;
      try {
        taken = await inspectHandle(id);
      } catch (e: unknown) {
        if (getErrorStatusCode(e) !== 404) {
          throw e;
        }
      }
      // The lookup follows ids the trigger replaced itself.
      const name = taken?.spec.Name?.replace(/^\//, '');
      if (taken?.spec.Id !== id || (name !== undefined && name !== container.name)) {
        throw new ContainerReplacedError();
      }
      return taken.handle;
    };
    // What this rollback was asked about. The pull and the lock take long enough
    // for an update to install something else.
    const prepared = (await inspectRunning())?.spec;
    const preparedFor = prepared?.Id;
    // A stale row can name an app that no longer holds the name.
    if (prepared && preparedFor !== container.id && isAnotherApp(container, prepared)) {
      throw new ContainerReplacedError();
    }
    const refusal = await getDrydockPidNamespaceRefusal(dockerApi, container.name, log);
    if (refusal) {
      sendErrorResponse(res, 409, refusal.message);
      return;
    }
    const inspectUnreplaced = async () => {
      // One removed since the rollback was prepared counts as replaced.
      const running = await inspectRunning().catch((e: unknown) => {
        throw getErrorStatusCode(e) === 404 ? new ContainerReplacedError() : e;
      });
      if (running && running.spec.Id !== preparedFor) {
        throw new ContainerReplacedError();
      }
      return running;
    };

    // Backups written before digest capture carry no imageDigest; resolve one
    // from the retained local image so a registry retag between the backup
    // and this rollback can't change what gets deployed (DR-43).
    // Right after an update the stored row still names the previous image.
    const imageId = prepared?.Image ?? container.image.id;
    const backupImage = await resolveRollbackImageReference(
      trigger,
      dockerApi,
      { ...container, image: { ...container.image, id: imageId } },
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

    releaseHost = await acquireDockerHostUpdates([
      dockerHostKey(container.watcher, container.agent),
    ]);
    await trigger.pullImage(dockerApi, auth, backupImage, log);

    // Same per-container lock updates take, so the rollback can't interleave
    // with an update.
    await inspectUnreplaced();
    let undone: ReturnType<typeof getUndoneVersion>;
    const lockKeys = trigger.getUpdateLockKeys?.(container) ?? [buildContainerLockKey(container)];
    const restored = await withContainerUpdateLocks(
      lockKeys,
      async () => {
        const running = await inspectUnreplaced();
        if (!running) {
          return false;
        }
        const { spec: currentContainerSpec } = running;
        // Right after an update the stored row still has the removed container's
        // id. The trigger acts on the inspected one; records keep the row.
        const target = { ...container, id: currentContainerSpec.Id };
        undone = getUndoneVersion(container, currentContainerSpec);

        const sharerRecord = await recordSharedNamespaceSharers(
          dockerApi,
          currentContainerSpec,
          log,
        );
        const currentContainer = await takeById(currentContainerSpec.Id);

        // Read last, so one that went down meanwhile is seen. A restarted owner
        // can still be joined, so only one that is down refuses.
        const outage = await findNamespaceOwnerOutage(dockerApi, currentContainerSpec);
        if (outage && outage.state !== 'restarted') {
          throw new NamespaceOwnerDownError(outage);
        }

        // A health or liveness monitor still watching would roll back again once
        // the lock is released, so it is cancelled. Not before the trigger's own
        // checks: a refusal leaves it watching.
        const cancelMonitor = () => {
          cancelRollbackMonitor(container);
        };

        const operation = {
          fromVersion: undone?.image?.tag?.value,
          toVersion: latestBackup.imageTag,
          reason: 'manual-rollback',
        };
        if (
          trigger.type === 'docker' &&
          typeof trigger.rollbackNativeContainer === 'function' &&
          currentContainerSpec.HostConfig?.AutoRemove !== true
        ) {
          operationId = await trigger.rollbackNativeContainer(
            currentContainer,
            currentContainerSpec,
            target,
            log,
            {
              ...operation,
              dockerApi,
              image: backupImage,
              shouldRun: currentContainerSpec.State.Running,
              gate: undone && getRunningVersionTarget(undone),
              sharerRecord,
              onStop: cancelMonitor,
            },
          );
        } else {
          autoRemoveRollback =
            trigger.type === 'docker' && currentContainerSpec.HostConfig?.AutoRemove === true;
          operationId = startRollbackOperation(container, {
            ...operation,
            triggerName: trigger.getId?.(),
          });
          const rollbackRuntimeConfig = await trigger.stopAndRemoveContainer(
            currentContainer,
            currentContainerSpec,
            target,
            log,
            { dockerApi, image: backupImage, onStop: cancelMonitor },
          );
          await trigger.recreateContainer(
            dockerApi,
            currentContainerSpec,
            backupImage,
            target,
            log,
            undefined,
            rollbackRuntimeConfig,
          );
        }
        // Whatever the trigger did, what the monitor watched has been replaced.
        cancelMonitor();
        sharerFailures = await trigger.recreateSharedNamespaceDependents?.(
          dockerApi,
          currentContainerSpec.Id,
          container.name,
          log,
          { container, record: sharerRecord, restored: true },
        );
        recordDependentFailures(operationId, sharerFailures);
        return true;
      },
      { bypassGlobalCap: true },
    );
    if (!restored) {
      sendErrorResponse(res, 500, 'Container not found in Docker');
      return;
    }
    finishRollbackOperation(operationId, {});

    // The gate blocks re-applying the version this rollback undid, the same as an
    // in-update rollback does. That is the version that was running, not a newer
    // one that may be pending.
    if (undone) {
      recordUpdateRollback(container, {
        ...getRunningVersionTarget(undone),
        reason: 'manual-rollback',
      });
    }
    void resyncAfterRollback(trigger, container);

    recordAuditEvent({
      action: 'rollback',
      container,
      fromVersion: undone?.image?.tag?.value,
      toVersion: latestBackup.imageTag,
      status: 'success',
    });

    res.status(200).json({
      message: sharerFailures?.length
        ? `Container rolled back successfully. ${sharerFailures.join('; ')}`
        : 'Container rolled back successfully',
      backup: latestBackup,
    });
  } catch (e: unknown) {
    if (e instanceof NativeRollbackRecoveryDeferredError) {
      log.warn(
        `Rollback recovery pending for container ${sanitizeLogParam(id)} (${sanitizeLogParam(e.message)})`,
      );
      recordAuditEvent({ action: 'rollback', container, status: 'error', details: e.message });
      sendErrorResponse(res, 504, {
        message:
          'Docker did not confirm restoration of the previous container. Rollback recovery is pending.',
        details: { reason: 'rollback-recovery-pending' },
      });
      return;
    }
    finishRollbackOperation(operationId, { error: getErrorMessage(e) });
    const refused =
      e instanceof RollbackDigestRequiredError ||
      e instanceof ContainerReplacedError ||
      e instanceof NamespaceOwnerDownError ||
      e instanceof RedactedCreateConfigError;
    // A refusal changed nothing, unless Compose couldn't put its file back.
    if (refused && !isComposeRollbackFailed(e)) {
      sendErrorResponse(res, 409, e.message);
      return;
    }
    // recreateContainer may have created a replacement before a later step
    // (e.g. an additional-network connect) failed. The prior container was
    // already stopped/removed above, so reclaim the orphan so it doesn't
    // squat the container name.
    await cleanupCreatedContainerCandidate(getCreatedContainerCandidate(e), container.name, log);
    if (e instanceof NativeRollbackOriginalRestoredError || autoRemoveRollback) {
      const message = getErrorMessage(e);
      log.warn(
        `Error rolling back container ${sanitizeLogParam(id)} (${sanitizeLogParam(message)})`,
      );
      recordAuditEvent({ action: 'rollback', container, status: 'error', details: message });
      if (e instanceof NativeRollbackOriginalRestoredError) {
        sendErrorResponse(res, 409, `Rollback failed, ${e.restoreMessage}.`);
      } else {
        sendErrorResponse(
          res,
          502,
          `Docker could not complete rollback of the auto-remove container ${container.name}. Check the container in Docker.`,
        );
      }
      return;
    }
    handleContainerActionError({
      error: e,
      action: 'rollback',
      actionLabel: 'rolling back',
      id,
      container,
      log,
      res,
    });
  } finally {
    releaseHost?.();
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
