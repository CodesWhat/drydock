import type { Request, Response } from 'express';
import {
  getCosignTrustPolicyConfiguration,
  type SecurityConfiguration,
  type SecuritySbomFormat,
} from '../../configuration/index.js';
import type { SecurityScanCycleCompleteEventPayload } from '../../event/index.js';
import {
  type Container,
  type ContainerSecurityState,
  hasCandidateIdentityChanged,
  hasRawUpdate,
} from '../../model/container.js';
import {
  type CosignPolicyDecision,
  type CosignTrustMaterial,
  resolveCosignPolicy,
} from '../../security/cosign-policy.js';
import { isImmutableDigest, runningImageReplaced } from '../../security/digest.js';
import { isSecurityFastLaneEnabled } from '../../security/fast-lane.js';
import type { LocalImageSource } from '../../security/local-image-source.js';
import { applyRelativeVerdict, getFreshRunningScan } from '../../security/relative-gate.js';
import {
  getTrivyDatabaseStatus as getTrivyDatabaseStatusDefault,
  type TrivyDatabaseStatus,
} from '../../security/runtime.js';
import { offloadSbomDocuments } from '../../security/sbom-migration.js';
import type { SbomStorage } from '../../security/sbom-storage.js';
import {
  type ContainerSecuritySbom,
  type ContainerSecurityScan,
  type ContainerSignatureVerification,
  SharedLocalImage,
} from '../../security/scan.js';
import { retainLastGoodScan } from '../../security/scan-retention.js';
import { beginContainerScan } from '../../security/scan-state.js';
import { uuidv7 } from '../../util/uuid.js';
import { API_ERROR_CODES } from '../error-codes.js';
import { sendErrorResponse } from '../error-response.js';
import { enforceApiKeyScope } from '../route-scopes.js';
import { projectScanWithKev } from './container-projection.js';
import { getPathParamValue } from './request-helpers.js';
import {
  getUnpinnedScanSkipReason,
  IMAGE_NOT_PINNED_SKIP_MESSAGE,
  resolveCurrentImageScanTarget,
  resolveCurrentImageSignatureReference,
} from './shared.js';

interface SecurityStoreContainerApi {
  getContainer: (id: string) => Container | undefined;
  getContainerRaw: (id: string) => Container | undefined;
  updateContainer: (container: Container) => Container;
}

interface RegistryAuth {
  username?: string;
  password?: string;
}

interface SecurityAlertPayload {
  containerName: string;
  details: string;
  status?: string;
  summary?: ContainerSecurityScan['summary'];
  blockingCount?: number;
  container?: Container;
  cycleId?: string;
}

interface SecurityHandlerDependencies {
  storeContainer: SecurityStoreContainerApi;
  getSecurityConfiguration: () => SecurityConfiguration;
  SECURITY_SBOM_FORMATS: readonly SecuritySbomFormat[];
  generateImageSbom: (options: {
    image: string;
    auth?: RegistryAuth;
    formats?: SecuritySbomFormat[];
    localImage?: LocalImageSource;
  }) => Promise<ContainerSecuritySbom>;
  scanImageForVulnerabilities: (options: {
    image: string;
    auth?: RegistryAuth;
    localImage?: LocalImageSource;
  }) => Promise<ContainerSecurityScan>;
  /**
   * The source of a locally built image, which has no registry copy and is scanned from an
   * export out of its Docker engine. Resolves undefined for an image a registry holds.
   */
  resolveLocalImageSource?: (container: Container) => LocalImageSource | undefined;
  verifyImageSignature: (options: {
    image: string;
    auth?: RegistryAuth;
    cosign?: CosignTrustMaterial;
  }) => Promise<ContainerSignatureVerification>;
  /**
   * Resolves the per-container cosign trust policy. Without it the labels are
   * ignored (the image they came from can't be inspected), failing closed.
   */
  resolveCosignPolicy?: (container: Container) => Promise<CosignPolicyDecision>;
  emitSecurityAlert: (payload: SecurityAlertPayload) => Promise<void>;
  emitSecurityScanCycleComplete: (payload: SecurityScanCycleCompleteEventPayload) => Promise<void>;
  fullName: (container: Container) => string;
  broadcastScanStarted: (containerId: string) => void;
  broadcastScanCompleted: (containerId: string, status: string) => void;
  redactContainerRuntimeEnv: (container: Container) => Container;
  getErrorMessage: (error: unknown) => string;
  getContainerImageFullName: (container: Container, tagOverride?: string) => string;
  getContainerRegistryAuth: (container: Container) => Promise<RegistryAuth | undefined>;
  sbomStorage: SbomStorage;
  updateDigestScanCache?: (
    digest: string,
    scanResult: ContainerSecurityScan,
    trivyDbUpdatedAt: string,
  ) => void;
  getTrivyDatabaseStatus?: () => Promise<TrivyDatabaseStatus | undefined>;
  /** Shared per-digest scan, the same one the scheduled scan uses. Without it the scan runs alone. */
  scanImageWithDedup?: (
    options: {
      image: string;
      auth?: RegistryAuth;
      localImage?: LocalImageSource;
      digest: string;
      trivyDbUpdatedAt?: string;
      reuseCachedResult?: boolean;
    },
    scanIntervalMs: number,
  ) => Promise<{ scanResult: ContainerSecurityScan; fromCache: boolean }>;
  log: {
    info: (message: string) => void;
    warn: (message: string) => void;
  };
}

