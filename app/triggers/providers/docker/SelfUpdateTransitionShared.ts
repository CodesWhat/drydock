import crypto from 'node:crypto';
import { isRollbackContainerName } from '../../../model/container.js';
import { POST_START_LIVENESS_GRACE_MS } from '../../../updates/post-start-liveness.js';
import { getErrorMessage } from '../../../util/error.js';
import { sleep } from '../../../util/sleep.js';
import {
  cleanupCreatedContainerCandidate,
  getCreatedContainerCandidate,
} from './created-container-candidate.js';
import { readWithDeadline } from './docker-read-deadline.js';
import { buildRollbackCascadeGuardError } from './rollback-cascade-guard.js';
import type { SelfUpdateHelperCompletion } from './self-update-helper-completion.js';
import {
  SELF_UPDATE_HEALTH_TIMEOUT_MS,
  SELF_UPDATE_POLL_INTERVAL_MS,
  SELF_UPDATE_START_TIMEOUT_MS,
} from './self-update-timeouts.js';
import type {
  SelfUpdateConfiguration,
  SelfUpdateContainerRef,
  SelfUpdateContainerSpec,
  SelfUpdateCreatedContainer,
  SelfUpdateCurrentContainer,
  SelfUpdateDockerApi,
  SelfUpdateExecutionContext,
  SelfUpdateHelperAccessSpec,
  SelfUpdateHelperContainer,
  SelfUpdateHelperContainerCreateOptions,
  SelfUpdateLogger,
  SelfUpdateObservedHelperRuntime,
} from './self-update-types.js';

type SelfUpdateRuntimeConfigOptions = Record<string, unknown>;
type SelfUpdateContainerCreateSpec = Record<string, unknown>;

export const SELF_UPDATE_HELPER_ROLLED_BACK_EXIT_CODE = 20;
export const DEFAULT_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS = 600_000;
// How many times Docker restarts a helper that exits non-zero (OOM kill, daemon restart,
// crash, hard deadline). Bounded so a helper that cannot finish does not loop forever.
export const SELF_UPDATE_HELPER_MAX_RESTARTS = 3;
const SELF_UPDATE_HELPER_RESTART_POLICY = {
  Name: 'on-failure',
  MaximumRetryCount: SELF_UPDATE_HELPER_MAX_RESTARTS,
} as const;
const SELF_UPDATE_HELPER_EXIT_GRACE_MS = 5_000;
const SELF_UPDATE_HELPER_API_TIMEOUT_MS = 30_000;

export class RetainSelfUpdateLifecycleError extends Error {
  readonly operationId: string;

  constructor(operationId: string, message: string) {
    super(message);
    this.operationId = operationId;
  }
}

interface SelfUpdateTransitionDependencies {
  getConfiguration: () => SelfUpdateConfiguration | undefined;
  findDockerSocketBind: (spec: SelfUpdateContainerSpec | undefined) => string | undefined;
  insertContainerImageBackup: (
    context: SelfUpdateExecutionContext,
    container: SelfUpdateContainerRef,
  ) => void;
  pullImage: (
    dockerApi: SelfUpdateDockerApi,
    auth: unknown,
    newImage: string,
    logContainer: SelfUpdateLogger,
    container?: SelfUpdateContainerRef,
  ) => Promise<void>;
  getCloneRuntimeConfigOptions: (
    dockerApi: SelfUpdateDockerApi,
    currentContainerSpec: SelfUpdateContainerSpec,
    newImage: string,
    logContainer: SelfUpdateLogger,
  ) => Promise<SelfUpdateRuntimeConfigOptions>;
  cloneContainer: (
    currentContainerSpec: SelfUpdateContainerSpec,
    newImage: string,
    cloneRuntimeConfigOptions: SelfUpdateRuntimeConfigOptions,
  ) => SelfUpdateContainerCreateSpec;
  createContainer: (
    dockerApi: SelfUpdateDockerApi,
    containerToCreateInspect: SelfUpdateContainerCreateSpec,
    oldContainerName: string,
    logContainer: SelfUpdateLogger,
  ) => Promise<SelfUpdateCreatedContainer>;
  createOperationId: () => string;
  resolveFinalizeUrl: () => string;
  resolveFinalizeSecret: (operationId: string) => string;
  resolveHelperImage?: () => string | undefined | Promise<string | undefined>;
  // touchOperation refreshes updatedAt immediately before the helper is spawned so the
  // grace window for the post-restart finalize is measured from after the (potentially
  // slow) image pull, not from prepare time.
  touchOperation?: (operationId: string) => void;
  observeHelperCompletion?: boolean;
  waitForObservedHelperCompletion?: (
    operationId: string,
    timeoutMs: number,
  ) => Promise<{ status: 'succeeded' | 'rolled-back'; lastError?: string }>;
  clearObservedHelperCompletion?: (operationId: string) => void;
  resolveObservedHelperRuntime?: (
    context: SelfUpdateExecutionContext,
    container: SelfUpdateContainerRef,
  ) => Promise<SelfUpdateObservedHelperRuntime>;
  finalizeObservedHelperOperation?: (
    operationId: string,
    status: 'succeeded' | 'rolled-back' | 'failed',
    lastError?: string,
  ) => Promise<void> | void;
  // How long to wait after starting the helper before checking that it is still
  // alive. Overridable so tests don't sit on a real timer.
  helperExitCheckDelayMs?: number;
  helperApiTimeoutMs?: number;
}

