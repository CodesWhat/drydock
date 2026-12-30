import fs from 'node:fs';
import { isAbsolute } from 'node:path';
import { Writable } from 'node:stream';
import { destroyPullStream, type PullStream, readPullStream } from '../../docker/pull-stream.js';
import {
  DOCKER_READ_TIMEOUT_MS,
  readWithDeadline,
} from '../../triggers/providers/docker/docker-read-deadline.js';
import { ddScanWorker, ddWatch } from '../../watchers/providers/docker/label.js';
import { getAbortReason } from '../abort.js';
import { createSingleFileTar } from './tar-file.js';

const DEFAULT_MEMORY_BYTES = 1024 * 1024 * 1024;
const DEFAULT_PIDS_LIMIT = 256;
const THREAD_LIMIT_STDERR_PATTERN =
  /failed to create new OS thread|newosproc|pthread_create failed/;
const DEFAULT_TMPFS_SIZE_BYTES = 64 * 1024 * 1024;
const DEFAULT_CACHE_TARGET = '/cache';
const MAX_ARGUMENTS = 256;
const MAX_ARGUMENT_BYTES = 64 * 1024;
const MAX_ENVIRONMENT_ENTRIES = 128;
const DEFAULT_PULL_TIMEOUT_MS = 10 * 60 * 1000;
const CLEANUP_TIMEOUT_MS = 30_000;
const PINNED_IMAGE_PATTERN = /^[^\s@]+@sha256:[a-fA-F0-9]{64}$/;
const ENVIRONMENT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VOLUME_CACHE_PATTERN = /^volume:([A-Za-z0-9][A-Za-z0-9_.-]{0,127})$/;
const INPUT_ARCHIVE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const SCAN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SCAN_INPUT_VOLUME_PREFIX = 'drydock-scan-input-';

/** Label on the volume, stager and workers of one staged local-image scan; its value is the scan id. */
const ddScanInput = 'dd.scan-input';
/** Label naming why Drydock created a helper volume or container, so cleanup can find it. */
const ddHelper = 'dd.helper';

export interface DockerScannerRegistryAuth {
  username?: string;
  password?: string;
  email?: string;
  serveraddress?: string;
  identitytoken?: string;
  registrytoken?: string;
}

interface DockerScannerHardeningOptions {
  cacheTarget?: string;
  /** Container path for a per-worker anonymous volume used for temporary files. */
  scratchTarget?: string;
  memoryBytes?: number;
  networkMode?: string;
  pidsLimit?: number;
  tmpfsSizeBytes?: number;
}

export interface DockerScannerBackendOptions {
  client: DockerScannerClient;
  cacheDir: string;
  hardening?: DockerScannerHardeningOptions;
}

/** A file on the Drydock host that is copied into a staging volume. */
export interface ScannerInputArchive {
  /** Absolute path of the file on the host. */
  hostPath: string;
  /** Name the file gets inside the volume. */
  fileName: string;
}

/**
 * A staged volume (see `stageInput`) that a worker mounts read-only. The worker's own scratch
 * volume moves to `scratchTarget`, since `target` is no longer writable.
 */
interface DockerScannerInputVolume {
  scanId: string;
  /** Where the staged volume appears in the worker. */
  target: string;
  /** Where the worker's per-run scratch volume (its `TMPDIR`) is mounted instead. */
  scratchTarget: string;
}

export interface DockerScannerRunOptions {
  image: string;
  args: string[];
  /** `false` fails the run on a missing image instead of pulling it. */
  pullMissingImage?: boolean;
  env?: Record<string, string>;
  inputVolume?: DockerScannerInputVolume;
  timeoutMs: number;
  maxOutputBytes: number;
  auth?: DockerScannerRegistryAuth;
  signal?: AbortSignal;
}

export interface DockerScannerRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface DockerScannerStageOptions {
  /** Pinned worker image the stager container is created from; it is never started. */
  image: string;
  scanId: string;
  archive: ScannerInputArchive;
  /** Where the volume is mounted in the stager, and so where the file lands. */
  target: string;
  timeoutMs: number;
  auth?: DockerScannerRegistryAuth;
  signal?: AbortSignal;
}

export interface DockerScannerReapResult {
  containers: number;
  volumes: number;
}

export interface DockerScannerImageInfo {
  image: string;
  id?: string;
  digest: string;
  version?: string;
}