const MAX_CONCURRENT_ON_DEMAND_SCANS = 1;
/** How long a request waits for the on-demand slot before it gets a 429. */
export const ON_DEMAND_SLOT_WAIT_TIMEOUT_MS = 120_000;
const SLOT_BUSY_MESSAGE =
  'Another scan or SBOM generation is still running. Try again in a moment.';
const GENERIC_SBOM_ERROR_MESSAGE = 'Error generating SBOM';
const GENERIC_SCAN_ERROR_MESSAGE = 'Security scan failed';

type ResolvedSecurityHandlerContext = Omit<
  SecurityHandlerDependencies,
  'getTrivyDatabaseStatus' | 'resolveCosignPolicy'
> & {
  getTrivyDatabaseStatus: () => Promise<TrivyDatabaseStatus | undefined>;
  resolveCosignPolicy: (container: Container) => Promise<CosignPolicyDecision>;
};

export function createDefaultCosignPolicyResolver(
  getSecurityConfiguration: () => SecurityConfiguration,
  readRunningImageLabels: (
    container: Container,
  ) => Promise<Record<string, string> | undefined> = async () => undefined,
): (container: Container) => Promise<CosignPolicyDecision> {
  return async (container) => {
    const cosign = getSecurityConfiguration().signature.cosign;
    return resolveCosignPolicy({
      containerName: container.name,
      containerLabels: container.labels,
      readImageLabels: () => readRunningImageLabels(container),
      global: {
        key: cosign?.key ?? '',
        identity: cosign?.identity ?? '',
        issuer: cosign?.issuer ?? '',
      },
      policy: getCosignTrustPolicyConfiguration(),
    });
  };
}

function buildSignatureErrorResult(image: string, error: string): ContainerSignatureVerification {
  return {
    verifier: 'cosign',
    image,
    verifiedAt: new Date().toISOString(),
    status: 'error',
    keyless: true,
    signatures: 0,
    error,
  };
}

/**
 * Verify one image against the container's cosign trust policy. Resolves
 * undefined when the policy skips verification, so the caller clears the slot.
 */
async function verifyImageSignatureWithPolicy(options: {
  context: ResolvedSecurityHandlerContext;
  container: Container;
  image: string;
  /** Tried first when set; `image` is the fallback if that finds no signatures. */
  preferredImage?: string;
  auth: RegistryAuth | undefined;
}): Promise<ContainerSignatureVerification | undefined> {
  const { context, container, image, preferredImage, auth } = options;
  let decision: CosignPolicyDecision;
  try {
    decision = await context.resolveCosignPolicy(container);
  } catch (error: unknown) {
    decision = { action: 'error', error: context.getErrorMessage(error), warnings: [] };
  }
  decision.warnings.forEach((warning) => {
    context.log.warn(warning);
  });
  if (decision.action === 'skip') {
    const message = `Signature verification skipped: ${decision.details}`;
    if (decision.reason === 'unconfigured-warn') {
      context.log.warn(message);
    } else {
      context.log.info(message);
    }
    return undefined;
  }
  if (decision.action === 'error') {
    return buildSignatureErrorResult(image, decision.error);
  }
  if (preferredImage) {
    const preferred = await context.verifyImageSignature({
      image: preferredImage,
      auth,
      cosign: decision.material,
    });
    if (preferred.status !== 'unverified') {
      return preferred;
    }
    context.log.info(
      `No signatures found on ${preferredImage}, retrying against ${image} for ${context.fullName(container)}`,
    );
  }
  return context.verifyImageSignature({ image, auth, cosign: decision.material });
}

