import Dockerode from 'dockerode';
import {
  DEFAULT_POST_START_LIVENESS_GRACE_MS,
  parsePostStartLivenessGraceMs,
  verifyContainerStillRunning,
} from '../../../updates/post-start-liveness.js';
import { getErrorMessage, getErrorStatusCode } from '../../../util/error.js';
import { toPositiveInteger } from '../../../util/parse.js';
import { sleep } from '../../../util/sleep.js';
import { disableSocketRedirects } from '../../../watchers/providers/docker/disable-socket-redirects.js';
import { probeSocketApiVersion } from '../../../watchers/providers/docker/socket-version-probe.js';
import { waitForExecStream } from '../exec-stream.js';
import {
  DEFAULT_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS,
  SELF_UPDATE_HELPER_ROLLED_BACK_EXIT_CODE,
  validateTcpDockerHost,
} from './SelfUpdateTransitionShared.js';
import { finalizeSelfUpdateOperation } from './self-update-finalize-client.js';
import {
  SELF_UPDATE_HEALTH_TIMEOUT_MS,
  SELF_UPDATE_POLL_INTERVAL_MS,
  SELF_UPDATE_START_TIMEOUT_MS,
} from './self-update-timeouts.js';

// Kept back from the helper's deadline so a failed liveness check can still roll back.
const ROLLBACK_RESERVE_MS = 10_000;

type SelfUpdateControllerConfig = {
  opId: string;
  oldContainerId: string;
  oldContainerName: string;
  newContainerId: string;
  finalizeUrl: string;
  finalizeSecret: string;
  completionMode: 'observer' | 'target-callback';
  // Set only when Docker supervises the helper with a bounded on-failure restart policy.
  helperName?: string;
  startTimeoutMs: number;
  healthTimeoutMs: number;
  pollIntervalMs: number;
  helperCompletionTimeoutMs: number;
  postStartLivenessGraceMs: number;
};

type ErrorWithStatusCode = {
  statusCode?: number;
  status?: number;
  reason?: string;
  json?: {
    message?: unknown;
  };
};

type ContainerInspectState = {
  State?: {
    Running?: boolean;
    Health?: {
      Status?: string;
    };
  };
  Name?: string;
  RestartCount?: number;
};

type ContainerExecStream = {
  once?: (event: string, callback: (error?: unknown) => void) => void;
  removeListener: (event: string, callback: (error?: unknown) => void) => void;
  resume?: () => void;
};

type ContainerExecResult = {
  ExitCode?: number;
};

type ContainerExecHandle = {
  start: (options: { Detach: boolean; Tty: boolean }) => Promise<ContainerExecStream>;
  inspect: () => Promise<ContainerExecResult>;
};

type SelfUpdateTerminalFinalizePayload = {
  status: 'succeeded' | 'rolled-back';
  phase: 'succeeded' | 'rolled-back';
  lastError?: string;
};

class SelfUpdateRollbackCompletedError extends Error {}

function getRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function readConfigFromEnv(): SelfUpdateControllerConfig {
  const completionMode =
    process.env.DD_SELF_UPDATE_COMPLETION_MODE === 'observer' ? 'observer' : 'target-callback';
  const helperCompletionTimeoutMs = toPositiveInteger(
    process.env.DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS,
    DEFAULT_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS,
  );
  const graceMs =
    parsePostStartLivenessGraceMs(process.env.DD_SELF_UPDATE_POST_START_LIVENESS_GRACE_MS) ??
    DEFAULT_POST_START_LIVENESS_GRACE_MS;
  return {
    opId: process.env.DD_SELF_UPDATE_OP_ID || 'unknown',
    oldContainerId: getRequiredEnv('DD_SELF_UPDATE_OLD_CONTAINER_ID'),
    oldContainerName: process.env.DD_SELF_UPDATE_OLD_CONTAINER_NAME || 'drydock',
    newContainerId: getRequiredEnv('DD_SELF_UPDATE_NEW_CONTAINER_ID'),
    finalizeUrl: getRequiredEnv('DD_SELF_UPDATE_FINALIZE_URL'),
    finalizeSecret: getRequiredEnv('DD_SELF_UPDATE_FINALIZE_SECRET'),
    completionMode,
    helperName: process.env.DD_SELF_UPDATE_HELPER_NAME || undefined,
    startTimeoutMs: toPositiveInteger(
      process.env.DD_SELF_UPDATE_START_TIMEOUT_MS,
      SELF_UPDATE_START_TIMEOUT_MS,
    ),
    healthTimeoutMs: toPositiveInteger(
      process.env.DD_SELF_UPDATE_HEALTH_TIMEOUT_MS,
      SELF_UPDATE_HEALTH_TIMEOUT_MS,
    ),
    pollIntervalMs: toPositiveInteger(
      process.env.DD_SELF_UPDATE_POLL_INTERVAL_MS,
      SELF_UPDATE_POLL_INTERVAL_MS,
    ),
    helperCompletionTimeoutMs,
    // Leaves room to watch a restart inside a short helper deadline.
    postStartLivenessGraceMs: Math.min(graceMs, Math.ceil(helperCompletionTimeoutMs / 4)),
  };
}

