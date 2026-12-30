import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Duplex, Readable } from 'node:stream';
import { sanitizeLogParam } from '../log/sanitize.js';
import { getSelfContainerIdentifier } from '../triggers/providers/dockercompose/ComposePathBindMounts.js';
import { getErrorMessage } from '../util/error.js';
import { VolumeBrowserError } from './errors.js';
import { VOLUME_ROOT } from './path.js';

export const HELPER_LABEL = 'dd.helper';
export const HELPER_LABEL_VALUE = 'volume-browser';
const HELPER_RUN_LABEL = 'dd.helper.run';

/**
 * Root, so the one capability the helper keeps (DAC_READ_SEARCH, see
 * buildCreateOptions) applies: Docker only grants capabilities to a root
 * process. Without it, owner-only data (a 0700 database directory) is
 * unreadable, and browsing app data is the point.
 */
const HELPER_USER = '0:0';

const HELPER_MEMORY_BYTES = 128 * 1024 * 1024;
const HELPER_PIDS_LIMIT = 64;
const HELPER_LIFETIME_MARGIN_SECONDS = 30;
const MAX_EXEC_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 2048;

const FRAME_STDOUT = 1;
const FRAME_STDERR = 2;
const FRAME_HEADER_BYTES = 8;

interface SelfInspect {
  Id?: string;
  Name?: string;
  Image?: string;
  Config?: { Hostname?: string; Image?: string };
  HostConfig?: { UTSMode?: string };
}

interface HelperContainerSummary {
  Id: string;
  /** The immutable id of the image the container runs, `sha256:...`. */
  ImageID?: string;
  Names?: string[];
  Labels?: Record<string, string>;
}

interface HelperExec {
  /** The hijacked exec connection: Docker's multiplexed output out, stdin in. */
  start(options: { hijack: boolean; stdin: boolean }): Promise<Duplex>;
}

interface HelperContainer {
  start(): Promise<unknown>;
  exec(options: Record<string, unknown>): Promise<HelperExec>;
  getArchive(options: { path: string }): Promise<Readable>;
  remove(options: { force: boolean }): Promise<unknown>;
}

/** The slice of dockerode the volume browser uses. */
export interface HelperDockerApi {
  getVolume(name: string): { inspect(): Promise<unknown> };
  getContainer(id: string): {
    inspect(): Promise<SelfInspect>;
    remove(options: { force: boolean }): Promise<unknown>;
  };
  getImage(id: string): { inspect(): Promise<unknown> };
  createContainer(options: Record<string, unknown>): Promise<HelperContainer>;
  listContainers(options?: Record<string, unknown>): Promise<HelperContainerSummary[]>;
}

export interface HelperLease {
  container: HelperContainer;
  /** Aborts with a 504 `VolumeBrowserError` when the request timeout passes. */
  signal: AbortSignal;
  /** Force-removes the helper. Safe to call more than once. */
  release(): Promise<void>;
}

interface HelperLogger {
  info(message: string): void;
  warn(message: string): void;
  debug?(message: string): void;
}

/** The shape of the run id `openHelper` gives each helper (a v4 UUID). */
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Run ids of helpers a request in this process still owns; the reaper leaves them alone. */
const activeRuns = new Set<string>();

/**
 * Reject when `signal` aborts, whichever settles first. The underlying promise
 * is not cancelled; its late result is dropped.
 * @param promise - the work to wait on
 * @param signal - the lease signal
 */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => undefined);
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Drydock's own container on this daemon, found with a single inspect and never
 * by listing the daemon's containers. Drydock's own id from the mount table
 * wins: it is right whatever the hostname is set to, and a daemon that doesn't
 * hold it isn't Drydock's. Only without that id (not in a container, or a
 * runtime with no such mount) is the hostname inspected, and the container has
 * to report that hostname back.
 */
async function inspectSelf(dockerApi: HelperDockerApi): Promise<SelfInspect | undefined> {
  const ownId = readOwnContainerId();
  if (ownId) {
    try {
      const inspected = await dockerApi.getContainer(ownId).inspect();
      return inspected.Id === ownId ? inspected : undefined;
    } catch {
      // Not a container on this daemon: a watcher for a different host.
      return undefined;
    }
  }
  const identifier = getSelfContainerIdentifier();
  if (!identifier) {
    return undefined;
  }
  // Stryker disable BlockStatement,OptionalChaining: a missing Config throws a TypeError that the catch turns into undefined, and an empty catch falls off the end as undefined, so neither changes the result
  try {
    const inspected = await dockerApi.getContainer(identifier).inspect();
    return inspected.Config?.Hostname === identifier ? inspected : undefined;
  } catch {
    // Not a container name or id on this daemon, or Drydock outside Docker.
    return undefined;
  }
  // Stryker restore BlockStatement,OptionalChaining
}

