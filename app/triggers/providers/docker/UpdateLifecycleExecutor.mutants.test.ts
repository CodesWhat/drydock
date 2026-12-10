import { describe, expect, test, vi } from 'vitest';

import UpdateLifecycleExecutor from './UpdateLifecycleExecutor.js';

type Overrides = Record<string, unknown>;

function createContainer() {
  return { id: 'container-id', name: 'web', watcher: 'local', identityKey: '::local::web' };
}

function createHarness(
  overrides: Overrides = {},
  options: { logger?: unknown; setOperationPhase?: unknown; omitSetPhase?: boolean } = {},
) {
  const warn = vi.fn();
  const childLogger = { info: vi.fn(), warn, debug: vi.fn() };
  const rootLogger = { child: vi.fn(() => childLogger) };
  const baseContext = { dockerApi: { api: true }, registry: { id: 'reg' } };
  const deps = {
    getContainerFullName: vi.fn((container: { name: string }) => `docker.local_${container.name}`),
    createTriggerContext: vi.fn().mockResolvedValue(baseContext),
    maybeScanAndGateUpdate: vi.fn().mockResolvedValue(undefined),
    verifySignaturePreUpdate: vi.fn().mockResolvedValue(undefined),
    scanAndGatePostPull: vi.fn().mockResolvedValue(undefined),
    buildHookConfig: vi.fn(() => ({ hookPre: 'pre' })),
    recordHookConfigurationAudit: vi.fn(),
    runPreUpdateHook: vi.fn().mockResolvedValue(undefined),
    isSelfUpdate: vi.fn(() => false),
    isInfrastructureUpdate: vi.fn(() => false),
    prepareSelfUpdateOperation: vi.fn().mockResolvedValue('self-op'),
    maybeNotifySelfUpdate: vi.fn().mockResolvedValue(undefined),
    pullAndBindSpecialUpdateImage: vi.fn().mockResolvedValue({}),
    executeSelfUpdate: vi.fn().mockResolvedValue(true),
    markSelfUpdateOperationFailed: vi.fn().mockResolvedValue(undefined),
    markSelfUpdateOperationSkipped: vi.fn().mockResolvedValue(undefined),
    runPreRuntimeUpdateLifecycle: vi.fn().mockResolvedValue(undefined),
    performContainerUpdate: vi.fn().mockResolvedValue(true),
    runPostUpdateHook: vi.fn().mockResolvedValue(undefined),
    cleanupOldImages: vi.fn().mockResolvedValue(undefined),
    getRollbackConfig: vi.fn(() => ({ autoRollback: true })),
    maybeStartAutoRollbackMonitor: vi.fn().mockResolvedValue(undefined),
    emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
    emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
    pruneOldBackups: vi.fn(),
    getBackupCount: vi.fn(() => 3),
    ...overrides,
  };

  const runtimeUpdate: Record<string, unknown> = {
    runPreRuntimeUpdateLifecycle: deps.runPreRuntimeUpdateLifecycle,
    performContainerUpdate: deps.performContainerUpdate,
  };
  if (!options.omitSetPhase) {
    runtimeUpdate.setOperationPhase = options.setOperationPhase;
  }

  const executor = new UpdateLifecycleExecutor({
    logger: {
      getLogger: (options.logger !== undefined ? () => options.logger : () => rootLogger) as never,
    },
    context: {
      getContainerFullName: deps.getContainerFullName,
      createTriggerContext: deps.createTriggerContext,
    },
    security: {
      maybeScanAndGateUpdate: deps.maybeScanAndGateUpdate,
      verifySignaturePreUpdate: deps.verifySignaturePreUpdate,
      scanAndGatePostPull: deps.scanAndGatePostPull,
    },
    hooks: {
      buildHookConfig: deps.buildHookConfig,
      recordHookConfigurationAudit: deps.recordHookConfigurationAudit,
      runPreUpdateHook: deps.runPreUpdateHook,
      runPostUpdateHook: deps.runPostUpdateHook,
    },
    selfUpdate: {
      isSelfUpdate: deps.isSelfUpdate,
      isInfrastructureUpdate: deps.isInfrastructureUpdate,
      prepareSelfUpdateOperation: deps.prepareSelfUpdateOperation,
      maybeNotifySelfUpdate: deps.maybeNotifySelfUpdate,
      pullAndBindSpecialUpdateImage: deps.pullAndBindSpecialUpdateImage,
      executeSelfUpdate: deps.executeSelfUpdate,
      markSelfUpdateOperationFailed: deps.markSelfUpdateOperationFailed,
      markSelfUpdateOperationSkipped: deps.markSelfUpdateOperationSkipped,
    },
    runtimeUpdate: runtimeUpdate as never,
    postUpdate: {
      cleanupOldImages: deps.cleanupOldImages,
      getRollbackConfig: deps.getRollbackConfig,
      maybeStartAutoRollbackMonitor: deps.maybeStartAutoRollbackMonitor,
      pruneOldBackups: deps.pruneOldBackups,
      getBackupCount: deps.getBackupCount,
    },
    telemetry: {
      emitContainerUpdateApplied: deps.emitContainerUpdateApplied,
      emitContainerUpdateFailed: deps.emitContainerUpdateFailed,
    },
  } as never);

  return { executor, rootLogger, childLogger, warn, baseContext, ...deps };
}