function isContainerAlreadyStoppedError(error: unknown): boolean {
  const statusCode = getErrorStatusCode(error);
  if (statusCode === 304) {
    return true;
  }
  const message = getErrorMessage(error, '').toLowerCase();
  return message.includes('is not running') || message.includes('already stopped');
}

function isContainerAlreadyStartedError(error: unknown): boolean {
  const statusCode = getErrorStatusCode(error);
  if (statusCode === 304) {
    return true;
  }
  const message = getErrorMessage(error, '').toLowerCase();
  return message.includes('already started');
}

function isContainerNotFoundError(error: unknown): boolean {
  const statusCode = getErrorStatusCode(error);
  if (statusCode === 404) {
    return true;
  }
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const errorWithStatusCode = error as ErrorWithStatusCode;
  const message = [
    getErrorMessage(error, ''),
    errorWithStatusCode.reason,
    errorWithStatusCode.json?.message,
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();
  return message.includes('no such container');
}

function hasHealthcheck(containerInspect: ContainerInspectState): boolean {
  return Boolean(containerInspect.State?.Health);
}

function normalizeContainerName(name: string | undefined): string {
  if (!name) {
    return '';
  }
  return name.startsWith('/') ? name.slice(1) : name;
}

async function waitForPredicate(
  checkFn: () => Promise<{ ok: boolean; details?: string }>,
  timeoutMs: number,
  pollIntervalMs: number,
  failureMessage: string,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const checkResult = await checkFn();
    if (checkResult.ok) {
      return;
    }
    await sleep(pollIntervalMs);
  }
  throw new Error(failureMessage);
}

class SelfUpdateController {
  docker: Dockerode;

  config: SelfUpdateControllerConfig;

  // Set once the run has settled for good (success, or a rollback that restored the old
  // container), so a supervised helper removes itself instead of being restarted.
  terminalOutcomeReached = false;

  readonly startedAt = Date.now();

  constructor(config: SelfUpdateControllerConfig, docker: Dockerode) {
    this.docker = docker;
    this.config = config;
  }

  logState(state: string, details?: string): void {
    const suffix = details ? ` - ${details}` : '';
    globalThis.console.log(`[self-update:${this.config.opId}] ${state}${suffix}`);
  }

  async inspectContainer(containerId: string): Promise<ContainerInspectState> {
    return this.docker.getContainer(containerId).inspect();
  }

  async stopOldContainer(): Promise<void> {
    this.logState('STOP_OLD');
    const oldContainer = this.docker.getContainer(this.config.oldContainerId);
    try {
      await oldContainer.stop();
    } catch (error: unknown) {
      if (isContainerNotFoundError(error)) {
        this.logState('STOP_OLD_ALREADY_REMOVED', getErrorMessage(error, String(error)));
        return;
      }
      if (!isContainerAlreadyStoppedError(error)) {
        throw error;
      }
    }
  }

  async waitOldContainerStopped(): Promise<void> {
    this.logState('WAIT_OLD_STOPPED');
    await waitForPredicate(
      async () => {
        let containerInspect: ContainerInspectState;
        try {
          containerInspect = await this.inspectContainer(this.config.oldContainerId);
        } catch (error: unknown) {
          if (isContainerNotFoundError(error)) {
            return { ok: true, details: 'old container already removed' };
          }
          throw error;
        }
        return {
          ok: !containerInspect?.State?.Running,
          details: `old-running=${String(containerInspect?.State?.Running)}`,
        };
      },
      this.config.startTimeoutMs,
      this.config.pollIntervalMs,
      `Timed out waiting for old container ${this.config.oldContainerId} to stop`,
    );
  }

