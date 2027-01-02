import { watch } from 'node:fs';
import path from 'node:path';
import {
  emitContainerRollbackFailed,
  emitContainerRolledBack,
  emitContainerUpdateFailed,
} from '../../../event/index.js';
import log from '../../../log/index.js';
import { isRollbackContainerName } from '../../../model/container.js';
import { getState } from '../../../registry/index.js';
import * as containerStore from '../../../store/container.js';
import { type Database, openDatabase } from '../../../store/db/driver.js';
import { migrate } from '../../../store/db/migrations.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import {
  createMigratedMemoryDatabase,
  createTemporaryStoreDirectory,
} from '../../../test/sqlite-db.js';
import { recoverInProgressOperationsOnStartup } from '../../../updates/recovery.js';
import { sleep } from '../../../util/sleep.js';
import Docker from '../docker/Docker.js';
import Dockercompose from './Dockercompose.js';
import {
  makeCompose,
  makeContainer,
  setupDockercomposeTestContext,
} from './Dockercompose.test.helpers.js';

vi.mock('../../../registry', () => ({
  getState: vi.fn(),
}));

vi.mock('../../../event/index.js', () => ({
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  emitContainerRolledBack: vi.fn().mockResolvedValue(undefined),
  emitContainerRollbackFailed: vi.fn().mockResolvedValue(undefined),
  emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
  emitSelfUpdateStarting: vi.fn(),
  emitUpdateOperationChanged: vi.fn(),
}));

vi.mock('../../../configuration/index.js', async () => {
  const actual = await vi.importActual('../../../configuration/index.js');
  return { ...actual, getSecurityConfiguration: vi.fn().mockReturnValue({ enabled: false }) };
});
vi.mock('../../../store/audit.js', () => ({ insertAudit: vi.fn() }));
vi.mock('../../../store/backup', () => ({
  insertBackup: vi.fn(),
  pruneOldBackups: vi.fn(),
  getBackupsByName: vi.fn().mockReturnValue([]),
  getBackupsForContainer: vi.fn().mockReturnValue([]),
}));
vi.mock('../../../security/scan.js', () => ({
  scanImageForVulnerabilities: vi.fn(),
  verifyImageSignature: vi.fn(),
  generateImageSbom: vi.fn(),
  clearDigestScanCache: vi.fn(),
  getDigestScanCacheSize: vi.fn().mockReturnValue(0),
  updateDigestScanCache: vi.fn(),
  scanImageWithDedup: vi.fn(),
}));
vi.mock('../../hooks/HookRunner.js', () => ({ runHook: vi.fn() }));
vi.mock('../docker/HealthMonitor.js', () => ({ startHealthMonitor: vi.fn() }));
vi.mock('../../../prometheus/audit.js', () => ({ getAuditCounter: vi.fn().mockReturnValue(null) }));
vi.mock('../../../store/container.js', () => ({
  getContainer: vi.fn(),
  getContainers: vi.fn().mockReturnValue([]),
  updateContainer: vi.fn(),
  cacheSecurityState: vi.fn(),
  discardUpdateRollback: vi.fn(),
}));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  watch: vi.fn(),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stubs = {
    access: vi.fn().mockResolvedValue(undefined),
    copyFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
  };
  return { ...actual, ...stubs, default: { ...actual, ...stubs } };
});
vi.mock('../../../util/sleep.js', () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
}));

const COMPOSE_FILE = '/opt/drydock/test/stack.yml';
const OLD_IMAGE = 'nginx:1.0.0';
const NEW_IMAGE = 'nginx:1.1.0';

interface FakeContainer {
  id: string;
  name: string;
  image: string;
  running: boolean;
  started: boolean;
  networks?: string[];
  autoRemove?: boolean;
  /** Docker is deleting it: it is gone once the removal is waited for. */
  removing?: boolean;
  startedAt?: string;
  healthcheck?: string[];
  health?: 'starting' | 'healthy' | 'unhealthy';
}

interface Snapshot {
  operation: Record<string, any>;
  containers: FakeContainer[];
}

const dockerError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

/** A Docker daemon that keeps names and running state, the two things recovery reads. */
function createFakeDocker(
  initial: FakeContainer[],
  onCall: () => void = () => {},
  { stampStarts = false } = {},
) {
  const containers = structuredClone(initial);
  const calls: string[] = [];
  const removals: unknown[] = [];
  const imageHealth = new Map<string, Pick<FakeContainer, 'healthcheck' | 'health'>>();
  const failures: {
    startOfNewImage?: Error;
    stopOfOldImage?: Error;
    /** The stop happens and its answer is lost. */
    afterStopOfOldImage?: Error;
    /** The rename happens and its answer is lost. */
    afterRenameAway?: Error;
    renameBack?: Error;
    inspectRenamed?: Error;
    /** The old container disappears as it gets its name back. */
    vanishOnRenameBack?: boolean;
    /** A container of this image exits as soon as it is started. */
    imageThatExits?: string;
  } = {};
  let created = 0;
  const vanish = (container: FakeContainer) => containers.splice(containers.indexOf(container), 1);

  const find = (reference: string) => {
    const found = containers.find(({ id, name }) => id === reference || name === reference);
    if (!found) {
      throw dockerError(404, `no such container: ${reference}`);
    }
    return found;
  };
  const observed = async <T>(step: () => T): Promise<T> => {
    onCall();
    const result = step();
    onCall();
    return result;
  };
  const handle = (reference: string) => ({
    id: reference,
    inspect: () =>
      observed(() => {
        const container = find(reference);
        if (isRollbackContainerName(container.name) && failures.inspectRenamed) {
          throw failures.inspectRenamed;
        }
        return {
          Id: container.id,
          Name: `/${container.name}`,
          Image: `sha256:${container.image}`,
          Config: {
            Image: container.image,
            Env: [],
            Labels: {},
            ...(container.healthcheck ? { Healthcheck: { Test: container.healthcheck } } : {}),
          },
          HostConfig: {
            AutoRemove: container.autoRemove === true,
            NetworkMode: container.networks?.[0],
          },
          NetworkSettings: {
            Networks: Object.fromEntries((container.networks ?? []).map((name) => [name, {}])),
          },
          RestartCount: 0,
          State: {
            StartedAt: container.startedAt,
            Running: container.running,
            Status: container.removing
              ? 'removing'
              : container.running
                ? 'running'
                : container.started
                  ? 'exited'
                  : 'created',
            ExitCode: 0,
            ...(container.running && container.health
              ? { Health: { Status: container.health } }
              : {}),
          },
        };
      }),
    rename: ({ name }: { name: string }) =>
      observed(() => {
        const container = find(reference);
        const away = isRollbackContainerName(name);
        calls.push(`rename ${container.name} to ${name}`);
        if (!away && failures.renameBack) {
          throw failures.renameBack;
        }
        container.name = name;
        if (away && failures.afterRenameAway) {
          throw failures.afterRenameAway;
        }
        if (!away && failures.vanishOnRenameBack) {
          vanish(container);
        }
      }),
    start: () =>
      observed(() => {
        const container = find(reference);
        calls.push(`start ${container.name} ${container.image}`);
        if (container.image.startsWith(NEW_IMAGE) && failures.startOfNewImage) {
          throw failures.startOfNewImage;
        }
        if (container.running) {
          throw dockerError(304, 'container already started');
        }
        container.running = true;
        container.started = true;
        if (stampStarts) {
          container.startedAt = new Date().toISOString();
        }
        if (container.image === failures.imageThatExits) {
          container.running = false;
          if (container.autoRemove) {
            vanish(container);
          }
        }
      }),
    stop: () =>
      observed(() => {
        const container = find(reference);
        calls.push(`stop ${container.name} ${container.image}`);
        if (container.image === OLD_IMAGE && failures.stopOfOldImage) {
          throw failures.stopOfOldImage;
        }
        container.running = false;
        if (container.image === OLD_IMAGE) {
          if (container.autoRemove) {
            vanish(container);
          }
          if (failures.afterStopOfOldImage) {
            throw failures.afterStopOfOldImage;
          }
        }
      }),
    remove: (options?: unknown) =>
      observed(() => {
        removals.push(options);
        const container = find(reference);
        calls.push(`remove ${container.name} ${container.image}`);
        containers.splice(containers.indexOf(container), 1);
      }),
    wait: async () => {
      const container = find(reference);
      if (!container.removing) {
        throw new Error('This operation was aborted');
      }
      vanish(container);
    },
    restart: async () => {},
  });

  const dockerApi = {
    modem: { socketPath: '/var/run/docker.sock' },
    getContainer: handle,
    createContainer: (spec: {
      name: string;
      Image: string;
      HostConfig?: { AutoRemove?: boolean };
    }) =>
      observed(() => {
        if (containers.some(({ name }) => name === spec.name)) {
          throw dockerError(409, `name ${spec.name} is already in use`);
        }
        calls.push(`create ${spec.name} ${spec.Image}`);
        const id = `new-${++created}`;
        containers.push({
          id,
          name: spec.name,
          image: spec.Image,
          running: false,
          started: false,
          ...imageHealth.get(spec.Image),
          ...(spec.HostConfig?.AutoRemove ? { autoRemove: true } : {}),
        });
        return handle(id);
      }),
    listContainers: async () => containers.map(({ id }) => ({ Id: id })),
    getNetwork: (name: string) => ({
      connect: async () => {
        calls.push(`connect ${name}`);
      },
    }),
    getImage: (reference: string) => ({
      inspect: async () => ({
        Id: `sha256:${reference}`,
        RepoDigests: [],
        Architecture: process.arch === 'x64' ? 'amd64' : process.arch,
        Os: 'linux',
      }),
    }),
    info: async () => ({ Architecture: process.arch === 'x64' ? 'x86_64' : process.arch }),
  };

  return { dockerApi, containers, calls, removals, failures, imageHealth };
}

let db: Database | undefined;

const openStore = () => {
  db?.close();
  db = createMigratedMemoryDatabase();
  updateOperationStore.createCollections(db);
};

afterEach(() => {
  db?.close();
  db = undefined;
  vi.restoreAllMocks();
});

const oldContainer = (running: boolean): FakeContainer => ({
  id: 'old-id',
  name: 'nginx',
  image: OLD_IMAGE,
  running,
  started: true,
});

const composeContainer = () =>
  makeContainer({
    id: 'old-id',
    name: 'nginx',
    labels: {
      'dd.compose.file': COMPOSE_FILE,
      'com.docker.compose.project': 'stack',
      'com.docker.compose.service': 'nginx',
    },
  });

function createTrigger(dockerApi: unknown) {
  const { trigger, mockLog } = setupDockercomposeTestContext({
    DockercomposeCtor: Dockercompose,
    watchMock: watch,
    getStateMock: getState,
  });
  trigger.type = 'dockercompose';
  trigger.name = 'test';
  trigger.configuration.dryrun = false;
  trigger.configuration.autoremovetimeout = 10_000;
  trigger.postStartLivenessGraceMs = 0;
  vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi } as any);
  vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
  vi.spyOn(trigger, 'resolveComposeServiceContext').mockResolvedValue({
    composeFile: COMPOSE_FILE,
    compose: { services: { nginx: { image: NEW_IMAGE } } },
    service: 'nginx',
  } as any);
  vi.mocked(getState).mockReturnValue({
    trigger: { 'dockercompose.test': trigger },
    registry: {
      hub: {
        getImageFullName: (image, tag) => `${image.name}:${tag}`,
        getAuthPull: vi.fn().mockResolvedValue({}),
      },
    },
    watcher: { 'docker.local': { dockerApi } },
  } as any);
  return { trigger, mockLog };
}

const queueOperation = () =>
  updateOperationStore.insertOperation({
    id: 'op-1',
    containerName: 'nginx',
    containerId: 'old-id',
    status: 'queued',
    phase: 'queued',
  } as never);

/** Keeps the row and the containers as they are around every Docker call. */
function snapshotRecorder(containers: () => FakeContainer[]) {
  const snapshots: Snapshot[] = [];
  const seen = new Set<string>();
  const record = () => {
    const operation = updateOperationStore.getOperationById('op-1') as Record<string, any>;
    if (!operation) {
      return;
    }
    const snapshot = {
      operation: structuredClone(operation),
      containers: structuredClone(containers()),
    };
    const key = JSON.stringify([{ ...operation, updatedAt: '' }, snapshot.containers]);
    if (!seen.has(key)) {
      seen.add(key);
      snapshots.push(snapshot);
    }
  };
  return { snapshots, record };
}

/** The hooks a service declares, recorded by the image of the container each run found. */
function declarePostStart(
  trigger: any,
  docker: { containers: FakeContainer[] },
  /** Resolves false for a run the hook runner skipped. */
  run: () => Promise<unknown> = async () => {},
) {
  vi.mocked(trigger.resolveComposeServiceContext).mockResolvedValue({
    composeFile: COMPOSE_FILE,
    compose: { services: { nginx: { image: NEW_IMAGE, post_start: ['echo ready'] } } },
    service: 'nginx',
  });
  const ranOn: string[] = [];
  vi.spyOn(trigger, 'runServicePostStartHooks').mockImplementation(async (container: any) => {
    // As the real run does, look at the container before the first hook.
    await (docker as ReturnType<typeof createFakeDocker>).dockerApi
      .getContainer(container.name)
      .inspect();
    ranOn.push(docker.containers.find(({ name }) => name === container.name)!.image);
    return (await run()) ?? true;
  });
  return ranOn;
}

/** Run an update, keeping the row and the containers as they were around every Docker call. */
async function runUpdate(
  {
    running = true,
    fail,
    postStart,
    newHealth,
  }: {
    running?: boolean;
    fail?: 'start' | 'stop' | 'exit';
    postStart?: () => Promise<unknown>;
    newHealth?: FakeContainer['health'];
  } = {},
  runtimeContext: Record<string, unknown> = { operationId: 'op-1' },
  { queued = true } = {},
) {
  openStore();
  if (queued) {
    queueOperation();
  }
  const { snapshots, record } = snapshotRecorder(() => docker.containers);
  // A real daemon reports when a container was last started, which hook recovery reads.
  const old = postStart
    ? { ...oldContainer(running), startedAt: new Date(0).toISOString() }
    : oldContainer(running);
  const docker = createFakeDocker([old], record, { stampStarts: !!postStart });
  if (newHealth) {
    docker.imageHealth.set(NEW_IMAGE, { healthcheck: ['CMD', 'probe'], health: newHealth });
  }
  if (fail === 'start') {
    docker.failures.startOfNewImage = dockerError(500, 'port is already allocated');
  }
  if (fail === 'stop') {
    docker.failures.stopOfOldImage = dockerError(500, 'stop failed');
  }
  const { trigger } = createTrigger(docker.dockerApi);
  if (fail === 'exit') {
    docker.failures.imageThatExits = NEW_IMAGE;
    trigger.postStartLivenessGraceMs = 1;
  }
  const context = {
    dockerApi: docker.dockerApi,
    auth: {},
    newImage: NEW_IMAGE,
    ...runtimeContext,
  };
  let update: () => Promise<unknown> = () =>
    trigger.updateContainerWithCompose(COMPOSE_FILE, 'nginx', composeContainer(), {
      runtimeContext: context,
    });
  if (postStart) {
    declarePostStart(trigger, docker, postStart);
    // Only the lifecycle's own path holds the hooks of the service being updated.
    update = () =>
      trigger.performContainerUpdate(context, composeContainer(), trigger.log, {
        composeFile: COMPOSE_FILE,
        service: 'nginx',
        serviceDefinition: { post_start: ['echo ready'] },
      });
  }
  const error = await update()
    .then(() => undefined)
    .catch((failure: unknown) => failure);
  return { docker, snapshots, error, trigger };
}

