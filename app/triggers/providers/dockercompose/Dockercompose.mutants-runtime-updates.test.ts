import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
import { withContainerUpdateLocks } from '../../../updates/update-locks.js';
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

vi.mock('../../../updates/update-locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../updates/update-locks.js')>();
  return {
    ...actual,
    withContainerUpdateLocks: vi.fn(async (_keys, operation) => operation()),
  };
});

describe('Dockercompose mutation hardening: runtime updates and compose processing', () => {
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

  describe('runRuntimeUpdatesForComposeMappings', () => {
    const compose = { services: { web: { image: 'nginx:1.0.0' } } };
    const web1 = makeContainer({ name: 'web-1', id: 'c1' });
    const web2 = makeContainer({ name: 'web-2', id: 'c2' });
    let lifecycleContexts: any[];
    let lifecycleSpy;

    beforeEach(() => {
      lifecycleContexts = [];
      lifecycleSpy = vi
        .spyOn(trigger, 'runContainerUpdateLifecycle')
        .mockImplementation(async (_container, composeContext) => {
          lifecycleContexts.push(composeContext);
          composeContext.onRuntimeUpdateApplied?.();
          composeContext.onRuntimeUpdateApplied?.();
        });
    });

    const run = (mappings, extra: Record<string, any> = {}) => {
      const completed = extra.completed ?? [];
      return trigger
        .runRuntimeUpdatesForComposeMappings(
          '/x/c.yml',
          ['/x/c.yml'],
          compose,
          mappings,
          extra.runtimeContext,
          completed,
          extra.lifecycleAlreadyAcquired ?? false,
          extra.onSelfUpdateOperationId,
          extra.lifecycleClassifications,
          extra.preflight ?? new Map(),
          extra.hookConfigs ?? new Map(),
        )
        .then(() => completed);
    };

    test('records one completion per container however often the apply callback fires', async () => {
      const completed = await run([{ service: 'web', container: web1 }]);
      expect(completed).toEqual([{ service: 'web', containerName: 'web-1' }]);
    });

    test('records a completion without a container name when there is none', async () => {
      const completed = await run([{ service: 'web', container: { id: 'c9' } }]);
      expect(completed).toEqual([{ service: 'web' }]);
      expect(Object.keys(completed[0])).toEqual(['service']);
    });

    test('records a completion even when the lifecycle never reported an apply', async () => {
      lifecycleSpy.mockImplementation(async () => undefined);
      const completed = await run([{ service: 'web', container: web1 }]);
      expect(completed).toEqual([{ service: 'web', containerName: 'web-1' }]);
    });

    test('hands the lifecycle the access options and the classification handler for the current container only', async () => {
      const handler = vi.fn();
      const classifications = new Map<object, 'current' | 'peer' | 'indeterminate'>([
        [web1, 'current'],
        [web2, 'peer'],
      ]);
      await run(
        [
          { service: 'web', container: web1 },
          { service: 'web', container: web2 },
        ],
        {
          lifecycleClassifications: classifications,
          onSelfUpdateOperationId: handler,
          lifecycleAlreadyAcquired: true,
        },
      );
      expect(lifecycleSpy.mock.calls[0][2]).toEqual({
        lifecycleAlreadyAcquired: true,
        selfUpdateClassification: 'current',
        onSelfUpdateOperationId: handler,
      });
      expect(lifecycleSpy.mock.calls[1][2]).toEqual({
        lifecycleAlreadyAcquired: true,
        selfUpdateClassification: 'peer',
        onSelfUpdateOperationId: undefined,
      });
    });

    test('passes a preflighted hook configuration only to the container it was resolved for', async () => {
      const hookConfig = { pre: 'x' };
      await run(
        [
          { service: 'web', container: web1 },
          { service: 'web', container: web2 },
        ],
        { hookConfigs: new Map([[web1, hookConfig]]) },
      );
      expect(lifecycleContexts[0].hookConfig).toBe(hookConfig);
      expect('hookConfig' in lifecycleContexts[1]).toBe(false);
    });

    test('ignores a non-object caller runtime context', async () => {
      await run([{ service: 'web', container: web1 }], { runtimeContext: 'text' });
      expect(lifecycleContexts[0].runtimeContext).toBeUndefined();
    });

    describe('compose-file-once', () => {
      const preflight = () =>
        new Map([['web', { newImage: 'nginx:1.1.0', imageIdentity: 'nginx@sha256:abc' }]]);
      const mappings = () => [
        { service: 'web', container: web1 },
        { service: 'web', container: web2 },
      ];

      test('skips the pull and the second gate for every preflighted replica and reuses the identity', async () => {
        trigger.configuration.composeFileOnce = true;
        trigger.configuration.dryrun = false;

        await run(mappings(), { preflight: preflight() });

        expect(lifecycleContexts.map((ctx) => ctx.composeFileOnceApplied)).toEqual([false, true]);
        expect(lifecycleContexts.map((ctx) => ctx.skipPull)).toEqual([true, true]);
        expect(lifecycleContexts.map((ctx) => ctx.postPullGateCompleted)).toEqual([true, true]);
        expect(lifecycleContexts[0].runtimeContext).toMatchObject({
          newImage: 'nginx:1.1.0',
          imageIdentity: 'nginx@sha256:abc',
        });
      });

      test('publishes an image id a replica recovered back to the service context', async () => {
        trigger.configuration.composeFileOnce = true;
        trigger.configuration.dryrun = false;
        const byService = preflight();

        await run(mappings(), { preflight: byService });
        lifecycleContexts[0].runtimeContext.onPulledImageIdResolved('sha256:recovered');

        expect(byService.get('web')).toEqual({
          newImage: 'nginx:1.1.0',
          imageIdentity: 'nginx@sha256:abc',
          pulledImageId: 'sha256:recovered',
        });
      });

      test('fails closed to the ordinary gated path when the service was not preflighted', async () => {
        trigger.configuration.composeFileOnce = true;
        trigger.configuration.dryrun = false;

        await run(mappings(), { preflight: new Map() });

        expect(lifecycleContexts.map((ctx) => ctx.composeFileOnceApplied)).toEqual([false, false]);
        expect(lifecycleContexts.map((ctx) => ctx.skipPull)).toEqual([false, false]);
        expect(lifecycleContexts.map((ctx) => ctx.postPullGateCompleted)).toEqual([false, false]);
        expect(lifecycleContexts[0].runtimeContext).toBeUndefined();
      });

      test.each([
        ['the option is off', { composeFileOnce: false, dryrun: false }],
        ['the trigger is in dry-run', { composeFileOnce: true, dryrun: true }],
      ])('is not applied when %s', async (_name, configuration) => {
        Object.assign(trigger.configuration, configuration);

        await run(mappings(), { preflight: preflight() });

        expect(lifecycleContexts.map((ctx) => ctx.skipPull)).toEqual([false, false]);
        expect(lifecycleContexts.map((ctx) => ctx.composeFileOnceApplied)).toEqual([false, false]);
      });
    });
  });

  describe('applyComposeMutationsAndRuntimeUpdates', () => {
    const mappingsNeedingRuntimeUpdate = [
      { service: 'web', container: { id: 'c1', name: 'web-1' } },
    ];
    const mappingsNeedingComposeUpdate = [{ service: 'web' }];
    let spies;

    beforeEach(() => {
      spies = {
        hookPreflight: vi
          .spyOn(trigger, 'runComposeHookProvenancePreflight')
          .mockResolvedValue(new Map()),
        onceSpy: vi.spyOn(trigger, 'runComposeFileOncePreflight').mockResolvedValue(new Map()),
        mutate: vi
          .spyOn(trigger, 'maybeApplyComposeFileMutations')
          .mockResolvedValue([
            { filePath: '/x/c.yml', originalText: 'orig', updatedText: 'updated' },
          ]),
        runtime: vi.spyOn(trigger, 'runRuntimeUpdatesForComposeMappings').mockResolvedValue(),
        restore: vi.spyOn(trigger, 'restoreComposeFileMutations').mockResolvedValue(),
        correct: vi
          .spyOn(trigger, 'correctRolledBackOperationsAfterComposeRestoreFailure')
          .mockImplementation(() => undefined),
      };
    });

    const apply = (runtimeContext?, ...rest) =>
      trigger.applyComposeMutationsAndRuntimeUpdates(
        '/x/c.yml',
        ['/x/c.yml'],
        new Map(),
        '/x/c.yml',
        { services: {} },
        mappingsNeedingComposeUpdate,
        mappingsNeedingRuntimeUpdate,
        runtimeContext,
        ...rest,
      );

    test('defaults to a lifecycle that has not been acquired and returns true on success', async () => {
      await expect(apply({ operationIds: {} })).resolves.toBe(true);
      expect(spies.runtime.mock.calls[0][6]).toBe(false);
    });

    test.each([
      ['an object', { operationIds: { c1: 'op-1' } }, true],
      ['a string', 'text', false],
      ['null', null, false],
      ['undefined', undefined, false],
    ])(
      'treats %s as a runtime context for the hook preflight accordingly',
      async (_name, context, isObject) => {
        await apply(context);
        expect(spies.hookPreflight.mock.calls[0][1]).toBe(isObject ? context : undefined);
      },
    );

    test('runs the compose-file-once preflight only when that mode is on', async () => {
      await apply({});
      expect(spies.onceSpy).not.toHaveBeenCalled();

      trigger.configuration.composeFileOnce = true;
      trigger.configuration.dryrun = false;
      const versionMappings = [{ service: 'web' }];
      await apply({}, true, undefined, undefined, versionMappings);
      expect(spies.onceSpy).toHaveBeenCalledTimes(1);
      expect(spies.onceSpy.mock.calls[0][5]).toBe(versionMappings);
      expect(spies.runtime.mock.calls.at(-1)[9]).toBe(await spies.onceSpy.mock.results[0].value);
    });

    test('restores everything when the first runtime update fails with nothing applied', async () => {
      const runtimeError = new Error('recreate failed');
      spies.runtime.mockRejectedValue(runtimeError);

      await expect(apply({})).rejects.toBe(runtimeError);

      expect(spies.restore).toHaveBeenCalledTimes(1);
      expect(spies.restore.mock.calls[0]).toEqual([
        [{ filePath: '/x/c.yml', originalText: 'orig', updatedText: 'updated' }],
      ]);
      expect(mockLog.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('preserving completed'),
      );
    });

    test('keeps the completed services when a later runtime update fails and says which', async () => {
      const runtimeError = new Error('recreate failed');
      spies.runtime.mockImplementation(async (...args) => {
        args[5].push({ service: 'web', containerName: 'web-1' }, { service: 'db' });
        throw runtimeError;
      });
      const composeByFile = new Map();

      await expect(
        trigger.applyComposeMutationsAndRuntimeUpdates(
          '/x/c.yml',
          ['/x/c.yml'],
          composeByFile,
          '/x/c.yml',
          { services: {} },
          [{ service: 'web' }, { service: 'db' }, { service: 'cache' }],
          mappingsNeedingRuntimeUpdate,
          {},
        ),
      ).rejects.toBe(runtimeError);

      expect(spies.restore).toHaveBeenCalledWith(
        [{ filePath: '/x/c.yml', originalText: 'orig', updatedText: 'updated' }],
        {
          mappingsToPreserve: [{ service: 'web' }, { service: 'db' }],
        },
      );
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Restored compose file mutations for /x/c.yml after failed runtime refresh while preserving completed services (web-1, db). Manual intervention may be required.',
      );
    });

    describe('when the restore itself fails', () => {
      beforeEach(() => {
        spies.restore.mockRejectedValue(new Error('disk full'));
      });

      test('amends the runtime error with the restore failure and corrects the operations', async () => {
        const runtimeError = new Error('recreate failed');
        spies.runtime.mockRejectedValue(runtimeError);

        await expect(apply({ operationIds: {} })).rejects.toBe(runtimeError);

        expect(runtimeError.message).toBe(
          'recreate failed (compose file restore failed: disk full)',
        );
        expect(spies.correct).toHaveBeenCalledWith(
          mappingsNeedingRuntimeUpdate,
          { operationIds: {} },
          runtimeError,
        );
      });

      test('replaces a non-Error rejection, carrying the original and its rollback outcome', async () => {
        const rollbackOutcome = { status: 'rolled-back' };
        const rejection = { reason: 'odd', composeRollbackOutcome: rollbackOutcome };
        spies.runtime.mockRejectedValue(rejection);

        const failure = await apply({}).catch((error) => error);

        expect(failure).toBeInstanceOf(Error);
        expect(failure.message).toBe('unknown error (compose file restore failed: disk full)');
        expect(failure.cause).toBe(rejection);
        expect(failure.composeRollbackOutcome).toBe(rollbackOutcome);
      });

      test('does not invent a rollback outcome for a rejection that had none', async () => {
        spies.runtime.mockRejectedValue('plain text');

        const failure = await apply({}).catch((error) => error);

        expect(failure.message).toBe('plain text (compose file restore failed: disk full)');
        expect('composeRollbackOutcome' in failure).toBe(false);
      });

      test('also reports the restore failure after a partial success', async () => {
        const runtimeError = new Error('recreate failed');
        spies.runtime.mockImplementation(async (...args) => {
          args[5].push({ service: 'web' });
          throw runtimeError;
        });

        await expect(apply({})).rejects.toBe(runtimeError);

        expect(runtimeError.message).toBe(
          'recreate failed (compose file restore failed: disk full)',
        );
        expect(spies.correct).toHaveBeenCalledTimes(1);
        expect(mockLog.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('preserving completed'),
        );
      });
    });
  });

  describe('processComposeFile', () => {
    const compose = { services: { web: { image: 'nginx:1.0.0' } } };
    let applySpy;
    let classifySpy;
    let infrastructureSpy;

    const lockOptions = () => vi.mocked(withContainerUpdateLocks).mock.calls.at(-1)?.[2] as any;

    beforeEach(() => {
      vi.mocked(withContainerUpdateLocks).mockClear();
      vi.spyOn(trigger, 'loadComposeProcessingContext').mockResolvedValue({
        composeFileChain: ['/x/c.yml'],
        composeFileChainSummary: '/x/c.yml',
        composeByFile: new Map(),
        compose,
      });
      classifySpy = vi.spyOn(trigger, 'classifySelfUpdate').mockResolvedValue('peer');
      infrastructureSpy = vi.spyOn(trigger, 'isInfrastructureUpdate').mockReturnValue(false);
      applySpy = vi
        .spyOn(trigger, 'applyComposeMutationsAndRuntimeUpdates')
        .mockResolvedValue(true);
    });

    const web = (overrides = {}) =>
      makeContainer({ name: 'web', id: 'c1', updateAvailable: true, ...overrides });

    test('reports that nothing ran when no container belongs to the compose file', async () => {
      const stranger = makeContainer({ name: 'stranger', imageName: 'redis', tagValue: '7' });
      await expect(trigger.processComposeFile('/x/c.yml', [stranger])).resolves.toBe(false);
      expect(mockLog.warn).toHaveBeenCalledWith('No containers found in compose file /x/c.yml');
      expect(applySpy).not.toHaveBeenCalled();
    });

    test('reports that nothing ran when every container is already current', async () => {
      const current = makeContainer({ name: 'web', id: 'c1', remoteValue: '1.0.0' });
      await expect(trigger.processComposeFile('/x/c.yml', [current])).resolves.toBe(false);
      expect(mockLog.info).toHaveBeenCalledWith(
        'All containers in /x/c.yml are already up to date (checked: web)',
      );
      expect(applySpy).not.toHaveBeenCalled();
    });

    test('refuses an indeterminate Drydock container identity before touching anything', async () => {
      classifySpy.mockResolvedValue('indeterminate');
      await expect(trigger.processComposeFile('/x/c.yml', [web()])).rejects.toThrow(
        'Drydock container identity is indeterminate; refusing unsafe update',
      );
      expect(applySpy).not.toHaveBeenCalled();
    });

    test('hands the batch to the mutation pipeline with its dependencies, locked and in compose order', async () => {
      const container = web();
      await expect(
        trigger.processComposeFile('/x/c.yml', [container], ['/x/c.yml'], { operationIds: {} }),
      ).resolves.toBe(true);

      const args = applySpy.mock.calls[0];
      expect(args.slice(0, 5)).toEqual(['/x/c.yml', ['/x/c.yml'], new Map(), '/x/c.yml', compose]);
      expect(args[5].map((mapping) => mapping.service)).toEqual(['web']);
      expect(args[6].map((mapping) => mapping.service)).toEqual(['web']);
      expect(args[7]).toEqual({ operationIds: {} });
      expect(args[8]).toBe(true);
      expect(args[10].get(container)).toBe('peer');
      expect(args[11]).toEqual(args[6]);
      expect(vi.mocked(withContainerUpdateLocks).mock.calls[0][0]).toEqual(
        expect.arrayContaining(trigger.getUpdateLockKeys(container)),
      );
    });

    test.each([
      [
        'a peer without infrastructure involvement',
        'peer',
        false,
        { bypassGlobalCap: false, exclusive: false },
      ],
      [
        'the current Drydock container',
        'current',
        false,
        { bypassGlobalCap: true, exclusive: true },
      ],
      [
        'an infrastructure update on a peer',
        'peer',
        true,
        { bypassGlobalCap: true, exclusive: true },
      ],
      [
        'an infrastructure update on the current container',
        'current',
        true,
        { bypassGlobalCap: true, exclusive: true },
      ],
    ])('sets the lock options for %s', async (_name, classification, infrastructure, expected) => {
      classifySpy.mockResolvedValue(classification);
      infrastructureSpy.mockReturnValue(infrastructure);

      await trigger.processComposeFile('/x/c.yml', [web()]);

      expect(lockOptions()).toMatchObject(expected);
    });

    test('takes the exclusive lock when any one of several containers needs it', async () => {
      const other = makeContainer({
        name: 'web2',
        id: 'c2',
        imageName: 'redis',
        tagValue: '7.0.0',
        remoteValue: '7.1.0',
        updateAvailable: true,
      });
      const composeWithTwo = {
        services: { web: { image: 'nginx:1.0.0' }, cache: { image: 'redis:7.0.0' } },
      };
      trigger.loadComposeProcessingContext.mockResolvedValue({
        composeFileChain: ['/x/c.yml'],
        composeFileChainSummary: '/x/c.yml',
        composeByFile: new Map(),
        compose: composeWithTwo,
      });
      classifySpy.mockImplementation(async (container) =>
        container.name === 'web' ? 'current' : 'peer',
      );

      await trigger.processComposeFile('/x/c.yml', [web(), other]);

      expect(lockOptions()).toMatchObject({ bypassGlobalCap: true, exclusive: true });
    });

    describe('retaining the exclusive lock for a self update', () => {
      const runWithSelfUpdate = async (classification, reportedUpdate) => {
        classifySpy.mockResolvedValue(classification);
        applySpy.mockImplementation(async (...args) => {
          args[9]('op-self', reportedUpdate);
          return true;
        });
        await trigger.processComposeFile('/x/c.yml', [web()]);
        return lockOptions();
      };

      test('retains it, keyed by the self update operation, on success and on error', async () => {
        const options = await runWithSelfUpdate('current', true);
        expect(options.retainExclusiveOnResult(true)).toEqual({ operationId: 'op-self' });
        expect(options.retainExclusiveOnResult(false)).toBeUndefined();
        expect(options.retainExclusiveOnError()).toEqual({ operationId: 'op-self' });
      });

      test('retains nothing when the self update reported it did not update', async () => {
        const options = await runWithSelfUpdate('current', false);
        expect(options.retainExclusiveOnResult(true)).toBeUndefined();
        expect(options.retainExclusiveOnError()).toBeUndefined();
      });

      test('retains nothing for a peer even when an operation id was reported', async () => {
        const options = await runWithSelfUpdate('peer', true);
        expect(options.retainExclusiveOnResult(true)).toBeUndefined();
        expect(options.retainExclusiveOnError()).toBeUndefined();
      });

      test('retains nothing when no operation id was reported', async () => {
        classifySpy.mockResolvedValue('current');
        await trigger.processComposeFile('/x/c.yml', [web()]);
        const options = lockOptions();
        expect(options.retainExclusiveOnResult(true)).toBeUndefined();
        expect(options.retainExclusiveOnError()).toBeUndefined();
      });
    });
  });

  describe('resolveComposeServiceContext', () => {
    const labelled = (image = 'nginx') =>
      makeContainer({
        name: 'web',
        imageName: image,
        labels: { 'com.docker.compose.service': 'web' },
      });

    const stubFiles = (files, objectsByFile) => {
      vi.spyOn(trigger, 'resolveComposeFilesForContainer').mockResolvedValue(files);
      vi.spyOn(trigger, 'getComposeFileAsObject').mockImplementation(
        async (file) => objectsByFile[file],
      );
    };

    test('names every file when the service cannot be resolved', async () => {
      stubFiles(['/x/a.yml', '/x/b.yml'], {
        '/x/a.yml': { services: { other: { image: 'x:1' } } },
        '/x/b.yml': { services: {} },
      });
      await expect(trigger.resolveComposeServiceContext(labelled(), 'nginx:1.0.0')).rejects.toThrow(
        'Unable to resolve compose service for web from /x/a.yml, /x/b.yml',
      );
    });

    test('names every file when the compose image is an interpolated variable', async () => {
      stubFiles(['/x/a.yml', '/x/b.yml'], {
        '/x/a.yml': { services: { web: { image: '${REG}/nginx:1.0.0' } } },
        '/x/b.yml': { services: {} },
      });
      await expect(trigger.resolveComposeServiceContext(labelled(), 'nginx:1.0.0')).rejects.toThrow(
        'Compose service web in /x/a.yml, /x/b.yml sets its image through a variable (REG)',
      );
    });

    test('refuses a service that belongs to a different repository', async () => {
      stubFiles(['/x/a.yml', '/x/b.yml'], {
        '/x/a.yml': { services: { web: { image: 'nginx:1.0.0' } } },
        '/x/b.yml': { services: {} },
      });
      await expect(
        trigger.resolveComposeServiceContext(labelled('redis'), 'redis:7'),
      ).rejects.toThrow(
        'Compose service web in /x/a.yml, /x/b.yml declares image nginx:1.0.0 but container web runs redis:7',
      );
    });

    test('returns the writable file, the chain and the merged compose object', async () => {
      stubFiles(['/x/a.yml', '/x/b.yml'], {
        '/x/a.yml': { services: { web: { image: 'nginx:1.0.0' } } },
        '/x/b.yml': { services: { web: { ports: ['80:80'] } } },
      });
      await expect(
        trigger.resolveComposeServiceContext(labelled(), 'nginx:1.0.0'),
      ).resolves.toEqual({
        composeFile: '/x/b.yml',
        composeFiles: ['/x/a.yml', '/x/b.yml'],
        compose: { services: { web: { image: 'nginx:1.0.0', ports: ['80:80'] } } },
        service: 'web',
      });
    });

    test('rejects a container with no compose file at all', async () => {
      vi.spyOn(trigger, 'resolveComposeFilesForContainer').mockResolvedValue([]);
      await expect(trigger.resolveComposeServiceContext(labelled(), 'nginx:1.0.0')).rejects.toThrow(
        'No compose file configured for web',
      );
    });
  });

  describe('preview', () => {
    const container = makeContainer({
      name: 'web',
      labels: { 'com.docker.compose.service': 'web' },
    });
    const compose = { services: { web: { image: 'nginx:1.0.0' } } };

    const stubCompose = () => {
      vi.spyOn(trigger, 'resolveComposeFilesForContainer').mockResolvedValue(['/x/c.yml']);
      vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(compose);
    };

    test.each([[{ error: 'not eligible' }], [null], ['text'], [undefined]])(
      'returns the base preview %j untouched without reading compose files',
      async (basePreview) => {
        vi.spyOn(Docker.prototype, 'preview').mockResolvedValue(basePreview as never);
        const resolveSpy = vi.spyOn(trigger, 'resolveComposeServiceContext');
        await expect(trigger.preview(container)).resolves.toBe(basePreview);
        expect(resolveSpy).not.toHaveBeenCalled();
      },
    );

    test('adds the compose file, the mutation intent and the exact patch', async () => {
      vi.spyOn(Docker.prototype, 'preview').mockResolvedValue({ newImage: 'nginx:1.1.0' } as never);
      stubCompose();
      trigger.configuration.dryrun = false;

      await expect(trigger.preview(container)).resolves.toEqual({
        newImage: 'nginx:1.1.0',
        compose: {
          files: ['/x/c.yml'],
          paths: ['/x/c.yml'],
          service: 'web',
          mutation: { intent: 'update-compose-service-image', dryRun: false, willWrite: true },
          patch: {
            path: '/x/c.yml',
            format: 'unified',
            diff: [
              '--- /x/c.yml',
              '+++ /x/c.yml',
              '@@ compose service web image @@',
              '-  image: nginx:1.0.0',
              '+  image: nginx:1.1.0',
            ].join('\n'),
          },
        },
      });
    });

    test('flags a dry-run as one that will not write', async () => {
      vi.spyOn(Docker.prototype, 'preview').mockResolvedValue({ newImage: 'nginx:1.1.0' } as never);
      stubCompose();
      trigger.configuration.dryrun = true;
      const result = await trigger.preview(container);
      expect(result.compose.mutation).toEqual({
        intent: 'update-compose-service-image',
        dryRun: true,
        willWrite: false,
      });
    });

    test('writes no patch when the compose image already equals the target', async () => {
      vi.spyOn(Docker.prototype, 'preview').mockResolvedValue({ newImage: 'nginx:1.0.0' } as never);
      stubCompose();
      const sameImageContainer = makeContainer({
        name: 'web',
        remoteValue: '1.0.0',
        labels: { 'com.docker.compose.service': 'web' },
      });
      const result = await trigger.preview(sameImageContainer);
      expect(result.compose).not.toHaveProperty('patch');
    });
  });

  describe('recreateContainer', () => {
    const container = makeContainer({
      name: 'web',
      labels: { 'com.docker.compose.service': 'web' },
    });
    let refreshSpy;
    let mutateSpy;
    let restoreSpy;

    beforeEach(() => {
      vi.spyOn(trigger, 'resolveComposeServiceContext').mockResolvedValue({
        composeFile: '/x/c.yml',
        composeFiles: ['/x/c.yml'],
        service: 'web',
      });
      mutateSpy = vi.spyOn(trigger, 'mutateComposeFile');
      refreshSpy = vi
        .spyOn(trigger, 'refreshComposeServiceWithDockerApi')
        .mockResolvedValue(undefined);
      restoreSpy = vi.spyOn(trigger, 'restoreComposeFileMutations').mockResolvedValue();
    });

    test('rewrites the compose image, then recreates the stopped or running service from it', async () => {
      mutateSpy.mockResolvedValue({
        filePath: '/x/c.yml',
        originalText: 'orig',
        updatedText: 'updated',
      });

      await trigger.recreateContainer(
        mockDockerApi,
        { Config: { Image: 'nginx:1.0.0' }, State: { Running: true } },
        'nginx:0.9.0',
        container,
        mockLog,
      );

      expect(trigger.resolveComposeServiceContext).toHaveBeenCalledWith(container, 'nginx:1.0.0');
      expect(refreshSpy).toHaveBeenCalledWith('/x/c.yml', 'web', container, {
        shouldStart: true,
        skipPull: true,
        forceRecreate: true,
        restoring: true,
        runtimeContext: { newImage: 'nginx:0.9.0', preferredDigest: null },
      });
      expect(mutateSpy.mock.calls[0][2]).toMatchObject({
        composeFiles: ['/x/c.yml'],
        captureSnapshot: true,
      });
    });

    test('falls back to the registry image name when the spec has no image, and keeps a stopped service stopped', async () => {
      mutateSpy.mockResolvedValue(true);

      await trigger.recreateContainer(
        mockDockerApi,
        { State: { Running: false } },
        'nginx:0.9.0',
        container,
        mockLog,
      );

      expect(trigger.resolveComposeServiceContext).toHaveBeenCalledWith(container, 'nginx:1.0.0');
      expect(refreshSpy.mock.calls[0][3].shouldStart).toBe(false);
    });

    test('passes the whole chain only when there is more than one file', async () => {
      mutateSpy.mockResolvedValue(true);
      trigger.resolveComposeServiceContext.mockResolvedValue({
        composeFile: '/x/b.yml',
        composeFiles: ['/x/a.yml', '/x/b.yml'],
        service: 'web',
      });

      await trigger.recreateContainer(mockDockerApi, {}, 'nginx:0.9.0', container, mockLog);
      expect(refreshSpy.mock.calls[0][3].composeFiles).toEqual(['/x/a.yml', '/x/b.yml']);

      trigger.resolveComposeServiceContext.mockResolvedValue({
        composeFile: '/x/a.yml',
        composeFiles: ['/x/a.yml'],
        service: 'web',
      });
      await trigger.recreateContainer(mockDockerApi, {}, 'nginx:0.9.0', container, mockLog);
      expect('composeFiles' in refreshSpy.mock.calls[1][3]).toBe(false);
    });

    test.each([
      [{ filePath: '/x/c.yml', originalText: 'orig', updatedText: 'updated' }, 1],
      [{ filePath: '/x/c.yml', originalText: 5 }, 0],
      [{ filePath: 5, originalText: 'orig', updatedText: 'updated' }, 0],
      [true, 0],
      [null, 0],
    ])(
      'restores with the snapshot only when the write produced a usable one (%j)',
      async (mutationResult, snapshotCount) => {
        mutateSpy.mockResolvedValue(mutationResult);
        refreshSpy.mockRejectedValue(new Error('refresh failed'));

        await expect(
          trigger.recreateContainer(mockDockerApi, {}, 'nginx:0.9.0', container, mockLog),
        ).rejects.toThrow('refresh failed');

        expect(restoreSpy.mock.calls[0][0]).toHaveLength(snapshotCount);
      },
    );

    test('marks the error as a failed rollback when the compose file could not be restored', async () => {
      mutateSpy.mockResolvedValue(true);
      const refreshError: any = new Error('refresh failed');
      refreshSpy.mockRejectedValue(refreshError);
      restoreSpy.mockRejectedValue(new Error('disk full'));

      await expect(
        trigger.recreateContainer(mockDockerApi, {}, 'nginx:0.9.0', container, mockLog),
      ).rejects.toBe(refreshError);

      expect(refreshError.composeRollbackOutcome).toEqual({
        status: 'rollback-failed',
        phase: 'rollback-failed',
        rollbackReason: 'compose_runtime_refresh_failed',
        lastError: 'refresh failed (compose file restore failed: disk full)',
      });
    });
  });
});
