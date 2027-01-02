import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getCosignTrustPolicyConfiguration,
  getSecurityConfiguration,
  SECURITY_SBOM_FORMAT_VALUES as SECURITY_SBOM_FORMATS,
  SECURITY_SEVERITY_VALUES as SECURITY_SEVERITIES,
  type SecuritySbomFormat,
  type SecuritySeverity,
} from '../configuration/index.js';
import { getDefaultCacheMaxEntries } from '../configuration/runtime-defaults.js';
import log from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { toPositiveInteger } from '../util/parse.js';
import { getAbortReason } from './abort.js';
import {
  buildTrivyWorkerDeniedError,
  isBundledTrivyMigration,
  isDockerAccessDenied,
  noteBundledTrivyRemoval,
  resolveProviderExecution,
  resolveTrivyServer,
} from './backend-resolution.js';
import type { ScannerInputArchive } from './backends/docker.js';
import type { CosignTrustMaterial } from './cosign-policy.js';
import { isImmutableDigest, isScannedRefPinnedTo } from './digest.js';
import { pruneStaleGrypeCommandDownloads } from './grype-command-cache.js';
import { createGrypeDatabaseWarmup } from './grype-warmup.js';
import { type LocalImageSource, LocalImageUnsupportedError } from './local-image-source.js';
import {
  buildScanProvenance,
  invalidateTrivyProvenance,
  recordScannerProvenance,
  rememberTrivyProvenance,
  type ScannerProvenance,
  type ScanProvenance,
} from './provenance.js';
import {
  buildGrypeInvocation,
  buildGrypeOutputLimitMessage,
  buildGrypeWarmupArgs,
  parseGrypeReport,
} from './providers/grype.js';
import { getTrivyDatabaseStatus, hasValidCommandPath } from './runtime.js';
import { createScanLimiter, normalizeScanConcurrency } from './scan-concurrency.js';
import { platformsMatch, readTrivyPlatform, ScanPlatformMismatchError } from './scan-platform.js';
import { parseScannerJson } from './scanner-json.js';
import { getDefaultScannerRuntime } from './scanner-runtime.js';
import { SCANNER_WORKER_SCRATCH_TARGET } from './scanner-worker-paths.js';
import { createTrivyDatabaseWarmup } from './trivy-warmup.js';

export { SECURITY_SBOM_FORMATS, toPositiveInteger };

type SecurityScanStatus = 'passed' | 'blocked' | 'error';
type SecuritySignatureStatus = 'verified' | 'unverified' | 'error';
type SecuritySbomStatus = 'generated' | 'error';
type SecurityScanner = 'trivy' | 'grype' | 'both';

export interface ContainerVulnerabilitySummary {
  unknown: number;
  low: number;
  medium: number;
  high: number;
  critical: number;
}

export interface ContainerVulnerability {
  id: string;
  target?: string;
  packageName?: string;
  installedVersion?: string;
  fixedVersion?: string;
  severity: SecuritySeverity;
  title?: string;
  primaryUrl?: string;
  scanners?: Array<'trivy' | 'grype'>;
}

export interface ContainerSecurityScan {
  scanner: SecurityScanner;
  image: string;
  imageDigest?: string;
  /**
   * The reference that was actually handed to the scanner. Fast lane evidence requires it to be
   * a digest reference (`@sha256:...`), so a scan of a mutable tag, or a copy of one that the
   * digest cache stamped with a digest, never counts.
   */
  scannedRef?: string;
  scannedAt: string;
  status: SecurityScanStatus;
  blockSeverities: SecuritySeverity[];
  blockingCount: number;
  summary: ContainerVulnerabilitySummary;
  vulnerabilities: ContainerVulnerability[];
  /**
   * Every critical and high vulnerability ID of the scan, recorded before `vulnerabilities`
   * is cut off at the storage limit, so comparisons never rest on a truncated list.
   */
  severityIds?: { critical: string[]; high: string[] };
  /**
   * The scanner version and vulnerability DB build that produced the scan, per provider. Absent
   * on scans stored before this was recorded, or when a scanner did not report it; the fast
   * lane never reuses a scan without it.
   */
  provenance?: ScanProvenance;
  relativeGate?: {
    decision: 'passed' | 'blocked';
    reason: 'no-worse-than-current' | 'candidate-worse' | 'current-scan-unavailable';
    currentSummary?: ContainerVulnerabilitySummary;
  };
  error?: string;
  /**
   * Set when a later scan failed but the last good result was kept: the failure stays visible
   * next to the retained scan. Cleared by the next successful scan, which replaces the record.
   */
  lastFailure?: { failedAt: string; error: string };
}

export interface ContainerSignatureVerification {
  verifier: 'cosign';
  image: string;
  verifiedAt: string;
  status: SecuritySignatureStatus;
  keyless: boolean;
  signatures: number;
  error?: string;
}

export interface ContainerSecuritySbom {
  generator: 'trivy' | 'syft';
  image: string;
  subjectDigest?: string;
  generatedAt: string;
  status: SecuritySbomStatus;
  formats: SecuritySbomFormat[];
  /** Legacy inline documents retained only until startup migration succeeds. */
  documents?: Partial<Record<SecuritySbomFormat, unknown>>;
  documentRefs?: Partial<
    Record<SecuritySbomFormat, { key: string; sha256: string; bytes: number }>
  >;
  error?: string;
}

/**
 * An image exported from the Docker engine, for the scanners to read: as a file on the Drydock
 * host for a scanner that runs as a local command, and as a staged volume for scanner workers.
 */
interface LocalImageArchive {
  fileName: string;
  /** The file on the host; set when a provider in this scan runs as a local command. */
  hostPath?: string;
  /** The scan whose volume holds the file; set when a provider in this scan runs in a worker. */
  stagedScanId?: string;
}

/** Where a scan stands in the queues it waits in. */
interface ScanQueueOptions {
  signal?: AbortSignal;
  /** A scheduled or bulk scan: it waits behind update-gate and manual scans. */
  background?: boolean;
  /** Set by a shared scan: whether anyone waiting on it needs it ahead of background scans. */
  isUrgent?: () => boolean;
}

interface ScanImageOptions extends ScanQueueOptions {
  image: string;
  /**
   * Set for a locally built image, which has no registry copy. The scan exports it from the
   * Docker engine once, runs every scanner against that archive, and deletes it afterwards.
   * Registry credentials and `platform` belong to a registry pull and are not used.
   */
  localImage?: LocalImageSource;
  /** Set by the scan itself once `localImage` is exported; callers leave it unset. */
  archive?: LocalImageArchive;
  /** `os/arch[/variant]` the scanner must scan; unset keeps the scanner's own selection. */
  platform?: string;
  retryTransient?: boolean;
  /** Database status read before the scan, for Trivy's provenance; read by the scan if absent. */
  trivyDbUpdatedAt?: string;
  /** Set by a shared scan, which shares its read after the scan. */
  trivyProvenance?: () => Promise<ScannerProvenance | undefined>;
  auth?: {
    username?: string;
    password?: string;
  };
  /** Per-container cosign trust material; the global DD_SECURITY_COSIGN_* settings apply without it. */
  cosign?: CosignTrustMaterial;
}

interface GenerateSbomOptions extends ScanImageOptions {
  formats?: SecuritySbomFormat[];
}

interface TrivyRawVulnerability {
  VulnerabilityID?: string;
  Severity?: string;
  PkgName?: string;
  InstalledVersion?: string;
  FixedVersion?: string;
  Title?: string;
  PrimaryURL?: string;
}

interface TrivyRawResult {
  Target?: string;
  Vulnerabilities?: TrivyRawVulnerability[];
}

interface TrivyRawOutput {
  Results?: TrivyRawResult[];
}

const TRIVY_MAX_OUTPUT_ENV_VAR = 'DD_SECURITY_TRIVY_MAXOUTPUTBYTES';
const DOCKER_WORKER_OUTPUT_LIMIT_PATTERN = /^Scanner worker output exceeded \d+ bytes$/;
const MAX_COSIGN_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_SYFT_OUTPUT_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_STORED_VULNERABILITIES = 500;
const TRIVY_PROCESS_TIMEOUT_GRACE_MS = 30_000;
const TRIVY_DB_WARMUP_TIMEOUT_MS = 10 * 60 * 1000;
const TRIVY_DB_WARMUP_MAX_BUFFER_BYTES = 512 * 1024;
const GRYPE_DB_WARMUP_TIMEOUT_MS = 10 * 60 * 1000;
const GRYPE_DB_WARMUP_MAX_BUFFER_BYTES = 512 * 1024;
// Anchore publishes a new Grype database daily, so one update per six hours keeps scans current.
const GRYPE_DB_FRESHNESS_MS = 6 * 60 * 60 * 1000;
const GRYPE_DB_FAILURE_COOLDOWN_MS = 15 * 60 * 1000;
const DEFAULT_DIGEST_SCAN_CACHE_MAX_ENTRIES = getDefaultCacheMaxEntries();
const COSIGN_UNVERIFIED_PATTERNS = [
  'no matching signatures',
  'no signatures found',
  'signature verification failed',
  'invalid signature',
];

export const DIGEST_SCAN_CACHE_MAX_ENTRIES = toPositiveInteger(
  process.env.DD_SECURITY_SCAN_DIGEST_CACHE_MAX_ENTRIES,
  DEFAULT_DIGEST_SCAN_CACHE_MAX_ENTRIES,
);

/** Trivy runs one command at a time, because its runs share one cache. */
let trivyQueue = createScanLimiter();
/** Image scans running in this process, limited to DD_SECURITY_SCAN_CONCURRENCY. */
let imageScanSlots = createScanLimiter();

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw getAbortReason(signal, 'Security scan aborted');
  }
}

/** Only scheduled and bulk scans wait for the rest; a shared scan asks all of its callers. */
function isUrgentScan(options: ScanQueueOptions): boolean {
  return options.isUrgent?.() ?? !options.background;
}

function enqueueTrivy<T>(operation: () => Promise<T>, options: ScanQueueOptions = {}): Promise<T> {
  return trivyQueue(operation, {
    limit: 1,
    signal: options.signal,
    isUrgent: () => isUrgentScan(options),
  });
}

/** @internal — test-only reset of the Trivy queue and the image scan slots */
export function _resetTrivyQueueForTesting(): void {
  trivyQueue = createScanLimiter();
  imageScanSlots = createScanLimiter();
}

function createEmptySummary(): ContainerVulnerabilitySummary {
  return {
    unknown: 0,
    low: 0,
    medium: 0,
    high: 0,
    critical: 0,
  };
}

function normalizeSeverity(severity: string | undefined): SecuritySeverity {
  // Stryker disable next-line StringLiteral: any placeholder for a missing severity is not a member of SECURITY_SEVERITIES, so it maps to UNKNOWN exactly like the empty string
  const severityNormalized = `${severity || ''}`.trim().toUpperCase();
  if (SECURITY_SEVERITIES.includes(severityNormalized as SecuritySeverity)) {
    return severityNormalized as SecuritySeverity;
  }
  return 'UNKNOWN';
}

