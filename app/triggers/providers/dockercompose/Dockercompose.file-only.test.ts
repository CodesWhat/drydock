import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { emitContainerUpdateApplied } from '../../../event/index.js';
import { getState } from '../../../registry/index.js';
import * as backupStore from '../../../store/backup.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import TriggerPipelineError from '../docker/TriggerPipelineError.js';
import { stageComposeEnvTagUpdate } from './ComposeEnvTagWrite.js';
import Dockercompose from './Dockercompose.js';
import {
  makeContainer,
  setupDockercomposeTestContext,
  spyOnProcessComposeHelpers,
} from './Dockercompose.test.helpers.js';

vi.mock('../../../registry', () => ({
  getState: vi.fn(),
}));

vi.mock('../../../event/index.js', () => ({
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
  emitSelfUpdateStarting: vi.fn(),
}));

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
vi.mock('../../../store/update-operation.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getOperationById: vi.fn(),
    markOperationTerminal: vi.fn(),
    updateOperation: vi.fn(),
    isOperationCancelRequested: vi.fn().mockReturnValue(false),
  };
});
vi.mock('./ComposeEnvTagWrite.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, stageComposeEnvTagUpdate: vi.fn() };
});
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
const ENV_FILE = '/opt/drydock/test/.env';
const STAGED_MESSAGE = `Staged nginx image nginx:1.0.0 -> nginx:1.1.0 in ${COMPOSE_FILE}; run docker compose up to apply`;
const ALREADY_STAGED_MESSAGE = `Already staged nginx image nginx:1.1.0 in ${COMPOSE_FILE}; run docker compose up to apply`;

const composeText = (nginxTag: string) =>
  [
    'services:',
    '  nginx:',
    `    image: nginx:${nginxTag}`,
    '  redis:',
    '    image: redis:7.0.0',
    '',
  ].join('\n');

