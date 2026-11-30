import crypto from 'node:crypto';
import {
  probeSelfContainerIdentity,
  resolveSelfContainerIdentity,
  type SelfContainerIdentity,
  type SelfContainerProbe,
} from './SelfContainerIdentity.js';
import {
  executeSelfUpdateTransition,
  findDockerSocketBind as findDockerSocketBindFromSpec,
} from './SelfUpdateTransitionShared.js';
import {
  clearSelfUpdateHelperCompletion,
  waitForSelfUpdateHelperCompletion,
} from './self-update-helper-completion.js';
import type {
  SelfUpdateConfiguration,
  SelfUpdateContainerRef,
  SelfUpdateContainerSpec,
  SelfUpdateCreatedContainer,
  SelfUpdateDockerApi,
  SelfUpdateExecutionContext,
  SelfUpdateLogger,
  SelfUpdateObservedHelperRuntime,
  SelfUpdateRuntimeConfigManager,
} from './self-update-types.js';

const SELF_UPDATE_ACK_TIMEOUT_MS = 3_000;

export type SelfUpdateClassification = 'current' | 'peer' | 'indeterminate';

interface SelfUpdateStartingPayload {
  opId: string;
  requiresAck: boolean;
  ackTimeoutMs: number;
  startedAt: string;
}

interface SelfUpdateOrchestratorDependencies {
  getConfiguration: () => SelfUpdateConfiguration;
  runtimeConfigManager: SelfUpdateRuntimeConfigManager;
  pullImage: (
    dockerApi: SelfUpdateDockerApi,
    auth: unknown,
    newImage: string,
    logContainer: SelfUpdateLogger,
    container?: SelfUpdateContainerRef,
  ) => Promise<void>;
  cloneContainer: (
    currentContainerSpec: SelfUpdateContainerSpec,
    newImage: string,
    cloneRuntimeConfigOptions: Record<string, unknown>,
  ) => Record<string, unknown>;
  createContainer: (
    dockerApi: SelfUpdateDockerApi,
    containerToCreateInspect: Record<string, unknown>,
    oldContainerName: string,
    logContainer: SelfUpdateLogger,
  ) => Promise<SelfUpdateCreatedContainer>;
  insertContainerImageBackup: (
    context: SelfUpdateExecutionContext,
    container: SelfUpdateContainerRef,
  ) => void;
  emitSelfUpdateStarting: (payload: SelfUpdateStartingPayload) => Promise<void>;
  createOperationId: () => string;
  resolveFinalizeUrl: () => string;
  resolveFinalizeSecret: (operationId: string) => string;
  resolveSelfContainerIdentity: (dockerApi: unknown) => Promise<SelfContainerIdentity | null>;
  probeSelfContainerIdentity: (dockerApi: unknown) => Promise<SelfContainerProbe>;
  finalizeObservedHelperOperation: (
    operationId: string,
    status: 'succeeded' | 'rolled-back' | 'failed',
    lastError?: string,
  ) => Promise<void> | void;
}

interface SelfUpdateOrchestratorConstructorOptions {
  getConfiguration?: SelfUpdateOrchestratorDependencies['getConfiguration'];
  runtimeConfigManager?: SelfUpdateOrchestratorDependencies['runtimeConfigManager'];
  pullImage?: (
    dockerApi: SelfUpdateDockerApi,
    auth: unknown,
    newImage: string,
    logContainer: SelfUpdateLogger,
    container?: SelfUpdateContainerRef,
  ) => unknown;
  cloneContainer?: (
    currentContainerSpec: SelfUpdateContainerSpec,
    newImage: string,
    cloneRuntimeConfigOptions: Record<string, unknown>,
  ) => unknown;
  createContainer?: (
    dockerApi: SelfUpdateDockerApi,
    containerToCreateInspect: Record<string, unknown>,
    oldContainerName: string,
    logContainer: SelfUpdateLogger,
  ) => unknown;
  insertContainerImageBackup?: SelfUpdateOrchestratorDependencies['insertContainerImageBackup'];
  emitSelfUpdateStarting?: SelfUpdateOrchestratorDependencies['emitSelfUpdateStarting'];
  createOperationId?: SelfUpdateOrchestratorDependencies['createOperationId'];
  resolveFinalizeUrl?: SelfUpdateOrchestratorDependencies['resolveFinalizeUrl'];
  resolveFinalizeSecret?: (operationId: string) => string;
  resolveSelfContainerIdentity?: (dockerApi: unknown) => Promise<SelfContainerIdentity | null>;
  probeSelfContainerIdentity?: (dockerApi: unknown) => Promise<SelfContainerProbe>;
  finalizeObservedHelperOperation?: SelfUpdateOrchestratorDependencies['finalizeObservedHelperOperation'];
  waitForObservedHelperCompletion?: typeof waitForSelfUpdateHelperCompletion;
  resolveObserverNetworkMode?: () => Promise<string>;
  resolveObservedHelperRuntime?: (
    context: SelfUpdateExecutionContext,
    container: SelfUpdateContainerRef,
  ) => Promise<SelfUpdateObservedHelperRuntime>;
  resolveHelperImage?: (
    container: SelfUpdateContainerRef,
  ) => string | undefined | Promise<string | undefined>;
  touchOperation?: (operationId: string) => void;
}

