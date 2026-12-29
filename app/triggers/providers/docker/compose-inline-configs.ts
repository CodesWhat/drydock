/**
 * Keep Compose inline `configs:` files across a container recreate.
 *
 * Compose (non-swarm) does not mount a config whose top-level definition has
 * `content:` or `environment:`. It copies the file into the container's
 * writable layer after create. Drydock rebuilds a container from inspect
 * through the Engine API, which has no such copy step, so those files vanish
 * on every update. `file:` configs are bind mounts and survive on their own.
 *
 * The flow is two steps around the recreate:
 *   1. capture: while the old container still exists, read each inline config
 *      target out of it with `getArchive`, which keeps owner and mode.
 *   2. restore: once the replacement is created and before it starts, write
 *      the captured files into it with `putArchive`.
 *
 * Every step is best effort. Losing the file is the status quo, and failing an
 * update over it is worse, so nothing here throws. The one exception is a read
 * that stalls while the old container can still be kept (`readDeadline`).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import yaml from 'yaml';
import { getErrorMessage } from '../../../util/error.js';
import { YAML_MAX_ALIAS_COUNT } from '../dockercompose/ComposeFileParser.js';
import {
  type DockerApiBindMountInspector,
  getSelfContainerBindMounts,
  mapComposePathToContainerBindMount,
} from '../dockercompose/ComposePathBindMounts.js';
import { isDockerReadTimeout, readWithDeadline } from './docker-read-deadline.js';

const COMPOSE_CONFIG_FILES_LABEL = 'com.docker.compose.project.config_files';
const COMPOSE_WORKING_DIR_LABEL = 'com.docker.compose.project.working_dir';
const COMPOSE_SERVICE_LABEL = 'com.docker.compose.service';

/** Inline configs are small by design. Anything bigger is not one. */
const MAX_INLINE_CONFIG_BYTES = 1024 * 1024;

const TAR_BLOCK_BYTES = 512;
const TAR_NAME_BYTES = 100;
const TAR_CHECKSUM_OFFSET = 148;
const TAR_SIZE_OFFSET = 124;
const TAR_TYPE_OFFSET = 156;
const TAR_PREFIX_OFFSET = 345;
const TAR_PREFIX_END = 500;

export type InlineConfigLogger = {
  warn: (message: string) => void;
  debug: (message: string) => void;
};

type InlineConfigSource = {
  getArchive: (options: { path: string }) => Promise<NodeJS.ReadableStream>;
};

type InlineConfigDestination = {
  putArchive: (archive: Buffer, options: { path: string }) => Promise<unknown>;
};

