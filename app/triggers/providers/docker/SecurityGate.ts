import {
  getCosignTrustPolicyConfiguration as getCosignTrustPolicyConfigurationDefault,
  type SecurityConfiguration,
  type SecuritySbomFormat,
} from '../../../configuration/index.js';
import type { Container } from '../../../model/container.js';
import { buildImageReference } from '../../../registries/image-reference.js';
import {
  type CosignPolicyDecision,
  type CosignTrustMaterial,
  resolveCosignPolicy as resolveCosignPolicyDefault,
} from '../../../security/cosign-policy.js';
import type { LocalImageSource } from '../../../security/local-image-source.js';
import { applyRelativeVerdict, getFreshRunningScan } from '../../../security/relative-gate.js';
import {
  type ContainerSecuritySbom,
  type ContainerSecurityScan,
  type ContainerSignatureVerification,
  type ContainerVulnerabilitySummary,
  SharedLocalImage,
} from '../../../security/scan.js';
import {
  platformFromImageInspect,
  ScanPlatformMismatchError,
} from '../../../security/scan-platform.js';
import { getErrorMessage } from '../../../util/error.js';
import { resolveFunctionDependencies } from './dependency-constructor.js';
import { isDockerReadTimeout, readWithDeadline } from './docker-read-deadline.js';
import { parseGateMode, SECURITY_GATE_LABEL } from './security-gate-label.js';
import TriggerPipelineError from './TriggerPipelineError.js';

const DEFAULT_SCAN_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h
/**
 * An operation that waits for a scan slot is refreshed this often, or twice per
 * active-operation TTL when that is configured shorter.
 */
const MAX_OPERATION_TOUCH_INTERVAL_MS = 30_000;
const MIN_OPERATION_TOUCH_INTERVAL_MS = 1_000;
const GATE_LABEL = SECURITY_GATE_LABEL;

type SecurityContainer = Container;
type SecurityState = SecurityContainer['security'];
type PersistedSecurityState = NonNullable<SecurityState>;

type SecurityFailureCode =
  | 'security-signature-blocked'
  | 'security-signature-failed'
  | 'security-scan-failed'
  | 'security-scan-blocked';

const SECURITY_FAILURE_AUDIT_CODES = [
  'security-signature-blocked',
  'security-signature-failed',
  'security-scan-failed',
  'security-scan-blocked',
] as const satisfies readonly SecurityFailureCode[];

function isSecurityFailureCode(code: string): code is SecurityFailureCode {
  return SECURITY_FAILURE_AUDIT_CODES.includes(code as SecurityFailureCode);
}

type SecurityStatePatchFields = Partial<
  Pick<PersistedSecurityState, 'scan' | 'signature' | 'sbom'>
>;

export type SecurityStatePatch =
  | ({ slot: 'current' } & SecurityStatePatchFields)
  | ({ slot: 'update' } & SecurityStatePatchFields);

type SecurityGateLogger = {
  debug?: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
};

type DockerApiLike = {
  getImage: (name: string) => {
    inspect: () => Promise<{
      RepoDigests?: string[];
      Os?: string;
      Architecture?: string;
      Variant?: string;
    }>;
    remove: () => Promise<void>;
  };
};

type SecurityGateUpdateContext = {
  newImage: string;
  auth: SecurityScannerRequest['auth'];
  dockerApi?: DockerApiLike;
  /**
   * A locally built image, read from the engine instead of a registry. Its results are
   * never stored as the container's update candidate, which is a registry image.
   */
  localImage?: LocalImageSource;
};

type SecurityScannerRequest = {
  image: string;
  platform?: string;
  auth?: unknown;
  localImage?: LocalImageSource;
  retryTransient?: boolean;
  cosign?: CosignTrustMaterial;
};

type SignatureScanResult = ContainerSignatureVerification;
type VulnerabilitySummary = ContainerVulnerabilitySummary;
type VulnerabilityScanResult = ContainerSecurityScan;
type SbomResult = ContainerSecuritySbom;

type SecurityAlertPayload = {
  containerName: string;
  details: string;
  status: string;
  summary: VulnerabilitySummary;
  blockingCount: number;
  container: SecurityContainer;
};

type AuthLike = SecurityScannerRequest['auth'];

type ScanImageWithDedupFn = (
  options: {
    image: string;
    platform?: string;
    auth?: AuthLike;
    digest: string;
    trivyDbUpdatedAt?: string;
    retryTransient?: boolean;
    requireIdentifiedDatabase?: boolean;
  },
  scanIntervalMs: number,
) => Promise<{ scanResult: VulnerabilityScanResult; fromCache: boolean }>;