function missingDependency(dependencyName: string): never {
  throw new TypeError(`SelfUpdateOrchestrator requires dependency "${dependencyName}"`);
}

class SelfUpdateOrchestrator {
  getConfiguration: SelfUpdateOrchestratorDependencies['getConfiguration'];

  runtimeConfigManager: SelfUpdateOrchestratorDependencies['runtimeConfigManager'];

  pullImage: SelfUpdateOrchestratorDependencies['pullImage'];

  cloneContainer: SelfUpdateOrchestratorDependencies['cloneContainer'];

  createContainer: SelfUpdateOrchestratorDependencies['createContainer'];

  insertContainerImageBackup: SelfUpdateOrchestratorDependencies['insertContainerImageBackup'];

  emitSelfUpdateStarting: SelfUpdateOrchestratorDependencies['emitSelfUpdateStarting'];

  createOperationId: SelfUpdateOrchestratorDependencies['createOperationId'];

  resolveFinalizeUrl: SelfUpdateOrchestratorDependencies['resolveFinalizeUrl'];

  resolveFinalizeSecret: SelfUpdateOrchestratorDependencies['resolveFinalizeSecret'];

  resolveSelfContainerIdentity: SelfUpdateOrchestratorDependencies['resolveSelfContainerIdentity'];

  probeSelfContainerIdentity: SelfUpdateOrchestratorDependencies['probeSelfContainerIdentity'];

  finalizeObservedHelperOperation: SelfUpdateOrchestratorDependencies['finalizeObservedHelperOperation'];

  waitForObservedHelperCompletion: typeof waitForSelfUpdateHelperCompletion;

  resolveObserverNetworkMode: () => Promise<string>;

  resolveObservedHelperRuntime: (
    context: SelfUpdateExecutionContext,
    container: SelfUpdateContainerRef,
  ) => Promise<SelfUpdateObservedHelperRuntime>;

  private readonly selfUpdateClassifications = new WeakMap<object, SelfUpdateClassification>();

  resolveHelperImage?: (
    container: SelfUpdateContainerRef,
  ) => string | undefined | Promise<string | undefined>;

  touchOperation?: (operationId: string) => void;