describe('Dockercompose file-only mode', () => {
  let trigger;
  let mockLog;
  let mockDockerApi;
  let helpers: ReturnType<typeof spyOnProcessComposeHelpers>;

  const nginxContainer = makeContainer({
    id: 'c-nginx',
    updateAvailable: true,
    labels: { 'com.docker.compose.service': 'nginx' },
  });

  const stubCompose = (nginxTag: string, extraServices: Record<string, unknown> = {}) => {
    helpers.getComposeFileSpy.mockResolvedValue(Buffer.from(composeText(nginxTag)));
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
      services: {
        nginx: { image: `nginx:${nginxTag}` },
        redis: { image: 'redis:7.0.0' },
        ...extraServices,
      },
    });
  };

  beforeEach(() => {
    ({ trigger, mockLog, mockDockerApi } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    fs.access.mockResolvedValue(undefined);
    fs.readFile.mockResolvedValue(Buffer.from(''));
    fs.stat.mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true });
    fs.realpath.mockImplementation(async (filePath: string) => filePath);
    vi.mocked(updateOperationStore.markOperationTerminal).mockReset();
    vi.mocked(updateOperationStore.updateOperation).mockReset();
    vi.mocked(stageComposeEnvTagUpdate).mockReset();
    trigger.configuration.file = COMPOSE_FILE;
    trigger.configuration.dryrun = false;
    trigger.configuration.prune = false;
    trigger.configuration.fileOnly = true;
    helpers = spyOnProcessComposeHelpers(trigger);
    stubCompose('1.0.0');
    vi.spyOn(trigger, 'recordAudit').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('configuration', () => {
    test('defaults to off', () => {
      expect(trigger.validateConfiguration({ file: COMPOSE_FILE }).fileOnly).toBe(false);
    });

    test.each([
      [true, true],
      ['true', true],
      [false, false],
      ['false', false],
    ])('accepts %s', (value, expected) => {
      expect(trigger.validateConfiguration({ file: COMPOSE_FILE, fileOnly: value }).fileOnly).toBe(
        expected,
      );
    });

    test('accepts the lowercased env var form', () => {
      const configuration = trigger.validateConfiguration({ file: COMPOSE_FILE, fileonly: true });
      expect(configuration.fileOnly).toBe(true);
      expect(configuration.fileonly).toBeUndefined();
    });

    test('rejects a value that is not a boolean', () => {
      expect(() =>
        trigger.validateConfiguration({ file: COMPOSE_FILE, fileOnly: 'sometimes' }),
      ).toThrow();
    });
  });

  test('off by default, an update still pulls, recreates and runs hooks', async () => {
    trigger.configuration.fileOnly = false;

    const updated = await trigger.processComposeFile(COMPOSE_FILE, [nginxContainer]);

    expect(updated).toBe(true);
    expect(helpers.writeComposeFileSpy).toHaveBeenCalledTimes(1);
    expect(helpers.composeUpdateSpy).toHaveBeenCalledTimes(1);
    expect(helpers.preHookSpy).toHaveBeenCalledTimes(1);
    expect(helpers.postHookSpy).toHaveBeenCalledTimes(1);
    expect(helpers.rollbackMonitorSpy).toHaveBeenCalledTimes(1);
    expect(trigger.recordAudit).not.toHaveBeenCalledWith(
      'update-staged',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    expect(emitContainerUpdateApplied).toHaveBeenCalledTimes(1);
  });

  test('writes the compose file through backup and validation', async () => {
    trigger.configuration.backup = true;
    const validateSpy = vi.spyOn(trigger, 'validateComposeConfiguration');

    await trigger.processComposeFile(COMPOSE_FILE, [nginxContainer], undefined, {
      operationId: 'op-1',
    });

    expect(helpers.backupSpy).toHaveBeenCalledWith(COMPOSE_FILE, `${COMPOSE_FILE}.back`);
    expect(validateSpy).toHaveBeenCalledWith(COMPOSE_FILE, composeText('1.1.0'), expect.anything());
    expect(helpers.writeComposeFileSpy).toHaveBeenCalledTimes(1);
    expect(helpers.writeComposeFileSpy).toHaveBeenCalledWith(COMPOSE_FILE, composeText('1.1.0'));
    expect(helpers.backupSpy.mock.invocationCallOrder[0]).toBeLessThan(
      helpers.writeComposeFileSpy.mock.invocationCallOrder[0],
    );
  });

  test('does not write when validation fails', async () => {
    vi.spyOn(trigger, 'validateComposeConfiguration').mockRejectedValue(
      new Error('compose config is invalid'),
    );

    await expect(
      trigger.processComposeFile(COMPOSE_FILE, [nginxContainer], undefined, {
        operationId: 'op-1',
      }),
    ).rejects.toThrow('compose config is invalid');

    expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
    expect(trigger.recordAudit).not.toHaveBeenCalled();
    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
  });

  test('stops after the write: no pull, recreate, hook, rollback monitor or backup row', async () => {
    const updated = await trigger.processComposeFile(COMPOSE_FILE, [nginxContainer], undefined, {
      operationId: 'op-1',
    });

    expect(updated).toBe(false);
    expect(helpers.writeComposeFileSpy).toHaveBeenCalledTimes(1);
    expect(helpers.composeUpdateSpy).not.toHaveBeenCalled();
    expect(helpers.preHookSpy).not.toHaveBeenCalled();
    expect(helpers.postHookSpy).not.toHaveBeenCalled();
    expect(helpers.hooksSpy).not.toHaveBeenCalled();
    expect(helpers.rollbackMonitorSpy).not.toHaveBeenCalled();
    expect(helpers.pruneImagesSpy).not.toHaveBeenCalled();
    expect(helpers.cleanupOldImagesSpy).not.toHaveBeenCalled();
    expect(mockDockerApi.pull).not.toHaveBeenCalled();
    expect(mockDockerApi.createContainer).not.toHaveBeenCalled();
    expect(backupStore.insertBackup).not.toHaveBeenCalled();
  });

  test('records the write as staged and never as an applied update', async () => {
    await trigger.processComposeFile(COMPOSE_FILE, [nginxContainer], undefined, {
      operationId: 'op-1',
    });

    expect(mockLog.info).toHaveBeenCalledWith(STAGED_MESSAGE);
    expect(trigger.recordAudit).toHaveBeenCalledTimes(1);
    expect(trigger.recordAudit).toHaveBeenCalledWith(
      'update-staged',
      nginxContainer,
      'info',
      STAGED_MESSAGE,
    );
    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledTimes(1);
    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'succeeded',
      phase: 'staged',
    });
    expect(emitContainerUpdateApplied).not.toHaveBeenCalled();
  });

  test('records no operation outcome when the call carries no operation id', async () => {
    await trigger.processComposeFile(COMPOSE_FILE, [nginxContainer]);

    expect(trigger.recordAudit).toHaveBeenCalledTimes(1);
    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
  });

  test('trigger() treats a staged write as the whole outcome, not a skipped update', async () => {
    await expect(trigger.trigger(nginxContainer, { operationId: 'op-1' })).resolves.toBeUndefined();

    expect(helpers.writeComposeFileSpy).toHaveBeenCalledTimes(1);
    expect(helpers.composeUpdateSpy).not.toHaveBeenCalled();
    expect(emitContainerUpdateApplied).not.toHaveBeenCalled();
  });

  test('a repeat run on a file already at the target tag writes and audits nothing', async () => {
    trigger.configuration.backup = true;
    stubCompose('1.1.0');

    const updated = await trigger.processComposeFile(COMPOSE_FILE, [nginxContainer], undefined, {
      operationId: 'op-2',
    });

    expect(updated).toBe(false);
    expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
    expect(helpers.backupSpy).not.toHaveBeenCalled();
    expect(trigger.recordAudit).not.toHaveBeenCalled();
    expect(mockLog.info).toHaveBeenCalledWith(ALREADY_STAGED_MESSAGE);
    // The operation still has to end, and ends staged.
    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-2', {
      status: 'succeeded',
      phase: 'staged',
    });
    expect(helpers.composeUpdateSpy).not.toHaveBeenCalled();
    expect(emitContainerUpdateApplied).not.toHaveBeenCalled();
  });

  test('trigger() on a repeat run resolves instead of reporting a skipped update', async () => {
    stubCompose('1.1.0');

    await expect(trigger.trigger(nginxContainer, { operationId: 'op-2' })).resolves.toBeUndefined();

    expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
  });

  test('a repeat run without an operation id only logs', async () => {
    stubCompose('1.1.0');

    await trigger.processComposeFile(COMPOSE_FILE, [nginxContainer]);

    expect(mockLog.info).toHaveBeenCalledWith(ALREADY_STAGED_MESSAGE);
    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
  });

  test('a write that changes no text is reported as already staged, not as a new write', async () => {
    vi.spyOn(trigger, 'maybeApplyComposeFileMutations').mockResolvedValue([]);

    await trigger.processComposeFile(COMPOSE_FILE, [nginxContainer], undefined, {
      operationId: 'op-1',
    });

    expect(trigger.recordAudit).not.toHaveBeenCalled();
    expect(mockLog.info).toHaveBeenCalledWith(
      `Already staged nginx image nginx:1.1.0 in ${COMPOSE_FILE}; run docker compose up to apply`,
    );
    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'succeeded',
      phase: 'staged',
    });
  });

  test('refuses a digest-only update, since a compose file tag cannot carry it', async () => {
    const digestContainer = makeContainer({
      id: 'c-nginx',
      updateKind: 'digest',
      remoteValue: 'sha256:abc',
      updateAvailable: true,
      labels: { 'com.docker.compose.service': 'nginx' },
    });
    vi.spyOn(trigger, 'getNewImageFullName').mockReturnValue('nginx:1.0.0');

    await expect(
      trigger.processComposeFile(COMPOSE_FILE, [digestContainer], undefined, {
        operationId: 'op-1',
      }),
    ).rejects.toThrow(/digest-only update/);

    expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
    expect(trigger.recordAudit).not.toHaveBeenCalled();
    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
  });

  test('with digest pinning, a file already pinned to the new digest is reported as already staged', async () => {
    trigger.configuration.digestPinning = true;
    const digest = `sha256:${'a'.repeat(64)}`;
    const digestContainer = makeContainer({
      id: 'c-nginx',
      updateKind: 'digest',
      remoteValue: digest,
      updateAvailable: true,
      labels: { 'com.docker.compose.service': 'nginx' },
    });
    vi.spyOn(trigger, 'getNewImageFullName').mockReturnValue('nginx:1.0.0');
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
      services: { nginx: { image: `nginx@${digest}` }, redis: { image: 'redis:7.0.0' } },
    });

    await trigger.processComposeFile(COMPOSE_FILE, [digestContainer], undefined, {
      operationId: 'op-1',
    });

    expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
    expect(trigger.recordAudit).not.toHaveBeenCalled();
    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'succeeded',
      phase: 'staged',
    });
  });

  test('runs the security gate on the candidate before writing, without a pull', async () => {
    const signatureSpy = vi.spyOn(trigger, 'verifySignaturePreUpdate').mockResolvedValue();
    const scanSpy = vi.spyOn(trigger, 'scanAndGatePostPull').mockResolvedValue();

    await trigger.processComposeFile(COMPOSE_FILE, [nginxContainer], undefined, {
      operationId: 'op-1',
    });

    expect(signatureSpy).toHaveBeenCalledWith(
      expect.objectContaining({ newImage: 'nginx:1.1.0' }),
      nginxContainer,
      expect.anything(),
    );
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(scanSpy.mock.invocationCallOrder[0]).toBeLessThan(
      helpers.writeComposeFileSpy.mock.invocationCallOrder[0],
    );
    expect(mockDockerApi.pull).not.toHaveBeenCalled();
  });

  test('a candidate the gate refuses is not written and fails the operation', async () => {
    vi.spyOn(trigger, 'verifySignaturePreUpdate').mockRejectedValue(
      new TriggerPipelineError('security-signature-failed', 'signature check failed'),
    );

    await expect(
      trigger.processComposeFile(COMPOSE_FILE, [nginxContainer], undefined, {
        operationId: 'op-1',
      }),
    ).rejects.toMatchObject({ code: 'security-signature-failed' });

    expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
    expect(trigger.recordAudit).not.toHaveBeenCalled();
    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'failed',
      phase: 'failed',
      lastError: 'signature check failed',
    });
  });

  test('a gate refusal without an operation id is still thrown', async () => {
    vi.spyOn(trigger, 'verifySignaturePreUpdate').mockRejectedValue(
      new TriggerPipelineError('security-scan-failed', 'scanner down'),
    );

    await expect(trigger.processComposeFile(COMPOSE_FILE, [nginxContainer])).rejects.toMatchObject({
      code: 'security-scan-failed',
    });

    expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
  });

  test('a dry run wins: nothing is staged, written or audited, and the usual dry run proceeds', async () => {
    trigger.configuration.dryrun = true;

    await trigger.processComposeFile(COMPOSE_FILE, [nginxContainer], undefined, {
      operationId: 'op-1',
    });

    expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
    expect(helpers.backupSpy).not.toHaveBeenCalled();
    expect(trigger.recordAudit).not.toHaveBeenCalled();
    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalledWith('op-1', {
      status: 'succeeded',
      phase: 'staged',
    });
    // The ordinary dry-run path ran, so file-only did not take over.
    expect(helpers.composeUpdateSpy).toHaveBeenCalledTimes(1);
    expect(mockDockerApi.pull).not.toHaveBeenCalled();
  });

  describe('with an env file', () => {
    const TAG_IMAGE = 'ghcr.io/icoretech/codex-pooler:${CODEX_POOLER_IMAGE_TAG}';
    const appContainer = makeContainer({
      id: 'c-app',
      name: 'app',
      imageName: 'ghcr.io/icoretech/codex-pooler',
      tagValue: '1.0.0',
      remoteValue: '1.1.0',
      updateAvailable: true,
      labels: { 'com.docker.compose.service': 'app' },
    });
    const ENV_STAGED_MESSAGE = `Staged CODEX_POOLER_IMAGE_TAG=1.1.0 in ${ENV_FILE} for app; run docker compose up to apply`;

    beforeEach(() => {
      trigger.configuration.envfile = '.env';
      vi.mocked(stageComposeEnvTagUpdate).mockResolvedValue({
        envFile: ENV_FILE,
        variable: 'CODEX_POOLER_IMAGE_TAG',
        previousValue: '1.0.0',
        nextValue: '1.1.0',
        services: ['app'],
        written: true,
      });
    });

    test('an interpolated image is staged in the env file and nothing is recreated', async () => {
      stubCompose('1.0.0', { app: { image: TAG_IMAGE } });
      helpers.getComposeFileSpy.mockResolvedValue(
        Buffer.from(`${composeText('1.0.0')}  app:\n    image: ${TAG_IMAGE}\n`),
      );

      const updated = await trigger.processComposeFile(COMPOSE_FILE, [appContainer], undefined, {
        operationId: 'op-1',
      });

      expect(updated).toBe(false);
      expect(stageComposeEnvTagUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ envFile: ENV_FILE, newTag: '1.1.0', dryRun: false }),
      );
      expect(trigger.recordAudit).toHaveBeenCalledWith(
        'update-staged',
        appContainer,
        'info',
        ENV_STAGED_MESSAGE,
      );
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
        status: 'succeeded',
        phase: 'staged',
      });
      expect(helpers.writeComposeFileSpy).not.toHaveBeenCalled();
      expect(helpers.composeUpdateSpy).not.toHaveBeenCalled();
      expect(mockDockerApi.pull).not.toHaveBeenCalled();
    });

    test('a literal-image service in the same file is written to the compose file only', async () => {
      stubCompose('1.0.0', { app: { image: TAG_IMAGE } });
      helpers.getComposeFileSpy.mockResolvedValue(
        Buffer.from(`${composeText('1.0.0')}  app:\n    image: ${TAG_IMAGE}\n`),
      );

      await trigger.processComposeFile(COMPOSE_FILE, [appContainer, nginxContainer], undefined, {
        operationId: 'op-1',
      });

      expect(stageComposeEnvTagUpdate).toHaveBeenCalledTimes(1);
      expect(helpers.writeComposeFileSpy).toHaveBeenCalledTimes(1);
      expect(helpers.writeComposeFileSpy.mock.calls[0][1]).toContain('image: nginx:1.1.0');
      expect(helpers.writeComposeFileSpy.mock.calls[0][1]).toContain(TAG_IMAGE);
      expect(helpers.composeUpdateSpy).not.toHaveBeenCalled();
      expect(helpers.preHookSpy).not.toHaveBeenCalled();
      expect(mockDockerApi.pull).not.toHaveBeenCalled();
    });
  });
});
