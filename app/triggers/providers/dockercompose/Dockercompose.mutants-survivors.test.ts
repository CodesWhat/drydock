import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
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

describe('Dockercompose mutation survivors', () => {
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
  });

  const resolveWithEnv = async (envText: string, images: Record<string, string>) => {
    fs.readFile.mockResolvedValue(envText);
    const services = Object.fromEntries(Object.entries(images).map(([k, image]) => [k, { image }]));
    const resolved = await trigger.getComposeResolvedImages(['/srv/stack/compose.yml'], {
      services,
    });
    return Object.fromEntries(resolved);
  };

  describe('project .env parsing', () => {
    test.each([
      ['an empty unterminated single quote', "A='"],
      ['an unterminated single quote holding only a comment', "A='#note"],
      ['an empty unterminated double quote', 'A="'],
      ['an unterminated double quote holding only a comment', 'A="#note'],
    ])('leaves the variable unresolved for %s', async (_name, envText) => {
      expect(await resolveWithEnv(envText, { svc: 'x:${A}' })).toEqual({ svc: 'x:${A}' });
    });

    test.each([
      ['single', "A='one  \ntwo'"],
      ['double', 'A="one  \ntwo"'],
    ])(
      'keeps trailing spaces on the first line of a multi-line %s quoted value',
      async (_q, env) => {
        expect(await resolveWithEnv(env, { svc: 'x:${A}' })).toEqual({ svc: 'x:one  \ntwo' });
      },
    );
  });

  describe('docker api lookup from the watcher', () => {
    test('a missing watcher is not eligible for compose file grouping', () => {
      vi.spyOn(trigger, 'getWatcher').mockReturnValue(null);
      expect(trigger.isContainerEligibleForComposeFileGrouping({ name: 'web' })).toBe(false);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Cannot update container web because not running on local host',
      );
    });

    test('a watcher whose docker api is null is not eligible for compose file grouping', () => {
      vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: null });
      expect(trigger.isContainerEligibleForComposeFileGrouping({ name: 'web' })).toBe(false);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Cannot update container web because not running on local host',
      );
    });
  });

  describe('label path containment', () => {
    const resolveLabel = (composeFilePath: string) =>
      trigger.resolveContainedComposeLabelPath(
        composeFilePath,
        trigger.createComposeLabelResolutionContext(null, { logRejections: false }),
        composeFilePath,
        'com.docker.compose.project.config_files',
        'web',
      );

    beforeEach(() => {
      trigger.configuration.file = '/stack';
    });

    test('accepts the allowed root itself', () => {
      expect(resolveLabel('/stack')).toBe('/stack');
    });

    test('accepts a path inside the allowed root, including a directory named with leading dots', () => {
      expect(resolveLabel('/stack/sub/compose.yml')).toBe('/stack/sub/compose.yml');
      expect(resolveLabel('/stack/..cache/compose.yml')).toBe('/stack/..cache/compose.yml');
    });

    test('rejects the parent of the allowed root', () => {
      expect(resolveLabel('/')).toBeNull();
    });

    test('rejects a sibling of the allowed root', () => {
      expect(resolveLabel('/other/compose.yml')).toBeNull();
      expect(resolveLabel('/stack2/compose.yml')).toBeNull();
    });
  });

  describe('compose image reference for a mutation', () => {
    test('returns the runtime image when digest pinning has no container to read a digest from', () => {
      trigger.configuration.digestPinning = true;
      expect(trigger.getComposeMutationImageReference(undefined, 'nginx:1.1.0')).toBe(
        'nginx:1.1.0',
      );
      expect(trigger.getComposeMutationImageReference({}, 'nginx:1.1.0')).toBe('nginx:1.1.0');
    });

    test('keeps the runtime image when lag adoption has no update kind', () => {
      expect(
        trigger.getComposeMutationImageReference(
          {
            image: { tag: { value: '1' } },
            result: { channelMaturity: { lag: true } },
          },
          'nginx@sha256:abc',
        ),
      ).toBe('nginx@sha256:abc');
    });
  });

  describe('assertComposeRepositoryContinuityFromFreshChain', () => {
    test('reads the other files of the chain fresh instead of from the parsed-object cache', async () => {
      vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
        services: { web: { image: 'redis:7' } },
      });
      vi.spyOn(trigger, 'getComposeFile').mockResolvedValue(
        Buffer.from('services:\n  web:\n    image: nginx:1.0.0\n'),
      );
      await expect(
        trigger.assertComposeRepositoryContinuityFromFreshChain(
          ['/srv/a.yml', '/srv/b.yml'],
          '/srv/b.yml',
          'services:\n  other:\n    image: redis:7\n',
          [{ service: 'web', runtimeImage: 'nginx:1.0.0', container: { name: 'web' } }],
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe('reconcileComposeMappings', () => {
    test('a mapping without any compose image is compared instead of crashing', () => {
      trigger.configuration.reconciliationMode = 'block';
      expect(() =>
        trigger.reconcileComposeMappings('/srv/c.yml', [
          { service: 'web', current: undefined, runtimeNormalized: 'nginx:1' },
        ]),
      ).toThrow(
        'Compose reconciliation mismatch for /srv/c.yml service web: runtime=undefined compose=undefined (blocking update because reconciliationMode=block)',
      );
    });
  });

  describe('repository continuity with an unresolvable interpolated repository', () => {
    test('does not treat a runtime image that spells the same placeholder as a match', () => {
      expect(() =>
        trigger.assertComposeRepositoryContinuity('compose.yml', [
          {
            service: 'svc',
            current: '${REG}/app:1',
            runtimeImage: '${REG}/app:1',
            container: { name: 'web' },
          },
        ]),
      ).toThrow('Compose service svc in compose.yml declares image ${REG}/app:1 but container web');
    });
  });

  describe('rollback record ownership', () => {
    test('a container without an id never owns a rolled-back operation that has no container id', () => {
      const reopenSpy = vi
        .spyOn(updateOperationStore, 'reopenTerminalOperation')
        .mockReturnValue(undefined as never);
      vi.spyOn(updateOperationStore, 'getOperationById').mockReturnValue({
        status: 'rolled-back',
        kind: 'update',
        containerId: undefined,
        rollbackReason: 'compose_runtime_refresh_failed',
      } as never);
      trigger.correctRolledBackOperationsAfterComposeRestoreFailure(
        [{ service: 'web', container: { name: 'web' } }],
        { operationId: 'op-1' },
        new Error('restore failed'),
      );
      expect(reopenSpy).not.toHaveBeenCalled();
    });
  });

  describe('compose-file-once target resolution', () => {
    const makeMapping = (service, name, id, remoteValue = '1.1.0') => ({
      service,
      container: makeContainer({ name, id, remoteValue }),
    });

    const stubPreflight = () => {
      const registry = getState().registry.hub;
      return {
        resolveRegistryManager: vi
          .spyOn(trigger, 'resolveRegistryManager')
          .mockReturnValue(registry),
        getWatcher: vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: {} }),
        getPullAuthForReference: vi
          .spyOn(trigger, 'getPullAuthForReference')
          .mockResolvedValue({ auth: 1 }),
        pullImage: vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined),
        capturePulledImageIdentity: vi
          .spyOn(trigger, 'capturePulledImageIdentity')
          .mockResolvedValue({ imageIdentity: 'nginx@sha256:abc' }),
        verifyPulledImageCompatibility: vi
          .spyOn(trigger, 'verifyPulledImageCompatibility')
          .mockResolvedValue(undefined),
      };
    };

    test('scopes the logger to the container and allows anonymous registry access at both steps', async () => {
      const spies = stubPreflight();
      const mapping = makeMapping('web', 'web-1', 'c1');
      mockLog.child.mockClear();

      await trigger.buildComposeFileOnceRuntimeContextByService([mapping]);

      expect(mockLog.child.mock.calls).toEqual([
        [{ container: 'web-1' }],
        [{ container: 'web-1' }],
      ]);
      expect(spies.resolveRegistryManager.mock.calls).toEqual([
        [mapping.container, mockLog, { allowAnonymousFallback: true }],
        [mapping.container, mockLog, { allowAnonymousFallback: true }],
      ]);
    });

    test('names the first mapping of the failing service as the blocking operation when containers have no string id', () => {
      stubPreflight();
      const web1 = makeMapping('web', 'web-1', 7, '1.1.0');
      const web2 = makeMapping('web', 'web-2', 8, '1.2.0');
      const db = makeMapping('db', 'db-1', 5, '1.1.0');
      let failure: unknown;
      try {
        trigger.resolveComposeFileOnceServiceTarget('web', [web1, web2]);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);

      vi.spyOn(updateOperationStore, 'getOperationById').mockReturnValue({
        status: 'in-progress',
      } as never);
      const terminalSpy = vi
        .spyOn(updateOperationStore, 'markOperationTerminal')
        .mockReturnValue(undefined as never);

      trigger.terminalizeComposeFileOncePreflightOperations(
        [db, web1, web2],
        { operationIds: { 5: 'op-db', 7: 'op-web-1', 8: 'op-web-2' } },
        failure,
      );

      const byOperation = Object.fromEntries(terminalSpy.mock.calls);
      expect(byOperation['op-db']).toEqual({
        status: 'skipped-dependency',
        phase: 'skipped-dependency',
        skippedDependencyReason: 'upstream-failed',
        blockingContainerId: undefined,
        blockingOperationId: 'op-web-1',
        lastError: `Skipped: the update of web failed (${(failure as Error).message})`,
      });
      expect(byOperation['op-web-1']).toMatchObject({ status: 'failed' });
      expect(byOperation['op-web-2']).toMatchObject({ status: 'failed' });
    });
  });

  describe('trigger', () => {
    test('reports no compose updates when the batch returned no results at all', async () => {
      trigger.configuration.dryrun = false;
      vi.spyOn(trigger, 'triggerBatch').mockResolvedValue([]);
      vi.spyOn(updateOperationStore, 'isOperationCancelRequested').mockReturnValue(false);
      await expect(trigger.trigger({ name: 'web', updateAvailable: true })).rejects.toThrow(
        'No compose updates were applied for container web',
      );
    });
  });

  describe('getComposeResolvedImages', () => {
    test('resolves nothing without any compose file even when an image is interpolated', async () => {
      const resolved = await trigger.getComposeResolvedImages([], {
        services: { svc: { image: 'x:${A:-1}' } },
      });
      expect(resolved.size).toBe(0);
    });
  });

  describe('explicit endpoint mac addresses', () => {
    const MAC = '02:42:ac:11:00:aa';
    const composeFor = (project?: string) => ({
      services: { web: { networks: { front: { mac_address: MAC } } } },
      networks: { front: { name: 'stack_front' } },
      ...(project ? { name: project } : {}),
    });

    test('still pins a mac when the inspected container carries no labels', async () => {
      vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(composeFor());
      const spec = {
        Config: {},
        NetworkSettings: { Networks: { stack_front: {} } },
      };
      await expect(
        trigger.resolveExplicitEndpointMacAddresses('/x/c.yml', undefined, 'web', spec, mockLog),
      ).resolves.toEqual({ stack_front: MAC });
      expect(mockLog.warn).not.toHaveBeenCalled();
    });
  });

  describe('recreateContainer', () => {
    test('falls back to the registry image when no container spec was inspected', async () => {
      const resolveSpy = vi
        .spyOn(trigger, 'resolveComposeServiceContext')
        .mockRejectedValue(new Error('stop here'));
      const container = makeContainer({ name: 'web', tagValue: '1.0.0' });
      await expect(
        trigger.recreateContainer(undefined, undefined, 'nginx:1.1.0', container, mockLog),
      ).rejects.toThrow('stop here');
      expect(resolveSpy).toHaveBeenCalledWith(container, 'nginx:1.0.0');
    });
  });
});