interface OnDemandScanState {
  inFlightOnDemandScans: number;
  /** Requests waiting for the single on-demand slot, oldest first. */
  waiters: Array<() => void>;
}

/**
 * Take the on-demand slot, waiting in line (bounded) while another SBOM generation or scan holds
 * it. Resolves 'timeout' when the wait runs out and 'disconnected' when the client goes away
 * first, in which case the request never takes the slot. A released slot is handed straight to
 * the next waiter, so the in-flight count never exceeds MAX_CONCURRENT_ON_DEMAND_SCANS.
 * The response's 'close' event is the reliable abort signal: while queued nothing has been sent,
 * so any close means the client left (the request's own 'close' also fires on a normal finish).
 */
function acquireOnDemandSlot(
  scanState: OnDemandScanState,
  res: Response,
): Promise<'acquired' | 'timeout' | 'disconnected'> {
  if (scanState.inFlightOnDemandScans < MAX_CONCURRENT_ON_DEMAND_SCANS) {
    scanState.inFlightOnDemandScans += 1;
    return Promise.resolve('acquired');
  }
  return new Promise((resolve) => {
    const settle = (outcome: 'acquired' | 'timeout' | 'disconnected') => {
      clearTimeout(timer);
      res.off('close', onClose);
      resolve(outcome);
    };
    const leaveQueue = () => {
      scanState.waiters.splice(scanState.waiters.indexOf(waiter), 1);
    };
    const waiter = () => settle('acquired');
    const onClose = () => {
      leaveQueue();
      settle('disconnected');
    };
    const timer = setTimeout(() => {
      leaveQueue();
      settle('timeout');
    }, ON_DEMAND_SLOT_WAIT_TIMEOUT_MS);
    res.once('close', onClose);
    scanState.waiters.push(waiter);
  });
}

function releaseOnDemandSlot(scanState: OnDemandScanState): void {
  const next = scanState.waiters.shift();
  if (next) {
    next();
    return;
  }
  scanState.inFlightOnDemandScans = Math.max(0, scanState.inFlightOnDemandScans - 1);
}

function getEmptyVulnerabilityResponse() {
  return {
    scanner: undefined,
    scannedAt: undefined,
    status: 'not-scanned',
    blockSeverities: [],
    blockingCount: 0,
    summary: {
      unknown: 0,
      low: 0,
      medium: 0,
      high: 0,
      critical: 0,
    },
    vulnerabilities: [],
  };
}

function resolveSbomFormat(
  rawFormat: unknown,
  supportedFormats: readonly SecuritySbomFormat[],
): SecuritySbomFormat | undefined {
  const format = `${rawFormat || 'spdx-json'}`.toLowerCase() as SecuritySbomFormat;
  if (supportedFormats.includes(format)) {
    return format;
  }
  return undefined;
}

async function readStoredSbomDocument(
  context: ResolvedSecurityHandlerContext,
  sbom: ContainerSecuritySbom | undefined,
  format: SecuritySbomFormat,
): Promise<unknown> {
  const ref = sbom?.documentRefs?.[format];
  if (ref) {
    return context.sbomStorage.readDocument(ref, format);
  }
  return sbom?.documents?.[format];
}

/**
 * Get latest vulnerability scan result for a container.
 * @param req
 * @param res
 */
