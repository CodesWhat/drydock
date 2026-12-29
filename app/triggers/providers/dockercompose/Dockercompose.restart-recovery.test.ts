import { watch } from 'node:fs';
import { isRollbackContainerName } from '../../../model/container.js';
import { getState } from '../../../registry/index.js';
import type { Database } from '../../../store/db/driver.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import { recoverInProgressOperationsOnStartup } from '../../../updates/recovery.js';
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
}

interface Snapshot {
  operation: Record<string, any>;
  containers: FakeContainer[];
}

const dockerError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

/** A Docker daemon that keeps names and running state, the two things recovery reads. */
function createFakeDocker(initial: FakeContainer[], onCall: () => void = () => {}) {
  const containers = structuredClone(initial);
  const calls: string[] = [];
  const removals: unknown[] = [];
  const failures: { startOfNewImage?: Error; stopOfOldImage?: Error } = {};
  let created = 0;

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
        return {
          Id: container.id,
          Name: `/${container.name}`,
          Image: `sha256:${container.image}`,
          Config: { Image: container.image, Env: [], Labels: {} },
          HostConfig: { AutoRemove: false, NetworkMode: container.networks?.[0] },
          NetworkSettings: {
            Networks: Object.fromEntries((container.networks ?? []).map((name) => [name, {}])),
          },
          RestartCount: 0,
          State: {
            Running: container.running,
            Status: container.running ? 'running' : container.started ? 'exited' : 'created',
            ExitCode: 0,
          },
        };
      }),
    rename: ({ name }: { name: string }) =>
      observed(() => {
        calls.push(`rename ${find(reference).name} to ${name}`);
        find(reference).name = name;
      }),
    start: () =>
      observed(() => {
        const container = find(reference);
        calls.push(`start ${container.name} ${container.image}`);
        if (container.image === NEW_IMAGE && failures.startOfNewImage) {
          throw failures.startOfNewImage;
        }
        if (container.running) {
          throw dockerError(304, 'container already started');
        }
        container.running = true;
        container.started = true;
      }),
    stop: () =>
      observed(() => {
        const container = find(reference);
        calls.push(`stop ${container.name} ${container.image}`);
        if (container.image === OLD_IMAGE && failures.stopOfOldImage) {
          throw failures.stopOfOldImage;
        }
        container.running = false;
      }),
    remove: (options?: unknown) =>
      observed(() => {
        removals.push(options);
        const container = find(reference);
        calls.push(`remove ${container.name} ${container.image}`);
        containers.splice(containers.indexOf(container), 1);
      }),
    wait: async () => {},
    restart: async () => {},
  });

  const dockerApi = {
    modem: { socketPath: '/var/run/docker.sock' },
    getContainer: handle,
    createContainer: (spec: { name: string; Image: string }) =>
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

  return { dockerApi, containers, calls, removals, failures };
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

/** Run an update, keeping the row and the containers as they were around every Docker call. */
async function runUpdate(
  { running = true, fail }: { running?: boolean; fail?: 'start' | 'stop' } = {},
  runtimeContext: Record<string, unknown> = { operationId: 'op-1' },
) {
  openStore();
  queueOperation();
  const snapshots: Snapshot[] = [];
  const seen = new Set<string>();
  const docker = createFakeDocker([oldContainer(running)], () => {
    const operation = updateOperationStore.getOperationById('op-1') as Record<string, any>;
    const snapshot = {
      operation: structuredClone(operation),
      containers: structuredClone(docker.containers),
    };
    const key = JSON.stringify([{ ...operation, updatedAt: '' }, snapshot.containers]);
    if (!seen.has(key)) {
      seen.add(key);
      snapshots.push(snapshot);
    }
  });
  if (fail === 'start') {
    docker.failures.startOfNewImage = dockerError(500, 'port is already allocated');
  }
  if (fail === 'stop') {
    docker.failures.stopOfOldImage = dockerError(500, 'stop failed');
  }
  const { trigger } = createTrigger(docker.dockerApi);
  const error = await trigger
    .updateContainerWithCompose(COMPOSE_FILE, 'nginx', composeContainer(), {
      runtimeContext: {
        dockerApi: docker.dockerApi,
        auth: {},
        newImage: NEW_IMAGE,
        ...runtimeContext,
      },
    })
    .then(() => undefined)
    .catch((failure: unknown) => failure);
  return { docker, snapshots, error };
}

async function recover(snapshot: Snapshot) {
  openStore();
  updateOperationStore.insertOperation(structuredClone(snapshot.operation) as never);
  const docker = createFakeDocker(snapshot.containers);
  createTrigger(docker.dockerApi);
  await recoverInProgressOperationsOnStartup();
  return { docker, operation: updateOperationStore.getOperationById('op-1') as any };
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

describe('Dockercompose compose refresh across a restart', () => {
  const phasesOf = (snapshots: Snapshot[]) => [
    ...new Set(snapshots.map(({ operation }) => `${operation.status}/${operation.phase}`)),
  ];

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

  test('goes on without recording when the operation already ended', async () => {
    const { docker, trigger } = arrange();
    queueOperation();
    updateOperationStore.requestOperationCancellation('op-1');
    const before = operation();

    await refresh(trigger, docker.dockerApi);

    expect(operation()).toEqual(before);
    expect(docker.containers).toMatchObject([{ id: 'new-1', running: true }]);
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

    await trigger.recreateContainer(
      docker.dockerApi,
      spec,
      'nginx:0.9.0',
      composeContainer(),
      trigger.log,
    );

    expect(docker.calls[0]).toMatch(/^rename nginx to nginx-old-\d+$/);
    expect(docker.containers).toEqual([
      { id: 'new-1', name: 'nginx', image: 'nginx:0.9.0', running: true, started: true },
    ]);
    expect(updateOperationStore.listActiveOperations()).toEqual(active);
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
