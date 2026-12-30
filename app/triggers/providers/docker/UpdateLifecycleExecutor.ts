import type {
  ContainerUpdateAppliedEvent,
  ContainerUpdateFailedEventPayload,
} from '../../../event/index.js';
import { getErrorMessage } from '../../../util/error.js';
import {
  assertRequiredFunctionDependencies,
  resolveFunctionDependencies,
} from './dependency-constructor.js';
import { getRequestedOperationId } from './update-runtime-context.js';

type UpdateLifecycleOperationLogger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  debug?: (message: string) => void;
};

type UpdateLifecycleRootLogger = {
  child?: (bindings: Record<string, unknown>) => UpdateLifecycleOperationLogger;
};

type UpdateLifecycleContainer = {
  id?: string;
  name: string;
  watcher?: string;
  labels?: Record<string, string>;
  image?: {
    registry?: {
      name?: string;
    };
    tag?: {
      value?: string;
    };
    digest?: {
      repo?: string;
    };
  };
  result?: {
    digest?: unknown;
  };
  updateKind?: {
    kind?: string;
    localValue?: string | null;
    remoteValue?: string | null;
  };
};

type UpdateLifecycleContext = {
  dockerApi: unknown;
  registry: unknown;
  auth?: unknown;
  newImage?: string;
  deferSignatureVerification?: boolean;
  deferPreRuntimeUpdateLifecycle?: boolean;
  operationId?: string;
  currentContainer?: unknown;
  currentContainerSpec?: {
    Id?: string;
    Name?: string;
    State?: {
      Running?: boolean;
    };
    Config?: {
      Labels?: Record<string, string>;
    };
    HostConfig?: {
      Binds?: string[];
    };
  };
};

/**
 * Options the runtime update passes back into the post-pull hook. `skipSecurityGate`
 * is set when the pulled image could not be bound to an immutable digest and the
 * availability policy is `warn`: the gate must not run against the mutable tag, but
 * the rest of the deferred lifecycle still has to.
 */
export type PostPullHookOptions = {
  skipSecurityGate?: boolean;
  currentContainerId?: string;
};

export interface SelfUpdateLifecycleResult {
  updated: boolean;
  operationId: string;
}

