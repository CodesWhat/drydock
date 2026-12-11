import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
import Docker from '../docker/Docker.js';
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
  return {
    ...actual,
    default: {
      ...actual.default,
      access: vi.fn().mockResolvedValue(undefined),
      copyFile: vi.fn().mockResolvedValue(undefined),
      readFile: vi.fn().mockResolvedValue(Buffer.from('')),
      writeFile: vi.fn().mockResolvedValue(undefined),
      rename: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
      stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
    },
    access: vi.fn().mockResolvedValue(undefined),
    copyFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
  };
});

describe('Dockercompose remaining mutation survivors', () => {
  let trigger;
  let mockLog;
  let mockDockerApi;

  beforeEach(() => {
    ({ trigger, mockLog, mockDockerApi } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    fs.access.mockResolvedValue(undefined);
    fs.readFile.mockResolvedValue(Buffer.from(''));
    fs.stat.mockResolvedValue({ mtimeMs: Date.now() });
    trigger.configuration.file = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const stubFiles = (files: string[], objectsByFile: Record<string, unknown>) => {
    vi.spyOn(trigger, 'resolveComposeFilesForContainer').mockResolvedValue(files);
    return vi
      .spyOn(trigger, 'getComposeFileAsObject')
      .mockImplementation(async (file) => objectsByFile[file as string]);
  };

  describe('service lookup by image', () => {
    const unlabelled = () => makeContainer({ name: 'web' });
    const resolveService = (services: Record<string, unknown>, currentImage: string) => {
      stubFiles(['/x/c.yml'], { '/x/c.yml': { services } });
      // Repository continuity is covered elsewhere; these cases only probe the lookup.
      vi.spyOn(trigger, 'assertComposeRepositoryContinuity').mockImplementation(() => undefined);
      return trigger.resolveComposeServiceContext(unlabelled(), currentImage);
    };

    test('matches a service whose raw image contains the runtime image', async () => {
      const context = await resolveService({ app: { image: 'ghcr.io/org/app:1' } }, 'org/app:1');
      expect(context.service).toBe('app');
    });

    test('matches a service whose implicit-latest image contains the runtime image', async () => {
      const context = await resolveService({ app: { image: 'ghcr.io/org/app' } }, 'app:latest');
      expect(context.service).toBe('app');
    });

    test('does not match a service whose image only partly overlaps', async () => {
      await expect(
        resolveService({ app: { image: 'ghcr.io/org/app:1' } }, 'org/app:2'),
      ).rejects.toThrow('Unable to resolve compose service for web from /x/c.yml');
    });
  });

  describe('resolveComposeServiceContext', () => {
    test('reads every compose file once, in order, and hands the chain the per-file objects', async () => {
      const objects = {
        '/x/a.yml': { services: { web: { image: 'nginx:1.0.0' } } },
        '/x/b.yml': { services: {} },
      };
      const readSpy = stubFiles(['/x/a.yml', '/x/b.yml'], objects);
      const chainSpy = vi.spyOn(trigger, 'getComposeFileChainAsObject');

      await trigger.resolveComposeServiceContext(
        makeContainer({ name: 'web', labels: { 'com.docker.compose.service': 'web' } }),
        'nginx:1.0.0',
      );

      expect(readSpy.mock.calls.map((call) => call[0])).toEqual(['/x/a.yml', '/x/b.yml']);
      expect(chainSpy).toHaveBeenCalledWith(
        ['/x/a.yml', '/x/b.yml'],
        new Map(Object.entries(objects)),
      );
    });

    test('refuses an unresolved service even when the services map has a key named undefined', async () => {
      stubFiles(['/x/c.yml'], {
        '/x/c.yml': { services: { undefined: { image: 'redis:7' } } },
      });
      await expect(
        trigger.resolveComposeServiceContext(makeContainer({ name: 'web' }), 'nginx:1.0.0'),
      ).rejects.toThrow('Unable to resolve compose service for web from /x/c.yml');
    });
  });

  describe('triggerBatch local builds', () => {
    const local = (name: string) => ({
      name,
      watcher: 'local',
      image: { isLocalImage: true },
    });
    const stock = (name: string) => ({
      name,
      watcher: 'local',
      image: { isLocalImage: false },
    });

    const skipWarnings = () =>
      mockLog.warn.mock.calls
        .map((call) => call[0])
        .filter((m) => m.startsWith('Skipping container'));

    test('an empty batch is not refused', async () => {
      vi.spyOn(trigger, 'resolveAndGroupContainersByComposeFile').mockResolvedValue(new Map());
      await expect(trigger.triggerBatch([])).resolves.toEqual([]);
      expect(skipWarnings()).toEqual([]);
    });

    test('a batch of only stock services is passed through untouched with no warning', async () => {
      const spy = vi
        .spyOn(trigger, 'resolveAndGroupContainersByComposeFile')
        .mockResolvedValue(new Map());
      const batch = [stock('a'), stock('b')];
      await trigger.triggerBatch(batch);
      expect(spy.mock.calls[0][0]).toEqual(batch);
      expect(skipWarnings()).toEqual([]);
    });

    test('a batch with one local build and several stock services is not refused', async () => {
      const spy = vi
        .spyOn(trigger, 'resolveAndGroupContainersByComposeFile')
        .mockResolvedValue(new Map());
      await expect(trigger.triggerBatch([local('l'), stock('a'), stock('b')])).resolves.toEqual([]);
      expect(spy.mock.calls[0][0]).toEqual([stock('a'), stock('b')]);
    });

    test('every local build is skipped with its own warning and none reaches the update', async () => {
      const spy = vi
        .spyOn(trigger, 'resolveAndGroupContainersByComposeFile')
        .mockResolvedValue(new Map());
      await trigger.triggerBatch([local('l1'), stock('a'), local('l2')]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toEqual([stock('a')]);
      const warnings = skipWarnings();
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain('Skipping container l1 in the compose update batch');
      expect(warnings[1]).toContain('Skipping container l2 in the compose update batch');
    });

    test('a batch of only local builds is refused outright', async () => {
      await expect(trigger.triggerBatch([local('l1'), local('l2')])).rejects.toThrow(
        'locally built image',
      );
      expect(skipWarnings()).toEqual([]);
    });
  });

  describe('preview', () => {
    const container = makeContainer({
      name: 'web',
      labels: { 'com.docker.compose.service': 'web' },
    });

    const stubCompose = (compose: unknown) => {
      vi.spyOn(trigger, 'resolveComposeFilesForContainer').mockResolvedValue(['/x/c.yml']);
      vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(compose);
    };

    test('a base preview that is an object without an error gets the compose section', async () => {
      vi.spyOn(Docker.prototype, 'preview').mockResolvedValue({ newImage: 'nginx:1.1.0' } as never);
      stubCompose({ services: { web: { image: 'nginx:1.0.0' } } });
      const result = await trigger.preview(container);
      expect(result.compose.service).toBe('web');
      expect(result.newImage).toBe('nginx:1.1.0');
    });

    test('writes no patch when the compose service has no image to replace', async () => {
      vi.spyOn(Docker.prototype, 'preview').mockResolvedValue({ newImage: 'nginx:1.1.0' } as never);
      vi.spyOn(trigger, 'mapCurrentVersionToUpdateVersion').mockReturnValue(undefined);
      vi.spyOn(trigger, 'assertComposeRepositoryContinuity').mockImplementation(() => undefined);
      stubCompose({ services: { web: {} } });
      const result = await trigger.preview(container);
      expect(result.compose).not.toHaveProperty('patch');
    });

    test('writes no patch when there is no target image', async () => {
      vi.spyOn(Docker.prototype, 'preview').mockResolvedValue({} as never);
      vi.spyOn(trigger, 'mapCurrentVersionToUpdateVersion').mockReturnValue(undefined);
      stubCompose({ services: { web: { image: 'nginx:1.0.0' } } });
      const result = await trigger.preview(container);
      expect(result.compose).not.toHaveProperty('patch');
    });

    test('falls back to the base preview image when no mapping is found', async () => {
      vi.spyOn(Docker.prototype, 'preview').mockResolvedValue({ newImage: 'nginx:1.2.0' } as never);
      vi.spyOn(trigger, 'mapCurrentVersionToUpdateVersion').mockReturnValue(undefined);
      stubCompose({ services: { web: { image: 'nginx:1.0.0' } } });
      const result = await trigger.preview(container);
      expect(result.compose.patch.diff).toContain('+  image: nginx:1.2.0');
      expect(result.compose.patch.diff).toContain('-  image: nginx:1.0.0');
    });

    test('writes no patch when the mapped target equals the current image', async () => {
      vi.spyOn(Docker.prototype, 'preview').mockResolvedValue({ newImage: 'nginx:9' } as never);
      vi.spyOn(trigger, 'mapCurrentVersionToUpdateVersion').mockReturnValue({
        service: 'web',
        current: 'nginx:1.0.0',
        update: 'nginx:1.0.0',
      });
      stubCompose({ services: { web: { image: 'nginx:1.0.0' } } });
      const result = await trigger.preview(container);
      expect(result.compose).not.toHaveProperty('patch');
    });
  });

  describe('refreshComposeServiceWithDockerApi', () => {
    let authSpy;
    let registrySpy;
    let captureSpy;

    beforeEach(() => {
      trigger.configuration.dryrun = false;
      vi.spyOn(trigger, 'verifyPulledImageCompatibility').mockResolvedValue();
      vi.spyOn(trigger, 'pullImage').mockResolvedValue();
      vi.spyOn(trigger.runtimeConfigManager, 'getCloneRuntimeConfigOptions').mockResolvedValue({});
      vi.spyOn(trigger as any, 'recreateReplacementContainerWithCleanup').mockResolvedValue();
      vi.spyOn(trigger, 'recreateSharedNamespaceDependents').mockResolvedValue(undefined);
      registrySpy = vi
        .spyOn(trigger, 'resolveRegistryManager')
        .mockReturnValue({ getImageFullName: () => 'nginx:1.1.0' } as never);
      authSpy = vi.spyOn(trigger, 'getPullAuthForReference').mockResolvedValue({ auth: 'x' });
      captureSpy = vi.spyOn(trigger as any, 'capturePulledImageIdentity').mockResolvedValue({
        imageIdentity: undefined,
        unboundWarn: false,
        reason: undefined,
        localImageId: undefined,
      });
    });

    const refresh = (options: Record<string, unknown>) =>
      (trigger as any).refreshComposeServiceWithDockerApi(
        '/x/c.yml',
        'nginx',
        makeContainer(),
        options,
      );

    test('resolves registry auth when the image is known but auth was not supplied', async () => {
      await refresh({ runtimeContext: { dockerApi: mockDockerApi, newImage: 'nginx:1.1.0' } });
      expect(registrySpy).toHaveBeenCalledTimes(1);
      expect(authSpy).toHaveBeenCalledTimes(1);
      expect(trigger.pullImage).toHaveBeenCalledWith(
        mockDockerApi,
        { auth: 'x' },
        'nginx:1.1.0',
        expect.anything(),
        expect.anything(),
      );
    });

    test('does not resolve registry auth when auth was supplied', async () => {
      await refresh({
        runtimeContext: { dockerApi: mockDockerApi, newImage: 'nginx:1.1.0', auth: {} },
      });
      expect(registrySpy).not.toHaveBeenCalled();
      expect(authSpy).not.toHaveBeenCalled();
    });

    test('does not resolve registry auth when the pull is skipped, even for an unnamed image', async () => {
      vi.spyOn(trigger, 'getNewImageFullName').mockReturnValue('nginx:1.1.0');
      await refresh({ skipPull: true, runtimeContext: { dockerApi: mockDockerApi } });
      expect(registrySpy).toHaveBeenCalledTimes(1);
      expect(authSpy).not.toHaveBeenCalled();
      expect(trigger.pullImage).not.toHaveBeenCalled();
    });

    test('resolves both the image and the auth when neither was supplied', async () => {
      vi.spyOn(trigger, 'getNewImageFullName').mockReturnValue('nginx:1.1.0');
      await refresh({ runtimeContext: { dockerApi: mockDockerApi } });
      expect(registrySpy).toHaveBeenCalledTimes(1);
      expect(authSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'nginx:1.1.0',
        expect.anything(),
      );
    });

    test('captures the pulled image identity when the preflight supplied nothing', async () => {
      await refresh({
        runtimeContext: { dockerApi: mockDockerApi, newImage: 'nginx:1.1.0', auth: {} },
      });
      expect(captureSpy).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['an image identity', { imageIdentity: 'nginx:1.1.0@sha256:abc' }],
      ['an unbound security warning', { securityGateUnboundWarn: true }],
      ['a pulled image id', { pulledImageId: 'sha256:local' }],
    ])(
      'does not recapture the image identity when the preflight supplied %s',
      async (_name, extra) => {
        await refresh({
          runtimeContext: { dockerApi: mockDockerApi, newImage: 'nginx:1.1.0', auth: {}, ...extra },
        });
        expect(captureSpy).not.toHaveBeenCalled();
      },
    );
  });
});