function collectSeverityIds(vulnerabilities: ContainerVulnerability[]) {
  const critical = new Set<string>();
  const high = new Set<string>();
  for (const vulnerability of vulnerabilities) {
    if (vulnerability.severity === 'CRITICAL') {
      critical.add(vulnerability.id);
    } else if (vulnerability.severity === 'HIGH') {
      high.add(vulnerability.id);
    }
  }
  return { critical: [...critical].sort(), high: [...high].sort() };
}

function buildSummary(vulnerabilities: ContainerVulnerability[]): ContainerVulnerabilitySummary {
  const summary = createEmptySummary();
  vulnerabilities.forEach((vulnerability) => {
    switch (vulnerability.severity) {
      case 'CRITICAL':
        summary.critical += 1;
        break;
      case 'HIGH':
        summary.high += 1;
        break;
      case 'MEDIUM':
        summary.medium += 1;
        break;
      case 'LOW':
        summary.low += 1;
        break;
      default:
        summary.unknown += 1;
    }
  });
  return summary;
}

function buildTrivyOutputLimitMessage(maxOutputBytes: number): string {
  return `Trivy output exceeded ${maxOutputBytes} bytes; raise ${TRIVY_MAX_OUTPUT_ENV_VAR} to scan this image`;
}

interface ParsedScanReport {
  vulnerabilities: ContainerVulnerability[];
  reportedPlatform?: string;
}

function parseTrivyReport(trivyOutput: string, maxOutputBytes: number): ParsedScanReport {
  const trivyOutputBytes = Buffer.byteLength(trivyOutput, 'utf8');
  if (trivyOutputBytes > maxOutputBytes) {
    throw new Error(
      `Trivy output is too large to parse (${trivyOutputBytes} bytes); max supported is ${maxOutputBytes} bytes; raise ${TRIVY_MAX_OUTPUT_ENV_VAR} to scan this image`,
    );
  }
  const parsedOutput = parseScannerJson(
    trivyOutput,
    'Trivy',
    TRIVY_MAX_OUTPUT_ENV_VAR,
  ) as TrivyRawOutput;
  // Stryker disable next-line ArrayDeclaration: a placeholder element has no Target or Vulnerabilities (optional chaining below), so it contributes no findings, same as an empty list
  const results = Array.isArray(parsedOutput?.Results) ? parsedOutput.Results : [];
  const vulnerabilities = results.flatMap((result) => {
    const target = typeof result?.Target === 'string' ? result.Target : undefined;
    const targetVulnerabilities = Array.isArray(result?.Vulnerabilities)
      ? result.Vulnerabilities
      : [];
    return targetVulnerabilities.map((vulnerability) => ({
      id: vulnerability?.VulnerabilityID || 'unknown-vulnerability',
      target,
      packageName: vulnerability?.PkgName,
      installedVersion: vulnerability?.InstalledVersion,
      fixedVersion: vulnerability?.FixedVersion,
      severity: normalizeSeverity(vulnerability?.Severity),
      title: vulnerability?.Title,
      primaryUrl: vulnerability?.PrimaryURL,
    }));
  });
  return { vulnerabilities, reportedPlatform: readTrivyPlatform(parsedOutput) };
}

function toTrivyTimeout(durationMs: number) {
  const timeoutSeconds = Math.max(1, Math.ceil(durationMs / 1000));
  return `${timeoutSeconds}s`;
}

/** How often a long-running scanner or verifier command logs that it is still going. */
const SCAN_HEARTBEAT_INTERVAL_MS = 30_000;

const logScanHeartbeat = log.child({ component: 'security.scan' });

/** How long a command told to stop has before it is killed, and then to exit. */
const COMMAND_KILL_GRACE_MS = 5_000;

function runCommand(options: {
  command: string;
  args: string[];
  timeout: number;
  reportedTimeout?: number;
  maxBuffer: number;
  maxBufferExceededMessage?: string;
  env: NodeJS.ProcessEnv;
  commandName: string;
  /** Image (or other subject) named in the heartbeat line; falls back to the command name. */
  image?: string;
  signal?: AbortSignal;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(getAbortReason(options.signal, 'Security scan aborted'));
      return;
    }

    let settled = false;
    let aborted = false;
    let overdue = false;
    let child: ReturnType<typeof execFile> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const cleanupAbortListener = () => {
      options.signal?.removeEventListener('abort', handleAbort);
    };
    const stopHeartbeat = () => {
      // Stryker disable next-line ConditionalExpression: clearInterval(undefined) is a no-op, so running the body without a heartbeat changes nothing
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };
    const settle = (operation: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(killTimer);
      stopHeartbeat();
      cleanupAbortListener();
      operation();
    };
    const abortReason = () =>
      getAbortReason(options.signal as AbortSignal, 'Security scan aborted');
    const processTimeoutMessage = () =>
      `${options.commandName} process timed out after ${options.timeout}ms (configured timeout ${options.reportedTimeout ?? options.timeout}ms)`;
    // The caller holds a scan slot until this settles, so it waits for the command to exit:
    // SIGKILL after `delayMs`, and it is given up on if even that doesn't end it.
    const killAfter = (delayMs: number, giveUp: () => Error) => {
      clearTimeout(killTimer);
      killTimer = setTimeout(() => {
        overdue = true;
        killTimer = setTimeout(() => settle(() => reject(giveUp())), COMMAND_KILL_GRACE_MS);
        child?.kill('SIGKILL');
      }, delayMs);
    };
    const handleAbort = () => {
      aborted = true;
      killAfter(COMMAND_KILL_GRACE_MS, abortReason);
      // The output is thrown away, and a pipe left open would hold back the exit callback.
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      child?.kill('SIGTERM');
    };

    child = execFile(
      options.command,
      options.args,
      {
        maxBuffer: options.maxBuffer,
        timeout: options.timeout,
        env: options.env,
      },
      (error, stdout, stderr) => {
        if (aborted) {
          settle(() => reject(abortReason()));
          return;
        }
        if (error) {
          const commandError = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string;
          };
          const exitCode = commandError.code ?? child?.exitCode ?? 'unknown';
          const stderrValue = `${stderr || ''}`.trim();
          const errorMessage = stderrValue || error.message;
          const maxBufferExceeded = commandError.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          const processTimedOut =
            !maxBufferExceeded &&
            (overdue ||
              commandError.code === 'ETIMEDOUT' ||
              (commandError.killed === true && commandError.signal === 'SIGTERM'));
          const commandTimedOut =
            !maxBufferExceeded &&
            /(?:context deadline exceeded|i\/o timeout|tls handshake timeout|client\.timeout exceeded|(?:request|operation) timed out)/i.test(
              errorMessage,
            );
          if (processTimedOut || commandTimedOut) {
            const configuredTimeout = options.reportedTimeout ?? options.timeout;
            const timeoutMessage = processTimedOut
              ? processTimeoutMessage()
              : `${options.commandName} command timed out after ${configuredTimeout}ms`;
            settle(() =>
              reject(
                new CommandExecutionError(
                  `${timeoutMessage}${errorMessage ? `: ${errorMessage}` : ''}`,
                  true,
                ),
              ),
            );
            return;
          }
          if (maxBufferExceeded && options.maxBufferExceededMessage) {
            settle(() =>
              reject(new CommandExecutionError(options.maxBufferExceededMessage, false)),
            );
            return;
          }
          const transient =
            commandError.code === 'ECONNRESET' ||
            commandError.code === 'EAI_AGAIN' ||
            commandError.code === 'ECONNREFUSED' ||
            /(?:temporary|temporarily unavailable|connection (?:reset|refused)|no such host|temporary failure in name resolution|database.*(?:download|update|lock)|failed to download.*db)/i.test(
              errorMessage,
            );
          settle(() =>
            reject(
              new CommandExecutionError(
                `${options.commandName} command failed (exit=${exitCode}): ${
                  errorMessage || 'unknown error'
                }`,
                transient,
              ),
            ),
          );
          return;
        }
        settle(() => resolve(`${stdout || ''}`));
      },
    );

    if (!settled) {
      const startedAt = Date.now();
      const subject = sanitizeLogParam(options.image ?? options.commandName);
      heartbeat = setInterval(() => {
        const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
        logScanHeartbeat.info(
          `${options.commandName}: still scanning ${subject} (${elapsedSeconds}s)`,
        );
      }, SCAN_HEARTBEAT_INTERVAL_MS);
      heartbeat.unref?.();
    }

    // execFile's own timeout only sends SIGTERM.
    if (!settled && options.timeout > 0) {
      killAfter(
        options.timeout + COMMAND_KILL_GRACE_MS,
        () => new CommandExecutionError(processTimeoutMessage(), true),
      );
    }

    if (!settled && options.signal) {
      options.signal.addEventListener('abort', handleAbort, { once: true });
      if (options.signal.aborted) {
        handleAbort();
      }
    }
  });
}

class CommandExecutionError extends Error {
  readonly transient: boolean;

  constructor(message: string, transient: boolean) {
    super(message);
    this.name = 'CommandExecutionError';
    this.transient = transient;
  }
}

function isTransientCommandError(error: unknown): boolean {
  if (error instanceof CommandExecutionError) {
    return error.transient;
  }
  return (
    error instanceof Error &&
    /(?:timed out|timeout|connection (?:reset|refused)|temporary|no such host|pull.*(?:failed|unavailable)|database.*(?:download|update|lock))/i.test(
      error.message,
    )
  );
}

const logTrivyWarmup = log.child({ component: 'security.trivy-warmup' });

export const warmTrivyDatabase = createTrivyDatabaseWarmup({
  // The local database warm-up only applies when Trivy runs as a local command; the worker
  // path warms its own cache volume through the scanner asset manager.
  getConfiguration: () => {
    const configuration = getSecurityConfiguration();
    return usesLocalCommand('trivy', configuration)
      ? {
          ...configuration,
          // `TRIVY_SERVER` counts too, so no local database is downloaded for a server.
          trivy: { ...configuration.trivy, server: resolveTrivyServer(configuration) },
        }
      : { ...configuration, enabled: false };
  },
  timeoutMs: TRIVY_DB_WARMUP_TIMEOUT_MS,
  failureCooldownMs: 15 * 60 * 1000,
  execute: (operation) => enqueueTrivy(operation),
  run: async ({ command, args, timeoutMs }) => {
    if (!hasValidCommandPath(command)) {
      throw new Error(
        `Trivy command "${sanitizeLogParam(command)}" is invalid; use a command name or absolute path`,
      );
    }
    await runCommand({
      command,
      args,
      timeout: timeoutMs + TRIVY_PROCESS_TIMEOUT_GRACE_MS,
      reportedTimeout: timeoutMs,
      maxBuffer: TRIVY_DB_WARMUP_MAX_BUFFER_BYTES,
      env: process.env,
      commandName: 'Trivy database warm-up',
    });
    // The database may have moved, so Trivy's provenance is resolved again by the next scan.
    invalidateTrivyProvenance();
  },
  onFailure: (error) => {
    logTrivyWarmup.warn(
      `Trivy database warm-up failed (${sanitizeLogParam(
        getScanErrorMessage(error, 'Unknown Trivy database warm-up error'),
      )}); the scan will continue with Trivy's normal database handling`,
    );
  },
});

