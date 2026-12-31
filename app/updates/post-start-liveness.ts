/**
 * Post-start liveness verification.
 *
 * After Docker `start()` returns, the container has been launched but may
 * still exit immediately (bad command, broken entrypoint, missing dependency).
 * For images without a configured `HEALTHCHECK`, the existing health gate is
 * skipped — so an exit-on-launch was being treated as a successful update.
 *
 * This module sleeps a brief grace period after start, then re-inspects the
 * new container. If the container is no longer running, the caller throws and
 * the existing rollback machinery takes over. Containers WITH a healthcheck
 * also benefit: the healthcheck loop only watches `State.Health.Status` and
 * does not detect an early exit on its own.
 *
 * A container that has been removed, as an AutoRemove one is when it exits, fails
 * the check too.
 *
 * A restart policy hides an exit: the engine reports a crash-looping container
 * as running. A restart gets one more wait, because some apps exit once on
 * first start and then stay up.
 */

import {
  isDockerReadTimeout,
  retryStalledRead,
} from '../triggers/providers/docker/docker-read-deadline.js';
import { getErrorMessage, getErrorStatusCode } from '../util/error.js';
import { parseEnvNonNegativeInteger } from '../util/parse.js';
import { sleep as defaultSleep } from '../util/sleep.js';

export const DEFAULT_POST_START_LIVENESS_GRACE_MS = 2_000;
const MIN_POST_START_LIVENESS_GRACE_MS = 100;
const MIN_RESTART_SETTLE_MS = 5_000;
const REQUIRED_INSPECT_ATTEMPTS = 3;
const INSPECT_RETRY_DELAY_MS = 1_000;
const STALLED_INSPECT_ATTEMPTS = 3;

/** How long to watch a container that has already restarted once. */
export function getRestartSettleMs(graceMs: number): number {
  return Math.max(graceMs, MIN_RESTART_SETTLE_MS);
}

/**
 * Parse DD_UPDATE_POST_START_LIVENESS_GRACE_MS from the environment.
 *
 * Returns `undefined` when the variable is absent or empty (use the default).
 * Returns `0` when the variable is explicitly `"0"` (opt-out / disable check).
 * Returns the parsed positive integer (≥ 100) when a valid grace is set.
 * Throws a descriptive Error for invalid values so the process fails fast at
 * startup rather than silently ignoring operator intent.
 */
export function parsePostStartLivenessGraceMs(raw: string | undefined): number | undefined {
  const parsed = parseEnvNonNegativeInteger(raw, 'DD_UPDATE_POST_START_LIVENESS_GRACE_MS');
  if (parsed === undefined) {
    return undefined;
  }
  if (parsed === 0) {
    return 0;
  }
  if (parsed < MIN_POST_START_LIVENESS_GRACE_MS) {
    throw new Error(
      `DD_UPDATE_POST_START_LIVENESS_GRACE_MS must be 0 or at least ${MIN_POST_START_LIVENESS_GRACE_MS} (got "${raw}")`,
    );
  }
  return parsed;
}

const _rawGraceMs = parsePostStartLivenessGraceMs(
  process.env.DD_UPDATE_POST_START_LIVENESS_GRACE_MS,
);

export const POST_START_LIVENESS_GRACE_MS: number =
  _rawGraceMs === undefined ? DEFAULT_POST_START_LIVENESS_GRACE_MS : _rawGraceMs;

interface ContainerInspectionLike {
  RestartCount?: number;
  State?: {
    Running?: boolean;
    Restarting?: boolean;
    ExitCode?: number;
    Error?: string;
    Status?: string;
  };
}

interface ContainerHandleLike {
  inspect: () => Promise<ContainerInspectionLike | undefined>;
}

interface LoggerLike {
  info: (message: string) => void;
  warn: (message: string) => void;
  debug?: (message: string) => void;
}

export class PostStartLivenessFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PostStartLivenessFailedError';
  }
}

/** The check itself could not be made, so nothing is known about the container. */
export class PostStartUninspectableError extends PostStartLivenessFailedError {}

interface LivenessCheckArgs {
  container: ContainerHandleLike;
  containerName: string;
  graceMs: number;
  logger: LoggerLike;
  sleep?: (ms: number) => Promise<void>;
  /** Restarts a reused container already had. A new container starts at zero. */
  baselineRestartCount?: number;
  /** Fail when inspect keeps failing, for a caller whose next step can't be undone. */
  requireInspection?: boolean;
  /** Epoch ms the check has to be done by. Waits are cut short and retries stop there. */
  deadlineAt?: number;
}

function getRemainingMs(deadlineAt: number | undefined): number {
  return deadlineAt === undefined ? Number.POSITIVE_INFINITY : Math.max(0, deadlineAt - Date.now());
}

async function readStartedContainerState(
  args: LivenessCheckArgs,
  requireRunningState: boolean,
): Promise<ContainerInspectionLike | undefined> {
  const inspection = await retryStalledRead(
    () => args.container.inspect(),
    `Inspect of container ${args.containerName}`,
    STALLED_INSPECT_ATTEMPTS,
    () => getRemainingMs(args.deadlineAt),
  );
  const hasRunningState =
    typeof inspection?.State?.Running === 'boolean' || inspection?.State?.Restarting === true;
  if (requireRunningState && !hasRunningState) {
    throw new Error('Docker did not report whether the container is running');
  }
  return inspection;
}