type PruneImageFn = (image: string, dockerApi: DockerApiLike | undefined) => Promise<void>;

type SecurityGateDependencies = {
  getSecurityConfiguration: () => SecurityConfiguration;
  verifyImageSignature: (request: SecurityScannerRequest) => Promise<SignatureScanResult>;
  scanImageForVulnerabilities: (
    request: SecurityScannerRequest,
  ) => Promise<VulnerabilityScanResult>;
  generateImageSbom: (
    request: SecurityScannerRequest & { formats: SecuritySbomFormat[] },
  ) => Promise<SbomResult>;
  getContainer: (containerId: string) => SecurityContainer | undefined;
  updateContainer: (container: SecurityContainer) => void;
  cacheSecurityState: (
    watcher: string,
    containerName: string,
    securityState: SecurityState,
  ) => void;
  emitSecurityAlert: (payload: SecurityAlertPayload) => Promise<void>;
  fullName: (container: SecurityContainer) => string;
  recordSecurityAudit: (
    action: string,
    container: SecurityContainer,
    status: 'success' | 'error' | 'info',
    details: string,
  ) => void;
  // Optional scan-cache short-circuit dependencies
  scanImageWithDedup?: ScanImageWithDedupFn;
  getTrivyDbUpdatedAt?: () => Promise<string | undefined>;
  getScanIntervalMs?: () => number;
  pruneImage?: PruneImageFn;
  offloadSbom?: (sbom: SbomResult, subjectDigest?: string) => Promise<SbomResult>;
  /** Restarts an active update operation's TTL clock; a finished one is left alone. */
  touchOperation?: (operationId: string) => void;
  getOperationActiveTtlMs?: () => number;
  /**
   * Labels of the image the running container was created from, read by image
   * ID. Resolves undefined when they cannot be read. Without it a
   * `dd.security.gate=off` label can't be shown to be the operator's, so it is
   * ignored.
   */
  readRunningImageLabels?: (
    container: SecurityContainer,
  ) => Promise<Record<string, string> | undefined>;
  /** Per-container cosign trust policy resolver. Defaults to the real one. */
  resolveCosignPolicy?: typeof resolveCosignPolicyDefault;
  getCosignTrustPolicyConfiguration?: typeof getCosignTrustPolicyConfigurationDefault;
};

type SecurityGateConstructorOptions = Omit<
  SecurityGateDependencies,
  | 'recordSecurityAudit'
  | 'scanImageWithDedup'
  | 'getTrivyDbUpdatedAt'
  | 'getScanIntervalMs'
  | 'pruneImage'
  | 'offloadSbom'
  | 'touchOperation'
  | 'getOperationActiveTtlMs'
  | 'readRunningImageLabels'
  | 'resolveCosignPolicy'
  | 'getCosignTrustPolicyConfiguration'
> & {
  recordSecurityAudit?: SecurityGateDependencies['recordSecurityAudit'];
  scanImageWithDedup?: SecurityGateDependencies['scanImageWithDedup'];
  getTrivyDbUpdatedAt?: SecurityGateDependencies['getTrivyDbUpdatedAt'];
  getScanIntervalMs?: SecurityGateDependencies['getScanIntervalMs'];
  pruneImage?: SecurityGateDependencies['pruneImage'];
  offloadSbom?: SecurityGateDependencies['offloadSbom'];
  touchOperation?: SecurityGateDependencies['touchOperation'];
  getOperationActiveTtlMs?: SecurityGateDependencies['getOperationActiveTtlMs'];
  readRunningImageLabels?: SecurityGateDependencies['readRunningImageLabels'];
  resolveCosignPolicy?: SecurityGateDependencies['resolveCosignPolicy'];
  getCosignTrustPolicyConfiguration?: SecurityGateDependencies['getCosignTrustPolicyConfiguration'];
};

const REQUIRED_SECURITY_GATE_DEPENDENCY_KEYS = [
  'getSecurityConfiguration',
  'verifyImageSignature',
  'scanImageForVulnerabilities',
  'generateImageSbom',
  'getContainer',
  'updateContainer',
  'cacheSecurityState',
  'emitSecurityAlert',
  'fullName',
] as const;