interface DockerScannerStream {
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

interface DockerScannerContainer {
  attach: (options: {
    stream: boolean;
    stdout: boolean;
    stderr: boolean;
  }) => Promise<DockerScannerStream>;
  logs: (options: {
    stdout: boolean;
    stderr: boolean;
    follow: true;
    abortSignal: AbortSignal;
  }) => Promise<DockerScannerStream>;
  putArchive: (
    file: NodeJS.ReadableStream,
    options: { path: string; abortSignal?: AbortSignal },
  ) => Promise<unknown>;
  start: () => Promise<unknown>;
  wait: () => Promise<{ StatusCode?: number }>;
  stop: (options: { t: number }) => Promise<unknown>;
  kill: () => Promise<unknown>;
  remove: (options: { force: boolean; v?: boolean }) => Promise<unknown>;
  inspect: () => Promise<{ State?: { OOMKilled?: boolean } }>;
}

interface DockerScannerClient {
  createContainer: (options: Record<string, unknown>) => Promise<DockerScannerContainer>;
  createVolume: (options: { Name: string; Labels: Record<string, string> }) => Promise<unknown>;
  getVolume: (name: string) => { remove: (options: { force: boolean }) => Promise<unknown> };
  listVolumes: (options: { filters: Record<string, string[]> }) => Promise<{
    Volumes?: Array<{
      Name: string;
      Labels?: Record<string, string> | null;
      CreatedAt?: string;
    }> | null;
  }>;
  listContainers: (options: { all: boolean; filters: Record<string, string[]> }) => Promise<
    Array<{
      Id: string;
      Created?: number;
      Labels?: Record<string, string> | null;
    }>
  >;
  getContainer: (id: string) => {
    remove: (options: { force: boolean; v: boolean }) => Promise<unknown>;
  };
  getImage: (image: string) => {
    inspect: () => Promise<{
      Id?: string;
      RepoDigests?: string[];
      Config?: { Labels?: Record<string, string> };
    }>;
  };
  modem: {
    demuxStream: (stream: DockerScannerStream, stdout: Writable, stderr: Writable) => void;
  };
  pull: (
    image: string,
    options: { authconfig?: DockerScannerRegistryAuth },
    callback: (error: Error | null, stream?: unknown) => void,
  ) => void;
}

interface ResolvedHardeningOptions {
  cacheTarget: string;
  scratchTarget?: string;
  memoryBytes: number;
  networkMode: string;
  pidsLimit: number;
  tmpfsSizeBytes: number;
}

class DockerScannerTimeoutError extends Error {}
class DockerScannerOutputLimitError extends Error {}

function assertPinnedImage(image: string): void {
  if (!PINNED_IMAGE_PATTERN.test(image)) {
    throw new Error('Scanner worker image must be pinned by sha256 digest');
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}

function formatMemoryLimit(bytes: number): string {
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes % gib === 0) {
    return `${bytes / gib} GiB`;
  }
  if (bytes % mib === 0) {
    return `${bytes / mib} MiB`;
  }
  return `${bytes} B`;
}

async function wasOomKilled(container: DockerScannerContainer): Promise<boolean> {
  try {
    const inspected = await readWithDeadline(container.inspect(), 'Inspect of scanner worker');
    return inspected.State?.OOMKilled === true;
  } catch {
    return false;
  }
}

function buildNonZeroExitMessage(
  exitCode: number,
  stderr: string,
  oomKilled: boolean,
  { memoryBytes, pidsLimit }: ResolvedHardeningOptions,
): string {
  const suffix = stderr ? `: ${stderr.trim()}` : '';
  const limit = formatMemoryLimit(memoryBytes);
  if (exitCode === 137) {
    const cause = oomKilled
      ? `was killed by the kernel for running out of memory (exit 137, OOMKilled) at the ${limit} worker limit`
      : `was killed (exit 137), most likely out of memory at the ${limit} worker limit`;
    return `Scanner worker ${cause}; raise DD_SECURITY_WORKER_MEMORY${suffix}`;
  }
  if (THREAD_LIMIT_STDERR_PATTERN.test(stderr)) {
    return `Scanner worker hit its process/thread limit of ${pidsLimit}; raise DD_SECURITY_WORKER_PIDS_LIMIT (ulimit on the drydock container does not apply to the worker)${suffix}`;
  }
  return `Scanner worker exited with status ${exitCode}${suffix}`;
}

function assertAbsoluteContainerPath(value: string, name: string): void {
  if (!value.startsWith('/') || value === '/' || value.includes('\0')) {
    throw new Error(`${name} must be a non-root absolute container path`);
  }
}

function validateCacheDirectory(cacheDir: string): void {
  if (VOLUME_CACHE_PATTERN.test(cacheDir)) {
    return;
  }
  if (
    !isAbsolute(cacheDir) ||
    cacheDir === '/' ||
    cacheDir.includes('\0') ||
    cacheDir === '/var/run/docker.sock'
  ) {
    throw new Error('cacheDir must be a safe absolute provider cache directory');
  }
}

function resolveHardeningOptions(
  hardening: DockerScannerHardeningOptions | undefined,
): ResolvedHardeningOptions {
  const resolved = {
    cacheTarget: hardening?.cacheTarget ?? DEFAULT_CACHE_TARGET,
    scratchTarget: hardening?.scratchTarget,
    memoryBytes: hardening?.memoryBytes ?? DEFAULT_MEMORY_BYTES,
    networkMode: hardening?.networkMode ?? 'none',
    pidsLimit: hardening?.pidsLimit ?? DEFAULT_PIDS_LIMIT,
    tmpfsSizeBytes: hardening?.tmpfsSizeBytes ?? DEFAULT_TMPFS_SIZE_BYTES,
  };
  assertAbsoluteContainerPath(resolved.cacheTarget, 'hardening.cacheTarget');
  if (resolved.scratchTarget !== undefined) {
    assertAbsoluteContainerPath(resolved.scratchTarget, 'hardening.scratchTarget');
    if (resolved.scratchTarget === resolved.cacheTarget) {
      throw new Error('hardening.scratchTarget must differ from hardening.cacheTarget');
    }
  }
  assertPositiveInteger(resolved.memoryBytes, 'hardening.memoryBytes');
  assertPositiveInteger(resolved.pidsLimit, 'hardening.pidsLimit');
  assertPositiveInteger(resolved.tmpfsSizeBytes, 'hardening.tmpfsSizeBytes');
  if (!resolved.networkMode.trim() || resolved.networkMode.includes('\0')) {
    throw new Error('hardening.networkMode must be a non-empty Docker network mode');
  }
  return resolved;
}

function validateRegistryAuth(
  auth: DockerScannerRegistryAuth | undefined,
): DockerScannerRegistryAuth | undefined {
  if (auth === undefined) {
    return undefined;
  }
  const allowedKeys = [
    'username',
    'password',
    'email',
    'serveraddress',
    'identitytoken',
    'registrytoken',
  ] as const;
  const normalized: DockerScannerRegistryAuth = {};
  for (const key of allowedKeys) {
    const value = auth[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new Error(`Registry auth ${key} must be a string without null bytes`);
    }
    normalized[key] = value;
  }
  return normalized;
}

function validateRunOptions(options: DockerScannerRunOptions): void {
  assertPinnedImage(options.image);
  if (
    !Array.isArray(options.args) ||
    options.args.length === 0 ||
    options.args.length > MAX_ARGUMENTS
  ) {
    throw new Error(`args must contain between 1 and ${MAX_ARGUMENTS} entries`);
  }
  for (const argument of options.args) {
    if (
      typeof argument !== 'string' ||
      argument.includes('\0') ||
      Buffer.byteLength(argument, 'utf8') > MAX_ARGUMENT_BYTES
    ) {
      throw new Error('args entries must be bounded strings without null bytes');
    }
  }
  const environmentEntries = Object.entries(options.env ?? {});
  if (environmentEntries.length > MAX_ENVIRONMENT_ENTRIES) {
    throw new Error(`env must contain at most ${MAX_ENVIRONMENT_ENTRIES} entries`);
  }
  for (const [name, value] of environmentEntries) {
    if (!ENVIRONMENT_NAME_PATTERN.test(name)) {
      throw new Error(`Invalid environment variable name: ${name}`);
    }
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new Error(`Invalid environment variable value for ${name}`);
    }
  }
  assertPositiveInteger(options.timeoutMs, 'timeoutMs');
  assertPositiveInteger(options.maxOutputBytes, 'maxOutputBytes');
  validateRegistryAuth(options.auth);
  if (options.inputVolume !== undefined) {
    const { scanId, target, scratchTarget } = options.inputVolume;
    assertScanId(scanId);
    assertAbsoluteContainerPath(target, 'inputVolume.target');
    assertAbsoluteContainerPath(scratchTarget, 'inputVolume.scratchTarget');
    if (target === scratchTarget) {
      throw new Error('inputVolume.scratchTarget must differ from inputVolume.target');
    }
  }
}