const logGrypeWarmup = log.child({ component: 'security.grype-warmup' });

const sharedGrypeDatabaseWarmup = createGrypeDatabaseWarmup({
  freshnessMs: GRYPE_DB_FRESHNESS_MS,
  failureCooldownMs: GRYPE_DB_FAILURE_COOLDOWN_MS,
  run: async () => {
    const configuration = getSecurityConfiguration();
    if (!usesLocalCommand('grype', configuration)) {
      await getDefaultScannerRuntime().assets.warm('grype');
      return;
    }
    const configuredCommand = `${configuration.grype.command || ''}`.trim();
    const command = configuredCommand || 'grype';
    if (!hasValidCommandPath(command)) {
      throw new Error(
        `Grype command "${sanitizeLogParam(command)}" is invalid; use a command name or absolute path`,
      );
    }
    const args = buildGrypeWarmupArgs(configuration.grype.extraArgs);
    await pruneStaleGrypeCommandDownloads({
      env: process.env,
      hasExplicitConfig: args.length > 2,
      warmupTimeoutMs: GRYPE_DB_WARMUP_TIMEOUT_MS,
      warn: (message) => logGrypeWarmup.warn(message),
    });
    await runCommand({
      command,
      args,
      timeout: GRYPE_DB_WARMUP_TIMEOUT_MS,
      maxBuffer: GRYPE_DB_WARMUP_MAX_BUFFER_BYTES,
      env: process.env,
      commandName: 'Grype database warm-up',
    });
  },
  onFailure: (error) => {
    logGrypeWarmup.warn(
      `Grype database warm-up failed (${sanitizeLogParam(
        getScanErrorMessage(error, 'Unknown Grype database warm-up error'),
      )}); scans use the database already on disk. If none exists they fail until the next warm-up at ${new Date(
        Date.now() + GRYPE_DB_FAILURE_COOLDOWN_MS,
      ).toISOString()}`,
    );
  },
});

let loggedGrypeUpdateOptOut = false;

/** The operator turned Grype's own database auto-update off, so they manage the database. */
function operatorDisabledGrypeUpdates(): boolean {
  const value = process.env.GRYPE_DB_AUTO_UPDATE?.trim().toLowerCase();
  return value === 'false' || value === '0';
}

function rejectOnAbort(signal: AbortSignal): { promise: Promise<never>; dispose: () => void } {
  // Assigned synchronously by the Promise executor below.
  let onAbort!: () => void;
  const promise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(getAbortReason(signal, 'Security scan aborted'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort);
  });
  // The race may already have settled by the time an abort rejects this.
  promise.catch(() => undefined);
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) };
}

/**
 * Updates the Grype database once for every scan that needs it. Per-image scans run with
 * GRYPE_DB_AUTO_UPDATE=false, so this is the only place Grype downloads the database. It is
 * skipped when the operator set that variable themselves (air-gapped or pre-seeded databases).
 * A cancelled scan stops waiting at once; the shared update keeps running for the others.
 */
export async function warmGrypeDatabase(
  signal?: AbortSignal,
): Promise<'ready' | 'failed' | 'skipped'> {
  if (operatorDisabledGrypeUpdates()) {
    if (!loggedGrypeUpdateOptOut) {
      loggedGrypeUpdateOptOut = true;
      logGrypeWarmup.debug(
        'GRYPE_DB_AUTO_UPDATE is disabled by the operator; skipping the Grype database warm-up',
      );
    }
    return 'skipped';
  }
  if (!signal) {
    return sharedGrypeDatabaseWarmup();
  }
  const aborted = rejectOnAbort(signal);
  try {
    return await Promise.race([sharedGrypeDatabaseWarmup(), aborted.promise]);
  } finally {
    aborted.dispose();
  }
}

function buildTrivyEnvironment(options: ScanImageOptions) {
  const env = { ...process.env };
  if (options.auth?.password !== undefined) {
    env.TRIVY_USERNAME = options.auth.username ?? '';
    env.TRIVY_PASSWORD = options.auth.password;
  }
  return env;
}

// Trivy uses 'cyclonedx' (not 'cyclonedx-json') for CycloneDX JSON output.
const TRIVY_FORMAT_MAP: Partial<Record<string, string>> = {
  'cyclonedx-json': 'cyclonedx',
};

function toTrivyFormat(format: string): string {
  return TRIVY_FORMAT_MAP[format] ?? format;
}

function isShortFlag(flag: string): boolean {
  // Stryker disable next-line ConditionalExpression,LogicalOperator,StringLiteral: the only caller also requires `!argument.startsWith('--')`, which no argument can satisfy while matching a `--long` protected flag by prefix, and every single-dash protected flag in both lists (Trivy, Syft) is exactly two characters, so the result of this predicate never differs for any flag we pass
  return flag.length === 2 && flag.startsWith('-') && flag !== '--';
}

function validateProviderExtraArgs(
  provider: string,
  extraArgs: string[],
  protectedFlags: string[],
): string[] {
  for (const argument of extraArgs) {
    // pflag and cobra also take a short flag's value attached (`-ftemplate`,
    // `-o/path`), so a single-dash short flag matches as a prefix too.
    const blocked = protectedFlags.find(
      (flag) =>
        argument === flag ||
        argument.startsWith(`${flag}=`) ||
        (isShortFlag(flag) && argument.startsWith(flag) && !argument.startsWith('--')),
    );
    if (blocked) {
      throw new Error(`${provider} extra arguments cannot override ${blocked}`);
    }
  }
  return extraArgs;
}

function hasPlatformArg(extraArgs: string[]): boolean {
  return extraArgs.some(
    (argument) => argument === '--platform' || argument.startsWith('--platform='),
  );
}

function buildTrivyArgs(
  configuration: ReturnType<typeof getSecurityConfiguration>,
  outputFormat: 'json' | SecuritySbomFormat,
  platform?: string,
  // Stryker disable next-line BooleanLiteral: both callers pass archiveMode explicitly, so the default is never used
  archiveMode = false,
) {
  const args = [
    'image',
    '--quiet',
    '--format',
    toTrivyFormat(outputFormat),
    '--timeout',
    toTrivyTimeout(configuration.trivy.timeout),
  ];

  if (outputFormat === 'json') {
    args.push('--scanners', 'vuln', '--severity', SECURITY_SEVERITIES.join(','));
  }

  if (configuration.trivy.server) {
    args.push('--server', configuration.trivy.server);
  }

  // An archive is read from disk, so the image source order and platform do not apply.
  if (configuration.trivy.imageSrc && !archiveMode) {
    args.push('--image-src', configuration.trivy.imageSrc);
  }

  const trivyExtraArgs = configuration.trivy.extraArgs || [];
  if (platform && !archiveMode && !hasPlatformArg(trivyExtraArgs)) {
    args.push('--platform', platform);
  }

  args.push(
    ...validateProviderExtraArgs('Trivy', trivyExtraArgs, [
      '-f',
      '-o',
      '-s',
      '--format',
      '--output',
      '--timeout',
      '--server',
      '--scanners',
      '--severity',
      '-t',
      '--template',
    ]),
  );

  return args;
}

type SecurityConfiguration = ReturnType<typeof getSecurityConfiguration>;

function usesLocalCommand(
  provider: 'trivy' | 'grype' | 'syft' | 'cosign',
  configuration: SecurityConfiguration,
): boolean {
  return resolveProviderExecution(provider, configuration) === 'command';
}

/**
 * Trivy is no longer bundled in the image. When it runs in the worker only because no binary
 * resolves, warn once and turn a Docker create/attach denial into an actionable error.
 */
function wrapTrivyWorkerFailure(error: unknown, configuration: SecurityConfiguration): unknown {
  if (isBundledTrivyMigration(configuration) && isDockerAccessDenied(error)) {
    return buildTrivyWorkerDeniedError(error);
  }
  return error;
}

function resolveArchiveReference(
  archive: LocalImageArchive,
  execution: 'command' | 'worker',
): string {
  return execution === 'command'
    ? (archive.hostPath as string)
    : `${SCANNER_WORKER_SCRATCH_TARGET}/${archive.fileName}`;
}

/** The trailing Trivy arguments naming what to scan: a registry reference or an archive. */
function buildTrivyTargetArgs(
  options: ScanImageOptions,
  execution: 'command' | 'worker',
): string[] {
  return options.archive
    ? ['--input', resolveArchiveReference(options.archive, execution)]
    : [options.image];
}

async function runTrivyWorker(
  invocation: Omit<Parameters<ReturnType<typeof getDefaultScannerRuntime>['run']>[0], 'provider'>,
  configuration: SecurityConfiguration,
): Promise<string> {
  if (isBundledTrivyMigration(configuration)) {
    noteBundledTrivyRemoval();
  }
  try {
    return await getDefaultScannerRuntime().run({ provider: 'trivy', ...invocation });
  } catch (error: unknown) {
    // Stryker disable next-line StringLiteral: the fallback only stands in for a missing message, and no placeholder text can match the "Scanner worker output exceeded N bytes" pattern
    if (DOCKER_WORKER_OUTPUT_LIMIT_PATTERN.test(getScanErrorMessage(error, ''))) {
      throw new Error(buildTrivyOutputLimitMessage(invocation.maxOutputBytes));
    }
    throw wrapTrivyWorkerFailure(error, configuration);
  }
}

function runTrivyVulnerabilityCommand(
  options: ScanImageOptions,
  configuration: ReturnType<typeof getSecurityConfiguration>,
): Promise<string> {
  return enqueueTrivy(() => {
    // Stryker disable next-line StringLiteral: an empty or placeholder fallback is replaced by the trailing `|| 'trivy'`
    const trivyCommand = `${configuration.trivy.command || 'trivy'}`.trim() || 'trivy';
    if (!hasValidCommandPath(trivyCommand)) {
      throw new Error(
        `Trivy command "${sanitizeLogParam(trivyCommand)}" is invalid; use a command name or absolute path`,
      );
    }
    const localCommand = usesLocalCommand('trivy', configuration);
    const args = [
      ...buildTrivyArgs(configuration, 'json', options.platform, options.archive !== undefined),
      ...buildTrivyTargetArgs(options, localCommand ? 'command' : 'worker'),
    ];

    const invocation = {
      command: trivyCommand,
      args,
      timeout: configuration.trivy.timeout + TRIVY_PROCESS_TIMEOUT_GRACE_MS,
      reportedTimeout: configuration.trivy.timeout,
      maxBuffer: configuration.trivy.maxOutputBytes,
      maxBufferExceededMessage: buildTrivyOutputLimitMessage(configuration.trivy.maxOutputBytes),
      env: buildTrivyEnvironment(options),
      commandName: 'Trivy',
      image: options.image,
    };
    if (localCommand) {
      return runCommand({ ...invocation, signal: options.signal });
    }
    return runTrivyWorker(
      {
        args,
        inputScanId: options.archive?.stagedScanId,
        env: invocation.env,
        timeoutMs: invocation.timeout,
        maxOutputBytes: invocation.maxBuffer,
        signal: options.signal,
      },
      configuration,
    );
  }, options);
}

