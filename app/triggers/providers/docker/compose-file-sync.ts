/**
 * Compose file sync for the Docker trigger.
 *
 * When the Docker trigger updates a compose-managed container with a tag
 * change, this module updates the image tag in the compose file so that
 * subsequent `docker-compose up` commands don't revert the update.
 *
 * GitHub Discussion #178
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { getErrorMessage } from '../../../util/error.js';
import { copyComposeFileMetadata } from '../dockercompose/ComposeFileMetadata.js';
import {
  getComposeServiceImageFromText,
  updateComposeServiceImageInText,
} from '../dockercompose/ComposeFileParser.js';
import {
  type DockerApiBindMountInspector,
  getSelfContainerBindMounts,
  mapComposePathToContainerBindMount,
} from '../dockercompose/ComposePathBindMounts.js';
import { isDockerReadTimeout, readWithDeadline } from './docker-read-deadline.js';

const COMPOSE_PROJECT_CONFIG_FILES_LABEL = 'com.docker.compose.project.config_files';
const COMPOSE_PROJECT_WORKING_DIR_LABEL = 'com.docker.compose.project.working_dir';
const COMPOSE_SERVICE_LABEL = 'com.docker.compose.service';

interface ComposeFileSyncOptions {
  dockerApi?: DockerApiBindMountInspector;
  labels: Record<string, string> | undefined;
  /**
   * Labels baked into the running container's image. Container inspect merges
   * them into `labels`, so a compose label whose value matches one here was
   * written by the image author, not by Compose, and is not trusted. Undefined
   * means the image could not be inspected, and the sync is skipped.
   */
  imageLabels?: Record<string, string>;
  newImage: string;
  logContainer: {
    info: (message: string) => void;
    warn: (message: string) => void;
    debug: (message: string) => void;
  };
  selfContainerIdentifier?: string;
}

interface ResolvedComposeFile {
  filePath: string;
  /** Container-side bind mount destinations Drydock itself has; empty when unknown. */
  allowedRoots: string[];
}

async function resolveComposeFilePath(
  configFilesLabel: string,
  workingDirLabel: string | undefined,
  options: Pick<ComposeFileSyncOptions, 'dockerApi' | 'logContainer' | 'selfContainerIdentifier'>,
): Promise<ResolvedComposeFile> {
  const firstFile = configFilesLabel.split(',')[0].trim();
  if (!firstFile) {
    return { filePath: '', allowedRoots: [] };
  }
  const resolvedComposeFilePath =
    workingDirLabel && !path.isAbsolute(firstFile)
      ? path.resolve(workingDirLabel, firstFile)
      : firstFile;

  if (!path.isAbsolute(resolvedComposeFilePath) || !options.dockerApi) {
    return { filePath: resolvedComposeFilePath, allowedRoots: [] };
  }

  try {
    const bindMounts = await readWithDeadline(
      getSelfContainerBindMounts(options.dockerApi, options.selfContainerIdentifier),
      'Inspect of own bind mounts',
    );
    return {
      filePath: mapComposePathToContainerBindMount(resolvedComposeFilePath, bindMounts),
      allowedRoots: [...new Set(bindMounts.map((bindMount) => bindMount.destination))],
    };
  } catch (error: unknown) {
    const message = getErrorMessage(error);
    // Unmapped, the path could name a different file on this side of the mount.
    if (isDockerReadTimeout(error)) {
      options.logContainer.warn(`Skipping compose file sync: ${message}`);
      return { filePath: '', allowedRoots: [] };
    }
    options.logContainer.debug(
      `Unable to inspect bind mounts for compose file sync path remapping (${message})`,
    );
    return { filePath: resolvedComposeFilePath, allowedRoots: [] };
  }
}

function isPathWithinRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  if (relative === '') {
    return true;
  }
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) {
    return false;
  }
  return !path.isAbsolute(relative);
}

/**
 * Whether the compose file sits inside one of Drydock's own bind mounts, both
 * lexically and after symlinks are resolved. With no known mounts there is no
 * root to contain it to, so containment is off (the same call the Dockercompose
 * trigger makes for label-sourced paths).
 */
async function isComposeFileWithinAllowedRoots(
  filePath: string,
  allowedRoots: readonly string[],
): Promise<boolean> {
  if (allowedRoots.length === 0) {
    return true;
  }
  const resolvedFilePath = path.resolve(filePath);
  if (!allowedRoots.some((root) => isPathWithinRoot(resolvedFilePath, root))) {
    return false;
  }
  const realFilePath = await fs.realpath(filePath);
  const realRoots = (
    await Promise.all(allowedRoots.map((root) => fs.realpath(root).catch(() => undefined)))
  ).filter((root): root is string => typeof root === 'string');
  return realRoots.some((root) => isPathWithinRoot(realFilePath, root));
}

/**
 * Registry-independent repository of an image reference, or undefined when it
 * holds an interpolation that can't be resolved here.
 */