function assertScanId(scanId: string): void {
  if (!SCAN_ID_PATTERN.test(scanId)) {
    throw new Error('scanId must be a plain identifier');
  }
}

function validateInputArchive(inputArchive: ScannerInputArchive): void {
  const { hostPath, fileName } = inputArchive;
  if (!isAbsolute(hostPath) || hostPath.includes('\0')) {
    throw new Error('archive.hostPath must be an absolute path without null bytes');
  }
  if (!INPUT_ARCHIVE_NAME_PATTERN.test(fileName)) {
    throw new Error('archive.fileName must be a plain file name');
  }
}

function scanInputVolumeName(scanId: string): string {
  return `${SCAN_INPUT_VOLUME_PREFIX}${scanId}`;
}

async function ignoreNotFound(operation: Promise<unknown>): Promise<void> {
  try {
    await operation;
  } catch (error: unknown) {
    if ((error as { statusCode?: unknown } | undefined)?.statusCode !== 404) {
      throw error;
    }
  }
}

/**
 * Copies the archive into the stager's volume. Aborting `signal` destroys the tar read stream
 * over the host file and cancels the upload, so a copy that lost the race to a timeout or a
 * cancelled scan stops holding the file open.
 */
async function copyInputArchive(
  container: DockerScannerContainer,
  inputArchive: ScannerInputArchive,
  target: string,
  signal: AbortSignal,
): Promise<void> {
  let tarStream: ReturnType<typeof createSingleFileTar> | undefined;
  const destroyOnAbort = () => tarStream?.destroy();
  signal.addEventListener('abort', destroyOnAbort, { once: true });
  try {
    const { size } = await fs.promises.stat(inputArchive.hostPath);
    tarStream = createSingleFileTar(inputArchive.hostPath, inputArchive.fileName, size);
    await container.putArchive(tarStream, { path: target, abortSignal: signal });
  } catch (error: unknown) {
    tarStream?.destroy();
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not copy the exported image into the scanner worker (${reason}). The copy uses PUT /containers/{id}/archive, which a Docker socket proxy in front of the scanner Docker API must allow, and it needs free space for the image under Docker's data root.`,
    );
  } finally {
    signal.removeEventListener('abort', destroyOnAbort);
  }
}

