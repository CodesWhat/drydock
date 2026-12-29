import type { Request, Response } from 'express';
import type { SecurityConfiguration } from '../../configuration/index.js';
import type { SecurityScanCycleCompleteEventPayload } from '../../event/index.js';
import type { Container } from '../../model/container.js';
import { runningImageReplaced } from '../../security/digest.js';
import type { LocalImageSource } from '../../security/local-image-source.js';
import type { TrivyDatabaseStatus } from '../../security/runtime.js';
import type { ContainerSecurityScan } from '../../security/scan.js';
import { normalizeScanConcurrency } from '../../security/scan-concurrency.js';
import { retainLastGoodScan } from '../../security/scan-retention.js';
import { beginContainerScan } from '../../security/scan-state.js';
import { uuidv7 } from '../../util/uuid.js';
import { sendErrorResponse } from '../error-response.js';
import type { BulkScanProgress } from '../sse.js';
import { getUnpinnedScanSkipReason, resolveCurrentImageScanTarget } from './shared.js';

// Matches WATCH_CONTAINERS_MAX_IDS in handlers/actions.ts deliberately. The cap
// matters even more here: each accepted id drives a vulnerability scan rather
// than a watch, so an unbounded array is unbounded scanning work.
const BULK_SCAN_MAX_IDS = 200;

const VALID_SEVERITY_VALUES = ['critical', 'high', 'all'] as const;
type SeverityFilter = (typeof VALID_SEVERITY_VALUES)[number];

interface BulkSecurityAlertPayload {
  containerName: string;
  details: string;
  status?: string;
  summary?: ContainerSecurityScan['summary'];
  blockingCount?: number;
  container?: Container;
  cycleId?: string;
}

interface BulkSecurityStoreApi {
  getAllContainers: () => Container[];
  getContainer: (id: string) => Container | undefined;
  getContainerRaw: (id: string) => Container | undefined;
  updateContainer: (container: Container) => Container;
}

interface BulkSecurityHandlerDependencies {
  storeContainer: BulkSecurityStoreApi;
  getSecurityConfiguration: () => SecurityConfiguration;
  scanImageForVulnerabilities: (options: {
    image: string;
    auth?: { username?: string; password?: string };
    localImage?: LocalImageSource;
    background?: boolean;
  }) => Promise<ContainerSecurityScan>;
  /** Source of a locally built image, scanned from the Docker engine instead of a registry. */
  resolveLocalImageSource?: (container: Container) => LocalImageSource | undefined;
  emitSecurityAlert: (payload: BulkSecurityAlertPayload) => Promise<void>;
  emitSecurityScanCycleComplete: (payload: SecurityScanCycleCompleteEventPayload) => Promise<void>;
  fullName: (container: Container) => string;
  broadcastScanStarted: (containerId: string, cycleId?: string) => void;
  broadcastScanCompleted: (
    containerId: string,
    status: string,
    cycleId?: string,
    progress?: BulkScanProgress,
  ) => void;
  getContainerImageFullName: (container: Container, tagOverride?: string) => string;
  getContainerRegistryAuth: (
    container: Container,
  ) => Promise<{ username?: string; password?: string } | undefined>;
  getErrorMessage: (error: unknown) => string;
  updateDigestScanCache?: (
    digest: string,
    scanResult: ContainerSecurityScan,
    trivyDbUpdatedAt: string,
  ) => void;
  getTrivyDatabaseStatus?: () => Promise<TrivyDatabaseStatus | undefined>;
  /** Shared per-digest scan, the same one the scheduled scan uses. Without it each container scans alone. */
  scanImageWithDedup?: (
    options: {
      image: string;
      auth?: { username?: string; password?: string };
      localImage?: LocalImageSource;
      digest: string;
      trivyDbUpdatedAt?: string;
      background?: boolean;
    },
    scanIntervalMs: number,
  ) => Promise<{ scanResult: ContainerSecurityScan; fromCache: boolean }>;
  /** Scheduled-scan interval; a cached digest result is reusable while it is younger than this. */
  getScanIntervalMs?: () => number;
  log: {
    info: (message: string) => void;
    error: (message: string) => void;
  };
}