function mapSecurityStatePatch(securityPatch: SecurityStatePatch): Partial<PersistedSecurityState> {
  const mappedPatch: Partial<PersistedSecurityState> = {};
  const isUpdateSlot = securityPatch.slot === 'update';

  if ('scan' in securityPatch) {
    if (isUpdateSlot) {
      mappedPatch.updateScan = securityPatch.scan;
    } else {
      mappedPatch.scan = securityPatch.scan;
    }
  }
  if ('signature' in securityPatch) {
    if (isUpdateSlot) {
      mappedPatch.updateSignature = securityPatch.signature;
    } else {
      mappedPatch.signature = securityPatch.signature;
    }
  }
  if ('sbom' in securityPatch) {
    if (isUpdateSlot) {
      mappedPatch.updateSbom = securityPatch.sbom;
    } else {
      mappedPatch.sbom = securityPatch.sbom;
    }
  }

  return mappedPatch;
}

class SecurityGate {
  securityConfig: Pick<SecurityGateDependencies, 'getSecurityConfiguration'>;

  scanners: Pick<
    SecurityGateDependencies,
    'verifyImageSignature' | 'scanImageForVulnerabilities' | 'generateImageSbom'
  >;

  stateStore: Pick<
    SecurityGateDependencies,
    'getContainer' | 'updateContainer' | 'cacheSecurityState'
  >;

  telemetry: Pick<
    SecurityGateDependencies,
    'emitSecurityAlert' | 'fullName' | 'recordSecurityAudit'
  >;

  scanCache: {
    scanImageWithDedup?: ScanImageWithDedupFn;
    getTrivyDbUpdatedAt?: () => Promise<string | undefined>;
    getScanIntervalMs?: () => number;
    pruneImage?: PruneImageFn;
  };

  offloadSbom: NonNullable<SecurityGateDependencies['offloadSbom']>;

  touchOperation: NonNullable<SecurityGateDependencies['touchOperation']>;

  getOperationActiveTtlMs: NonNullable<SecurityGateDependencies['getOperationActiveTtlMs']>;

  readRunningImageLabels: NonNullable<SecurityGateDependencies['readRunningImageLabels']>;

  resolveCosignPolicy: NonNullable<SecurityGateDependencies['resolveCosignPolicy']>;

  getCosignTrustPolicyConfiguration: NonNullable<
    SecurityGateDependencies['getCosignTrustPolicyConfiguration']
  >;

  constructor(options: SecurityGateConstructorOptions) {
    const dependencies = resolveFunctionDependencies<SecurityGateDependencies>(options, {
      requiredKeys: REQUIRED_SECURITY_GATE_DEPENDENCY_KEYS,
      defaults: {
        recordSecurityAudit: () => undefined,
      },
      componentName: 'SecurityGate',
    });
    this.securityConfig = {
      getSecurityConfiguration: dependencies.getSecurityConfiguration,
    };
    this.scanners = {
      verifyImageSignature: dependencies.verifyImageSignature,
      scanImageForVulnerabilities: dependencies.scanImageForVulnerabilities,
      generateImageSbom: dependencies.generateImageSbom,
    };
    this.stateStore = {
      getContainer: dependencies.getContainer,
      updateContainer: dependencies.updateContainer,
      cacheSecurityState: dependencies.cacheSecurityState,
    };
    this.telemetry = {
      emitSecurityAlert: dependencies.emitSecurityAlert,
      fullName: dependencies.fullName,
      recordSecurityAudit: dependencies.recordSecurityAudit,
    };
    this.scanCache = {
      scanImageWithDedup: options.scanImageWithDedup,
      getTrivyDbUpdatedAt: options.getTrivyDbUpdatedAt,
      getScanIntervalMs: options.getScanIntervalMs,
      pruneImage: options.pruneImage,
    };
    this.offloadSbom = options.offloadSbom ?? (async (sbom) => sbom);
    this.touchOperation = options.touchOperation ?? (() => undefined);
    this.getOperationActiveTtlMs =
      options.getOperationActiveTtlMs ?? (() => Number.POSITIVE_INFINITY);
    this.readRunningImageLabels = options.readRunningImageLabels ?? (async () => undefined);
    this.resolveCosignPolicy = options.resolveCosignPolicy ?? resolveCosignPolicyDefault;
    this.getCosignTrustPolicyConfiguration =
      options.getCosignTrustPolicyConfiguration ?? getCosignTrustPolicyConfigurationDefault;
  }

  createSecurityFailure(code: SecurityFailureCode, message: string): TriggerPipelineError {
    return new TriggerPipelineError(code, message, {
      source: 'SecurityGate',
    });
  }

  getSecurityFailureAuditAction(code: string): SecurityFailureCode | undefined {
    return isSecurityFailureCode(code) ? code : undefined;
  }

  recordSecurityFailure(container: SecurityContainer, error: { code: string; message: string }) {
    const action = this.getSecurityFailureAuditAction(error.code);
    if (!action) {
      return;
    }
    this.telemetry.recordSecurityAudit(action, container, 'error', error.message);
  }