function runTrivySbomCommand(
  options: ScanImageOptions,
  configuration: ReturnType<typeof getSecurityConfiguration>,
  format: SecuritySbomFormat,
): Promise<string> {
  const run = () => {
    // Stryker disable next-line StringLiteral: an empty or placeholder fallback is replaced by the trailing `|| 'trivy'`
    const trivyCommand = `${configuration.trivy.command || 'trivy'}`.trim() || 'trivy';
    if (!hasValidCommandPath(trivyCommand)) {
      throw new Error(
        `Trivy command "${sanitizeLogParam(trivyCommand)}" is invalid; use a command name or absolute path`,
      );
    }
    const localCommand = usesLocalCommand('trivy', configuration);
    const args = [
      ...buildTrivyArgs(configuration, format, options.platform, options.archive !== undefined),
      ...buildTrivyTargetArgs(options, localCommand ? 'command' : 'worker'),
    ];

    const invocation = {
      command: trivyCommand,
      args,
      timeout: configuration.trivy.timeout + TRIVY_PROCESS_TIMEOUT_GRACE_MS,
      reportedTimeout: configuration.trivy.timeout,
      maxBuffer: configuration.trivy.maxOutputBytes,
      maxBufferExceededMessage: buildTrivyOutputLimitMessage(configuration.trivy.maxOutputBytes),
      env: buildTrivyEnvironment(options),
      commandName: 'Trivy',
      image: options.image,
    };
    if (localCommand) {
      return runCommand({ ...invocation, signal: options.signal });
    }
    return runTrivyWorker(
      {
        args,
        inputScanId: options.archive?.stagedScanId,
        env: invocation.env,
        timeoutMs: invocation.timeout,
        maxOutputBytes: invocation.maxBuffer,
        signal: options.signal,
      },
      configuration,
    );
  };
  const scan = () => enqueueTrivy(run, options);
  // A Trivy-only scan occupies an image slot before reaching the Trivy queue.
  // The SBOM takes the same slot so a waiting background scan cannot block an urgent one.
  return configuration.scanner === 'trivy'
    ? imageScanSlots(scan, {
        limit: 1,
        signal: options.signal,
        isUrgent: () => isUrgentScan(options),
      })
    : scan();
}

async function runTrivyVulnerabilityCommandWithRetry(
  options: ScanImageOptions,
  configuration: ReturnType<typeof getSecurityConfiguration>,
): Promise<string> {
  try {
    return await runTrivyVulnerabilityCommand(options, configuration);
  } catch (error: unknown) {
    if (!options.retryTransient || !isTransientCommandError(error)) {
      throw error;
    }
    return runTrivyVulnerabilityCommand(options, configuration);
  }
}

function runGrypeVulnerabilityCommand(
  options: ScanImageOptions,
  configuration: ReturnType<typeof getSecurityConfiguration>,
): Promise<string> {
  const localCommand = usesLocalCommand('grype', configuration);
  const invocation = buildGrypeInvocation(
    {
      ...options,
      archivePath: options.archive
        ? resolveArchiveReference(options.archive, localCommand ? 'command' : 'worker')
        : undefined,
    },
    configuration.grype,
  );
  if (localCommand) {
    return runCommand({ ...invocation, image: options.image, signal: options.signal });
  }
  return getDefaultScannerRuntime()
    .run({
      provider: 'grype',
      args: invocation.args,
      inputScanId: options.archive?.stagedScanId,
      env: invocation.env,
      timeoutMs: invocation.timeout,
      maxOutputBytes: invocation.maxBuffer,
      signal: options.signal,
    })
    .catch((error: unknown) => {
      // Stryker disable next-line StringLiteral: the fallback only stands in for a missing message, and no placeholder text can match the "Scanner worker output exceeded N bytes" pattern
      if (DOCKER_WORKER_OUTPUT_LIMIT_PATTERN.test(getScanErrorMessage(error, ''))) {
        throw new Error(buildGrypeOutputLimitMessage(invocation.maxBuffer));
      }
      throw error;
    });
}

async function runGrypeVulnerabilityCommandWithRetry(
  options: ScanImageOptions,
  configuration: ReturnType<typeof getSecurityConfiguration>,
): Promise<string> {
  try {
    return await runGrypeVulnerabilityCommand(options, configuration);
  } catch (error: unknown) {
    if (!options.retryTransient || !isTransientCommandError(error)) {
      throw error;
    }
    return runGrypeVulnerabilityCommand(options, configuration);
  }
}

function resolveSbomGenerator(configuration: ReturnType<typeof getSecurityConfiguration>) {
  if (configuration.sbom.generator === 'trivy' || configuration.sbom.generator === 'syft') {
    return configuration.sbom.generator;
  }
  return configuration.scanner === 'grype' ? 'syft' : 'trivy';
}

function buildSyftEnvironment(options: ScanImageOptions): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (options.auth?.password !== undefined) {
    env.SYFT_REGISTRY_AUTH_USERNAME = options.auth.username ?? '';
    env.SYFT_REGISTRY_AUTH_PASSWORD = options.auth.password;
  }
  return env;
}

function runSyftSbomCommand(
  options: ScanImageOptions,
  configuration: ReturnType<typeof getSecurityConfiguration>,
  format: SecuritySbomFormat,
): Promise<string> {
  // Stryker disable next-line StringLiteral: an empty or placeholder fallback is replaced by the trailing `|| 'syft'`
  const command = `${configuration.syft.command || 'syft'}`.trim() || 'syft';
  if (!hasValidCommandPath(command)) {
    throw new Error(
      `Syft command "${sanitizeLogParam(command)}" is invalid; use a command name or absolute path`,
    );
  }
  const syftExtraArgs = configuration.syft.extraArgs || [];
  const localCommand = usesLocalCommand('syft', configuration);
  const args = [
    options.archive
      ? `docker-archive:${resolveArchiveReference(options.archive, localCommand ? 'command' : 'worker')}`
      : `registry:${options.image}`,
    '--output',
    format,
    ...(options.platform && !options.archive && !hasPlatformArg(syftExtraArgs)
      ? ['--platform', options.platform]
      : []),
    ...validateProviderExtraArgs('Syft', syftExtraArgs, ['--output', '-o', '--file']),
  ];
  const env = buildSyftEnvironment(options);
  if (localCommand) {
    return runCommand({
      command,
      args,
      timeout: configuration.syft.timeout,
      maxBuffer: MAX_SYFT_OUTPUT_BYTES,
      env,
      commandName: 'Syft',
      image: options.image,
      signal: options.signal,
    });
  }
  return getDefaultScannerRuntime().run({
    provider: 'syft',
    args,
    inputScanId: options.archive?.stagedScanId,
    env,
    timeoutMs: configuration.syft.timeout,
    maxOutputBytes: MAX_SYFT_OUTPUT_BYTES,
    signal: options.signal,
  });
}

// A worker only gets the target image's own credentials. Copying process.env would hand
// ambient registry credentials for an unrelated registry to a worker verifying a public image.
function buildCosignWorkerEnvironment(options: ScanImageOptions): Record<string, string> {
  const env: Record<string, string> = {};
  if (options.auth?.username) {
    env.COSIGN_REGISTRY_USERNAME = options.auth.username;
  }
  if (options.auth?.password) {
    env.COSIGN_REGISTRY_PASSWORD = options.auth.password;
  }
  return env;
}

function buildCosignEnvironment(options: ScanImageOptions) {
  const env = { ...process.env };
  if (options.auth?.username) {
    env.COSIGN_REGISTRY_USERNAME = options.auth.username;
  }
  if (options.auth?.password) {
    env.COSIGN_REGISTRY_PASSWORD = options.auth.password;
  }
  return env;
}

const MAX_COSIGN_WORKER_KEY_BYTES = 64 * 1024;

// The worker has no host filesystem access, so a key file is handed over by value through an
// env reference (cosign resolves `env://NAME` key refs) instead of by path.
function readCosignKeyForWorker(keyPath: string): string {
  const key = fs.readFileSync(keyPath, 'utf8');
  if (key.trim() === '' || Buffer.byteLength(key, 'utf8') > MAX_COSIGN_WORKER_KEY_BYTES) {
    throw new Error(
      `DD_SECURITY_COSIGN_KEY must be a non-empty key file of at most ${MAX_COSIGN_WORKER_KEY_BYTES} bytes to run Cosign in a worker`,
    );
  }
  return key;
}

function resolveEffectiveCosignMaterial(
  options: ScanImageOptions,
  configuration: ReturnType<typeof getSecurityConfiguration>,
): CosignTrustMaterial {
  if (options.cosign) {
    return options.cosign;
  }
  const trustPolicy = getCosignTrustPolicyConfiguration();
  return {
    key: configuration.signature.cosign.key,
    identity: configuration.signature.cosign.identity,
    identityRegexp: trustPolicy.identityRegexp,
    issuer: configuration.signature.cosign.issuer,
    issuerRegexp: trustPolicy.issuerRegexp,
  };
}

async function runCosignVerifyCommand(
  options: ScanImageOptions,
  configuration: ReturnType<typeof getSecurityConfiguration>,
): Promise<string> {
  const runInWorker = !usesLocalCommand('cosign', configuration);
  // Stryker disable next-line StringLiteral: an empty or placeholder fallback is replaced by the trailing `|| 'cosign'`
  const cosignCommand = `${configuration.signature.cosign.command || 'cosign'}`.trim() || 'cosign';
  if (!runInWorker && !hasValidCommandPath(cosignCommand)) {
    throw new Error(
      `Cosign command "${sanitizeLogParam(cosignCommand)}" is invalid; use a command name or absolute path`,
    );
  }
  const env: NodeJS.ProcessEnv = runInWorker
    ? buildCosignWorkerEnvironment(options)
    : buildCosignEnvironment(options);
  const material = resolveEffectiveCosignMaterial(options, configuration);
  const args = ['verify', '--output', 'json'];
  if (material.key) {
    if (runInWorker) {
      env.COSIGN_PUBLIC_KEY = readCosignKeyForWorker(material.key);
      args.push('--key', 'env://COSIGN_PUBLIC_KEY');
    } else {
      args.push('--key', material.key);
    }
  }
  if (material.identity) {
    args.push('--certificate-identity', material.identity);
  }
  if (material.identityRegexp) {
    args.push('--certificate-identity-regexp', material.identityRegexp);
  }
  if (material.issuer) {
    args.push('--certificate-oidc-issuer', material.issuer);
  }
  if (material.issuerRegexp) {
    args.push('--certificate-oidc-issuer-regexp', material.issuerRegexp);
  }
  args.push(options.image);

  if (runInWorker) {
    const runtime = getDefaultScannerRuntime();
    if (runtime.assets.get('cosign').state !== 'ready') {
      await runtime.assets.warm('cosign');
    }
    return runtime.run({
      provider: 'cosign',
      args,
      env,
      timeoutMs: configuration.signature.cosign.timeout,
      maxOutputBytes: MAX_COSIGN_OUTPUT_BYTES,
      signal: options.signal,
    });
  }

  return runCommand({
    command: cosignCommand,
    args,
    timeout: configuration.signature.cosign.timeout,
    maxBuffer: MAX_COSIGN_OUTPUT_BYTES,
    env,
    commandName: 'Cosign',
    image: options.image,
    signal: options.signal,
  });
}