async function recover(
  snapshot: Snapshot,
  arrange: (trigger: any, docker: ReturnType<typeof createFakeDocker>) => void = () => {},
  onCall?: () => void,
) {
  openStore();
  updateOperationStore.insertOperation(structuredClone(snapshot.operation) as never);
  const docker = createFakeDocker(snapshot.containers, onCall, {
    stampStarts: snapshot.containers.some(({ startedAt }) => startedAt),
  });
  const { trigger } = createTrigger(docker.dockerApi);
  arrange(trigger, docker);
  // What blocks the version from being offered again.
  const blocked = vi.spyOn(trigger.containerUpdateExecutor, 'persistRollbackState');
  const later: number[] = [];
  trigger.containerUpdateExecutor.scheduleDeferredReconciliation = (_name, _id, delayMs) => {
    later.push(delayMs);
  };
  await recoverInProgressOperationsOnStartup();
  if (later.length > 0) {
    // The later look a running container with an unconfirmed stop gets.
    await trigger.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation(
      docker.dockerApi,
      composeContainer(),
      trigger.log,
      'op-1',
    );
  }
  return {
    docker,
    trigger,
    operation: updateOperationStore.getOperationById('op-1') as any,
    blocked,
  };
}

const stateOf = ({ operation, containers }: Snapshot) =>
  `${operation.status}/${operation.phase}: ${containers
    .map(({ name, image, running }) => {
      const kind = name === 'nginx' ? 'nginx' : 'renamed';
      return `${kind}=${image}${running ? ' up' : ''}`;
    })
    .join(', ')}`;

async function expectEveryRestartToRecover(snapshots: Snapshot[], running: boolean) {
  const outcomes = new Set<string>();
  for (const snapshot of snapshots) {
    const at = stateOf(snapshot);
    const { docker, operation } = await recover(snapshot);
    if (snapshot.operation.status === 'queued') {
      // Nothing has changed yet, so the queued replay is still right.
      expect(docker.containers, at).toEqual([oldContainer(running)]);
      expect(docker.calls, at).toEqual([]);
      expect(operation.status, at).toBe('queued');
      continue;
    }
    expect(docker.containers, at).toHaveLength(1);
    const [service] = docker.containers;
    expect(service.name, at).toBe('nginx');
    expect(service.running, at).toBe(running);
    outcomes.add(operation.status);
    if (operation.status === 'succeeded') {
      expect(service.image, at).toBe(NEW_IMAGE);
    } else {
      expect(['rolled-back', 'failed'], at).toContain(operation.status);
      expect(service, at).toMatchObject({ id: 'old-id', image: OLD_IMAGE });
      expect(operation.lastError, at).toContain(
        `the compose file ${COMPOSE_FILE} still names ${NEW_IMAGE} but the container runs ${OLD_IMAGE}`,
      );
    }
  }
  return outcomes;
}

describe.each(['docker', 'dockercompose'] as const)('agent restart recovery for %s', (action) => {
  const phases = [
    'prepare',
    'renamed',
    'new-created',
    'old-stopped',
    'new-started',
    'health-gate',
    'health-gate-passed',
    'rollback-started',
    'rollback-deferred',
  ] as const;

  function seedJournal(phase: string, wasRunning: boolean) {
    const filename = path.join(createTemporaryStoreDirectory(), 'agent-updates.sqlite');
    const journal = openDatabase(filename);
    migrate(journal);
    updateOperationStore.createCollections(journal);
    updateOperationStore.insertOperation({
      id: 'agent-recovery',
      status: phase === 'queued' ? 'queued' : 'in-progress',
      phase,
      containerName: 'nginx',
      containerId: 'old-id',
      triggerName: `${action}.test`,
      container: composeContainer(),
      oldContainerId: 'old-id',
      oldName: 'nginx',
      tempName: 'nginx-old-1760000000000',
      oldContainerWasRunning: wasRunning,
      oldContainerStopped: [
        'old-stopped',
        'new-started',
        'health-gate',
        'health-gate-passed',
        'rollback-started',
        'rollback-deferred',
      ].includes(phase),
      newContainerId: ['prepare', 'renamed', 'queued', 'pulling', 'scanning'].includes(phase)
        ? undefined
        : 'new-id',
      targetImage: NEW_IMAGE,
    } as never);
    journal.close();
    return filename;
  }

  function reopenJournal(filename: string) {
    db?.close();
    db = openDatabase(filename);
    updateOperationStore.createCollections(db, { agent: true });
  }

  function startAgent(docker: ReturnType<typeof createFakeDocker>) {
    const { trigger: compose } = createTrigger(docker.dockerApi);
    const trigger = action === 'docker' ? new Docker() : compose;
    trigger.type = action;
    trigger.name = 'test';
    trigger.configuration = { ...compose.configuration, rollbackwindow: 120_000 };
    trigger.containerUpdateExecutor.scheduleDeferredReconciliation = vi.fn();
    vi.mocked(getState).mockReturnValue({
      watcher: { 'docker.local': { dockerApi: docker.dockerApi } },
      trigger: { [`${action}.test`]: trigger },
    } as never);
    vi.mocked(containerStore.getContainer).mockReturnValue(undefined);
    return trigger;
  }

  test.each(phases)('reconciles %s from a reopened journal with no inventory', async (phase) => {
    const filename = seedJournal(phase, true);
    const forward = ['new-started', 'health-gate', 'health-gate-passed'].includes(phase);
    const old = {
      ...oldContainer(['prepare', 'renamed', 'new-created'].includes(phase)),
      name: phase === 'prepare' ? 'nginx' : 'nginx-old-1760000000000',
    };
    const replacement = {
      id: 'new-id',
      name: 'nginx',
      image: NEW_IMAGE,
      running: forward || phase === 'rollback-started',
      started: forward || phase === 'rollback-started',
      ...(phase.startsWith('health-gate')
        ? { health: 'healthy' as const, healthcheck: ['CMD', 'true'] }
        : {}),
    };
    const docker = createFakeDocker(
      ['prepare', 'renamed'].includes(phase) ? [old] : [old, replacement],
    );

    reopenJournal(filename);
    const trigger = startAgent(docker);
    await recoverInProgressOperationsOnStartup({ agent: true });
    if (phase === 'new-created') {
      expect(trigger.containerUpdateExecutor.scheduleDeferredReconciliation).toHaveBeenCalledOnce();
      await trigger.reconcileInProgressContainerUpdateOperation(
        docker.dockerApi,
        composeContainer(),
        trigger.log,
        'agent-recovery',
      );
    }

    const terminal = updateOperationStore.getOperationById('agent-recovery');
    expect(terminal?.status).toBe(
      forward ? 'succeeded' : phase === 'prepare' ? 'failed' : 'rolled-back',
    );
    expect(docker.containers).toMatchObject([
      { name: 'nginx', running: true, image: forward ? NEW_IMAGE : OLD_IMAGE },
    ]);

    const calls = [...docker.calls];
    reopenJournal(filename);
    startAgent(docker);
    await recoverInProgressOperationsOnStartup({ agent: true });
    expect(docker.calls).toEqual(calls);
    expect(updateOperationStore.getOperationById('agent-recovery')).toEqual(terminal);
  });

  test.each(['missing trigger', 'missing watcher'])(
    'does not substitute another action or Docker host for a %s',
    async (missing) => {
      const filename = seedJournal('renamed', true);
      const docker = createFakeDocker([{ ...oldContainer(true), name: 'nginx-old-1760000000000' }]);
      reopenJournal(filename);
      const trigger = startAgent(docker);
      const other = { ...composeContainer(), watcher: 'other' };
      vi.mocked(containerStore.getContainer).mockReturnValue(other as never);
      // Use the real watcher resolver for this fixture even for Compose.
      vi.spyOn(trigger, 'getWatcher').mockImplementation(Docker.prototype.getWatcher);
      vi.mocked(getState).mockReturnValue({
        watcher: { 'docker.other': { dockerApi: docker.dockerApi } },
        trigger: {
          [missing === 'missing trigger' ? `${action}.other` : `${action}.test`]: trigger,
        },
      } as never);

      await recoverInProgressOperationsOnStartup({ agent: true });

      expect(updateOperationStore.getOperationById('agent-recovery')?.status).toBe(
        missing === 'missing trigger' ? 'expired' : 'failed',
      );
      expect(docker.calls).toEqual([]);
    },
  );

  test('restores an original renamed before the prepare checkpoint advanced', async () => {
    const filename = seedJournal('prepare', true);
    const docker = createFakeDocker([{ ...oldContainer(true), name: 'nginx-old-1760000000000' }]);
    reopenJournal(filename);
    startAgent(docker);

    await recoverInProgressOperationsOnStartup({ agent: true });

    expect(docker.containers).toMatchObject([{ name: 'nginx', running: true, image: OLD_IMAGE }]);
    expect(updateOperationStore.getOperationById('agent-recovery')?.status).toBe('rolled-back');
  });

  test('restores an originally stopped container without starting it', async () => {
    const filename = seedJournal('renamed', false);
    const docker = createFakeDocker([{ ...oldContainer(false), name: 'nginx-old-1760000000000' }]);
    reopenJournal(filename);
    startAgent(docker);

    await recoverInProgressOperationsOnStartup({ agent: true });

    expect(docker.containers).toMatchObject([{ name: 'nginx', running: false, image: OLD_IMAGE }]);
    expect(docker.calls).toEqual(['rename nginx-old-1760000000000 to nginx']);
  });

  test.each(['queued', 'pulling', 'scanning', 'sbom-generating'])(
    'closes %s without calling Docker',
    async (phase) => {
      const filename = seedJournal(phase, true);
      const docker = createFakeDocker([oldContainer(true)]);
      reopenJournal(filename);
      startAgent(docker);
      const lookup = vi.spyOn(docker.dockerApi, 'getContainer');

      await recoverInProgressOperationsOnStartup({ agent: true });

      expect(lookup).not.toHaveBeenCalled();
      expect(updateOperationStore.getOperationById('agent-recovery')).toMatchObject({
        status: 'failed',
        lastError: expect.stringContaining('No containers were changed'),
      });
    },
  );

  test('defers an unavailable Docker daemon and keeps the admission hold past the TTL', async () => {
    const filename = seedJournal('renamed', true);
    const docker = createFakeDocker([{ ...oldContainer(true), name: 'nginx-old-1760000000000' }]);
    docker.failures.inspectRenamed = dockerError(500, 'Docker is unavailable');
    reopenJournal(filename);
    const trigger = startAgent(docker);

    await recoverInProgressOperationsOnStartup({ agent: true });

    expect(trigger.containerUpdateExecutor.scheduleDeferredReconciliation).toHaveBeenCalledWith(
      'nginx',
      'agent-recovery',
      10_000,
    );
    expect(docker.calls).toEqual([]);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
    const originalArgv = process.argv;
    process.argv = [...originalArgv, '--agent'];
    try {
      expect(updateOperationStore.getActiveOperationByContainerId('old-id')?.id).toBe(
        'agent-recovery',
      );
      expect(() =>
        trigger.containerUpdateExecutor.assertNoPendingAgentUpdate(composeContainer()),
      ).toThrow('Container update already in progress');
      const recorded = updateOperationStore.getOperationById('agent-recovery')!;
      expect(() =>
        trigger.containerUpdateExecutor.assertNoPendingAgentUpdate({
          ...composeContainer(),
          id: 'rediscovered-id',
          identityKey: recorded.containerIdentityKey,
        }),
      ).toThrow('Container update already in progress');
      expect(() =>
        trigger.containerUpdateExecutor.resolveOrCreateOperation('agent-recovery', {
          containerId: 'different-id',
        } as never),
      ).toThrow('Update operation id already exists');
    } finally {
      process.argv = originalArgv;
      now.mockRestore();
    }
  });
});

test.each([undefined, 'op-1'])(
  'an agent Compose replacement has a recovery row before rename with supplied id %s',
  async (operationId) => {
    openStore();
    if (operationId) {
      queueOperation();
    }
    const originalArgv = process.argv;
    process.argv = [...originalArgv, '--agent'];
    const recorded = vi.fn();
    const docker = createFakeDocker([oldContainer(true)], () => {
      if (docker.calls.length === 0) {
        recorded(updateOperationStore.getInProgressOperationByContainerId('old-id'));
      }
    });
    const { trigger } = createTrigger(docker.dockerApi);
    try {
      await trigger.updateContainerWithCompose(COMPOSE_FILE, 'nginx', composeContainer(), {
        runtimeContext: { dockerApi: docker.dockerApi, auth: {}, newImage: NEW_IMAGE, operationId },
      });
      expect(recorded).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: 'prepare',
          oldContainerId: 'old-id',
          triggerName: 'dockercompose.test',
        }),
      );
      expect(docker.calls[0]).toMatch(/^rename nginx /);
    } finally {
      process.argv = originalArgv;
    }
  },
);