type UpdateLifecycleExecutorCallbacks = {
  getLogger: () => UpdateLifecycleRootLogger | undefined;
  getContainerFullName: (container: UpdateLifecycleContainer) => string;
  createTriggerContext: (
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
    runtimeContext?: unknown,
  ) => Promise<UpdateLifecycleContext | undefined>;
  maybeScanAndGateUpdate: (
    context: UpdateLifecycleContext,
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
  ) => Promise<void>;
  verifySignaturePreUpdate: (
    context: UpdateLifecycleContext,
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
  ) => Promise<void>;
  scanAndGatePostPull: (
    context: UpdateLifecycleContext,
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
    options?: {
      operationId?: string;
      setPhase?: (phase: 'scanning' | 'sbom-generating') => void;
    },
  ) => Promise<void>;
  buildHookConfig: (
    container: UpdateLifecycleContainer,
    context: UpdateLifecycleContext,
    runtimeContext?: unknown,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  recordHookConfigurationAudit: (
    container: UpdateLifecycleContainer,
    hookConfig: Record<string, unknown>,
  ) => void;
  runPreUpdateHook: (
    container: UpdateLifecycleContainer,
    hookConfig: Record<string, unknown>,
    logger: UpdateLifecycleOperationLogger,
  ) => Promise<void>;
  isSelfUpdate: (container: UpdateLifecycleContainer) => boolean;
  isInfrastructureUpdate: (container: UpdateLifecycleContainer) => boolean;
  prepareSelfUpdateOperation: (
    context: UpdateLifecycleContext,
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
    runtimeContext?: unknown,
  ) => Promise<string> | string;
  maybeNotifySelfUpdate: (
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
    operationId: string,
  ) => Promise<void>;
  /**
   * Pull the special-update image and resolve it to an immutable reference
   * before anything is verified or deployed. Throws when the security policy
   * requires a bound identity and none is available.
   */
  pullAndBindSpecialUpdateImage: (
    context: UpdateLifecycleContext,
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
  ) => Promise<{ imageIdentity?: string; skipSecurityGate?: boolean }>;
  executeSelfUpdate: (
    context: UpdateLifecycleContext,
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
    operationId: string,
    runtimeContext?: unknown,
  ) => Promise<boolean>;
  markSelfUpdateOperationFailed: (operationId: string, lastError: string) => Promise<void> | void;
  markSelfUpdateOperationSkipped: (operationId: string) => Promise<void> | void;
  runPreRuntimeUpdateLifecycle: (
    context: UpdateLifecycleContext,
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
    runtimeContext?: unknown,
  ) => Promise<void>;
  performContainerUpdate: (
    context: UpdateLifecycleContext,
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
    runtimeContext?: unknown,
    postPullHook?: (
      operationId: string,
      imageIdentity?: string,
      options?: PostPullHookOptions,
    ) => Promise<void>,
  ) => Promise<boolean>;
  runPostUpdateHook: (
    container: UpdateLifecycleContainer,
    hookConfig: Record<string, unknown>,
    logger: UpdateLifecycleOperationLogger,
  ) => Promise<void>;
  cleanupOldImages: (
    dockerApi: unknown,
    registry: unknown,
    container: UpdateLifecycleContainer,
    logger: UpdateLifecycleOperationLogger,
    operationId?: string,
  ) => Promise<void>;
  getRollbackConfig: (container: UpdateLifecycleContainer) => Record<string, unknown>;
  maybeStartAutoRollbackMonitor: (
    dockerApi: unknown,
    container: UpdateLifecycleContainer,
    rollbackConfig: Record<string, unknown>,
    logger: UpdateLifecycleOperationLogger,
  ) => Promise<void>;
  emitContainerUpdateApplied: (payload: ContainerUpdateAppliedEvent) => Promise<void>;
  emitContainerUpdateFailed: (payload: ContainerUpdateFailedEventPayload) => Promise<void>;
  pruneOldBackups: (container: UpdateLifecycleContainer, backupCount: number | undefined) => void;
  getBackupCount: () => number | undefined;
};

type UpdateLifecycleLoggerServices = Pick<UpdateLifecycleExecutorCallbacks, 'getLogger'>;

type UpdateLifecycleContextServices = Pick<
  UpdateLifecycleExecutorCallbacks,
  'getContainerFullName' | 'createTriggerContext'
>;

type UpdateLifecycleSecurityServices = Pick<
  UpdateLifecycleExecutorCallbacks,
  'maybeScanAndGateUpdate' | 'verifySignaturePreUpdate' | 'scanAndGatePostPull'
>;

type UpdateLifecycleHookServices = Pick<
  UpdateLifecycleExecutorCallbacks,
  'buildHookConfig' | 'recordHookConfigurationAudit' | 'runPreUpdateHook' | 'runPostUpdateHook'
>;

type UpdateLifecycleSelfUpdateServices = Pick<
  UpdateLifecycleExecutorCallbacks,
  | 'isSelfUpdate'
  | 'isInfrastructureUpdate'
  | 'prepareSelfUpdateOperation'
  | 'maybeNotifySelfUpdate'
  | 'pullAndBindSpecialUpdateImage'
  | 'executeSelfUpdate'
  | 'markSelfUpdateOperationFailed'
  | 'markSelfUpdateOperationSkipped'
>;

type UpdateLifecycleRuntimeUpdateServices = Pick<
  UpdateLifecycleExecutorCallbacks,
  'runPreRuntimeUpdateLifecycle' | 'performContainerUpdate'
> & {
  setOperationPhase?: (operationId: string, phase: 'scanning' | 'sbom-generating') => void;
};

type UpdateLifecyclePostUpdateServices = Pick<
  UpdateLifecycleExecutorCallbacks,
  'cleanupOldImages' | 'getRollbackConfig' | 'maybeStartAutoRollbackMonitor'
> &
  Partial<Pick<UpdateLifecycleExecutorCallbacks, 'pruneOldBackups' | 'getBackupCount'>>;

type ResolvedUpdateLifecyclePostUpdateServices = Pick<
  UpdateLifecycleExecutorCallbacks,
  | 'cleanupOldImages'
  | 'getRollbackConfig'
  | 'maybeStartAutoRollbackMonitor'
  | 'pruneOldBackups'
  | 'getBackupCount'
>;

type UpdateLifecycleTelemetryServices = Pick<
  UpdateLifecycleExecutorCallbacks,
  'emitContainerUpdateApplied' | 'emitContainerUpdateFailed'
>;

type UpdateLifecycleExecutorConstructorOptions = {
  logger?: UpdateLifecycleLoggerServices;
  context: UpdateLifecycleContextServices;
  security: UpdateLifecycleSecurityServices;
  hooks: UpdateLifecycleHookServices;
  selfUpdate: UpdateLifecycleSelfUpdateServices;
  runtimeUpdate: UpdateLifecycleRuntimeUpdateServices;
  postUpdate: UpdateLifecyclePostUpdateServices;
  telemetry: UpdateLifecycleTelemetryServices;
};

const REQUIRED_UPDATE_LIFECYCLE_EXECUTOR_DEPENDENCY_KEYS = {
  context: ['getContainerFullName', 'createTriggerContext'],
  security: ['maybeScanAndGateUpdate', 'verifySignaturePreUpdate', 'scanAndGatePostPull'],
  hooks: [
    'buildHookConfig',
    'recordHookConfigurationAudit',
    'runPreUpdateHook',
    'runPostUpdateHook',
  ],
  selfUpdate: [
    'isSelfUpdate',
    'isInfrastructureUpdate',
    'prepareSelfUpdateOperation',
    'maybeNotifySelfUpdate',
    'pullAndBindSpecialUpdateImage',
    'executeSelfUpdate',
    'markSelfUpdateOperationFailed',
    'markSelfUpdateOperationSkipped',
  ],
  runtimeUpdate: ['runPreRuntimeUpdateLifecycle', 'performContainerUpdate'],
  postUpdate: ['cleanupOldImages', 'getRollbackConfig', 'maybeStartAutoRollbackMonitor'],
  telemetry: ['emitContainerUpdateApplied', 'emitContainerUpdateFailed'],
} as const;

function assertRequiredDependencies(
  options: unknown,
): asserts options is UpdateLifecycleExecutorConstructorOptions {
  for (const [serviceGroup, dependencyKeys] of Object.entries(
    REQUIRED_UPDATE_LIFECYCLE_EXECUTOR_DEPENDENCY_KEYS,
  )) {
    const group = (options as Record<string, unknown>)?.[serviceGroup] as
      | Record<string, unknown>
      | undefined;
    assertRequiredFunctionDependencies(
      group || {},
      dependencyKeys as readonly string[],
      'UpdateLifecycleExecutor',
      serviceGroup,
    );
  }
}

class UpdateLifecycleExecutor {
  logger: UpdateLifecycleLoggerServices;

  context: UpdateLifecycleContextServices;

  security: UpdateLifecycleSecurityServices;

  hooks: UpdateLifecycleHookServices;

  selfUpdate: UpdateLifecycleSelfUpdateServices;

  runtimeUpdate: UpdateLifecycleRuntimeUpdateServices;

  postUpdate: ResolvedUpdateLifecyclePostUpdateServices;

  telemetry: UpdateLifecycleTelemetryServices;

  constructor(options: UpdateLifecycleExecutorConstructorOptions) {
    assertRequiredDependencies(options);
    this.logger = resolveFunctionDependencies<UpdateLifecycleLoggerServices>(options.logger || {}, {
      defaults: {
        getLogger: () => undefined,
      },
      componentName: 'UpdateLifecycleExecutor',
    });
    this.context = options.context;
    this.security = options.security;
    this.hooks = options.hooks;
    this.selfUpdate = options.selfUpdate;
    this.runtimeUpdate = options.runtimeUpdate;
    this.postUpdate = resolveFunctionDependencies<ResolvedUpdateLifecyclePostUpdateServices>(
      options.postUpdate,
      {
        defaults: {
          pruneOldBackups: () => undefined,
          getBackupCount: () => undefined,
        },
        componentName: 'UpdateLifecycleExecutor',
      },
    );
    this.telemetry = options.telemetry;
  }

  async run(container: UpdateLifecycleContainer, runtimeContext?: unknown) {
    const rootLogger = this.logger.getLogger();
    const containerLogger =
      rootLogger?.child?.({ container: this.context.getContainerFullName(container) }) ?? {};
    let emitFailureFallback = false;
    const requestedOperationId = getRequestedOperationId(container, runtimeContext);

    try {
      const baseContext = await this.context.createTriggerContext(
        container,
        containerLogger,
        runtimeContext,
      );
      if (!baseContext) {
        return;
      }
      let context = baseContext;

      const isSpecialUpdate =
        this.selfUpdate.isSelfUpdate(container) ||
        this.selfUpdate.isInfrastructureUpdate(container);

      if (isSpecialUpdate) {
        // Self-update and infrastructure updates never reach the runtime update's
        // post-pull hook, so the gate runs here: pull first, pin the pulled
        // digest, then verify and scan that exact identity. The transition
        // creates the replacement from the same pinned reference, so a registry
        // retag after the check cannot swap what is deployed.
        const binding = await this.selfUpdate.pullAndBindSpecialUpdateImage(
          context,
          container,
          containerLogger,
        );
        if (binding.imageIdentity) {
          context = { ...context, newImage: binding.imageIdentity };
        }
        await this.security.verifySignaturePreUpdate(context, container, containerLogger);
        if (binding.skipSecurityGate !== true) {
          await this.security.scanAndGatePostPull(context, container, containerLogger, {
            operationId: requestedOperationId,
          });
        }
      } else if (!context.deferSignatureVerification) {
        await this.security.verifySignaturePreUpdate(context, container, containerLogger);
      }

      // The runtime context goes along so a provider that resolved the hook
      // configuration ahead of the lifecycle can hand that result back here
      // instead of resolving it again.
      const hookConfig = await this.hooks.buildHookConfig(container, context, runtimeContext);
      this.hooks.recordHookConfigurationAudit(container, hookConfig);

      // A runtime update that defers its security gate to the post-pull hook has
      // to defer the pre-update hook and the prune/backup step behind that gate
      // too. Running them first lets a candidate the gate goes on to reject fire
      // an operator hook, delete cached images and add a rollback row before
      // anything had checked it, and repeated rejections then evict real
      // rollback points. Self-update and infrastructure updates verify pre-pull
      // above and never reach the runtime update, so they keep the old order.
      const deferPreRuntimeUpdateLifecycle =
        context.deferPreRuntimeUpdateLifecycle === true && !isSpecialUpdate;
      if (!deferPreRuntimeUpdateLifecycle) {
        await this.hooks.runPreUpdateHook(container, hookConfig, containerLogger);
      }

      if (isSpecialUpdate) {
        emitFailureFallback = true;
        const selfUpdateOperationId = await this.selfUpdate.prepareSelfUpdateOperation(
          context,
          container,
          containerLogger,
          runtimeContext,
        );
        try {
          await this.selfUpdate.maybeNotifySelfUpdate(
            container,
            containerLogger,
            selfUpdateOperationId,
          );
          const updated = await this.selfUpdate.executeSelfUpdate(
            context,
            container,
            containerLogger,
            selfUpdateOperationId,
            runtimeContext,
          );
          if (!updated) {
            try {
              await this.selfUpdate.markSelfUpdateOperationSkipped(selfUpdateOperationId);
            } catch (markErr: unknown) {
              containerLogger.warn?.(
                `Failed to mark self-update operation ${selfUpdateOperationId} as skipped: ${String((markErr as Error)?.message ?? markErr)}`,
              );
            }
            return {
              updated,
              operationId: selfUpdateOperationId,
            } satisfies SelfUpdateLifecycleResult;
          }
          return {
            updated,
            operationId: selfUpdateOperationId,
          } satisfies SelfUpdateLifecycleResult;
        } catch (e: unknown) {
          const errorMessage = String((e as Error)?.message ?? e);
          try {
            await this.selfUpdate.markSelfUpdateOperationFailed(
              selfUpdateOperationId,
              errorMessage,
            );
          } catch (markErr: unknown) {
            containerLogger.warn?.(
              `Failed to mark self-update operation ${selfUpdateOperationId} as failed: ${String((markErr as Error)?.message ?? markErr)}`,
            );
          }
          throw e;
        }
      }

      let postPullHookInvoked = false;
      let cleanupOperationId = requestedOperationId;
      const postPullHook = async (
        operationId: string,
        imageIdentity?: string,
        options?: PostPullHookOptions,
      ) => {
        postPullHookInvoked = true;
        cleanupOperationId = operationId;
        if (options?.skipSecurityGate !== true) {
          const gateContext = imageIdentity ? { ...context, newImage: imageIdentity } : context;
          // A deferred verification must still run when the caller could not
          // bind an identity (compose dry-run stops before the pull); it then
          // verifies the configured reference exactly as the pre-update path did.
          if (context.deferSignatureVerification) {
            await this.security.verifySignaturePreUpdate(gateContext, container, containerLogger);
          }
          await this.security.scanAndGatePostPull(gateContext, container, containerLogger, {
            operationId,
            setPhase: (phase) => {
              this.runtimeUpdate.setOperationPhase?.(operationId, phase);
            },
          });
        }
        if (deferPreRuntimeUpdateLifecycle) {
          const hookContainer = options?.currentContainerId
            ? { ...container, id: options.currentContainerId }
            : container;
          await this.hooks.runPreUpdateHook(hookContainer, hookConfig, containerLogger);
          await this.runtimeUpdate.runPreRuntimeUpdateLifecycle(
            context,
            container,
            containerLogger,
            runtimeContext,
          );
        }
      };

      if (!deferPreRuntimeUpdateLifecycle) {
        await this.runtimeUpdate.runPreRuntimeUpdateLifecycle(
          context,
          container,
          containerLogger,
          runtimeContext,
        );
      }
      const updated = await this.runtimeUpdate.performContainerUpdate(
        context,
        container,
        containerLogger,
        runtimeContext,
        postPullHook,
      );
      // When the lifecycle is deferred, the post-pull hook carries the security
      // gate, the pre-update hook and the prune/backup step. A subclass that
      // replaces performContainerUpdate without calling the hook skips all three
      // with no message at all, so treat a missed call as a failed update rather
      // than an update nobody gated.
      if (deferPreRuntimeUpdateLifecycle && !postPullHookInvoked) {
        throw new Error(
          `Update of ${this.context.getContainerFullName(container)} deferred its security gate and pre-update hook, but the runtime update never invoked the post-pull hook`,
        );
      }
      if (!updated) {
        return;
      }

      await this.hooks.runPostUpdateHook(container, hookConfig, containerLogger);
      await this.postUpdate.cleanupOldImages(
        context.dockerApi,
        context.registry,
        container,
        containerLogger,
        ...(cleanupOperationId ? [cleanupOperationId] : []),
      );
      const rollbackConfig = this.postUpdate.getRollbackConfig(container);
      // The replacement is running, so failing to watch it does not fail the update.
      try {
        await this.postUpdate.maybeStartAutoRollbackMonitor(
          context.dockerApi,
          container,
          rollbackConfig,
          containerLogger,
        );
      } catch (error: unknown) {
        containerLogger.warn?.(
          `Unable to start rollback monitoring for ${container.name}: ${getErrorMessage(error)}`,
        );
      }

      if (!requestedOperationId) {
        await this.telemetry.emitContainerUpdateApplied({
          containerName: this.context.getContainerFullName(container),
          container: container as import('../../../model/container.js').Container,
        });
      }
      this.postUpdate.pruneOldBackups(container, this.postUpdate.getBackupCount());
    } catch (e: unknown) {
      const errorMessage = String((e as Error)?.message ?? e);
      if (emitFailureFallback || !requestedOperationId) {
        await this.telemetry.emitContainerUpdateFailed({
          containerName: this.context.getContainerFullName(container),
          error: errorMessage,
          container: container as import('../../../model/container.js').Container,
        });
      }
      try {
        this.postUpdate.pruneOldBackups(container, this.postUpdate.getBackupCount());
      } catch (pruneError: unknown) {
        const pruneErrorMessage = String((pruneError as Error)?.message ?? pruneError);
        containerLogger.warn?.(
          `Failed to prune old backups after update failure for ${container.name}: ${pruneErrorMessage}`,
        );
      }
      throw e;
    }
  }
}

export default UpdateLifecycleExecutor;