function handleGetContainerVulnerabilities(
  context: ResolvedSecurityHandlerContext,
  req: Request,
  res: Response,
): void {
  const id = getPathParamValue(req.params.id);
  const container = context.storeContainer.getContainer(id);
  if (!container) {
    sendErrorResponse(res, 404, 'Container not found');
    return;
  }
  if (!container.security?.scan) {
    res.status(200).json(getEmptyVulnerabilityResponse());
    return;
  }
  res.status(200).json(projectScanWithKev(container.security.scan));
}

async function handleGetContainerSbom(
  context: ResolvedSecurityHandlerContext,
  scanState: OnDemandScanState,
  req: Request,
  res: Response,
): Promise<void> {
  const id = getPathParamValue(req.params.id);
  const sbomFormat = resolveSbomFormat(req.query.format, context.SECURITY_SBOM_FORMATS);
  if (!sbomFormat) {
    sendErrorResponse(
      res,
      400,
      `Unsupported SBOM format. Supported values: ${context.SECURITY_SBOM_FORMATS.join(', ')}`,
    );
    return;
  }

  const container = context.storeContainer.getContainer(id);
  if (!container) {
    sendErrorResponse(res, 404, 'Container not found');
    return;
  }

  const securityConfiguration = context.getSecurityConfiguration();
  if (
    !securityConfiguration.enabled ||
    !['trivy', 'grype', 'both'].includes(securityConfiguration.scanner || '')
  ) {
    sendErrorResponse(res, 503, 'Security scanner is not configured');
    return;
  }

  const existingSbom = container.security?.sbom;
  let existingSbomDocument: unknown;
  try {
    existingSbomDocument = await readStoredSbomDocument(context, existingSbom, sbomFormat);
  } catch (error: unknown) {
    context.log.info(`Cached SBOM document is unavailable (${context.getErrorMessage(error)})`);
  }
  if (existingSbom?.status === 'generated' && existingSbomDocument) {
    res.status(200).json({
      generator: existingSbom.generator,
      image: existingSbom.image,
      generatedAt: existingSbom.generatedAt,
      format: sbomFormat,
      document: existingSbomDocument,
      error: existingSbom.error,
    });
    return;
  }

  // Past this point the request starts scanner work and writes SBOM state, so
  // it needs the same authority as the on-demand scan route. The route itself
  // is declared `read` so a read-only key can still fetch a stored document.
  if (!enforceApiKeyScope(req, res, 'containers:watch')) {
    return;
  }
  if (!securityConfiguration.sbom.enabled) {
    sendErrorResponse(res, 503, 'SBOM generation is disabled');
    return;
  }
  const sbomSlot = await acquireOnDemandSlot(scanState, res);
  if (sbomSlot === 'disconnected') {
    return;
  }
  if (sbomSlot === 'timeout') {
    sendErrorResponse(res, 429, SLOT_BUSY_MESSAGE);
    return;
  }

  try {
    const { displayImage: image, scanImage } = resolveCurrentImageScanTarget(
      container,
      context.getContainerImageFullName,
    );
    const auth = await context.getContainerRegistryAuth(container);
    const rawSbom = await context.generateImageSbom({
      image: scanImage,
      auth,
      formats: [sbomFormat],
      localImage: context.resolveLocalImageSource?.(container),
    });
    const generatedSbom = { ...rawSbom, image };
    const generatedDocument = generatedSbom.documents?.[sbomFormat];
    const existingSbomState = container.security?.sbom;
    const combinedSbom: ContainerSecuritySbom = {
      ...existingSbomState,
      ...generatedSbom,
      formats: Array.from(
        new Set([...(existingSbomState?.formats || []), ...generatedSbom.formats]),
      ),
      documentRefs: { ...(existingSbomState?.documentRefs || {}) },
      documents: {
        ...(existingSbomState?.documents || {}),
        ...(generatedSbom.documents || {}),
      },
    };
    const sbomResult = await offloadSbomDocuments({
      sbom: combinedSbom,
      storage: context.sbomStorage,
      subjectDigest: container.image?.digest?.value,
    });
    // Re-read the live record after the awaits above and merge only
    // security.sbom onto it, so a watcher poll or update that landed during
    // generation is not reverted. If the row is gone, skip the write rather
    // than resurrecting a removed container.
    const current = context.storeContainer.getContainerRaw(id);
    if (current) {
      context.storeContainer.updateContainer({
        ...current,
        security: {
          ...(current.security || {}),
          sbom: {
            ...current.security?.sbom,
            ...sbomResult,
            documentRefs: sbomResult.documentRefs,
            documents: undefined,
          },
        },
      });
    } else {
      context.log.info(`Skipping SBOM persistence for removed container ${id}`);
    }

    if (sbomResult.status !== 'generated' || !generatedDocument) {
      context.log.info(
        `SBOM generation failed for ${image} (${sbomResult.error || 'unknown SBOM error'})`,
      );
      sendErrorResponse(res, 500, GENERIC_SBOM_ERROR_MESSAGE);
      return;
    }

    res.status(200).json({
      generator: sbomResult.generator,
      image: sbomResult.image,
      generatedAt: sbomResult.generatedAt,
      format: sbomFormat,
      document: generatedDocument,
      error: sbomResult.error,
    });
  } catch (error: unknown) {
    context.log.info(`SBOM generation failed (${context.getErrorMessage(error)})`);
    sendErrorResponse(res, 500, GENERIC_SBOM_ERROR_MESSAGE);
  } finally {
    releaseOnDemandSlot(scanState);
  }
}