// The helper's very first action is stopping the old container — this process.
// So a helper that is still gone or stopped after a few poll intervals, while
// we are demonstrably still running, never got far enough to take over.
const HELPER_EXIT_CHECK_DELAY_MS = SELF_UPDATE_POLL_INTERVAL_MS * 3;

// Both are required together by Docker.entrypoint.sh: DD_RUN_AS_ROOT alone hits
// require_insecure_root_ack and exits 1.
const ROOT_BREAK_GLASS_ENV_KEYS = ['DD_RUN_AS_ROOT', 'DD_ALLOW_INSECURE_ROOT'] as const;

/**
 * Carry the root break-glass pair from the running container's own spec into the
 * helper's environment. The helper is the drydock image with only `Cmd` overridden,
 * so it still runs Docker.entrypoint.sh as uid 0; on a host where the Docker socket
 * is owned by GID 0 (Docker Desktop, OrbStack, a root-owned socket) the entrypoint
 * refuses implicit root mode and exits 1 unless both variables say true. Read from
 * the inspected spec rather than process.env so an agent-side spawn works the same.
 */
function resolveRootBreakGlassHelperEnv(spec: SelfUpdateHelperAccessSpec | undefined): string[] {
  const parentEnv = spec?.Config?.Env;
  if (!Array.isArray(parentEnv)) {
    return [];
  }
  const values = new Map<string, string>();
  for (const entry of parentEnv) {
    if (typeof entry !== 'string') {
      continue;
    }
    const separatorIndex = entry.indexOf('=');
    if (separatorIndex < 1) {
      continue;
    }
    values.set(entry.slice(0, separatorIndex), entry.slice(separatorIndex + 1));
  }
  if (ROOT_BREAK_GLASS_ENV_KEYS.some((key) => values.get(key) !== 'true')) {
    return [];
  }
  return ROOT_BREAK_GLASS_ENV_KEYS.map((key) => `${key}=true`);
}

/**
 * The supplementary groups (`group_add`) the running container was created with.
 * The helper runs the same image, and on the hardened image it starts as a
 * non-root user, so it only reaches the Docker socket through these groups.
 */
function resolveHelperGroupAdd(spec: SelfUpdateHelperAccessSpec | undefined): string[] | undefined {
  const groupAdd = spec?.HostConfig?.GroupAdd;
  if (!Array.isArray(groupAdd)) {
    return undefined;
  }
  const groups = groupAdd.filter(
    (group): group is string => typeof group === 'string' && group.length > 0,
  );
  return groups.length > 0 ? groups : undefined;
}

/** Only the break-glass pair and the groups of a spec, so no other setting travels further. */
function pickHelperAccessSpec(
  spec: SelfUpdateHelperAccessSpec,
): SelfUpdateHelperAccessSpec | undefined {
  const env = resolveRootBreakGlassHelperEnv(spec);
  const groups = resolveHelperGroupAdd(spec);
  if (env.length === 0 && !groups) {
    return undefined;
  }
  return { Config: { Env: env }, HostConfig: { GroupAdd: groups } };
}

function mergeRootBreakGlassHelperEnv(specs: (SelfUpdateHelperAccessSpec | undefined)[]): string[] {
  return specs.map(resolveRootBreakGlassHelperEnv).find((env) => env.length > 0) ?? [];
}

function mergeHelperGroupAdd(
  specs: (SelfUpdateHelperAccessSpec | undefined)[],
): string[] | undefined {
  const groups = new Set(specs.flatMap((spec) => resolveHelperGroupAdd(spec) ?? []));
  return groups.size > 0 ? [...groups] : undefined;
}

function isHelperAlreadyGoneError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { statusCode } = error as { statusCode?: unknown };
  return statusCode === 404;
}