export type InlineConfigSnapshot = {
  entries: { target: string; archive: Buffer }[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Compose treats a relative config target as relative to `/`.
 * Returns undefined for a target that names the root itself.
 */
function normalizeTarget(target: string): string | undefined {
  const absolute = target.startsWith('/') ? target : `/${target}`;
  const normalized = path.posix.normalize(absolute).replace(/\/$/, '');
  return normalized === '' ? undefined : normalized;
}

function getInlineConfigNames(composeDocuments: readonly unknown[]): Set<string> {
  const definitions = new Map<string, Record<string, unknown>>();
  for (const document of composeDocuments) {
    const configs = isRecord(document) ? document.configs : undefined;
    if (!isRecord(configs)) {
      continue;
    }
    for (const [name, definition] of Object.entries(configs)) {
      definitions.set(name, {
        ...definitions.get(name),
        ...(isRecord(definition) ? definition : {}),
      });
    }
  }
  const inlineNames = new Set<string>();
  for (const [name, definition] of definitions) {
    if (definition.content !== undefined || definition.environment !== undefined) {
      inlineNames.add(name);
    }
  }
  return inlineNames;
}

function readServiceConfigs(document: unknown, service: string): unknown[] {
  const services = isRecord(document) ? document.services : undefined;
  const serviceDefinition = isRecord(services) ? services[service] : undefined;
  const serviceConfigs = isRecord(serviceDefinition) ? serviceDefinition.configs : undefined;
  return Array.isArray(serviceConfigs) ? serviceConfigs : [];
}

function inlineConfigTarget(entry: unknown, inlineNames: ReadonlySet<string>): string | undefined {
  const source = isRecord(entry) ? entry.source : entry;
  if (typeof source !== 'string' || !inlineNames.has(source)) {
    return undefined;
  }
  const declaredTarget = isRecord(entry) ? entry.target : undefined;
  return normalizeTarget(typeof declaredTarget === 'string' ? declaredTarget : source);
}

/**
 * Container paths of the service's configs whose top-level definition carries
 * `content:` or `environment:`. Documents are in override order. `file:` and
 * external configs are not inline and are left out.
 */
export function resolveInlineConfigTargets(
  composeDocuments: readonly unknown[],
  service: string,
): string[] {
  const inlineNames = getInlineConfigNames(composeDocuments);
  const targets = new Set<string>();
  for (const document of composeDocuments) {
    for (const entry of readServiceConfigs(document, service)) {
      const target = inlineConfigTarget(entry, inlineNames);
      if (target !== undefined) {
        targets.add(target);
      }
    }
  }
  return [...targets];
}

function readTarOctal(header: Buffer, offset: number, length: number): number | undefined {
  const text = header.toString('latin1', offset, offset + length).replace(/[\0 ]+$/, '');
  return /^[0-7]+$/.test(text) ? Number.parseInt(text, 8) : undefined;
}

/**
 * The Engine's archive of one file holds a single entry named after the file's
 * base name. Rename it to the full target path so extracting at `/` recreates
 * the directories the new container does not have yet, the same way Compose's
 * own copy does. Owner, group, mode and times are carried over untouched.
 * Returns undefined when the archive holds no regular file or the path does
 * not fit a plain tar name.
 */
function retargetArchive(archive: Buffer, target: string): Buffer | undefined {
  const entryName = target.replace(/^\/+/, '');
  if (Buffer.byteLength(entryName) > TAR_NAME_BYTES) {
    return undefined;
  }
  let offset = 0;
  while (offset + TAR_BLOCK_BYTES <= archive.length) {
    const header = Buffer.from(archive.subarray(offset, offset + TAR_BLOCK_BYTES));
    const size = readTarOctal(header, TAR_SIZE_OFFSET, 12);
    if (size === undefined) {
      return undefined;
    }
    const dataEnd = offset + TAR_BLOCK_BYTES + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    const typeFlag = header[TAR_TYPE_OFFSET];
    if ((typeFlag === 0x30 || typeFlag === 0) && dataEnd <= archive.length) {
      header.fill(0, 0, TAR_NAME_BYTES);
      header.write(entryName, 0, 'utf8');
      header.fill(0, TAR_PREFIX_OFFSET, TAR_PREFIX_END);
      header.fill(0x20, TAR_CHECKSUM_OFFSET, TAR_CHECKSUM_OFFSET + 8);
      const checksum = header.reduce((sum, byte) => sum + byte, 0);
      header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, TAR_CHECKSUM_OFFSET, 'latin1');
      return Buffer.concat([
        header,
        archive.subarray(offset + TAR_BLOCK_BYTES, dataEnd),
        Buffer.alloc(TAR_BLOCK_BYTES * 2),
      ]);
    }
    // Skip anything that is not the file: PAX records, directories.
    offset = dataEnd;
  }
  return undefined;
}

function destroyArchive(stream: NodeJS.ReadableStream): void {
  (stream as { destroy?: () => void }).destroy?.();
}

/** `stalledRead` names the read and puts a limit on silence, not on the whole file. */
async function collectStream(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
  stalledRead: string | undefined,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const iterator = stream[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = iterator.next();
      const { done, value } = await (stalledRead ? readWithDeadline(next, stalledRead) : next);
      if (done) {
        return Buffer.concat(chunks);
      }
      const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += buffer.length;
      if (total > maxBytes) {
        throw new Error(`larger than ${maxBytes} bytes`);
      }
      chunks.push(buffer);
    }
  } catch (error: unknown) {
    destroyArchive(stream);
    throw error;
  }
}

async function readArchive(
  container: InlineConfigSource,
  target: string,
  readDeadline: boolean,
): Promise<Buffer> {
  const stalledRead = readDeadline ? `Archive of ${target}` : undefined;
  const opening = container.getArchive({ path: target });
  let stream: NodeJS.ReadableStream;
  try {
    stream = await (stalledRead ? readWithDeadline(opening, stalledRead) : opening);
  } catch (error: unknown) {
    // A stream that turns up after the deadline has no reader left.
    void Promise.resolve(opening).then(destroyArchive, () => {});
    throw error;
  }
  return collectStream(stream, MAX_INLINE_CONFIG_BYTES, stalledRead);
}

function isNotFoundError(error: unknown): boolean {
  return (error as { statusCode?: unknown } | null)?.statusCode === 404;
}

/**
 * Read every target out of the old container, which must still exist. A target
 * the old container does not have, or cannot give up, is warned about and
 * skipped. Returns undefined when nothing was captured. With `readDeadline`, a
 * stalled read throws instead, for a caller that has not yet removed anything.
 */
export async function captureInlineConfigs(options: {
  oldContainer: InlineConfigSource;
  targets: readonly string[];
  log: InlineConfigLogger;
  readDeadline?: boolean;
}): Promise<InlineConfigSnapshot | undefined> {
  const { oldContainer, targets, log, readDeadline = false } = options;
  const entries: InlineConfigSnapshot['entries'] = [];
  for (const target of targets) {
    try {
      const archive = retargetArchive(
        await readArchive(oldContainer, target, readDeadline),
        target,
      );
      if (archive === undefined) {
        log.warn(
          `Skip inline config ${target}: the old container does not hold a plain file there`,
        );
        continue;
      }
      entries.push({ target, archive });
    } catch (error: unknown) {
      if (isDockerReadTimeout(error)) {
        throw error;
      }
      log.warn(
        isNotFoundError(error)
          ? `Skip inline config ${target}: not found in the old container`
          : `Unable to read inline config ${target} from the old container (${getErrorMessage(error)})`,
      );
    }
  }
  return entries.length > 0 ? { entries } : undefined;
}