  async startNewContainer(): Promise<void> {
    this.logState('START_NEW');
    const newContainer = this.docker.getContainer(this.config.newContainerId);
    try {
      await newContainer.start();
    } catch (error: unknown) {
      if (!isContainerAlreadyStartedError(error)) {
        throw error;
      }
    }
  }

  async waitNewContainerRunning(): Promise<void> {
    this.logState('WAIT_NEW_RUNNING');
    await waitForPredicate(
      async () => {
        const containerInspect = await this.inspectContainer(this.config.newContainerId);
        return {
          ok: Boolean(containerInspect?.State?.Running),
          details: `new-running=${String(containerInspect?.State?.Running)}`,
        };
      },
      this.config.startTimeoutMs,
      this.config.pollIntervalMs,
      `Timed out waiting for new container ${this.config.newContainerId} to enter running state`,
    );
  }

  async waitNewContainerHealthy(): Promise<void> {
    const initialInspect = await this.inspectContainer(this.config.newContainerId);
    if (!hasHealthcheck(initialInspect)) {
      this.logState('HEALTH_GATE', 'Skipped (container has no healthcheck)');
      await this.verifyNewContainerStaysUp();
      return;
    }

    this.logState('HEALTH_GATE');
    await waitForPredicate(
      async () => {
        const containerInspect = await this.inspectContainer(this.config.newContainerId);
        const healthStatus = containerInspect?.State?.Health?.Status;
        if (healthStatus === 'healthy') {
          return { ok: true, details: 'healthy' };
        }
        if (healthStatus === 'unhealthy') {
          throw new Error(`New container became unhealthy (${this.config.newContainerId})`);
        }
        return { ok: false, details: `health=${healthStatus || 'none'}` };
      },
      this.config.healthTimeoutMs,
      this.config.pollIntervalMs,
      `Timed out waiting for new container ${this.config.newContainerId} to become healthy`,
    );
  }

  /** When the liveness check has to be over, so the hard deadline leaves time to roll back. */
  getLivenessDeadline(): number {
    const { helperCompletionTimeoutMs } = this.config;
    const reserveMs = Math.min(ROLLBACK_RESERVE_MS, Math.ceil(helperCompletionTimeoutMs / 2));
    return this.startedAt + helperCompletionTimeoutMs - reserveMs;
  }

  /** With no healthcheck this is the last look before the old container is removed. */
  async verifyNewContainerStaysUp(): Promise<void> {
    const logLiveness = (message: string) => this.logState('LIVENESS', message);
    await verifyContainerStillRunning({
      container: this.docker.getContainer(this.config.newContainerId),
      containerName: this.config.oldContainerName,
      graceMs: this.config.postStartLivenessGraceMs,
      logger: { info: logLiveness, warn: logLiveness },
      requireInspection: true,
      deadlineAt: this.getLivenessDeadline(),
    });
  }

  async commitUpdate(): Promise<string | undefined> {
    this.logState('COMMIT');
    const oldContainer = this.docker.getContainer(this.config.oldContainerId);
    try {
      await oldContainer.remove({ force: true });
      return undefined;
    } catch (error: unknown) {
      const errorMessage = getErrorMessage(error, String(error));
      if (isContainerNotFoundError(error)) {
        this.logState('COMMIT_OLD_ALREADY_REMOVED', errorMessage);
        return undefined;
      }

      const cleanupError = `cleanup_old_failed: ${errorMessage}`;
      this.logState('COMMIT_OLD_REMOVE_FAILED', cleanupError);
      return cleanupError;
    }
  }

  async waitForExecStream(execStream: ContainerExecStream): Promise<void> {
    await waitForExecStream(execStream);
  }

  buildFinalizeExecEnv(payload: SelfUpdateTerminalFinalizePayload): string[] {
    return [
      `DD_SELF_UPDATE_FINALIZE_URL=${this.config.finalizeUrl}`,
      `DD_SELF_UPDATE_FINALIZE_SECRET=${this.config.finalizeSecret}`,
      `DD_SELF_UPDATE_OPERATION_ID=${this.config.opId}`,
      `DD_SELF_UPDATE_STATUS=${payload.status}`,
      `DD_SELF_UPDATE_PHASE=${payload.phase}`,
      ...(payload.lastError ? [`DD_SELF_UPDATE_LAST_ERROR=${payload.lastError}`] : []),
    ];
  }

