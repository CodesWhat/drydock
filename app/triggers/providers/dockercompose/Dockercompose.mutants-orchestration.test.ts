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

describe('Dockercompose mutation hardening: batch entry points and update orchestration', () => {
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

  describe('caller runtime context at the trigger boundary', () => {
    const labelledContainer = {
      name: 'app1',
      watcher: 'local',
      labels: { 'dd.compose.file': '/opt/drydock/test/a.yml' },
    };
    let processSpy;

    beforeEach(() => {
      processSpy = vi.spyOn(trigger, 'processComposeFile').mockResolvedValue(false);
    });

    test('hands over no fourth argument when the caller supplied no context', async () => {
      await trigger.triggerBatch([labelledContainer]);
      expect(processSpy).toHaveBeenCalledWith('/opt/drydock/test/a.yml', [labelledContainer]);
    });

    test.each([
      ['imageIdentity', 'sha256:forged'],
      ['securityGateUnboundWarn', true],
      ['securityGateUnboundReason', 'forged'],
      ['securityGateUnboundWarnRecorded', true],
    ])('strips a caller supplied %s and keeps the rest', async (key, value) => {
      const callerContext = { [key]: value, operationIds: { c1: 'op-1' }, other: 1 };
      await trigger.triggerBatch([labelledContainer], callerContext);

      const handedOver = processSpy.mock.calls[0][3];
      expect(handedOver).toEqual({ operationIds: { c1: 'op-1' }, other: 1 });
      expect(Object.keys(handedOver)).not.toContain(key);
      expect(callerContext).toHaveProperty(key, value);
    });

    test('strips all four internal keys at once', async () => {
      await trigger.triggerBatch([labelledContainer], {
        imageIdentity: 'sha256:forged',
        securityGateUnboundWarn: true,
        securityGateUnboundReason: 'forged',
        securityGateUnboundWarnRecorded: true,
      });
      expect(processSpy.mock.calls[0][3]).toEqual({});
    });

    test('passes a context without internal keys through by reference', async () => {
      const callerContext = { operationIds: { c1: 'op-1' } };
      await trigger.triggerBatch([labelledContainer], callerContext);
      expect(processSpy.mock.calls[0][3]).toBe(callerContext);
    });

    test.each([[null], ['text'], [42], [true]])(
      'passes the non-object context %j through untouched',
      async (callerContext) => {
        await trigger.triggerBatch([labelledContainer], callerContext);
        expect(processSpy).toHaveBeenCalledTimes(1);
        expect(processSpy.mock.calls[0][3]).toBe(callerContext);
      },
    );

    test('trigger() forwards a context and reads the operation id from it', async () => {
      trigger.configuration.dryrun = false;
      vi.spyOn(updateOperationStore, 'isOperationCancelRequested').mockReturnValue(true);
      const container = { ...labelledContainer, updateAvailable: true, id: 'c1' };

      await expect(
        trigger.trigger(container, { operationIds: { c1: 'op-1' }, imageIdentity: 'sha256:x' }),
      ).resolves.toBeUndefined();

      expect(updateOperationStore.isOperationCancelRequested).toHaveBeenCalledWith('op-1');
    });
  });

  describe('grouping containers by compose file', () => {
    const localDockerApi = { modem: { socketPath: '/var/run/docker.sock' }, getContainer: vi.fn() };
    const remoteDockerApi = { modem: { socketPath: '' }, getContainer: vi.fn() };

    test('only a container on the local docker socket is eligible', () => {
      const watcherSpy = vi.spyOn(trigger, 'getWatcher');
      watcherSpy.mockReturnValue({ dockerApi: localDockerApi });
      expect(trigger.isContainerEligibleForComposeFileGrouping({ name: 'web' })).toBe(true);
      expect(mockLog.warn).not.toHaveBeenCalled();

      watcherSpy.mockReturnValue({ dockerApi: remoteDockerApi });
      expect(trigger.isContainerEligibleForComposeFileGrouping({ name: 'web' })).toBe(false);
      expect(mockLog.warn).toHaveBeenLastCalledWith(
        'Cannot update container web because not running on local host',
      );

      watcherSpy.mockReturnValue({});
      expect(trigger.isContainerEligibleForComposeFileGrouping({ name: 'web' })).toBe(false);
    });

    test('never resolves compose files for an ineligible container', async () => {
      vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: remoteDockerApi });
      const resolveSpy = vi.spyOn(trigger, 'resolveComposeFilesForGrouping');
      await expect(
        trigger.resolveAndGroupContainersByComposeFile([{ name: 'web' }], null),
      ).resolves.toEqual(new Map());
      expect(resolveSpy).not.toHaveBeenCalled();
    });

    test('names every file when a container does not match the configured file', async () => {
      vi.spyOn(trigger, 'resolveComposeFilesForContainer').mockResolvedValue([
        '/x/a.yml',
        '/x/b.yml',
      ]);
      await expect(
        trigger.resolveComposeFilesForGrouping({ name: 'web' }, '/x/cfg.yml'),
      ).resolves.toBeNull();
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Skip container web because compose files /x/a.yml, /x/b.yml do not match configured file /x/cfg.yml',
      );
    });

    test('returns the container compose files when they include the configured file', async () => {
      vi.spyOn(trigger, 'resolveComposeFilesForContainer').mockResolvedValue([
        '/x/a.yml',
        '/x/cfg.yml',
      ]);
      await expect(
        trigger.resolveComposeFilesForGrouping({ name: 'web' }, '/x/cfg.yml'),
      ).resolves.toEqual(['/x/a.yml', '/x/cfg.yml']);
    });

    test('reuses a cached access verdict, including a cached failure reason', async () => {
      const cache = new Map<string, string | null>([
        ['/x/missing.yml', 'does not exist'],
        ['/x/ok.yml', null],
      ]);
      await expect(trigger.getComposeFileAccessError('/x/missing.yml', cache)).resolves.toBe(
        'does not exist',
      );
      await expect(trigger.getComposeFileAccessError('/x/ok.yml', cache)).resolves.toBeNull();
      expect(fs.access).not.toHaveBeenCalled();
    });

    test('probes an unseen file once and caches the verdict', async () => {
      fs.access.mockRejectedValueOnce(Object.assign(new Error('nope'), { code: 'EACCES' }));
      const cache = new Map<string, string | null>();
      const reason = await trigger.getComposeFileAccessError('/x/locked.yml', cache);
      expect(reason).toContain('permission denied (');
      expect(cache.get('/x/locked.yml')).toBe(reason);
      await trigger.getComposeFileAccessError('/x/locked.yml', cache);
      expect(fs.access).toHaveBeenCalledTimes(1);
    });

    test('keeps compose file chains that concatenate to the same text in separate groups', () => {
      const groups = new Map();
      const first = { name: 'a' };
      const second = { name: 'b' };
      const third = { name: 'c' };
      trigger.addContainerToComposeFileGroup(groups, ['/x/ab', '/y'], first);
      trigger.addContainerToComposeFileGroup(groups, ['/x/a', 'b/y'], second);
      trigger.addContainerToComposeFileGroup(groups, ['/x/ab', '/y'], third);

      expect(groups.size).toBe(2);
      expect([...groups.values()].map((group) => group.containers)).toEqual([
        [first, third],
        [second],
      ]);
    });

    test('warns about a missing compose file and leaves the container out', async () => {
      vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: localDockerApi });
      trigger.configuration.file = '/opt/drydock/test/compose.yml';
      fs.access.mockRejectedValue(new Error('gone'));
      await expect(
        trigger.resolveAndGroupContainersByComposeFile(
          [{ name: 'web', labels: {} }],
          '/opt/drydock/test/compose.yml',
        ),
      ).resolves.toEqual(new Map());
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Compose file /opt/drydock/test/compose.yml for container web does not exist',
      );
    });
  });

  describe('runtime context assembly', () => {
    const composeContext = (overrides = {}) => ({
      composeFile: '/x/c.yml',
      service: 'web',
      ...overrides,
    });

    test('copies only the defined runtime fields', () => {
      const context = {
        dockerApi: { id: 'api' },
        auth: { username: 'u' },
        newImage: 'nginx:1.1.0',
        imageIdentity: 'sha256:abc',
        operationId: 'op-1',
        registry: { id: 'reg' },
        ignored: true,
      };
      expect(trigger.buildComposeRuntimeContext(context, composeContext())).toEqual({
        dockerApi: context.dockerApi,
        auth: context.auth,
        newImage: 'nginx:1.1.0',
        imageIdentity: 'sha256:abc',
        operationId: 'op-1',
        registry: context.registry,
      });
    });

    test('leaves out fields the context does not define, even when the context is missing', () => {
      expect(Object.keys(trigger.buildComposeRuntimeContext(undefined, composeContext()))).toEqual(
        [],
      );
      expect(
        Object.keys(
          trigger.buildComposeRuntimeContext(
            { dockerApi: undefined, newImage: 'x:1' },
            composeContext(),
          ),
        ),
      ).toEqual(['newImage']);
    });

    test('lets the preflight runtime context override the lifecycle context', () => {
      expect(
        trigger.buildComposeRuntimeContext(
          { newImage: 'from-lifecycle:1', auth: 'a' },
          composeContext({ runtimeContext: { newImage: 'from-preflight:2' } }),
        ),
      ).toEqual({ newImage: 'from-preflight:2', auth: 'a' });
    });
  });

  describe('performContainerUpdate', () => {
    const container = makeContainer({ name: 'web', id: 'c1' });
    const baseComposeContext = () => ({
      composeFile: '/x/c.yml',
      service: 'web',
      serviceDefinition: { image: 'nginx:1.0.0' },
      onRuntimeUpdateApplied: vi.fn(),
    });

    beforeEach(() => {
      vi.spyOn(trigger, 'updateContainerWithCompose').mockResolvedValue();
      vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue();
    });

    test('applies the update, records it and runs the post start hooks when not in dry-run', async () => {
      trigger.configuration.dryrun = false;
      const composeCtx = baseComposeContext();

      await expect(
        trigger.performContainerUpdate({ newImage: 'nginx:1.1.0' }, container, mockLog, composeCtx),
      ).resolves.toBe(true);

      expect(trigger.updateContainerWithCompose).toHaveBeenCalledWith(
        '/x/c.yml',
        'web',
        container,
        { runtimeContext: { newImage: 'nginx:1.1.0' } },
      );
      expect(composeCtx.onRuntimeUpdateApplied).toHaveBeenCalledTimes(1);
      expect(trigger.runServicePostStartHooks).toHaveBeenCalledWith(container, 'web', {
        image: 'nginx:1.0.0',
      });
    });

    test('records nothing as applied in dry-run and reports no runtime update', async () => {
      trigger.configuration.dryrun = true;
      const composeCtx = baseComposeContext();

      await expect(
        trigger.performContainerUpdate({ newImage: 'nginx:1.1.0' }, container, mockLog, composeCtx),
      ).resolves.toBe(false);

      expect(composeCtx.onRuntimeUpdateApplied).not.toHaveBeenCalled();
      expect(trigger.runServicePostStartHooks).toHaveBeenCalledTimes(1);
    });

    test('refuses to run without a compose context', async () => {
      await expect(
        trigger.performContainerUpdate({}, container, mockLog, undefined),
      ).rejects.toThrow('Missing compose context for container web');
    });

    test('only mentions the reused identity for a compose-file-once replica', async () => {
      const composeCtx = baseComposeContext();
      await trigger.maybeRunPerServiceComposeRefresh(composeCtx, container, {});
      expect(mockLog.info).not.toHaveBeenCalledWith(
        expect.stringContaining('reusing the identity'),
      );

      await trigger.maybeRunPerServiceComposeRefresh(
        { ...composeCtx, composeFileOnceApplied: true },
        container,
        { skipPull: true },
      );
      expect(mockLog.child).toHaveBeenCalledWith({ container: 'web' });
      expect(mockLog.info).toHaveBeenCalledWith(
        'Recreate web for compose-file-once service web reusing the identity already bound and gated for /x/c.yml',
      );
      expect(trigger.updateContainerWithCompose).toHaveBeenLastCalledWith(
        '/x/c.yml',
        'web',
        container,
        { skipPull: true },
      );
    });

    describe('operation details', () => {
      const run = (context, runtimeContext) =>
        trigger.recordComposeOperationDetails(container, context, runtimeContext);

      test.each(['queued', 'in-progress'])('stamps a %s operation', (status) => {
        vi.spyOn(updateOperationStore, 'getOperationById').mockReturnValue({ status } as never);
        const updateSpy = vi
          .spyOn(updateOperationStore, 'updateOperation')
          .mockReturnValue(undefined as never);

        run({ newImage: 'nginx:1.1.0' }, { operationId: 'op-1' });

        expect(updateSpy).toHaveBeenCalledWith(
          'op-1',
          expect.objectContaining({ triggerName: 'dockercompose.test' }),
        );
      });

      test.each(['succeeded', 'failed', 'rolled-back', undefined])(
        'leaves a %s operation alone',
        (status) => {
          vi.spyOn(updateOperationStore, 'getOperationById').mockReturnValue(
            status ? ({ status } as never) : undefined,
          );
          const updateSpy = vi.spyOn(updateOperationStore, 'updateOperation');
          run({ newImage: 'nginx:1.1.0' }, { operationId: 'op-1' });
          expect(updateSpy).not.toHaveBeenCalled();
        },
      );

      test('does not look an operation up without an id or without a target image', () => {
        const getSpy = vi.spyOn(updateOperationStore, 'getOperationById');
        run({ newImage: 'nginx:1.1.0' }, {});
        run({ newImage: 42 }, { operationId: 'op-1' });
        run({}, { operationId: 'op-1' });
        run(undefined, { operationId: 'op-1' });
        expect(getSpy).not.toHaveBeenCalled();
      });
    });

    describe('buildPerformContainerUpdateOptions', () => {
      const composeCtx = (overrides = {}) => ({
        composeFile: '/x/c.yml',
        service: 'web',
        ...overrides,
      });

      test('omits every option that has nothing to say', () => {
        expect(
          Object.keys(trigger.buildPerformContainerUpdateOptions(composeCtx(), {}, undefined)),
        ).toEqual([]);
        expect(
          Object.keys(
            trigger.buildPerformContainerUpdateOptions(
              composeCtx({ composeFiles: ['/x/c.yml'] }),
              { dockerApi: undefined },
              undefined,
            ),
          ),
        ).toEqual([]);
      });

      test('passes a multi-file chain, skipPull, a defined runtime context and the hook through', () => {
        const hook = vi.fn();
        const options = trigger.buildPerformContainerUpdateOptions(
          composeCtx({ composeFiles: ['/x/a.yml', '/x/b.yml'], skipPull: true }),
          { newImage: 'x:1' },
          hook,
        );
        expect(options).toEqual({
          composeFiles: ['/x/a.yml', '/x/b.yml'],
          skipPull: true,
          runtimeContext: { newImage: 'x:1' },
          postPullHook: hook,
        });
        expect(options.postPullHook).toBe(hook);
      });

      test('wraps the hook so it does not gate a second time after the preflight gate', async () => {
        const hook = vi.fn().mockResolvedValue(undefined);
        const options = trigger.buildPerformContainerUpdateOptions(
          composeCtx({ postPullGateCompleted: true }),
          {},
          hook,
        );
        expect(options.postPullHook).not.toBe(hook);
        await options.postPullHook('op-1', 'sha256:abc', { other: true });
        expect(hook).toHaveBeenCalledWith('op-1', 'sha256:abc', {
          other: true,
          skipSecurityGate: true,
        });
      });
    });

    test('skips prune and backup in dry-run and says so', async () => {
      trigger.configuration.dryrun = true;
      await trigger.runPreUpdateHook(container, { hookPre: 'echo before' }, mockLog);
      await trigger.runPreRuntimeUpdateLifecycle({}, container, mockLog, {});
      expect(mockLog.info).toHaveBeenCalledWith(
        'Skip pre-update hook, backup and prune because dry-run mode is enabled',
      );
    });
  });

  describe('compose-file-once preflight', () => {
    const makeMapping = (service, name, id, remoteValue = '1.1.0') => ({
      service,
      container: makeContainer({ name, id, remoteValue }),
    });

    const stubPreflightCollaborators = () => {
      const registry = getState().registry.hub;
      const spies = {
        getWatcher: vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: mockDockerApi }),
        resolveRegistryManager: vi
          .spyOn(trigger, 'resolveRegistryManager')
          .mockReturnValue(registry),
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
      return { registry, spies };
    };

    test('refuses a service whose replicas want different images, naming both', () => {
      stubPreflightCollaborators();
      expect(() =>
        trigger.resolveComposeFileOnceServiceTarget('web', [
          makeMapping('web', 'web-1', 'c1', '1.1.0'),
          makeMapping('web', 'web-2', 'c2', '1.2.0'),
        ]),
      ).toThrow(
        'Compose service web resolves to different update targets for its containers (web-1 wants nginx:1.1.0, web-2 wants nginx:1.2.0); align their tag filters or disable compose-file-once mode',
      );
    });

    test('pulls, binds and verifies once per service, from the first replica', async () => {
      const { registry, spies } = stubPreflightCollaborators();
      const first = makeMapping('web', 'web-1', 'c1');
      const second = makeMapping('web', 'web-2', 'c2');

      const byService = await trigger.buildComposeFileOnceRuntimeContextByService([first, second]);

      expect(spies.pullImage).toHaveBeenCalledTimes(1);
      expect(spies.getWatcher).toHaveBeenCalledWith(first.container);
      expect(mockLog.child).toHaveBeenCalledWith({ container: 'web-1' });
      expect(spies.resolveRegistryManager).toHaveBeenCalledWith(
        first.container,
        expect.anything(),
        { allowAnonymousFallback: true },
      );
      expect(spies.verifyPulledImageCompatibility).toHaveBeenCalledWith(
        mockDockerApi,
        'nginx@sha256:abc',
        expect.anything(),
      );
      expect(byService.get('web')).toEqual({
        dockerApi: mockDockerApi,
        registry,
        auth: { auth: 1 },
        newImage: 'nginx:1.1.0',
        imageIdentity: 'nginx@sha256:abc',
      });
    });

    test('verifies the tag and carries the local image id when no digest could be bound', async () => {
      const { spies } = stubPreflightCollaborators();
      spies.capturePulledImageIdentity.mockResolvedValue({
        localImageId: 'sha256:local',
        reason: 'no-repo-digest',
      });

      const byService = await trigger.buildComposeFileOnceRuntimeContextByService([
        makeMapping('web', 'web-1', 'c1'),
      ]);

      expect(spies.verifyPulledImageCompatibility).toHaveBeenCalledWith(
        mockDockerApi,
        'nginx:1.1.0',
        expect.anything(),
      );
      expect(byService.get('web')).toMatchObject({
        pulledImageId: 'sha256:local',
        securityGateUnboundReason: 'no-repo-digest',
      });
      expect(byService.get('web')).not.toHaveProperty('imageIdentity');
    });

    test('judges a service against every replica, not only those needing an update', async () => {
      stubPreflightCollaborators();
      const needing = makeMapping('web', 'web-1', 'c1', '1.1.0');
      const current = makeMapping('web', 'web-2', 'c2', '1.2.0');
      let thrown;
      try {
        await trigger.buildComposeFileOnceRuntimeContextByService([needing], [needing, current]);
      } catch (error) {
        thrown = error;
      }
      expect(thrown?.message).toContain('resolves to different update targets');
    });

    describe('post pull gate', () => {
      const stubGate = (runtimeContext) => {
        const container = makeContainer({ name: 'web', id: 'c1' });
        const spies = {
          createTriggerContext: vi
            .spyOn(trigger, 'createTriggerContext')
            .mockResolvedValue({ newImage: 'nginx:1.1.0' }),
          getPostPullIdentityBindingPolicy: vi
            .spyOn(trigger, 'getPostPullIdentityBindingPolicy')
            .mockResolvedValue('optional'),
          handleMissingPulledImageIdentity: vi
            .spyOn(trigger, 'handleMissingPulledImageIdentity')
            .mockReturnValue({ unboundWarn: true, reason: 'why' }),
          recordUnboundSecurityWarning: vi
            .spyOn(trigger, 'recordUnboundSecurityWarning')
            .mockImplementation(() => undefined),
          verifySignaturePreUpdate: vi
            .spyOn(trigger, 'verifySignaturePreUpdate')
            .mockResolvedValue(),
          scanAndGatePostPull: vi.spyOn(trigger, 'scanAndGatePostPull').mockResolvedValue(),
        };
        const composeContext = { composeFile: '/x/c.yml', service: 'web', runtimeContext };
        return { container, spies, composeContext };
      };

      test('tolerates a lifecycle context without a runtime context', async () => {
        const { container, spies, composeContext } = stubGate(undefined);
        await expect(
          trigger.runComposeFileOncePostPullGate(container, composeContext),
        ).resolves.toBe(false);
        expect(mockLog.child).toHaveBeenCalledWith({ container: 'web' });
        expect(spies.getPostPullIdentityBindingPolicy).not.toHaveBeenCalled();
        expect(spies.verifySignaturePreUpdate).toHaveBeenCalledTimes(1);
      });

      test('judges an unbound image against this container own policy and reports the recorded warning', async () => {
        const { container, spies, composeContext } = stubGate({
          securityGateUnboundReason: 'no-repo-digest',
        });
        await expect(
          trigger.runComposeFileOncePostPullGate(container, composeContext),
        ).resolves.toBe(true);
        expect(spies.handleMissingPulledImageIdentity).toHaveBeenCalledWith(
          container,
          'optional',
          'no-repo-digest',
        );
        expect(spies.recordUnboundSecurityWarning).toHaveBeenCalledWith(container, 'why');
        expect(spies.scanAndGatePostPull).not.toHaveBeenCalled();
      });

      test('keeps gating when the container policy does not warn about the unbound image', async () => {
        const { container, spies, composeContext } = stubGate({ securityGateUnboundReason: 'x' });
        spies.handleMissingPulledImageIdentity.mockReturnValue({ unboundWarn: false });
        await expect(
          trigger.runComposeFileOncePostPullGate(container, composeContext),
        ).resolves.toBe(false);
        expect(spies.recordUnboundSecurityWarning).not.toHaveBeenCalled();
        expect(spies.scanAndGatePostPull).toHaveBeenCalledTimes(1);
      });

      test('does not consult the binding policy when there is no unbound reason or the image is bound', async () => {
        const noReason = stubGate({});
        await trigger.runComposeFileOncePostPullGate(noReason.container, noReason.composeContext);
        expect(noReason.spies.getPostPullIdentityBindingPolicy).not.toHaveBeenCalled();

        const bound = stubGate({
          imageIdentity: 'nginx@sha256:abc',
          securityGateUnboundReason: 'stale',
        });
        await trigger.runComposeFileOncePostPullGate(bound.container, bound.composeContext);
        expect(bound.spies.getPostPullIdentityBindingPolicy).not.toHaveBeenCalled();
        expect(bound.spies.verifySignaturePreUpdate).toHaveBeenCalledWith(
          { newImage: 'nginx@sha256:abc' },
          bound.container,
          expect.anything(),
        );
      });
    });

    describe('runComposeFileOncePreflight', () => {
      test('marks the service when the gate recorded the unbound warning, and only then', async () => {
        const mapping = makeMapping('web', 'web-1', 'c1');
        vi.spyOn(trigger, 'buildComposeFileOnceRuntimeContextByService').mockResolvedValue(
          new Map([['web', { newImage: 'nginx:1.1.0' }]]),
        );
        const gateSpy = vi
          .spyOn(trigger, 'runComposeFileOncePostPullGate')
          .mockResolvedValue(false);

        let byService = await trigger.runComposeFileOncePreflight(
          '/x/c.yml',
          ['/x/c.yml'],
          { services: { web: {} } },
          [mapping],
          undefined,
        );
        expect(byService.get('web')).toEqual({ newImage: 'nginx:1.1.0' });

        gateSpy.mockResolvedValue(true);
        byService = await trigger.runComposeFileOncePreflight(
          '/x/c.yml',
          ['/x/c.yml'],
          { services: { web: {} } },
          [mapping],
          undefined,
        );
        expect(byService.get('web')).toEqual({
          newImage: 'nginx:1.1.0',
          securityGateUnboundWarnRecorded: true,
        });
      });
    });
  });

  describe('terminalizing a failed preflight', () => {
    const mappings = () => [
      { service: 'web', container: { id: 'c1', name: 'web-1' } },
      { service: 'web', container: { id: 'c2', name: 'web-2' } },
      { service: 'db', container: { id: 'c3', name: 'db-1' } },
    ];
    const runtimeContext = { operationIds: { c1: 'op-1', c2: 'op-2', c3: 'op-3' } };

    let terminalSpy;
    beforeEach(() => {
      vi.spyOn(updateOperationStore, 'getOperationById').mockReturnValue({
        status: 'in-progress',
      } as never);
      terminalSpy = vi
        .spyOn(updateOperationStore, 'markOperationTerminal')
        .mockReturnValue(undefined as never);
    });

    const capturePreflightFailure = async (failingContainerId) => {
      // Reach the real error tagging through the hook provenance preflight.
      vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: mockDockerApi });
      vi.spyOn(trigger, 'buildHookConfig').mockImplementation(async (container) => {
        if (container.id === failingContainerId) {
          throw new Error('hook provenance failed');
        }
        return {};
      });
      terminalSpy.mockClear();
      await expect(
        trigger.runComposeHookProvenancePreflight(mappings(), runtimeContext),
      ).rejects.toThrow('hook provenance failed');
    };

    test('fails the service that threw and skips the others, naming the blocking operation', async () => {
      await capturePreflightFailure('c2');

      const byOperation = Object.fromEntries(terminalSpy.mock.calls);
      expect(byOperation['op-2']).toMatchObject({
        status: 'failed',
        phase: 'failed',
        lastError: 'hook provenance failed',
      });
      expect(byOperation['op-1']).toMatchObject({ status: 'failed' });
      expect(byOperation['op-3']).toMatchObject({
        status: 'skipped-dependency',
        phase: 'skipped-dependency',
        skippedDependencyReason: 'upstream-failed',
        blockingContainerId: 'c2',
        blockingOperationId: 'op-2',
      });
    });

    test('names the failing replica, not its sibling, as the blocking operation', async () => {
      await capturePreflightFailure('c1');

      const byOperation = Object.fromEntries(terminalSpy.mock.calls);
      expect(byOperation['op-1']).toMatchObject({ status: 'failed' });
      expect(byOperation['op-3']).toMatchObject({
        status: 'skipped-dependency',
        blockingContainerId: 'c1',
        blockingOperationId: 'op-1',
      });
    });

    test.each([[null], [new Error('plain failure')], ['plain string']])(
      'fails every mapping when the error %j carries no attribution',
      (error) => {
        trigger.terminalizeComposeFileOncePreflightOperations(mappings(), runtimeContext, error);
        expect(terminalSpy.mock.calls.map(([id, outcome]) => [id, outcome.status])).toEqual([
          ['op-1', 'failed'],
          ['op-2', 'failed'],
          ['op-3', 'failed'],
        ]);
      },
    );

    test('files an operation the store does not hold under its id and skips a finished one', () => {
      const getSpy = vi.spyOn(updateOperationStore, 'getOperationById');
      getSpy.mockReturnValueOnce(undefined).mockReturnValueOnce({ status: 'succeeded' } as never);
      const insertSpy = vi
        .spyOn(updateOperationStore, 'insertOperation')
        .mockReturnValue({ id: 'op-1' } as never);
      trigger.terminalizeComposeFileOncePreflightOperations(mappings(), runtimeContext, null);
      expect(insertSpy).toHaveBeenCalledTimes(1);
      expect(insertSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'op-1' }));
      expect(terminalSpy.mock.calls.map(([id]) => id)).toEqual(['op-1', 'op-3']);
    });

    test('inserts an operation row for a mapping that has no requested operation', () => {
      const insertSpy = vi
        .spyOn(updateOperationStore, 'insertOperation')
        .mockReturnValue({ id: 'op-new' } as never);
      trigger.terminalizeComposeFileOncePreflightOperations(
        [{ service: 'web', container: { id: 'c9', name: 'web-9' } }],
        undefined,
        new Error('boom'),
      );
      expect(insertSpy).toHaveBeenCalledWith(
        expect.objectContaining({ containerName: 'web-9', containerId: 'c9' }),
      );
      expect(terminalSpy).toHaveBeenCalledWith(
        'op-new',
        expect.objectContaining({ status: 'failed', lastError: 'boom' }),
      );
    });
  });

  describe('correcting rolled-back operations after a restore failure', () => {
    const rollbackRow = (overrides = {}) => ({
      status: 'rolled-back',
      kind: 'update',
      containerId: 'c1',
      rollbackReason: 'compose_runtime_refresh_failed',
      batchId: 'batch-1',
      queuePosition: 2,
      queueTotal: 5,
      ...overrides,
    });
    let reopenSpy;
    let terminalSpy;

    beforeEach(() => {
      reopenSpy = vi
        .spyOn(updateOperationStore, 'reopenTerminalOperation')
        .mockReturnValue(undefined as never);
      terminalSpy = vi
        .spyOn(updateOperationStore, 'markOperationTerminal')
        .mockReturnValue(undefined as never);
    });

    const correct = (
      mappings,
      rows,
      runtimeContext = { operationIds: { c1: 'op-1', c2: 'op-1' } },
    ) => {
      vi.spyOn(updateOperationStore, 'getOperationById').mockImplementation(
        (id) => rows[id as string],
      );
      trigger.correctRolledBackOperationsAfterComposeRestoreFailure(
        mappings,
        runtimeContext,
        new Error('restore failed'),
      );
    };

    test('reopens the batch fields and records a failed rollback once per operation', () => {
      correct(
        [
          { service: 'web', container: { id: 'c1' } },
          { service: 'web', container: { id: 'c1' } },
        ],
        { 'op-1': rollbackRow() },
      );
      expect(reopenSpy).toHaveBeenCalledTimes(1);
      expect(reopenSpy).toHaveBeenCalledWith('op-1', {
        status: 'in-progress',
        phase: 'rollback-started',
        batchId: 'batch-1',
        queuePosition: 2,
        queueTotal: 5,
      });
      expect(terminalSpy).toHaveBeenCalledWith('op-1', {
        status: 'failed',
        phase: 'rollback-failed',
        rollbackReason: 'compose_runtime_refresh_failed',
        lastError: 'restore failed',
      });
    });

    test.each([
      ['a self-update row', rollbackRow({ kind: 'self-update' })],
      ['a row for another container', rollbackRow({ containerId: 'other' })],
      ['a row with another rollback reason', rollbackRow({ rollbackReason: 'something_else' })],
      ['a row that is not rolled back', rollbackRow({ status: 'failed' })],
      ['a missing row', undefined],
    ])('leaves %s alone', (_name, row) => {
      correct([{ service: 'web', container: { id: 'c1' } }], { 'op-1': row });
      expect(reopenSpy).not.toHaveBeenCalled();
    });

    test('ignores a container without a string id and a mapping without an operation id', () => {
      const getSpy = vi.spyOn(updateOperationStore, 'getOperationById');
      correct(
        [
          { service: 'web', container: { id: 7 } },
          { service: 'db', container: { id: 'unmapped' } },
        ],
        { 'op-1': rollbackRow({ containerId: undefined }) },
        { operationIds: { 7: 'op-1' } },
      );
      expect(reopenSpy).not.toHaveBeenCalled();
      expect(getSpy).toHaveBeenCalledTimes(1);
    });
  });
});