function getImageRepository(imageReference: string): string | undefined {
  if (imageReference.includes('$')) {
    return undefined;
  }
  let repository = imageReference.trim().toLowerCase().split('@')[0];
  const lastSlash = repository.lastIndexOf('/');
  const lastColon = repository.lastIndexOf(':');
  if (lastColon > lastSlash) {
    repository = repository.slice(0, lastColon);
  }
  for (const prefix of ['docker.io/', 'index.docker.io/', 'registry-1.docker.io/']) {
    if (repository.startsWith(prefix)) {
      repository = repository.slice(prefix.length);
      break;
    }
  }
  return repository.startsWith('library/') ? repository.slice('library/'.length) : repository;
}

/**
 * The compose labels Compose itself put on the container. A label whose value
 * is identical to the one baked into the image is attributed to the image.
 */
function getContainerOwnedLabel(
  labels: Record<string, string>,
  imageLabels: Record<string, string>,
  key: string,
): string | undefined {
  const value = labels[key];
  return value !== undefined && imageLabels[key] === value ? undefined : value;
}

async function writeComposeFileAtomic(
  filePath: string,
  data: string,
  logContainer: ComposeFileSyncOptions['logContainer'],
): Promise<void> {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );

  await fs.writeFile(tmpPath, data);
  await copyComposeFileMetadata(filePath, tmpPath, logContainer);

  try {
    await fs.rename(tmpPath, filePath);
  } catch {
    // Rename can fail on Docker bind mounts (EBUSY); fall back to direct overwrite
    logContainer.debug(`Atomic rename failed for ${filePath}; falling back to direct overwrite`);
    try {
      await fs.writeFile(filePath, data);
    } catch (writeError: unknown) {
      // Clean up temp file before propagating
      await fs.unlink(tmpPath).catch(() => {});
      throw writeError;
    }
    await fs.unlink(tmpPath).catch(() => {});
  }
}

/**
 * Sync the image tag in the compose file after a Docker trigger update.
 *
 * Returns true if the compose file was updated, false if skipped or on error.
 * Errors are logged as warnings — a compose sync failure should never block
 * an otherwise successful container update.
 */
export async function syncComposeFileTag(options: ComposeFileSyncOptions): Promise<boolean> {
  const { labels, imageLabels, newImage, logContainer } = options;

  if (!labels) {
    return false;
  }

  const hasComposeLabels =
    Boolean(labels[COMPOSE_PROJECT_CONFIG_FILES_LABEL]) && Boolean(labels[COMPOSE_SERVICE_LABEL]);
  if (!hasComposeLabels) {
    return false;
  }

  // Container inspect merges image-baked labels into Config.Labels, so an image
  // can name any compose file and service. Only labels Compose set on the
  // container itself are trusted.
  if (!imageLabels) {
    logContainer.warn('Skipping compose file sync because the image labels could not be verified');
    return false;
  }
  const configFilesLabel = getContainerOwnedLabel(
    labels,
    imageLabels,
    COMPOSE_PROJECT_CONFIG_FILES_LABEL,
  );
  const serviceName = getContainerOwnedLabel(labels, imageLabels, COMPOSE_SERVICE_LABEL);
  if (!configFilesLabel || !serviceName) {
    logContainer.warn('Skipping compose file sync because the compose labels come from the image');
    return false;
  }

  const workingDir = getContainerOwnedLabel(labels, imageLabels, COMPOSE_PROJECT_WORKING_DIR_LABEL);
  const { filePath: composeFilePath, allowedRoots } = await resolveComposeFilePath(
    configFilesLabel,
    workingDir,
    options,
  );

  if (!composeFilePath) {
    return false;
  }

  try {
    if (!(await isComposeFileWithinAllowedRoots(composeFilePath, allowedRoots))) {
      logContainer.warn(
        `Skipping compose file sync for ${composeFilePath} because it is outside Drydock's mounted paths`,
      );
      return false;
    }

    const composeText = await fs.readFile(composeFilePath, 'utf8');

    // A tag update never changes the repository, so a service pointing at a
    // different one belongs to some other container.
    const currentServiceImage = getComposeServiceImageFromText(composeText, serviceName);
    const currentRepository =
      currentServiceImage === undefined ? undefined : getImageRepository(currentServiceImage);
    if (currentRepository === undefined || currentRepository !== getImageRepository(newImage)) {
      logContainer.warn(
        `Skipping compose file sync for service '${serviceName}' in ${composeFilePath} because its image does not match ${newImage}`,
      );
      return false;
    }

    const updatedText = updateComposeServiceImageInText(composeText, serviceName, newImage);

    if (updatedText === composeText) {
      logContainer.debug(`Compose file ${composeFilePath} already has image ${newImage}`);
      return false;
    }

    await writeComposeFileAtomic(composeFilePath, updatedText, logContainer);
    logContainer.info(
      `Updated compose file ${composeFilePath} service '${serviceName}' to ${newImage}`,
    );
    return true;
  } catch (error: unknown) {
    const message = getErrorMessage(error);
    logContainer.warn(
      `Unable to sync compose file ${composeFilePath} for service '${serviceName}' (${message})`,
    );
    return false;
  }
}