function bytesToTmpfsMegabytes(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / (1024 * 1024)));
}

/** A staged scan-input volume mounted into a container: read-only in a worker, writable in the stager. */
interface InputMount {
  scanId: string;
  target: string;
  readOnly: boolean;
  /** Labels the container so a leftover can be found by its scan. */
  helper: string;
}

function buildContainerConfiguration(
  options: Pick<DockerScannerRunOptions, 'image' | 'args' | 'env'>,
  cacheDir: string,
  hardening: ResolvedHardeningOptions,
  inputMount?: InputMount,
): Record<string, unknown> {
  const volumeMatch = cacheDir.match(VOLUME_CACHE_PATTERN);
  return {
    Image: options.image,
    Cmd: [...options.args],
    Labels: {
      [ddWatch]: 'false',
      [ddScanWorker]: 'true',
      ...(inputMount ? { [ddScanInput]: inputMount.scanId, [ddHelper]: inputMount.helper } : {}),
    },
    Env: Object.entries(options.env ?? {}).map(([name, value]) => `${name}=${value}`),
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    OpenStdin: false,
    HostConfig: {
      AutoRemove: false,
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      PidsLimit: hardening.pidsLimit,
      Memory: hardening.memoryBytes,
      NetworkMode: hardening.networkMode,
      Tmpfs: {
        '/tmp': `rw,noexec,nosuid,nodev,size=${bytesToTmpfsMegabytes(hardening.tmpfsSizeBytes)}m`,
      },
      Mounts: [
        {
          Type: volumeMatch ? 'volume' : 'bind',
          Source: volumeMatch?.[1] || cacheDir,
          Target: hardening.cacheTarget,
          ReadOnly: false,
        },
        // No Source: Docker creates an anonymous, disk-backed volume per worker. It is removed with
        // the container (remove with v: true), so interrupted scans cannot leave temp data behind.
        ...(hardening.scratchTarget
          ? [{ Type: 'volume', Target: hardening.scratchTarget, ReadOnly: false }]
          : []),
        ...(inputMount
          ? [
              {
                Type: 'volume',
                Source: scanInputVolumeName(inputMount.scanId),
                Target: inputMount.target,
                ReadOnly: inputMount.readOnly,
              },
            ]
          : []),
      ],
    },
  };
}

function createStreamCompletion(stream: DockerScannerStream): {
  done: Promise<void>;
  failed: Promise<never>;
  hasEnded: () => boolean;
} {
  let ended = false;
  let resolveDone!: () => void;
  let rejectFailed!: (error: Error) => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const failed = new Promise<never>((_resolve, reject) => {
    rejectFailed = reject;
  });
  if (typeof stream.once !== 'function') {
    resolveDone?.();
    return { done, failed, hasEnded: () => false };
  }
  const markEnded = () => {
    ended = true;
    resolveDone?.();
  };
  stream.once('end', markEnded);
  stream.once('close', markEnded);
  stream.once('error', (error: unknown) =>
    rejectFailed?.(error instanceof Error ? error : new Error(String(error))),
  );
  return { done, failed, hasEnded: () => ended };
}

function createOutputCollectors(maxOutputBytes: number): {
  stdout: Writable;
  stderr: Writable;
  stdoutText: () => string;
  stderrText: () => string;
  overflowError: () => DockerScannerOutputLimitError | undefined;
  overflow: Promise<never>;
} {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let totalBytes = 0;
  let rejectOverflow: (error: Error) => void;
  let overflowed = false;
  let outputLimitError: DockerScannerOutputLimitError | undefined;
  const overflow = new Promise<never>((_resolve, reject) => {
    rejectOverflow = reject;
  });

  const createCollector = (chunks: Buffer[]) =>
    new Writable({
      decodeStrings: false,
      write(chunk: Buffer | string, _encoding, callback) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remainingBytes = Math.max(0, maxOutputBytes - totalBytes);
        if (remainingBytes > 0) {
          chunks.push(buffer.subarray(0, remainingBytes));
          totalBytes += Math.min(buffer.length, remainingBytes);
        }
        if (buffer.length > remainingBytes && !overflowed) {
          overflowed = true;
          outputLimitError = new DockerScannerOutputLimitError(
            `Scanner worker output exceeded ${maxOutputBytes} bytes`,
          );
          rejectOverflow?.(outputLimitError);
        }
        callback();
      },
    });

  return {
    stdout: createCollector(stdoutChunks),
    stderr: createCollector(stderrChunks),
    stdoutText: () => Buffer.concat(stdoutChunks).toString('utf8'),
    stderrText: () => Buffer.concat(stderrChunks).toString('utf8'),
    overflowError: () => outputLimitError,
    overflow,
  };
}