  async runFinalizeCallbackInContainer(
    targetContainerId: string,
    payload: SelfUpdateTerminalFinalizePayload,
  ): Promise<void> {
    const targetContainer = this.docker.getContainer(targetContainerId);
    const execHandle = (await targetContainer.exec({
      AttachStdout: true,
      AttachStderr: true,
      Cmd: ['node', 'dist/triggers/providers/docker/self-update-finalize-entrypoint.js'],
      Env: this.buildFinalizeExecEnv(payload),
    })) as ContainerExecHandle;
    const execStream = await execHandle.start({ Detach: false, Tty: false });
    execStream.resume?.();
    await this.waitForExecStream(execStream);
    const execResult = await execHandle.inspect();
    if (execResult.ExitCode === 0) {
      return;
    }
    throw new Error(
      `Self-update finalize callback failed for ${this.config.opId} with exit code ${execResult.ExitCode}`,
    );
  }

  async maybeFinalizeCallbackInContainer(
    targetContainerId: string,
    payload: SelfUpdateTerminalFinalizePayload,
  ): Promise<void> {
    try {
      await this.runFinalizeCallbackInContainer(targetContainerId, payload);
    } catch (error: unknown) {
      this.logState('FINALIZE_FAILED', getErrorMessage(error, String(error)));
    }
  }

  async finalizeFromHelper(payload: SelfUpdateTerminalFinalizePayload): Promise<void> {
    await finalizeSelfUpdateOperation({
      finalizeUrl: this.config.finalizeUrl,
      finalizeSecret: this.config.finalizeSecret,
      operationId: this.config.opId,
      status: payload.status,
      phase: payload.phase,
      ...(payload.lastError ? { lastError: payload.lastError } : {}),
      timeoutMs: this.config.helperCompletionTimeoutMs,
      retryIntervalMs: this.config.pollIntervalMs,
    });
  }

  async restoreOldContainerName(oldContainer: Dockerode.Container): Promise<void> {
    const oldContainerInspect = await oldContainer.inspect();
    const currentName = normalizeContainerName(oldContainerInspect?.Name);
    if (!currentName || currentName === this.config.oldContainerName) {
      return;
    }

    this.logState('ROLLBACK_RESTORE_NAME', `${currentName} -> ${this.config.oldContainerName}`);
    await oldContainer.rename({ name: this.config.oldContainerName });
  }

  async rollback(error: unknown): Promise<never> {
    const reason = getErrorMessage(error, String(error));
    const oldContainer = this.docker.getContainer(this.config.oldContainerId);
    const newContainer = this.docker.getContainer(this.config.newContainerId);
    let rollbackRestoreSucceeded = true;
    let rollbackRestartSucceeded = true;

    // With no old container there is nothing to restore, so removing the candidate would
    // leave nothing running.
    try {
      await oldContainer.inspect();
    } catch (inspectError: unknown) {
      if (isContainerNotFoundError(inspectError)) {
        this.logState(
          'ROLLBACK_SKIPPED_OLD_MISSING',
          `${reason}; old container ${this.config.oldContainerId} no longer exists, keeping the new container`,
        );
        throw error;
      }
    }

    try {
      this.logState('CLEANUP_CANDIDATE');
      await newContainer.remove({ force: true });
    } catch (cleanupError: unknown) {
      this.logState(
        'CLEANUP_CANDIDATE_FAILED',
        getErrorMessage(cleanupError, String(cleanupError)),
      );
    }

    try {
      await this.restoreOldContainerName(oldContainer);
    } catch (restoreNameError: unknown) {
      rollbackRestoreSucceeded = false;
      this.logState(
        'ROLLBACK_RESTORE_NAME_FAILED',
        getErrorMessage(restoreNameError, String(restoreNameError)),
      );
    }

    this.logState('ROLLBACK_START_OLD', reason);
    try {
      await oldContainer.start();
    } catch (rollbackError: unknown) {
      if (!isContainerAlreadyStartedError(rollbackError)) {
        rollbackRestartSucceeded = false;
        this.logState(
          'ROLLBACK_START_OLD_FAILED',
          getErrorMessage(rollbackError, String(rollbackError)),
        );
      }
    }

    if (rollbackRestoreSucceeded && rollbackRestartSucceeded) {
      this.terminalOutcomeReached = true;
      if (this.config.completionMode === 'observer') {
        await this.finalizeFromHelper({
          status: 'rolled-back',
          phase: 'rolled-back',
          lastError: reason,
        });
        throw new SelfUpdateRollbackCompletedError(reason);
      }
      await this.maybeFinalizeCallbackInContainer(this.config.oldContainerId, {
        status: 'rolled-back',
        phase: 'rolled-back',
        lastError: reason,
      });
    }

    this.logState('FAILED_WITH_ROLLBACK', reason);
    throw error;
  }