  async persistSecurityState(
    container: SecurityContainer,
    securityPatch: SecurityStatePatch,
    logContainer: SecurityGateLogger,
  ): Promise<void> {
    try {
      const mappedPatch = mapSecurityStatePatch(securityPatch);
      const containerCurrent = this.stateStore.getContainer(container.id);
      const containerWithSecurity = {
        ...(containerCurrent || container),
        security: {
          ...((containerCurrent || container).security || {}),
          ...mappedPatch,
        },
      };
      this.stateStore.updateContainer(containerWithSecurity);
      this.stateStore.cacheSecurityState(
        container.watcher,
        container.name,
        containerWithSecurity.security,
      );
    } catch (e: unknown) {
      logContainer.warn(`Unable to persist security state (${getErrorMessage(e)})`);
    }
  }

  shouldRunSecurityGate(securityConfiguration: SecurityConfiguration): boolean {
    return securityConfiguration.enabled;
  }

  getContainerGateModeOverride(container: SecurityContainer): 'on' | 'off' | undefined {
    return parseGateMode(container.labels?.[GATE_LABEL]);
  }

  /**
   * The per-container gate override that counts as the operator's. Docker
   * merges an image's baked-in labels into every container created from it, so
   * a `dd.security.gate=off` on the container can be the image publisher's
   * rather than the operator's. An `off` is honored only when the image the
   * container was created from, read by image ID, doesn't carry the same
   * value. If that image can't be read, the label can't be attributed, so it is
   * ignored too. `on` only tightens the gate and is always honored.
   */
  async resolveGateModeOverride(
    container: SecurityContainer,
    logContainer?: SecurityGateLogger,
  ): Promise<'on' | 'off' | undefined> {
    const labelMode = this.getContainerGateModeOverride(container);
    if (labelMode !== 'off') {
      return labelMode;
    }

    let imageLabels: Record<string, string> | undefined;
    try {
      imageLabels = await this.readRunningImageLabels(container);
    } catch {
      imageLabels = undefined;
    }
    if (imageLabels === undefined) {
      logContainer?.warn(
        `Ignoring ${GATE_LABEL}=off on container ${container.name}: the image it was created from could not be inspected, so it could not be established that the label is yours. The security gate stays on. Set DD_SECURITY_GATE_MODE=off to disable the gate globally.`,
      );
      return undefined;
    }
    if (parseGateMode(imageLabels[GATE_LABEL]) === 'off') {
      logContainer?.warn(
        `Ignoring ${GATE_LABEL}=off on container ${container.name}: it comes from the image, not the container. The security gate stays on. Set DD_SECURITY_GATE_MODE=off to disable the gate globally.`,
      );
      return undefined;
    }
    return 'off';
  }

  /**
   * Resolve the effective vulnerability-scan gate mode for this container.
   * An operator-set container label `dd.security.gate=on|off` overrides the
   * global `DD_SECURITY_GATE_MODE` setting; unrecognised values and labels
   * baked into the image fall back to the global default ('on'). When the gate
   * is on, the lifecycle scans first and blocks on configured block-severities.
   * When off, the scan is skipped for this container: the operator has
   * explicitly accepted unscanned updates.
   */
  async getEffectiveGateMode(
    container: SecurityContainer,
    securityConfiguration: SecurityConfiguration,
    logContainer?: SecurityGateLogger,
  ): Promise<'on' | 'off'> {
    const labelMode = await this.resolveGateModeOverride(container, logContainer);
    if (labelMode) {
      return labelMode;
    }
    return securityConfiguration.gate?.mode ?? 'on';
  }

  /** Whether an update of this container is scanned and held to the scan's verdict. */
  async isScanGateActive(
    container: SecurityContainer,
    logContainer?: SecurityGateLogger,
  ): Promise<boolean> {
    const securityConfiguration = this.securityConfig.getSecurityConfiguration();
    return (
      this.shouldRunSecurityGate(securityConfiguration) &&
      (await this.getEffectiveGateMode(container, securityConfiguration, logContainer)) === 'on'
    );
  }

  getGateDisabledAuditDetails(
    labelMode: 'on' | 'off' | undefined,
    securityConfiguration: SecurityConfiguration,
  ): string {
    if (labelMode === 'off') {
      return 'Security scan skipped because dd.security.gate=off is set on the container';
    }

    if (securityConfiguration.gate?.mode === 'off') {
      return 'Security scan skipped because DD_SECURITY_GATE_MODE=off is configured globally';
    }

    return 'Security scan skipped because the effective security gate mode is off';
  }