function getBlockingCount(
  vulnerabilities: ContainerVulnerability[],
  blockSeverities: SecuritySeverity[],
): number {
  const blockSeveritySet = new Set(blockSeverities);
  return vulnerabilities.filter((vulnerability) => blockSeveritySet.has(vulnerability.severity))
    .length;
}

function mapToErrorResult(
  image: string,
  blockSeverities: SecuritySeverity[],
  errorMessage: string,
  scanner: SecurityScanner = 'trivy',
): ContainerSecurityScan {
  return {
    scanner,
    image,
    scannedAt: new Date().toISOString(),
    status: 'error',
    blockSeverities,
    blockingCount: 0,
    summary: createEmptySummary(),
    vulnerabilities: [],
    error: errorMessage,
  };
}

type ProviderScanResult = {
  provider: 'trivy' | 'grype';
  vulnerabilities: ContainerVulnerability[];
  provenance?: ScannerProvenance;
  error?: string;
};

async function warmTrivyWorker(configuration: SecurityConfiguration): Promise<void> {
  // The server owns the database. The scan's own worker run pulls the image if it is missing.
  if (resolveTrivyServer(configuration)) {
    return;
  }
  if (isBundledTrivyMigration(configuration)) {
    noteBundledTrivyRemoval();
  }
  try {
    const runtime = getDefaultScannerRuntime();
    if (runtime.assets.get('trivy').state !== 'ready') {
      await runtime.assets.warm('trivy');
      invalidateTrivyProvenance();
    }
  } catch (error: unknown) {
    throw wrapTrivyWorkerFailure(error, configuration);
  }
}

function assertPlatformScanned(expected: string | undefined, reported: string | undefined): void {
  if (expected && reported && !platformsMatch(expected, reported)) {
    throw new ScanPlatformMismatchError(expected, reported);
  }
}

async function scanWithProvider(
  provider: 'trivy' | 'grype',
  options: ScanImageOptions,
  configuration: ReturnType<typeof getSecurityConfiguration>,
): Promise<ProviderScanResult> {
  try {
    throwIfAborted(options.signal);
    if (provider === 'trivy') {
      if (usesLocalCommand('trivy', configuration)) {
        await warmTrivyDatabase();
      } else {
        await warmTrivyWorker(configuration);
      }
      throwIfAborted(options.signal);
      const output = await runTrivyVulnerabilityCommandWithRetry(options, configuration);
      const report = parseTrivyReport(output, configuration.trivy.maxOutputBytes);
      assertPlatformScanned(options.platform, report.reportedPlatform);
      return { provider, vulnerabilities: report.vulnerabilities };
    }
    await warmGrypeDatabase(options.signal);
    throwIfAborted(options.signal);
    const output = await runGrypeVulnerabilityCommandWithRetry(options, configuration);
    throwIfAborted(options.signal);
    const report = parseGrypeReport(output, configuration.grype.maxOutputBytes);
    assertPlatformScanned(options.platform, report.reportedPlatform);
    if (report.provenance) {
      recordScannerProvenance(report.provenance);
    }
    return { provider, vulnerabilities: report.vulnerabilities, provenance: report.provenance };
  } catch (error: unknown) {
    if (options.signal?.aborted) {
      throw getAbortReason(options.signal, 'Security scan aborted');
    }
    // A scan of the wrong platform is an integrity failure, not an outage the
    // availability policy may waive, so it escapes the per-provider error result.
    if (error instanceof ScanPlatformMismatchError) {
      throw error;
    }
    return {
      provider,
      vulnerabilities: [],
      error: getScanErrorMessage(error, 'Unknown security scan error'),
    };
  }
}

function vulnerabilityIdentity(vulnerability: ContainerVulnerability): string {
  return [
    vulnerability.id,
    vulnerability.target || '',
    vulnerability.packageName || '',
    vulnerability.installedVersion || '',
  ].join('\0');
}

function mergeProviderVulnerabilities(results: ProviderScanResult[]): ContainerVulnerability[] {
  const severityRank: Record<SecuritySeverity, number> = {
    UNKNOWN: 0,
    LOW: 1,
    MEDIUM: 2,
    HIGH: 3,
    CRITICAL: 4,
  };
  const merged = new Map<string, ContainerVulnerability>();
  results.forEach((result) => {
    result.vulnerabilities.forEach((vulnerability) => {
      const identity = vulnerabilityIdentity(vulnerability);
      const existing = merged.get(identity);
      if (!existing) {
        merged.set(identity, { ...vulnerability, scanners: [result.provider] });
        return;
      }
      existing.scanners = Array.from(new Set([...existing.scanners!, result.provider])).sort();
      // Stryker disable next-line EqualityOperator: ranks are unique per severity, so an equal rank means the same severity and the assignment is a no-op
      if (severityRank[vulnerability.severity] > severityRank[existing.severity]) {
        existing.severity = vulnerability.severity;
      }
      existing.fixedVersion ||= vulnerability.fixedVersion;
      existing.title ||= vulnerability.title;
      existing.primaryUrl ||= vulnerability.primaryUrl;
    });
  });
  return Array.from(merged.values());
}

function mapToSignatureResult(
  image: string,
  configuration: ReturnType<typeof getSecurityConfiguration>,
  status: SecuritySignatureStatus,
  signatures = 0,
  error?: string,
  effectiveKey: string = configuration.signature.cosign.key,
): ContainerSignatureVerification {
  return {
    verifier: 'cosign',
    image,
    verifiedAt: new Date().toISOString(),
    status,
    keyless: effectiveKey === '',
    signatures,
    ...(error ? { error } : {}),
  };
}

function mapToSbomErrorResult(
  image: string,
  formats: SecuritySbomFormat[],
  errorMessage: string,
  generator: 'trivy' | 'syft' = 'trivy',
): ContainerSecuritySbom {
  return {
    generator,
    image,
    generatedAt: new Date().toISOString(),
    status: 'error',
    formats,
    documentRefs: {},
    error: errorMessage,
  };
}

function resolveSbomFormats(
  requestedFormats: SecuritySbomFormat[] | undefined,
  configuredFormats: SecuritySbomFormat[],
): SecuritySbomFormat[] {
  const source =
    Array.isArray(requestedFormats) && requestedFormats.length > 0
      ? requestedFormats
      : configuredFormats;
  const deduplicated = Array.from(new Set(source));
  const validFormats = deduplicated.filter((format): format is SecuritySbomFormat =>
    SECURITY_SBOM_FORMATS.includes(format as SecuritySbomFormat),
  );
  if (validFormats.length > 0) {
    return validFormats;
  }
  return ['spdx-json'];
}

function parseCosignSignaturesCount(rawOutput: string): number {
  // Stryker disable next-line MethodExpression: JSON.parse ignores surrounding whitespace and the line fallback trims each line, so untrimmed output counts the same
  const output = rawOutput.trim();
  // Stryker disable next-line ConditionalExpression,StringLiteral,BlockStatement: empty output also fails JSON.parse and yields no non-empty lines, so the fallback below returns the same 0
  if (output === '') {
    return 0;
  }

  try {
    const parsed = JSON.parse(output);
    if (Array.isArray(parsed)) {
      return parsed.length;
    }
    // Stryker disable next-line ConditionalExpression,LogicalOperator: the `true` and `||` variants only change a primitive or null result from 0 to 1, and the caller reports at least one signature either way; the variants that skip this return are pinned by the multi-line object test
    if (parsed && typeof parsed === 'object') {
      return 1;
    }
  } catch {
    // Cosign can emit JSON objects per line; parse line by line as a fallback.
  }

  // Stryker disable next-line MethodExpression: an empty line fails JSON.parse and is skipped by the try/catch below, so dropping the filter changes nothing
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  let signaturesCount = 0;
  lines.forEach((line) => {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        signaturesCount += 1;
      }
    } catch {
      // Ignore malformed lines and keep the successful count.
    }
  });
  return signaturesCount;
}

function classifyCosignFailure(errorMessage: string): SecuritySignatureStatus {
  const normalizedMessage = errorMessage.toLowerCase();
  if (COSIGN_UNVERIFIED_PATTERNS.some((pattern) => normalizedMessage.includes(pattern))) {
    return 'unverified';
  }
  return 'error';
}

function getScanErrorMessage(error: unknown, fallback: string): string {
  if (typeof error !== 'object' || error === null) {
    return fallback;
  }

  const message = (error as { message?: unknown }).message;
  // Stryker disable next-line BlockStatement: without this branch a non-empty string still reaches `${message}` below and an empty one reaches the fallback, the same results
  if (typeof message === 'string') {
    return message || fallback;
  }
  if (message) {
    return `${message}`;
  }
  return fallback;
}

const LOCAL_IMAGE_ARCHIVE_NAME = 'local-image.tar';
/**
 * How long the engine may take to start an export, and then to send the next piece of it. Far
 * above the Docker read deadline: a large image on a slow disk takes a while to begin.
 */
const LOCAL_IMAGE_EXPORT_STALL_MS = 120_000;

/** The locally built image could not be exported from its engine; the message is shown as is. */
class LocalImageExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalImageExportError';
  }
}

function describeLocalImageExportFailure(image: string, error: unknown): string {
  if (error instanceof LocalImageUnsupportedError) {
    return error.message;
  }
  const reason = getScanErrorMessage(error, 'Unknown export error');
  const diskHint =
    (error as NodeJS.ErrnoException | undefined)?.code === 'ENOSPC'
      ? ` ${os.tmpdir()} is full; free space there or point TMPDIR at a larger volume.`
      : '';
  return `Could not export locally built image ${image} from the Docker engine (${reason}).${diskHint}`;
}

type ExportStream = NodeJS.ReadableStream & { destroy?: (error?: Error) => void };

/**
 * Ask the engine for the export, giving up after the stall limit or when `request` is aborted.
 * A stream that turns up after that is destroyed.
 */