describe('Dockercompose compose refresh across a restart', () => {
  const phasesOf = (snapshots: Snapshot[]) => [
    ...new Set(snapshots.map(({ operation }) => `${operation.status}/${operation.phase}`)),
  ];

  test('recovers a restart during the replacement health wait', async () => {
    const { snapshots, error } = await runUpdate({ newHealth: 'healthy' });

    expect(error).toBeUndefined();
    const waiting = snapshots.find(({ operation }) => operation.phase === 'health-gate');
    expect(waiting?.containers).toMatchObject([
      { id: 'old-id', name: expect.stringMatching(/^nginx-old-/), running: false },
      { id: 'new-1', name: 'nginx', running: true },
    ]);
    expect(phasesOf(snapshots)).toContain('in-progress/health-gate-passed');

    const kept = await recover(waiting!, (_trigger, docker) => {
      docker.containers[1].health = 'starting';
      vi.mocked(sleep).mockImplementationOnce(async () => {
        docker.containers[1].health = 'healthy';
      });
    });
    expect(kept.operation.status).toBe('succeeded');
    expect(kept.docker.containers).toMatchObject([{ id: 'new-1', running: true }]);

    const restored = await recover(waiting!, (_trigger, docker) => {
      docker.containers[1].health = 'unhealthy';
    });
    expect(restored.operation).toMatchObject({
      status: 'rolled-back',
      lastError: expect.stringContaining('unhealthy'),
    });
    expect(restored.docker.containers).toEqual([oldContainer(true)]);
  });

  test('a restart during the health wait keeps a completed post_start failure', async () => {
    const { snapshots } = await runUpdate({
      newHealth: 'healthy',
      postStart: async () => {
        throw new Error('hook exited 1');
      },
    });
    const waiting = snapshots.find(({ operation }) => operation.phase === 'health-gate')!;

    const { docker, operation } = await recover(waiting);

    expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
    expect(operation).toMatchObject({ status: 'failed', lastError: 'hook exited 1' });
  });

  test('records the same phases and fields as the Docker action, before each step', async () => {
    const { docker, snapshots, error } = await runUpdate();

    expect(error).toBeUndefined();
    const temporaryName = expect.stringMatching(/^nginx-old-\d+$/);
    expect(docker.calls).toEqual([
      expect.stringMatching(/^rename nginx to nginx-old-\d+$/),
      `create nginx ${NEW_IMAGE}`,
      expect.stringMatching(/^stop nginx-old-\d+ nginx:1\.0\.0$/),
      `start nginx ${NEW_IMAGE}`,
      expect.stringMatching(/^remove nginx-old-\d+ nginx:1\.0\.0$/),
    ]);
    expect(phasesOf(snapshots)).toEqual([
      'queued/queued',
      'in-progress/prepare',
      'in-progress/renamed',
      'in-progress/new-created',
      'in-progress/old-stopped',
      'in-progress/new-started',
    ]);
    expect(snapshots.at(-1)!.operation).toMatchObject({
      oldContainerId: 'old-id',
      oldName: 'nginx',
      tempName: temporaryName,
      oldContainerWasRunning: true,
      oldContainerStopped: true,
      newContainerId: 'new-1',
      triggerName: 'dockercompose.test',
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      targetImage: NEW_IMAGE,
    });
    // The watcher and triggers leave a container with this name alone.
    expect(isRollbackContainerName(snapshots.at(-1)!.operation.tempName)).toBe(true);
    // Removed as before: no options, so anonymous volumes are not asked to go with it.
    expect(docker.removals).toEqual([undefined]);
  });

  test('a restart at any point of a good update leaves the service up', async () => {
    const { snapshots } = await runUpdate();

    const outcomes = await expectEveryRestartToRecover(snapshots, true);

    expect([...outcomes].sort()).toEqual(['failed', 'rolled-back', 'succeeded']);
  });

  test('a restart before the new version started does not block that version', async () => {
    const { snapshots } = await runUpdate();

    let restored = 0;
    for (const snapshot of snapshots) {
      const { operation, blocked } = await recover(snapshot);
      if (operation.status === 'rolled-back') {
        restored += 1;
        expect(blocked, stateOf(snapshot)).not.toHaveBeenCalled();
      }
    }

    expect(restored).toBeGreaterThan(2);
  });

  test('a restart after the new version was started blocks it', async () => {
    const { snapshots } = await runUpdate({ fail: 'exit' });
    const rollingBack = snapshots.filter(({ operation }) => operation.phase === 'rollback-started');

    expect(rollingBack.length).toBeGreaterThan(0);
    for (const snapshot of rollingBack) {
      const { blocked } = await recover(snapshot);
      expect(blocked, stateOf(snapshot)).toHaveBeenCalledWith(
        expect.anything(),
        'rolled-back',
        expect.anything(),
      );
    }
  });

  test.each([
    ['has stopped the container by then', true],
    ['never did', false],
  ])('a restart during an ordinary stop waits it out, when Docker %s', async (_when, stops) => {
    const { snapshots } = await runUpdate();
    // Cut between sending the stop and hearing that it was done.
    const cut = snapshots.findLast(
      ({ operation, containers }) =>
        operation.phase === 'new-created' && containers.some(({ running }) => running),
    )!;
    openStore();
    updateOperationStore.insertOperation(structuredClone(cut.operation) as never);
    const docker = createFakeDocker(structuredClone(cut.containers));
    const { trigger } = createTrigger(docker.dockerApi);
    const later = vi.fn();
    trigger.containerUpdateExecutor.scheduleDeferredReconciliation = later;

    await recoverInProgressOperationsOnStartup();

    expect(later).toHaveBeenCalledWith('nginx', 'op-1', 20_000);
    expect(updateOperationStore.getOperationById('op-1')).toMatchObject({ status: 'in-progress' });
    expect(docker.calls).toEqual([]);

    if (stops) {
      docker.containers.find(({ image }) => image === OLD_IMAGE)!.running = false;
    }
    await trigger.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation(
      docker.dockerApi,
      composeContainer(),
      trigger.log,
      'op-1',
    );

    expect(docker.containers).toMatchObject([{ id: 'old-id', name: 'nginx', running: true }]);
    expect(updateOperationStore.getOperationById('op-1')).toMatchObject({ status: 'rolled-back' });
    expect(later).toHaveBeenCalledTimes(1);
  });

  test('a restart during a restore finishes the restore', async () => {
    const { snapshots, error } = await runUpdate({ fail: 'start' });

    expect((error as Error).message).toBe('port is already allocated');
    expect(phasesOf(snapshots)).toContain('in-progress/rollback-started');
    const restoring = snapshots.filter(({ operation }) => operation.phase === 'rollback-started');
    expect(restoring.map(stateOf)).toEqual([
      'in-progress/rollback-started: renamed=nginx:1.0.0, nginx=nginx:1.1.0',
      'in-progress/rollback-started: renamed=nginx:1.0.0',
      'in-progress/rollback-started: nginx=nginx:1.0.0',
      'in-progress/rollback-started: nginx=nginx:1.0.0 up',
    ]);

    const outcomes = await expectEveryRestartToRecover(restoring, true);

    expect([...outcomes]).toEqual(['rolled-back']);
  });

  test('a restart while the old container will not stop keeps it', async () => {
    const { snapshots, error } = await runUpdate({ fail: 'stop' });

    expect((error as Error).message).toContain('stop failed');

    const outcomes = await expectEveryRestartToRecover(snapshots, true);

    expect(outcomes).not.toContain('succeeded');
  });

  test('the row inserted for an agent holds enough to recover from', async () => {
    const { snapshots, error } = await runUpdate({}, undefined, { queued: false });

    expect(error).toBeUndefined();
    expect(snapshots.at(-1)!.operation).toMatchObject({
      id: 'op-1',
      containerId: 'old-id',
      containerName: 'nginx',
      triggerName: 'dockercompose.test',
      container: expect.objectContaining({ id: 'old-id', name: 'nginx' }),
    });

    const outcomes = await expectEveryRestartToRecover(snapshots, true);

    expect([...outcomes].sort()).toEqual(['failed', 'rolled-back', 'succeeded']);
  });

  test.each([
    ['the stop had not reached Docker yet', true],
    ['the stop had gone through', false],
  ])('a restart while the rollback is put off restores it, when %s', async (_when, running) => {
    openStore();
    queueOperation();
    const docker = createFakeDocker([oldContainer(true)]);
    docker.failures.stopOfOldImage = new Error('socket hang up');
    const { trigger } = createTrigger(docker.dockerApi);
    trigger.containerUpdateExecutor.scheduleDeferredReconciliation = vi.fn();
    await trigger
      .updateContainerWithCompose(COMPOSE_FILE, 'nginx', composeContainer(), {
        runtimeContext: {
          dockerApi: docker.dockerApi,
          auth: {},
          newImage: NEW_IMAGE,
          operationId: 'op-1',
        },
      })
      .catch(() => {});
    const operation = structuredClone(updateOperationStore.getOperationById('op-1')) as any;
    expect(operation).toMatchObject({ status: 'in-progress', phase: 'rollback-deferred' });

    const outcomes = await expectEveryRestartToRecover(
      [{ operation, containers: [oldContainer(running)] }],
      true,
    );

    expect([...outcomes]).toEqual(['rolled-back']);
  });

  test('a container that was stopped stays stopped wherever the restart comes', async () => {
    const { docker, snapshots, error } = await runUpdate({ running: false });

    expect(error).toBeUndefined();
    expect(docker.containers).toEqual([
      { id: 'new-1', name: 'nginx', image: NEW_IMAGE, running: false, started: false },
    ]);
    expect(docker.calls.filter((call) => /^(start|stop) /.test(call))).toEqual([]);

    const outcomes = await expectEveryRestartToRecover(snapshots, false);

    expect(outcomes).toContain('succeeded');
  });

  test.each([
    ['an update with no operation id', {}],
    ['an operation id that is another container’s', { operationId: 'op-other' }],
  ])('%s still renames, and records nothing', async (_name, runtimeContext) => {
    openStore();
    updateOperationStore.insertOperation({
      id: 'op-other',
      containerName: 'redis',
      containerId: 'redis-id',
      status: 'queued',
      phase: 'queued',
    } as never);
    const before = updateOperationStore.getOperationById('op-other');
    const docker = createFakeDocker([oldContainer(true)]);
    const { trigger } = createTrigger(docker.dockerApi);

    await trigger.updateContainerWithCompose(COMPOSE_FILE, 'nginx', composeContainer(), {
      runtimeContext: {
        dockerApi: docker.dockerApi,
        auth: {},
        newImage: NEW_IMAGE,
        ...runtimeContext,
      },
    });

    expect(docker.containers).toEqual([
      { id: 'new-1', name: 'nginx', image: NEW_IMAGE, running: true, started: true },
    ]);
    expect(docker.calls[0]).toMatch(/^rename nginx to nginx-old-\d+$/);
    expect(updateOperationStore.getOperationById('op-other')).toEqual(before);
    expect(updateOperationStore.listActiveOperations()).toHaveLength(1);
  });
});

