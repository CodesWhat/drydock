import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getCrossHostOrderingEnabled } from '../../../configuration/index.js';
import { buildDependencyGraph } from '../../../dependencies/dependency-graph.js';
import { getState } from '../../../registry/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import { stageComposeEnvTagUpdate } from './ComposeEnvTagWrite.js';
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
  return {
    ...actual,
    getSecurityConfiguration: vi.fn().mockReturnValue({ enabled: false }),
    getCrossHostOrderingEnabled: vi.fn().mockReturnValue(false),
  };
});
vi.mock('../../../dependencies/dependency-graph.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../dependencies/dependency-graph.js')>();
  return { ...actual, buildDependencyGraph: vi.fn(actual.buildDependencyGraph) };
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
  return {
    ...actual,
    default: { ...actual.default, ...mocks() },
    ...mocks(),
  };
});

describe('Dockercompose mutation hardening: schema, watcher guards and dependency ordering', () => {
  let trigger;
  let mockLog;

  beforeEach(() => {
    ({ trigger, mockLog } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    fs.access.mockResolvedValue(undefined);
    fs.readFile.mockResolvedValue(Buffer.from(''));
    fs.stat.mockResolvedValue({ mtimeMs: Date.now() });
    trigger.configuration.file = undefined;
  });

  const baseConfiguration = { file: '/opt/drydock/test/compose.yml' };

  describe('fileonly alias', () => {
    test('defaults fileOnly to off', () => {
      expect(trigger.validateConfiguration(baseConfiguration).fileOnly).toBe(false);
    });

    test('lets the lowercase fileonly alias win over fileOnly', () => {
      expect(
        trigger.validateConfiguration({ ...baseConfiguration, fileOnly: true, fileonly: false })
          .fileOnly,
      ).toBe(false);
      expect(trigger.validateConfiguration({ ...baseConfiguration, fileonly: true }).fileOnly).toBe(
        true,
      );
    });

    test('rejects an undefined fileonly alias instead of letting it clobber fileOnly', () => {
      expect(() =>
        trigger.validateConfiguration({
          ...baseConfiguration,
          fileOnly: true,
          fileonly: undefined,
        }),
      ).toThrow('"fileonly" is not allowed');
    });
  });

  describe('docker api lookup from a watcher', () => {
    const containerReference = { name: 'web', watcher: 'local' };

    test('ignores a watcher that is not a plain object', async () => {
      const getContainer = vi.fn();
      const watcher = Object.assign(() => undefined, {
        dockerApi: { modem: {}, getContainer },
      });
      vi.spyOn(trigger, 'getWatcher').mockReturnValue(watcher);

      await expect(trigger.getComposeFilesFromInspect(containerReference)).resolves.toEqual([]);
      expect(getContainer).not.toHaveBeenCalled();
    });

    test('ignores a docker api that is not a plain object', async () => {
      const getContainer = vi.fn();
      const dockerApi = Object.assign(() => undefined, { modem: {}, getContainer });
      vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi });

      await expect(trigger.getComposeFilesFromInspect(containerReference)).resolves.toEqual([]);
      expect(getContainer).not.toHaveBeenCalled();
    });
  });

  describe('compose project working directory label', () => {
    test('trims a Windows drive path before mapping it through the bind mounts', () => {
      const mapSpy = vi
        .spyOn(trigger, 'mapComposePathToContainerBindMount')
        .mockImplementation((value: string) => value.replace('C:/stack', '/mapped/stack'));

      const files = trigger.getComposeFilesFromProjectLabels(
        {
          'com.docker.compose.project.config_files': 'compose.yml',
          'com.docker.compose.project.working_dir': '  C:/stack  ',
        },
        'web',
      );

      expect(mapSpy).toHaveBeenCalledWith('C:/stack');
      expect(files).toEqual(['/mapped/stack/compose.yml']);
    });
  });

  describe('validateComposeConfiguration with a parsed compose object', () => {
    test('uses the parsed object instead of reading the compose file back', async () => {
      const composeFile = '/opt/drydock/test/parsed.yml';
      fs.readFile.mockClear();

      await expect(
        trigger.validateComposeConfiguration(composeFile, 'not: [valid yaml', {
          parsedComposeFileObject: { services: { web: { image: 'nginx:1' } } },
        }),
      ).resolves.toBeUndefined();

      expect(fs.readFile).not.toHaveBeenCalled();
    });
  });

  describe('runtime update dependency ordering', () => {
    const composeFile = '/opt/drydock/test/stack.yml';

    function mappingFor(service: string) {
      return {
        service,
        container: makeContainer({
          name: service,
          labels: { 'com.docker.compose.service': service },
        }),
      };
    }

    beforeEach(() => {
      vi.mocked(buildDependencyGraph).mockClear();
      trigger.configuration.dryrun = false;
      vi.spyOn(trigger, 'runContainerUpdateLifecycle').mockResolvedValue(undefined);
    });

    test('a single mapping skips the dependency graph', async () => {
      await trigger.runRuntimeUpdatesForComposeMappings(
        composeFile,
        [composeFile],
        makeCompose({ web: {} }),
        [mappingFor('web')],
      );

      expect(buildDependencyGraph).not.toHaveBeenCalled();
      expect(trigger.runContainerUpdateLifecycle).toHaveBeenCalledTimes(1);
    });

    test('no mappings skips the dependency graph', async () => {
      await trigger.runRuntimeUpdatesForComposeMappings(
        composeFile,
        [composeFile],
        makeCompose({}),
        [],
      );

      expect(buildDependencyGraph).not.toHaveBeenCalled();
      expect(trigger.runContainerUpdateLifecycle).not.toHaveBeenCalled();
    });

    test.each([true, false])(
      'passes crossHostOrdering=%s from the configuration to the graph',
      async (enabled) => {
        vi.mocked(getCrossHostOrderingEnabled).mockReturnValue(enabled);

        await trigger.runRuntimeUpdatesForComposeMappings(
          composeFile,
          [composeFile],
          makeCompose({ web: {}, db: {} }),
          [mappingFor('web'), mappingFor('db')],
        );

        expect(buildDependencyGraph).toHaveBeenCalledTimes(1);
        expect(vi.mocked(buildDependencyGraph).mock.calls[0][1]).toStrictEqual({
          crossHostOrdering: enabled,
        });
        expect(trigger.runContainerUpdateLifecycle).toHaveBeenCalledTimes(2);
      },
    );
  });

  describe('env file and file-only staging', () => {
    const COMPOSE_FILE = '/stack/compose.yml';
    const ENV_FILE = '/stack/.env';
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

    const stubCompose = (services: Record<string, unknown>) => {
      vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({ services });
    };

    beforeEach(() => {
      fs.stat.mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true });
      fs.realpath.mockImplementation(async (filePath: string) => filePath);
      vi.mocked(stageComposeEnvTagUpdate).mockReset();
      vi.mocked(stageComposeEnvTagUpdate).mockResolvedValue({
        envFile: ENV_FILE,
        variable: 'CODEX_POOLER_IMAGE_TAG',
        previousValue: '1.0.0',
        nextValue: '1.1.0',
        services: ['app'],
        written: true,
      });
      vi.mocked(updateOperationStore.markOperationTerminal).mockReset();
      trigger.configuration.file = COMPOSE_FILE;
      trigger.configuration.dryrun = false;
      trigger.configuration.envfile = '.env';
      stubCompose({ app: { image: TAG_IMAGE } });
      vi.spyOn(trigger, 'recordAudit').mockImplementation(() => undefined);
      vi.spyOn(trigger, 'updateContainerWithCompose').mockResolvedValue(undefined);
    });

    test('stages through a logger scoped to the container', async () => {
      await trigger.processComposeFile(COMPOSE_FILE, [appContainer]);

      expect(mockLog.child).toHaveBeenCalledWith({ container: 'app' });
      expect(stageComposeEnvTagUpdate).toHaveBeenCalledTimes(1);
    });

    test('a staged service does not report the stack as up to date', async () => {
      const upToDateSpy = vi.spyOn(trigger, 'logAllComposeContainersUpToDate');

      await trigger.processComposeFile(COMPOSE_FILE, [appContainer]);

      expect(upToDateSpy).not.toHaveBeenCalled();
    });

    test('a literal image never enters env file staging', async () => {
      stubCompose({ app: { image: 'ghcr.io/icoretech/codex-pooler:1.0.0' } });
      vi.spyOn(trigger, 'classifySelfUpdate').mockResolvedValue('peer');
      vi.spyOn(trigger, 'applyComposeMutationsAndRuntimeUpdates').mockResolvedValue(true);
      const stageSpy = vi.spyOn(trigger, 'stageComposeEnvTagMappings');

      await trigger.processComposeFile(COMPOSE_FILE, [appContainer]);

      expect(stageSpy).not.toHaveBeenCalled();
    });

    test('the staged candidate gate asks for an anonymous registry fallback', async () => {
      const resolveSpy = vi.spyOn(trigger, 'resolveRegistryManager').mockImplementation(() => {
        throw new Error('stop after resolving the registry');
      });
      const logContainer = { info: vi.fn(), warn: vi.fn() };

      await expect(trigger.gateStagedCandidate(appContainer, logContainer)).rejects.toThrow(
        'stop after resolving the registry',
      );

      expect(resolveSpy).toHaveBeenCalledWith(appContainer, logContainer, {
        allowAnonymousFallback: true,
      });
    });

    test('a runtime-supplied auth is not fetched again when only the image is missing', async () => {
      const authSpy = vi.spyOn(trigger, 'getPullAuthForReference');
      vi.spyOn(trigger, 'getNewImageFullName').mockReturnValue('nginx:2');
      vi.spyOn(trigger, 'getCurrentContainer').mockResolvedValue(undefined);

      await expect(
        trigger.refreshComposeServiceWithDockerApi(COMPOSE_FILE, 'app', appContainer, {
          runtimeContext: { dockerApi: {}, registry: {}, auth: { username: 'user' } },
        }),
      ).rejects.toThrow('no longer exists');

      expect(authSpy).not.toHaveBeenCalled();
    });

    describe('digest-only refusals', () => {
      const tagged = { image: { tag: { value: '1.0.0' } } };

      test('file-only mode lets a tag change through without an update kind', () => {
        expect(() =>
          trigger.refuseComposeFileOnlyDigestUpdate({
            container: { name: 'web', ...tagged },
            update: 'nginx:1.1.0',
          }),
        ).not.toThrow();
      });

      test('file-only mode refuses a digest-only update with the full guidance', () => {
        expect(() =>
          trigger.refuseComposeFileOnlyDigestUpdate({
            container: { name: 'web', updateKind: { kind: 'digest' }, ...tagged },
            update: 'nginx:1.0.0',
          }),
        ).toThrow(
          'Cannot stage the update for web in file-only mode: it is a digest-only update, so the tag stays 1.0.0 and the compose file has nothing to change. Pin the image by tag so updates move the tag, enable digestPinning, or pull and recreate the service yourself.',
        );
      });

      test('the env tag preview lets a tag change through without an update kind', async () => {
        vi.spyOn(trigger, 'resolveComposeEnvFilePath').mockResolvedValue({
          ok: false,
          code: 'env-file-missing',
          reason: 'stop here',
        });

        await expect(
          trigger.previewComposeEnvTag([COMPOSE_FILE], 'app', 'nginx:1.1.0', tagged),
        ).resolves.toEqual({ ok: false, code: 'env-file-missing', reason: 'stop here' });
      });
    });

    describe('file-only staging', () => {
      const childLog = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
      const writtenContainer = { id: 'c-web', name: 'web', image: { tag: { value: '1.0.0' } } };
      const refusedContainer = { id: 'c-db', name: 'db', image: { tag: { value: '16' } } };
      const written = {
        container: writtenContainer,
        service: 'web',
        current: 'nginx:1.0.0',
        update: 'nginx:1.1.0',
        composeUpdate: 'nginx:1.1.0',
      };
      const refused = {
        container: refusedContainer,
        service: 'db',
        current: 'postgres:16',
        update: 'postgres:16',
        composeUpdate: 'postgres:16',
      };

      beforeEach(() => {
        for (const method of Object.values(childLog)) {
          method.mockClear();
        }
        const unscopedLog = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
        mockLog.child.mockImplementation((bindings: { container?: string }) =>
          bindings.container === undefined ? unscopedLog : childLog,
        );
        vi.spyOn(trigger, 'gateStagedCandidate').mockResolvedValue(undefined);
        vi.spyOn(trigger, 'refuseComposeFileOnlyDigestUpdate').mockImplementation(() => undefined);
        vi.spyOn(trigger, 'maybeApplyComposeFileMutations').mockResolvedValue([
          { filePath: COMPOSE_FILE, originalText: '' },
        ]);
      });

      test('only refuses mappings that have nothing to write, and logs per container', async () => {
        await trigger.stageComposeFileOnlyMappings(
          [COMPOSE_FILE],
          new Map(),
          COMPOSE_FILE,
          [written],
          [written, refused],
        );

        expect(trigger.refuseComposeFileOnlyDigestUpdate).toHaveBeenCalledTimes(1);
        expect(trigger.refuseComposeFileOnlyDigestUpdate).toHaveBeenCalledWith(refused);
        expect(mockLog.child).toHaveBeenCalledWith({ container: 'web' });
        expect(mockLog.child).toHaveBeenCalledWith({ container: 'db' });
        expect(trigger.gateStagedCandidate).toHaveBeenCalledWith(
          writtenContainer,
          childLog,
          undefined,
        );
        expect(childLog.info).toHaveBeenCalledWith(
          `Staged web image nginx:1.0.0 -> nginx:1.1.0 in ${COMPOSE_FILE}; run docker compose up to apply`,
        );
        expect(childLog.info).toHaveBeenCalledWith(
          `Already staged db image postgres:16 in ${COMPOSE_FILE}; run docker compose up to apply`,
        );
      });
    });
  });
});