async function runBoundedHelperRequest<T>(
  description: string,
  timeoutMs: number,
  request: (abortSignal: AbortSignal) => Promise<T>,
  abortController = new AbortController(),
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      abortController.abort();
      reject(new Error(`${description} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([request(abortController.signal), deadline]);
  } finally {
    clearTimeout(timeout!);
  }
}

type ReconciledHelperContainer = {
  container: SelfUpdateHelperContainer;
  running: boolean;
};

type ExpectedHelperIdentity = Pick<
  SelfUpdateHelperContainerCreateOptions,
  'Image' | 'Cmd' | 'Env' | 'Labels'
>;

type HelperRecoveryOutcome =
  | { kind: 'helper'; reconciled: ReconciledHelperContainer | null | undefined }
  | { kind: 'completion'; completion: SelfUpdateHelperCompletion };

class ObservedHelperTerminalError extends Error {}

// The inspect request itself failed, which says nothing about the helper.
class HelperInspectUnavailableError extends Error {}

function getEnvironmentKey(entry: string): string {
  return entry.slice(0, entry.indexOf('='));
}

function recoveredHelperIdentityMatches(
  inspect: Awaited<ReturnType<NonNullable<SelfUpdateHelperContainer['inspect']>>>,
  expected: ExpectedHelperIdentity,
): boolean {
  const actualCmd = inspect.Config?.Cmd;
  const actualEnv = inspect.Config?.Env;
  const actualLabels = inspect.Config?.Labels;
  if (
    inspect.Config?.Image !== expected.Image ||
    !Array.isArray(actualCmd) ||
    actualCmd.length !== expected.Cmd.length ||
    !actualCmd.every((entry, index) => entry === expected.Cmd[index]) ||
    !Array.isArray(actualEnv) ||
    !actualLabels ||
    typeof actualLabels !== 'object'
  ) {
    return false;
  }

  for (const expectedEntry of expected.Env) {
    const expectedKey = getEnvironmentKey(expectedEntry);
    const matchingEntries = actualEnv.filter(
      (entry): entry is string =>
        typeof entry === 'string' && getEnvironmentKey(entry) === expectedKey,
    );
    if (matchingEntries.length !== 1 || matchingEntries[0] !== expectedEntry) {
      return false;
    }
  }

  const labelRecord = actualLabels as Record<string, unknown>;
  return Object.entries(expected.Labels).every(([key, value]) => labelRecord[key] === value);
}

async function reconcileHelperContainer(
  dockerApi: SelfUpdateDockerApi,
  helperName: string,
  expectedIdentity: ExpectedHelperIdentity,
  timeoutMs: number,
  abortController = new AbortController(),
): Promise<ReconciledHelperContainer | null | undefined> {
  if (typeof dockerApi.getContainer !== 'function') {
    return undefined;
  }
  try {
    const container = await Promise.resolve(dockerApi.getContainer(helperName));
    if (!container || typeof container.inspect !== 'function') {
      throw new Error('recovered helper is not inspectable');
    }
    const inspect = await runBoundedHelperRequest(
      'Self-update helper inspect request',
      timeoutMs,
      (abortSignal) => container.inspect!({ abortSignal }),
      abortController,
    ).catch((error: unknown) => {
      if (isHelperAlreadyGoneError(error)) {
        throw error;
      }
      throw new HelperInspectUnavailableError(getErrorMessage(error));
    });
    if (!recoveredHelperIdentityMatches(inspect, expectedIdentity)) {
      throw new Error('recovered helper identity does not match the requested transition');
    }
    return { container, running: inspect.State?.Running === true };
  } catch (error: unknown) {
    if (isHelperAlreadyGoneError(error)) {
      return null;
    }
    throw error;
  }
}

async function reconcileHelperOrObservedCompletion(
  dockerApi: SelfUpdateDockerApi,
  helperName: string,
  expectedIdentity: ExpectedHelperIdentity,
  timeoutMs: number,
  completionPromise: Promise<SelfUpdateHelperCompletion> | undefined,
): Promise<HelperRecoveryOutcome> {
  const abortController = new AbortController();
  const reconciliation = reconcileHelperContainer(
    dockerApi,
    helperName,
    expectedIdentity,
    timeoutMs,
    abortController,
  ).then((reconciled) => ({ kind: 'helper' as const, reconciled }));
  if (!completionPromise) {
    return reconciliation;
  }
  try {
    return await Promise.race([
      completionPromise.then((completion) => ({ kind: 'completion' as const, completion })),
      reconciliation,
    ]);
  } finally {
    abortController.abort();
  }
}

function acceptObservedHelperCompletion(
  completion: SelfUpdateHelperCompletion,
  logContainer: SelfUpdateLogger,
): true {
  if (completion.status === 'succeeded') {
    logContainer.info('Helper container completed successfully');
    return true;
  }
  throw new ObservedHelperTerminalError(
    completion.lastError || 'Self-update helper completed rollback',
  );
}

/**
 * Watchdog for a helper that dies on startup. dockerode's `start()` resolves on
 * exec, not on exit, so a helper that the entrypoint refuses to run reports as
 * spawned and then vanishes under AutoRemove, leaving the old container renamed
 * to `-old-<ts>`, the new one never started and the next attempt tripping the
 * rollback cascade guard. Returns a reason string when the helper is provably
 * gone; an inspect failure that is not a 404 tells us nothing, so it returns
 * undefined rather than tearing down a transition that may still be fine.
 */
async function detectEarlyHelperExit(
  helperContainer: SelfUpdateHelperContainer,
  delayMs: number,
): Promise<string | undefined> {
  if (typeof helperContainer.inspect !== 'function') {
    return undefined;
  }
  await sleep(delayMs);
  try {
    const state = (await readWithDeadline(helperContainer.inspect(), 'Inspect of helper')).State;
    if (state?.Running === true) {
      return undefined;
    }
    return `helper container exited with code ${state?.ExitCode ?? 'unknown'}`;
  } catch (inspectError: unknown) {
    if (isHelperAlreadyGoneError(inspectError)) {
      return 'helper container exited and was auto-removed before it could stop the previous container';
    }
    return undefined;
  }
}

/** The helper found after a lost start response, or the start error once it is not running. */
async function requireRunningHelper(
  reconciled: ReconciledHelperContainer | null | undefined,
  startError: unknown,
  operationId: string,
): Promise<SelfUpdateHelperContainer> {
  if (reconciled?.running) {
    return reconciled.container;
  }
  if (reconciled) {
    try {
      await reconciled.container.remove({ force: true });
    } catch (removeError: unknown) {
      if (!isHelperAlreadyGoneError(removeError)) {
        throw new RetainSelfUpdateLifecycleError(
          operationId,
          `Self-update helper stopped but removal failed: ${getErrorMessage(removeError)}`,
        );
      }
    }
  }
  throw startError;
}

interface DeadHelperContext {
  helperContainer: SelfUpdateHelperContainer;
  newContainer: SelfUpdateCreatedContainer;
  currentContainer: SelfUpdateCurrentContainer;
  oldName: string;
  logContainer: SelfUpdateLogger;
}

async function rollBackDeadHelper(reason: string, context: DeadHelperContext): Promise<never> {
  const { helperContainer, newContainer, currentContainer, oldName, logContainer } = context;
  logContainer.warn(`Self-update ${reason}, rolling back`);
  try {
    await newContainer.remove({ force: true });
  } catch {
    // best effort
  }
  // A restart policy rules out AutoRemove: drop the dead helper so Docker stops
  // restarting it against a transition that is already rolled back.
  try {
    await helperContainer.remove({ force: true });
  } catch {
    // best effort, a helper that is already gone needs no removal
  }
  await currentContainer.rename({ name: oldName });
  throw new Error(`Self-update ${reason}`);
}

/**
 * Why an observed helper is dead, but only while the old container is proven to
 * still be running. Otherwise the helper may already have taken over.
 */
async function findHelperDeadBeforeTakeover(
  { helperContainer, currentContainer }: DeadHelperContext,
  { delayMs, apiTimeoutMs }: { delayMs: number; apiTimeoutMs: number },
): Promise<string | undefined> {
  const reason = await detectEarlyHelperExit(helperContainer, delayMs);
  if (!reason || typeof currentContainer.inspect !== 'function') {
    return undefined;
  }
  try {
    const inspect = await runBoundedHelperRequest(
      'Self-update old container inspect request',
      apiTimeoutMs,
      (abortSignal) => currentContainer.inspect!({ abortSignal }),
    );
    return inspect.State?.Running === true ? reason : undefined;
  } catch {
    return undefined;
  }
}

type ObservedHelperOutcome =
  | { completion: SelfUpdateHelperCompletion; deadHelperReason?: undefined }
  | { completion?: undefined; deadHelperReason: string };

function raceCompletionAgainstDeadHelper(
  completionPromise: Promise<SelfUpdateHelperCompletion>,
  deadHelper: Promise<string | undefined>,
): Promise<ObservedHelperOutcome> {
  const completed = completionPromise.then((completion): ObservedHelperOutcome => ({ completion }));
  return Promise.race([
    completed,
    deadHelper.then((deadHelperReason) => (deadHelperReason ? { deadHelperReason } : completed)),
  ]);
}

type HelperDockerConnection =
  | { mode: 'tcp'; host: string; port: number; protocol: string }
  | { mode: 'socket'; socketPath: string };

function findDockerSocketBind(spec: SelfUpdateContainerSpec | undefined): string | undefined {
  const binds = spec?.HostConfig?.Binds;
  if (!Array.isArray(binds)) return undefined;
  for (const bind of binds) {
    const parts = bind.split(':');
    if (parts.length >= 2 && parts[1] === '/var/run/docker.sock') {
      return parts[0];
    }
  }
  return undefined;
}

/**
 * Validate that a Docker TCP host value is a bare hostname or IP address.
 * Rejects values that contain a scheme prefix, path separator, `@`, or whitespace —
 * anything that is not a plain host suitable for passing to Dockerode.
 */
function validateTcpDockerHost(host: string): void {
  if (host.length === 0) {
    throw new Error('Docker TCP host must not be empty');
  }
  if (/^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\//u.test(host)) {
    throw new Error(`Docker TCP host must be a bare hostname or IP, not a URL (got: ${host})`);
  }
  if (host.includes('@')) {
    throw new Error(
      `Docker TCP host must be a bare hostname or IP, not a userinfo string (got: ${host})`,
    );
  }
  if (/\s/u.test(host)) {
    throw new Error(
      `Docker TCP host must be a bare hostname or IP without whitespace (got: ${host})`,
    );
  }
  if (host.includes('/') || host.includes('\\')) {
    throw new Error(
      `Docker TCP host must be a bare hostname or IP without path separators (got: ${host})`,
    );
  }
}

function resolveHelperDockerConnection(
  dependencies: Pick<SelfUpdateTransitionDependencies, 'findDockerSocketBind'>,
  dockerApi: SelfUpdateDockerApi,
  currentContainerSpec: SelfUpdateContainerSpec | undefined,
): HelperDockerConnection {
  // Socket-bind-first: when the target container has the Docker socket bind-mounted,
  // the helper MUST use that direct socket path. Using the TCP connection (which may
  // run through a proxy) would sever the helper the moment that proxy is stopped and
  // replaced — exactly the scenario in infrastructure update mode (dd.update.mode=infrastructure),
  // where the socket proxy itself is the container being updated. TCP is only the
  // fallback for deployments where Drydock reaches Docker purely over a remote TCP host
  // and has no local socket bind.
  const socketPath = dependencies.findDockerSocketBind(currentContainerSpec);
  if (socketPath) {
    return { mode: 'socket', socketPath };
  }

  const modemHost = dockerApi.modem?.host;
  if (typeof modemHost === 'string' && modemHost.length > 0) {
    validateTcpDockerHost(modemHost);
    return {
      mode: 'tcp',
      host: modemHost,
      port: Number(dockerApi.modem?.port) || 2375,
      protocol: dockerApi.modem?.protocol || 'http',
    };
  }

  throw new Error(
    'Self-update requires the Docker socket to be bind-mounted (e.g. /var/run/docker.sock:/var/run/docker.sock), or the watcher must be configured with a TCP Docker host',
  );
}

async function executeSelfUpdateTransition(
  dependencies: SelfUpdateTransitionDependencies,
  context: SelfUpdateExecutionContext,
  container: SelfUpdateContainerRef,
  logContainer: SelfUpdateLogger,
  operationId?: string,
) {
  const { dockerApi, auth, newImage, currentContainer, currentContainerSpec } = context;

  const oldName = currentContainerSpec.Name.replace(/^\//, '');

  // Cascade guard: a container already carries the "-old-<epoch-ms>" rollback
  // rename suffix, meaning a previous self-update attempt failed mid-transition
  // and was never restored (see created-container-candidate.ts / the macvlan
  // incident). Renaming again from this name would nest a second rollback
  // rename on top of the first and could strand drydock's own updater.
  // Fail terminally — before the dry-run short-circuit, or any rename, pull,
  // or create — instead of compounding the mess, mirroring
  // ContainerUpdateExecutor's guard for regular (non-self) updates, which
  // also runs its cascade check ahead of its dry-run check.
  if (isRollbackContainerName(oldName)) {
    throw buildRollbackCascadeGuardError(oldName);
  }

  if (dependencies.getConfiguration()?.dryrun) {
    logContainer.info('Do not replace the existing container because dry-run mode is enabled');
    return false;
  }

  if (
    dependencies.observeHelperCompletion === true &&
    (!dependencies.finalizeObservedHelperOperation ||
      !dependencies.waitForObservedHelperCompletion ||
      !dependencies.clearObservedHelperCompletion ||
      !dependencies.resolveObservedHelperRuntime)
  ) {
    throw new Error('Observed self-update helper completion requires a durable finalizer');
  }

  const selfUpdateOperationId = operationId || dependencies.createOperationId();
  const observeHelperCompletion = dependencies.observeHelperCompletion === true;
  const finalizeObservedHelperOperation = dependencies.finalizeObservedHelperOperation;
  const helperCompletionTimeoutMs =
    dependencies.getConfiguration()?.helpercompletiontimeout ??
    DEFAULT_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS;
  const connection = resolveHelperDockerConnection(dependencies, dockerApi, currentContainerSpec);
  if (connection.mode === 'tcp') {
    logContainer.info(
      `Self-update helper will connect to Docker via TCP: ${connection.host}:${connection.port}`,
    );
  }
  const observedHelperRuntime = observeHelperCompletion
    ? await dependencies.resolveObservedHelperRuntime!(context, container)
    : undefined;
  const helperDockerApi = observedHelperRuntime?.dockerApi ?? dockerApi;
  const finalizeUrl = dependencies.resolveFinalizeUrl();
  const finalizeSecret = dependencies.resolveFinalizeSecret(selfUpdateOperationId);
  const helperImage =
    observedHelperRuntime?.helperImage ?? (await dependencies.resolveHelperImage?.()) ?? newImage;

  let hostConfig: SelfUpdateHelperContainerCreateOptions['HostConfig'];
  if (observedHelperRuntime) {
    hostConfig = {
      AutoRemove: true,
      ...(connection.mode === 'socket'
        ? { Binds: [`${connection.socketPath}:/var/run/docker.sock`] }
        : {}),
      NetworkMode: observedHelperRuntime.networkMode,
    };
  } else if (connection.mode === 'socket') {
    // Docker refuses AutoRemove together with a restart policy, so the helper removes
    // itself once it has settled the update.
    hostConfig = {
      RestartPolicy: SELF_UPDATE_HELPER_RESTART_POLICY,
      Binds: [`${connection.socketPath}:/var/run/docker.sock`],
    };
  } else {
    const networkMode = currentContainerSpec.HostConfig?.NetworkMode;
    hostConfig = {
      RestartPolicy: SELF_UPDATE_HELPER_RESTART_POLICY,
      ...(typeof networkMode === 'string' && networkMode.length > 0
        ? { NetworkMode: networkMode }
        : {}),
    };
  }

  // An observed helper runs the controller's image against the target's socket.
  const accessSpecs = [currentContainerSpec, observedHelperRuntime?.controllerSpec];
  const helperGroupAdd =
    connection.mode === 'socket' ? mergeHelperGroupAdd(accessSpecs) : undefined;
  if (helperGroupAdd) {
    hostConfig = { ...hostConfig, GroupAdd: helperGroupAdd };
  }

  dependencies.insertContainerImageBackup(context, container);

  await dependencies.pullImage(dockerApi, auth, newImage, logContainer, container);
  const cloneRuntimeConfigOptions = await dependencies.getCloneRuntimeConfigOptions(
    dockerApi,
    currentContainerSpec,
    newImage,
    logContainer,
  );

  const tempName = `${oldName}-old-${Date.now()}`;

  logContainer.info(`Rename container ${oldName} to ${tempName}`);
  await currentContainer.rename({ name: tempName });

  let newContainer;
  try {
    const containerToCreateInspect = dependencies.cloneContainer(
      currentContainerSpec,
      newImage,
      cloneRuntimeConfigOptions,
    );
    newContainer = await dependencies.createContainer(
      dockerApi,
      containerToCreateInspect,
      oldName,
      logContainer,
    );
  } catch (e: unknown) {
    logContainer.warn(
      `Failed to create new container, rolling back rename: ${getErrorMessage(e, String(e))}`,
    );
    // The container may have been created before a later step (e.g. an
    // additional-network connect) failed — reclaim it off the error before
    // renaming back so it doesn't orphan and squat the canonical name.
    await cleanupCreatedContainerCandidate(getCreatedContainerCandidate(e), oldName, logContainer);
    await currentContainer.rename({ name: oldName });
    throw e;
  }

  let newContainerId;
  try {
    newContainerId = (await readWithDeadline(newContainer.inspect(), 'Inspect of new container'))
      .Id;
  } catch (e: unknown) {
    logContainer.warn(
      `Failed to inspect new container, rolling back: ${getErrorMessage(e, String(e))}`,
    );
    try {
      await newContainer.remove({ force: true });
    } catch {
      // best effort
    }
    await currentContainer.rename({ name: oldName });
    throw e;
  }

  const oldContainerId = currentContainerSpec.Id;
  const finalizeEnv = observeHelperCompletion
    ? [
        'DD_SELF_UPDATE_COMPLETION_MODE=observer',
        `DD_SELF_UPDATE_FINALIZE_URL=${finalizeUrl}`,
        `DD_SELF_UPDATE_FINALIZE_SECRET=${finalizeSecret}`,
        `DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS=${helperCompletionTimeoutMs}`,
      ]
    : [
        `DD_SELF_UPDATE_FINALIZE_URL=${finalizeUrl}`,
        `DD_SELF_UPDATE_FINALIZE_SECRET=${finalizeSecret}`,
      ];

  const baseEnv = [
    `DD_SELF_UPDATE_OP_ID=${selfUpdateOperationId}`,
    `DD_SELF_UPDATE_OLD_CONTAINER_ID=${oldContainerId}`,
    `DD_SELF_UPDATE_NEW_CONTAINER_ID=${newContainerId}`,
    `DD_SELF_UPDATE_OLD_CONTAINER_NAME=${oldName}`,
    ...finalizeEnv,
    `DD_SELF_UPDATE_START_TIMEOUT_MS=${SELF_UPDATE_START_TIMEOUT_MS}`,
    `DD_SELF_UPDATE_HEALTH_TIMEOUT_MS=${SELF_UPDATE_HEALTH_TIMEOUT_MS}`,
    `DD_SELF_UPDATE_POLL_INTERVAL_MS=${SELF_UPDATE_POLL_INTERVAL_MS}`,
    `DD_SELF_UPDATE_POST_START_LIVENESS_GRACE_MS=${POST_START_LIVENESS_GRACE_MS}`,
  ];

  const tcpEnv =
    connection.mode === 'tcp'
      ? [
          `DD_SELF_UPDATE_DOCKER_HOST=${connection.host}`,
          `DD_SELF_UPDATE_DOCKER_PORT=${connection.port}`,
          `DD_SELF_UPDATE_DOCKER_PROTOCOL=${connection.protocol}`,
        ]
      : [];

  const helperNonce = crypto.randomBytes(16).toString('hex');
  const helperNameDigest = crypto
    .createHash('sha256')
    .update(selfUpdateOperationId)
    .update('\0')
    .update(helperNonce)
    .digest('hex')
    .slice(0, 32);
  const helperName = `drydock-self-update-${helperNameDigest}`;
  const helperIdentity: ExpectedHelperIdentity = {
    Image: helperImage,
    Cmd: ['node', 'dist/triggers/providers/docker/self-update-controller-entrypoint.js'],
    Env: [
      ...baseEnv,
      ...tcpEnv,
      ...mergeRootBreakGlassHelperEnv(accessSpecs),
      ...(observeHelperCompletion ? [] : [`DD_SELF_UPDATE_HELPER_NAME=${helperName}`]),
    ],
    Labels: {
      'dd.self-update.helper': 'true',
      'dd.self-update.operation-id': selfUpdateOperationId,
      'dd.self-update.helper-nonce': helperNonce,
      'dd.watch': 'false',
    },
  };
  const helperApiTimeoutMs = dependencies.helperApiTimeoutMs ?? SELF_UPDATE_HELPER_API_TIMEOUT_MS;
  let observedCompletionPromise: Promise<SelfUpdateHelperCompletion> | undefined;
  const getObservedCompletionPromise = () => {
    if (!observeHelperCompletion) {
      return undefined;
    }
    observedCompletionPromise ??= dependencies.waitForObservedHelperCompletion!(
      selfUpdateOperationId,
      helperCompletionTimeoutMs + SELF_UPDATE_HELPER_EXIT_GRACE_MS,
    );
    return observedCompletionPromise;
  };
  const clearObservedCompletionWait = () => {
    if (observedCompletionPromise) {
      dependencies.clearObservedHelperCompletion!(selfUpdateOperationId);
    }
  };

  dependencies.touchOperation?.(selfUpdateOperationId);
  logContainer.info('Spawning helper container for self-update transition');
  let helperContainer: SelfUpdateHelperContainer;
  async function recoverHelper(phase: 'create' | 'start') {
    try {
      const recovery = await reconcileHelperOrObservedCompletion(
        helperDockerApi,
        helperName,
        helperIdentity,
        helperApiTimeoutMs,
        getObservedCompletionPromise(),
      );
      if (recovery.kind === 'completion') {
        return {
          kind: 'completion' as const,
          result: acceptObservedHelperCompletion(recovery.completion, logContainer),
        };
      }
      return recovery;
    } catch (inspectError: unknown) {
      if (inspectError instanceof ObservedHelperTerminalError) {
        throw inspectError;
      }
      // The helper may already have stopped the proxy this inspect goes through.
      if (
        phase === 'start' &&
        observeHelperCompletion &&
        inspectError instanceof HelperInspectUnavailableError
      ) {
        logContainer.warn(
          `Self-update helper start could not be verified, waiting for its completion (${inspectError.message})`,
        );
        return { kind: 'unverified' as const, reconciled: undefined };
      }
      throw new RetainSelfUpdateLifecycleError(
        selfUpdateOperationId,
        `Self-update helper ${phase} response was uncertain and reconciliation failed: ${getErrorMessage(inspectError)}`,
      );
    }
  }

  let helperAlreadyRunning = false;
  try {
    try {
      helperContainer = await runBoundedHelperRequest(
        'Self-update helper create request',
        helperApiTimeoutMs,
        (abortSignal) =>
          helperDockerApi.createContainer({
            ...helperIdentity,
            HostConfig: hostConfig,
            name: helperName,
            abortSignal,
          }),
      );
    } catch (createError: unknown) {
      const recovery = await recoverHelper('create');
      if (recovery.kind === 'completion') return recovery.result;
      const { reconciled } = recovery;
      if (!reconciled) {
        throw createError;
      }
      helperContainer = reconciled.container;
      if (reconciled.running) {
        helperAlreadyRunning = true;
        logContainer.info(
          'Self-update helper was already running after its create response was lost',
        );
      }
    }
    if (!helperAlreadyRunning) {
      try {
        await runBoundedHelperRequest(
          'Self-update helper start request',
          helperApiTimeoutMs,
          (abortSignal) => helperContainer.start({ abortSignal }),
        );
      } catch (startError: unknown) {
        const recovery = await recoverHelper('start');
        if (recovery.kind === 'completion') return recovery.result;
        if (recovery.kind === 'helper') {
          helperContainer = await requireRunningHelper(
            recovery.reconciled,
            startError,
            selfUpdateOperationId,
          );
          logContainer.info('Self-update helper is running after its start response was lost');
        }
      }
    }
  } catch (e: unknown) {
    clearObservedCompletionWait();
    if (e instanceof RetainSelfUpdateLifecycleError || e instanceof ObservedHelperTerminalError) {
      throw e;
    }
    logContainer.warn(
      `Failed to spawn helper container, rolling back: ${getErrorMessage(e, String(e))}`,
    );
    try {
      await newContainer.remove({ force: true });
    } catch {
      // best effort
    }
    await currentContainer.rename({ name: oldName });
    throw e;
  }

  const deadHelperContext: DeadHelperContext = {
    helperContainer,
    newContainer,
    currentContainer,
    oldName,
    logContainer,
  };
  const helperExitCheckDelayMs = dependencies.helperExitCheckDelayMs ?? HELPER_EXIT_CHECK_DELAY_MS;
  if (observeHelperCompletion) {
    let deadHelperReason: string;
    try {
      const outcome = await raceCompletionAgainstDeadHelper(
        getObservedCompletionPromise()!,
        findHelperDeadBeforeTakeover(deadHelperContext, {
          delayMs: helperExitCheckDelayMs,
          apiTimeoutMs: helperApiTimeoutMs,
        }),
      );
      if (outcome.deadHelperReason === undefined) {
        return acceptObservedHelperCompletion(outcome.completion, logContainer);
      }
      deadHelperReason = outcome.deadHelperReason;
    } catch (error: unknown) {
      if (!getErrorMessage(error).startsWith('Observed self-update helper completion timed out')) {
        throw error;
      }
      try {
        await finalizeObservedHelperOperation!(
          selfUpdateOperationId,
          'failed',
          getErrorMessage(error),
        );
      } catch (finalizeError: unknown) {
        throw new RetainSelfUpdateLifecycleError(
          selfUpdateOperationId,
          `Observed self-update helper stopped but its failure was not durably saved: ${getErrorMessage(finalizeError)}`,
        );
      }
      throw error;
    }
    try {
      return await rollBackDeadHelper(deadHelperReason, deadHelperContext);
    } finally {
      clearObservedCompletionWait();
    }
  } else {
    const earlyExitReason = await detectEarlyHelperExit(helperContainer, helperExitCheckDelayMs);
    if (earlyExitReason) {
      await rollBackDeadHelper(earlyExitReason, deadHelperContext);
    }
  }

  logContainer.info('Helper container started — process will terminate when old container stops');
  return true;
}

export {
  executeSelfUpdateTransition,
  findDockerSocketBind,
  pickHelperAccessSpec,
  resolveHelperDockerConnection,
  validateTcpDockerHost,
};