describe('UpdateLifecycleExecutor mutation guards', () => {
  describe('constructor', () => {
    test('names the component and the missing dependency', () => {
      expect(
        () =>
          new UpdateLifecycleExecutor({
            context: {},
            security: {},
            hooks: {},
            selfUpdate: {},
            runtimeUpdate: {},
            postUpdate: {},
            telemetry: {},
          } as never),
      ).toThrow('UpdateLifecycleExecutor requires dependency "context.getContainerFullName"');
    });

    test('works without a logger group and without optional post-update helpers', async () => {
      const h = createHarness();
      const executor = new UpdateLifecycleExecutor({
        context: {
          getContainerFullName: h.getContainerFullName,
          createTriggerContext: h.createTriggerContext,
        },
        security: {
          maybeScanAndGateUpdate: h.maybeScanAndGateUpdate,
          verifySignaturePreUpdate: h.verifySignaturePreUpdate,
          scanAndGatePostPull: h.scanAndGatePostPull,
        },
        hooks: {
          buildHookConfig: h.buildHookConfig,
          recordHookConfigurationAudit: h.recordHookConfigurationAudit,
          runPreUpdateHook: h.runPreUpdateHook,
          runPostUpdateHook: h.runPostUpdateHook,
        },
        selfUpdate: {
          isSelfUpdate: h.isSelfUpdate,
          isInfrastructureUpdate: h.isInfrastructureUpdate,
          prepareSelfUpdateOperation: h.prepareSelfUpdateOperation,
          maybeNotifySelfUpdate: h.maybeNotifySelfUpdate,
          pullAndBindSpecialUpdateImage: h.pullAndBindSpecialUpdateImage,
          executeSelfUpdate: h.executeSelfUpdate,
          markSelfUpdateOperationFailed: h.markSelfUpdateOperationFailed,
          markSelfUpdateOperationSkipped: h.markSelfUpdateOperationSkipped,
        },
        runtimeUpdate: {
          runPreRuntimeUpdateLifecycle: h.runPreRuntimeUpdateLifecycle,
          performContainerUpdate: h.performContainerUpdate,
        },
        postUpdate: {
          cleanupOldImages: h.cleanupOldImages,
          getRollbackConfig: h.getRollbackConfig,
          maybeStartAutoRollbackMonitor: h.maybeStartAutoRollbackMonitor,
        },
        telemetry: {
          emitContainerUpdateApplied: h.emitContainerUpdateApplied,
          emitContainerUpdateFailed: h.emitContainerUpdateFailed,
        },
      } as never);

      await expect(executor.run(createContainer() as never)).resolves.toBeUndefined();
      expect(h.createTriggerContext).toHaveBeenCalledWith(expect.anything(), {}, undefined);
    });
  });

  describe('logger resolution', () => {
    test('derives the container logger from the root logger with the full container name', async () => {
      const h = createHarness();
      const container = createContainer();
      await h.executor.run(container as never);

      expect(h.rootLogger.child).toHaveBeenCalledWith({ container: 'docker.local_web' });
      expect(h.createTriggerContext).toHaveBeenCalledWith(container, h.childLogger, undefined);
    });

    test('uses an empty logger when there is no root logger', async () => {
      const h = createHarness({}, { logger: null });
      await h.executor.run(createContainer() as never);
      expect(h.createTriggerContext.mock.calls[0][1]).toStrictEqual({});
    });

    test('uses an empty logger when the root logger has no child factory', async () => {
      const h = createHarness({}, { logger: {} });
      await h.executor.run(createContainer() as never);
      expect(h.createTriggerContext.mock.calls[0][1]).toStrictEqual({});
    });
  });

  describe('self-update path', () => {
    function selfUpdateHarness(overrides: Overrides = {}, options = {}) {
      return createHarness({ isSelfUpdate: vi.fn(() => true), ...overrides }, options);
    }

    test('reports a completed self-update without marking it skipped', async () => {
      const h = selfUpdateHarness();
      await expect(h.executor.run(createContainer() as never)).resolves.toStrictEqual({
        updated: true,
        operationId: 'self-op',
      });
      expect(h.markSelfUpdateOperationSkipped).not.toHaveBeenCalled();
      expect(h.markSelfUpdateOperationFailed).not.toHaveBeenCalled();
    });

    test('marks a skipped self-update with the dry-run reason', async () => {
      const h = selfUpdateHarness({ executeSelfUpdate: vi.fn().mockResolvedValue(false) });
      await expect(h.executor.run(createContainer() as never)).resolves.toStrictEqual({
        updated: false,
        operationId: 'self-op',
      });
      expect(h.markSelfUpdateOperationSkipped).toHaveBeenCalledWith(
        'self-op',
        'Self-update transition skipped because dry-run mode is enabled',
      );
    });

    test('logs the error message when marking a skip fails', async () => {
      const h = selfUpdateHarness({
        executeSelfUpdate: vi.fn().mockResolvedValue(false),
        markSelfUpdateOperationSkipped: vi.fn().mockRejectedValue(new Error('db down')),
      });
      await h.executor.run(createContainer() as never);
      expect(h.warn).toHaveBeenCalledWith(
        'Failed to mark self-update operation self-op as skipped: db down',
      );
    });

    test('logs a non-error rejection when marking a skip fails', async () => {
      const h = selfUpdateHarness({
        executeSelfUpdate: vi.fn().mockResolvedValue(false),
        markSelfUpdateOperationSkipped: vi.fn().mockRejectedValue(null),
      });
      await h.executor.run(createContainer() as never);
      expect(h.warn).toHaveBeenCalledWith(
        'Failed to mark self-update operation self-op as skipped: null',
      );
    });

    test('does not throw when marking a skip fails and the logger has no warn', async () => {
      const h = selfUpdateHarness(
        {
          executeSelfUpdate: vi.fn().mockResolvedValue(false),
          markSelfUpdateOperationSkipped: vi.fn().mockRejectedValue(new Error('db down')),
        },
        { logger: { child: () => ({}) } },
      );
      await expect(h.executor.run(createContainer() as never)).resolves.toStrictEqual({
        updated: false,
        operationId: 'self-op',
      });
    });

    test('marks the operation failed with the error message and rethrows', async () => {
      const failure = new Error('transition exploded');
      const h = selfUpdateHarness({ executeSelfUpdate: vi.fn().mockRejectedValue(failure) });
      await expect(h.executor.run(createContainer() as never)).rejects.toBe(failure);
      expect(h.markSelfUpdateOperationFailed).toHaveBeenCalledWith(
        'self-op',
        'transition exploded',
      );
    });

    test('stringifies a non-error failure for the failed mark', async () => {
      const h = selfUpdateHarness({ executeSelfUpdate: vi.fn().mockRejectedValue(null) });
      await expect(h.executor.run(createContainer() as never)).rejects.toBeNull();
      expect(h.markSelfUpdateOperationFailed).toHaveBeenCalledWith('self-op', 'null');
    });

    test('logs when marking the operation failed also fails', async () => {
      const h = selfUpdateHarness({
        executeSelfUpdate: vi.fn().mockRejectedValue(new Error('boom')),
        markSelfUpdateOperationFailed: vi.fn().mockRejectedValue(new Error('mark broke')),
      });
      await expect(h.executor.run(createContainer() as never)).rejects.toThrow('boom');
      expect(h.warn).toHaveBeenCalledWith(
        'Failed to mark self-update operation self-op as failed: mark broke',
      );
    });

    test('logs a non-error rejection from the failed mark', async () => {
      const h = selfUpdateHarness({
        executeSelfUpdate: vi.fn().mockRejectedValue(new Error('boom')),
        markSelfUpdateOperationFailed: vi.fn().mockRejectedValue(undefined),
      });
      await expect(h.executor.run(createContainer() as never)).rejects.toThrow('boom');
      expect(h.warn).toHaveBeenCalledWith(
        'Failed to mark self-update operation self-op as failed: undefined',
      );
    });

    test('still rethrows when the failed mark fails and the logger has no warn', async () => {
      const h = selfUpdateHarness(
        {
          executeSelfUpdate: vi.fn().mockRejectedValue(new Error('boom')),
          markSelfUpdateOperationFailed: vi.fn().mockRejectedValue(new Error('mark broke')),
        },
        { logger: { child: () => ({}) } },
      );
      await expect(h.executor.run(createContainer() as never)).rejects.toThrow('boom');
    });

    test('emits the failure event for a requested operation because the self-update path owns it', async () => {
      const h = selfUpdateHarness({
        executeSelfUpdate: vi.fn().mockRejectedValue(new Error('boom')),
      });
      await expect(
        h.executor.run(createContainer() as never, { operationId: 'requested-op' }),
      ).rejects.toThrow('boom');
      expect(h.emitContainerUpdateFailed).toHaveBeenCalledTimes(1);
      expect(h.emitContainerUpdateFailed).toHaveBeenCalledWith(
        expect.objectContaining({ containerName: 'docker.local_web', error: 'boom' }),
      );
    });
  });

  describe('failure handling', () => {
    test('does not emit a failure event for a requested operation outside the self-update path', async () => {
      const h = createHarness({
        performContainerUpdate: vi.fn().mockRejectedValue(new Error('pull failed')),
      });
      await expect(
        h.executor.run(createContainer() as never, { operationId: 'requested-op' }),
      ).rejects.toThrow('pull failed');
      expect(h.emitContainerUpdateFailed).not.toHaveBeenCalled();
    });

    test('emits a failure event with the message when no operation was requested', async () => {
      const h = createHarness({
        performContainerUpdate: vi.fn().mockRejectedValue(new Error('pull failed')),
      });
      await expect(h.executor.run(createContainer() as never)).rejects.toThrow('pull failed');
      expect(h.emitContainerUpdateFailed).toHaveBeenCalledWith({
        containerName: 'docker.local_web',
        error: 'pull failed',
        container: expect.objectContaining({ name: 'web' }),
      });
      expect(h.pruneOldBackups).toHaveBeenCalledWith(expect.anything(), 3);
    });

    test('stringifies a non-error failure', async () => {
      const h = createHarness({ performContainerUpdate: vi.fn().mockRejectedValue(null) });
      await expect(h.executor.run(createContainer() as never)).rejects.toBeNull();
      expect(h.emitContainerUpdateFailed).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'null' }),
      );
    });

    test('logs a prune failure with the container name and still rethrows the original error', async () => {
      const h = createHarness({
        performContainerUpdate: vi.fn().mockRejectedValue(new Error('pull failed')),
        pruneOldBackups: vi.fn(() => {
          throw new Error('disk full');
        }),
      });
      await expect(h.executor.run(createContainer() as never)).rejects.toThrow('pull failed');
      expect(h.warn).toHaveBeenCalledWith(
        'Failed to prune old backups after update failure for web: disk full',
      );
    });

    test('stringifies a non-error prune failure', async () => {
      const h = createHarness({
        performContainerUpdate: vi.fn().mockRejectedValue(new Error('pull failed')),
        pruneOldBackups: vi.fn(() => {
          throw null;
        }),
      });
      await expect(h.executor.run(createContainer() as never)).rejects.toThrow('pull failed');
      expect(h.warn).toHaveBeenCalledWith(
        'Failed to prune old backups after update failure for web: null',
      );
    });

    test('rethrows the original error when a prune failure cannot be logged', async () => {
      const h = createHarness(
        {
          performContainerUpdate: vi.fn().mockRejectedValue(new Error('pull failed')),
          pruneOldBackups: vi.fn(() => {
            throw new Error('disk full');
          }),
        },
        { logger: { child: () => ({}) } },
      );
      await expect(h.executor.run(createContainer() as never)).rejects.toThrow('pull failed');
    });
  });

  describe('post-pull hook', () => {
    function hookHarness(overrides: Overrides = {}, options = {}) {
      let hook: ((...args: unknown[]) => Promise<void>) | undefined;
      const h = createHarness(
        {
          performContainerUpdate: vi.fn(async (...args: unknown[]) => {
            hook = args[4] as typeof hook;
            return true;
          }),
          ...overrides,
        },
        options,
      );
      return { ...h, getHook: () => hook as NonNullable<typeof hook> };
    }

    test('skips the security gate when the caller says so', async () => {
      const h = hookHarness({
        performContainerUpdate: vi.fn(async (...args: unknown[]) => {
          await (args[4] as (...a: unknown[]) => Promise<void>)('op-1', undefined, {
            skipSecurityGate: true,
          });
          return true;
        }),
      });
      await h.executor.run(createContainer() as never);
      expect(h.scanAndGatePostPull).not.toHaveBeenCalled();
    });

    test('runs the security gate with a pinned image identity and forwards phase changes', async () => {
      const setOperationPhase = vi.fn();
      const h = hookHarness({}, { setOperationPhase });
      await h.executor.run(createContainer() as never);
      await h.getHook()('op-1', 'sha256:pinned');

      expect(h.scanAndGatePostPull).toHaveBeenCalledTimes(1);
      const [gateContext, , , gateOptions] = h.scanAndGatePostPull.mock.calls[0];
      expect(gateContext).toStrictEqual({ ...h.baseContext, newImage: 'sha256:pinned' });
      gateOptions.setPhase('scanning');
      expect(setOperationPhase).toHaveBeenCalledWith('op-1', 'scanning');
    });

    test('does not verify the signature a second time in the hook when it already ran before the update', async () => {
      const h = hookHarness();
      await h.executor.run(createContainer() as never);
      expect(h.verifySignaturePreUpdate).toHaveBeenCalledTimes(1);
      await h.getHook()('op-1', 'sha256:pinned');
      expect(h.verifySignaturePreUpdate).toHaveBeenCalledTimes(1);
    });

    test('verifies the signature from the hook, before the gate, when verification is deferred', async () => {
      const order: string[] = [];
      const h = hookHarness({
        createTriggerContext: vi
          .fn()
          .mockResolvedValue({ dockerApi: {}, registry: {}, deferSignatureVerification: true }),
        verifySignaturePreUpdate: vi.fn(async () => {
          order.push('verify');
        }),
        scanAndGatePostPull: vi.fn(async () => {
          order.push('gate');
        }),
      });
      await h.executor.run(createContainer() as never);
      expect(h.verifySignaturePreUpdate).not.toHaveBeenCalled();
      await h.getHook()('op-1', 'sha256:pinned');
      expect(order).toStrictEqual(['verify', 'gate']);
      expect(h.verifySignaturePreUpdate.mock.calls[0][0]).toMatchObject({
        newImage: 'sha256:pinned',
      });
    });

    test('keeps the original context when no image identity is bound', async () => {
      const h = hookHarness();
      await h.executor.run(createContainer() as never);
      await h.getHook()('op-1');
      expect(h.scanAndGatePostPull.mock.calls[0][0]).toBe(h.baseContext);
    });

    test('tolerates a runtime update without setOperationPhase', async () => {
      const h = hookHarness({}, { omitSetPhase: true });
      await h.executor.run(createContainer() as never);
      await h.getHook()('op-1');
      const gateOptions = h.scanAndGatePostPull.mock.calls[0][3];
      expect(() => gateOptions.setPhase('sbom-generating')).not.toThrow();
    });

    test('does not repeat the pre-update lifecycle from the hook when it already ran', async () => {
      const h = hookHarness();
      await h.executor.run(createContainer() as never);
      await h.getHook()('op-1');
      expect(h.runPreUpdateHook).toHaveBeenCalledTimes(1);
      expect(h.runPreRuntimeUpdateLifecycle).toHaveBeenCalledTimes(1);
    });

    test('runs the deferred pre-update lifecycle from the hook, after the gate', async () => {
      const order: string[] = [];
      const h = hookHarness({
        runPreUpdateHook: vi.fn(async () => {
          order.push('pre-hook');
        }),
        runPreRuntimeUpdateLifecycle: vi.fn(async () => {
          order.push('lifecycle');
        }),
        scanAndGatePostPull: vi.fn(async () => {
          order.push('gate');
        }),
        createTriggerContext: vi
          .fn()
          .mockResolvedValue({ dockerApi: {}, registry: {}, deferPreRuntimeUpdateLifecycle: true }),
        performContainerUpdate: vi.fn(async (...args: unknown[]) => {
          await (args[4] as (...a: unknown[]) => Promise<void>)('op-1');
          return true;
        }),
      });
      await h.executor.run(createContainer() as never);
      expect(order).toStrictEqual(['gate', 'pre-hook', 'lifecycle']);
    });

    test('fails an update whose deferred lifecycle never invoked the post-pull hook', async () => {
      const h = hookHarness({
        createTriggerContext: vi
          .fn()
          .mockResolvedValue({ dockerApi: {}, registry: {}, deferPreRuntimeUpdateLifecycle: true }),
        performContainerUpdate: vi.fn().mockResolvedValue(true),
      });
      await expect(h.executor.run(createContainer() as never)).rejects.toThrow(
        'Update of docker.local_web deferred its security gate and pre-update hook, but the runtime update never invoked the post-pull hook',
      );
    });

    test('does not demand the hook when the lifecycle was not deferred', async () => {
      const h = hookHarness({ performContainerUpdate: vi.fn().mockResolvedValue(true) });
      await expect(h.executor.run(createContainer() as never)).resolves.toBeUndefined();
    });
  });
});
