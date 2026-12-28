import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { emitContainerUpdateApplied } from '../../../event/index.js';
import { getState } from '../../../registry/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import { runAcceptedContainerUpdates } from '../../../updates/request-update.js';
import Dockercompose from './Dockercompose.js';
import {
  makeContainer,
  setupDockercomposeTestContext,
  spyOnProcessComposeHelpers,
} from './Dockercompose.test.helpers.js';

/**
 * An update that changed nothing must not end its operation as applied, or leave
 * it open. These drive the real update-operation store and dispatcher.
 */

vi.mock('../../../registry', () => ({
  getState: vi.fn(),
}));

vi.mock('../../../event/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
    emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
    emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
    emitSelfUpdateStarting: vi.fn(),
  };
});

vi.mock('../../../model/container.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fullName: vi.fn((c) => `test_${c.name}`),
  };
});

vi.mock('../../../store/backup', () => ({
  insertBackup: vi.fn(),
  pruneOldBackups: vi.fn(),
  getBackupsByName: vi.fn().mockReturnValue([]),
  getBackupsForContainer: vi.fn().mockReturnValue([]),
}));

vi.mock('../../../configuration/index.js', async () => {
  const actual = await vi.importActual('../../../configuration/index.js');
  return { ...actual, getSecurityConfiguration: vi.fn().mockReturnValue({ enabled: false }) };
});
vi.mock('../../../store/audit.js', () => ({ insertAudit: vi.fn() }));
vi.mock('../../../prometheus/audit.js', () => ({ getAuditCounter: vi.fn().mockReturnValue(null) }));
vi.mock('../../../security/scan.js', () => ({
  scanImageForVulnerabilities: vi.fn(),
  verifyImageSignature: vi.fn(),
  generateImageSbom: vi.fn(),
  clearDigestScanCache: vi.fn(),
  getDigestScanCacheSize: vi.fn().mockReturnValue(0),
  updateDigestScanCache: vi.fn(),
  scanImageWithDedup: vi.fn(),
}));
vi.mock('../../../store/container.js', () => ({
  getContainer: vi.fn(),
  getContainers: vi.fn().mockReturnValue([]),
  updateContainer: vi.fn(),
  cacheSecurityState: vi.fn(),
}));
vi.mock('../../hooks/HookRunner.js', () => ({ runHook: vi.fn() }));
vi.mock('../docker/HealthMonitor.js', () => ({ startHealthMonitor: vi.fn() }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    watch: vi.fn(),
  };
});

vi.mock('../../../util/sleep.js', () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
}));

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
const NOTHING_APPLIED = 'No compose updates were applied for container nginx';