  private async persistCandidateState(
    context: SecurityGateUpdateContext,
    container: SecurityContainer,
    securityPatch: SecurityStatePatch,
    logContainer: SecurityGateLogger,
  ): Promise<void> {
    if (!context.localImage) {
      await this.persistSecurityState(container, securityPatch, logContainer);
    }
  }

  async resolveCosignDecision(
    container: SecurityContainer,
    securityConfiguration: SecurityConfiguration,
  ): Promise<CosignPolicyDecision> {
    const cosign = securityConfiguration.signature.cosign;
    try {
      return await this.resolveCosignPolicy({
        containerName: container.name,
        containerLabels: container.labels,
        readImageLabels: () => this.readRunningImageLabels(container),
        global: {
          key: cosign?.key ?? '',
          identity: cosign?.identity ?? '',
          issuer: cosign?.issuer ?? '',
        },
        policy: this.getCosignTrustPolicyConfiguration(),
      });
    } catch (e: unknown) {
      return { action: 'error', error: getErrorMessage(e), warnings: [] };
    }
  }

  async maybeVerifyImageSignatureForUpdate(
    context: SecurityGateUpdateContext,
    container: SecurityContainer,
    logContainer: SecurityGateLogger,
    securityConfiguration: SecurityConfiguration,
  ): Promise<void> {
    if (!securityConfiguration.signature.verify) {
      return;
    }

    const decision = await this.resolveCosignDecision(container, securityConfiguration);
    decision.warnings.forEach((warning) => {
      logContainer.warn(warning);
    });
    if (decision.action === 'skip') {
      await this.persistCandidateState(
        context,
        container,
        { slot: 'update', signature: undefined },
        logContainer,
      );
      const details = `Signature verification skipped: ${decision.details}`;
      if (decision.reason === 'unconfigured-warn') {
        logContainer.warn(details);
      } else {
        logContainer.info(details);
      }
      this.telemetry.recordSecurityAudit('security-scan-skipped', container, 'info', details);
      return;
    }
    if (decision.action === 'error') {
      const reason = `Image signature verification failed: ${decision.error}`;
      await this.persistCandidateState(
        context,
        container,
        {
          slot: 'update',
          signature: {
            verifier: 'cosign',
            image: context.newImage,
            verifiedAt: new Date().toISOString(),
            status: 'error',
            keyless: true,
            signatures: 0,
            error: decision.error,
          },
        },
        logContainer,
      );
      throw this.createSecurityFailure('security-signature-failed', reason);
    }

    if (context.localImage) {
      throw this.createSecurityFailure(
        'security-signature-blocked',
        'Image signature verification is required for this container, and a local build has no registry signature to verify',
      );
    }

    logContainer.info(`Verifying image signature for candidate image ${context.newImage}`);
    const signatureResult = await this.scanners.verifyImageSignature({
      image: context.newImage,
      auth: context.auth,
      cosign: decision.material,
    });
    await this.persistSecurityState(
      container,
      { slot: 'update', signature: signatureResult },
      logContainer,
    );

    if (signatureResult.status === 'verified') {
      this.telemetry.recordSecurityAudit(
        'security-signature-verified',
        container,
        'success',
        `Image signature verified (${signatureResult.signatures} signatures)`,
      );
      return;
    }

    const details = `Image signature verification failed: ${
      signatureResult.error || 'no valid signatures found'
    }`;
    throw this.createSecurityFailure(
      signatureResult.status === 'unverified'
        ? 'security-signature-blocked'
        : 'security-signature-failed',
      details,
    );
  }

  async inspectImage(image: string, dockerApi: DockerApiLike | undefined) {
    if (!dockerApi) {
      return undefined;
    }
    try {
      return await readWithDeadline(
        dockerApi.getImage(image).inspect(),
        `Inspect of image ${image}`,
      );
    } catch (error: unknown) {
      // Without this read the platform of the scanned image goes unchecked.
      if (isDockerReadTimeout(error)) {
        throw error;
      }
      return undefined;
    }
  }

  async resolveImageDigest(
    image: string,
    dockerApi: DockerApiLike | undefined,
  ): Promise<string | undefined> {
    const inspected = await this.inspectImage(image, dockerApi);
    return inspected?.RepoDigests?.[0]?.split('@')[1];
  }

