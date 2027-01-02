import { containerStopArgs } from '../agent/portwing-request-timeout.js';
import type { Container } from '../model/container.js';
import type Docker from '../triggers/providers/docker/Docker.js';
import { readWithDeadline } from '../triggers/providers/docker/docker-read-deadline.js';
import {
  getDrydockPidNamespaceRefusal,
  restartSharedNamespaceSharers,
  type SharedNamespaceContainerSpec,
  type SharerRecord,
} from '../triggers/providers/docker/SharedNamespaceDependents.js';
import { getErrorStatusCode } from '../util/error.js';
import { buildContainerLockKey, withContainerUpdateLocks } from './update-locks.js';

export type LifecycleInspection = SharedNamespaceContainerSpec & {
  State?: { Status?: string; Health?: { Status?: string } };
};

type Handle = {
  start: () => Promise<void>;
  stop: (options?: { t: number }) => Promise<void>;
  restart: (options?: { t: number }) => Promise<void>;
  inspect: () => Promise<LifecycleInspection>;
};

export type LifecycleDockerApi = {
  getContainer: (id: string) => Handle;
};

type LifecycleTarget = Pick<Container, 'id' | 'name' | 'watcher'>;

async function resolveTarget(
  dockerApi: LifecycleDockerApi,
  trigger: Docker,
  container: LifecycleTarget,
  method: 'stop' | 'restart',
) {
  try {
    const handle = await dockerApi.getContainer(container.id);
    return { handle, id: container.id, spec: await readWithDeadline(handle.inspect(), 'inspect') };
  } catch (error: unknown) {
    if (method !== 'restart' || getErrorStatusCode(error) !== 404 || !trigger.getCurrentContainer) {
      throw error;
    }
    // This lookup follows the old-to-new IDs recorded by Drydock on this watcher.
    // A name alone cannot establish ownership of a replacement.
    const replacement: Handle = await trigger.getCurrentContainer(dockerApi, container);
    const spec = await readWithDeadline(replacement.inspect(), 'inspect replacement');
    if (!spec.Id || spec.Id === container.id || spec.Name?.replace(/^\//, '') !== container.name) {
      throw error;
    }
    return { handle: await dockerApi.getContainer(spec.Id), id: spec.Id, spec };
  }
}

type LifecycleLogger = { info: (message: string) => void; warn: (message: string) => void };

async function checkLifecycleNamespace(
  dockerApi: LifecycleDockerApi,
  target: string | SharedNamespaceContainerSpec,
  method: 'stop' | 'restart',
  log: LifecycleLogger,
): Promise<SharerRecord | undefined> {
  let record: SharerRecord | undefined;
  const refusal = await getDrydockPidNamespaceRefusal(dockerApi, target, log, {
    stops: method === 'stop' ? 'owner' : 'namespace-sharers',
    onChecked: (sharers) => {
      record = sharers;
    },
  });
  if (refusal) {
    throw refusal;
  }
  return record;
}

function runningSharerNames(record: SharerRecord | undefined): string[] {
  return [...(record?.sharers.values() ?? [])]
    .filter((sharer) => sharer.State?.Running === true)
    .map(({ Name }) => Name.replace(/^\//, ''));
}

type LifecycleOptions = {
  log: LifecycleLogger;
  beforeRestart?: (inspection: LifecycleInspection) => boolean;
};

type LifecycleRequest = {
  trigger: Docker;
  dockerApi: LifecycleDockerApi;
  container: LifecycleTarget;
  method: 'stop' | 'restart';
  options: LifecycleOptions;
};

type LifecycleResult = { handle: Handle; details?: string; skipped?: true };

async function executeLifecycleAction(
  request: LifecycleRequest,
  sharerKeys: ReadonlySet<string>,
): Promise<LifecycleResult> {
  const {
    trigger,
    dockerApi,
    container,
    method,
    options: { log, beforeRestart },
  } = request;
  const keysFor = (name: string) => buildContainerLockKey({ watcher: container.watcher, name });
  const {
    handle: dockerContainer,
    id,
    spec,
  } = await resolveTarget(dockerApi, trigger, container, method);
  const record = await checkLifecycleNamespace(
    dockerApi,
    { ...spec, Id: id, Name: spec.Name ?? container.name },
    method,
    log,
  );
  const names = runningSharerNames(record);
  if (method === 'stop') {
    await dockerContainer.stop(...containerStopArgs(spec));
    return {
      handle: dockerContainer,
      details: names.length
        ? `Still running and sharing its network, PID or IPC namespace: ${names.join(', ')}`
        : undefined,
    };
  }
  if (names.some((name) => !sharerKeys.has(keysFor(name)))) {
    throw new Error(
      `The containers sharing a namespace with ${container.name} changed while preparing to restart it. Try again.`,
    );
  }
  if (beforeRestart && !beforeRestart(spec)) {
    return { handle: dockerContainer, skipped: true as const };
  }
  await dockerContainer.restart(...containerStopArgs(spec));
  if (!names.length) {
    return { handle: dockerContainer };
  }
  const failures = await restartSharedNamespaceSharers({
    dockerApi,
    ownerId: id,
    containerName: container.name,
    logContainer: log,
    record,
    onlyRecordedRunning: true,
    graceMs: trigger.postStartLivenessGraceMs,
  });
  return { handle: dockerContainer, details: failures.length ? failures.join('; ') : undefined };
}

export async function runContainerLifecycleAction(
  trigger: Docker,
  dockerApi: LifecycleDockerApi,
  container: LifecycleTarget,
  method: 'stop' | 'restart',
  options: LifecycleOptions,
): Promise<LifecycleResult> {
  const keysFor = (name: string) => buildContainerLockKey({ watcher: container.watcher, name });
  const names =
    method === 'restart'
      ? runningSharerNames(
          await checkLifecycleNamespace(dockerApi, container.name, method, options.log),
        )
      : [];
  const sharerKeys = new Set(names.map(keysFor));
  const run = () =>
    executeLifecycleAction({ trigger, dockerApi, container, method, options }, sharerKeys);
  // Only a restart that brings sharers back has more than this container to protect.
  return sharerKeys.size > 0
    ? withContainerUpdateLocks([keysFor(container.name), ...sharerKeys], run, {
        bypassGlobalCap: true,
      })
    : run();
}