describe('Dockercompose compose refresh operation records', () => {
  const refresh = (
    trigger,
    dockerApi: unknown,
    container = composeContainer(),
    runtimeContext: Record<string, unknown> = { operationId: 'op-1' },
  ) =>
    trigger.updateContainerWithCompose(COMPOSE_FILE, 'nginx', container, {
      runtimeContext: { dockerApi, auth: {}, newImage: NEW_IMAGE, ...runtimeContext },
    });

  const operation = (id = 'op-1') => updateOperationStore.getOperationById(id) as any;

  function arrange(initial = [oldContainer(true)], onCall?: (calls: string[]) => void) {
    openStore();
    const docker = createFakeDocker(initial, () => onCall?.(docker.calls));
    return { docker, ...createTrigger(docker.dockerApi) };
  }

  test.each([
    ['absent', undefined],
    ['disabled', ['NONE']],
  ])('skips the gate when the replacement check is %s', async (_kind, check) => {
    const { docker, trigger } = arrange([
      { ...oldContainer(true), healthcheck: ['CMD', 'old-probe'], health: 'healthy' },
    ]);
    docker.imageHealth.set(NEW_IMAGE, { healthcheck: check });
    queueOperation();

    await refresh(trigger, docker.dockerApi);

    expect(operation().phase).toBe('new-started');
    expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
  });

  test('retries an unanswered health inspect before removing the old container', async () => {
    const { docker, trigger } = arrange();
    docker.imageHealth.set(NEW_IMAGE, { healthcheck: ['CMD', 'probe'], health: 'healthy' });
    queueOperation();
    const create = docker.dockerApi.createContainer;
    let stalled = false;
    docker.dockerApi.createContainer = async (spec) => {
      const created = await create(spec);
      return {
        ...created,
        inspect: () => {
          if (!stalled && operation().phase === 'health-gate') {
            stalled = true;
            return new Promise(() => {});
          }
          return created.inspect();
        },
      };
    };
    vi.useFakeTimers();
    try {
      const updated = refresh(trigger, docker.dockerApi);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(operation().phase).toBe('health-gate');
      expect(docker.containers[0]).toMatchObject({
        id: 'old-id',
        name: expect.stringMatching(/^nginx-old-/),
      });

      await vi.advanceTimersByTimeAsync(1);
      await updated;
      expect(operation().phase).toBe('health-gate-passed');
      expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    ['direct update', false],
    ['rollback', true],
  ])(
    'uses the health gate without a recorded operation only for a %s',
    async (_path, restoring) => {
      const { docker, trigger } = arrange();
      docker.imageHealth.set(NEW_IMAGE, { healthcheck: ['CMD', 'probe'], health: 'unhealthy' });

      const result = trigger.updateContainerWithCompose(COMPOSE_FILE, 'nginx', composeContainer(), {
        restoring,
        runtimeContext: { dockerApi: docker.dockerApi, auth: {}, newImage: NEW_IMAGE },
      });

      if (restoring) {
        await expect(result).resolves.toBeUndefined();
        expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
      } else {
        await expect(result).rejects.toThrow('reported unhealthy');
        expect(docker.containers).toEqual([oldContainer(true)]);
      }
    },
  );

  test('runs post_start before checking health and moves namespace sharers after the gate', async () => {
    const { docker, trigger } = arrange();
    docker.imageHealth.set(NEW_IMAGE, { healthcheck: ['CMD', 'probe'], health: 'unhealthy' });
    queueOperation();
    const ranOn = declarePostStart(trigger, docker, async () => {
      expect(docker.containers.find(({ id }) => id === 'old-id')?.name).toMatch(/^nginx-old-/);
      docker.containers[1].health = 'healthy';
    });
    const recreateSharers = vi
      .spyOn(trigger, 'recreateSharedNamespaceDependents')
      .mockImplementation(async () => {
        expect(operation().phase).toBe('health-gate-passed');
        expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
        return [];
      });

    await trigger.performContainerUpdate(
      { dockerApi: docker.dockerApi, auth: {}, newImage: NEW_IMAGE, operationId: 'op-1' },
      composeContainer(),
      trigger.log,
      {
        composeFile: COMPOSE_FILE,
        service: 'nginx',
        serviceDefinition: { post_start: ['echo ready'] },
      },
    );

    expect(ranOn).toEqual([NEW_IMAGE]);
    expect(recreateSharers).toHaveBeenCalledOnce();
  });

  test('connects the other networks before the old container stops', async () => {
    const { docker, trigger } = arrange([{ ...oldContainer(true), networks: ['front', 'back'] }]);

    await refresh(trigger, docker.dockerApi);

    expect(docker.calls.map((call) => call.split(' ')[0])).toEqual([
      'rename',
      'create',
      'connect',
      'stop',
      'start',
      'remove',
    ]);
  });

  test('reports the pinned image a rolled-back replacement ran', async () => {
    const { docker, trigger } = arrange();
    docker.failures.startOfNewImage = dockerError(500, 'port is already allocated');
    queueOperation();
    const pinned = `${NEW_IMAGE}@sha256:abc`;

    const error = await refresh(trigger, docker.dockerApi, composeContainer(), {
      operationId: 'op-1',
      imageIdentity: pinned,
    }).catch((failure) => failure);

    expect(error.composeRollbackOutcome).toMatchObject({
      status: 'rolled-back',
      attemptedImage: pinned,
    });
  });

  test.each([
    ['before the replacement is created', 'rename ', []],
    // The candidate is stopped and removed; the old container never is.
    ['before the old container is stopped', 'create ', ['create', 'stop', 'remove']],
  ])('honours a cancellation that arrives %s', async (_when, step, between) => {
    const { docker, trigger } = arrange(undefined, (calls) => {
      if (calls.some((call) => call.startsWith(step))) {
        updateOperationStore.requestOperationCancellation('op-1');
      }
    });
    queueOperation();

    await expect(refresh(trigger, docker.dockerApi)).rejects.toThrow();

    expect(docker.calls.map((call) => call.split(' ')[0])).toEqual([
      'rename',
      ...between,
      'rename',
    ]);
    expect(docker.containers).toEqual([oldContainer(true)]);
    expect(operation()).toMatchObject({ status: 'in-progress', phase: 'rollback-started' });
  });

  test('keeps the failed status of an update whose old container will not stop', async () => {
    const { docker, trigger } = arrange();
    docker.failures.stopOfOldImage = dockerError(500, 'stop failed');
    queueOperation();

    const error = await refresh(trigger, docker.dockerApi).catch((failure) => failure);

    expect(error.message).toContain('stop failed');
    expect(error.composeRollbackOutcome).toBeUndefined();
    expect(docker.containers).toEqual([oldContainer(true)]);
  });

  test('records on an operation that only names the container', async () => {
    const { docker, trigger } = arrange();
    updateOperationStore.insertOperation({
      id: 'op-1',
      containerName: 'nginx',
      status: 'queued',
      phase: 'queued',
    } as never);

    await refresh(trigger, docker.dockerApi);

    expect(operation()).toMatchObject({ status: 'in-progress', oldContainerId: 'old-id' });
  });

  test('keeps the container snapshot the queued operation carries', async () => {
    const { docker, trigger } = arrange();
    const approved = { ...composeContainer(), approvedDigest: 'sha256:approved' };
    updateOperationStore.insertOperation({
      id: 'op-1',
      containerName: 'nginx',
      containerId: 'old-id',
      status: 'queued',
      phase: 'queued',
      container: approved,
    } as never);

    await refresh(trigger, docker.dockerApi);

    expect(operation().container.approvedDigest).toBe('sha256:approved');
  });

  test.each(['rollback', 'self-update'])('leaves a %s operation alone', async (kind) => {
    const { docker, trigger } = arrange();
    updateOperationStore.insertOperation({
      id: 'op-1',
      kind,
      containerName: 'nginx',
      containerId: 'old-id',
      status: 'in-progress',
      phase: 'prepare',
    } as never);
    const before = operation();

    await refresh(trigger, docker.dockerApi);

    expect(operation()).toEqual(before);
    expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
  });

  test('changes nothing when the operation was cancelled before the refresh', async () => {
    const { docker, trigger } = arrange();
    queueOperation();
    updateOperationStore.requestOperationCancellation('op-1');
    const before = operation();

    await refresh(trigger, docker.dockerApi);

    expect(before).toMatchObject({ status: 'failed', lastError: 'Cancelled by operator' });
    expect(operation()).toEqual(before);
    expect(docker.calls).toEqual([]);
    expect(docker.containers).toEqual([oldContainer(true)]);
  });

  test('closes a running operation that was cancelled during the reads', async () => {
    const { docker, trigger } = arrange();
    updateOperationStore.insertOperation({
      id: 'op-1',
      containerName: 'nginx',
      containerId: 'old-id',
      status: 'in-progress',
      phase: 'pulling',
    } as never);
    vi.mocked(trigger.pullImage).mockImplementation(async () => {
      updateOperationStore.requestOperationCancellation('op-1');
    });

    await refresh(trigger, docker.dockerApi);

    expect(operation()).toMatchObject({
      status: 'failed',
      phase: 'failed',
      lastError: 'Cancelled by operator',
    });
    expect(docker.calls).toEqual([]);
  });

  test('reopens an operation that expired before the replacement', async () => {
    const { docker, trigger } = arrange();
    queueOperation();
    updateOperationStore.markOperationTerminal('op-1', { status: 'expired', lastError: 'expired' });

    await refresh(trigger, docker.dockerApi);

    expect(operation()).toMatchObject({
      status: 'in-progress',
      oldContainerId: 'old-id',
      triggerName: 'dockercompose.test',
      tempName: expect.stringMatching(/^nginx-old-\d+$/),
    });
    expect(operation().lastError).toBeUndefined();
  });

  test('keeps an expired operation’s place in its batch when it reopens it', async () => {
    const { docker, trigger } = arrange();
    updateOperationStore.insertOperation({
      id: 'op-1',
      containerName: 'nginx',
      containerId: 'old-id',
      status: 'queued',
      phase: 'queued',
      batchId: 'batch-1',
      queuePosition: 2,
      queueTotal: 3,
    } as never);
    updateOperationStore.markOperationTerminal('op-1', { status: 'expired', lastError: 'expired' });

    await refresh(trigger, docker.dockerApi);

    expect(operation()).toMatchObject({
      status: 'in-progress',
      batchId: 'batch-1',
      queuePosition: 2,
      queueTotal: 3,
    });
  });

  test('leaves another container’s ended operation closed', async () => {
    const { docker, trigger } = arrange();
    updateOperationStore.insertOperation({
      id: 'op-1',
      containerName: 'redis',
      containerId: 'redis-id',
      status: 'queued',
      phase: 'queued',
    } as never);
    updateOperationStore.markOperationTerminal('op-1', { status: 'expired' });
    const before = operation();

    await refresh(trigger, docker.dockerApi);

    expect(operation()).toEqual(before);
    expect(docker.containers).toMatchObject([{ id: 'new-1' }]);
  });

  test('inserts no operation for a restoring refresh', async () => {
    const { docker, trigger } = arrange();

    await trigger.refreshComposeServiceWithDockerApi(COMPOSE_FILE, 'nginx', composeContainer(), {
      restoring: true,
      runtimeContext: {
        dockerApi: docker.dockerApi,
        auth: {},
        newImage: NEW_IMAGE,
        operationId: 'op-1',
      },
    });

    expect(operation()).toBeUndefined();
    expect(docker.containers).toMatchObject([{ id: 'new-1' }]);
  });

  test('a restoring refresh rebinds borrowers when removal of the stopped original stalls', async () => {
    const { docker, trigger } = arrange();
    vi.useFakeTimers();
    try {
      const remove = vi
        .spyOn(trigger, 'removeContainer')
        .mockImplementation(() => new Promise(() => {}));
      const rebind = vi.spyOn(trigger, 'recreateSharedNamespaceDependents').mockResolvedValue([]);
      const restored = trigger.refreshComposeServiceWithDockerApi(
        COMPOSE_FILE,
        'nginx',
        composeContainer(),
        {
          restoring: true,
          runtimeContext: { dockerApi: docker.dockerApi, auth: {}, newImage: NEW_IMAGE },
        },
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(remove).toHaveBeenCalledOnce();
      expect(rebind).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(300_000);
      await expect(restored).resolves.toBeUndefined();
      expect(rebind).toHaveBeenCalledWith(
        docker.dockerApi,
        'old-id',
        'nginx',
        expect.anything(),
        expect.objectContaining({ restored: true }),
      );
      expect(docker.containers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'old-id', running: false }),
          expect.objectContaining({ id: 'new-1', running: true }),
        ]),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('writes no phase on an operation a cancel already closed', () => {
    const { trigger } = arrange();
    queueOperation();
    updateOperationStore.requestOperationCancellation('op-1');
    const before = operation();

    trigger.updateLifecycleExecutor.runtimeUpdate.setOperationPhase('op-1', 'scanning');

    expect(operation()).toEqual(before);
  });

  test.each([
    ['a manual or automatic rollback', 'rollback'],
    ['a recreate with no operation of its own', undefined],
  ])('%s renames without recording', async (_name, kind) => {
    const { docker, trigger } = arrange();
    vi.mocked(trigger.resolveComposeServiceContext).mockRestore();
    vi.spyOn(trigger, 'getComposeFile').mockResolvedValue(
      Buffer.from(`services:\n  nginx:\n    image: ${OLD_IMAGE}\n`),
    );
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(
      makeCompose({ nginx: { image: OLD_IMAGE } }),
    );
    vi.spyOn(trigger, 'writeComposeFile').mockResolvedValue(undefined);
    if (kind) {
      updateOperationStore.insertOperation({
        id: 'op-1',
        kind,
        containerName: 'nginx',
        containerId: 'old-id',
        status: 'in-progress',
        phase: 'prepare',
      } as never);
    }
    const active = updateOperationStore.listActiveOperations();
    const spec = await docker.dockerApi.getContainer('old-id').inspect();

    const container = composeContainer();
    const expectedImageId = await docker.dockerApi.getImage('nginx:0.9.0').inspect();
    const rollbackConfig = await trigger.stopAndRemoveContainer(
      docker.dockerApi.getContainer('old-id'),
      spec,
      container,
      trigger.log,
      { expectedImageId: expectedImageId.Id },
    );
    expect(rollbackConfig).toEqual({ targetImageId: expectedImageId.Id });
    await trigger.recreateContainer(
      docker.dockerApi,
      spec,
      'nginx:0.9.0',
      container,
      trigger.log,
      undefined,
      rollbackConfig,
    );

    expect(docker.calls[0]).toMatch(/^rename nginx to nginx-old-\d+$/);
    expect(docker.containers).toEqual([
      { id: 'new-1', name: 'nginx', image: 'nginx:0.9.0', running: true, started: true },
    ]);
    expect(updateOperationStore.listActiveOperations()).toEqual(active);
  });

  test.each([
    ['running', true],
    ['stopped', false],
  ])('a rollback asks before it changes a %s container, and backs out', async (_name, running) => {
    const { docker, trigger } = arrange([{ ...oldContainer(true), running }]);
    vi.mocked(trigger.resolveComposeServiceContext).mockRestore();
    vi.spyOn(trigger, 'getComposeFile').mockResolvedValue(
      Buffer.from(`services:\n  nginx:\n    image: ${OLD_IMAGE}\n`),
    );
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(
      makeCompose({ nginx: { image: OLD_IMAGE } }),
    );
    vi.spyOn(trigger, 'writeComposeFile').mockResolvedValue(undefined);
    const container = composeContainer();
    const spec = await docker.dockerApi.getContainer('old-id').inspect();
    const before = structuredClone(docker.containers);
    const onStop = vi.fn(() => {
      throw new Error('recreated meanwhile');
    });

    await trigger.stopAndRemoveContainer({}, spec, container, trigger.log, { onStop });
    // The monitor hands over a copy of the spec, so it can't be what links the two.
    await expect(
      trigger.recreateContainer(
        docker.dockerApi,
        { ...spec },
        'nginx:0.9.0',
        container,
        trigger.log,
      ),
    ).rejects.toThrow('recreated meanwhile');

    expect(onStop).toHaveBeenCalledTimes(1);
    expect(docker.containers).toEqual(before);
    expect(docker.calls.filter((call) => call.startsWith('stop nginx-old'))).toEqual([]);
  });

  test.each([
    ['a batch of two services', false, ['nginx', 'redis']],
    ['compose-file-once with replicas', true, ['nginx', 'nginx']],
  ])('records each container of %s on its own operation', async (_name, once, services) => {
    const members = services.map((service, index) => ({ service, name: `web-${index + 1}` }));
    const { docker, trigger } = arrange(
      members.map(({ name }) => ({ ...oldContainer(true), id: `${name}-id`, name })),
    );
    trigger.configuration.composeFileOnce = once;
    const image = (service: string) => `${service}:1.0.0`;
    vi.spyOn(trigger, 'getComposeFile').mockResolvedValue(
      Buffer.from(
        `services:\n${[...new Set(services)]
          .map((service) => `  ${service}:\n    image: ${image(service)}\n`)
          .join('')}`,
      ),
    );
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(
      makeCompose(
        Object.fromEntries(services.map((service) => [service, { image: image(service) }])),
      ),
    );
    vi.spyOn(trigger, 'writeComposeFile').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'maybeStartAutoRollbackMonitor').mockResolvedValue(undefined);
    const containers = members.map(({ service, name }) =>
      makeContainer({
        id: `${name}-id`,
        name,
        imageName: service,
        updateAvailable: true,
        labels: { 'com.docker.compose.service': service },
      }),
    );
    for (const { id, name } of containers as Array<{ id: string; name: string }>) {
      updateOperationStore.insertOperation({
        id: `op-${name}`,
        containerName: name,
        containerId: id,
        status: 'queued',
        phase: 'queued',
      } as never);
    }

    await trigger.processComposeFile(COMPOSE_FILE, containers, undefined, {
      operationIds: new Map(
        members.map(({ name }) => [`${name}-id`, `op-${name}`] as [string, string]),
      ),
    });

    for (const { name } of members) {
      expect(operation(`op-${name}`)).toMatchObject({
        status: 'succeeded',
        oldContainerId: `${name}-id`,
        oldName: name,
        tempName: expect.stringMatching(new RegExp(`^${name}-old-\\d+$`)),
      });
    }
    expect(docker.containers.map(({ name }) => name).sort()).toEqual(['web-1', 'web-2']);
  });

  describe('through a compose file batch', () => {
    const scheduler = vi.fn();

    function arrangeBatch(initial = [oldContainer(true)], services = ['nginx']) {
      const { docker, trigger } = arrange(initial);
      const images = Object.fromEntries(
        services.map((service) => [service, { image: `${service}:1.0.0` }]),
      );
      let file = `services:\n${services.map((service) => `  ${service}:\n    image: ${service}:1.0.0\n`).join('')}`;
      vi.spyOn(trigger, 'getComposeFile').mockImplementation(async () => Buffer.from(file));
      vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(makeCompose(images));
      const writes = vi
        .spyOn(trigger, 'writeComposeFile')
        .mockImplementation(async (_path, text) => {
          file = text;
        });
      const monitor = vi
        .spyOn(trigger, 'maybeStartAutoRollbackMonitor')
        .mockResolvedValue(undefined);
      scheduler.mockReset();
      trigger.containerUpdateExecutor.scheduleDeferredReconciliation = scheduler;
      const lastFile = () => file;
      const editFile = (edit: (text: string) => string) => {
        file = edit(file);
      };
      const mockLog = trigger.log;
      return { docker, trigger, writes, monitor, lastFile, editFile, mockLog };
    }

    const member = (service = 'nginx', name = service, id = 'old-id') =>
      makeContainer({
        id,
        name,
        imageName: service,
        updateAvailable: true,
        labels: { 'com.docker.compose.service': service },
      });

    const update = (trigger, containers = [member()], runtimeContext: object = {}) =>
      trigger.processComposeFile(COMPOSE_FILE, containers, undefined, {
        operationId: 'op-1',
        ...runtimeContext,
      });

    test('ends an inserted operation succeeded', async () => {
      const { docker, trigger } = arrangeBatch();

      await update(trigger);

      expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
      expect(operation()).toMatchObject({
        status: 'succeeded',
        containerId: 'old-id',
        triggerName: 'dockercompose.test',
      });
    });

    test('ends an inserted operation rolled back', async () => {
      const { docker, trigger } = arrangeBatch();
      docker.failures.startOfNewImage = dockerError(500, 'port is already allocated');

      await expect(update(trigger)).rejects.toThrow('port is already allocated');

      expect(operation()).toMatchObject({ status: 'rolled-back', containerId: 'old-id' });
    });

    test.each([false, true])(
      'preserves completed services and skips later services after an unhealthy replacement (file-once=%s)',
      async (composeFileOnce) => {
        const earlier = { ...oldContainer(true), id: 'api-id', name: 'api', image: 'api:1.0.0' };
        const later = { ...oldContainer(true), id: 'web-id', name: 'web', image: 'web:1.0.0' };
        const { docker, trigger, lastFile } = arrangeBatch(
          [earlier, oldContainer(true), later],
          ['api', 'nginx', 'web'],
        );
        trigger.configuration.composeFileOnce = composeFileOnce;
        docker.imageHealth.set('api:1.1.0', { healthcheck: ['CMD', 'probe'], health: 'healthy' });
        docker.imageHealth.set(NEW_IMAGE, {
          healthcheck: ['CMD', 'probe'],
          health: 'unhealthy',
        });

        await expect(
          trigger.processComposeFile(
            COMPOSE_FILE,
            [member('api', 'api', 'api-id'), member(), member('web', 'web', 'web-id')],
            undefined,
            {
              operationIds: new Map([
                ['api-id', 'op-api'],
                ['old-id', 'op-1'],
              ]),
            },
          ),
        ).rejects.toThrow('Health gate failed: container nginx reported unhealthy');

        expect(operation('op-api').status).toBe('succeeded');
        expect(operation()).toMatchObject({
          status: 'rolled-back',
          rollbackReason: 'health_gate_failed',
        });
        expect(docker.containers).toMatchObject([
          oldContainer(true),
          later,
          { name: 'api', image: 'api:1.1.0', running: true },
        ]);
        expect(docker.calls).not.toContain('create web web:1.1.0');
        expect(lastFile()).toContain('image: api:1.1.0');
        expect(lastFile()).toContain('image: nginx:1.0.0');
        expect(lastFile()).toContain('image: web:1.0.0');
        expect(emitContainerRolledBack).toHaveBeenCalledWith(
          expect.objectContaining({
            containerName: 'nginx',
            trigger: 'health-gate',
            fromVersion: '1.0.0',
            toVersion: '1.1.0',
            reason: 'Health gate failed: container nginx reported unhealthy',
          }),
        );
      },
    );

    test('uses the configured health timeout and stops the heartbeat on rollback', async () => {
      const { docker, trigger, lastFile } = arrangeBatch();
      docker.imageHealth.set(NEW_IMAGE, { healthcheck: ['CMD', 'probe'], health: 'starting' });
      vi.spyOn(trigger, 'getRollbackConfig').mockReturnValue({
        autoRollback: false,
        rollbackWindow: 180_000,
      });
      vi.useFakeTimers();
      const phases = vi.spyOn(updateOperationStore, 'updateOperation');
      const sleepMock = vi.mocked(sleep);
      const sleepImplementation = sleepMock.getMockImplementation();
      sleepMock.mockImplementation((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
      try {
        const finished = update(trigger).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(179_000);
        expect(operation()).toMatchObject({ status: 'in-progress', phase: 'health-gate' });
        expect(docker.containers.some(({ id }) => id === 'old-id')).toBe(true);
        const waits = () => phases.mock.calls.filter(([, patch]) => patch?.phase === 'health-gate');
        expect(waits().length).toBeGreaterThan(1);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(await finished).toMatchObject({
          message: 'Health gate timed out after 180000ms for container nginx',
        });
        expect(operation()).toMatchObject({
          status: 'rolled-back',
          rollbackReason: 'health_gate_failed',
        });
        expect(lastFile()).toContain('image: nginx:1.0.0');
        const heartbeats = waits().length;
        await vi.advanceTimersByTimeAsync(20_000);
        expect(waits()).toHaveLength(heartbeats);
      } finally {
        sleepMock.mockImplementation(sleepImplementation!);
        vi.useRealTimers();
      }
    });

    test.each([false, true])(
      'preserves operator edits made during the health gate (image conflict: %s)',
      async (conflict) => {
        const { docker, trigger, editFile, lastFile } = arrangeBatch();
        docker.imageHealth.set(NEW_IMAGE, { healthcheck: ['CMD', 'probe'], health: 'starting' });
        vi.spyOn(trigger, 'waitForContainerHealthy').mockImplementation(async () => {
          expect(operation().phase).toBe('health-gate');
          editFile(
            (text) =>
              (conflict ? text.replace(NEW_IMAGE, 'nginx:operator-choice') : text) +
              '  redis:\n    image: redis:7\n',
          );
          throw new Error('reported unhealthy');
        });

        await expect(update(trigger)).rejects.toThrow(
          conflict ? 'its image changed after Drydock wrote the file' : 'reported unhealthy',
        );
        expect(docker.containers).toEqual([oldContainer(true)]);
        expect(lastFile()).toContain('image: redis:7');
        expect(lastFile()).toContain(
          conflict ? 'image: nginx:operator-choice' : `image: ${OLD_IMAGE}`,
        );
        expect(operation().phase).toBe(conflict ? 'rollback-failed' : 'rolled-back');
      },
    );

    test('reports when the previous container cannot be restored after a health failure', async () => {
      const { docker, trigger } = arrangeBatch();
      docker.imageHealth.set(NEW_IMAGE, { healthcheck: ['CMD', 'probe'], health: 'unhealthy' });
      docker.failures.renameBack = dockerError(409, 'name is occupied');

      await expect(update(trigger)).rejects.toThrow('reported unhealthy');

      expect(operation()).toMatchObject({
        status: 'failed',
        phase: 'rollback-failed',
        rollbackReason: 'health_gate_failed',
      });
      expect(emitContainerRollbackFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          containerName: 'nginx',
          trigger: 'health-gate',
          reason: expect.stringContaining('the previous container could not be restored'),
        }),
      );
    });

    test('keeps the health failure reason if the runtime restores but writing the file fails', async () => {
      const { docker, trigger, writes } = arrangeBatch();
      docker.imageHealth.set(NEW_IMAGE, { healthcheck: ['CMD', 'probe'], health: 'unhealthy' });
      writes
        .mockImplementationOnce(writes.getMockImplementation()!)
        .mockRejectedValueOnce(new Error('file is read-only'));

      await expect(update(trigger)).rejects.toThrow('file is read-only');

      expect(docker.containers).toEqual([oldContainer(true)]);
      expect(operation()).toMatchObject({
        status: 'failed',
        phase: 'rollback-failed',
        rollbackReason: 'health_gate_failed',
      });
    });

    test('announces a deferred health rollback and its final result', async () => {
      const { docker, trigger, lastFile } = arrangeBatch();
      docker.imageHealth.set(NEW_IMAGE, { healthcheck: ['CMD', 'probe'], health: 'unhealthy' });
      docker.failures.renameBack = new Error('socket hang up');

      await expect(update(trigger)).rejects.toThrow('reported unhealthy');

      expect(operation()).toMatchObject({
        phase: 'rollback-deferred',
        rollbackReason: 'health_gate_failed',
      });
      expect(lastFile()).toContain('image: nginx:1.0.0');
      expect(emitContainerRollbackFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          trigger: 'health-gate',
          reason: expect.stringContaining('the rollback is deferred'),
        }),
      );

      docker.failures.renameBack = undefined;
      await reconcile(trigger, docker);

      expect(docker.containers).toEqual([oldContainer(true)]);
      expect(operation().status).toBe('rolled-back');
      expect(emitContainerRolledBack).toHaveBeenCalledWith(
        expect.objectContaining({
          trigger: 'health-gate',
        }),
      );
    });

    test('puts one container of a shared operation id on the row', async () => {
      const { docker, trigger } = arrangeBatch(
        [
          { ...oldContainer(true), id: 'web-id', name: 'web' },
          { ...oldContainer(true), id: 'api-id', name: 'api' },
        ],
        ['web', 'api'],
      );

      await update(trigger, [member('web', 'web', 'web-id'), member('api', 'api', 'api-id')]);

      expect(docker.containers).toHaveLength(2);
      expect(operation().status).toBe('succeeded');
      // The row stays with whichever was replaced first.
      const [, first] = docker.calls[0].split(' ');
      expect(operation()).toMatchObject({ containerId: `${first}-id`, oldName: first });
    });

    test('stops at a cancellation made during the pull and restores the file', async () => {
      const { docker, trigger, writes, monitor, lastFile } = arrangeBatch();
      queueOperation();
      vi.mocked(trigger.pullImage).mockImplementation(async () => {
        updateOperationStore.requestOperationCancellation('op-1');
      });
      const postStart = vi.spyOn(trigger, 'runServicePostStartHooks');

      await update(trigger);

      expect(docker.calls).toEqual([]);
      expect(writes).toHaveBeenCalledTimes(2);
      expect(lastFile()).toContain('image: nginx:1.0.0');
      expect(postStart).not.toHaveBeenCalled();
      expect(monitor).not.toHaveBeenCalled();
      expect(operation()).toMatchObject({ status: 'failed', lastError: 'Cancelled by operator' });
    });

    test('keeps the file change of the service that was not cancelled', async () => {
      const { docker, trigger, lastFile } = arrangeBatch(
        [
          { ...oldContainer(true), id: 'web-id', name: 'web' },
          { ...oldContainer(true), id: 'api-id', name: 'api' },
        ],
        ['web', 'api'],
      );
      for (const name of ['web', 'api']) {
        updateOperationStore.insertOperation({
          id: `op-${name}`,
          containerName: name,
          containerId: `${name}-id`,
          status: 'queued',
          phase: 'queued',
        } as never);
      }
      vi.mocked(trigger.pullImage).mockImplementation(async (_api, _auth, image) => {
        if (String(image).startsWith('api:')) {
          updateOperationStore.requestOperationCancellation('op-api');
        }
      });

      await trigger.processComposeFile(
        COMPOSE_FILE,
        [member('web', 'web', 'web-id'), member('api', 'api', 'api-id')],
        undefined,
        {
          operationIds: new Map([
            ['web-id', 'op-web'],
            ['api-id', 'op-api'],
          ]),
        },
      );

      expect(lastFile()).toContain('image: web:1.1.0');
      expect(lastFile()).toContain('image: api:1.0.0');
      expect(operation('op-web').status).toBe('succeeded');
      expect(operation('op-api').status).toBe('failed');
      expect(docker.containers.map(({ image }) => image).sort()).toEqual([OLD_IMAGE, 'web:1.1.0']);
    });

    test.each([
      ['its answer is lost', { afterRenameAway: new Error('socket hang up') }],
      ['Docker answers 504', { afterRenameAway: dockerError(504, 'gateway timeout') }],
    ])('renames the container back when the rename happens but %s', async (_why, failures) => {
      const { docker, trigger } = arrangeBatch();
      Object.assign(docker.failures, failures);

      await expect(update(trigger)).rejects.toBe(failures.afterRenameAway);

      expect(docker.calls.map((call) => call.split(' ')[0])).toEqual(['rename', 'rename']);
      expect(docker.containers).toEqual([oldContainer(true)]);
      expect(operation().status).toBe('failed');
      expect(scheduler).not.toHaveBeenCalled();
    });

    test('renames the container back when recording the rename fails', async () => {
      const { docker, trigger } = arrangeBatch();
      const real = updateOperationStore.updateOperation;
      vi.spyOn(updateOperationStore, 'updateOperation').mockImplementation((id, patch) => {
        if (patch?.phase === 'renamed') {
          throw new Error('database is locked');
        }
        return real(id, patch);
      });

      await expect(update(trigger)).rejects.toThrow('database is locked');

      expect(docker.containers).toEqual([oldContainer(true)]);
      expect(operation().status).toBe('failed');
    });

    test.each([
      ['it cannot be renamed back', { renameBack: dockerError(500, 'daemon is busy') }],
      ['it cannot be read', { inspectRenamed: new Error('connect ECONNREFUSED') }],
    ])('leaves the operation to a later check when %s', async (_why, failures) => {
      const { docker, trigger, lastFile } = arrangeBatch();
      const blocked = vi.spyOn(trigger.containerUpdateExecutor, 'persistRollbackState');
      Object.assign(docker.failures, {
        afterRenameAway: new Error('socket hang up'),
        ...failures,
      });

      await expect(update(trigger)).rejects.toThrow('socket hang up');

      expect(operation()).toMatchObject({
        status: 'in-progress',
        phase: 'rollback-deferred',
        rollbackReason: 'rename_failed',
      });
      expect(scheduler).toHaveBeenCalledWith('nginx', 'op-1', 10_000);
      expect(lastFile()).toContain('image: nginx:1.0.0');

      docker.failures.renameBack = undefined;
      docker.failures.inspectRenamed = undefined;
      await trigger.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation(
        docker.dockerApi,
        member(),
        trigger.log,
        'op-1',
      );

      expect(docker.containers).toEqual([oldContainer(true)]);
      expect(operation().status).toBe('rolled-back');
      // No replacement was created, so the version stays on offer.
      expect(blocked).not.toHaveBeenCalled();
    });

    test('names the container and where it was left when nothing can check later', async () => {
      const { docker, trigger } = arrangeBatch();
      docker.failures.afterRenameAway = new Error('socket hang up');
      docker.failures.renameBack = dockerError(500, 'daemon is busy');
      trigger.containerUpdateExecutor.scheduleDeferredReconciliation = undefined;

      await expect(update(trigger)).rejects.toThrow(
        /socket hang up; container nginx may still be named nginx-old-\d+, rename it back to nginx/,
      );

      expect(operation().status).toBe('failed');
    });

    test.each([
      [
        'refused the rename and cannot be read',
        dockerError(409, 'name is already in use'),
        { inspectRenamed: new Error('read timeout') },
      ],
      ['lost the answer and no longer has the container', new Error('socket hang up'), {}],
    ])('keeps the error alone when Docker %s', async (_why, answer, failures) => {
      const { docker, trigger } = arrangeBatch();
      const message = answer.message;
      Object.assign(docker.failures, { afterRenameAway: answer, ...failures });
      if (!('inspectRenamed' in failures)) {
        const handle = docker.dockerApi.getContainer;
        docker.dockerApi.getContainer = (reference: string) => {
          const container = handle(reference);
          return {
            ...container,
            rename: async (options: { name: string }) => {
              await container.rename(options).catch((error) => {
                docker.containers.length = 0;
                throw error;
              });
            },
          };
        };
      }

      await expect(update(trigger)).rejects.toBe(answer);
      expect(answer.message).toBe(message);

      expect(scheduler).not.toHaveBeenCalled();
    });

    test('keeps the operation open while an unanswered stop may still land', async () => {
      const { docker, trigger, lastFile } = arrangeBatch();
      docker.failures.stopOfOldImage = new Error('socket hang up');
      const recordRollback = vi.spyOn(trigger.containerUpdateExecutor, 'persistRollbackState');

      await expect(update(trigger)).rejects.toThrow('socket hang up');

      expect(operation()).toMatchObject({
        status: 'in-progress',
        phase: 'rollback-deferred',
        oldContainerStopped: false,
        rollbackReason: 'compose_runtime_refresh_failed',
      });
      expect(scheduler).toHaveBeenCalledWith('nginx', 'op-1', 20_000);
      expect(lastFile()).toContain('image: nginx:1.0.0');
      expect(emitContainerUpdateFailed).not.toHaveBeenCalled();

      docker.containers[0].running = false;
      await trigger.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation(
        docker.dockerApi,
        member(),
        trigger.log,
        'op-1',
      );

      expect(docker.containers).toEqual([oldContainer(true)]);
      expect(operation().status).toBe('rolled-back');
      expect(emitContainerUpdateFailed).toHaveBeenCalledTimes(1);
      // The new version never started.
      expect(recordRollback).not.toHaveBeenCalled();
    });

    test.each([
      ['before the old container stops', 'create'],
      ['while a start that fails is under way', 'start'],
    ])('does not block a version whose update was cancelled %s', async (_when, step) => {
      const { docker, trigger } = arrangeBatch();
      const blocked = vi.spyOn(trigger.containerUpdateExecutor, 'persistRollbackState');
      const cancel = () => updateOperationStore.requestOperationCancellation('op-1');
      if (step === 'create') {
        const create = docker.dockerApi.createContainer;
        docker.dockerApi.createContainer = async (spec: { name: string; Image: string }) => {
          const created = await create(spec);
          cancel();
          return created;
        };
      } else {
        docker.failures.startOfNewImage = dockerError(500, 'port is already allocated');
        const start = trigger.containerUpdateExecutor.startReplacement.bind(
          trigger.containerUpdateExecutor,
        );
        vi.spyOn(trigger.containerUpdateExecutor, 'startReplacement').mockImplementation(
          async (...args) => {
            cancel();
            return start(...args);
          },
        );
      }

      await expect(update(trigger)).rejects.toThrow();

      expect(docker.containers).toEqual([oldContainer(true)]);
      expect(operation()).toMatchObject({ status: 'rolled-back', cancelRequested: true });
      expect(blocked).not.toHaveBeenCalled();
    });

    test('blocks the version a put-off rollback of a failed start had pulled', async () => {
      const { docker, trigger } = arrangeBatch();
      docker.failures.startOfNewImage = dockerError(500, 'port is already allocated');
      docker.failures.renameBack = new Error('socket hang up');
      const blocked = vi.spyOn(trigger.containerUpdateExecutor, 'persistRollbackState');
      await expect(update(trigger)).rejects.toThrow('port is already allocated');
      expect(operation().phase).toBe('rollback-deferred');

      docker.failures.renameBack = undefined;
      await reconcile(trigger, docker);

      expect(operation().status).toBe('rolled-back');
      expect(blocked).toHaveBeenCalledWith(
        expect.anything(),
        'rolled-back',
        expect.objectContaining({ pulledImage: NEW_IMAGE }),
      );
    });

    const reconcile = (trigger, docker) =>
      trigger.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation(
        docker.dockerApi,
        member(),
        trigger.log,
        'op-1',
      );

    test.each([
      ['lands before the later check', true, 1],
      ['never lands', false, 0],
    ])(
      'runs post_start after the later check starts the container, stop that %s',
      async (_case, lands, runs) => {
        const { docker, trigger } = arrangeBatch();
        docker.failures.stopOfOldImage = new Error('socket hang up');
        const postStart = vi
          .spyOn(trigger, 'runServicePostStartHooks')
          .mockResolvedValue(undefined);

        await expect(update(trigger)).rejects.toThrow('socket hang up');
        expect(postStart).not.toHaveBeenCalled();
        docker.containers[0].running = !lands;
        await reconcile(trigger, docker);

        expect(docker.containers).toEqual([oldContainer(true)]);
        expect(postStart).toHaveBeenCalledTimes(runs);
        expect(operation().status).toBe('rolled-back');
      },
    );

    test('does not run post_start again for a container the rollback already started', async () => {
      const { docker, trigger } = arrangeBatch();
      docker.failures.afterStopOfOldImage = new Error('socket hang up');
      const postStart = vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue(undefined);

      await expect(update(trigger)).rejects.toThrow('socket hang up');
      await reconcile(trigger, docker);

      expect(postStart).toHaveBeenCalledTimes(1);
      expect(operation().status).toBe('rolled-back');
    });

    test('keeps post_start for a later check that is itself put off, and only warns if it fails', async () => {
      const { docker, trigger, mockLog } = arrangeBatch();
      docker.failures.stopOfOldImage = new Error('socket hang up');
      const postStart = vi
        .spyOn(trigger, 'runServicePostStartHooks')
        .mockRejectedValue(new Error('hook exited 1'));
      await expect(update(trigger)).rejects.toThrow('socket hang up');
      docker.containers[0].running = false;

      docker.failures.inspectRenamed = new Error('connect ECONNREFUSED');
      const getContainer = docker.dockerApi.getContainer;
      docker.dockerApi.getContainer = (reference: string) => ({
        ...getContainer(reference),
        inspect: async () => {
          throw new Error('connect ECONNREFUSED');
        },
      });
      await expect(reconcile(trigger, docker)).resolves.toBe('deferred');
      docker.dockerApi.getContainer = getContainer;
      await reconcile(trigger, docker);

      expect(postStart).toHaveBeenCalledTimes(1);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Compose post_start hook for restored nginx failed (hook exited 1)',
      );
      expect(operation().status).toBe('rolled-back');
    });

    test('drops post_start when the operation was closed some other way', async () => {
      const { docker, trigger } = arrangeBatch();
      docker.failures.stopOfOldImage = new Error('socket hang up');
      const postStart = vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue(undefined);
      await expect(update(trigger)).rejects.toThrow('socket hang up');
      const kept = () => trigger.containerUpdateExecutor.deferredPostStartHooks.size;
      expect(kept()).toBe(1);

      updateOperationStore.markOperationTerminal('op-1', { status: 'expired' });
      await reconcile(trigger, docker);

      expect(kept()).toBe(0);
      expect(postStart).not.toHaveBeenCalled();
    });

    test('still reports the failure when the operation closed before it could be put off', async () => {
      const { docker, trigger } = arrangeBatch();
      docker.failures.stopOfOldImage = new Error('socket hang up');
      const real = updateOperationStore.updateOperation;
      vi.spyOn(updateOperationStore, 'updateOperation').mockImplementation((id, patch) => {
        if (patch?.phase === 'rollback-deferred') {
          throw new Error('updateOperation cannot modify terminal operations');
        }
        return real(id, patch);
      });

      await expect(update(trigger)).rejects.toThrow('socket hang up');

      expect(scheduler).not.toHaveBeenCalled();
    });

    test.each([
      ['the stop answer is lost', { afterStopOfOldImage: new Error('socket hang up') }],
      [
        'it disappears while it is being restored',
        { stopOfOldImage: new Error('socket hang up'), vanishOnRenameBack: true },
      ],
    ])('rebuilds an AutoRemove container when %s', async (_when, failures) => {
      const { docker, trigger } = arrangeBatch([{ ...oldContainer(true), autoRemove: true }]);
      Object.assign(docker.failures, failures);

      await expect(update(trigger)).rejects.toThrow('socket hang up');

      expect(docker.containers).toMatchObject([
        { id: 'new-2', name: 'nginx', image: OLD_IMAGE, running: true },
      ]);
      expect(operation().status).toBe('rolled-back');
      expect(scheduler).not.toHaveBeenCalled();
    });

    test('rebuilds an AutoRemove container Docker is still removing', async () => {
      const { docker, trigger } = arrangeBatch([{ ...oldContainer(true), autoRemove: true }]);
      docker.failures.stopOfOldImage = dockerError(500, 'stop failed');
      const handle = docker.dockerApi.getContainer;
      docker.dockerApi.getContainer = (reference: string) => {
        const container = handle(reference);
        return {
          ...container,
          stop: async () => {
            docker.containers.find(({ id }) => id === 'old-id')!.removing = true;
            await container.stop();
          },
        };
      };

      await expect(update(trigger)).rejects.toThrow('stop failed');

      expect(docker.containers).toMatchObject([{ id: 'new-2', image: OLD_IMAGE, running: true }]);
    });

    test('does not take an AutoRemove container it cannot read for gone', async () => {
      const { docker, trigger } = arrangeBatch([{ ...oldContainer(true), autoRemove: true }]);
      docker.failures.stopOfOldImage = dockerError(500, 'stop failed');
      docker.failures.inspectRenamed = new Error('read failed');

      await expect(update(trigger)).rejects.toThrow('stop failed');

      expect(docker.containers).toEqual([{ ...oldContainer(true), autoRemove: true }]);
    });
  });

  describe('a rollback waiting out a stop it got no answer to', () => {
    /** Runs the rollback; `onSlept` sees how long it has waited after every sleep. */
    async function rollBackUnansweredStop(
      stopTimeout: number | undefined,
      onSlept: (slept: number, docker: ReturnType<typeof arrange>['docker']) => void,
      {
        autoRemove = false,
        lookFails = () => false,
      }: { autoRemove?: boolean; lookFails?: () => boolean } = {},
    ) {
      const { docker, trigger } = arrange();
      vi.mocked(trigger.resolveComposeServiceContext).mockRestore();
      vi.spyOn(trigger, 'getComposeFile').mockResolvedValue(
        Buffer.from(`services:\n  nginx:\n    image: ${OLD_IMAGE}\n`),
      );
      vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(
        makeCompose({ nginx: { image: OLD_IMAGE } }),
      );
      vi.spyOn(trigger, 'writeComposeFile').mockResolvedValue(undefined);
      docker.failures.stopOfOldImage = new Error('socket hang up');
      if (autoRemove) {
        docker.containers[0].autoRemove = true;
      }
      const spec = await docker.dockerApi.getContainer('old-id').inspect();
      const getContainer = docker.dockerApi.getContainer;
      docker.dockerApi.getContainer = (reference: string) => {
        const handle = getContainer(reference);
        return {
          ...handle,
          inspect: async () => {
            if (lookFails()) {
              throw new Error('socket hang up');
            }
            const inspection = await handle.inspect();
            return {
              ...inspection,
              Config: { ...inspection.Config, StopTimeout: stopTimeout },
            };
          },
        };
      };
      const sleeps: number[] = [];
      vi.mocked(trigger.containerUpdateExecutor.sleep).mockImplementation(async (milliseconds) => {
        sleeps.push(milliseconds);
        onSlept(
          sleeps.reduce((total, one) => total + one, 0),
          docker,
        );
      });

      await expect(
        trigger.recreateContainer(
          docker.dockerApi,
          spec,
          'nginx:0.9.0',
          composeContainer(),
          trigger.log,
        ),
      ).rejects.toThrow('socket hang up');

      return { docker, sleeps, slept: sleeps.reduce((total, one) => total + one, 0) };
    }

    /** The settle after the restored container is judged. */
    const LAST_SETTLE_MS = 2_000;

    test.each([
      [undefined, 8_000],
      [30, 24_000],
      [120, 100_000],
    ])(
      'starts the container again when the stop lands late, StopTimeout %s',
      async (stopTimeout, landsAt) => {
        let landed = false;
        const { docker, sleeps, slept } = await rollBackUnansweredStop(
          stopTimeout,
          (total, fake) => {
            if (!landed && total >= landsAt) {
              landed = true;
              fake.containers[0].running = false;
            }
          },
        );

        expect(docker.calls).toContain(`start nginx ${OLD_IMAGE}`);
        expect(docker.containers).toMatchObject([{ id: 'old-id', running: true }]);
        expect(slept).toBe(landsAt + LAST_SETTLE_MS);
        expect(Math.max(...sleeps)).toBe(2_000);
      },
    );

    test.each([
      [undefined, 12_000],
      [86_400, 602_000],
    ])(
      'gives a stop that never lands only so long, StopTimeout %s',
      async (stopTimeout, waited) => {
        const { docker, slept } = await rollBackUnansweredStop(stopTimeout, () => {});

        expect(slept).toBe(waited + LAST_SETTLE_MS);
        expect(docker.containers).toEqual([oldContainer(true)]);
      },
    );

    test('counts the time its looks take against the wait', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { sleeps } = await rollBackUnansweredStop(120, () => {
          vi.setSystemTime(Date.now() + 61_000);
        });

        // Two looks cover the 122 seconds, then the last settle.
        expect(sleeps).toEqual([2_000, 2_000, LAST_SETTLE_MS]);
      } finally {
        vi.useRealTimers();
      }
    });

    test('keeps waiting through a look that fails', async () => {
      let failing = false;
      const { docker, slept } = await rollBackUnansweredStop(
        undefined,
        (total, fake) => {
          failing = total >= 2_000 && total < 6_000;
          if (total === 6_000) {
            fake.containers[0].running = false;
          }
        },
        { lookFails: () => failing },
      );

      expect(docker.containers).toMatchObject([{ id: 'old-id', running: true }]);
      expect(slept).toBe(6_000 + LAST_SETTLE_MS);
    });

    test('stops waiting once Docker has removed an AutoRemove container', async () => {
      let removed = false;
      const { docker, sleeps } = await rollBackUnansweredStop(
        120,
        (total, fake) => {
          if (!removed && total >= 4_000) {
            removed = true;
            fake.containers.splice(0, 1);
          }
        },
        { autoRemove: true },
      );

      expect(docker.containers).toMatchObject([{ name: 'nginx', image: OLD_IMAGE, running: true }]);
      expect(sleeps.slice(0, 2)).toEqual([2_000, 2_000]);
      expect(sleeps.length).toBeLessThan(5);
    });
  });

  describe('compose file left naming the new image', () => {
    const describeLeftover = (
      trigger,
      fileImage: string | Error,
      targetImage: string | undefined,
      oldImage: string | undefined,
    ) => {
      const resolve = vi.mocked(trigger.resolveComposeServiceContext);
      if (fileImage instanceof Error) {
        resolve.mockRejectedValue(fileImage);
      } else {
        resolve.mockResolvedValue({
          composeFile: COMPOSE_FILE,
          compose: { services: { nginx: { image: fileImage } } },
          service: 'nginx',
        } as never);
      }
      return trigger.describeComposeFileLeftover(composeContainer(), targetImage, oldImage);
    };

    test.each([
      ['another tag', 'nginx:1.1.0', 'nginx:1.0.0', true],
      [
        'the same tag spelt with its registry',
        'docker.io/library/nginx:1.0.0',
        'nginx:1.0.0',
        false,
      ],
      ['no tag for latest', 'registry:5000/nginx', 'registry:5000/nginx:latest', false],
      ['another digest', 'nginx:1.0.0@sha256:b', 'nginx:1.0.0@sha256:a', true],
      ['the same digest', 'nginx@sha256:a', 'nginx:1.0.0@sha256:a', false],
    ])('compares %s', async (_name, fileImage, oldImage, named) => {
      const { trigger } = arrange();

      const message = await describeLeftover(trigger, fileImage, NEW_IMAGE, oldImage);

      expect(message !== undefined).toBe(named);
    });

    test.each([
      [undefined, OLD_IMAGE],
      [NEW_IMAGE, undefined],
    ])('says nothing without both images', async (targetImage, oldImage) => {
      const { trigger } = arrange();

      await expect(
        describeLeftover(trigger, NEW_IMAGE, targetImage, oldImage),
      ).resolves.toBeUndefined();
    });

    test('still warns when the compose file cannot be read', async () => {
      const { trigger } = arrange();

      await expect(
        describeLeftover(trigger, new Error('unreadable'), NEW_IMAGE, OLD_IMAGE),
      ).resolves.toBe(
        `the compose file may still name ${NEW_IMAGE}; check it before the next docker compose up`,
      );
      await expect(
        describeLeftover(trigger, new Error('unreadable'), OLD_IMAGE, OLD_IMAGE),
      ).resolves.toBeUndefined();
    });
  });
});

