import path from 'node:path';
import type { Readable, Transform } from 'node:stream';
import { toPositiveInteger } from '../util/parse.js';
import { VolumeBrowserError } from './errors.js';
import {
  abortable,
  execInHelper,
  HELPER_LABEL,
  HELPER_LABEL_VALUE,
  type HelperDockerApi,
  type HelperLease,
  openHelper,
} from './helper.js';
import { VOLUME_ROOT, type VolumePath } from './path.js';
import { createByteLimit, createUploadTar, extractSingleFile } from './tar.js';

/** The most entries one listing returns; past it the response says `truncated`. */
export const LIST_ENTRY_LIMIT = 1000;
const LIST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
/** What a new file gets, so an upload never leaves a root-owned executable in an app volume. */
const UPLOAD_FILE_MODE = 0o644;

/** The download size cap in bytes, `DD_VOLUME_BROWSER_MAX_DOWNLOAD_BYTES` or 512 MiB. */
export function getMaxDownloadBytes(): number {
  return toPositiveInteger(
    process.env.DD_VOLUME_BROWSER_MAX_DOWNLOAD_BYTES,
    DEFAULT_MAX_DOWNLOAD_BYTES,
  );
}

/** The upload size cap in bytes, `DD_VOLUME_BROWSER_MAX_UPLOAD_BYTES` or 512 MiB. */
export function getMaxUploadBytes(): number {
  return toPositiveInteger(
    process.env.DD_VOLUME_BROWSER_MAX_UPLOAD_BYTES,
    DEFAULT_MAX_UPLOAD_BYTES,
  );
}

/**
 * Runs inside the helper under its own node: `node -e <this> -- <mode> <root>
 * <path> <limit>`. It is a fixed string. The only caller-controlled value is
 * `path`, passed as an argument after `--` (already normalised and free of
 * `..`), so nothing is ever interpolated into code.
 *
 * Every component is checked with lstat, never stat, so a symlink anywhere in
 * the path is refused (`list`) or reported as the entry itself (`stat`, last
 * component only). Symlinks are described by their target string and never
 * followed; following one would resolve inside the helper's own filesystem.
 * `upload` checks a file path before a write: every directory above it is a
 * real directory, the target is absent or a regular file (and `overwrite` is
 * `true` if it exists), and it reports the parent's owner and mode, plus the
 * owner and permission bits of the file it would replace. It always
 * exits 0 and prints one JSON line, `{ok:true,...}` or `{ok:false,code}`.
 */
export const HELPER_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [mode, root, rel, limitText, overwriteText] = process.argv.slice(1);
const limit = Number(limitText);
const errorCodes = { ENOENT: 'not-found', ENOTDIR: 'not-a-directory', EACCES: 'permission-denied', EPERM: 'permission-denied' };

function kind(stats) {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'dir';
  if (stats.isFile()) return 'file';
  return 'other';
}

function describe(name, full, stats) {
  const date = new Date(stats.mtimeMs);
  const entry = {
    name: name,
    type: kind(stats),
    size: stats.size,
    mtime: Number.isNaN(date.getTime()) ? null : date.toISOString(),
    mode: stats.mode & 0o7777,
  };
  if (stats.isSymbolicLink()) {
    try {
      entry.target = fs.readlinkSync(full);
    } catch (error) {
      entry.target = null;
    }
  }
  return entry;
}

function hasDotSegment(parts) {
  return parts.some(function (part) { return part === '.' || part === '..'; });
}

function walk(parts, allowLinkAtEnd) {
  let current = root;
  let stats = fs.lstatSync(root);
  for (let index = 0; index < parts.length; index += 1) {
    if (!stats.isDirectory()) return { code: 'not-a-directory' };
    current = path.join(current, parts[index]);
    stats = fs.lstatSync(current);
    const last = index === parts.length - 1;
    if (stats.isSymbolicLink() && !(allowLinkAtEnd && last)) return { code: 'symlink' };
  }
  return { current: current, stats: stats };
}