function openLocalImageExport(
  source: LocalImageSource,
  request: AbortController,
): Promise<ExportStream> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        request.abort(
          new Error(`the engine did not start the export within ${LOCAL_IMAGE_EXPORT_STALL_MS}ms`),
        ),
      LOCAL_IMAGE_EXPORT_STALL_MS,
    );
    const giveUp = () => {
      clearTimeout(timer);
      reject(request.signal.reason);
    };
    request.signal.addEventListener('abort', giveUp, { once: true });
    const settled = () => {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', giveUp);
    };
    source.exportImage(request.signal).then(
      (stream: ExportStream) => {
        settled();
        if (request.signal.aborted) {
          stream.on?.('error', () => {});
          stream.destroy?.();
          return;
        }
        resolve(stream);
      },
      (error: unknown) => {
        settled();
        reject(error);
      },
    );
  });
}

async function exportLocalImageArchive(
  source: LocalImageSource,
  directory: string,
  signal: AbortSignal | undefined,
): Promise<ScannerInputArchive> {
  const archive = {
    hostPath: path.join(directory, LOCAL_IMAGE_ARCHIVE_NAME),
    fileName: LOCAL_IMAGE_ARCHIVE_NAME,
  };
  // The file opens before the engine export is requested, so a failure here never leaves an
  // export stream open behind it.
  const file = await fs.promises.open(archive.hostPath, 'w', 0o600);
  const request = new AbortController();
  let stream: ExportStream | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  // The stream goes first, so the read loop ends with this reason and not the request's.
  const cancel = (reason: Error) => {
    stream?.destroy?.(reason);
    request.abort(reason);
  };
  const abortExport = () => cancel(getAbortReason(signal as AbortSignal, 'Security scan aborted'));
  // Only the engine is timed: the clock is stopped while a chunk is written to disk.
  const awaitData = () => {
    idle = setTimeout(
      () => cancel(new Error(`the engine sent no data for ${LOCAL_IMAGE_EXPORT_STALL_MS}ms`)),
      LOCAL_IMAGE_EXPORT_STALL_MS,
    );
  };
  try {
    throwIfAborted(signal);
    signal?.addEventListener('abort', abortExport, { once: true });
    // Streamed to disk chunk by chunk: a locally built image can be gigabytes.
    stream = await openLocalImageExport(source, request);
    awaitData();
    for await (const chunk of stream) {
      clearTimeout(idle);
      throwIfAborted(signal);
      await file.appendFile(chunk);
      awaitData();
    }
  } finally {
    clearTimeout(idle);
    signal?.removeEventListener('abort', abortExport);
    stream?.destroy?.();
    await file.close();
  }
  if ((await fs.promises.stat(archive.hostPath)).size === 0) {
    throw new Error('the engine returned an empty image archive');
  }
  return archive;
}

interface ExportedLocalImage {
  archive: ScannerInputArchive;
  directory: string;
}

/**
 * Export a locally built image from its Docker engine to a private temporary directory. The
 * caller deletes the directory. An export failure throws LocalImageExportError; a cancelled
 * scan throws its abort reason. Nothing is left behind when it throws.
 */
async function exportLocalImage(
  image: string,
  source: LocalImageSource,
  signal: AbortSignal | undefined,
): Promise<ExportedLocalImage> {
  let directory: string | undefined;
  try {
    directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'drydock-local-image-'));
    const archive = await exportLocalImageArchive(source, directory, signal);
    return { archive, directory };
  } catch (error: unknown) {
    if (directory) {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
    if (signal?.aborted) {
      throw getAbortReason(signal, 'Security scan aborted');
    }
    throw new LocalImageExportError(describeLocalImageExportFailure(image, error));
  }
}

type ImageScanProvider = 'trivy' | 'grype' | 'syft';

/** What a scan's providers need the exported image to be: a host file, a staged volume, or both. */
interface LocalImageStaging {
  /** A provider runs as a local command and reads the file on the host. */
  hostFile: boolean;
  /** The first provider that runs in a worker; its image creates the stager container. */
  workerProvider?: ImageScanProvider;
}

function resolveLocalImageStaging(
  configuration: SecurityConfiguration,
  providers: ImageScanProvider[],
): LocalImageStaging {
  const executions = providers.map((provider) => resolveProviderExecution(provider, configuration));
  return {
    hostFile: executions.includes('command'),
    workerProvider: providers[executions.indexOf('worker')],
  };
}

function removeStagedInput(provider: ImageScanProvider, scanId: string): Promise<void> {
  return getDefaultScannerRuntime()
    .removeInput(provider, scanId)
    .catch((error: unknown) => {
      log
        .child({ component: 'security.scan' })
        .warn(
          `Could not remove scan-input volume for scan ${sanitizeLogParam(scanId)} (${sanitizeLogParam(getScanErrorMessage(error, 'Unknown error'))}); the startup and scheduled cleanup will retry`,
        );
    });
}

interface PreparedLocalImage {
  archive: LocalImageArchive;
  /** Delete the host file and remove the staged volume. Never throws. */
  release: () => Promise<void>;
}

/**
 * Export a locally built image from its engine and make it readable to the scan's providers.
 *
 * The export is spooled to a private temporary directory first, because Docker's archive upload
 * takes a tar and a tar entry needs the file's exact size up front, which the engine's
 * `docker save` stream doesn't give. A provider that runs as a local command reads that file.
 * Providers that run in workers read a volume instead: it is labelled `dd.scan-input=<scan id>`,
 * filled with one upload through a short-lived stager container, and mounted read-only by every
 * worker of the scan, however many providers and SBOM formats it runs. When no provider needs
 * the host file, the spool is deleted as soon as the upload finishes.
 */
async function prepareLocalImage(
  image: string,
  source: LocalImageSource,
  signal: AbortSignal | undefined,
  staging: LocalImageStaging,
): Promise<PreparedLocalImage> {
  const { archive: spool, directory } = await exportLocalImage(image, source, signal);
  const removeSpool = () => fs.promises.rm(directory, { recursive: true, force: true });
  const { workerProvider } = staging;
  const stagedScanId = workerProvider ? randomUUID() : undefined;
  if (workerProvider) {
    try {
      await getDefaultScannerRuntime().stageInput({
        provider: workerProvider,
        scanId: stagedScanId as string,
        archive: spool,
        signal,
      });
    } catch (error: unknown) {
      await removeSpool();
      if (signal?.aborted) {
        throw getAbortReason(signal, 'Security scan aborted');
      }
      throw new LocalImageExportError(
        `Could not stage locally built image ${image} for the scanner worker (${getScanErrorMessage(error, 'Unknown error')}).`,
      );
    }
  }
  if (!staging.hostFile) {
    await removeSpool();
  }
  return {
    archive: {
      fileName: spool.fileName,
      hostPath: staging.hostFile ? spool.hostPath : undefined,
      stagedScanId,
    },
    release: async () => {
      if (staging.hostFile) {
        try {
          await removeSpool();
        } catch (error: unknown) {
          log
            .child({ component: 'security.scan' })
            .warn(
              `Could not delete the exported image archive (${sanitizeLogParam(getScanErrorMessage(error, 'Unknown error'))})`,
            );
        }
      }
      if (workerProvider) {
        await removeStagedInput(workerProvider, stagedScanId as string);
      }
    },
  };
}

/**
 * A locally built image whose export is shared by every scan that is handed it: the first one
 * to need it exports it (and stages it in a worker volume when a scanner runs in a worker), the
 * rest reuse it, and the last `release` deletes it. The vulnerability scan and the SBOM of one
 * scan click use the same export this way. The export is lazy, so a source nothing scans is
 * never exported. Release it in a `finally`. A shared scan run that outlives its first caller
 * `retain`s it, so a caller that gives up never deletes the image under a run still reading it.
 */
export class SharedLocalImage implements LocalImageSource {
  readonly imageId: string;
  private prepared: Promise<PreparedLocalImage> | undefined;
  private holders = 1;

  constructor(private readonly source: LocalImageSource) {
    this.imageId = source.imageId;
  }

  exportImage = (): Promise<NodeJS.ReadableStream> => this.source.exportImage();

  /** @internal The exported image; prepared on the first call, the same one afterwards. */
  prepare(
    image: string,
    signal: AbortSignal | undefined,
    staging: LocalImageStaging,
  ): Promise<LocalImageArchive> {
    this.prepared ??= prepareLocalImage(image, this.source, signal, staging);
    return this.prepared.then(({ archive }) => archive);
  }

  /** @internal Another holder keeps the export alive until it releases too. */
  retain(): void {
    this.holders += 1;
  }

  /** Drop one hold; the last one deletes the exported image, if any scan exported one. */
  async release(): Promise<void> {
    if (this.holders === 0) {
      return;
    }
    this.holders -= 1;
    if (this.holders > 0) {
      return;
    }
    const prepared = this.prepared;
    this.prepared = undefined;
    await (await prepared?.catch(() => undefined))?.release();
  }
}

/** The providers a scanner setting runs: both of them for `both`, the named one otherwise. */
function getScanProviders(scanner: string): Array<'trivy' | 'grype'> {
  return (['trivy', 'grype'] as const).filter(
    (provider) => scanner === 'both' || scanner === provider,
  );
}

/**
 * Run `scan` against `options`, first exporting a locally built image from its Docker engine
 * and handing the scan the archive instead of a registry reference: a file for providers that
 * run as local commands, a staged volume for providers that run in workers (see
 * prepareLocalImage). Both go away when the scan ends, whatever the outcome, unless the source
 * is a SharedLocalImage, whose owner releases it. A SharedLocalImage is staged for every
 * provider its owner may run (the scanners and the SBOM generator), `providers` otherwise.
 * Registry credentials are dropped: nothing in this mode talks to a registry. Registry images
 * run as is. An export failure throws LocalImageExportError; a cancelled scan throws its abort
 * reason.
 */
async function withScanTarget<T>(
  options: ScanImageOptions,
  configuration: SecurityConfiguration,
  providers: ImageScanProvider[],
  scan: (target: ScanImageOptions) => Promise<T>,
): Promise<T> {
  const { localImage } = options;
  if (!localImage) {
    return scan(options);
  }
  if (localImage instanceof SharedLocalImage) {
    const archive = await localImage.prepare(
      options.image,
      options.signal,
      resolveLocalImageStaging(configuration, [
        ...getScanProviders(configuration.scanner),
        ...(configuration.sbom.enabled ? [resolveSbomGenerator(configuration)] : []),
      ]),
    );
    return scan({ ...options, auth: undefined, localImage: undefined, archive });
  }
  const prepared = await prepareLocalImage(
    options.image,
    localImage,
    options.signal,
    resolveLocalImageStaging(configuration, providers),
  );
  try {
    return await scan({
      ...options,
      auth: undefined,
      localImage: undefined,
      archive: prepared.archive,
    });
  } finally {
    await prepared.release();
  }
}