  /**
   * True when Docker restarted this helper after it died (OOM kill, daemon restart, a
   * crash or the hard deadline). Only a helper created with a restart policy knows its
   * own name, so any other helper reports false and never inspects itself.
   */
  async wasRestartedByDocker(): Promise<boolean> {
    const { helperName } = this.config;
    if (!helperName) {
      return false;
    }
    try {
      const helperInspect = await this.inspectContainer(helperName);
      return (helperInspect.RestartCount ?? 0) > 0;
    } catch (error: unknown) {
      this.logState('RESUME_HELPER_INSPECT_FAILED', getErrorMessage(error, String(error)));
      return false;
    }
  }

  /**
   * Decide what a restarted helper does with the state its dead predecessor left.
   * - old container gone: the commit already happened, finish forward.
   * - old container running under its real name: an earlier run already rolled back and
   *   restored it, so stopping it again would take Drydock down for nothing.
   * - old container running under its `-old-` name: the predecessor died before the stop.
   * - old container stopped and the new one running: carry on to the health gate. The
   *   gate, not the interruption, decides whether the new container stays.
   * - old container stopped and the new one missing or not running: nothing can finish
   *   the update, so throw and let the rollback restore and restart the old container.
   */
  async recoverInterruptedRun(): Promise<'continue' | 'already-restored'> {
    this.logState('RESUME_AFTER_RESTART');
    let oldInspect: ContainerInspectState;
    try {
      oldInspect = await this.inspectContainer(this.config.oldContainerId);
    } catch (error: unknown) {
      if (isContainerNotFoundError(error)) {
        this.logState('RESUME_OLD_MISSING', getErrorMessage(error, String(error)));
        return 'continue';
      }
      throw error;
    }

    if (oldInspect.State?.Running) {
      if (normalizeContainerName(oldInspect.Name) === this.config.oldContainerName) {
        this.logState('RESUME_OLD_ALREADY_RESTORED');
        return 'already-restored';
      }
      return 'continue';
    }

    let newRunning = false;
    try {
      const newInspect = await this.inspectContainer(this.config.newContainerId);
      newRunning = Boolean(newInspect.State?.Running);
    } catch (error: unknown) {
      if (!isContainerNotFoundError(error)) {
        throw error;
      }
    }
    if (newRunning) {
      this.logState('RESUME_NEW_RUNNING');
      return 'continue';
    }
    throw new Error(
      `Self-update helper was interrupted after the old container stopped and new container ${this.config.newContainerId} is not running`,
    );
  }

  /**
   * A restart-supervised helper is created without AutoRemove (Docker refuses to combine
   * it with a restart policy), so it deletes itself once its work is settled. Removing a
   * running container kills this process, which is why it is the last thing that runs.
   */
  async removeHelperContainer(): Promise<void> {
    const { helperName } = this.config;
    if (!helperName) {
      return;
    }
    this.logState('REMOVE_HELPER');
    try {
      await this.docker.getContainer(helperName).remove({ force: true });
    } catch (error: unknown) {
      this.logState('REMOVE_HELPER_FAILED', getErrorMessage(error, String(error)));
    }
  }

  async run(): Promise<void> {
    try {
      await this.runPhases();
    } finally {
      if (this.terminalOutcomeReached) {
        await this.removeHelperContainer();
      }
    }
  }

