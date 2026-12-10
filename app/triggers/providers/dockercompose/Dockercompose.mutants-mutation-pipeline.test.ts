import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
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

// Modules used by the shared lifecycle (inherited from Docker trigger)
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

describe('Dockercompose mutation hardening: compose file mutation pipeline', () => {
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
  });

  const aliasHeavyCompose = (aliasCount: number) =>
    [
      'x-base: &base value',
      'services:',
      '  web:',
      '    image: nginx:1.0.0',
      '    labels:',
      ...Array.from({ length: aliasCount }, (_, index) => `      k${index}: *base`),
      '',
    ].join('\n');

  describe('assertComposeRepositoryContinuityFromFreshChain', () => {
    test('reads the other chain files, skips the one in hand and names the whole chain', async () => {
      const getComposeFileSpy = vi
        .spyOn(trigger, 'getComposeFile')
        .mockImplementation(async (file) =>
          Buffer.from(`services:\n  web:\n    image: nginx:1.0.0\n# ${file}`),
        );

      await expect(
        trigger.assertComposeRepositoryContinuityFromFreshChain(
          ['/srv/a.yml', '/srv/b.yml'],
          '/srv/b.yml',
          'services:\n  other:\n    image: redis:7\n',
          [{ service: 'web', runtimeImage: 'redis:7', container: { name: 'web' } }],
        ),
      ).rejects.toThrow(
        'Compose service web in /srv/a.yml, /srv/b.yml declares image nginx:1.0.0 but container web runs redis:7',
      );

      expect(getComposeFileSpy).toHaveBeenCalledTimes(1);
      expect(getComposeFileSpy).toHaveBeenCalledWith('/srv/a.yml');
    });

    test('lets a service that is only in the text in hand through when the runtime matches', async () => {
      vi.spyOn(trigger, 'getComposeFile').mockResolvedValue(Buffer.from('services: {}\n'));
      await expect(
        trigger.assertComposeRepositoryContinuityFromFreshChain(
          ['/srv/a.yml', '/srv/b.yml'],
          '/srv/b.yml',
          'services:\n  web:\n    image: nginx:1.0.0\n',
          [{ service: 'web', runtimeImage: 'nginx:1.0.0', container: { name: 'web' } }],
        ),
      ).resolves.toBeUndefined();
    });

    test('parses with the raised alias limit', async () => {
      vi.spyOn(trigger, 'getComposeFile').mockResolvedValue(Buffer.from(aliasHeavyCompose(150)));
      await expect(
        trigger.assertComposeRepositoryContinuityFromFreshChain(
          ['/srv/a.yml', '/srv/b.yml'],
          '/srv/b.yml',
          aliasHeavyCompose(150),
          [{ service: 'web', runtimeImage: 'nginx:1.0.0', container: { name: 'web' } }],
        ),
      ).resolves.toBeUndefined();
    });

    test('compares against the image the fresh chain resolves for an interpolated service', async () => {
      fs.readFile.mockResolvedValue('REG=ghcr.io');
      await expect(
        trigger.assertComposeRepositoryContinuityFromFreshChain(
          ['/srv/stack/compose.yml'],
          '/srv/stack/compose.yml',
          'services:\n  web:\n    image: ${REG}/app:1\n',
          [{ service: 'web', runtimeImage: 'ghcr.io/app:1', container: { name: 'web' } }],
        ),
      ).resolves.toBeUndefined();
      await expect(
        trigger.assertComposeRepositoryContinuityFromFreshChain(
          ['/srv/stack/compose.yml'],
          '/srv/stack/compose.yml',
          'services:\n  web:\n    image: ${REG}/app:1\n',
          [{ service: 'web', runtimeImage: 'docker.io/app:1', container: { name: 'web' } }],
        ),
      ).rejects.toThrow('declares image ${REG}/app:1 but container web runs docker.io/app:1');
    });
  });

  describe('buildUpdatedComposeFileObjectForValidation', () => {
    test('overlays the new image on existing services and keeps everything else', () => {
      const compose = {
        version: '3',
        services: {
          a: { image: 'old:1', ports: ['80:80'] },
          b: { image: 'keep:1' },
          odd: 'not-an-object',
        },
      };
      const result = trigger.buildUpdatedComposeFileObjectForValidation(
        compose,
        new Map([
          ['a', 'new:2'],
          ['odd', 'odd:2'],
          ['fresh', 'fresh:2'],
        ]),
      );
      expect(result).toEqual({
        version: '3',
        services: {
          a: { image: 'new:2', ports: ['80:80'] },
          b: { image: 'keep:1' },
          odd: { image: 'odd:2' },
          fresh: { image: 'fresh:2' },
        },
      });
      expect(compose.services.a.image).toBe('old:1');
    });

    test('builds the services block when the compose object has none', () => {
      expect(
        trigger.buildUpdatedComposeFileObjectForValidation({ name: 'p' }, new Map([['a', 'x:1']])),
      ).toEqual({ name: 'p', services: { a: { image: 'x:1' } } });
    });

    test('returns undefined for something that is not a compose object', () => {
      expect(trigger.buildUpdatedComposeFileObjectForValidation(null, new Map())).toBeUndefined();
      expect(trigger.buildUpdatedComposeFileObjectForValidation([], new Map())).toBeUndefined();
      expect(trigger.buildUpdatedComposeFileObjectForValidation('x', new Map())).toBeUndefined();
    });
  });

  describe('getComposeFileChainAsObject', () => {
    test('merges service definitions in chain order, later files winning per key', async () => {
      const composeByFile = new Map<string, unknown>([
        ['/a.yml', { services: { web: { image: 'a:1', ports: ['1'] }, db: { image: 'db:1' } } }],
        ['/b.yml', { services: { web: { image: 'b:1' }, extra: 'scalar' } }],
      ]);
      await expect(
        trigger.getComposeFileChainAsObject(['/a.yml', '/b.yml'], composeByFile),
      ).resolves.toEqual({
        services: {
          web: { image: 'b:1', ports: ['1'] },
          db: { image: 'db:1' },
          extra: 'scalar',
        },
      });
    });

    test.each([
      ['a string services value', { services: 'nope' }],
      ['a null services value', { services: null }],
    ])('ignores a cached file with %s', async (_label, unusable) => {
      const composeByFile = new Map<string, unknown>([
        ['/a.yml', unusable],
        ['/b.yml', { services: { web: { image: 'w:1' } } }],
      ]);
      await expect(
        trigger.getComposeFileChainAsObject(['/a.yml', '/b.yml'], composeByFile),
      ).resolves.toEqual({ services: { web: { image: 'w:1' } } });
    });

    test('ignores a file whose loader result is null', async () => {
      vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(null);
      const composeByFile = new Map<string, unknown>([
        ['/b.yml', { services: { web: { image: 'w:1' } } }],
      ]);
      await expect(
        trigger.getComposeFileChainAsObject(['/a.yml', '/b.yml'], composeByFile),
      ).resolves.toEqual({ services: { web: { image: 'w:1' } } });
    });
  });

  describe('getWritableComposeFileForService', () => {
    test('writes to the last file that defines the service', async () => {
      const composeByFile = new Map<string, unknown>([
        ['/a.yml', { services: { web: { image: 'a' } } }],
        ['/b.yml', { services: { web: { image: 'b' } } }],
        ['/c.yml', { services: { other: {} } }],
      ]);
      await expect(
        trigger.getWritableComposeFileForService(
          ['/a.yml', '/b.yml', '/c.yml'],
          'web',
          composeByFile,
        ),
      ).resolves.toBe('/b.yml');
    });

    test('does not pick a later file that has services but not this one', async () => {
      const composeByFile = new Map<string, unknown>([
        ['/a.yml', { services: { web: {} } }],
        ['/b.yml', { services: { db: {} } }],
      ]);
      await expect(
        trigger.getWritableComposeFileForService(['/a.yml', '/b.yml'], 'web', composeByFile),
      ).resolves.toBe('/a.yml');
    });

    test('tolerates a later file without a services block', async () => {
      const composeByFile = new Map<string, unknown>([
        ['/a.yml', { services: { web: {} } }],
        ['/b.yml', { name: 'only-a-name' }],
      ]);
      await expect(
        trigger.getWritableComposeFileForService(['/a.yml', '/b.yml'], 'web', composeByFile),
      ).resolves.toBe('/a.yml');
    });

    test('falls back to the first file and tries writable candidates in order', async () => {
      fs.access.mockImplementation(async (file) => {
        if (file === '/b.yml') {
          throw new Error('read only');
        }
      });
      const composeByFile = new Map<string, unknown>([
        ['/a.yml', { services: { web: {} } }],
        ['/b.yml', { services: { web: {} } }],
        ['/c.yml', { services: {} }],
      ]);
      await expect(
        trigger.getWritableComposeFileForService(
          ['/a.yml', '/b.yml', '/c.yml'],
          'web',
          composeByFile,
        ),
      ).resolves.toBe('/a.yml');
      await expect(
        trigger.getWritableComposeFileForService(
          ['/c.yml', '/b.yml'],
          'missing',
          new Map([
            ['/c.yml', { services: {} }],
            ['/b.yml', { services: {} }],
          ]),
        ),
      ).resolves.toBe('/c.yml');
    });

    test('rejects an empty chain and surfaces the last access error', async () => {
      await expect(trigger.getWritableComposeFileForService([], 'web')).rejects.toThrow(
        'Cannot resolve writable compose file for service web because compose file chain is empty',
      );
      fs.access.mockRejectedValue(new Error('EROFS'));
      await expect(
        trigger.getWritableComposeFileForService(
          ['/a.yml'],
          'web',
          new Map([['/a.yml', { services: { web: {} } }]]),
        ),
      ).rejects.toThrow('EROFS');
    });
  });

  describe('atomic writes', () => {
    test('uses a hex-only random suffix for the temporary file', async () => {
      await trigger.writeComposeFileAtomic('/srv/stack/compose.yml', 'data');
      const temporaryFilePath = fs.writeFile.mock.calls[0][0];
      expect(temporaryFilePath).toMatch(/^\/srv\/stack\/\.compose\.yml\.tmp-\d+-\d+-[0-9a-f]+$/);
      expect(fs.rename).toHaveBeenCalledWith(temporaryFilePath, '/srv/stack/compose.yml');
    });

    test('counts EBUSY retries from one in the warning', async () => {
      const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
      await expect(trigger.handleBusyComposeRenameRetry(busy, '/srv/c.yml', 0)).resolves.toBe(true);
      expect(mockLog.warn).toHaveBeenLastCalledWith(
        'Compose file /srv/c.yml is busy (EBUSY); retry 1/5',
      );
      await expect(trigger.handleBusyComposeRenameRetry(busy, '/srv/c.yml', 2)).resolves.toBe(true);
      expect(mockLog.warn).toHaveBeenLastCalledWith(
        'Compose file /srv/c.yml is busy (EBUSY); retry 3/5',
      );
      await expect(trigger.handleBusyComposeRenameRetry(busy, '/srv/c.yml', 5)).resolves.toBe(
        false,
      );
      await expect(
        trigger.handleBusyComposeRenameRetry(new Error('other'), '/srv/c.yml', 0),
      ).resolves.toBe(false);
    });

    test('falls back to a direct write after exhausted EBUSY retries and drops the temp file', async () => {
      const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
      await expect(
        trigger.handleBusyComposeRenameFallback(busy, '/srv/c.yml', 'data', '/srv/.c.yml.tmp'),
      ).resolves.toBe(true);
      expect(mockLog.warn).toHaveBeenLastCalledWith(
        'Atomic rename to /srv/c.yml failed after 5 retries; falling back to direct write',
      );
      expect(fs.writeFile).toHaveBeenCalledWith('/srv/c.yml', 'data');
      expect(fs.unlink).toHaveBeenCalledWith('/srv/.c.yml.tmp');
      await expect(
        trigger.handleBusyComposeRenameFallback(new Error('x'), '/srv/c.yml', 'data', '/tmp/t'),
      ).resolves.toBe(false);
    });
  });

  describe('validateComposeConfiguration', () => {
    test('skips parsing the text when a parsed object is supplied', async () => {
      await expect(
        trigger.validateComposeConfiguration('/srv/c.yml', 'services: [unclosed', {
          parsedComposeFileObject: { services: { web: { image: 'x:1' } } },
        }),
      ).resolves.toBeUndefined();
    });

    test('parses the text with the raised alias limit and wraps parse errors', async () => {
      await expect(
        trigger.validateComposeConfiguration('/srv/c.yml', aliasHeavyCompose(150)),
      ).resolves.toBeUndefined();
      await expect(
        trigger.validateComposeConfiguration('/srv/c.yml', 'services: [unclosed'),
      ).rejects.toThrow('Error when validating compose configuration for /srv/c.yml (');
    });
  });

  describe('createTriggerContext', () => {
    const completeRuntimeContext = () => ({
      dockerApi: { id: 'api' },
      registry: { id: 'registry' },
      auth: { username: 'u' },
      newImage: 'nginx:1.1.0',
    });

    test('reuses a complete runtime context and defers signature and pre-update work', async () => {
      const watcherSpy = vi.spyOn(trigger, 'getWatcher');
      const runtimeContext = completeRuntimeContext();

      await expect(
        trigger.createTriggerContext(makeContainer(), mockLog, { runtimeContext }),
      ).resolves.toEqual({
        ...runtimeContext,
        deferSignatureVerification: true,
        deferPreRuntimeUpdateLifecycle: true,
        currentContainer: null,
        currentContainerSpec: null,
        currentImageLabels: undefined,
      });
      expect(watcherSpy).not.toHaveBeenCalled();
    });

    test.each([['dockerApi'], ['registry'], ['auth'], ['newImage']])(
      'resolves everything from the container when the runtime context lacks %s',
      async (missing) => {
        vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: mockDockerApi });
        const runtimeContext = { ...completeRuntimeContext(), [missing]: undefined };

        const context = await trigger.createTriggerContext(makeContainer(), mockLog, {
          runtimeContext,
        });

        expect(trigger.getWatcher).toHaveBeenCalledTimes(1);
        expect(context).toMatchObject({
          dockerApi: mockDockerApi,
          newImage: 'nginx:1.1.0',
          deferSignatureVerification: true,
          deferPreRuntimeUpdateLifecycle: true,
          currentContainer: null,
          currentContainerSpec: null,
        });
      },
    );

    test('resolves from the container when there is no compose context', async () => {
      vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: mockDockerApi });
      await expect(trigger.createTriggerContext(makeContainer(), mockLog)).resolves.toMatchObject({
        dockerApi: mockDockerApi,
        newImage: 'nginx:1.1.0',
      });
    });
  });

  describe('processing context and mapping bookkeeping', () => {
    test('loads one object per chain file and summarises the chain', async () => {
      const objectSpy = vi
        .spyOn(trigger, 'getComposeFileAsObject')
        .mockImplementation(async (file) => ({ services: { [`svc-${file}`]: { image: 'x:1' } } }));

      const context = await trigger.loadComposeProcessingContext('/a.yml', ['/a.yml', '/b.yml']);

      expect(objectSpy.mock.calls.map(([file]) => file)).toEqual(['/a.yml', '/b.yml']);
      expect(context.composeFileChain).toEqual(['/a.yml', '/b.yml']);
      expect(context.composeFileChainSummary).toBe('/a.yml, /b.yml');
      expect([...context.composeByFile.keys()]).toEqual(['/a.yml', '/b.yml']);
      expect(Object.keys(context.compose.services)).toEqual(['svc-/a.yml', 'svc-/b.yml']);
      expect(mockLog.info).toHaveBeenCalledWith('Processing compose file: /a.yml, /b.yml');
    });

    test('defaults the chain to the single compose file', async () => {
      vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({ services: {} });
      const context = await trigger.loadComposeProcessingContext('/only.yml');
      expect(context.composeFileChain).toEqual(['/only.yml']);
      expect(context.composeFileChainSummary).toBe('/only.yml');
    });

    test('warns only about containers whose image is not in the compose file', () => {
      const compose = makeCompose({ web: { image: 'nginx:1.0.0' } });
      const inFile = makeContainer({ name: 'web' });
      const notInFile = makeContainer({ name: 'stranger', imageName: 'redis', tagValue: '7' });

      expect(trigger.filterContainersBelongingToCompose(compose, [inFile], '/a.yml')).toEqual([
        inFile,
      ]);
      expect(mockLog.warn).not.toHaveBeenCalled();

      expect(
        trigger.filterContainersBelongingToCompose(compose, [inFile, notInFile], '/a.yml'),
      ).toEqual([inFile]);
      expect(mockLog.warn).toHaveBeenCalledTimes(1);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Container stranger not found in compose file /a.yml (image mismatch)',
      );
    });

    test('splits mappings into compose-file work and runtime work', () => {
      const mappings = [
        {
          service: 'same',
          currentNormalized: 'a:1',
          updateNormalized: 'a:1',
          composeUpdateNormalized: 'a:1',
          container: {},
        },
        {
          service: 'flagged',
          currentNormalized: 'b:1',
          updateNormalized: 'b:1',
          composeUpdateNormalized: 'b:1',
          container: { updateAvailable: true },
        },
        {
          service: 'digest',
          currentNormalized: 'c:1',
          updateNormalized: 'c:1',
          composeUpdateNormalized: 'c:1',
          container: { updateKind: { kind: 'digest' } },
        },
        {
          service: 'tag',
          currentNormalized: 'd:1',
          updateNormalized: 'd:2',
          composeUpdateNormalized: 'd:2',
          container: { updateKind: { kind: 'tag' } },
        },
      ];
      const { mappingsNeedingComposeUpdate, mappingsNeedingRuntimeUpdate } =
        trigger.splitComposeAndRuntimeMappings(mappings);
      expect(mappingsNeedingComposeUpdate.map((m) => m.service)).toEqual(['tag']);
      expect(mappingsNeedingRuntimeUpdate.map((m) => m.service)).toEqual([
        'flagged',
        'digest',
        'tag',
      ]);
    });

    test('lists the checked containers, or none', () => {
      trigger.logAllComposeContainersUpToDate('/a.yml', [
        { container: { name: 'web' } },
        { container: { name: 'db' } },
      ]);
      expect(mockLog.info).toHaveBeenLastCalledWith(
        'All containers in /a.yml are already up to date (checked: web, db)',
      );
      trigger.logAllComposeContainersUpToDate('/a.yml', []);
      expect(mockLog.info).toHaveBeenLastCalledWith(
        'All containers in /a.yml are already up to date (checked: none)',
      );
    });
  });

  describe('applyComposeFileMutationsByWritableFile', () => {
    const apply = () =>
      trigger.applyComposeFileMutationsByWritableFile(
        '/srv/c.yml',
        [{ service: 'web', update: 'nginx:1.1.0' }],
        ['/srv/c.yml'],
        new Map([['/srv/c.yml', { services: { web: { image: 'nginx:1.0.0' } } }]]),
      );

    test.each([
      [
        { filePath: '/srv/c.yml', originalText: 'old' },
        { filePath: '/srv/c.yml', originalText: 'old' },
      ],
      [{ filePath: '/srv/c.yml', originalText: 5 }, undefined],
      [{ filePath: 5, originalText: 'old' }, undefined],
      [{ originalText: 'old' }, undefined],
      [true, undefined],
      [false, undefined],
      [null, undefined],
      [undefined, undefined],
    ])('turns the mutation result %j into snapshot %j', async (mutationResult, expected) => {
      vi.spyOn(trigger, 'mutateComposeFile').mockResolvedValue(mutationResult);
      await expect(apply()).resolves.toEqual(expected);
    });

    test('asks for a snapshot, a backup only when configured, and a fresh-state validation', async () => {
      const mutateSpy = vi.spyOn(trigger, 'mutateComposeFile').mockResolvedValue(false);
      await apply();
      expect(mutateSpy.mock.calls[0][2]).toMatchObject({
        captureSnapshot: true,
        composeFiles: ['/srv/c.yml'],
        backupFilePath: undefined,
        parsedComposeFileObject: { services: { web: { image: 'nginx:1.1.0' } } },
      });

      trigger.configuration.backup = true;
      await apply();
      expect(mutateSpy.mock.calls[1][2].backupFilePath).toBe('/srv/c.yml.back');
    });
  });

  describe('maybeApplyComposeFileMutations', () => {
    test('does nothing at all when no mapping needs a compose update', async () => {
      const groupSpy = vi.spyOn(trigger, 'groupComposeUpdatesByWritableFile');
      trigger.configuration.dryrun = false;
      await expect(
        trigger.maybeApplyComposeFileMutations(['/a.yml'], new Map(), '/a.yml', []),
      ).resolves.toEqual([]);
      expect(groupSpy).not.toHaveBeenCalled();
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('names the compose files in the dry-run warning and writes nothing', async () => {
      const groupSpy = vi.spyOn(trigger, 'groupComposeUpdatesByWritableFile');
      trigger.configuration.dryrun = true;
      await expect(
        trigger.maybeApplyComposeFileMutations(['/a.yml'], new Map(), '/a.yml, /b.yml', [
          { service: 'web' },
        ]),
      ).resolves.toEqual([]);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Do not replace existing docker-compose file /a.yml, /b.yml (dry-run mode enabled)',
      );
      expect(groupSpy).not.toHaveBeenCalled();
    });

    test('collects only the snapshots that a write produced', async () => {
      trigger.configuration.dryrun = false;
      vi.spyOn(trigger, 'groupComposeUpdatesByWritableFile').mockResolvedValue(
        new Map([
          ['/a.yml', [{ service: 'a' }]],
          ['/b.yml', [{ service: 'b' }]],
        ]),
      );
      vi.spyOn(trigger, 'applyComposeFileMutationsByWritableFile')
        .mockResolvedValueOnce({ filePath: '/a.yml', originalText: 'orig' })
        .mockResolvedValueOnce(undefined);

      await expect(
        trigger.maybeApplyComposeFileMutations(['/a.yml', '/b.yml'], new Map(), '/a.yml, /b.yml', [
          { service: 'a' },
          { service: 'b' },
        ]),
      ).resolves.toEqual([{ filePath: '/a.yml', originalText: 'orig' }]);
    });
  });

  describe('restoreComposeFileMutations', () => {
    beforeEach(() => {
      vi.spyOn(trigger, 'withComposeFileLock').mockImplementation(async (file, operation) =>
        operation(file),
      );
      vi.spyOn(trigger, 'writeComposeFile').mockResolvedValue();
    });

    test('puts back the exact original text, newest snapshot first, without re-serialising it', async () => {
      const groupSpy = vi.spyOn(trigger, 'groupComposeUpdatesByWritableFile');
      await trigger.restoreComposeFileMutations(
        [
          { filePath: '/a.yml', originalText: 'services: [unclosed' },
          { filePath: '/b.yml', originalText: '# keep  my   comments\nservices:   {}\n' },
        ],
        { mappingsToPreserve: [] },
      );

      expect(trigger.writeComposeFile.mock.calls).toEqual([
        ['/b.yml', '# keep  my   comments\nservices:   {}\n'],
        ['/a.yml', 'services: [unclosed'],
      ]);
      expect(groupSpy).not.toHaveBeenCalled();
    });

    test('keeps the preserved service updates when restoring, grouped over the given chain', async () => {
      const groupSpy = vi
        .spyOn(trigger, 'groupComposeUpdatesByWritableFile')
        .mockResolvedValue(new Map([['/b.yml', [{ service: 'web', update: 'nginx:1.1.0' }]]]));
      const composeByFile = new Map();

      await trigger.restoreComposeFileMutations(
        [{ filePath: '/b.yml', originalText: 'services:\n  web:\n    image: nginx:1.0.0\n' }],
        {
          composeFileChain: ['/a.yml', '/b.yml'],
          composeByFile,
          mappingsToPreserve: [{ service: 'web' }],
        },
      );

      expect(groupSpy).toHaveBeenCalledWith(
        ['/a.yml', '/b.yml'],
        [{ service: 'web' }],
        composeByFile,
      );
      expect(trigger.writeComposeFile).toHaveBeenCalledWith(
        '/b.yml',
        'services:\n  web:\n    image: nginx:1.1.0\n',
      );
    });

    test('groups over the snapshot files when no chain is given', async () => {
      const groupSpy = vi
        .spyOn(trigger, 'groupComposeUpdatesByWritableFile')
        .mockResolvedValue(new Map());
      await trigger.restoreComposeFileMutations(
        [
          { filePath: '/a.yml', originalText: 'a' },
          { filePath: '/b.yml', originalText: 'b' },
        ],
        { mappingsToPreserve: [{ service: 'web' }] },
      );
      expect(groupSpy).toHaveBeenCalledWith(['/a.yml', '/b.yml'], [{ service: 'web' }], undefined);
    });

    test('keeps restoring after a failure and reports every failed file in restore order', async () => {
      trigger.writeComposeFile.mockImplementation(async (file) => {
        throw new Error(`boom ${file}`);
      });

      await expect(
        trigger.restoreComposeFileMutations([
          { filePath: '/a.yml', originalText: 'a' },
          { filePath: '/b.yml', originalText: 'b' },
        ]),
      ).rejects.toThrow(
        'Failed to restore compose file mutations (/b.yml: boom /b.yml; /a.yml: boom /a.yml)',
      );

      expect(trigger.writeComposeFile).toHaveBeenCalledTimes(2);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Failed to restore compose file /a.yml after failed runtime refresh (boom /a.yml). Manual intervention may be required.',
      );
    });

    test('resolves quietly when every restore succeeds', async () => {
      await expect(
        trigger.restoreComposeFileMutations([{ filePath: '/a.yml', originalText: 'a' }]),
      ).resolves.toBeUndefined();
      expect(mockLog.warn).not.toHaveBeenCalled();
    });
  });

  describe('compose caches', () => {
    test('invalidating a path drops both its cached object and its cached document', () => {
      trigger.setComposeCacheEntry(trigger._composeObjectCache, '/srv/c.yml', {
        mtimeMs: 1,
        compose: {},
      });
      trigger.setComposeCacheEntry(trigger._composeDocumentCache, '/srv/c.yml', {
        mtimeMs: 1,
        text: 'a',
        document: {},
      });
      trigger.setComposeCacheEntry(trigger._composeObjectCache, '/srv/other.yml', {
        mtimeMs: 1,
        compose: {},
      });

      trigger.invalidateComposeCaches('/srv/c.yml');

      expect(trigger._composeObjectCache.has('/srv/c.yml')).toBe(false);
      expect(trigger._composeDocumentCache.has('/srv/c.yml')).toBe(false);
      expect(trigger._composeObjectCache.has('/srv/other.yml')).toBe(true);
    });

    test('parses a compose file with the raised alias limit', async () => {
      vi.spyOn(trigger, 'getComposeFile').mockResolvedValue(Buffer.from(aliasHeavyCompose(150)));
      const compose = await trigger.getComposeFileAsObject('/opt/drydock/test/alias.yml');
      expect(compose.services.web.image).toBe('nginx:1.0.0');
    });
  });

  describe('backup', () => {
    test('logs the copy it is about to make and copies the file', async () => {
      await trigger.backup('/srv/c.yml', '/srv/c.yml.back');
      expect(mockLog.debug).toHaveBeenCalledWith('Backup /srv/c.yml as /srv/c.yml.back');
      expect(fs.copyFile).toHaveBeenCalledWith('/srv/c.yml', '/srv/c.yml.back');
    });
  });
});