  async scanImageForUpdate(
    context: SecurityGateUpdateContext,
    container: SecurityContainer,
    logContainer: SecurityGateLogger,
  ): Promise<VulnerabilityScanResult> {
    logContainer.info(`Running security scan for candidate image ${context.newImage}`);

    if (context.localImage) {
      return this.scanners.scanImageForVulnerabilities({
        image: context.newImage,
        localImage: context.localImage,
        retryTransient: true,
      });
    }

    const { scanImageWithDedup, getTrivyDbUpdatedAt, getScanIntervalMs } = this.scanCache;

    const inspected = await this.inspectImage(context.newImage, context.dockerApi);
    const platform = platformFromImageInspect(inspected);
    if (!platform && context.dockerApi) {
      logContainer.debug?.(
        `Target daemon reported no platform for ${context.newImage}; scanning without a platform`,
      );
    }

    if (scanImageWithDedup) {
      const digest = inspected?.RepoDigests?.[0]?.split('@')[1];
      if (digest) {
        const trivyDbUpdatedAt = getTrivyDbUpdatedAt ? await getTrivyDbUpdatedAt() : undefined;
        const scanIntervalMs = getScanIntervalMs ? getScanIntervalMs() : DEFAULT_SCAN_INTERVAL_MS;
        const { scanResult, fromCache } = await scanImageWithDedup(
          {
            image: context.newImage,
            ...(platform ? { platform } : {}),
            auth: context.auth,
            digest,
            trivyDbUpdatedAt,
            retryTransient: true,
            requireIdentifiedDatabase: true,
          },
          scanIntervalMs,
        );
        if (fromCache) {
          logContainer.info('Using cached scan result');
        }
        await this.persistSecurityState(
          container,
          { slot: 'update', scan: scanResult },
          logContainer,
        );
        return scanResult;
      }
    }

    const scanResult = await this.scanners.scanImageForVulnerabilities({
      image: context.newImage,
      ...(platform ? { platform } : {}),
      auth: context.auth,
      retryTransient: true,
    });
    await this.persistSecurityState(container, { slot: 'update', scan: scanResult }, logContainer);
    return scanResult;
  }

  async maybeGenerateSbomForUpdate(
    context: SecurityGateUpdateContext,
    container: SecurityContainer,
    logContainer: SecurityGateLogger,
    securityConfiguration: SecurityConfiguration,
  ): Promise<void> {
    if (!securityConfiguration.sbom.enabled) {
      return;
    }

    logContainer.info(`Generating SBOM for candidate image ${context.newImage}`);
    const { localImage } = context;
    const inspected = localImage
      ? undefined
      : await this.inspectImage(context.newImage, context.dockerApi).catch((error: unknown) => {
          // Only a stalled read gets this far, and the SBOM can do without it.
          logContainer.warn((error as Error).message);
          return undefined;
        });
    const platform = platformFromImageInspect(inspected);
    const generatedSbom = await this.scanners.generateImageSbom({
      image: context.newImage,
      ...(platform ? { platform } : {}),
      ...(localImage ? { localImage } : { auth: context.auth }),
      formats: securityConfiguration.sbom.formats,
    });
    const subjectDigest = localImage?.imageId ?? inspected?.RepoDigests?.[0]?.split('@')[1];
    const sbomResult = await this.offloadSbom(generatedSbom, subjectDigest);
    await this.persistCandidateState(
      context,
      container,
      { slot: 'update', sbom: sbomResult },
      logContainer,
    );

    if (sbomResult.status === 'error') {
      this.telemetry.recordSecurityAudit(
        'security-sbom-failed',
        container,
        'error',
        `SBOM generation failed: ${sbomResult.error || 'unknown SBOM error'}`,
      );
      return;
    }

    const generatedMessage = `SBOM generated (${sbomResult.formats.join(', ')})`;
    if (sbomResult.error) {
      const missingFormats = securityConfiguration.sbom.formats.filter(
        (format) => !sbomResult.formats.includes(format),
      );
      this.telemetry.recordSecurityAudit(
        'security-sbom-generated',
        container,
        'error',
        `${generatedMessage} but not ${missingFormats.join(', ')}: ${sbomResult.error}`,
      );
      return;
    }

    this.telemetry.recordSecurityAudit(
      'security-sbom-generated',
      container,
      'success',
      generatedMessage,
    );
  }

  formatScanSummary(summary: VulnerabilitySummary): string {
    return `critical=${summary.critical}, high=${summary.high}, medium=${summary.medium}, low=${summary.low}, unknown=${summary.unknown}`;
  }

  getCurrentImageReference(container: SecurityContainer): string | undefined {
    const image = container.image;
    if (!image?.registry?.url || !image.name || !image.tag?.value) {
      return undefined;
    }
    return buildImageReference(image.registry.url, image.name, image.tag.value);
  }