  constructor(options: SelfUpdateOrchestratorConstructorOptions = {}) {
    this.getConfiguration = options.getConfiguration || (() => ({}));
    this.runtimeConfigManager = options.runtimeConfigManager || {
      getCloneRuntimeConfigOptions: async () =>
        missingDependency('runtimeConfigManager.getCloneRuntimeConfigOptions'),
    };
    this.pullImage =
      (options.pullImage as SelfUpdateOrchestratorDependencies['pullImage']) ||
      (async (..._args: Parameters<SelfUpdateOrchestratorDependencies['pullImage']>) =>
        missingDependency('pullImage'));
    this.cloneContainer =
      (options.cloneContainer as SelfUpdateOrchestratorDependencies['cloneContainer']) ||
      ((..._args: Parameters<SelfUpdateOrchestratorDependencies['cloneContainer']>) =>
        missingDependency('cloneContainer'));
    this.createContainer =
      (options.createContainer as SelfUpdateOrchestratorDependencies['createContainer']) ||
      (async (..._args: Parameters<SelfUpdateOrchestratorDependencies['createContainer']>) =>
        missingDependency('createContainer'));
    this.insertContainerImageBackup = options.insertContainerImageBackup || (() => undefined);
    this.emitSelfUpdateStarting = options.emitSelfUpdateStarting || (() => Promise.resolve());
    this.createOperationId = options.createOperationId || (() => crypto.randomUUID());
    this.resolveFinalizeUrl =
      options.resolveFinalizeUrl ||
      (() => 'http://127.0.0.1:3000/api/v1/internal/self-update/finalize');
    this.resolveFinalizeSecret =
      options.resolveFinalizeSecret ||
      ((_operationId: string) => 'missing-self-update-finalize-secret');
    this.resolveSelfContainerIdentity =
      options.resolveSelfContainerIdentity ||
      ((dockerApi) => resolveSelfContainerIdentity(dockerApi as never));
    this.probeSelfContainerIdentity =
      options.probeSelfContainerIdentity ||
      ((dockerApi) => probeSelfContainerIdentity(dockerApi as never));
    this.finalizeObservedHelperOperation =
      options.finalizeObservedHelperOperation ||
      (() => missingDependency('finalizeObservedHelperOperation'));
    this.waitForObservedHelperCompletion =
      options.waitForObservedHelperCompletion || waitForSelfUpdateHelperCompletion;
    this.resolveObserverNetworkMode =
      options.resolveObserverNetworkMode ||
      (async () => missingDependency('resolveObserverNetworkMode'));
    this.resolveObservedHelperRuntime =
      options.resolveObservedHelperRuntime ||
      (async () => missingDependency('resolveObservedHelperRuntime'));
    this.resolveHelperImage = options.resolveHelperImage;
    this.touchOperation = options.touchOperation;
  }

  async classifySelfUpdate(
    container: SelfUpdateContainerRef,
    dockerApi: unknown,
    identityScope: 'authoritative' | 'peer' = 'authoritative',
  ): Promise<SelfUpdateClassification> {
    const imageName = container.image?.name;
    if (imageName !== 'drydock' && !imageName?.endsWith('/drydock')) {
      this.selfUpdateClassifications.set(container, 'peer');
      return 'peer';
    }
    if (identityScope === 'peer') {
      this.selfUpdateClassifications.set(container, 'peer');
      return 'peer';
    }

    let selfContainerIdentity: SelfContainerIdentity | null;
    try {
      selfContainerIdentity = await this.resolveSelfContainerIdentity(dockerApi);
    } catch {
      selfContainerIdentity = null;
    }
    if (!selfContainerIdentity) {
      this.selfUpdateClassifications.set(container, 'indeterminate');
      return 'indeterminate';
    }

    return this.classifySelfUpdateFromIdentity(container, selfContainerIdentity);
  }

  classifySelfUpdateFromIdentity(
    container: SelfUpdateContainerRef,
    selfContainerIdentity: SelfContainerIdentity,
  ): SelfUpdateClassification {
    const containerId = typeof container.id === 'string' ? container.id.trim() : '';
    const containerName =
      typeof container.name === 'string' ? container.name.trim().replace(/^\/+/, '') : '';
    const identityId = selfContainerIdentity.id.trim();
    const identityName = selfContainerIdentity.name.trim().replace(/^\/+/, '');
    if ((!containerId && !containerName) || !identityId || !identityName) {
      this.selfUpdateClassifications.set(container, 'indeterminate');
      return 'indeterminate';
    }
    const idMatches =
      containerId === identityId ||
      (/^[a-f0-9]{12,64}$/i.test(containerId) &&
        /^[a-f0-9]{12,64}$/i.test(identityId) &&
        (containerId.startsWith(identityId) || identityId.startsWith(containerId)));
    const classification: SelfUpdateClassification =
      idMatches || (!!containerName && containerName === identityName) ? 'current' : 'peer';
    this.selfUpdateClassifications.set(container, classification);
    return classification;
  }

