import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getSecurityConfiguration } from '../../../configuration/index.js';
import { getState } from '../../../registry/index.js';
import { scanImageForVulnerabilities } from '../../../security/scan.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import TriggerPipelineError from '../docker/TriggerPipelineError.js';
import { ComposeEnvTagError } from './ComposeEnvTag.js';
import { stageComposeEnvTagUpdate } from './ComposeEnvTagWrite.js';
import Dockercompose from './Dockercompose.js';
import { makeContainer, setupDockercomposeTestContext } from './Dockercompose.test.helpers.js';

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

const COMPOSE_FILE = '/stack/compose.yml';
const ENV_FILE = '/stack/.env';
const TAG_IMAGE = 'ghcr.io/icoretech/codex-pooler:${CODEX_POOLER_IMAGE_TAG}';
const STAGED_MESSAGE =
  'Staged CODEX_POOLER_IMAGE_TAG=1.1.0 in /stack/.env for app, migrate; run docker compose up to apply';

describe('Dockercompose env-file tag staging (S2)', () => {
  let trigger;
  let mockLog;
  let mockDockerApi;

  const appContainer = makeContainer({
    id: 'c-app',
    name: 'app',
    imageName: 'ghcr.io/icoretech/codex-pooler',
    tagValue: '1.0.0',
    remoteValue: '1.1.0',
    updateAvailable: true,
    labels: { 'com.docker.compose.service': 'app' },
  });

  const stageResult = (overrides = {}) => ({
    envFile: ENV_FILE,
    variable: 'CODEX_POOLER_IMAGE_TAG',
    previousValue: '1.0.0',
    nextValue: '1.1.0',
    services: ['app', 'migrate'],
    written: true,
    ...overrides,
  });

  const stubCompose = (services: Record<string, unknown>) => {
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({ services });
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
    fs.writeFile.mockClear();
    fs.rename.mockClear();
    vi.mocked(stageComposeEnvTagUpdate).mockReset();
    vi.mocked(stageComposeEnvTagUpdate).mockResolvedValue(stageResult());
    vi.mocked(updateOperationStore.markOperationTerminal).mockReset();
    trigger.configuration.file = COMPOSE_FILE;
    trigger.configuration.dryrun = false;
    trigger.configuration.envfile = '.env';
    stubCompose({
      db: { image: 'postgres:16' },
      app: { image: TAG_IMAGE },
      migrate: { image: TAG_IMAGE, restart: 'no' },
    });
    vi.spyOn(trigger, 'recordAudit').mockImplementation(() => undefined);
    vi.spyOn(trigger, 'updateContainerWithCompose').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('stages the new tag under the env file lock and changes nothing else', async () => {
    const lockSpy = vi.spyOn(trigger, 'withComposeFileLock');

    const updated = await trigger.processComposeFile(COMPOSE_FILE, [appContainer], undefined, {
      operationId: 'op-1',
    });

    expect(updated).toBe(false);
    expect(lockSpy).toHaveBeenCalledWith(ENV_FILE, expect.any(Function));
    expect(stageComposeEnvTagUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        composeDocuments: [
          {
            services: {
              db: { image: 'postgres:16' },
              app: { image: TAG_IMAGE },
              migrate: { image: TAG_IMAGE, restart: 'no' },
            },
          },
        ],
        service: 'app',
        newTag: '1.1.0',
        runningTag: '1.0.0',
        envFile: ENV_FILE,
        dryRun: false,
      }),
    );
    expect(mockLog.info).toHaveBeenCalledWith(STAGED_MESSAGE);
    expect(trigger.recordAudit).toHaveBeenCalledWith(
      'update-staged',
      appContainer,
      'info',
      STAGED_MESSAGE,
    );
    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'succeeded',
      phase: 'staged',
    });
    // No pull, recreate or restart, and the compose file is not rewritten.
    expect(trigger.updateContainerWithCompose).not.toHaveBeenCalled();
    expect(mockDockerApi.pull).not.toHaveBeenCalled();
    expect(mockDockerApi.createContainer).not.toHaveBeenCalled();
    // Only the lock file is created; the compose file is not rewritten.
    expect(fs.writeFile.mock.calls.map(([filePath]) => filePath)).toEqual([
      `${ENV_FILE}.drydock.lock`,
    ]);
    expect(fs.rename).not.toHaveBeenCalled();
  });

  test('records no operation outcome when the call carries no operation id', async () => {
    await trigger.processComposeFile(COMPOSE_FILE, [appContainer]);

    expect(trigger.recordAudit).toHaveBeenCalledTimes(1);
    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
  });

  test('reports a file that already holds the new tag as already staged', async () => {
    vi.mocked(stageComposeEnvTagUpdate).mockResolvedValue(stageResult({ written: false }));

    await trigger.processComposeFile(COMPOSE_FILE, [appContainer], undefined, {
      operationId: 'op-1',
    });

    const message =
      'Already staged CODEX_POOLER_IMAGE_TAG=1.1.0 in /stack/.env for app, migrate; run docker compose up to apply';
    expect(mockLog.info).toHaveBeenCalledWith(message);
    expect(trigger.recordAudit).toHaveBeenCalledWith(
      'update-staged',
      appContainer,
      'info',
      message,
    );
  });

  test('a dry run checks the change, writes and audits nothing, and ends the operation as a dry run', async () => {
    trigger.configuration.dryrun = true;
    vi.mocked(stageComposeEnvTagUpdate).mockResolvedValue(stageResult({ written: false }));

    await trigger.processComposeFile(COMPOSE_FILE, [appContainer], undefined, {
      operationId: 'op-1',
    });

    expect(stageComposeEnvTagUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: true }),
    );
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Dry-run: would stage CODEX_POOLER_IMAGE_TAG=1.1.0 in /stack/.env for app, migrate; no file was written',
    );
    expect(trigger.recordAudit).not.toHaveBeenCalled();
    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'succeeded',
      phase: 'dryrun',
    });
  });

  test('a dry run without an operation id only logs', async () => {
    trigger.configuration.dryrun = true;

    await trigger.processComposeFile(COMPOSE_FILE, [appContainer]);

    expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
  });

  test('stages one container and still updates the rest of the batch normally', async () => {
    stubCompose({
      app: { image: TAG_IMAGE },
      web: { image: 'nginx:1.0.0' },
    });
    const webContainer = makeContainer({
      id: 'c-web',
      name: 'web',
      imageName: 'nginx',
      tagValue: '1.0.0',
      remoteValue: '1.1.0',
      updateAvailable: true,
      labels: { 'com.docker.compose.service': 'web' },
    });
    vi.spyOn(trigger, 'classifySelfUpdate').mockResolvedValue('peer');
    const applySpy = vi
      .spyOn(trigger, 'applyComposeMutationsAndRuntimeUpdates')
      .mockResolvedValue(true);

    const updated = await trigger.processComposeFile(COMPOSE_FILE, [appContainer, webContainer]);

    expect(updated).toBe(true);
    expect(stageComposeEnvTagUpdate).toHaveBeenCalledTimes(1);
    const [, , , , , mappingsNeedingComposeUpdate, mappingsNeedingRuntimeUpdate] =
      applySpy.mock.calls[0];
    expect(mappingsNeedingRuntimeUpdate.map(({ service }) => service)).toEqual(['web']);
    expect(mappingsNeedingComposeUpdate.map(({ service }) => service)).toEqual(['web']);
  });

  test('without an env file the interpolated image is refused exactly as before', async () => {
    trigger.configuration.envfile = undefined;

    await expect(trigger.processComposeFile(COMPOSE_FILE, [appContainer])).rejects.toThrow(
      /sets its image through a variable \(CODEX_POOLER_IMAGE_TAG\)/,
    );

    expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
    expect(trigger.recordAudit).not.toHaveBeenCalled();
  });

  test('a literal image with an env file configured never touches the env file', async () => {
    stubCompose({ app: { image: 'ghcr.io/icoretech/codex-pooler:1.0.0' } });
    const applySpy = vi
      .spyOn(trigger, 'applyComposeMutationsAndRuntimeUpdates')
      .mockResolvedValue(true);
    vi.spyOn(trigger, 'classifySelfUpdate').mockResolvedValue('peer');

    await trigger.processComposeFile(COMPOSE_FILE, [appContainer]);

    expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
    expect(applySpy).toHaveBeenCalledTimes(1);
  });

  test('an up-to-date interpolated image is neither staged nor refused', async () => {
    const upToDate = { ...appContainer, updateAvailable: false };
    vi.spyOn(trigger, 'splitComposeAndRuntimeMappings').mockReturnValue({
      mappingsNeedingComposeUpdate: [],
      mappingsNeedingRuntimeUpdate: [],
    });

    const updated = await trigger.processComposeFile(COMPOSE_FILE, [upToDate]);

    expect(updated).toBe(false);
    expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
    expect(mockLog.info).toHaveBeenCalledWith(expect.stringContaining('already up to date'));
  });

  describe('refusals', () => {
    test.each([['outside the stack', '/etc/outside.env', 'env-file-outside-stack']])(
      'refuses an env file %s before reading or writing it',
      async (_name, realPath, code) => {
        fs.realpath.mockImplementation(async (filePath: string) =>
          filePath === ENV_FILE ? realPath : filePath,
        );

        await expect(
          trigger.processComposeFile(COMPOSE_FILE, [appContainer], undefined, {
            operationId: 'op-1',
          }),
        ).rejects.toMatchObject({ name: 'ComposeEnvTagError', code });

        expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
        expect(trigger.recordAudit).not.toHaveBeenCalled();
        expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
      },
    );

    test('refuses an env file that is not a regular file', async () => {
      fs.stat.mockResolvedValue({ mtimeMs: Date.now(), isFile: () => false });

      await expect(trigger.processComposeFile(COMPOSE_FILE, [appContainer])).rejects.toMatchObject({
        code: 'env-file-not-regular',
      });

      expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
    });

    test('refuses when the path resolves somewhere else once the lock is held', async () => {
      let calls = 0;
      fs.realpath.mockImplementation(async (filePath: string) => {
        if (filePath !== ENV_FILE) {
          return filePath;
        }
        calls += 1;
        return calls === 1 ? ENV_FILE : '/stack/other.env';
      });

      await expect(trigger.processComposeFile(COMPOSE_FILE, [appContainer])).rejects.toMatchObject({
        code: 'env-file-drifted',
        message: expect.stringContaining('now resolves to /stack/other.env'),
      });

      expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
    });

    test('refuses when the path stops being contained once the lock is held', async () => {
      let calls = 0;
      fs.realpath.mockImplementation(async (filePath: string) => {
        if (filePath !== ENV_FILE) {
          return filePath;
        }
        calls += 1;
        return calls === 1 ? ENV_FILE : '/etc/outside.env';
      });

      await expect(trigger.processComposeFile(COMPOSE_FILE, [appContainer])).rejects.toMatchObject({
        code: 'env-file-outside-stack',
      });

      expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
    });

    test('relays a drift refusal and records no staged outcome', async () => {
      vi.mocked(stageComposeEnvTagUpdate).mockRejectedValue(
        new ComposeEnvTagError('env-file-drifted', 'changed under us'),
      );

      await expect(
        trigger.processComposeFile(COMPOSE_FILE, [appContainer], undefined, {
          operationId: 'op-1',
        }),
      ).rejects.toMatchObject({ code: 'env-file-drifted', message: 'changed under us' });

      expect(trigger.recordAudit).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
      expect(trigger.updateContainerWithCompose).not.toHaveBeenCalled();
    });
  });

  describe('digest-only updates', () => {
    const digestContainer = makeContainer({
      id: 'c-app',
      name: 'app',
      imageName: 'ghcr.io/icoretech/codex-pooler',
      tagValue: '1.0.0',
      updateKind: 'digest',
      remoteValue: 'sha256:abc',
      updateAvailable: true,
      labels: { 'com.docker.compose.service': 'app' },
    });

    test('refuses a digest update instead of reporting it as already staged', async () => {
      const gateSpy = vi.spyOn(trigger, 'scanAndGatePostPull');

      await expect(
        trigger.processComposeFile(COMPOSE_FILE, [digestContainer], undefined, {
          operationId: 'op-1',
        }),
      ).rejects.toMatchObject({
        name: 'ComposeEnvTagError',
        code: 'digest-update-not-stageable',
        message: expect.stringContaining('Pin the image by tag'),
      });

      expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
      expect(gateSpy).not.toHaveBeenCalled();
      expect(trigger.recordAudit).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('refuses an update whose candidate tag is the running tag even without a digest kind', async () => {
      const sameTag = makeContainer({
        ...digestContainer,
        id: 'c-app',
        updateKind: 'tag',
        remoteValue: '1.0.0',
        labels: { 'com.docker.compose.service': 'app' },
      });
      vi.spyOn(trigger, 'getNewImageFullName').mockReturnValue(
        'ghcr.io/icoretech/codex-pooler:1.0.0',
      );

      await expect(trigger.processComposeFile(COMPOSE_FILE, [sameTag])).rejects.toMatchObject({
        code: 'digest-update-not-stageable',
      });

      expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
    });
  });

  describe('security gate', () => {
    const gateConfiguration = {
      enabled: true,
      gate: { mode: 'on' },
      sbom: { enabled: false },
      signature: { verify: false },
      availabilityPolicy: 'block',
    };
    const blockedScan = {
      scanner: 'trivy',
      image: 'ghcr.io/icoretech/codex-pooler:1.1.0',
      scannedAt: '2026-12-14T00:00:00.000Z',
      status: 'blocked',
      blockSeverities: ['CRITICAL', 'HIGH'],
      blockingCount: 2,
      summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 1 },
      vulnerabilities: [],
    };

    afterEach(() => {
      vi.mocked(getSecurityConfiguration).mockReturnValue({ enabled: false } as never);
      vi.mocked(scanImageForVulnerabilities).mockReset();
    });

    test('verifies the signature and scans the candidate image before staging, without a pull', async () => {
      const signatureSpy = vi.spyOn(trigger, 'verifySignaturePreUpdate').mockResolvedValue();
      const scanSpy = vi
        .spyOn(trigger, 'scanAndGatePostPull')
        .mockImplementation(async (_context, _container, _log, options) => {
          options.setPhase('scanning');
          options.setPhase('sbom-generating');
        });

      await trigger.processComposeFile(COMPOSE_FILE, [appContainer], undefined, {
        operationId: 'op-1',
      });

      const newImage = 'ghcr.io/icoretech/codex-pooler:1.1.0';
      expect(signatureSpy).toHaveBeenCalledWith(
        expect.objectContaining({ newImage }),
        appContainer,
        expect.anything(),
      );
      expect(scanSpy).toHaveBeenCalledWith(
        expect.objectContaining({ newImage }),
        appContainer,
        expect.anything(),
        expect.objectContaining({ operationId: 'op-1', setPhase: expect.any(Function) }),
      );
      expect(updateOperationStore.updateOperation).toHaveBeenCalledWith('op-1', {
        phase: 'scanning',
      });
      expect(updateOperationStore.updateOperation).toHaveBeenCalledWith('op-1', {
        phase: 'sbom-generating',
      });
      expect(signatureSpy.mock.invocationCallOrder[0]).toBeLessThan(
        scanSpy.mock.invocationCallOrder[0],
      );
      expect(scanSpy.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(stageComposeEnvTagUpdate).mock.invocationCallOrder[0],
      );
      expect(mockDockerApi.pull).not.toHaveBeenCalled();
    });

    test('does not touch the operation phase when the call carries no operation id', async () => {
      vi.spyOn(trigger, 'verifySignaturePreUpdate').mockResolvedValue();
      vi.spyOn(trigger, 'scanAndGatePostPull').mockImplementation(
        async (_context, _container, _log, options) => options.setPhase('scanning'),
      );

      await trigger.processComposeFile(COMPOSE_FILE, [appContainer]);

      expect(updateOperationStore.updateOperation).not.toHaveBeenCalled();
    });

    test('refuses to stage a candidate the scan blocks, with the pull path reason and audit', async () => {
      vi.mocked(getSecurityConfiguration).mockReturnValue(gateConfiguration as never);
      vi.mocked(scanImageForVulnerabilities).mockResolvedValue(blockedScan as never);

      await expect(
        trigger.processComposeFile(COMPOSE_FILE, [appContainer], undefined, {
          operationId: 'op-1',
        }),
      ).rejects.toMatchObject({
        code: 'security-scan-blocked',
        message: expect.stringContaining('Security scan blocked update (2 vulnerabilities'),
      });

      expect(scanImageForVulnerabilities).toHaveBeenCalledWith(
        expect.objectContaining({ image: 'ghcr.io/icoretech/codex-pooler:1.1.0' }),
      );
      expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
      expect(trigger.recordAudit).toHaveBeenCalledTimes(1);
      expect(trigger.recordAudit).toHaveBeenCalledWith(
        'security-scan-blocked',
        appContainer,
        'error',
        expect.stringContaining('Security scan blocked update'),
      );
      expect(trigger.recordAudit).not.toHaveBeenCalledWith(
        'update-staged',
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
        status: 'failed',
        phase: 'failed',
        lastError: expect.stringContaining('Security scan blocked update'),
      });
    });

    test('a failed signature check refuses staging and fails the operation', async () => {
      vi.spyOn(trigger, 'verifySignaturePreUpdate').mockRejectedValue(
        new TriggerPipelineError('security-signature-failed', 'signature check failed'),
      );
      const scanSpy = vi.spyOn(trigger, 'scanAndGatePostPull');

      await expect(trigger.trigger(appContainer, { operationId: 'op-1' })).rejects.toMatchObject({
        code: 'security-signature-failed',
      });

      expect(scanSpy).not.toHaveBeenCalled();
      expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
        status: 'failed',
        phase: 'failed',
        lastError: 'signature check failed',
      });
    });

    test('a refusal without an operation id is still thrown and nothing is staged', async () => {
      vi.spyOn(trigger, 'verifySignaturePreUpdate').mockRejectedValue(
        new TriggerPipelineError('security-scan-failed', 'scanner down'),
      );

      await expect(trigger.processComposeFile(COMPOSE_FILE, [appContainer])).rejects.toMatchObject({
        code: 'security-scan-failed',
      });

      expect(stageComposeEnvTagUpdate).not.toHaveBeenCalled();
      expect(updateOperationStore.markOperationTerminal).not.toHaveBeenCalled();
    });

    test('the gate is off when security is not configured, and staging proceeds', async () => {
      await trigger.processComposeFile(COMPOSE_FILE, [appContainer]);

      expect(scanImageForVulnerabilities).not.toHaveBeenCalled();
      expect(stageComposeEnvTagUpdate).toHaveBeenCalledTimes(1);
    });
  });

  describe('trigger()', () => {
    test('resolves without an error when the update was staged', async () => {
      await expect(trigger.trigger(appContainer, { operationId: 'op-1' })).resolves.toBeUndefined();

      expect(stageComposeEnvTagUpdate).toHaveBeenCalledTimes(1);
      expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
        status: 'succeeded',
        phase: 'staged',
      });
      expect(trigger._stagedEnvTagContainerKeys.size).toBe(0);
    });

    test('keys a container without an id by its name', async () => {
      const { id: _id, ...withoutId } = appContainer as Record<string, unknown>;

      await expect(trigger.trigger(withoutId)).resolves.toBeUndefined();

      expect(trigger._stagedEnvTagContainerKeys.size).toBe(0);
    });

    test('still reports an update that was skipped, and forgets an earlier staging', async () => {
      trigger._stagedEnvTagContainerKeys.add('c-app');
      vi.spyOn(trigger, 'triggerBatch').mockResolvedValue([false]);

      await expect(trigger.trigger(appContainer)).rejects.toThrow(
        'No compose updates were applied for container app',
      );

      expect(trigger._stagedEnvTagContainerKeys.size).toBe(0);
    });

    test('relays a refusal to the caller so the operation is recorded as failed', async () => {
      vi.mocked(stageComposeEnvTagUpdate).mockRejectedValue(
        new ComposeEnvTagError('env-file-drifted', 'changed under us'),
      );

      await expect(trigger.trigger(appContainer, { operationId: 'op-1' })).rejects.toMatchObject({
        code: 'env-file-drifted',
      });
    });

    test('a dry run returns without consulting the staged marker', async () => {
      trigger.configuration.dryrun = true;

      await expect(trigger.trigger(appContainer)).resolves.toBeUndefined();

      expect(trigger._stagedEnvTagContainerKeys.size).toBe(0);
    });
  });
});