async function inspectStartedContainer(
  args: LivenessCheckArgs,
  sleep: (ms: number) => Promise<void>,
  requireRunningState: boolean,
): Promise<ContainerInspectionLike | undefined> {
  const attempts = args.requireInspection ? REQUIRED_INSPECT_ATTEMPTS : 1;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readStartedContainerState(args, requireRunningState);
    } catch (error: unknown) {
      if ((!args.requireInspection || requireRunningState) && getErrorStatusCode(error) === 404) {
        throw new PostStartLivenessFailedError(
          `Container ${args.containerName} was removed within ${args.graceMs}ms of start (an AutoRemove container that exits is removed too)`,
        );
      }
      const message = `Unable to verify post-start liveness for container ${args.containerName} (${getErrorMessage(error)})`;
      // A stalled inspect has had its tries already.
      if (
        !isDockerReadTimeout(error) &&
        attempt < attempts &&
        getRemainingMs(args.deadlineAt) > 0
      ) {
        await sleep(INSPECT_RETRY_DELAY_MS);
        continue;
      }
      if (args.requireInspection) {
        throw new PostStartUninspectableError(message);
      }
      args.logger.warn(message);
      return undefined;
    }
  }
}

function getExitedError(
  containerName: string,
  graceMs: number,
  state: NonNullable<ContainerInspectionLike['State']>,
): PostStartLivenessFailedError {
  const exitCode = typeof state.ExitCode === 'number' ? state.ExitCode : undefined;
  const stateError = typeof state.Error === 'string' && state.Error.length > 0 ? state.Error : '';
  const status = typeof state.Status === 'string' ? state.Status : 'exited';
  const detail = stateError
    ? ` (${stateError})`
    : exitCode !== undefined
      ? ` with exit code ${exitCode}`
      : '';
  return new PostStartLivenessFailedError(
    `Container ${containerName} exited within ${graceMs}ms of start (status: ${status})${detail}`,
  );
}

/** The exit code is only meaningful while the container is down; a start resets it. */
export function getDownExitCode(
  ...inspections: (ContainerInspectionLike | undefined)[]
): number | undefined {
  return inspections
    .map((inspection) => inspection?.State)
    .find(
      (state) =>
        (state?.Running === false || state?.Restarting === true) &&
        typeof state.ExitCode === 'number',
    )?.ExitCode;
}

/**
 * Sleep `graceMs`, then inspect the container. Throw a
 * `PostStartLivenessFailedError` when the container is no longer running
 * (exit during the grace window). A container that restarted is watched once
 * more and fails only if it is down, restarting, or restarted again. When
 * `graceMs` is `0` the check is a no-op.
 *
 * Inspect failures are tolerated unless `requireInspection` is set.
 */
export async function verifyContainerStillRunning(args: LivenessCheckArgs): Promise<void> {
  if (args.graceMs > 0) {
    await checkContainerStillRunning(args, false);
  }
}

/** Require a usable inspection before an update removes its previous container. */
export function verifyReplacementStillRunning(
  args: Omit<LivenessCheckArgs, 'requireInspection'>,
): Promise<void> {
  return checkContainerStillRunning({ ...args, requireInspection: true }, true);
}

async function checkContainerStillRunning(
  args: LivenessCheckArgs,
  requireRunningState: boolean,
): Promise<void> {
  const { containerName, graceMs, logger, baselineRestartCount = 0 } = args;
  const baseSleep = args.sleep ?? defaultSleep;
  const sleep = (ms: number) => baseSleep(Math.min(ms, getRemainingMs(args.deadlineAt)));
  if (graceMs > 0) {
    await sleep(graceMs);
  }

  const first = await inspectStartedContainer(args, sleep, requireRunningState);
  const firstState = first?.State;
  const firstRestartCount = first?.RestartCount;
  // Down and not restarting: Docker has given up on it, whatever its restart history.
  if (firstState?.Running === false && firstState.Restarting !== true) {
    throw getExitedError(containerName, graceMs, firstState);
  }
  const restarted =
    firstState?.Restarting === true ||
    (typeof firstRestartCount === 'number' && firstRestartCount > baselineRestartCount);
  if (!restarted) {
    return;
  }
  if (args.requireInspection && getRemainingMs(args.deadlineAt) === 0) {
    throw new PostStartLivenessFailedError(
      `Container ${containerName} restarted after start and there is no time left to watch it`,
    );
  }

  const settleMs = getRestartSettleMs(graceMs);
  logger.warn(`Container ${containerName} restarted after start, checking again in ${settleMs}ms`);
  await sleep(settleMs);

  const second = await inspectStartedContainer(args, sleep, requireRunningState);
  const secondRestartCount = second?.RestartCount;
  const stillFailing =
    second?.State?.Running === false ||
    second?.State?.Restarting === true ||
    (typeof firstRestartCount === 'number' &&
      typeof secondRestartCount === 'number' &&
      secondRestartCount > firstRestartCount);
  if (!stillFailing) {
    return;
  }

  const restartCount = secondRestartCount ?? firstRestartCount;
  const exitCode = getDownExitCode(second, first);
  const countDetail = restartCount === undefined ? '' : ` (restart count ${restartCount})`;
  const exitDetail = exitCode === undefined ? '' : ` with exit code ${exitCode}`;
  throw new PostStartLivenessFailedError(
    `Container ${containerName} is restarting repeatedly after start${countDetail}${exitDetail}`,
  );
}