// A worker can exit cleanly and close attach before the separate wait response arrives, so the
// stream ending first is not proof of truncation. Complete output parses as one JSON document or
// as one JSON document per line; a cut-off report does not.
function isCompleteJsonOutput(output: string): boolean {
  const trimmed = output.trim();
  if (trimmed === '') {
    return false;
  }
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return trimmed.split('\n').every((line) => {
      try {
        JSON.parse(line);
        return true;
      } catch {
        return false;
      }
    });
  }
}

async function readWorkerLogs(
  client: DockerScannerClient,
  container: DockerScannerContainer,
  maxOutputBytes: number,
  signal: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  // Dockerode buffers the whole response for follow:false. The worker has already
  // exited, so follow:true streams the saved logs and ends at EOF.
  const source = await container.logs({
    stdout: true,
    stderr: true,
    follow: true,
    abortSignal: signal,
  });
  const completion = createStreamCompletion(source);
  const collectors = createOutputCollectors(maxOutputBytes);
  void completion.failed.catch(() => undefined);
  void collectors.overflow.catch(() => undefined);
  client.modem.demuxStream(source, collectors.stdout, collectors.stderr);
  // overflow rejects the race, so a completed race means the output stayed within the cap.
  await Promise.race([completion.done, collectors.overflow, completion.failed]);
  return { stdout: collectors.stdoutText(), stderr: collectors.stderrText() };
}

/**
 * A clean-up request that never answers must not keep a scan, and with it a scan slot, waiting.
 * What it leaves behind is removed by the reaper.
 */
function limitCleanup(request: Promise<unknown>, what: string): Promise<unknown> {
  return readWithDeadline(request, what, CLEANUP_TIMEOUT_MS);
}

function removeWorker(container: DockerScannerContainer): Promise<unknown> {
  return limitCleanup(container.remove({ force: true, v: true }), 'Removal of a scanner worker');
}

async function terminateWorker(container: DockerScannerContainer): Promise<void> {
  try {
    await limitCleanup(container.stop({ t: 0 }), 'Stop of a scanner worker');
  } catch {
    try {
      await limitCleanup(container.kill(), 'Kill of a scanner worker');
    } catch {
      // Removal below is the final cleanup attempt.
    }
  }
}

function waitForTimeout(
  timeoutMs: number,
  reportedTimeoutMs: number = timeoutMs,
): {
  promise: Promise<never>;
  clear: () => void;
} {
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new DockerScannerTimeoutError(`Scanner worker timed out after ${reportedTimeoutMs}ms`),
        ),
      timeoutMs,
    );
  });
  return {
    promise,
    clear: () => clearTimeout(timer),
  };
}

function waitForAbort(signal: AbortSignal | undefined): {
  promise: Promise<never>;
  clear: () => void;
  isAbort: (error: unknown) => boolean;
} {
  let abortError: Error | undefined;
  let handleAbort: (() => void) | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    if (!signal) {
      return;
    }
    handleAbort = () => {
      abortError ??= getAbortReason(signal, 'Scanner worker aborted');
      reject(abortError);
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    if (signal.aborted) {
      handleAbort();
    }
  });
  void promise.catch(() => undefined);
  return {
    promise,
    clear: () => {
      if (handleAbort) {
        signal?.removeEventListener('abort', handleAbort);
      }
    },
    isAbort: (error) => abortError !== undefined && error === abortError,
  };
}

function parseDigest(image: string): string {
  return image.slice(image.lastIndexOf('@') + 1);
}

