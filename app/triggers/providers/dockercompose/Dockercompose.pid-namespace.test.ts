import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import Dockercompose from './Dockercompose.js';
import {
  makeContainer,
  setupDockercomposeTestContext,
  spyOnProcessComposeHelpers,
} from './Dockercompose.test.helpers.js';

/** A compose update must not stop a container whose PID namespace Drydock is in. */

vi.mock('../../../registry', () => ({ getState: vi.fn() }));
vi.mock('../../../event/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  emitSelfUpdateStarting: vi.fn(),
}));
vi.mock('../../../store/backup', () => ({
  insertBackup: vi.fn(),
  pruneOldBackups: vi.fn(),
  getBackupsByName: vi.fn().mockReturnValue([]),
  getBackupsForContainer: vi.fn().mockReturnValue([]),
}));
vi.mock('../../../configuration/index.js', async () => ({
  ...(await vi.importActual('../../../configuration/index.js')),
  getSecurityConfiguration: vi.fn().mockReturnValue({ enabled: false }),
}));
vi.mock('../../../store/audit.js', () => ({ insertAudit: vi.fn() }));
vi.mock('../../../prometheus/audit.js', () => ({ getAuditCounter: vi.fn().mockReturnValue(null) }));
vi.mock('../../../store/container.js', () => ({
  getContainer: vi.fn(),
  getContainers: vi.fn().mockReturnValue([]),
  updateContainer: vi.fn(),
  cacheSecurityState: vi.fn(),
}));
vi.mock('../../hooks/HookRunner.js', () => ({ runHook: vi.fn() }));
vi.mock('../docker/HealthMonitor.js', () => ({ startHealthMonitor: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => ({ ...(await importOriginal()), watch: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  const mocks = () => ({
    access: vi.fn().mockResolvedValue(undefined),
    copyFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true }),
    realpath: vi.fn(async (filePath: string) => filePath),
  });
  return { ...actual, default: { ...actual.default, ...mocks() }, ...mocks() };
});

const COMPOSE_FILE = '/opt/drydock/test/stack.yml';

const running = (name: string, extra: Record<string, unknown> = {}) => ({
  Id: `${name}-1`,
  Name: `/${name}`,
  State: { Running: true },
  HostConfig: {},
  Config: {},
  ...extra,
});

describe('a compose update that would kill a Drydock', () => {
  let db;
  let trigger;
  let helpers: ReturnType<typeof spyOnProcessComposeHelpers>;

  const makeService = (name: string) =>
    makeContainer({
      id: `${name}-1`,
      name,
      imageName: name,
      updateAvailable: true,
      labels: { 'com.docker.compose.service': name },
    });

  const acceptOperation = (container, operationId: string) =>
    updateOperationStore.insertOperation({
      id: operationId,
      containerId: container.id,
      containerName: container.name,
      container,
      triggerName: 'dockercompose.test',
      status: 'queued',
      phase: 'queued',
    });

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    updateOperationStore.createCollections(db);
    const context = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    });
    trigger = context.trigger;
    const containers = [
      running('nginx'),
      running('redis'),
      running('drydock', {
        HostConfig: { PidMode: 'container:nginx-1' },
        Config: { Image: 'codeswhat/drydock:1.0.0' },
      }),
    ];
    context.mockDockerApi.listContainers.mockResolvedValue(containers);
    context.mockDockerApi.getContainer.mockImplementation((id: string) => ({
      inspect: async () => containers.find((candidate) => candidate.Id === id),
    }));
    vi.mocked(fs.stat).mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true } as never);
    vi.mocked(fs.realpath).mockImplementation((async (filePath: string) => filePath) as never);
    trigger.configuration.file = COMPOSE_FILE;
    trigger.configuration.dryrun = false;
    trigger.configuration.prune = false;
    helpers = spyOnProcessComposeHelpers(trigger);
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
      services: { nginx: { image: 'nginx:1.0.0' }, redis: { image: 'redis:1.0.0' } },
    });
    vi.spyOn(trigger, 'recordAudit').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  test('refuses the only update before the compose file is written', async () => {
    const container = makeService('nginx');
    acceptOperation(container, 'op-nginx');

    await expect(trigger.trigger(container, { operationId: 'op-nginx' })).rejects.toThrow(
      "nginx can't be stopped or replaced by Drydock because drydock shares its PID namespace",
    );

    expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
    expect(helpers.composeUpdateSpy).not.toHaveBeenCalled();
    expect(updateOperationStore.getOperationById('op-nginx')).toMatchObject({
      status: 'failed',
      phase: 'failed',
      lastError: expect.stringContaining('would be killed'),
    });
  });

  test('records a failed operation when none was accepted', async () => {
    await expect(trigger.triggerBatch([makeService('nginx')])).rejects.toThrow('would be killed');

    expect(updateOperationStore.getOperationsByContainerId('nginx-1')).toEqual([
      expect.objectContaining({ status: 'failed' }),
    ]);
  });

  test('updates the rest of the batch', async () => {
    await expect(
      trigger.triggerBatch([makeService('nginx'), makeService('redis')]),
    ).resolves.toEqual([true]);

    expect(helpers.composeUpdateSpy).toHaveBeenCalledTimes(1);
    expect(helpers.composeUpdateSpy.mock.calls[0][1]).toBe('redis');
    const written = helpers.writeComposeFileSpy.mock.calls.map(([, text]) => String(text)).join();
    expect(written).toContain('nginx:1.0.0');
    expect(written).toContain('redis:1.1.0');
    expect(updateOperationStore.getOperationsByContainerId('nginx-1')).toEqual([
      expect.objectContaining({ status: 'failed' }),
    ]);
  });

  const dependsOn = (container, ...names: string[]) =>
    Object.assign(container, { dependsOn: names, dependsOnSource: 'label' });

  const skippedFor = (blockingContainerId: string) => [
    expect.objectContaining({
      status: 'skipped-dependency',
      phase: 'skipped-dependency',
      skippedDependencyReason: 'upstream-failed',
      blockingContainerId,
    }),
  ];

  test('skips what depends on a refused service, directly or through others', async () => {
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
      services: {
        nginx: { image: 'nginx:1.0.0' },
        web: { image: 'web:1.0.0' },
        api: { image: 'api:1.0.0' },
        redis: { image: 'redis:1.0.0' },
      },
    });

    await expect(
      trigger.triggerBatch([
        dependsOn(makeService('api'), 'web'),
        dependsOn(makeService('web'), 'nginx'),
        makeService('nginx'),
        makeService('redis'),
      ]),
    ).resolves.toEqual([true]);

    expect(helpers.composeUpdateSpy.mock.calls.map(([, service]) => service)).toEqual(['redis']);
    const written = helpers.writeComposeFileSpy.mock.calls.map(([, text]) => String(text)).join();
    expect(written).not.toContain('web:1.1.0');
    expect(written).not.toContain('api:1.1.0');
    for (const id of ['web-1', 'api-1']) {
      expect(updateOperationStore.getOperationsByContainerId(id)).toEqual(skippedFor('nginx-1'));
    }
    expect(updateOperationStore.getOperationsByContainerId('nginx-1')).toEqual([
      expect.objectContaining({ status: 'failed' }),
    ]);
  });

  test('skips every replica of a dependent service', async () => {
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
      services: {
        nginx: { image: 'nginx:1.0.0' },
        web: { image: 'web:1.0.0' },
        redis: { image: 'redis:1.0.0' },
      },
    });
    const second = Object.assign(makeService('web'), { id: 'web-2', name: 'web-2' });

    await trigger.triggerBatch([
      makeService('nginx'),
      dependsOn(makeService('web'), 'nginx'),
      dependsOn(second, 'nginx'),
      makeService('redis'),
    ]);

    expect(helpers.composeUpdateSpy.mock.calls.map(([, service]) => service)).toEqual(['redis']);
    for (const id of ['web-1', 'web-2']) {
      expect(updateOperationStore.getOperationsByContainerId(id)).toEqual(skippedFor('nginx-1'));
    }
  });

  test('throws the refusal when everything left depends on it', async () => {
    await expect(
      trigger.triggerBatch([makeService('nginx'), dependsOn(makeService('redis'), 'nginx')]),
    ).rejects.toThrow('would be killed');

    expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
    expect(helpers.composeUpdateSpy).not.toHaveBeenCalled();
    expect(updateOperationStore.getOperationsByContainerId('redis-1')).toEqual(
      skippedFor('nginx-1'),
    );
  });

  test('closes the operations a controller sent to an agent that never held them', async () => {
    const operationIds = new Map([
      ['nginx-1', 'op-nginx'],
      ['web-1', 'op-web'],
      ['redis-1', 'op-redis'],
    ]);
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
      services: {
        nginx: { image: 'nginx:1.0.0' },
        web: { image: 'web:1.0.0' },
        redis: { image: 'redis:1.0.0' },
      },
    });

    await trigger.triggerBatch(
      [makeService('nginx'), dependsOn(makeService('web'), 'nginx'), makeService('redis')],
      { operationIds },
    );

    expect(updateOperationStore.getOperationById('op-nginx')).toMatchObject({
      containerName: 'nginx',
      status: 'failed',
      lastError: expect.stringContaining('would be killed'),
    });
    expect(updateOperationStore.getOperationById('op-web')).toMatchObject({
      containerName: 'web',
      status: 'skipped-dependency',
      skippedDependencyReason: 'upstream-failed',
      blockingOperationId: 'op-nginx',
      lastError: expect.stringMatching(/^Skipped: the update of nginx failed \(.*would be killed/),
    });
  });

  test("leaves Drydock's own self update to its helper", async () => {
    vi.spyOn(trigger, 'classifySelfUpdate').mockResolvedValue('current');
    const lifecycle = vi.spyOn(trigger, 'runContainerUpdateLifecycle').mockResolvedValue(true);

    await trigger.triggerBatch([makeService('nginx')]);

    expect(lifecycle).toHaveBeenCalledTimes(1);
  });
});
