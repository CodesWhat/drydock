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
import { assertUploadFilename, createByteLimit, extractSingleFile } from './tar.js';

/** The most entries one listing returns; past it the response says `truncated`. */
const LIST_ENTRY_LIMIT = 1000;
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
 * <path> <limit> <overwrite> <size>`. It is a fixed string. The only
 * caller-controlled value is `path`, passed as an argument after `--` (already
 * normalised and free of `..`), so nothing is ever interpolated into code.
 *
 * Every component is checked with lstat, never stat, so a symlink anywhere in
 * the path is refused (`list`) or reported as the entry itself (`stat`, last
 * component only). Symlinks are described by their target string and never
 * followed; following one would resolve inside the helper's own filesystem.
 *
 * `write` stores stdin as the file at `path`, doing the whole job itself so no
 * path is resolved twice. It opens the volume root and then each parent
 * directory relative to the one before, with O_NOFOLLOW, and from then on
 * names everything through the descriptor of the last directory it opened
 * (`/proc/self/fd/<fd>/<name>`). A workload sharing the volume can swap a
 * directory for a symlink at any time and the write still lands in the
 * directory that was checked. The bytes go to a temp file in that directory,
 * which is given its owner and mode and then put in place: `link` when the
 * file must not exist (an existing one fails atomically), `rename` for an
 * overwrite. `size` is the exact body length. The temp file is removed on every
 * failure, early end of stdin and signal.
 *
 * It always exits 0 (a signal aside) and prints one JSON line, `{ok:true,...}`
 * or `{ok:false,code}`.
 */
export const HELPER_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const [mode, root, rel, limitText, overwriteText, sizeText] = process.argv.slice(1);
const limit = Number(limitText);
const overwrite = overwriteText === 'true';
const errorCodes = {
  ENOENT: 'not-found',
  ENOTDIR: 'not-a-directory',
  EACCES: 'permission-denied',
  EPERM: 'permission-denied',
  ELOOP: 'symlink',
  EISDIR: 'is-directory',
  EEXIST: 'exists',
};
const newFileMode = ${UPLOAD_FILE_MODE};
const tempHexLength = 16;
const tempPattern = new RegExp('^\\.dd-upload-[0-9a-f]{' + tempHexLength + '}$');
const staleTempMs = 60 * 60 * 1000;
const sweepLimit = 100;
const flags = fs.constants;
const dirFlags = flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW;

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
  return parts.some(function (part) { return part === '.' || part === '..' || part.indexOf('\0') !== -1; });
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

// One JSON line, then exit once it is flushed: a write can still have stdin
// open, which would keep the process alive.
function report(result) {
  process.stdout.write(JSON.stringify(result) + '\n', function () { process.exit(0); });
}

function refusal(code) {
  return { refusal: code };
}

// A directory held open by descriptor. Linux resolves a name below
// /proc/self/fd/<fd> inside the directory the descriptor holds, wherever that
// directory has since been moved or whatever now stands at its old path. Other
// systems have no such path; there the plain path stands in so the script's
// tests run on a dev machine. The helper container is always Linux.
function pin(fd, dirPath) {
  return { fd: fd, path: dirPath };
}

function under(dir, name) {
  if (process.platform === 'linux') return '/proc/self/fd/' + dir.fd + '/' + name;
  return path.join(dir.path, name);
}

function openPinned(parts) {
  let dir = pin(fs.openSync(root, dirFlags), root);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    let next;
    try {
      next = pin(fs.openSync(under(dir, part), dirFlags), path.join(dir.path, part));
    } catch (error) {
      // O_NOFOLLOW with O_DIRECTORY refuses a symlink with ENOTDIR on some
      // systems and ELOOP on others; a link is a link either way.
      if (error && (error.code === 'ENOTDIR' || error.code === 'ELOOP')) {
        try {
          if (fs.lstatSync(under(dir, part)).isSymbolicLink()) error.code = 'ELOOP';
        } catch (inner) {
          // The entry is gone; report the first error.
        }
      }
      fs.closeSync(dir.fd);
      throw error;
    }
    fs.closeSync(dir.fd);
    dir = next;
  }
  return dir;
}

// What is at the final name right now, seen through the pinned directory:
// null when nothing, the stats of a regular file, or a refusal for anything
// the upload must not replace.
function inspectTarget(dir, name) {
  let stats;
  try {
    stats = fs.lstatSync(under(dir, name));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  if (stats.isSymbolicLink()) throw refusal('symlink');
  if (stats.isDirectory()) throw refusal('is-directory');
  if (!stats.isFile()) throw refusal('special-file');
  if (!overwrite) throw refusal('exists');
  return stats;
}

// A helper killed with SIGKILL cannot clean up after itself. Before a new temp
// file goes in, clear the regular temp files an earlier one left behind that
// are over an hour old (a younger one may belong to a live upload). Best
// effort: nothing here may fail the upload.
function sweepStaleTemps(dir) {
  try {
    const now = Date.now();
    let swept = 0;
    const names = fs.readdirSync(under(dir, ''));
    for (let index = 0; index < names.length && swept < sweepLimit; index += 1) {
      const entryName = names[index];
      if (!tempPattern.test(entryName)) continue;
      try {
        const full = under(dir, entryName);
        const stats = fs.lstatSync(full);
        if (!stats.isFile() || now - stats.mtimeMs <= staleTempMs) continue;
        fs.unlinkSync(full);
        swept += 1;
      } catch (error) {
        // Gone already or not ours to remove; leave it.
      }
    }
  } catch (error) {
    // Listing failed; the upload goes on.
  }
}

function writeFile() {
  const parts = rel.split('/').filter(Boolean);
  if (parts.length === 0 || hasDotSegment(parts)) return report({ ok: false, code: 'bad-path' });
  const name = parts.pop();
  const size = Number(sizeText);
  let parent = null;
  let tempName = null;
  let tempFd = null;
  let finished = false;

  function cleanup() {
    if (tempFd !== null) {
      try { fs.closeSync(tempFd); } catch (error) { /* already closed */ }
      tempFd = null;
    }
    if (tempName !== null && parent !== null) {
      try { fs.unlinkSync(under(parent, tempName)); } catch (error) { /* already gone */ }
    }
    tempName = null;
    if (parent !== null) {
      try { fs.closeSync(parent.fd); } catch (error) { /* already closed */ }
      parent = null;
    }
  }

  function finish(outcome) {
    if (finished) return;
    finished = true;
    cleanup();
    report(outcome);
  }

  function fail(error) {
    finish({ ok: false, code: (error && error.refusal) || (error && errorCodes[error.code]) || 'io' });
  }

  function place() {
    fs.fsyncSync(tempFd);
    const existing = inspectTarget(parent, name);
    // A replaced file keeps its owner and permission bits; a new one is owned
    // like the directory it goes in.
    const home = fs.fstatSync(parent.fd);
    const owner = existing
      ? { uid: existing.uid, gid: existing.gid, mode: existing.mode & 0o777 }
      : { uid: home.uid, gid: home.gid, mode: newFileMode };
    // Mode first: once the file belongs to someone else, changing its mode
    // takes CAP_FOWNER, which the helper does not have.
    fs.fchmodSync(tempFd, owner.mode);
    fs.fchownSync(tempFd, owner.uid, owner.gid);
    const from = under(parent, tempName);
    const to = under(parent, name);
    if (overwrite) {
      fs.renameSync(from, to);
      tempName = null;
    } else {
      // Fails with EEXIST if anything is there, so an existing file is never replaced.
      fs.linkSync(from, to);
      try {
        fs.unlinkSync(from);
        tempName = null;
      } catch (error) {
        // Left set so the cleanup in finish() tries once more.
      }
    }
    return { ok: true, replaced: existing !== null };
  }

  ['SIGTERM', 'SIGINT', 'SIGHUP'].forEach(function (signal) {
    process.on(signal, function () {
      finished = true;
      cleanup();
      process.exit(1);
    });
  });

  try {
    parent = openPinned(parts);
    inspectTarget(parent, name);
    sweepStaleTemps(parent);
    const candidate = '.dd-upload-' + crypto.randomBytes(tempHexLength / 2).toString('hex');
    tempFd = fs.openSync(
      under(parent, candidate),
      flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW,
      0o600,
    );
    tempName = candidate;
  } catch (error) {
    return fail(error);
  }

  let received = 0;
  process.stdin.on('data', function (chunk) {
    if (finished) return;
    received += chunk.length;
    if (received > size) return fail(refusal('length-mismatch'));
    try {
      let offset = 0;
      while (offset < chunk.length) offset += fs.writeSync(tempFd, chunk, offset, chunk.length - offset);
    } catch (error) {
      fail(error);
    }
  });
  process.stdin.on('end', function () {
    if (finished) return;
    if (received !== size) return fail(refusal('length-mismatch'));
    try {
      finish(place());
    } catch (error) {
      fail(error);
    }
  });
  process.stdin.on('error', fail);
  process.stdin.on('close', function () {
    if (!finished) fail(refusal('length-mismatch'));
  });
}

function run() {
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
      if (tempPattern.test(item.name)) continue;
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

if (mode === 'write') {
  writeFile();
} else {
  let result;
  try {
    result = run();
  } catch (error) {
    result = { ok: false, code: (error && errorCodes[error.code]) || 'io' };
  }
  report(result);
}
`;