interface ParsedBulkScanBody {
  containerIds?: string[];
  severity?: SeverityFilter;
  requestId?: string;
}

function parseBulkScanBody(
  body: unknown,
): { parsed: ParsedBulkScanBody } | { error: string; status: 400 } {
  if (body === null || body === undefined || (typeof body === 'object' && !Array.isArray(body))) {
    const parsed: ParsedBulkScanBody = {};
    if (!body || typeof body !== 'object') {
      return { parsed };
    }
    const requestBody = body as Record<string, unknown>;
    const allowedKeys = new Set(['containerIds', 'severity', 'requestId']);
    const unknownKeys = Object.keys(requestBody).filter((k) => !allowedKeys.has(k));
    if (unknownKeys.length > 0) {
      return { error: `Unknown request properties: ${unknownKeys.join(', ')}`, status: 400 };
    }

    if (requestBody.requestId !== undefined) {
      if (
        typeof requestBody.requestId !== 'string' ||
        !/^[a-f0-9]{32}$/.test(requestBody.requestId)
      ) {
        return { error: 'requestId must be 32 lowercase hexadecimal characters', status: 400 };
      }
      parsed.requestId = requestBody.requestId;
    }

    // Validate containerIds
    if (requestBody.containerIds !== undefined) {
      if (!Array.isArray(requestBody.containerIds)) {
        return { error: 'containerIds must be an array of strings', status: 400 };
      }
      if (requestBody.containerIds.length > BULK_SCAN_MAX_IDS) {
        return {
          error: `containerIds must contain at most ${BULK_SCAN_MAX_IDS} entries`,
          status: 400,
        };
      }
      const normalized: string[] = [];
      const seenIds = new Set<string>();
      for (const id of requestBody.containerIds) {
        if (typeof id !== 'string' || id.trim() === '') {
          return { error: 'containerIds must be an array of non-empty strings', status: 400 };
        }
        const normalizedId = id.trim();
        if (seenIds.has(normalizedId)) {
          continue;
        }
        seenIds.add(normalizedId);
        normalized.push(normalizedId);
      }
      parsed.containerIds = normalized;
    }

    // Validate severity
    if (requestBody.severity !== undefined) {
      if (!VALID_SEVERITY_VALUES.includes(requestBody.severity as SeverityFilter)) {
        return {
          error: `severity must be one of: ${VALID_SEVERITY_VALUES.join(', ')}`,
          status: 400,
        };
      }
      parsed.severity = requestBody.severity as SeverityFilter;
    }

    return { parsed };
  }

  return { error: 'Request body must be a JSON object', status: 400 };
}

function shouldEmitAlert(
  summary: ContainerSecurityScan['summary'] | undefined,
  severity: SeverityFilter,
): boolean {
  if (!summary) return false;
  if (severity === 'critical') {
    return summary.critical > 0;
  }
  // 'high' and 'all' both use the standard threshold
  return summary.critical > 0 || summary.high > 0;
}