  async runPhases(): Promise<void> {
    this.logState(
      'PREPARE',
      `old=${this.config.oldContainerName}(${this.config.oldContainerId}), new=${this.config.newContainerId}`,
    );
    let commitLastError: string | undefined;
    try {
      if (
        (await this.wasRestartedByDocker()) &&
        (await this.recoverInterruptedRun()) === 'already-restored'
      ) {
        this.terminalOutcomeReached = true;
        return;
      }
      await this.stopOldContainer();
      await this.waitOldContainerStopped();
      await this.startNewContainer();
      await this.waitNewContainerRunning();
      await this.waitNewContainerHealthy();
      commitLastError = await this.commitUpdate();
    } catch (error: unknown) {
      await this.rollback(error);
    }
    if (this.config.completionMode === 'observer') {
      await this.finalizeFromHelper({
        status: 'succeeded',
        phase: 'succeeded',
        ...(commitLastError ? { lastError: commitLastError } : {}),
      });
    } else {
      await this.maybeFinalizeCallbackInContainer(this.config.newContainerId, {
        status: 'succeeded',
        phase: 'succeeded',
        ...(commitLastError ? { lastError: commitLastError } : {}),
      });
    }
    this.logState('SUCCEEDED');
    this.terminalOutcomeReached = true;
  }
}

export async function runSelfUpdateController(): Promise<void> {
  const config = readConfigFromEnv();
  let dockerOpts: Dockerode.DockerOptions;
  let useSocketRedirects = false;
  const tcpHost = process.env.DD_SELF_UPDATE_DOCKER_HOST;
  if (typeof tcpHost === 'string' && tcpHost.length > 0) {
    validateTcpDockerHost(tcpHost);
    const port = Number(process.env.DD_SELF_UPDATE_DOCKER_PORT) || 2375;
    const protocol = (process.env.DD_SELF_UPDATE_DOCKER_PROTOCOL ||
      'http') as Dockerode.DockerOptions['protocol'];
    globalThis.console.log(`[self-update] connecting to Docker via TCP: ${tcpHost}:${port}`);
    dockerOpts = { host: tcpHost, port, protocol };
  } else {
    const socketPath = '/var/run/docker.sock';
    const apiVersion = await probeSocketApiVersion(socketPath);
    dockerOpts = { socketPath };
    if (apiVersion) {
      dockerOpts.version = `v${apiVersion}`;
    }
    useSocketRedirects = true;
  }
  const docker = new Dockerode(dockerOpts);
  if (useSocketRedirects) {
    disableSocketRedirects(docker);
  }
  const controller = new SelfUpdateController(config, docker);
  await controller.run();
}

export async function runSelfUpdateControllerEntrypoint(
  runner: () => Promise<void> = runSelfUpdateController,
  terminate: (exitCode: number) => never = process.exit,
): Promise<void> {
  const observerMode = process.env.DD_SELF_UPDATE_COMPLETION_MODE === 'observer';
  // A supervised helper dies on a hung Docker call and Docker restarts it, so the restart
  // resumes or rolls back instead of leaving the old container stopped behind a stuck helper.
  const restartSupervised = Boolean(process.env.DD_SELF_UPDATE_HELPER_NAME);
  const helperCompletionTimeoutMs = toPositiveInteger(
    process.env.DD_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS,
    DEFAULT_SELF_UPDATE_HELPER_COMPLETION_TIMEOUT_MS,
  );
  const hardDeadline =
    observerMode || restartSupervised
      ? setTimeout(() => {
          globalThis.console.error(
            `[self-update] helper hard deadline reached after ${helperCompletionTimeoutMs}ms`,
          );
          terminate(1);
        }, helperCompletionTimeoutMs)
      : undefined;
  try {
    await runner();
  } catch (error: unknown) {
    if (error instanceof SelfUpdateRollbackCompletedError) {
      process.exitCode = SELF_UPDATE_HELPER_ROLLED_BACK_EXIT_CODE;
      return;
    }
    globalThis.console.error(
      `[self-update] controller failed: ${getErrorMessage(error, String(error))}`,
    );
    process.exitCode = 1;
  } finally {
    if (hardDeadline) {
      clearTimeout(hardDeadline);
    }
  }
}

export {
  getRequiredEnv as testable_getRequiredEnv,
  SELF_UPDATE_HELPER_ROLLED_BACK_EXIT_CODE,
  toPositiveInteger as testable_parsePositiveInt,
};