const NOT_CONTAINERIZED_MESSAGE =
  "Volume browsing reuses Drydock's own image for its helper, and Drydock's container could not be found on this watcher's Docker host";

/** An immutable image id. A name or tag can be repointed; an id cannot. */
const IMAGE_ID_PATTERN = /^sha256:[a-f0-9]{64}$/;

/**
 * The container id in the bind mount Docker (and Podman) put at /etc/hostname,
 * whose source path runs through the container's own directory.
 */
const OWN_CONTAINER_ID_PATTERN = /\/([a-f0-9]{64})\/(?:userdata\/)?hostname \/etc\/hostname /;

/**
 * Drydock's own full container id, read from the kernel's mount table rather
 * than from the hostname, which any container on a daemon can be given.
 * Undefined when Drydock isn't in a container or the table has no such mount.
 */
export function readOwnContainerId(): string | undefined {
  // Stryker disable BlockStatement,OptionalChaining: no match makes `[1]` throw a TypeError that the catch turns into undefined, and an empty catch falls off the end as undefined, so neither changes the result
  try {
    return OWN_CONTAINER_ID_PATTERN.exec(readFileSync('/proc/self/mountinfo', 'utf8'))?.[1];
  } catch {
    return undefined;
  }
  // Stryker restore BlockStatement,OptionalChaining
}

/**
 * Prove a daemon reached over TCP or SSH is the one Drydock runs on. A
 * container id is random and assigned by the daemon, so a workload on a
 * different daemon cannot have Drydock's, unlike its hostname.
 * @param dockerApi - the watcher's Docker client
 */
export async function assertControllerOnDaemon(dockerApi: HelperDockerApi): Promise<void> {
  const ownId = readOwnContainerId();
  let present = false;
  if (ownId) {
    try {
      present = (await dockerApi.getContainer(ownId).inspect()).Id === ownId;
    } catch {
      // Not a container on this daemon.
    }
  }
  if (!present) {
    throw new VolumeBrowserError(501, NOT_CONTAINERIZED_MESSAGE, 'not-containerized');
  }
}

/**
 * The image the helper runs: the one Drydock itself runs from, read off its
 * own container on this watcher's Docker host as an immutable image id. There
 * is no fallback to the container's configured image name, which can be a tag
 * that has since moved. The id has to exist on the daemon, so nothing is pulled.
 * @param dockerApi - the watcher's Docker client
 */
export async function resolveHelperImage(dockerApi: HelperDockerApi): Promise<string> {
  const image = (await inspectSelf(dockerApi))?.Image;
  if (typeof image !== 'string' || !IMAGE_ID_PATTERN.test(image)) {
    throw new VolumeBrowserError(501, NOT_CONTAINERIZED_MESSAGE, 'not-containerized');
  }
  try {
    await dockerApi.getImage(image).inspect();
  } catch {
    throw new VolumeBrowserError(501, NOT_CONTAINERIZED_MESSAGE, 'not-containerized');
  }
  return image;
}

/** What list and download get: read and traverse any owner's files, write nothing. */
const READ_CAPABILITIES = ['DAC_READ_SEARCH'];
/** What an upload adds so the write and the ownership of the new file are not refused. */
const WRITE_CAPABILITIES = [...READ_CAPABILITIES, 'DAC_OVERRIDE', 'CHOWN'];

function buildCreateOptions(
  image: string,
  volume: string,
  runId: string,
  lifetimeSeconds: number,
  writable: boolean,
): Record<string, unknown> {
  return {
    Image: image,
    Entrypoint: ['sleep'],
    Cmd: [String(lifetimeSeconds)],
    User: HELPER_USER,
    WorkingDir: '/',
    NetworkDisabled: true,
    Healthcheck: { Test: ['NONE'] },
    Labels: {
      [HELPER_LABEL]: HELPER_LABEL_VALUE,
      [HELPER_RUN_LABEL]: runId,
      // The helper runs Drydock's own image; without this the watcher would
      // register it as a second Drydock and start checking it for updates.
      'dd.watch': 'false',
    },
    HostConfig: {
      Mounts: [
        {
          Type: 'volume',
          Source: volume,
          Target: VOLUME_ROOT,
          // Read-write for an upload only. Every other flag below is the same.
          ReadOnly: !writable,
          VolumeOptions: { NoCopy: true },
        },
      ],
      ReadonlyRootfs: true,
      NetworkMode: 'none',
      CapDrop: ['ALL'],
      // List and download read and traverse any owner's files and add no write
      // capability, and the volume is mounted read-only besides.
      CapAdd: writable ? WRITE_CAPABILITIES : READ_CAPABILITIES,
      SecurityOpt: ['no-new-privileges'],
      Memory: HELPER_MEMORY_BYTES,
      MemorySwap: HELPER_MEMORY_BYTES,
      PidsLimit: HELPER_PIDS_LIMIT,
      AutoRemove: true,
      Privileged: false,
    },
  };
}