interface CurrentImageScanOutcome {
  auth: RegistryAuth | undefined;
  scanResult: ContainerSecurityScan;
  securityPatch: Partial<ContainerSecurityState>;
  alertCount: number;
}

interface CurrentImageScanOptions {
  context: ResolvedSecurityHandlerContext;
  container: Container;
  securityConfiguration: SecurityConfiguration;
  cycleId: string;
  /** Told as soon as the scanner answers, so a later step failing does not change the count. */
  onScanStatus: (status: ContainerSecurityScan['status']) => void;
}

/**
 * A locally built image is exported from its engine once per scan click: the vulnerability
 * scan and the SBOM read the same archive, which is deleted when the scan ends.
 */
async function scanCurrentImage(
  options: CurrentImageScanOptions,
): Promise<CurrentImageScanOutcome> {
  const localSource = options.context.resolveLocalImageSource?.(options.container);
  const localImage = localSource ? new SharedLocalImage(localSource) : undefined;
  try {
    return await scanCurrentImageWithSource(options, localImage);
  } finally {
    await localImage?.release();
  }
}

async function scanCurrentImageWithSource(
  options: CurrentImageScanOptions,
  localImage: SharedLocalImage | undefined,
): Promise<CurrentImageScanOutcome> {
  const { context, container, securityConfiguration, cycleId } = options;
  const target = resolveCurrentImageScanTarget(container, context.getContainerImageFullName);
  const { displayImage: image, scanImage } = target;
  const indexImage = resolveCurrentImageSignatureReference(
    container,
    context.getContainerImageFullName,
  );
  // handleScanContainer refuses a container with no pinned digest before it gets here.
  const pinnedDigest = target.pinnedDigest as string;
  context.log.info(`Running on-demand security scan for ${image}`);
  const auth = await context.getContainerRegistryAuth(container);
  // A manual scan is a deliberate rescan: the user expects fresh findings, so it is never
  // served a cached result (`reuseCachedResult: false`). It only joins a scan of the same
  // digest that is already running (a scheduled, bulk or other manual scan), so two requests
  // for one image share one scanner run. The finished result refreshes the digest cache for
  // scheduled and bulk scans.
  const sharedScan = context.scanImageWithDedup
    ? await context.scanImageWithDedup(
        {
          image: scanImage,
          auth,
          localImage,
          digest: pinnedDigest,
          trivyDbUpdatedAt: (await context.getTrivyDatabaseStatus())?.updatedAt,
          reuseCachedResult: false,
        },
        0,
      )
    : undefined;
  const rawScanResult =
    sharedScan?.scanResult ??
    (await context.scanImageForVulnerabilities({ image: scanImage, auth, localImage }));
  const scanResult = { ...rawScanResult, image, imageDigest: pinnedDigest };
  options.onScanStatus(scanResult.status);
  const currentRecord = context.storeContainer.getContainerRaw(container.id);
  if (currentRecord && runningImageReplaced(container, currentRecord)) {
    // The container moved to a newer image while the scan ran, so this result
    // describes a superseded image. Keep it out of the stored state and alerts.
    context.log.info(
      `Security scan result for container ${container.id} discarded (image changed during the scan)`,
    );
    return { auth, scanResult, securityPatch: {}, alertCount: 0 };
  }
  const securityPatch: Partial<ContainerSecurityState> = { scan: scanResult };

  // Populate the digest scan cache so scheduled scans can benefit
  if (!sharedScan && context.updateDigestScanCache && scanResult.status !== 'error') {
    if (securityConfiguration.scanner === 'trivy') {
      const trivyDbStatus = await context.getTrivyDatabaseStatus();
      context.updateDigestScanCache(pinnedDigest, scanResult, trivyDbStatus?.updatedAt || '');
    }
  }

  let alertCount = 0;
  const summary = scanResult.summary;
  if (summary && (summary.critical > 0 || summary.high > 0)) {
    const details = `critical=${summary.critical}, high=${summary.high}, medium=${summary.medium}, low=${summary.low}, unknown=${summary.unknown}`;
    await context.emitSecurityAlert({
      containerName: context.fullName(container),
      details,
      status: scanResult.status,
      summary,
      blockingCount: scanResult.blockingCount,
      container,
      cycleId,
    });
    alertCount = 1;
  }

  if (securityConfiguration.signature.verify) {
    // A local image has no registry copy: `repo@<image id>` can't exist there, and trying it
    // would send registry credentials for nothing. Clear any signature state from before.
    securityPatch.signature =
      container.image?.isLocalImage === true
        ? undefined
        : await verifyImageSignatureWithPolicy({
            context,
            container,
            image: scanImage,
            // Publishers sign a multi-arch image's index digest, not the platform manifest
            // the scan is pinned to.
            preferredImage: indexImage === scanImage ? undefined : indexImage,
            auth,
          });
  }

  if (securityConfiguration.sbom.enabled) {
    const generatedSbom = await context.generateImageSbom({
      image: scanImage,
      auth,
      formats: securityConfiguration.sbom.formats,
      localImage,
    });
    securityPatch.sbom = await offloadSbomDocuments({
      sbom: { ...generatedSbom, image },
      storage: context.sbomStorage,
      subjectDigest: container.image?.digest?.value,
    });
  }

  return { auth, scanResult, securityPatch, alertCount };
}

