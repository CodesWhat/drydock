import { describe, expect, test, vi } from 'vitest';

import UpdateLifecycleExecutor from './UpdateLifecycleExecutor.js';

function createContainer(overrides = {}) {
  return {
    id: 'container-id',
    name: 'web',
    watcher: 'local',
    identityKey: '::local::web',
    image: {
      name: 'ghcr.io/acme/web',
      tag: { value: '1.0.0' },
    },
    ...overrides,
  };
}

function createContext(overrides = {}) {
  return {
    dockerApi: { api: true },
    registry: { id: 'reg' },
    ...overrides,
  };
}

function createHarness(overrides = {}) {
  const rootLogger = {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })),
  };
  const deps = {
    getContainerFullName: vi.fn((container) => `docker.local_${container.name}`),
    createTriggerContext: vi.fn().mockResolvedValue(createContext()),
    maybeScanAndGateUpdate: vi.fn().mockResolvedValue(undefined),
    verifySignaturePreUpdate: vi.fn().mockResolvedValue(undefined),
    scanAndGatePostPull: vi.fn().mockResolvedValue(undefined),
    buildHookConfig: vi.fn(() => ({ hookPre: 'pre', hookPost: 'post' })),
    recordHookConfigurationAudit: vi.fn(),
    runPreUpdateHook: vi.fn().mockResolvedValue(undefined),
    isSelfUpdate: vi.fn(() => false),
    isInfrastructureUpdate: vi.fn(() => false),
    prepareSelfUpdateOperation: vi.fn().mockResolvedValue('prepared-self-update-op-id'),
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

  const executor = new UpdateLifecycleExecutor({
    logger: {
      getLogger: () => rootLogger,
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
    runtimeUpdate: {
      runPreRuntimeUpdateLifecycle: deps.runPreRuntimeUpdateLifecycle,
      performContainerUpdate: deps.performContainerUpdate,
    },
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
  });

  return {
    executor,
    rootLogger,
    ...deps,
  };
}

describe('UpdateLifecycleExecutor', () => {
  test('constructor accepts grouped service facades', async () => {
    const emitContainerUpdateApplied = vi.fn().mockResolvedValue(undefined);
    const executor = new UpdateLifecycleExecutor({
      logger: {
        getLogger: () => ({
          child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })),
        }),
      },
      context: {
        getContainerFullName: vi.fn(() => 'name'),
        createTriggerContext: vi.fn().mockResolvedValue(createContext()),
      },
      security: {
        maybeScanAndGateUpdate: vi.fn().mockResolvedValue(undefined),
        verifySignaturePreUpdate: vi.fn().mockResolvedValue(undefined),
        scanAndGatePostPull: vi.fn().mockResolvedValue(undefined),
      },
      hooks: {
        buildHookConfig: vi.fn(() => ({})),
        recordHookConfigurationAudit: vi.fn(),
        runPreUpdateHook: vi.fn().mockResolvedValue(undefined),
        runPostUpdateHook: vi.fn().mockResolvedValue(undefined),
      },
      selfUpdate: {
        isSelfUpdate: vi.fn(() => false),
        isInfrastructureUpdate: vi.fn(() => false),
        prepareSelfUpdateOperation: vi.fn().mockResolvedValue('prepared-self-update-op-id'),
        maybeNotifySelfUpdate: vi.fn().mockResolvedValue(undefined),
        pullAndBindSpecialUpdateImage: vi.fn(),
        executeSelfUpdate: vi.fn().mockResolvedValue(true),
        markSelfUpdateOperationFailed: vi.fn().mockResolvedValue(undefined),
        markSelfUpdateOperationSkipped: vi.fn().mockResolvedValue(undefined),
      },
      runtimeUpdate: {
        runPreRuntimeUpdateLifecycle: vi.fn().mockResolvedValue(undefined),
        performContainerUpdate: vi.fn().mockResolvedValue(true),
      },
      postUpdate: {
        cleanupOldImages: vi.fn().mockResolvedValue(undefined),
        getRollbackConfig: vi.fn(() => ({})),
        maybeStartAutoRollbackMonitor: vi.fn().mockResolvedValue(undefined),
      },
      telemetry: {
        emitContainerUpdateApplied,
        emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
      },
    });

    await expect(executor.run(createContainer())).resolves.toBeUndefined();
    expect(emitContainerUpdateApplied).toHaveBeenCalledWith({
      containerName: 'name',
      container: expect.objectContaining({
        id: 'container-id',
        name: 'web',
      }),
    });
  });

  test('constructor provides logger fallback when omitted', () => {
    const executor = new UpdateLifecycleExecutor({
      context: {
        getContainerFullName: vi.fn(() => 'name'),
        createTriggerContext: vi.fn().mockResolvedValue(undefined),
      },
      security: {
        maybeScanAndGateUpdate: vi.fn(),
        verifySignaturePreUpdate: vi.fn(),
        scanAndGatePostPull: vi.fn(),
      },
      hooks: {
        buildHookConfig: vi.fn(() => ({})),
        recordHookConfigurationAudit: vi.fn(),
        runPreUpdateHook: vi.fn(),
        runPostUpdateHook: vi.fn(),
      },
      selfUpdate: {
        isSelfUpdate: vi.fn(() => false),
        isInfrastructureUpdate: vi.fn(() => false),
        prepareSelfUpdateOperation: vi.fn(),
        maybeNotifySelfUpdate: vi.fn(),
        pullAndBindSpecialUpdateImage: vi.fn(),
        executeSelfUpdate: vi.fn(),
        markSelfUpdateOperationFailed: vi.fn(),
        markSelfUpdateOperationSkipped: vi.fn(),
      },
      runtimeUpdate: {
        runPreRuntimeUpdateLifecycle: vi.fn(),
        performContainerUpdate: vi.fn(),
      },
      postUpdate: {
        cleanupOldImages: vi.fn(),
        getRollbackConfig: vi.fn(() => ({})),
        maybeStartAutoRollbackMonitor: vi.fn(),
      },
      telemetry: {
        emitContainerUpdateApplied: vi.fn(),
        emitContainerUpdateFailed: vi.fn(),
      },
    });

    expect(executor.logger.getLogger()).toBeUndefined();
  });

  test('run should tolerate missing logger child factory', async () => {
    const emitContainerUpdateApplied = vi.fn().mockResolvedValue(undefined);
    const executor = new UpdateLifecycleExecutor({
      context: {
        getContainerFullName: vi.fn(() => 'name'),
        createTriggerContext: vi.fn().mockResolvedValue(createContext()),
      },
      security: {
        maybeScanAndGateUpdate: vi.fn().mockResolvedValue(undefined),
        verifySignaturePreUpdate: vi.fn().mockResolvedValue(undefined),
        scanAndGatePostPull: vi.fn().mockResolvedValue(undefined),
      },
      hooks: {
        buildHookConfig: vi.fn(() => ({})),
        recordHookConfigurationAudit: vi.fn(),
        runPreUpdateHook: vi.fn().mockResolvedValue(undefined),
        runPostUpdateHook: vi.fn().mockResolvedValue(undefined),
      },
      selfUpdate: {
        isSelfUpdate: vi.fn(() => false),
        isInfrastructureUpdate: vi.fn(() => false),
        prepareSelfUpdateOperation: vi.fn().mockResolvedValue('prepared-self-update-op-id'),
        maybeNotifySelfUpdate: vi.fn().mockResolvedValue(undefined),
        pullAndBindSpecialUpdateImage: vi.fn(),
        executeSelfUpdate: vi.fn().mockResolvedValue(true),
        markSelfUpdateOperationFailed: vi.fn().mockResolvedValue(undefined),
        markSelfUpdateOperationSkipped: vi.fn().mockResolvedValue(undefined),
      },
      runtimeUpdate: {
        runPreRuntimeUpdateLifecycle: vi.fn().mockResolvedValue(undefined),
        performContainerUpdate: vi.fn().mockResolvedValue(true),
      },
      postUpdate: {
        cleanupOldImages: vi.fn().mockResolvedValue(undefined),
        getRollbackConfig: vi.fn(() => ({})),
        maybeStartAutoRollbackMonitor: vi.fn().mockResolvedValue(undefined),
      },
      telemetry: {
        emitContainerUpdateApplied,
        emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
      },
    });

    await expect(executor.run(createContainer())).resolves.toBeUndefined();
    expect(emitContainerUpdateApplied).toHaveBeenCalledWith({
      containerName: 'name',
      container: expect.objectContaining({
        id: 'container-id',
        name: 'web',
      }),
    });
  });

  test('constructor provides prune/getBackup defaults when omitted', async () => {
    const emitContainerUpdateApplied = vi.fn().mockResolvedValue(undefined);
    const executor = new UpdateLifecycleExecutor({
      logger: {
        getLogger: () => ({
          child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })),
        }),
      },
      context: {
        getContainerFullName: vi.fn(() => 'name'),
        createTriggerContext: vi.fn().mockResolvedValue(createContext()),
      },
      security: {
        maybeScanAndGateUpdate: vi.fn().mockResolvedValue(undefined),
        verifySignaturePreUpdate: vi.fn().mockResolvedValue(undefined),
        scanAndGatePostPull: vi.fn().mockResolvedValue(undefined),
      },
      hooks: {
        buildHookConfig: vi.fn(() => ({})),
        recordHookConfigurationAudit: vi.fn(),
        runPreUpdateHook: vi.fn().mockResolvedValue(undefined),
        runPostUpdateHook: vi.fn().mockResolvedValue(undefined),
      },
      selfUpdate: {
        isSelfUpdate: vi.fn(() => false),
        isInfrastructureUpdate: vi.fn(() => false),
        prepareSelfUpdateOperation: vi.fn().mockResolvedValue('prepared-self-update-op-id'),
        maybeNotifySelfUpdate: vi.fn().mockResolvedValue(undefined),
        pullAndBindSpecialUpdateImage: vi.fn(),
        executeSelfUpdate: vi.fn().mockResolvedValue(true),
        markSelfUpdateOperationFailed: vi.fn().mockResolvedValue(undefined),
        markSelfUpdateOperationSkipped: vi.fn().mockResolvedValue(undefined),
      },
      runtimeUpdate: {
        runPreRuntimeUpdateLifecycle: vi.fn().mockResolvedValue(undefined),
        performContainerUpdate: vi.fn().mockResolvedValue(true),
      },
      postUpdate: {
        cleanupOldImages: vi.fn().mockResolvedValue(undefined),
        getRollbackConfig: vi.fn(() => ({})),
        maybeStartAutoRollbackMonitor: vi.fn().mockResolvedValue(undefined),
      },
      telemetry: {
        emitContainerUpdateApplied,
        emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
      },
    });

    await expect(executor.run(createContainer())).resolves.toBeUndefined();
    expect(emitContainerUpdateApplied).toHaveBeenCalledWith({
      containerName: 'name',
      container: expect.objectContaining({
        id: 'container-id',
        name: 'web',
      }),
    });
  });

  test('constructor should throw when required dependencies are missing', () => {
    expect(() => new UpdateLifecycleExecutor({} as never)).toThrow(
      'UpdateLifecycleExecutor requires dependency "context.getContainerFullName"',
    );
  });

  test('returns early when trigger context is not created', async () => {
    const harness = createHarness({
      createTriggerContext: vi.fn().mockResolvedValue(undefined),
    });

    await harness.executor.run(createContainer(), { runtime: true });

    expect(harness.createTriggerContext).toHaveBeenCalled();
    expect(harness.performContainerUpdate).not.toHaveBeenCalled();
    expect(harness.emitContainerUpdateApplied).not.toHaveBeenCalled();
  });

  test('runs self-update path and stops when self update returns false', async () => {
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      prepareSelfUpdateOperation: vi.fn().mockResolvedValue('op-self-update-123'),
      executeSelfUpdate: vi.fn().mockResolvedValue(false),
    });

    const result = await harness.executor.run(createContainer(), {
      runtime: true,
      operationId: 'queued-op-1',
    });

    expect(harness.prepareSelfUpdateOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { runtime: true, operationId: 'queued-op-1' },
    );
    expect(harness.maybeNotifySelfUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'op-self-update-123',
    );
    expect(harness.executeSelfUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      'op-self-update-123',
      { runtime: true, operationId: 'queued-op-1' },
    );
    expect(harness.runPreRuntimeUpdateLifecycle).not.toHaveBeenCalled();
    expect(harness.emitContainerUpdateApplied).not.toHaveBeenCalled();
    expect(result).toEqual({ updated: false, operationId: 'op-self-update-123' });
  });

  test('marks self-update operation as skipped when executeSelfUpdate resolves false', async () => {
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      prepareSelfUpdateOperation: vi.fn().mockResolvedValue('op-self-update-dryrun'),
      executeSelfUpdate: vi.fn().mockResolvedValue(false),
    });

    const result = await harness.executor.run(createContainer());

    expect(harness.markSelfUpdateOperationSkipped).toHaveBeenCalledWith('op-self-update-dryrun');
    expect(harness.markSelfUpdateOperationFailed).not.toHaveBeenCalled();
    expect(harness.runPreRuntimeUpdateLifecycle).not.toHaveBeenCalled();
    expect(harness.emitContainerUpdateApplied).not.toHaveBeenCalled();
    expect(result).toEqual({ updated: false, operationId: 'op-self-update-dryrun' });
  });

  test('logs but swallows markSelfUpdateOperationSkipped errors so run still returns cleanly', async () => {
    const warn = vi.fn();
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      prepareSelfUpdateOperation: vi.fn().mockResolvedValue('op-self-update-skip-err'),
      executeSelfUpdate: vi.fn().mockResolvedValue(false),
      markSelfUpdateOperationSkipped: vi.fn().mockRejectedValue(new Error('store unavailable')),
    });
    harness.rootLogger.child.mockReturnValue({ info: vi.fn(), warn, debug: vi.fn() });

    await expect(harness.executor.run(createContainer())).resolves.toEqual({
      updated: false,
      operationId: 'op-self-update-skip-err',
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to mark self-update operation op-self-update-skip-err as skipped: store unavailable',
      ),
    );
  });

  test('routes infrastructure update through self-update path', async () => {
    const harness = createHarness({
      isInfrastructureUpdate: vi.fn(() => true),
      executeSelfUpdate: vi.fn().mockResolvedValue(true),
    });

    const result = await harness.executor.run(createContainer());

    expect(harness.executeSelfUpdate).toHaveBeenCalled();
    expect(harness.performContainerUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({ updated: true, operationId: 'prepared-self-update-op-id' });
  });

  test.each(['self', 'infrastructure'] as const)(
    'verifies deferred signature before %s self-update execution',
    async (updatePath) => {
      const callOrder: string[] = [];
      const verifySignaturePreUpdate = vi.fn().mockImplementation(async () => {
        callOrder.push('verifySignaturePreUpdate');
      });
      const executeSelfUpdate = vi.fn().mockImplementation(async () => {
        callOrder.push('executeSelfUpdate');
        return true;
      });
      const harness = createHarness({
        createTriggerContext: vi
          .fn()
          .mockResolvedValue(createContext({ deferSignatureVerification: true })),
        verifySignaturePreUpdate,
        executeSelfUpdate,
        ...(updatePath === 'self'
          ? { isSelfUpdate: vi.fn(() => true) }
          : { isInfrastructureUpdate: vi.fn(() => true) }),
      });

      await harness.executor.run(createContainer());

      expect(verifySignaturePreUpdate).toHaveBeenCalledTimes(1);
      expect(executeSelfUpdate).toHaveBeenCalledTimes(1);
      expect(callOrder.indexOf('verifySignaturePreUpdate')).toBeLessThan(
        callOrder.indexOf('executeSelfUpdate'),
      );
    },
  );

  test.each(['self', 'infrastructure'] as const)(
    'rejects deferred signature failure before %s self-update execution',
    async (updatePath) => {
      const signatureFailure = new Error('signature verification failed');
      const verifySignaturePreUpdate = vi.fn().mockRejectedValue(signatureFailure);
      const executeSelfUpdate = vi.fn().mockResolvedValue(true);
      const harness = createHarness({
        createTriggerContext: vi
          .fn()
          .mockResolvedValue(createContext({ deferSignatureVerification: true })),
        verifySignaturePreUpdate,
        executeSelfUpdate,
        ...(updatePath === 'self'
          ? { isSelfUpdate: vi.fn(() => true) }
          : { isInfrastructureUpdate: vi.fn(() => true) }),
      });

      await expect(harness.executor.run(createContainer())).rejects.toThrow(
        'signature verification failed',
      );

      expect(verifySignaturePreUpdate).toHaveBeenCalledTimes(1);
      expect(executeSelfUpdate).not.toHaveBeenCalled();
    },
  );

  test.each(['self', 'infrastructure'] as const)(
    '%s update pulls, pins the digest, verifies and scans it, then hands the pinned image to the transition',
    async (updatePath) => {
      const callOrder: string[] = [];
      const pinned = 'repo/dd:2@sha256:abc';
      const pullAndBindSpecialUpdateImage = vi.fn().mockImplementation(async () => {
        callOrder.push('pull');
        return { imageIdentity: pinned };
      });
      const verifySignaturePreUpdate = vi.fn().mockImplementation(async () => {
        callOrder.push('verify');
      });
      const scanAndGatePostPull = vi.fn().mockImplementation(async () => {
        callOrder.push('scan');
      });
      const runPreUpdateHook = vi.fn().mockImplementation(async () => {
        callOrder.push('hook');
      });
      const executeSelfUpdate = vi.fn().mockImplementation(async () => {
        callOrder.push('execute');
        return true;
      });
      const harness = createHarness({
        createTriggerContext: vi.fn().mockResolvedValue(createContext({ newImage: 'repo/dd:2' })),
        pullAndBindSpecialUpdateImage,
        verifySignaturePreUpdate,
        scanAndGatePostPull,
        runPreUpdateHook,
        executeSelfUpdate,
        ...(updatePath === 'self'
          ? { isSelfUpdate: vi.fn(() => true) }
          : { isInfrastructureUpdate: vi.fn(() => true) }),
      });

      await harness.executor.run(createContainer(), { operationId: 'op-queued' });

      expect(callOrder).toEqual(['pull', 'verify', 'scan', 'hook', 'execute']);
      expect(verifySignaturePreUpdate.mock.calls[0][0].newImage).toBe(pinned);
      expect(scanAndGatePostPull.mock.calls[0][0].newImage).toBe(pinned);
      // The gate keeps this operation alive while the scan waits for a slot.
      expect(scanAndGatePostPull.mock.calls[0][3]).toEqual({ operationId: 'op-queued' });
      expect(executeSelfUpdate.mock.calls[0][0].newImage).toBe(pinned);
    },
  );

  test('blocks a special update before hooks and handoff when the post-pull gate fails', async () => {
    const gateFailure = new Error('vulnerability gate failed');
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      pullAndBindSpecialUpdateImage: vi
        .fn()
        .mockResolvedValue({ imageIdentity: 'r/dd@sha256:abc' }),
      scanAndGatePostPull: vi.fn().mockRejectedValue(gateFailure),
    });

    await expect(harness.executor.run(createContainer())).rejects.toThrow(
      'vulnerability gate failed',
    );

    expect(harness.runPreUpdateHook).not.toHaveBeenCalled();
    expect(harness.prepareSelfUpdateOperation).not.toHaveBeenCalled();
    expect(harness.executeSelfUpdate).not.toHaveBeenCalled();
  });

  test('skips the scan but still verifies the reference when the identity could not be bound', async () => {
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      createTriggerContext: vi.fn().mockResolvedValue(createContext({ newImage: 'repo/dd:2' })),
      pullAndBindSpecialUpdateImage: vi.fn().mockResolvedValue({ skipSecurityGate: true }),
    });

    await harness.executor.run(createContainer());

    expect(harness.scanAndGatePostPull).not.toHaveBeenCalled();
    expect(harness.verifySignaturePreUpdate.mock.calls[0][0].newImage).toBe('repo/dd:2');
    expect(harness.executeSelfUpdate.mock.calls[0][0].newImage).toBe('repo/dd:2');
  });

  test('aborts a special update when pulling or binding the image fails', async () => {
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      pullAndBindSpecialUpdateImage: vi.fn().mockRejectedValue(new Error('no digest')),
    });

    await expect(harness.executor.run(createContainer())).rejects.toThrow('no digest');

    expect(harness.verifySignaturePreUpdate).not.toHaveBeenCalled();
    expect(harness.executeSelfUpdate).not.toHaveBeenCalled();
  });

  test('runs non-self-update path and emits fallback update-applied telemetry without operation id', async () => {
    const container = createContainer();
    const context = createContext();
    const hookConfig = { hookPre: 'pre', hookPost: 'post' };
    const harness = createHarness({
      createTriggerContext: vi.fn().mockResolvedValue(context),
      buildHookConfig: vi.fn(() => hookConfig),
      performContainerUpdate: vi.fn().mockResolvedValue(true),
      getRollbackConfig: vi.fn(() => ({
        autoRollback: true,
        rollbackWindow: 1,
        rollbackInterval: 2,
      })),
      getBackupCount: vi.fn(() => 5),
    });

    await harness.executor.run(container, { runtime: true });

    expect(harness.verifySignaturePreUpdate).toHaveBeenCalledWith(
      context,
      container,
      expect.anything(),
    );
    expect(harness.recordHookConfigurationAudit).toHaveBeenCalledWith(container, hookConfig);
    expect(harness.runPreUpdateHook).toHaveBeenCalledWith(container, hookConfig, expect.anything());
    expect(harness.runPreRuntimeUpdateLifecycle).toHaveBeenCalledWith(
      context,
      container,
      expect.anything(),
      { runtime: true },
    );
    expect(harness.performContainerUpdate).toHaveBeenCalledWith(
      context,
      container,
      expect.anything(),
      { runtime: true },
      expect.any(Function),
    );
    expect(harness.runPostUpdateHook).toHaveBeenCalledWith(
      container,
      hookConfig,
      expect.anything(),
    );
    expect(harness.cleanupOldImages).toHaveBeenCalledWith(
      context.dockerApi,
      context.registry,
      container,
      expect.anything(),
    );
    expect(harness.maybeStartAutoRollbackMonitor).toHaveBeenCalledWith(
      context.dockerApi,
      container,
      { autoRollback: true, rollbackWindow: 1, rollbackInterval: 2 },
      expect.anything(),
    );
    expect(harness.emitContainerUpdateApplied).toHaveBeenCalledWith({
      containerName: 'docker.local_web',
      container: expect.objectContaining({
        id: 'container-id',
        name: 'web',
      }),
    });
    expect(harness.pruneOldBackups).toHaveBeenCalledWith(container, 5);
  });

  test('builds the hook config with the trigger and runtime contexts and fails the update before any hook runs when provenance is unverified', async () => {
    const context = createContext();
    const failure = new Error('hook provenance could not be established');
    const buildHookConfig = vi.fn().mockRejectedValue(failure);
    const harness = createHarness({
      createTriggerContext: vi.fn().mockResolvedValue(context),
      buildHookConfig,
    });
    const container = createContainer();

    await expect(harness.executor.run(container, { runtime: true })).rejects.toThrow(
      'hook provenance could not be established',
    );

    // The runtime context goes along so a provider that already resolved the
    // hook configuration can hand it back instead of resolving it again.
    expect(buildHookConfig).toHaveBeenCalledWith(container, context, { runtime: true });
    expect(harness.runPreUpdateHook).not.toHaveBeenCalled();
    expect(harness.performContainerUpdate).not.toHaveBeenCalled();
    expect(harness.runPostUpdateHook).not.toHaveBeenCalled();
    expect(harness.emitContainerUpdateFailed).toHaveBeenCalledWith({
      containerName: 'docker.local_web',
      error: 'hook provenance could not be established',
      container: expect.objectContaining({ name: 'web' }),
    });
  });

  test('does not directly emit update-applied telemetry when operation id owns the commit', async () => {
    const harness = createHarness({
      performContainerUpdate: vi.fn().mockResolvedValue(true),
    });

    await harness.executor.run(createContainer(), { operationId: 'op-1' });

    expect(harness.emitContainerUpdateApplied).not.toHaveBeenCalled();
  });

  test('returns early when container update reports no changes', async () => {
    const harness = createHarness({
      performContainerUpdate: vi.fn().mockResolvedValue(false),
    });

    await harness.executor.run(createContainer(), { runtime: true });

    expect(harness.runPostUpdateHook).not.toHaveBeenCalled();
    expect(harness.emitContainerUpdateApplied).not.toHaveBeenCalled();
  });

  test('emits fallback update-failed and rethrows when lifecycle processing throws without operation id', async () => {
    const failure = new Error('scan failed hard');
    const harness = createHarness({
      verifySignaturePreUpdate: vi.fn().mockRejectedValue(failure),
    });

    await expect(harness.executor.run(createContainer(), { runtime: true })).rejects.toThrow(
      'scan failed hard',
    );

    expect(harness.emitContainerUpdateFailed).toHaveBeenCalledWith({
      containerName: 'docker.local_web',
      error: 'scan failed hard',
      container: expect.objectContaining({ name: 'web' }),
    });
    expect(harness.pruneOldBackups).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'web', identityKey: '::local::web' }),
      3,
    );
  });

  test('rethrows original lifecycle error when failure-path backup pruning throws', async () => {
    const failure = new Error('scan failed hard');
    const harness = createHarness({
      verifySignaturePreUpdate: vi.fn().mockRejectedValue(failure),
      pruneOldBackups: vi.fn(() => {
        throw new Error('prune blew up');
      }),
    });

    await expect(harness.executor.run(createContainer(), { runtime: true })).rejects.toThrow(
      'scan failed hard',
    );
    expect(harness.emitContainerUpdateFailed).toHaveBeenCalledWith({
      containerName: 'docker.local_web',
      error: 'scan failed hard',
      container: expect.objectContaining({ name: 'web' }),
    });
    expect(harness.pruneOldBackups).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'web', identityKey: '::local::web' }),
      3,
    );
  });

  test('stringifies non-Error prune failures while rethrowing original lifecycle error', async () => {
    const failure = new Error('scan failed hard');
    const warn = vi.fn();
    const harness = createHarness({
      verifySignaturePreUpdate: vi.fn().mockRejectedValue(failure),
      pruneOldBackups: vi.fn(() => {
        throw 503;
      }),
    });
    harness.rootLogger.child.mockReturnValue({ info: vi.fn(), warn, debug: vi.fn() });

    await expect(harness.executor.run(createContainer(), { runtime: true })).rejects.toThrow(
      'scan failed hard',
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to prune old backups after update failure for web: 503'),
    );
  });

  test('does not directly emit update-failed events when operation id owns the failed commit', async () => {
    const harness = createHarness({
      verifySignaturePreUpdate: vi.fn().mockRejectedValue(new Error('scan failed hard')),
    });

    await expect(harness.executor.run(createContainer(), { operationId: 'op-1' })).rejects.toThrow(
      'scan failed hard',
    );
    expect(harness.emitContainerUpdateFailed).not.toHaveBeenCalled();
  });

  test('stringifies non-Error failures when emitting fallback update-failed events', async () => {
    const harness = createHarness({
      verifySignaturePreUpdate: vi.fn().mockRejectedValue(503),
    });

    await expect(harness.executor.run(createContainer(), { runtime: true })).rejects.toBe(503);
    expect(harness.emitContainerUpdateFailed).toHaveBeenCalledWith({
      containerName: 'docker.local_web',
      error: '503',
      container: expect.objectContaining({ name: 'web' }),
    });
  });

  test('marks self-update operation as failed when executeSelfUpdate throws', async () => {
    const orchestrationError = new Error('pull failed: connection refused');
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      prepareSelfUpdateOperation: vi.fn().mockResolvedValue('op-self-update-123'),
      executeSelfUpdate: vi.fn().mockRejectedValue(orchestrationError),
    });

    await expect(harness.executor.run(createContainer())).rejects.toThrow(
      'pull failed: connection refused',
    );

    expect(harness.markSelfUpdateOperationFailed).toHaveBeenCalledWith(
      'op-self-update-123',
      'pull failed: connection refused',
    );
  });

  test('still emits container-update-failed telemetry when self-update throws', async () => {
    const orchestrationError = new Error('socket bind failed');
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      prepareSelfUpdateOperation: vi.fn().mockResolvedValue('op-self-update-456'),
      executeSelfUpdate: vi.fn().mockRejectedValue(orchestrationError),
    });

    await expect(harness.executor.run(createContainer())).rejects.toThrow('socket bind failed');

    expect(harness.emitContainerUpdateFailed).toHaveBeenCalledWith({
      containerName: 'docker.local_web',
      error: 'socket bind failed',
      container: expect.objectContaining({ name: 'web' }),
    });
  });

  test('logs but swallows markSelfUpdateOperationFailed errors so original error still propagates', async () => {
    const orchestrationError = new Error('rename failed');
    const warn = vi.fn();
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      prepareSelfUpdateOperation: vi.fn().mockResolvedValue('op-self-update-789'),
      executeSelfUpdate: vi.fn().mockRejectedValue(orchestrationError),
      markSelfUpdateOperationFailed: vi.fn().mockRejectedValue(new Error('store unavailable')),
    });
    harness.rootLogger.child.mockReturnValue({ info: vi.fn(), warn, debug: vi.fn() });

    await expect(harness.executor.run(createContainer())).rejects.toThrow('rename failed');

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to mark self-update operation op-self-update-789 as failed: store unavailable',
      ),
    );
  });

  test('stringifies non-Error thrown from executeSelfUpdate when marking self-update operation failed', async () => {
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      prepareSelfUpdateOperation: vi.fn().mockResolvedValue('op-self-update-noe'),
      executeSelfUpdate: vi.fn().mockRejectedValue(503),
    });

    await expect(harness.executor.run(createContainer())).rejects.toBe(503);

    expect(harness.markSelfUpdateOperationFailed).toHaveBeenCalledWith('op-self-update-noe', '503');
  });

  test('stringifies non-Error thrown from markSelfUpdateOperationFailed in the warn log', async () => {
    const warn = vi.fn();
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      prepareSelfUpdateOperation: vi.fn().mockResolvedValue('op-self-update-mark-noe'),
      executeSelfUpdate: vi.fn().mockRejectedValue(new Error('pull failed')),
      markSelfUpdateOperationFailed: vi.fn().mockRejectedValue(404),
    });
    harness.rootLogger.child.mockReturnValue({ info: vi.fn(), warn, debug: vi.fn() });

    await expect(harness.executor.run(createContainer())).rejects.toThrow('pull failed');

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to mark self-update operation op-self-update-mark-noe as failed: 404',
      ),
    );
  });

  test('stringifies non-Error thrown from markSelfUpdateOperationSkipped in the warn log', async () => {
    const warn = vi.fn();
    const harness = createHarness({
      isSelfUpdate: vi.fn(() => true),
      prepareSelfUpdateOperation: vi.fn().mockResolvedValue('op-self-update-skip-noe'),
      executeSelfUpdate: vi.fn().mockResolvedValue(false),
      markSelfUpdateOperationSkipped: vi.fn().mockRejectedValue(404),
    });
    harness.rootLogger.child.mockReturnValue({ info: vi.fn(), warn, debug: vi.fn() });

    await expect(harness.executor.run(createContainer())).resolves.toEqual({
      updated: false,
      operationId: 'op-self-update-skip-noe',
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to mark self-update operation op-self-update-skip-noe as skipped: 404',
      ),
    );
  });

  test('verifySignaturePreUpdate runs before hooks at the old maybeScanAndGateUpdate position', async () => {
    const callOrder: string[] = [];
    const harness = createHarness({
      verifySignaturePreUpdate: vi.fn().mockImplementation(async () => {
        callOrder.push('verifySignaturePreUpdate');
      }),
      runPreUpdateHook: vi.fn().mockImplementation(async () => {
        callOrder.push('runPreUpdateHook');
      }),
      performContainerUpdate: vi.fn().mockImplementation(async () => {
        callOrder.push('performContainerUpdate');
        return true;
      }),
    });

    await harness.executor.run(createContainer());

    const verifyIdx = callOrder.indexOf('verifySignaturePreUpdate');
    const hookIdx = callOrder.indexOf('runPreUpdateHook');
    const updateIdx = callOrder.indexOf('performContainerUpdate');
    expect(verifyIdx).toBeGreaterThanOrEqual(0);
    expect(hookIdx).toBeGreaterThan(verifyIdx);
    expect(updateIdx).toBeGreaterThan(hookIdx);
  });

  test('scanAndGatePostPull is passed through postPullHook to performContainerUpdate', async () => {
    let capturedPostPullHook: ((operationId: string) => Promise<void>) | undefined;
    const scanAndGatePostPull = vi.fn().mockResolvedValue(undefined);
    const harness = createHarness({
      scanAndGatePostPull,
      performContainerUpdate: vi
        .fn()
        .mockImplementation(
          async (_context, _container, _logger, _runtimeContext, postPullHook) => {
            capturedPostPullHook = postPullHook;
            return true;
          },
        ),
    });

    await harness.executor.run(createContainer());

    expect(capturedPostPullHook).toBeDefined();
    await capturedPostPullHook?.('op-123');
    expect(scanAndGatePostPull).toHaveBeenCalledTimes(1);
  });

  test.each([undefined, 'new-id'])(
    'runs the deferred pre-update hook with the current ID %s',
    async (currentContainerId) => {
      const harness = createHarness({
        createTriggerContext: vi.fn().mockResolvedValue(
          createContext({
            newImage: 'ghcr.io/acme/web:1.1.0',
            deferSignatureVerification: true,
            deferPreRuntimeUpdateLifecycle: true,
          }),
        ),
        performContainerUpdate: vi
          .fn()
          .mockImplementation(
            async (_context, _container, _logger, _runtimeContext, postPullHook) => {
              // What the caller does when the pulled image could not be bound to a
              // digest and the availability policy is warn: no gate, but the rest
              // of the deferred lifecycle still has to run.
              await postPullHook?.('op-123', undefined, {
                skipSecurityGate: true,
                currentContainerId,
              });
              return true;
            },
          ),
      });

      const container = createContainer();
      await harness.executor.run(container);

      expect(harness.verifySignaturePreUpdate).not.toHaveBeenCalled();
      expect(harness.scanAndGatePostPull).not.toHaveBeenCalled();
      expect(harness.runPreUpdateHook).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: currentContainerId ?? container.id }),
        expect.anything(),
        expect.anything(),
      );
      expect(harness.runPreRuntimeUpdateLifecycle).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        container,
        expect.anything(),
        undefined,
      );
    },
  );

  test('fails a deferred update whose runtime override never invokes the post-pull hook', async () => {
    const harness = createHarness({
      createTriggerContext: vi.fn().mockResolvedValue(
        createContext({
          newImage: 'ghcr.io/acme/web:1.1.0',
          deferSignatureVerification: true,
          deferPreRuntimeUpdateLifecycle: true,
        }),
      ),
      // A subclass that replaces the runtime update wholesale and forgets the
      // hook would otherwise skip the security gate, the pre-update hook and
      // the prune/backup step without a single message.
      performContainerUpdate: vi.fn().mockResolvedValue(true),
    });

    await expect(harness.executor.run(createContainer())).rejects.toThrow(
      'never invoked the post-pull hook',
    );
    expect(harness.scanAndGatePostPull).not.toHaveBeenCalled();
    expect(harness.runPreUpdateHook).not.toHaveBeenCalled();
    expect(harness.runPreRuntimeUpdateLifecycle).not.toHaveBeenCalled();
    expect(harness.runPostUpdateHook).not.toHaveBeenCalled();
  });

  test('defers signature verification until post-pull identity is available', async () => {
    let capturedPostPullHook:
      | ((operationId: string, imageIdentity?: string) => Promise<void>)
      | undefined;
    const verifySignaturePreUpdate = vi.fn().mockResolvedValue(undefined);
    const scanAndGatePostPull = vi.fn().mockResolvedValue(undefined);
    const mutableImage = 'ghcr.io/acme/web:2.0.0';
    const immutableImage = `${mutableImage}@sha256:${'a'.repeat(64)}`;
    const harness = createHarness({
      createTriggerContext: vi
        .fn()
        .mockResolvedValue(
          createContext({ newImage: mutableImage, deferSignatureVerification: true }),
        ),
      verifySignaturePreUpdate,
      scanAndGatePostPull,
      performContainerUpdate: vi
        .fn()
        .mockImplementation(
          async (_context, _container, _logger, _runtimeContext, postPullHook) => {
            capturedPostPullHook = postPullHook;
            await postPullHook?.('op-123', immutableImage);
            return true;
          },
        ),
    });

    await harness.executor.run(createContainer());

    expect(verifySignaturePreUpdate).toHaveBeenCalledTimes(1);
    expect(verifySignaturePreUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ newImage: immutableImage }),
      expect.anything(),
      expect.anything(),
    );
    expect(scanAndGatePostPull).toHaveBeenCalledWith(
      expect.objectContaining({ newImage: immutableImage }),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(capturedPostPullHook).toBeDefined();
  });

  test('deferred signature verification still runs when the hook has no bound identity', async () => {
    const verifySignaturePreUpdate = vi.fn().mockResolvedValue(undefined);
    const scanAndGatePostPull = vi.fn().mockResolvedValue(undefined);
    const mutableImage = 'ghcr.io/acme/web:2.0.0';
    const harness = createHarness({
      createTriggerContext: vi
        .fn()
        .mockResolvedValue(
          createContext({ newImage: mutableImage, deferSignatureVerification: true }),
        ),
      verifySignaturePreUpdate,
      scanAndGatePostPull,
      performContainerUpdate: vi
        .fn()
        .mockImplementation(
          async (_context, _container, _logger, _runtimeContext, postPullHook) => {
            // Compose dry-run returns before the pull and calls the hook unbound.
            await postPullHook?.('op-123');
            return true;
          },
        ),
    });

    await harness.executor.run(createContainer());

    expect(verifySignaturePreUpdate).toHaveBeenCalledTimes(1);
    expect(verifySignaturePreUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ newImage: mutableImage }),
      expect.anything(),
      expect.anything(),
    );
    expect(scanAndGatePostPull).toHaveBeenCalledWith(
      expect.objectContaining({ newImage: mutableImage }),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });
});