async function removeQuietly(container: HelperContainer): Promise<void> {
  try {
    await container.remove({ force: true });
  } catch {
    // Already gone (AutoRemove, or a double release).
  }
}

/**
 * Start a helper container with the volume mounted at `/v`, read-only unless
 * `options.writable` asks for the read-write mount an upload needs.
 *
 * Everything is bounded by `timeoutMs`: creating the helper, every exec and
 * the archive stream all race the lease signal. The helper's own command
 * outlives the timeout by a margin and then exits, and `AutoRemove` takes it
 * away. The caller releases the lease in a `finally`; startup also reaps
 * whatever a crash left behind.
 * @param dockerApi - the watcher's Docker client
 * @param volume - the volume name, already confirmed to exist
 * @param timeoutMs - the hard limit for the whole request
 * @param options - `writable` mounts the volume read-write and adds the write capabilities
 */
export async function openHelper(
  dockerApi: HelperDockerApi,
  volume: string,
  timeoutMs: number,
  options: { writable?: boolean } = {},
): Promise<HelperLease> {
  const runId = randomUUID();
  activeRuns.add(runId);
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new VolumeBrowserError(504, 'The volume browser request timed out', 'timeout'),
      ),
    timeoutMs,
  );

  let creation: Promise<HelperContainer> | undefined;
  let created: HelperContainer | undefined;
  let released = false;
  const release = async (): Promise<void> => {
    if (released) {
      return;
    }
    released = true;
    clearTimeout(timer);
    if (created) {
      await removeQuietly(created);
    } else if (creation) {
      // A create that has not answered yet: clean up behind it when it does,
      // without holding this request open.
      void creation.then(removeQuietly, () => undefined);
    }
    activeRuns.delete(runId);
  };

  try {
    const image = await abortable(resolveHelperImage(dockerApi), controller.signal);
    const lifetimeSeconds = Math.ceil(timeoutMs / 1000) + HELPER_LIFETIME_MARGIN_SECONDS;
    creation = dockerApi
      .createContainer(
        buildCreateOptions(image, volume, runId, lifetimeSeconds, options.writable === true),
      )
      .then((container) => {
        created = container;
        return container;
      });
    const container = await abortable(creation, controller.signal);
    await abortable(container.start(), controller.signal);
    return { container, signal: controller.signal, release };
  } catch (error) {
    await release();
    throw error;
  }
}

/**
 * Remove helpers a previous process left behind. A label proves nothing: an
 * image publisher can bake `dd.helper` into an image and every container from
 * it inherits the label. So a container is removed only when it carries the
 * helper label and a run id of the shape Drydock generates, and runs the very
 * image id Drydock resolves for its own helpers. Anything else is left alone,
 * as are helpers a request in this process still owns (their lease releases
 * them). Helpers of an older Drydock image are not matched either; they end
 * themselves when their `sleep` runs out and `AutoRemove` takes them. Never
 * throws.
 * @param dockerApi - a watcher's Docker client
 * @param log - where to report what was removed
 * @returns how many helpers were removed
 */