async function scanUpdateImage(options: {
  context: ResolvedSecurityHandlerContext;
  container: Container;
  securityConfiguration: SecurityConfiguration;
  auth: RegistryAuth | undefined;
  securityPatch: Partial<ContainerSecurityState>;
}): Promise<void> {
  const { context, container, securityConfiguration, auth, securityPatch } = options;

  // A held update (snoozed, maturity) has no public updateAvailable, but a container on the
  // security fast lane still needs its candidate scanned to find out whether it qualifies.
  const candidateWorthScanning =
    container.updateAvailable || (isSecurityFastLaneEnabled(container) && hasRawUpdate(container));
  if (candidateWorthScanning && container.result?.tag) {
    try {
      // Pin the scan to the candidate digest when there is one: a mutable tag could resolve
      // to a different image mid-scan, and the stamped digest must describe what was scanned.
      const candidateDigest = isImmutableDigest(container.result.digest)
        ? container.result.digest
        : undefined;
      const updateImage = context.getContainerImageFullName(
        container,
        candidateDigest ?? container.result.tag,
      );
      context.log.info(`Running on-demand security scan for update image ${updateImage}`);
      const updateScanResult = await context.scanImageForVulnerabilities({
        image: updateImage,
        auth,
      });
      // Stamp the candidate digest so the scan is recognisable as that candidate's.
      const stampedUpdateScan = candidateDigest
        ? { ...updateScanResult, imageDigest: candidateDigest }
        : updateScanResult;
      // With the relative gate on, judge the candidate against the running image's scan now,
      // so a blocked running image does not hold an update that is no worse than it.
      // Only this run's own scan counts: when the image was replaced mid-scan the patch has
      // none, and the older stored scan describes a superseded image.
      securityPatch.updateScan = securityConfiguration.gate?.allowNoWorse
        ? applyRelativeVerdict(
            stampedUpdateScan,
            getFreshRunningScan(securityPatch.scan, [container]),
          )
        : stampedUpdateScan;

      if (securityConfiguration.signature.verify) {
        securityPatch.updateSignature = await verifyImageSignatureWithPolicy({
          context,
          container,
          image: updateImage,
          auth,
        });
      }

      if (securityConfiguration.sbom.enabled) {
        const generatedUpdateSbom = await context.generateImageSbom({
          image: updateImage,
          auth,
          formats: securityConfiguration.sbom.formats,
        });
        securityPatch.updateSbom = await offloadSbomDocuments({
          sbom: generatedUpdateSbom,
          storage: context.sbomStorage,
          subjectDigest: container.result?.digest,
        });
      }
    } catch (updateError: unknown) {
      context.log.info(
        `Update image scan failed (${context.getErrorMessage(updateError)}), current scan preserved`,
      );
    }
    return;
  }

  // Clear stale update data when no update is available
  securityPatch.updateScan = undefined;
  securityPatch.updateSignature = undefined;
  securityPatch.updateSbom = undefined;
}