function upload() {
  const parts = rel.split('/').filter(Boolean);
  if (parts.length === 0 || hasDotSegment(parts)) return { ok: false, code: 'bad-path' };
  const name = parts.pop();
  const walked = walk(parts, false);
  if (walked.code) return { ok: false, code: walked.code };
  if (!walked.stats.isDirectory()) return { ok: false, code: 'not-a-directory' };
  const parent = { uid: walked.stats.uid, gid: walked.stats.gid, mode: walked.stats.mode & 0o7777 };
  let target;
  try {
    target = fs.lstatSync(path.join(walked.current, name));
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, parent: parent, exists: false };
    throw error;
  }
  if (target.isSymbolicLink()) return { ok: false, code: 'symlink' };
  if (target.isDirectory()) return { ok: false, code: 'is-directory' };
  if (!target.isFile()) return { ok: false, code: 'special-file' };
  if (overwriteText !== 'true') return { ok: false, code: 'exists' };
  return {
    ok: true,
    parent: parent,
    exists: true,
    existing: { uid: target.uid, gid: target.gid, mode: target.mode & 0o777 },
  };
}

function run() {
  if (mode === 'upload') return upload();
  const parts = rel.split('/').filter(Boolean);
  if (hasDotSegment(parts)) return { ok: false, code: 'bad-path' };
  const walked = walk(parts, mode === 'stat');
  if (walked.code) return { ok: false, code: walked.code };
  const current = walked.current;
  const stats = walked.stats;
  if (mode === 'stat') {
    return { ok: true, entry: describe(parts.length ? parts[parts.length - 1] : '/', current, stats) };
  }
  if (!stats.isDirectory()) return { ok: false, code: 'not-a-directory' };
  const entries = [];
  let truncated = false;
  const dir = fs.opendirSync(current);
  try {
    for (let item = dir.readSync(); item !== null; item = dir.readSync()) {
      if (entries.length >= limit) {
        truncated = true;
        break;
      }
      const full = path.join(current, item.name);
      try {
        entries.push(describe(item.name, full, fs.lstatSync(full)));
      } catch (error) {
        entries.push({ name: item.name, type: 'other', size: 0, mtime: null, mode: 0 });
      }
    }
  } finally {
    dir.closeSync();
  }
  return { ok: true, entries: entries, truncated: truncated };
}