describe('a compose update that replaces nothing', () => {
  let db;
  let trigger;
  let helpers: ReturnType<typeof spyOnProcessComposeHelpers>;

  // What a manual request with a soft-policy override hands the trigger: a raw
  // update that the snooze, maturity or skip hold keeps `updateAvailable` false for.
  const makeHeldContainer = (overrides: Record<string, unknown> = {}) =>
    makeContainer({
      id: 'c-nginx',
      updateAvailable: false,
      result: { tag: '1.1.0' },
      labels: { 'com.docker.compose.service': 'nginx' },
      ...overrides,
    });

  const acceptOperation = (container, operationId: string) => {
    updateOperationStore.insertOperation({
      id: operationId,
      containerId: container.id,
      containerName: container.name,
      container,
      triggerName: 'dockercompose.test',
      status: 'queued',
      phase: 'queued',
    });
    return { container, operationId, trigger };
  };

  const dispatch = (container, operationId: string) =>
    runAcceptedContainerUpdates([acceptOperation(container, operationId)], { concurrency: 1 });

  const useComposeImage = (image: string) => {
    helpers.getComposeFileSpy.mockResolvedValue(
      Buffer.from(['services:', '  nginx:', `    image: ${image}`, ''].join('\n')),
    );
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
      services: { nginx: { image } },
    });
  };

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    updateOperationStore.createCollections(db);
    ({ trigger } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    fs.access.mockResolvedValue(undefined);
    fs.readFile.mockResolvedValue(Buffer.from(''));
    fs.stat.mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true });
    fs.realpath.mockImplementation(async (filePath: string) => filePath);
    trigger.configuration.file = COMPOSE_FILE;
    trigger.configuration.dryrun = false;
    trigger.configuration.prune = false;
    helpers = spyOnProcessComposeHelpers(trigger);
    useComposeImage('nginx:1.0.0');
    vi.spyOn(trigger, 'recordAudit').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  test('a held update that no compose file can apply fails its operation', async () => {
    trigger.configuration.file = undefined;

    await expect(dispatch(makeHeldContainer(), 'op-held')).rejects.toThrow(NOTHING_APPLIED);

    expect(updateOperationStore.getOperationById('op-held')).toMatchObject({
      status: 'failed',
      phase: 'failed',
      lastError: NOTHING_APPLIED,
    });
  });

  test('a held update is applied when the compose file already names the target', async () => {
    useComposeImage('nginx:1.1.0');

    await dispatch(makeHeldContainer(), 'op-override');

    expect(helpers.composeUpdateSpy).toHaveBeenCalledTimes(1);
    expect(updateOperationStore.getOperationById('op-override')).toMatchObject({
      status: 'succeeded',
      phase: 'succeeded',
    });
  });

  test('an operation already in progress is failed, not left open', async () => {
    vi.spyOn(trigger, 'triggerBatch').mockImplementation(async () => {
      updateOperationStore.updateOperation('op-running', {
        status: 'in-progress',
        phase: 'pulling',
      });
      return [false];
    });

    await expect(dispatch(makeHeldContainer(), 'op-running')).rejects.toThrow(NOTHING_APPLIED);

    expect(updateOperationStore.getOperationById('op-running')).toMatchObject({
      status: 'failed',
      phase: 'failed',
      lastError: NOTHING_APPLIED,
    });
  });

  test('a container with no raw update stays quiet', async () => {
    vi.spyOn(trigger, 'triggerBatch').mockResolvedValue([false]);
    const container = makeHeldContainer({ result: { tag: '1.0.0' } });

    await expect(trigger.trigger(container)).resolves.toBeUndefined();
  });

  test.each([
    ['available', { updateAvailable: true }],
    ['held', {}],
  ])('a dry run of an %s update ends its operation as a dry run', async (_label, overrides) => {
    trigger.configuration.dryrun = true;
    const applied = vi.mocked(emitContainerUpdateApplied);

    await dispatch(makeHeldContainer(overrides), 'op-dry');

    expect(updateOperationStore.getOperationById('op-dry')).toMatchObject({
      status: 'succeeded',
      phase: 'dryrun',
    });
    expect(applied).toHaveBeenCalledTimes(1);
    expect(applied).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'op-dry', phase: 'dryrun' }),
    );
  });

  test('a dry run run directly through the lifecycle is recorded as a dry run', async () => {
    trigger.configuration.dryrun = true;
    const container = makeHeldContainer({ updateAvailable: true });
    acceptOperation(container, 'op-lifecycle');

    await trigger.runContainerUpdateLifecycle(container, {
      composeFile: COMPOSE_FILE,
      service: 'nginx',
      serviceDefinition: { image: 'nginx:1.0.0' },
      runtimeContext: { operationId: 'op-lifecycle' },
    });

    expect(updateOperationStore.getOperationById('op-lifecycle')).toMatchObject({
      status: 'succeeded',
      phase: 'dryrun',
    });
  });

  test('a dry run that can preview nothing fails its operation', async () => {
    trigger.configuration.dryrun = true;
    trigger.configuration.file = undefined;

    await expect(dispatch(makeHeldContainer(), 'op-nothing')).rejects.toThrow(NOTHING_APPLIED);

    expect(updateOperationStore.getOperationById('op-nothing')).toMatchObject({
      status: 'failed',
      lastError: NOTHING_APPLIED,
    });
  });

  test('a dry run that previewed nothing stays quiet without an operation', async () => {
    trigger.configuration.dryrun = true;
    trigger.configuration.file = undefined;

    await expect(trigger.trigger(makeHeldContainer())).resolves.toBeUndefined();
  });

  test('a dry run of a self-update ends its operation as a dry run', async () => {
    trigger.configuration.dryrun = true;
    const container = makeHeldContainer({ updateAvailable: true });
    vi.spyOn(trigger, 'isSelfUpdate').mockReturnValue(true);
    vi.spyOn(trigger, 'classifySelfUpdate').mockResolvedValue('current');
    vi.spyOn(trigger, 'pullAndBindSpecialUpdateImage').mockResolvedValue({});

    await dispatch(container, 'op-self');

    expect(updateOperationStore.getOperationById('op-self')).toMatchObject({
      kind: 'self-update',
      status: 'succeeded',
      phase: 'dryrun',
    });
    expect(emitContainerUpdateApplied).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'op-self', phase: 'dryrun', selfUpdate: true }),
    );
  });

  test('a dry run whose security gate refuses the candidate still fails', async () => {
    trigger.configuration.dryrun = true;
    helpers.scanAndGateSpy.mockRejectedValue(new Error('blocked by scan'));

    await expect(
      dispatch(makeHeldContainer({ updateAvailable: true }), 'op-blocked'),
    ).rejects.toThrow('blocked by scan');

    expect(updateOperationStore.getOperationById('op-blocked')).toMatchObject({
      status: 'failed',
    });
  });
});