  applyRelativeGate(
    container: SecurityContainer,
    scanResult: VulnerabilityScanResult,
    securityConfiguration: SecurityConfiguration,
  ): VulnerabilityScanResult {
    if (!securityConfiguration.gate?.allowNoWorse || scanResult.status !== 'blocked') {
      return scanResult;
    }

    const currentContainer = this.stateStore.getContainer(container.id) || container;
    const currentScan = currentContainer.security?.scan || container.security?.scan;
    return applyRelativeVerdict(
      scanResult,
      getFreshRunningScan(currentScan, [currentContainer, container]),
    );
  }

  maybeEmitHighSeverityAlert(
    container: SecurityContainer,
    scanResult: VulnerabilityScanResult,
    details: string,
  ): void {
    const summary = scanResult.summary;
    if (summary.critical === 0 && summary.high === 0) {
      return;
    }

    // Fire-and-forget: notification dispatch is owned by the notification
    // outbox layer (with retry/DLQ) — blocking the update lifecycle on
    // sequential notifier delivery is the original v1.5 stall bug.
    void this.telemetry
      .emitSecurityAlert({
        containerName: this.telemetry.fullName(container),
        details,
        status: scanResult.status,
        summary,
        blockingCount: scanResult.blockingCount,
        container,
      })
      .catch(() => undefined);
  }

  throwIfScanFailed(scanResult: VulnerabilityScanResult): void {
    if (scanResult.status !== 'error') {
      return;
    }

    throw this.createSecurityFailure(
      'security-scan-failed',
      `Security scan failed: ${scanResult.error || 'unknown scanner error'}`,
    );
  }

  throwIfScanBlocked(scanResult: VulnerabilityScanResult, details: string): void {
    if (scanResult.status !== 'blocked') {
      return;
    }

    const scanNeeded =
      scanResult.relativeGate?.reason === 'current-scan-unavailable'
        ? '. The relative gate had no current scan of the running image to compare with. Run a security scan on this container, then update again.'
        : '';
    throw this.createSecurityFailure(
      'security-scan-blocked',
      `Security scan blocked update (${scanResult.blockingCount} vulnerabilities matched block severities: ${scanResult.blockSeverities.join(', ')}). Summary: ${details}${scanNeeded}`,
    );
  }

  async evaluateScanOutcome(
    container: SecurityContainer,
    scanResult: VulnerabilityScanResult,
  ): Promise<void> {
    this.throwIfScanFailed(scanResult);
    const details = this.formatScanSummary(scanResult.summary);
    this.maybeEmitHighSeverityAlert(container, scanResult, details);
    this.throwIfScanBlocked(scanResult, details);
    if (scanResult.relativeGate?.decision === 'passed') {
      this.telemetry.recordSecurityAudit(
        'security-scan-passed-relative',
        container,
        'success',
        `Security scan passed because the candidate is no worse than current. Candidate: ${details}. Current: ${this.formatScanSummary(scanResult.relativeGate.currentSummary as VulnerabilitySummary)}`,
      );
    } else {
      this.telemetry.recordSecurityAudit(
        'security-scan-passed',
        container,
        'success',
        `Security scan passed. Summary: ${details}`,
      );
    }
  }

  async verifySignaturePreUpdate(
    context: SecurityGateUpdateContext,
    container: SecurityContainer,
    logContainer: SecurityGateLogger,
  ): Promise<void> {
    const securityConfiguration = this.securityConfig.getSecurityConfiguration();
    if (!this.shouldRunSecurityGate(securityConfiguration)) {
      return;
    }
    if (!securityConfiguration.signature.verify) {
      return;
    }
    try {
      await this.maybeVerifyImageSignatureForUpdate(
        context,
        container,
        logContainer,
        securityConfiguration,
      );
    } catch (error: unknown) {
      if (TriggerPipelineError.isTriggerPipelineError(error)) {
        this.recordSecurityFailure(container, error as { code: string; message: string });
      }
      throw error;
    }
  }