  /**
   * Classify a Drydock-image candidate whose watcher reaches its daemon over TCP.
   * The candidate is only a peer when this process is proven absent from that
   * daemon; unproven identity stays indeterminate so the update is refused.
   */
  async classifySelfUpdateOverWatcherApi(
    container: SelfUpdateContainerRef,
    dockerApi: unknown,
  ): Promise<SelfUpdateClassification> {
    let probe: SelfContainerProbe;
    try {
      probe = await this.probeSelfContainerIdentity(dockerApi);
    } catch {
      probe = { status: 'unknown' };
    }
    if (probe.status === 'found') {
      return this.classifySelfUpdateFromIdentity(container, probe.identity);
    }
    if (probe.status === 'absent') {
      return this.classifySelfUpdate(container, undefined, 'peer');
    }
    return this.classifySelfUpdateAsIndeterminate(container);
  }

  classifySelfUpdateAsIndeterminate(container: SelfUpdateContainerRef): SelfUpdateClassification {
    this.selfUpdateClassifications.set(container, 'indeterminate');
    return 'indeterminate';
  }

  isSelfUpdate(container: SelfUpdateContainerRef): boolean {
    return this.selfUpdateClassifications.get(container) === 'current';
  }

  getSelfUpdateClassification(
    container: SelfUpdateContainerRef,
  ): SelfUpdateClassification | undefined {
    return this.selfUpdateClassifications.get(container);
  }

  clearSelfUpdateClassification(container: SelfUpdateContainerRef): void {
    this.selfUpdateClassifications.delete(container);
  }

  isInfrastructureUpdate(container: SelfUpdateContainerRef): boolean {
    const labels = (container as { labels?: Record<string, string> }).labels;
    return !!labels && typeof labels === 'object' && labels['dd.update.mode'] === 'infrastructure';
  }

  findDockerSocketBind(spec: SelfUpdateContainerSpec | undefined): string | undefined {
    return findDockerSocketBindFromSpec(spec);
  }

  async maybeNotify(
    container: SelfUpdateContainerRef,
    logContainer: SelfUpdateLogger,
    operationId?: string,
  ): Promise<void> {
    if (!this.isSelfUpdate(container)) {
      return;
    }

    if (this.getConfiguration()?.dryrun) {
      logContainer.info('Self-update UI notification skipped because dry-run mode is enabled');
      return;
    }

    logContainer.info('Self-update detected — notifying UI before proceeding');
    await this.emitSelfUpdateStarting({
      opId: operationId || this.createOperationId(),
      requiresAck: true,
      ackTimeoutMs: SELF_UPDATE_ACK_TIMEOUT_MS,
      startedAt: new Date().toISOString(),
    });
  }

  async execute(
    context: SelfUpdateExecutionContext,
    container: SelfUpdateContainerRef,
    logContainer: SelfUpdateLogger,
    operationId?: string,
  ): Promise<boolean> {
    const classification =
      this.getSelfUpdateClassification(container) ||
      (await this.classifySelfUpdate(container, context.dockerApi));
    if (classification === 'indeterminate') {
      throw new Error('Drydock container identity is indeterminate; refusing unsafe update');
    }
    const resolveHelperImage = this.resolveHelperImage;
    return executeSelfUpdateTransition(
      {
        getConfiguration: this.getConfiguration,
        findDockerSocketBind: this.findDockerSocketBind.bind(this),
        insertContainerImageBackup: this.insertContainerImageBackup,
        pullImage: this.pullImage,
        getCloneRuntimeConfigOptions: this.runtimeConfigManager.getCloneRuntimeConfigOptions.bind(
          this.runtimeConfigManager,
        ),
        cloneContainer: this.cloneContainer,
        createContainer: this.createContainer,
        createOperationId: this.createOperationId,
        resolveFinalizeUrl: this.resolveFinalizeUrl,
        resolveFinalizeSecret: this.resolveFinalizeSecret,
        resolveHelperImage: resolveHelperImage ? () => resolveHelperImage(container) : undefined,
        touchOperation: this.touchOperation,
        observeHelperCompletion:
          classification === 'peer' && this.isInfrastructureUpdate(container),
        finalizeObservedHelperOperation: this.finalizeObservedHelperOperation,
        waitForObservedHelperCompletion: this.waitForObservedHelperCompletion,
        clearObservedHelperCompletion: clearSelfUpdateHelperCompletion,
        resolveObservedHelperRuntime: this.resolveObservedHelperRuntime,
      },
      context,
      container,
      logContainer,
      operationId,
    );
  }
}

export default SelfUpdateOrchestrator;