/**
 * Write captured files into the replacement container. Call it after create
 * and before start. A failed write is warned about and the rest still go in.
 */
export async function restoreInlineConfigs(options: {
  newContainer: InlineConfigDestination;
  snapshot: InlineConfigSnapshot | undefined;
  log: InlineConfigLogger;
}): Promise<void> {
  const { newContainer, snapshot, log } = options;
  for (const { target, archive } of snapshot?.entries ?? []) {
    try {
      await newContainer.putArchive(archive, { path: '/' });
      log.debug(`Restored inline config ${target}`);
    } catch (error: unknown) {
      log.warn(`Unable to restore inline config ${target} (${getErrorMessage(error)})`);
    }
  }
}

function getContainerOwnedLabel(
  labels: Record<string, string>,
  imageLabels: Record<string, string>,
  key: string,
): string | undefined {
  const value = labels[key];
  return imageLabels[key] === value ? undefined : value;
}

async function readComposeDocumentsFromLabels(
  configFilesLabel: string,
  workingDir: string | undefined,
  dockerApi: DockerApiBindMountInspector | undefined,
): Promise<unknown[]> {
  let bindMounts: Awaited<ReturnType<typeof getSelfContainerBindMounts>> = [];
  try {
    bindMounts = await readWithDeadline(
      getSelfContainerBindMounts(dockerApi),
      'Inspect of own bind mounts',
    );
  } catch (error: unknown) {
    // Unmapped, the label path could name a different file on this side of the mount.
    if (isDockerReadTimeout(error)) {
      throw error;
    }
    // Without the bind mounts the label path is tried as written.
  }
  const documents: unknown[] = [];
  for (const file of configFilesLabel.split(',')) {
    const trimmed = file.trim();
    if (!trimmed) {
      continue;
    }
    const resolved =
      workingDir && !path.isAbsolute(trimmed) ? path.resolve(workingDir, trimmed) : trimmed;
    const text = await fs.readFile(
      mapComposePathToContainerBindMount(resolved, bindMounts),
      'utf8',
    );
    documents.push(yaml.parse(text, { maxAliasCount: YAML_MAX_ALIAS_COUNT }));
  }
  return documents;
}

/** Whether the container carries the compose labels that lead to inline configs. */
export function mayHaveInlineConfigs(labels: Record<string, string> | undefined): boolean {
  return Boolean(labels?.[COMPOSE_CONFIG_FILES_LABEL] && labels[COMPOSE_SERVICE_LABEL]);
}

/**
 * The docker action's capture. It has no compose model, so it reads the
 * project files the container's own Compose labels name, mapped through
 * Drydock's bind mounts. When they cannot be read, nothing is copied and the
 * update goes on, but a Docker read that never answers throws. Labels an image
 * author set are not trusted, the same call the compose file sync makes.
 */
export async function captureInlineConfigsFromLabels(options: {
  oldContainer: InlineConfigSource;
  labels: Record<string, string> | undefined;
  imageLabels: Record<string, string> | undefined;
  dockerApi: DockerApiBindMountInspector | undefined;
  log: InlineConfigLogger;
}): Promise<InlineConfigSnapshot | undefined> {
  const { oldContainer, labels, imageLabels, dockerApi, log } = options;
  if (!labels || !mayHaveInlineConfigs(labels)) {
    return undefined;
  }
  if (!imageLabels) {
    log.debug('Skip inline config copy because the image labels could not be verified');
    return undefined;
  }
  const configFiles = getContainerOwnedLabel(labels, imageLabels, COMPOSE_CONFIG_FILES_LABEL);
  const service = getContainerOwnedLabel(labels, imageLabels, COMPOSE_SERVICE_LABEL);
  if (!configFiles || !service) {
    log.debug('Skip inline config copy because the compose labels come from the image');
    return undefined;
  }
  let targets: string[];
  try {
    const documents = await readComposeDocumentsFromLabels(
      configFiles,
      getContainerOwnedLabel(labels, imageLabels, COMPOSE_WORKING_DIR_LABEL),
      dockerApi,
    );
    targets = resolveInlineConfigTargets(documents, service);
  } catch (error: unknown) {
    if (isDockerReadTimeout(error)) {
      throw error;
    }
    log.debug(
      `Skip inline config copy because the compose files are not readable (${getErrorMessage(error)})`,
    );
    return undefined;
  }
  // The old container is still in place, so a stalled read can fail the update and keep it.
  return captureInlineConfigs({ oldContainer, targets, log, readDeadline: true });
}