describe('compose post_start hooks across a restart', () => {
  const ready = async () => {};
  const failingHook = async () => {
    throw new Error('hook exited 1');
  };
  /** The update's state at a phase, with the replacement or the old container running. */
  const atPhase = (snapshots: Snapshot[], phase: string) =>
    snapshots.findLast(({ operation }) => operation.phase === phase)!;

  /** What startup recovery warns about. */
  function watchRecoveryWarnings() {
    const warn = vi.fn();
    vi.spyOn(log, 'child').mockReturnValue({ info: vi.fn(), warn, debug: vi.fn() } as never);
    return warn;
  }

  /** The old container stopped and the replacement not started, which recovery undoes. */
  const beforeStart = (snapshots: Snapshot[]) =>
    snapshots.find(({ operation }) => operation.phase === 'old-stopped')!;

  async function recoverWithHooks(snapshot: Snapshot, run: () => Promise<unknown> = ready) {
    let ranOn: string[] = [];
    const recovered = await recover(snapshot, (trigger, docker) => {
      ranOn = declarePostStart(trigger, docker, run);
    });
    return { ...recovered, ranOn };
  }

  test('records them as run only once they have', async () => {
    const hooked = await runUpdate({ postStart: ready });
    const failed = await runUpdate({ postStart: failingHook });
    const none = await runUpdate();

    expect(hooked.error).toBeUndefined();
    expect(hooked.snapshots.map(({ operation }) => operation.phase)).toContain('health-gate');
    expect((failed.error as Error).message).toBe('hook exited 1');
    expect(failed.snapshots.map(({ operation }) => operation.phase)).not.toContain('health-gate');
    expect(none.snapshots.map(({ operation }) => operation.phase)).not.toContain('health-gate');
  });

  test('does not record hooks the runner skipped', async () => {
    const skipped = async () => false;

    const { snapshots, error } = await runUpdate({ postStart: skipped });

    expect(error).toBeUndefined();
    expect(snapshots.map(({ operation }) => operation.phase)).not.toContain('health-gate');
  });

  test('recovery does not record hooks the runner skipped', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const phases = vi.spyOn(updateOperationStore, 'updateOperation');

    const { operation } = await recoverWithHooks(
      atPhase(snapshots, 'new-started'),
      async () => false,
    );

    expect(operation).toMatchObject({ status: 'succeeded' });
    expect(operation.lastError).toBeUndefined();
    expect(phases.mock.calls.filter(([, patch]) => patch?.phase === 'health-gate')).toEqual([]);
  });

  /** A replacement with a healthcheck, whose reported state a hook can change. */
  function watchReplacement(
    trigger: any,
    docker: ReturnType<typeof createFakeDocker>,
    state: { health: string; restarting?: boolean; unreadable?: boolean; looks: number },
  ) {
    trigger.containerUpdateExecutor.hasHealthcheckConfigured = () => true;
    const { getContainer } = docker.dockerApi;
    docker.dockerApi.getContainer = (reference: string) => {
      const handle = getContainer(reference);
      return {
        ...handle,
        inspect: async () => {
          if (reference === 'new-1') {
            state.looks += 1;
          }
          // Both ways recovery reads the replacement: by its id and by the service's name.
          if (state.unreadable && (reference === 'new-1' || reference === 'nginx')) {
            throw new Error('connect ECONNREFUSED');
          }
          const inspection = await handle.inspect();
          if (inspection.Id !== 'new-1') {
            return inspection;
          }
          return {
            ...inspection,
            State: {
              ...inspection.State,
              Restarting: state.restarting === true,
              Health: { Status: state.health },
            },
          };
        },
      };
    };
  }

  test.each([
    ['stops', 'stopped'],
    ['restarts', 'restarting'],
    ['turns unhealthy', 'unhealthy'],
    ['is removed', 'gone'],
  ])('looks again after the hooks and restores the old one when it %s', async (_when, how) => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const state = { health: 'healthy', restarting: false, looks: 0 };

    const { docker, operation } = await recover(
      atPhase(snapshots, 'new-started'),
      (trigger, docker) => {
        watchReplacement(trigger, docker, state);
        declarePostStart(trigger, docker, async () => {
          const replacement = docker.containers.find(({ id }) => id === 'new-1')!;
          if (how === 'stopped') {
            replacement.running = false;
          }
          if (how === 'restarting') {
            state.restarting = true;
          }
          if (how === 'unhealthy') {
            state.health = 'unhealthy';
          }
          if (how === 'gone') {
            await docker.dockerApi.getContainer('new-1').remove({ force: true });
          }
        });
      },
    );

    expect(docker.containers).toMatchObject([{ id: 'old-id', image: OLD_IMAGE, running: true }]);
    expect(operation).toMatchObject({ status: 'rolled-back' });
  });

  test('restores the old one when Docker still calls a dying replacement healthy', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    let dying = false;

    const { docker, operation } = await recover(
      atPhase(snapshots, 'new-started'),
      (trigger, docker) => {
        watchReplacement(trigger, docker, { health: 'healthy', looks: 0 });
        const { getContainer } = docker.dockerApi;
        docker.dockerApi.getContainer = (reference: string) => {
          const handle = getContainer(reference);
          return {
            ...handle,
            inspect: async () => {
              const inspection = await handle.inspect();
              if (dying && inspection.Id === 'new-1') {
                // This answer is the last one that says it runs.
                docker.containers.find(({ id }) => id === 'new-1')!.running = false;
              }
              return inspection;
            },
          };
        };
        declarePostStart(trigger, docker, async () => {
          dying = true;
        });
      },
    );

    expect(docker.containers).toMatchObject([{ id: 'old-id', image: OLD_IMAGE, running: true }]);
    expect(operation).toMatchObject({ status: 'rolled-back' });
  });

  test('decides nothing when the replacement cannot be read after its hooks', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const state = { health: 'healthy', unreadable: false, looks: 0 };

    const { docker, operation } = await recover(
      atPhase(snapshots, 'new-started'),
      (trigger, docker) => {
        watchReplacement(trigger, docker, state);
        declarePostStart(trigger, docker, async () => {
          state.unreadable = true;
        });
      },
    );

    expect(docker.containers).toHaveLength(2);
    expect(operation).toMatchObject({ status: 'in-progress' });
  });

  test('looks at the replacement once more only when hooks were run', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const looks = async (hooks: boolean) => {
      const state = { health: 'healthy', looks: 0 };
      await recover(atPhase(snapshots, 'new-started'), (trigger, docker) => {
        watchReplacement(trigger, docker, state);
        if (hooks) {
          declarePostStart(trigger, docker);
        }
      });
      return state.looks;
    };

    const without = await looks(false);

    expect(await looks(true)).toBe(without + 1);
  });

  test('runs them before watching an old container it finds already running', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const cut = structuredClone(atPhase(snapshots, 'new-created'));
    const old = cut.containers.find(({ image }) => image === OLD_IMAGE)!;
    old.startedAt = new Date(Date.now() + 60_000).toISOString();
    old.running = true;
    let ranOn: string[] = [];
    let sleeps = 0;

    const { docker, operation } = await recover(cut, (trigger, docker) => {
      ranOn = declarePostStart(trigger, docker);
      // It needs its hook to stay up: the wait after the settle one is the watch.
      trigger.containerUpdateExecutor.sleep = async () => {
        sleeps += 1;
        if (sleeps > 1 && ranOn.length === 0) {
          docker.containers.find(({ id }) => id === 'old-id')!.running = false;
        }
      };
    });

    expect(docker.containers).toMatchObject([{ id: 'old-id', running: true }]);
    expect(operation).toMatchObject({ status: 'rolled-back' });
    expect(ranOn).toEqual([OLD_IMAGE]);
  });

  test('a record that cannot be written does not fail the update', async () => {
    const real = updateOperationStore.updateOperation;
    vi.spyOn(updateOperationStore, 'updateOperation').mockImplementation((id, patch) => {
      if (patch?.phase === 'health-gate') {
        throw new Error('updateOperation cannot modify terminal operations');
      }
      return real(id, patch);
    });

    const { error, docker } = await runUpdate({ postStart: ready });

    expect(error).toBeUndefined();
    expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
  });

  test('a restart at any point of a good update runs them once on what is left', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const seen = new Set<string>();

    for (const snapshot of snapshots) {
      const { docker, operation, ranOn } = await recoverWithHooks(snapshot);
      const at = stateOf(snapshot);
      const [service] = docker.containers;
      let expected: string[] = [];
      if (service.image === OLD_IMAGE) {
        expected = docker.calls.some((call) => call.startsWith('start ')) ? [OLD_IMAGE] : [];
      } else if (operation.status === 'succeeded' && snapshot.operation.phase !== 'health-gate') {
        expected = snapshot.operation.status === 'succeeded' ? [] : [NEW_IMAGE];
      }
      expect(ranOn, at).toEqual(expected);
      seen.add(`${service.image} ${ranOn.length}`);
    }

    expect([...seen].sort()).toEqual([
      'nginx:1.0.0 0',
      'nginx:1.0.0 1',
      'nginx:1.1.0 0',
      'nginx:1.1.0 1',
    ]);
  });

  test('a second restart during the recovery still leaves them run on the old container', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    let checked = 0;

    for (const first of snapshots) {
      const nested = snapshotRecorder(() => running!.containers);
      let running: ReturnType<typeof createFakeDocker> | undefined;
      let ranFirst: string[] = [];
      await recover(
        first,
        (trigger, docker) => {
          running = docker;
          ranFirst = declarePostStart(trigger, docker);
        },
        () => running && nested.record(),
      );
      if (!ranFirst.includes(OLD_IMAGE)) {
        continue;
      }
      // Cut wherever the first recovery had not yet closed the operation.
      for (const second of nested.snapshots.filter(
        ({ operation }) => operation.status === 'in-progress',
      )) {
        const { ranOn } = await recoverWithHooks(second);
        expect(ranOn, `${stateOf(first)} then ${stateOf(second)}`).toEqual([OLD_IMAGE]);
        checked += 1;
      }
    }

    expect(checked).toBeGreaterThan(3);
  });

  test('a container that was stopped runs none wherever the restart comes', async () => {
    const { snapshots } = await runUpdate({ running: false, postStart: ready });

    for (const snapshot of snapshots) {
      const { ranOn } = await recoverWithHooks(snapshot);
      expect(ranOn, stateOf(snapshot)).toEqual([]);
    }
  });

  test('a stopped container someone started again since runs none', async () => {
    const { snapshots } = await runUpdate({ running: false, postStart: ready });
    const cut = structuredClone(snapshots.findLast(({ containers }) => containers.length === 2)!);
    for (const container of cut.containers) {
      container.running = container.image === NEW_IMAGE;
    }

    const { ranOn } = await recoverWithHooks(cut);

    expect(ranOn).toEqual([]);
  });

  test('leaves alone an old container that was never stopped', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const cut = atPhase(
      snapshots.filter(({ containers }) => containers.some(({ name }) => name === 'nginx')),
      'renamed',
    );

    const { docker, ranOn } = await recoverWithHooks(cut);

    expect(docker.containers).toMatchObject([{ id: 'old-id', running: true }]);
    expect(ranOn).toEqual([]);
  });

  test('runs them when the old container is found started again since the update began', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const cut = structuredClone(atPhase(snapshots, 'new-created'));
    cut.containers.find(({ image }) => image === OLD_IMAGE)!.startedAt = new Date(
      Date.now() + 60_000,
    ).toISOString();

    const { ranOn } = await recoverWithHooks(cut);

    expect(ranOn).toEqual([OLD_IMAGE]);
  });

  test('a failing hook fails the operation and keeps the replacement', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });

    const { docker, operation } = await recoverWithHooks(
      atPhase(snapshots, 'new-started'),
      failingHook,
    );

    expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
    expect(operation).toMatchObject({
      status: 'failed',
      phase: 'failed',
      lastError: 'hook exited 1',
    });
    expect(emitContainerUpdateFailed).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'hook exited 1' }),
    );
  });

  test('a failing hook fails the operation when only the replacement is left', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const cut = structuredClone(
      snapshots.find(
        ({ operation, containers }) => operation.phase === 'new-started' && containers.length === 2,
      )!,
    );
    cut.containers = cut.containers.filter(({ image }) => image === NEW_IMAGE);

    const { docker, operation } = await recoverWithHooks(cut, failingHook);

    expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
    expect(operation).toMatchObject({ status: 'failed', lastError: 'hook exited 1' });
  });

  test('a failing hook on a restored container only warns', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });

    const warn = watchRecoveryWarnings();

    const { operation } = await recoverWithHooks(beforeStart(snapshots), failingHook);

    expect(operation).toMatchObject({ status: 'rolled-back' });
    expect(operation.lastError).not.toContain('hook exited 1');
    expect(warn).toHaveBeenCalledWith(
      'Compose post_start hook for restored nginx failed (hook exited 1)',
    );
  });

  test.each([
    ['the replacement it keeps', 'succeeded', 'nginx:1.1.0'],
    ['the container it restores', 'rolled-back', 'nginx:1.0.0'],
  ])('records an unreadable compose file against %s', async (_which, status, image) => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const cut = status === 'succeeded' ? atPhase(snapshots, 'new-started') : beforeStart(snapshots);

    const warn = watchRecoveryWarnings();

    const { docker, operation } = await recover(cut, (trigger) => {
      vi.mocked(trigger.resolveComposeServiceContext).mockRejectedValue(new Error('ENOENT'));
    });

    const note =
      'any post_start hooks of nginx were not run because its compose file could not be read (ENOENT)';
    expect(docker.containers).toMatchObject([{ image, running: true }]);
    expect(operation.status).toBe(status);
    expect(operation.lastError).toContain(note);
    expect(warn).toHaveBeenCalledWith(note);
  });

  test.each([
    ['succeeded', ready],
    ['failed', failingHook],
  ])('a later look does not run them again when they %s', async (status, run) => {
    const { snapshots } = await runUpdate({ postStart: ready });
    let ranOn: string[] = [];
    let unreachable = false;
    let delayed: any;

    const { operation, trigger, docker } = await recover(
      atPhase(snapshots, 'new-started'),
      (trigger, docker) => {
        delayed = docker;
        ranOn = declarePostStart(trigger, docker, async () => {
          unreachable = true;
          await run();
        });
        trigger.postStartLivenessGraceMs = 1;
        const { getContainer } = docker.dockerApi;
        docker.dockerApi.getContainer = (reference: string) => {
          const handle = getContainer(reference);
          return {
            ...handle,
            inspect: async () => {
              if (unreachable && reference === 'new-1') {
                throw new Error('connect ECONNREFUSED');
              }
              return handle.inspect();
            },
          };
        };
      },
    );
    // The first look was put off and the recovery helper looked again while still cut off.
    expect(operation.status).toBe('in-progress');
    expect(operation.phase).toBe(status === 'succeeded' ? 'health-gate' : 'new-started');

    unreachable = false;
    await trigger.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation(
      delayed.dockerApi,
      composeContainer(),
      trigger.log,
      'op-1',
    );

    expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
    expect(updateOperationStore.getOperationById('op-1')).toMatchObject({ status });
    expect(ranOn).toEqual([NEW_IMAGE]);
  });

  test.each([
    ['succeeded', ready, 'health-gate'],
    ['failed', failingHook, 'new-started'],
    ['were skipped', async () => false, 'new-started'],
  ])('a health wait after hooks that %s leaves the record of that', async (_how, run, phase) => {
    const { snapshots } = await runUpdate({ postStart: ready });
    const phases: string[] = [];

    await recover(atPhase(snapshots, 'new-started'), (trigger, docker) => {
      declarePostStart(trigger, docker, run);
      trigger.containerUpdateExecutor.hasHealthcheckConfigured = () => true;
      trigger.containerUpdateExecutor.waitForContainerHealthy = async () => {
        phases.push((updateOperationStore.getOperationById('op-1') as any).phase);
      };
    });

    expect(phases).toEqual([phase]);
  });

  describe('recovery waits no longer than 60 seconds for them', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A hook that says when it was started and ends when it is told to. */
    function heldHook() {
      let started!: () => void;
      let finish!: () => void;
      let fail!: (error: Error) => void;
      const running = new Promise<void>((resolve) => {
        started = resolve;
      });
      const ended = new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      const run = () => {
        started();
        return ended;
      };
      return { run, running, finish, fail };
    }

    const stillRunning =
      'the post_start hooks of nginx were still running after 60 seconds and recovery went on without waiting for them';

    test.each([
      ['the replacement it keeps', 'succeeded', 'nginx:1.1.0'],
      ['the container it restores', 'rolled-back', 'nginx:1.0.0'],
    ])('carries on without them on %s', async (_which, status, image) => {
      const { snapshots } = await runUpdate({ postStart: ready });
      const cut =
        status === 'succeeded' ? atPhase(snapshots, 'new-started') : beforeStart(snapshots);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const warn = watchRecoveryWarnings();
      const phases = vi.spyOn(updateOperationStore, 'updateOperation');
      const hook = heldHook();
      let done = false;

      const recovering = recoverWithHooks(cut, hook.run).then((recovered) => {
        done = true;
        return recovered;
      });
      await hook.running;
      await vi.advanceTimersByTimeAsync(59_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const { docker, operation } = await recovering;

      expect(docker.containers).toMatchObject([{ image, running: true }]);
      expect(operation.status).toBe(status);
      expect(operation.lastError).toContain(stillRunning);
      expect(warn).toHaveBeenCalledWith(stillRunning);

      hook.fail(new Error('gave up'));
      await vi.advanceTimersByTimeAsync(0);

      expect(warn).toHaveBeenCalledWith(
        'Compose post_start hook for nginx failed after recovery stopped waiting for it (gave up)',
      );
      expect(updateOperationStore.getOperationById('op-1')).toMatchObject({ status });
      expect(phases.mock.calls.filter(([, patch]) => patch?.phase === 'health-gate')).toEqual([]);
    });

    test('a hook that finishes after the operation is closed is not recorded as run', async () => {
      const { snapshots } = await runUpdate({ postStart: ready });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const hook = heldHook();

      const recovering = recoverWithHooks(atPhase(snapshots, 'new-started'), hook.run);
      await hook.running;
      await vi.advanceTimersByTimeAsync(60_000);
      await recovering;
      const phases = vi.spyOn(updateOperationStore, 'updateOperation');

      hook.finish();
      await vi.advanceTimersByTimeAsync(0);

      expect(phases).not.toHaveBeenCalled();
      expect(updateOperationStore.getOperationById('op-1')).toMatchObject({
        status: 'succeeded',
        lastError: stillRunning,
      });
    });

    const notRead =
      'any post_start hooks of nginx were not run because its compose file was not read within 60 seconds';

    test.each([
      ['the replacement it keeps', 'succeeded', 'nginx:1.1.0', 'answers'],
      ['the replacement it keeps', 'succeeded', 'nginx:1.1.0', 'fails'],
      ['the container it restores', 'rolled-back', 'nginx:1.0.0', 'answers'],
    ])(
      'carries on without a compose file it cannot read for %s (%s, %s), where the read later %s',
      async (_which, status, image, later) => {
        const { snapshots } = await runUpdate({ postStart: ready });
        const cut =
          status === 'succeeded' ? atPhase(snapshots, 'new-started') : beforeStart(snapshots);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const warn = watchRecoveryWarnings();
        let reading!: () => void;
        const read = new Promise<void>((resolve) => {
          reading = resolve;
        });
        let answer!: () => void;
        let fail!: (error: Error) => void;
        let ranOn: string[] = [];
        let done = false;

        const recovering = recover(cut, (trigger, docker) => {
          ranOn = declarePostStart(trigger, docker);
          const resolved = trigger.resolveComposeServiceContext();
          // Only the hook's read stalls; the restore's later look at the file answers.
          vi.mocked(trigger.resolveComposeServiceContext).mockImplementationOnce(() => {
            reading();
            return new Promise((resolve, reject) => {
              answer = () => resolve(resolved);
              fail = reject;
            });
          });
        }).then((recovered) => {
          done = true;
          return recovered;
        });
        await read;
        await vi.advanceTimersByTimeAsync(59_999);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        const { docker, operation } = await recovering;

        expect(docker.containers).toMatchObject([{ image, running: true }]);
        expect(operation.status).toBe(status);
        expect(operation.lastError).toContain(notRead);
        expect(warn).toHaveBeenCalledWith(notRead);
        expect(vi.getTimerCount()).toBe(0);

        if (later === 'answers') {
          answer();
        } else {
          fail(new Error('EIO'));
        }
        await vi.advanceTimersByTimeAsync(0);

        expect(ranOn).toEqual([]);
        expect(updateOperationStore.getOperationById('op-1')).toMatchObject({ status });
      },
    );

    test('finishes the restore when the second compose read stalls', async () => {
      const { snapshots } = await runUpdate();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const stalledRead = vi.fn(() => new Promise<never>(() => {}));
      const recovering = recover(beforeStart(snapshots), (trigger) => {
        vi.mocked(trigger.resolveComposeServiceContext)
          .mockResolvedValueOnce({
            composeFile: COMPOSE_FILE,
            compose: { services: { nginx: { image: NEW_IMAGE } } },
            service: 'nginx',
          })
          .mockImplementationOnce(stalledRead);
      });

      await vi.advanceTimersByTimeAsync(59_999);
      expect(stalledRead).toHaveBeenCalledOnce();
      expect(updateOperationStore.getOperationById('op-1')?.status).toBe('in-progress');
      await vi.advanceTimersByTimeAsync(1);

      expect(updateOperationStore.getOperationById('op-1')).toMatchObject({
        status: 'rolled-back',
        lastError: expect.stringContaining('the compose file could not be checked'),
      });
      const { docker } = await recovering;
      expect(docker.containers).toMatchObject([{ image: OLD_IMAGE, running: true }]);
      expect(vi.getTimerCount()).toBe(0);
    });

    test('a slow compose read and its hooks share the one limit', async () => {
      const { snapshots } = await runUpdate({ postStart: ready });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const hook = heldHook();
      let done = false;

      const recovering = recover(atPhase(snapshots, 'new-started'), (trigger, docker) => {
        declarePostStart(trigger, docker, hook.run);
        const resolved = trigger.resolveComposeServiceContext();
        vi.mocked(trigger.resolveComposeServiceContext).mockImplementationOnce(
          () => new Promise((resolve) => setTimeout(() => resolve(resolved), 40_000)),
        );
      }).then((recovered) => {
        done = true;
        return recovered;
      });
      await vi.advanceTimersByTimeAsync(40_000);
      await hook.running;
      await vi.advanceTimersByTimeAsync(19_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect((await recovering).operation.lastError).toBe(stillRunning);
      hook.finish();
    });

    test('hooks that finish in time leave no timer behind', async () => {
      const { snapshots } = await runUpdate({ postStart: ready });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      const { operation } = await recoverWithHooks(atPhase(snapshots, 'new-started'));

      expect(operation).toMatchObject({ status: 'succeeded' });
      expect(operation.lastError).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    });

    test('an update that was not interrupted waits for them however long they take', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const hook = heldHook();
      let done = false;

      const updating = runUpdate({ postStart: hook.run }).then((updated) => {
        done = true;
        return updated;
      });
      await hook.running;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(done).toBe(false);
      hook.finish();

      expect((await updating).error).toBeUndefined();
    });
  });

  test.each([
    ['before the replacement was removed', false],
    ['and again right after the removal', true],
  ])(
    'does not hold back a version whose replacement never started when restarted %s',
    async (_when, twice) => {
      const { snapshots } = await runUpdate({ fail: 'start', postStart: ready });
      let cut = snapshots.find(
        ({ operation, containers }) =>
          operation.phase === 'rollback-started' &&
          containers.some(({ image }) => image === NEW_IMAGE),
      )!;
      expect(cut.containers.find(({ image }) => image === NEW_IMAGE)).toMatchObject({
        started: false,
      });

      if (twice) {
        const nested = snapshotRecorder(() => daemon!.containers);
        let daemon: ReturnType<typeof createFakeDocker> | undefined;
        await recover(
          cut,
          (_trigger, docker) => {
            daemon = docker;
          },
          () => daemon && nested.record(),
        );
        cut = nested.snapshots.find(
          ({ operation, containers }) =>
            operation.status === 'in-progress' &&
            !containers.some(({ image }) => image === NEW_IMAGE),
        )!;
      }

      const { docker, operation, blocked } = await recoverWithHooks(cut);

      expect(docker.containers).toMatchObject([{ image: OLD_IMAGE, running: true }]);
      expect(operation).toMatchObject({ status: 'rolled-back' });
      expect(blocked).not.toHaveBeenCalled();
    },
  );

  test('a later look does not run them again on a container it has already restored', async () => {
    const { snapshots } = await runUpdate({ postStart: ready });
    let ranOn: string[] = [];
    let unreachable = false;
    let delayed: any;

    const { trigger, docker } = await recover(beforeStart(snapshots), (trigger, docker) => {
      delayed = docker;
      ranOn = declarePostStart(trigger, docker, async () => {
        unreachable = true;
      });
      const { getContainer } = docker.dockerApi;
      docker.dockerApi.getContainer = (reference: string) => {
        const handle = getContainer(reference);
        return {
          ...handle,
          inspect: async () => {
            if (unreachable && reference === 'old-id') {
              throw new Error('connect ECONNREFUSED');
            }
            return handle.inspect();
          },
        };
      };
    });
    unreachable = false;
    await trigger.containerUpdateExecutor.reconcileInProgressContainerUpdateOperation(
      delayed.dockerApi,
      composeContainer(),
      trigger.log,
      'op-1',
    );

    expect(docker.containers).toMatchObject([{ id: 'old-id', running: true }]);
    expect(updateOperationStore.getOperationById('op-1')).toMatchObject({ status: 'rolled-back' });
    expect(ranOn).toEqual([OLD_IMAGE]);
  });

  test.each([
    ['in dry-run mode', (trigger) => Object.assign(trigger.configuration, { dryrun: true }), {}],
    ['for a workload on an agent', () => {}, { agent: 'edge' }],
  ])('has none to run %s', async (_when, arrange, extra) => {
    openStore();
    const docker = createFakeDocker([oldContainer(true)]);
    const { trigger } = createTrigger(docker.dockerApi);
    declarePostStart(trigger, docker);
    arrange(trigger);

    await expect(
      trigger.resolveRecoveryPostStartHook({ ...composeContainer(), ...extra }, OLD_IMAGE),
    ).resolves.toBeUndefined();
  });

  test('a Docker action has none to run', async () => {
    openStore();

    await expect(
      new Docker().resolveRecoveryPostStartHook(composeContainer(), OLD_IMAGE),
    ).resolves.toBeUndefined();
  });

  test('has none for a service that declares none', async () => {
    openStore();
    const { trigger } = createTrigger(createFakeDocker([oldContainer(true)]).dockerApi);

    await expect(
      trigger.resolveRecoveryPostStartHook(composeContainer(), OLD_IMAGE),
    ).resolves.toBeUndefined();
  });
});