export function createDockerScannerBackend(options: DockerScannerBackendOptions) {
  if (!options?.client) {
    throw new Error('Docker scanner backend requires a client');
  }
  validateCacheDirectory(options.cacheDir);
  const hardening = resolveHardeningOptions(options.hardening);
  const pullsInFlight = new Map<string, Promise<void>>();

  async function pullImage(
    image: string,
    auth?: DockerScannerRegistryAuth,
    timeoutMs = DEFAULT_PULL_TIMEOUT_MS,
  ): Promise<void> {
    assertPinnedImage(image);
    assertPositiveInteger(timeoutMs, 'timeoutMs');
    const normalizedAuth = validateRegistryAuth(auth);
    const existingPull = pullsInFlight.get(image);
    if (existingPull) {
      return existingPull;
    }

    let pullStream: PullStream | undefined;
    let timedOut = false;
    const rawPull = new Promise<void>((resolve, reject) => {
      options.client.pull(
        image,
        { ...(normalizedAuth ? { authconfig: normalizedAuth } : {}) },
        (error, stream) => {
          if (error) {
            reject(error);
            return;
          }
          if (!stream) {
            reject(new Error('Docker image pull returned no progress stream'));
            return;
          }
          pullStream = stream as PullStream;
          if (timedOut) {
            destroyPullStream(pullStream);
            return;
          }
          readPullStream(pullStream).then(resolve, reject);
        },
      );
    });
    const timeout = waitForTimeout(timeoutMs);
    const pullPromise = Promise.race([rawPull, timeout.promise])
      .catch((error: unknown) => {
        // The reader destroys its own failures, so this is for the timeout.
        timedOut = true;
        destroyPullStream(pullStream);
        throw error;
      })
      .finally(() => {
        timeout.clear();
        pullsInFlight.delete(image);
      });
    pullsInFlight.set(image, pullPromise);
    return pullPromise;
  }

  async function ensureImage(
    image: string,
    auth: DockerScannerRegistryAuth | undefined,
    timeoutMs: number,
    pullMissingImage = true,
  ): Promise<void> {
    try {
      // Only a missing image is pulled. A stalled inspect rejects as a 504.
      await readWithDeadline(
        options.client.getImage(image).inspect(),
        `Inspect of image ${image}`,
        // The caller gives up after timeoutMs, so a later 404 must not start a pull.
        Math.min(DOCKER_READ_TIMEOUT_MS, timeoutMs),
      );
    } catch (error: unknown) {
      if ((error as { statusCode?: unknown })?.statusCode !== 404 || !pullMissingImage) {
        throw error;
      }
      await pullImage(image, auth, timeoutMs);
    }
  }

  async function run(runOptions: DockerScannerRunOptions): Promise<DockerScannerRunResult> {
    validateRunOptions(runOptions);
    if (runOptions.inputVolume && !hardening.scratchTarget) {
      throw new Error(
        'Scanning a locally built image in a scanner worker needs a scratch volume next to the exported image, and this worker has none. Run the scanner as a local command instead (set DD_SECURITY_<PROVIDER>_COMMAND), or push the image to a registry.',
      );
    }
    if (runOptions.signal?.aborted) {
      throw getAbortReason(runOptions.signal, 'Scanner worker aborted');
    }
    const startedAt = Date.now();
    const preparationTimeout = waitForTimeout(runOptions.timeoutMs);
    const cancellation = waitForAbort(runOptions.signal);
    try {
      await Promise.race([
        ensureImage(
          runOptions.image,
          runOptions.auth,
          runOptions.timeoutMs,
          runOptions.pullMissingImage,
        ),
        preparationTimeout.promise,
        cancellation.promise,
      ]);
    } catch (error: unknown) {
      cancellation.clear();
      throw error;
    } finally {
      preparationTimeout.clear();
    }
    const remainingTimeoutMs = runOptions.timeoutMs - (Date.now() - startedAt);
    if (remainingTimeoutMs <= 0) {
      cancellation.clear();
      throw new DockerScannerTimeoutError(
        `Scanner worker timed out after ${runOptions.timeoutMs}ms`,
      );
    }

    const timeout = waitForTimeout(remainingTimeoutMs, runOptions.timeoutMs);
    let container: DockerScannerContainer | undefined;
    let createContainerPromise: Promise<DockerScannerContainer> | undefined;
    try {
      createContainerPromise = options.client.createContainer(
        buildContainerConfiguration(
          runOptions,
          options.cacheDir,
          runOptions.inputVolume
            ? { ...hardening, scratchTarget: runOptions.inputVolume.scratchTarget }
            : hardening,
          runOptions.inputVolume && {
            scanId: runOptions.inputVolume.scanId,
            target: runOptions.inputVolume.target,
            readOnly: true,
            helper: 'scan-input-worker',
          },
        ),
      );
      container = await Promise.race([
        createContainerPromise,
        timeout.promise,
        cancellation.promise,
      ]);
      const stream = await Promise.race([
        container.attach({ stream: true, stdout: true, stderr: true }),
        timeout.promise,
        cancellation.promise,
      ]);
      const streamCompletion = createStreamCompletion(stream);
      const collectors = createOutputCollectors(runOptions.maxOutputBytes);
      // Attach handlers before demux/start so an early stream or output failure cannot
      // become an unhandled rejection if container startup fails first. Promise.race
      // below still observes the original rejected promises during normal execution.
      void streamCompletion.failed.catch(() => undefined);
      void collectors.overflow.catch(() => undefined);
      options.client.modem.demuxStream(stream, collectors.stdout, collectors.stderr);
      await Promise.race([
        container.start(),
        timeout.promise,
        collectors.overflow,
        streamCompletion.failed,
        cancellation.promise,
      ]);

      const waitResult: { StatusCode?: number } = await Promise.race([
        container.wait(),
        timeout.promise,
        collectors.overflow,
        streamCompletion.failed,
        cancellation.promise,
      ]);
      const streamClosedBeforeExit = streamCompletion.hasEnded();
      await Promise.race([
        streamCompletion.done,
        collectors.overflow,
        streamCompletion.failed,
        timeout.promise,
        cancellation.promise,
      ]);
      const outputLimitError = collectors.overflowError();
      if (outputLimitError) {
        throw outputLimitError;
      }

      const exitCode = waitResult.StatusCode;
      if (!Number.isInteger(exitCode)) {
        throw new Error('Scanner worker returned an invalid exit status');
      }
      let stdout: string;
      let stderr: string;
      const logsRequest = new AbortController();
      // The attach stream can be cut mid-scan by a proxy in front of the Docker API while the
      // container keeps running, so the logs are the authoritative copy of the output.
      try {
        ({ stdout, stderr } = await Promise.race([
          readWorkerLogs(options.client, container, runOptions.maxOutputBytes, logsRequest.signal),
          timeout.promise,
          cancellation.promise,
        ]));
        // Some log drivers, such as Synology's, end a line every 16 KiB, which breaks JSON strings.
        const attached = collectors.stdoutText();
        if (
          stdout !== attached &&
          !isCompleteJsonOutput(stdout) &&
          isCompleteJsonOutput(attached)
        ) {
          stdout = attached;
        }
      } catch (logsError: unknown) {
        if (
          logsError instanceof DockerScannerOutputLimitError ||
          logsError instanceof DockerScannerTimeoutError ||
          cancellation.isAbort(logsError)
        ) {
          throw logsError;
        }
        stdout = collectors.stdoutText();
        stderr = collectors.stderrText();
        if (streamClosedBeforeExit && exitCode === 0 && !isCompleteJsonOutput(stdout)) {
          throw new Error(
            'Scanner worker attach stream closed before the scanner exited and its logs could not be read; a socket proxy in front of the Docker API may have cut the connection',
          );
        }
      } finally {
        logsRequest.abort();
      }
      if (exitCode !== 0) {
        // Inspect before the finally block removes the container, so OOMKilled is still readable.
        const oomKilled = exitCode === 137 && (await wasOomKilled(container));
        throw new Error(buildNonZeroExitMessage(exitCode, stderr, oomKilled, hardening));
      }
      return { exitCode, stdout, stderr } as DockerScannerRunResult;
    } catch (error: unknown) {
      const aborted = cancellation.isAbort(error);
      if (
        (error instanceof DockerScannerTimeoutError || aborted) &&
        createContainerPromise &&
        !container
      ) {
        void createContainerPromise
          .then((lateContainer) => lateContainer.remove({ force: true, v: true }))
          .catch(() => undefined);
      }
      if (
        container &&
        (error instanceof DockerScannerTimeoutError ||
          error instanceof DockerScannerOutputLimitError ||
          aborted)
      ) {
        await terminateWorker(container);
      }
      throw error;
    } finally {
      timeout.clear();
      cancellation.clear();
      if (container) {
        try {
          await removeWorker(container);
        } catch {
          // Best-effort cleanup must not hide the scanner result or primary failure.
        }
      }
    }
  }

  /**
   * Removes a scan's input volume. Containers that still mount it (workers, a stager) are
   * force-removed first, because Docker refuses to remove a volume something still uses.
   */
  async function removeInput(scanId: string): Promise<void> {
    assertScanId(scanId);
    const volumeName = scanInputVolumeName(scanId);
    const users = await readWithDeadline(
      options.client.listContainers({ all: true, filters: { volume: [volumeName] } }),
      'Container listing',
    );
    await Promise.all(
      users.map(({ Id }) =>
        ignoreNotFound(
          limitCleanup(
            options.client.getContainer(Id).remove({ force: true, v: true }),
            'Removal of a scanner worker',
          ),
        ),
      ),
    );
    await removeVolume(volumeName, true);
  }

  async function removeVolume(name: string, force: boolean): Promise<void> {
    await ignoreNotFound(
      limitCleanup(
        options.client.getVolume(name).remove({ force }),
        'Removal of a scan-input volume',
      ),
    );
  }

  /**
   * Puts one archive into a new labelled volume, through a stager container that is created
   * from the worker image with the worker's hardening and never started. Workers then mount the
   * volume read-only, so a scan uploads the image once however many workers read it. The
   * volume is left in place on success and removed with `removeInput`; on failure, timeout or
   * cancellation it is removed here.
   */
  async function stageInput(stageOptions: DockerScannerStageOptions): Promise<void> {
    assertPinnedImage(stageOptions.image);
    assertScanId(stageOptions.scanId);
    assertAbsoluteContainerPath(stageOptions.target, 'target');
    assertPositiveInteger(stageOptions.timeoutMs, 'timeoutMs');
    validateInputArchive(stageOptions.archive);
    const { scanId, signal } = stageOptions;
    if (signal?.aborted) {
      throw getAbortReason(signal, 'Scanner worker aborted');
    }
    const timeout = waitForTimeout(stageOptions.timeoutMs);
    const cancellation = waitForAbort(signal);
    const copyCancellation = new AbortController();
    let container: DockerScannerContainer | undefined;
    let createContainerPromise: Promise<DockerScannerContainer> | undefined;
    let staged = false;
    try {
      await Promise.race([
        ensureImage(stageOptions.image, stageOptions.auth, stageOptions.timeoutMs),
        timeout.promise,
        cancellation.promise,
      ]);
      await Promise.race([
        options.client.createVolume({
          Name: scanInputVolumeName(scanId),
          Labels: { [ddScanInput]: scanId, [ddHelper]: 'scan-input' },
        }),
        timeout.promise,
        cancellation.promise,
      ]);
      createContainerPromise = options.client.createContainer(
        buildContainerConfiguration(
          { image: stageOptions.image, args: ['stage-input'] },
          options.cacheDir,
          { ...hardening, scratchTarget: undefined },
          { scanId, target: stageOptions.target, readOnly: false, helper: 'scan-input-stager' },
        ),
      );
      container = await Promise.race([
        createContainerPromise,
        timeout.promise,
        cancellation.promise,
      ]);
      await Promise.race([
        copyInputArchive(
          container,
          stageOptions.archive,
          stageOptions.target,
          copyCancellation.signal,
        ),
        timeout.promise,
        cancellation.promise,
      ]);
      staged = true;
    } catch (error: unknown) {
      copyCancellation.abort();
      if (createContainerPromise && !container) {
        void createContainerPromise
          .then((lateContainer) => lateContainer.remove({ force: true, v: true }))
          .then(() => removeInput(scanId))
          .catch(() => undefined);
      }
      throw error;
    } finally {
      timeout.clear();
      cancellation.clear();
      try {
        if (container) {
          await removeWorker(container);
        }
        if (!staged) {
          await removeInput(scanId);
        }
      } catch {
        // Best-effort cleanup must not hide the primary failure; the reaper picks up leftovers.
      }
    }
  }

  /**
   * Removes what a crash or a killed Drydock left behind, once it is older than `olderThanMs`:
   * scanner containers (every worker and stager carries `dd.scan-worker`, including the ones
   * that scan by image reference and so have no `dd.scan-input`) with their anonymous volumes,
   * then `dd.scan-input` volumes. Anything unlabelled or younger is left alone, and one failed
   * removal does not stop the rest.
   *
   * Nothing is taken from a running worker: it may belong to another Drydock on the same engine
   * whose timeouts are longer than this one's. Docker refuses to remove a running container
   * without force, and a volume a container still mounts; both wait for a later pass.
   */
  async function reapStaleInputs(
    olderThanMs: number,
    now: number = Date.now(),
  ): Promise<DockerScannerReapResult> {
    assertPositiveInteger(olderThanMs, 'olderThanMs');
    const cutoff = now - olderThanMs;
    const result = { containers: 0, volumes: 0 };
    const containers = await options.client.listContainers({
      all: true,
      filters: { label: [`${ddScanWorker}=true`] },
    });
    for (const { Id, Created, Labels } of containers) {
      if (
        Labels?.[ddScanWorker] !== 'true' ||
        typeof Created !== 'number' ||
        Created * 1000 >= cutoff
      ) {
        continue;
      }
      try {
        await ignoreNotFound(
          limitCleanup(
            options.client.getContainer(Id).remove({ force: false, v: true }),
            'Removal of a scanner worker',
          ),
        );
        result.containers += 1;
      } catch {
        // Left for the next pass.
      }
    }
    const { Volumes } = await options.client.listVolumes({ filters: { label: [ddScanInput] } });
    for (const { Name, Labels, CreatedAt } of Volumes ?? []) {
      const scanId = Labels?.[ddScanInput];
      const created = Date.parse(CreatedAt ?? '');
      if (!scanId || Name !== scanInputVolumeName(scanId) || !(created < cutoff)) {
        continue;
      }
      try {
        await removeVolume(Name, false);
        result.volumes += 1;
      } catch {
        // Left for the next pass.
      }
    }
    return result;
  }

  async function inspectImage(image: string): Promise<DockerScannerImageInfo> {
    assertPinnedImage(image);
    const inspected = await readWithDeadline(
      options.client.getImage(image).inspect(),
      `Inspect of image ${image}`,
    );
    const version = inspected.Config?.Labels?.['org.opencontainers.image.version'];
    return {
      image,
      ...(typeof inspected.Id === 'string' && inspected.Id ? { id: inspected.Id } : {}),
      digest: parseDigest(image),
      ...(typeof version === 'string' && version ? { version } : {}),
    };
  }

  return { pullImage, run, inspectImage, stageInput, removeInput, reapStaleInputs };
}