let result;
try {
  result = run();
} catch (error) {
  result = { ok: false, code: (error && errorCodes[error.code]) || 'io' };
}
process.stdout.write(JSON.stringify(result) + '\n');
`;

export interface VolumeEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  mtime: string | null;
  mode: number;
  /** Symlinks only: where the link points, as written. Never followed. */
  target?: string | null;
}

export interface VolumeListing {
  path: string;
  entries: VolumeEntry[];
  truncated: boolean;
  /** Whether a running container mounts the volume; null when the daemon could not say. */
  inUse: boolean | null;
}

export interface VolumeDownload {
  /** Release it once the stream is done, whatever the outcome. */
  lease: HelperLease;
  stream: Readable;
  /** Stages to pipe the stream through before the response. */
  transforms: Transform[];
  filename: string;
  contentType: string;
  /** Known up front for a raw single file only. */
  contentLength?: number;
}

const SCRIPT_ERRORS = new Map<string, readonly [number, string, string]>([
  ['not-found', [404, 'Path not found in the volume', 'path-not-found']],
  ['not-a-directory', [400, 'The path is not a directory', 'not-a-directory']],
  [
    'symlink',
    [400, 'The path goes through a symlink; symlinks are listed but never followed', 'symlink'],
  ],
  ['bad-path', [400, 'The path is not valid', 'invalid-path']],
  ['permission-denied', [403, 'The helper is not allowed to read this path', 'permission-denied']],
  [
    'is-directory',
    [400, 'The target is a directory; an upload only writes a regular file', 'not-a-file'],
  ],
  ['special-file', [400, 'The target is a device, socket or fifo', 'unsupported-type']],
  [
    'exists',
    [409, 'A file already exists at that path; pass overwrite=true to replace it', 'exists'],
  ],
  ['io', [502, 'The helper could not read the path', 'helper-failed']],
]);
const UNKNOWN_SCRIPT_ERROR = [502, 'The helper failed', 'helper-failed'] as const;

function scriptError(code: unknown): VolumeBrowserError {
  const [status, message, reason] = SCRIPT_ERRORS.get(String(code)) ?? UNKNOWN_SCRIPT_ERROR;
  return new VolumeBrowserError(status, message, reason);
}

async function runScript(
  lease: HelperLease,
  mode: 'list' | 'stat' | 'upload',
  relative: string,
  extraArguments: string[] = [],
): Promise<Record<string, unknown>> {
  const { stdout, stderr } = await execInHelper(lease, [
    'node',
    '-e',
    HELPER_SCRIPT,
    '--',
    mode,
    VOLUME_ROOT,
    relative,
    String(LIST_ENTRY_LIMIT),
    ...extraArguments,
  ]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    const detail = stderr.trim().slice(0, 200);
    throw new VolumeBrowserError(
      502,
      `The helper returned no usable result${detail ? `: ${detail}` : ''}`,
      'helper-failed',
    );
  }
  const result = parsed as Record<string, unknown>;
  if (result.ok !== true) {
    throw scriptError(result.code);
  }
  return result;
}

async function assertVolumeExists(dockerApi: HelperDockerApi, volume: string): Promise<void> {
  try {
    await dockerApi.getVolume(volume).inspect();
  } catch (error: unknown) {
    if ((error as { statusCode?: unknown }).statusCode === 404) {
      throw new VolumeBrowserError(404, 'Volume not found on this watcher', 'volume-not-found');
    }
    throw error;
  }
}

async function isVolumeInUse(dockerApi: HelperDockerApi, volume: string): Promise<boolean | null> {
  try {
    const running = await dockerApi.listContainers({ filters: { volume: [volume] } });
    return running.some((container) => container.Labels?.[HELPER_LABEL] !== HELPER_LABEL_VALUE);
  } catch {
    return null;
  }
}

function compareEntries(left: VolumeEntry, right: VolumeEntry): number {
  const leftRank = left.type === 'dir' ? 0 : 1;
  const rightRank = right.type === 'dir' ? 0 : 1;
  if (leftRank !== rightRank) {
    return leftRank - rightRank;
  }
  // Names are unique within a directory, so there is no tie to break.
  return left.name < right.name ? -1 : 1;
}

/**
 * List one directory of a volume through a helper container.
 * @param dockerApi - the watcher's Docker client
 * @param volume - the volume name
 * @param volumePath - the normalised path inside the volume
 */
export async function listVolumeFiles(
  dockerApi: HelperDockerApi,
  volume: string,
  volumePath: VolumePath,
): Promise<VolumeListing> {
  await assertVolumeExists(dockerApi, volume);
  const lease = await openHelper(dockerApi, volume, LIST_TIMEOUT_MS);
  let result: Record<string, unknown>;
  try {
    result = await runScript(lease, 'list', volumePath.relative);
  } finally {
    await lease.release();
  }
  if (!Array.isArray(result.entries)) {
    throw new VolumeBrowserError(502, 'The helper returned no listing', 'helper-failed');
  }
  return {
    path: volumePath.relative,
    entries: [...(result.entries as VolumeEntry[])].sort(compareEntries),
    truncated: result.truncated === true,
    inUse: await isVolumeInUse(dockerApi, volume),
  };
}

async function prepareDownload(
  lease: HelperLease,
  volume: string,
  volumePath: VolumePath,
  options: { raw: boolean; maxBytes: number },
): Promise<Omit<VolumeDownload, 'lease'>> {
  const { entry } = (await runScript(lease, 'stat', volumePath.relative)) as {
    entry: VolumeEntry;
  };
  if (entry.type === 'symlink') {
    throw new VolumeBrowserError(
      400,
      'The path is a symlink; symlinks are listed but never followed',
      'symlink',
    );
  }
  if (entry.type === 'other') {
    throw new VolumeBrowserError(
      400,
      'Only regular files and directories can be downloaded',
      'unsupported-type',
    );
  }
  if (options.raw && entry.type !== 'file') {
    throw new VolumeBrowserError(400, 'raw downloads need a regular file', 'not-a-file');
  }
  if (entry.type === 'file' && entry.size > options.maxBytes) {
    throw new VolumeBrowserError(
      413,
      `The file is larger than the ${options.maxBytes} byte download limit`,
      'too-large',
    );
  }

  // The stat above checks every component with lstat, but another container
  // can still write to the volume between that check and this call, so a path
  // checked as a plain file could be swapped for a symlink first. What that can
  // expose is bounded: the volume is mounted read-only and the helper's root
  // filesystem is read-only, so a swapped link can only resolve to files of
  // the Drydock image (code and assets, no secrets), never to host paths.
  const archive = await abortable(
    lease.container.getArchive({ path: volumePath.absolute }),
    lease.signal,
  );
  if (!options.raw) {
    return {
      stream: archive,
      transforms: [createByteLimit(options.maxBytes)],
      filename: volumePath.name ? `${volume}-${volumePath.name}.tar` : `${volume}.tar`,
      contentType: 'application/x-tar',
    };
  }

  const extracted = await abortable(extractSingleFile(archive), lease.signal);
  if (extracted.size > options.maxBytes) {
    extracted.body.destroy();
    throw new VolumeBrowserError(
      413,
      `The file is larger than the ${options.maxBytes} byte download limit`,
      'too-large',
    );
  }
  return {
    stream: extracted.body,
    transforms: [],
    filename: volumePath.name,
    contentType: 'application/octet-stream',
    contentLength: extracted.size,
  };
}

/**
 * Open a download: a tar of a file or directory, or the bytes of one regular
 * file. A symlink, at the path or anywhere along it, is refused. The caller
 * pipes `stream` through `transforms` into the response and then releases the
 * lease; on a failure here the lease is already released.
 * @param dockerApi - the watcher's Docker client
 * @param volume - the volume name
 * @param volumePath - the normalised path inside the volume
 * @param options - `raw` serves one file without the tar; `maxBytes` is the size cap
 */
export async function openVolumeDownload(
  dockerApi: HelperDockerApi,
  volume: string,
  volumePath: VolumePath,
  options: { raw: boolean; maxBytes: number },
): Promise<VolumeDownload> {
  await assertVolumeExists(dockerApi, volume);
  const lease = await openHelper(dockerApi, volume, DOWNLOAD_TIMEOUT_MS);
  try {
    return { lease, ...(await prepareDownload(lease, volume, volumePath, options)) };
  } catch (error) {
    await lease.release();
    throw error;
  }
}

export interface VolumeUploadOptions {
  /** Replace a file that is already there; without it an existing file is a 409. */
  overwrite: boolean;
  /** The exact byte length of the body, from its Content-Length. */
  size: number;
}

export interface VolumeUploadResult {
  /** An existing file was replaced. */
  replaced: boolean;
  /** Whether a running container mounts the volume; null when the daemon could not say. */
  inUse: boolean | null;
}

interface FileOwner {
  uid: number;
  gid: number;
  mode: number;
}

function readOwner(value: unknown): FileOwner | undefined {
  const owner = value as Partial<FileOwner> | undefined;
  if (
    !Number.isSafeInteger(owner?.uid) ||
    !Number.isSafeInteger(owner?.gid) ||
    !Number.isSafeInteger(owner?.mode)
  ) {
    return undefined;
  }
  return owner as FileOwner;
}

/**
 * Run the upload checks in the helper and work out who should own the file: the
 * file it replaces keeps its owner and permission bits, a new file takes the
 * owner of the directory it goes in with mode 0644.
 */
async function checkUpload(
  lease: HelperLease,
  volumePath: VolumePath,
  overwrite: boolean,
): Promise<{ owner: FileOwner; exists: boolean }> {
  const result = await runScript(lease, 'upload', volumePath.relative, [String(overwrite)]);
  const exists = result.exists === true;
  const source = exists ? readOwner(result.existing) : readOwner(result.parent);
  if (!source) {
    throw new VolumeBrowserError(
      502,
      'The helper did not report who owns the file',
      'helper-failed',
    );
  }
  return {
    owner: exists ? source : { uid: source.uid, gid: source.gid, mode: UPLOAD_FILE_MODE },
    exists,
  };
}

async function writeUpload(
  lease: HelperLease,
  volumePath: VolumePath,
  body: Readable,
  options: VolumeUploadOptions,
): Promise<boolean> {
  // Checked before anything is written.
  await checkUpload(lease, volumePath, options.overwrite);

  // Checked again as the write starts, so a path that turned into a symlink or
  // a directory, or a file that appeared, while the first check ran is refused.
  // Another container can still change the volume after this check: what that
  // can reach is bounded, because the daemon extracts into the volume mount
  // only (the helper's root filesystem is read-only, so a swapped link out of
  // the volume is refused) and noOverwriteDirNonDir below stops a file from
  // replacing a directory.
  const { owner, exists } = await checkUpload(lease, volumePath, options.overwrite);

  // The entry is a plain file name. A new file is owned like the directory it
  // goes in, so a file uploaded into an app's data directory is readable and
  // writable by that app; a replaced file keeps the owner and mode it had.
  const archive = createUploadTar({ name: volumePath.name, size: options.size, ...owner }, body);
  let sourceError: unknown;
  const failed = new AbortController();
  archive.once('error', (error) => {
    sourceError = error;
    failed.abort(error);
  });
  try {
    await abortable(
      lease.container.putArchive(archive, {
        path: path.posix.dirname(volumePath.absolute),
        noOverwriteDirNonDir: 'true',
        abortSignal: AbortSignal.any([lease.signal, failed.signal]),
      }),
      lease.signal,
    );
  } catch (error) {
    // A body that broke (the client left, the length was wrong) is the cause
    // of the aborted request, not the abort itself.
    throw sourceError ?? error;
  } finally {
    archive.destroy();
  }
  return exists;
}

/**
 * Write one file into a volume through a read-write helper container. The
 * helper checks the path first (see the helper script), then the bytes are
 * streamed to Docker as a one-entry tar, so the upload is never held in memory.
 * The new file is owned by the directory's owner with mode 0644. The caller
 * checks the size against its cap before calling.
 * @param dockerApi - the watcher's Docker client
 * @param volume - the volume name
 * @param volumePath - the normalised path of the file to write
 * @param body - the file's bytes
 * @param options - `size` is the body's exact length; `overwrite` allows replacing a file
 */
export async function uploadVolumeFile(
  dockerApi: HelperDockerApi,
  volume: string,
  volumePath: VolumePath,
  body: Readable,
  options: VolumeUploadOptions,
): Promise<VolumeUploadResult> {
  await assertVolumeExists(dockerApi, volume);
  const lease = await openHelper(dockerApi, volume, UPLOAD_TIMEOUT_MS, { writable: true });
  let replaced: boolean;
  try {
    replaced = await writeUpload(lease, volumePath, body, options);
  } finally {
    await lease.release();
  }
  return { replaced, inUse: await isVolumeInUse(dockerApi, volume) };
}