async function runConcurrently<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const iterator = items[Symbol.iterator]();
  let done = false;

  async function worker(): Promise<void> {
    while (!done) {
      if (signal?.aborted) {
        done = true;
        return;
      }
      const next = iterator.next();
      if (next.done) {
        done = true;
        return;
      }
      await fn(next.value);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
}

async function readTrivyDatabaseUpdatedAt(
  deps: BulkSecurityHandlerDependencies,
): Promise<string | undefined> {
  try {
    return (await deps.getTrivyDatabaseStatus?.())?.updatedAt;
  } catch {
    return undefined;
  }
}

interface BulkScanOptions {
  containers: Container[];
  cycleId: string;
  requestId?: string;
  startedAt: string;
  severity: SeverityFilter;
  /** DD_SECURITY_SCAN_CONCURRENCY: containers worked on at once; the scans share one limit. */
  concurrency: number;
  signal?: AbortSignal;
}

async function runBulkScan(
  deps: BulkSecurityHandlerDependencies,
  options: BulkScanOptions,
): Promise<void> {
  const { containers, cycleId, requestId, startedAt, severity, concurrency, signal } = options;
  let alertCount = 0;
  let completedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  // Replicas of one locally built image would each export it from the engine and scan it, so
  // one scan per watcher and image id serves them all. The promise is stored before it is
  // awaited, so containers in the same wave and in later waves reuse it.
  const localImageScans = new Map<string, Promise<ContainerSecurityScan>>();

  try {
    await runConcurrently(
      containers,
      concurrency,
      async (container) => {
        const containerId = container.id;
        // A scan of a mutable tag could not be tied to the running image and would be
        // discarded, so skip the container before the scanner runs.
        const skipReason = getUnpinnedScanSkipReason(container);
        if (skipReason) {
          deps.log.info(`Bulk scan skipped for container ${containerId} (${skipReason})`);
          completedCount += 1;
          skippedCount += 1;
          if (requestId) {
            deps.broadcastScanCompleted(containerId, 'skipped', cycleId, {
              requestId,
              completedCount,
              scheduledCount: containers.length,
            });
          } else {
            deps.broadcastScanCompleted(containerId, 'skipped', cycleId);
          }
          return;
        }
        deps.broadcastScanStarted(containerId, cycleId);
        const releaseScanState = beginContainerScan(containerId);
        let status = 'error';
        let superseded = false;
        try {
          const target = resolveCurrentImageScanTarget(container, deps.getContainerImageFullName);
          const { displayImage, scanImage } = target;
          // A container with no pinned digest was skipped above.
          const pinnedDigest = target.pinnedDigest as string;
          const auth = await deps.getContainerRegistryAuth(container);
          const localImage = deps.resolveLocalImageSource?.(container);
          // Background, so update-gate and manual scans get a free scan slot first.
          const scanOptions = { image: scanImage, auth, localImage, background: true };
          // Bulk scans share one scanner run per image digest with the scheduled scan, so
          // containers on the same image (and a fresh cached result, under the scheduled
          // interval and scanner-fingerprint rules) are not scanned twice. Unlike a single
          // manual scan, bulk may be served that cache.
          const sharedScan = deps.scanImageWithDedup
            ? await deps.scanImageWithDedup(
                {
                  ...scanOptions,
                  digest: pinnedDigest,
                  trivyDbUpdatedAt: await readTrivyDatabaseUpdatedAt(deps),
                },
                deps.getScanIntervalMs?.() ?? 0,
              )
            : undefined;
          let rawScanResult = sharedScan?.scanResult;
          if (!rawScanResult) {
            let scanRequest: Promise<ContainerSecurityScan>;
            if (localImage) {
              const scanKey = JSON.stringify([
                container.agent ?? '',
                container.watcher,
                localImage.imageId,
              ]);
              scanRequest =
                localImageScans.get(scanKey) ?? deps.scanImageForVulnerabilities(scanOptions);
              localImageScans.set(scanKey, scanRequest);
            } else {
              scanRequest = deps.scanImageForVulnerabilities(scanOptions);
            }
            rawScanResult = await scanRequest;
          }
          const scanResult = { ...rawScanResult, image: displayImage, imageDigest: pinnedDigest };
          status = scanResult.status;

          try {
            // Re-fetch the current store record at write-back time rather than
            // spreading the stale `container` snapshot captured when the scan
            // was queued. The scan can take seconds to minutes, so by the time
            // we write back, a watcher poll may have legitimately advanced
            // `result`/`updateAvailable`/`updateDetectedAt`/`maturityGatePendingSince`.
            // Spreading the stale snapshot would silently revert those fields
            // and reset the maturity soak clock. If the record is gone
            // (container removed or recreated under a new id) skip the write
            // rather than resurrecting a zombie record.
            const current = deps.storeContainer.getContainerRaw(containerId);
            if (current && runningImageReplaced(container, current)) {
              // The container moved to a newer image while the scan ran, so the
              // result describes a superseded image. Drop it from state and alerts.
              superseded = true;
              deps.log.info(
                `Bulk scan result for container ${containerId} discarded (image changed during the scan)`,
              );
            } else if (current) {
              deps.storeContainer.updateContainer({
                ...current,
                security: {
                  ...(current.security || {}),
                  scan: retainLastGoodScan(current.security?.scan, scanResult),
                },
              });
            }
          } catch (persistErr: unknown) {
            deps.log.info(
              `Bulk scan persistence failed for container ${containerId} (${deps.getErrorMessage(persistErr)})`,
            );
          }

          if (
            !sharedScan &&
            deps.updateDigestScanCache &&
            deps.getTrivyDatabaseStatus &&
            scanResult.status !== 'error'
          ) {
            try {
              const trivyDbStatus = await deps.getTrivyDatabaseStatus();
              deps.updateDigestScanCache(pinnedDigest, scanResult, trivyDbStatus?.updatedAt || '');
            } catch (cacheErr: unknown) {
              deps.log.info(
                `Bulk scan digest cache update failed for container ${containerId} (${deps.getErrorMessage(cacheErr)})`,
              );
            }
          }

          if (!superseded && shouldEmitAlert(scanResult.summary, severity)) {
            const s = scanResult.summary!;
            const details = `critical=${s.critical}, high=${s.high}, medium=${s.medium}, low=${s.low}, unknown=${s.unknown}`;
            await deps.emitSecurityAlert({
              containerName: deps.fullName(container),
              details,
              status: scanResult.status,
              summary: s,
              blockingCount: scanResult.blockingCount,
              container,
              cycleId,
            });
            alertCount += 1;
          }
        } catch (err: unknown) {
          deps.log.info(
            `Bulk scan failed for container ${containerId} (${deps.getErrorMessage(err)})`,
          );
        } finally {
          releaseScanState();
          completedCount += 1;
          // Still 'error' for a thrown scan as well as a resolved scanner failure.
          if (status === 'error') {
            failedCount += 1;
          }
          if (requestId) {
            deps.broadcastScanCompleted(containerId, status, cycleId, {
              requestId,
              completedCount,
              scheduledCount: containers.length,
            });
          } else {
            deps.broadcastScanCompleted(containerId, status, cycleId);
          }
        }
      },
      signal,
    );
  } finally {
    const completedAt = new Date().toISOString();
    await deps.emitSecurityScanCycleComplete({
      cycleId,
      scannedCount: completedCount - skippedCount - failedCount,
      failedCount,
      alertCount,
      scope: 'on-demand-bulk',
      startedAt,
      completedAt,
    });
  }
}

export function createBulkSecurityHandlers(deps: BulkSecurityHandlerDependencies) {
  return {
    async scanAll(req: Request, res: Response): Promise<void> {
      const securityConfiguration = deps.getSecurityConfiguration();
      if (!securityConfiguration.enabled) {
        sendErrorResponse(res, 400, 'Security scanner is not configured');
        return;
      }

      const parseResult = parseBulkScanBody(req.body);
      if ('error' in parseResult) {
        sendErrorResponse(res, parseResult.status, parseResult.error);
        return;
      }

      const { containerIds, severity = 'all', requestId } = parseResult.parsed;

      // Resolve container set server-side
      let targetContainers: Container[];
      if (containerIds !== undefined && containerIds.length > 0) {
        const resolved: Container[] = [];
        for (const id of containerIds) {
          const container = deps.storeContainer.getContainer(id);
          if (!container) {
            sendErrorResponse(res, 400, `Unknown container id: ${id}`);
            return;
          }
          resolved.push(container);
        }
        targetContainers = resolved;
      } else {
        targetContainers = deps.storeContainer.getAllContainers();
      }

      const cycleId = uuidv7();
      const startedAt = new Date().toISOString();

      // A normal IncomingMessage close marks request completion, not cancellation.
      const abortController = new AbortController();
      req.on('close', () => {
        if (!req.complete) abortController.abort();
      });

      // Respond immediately with 202 — work continues async
      res.status(202).json({
        cycleId,
        scheduledCount: targetContainers.length,
        ...(requestId ? { requestId } : {}),
      });

      // Run async, don't let unhandled rejections crash the process
      runBulkScan(deps, {
        containers: targetContainers,
        cycleId,
        requestId,
        startedAt,
        severity,
        concurrency: normalizeScanConcurrency(securityConfiguration.scan.concurrency),
        signal: abortController.signal,
      }).catch((err: unknown) => {
        deps.log.error(`Bulk scan cycle ${cycleId} failed: ${deps.getErrorMessage(err)}`);
      });
    },
  };
}