/** Wait for every run, then fail with the first failure, so no scanner outlives its slot. */
async function settleAll<T>(runs: Promise<T>[]): Promise<T[]> {
  let failure: { error: unknown } | undefined;
  const results = await Promise.all(
    runs.map((run) =>
      run.catch((error: unknown) => {
        failure ??= { error };
      }),
    ),
  );
  if (failure) {
    throw failure.error;
  }
  return results as T[];
}

/** Run a vulnerability scan with the configured provider set. */
export async function scanImageForVulnerabilities(
  options: ScanImageOptions,
): Promise<ContainerSecurityScan> {
  throwIfAborted(options.signal);
  const configuration = getSecurityConfiguration();
  const blockSeverities = configuration.blockSeverities;

  if (
    !configuration.enabled ||
    !(['trivy', 'grype', 'both'] as const).includes(configuration.scanner as SecurityScanner)
  ) {
    return mapToErrorResult(
      options.image,
      blockSeverities,
      'Security scanner is disabled or misconfigured',
    );
  }

  const logSecurity = log.child({
    component: 'security.scan',
    scanner: configuration.scanner,
    image: options.image,
  });

  const scanner = configuration.scanner as SecurityScanner;
  const providers = getScanProviders(scanner);
  // A Trivy server scans against its own database, not the local one.
  const usesLocalTrivyDatabase = providers.includes('trivy') && !resolveTrivyServer(configuration);
  let { trivyProvenance } = options;
  // One slot covers the whole image scan, `both` scanners included. Callers that join or reuse
  // a shared scan never get here, and nothing inside asks for a second slot.
  const runScanners = async () => {
    if (usesLocalTrivyDatabase && !trivyProvenance) {
      const before = options.trivyDbUpdatedAt || (await getTrivyDatabaseStatus())?.updatedAt || '';
      trivyProvenance = trivyProvenanceAfterScan(
        before,
        () => getTrivyDatabaseStatus({ fresh: true }),
        options.signal,
      );
    }
    return withScanTarget(options, configuration, providers, (target) =>
      settleAll(providers.map((provider) => scanWithProvider(provider, target, configuration))),
    );
  };
  let providerResults: ProviderScanResult[];
  try {
    providerResults = await imageScanSlots(runScanners, {
      // Trivy runs one command at a time, so on its own a second slot would only park a scan in
      // the Trivy queue, where an urgent one can't get past it. 4 is the setting's default, for
      // a configuration that carries no scan section.
      limit:
        scanner === 'trivy' ? 1 : normalizeScanConcurrency(configuration.scan?.concurrency ?? 4),
      signal: options.signal,
      isUrgent: () => isUrgentScan(options),
    });
  } catch (error: unknown) {
    if (!(error instanceof LocalImageExportError)) {
      throw error;
    }
    logSecurity.error(`Security scan failed (${sanitizeLogParam(error.message)})`);
    return mapToErrorResult(options.image, blockSeverities, error.message, scanner);
  }
  // Once every scanner is done, so the database Trivy used (it may refresh it) is reported.
  const trivyResult = providerResults.find(
    (result) => result.provider === 'trivy' && !result.error,
  );
  if (trivyResult && usesLocalTrivyDatabase) {
    trivyResult.provenance = await trivyProvenance?.();
  }
  const errors = providerResults
    .filter((result) => result.error)
    .map((result) =>
      scanner === 'both'
        ? `${result.provider === 'trivy' ? 'Trivy' : 'Grype'}: ${result.error}`
        : (result.error as string),
    );
  const vulnerabilities =
    scanner === 'both'
      ? mergeProviderVulnerabilities(providerResults)
      : providerResults[0].vulnerabilities;
  const blockingCount = getBlockingCount(vulnerabilities, blockSeverities);
  const status: SecurityScanStatus =
    blockingCount > 0 ? 'blocked' : errors.length > 0 ? 'error' : 'passed';
  // Stryker disable next-line ConditionalExpression,EqualityOperator: with no errors join gives '', which the falsy `error` checks below treat as absent
  const error = errors.length > 0 ? errors.join('; ') : undefined;
  const provenance =
    // Stryker disable next-line ConditionalExpression: a provider that errored reports no provenance, so buildScanProvenance returns undefined for any scan with errors anyway
    errors.length > 0
      ? undefined
      : buildScanProvenance(providerResults.map((result) => result.provenance));

  if (status === 'error') {
    logSecurity.error(`Security scan failed (${sanitizeLogParam(error as string)})`);
  } else {
    logSecurity.info(
      `Scan finished (${vulnerabilities.length} vulnerabilities, ${blockingCount} blocking)`,
    );
  }

  return {
    scanner,
    image: options.image,
    scannedRef: options.image,
    scannedAt: new Date().toISOString(),
    status,
    blockSeverities,
    blockingCount,
    summary: buildSummary(vulnerabilities),
    vulnerabilities: vulnerabilities.slice(0, MAX_STORED_VULNERABILITIES),
    severityIds: collectSeverityIds(vulnerabilities),
    ...(provenance ? { provenance } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * Verify image signatures with cosign.
 * Returns `unverified` when signatures are missing or invalid,
 * and `error` when the verification process itself fails.
 */
export async function verifyImageSignature(
  options: ScanImageOptions,
): Promise<ContainerSignatureVerification> {
  const configuration = getSecurityConfiguration();
  if (!configuration.signature.verify) {
    return mapToSignatureResult(
      options.image,
      configuration,
      'error',
      0,
      'Signature verification is disabled',
    );
  }

  const logSecurity = log.child({
    component: 'security.signature',
    verifier: 'cosign',
    image: options.image,
  });

  const effectiveKey = options.cosign?.key ?? configuration.signature.cosign.key;
  try {
    const cosignOutput = await runCosignVerifyCommand(options, configuration);
    const signatures = parseCosignSignaturesCount(cosignOutput);
    const signaturesCount = signatures > 0 ? signatures : 1;
    logSecurity.info(`Signature verification passed (${signaturesCount} signatures)`);
    return mapToSignatureResult(
      options.image,
      configuration,
      'verified',
      signaturesCount,
      undefined,
      effectiveKey,
    );
  } catch (error: unknown) {
    const errorMessage = getScanErrorMessage(error, 'Unknown signature verification error');
    const status = classifyCosignFailure(errorMessage);
    logSecurity.warn(`Signature verification ${status} (${errorMessage})`);
    return mapToSignatureResult(
      options.image,
      configuration,
      status,
      0,
      errorMessage,
      effectiveKey,
    );
  }
}

/** Generate SBOM documents using the configured provider-neutral generator. */
export async function generateImageSbom(
  options: GenerateSbomOptions,
): Promise<ContainerSecuritySbom> {
  const configuration = getSecurityConfiguration();
  const formats = resolveSbomFormats(options.formats, configuration.sbom.formats);
  const generator = resolveSbomGenerator(configuration);

  if (!configuration.enabled) {
    return mapToSbomErrorResult(
      options.image,
      formats,
      'Security scanner is disabled or misconfigured',
      generator,
    );
  }

  if (!configuration.sbom.enabled) {
    return mapToSbomErrorResult(options.image, formats, 'SBOM generation is disabled', generator);
  }

  const logSecurity = log.child({
    component: 'security.sbom',
    generator,
    image: options.image,
    formats: formats.join(','),
  });

  const documentMap = new Map<SecuritySbomFormat, unknown>();
  const generatedFormats: SecuritySbomFormat[] = [];
  const errors: string[] = [];

  try {
    await withScanTarget(options, configuration, [generator], async (target) => {
      for (const format of formats) {
        try {
          const sbomOutput =
            generator === 'trivy'
              ? await runTrivySbomCommand(target, configuration, format)
              : await runSyftSbomCommand(target, configuration, format);
          documentMap.set(format, JSON.parse(sbomOutput));
          generatedFormats.push(format);
        } catch (error: unknown) {
          errors.push(`${format}: ${getScanErrorMessage(error, 'Unknown SBOM generation error')}`);
        }
      }
    });
  } catch (error: unknown) {
    if (!(error instanceof LocalImageExportError)) {
      throw error;
    }
    logSecurity.warn(sanitizeLogParam(error.message));
    return mapToSbomErrorResult(options.image, formats, error.message, generator);
  }

  const generatedDocuments: Partial<Record<SecuritySbomFormat, unknown>> =
    Object.fromEntries(documentMap);

  if (generatedFormats.length === 0) {
    const errorMessage = errors.join('; ');
    logSecurity.warn(sanitizeLogParam(errorMessage));
    return mapToSbomErrorResult(options.image, formats, errorMessage, generator);
  }

  const sbomResult: ContainerSecuritySbom = {
    generator,
    image: options.image,
    generatedAt: new Date().toISOString(),
    status: 'generated',
    formats: generatedFormats,
    documents: generatedDocuments,
  };

  if (errors.length > 0) {
    // Stryker disable next-line StringLiteral: only two SBOM formats exist and at least one generated on this path, so at most one error is joined and the separator never appears
    sbomResult.error = errors.join('; ');
    logSecurity.warn(`SBOM generation partially failed (${sanitizeLogParam(sbomResult.error)})`);
  } else {
    logSecurity.info(`SBOM generation finished (${sanitizeLogParam(generatedFormats.join(', '))})`);
  }

  return sbomResult;
}

// --- Digest-based scan dedup cache ---

const ERROR_RETRY_FLOOR_MS = 15 * 60 * 1000; // 15 minutes

interface ErrorRetryFloorEntry {
  errorAt: number;
  scanResult: ContainerSecurityScan;
  scannerFingerprint: string;
}

const errorRetryFloor = new Map<string, ErrorRetryFloorEntry>();

/** @internal — test-only reset */
export function _resetErrorRetryFloorForTesting(): void {
  errorRetryFloor.clear();
}

interface DigestScanCacheEntry {
  digest: string;
  scanResult: ContainerSecurityScan;
  scannerFingerprint: string;
  cachedAt: number;
}

type DigestScanResult = { scanResult: ContainerSecurityScan; fromCache: boolean };

interface DigestScanInFlightEntry {
  controller: AbortController;
  promise: Promise<DigestScanResult>;
  retryTransient: boolean;
  /** True until a caller that is not a scheduled or bulk scan waits on this run. */
  background: boolean;
  waiterCount: number;
}

const digestScanCache = new Map<string, DigestScanCacheEntry>();
const digestScansInFlight = new Map<string, DigestScanInFlightEntry>();
/** The latest started scan of each cache key, the only one allowed to store its outcome. */
const latestDigestScans = new Map<string, DigestScanInFlightEntry>();

function waitForDigestScan(
  entry: DigestScanInFlightEntry,
  signal: AbortSignal | undefined,
): Promise<DigestScanResult> {
  return new Promise((resolve, reject) => {
    let attached = true;
    const detach = () => {
      // Stryker disable next-line BooleanLiteral: the `attached` guards below only skip a second detach after the shared run settles, which touches nothing but a count nobody reads again
      attached = false;
      signal?.removeEventListener('abort', handleAbort);
      entry.waiterCount -= 1;
    };
    const handleAbort = () => {
      const reason = getAbortReason(signal as AbortSignal, 'Security scan aborted');
      detach();
      if (entry.waiterCount === 0) {
        entry.controller.abort(reason);
      }
      reject(reason);
    };

    entry.waiterCount += 1;
    signal?.addEventListener('abort', handleAbort, { once: true });

    entry.promise.then(
      (result) => {
        // Stryker disable next-line ConditionalExpression,BlockStatement: an aborted waiter has already rejected, so resolving it again is a no-op and the repeated detach only touches the settled run's count
        if (!attached) {
          return;
        }
        detach();
        resolve(result);
      },
      (error: unknown) => {
        // Stryker disable next-line ConditionalExpression,BlockStatement: an aborted waiter has already rejected, so rejecting it again is a no-op and the repeated detach only touches the settled run's count
        if (!attached) {
          return;
        }
        detach();
        reject(error);
      },
    );
  });
}

function setDigestScanCacheEntry(
  digest: string,
  scanResult: ContainerSecurityScan,
  scannerFingerprint: string,
): void {
  // Stryker disable next-line ConditionalExpression: deleting an absent key is a no-op
  if (digestScanCache.has(digest)) {
    digestScanCache.delete(digest);
  }
  // A scanner failed, or a database can't be read right now: the verdict must never answer for
  // a later scan, and neither may the one before it.
  if (scanResult.error || !scannerFingerprint) {
    return;
  }
  digestScanCache.set(digest, {
    digest,
    scanResult,
    scannerFingerprint,
    cachedAt: Date.now(),
  });

  while (digestScanCache.size > DIGEST_SCAN_CACHE_MAX_ENTRIES) {
    const oldestDigest = digestScanCache.keys().next().value;
    digestScanCache.delete(oldestDigest as string);
  }
}

function markDigestScanCacheEntryAsRecentlyUsed(digest: string, entry: DigestScanCacheEntry): void {
  digestScanCache.delete(digest);
  digestScanCache.set(digest, entry);
}

export function clearDigestScanCache(): void {
  digestScanCache.clear();
}

export function getDigestScanCacheSize(): number {
  return digestScanCache.size;
}

export function updateDigestScanCache(
  digest: string,
  scanResult: ContainerSecurityScan,
  assetUpdatedAt: string,
): void {
  setDigestScanCacheEntry(
    digest,
    { ...scanResult, imageDigest: digest },
    assetUpdatedAt && getScannerFingerprint(assetUpdatedAt),
  );
}

/** How a scan runs and which databases it reads; `databases` is the status read for it. */
function getScannerFingerprint(databases: string): string {
  const configuration = getSecurityConfiguration();
  const executions = getScanProviders(configuration.scanner).map((provider) =>
    resolveProviderExecution(provider, configuration),
  );
  return [configuration.scanner, configuration.backend, ...executions, databases].join(':');
}

function findTrivyDatabase(databases: string): string | undefined {
  return databases.split('|').find((part) => part.startsWith('trivy:'));
}

/**
 * Trivy's provenance for one scan. The read after the scan is the current database, but only one
 * that did not move during the scan is known to be the one Trivy used.
 */
function trivyProvenanceAfterScan(
  before: string,
  readAfter: () => ReturnType<typeof getTrivyDatabaseStatus>,
  signal: AbortSignal | undefined,
): () => Promise<ScannerProvenance | undefined> {
  return async () => {
    const after = before ? await readAfter() : undefined;
    // A cancelled scan publishes nothing.
    if (!after || signal?.aborted) {
      return undefined;
    }
    const current = rememberTrivyProvenance(after.trivyVersion);
    return findTrivyDatabase(after.updatedAt) === findTrivyDatabase(before) ? current : undefined;
  };
}

/**
 * One scanner run per image digest, shared by every caller.
 *
 * By default a fresh cached result (same setup and databases, inside `scanIntervalMs`) is served
 * and an in-flight scan of the same key is joined. That suits the scheduled scan, bulk "scan
 * all" and the update gate, where an unchanged digest needs no new verdict. The update gate
 * sets `requireIdentifiedDatabase`, so it only takes a cached verdict whose databases are all
 * named and unchanged.
 *
 * `reuseCachedResult: false` is for a deliberate rescan (a user clicking "scan" on one
 * container, the fast lane's candidate scan). It never serves the cache or the error retry
 * floor, so the result is always from a scan that started after the request, or from one
 * already in flight for the exact same key. The finished result still refreshes the cache for
 * later callers.
 */
export async function scanImageWithDedup(
  options: ScanImageOptions & {
    digest: string;
    trivyDbUpdatedAt?: string;
    reuseCachedResult?: boolean;
    requireIdentifiedDatabase?: boolean;
  },
  scanIntervalMs: number,
): Promise<{ scanResult: ContainerSecurityScan; fromCache: boolean }> {
  throwIfAborted(options.signal);
  // A platform-aware scan is keyed by digest and platform so two children of one index never
  // share a verdict. Callers that pass no platform keep the digest-only key.
  const key = options.platform ? `${options.digest}|${options.platform}` : options.digest;
  const reuseCachedResult = options.reuseCachedResult !== false;
  const databases = options.trivyDbUpdatedAt || '';
  const scannerFingerprint = getScannerFingerprint(databases);
  // The update gate takes no cached verdict unless every database behind it is named. A status
  // that can't be read stores nothing, so no caller finds one under it.
  const unnamed = options.requireIdentifiedDatabase && databases.includes(':unnamed');
  const cached = reuseCachedResult && !unnamed ? digestScanCache.get(key) : undefined;

  // A real digest only serves a scan that was taken by that digest. A tag scan cached under
  // it (a bulk or on-demand scan of the mutable tag) would otherwise come back stamped as the
  // digest's scan, so it is skipped and the digest is scanned properly instead.
  const cacheEntryDescribesDigest =
    !isImmutableDigest(options.digest) ||
    isScannedRefPinnedTo(cached?.scanResult.scannedRef, options.digest);
  if (
    cached &&
    cacheEntryDescribesDigest &&
    cached.scannerFingerprint === scannerFingerprint &&
    Date.now() - cached.cachedAt < scanIntervalMs
  ) {
    markDigestScanCacheEntryAsRecentlyUsed(key, cached);
    return {
      scanResult: { ...cached.scanResult, imageDigest: options.digest },
      fromCache: true,
    };
  }

  // If the last scan for this digest errored and we're still within the retry
  // floor window, return the recorded error without spawning Trivy again.
  // This bounds retry frequency under aggressive cron schedules or registry
  // outages without letting the error propagate forever. Issue #357.
  const floorEntry = reuseCachedResult ? errorRetryFloor.get(key) : undefined;
  if (
    floorEntry !== undefined &&
    floorEntry.scannerFingerprint === scannerFingerprint &&
    Date.now() - floorEntry.errorAt < ERROR_RETRY_FLOOR_MS
  ) {
    return {
      scanResult: { ...floorEntry.scanResult, imageDigest: options.digest },
      fromCache: true,
    };
  }

  const inFlightKey = `${key}|${scannerFingerprint}`;
  const existingEntry = digestScansInFlight.get(inFlightKey);
  if (existingEntry) {
    // Stryker disable next-line BlockStatement: the new run overwrites this map entry with digestScansInFlight.set below, so deleting the aborted one first changes nothing
    if (existingEntry.controller.signal.aborted) {
      // No await between reading `existingEntry` above and deleting here, so
      // nothing can replace the map entry in between. The identity recheck
      // this used to carry could never be false.
      digestScansInFlight.delete(inFlightKey);
    } else {
      if (options.retryTransient) {
        existingEntry.retryTransient = true;
      }
      if (!options.background) {
        existingEntry.background = false;
      }
      return waitForDigestScan(existingEntry, options.signal);
    }
  }

  // One read after the scan serves both Trivy's provenance and the check below.
  let statusAfterScan: ReturnType<typeof getTrivyDatabaseStatus> | undefined;
  const readStatusAfterScan = () => {
    statusAfterScan ??= getTrivyDatabaseStatus({ fresh: true });
    return statusAfterScan;
  };

  const controller = new AbortController();
  const entry: DigestScanInFlightEntry = {
    controller,
    promise: Promise.resolve(undefined as never),
    retryTransient: options.retryTransient === true,
    background: options.background === true,
    waiterCount: 0,
  };
  const providerOptions: ScanImageOptions = {
    ...options,
    trivyProvenance: trivyProvenanceAfterScan(databases, readStatusAfterScan, controller.signal),
    signal: controller.signal,
    isUrgent: () => !entry.background,
    get retryTransient() {
      return entry.retryTransient;
    },
  };
  // The run, not the caller that started it, owns the exported image: a caller that gives up
  // while others still wait must not delete it under the run. Callers that join this run hand
  // in their own SharedLocalImage, which is never prepared, so one run stages one volume.
  const exportedImage =
    options.localImage instanceof SharedLocalImage ? options.localImage : undefined;
  exportedImage?.retain();
  entry.promise = (async () => {
    const rawScanResult = await scanImageForVulnerabilities(providerOptions);
    const scanResult = { ...rawScanResult, imageDigest: options.digest };
    // Trivy or a warm-up may have replaced a database during the scan.
    const finished =
      databases && !scanResult.error ? (await readStatusAfterScan())?.updatedAt || '' : databases;
    const storable =
      !controller.signal.aborted &&
      latestDigestScans.get(key) === entry &&
      getScannerFingerprint(finished) === scannerFingerprint;

    if (scanResult.status === 'blocked' && (scanResult.error || !storable)) {
      // Not kept, but no older pass may outlive it. A newer blocked verdict stays.
      if (digestScanCache.get(key)?.scanResult.status === 'passed') {
        digestScanCache.delete(key);
      }
    } else if (!storable) {
      // Nobody waits for this scan, a later one owns the entry, or the database moved.
    } else if (scanResult.status === 'error') {
      // Record the error so we can enforce the retry floor on subsequent calls.
      // Do not cache the error in the main cache — a later successful scan
      // should always overwrite without a TTL barrier.
      errorRetryFloor.set(key, {
        errorAt: Date.now(),
        scanResult,
        scannerFingerprint,
      });
    } else {
      // Clear any previous error floor entry and store the successful result.
      errorRetryFloor.delete(key);
      setDigestScanCacheEntry(key, scanResult, databases && scannerFingerprint);
    }

    return { scanResult, fromCache: false };
  })().finally(async () => {
    if (digestScansInFlight.get(inFlightKey) === entry) {
      digestScansInFlight.delete(inFlightKey);
    }
    if (latestDigestScans.get(key) === entry) {
      latestDigestScans.delete(key);
    }
    await exportedImage?.release();
  });
  digestScansInFlight.set(inFlightKey, entry);
  latestDigestScans.set(key, entry);
  void entry.promise.catch(() => undefined);
  return waitForDigestScan(entry, options.signal);
}