export async function reapVolumeBrowserHelpers(
  dockerApi: HelperDockerApi,
  log?: HelperLogger,
): Promise<number> {
  try {
    let trustedImage: string;
    try {
      trustedImage = await resolveHelperImage(dockerApi);
    } catch (error: unknown) {
      log?.debug?.(
        `Skipping volume browser helper reap, no trusted helper image (${sanitizeLogParam(getErrorMessage(error))})`,
      );
      return 0;
    }
    const candidates = await dockerApi.listContainers({
      all: true,
      filters: { label: [`${HELPER_LABEL}=${HELPER_LABEL_VALUE}`] },
    });
    let removed = 0;
    for (const candidate of candidates) {
      const labels = candidate.Labels ?? {};
      const runId = labels[HELPER_RUN_LABEL];
      // Stryker disable next-line ConditionalExpression: activeRuns never holds undefined, so the guard only skips a lookup that would miss
      if (runId !== undefined && activeRuns.has(runId)) {
        continue;
      }
      if (
        labels[HELPER_LABEL] !== HELPER_LABEL_VALUE ||
        // Stryker disable next-line StringLiteral: any placeholder that is not a run id fails the pattern the same way
        !RUN_ID_PATTERN.test(runId ?? '') ||
        candidate.ImageID !== trustedImage
      ) {
        log?.debug?.(
          `Leaving container ${sanitizeLogParam(candidate.Id)} alone: it is not a volume browser helper of this Drydock image`,
        );
        continue;
      }
      try {
        await dockerApi.getContainer(candidate.Id).remove({ force: true });
        removed += 1;
      } catch {
        // Removed by AutoRemove between the list and now.
      }
    }
    if (removed > 0) {
      log?.info(`Removed ${removed} leftover volume browser helper container(s)`);
    }
    return removed;
  } catch (error: unknown) {
    log?.warn(
      `Unable to reap volume browser helpers (${sanitizeLogParam(getErrorMessage(error))})`,
    );
    return 0;
  }
}

/**
 * Run a command in the helper and collect what it prints. The command is an
 * argv array, never a shell string. Output is read out of Docker's
 * multiplexed stream and capped.
 *
 * With `options.stdin` the body is piped into the command's stdin as it
 * arrives, never buffered, and stdin is closed when the body ends. If the body
 * breaks, or the lease aborts, the exec connection is destroyed so the command
 * sees its stdin end and can clean up; a broken body is what gets thrown, not
 * the connection error it causes. The body is left readable when the command
 * answers before it was read in full, so the caller can still reply.
 * @param lease - an open helper
 * @param command - argv to run
 * @param options - `stdin` is the body to feed the command
 */
export async function execInHelper(
  lease: HelperLease,
  command: string[],
  options: { stdin?: Readable } = {},
): Promise<{ stdout: string; stderr: string }> {
  const { stdin } = options;
  const exec = await abortable(
    lease.container.exec({
      Cmd: command,
      ...(stdin ? { AttachStdin: true } : {}),
      AttachStdout: true,
      AttachStderr: true,
      User: HELPER_USER,
      WorkingDir: '/',
    }),
    lease.signal,
  );
  const stream = await abortable(
    exec.start({ hijack: true, stdin: stdin !== undefined }),
    lease.signal,
  );

  let bodyFailure: { error: unknown } | undefined;
  if (stdin) {
    const bodyFailed = (error: unknown) => {
      bodyFailure ??= { error };
      stream.destroy();
    };
    // A write error after the command exits is not news: the output says why.
    stream.on('error', () => undefined);
    stdin.on('error', bodyFailed);
    stdin.once('close', () => {
      if (!stdin.readableEnded) {
        bodyFailed(new Error('The request body ended before it was complete'));
      }
    });
    stdin.pipe(stream);
  }

  const collect = async () => {
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let pending = Buffer.alloc(0);
    for await (const chunk of stream) {
      pending = Buffer.concat([pending, chunk]);
      // Stryker disable next-line EqualityOperator: a header-only frame has an empty payload, and it is parsed with the next chunk instead, adding nothing either way
      while (pending.length >= FRAME_HEADER_BYTES) {
        const size = pending.readUInt32BE(4);
        if (pending.length < FRAME_HEADER_BYTES + size) {
          break;
        }
        const kind = pending[0];
        const payload = pending.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + size);
        pending = pending.subarray(FRAME_HEADER_BYTES + size);
        if (kind === FRAME_STDOUT) {
          stdoutBytes = checkedOutputSize(stdoutBytes, payload.length);
          stdout.push(payload);
        } else if (kind === FRAME_STDERR) {
          stderr = `${stderr}${payload.toString('utf8')}`.slice(0, MAX_STDERR_CHARS);
        }
      }
    }
    return { stdout: Buffer.concat(stdout).toString('utf8'), stderr };
  };
  if (!stdin) {
    return abortable(collect(), lease.signal);
  }
  try {
    return await abortable(collect(), lease.signal);
  } catch (error) {
    throw bodyFailure ? bodyFailure.error : error;
  } finally {
    // The error listener stays: the request can still error after the reply.
    stdin.unpipe(stream);
    stream.destroy();
  }
}

function checkedOutputSize(previous: number, length: number): number {
  const stdoutBytes = previous + length;
  if (stdoutBytes > MAX_EXEC_OUTPUT_BYTES) {
    throw new VolumeBrowserError(
      502,
      'The helper produced more output than the browser accepts',
      'output-too-large',
    );
  }
  return stdoutBytes;
}