function persistAndBroadcast(options: {
  context: ResolvedSecurityHandlerContext;
  id: string;
  container: Container;
  securityPatch: Partial<ContainerSecurityState>;
  status: ContainerSecurityScan['status'];
  res: Response;
}): void {
  const { context, id, container, securityPatch, status, res } = options;

  // Re-fetch the current store record at write-back time rather than
  // merging onto the pre-scan `container` snapshot the caller captured.
  // Current/update-image scans (plus optional signature/SBOM checks) can
  // run for seconds to minutes, so by the time we persist, a watcher poll
  // may have legitimately advanced result/updateAvailable/updateDetectedAt/
  // maturityGatePendingSince. Spreading the stale snapshot would silently
  // revert those fields and reset the maturity soak clock.
  const current = context.storeContainer.getContainerRaw(id);
  if (!current) {
    // Container removed or recreated under a new id while the scan was
    // in flight — skip the write rather than resurrecting a zombie
    // record with the stale pre-scan snapshot.
    context.broadcastScanCompleted(id, status);
    sendErrorResponse(res, 404, 'Container not found');
    return;
  }

  // `scanUpdateImage` computes updateScan/updateSignature/updateSbom against the
  // PRE-scan candidate (`container.result.tag`). Re-fetching `current` above makes
  // `result` live again, so if a watcher advanced the candidate mid-scan those three
  // keys would now be attached to a different image than the one they describe —
  // reporting the old candidate's CVEs, signature, and SBOM against the new pending
  // update. Before this write-back re-fetch existed the snapshot and the patch were
  // at least consistently stale together; making `result` live is what splits them.
  //
  // When the candidate has moved, clear the three update-image keys instead of
  // applying them. Anything already stored describes the superseded candidate too,
  // so clearing is correct in both directions and matches how `scanUpdateImage`
  // already clears them when no update is available. The next scan repopulates them
  // against the current candidate. Current-image `scan`/`signature`/`sbom` are
  // unaffected: those describe the running image, not the update candidate.
  const candidateMoved = hasCandidateIdentityChanged(container.result, current.result);
  let patchToApply = candidateMoved
    ? { ...securityPatch, updateScan: undefined, updateSignature: undefined, updateSbom: undefined }
    : securityPatch;
  if (candidateMoved) {
    context.log.info(
      `Update candidate for container ${id} changed during the scan; discarding update-image scan results`,
    );
  }
  // The signature and SBOM steps run after the current-image scan returned, so
  // the container can still move to a newer image before this write. Results
  // for the superseded image must not replace what the store now holds.
  if (runningImageReplaced(container, current)) {
    const { scan: _scan, signature: _signature, sbom: _sbom, ...rest } = patchToApply;
    patchToApply = rest;
  }

  // A failed current-image scan keeps the last good record. Merged only here, so the relative
  // gate never takes that older record as this run's baseline.
  if (patchToApply.scan) {
    patchToApply = {
      ...patchToApply,
      scan: retainLastGoodScan(current.security?.scan, patchToApply.scan),
    };
  }

  const containerToStore = {
    ...current,
    security: {
      ...(current.security || {}),
      ...patchToApply,
    },
  };
  const updatedContainer = context.storeContainer.updateContainer(containerToStore);

  context.broadcastScanCompleted(id, status);
  res.status(200).json(context.redactContainerRuntimeEnv(updatedContainer));
}