interface VolumeEntry {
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
  [
    'length-mismatch',
    [400, 'The request body does not match its Content-Length', 'length-mismatch'],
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
  mode: 'list' | 'stat' | 'write',
  relative: string,
  extraArguments: string[] = [],
  stdin?: Readable,
): Promise<Record<string, unknown>> {
  const { stdout, stderr } = await execInHelper(
    lease,
    [
      'node',
      '-e',
      HELPER_SCRIPT,
      '--',
      mode,
      VOLUME_ROOT,
      relative,
      String(LIST_ENTRY_LIMIT),
      ...extraArguments,
    ],
    { stdin },
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // Not JSON: `parsed` stays undefined and the check below refuses it.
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
  // Stryker disable next-line EqualityOperator: names are unique within a directory, so `<` and `<=` only differ for equal names, which never occur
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

async function writeUpload(
  lease: HelperLease,
  volumePath: VolumePath,
  body: Readable,
  options: VolumeUploadOptions,
): Promise<boolean> {
  assertUploadFilename(volumePath.name);
  // The helper does the whole job in one exec: it pins the parent directory,
  // checks the target and writes the file there, so the path is never resolved
  // a second time after it was checked. It decides the owner as well: a new
  // file is owned like the directory it goes in, so a file uploaded into an
  // app's data directory is readable and writable by that app, and a replaced
  // file keeps the owner and mode it had.
  const result = await runScript(
    lease,
    'write',
    volumePath.relative,
    [String(options.overwrite), String(options.size)],
    body,
  );
  return result.replaced === true;
}

/**
 * Write one file into a volume through a read-write helper container. The
 * bytes stream into the helper's stdin and the helper script writes them (see
 * it), so the upload is never held in memory and never goes through a path a
 * workload sharing the volume could swap after the check. The new file is
 * owned by the directory's owner with mode 0644. The caller checks the size
 * against its cap before calling.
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