describe('a replacement Docker removed when it exited (AutoRemove)', () => {
  const rmContainer = () => ({ ...oldContainer(true), autoRemove: true });

  function arrangeRemoval(initial: FakeContainer[], Ctor: any = Dockercompose) {
    openStore();
    queueOperation();
    const docker = createFakeDocker(initial);
    const { trigger } =
      Ctor === Dockercompose ? createTrigger(docker.dockerApi) : createDockerTrigger(Ctor, docker);
    trigger.postStartLivenessGraceMs = 1;
    trigger.containerUpdateExecutor.postStartLivenessGraceMs = 1;
    trigger.containerUpdateExecutor.sleep = async () => {};
    return { docker, trigger };
  }

  function createDockerTrigger(Ctor: any, docker: ReturnType<typeof createFakeDocker>) {
    const trigger = new Ctor();
    trigger.type = 'docker';
    trigger.name = 'test';
    trigger.configuration = { dryrun: false, autoremovetimeout: 10_000, prune: false };
    trigger.log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: docker.dockerApi } as any);
    vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
    return { trigger };
  }

  /** The Compose refresh hands its rollback outcome to the caller; the Docker action records it. */
  const outcomeOf = (failure: any) => failure.composeRollbackOutcome ?? operation();

  const composeUpdate = (trigger: any, docker: ReturnType<typeof createFakeDocker>) =>
    trigger.updateContainerWithCompose(COMPOSE_FILE, 'nginx', composeContainer(), {
      runtimeContext: {
        dockerApi: docker.dockerApi,
        auth: {},
        newImage: NEW_IMAGE,
        operationId: 'op-1',
      },
    });

  const dockerUpdate = async (trigger: any, docker: ReturnType<typeof createFakeDocker>) => {
    const currentContainer = docker.dockerApi.getContainer('old-id');
    return trigger.executeContainerUpdate(
      {
        dockerApi: docker.dockerApi,
        auth: {},
        newImage: NEW_IMAGE,
        currentContainer,
        currentContainerSpec: await currentContainer.inspect(),
      },
      composeContainer(),
      trigger.log,
      { operationId: 'op-1' },
    );
  };

  const operation = () => updateOperationStore.getOperationById('op-1') as any;

  test.each([
    ['Docker Compose', Dockercompose, composeUpdate],
    ['Docker', Docker, dockerUpdate],
  ])('%s fails the update and leaves the old version running', async (_action, Ctor, update) => {
    const { docker, trigger } = arrangeRemoval([rmContainer()], Ctor);
    docker.failures.imageThatExits = NEW_IMAGE;

    const failure = await update(trigger, docker).catch((error) => error);

    expect(failure.message).toContain('was removed within 1ms of start');
    expect(docker.containers).toMatchObject([
      { id: 'new-2', name: 'nginx', image: OLD_IMAGE, running: true, autoRemove: true },
    ]);
    expect(outcomeOf(failure)).toMatchObject({ status: 'rolled-back' });
    expect(outcomeOf(failure).lastError).toContain('was removed within 1ms of start');
  });

  test.each([
    ['Docker Compose', Dockercompose, composeUpdate],
    ['Docker', Docker, dockerUpdate],
  ])(
    '%s reports a failed rollback when the old version is removed as well',
    async (_action, Ctor, update) => {
      const { docker, trigger } = arrangeRemoval([rmContainer()], Ctor);
      docker.failures.imageThatExits = NEW_IMAGE;
      const { createContainer } = docker.dockerApi;
      let rebuilt = false;
      docker.dockerApi.createContainer = async (spec) => {
        if (spec.Image === OLD_IMAGE) {
          rebuilt = true;
          docker.failures.imageThatExits = OLD_IMAGE;
        }
        return createContainer(spec);
      };

      const failure = await update(trigger, docker).catch((error) => error);

      expect(failure.message).toContain('was removed within 1ms of start');
      expect(rebuilt).toBe(true);
      expect(docker.containers).toEqual([]);
      expect(outcomeOf(failure)).toMatchObject({ phase: 'rollback-failed' });
    },
  );

  test.each([
    ['Docker', 'the tag moved before the create', Docker, dockerUpdate, 'moved'],
    ['Docker', 'what was created cannot be read back', Docker, dockerUpdate, 'unread'],
    ['Docker Compose', 'the tag moved before the create', Dockercompose, composeUpdate, 'moved'],
    [
      'Docker Compose',
      'what was created cannot be read back',
      Dockercompose,
      composeUpdate,
      'unread',
    ],
  ])(
    '%s creates it again from the captured image id when %s',
    async (_action, _why, Ctor, update, how) => {
      const { docker, trigger } = arrangeRemoval([rmContainer()], Ctor);
      docker.failures.imageThatExits = NEW_IMAGE;
      const { createContainer } = docker.dockerApi;
      const specs: any[] = [];
      docker.dockerApi.createContainer = async (spec: any) => {
        specs.push(spec);
        const handle = await createContainer(spec);
        if (spec.Image !== OLD_IMAGE) {
          return handle;
        }
        return {
          ...handle,
          inspect: async () => {
            if (how === 'unread') {
              throw new Error('connect ECONNREFUSED');
            }
            return { ...(await handle.inspect()), Image: 'sha256:moved' };
          },
        };
      };

      const failure = await update(trigger, docker).catch((error) => error);

      const imageId = `sha256:${OLD_IMAGE}`;
      expect(specs.map(({ Image }) => Image)).toEqual([NEW_IMAGE, OLD_IMAGE, imageId]);
      expect(specs.at(-1).Labels).toMatchObject({
        'dd.runtime.rollback.image': `${imageId} ${OLD_IMAGE}`,
      });
      // The one on the moved tag is never started.
      expect(docker.calls).not.toContain(`start nginx ${OLD_IMAGE}`);
      expect(docker.containers).toMatchObject([{ name: 'nginx', image: imageId, running: true }]);
      expect(outcomeOf(failure)).toMatchObject({ status: 'rolled-back' });
    },
  );

  test('Docker does not try the image id when the create fails for another reason', async () => {
    const { docker, trigger } = arrangeRemoval([rmContainer()], Docker);
    docker.failures.imageThatExits = NEW_IMAGE;
    const { createContainer } = docker.dockerApi;
    const images: string[] = [];
    docker.dockerApi.createContainer = async (spec) => {
      images.push(spec.Image);
      if (spec.Image === OLD_IMAGE) {
        throw dockerError(500, 'no space left on device');
      }
      return createContainer(spec);
    };

    await expect(dockerUpdate(trigger, docker)).rejects.toThrow();

    expect(images).toEqual([NEW_IMAGE, OLD_IMAGE]);
    expect(operation()).toMatchObject({ phase: 'rollback-failed' });
  });

  test.each([
    ['a digest reference as it is', 'nginx@sha256:abc', 'nginx@sha256:abc'],
    ['the captured image when the old tag has moved', OLD_IMAGE, 'sha256:captured'],
  ])('Docker restores %s', async (_description, image, restoredImage) => {
    const { docker, trigger } = arrangeRemoval([], Docker);
    const spec = {
      Id: 'old-id',
      Name: '/nginx',
      Image: 'sha256:captured',
      Config: { Image: image, Env: [], Labels: {} },
      HostConfig: { AutoRemove: true },
      NetworkSettings: { Networks: {} },
      State: { Running: true },
    };

    await (trigger as any).rebuildRemovedContainer(
      docker.dockerApi,
      spec,
      composeContainer(),
      trigger.log,
      {},
    );

    expect(docker.containers).toMatchObject([
      { name: 'nginx', image: restoredImage, running: true },
    ]);
  });

  test('Docker names what could not follow the container it created again', async () => {
    const { docker, trigger } = arrangeRemoval([rmContainer()], Docker);
    docker.failures.imageThatExits = NEW_IMAGE;
    vi.spyOn(trigger, 'recreateSharedNamespaceDependents').mockResolvedValue(['sidecar: in use']);

    await expect(dockerUpdate(trigger, docker)).rejects.toThrow();

    expect(operation()).toMatchObject({ status: 'rolled-back' });
    expect(operation().lastError).toContain('dependents_recreate_failed: sidecar: in use');
  });

  test('Docker creates it again when it disappears while being restored', async () => {
    const { docker, trigger } = arrangeRemoval([rmContainer()], Docker);
    // The stop fails without landing, so the old container is there to be renamed back.
    docker.failures.stopOfOldImage = dockerError(500, 'stop failed');
    docker.failures.vanishOnRenameBack = true;

    await expect(dockerUpdate(trigger, docker)).rejects.toThrow();

    expect(docker.containers).toMatchObject([
      { id: 'new-2', name: 'nginx', image: OLD_IMAGE, running: true },
    ]);
    expect(operation()).toMatchObject({ status: 'rolled-back' });
  });

  test('Docker restores a replacement removed by someone else without AutoRemove', async () => {
    const { docker, trigger } = arrangeRemoval([oldContainer(true)], Docker);
    const { createContainer } = docker.dockerApi;
    docker.dockerApi.createContainer = async (spec) => {
      const handle = await createContainer(spec);
      return {
        ...handle,
        start: async () => {
          await handle.start();
          await handle.remove({ force: true });
        },
      };
    };

    await expect(dockerUpdate(trigger, docker)).rejects.toThrow('was removed within 1ms of start');

    expect(docker.containers).toEqual([oldContainer(true)]);
    expect(operation()).toMatchObject({ status: 'rolled-back' });
  });

  test('a health gate that finds it gone restores the old version', async () => {
    const { docker, trigger } = arrangeRemoval([rmContainer()], Docker);
    trigger.containerUpdateExecutor.postStartLivenessGraceMs = 0;
    trigger.containerUpdateExecutor.hasHealthcheckConfigured = () => true;
    const waitForHealthy = trigger.containerUpdateExecutor.waitForContainerHealthy;
    trigger.containerUpdateExecutor.waitForContainerHealthy = async (replacement, ...args) => {
      await replacement.remove({ force: true });
      await waitForHealthy(replacement, ...args);
    };

    await expect(dockerUpdate(trigger, docker)).rejects.toThrow('no such container');

    expect(docker.containers).toMatchObject([{ image: OLD_IMAGE, running: true }]);
    expect(operation()).toMatchObject({ status: 'rolled-back' });
  });

  test('a restart after it was removed puts the old container back', async () => {
    const { snapshots } = await runUpdate();
    const cut = structuredClone(
      snapshots.find(
        ({ operation, containers }) => operation.phase === 'new-started' && containers.length === 2,
      )!,
    );
    cut.containers = cut.containers.filter(({ image }) => image === OLD_IMAGE);

    const { docker, operation } = await recover(cut);

    expect(docker.containers).toEqual([oldContainer(true)]);
    expect(operation.status).toBe('rolled-back');
  });

  test('a restart that finds it removed while checking it restores nothing for an AutoRemove one', async () => {
    const { snapshots } = await runUpdate();
    const cut = structuredClone(
      snapshots.findLast(({ operation }) => operation.phase === 'new-started')!,
    );
    cut.containers = [];

    const { operation } = await recover(cut);

    expect(operation).toMatchObject({ status: 'failed', phase: 'recovery-missing-containers' });
  });
});