async function handleScanContainer(
  context: ResolvedSecurityHandlerContext,
  scanState: OnDemandScanState,
  req: Request,
  res: Response,
): Promise<void> {
  const id = getPathParamValue(req.params.id);
  const container = context.storeContainer.getContainer(id);
  if (!container) {
    sendErrorResponse(res, 404, 'Container not found');
    return;
  }

  const securityConfiguration = context.getSecurityConfiguration();
  if (
    !securityConfiguration.enabled ||
    !['trivy', 'grype', 'both'].includes(securityConfiguration.scanner || '')
  ) {
    sendErrorResponse(res, 400, 'Security scanner is not configured');
    return;
  }

  // A scan of a mutable tag could not be tied to the running image and would be discarded, so
  // refuse it up front instead of running the scanner first.
  const skipReason = getUnpinnedScanSkipReason(container);
  if (skipReason) {
    context.log.info(`Security scan skipped for container ${id} (${skipReason})`);
    sendErrorResponse(res, 409, {
      code: API_ERROR_CODES.IMAGE_NOT_PINNED,
      message: IMAGE_NOT_PINNED_SKIP_MESSAGE,
      details: { reason: skipReason },
    });
    return;
  }

  const scanSlot = await acquireOnDemandSlot(scanState, res);
  if (scanSlot === 'disconnected') {
    return;
  }
  if (scanSlot === 'timeout') {
    sendErrorResponse(res, 429, SLOT_BUSY_MESSAGE);
    return;
  }

  const cycleId = uuidv7();
  const startedAt = new Date().toISOString();
  context.broadcastScanStarted(id);
  const releaseScanState = beginContainerScan(id);

  let alertCount = 0;
  let scannedCount = 0;
  try {
    const {
      auth,
      scanResult,
      securityPatch,
      alertCount: scanAlertCount,
    } = await scanCurrentImage({
      context,
      container,
      securityConfiguration,
      cycleId,
      onScanStatus: (status) => {
        scannedCount = status === 'error' ? 0 : 1;
      },
    });
    alertCount = scanAlertCount;
    await scanUpdateImage({
      context,
      container,
      securityConfiguration,
      auth,
      securityPatch,
    });
    persistAndBroadcast({
      context,
      id,
      container,
      securityPatch,
      status: scanResult.status,
      res,
    });
  } catch (error: unknown) {
    context.log.info(`Security scan failed (${context.getErrorMessage(error)})`);
    context.broadcastScanCompleted(id, 'error');
    sendErrorResponse(res, 500, GENERIC_SCAN_ERROR_MESSAGE);
  } finally {
    releaseScanState();
    releaseOnDemandSlot(scanState);
    const completedAt = new Date().toISOString();
    await context.emitSecurityScanCycleComplete({
      cycleId,
      scannedCount,
      failedCount: 1 - scannedCount,
      alertCount,
      scope: 'on-demand-single',
      startedAt,
      completedAt,
    });
  }
}

export function createSecurityHandlers(dependencies: SecurityHandlerDependencies) {
  const context: ResolvedSecurityHandlerContext = {
    ...dependencies,
    getTrivyDatabaseStatus: dependencies.getTrivyDatabaseStatus ?? getTrivyDatabaseStatusDefault,
    resolveCosignPolicy:
      dependencies.resolveCosignPolicy ??
      createDefaultCosignPolicyResolver(dependencies.getSecurityConfiguration),
  };
  const scanState: OnDemandScanState = {
    inFlightOnDemandScans: 0,
    waiters: [],
  };

  return {
    getContainerVulnerabilities(req: Request, res: Response) {
      handleGetContainerVulnerabilities(context, req, res);
    },
    getContainerSbom(req: Request, res: Response) {
      return handleGetContainerSbom(context, scanState, req, res);
    },
    scanContainer(req: Request, res: Response) {
      return handleScanContainer(context, scanState, req, res);
    },
  };
}