  /** Refresh the update's operation while it waits. Returns what stops the refreshing. */
  keepOperationAlive(
    operationId: string | undefined,
    logContainer: SecurityGateLogger,
  ): () => void {
    if (!operationId) {
      return () => undefined;
    }
    const intervalMs = Math.max(
      MIN_OPERATION_TOUCH_INTERVAL_MS,
      Math.min(MAX_OPERATION_TOUCH_INTERVAL_MS, this.getOperationActiveTtlMs() / 2),
    );
    const timer = setInterval(() => {
      try {
        this.touchOperation(operationId);
      } catch (error: unknown) {
        logContainer.warn(
          `Unable to refresh update operation ${operationId} (${getErrorMessage(error)})`,
        );
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }

  async scanAndGatePostPull(
    context: SecurityGateUpdateContext,
    container: SecurityContainer,
    logContainer: SecurityGateLogger,
    options: {
      /** The update's operation, kept from expiring while its scan waits. */
      operationId?: string;
      setPhase?: (phase: 'scanning' | 'sbom-generating') => void;
      /** A recreation from a build. `scanRequired` means a blocker was set aside for it. */
      builtImage?: { scanRequired: boolean; onScanPassed?: () => void };
    } = {},
  ): Promise<void> {
    const securityConfiguration = this.securityConfig.getSecurityConfiguration();
    const scanRequired = options.builtImage?.scanRequired === true;
    if (!this.shouldRunSecurityGate(securityConfiguration)) {
      if (scanRequired) {
        throw this.createSecurityFailure(
          'security-scan-blocked',
          'Security scan blocked update: the built image has to be scanned, and scanning is off',
        );
      }
      return;
    }

    const labelMode = scanRequired
      ? 'on'
      : await this.resolveGateModeOverride(container, logContainer);
    const gateMode = labelMode ?? securityConfiguration.gate?.mode ?? 'on';
    if (gateMode === 'off') {
      logContainer.info(
        'Security gate disabled for this container (dd.security.gate=off or DD_SECURITY_GATE_MODE=off); skipping scan',
      );
      this.telemetry.recordSecurityAudit(
        'security-scan-skipped',
        container,
        'info',
        this.getGateDisabledAuditDetails(labelMode, securityConfiguration),
      );
      return;
    }

    // One export feeds the scanners and the SBOM generator, and this gate owns it.
    const localImage = context.localImage ? new SharedLocalImage(context.localImage) : undefined;
    const scanContext = localImage ? { ...context, localImage } : context;
    const stopKeepingAlive = this.keepOperationAlive(options.operationId, logContainer);
    try {
      options.setPhase?.('scanning');
      let rawScanResult: VulnerabilityScanResult;
      try {
        rawScanResult = await this.scanImageForUpdate(scanContext, container, logContainer);
      } catch (error: unknown) {
        if (error instanceof ScanPlatformMismatchError) {
          // The scanner looked at a different platform than the one that will run, so its
          // verdict says nothing about this update. Refuse it whatever the availability policy.
          throw this.createSecurityFailure(
            'security-scan-blocked',
            `Security scan blocked update: scanner scanned ${error.scanned} but the target runs ${error.expected}, so the result cannot vouch for this image`,
          );
        }
        throw error;
      }
      const scanResult = this.applyRelativeGate(container, rawScanResult, securityConfiguration);
      if (scanResult !== rawScanResult) {
        await this.persistCandidateState(
          scanContext,
          container,
          { slot: 'update', scan: scanResult },
          logContainer,
        );
      }
      if (securityConfiguration.sbom.enabled) {
        options.setPhase?.('sbom-generating');
        await this.maybeGenerateSbomForUpdate(
          scanContext,
          container,
          logContainer,
          securityConfiguration,
        );
      }
      if (
        scanResult.status === 'error' &&
        securityConfiguration.availabilityPolicy === 'warn' &&
        !scanRequired
      ) {
        this.telemetry.recordSecurityAudit(
          'security-scan-skipped',
          container,
          'error',
          `Security scan unavailable; update allowed by DD_SECURITY_AVAILABILITY_POLICY=warn: ${scanResult.error || 'unknown scanner error'}`,
        );
        return;
      }
      await this.evaluateScanOutcome(container, scanResult);
      options.builtImage?.onScanPassed?.();
    } catch (error: unknown) {
      if (TriggerPipelineError.isTriggerPipelineError(error)) {
        const pipelineError = error as TriggerPipelineError;
        this.recordSecurityFailure(container, pipelineError);
        // A blocked local build is the user's own image, so it is never removed here.
        if (
          pipelineError.code === 'security-scan-blocked' &&
          securityConfiguration.prune?.onBlock &&
          !context.localImage
        ) {
          try {
            await this.scanCache.pruneImage?.(context.newImage, context.dockerApi);
          } catch {
            logContainer.warn(`Failed to prune blocked image ${context.newImage}`);
          }
        }
      }
      throw error;
    } finally {
      stopKeepingAlive();
      await localImage?.release();
    }
  }

  async maybeScanAndGateUpdate(
    context: SecurityGateUpdateContext,
    container: SecurityContainer,
    logContainer: SecurityGateLogger,
  ): Promise<void> {
    await this.verifySignaturePreUpdate(context, container, logContainer);
    await this.scanAndGatePostPull(context, container, logContainer);
  }
}

export default SecurityGate;
