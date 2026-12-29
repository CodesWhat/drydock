import { execFile } from 'node:child_process';
import { isAbsolute as isAbsolutePath, win32 as win32Path } from 'node:path';
import { getSecurityConfiguration, type SecuritySbomFormat } from '../configuration/index.js';
import {
  DOCKER_READ_TIMEOUT_MS,
  readWithDeadline,
} from '../triggers/providers/docker/docker-read-deadline.js';
import type { ScannerAssetManager, ScannerAssetStatus } from './assets.js';
import { resolveProviderExecution, resolveTrivyServer } from './backend-resolution.js';
import { rememberTrivyProvenance } from './provenance.js';
import { getDefaultScannerRuntime } from './scanner-runtime.js';

type SecurityRuntimeToolStatus = {
  enabled: boolean;
  command: string;
  commandAvailable: boolean | null;
  status: 'ready' | 'missing' | 'disabled';
  message: string;
};

interface SecurityRuntimeProviderStatus extends SecurityRuntimeToolStatus {
  provider: 'trivy' | 'grype' | 'syft';
  role: 'scanner' | 'sbom';
}

export interface SecurityRuntimeStatus {
  checkedAt: string;
  ready: boolean;
  backend: string;
  availabilityPolicy: string;
  gate: {
    mode: 'on' | 'off';
    allowNoWorse: boolean;
  };
  scanner: SecurityRuntimeToolStatus & {
    scanner: string;
    server: string;
  };
  signature: SecurityRuntimeToolStatus;
  sbom: {
    enabled: boolean;
    formats: SecuritySbomFormat[];
    generator: 'trivy' | 'syft';
  };
  providers: SecurityRuntimeProviderStatus[];
  assets: ScannerAssetStatus[];
  requirements: string[];
}

interface CommandAvailabilityResult {
  available: boolean;
  invalidPath: boolean;
}

export interface TrivyDatabaseStatus {
  updatedAt: string;
  downloadedAt?: string;
}

const COMMAND_CHECK_TIMEOUT_MS = 4_000;
const COMMAND_CHECK_BUFFER_BYTES = 256 * 1024;
const TRIVY_DB_STATUS_CACHE_TTL_MS = 5 * 60 * 1000;
const TRIVY_DB_STATUS_TIMEOUT_MS = 10_000;
const TRIVY_DB_STATUS_MAX_BUFFER = 512 * 1024;
const DISALLOWED_COMMAND_CHARACTERS_PATTERN = /[;|$]/;

let trivyDbStatusCache: { status: TrivyDatabaseStatus; expiresAt: number } | undefined;
type TrivyDatabaseStatusInFlight = {
  promise: Promise<TrivyDatabaseStatus | undefined>;
};
let trivyDbStatusInFlight: TrivyDatabaseStatusInFlight | undefined;

type ScannerDatabaseStatusPayload = {
  built?: unknown;
  database?: { built?: unknown };
  db?: { built?: unknown };
  VulnerabilityDB?: {
    UpdatedAt?: unknown;
    DownloadedAt?: unknown;
  };
};

interface RuntimeToolCheck {
  enabled: boolean;
  command: string;
  availability: CommandAvailabilityResult;
}

export function hasValidCommandPath(command: string): boolean {
  if (command.includes('\0') || DISALLOWED_COMMAND_CHARACTERS_PATTERN.test(command)) {
    return false;
  }

  const hasPathSeparator = command.includes('/') || command.includes('\\');
  if (hasPathSeparator) {
    const isAbsoluteForRuntime =
      process.platform === 'win32' ? win32Path.isAbsolute(command) : isAbsolutePath(command);
    return isAbsoluteForRuntime;
  }

  return !/\s/.test(command);
}

function checkCommandAvailability(command: string): Promise<CommandAvailabilityResult> {
  const commandValue = command.trim();
  if (!commandValue) {
    return Promise.resolve({ available: false, invalidPath: false });
  }

  if (!hasValidCommandPath(commandValue)) {
    return Promise.resolve({ available: false, invalidPath: true });
  }

  return new Promise((resolve) => {
    execFile(
      commandValue,
      ['--version'],
      {
        timeout: COMMAND_CHECK_TIMEOUT_MS,
        maxBuffer: COMMAND_CHECK_BUFFER_BYTES,
        env: process.env,
      },
      (error) => {
        if (!error) {
          resolve({ available: true, invalidPath: false });
          return;
        }

        const errorCode = (error as NodeJS.ErrnoException)?.code;
        if (
          errorCode === 'ENOENT' ||
          errorCode === 'EACCES' ||
          errorCode === 'EPERM' ||
          errorCode === 'ETIMEDOUT'
        ) {
          resolve({ available: false, invalidPath: false });
          return;
        }

        // A non-zero exit code still means the command exists and can be invoked.
        resolve({ available: true, invalidPath: false });
      },
    );
  });
}

function buildDisabledToolStatus(message: string): SecurityRuntimeToolStatus {
  return {
    enabled: false,
    command: '',
    commandAvailable: null,
    status: 'disabled',
    message,
  };
}

function getUnavailableCommandMessage(
  toolName: 'Trivy' | 'Grype' | 'Syft' | 'Cosign',
  command: string,
  invalidPath: boolean,
): string {
  if (invalidPath) {
    return `${toolName} command "${command}" is invalid; use a command name or absolute path`;
  }
  return `${toolName} command "${command}" is not available in this runtime`;
}

function buildSignatureMessage(check: RuntimeToolCheck): string {
  if (check.availability.available) {
    return 'Cosign is ready for signature verification';
  }
  return getUnavailableCommandMessage('Cosign', check.command, check.availability.invalidPath);
}

function buildSignatureRuntimeStatus(check: RuntimeToolCheck): SecurityRuntimeToolStatus {
  if (!check.enabled) {
    return buildDisabledToolStatus('Signature verification is disabled');
  }

  return {
    enabled: true,
    command: check.command,
    commandAvailable: check.availability.available,
    status: check.availability.available ? 'ready' : 'missing',
    message: buildSignatureMessage(check),
  };
}

function buildRequirement(
  toolName: 'trivy' | 'cosign',
  check: RuntimeToolCheck,
): string | undefined {
  if (!check.enabled || check.availability.available) {
    return undefined;
  }
  return `Install ${toolName} (configured command: "${check.command}")`;
}

function isDefinedValue<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function getUnavailableProviderMessage(
  providers: SecurityRuntimeProviderStatus[],
  fallback: string,
): string {
  const unavailable = providers.find((provider) => provider.status !== 'ready');
  // Validated scanner configuration always selects at least one provider, and every provider
  // status is constructed with a message. Retain a defensive fallback for unexpected callers.
  /* v8 ignore next -- @preserve */
  if (!unavailable) return fallback;
  return unavailable.message;
}

async function resolveRuntimeToolCheck(
  enabled: boolean,
  configuredCommand: string | undefined,
  defaultCommand: string,
): Promise<RuntimeToolCheck> {
  if (!enabled) {
    return {
      enabled: false,
      command: '',
      availability: { available: false, invalidPath: false },
    };
  }

  const command = configuredCommand || defaultCommand;
  const availability = await checkCommandAvailability(command);
  return {
    enabled: true,
    command,
    availability,
  };
}

export function clearTrivyDatabaseStatusCache(): void {
  trivyDbStatusCache = undefined;
  trivyDbStatusInFlight = undefined;
}

async function runDatabaseStatusCommand(
  command: string,
  args: string[],
): Promise<ScannerDatabaseStatusPayload | undefined> {
  try {
    const output = await new Promise<string>((resolve, reject) => {
      execFile(
        command,
        args,
        {
          timeout: TRIVY_DB_STATUS_TIMEOUT_MS,
          maxBuffer: TRIVY_DB_STATUS_MAX_BUFFER,
          env: process.env,
        },
        (error, stdout) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(`${stdout || ''}`);
        },
      );
    });
    const parsed: unknown = JSON.parse(output);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as ScannerDatabaseStatusPayload)
      : undefined;
  } catch {
    return undefined;
  }
}

const GRYPE_DB_STATUS_ARGS = ['db', 'status', '-o', 'json'];

function readGrypeBuilt(parsed: ScannerDatabaseStatusPayload | undefined): string | undefined {
  const built = parsed?.built ?? parsed?.database?.built ?? parsed?.db?.built;
  return typeof built === 'string' && built.trim() ? built.trim() : undefined;
}

async function getGrypeDatabaseUpdatedAt(command: string): Promise<string | undefined> {
  return readGrypeBuilt(await runDatabaseStatusCommand(command, GRYPE_DB_STATUS_ARGS));
}

async function withDatabaseStatusCache(
  now: number,
  compute: () => Promise<TrivyDatabaseStatus | undefined>,
): Promise<TrivyDatabaseStatus | undefined> {
  let inFlightEntry: TrivyDatabaseStatusInFlight;
  inFlightEntry = {
    promise: (async (): Promise<TrivyDatabaseStatus | undefined> => {
      const status = await compute();
      if (status && trivyDbStatusInFlight === inFlightEntry) {
        trivyDbStatusCache = { status, expiresAt: now + TRIVY_DB_STATUS_CACHE_TTL_MS };
      }
      return status;
    })(),
  };
  trivyDbStatusInFlight = inFlightEntry;

  try {
    return await inFlightEntry.promise;
  } finally {
    if (trivyDbStatusInFlight === inFlightEntry) {
      trivyDbStatusInFlight = undefined;
    }
  }
}

/** `trivy version` as JSON, against the cache directory the scans are told to use. */
function trivyVersionArgs(extraArgs: string[] = []): string[] {
  const index = extraArgs.findIndex(
    (argument) => argument === '--cache-dir' || argument.startsWith('--cache-dir='),
  );
  const cacheDir =
    index < 0 ? [] : extraArgs.slice(index, index + (extraArgs[index] === '--cache-dir' ? 2 : 1));
  return ['version', '--format', 'json', ...cacheDir];
}

/** A short-lived worker that only reports on the database in the provider's cache volume. */
function runDatabaseStatusWorker(
  provider: 'trivy' | 'grype',
  args: string[],
  providerTimeoutMs: number,
): Promise<string> {
  const timeoutMs = Math.min(DOCKER_READ_TIMEOUT_MS, providerTimeoutMs);
  return readWithDeadline(
    getDefaultScannerRuntime().run({
      provider,
      args,
      timeoutMs,
      maxOutputBytes: TRIVY_DB_STATUS_MAX_BUFFER,
    }),
    `Database status from the ${provider} worker`,
    timeoutMs,
  );
}

/**
 * `trivy version --format json` (the version and the DB build), through the local command or
 * the worker. Run once per database state by the scan provenance cache, never once per scan.
 * Rejects when Trivy can't report it.
 */
export async function loadTrivyVersionPayload(): Promise<unknown> {
  const configuration = getSecurityConfiguration();
  const args = trivyVersionArgs(configuration.trivy.extraArgs);
  if (resolveProviderExecution('trivy', configuration) === 'worker') {
    return JSON.parse(await runDatabaseStatusWorker('trivy', args, configuration.trivy.timeout));
  }
  const command = `${configuration.trivy.command || 'trivy'}`.trim() || 'trivy';
  if (!hasValidCommandPath(command)) {
    throw new Error(`Trivy command "${command}" is invalid`);
  }
  const payload = await runDatabaseStatusCommand(command, args);
  if (payload === undefined) {
    throw new Error('Trivy did not report its version');
  }
  return payload;
}

function readTrivyUpdatedAt(payload: unknown): string | undefined {
  const updatedAt = (payload as ScannerDatabaseStatusPayload | null | undefined)?.VulnerabilityDB
    ?.UpdatedAt;
  return typeof updatedAt === 'string' && updatedAt ? updatedAt : undefined;
}

/** The database date a worker reports, and Trivy's whole answer for provenance. */
async function readWorkerDatabase(
  provider: 'trivy' | 'grype',
  configuration: ReturnType<typeof getSecurityConfiguration>,
): Promise<{ updatedAt: string | undefined; trivyVersion?: unknown }> {
  if (provider === 'trivy') {
    const trivyVersion = await loadTrivyVersionPayload();
    return { updatedAt: readTrivyUpdatedAt(trivyVersion), trivyVersion };
  }
  const output = await runDatabaseStatusWorker(
    provider,
    GRYPE_DB_STATUS_ARGS,
    configuration.grype.timeout,
  );
  return { updatedAt: readGrypeBuilt(JSON.parse(output) ?? undefined) };
}

async function readCommandDatabase(
  provider: 'trivy' | 'grype',
  configuration: ReturnType<typeof getSecurityConfiguration>,
): Promise<string | undefined> {
  const command = `${configuration[provider].command || ''}`.trim() || provider;
  if (provider === 'grype') {
    return getGrypeDatabaseUpdatedAt(command);
  }
  const args = trivyVersionArgs(configuration.trivy.extraArgs);
  return readTrivyUpdatedAt(await runDatabaseStatusCommand(command, args));
}

/**
 * The fingerprint of a setup that uses a worker or a Trivy server, one part per scanner.
 * Undefined when any scanner's database can't be read right now.
 */
async function getMixedDatabaseStatus(
  configuration: ReturnType<typeof getSecurityConfiguration>,
  providers: Array<'trivy' | 'grype'>,
): Promise<TrivyDatabaseStatus | undefined> {
  // The Trivy server owns its database, and the client can't report which one it has.
  const onServer = (provider: 'trivy' | 'grype') =>
    provider === 'trivy' && resolveTrivyServer(configuration) !== '';
  const inWorker = (provider: 'trivy' | 'grype') =>
    resolveProviderExecution(provider, configuration) === 'worker';
  let trivyVersion: unknown;
  try {
    const assets = providers.some((provider) => !onServer(provider) && inWorker(provider))
      ? await getDefaultScannerRuntime().assets.status()
      : [];
    const parts = await Promise.all(
      providers.map(async (provider) => {
        if (onServer(provider)) {
          return 'trivy:server';
        }
        if (!inWorker(provider)) {
          const updatedAt = await readCommandDatabase(provider, configuration);
          return updatedAt ? `${provider}:${updatedAt}` : undefined;
        }
        const asset = assets.find((candidate) => candidate.provider === provider);
        // Only a present, idle image is asked, so reading a status never pulls one.
        if (asset?.state !== 'ready') {
          return undefined;
        }
        const database = await readWorkerDatabase(provider, configuration);
        trivyVersion ??= database.trivyVersion;
        return (
          database.updatedAt &&
          `${provider}:${asset.resolvedDigest || asset.configuredImage}:${database.updatedAt}`
        );
      }),
    );
    if (!parts.every(isDefinedValue)) {
      return undefined;
    }
    const updatedAt = parts.sort().join('|');
    // The answer doubles as the provenance of the scan it was read after.
    rememberTrivyProvenance(trivyVersion, updatedAt);
    return { updatedAt };
  } catch {
    return undefined;
  }
}

/**
 * The databases behind the configured scanners, reused for a few minutes. `fresh` skips that
 * reuse but still shares a read already running. `afterScan` starts a new one, since a running
 * read may predate what the scan changed.
 */
export async function getTrivyDatabaseStatus({
  fresh = false,
  afterScan = false,
}: {
  fresh?: boolean;
  afterScan?: boolean;
} = {}): Promise<TrivyDatabaseStatus | undefined> {
  if (afterScan) {
    clearTrivyDatabaseStatusCache();
  }
  const now = Date.now();
  if (!fresh && trivyDbStatusCache && trivyDbStatusCache.expiresAt > now) {
    return trivyDbStatusCache.status;
  }
  if (trivyDbStatusInFlight) {
    return trivyDbStatusInFlight.promise;
  }

  const configuration = getSecurityConfiguration();
  const scannerProviderIds: Array<'trivy' | 'grype'> =
    configuration.scanner === 'both'
      ? ['trivy', 'grype']
      : configuration.scanner === 'grype'
        ? ['grype']
        : ['trivy'];
  if (
    (scannerProviderIds.includes('trivy') && resolveTrivyServer(configuration) !== '') ||
    scannerProviderIds.some(
      (provider) => resolveProviderExecution(provider, configuration) === 'worker',
    )
  ) {
    return withDatabaseStatusCache(now, () =>
      getMixedDatabaseStatus(configuration, scannerProviderIds),
    );
  }
  if (configuration.scanner === 'grype') {
    return withDatabaseStatusCache(now, async () => {
      const grypeUpdatedAt = await getGrypeDatabaseUpdatedAt(
        `${configuration.grype.command || 'grype'}`.trim() || 'grype',
      );
      return grypeUpdatedAt ? { updatedAt: `grype:${grypeUpdatedAt}` } : undefined;
    });
  }
  const trivyCommand = configuration.trivy.command || 'trivy';

  return withDatabaseStatusCache(now, async () => {
    const args = trivyVersionArgs(configuration.trivy.extraArgs);
    const parsed = await runDatabaseStatusCommand(trivyCommand, args);
    const updatedAt = parsed?.VulnerabilityDB?.UpdatedAt;
    if (typeof updatedAt !== 'string' || updatedAt === '') {
      return undefined;
    }
    const grypeUpdatedAt =
      configuration.scanner === 'both'
        ? await getGrypeDatabaseUpdatedAt(
            `${configuration.grype.command || 'grype'}`.trim() || 'grype',
          )
        : undefined;
    if (configuration.scanner === 'both' && !grypeUpdatedAt) {
      return undefined;
    }

    return {
      updatedAt:
        configuration.scanner === 'both' ? `${updatedAt}|grype:${grypeUpdatedAt}` : updatedAt,
      downloadedAt:
        typeof parsed?.VulnerabilityDB?.DownloadedAt === 'string'
          ? parsed.VulnerabilityDB.DownloadedAt
          : undefined,
    };
  });
}

export async function getSecurityRuntimeStatus(): Promise<SecurityRuntimeStatus> {
  const configuration = getSecurityConfiguration();
  const backend = configuration.backend || 'auto';
  const sbomGenerator: 'trivy' | 'syft' =
    configuration.sbom.generator === 'syft' ||
    (configuration.sbom.generator === 'auto' && configuration.scanner === 'grype')
      ? 'syft'
      : 'trivy';
  const scannerProviders = (
    configuration.scanner === 'both'
      ? ['trivy', 'grype']
      : configuration.scanner
        ? [configuration.scanner]
        : []
  ) as Array<'trivy' | 'grype'>;
  const requiredProviders = Array.from(
    new Set([...scannerProviders, ...(configuration.sbom.enabled ? [sbomGenerator] : [])]),
  ) as Array<'trivy' | 'grype' | 'syft'>;
  const execution = (provider: 'trivy' | 'grype' | 'syft' | 'cosign') =>
    resolveProviderExecution(provider, configuration);
  const cosignExecution = configuration.signature.verify ? execution('cosign') : 'command';
  const workerProviders = [
    ...requiredProviders.filter((provider) => execution(provider) === 'worker'),
    ...(cosignExecution === 'worker' ? (['cosign'] as const) : []),
  ];
  let assets: ScannerAssetStatus[] = [];
  let assetsError: string | undefined;
  if (workerProviders.length > 0) {
    try {
      assets = await getDefaultScannerRuntime().assets.status();
    } catch (error: unknown) {
      assetsError =
        error instanceof Error ? error.message : 'Docker scanner runtime is unavailable';
    }
  }

  const providerStatuses: SecurityRuntimeProviderStatus[] = await Promise.all(
    requiredProviders.map(async (provider): Promise<SecurityRuntimeProviderStatus> => {
      const role = scannerProviders.includes(provider as 'trivy' | 'grype') ? 'scanner' : 'sbom';
      if (execution(provider) === 'command') {
        const check = await resolveRuntimeToolCheck(
          true,
          configuration[provider].command,
          provider,
        );
        const toolName = `${provider[0].toUpperCase()}${provider.slice(1)}` as
          | 'Trivy'
          | 'Grype'
          | 'Syft';
        return {
          provider,
          role,
          enabled: true,
          command: check.command,
          commandAvailable: check.availability.available,
          status: check.availability.available ? 'ready' : 'missing',
          message: check.availability.available
            ? `${toolName} is ready`
            : getUnavailableCommandMessage(toolName, check.command, check.availability.invalidPath),
        };
      }
      if (assetsError !== undefined) {
        return {
          provider,
          role,
          enabled: true,
          command: configuration[provider].workerImage,
          commandAvailable: false,
          status: 'missing',
          message: assetsError,
        };
      }
      const asset = assets.find((candidate) => candidate.provider === provider);
      return {
        provider,
        role,
        enabled: true,
        command: asset?.configuredImage || configuration[provider].workerImage,
        commandAvailable: asset?.state === 'ready',
        status: asset?.state === 'ready' ? 'ready' : 'missing',
        message:
          asset?.state === 'ready'
            ? `${provider} worker image is ready`
            : asset?.lastError || `${provider} worker image is not ready`,
      };
    }),
  );

  const scannerProviderStatuses = providerStatuses.filter(
    (provider) => provider.role === 'scanner',
  );
  const scannersReady =
    scannerProviderStatuses.length > 0 &&
    scannerProviderStatuses.every((provider) => provider.status === 'ready');
  const scannerCheck: RuntimeToolCheck = {
    enabled: configuration.enabled,
    command: scannerProviderStatuses.map((provider) => provider.command).join(', '),
    availability: { available: scannersReady, invalidPath: false },
  };
  const signatureCheck = await resolveRuntimeToolCheck(
    Boolean(configuration.signature.verify) && cosignExecution === 'command',
    configuration.signature.cosign.command,
    'cosign',
  );
  const scannerExecutions = scannerProviders.map(execution);
  const scannerVia =
    scannerExecutions.length > 0 &&
    scannerExecutions.every((value) => value === scannerExecutions[0])
      ? scannerExecutions[0] === 'command'
        ? 'command'
        : backend === 'remote'
          ? 'remote'
          : 'docker'
      : 'auto';

  const scannerStatus = configuration.enabled
    ? {
        enabled: true,
        command: scannerCheck.command,
        commandAvailable: scannersReady,
        status: scannersReady ? ('ready' as const) : ('missing' as const),
        message:
          configuration.scanner === 'trivy' && execution('trivy') === 'command'
            ? scannersReady
              ? configuration.trivy.server
                ? 'Trivy client is ready (server mode enabled)'
                : 'Trivy client is ready'
              : getUnavailableProviderMessage(scannerProviderStatuses, 'Trivy is unavailable')
            : scannersReady
              ? configuration.scanner === 'both'
                ? `Both scanners are ready via ${scannerVia}`
                : `${configuration.scanner} scanner is ready via ${scannerVia}`
              : getUnavailableProviderMessage(
                  scannerProviderStatuses,
                  'One or more configured scanner providers are unavailable',
                ),
        scanner: configuration.scanner,
        server: configuration.trivy.server || '',
      }
    : {
        ...buildDisabledToolStatus('Vulnerability scanner is disabled'),
        scanner: configuration.scanner,
        server: configuration.trivy.server || '',
      };
  const cosignAsset =
    cosignExecution === 'worker'
      ? assets.find((candidate) => candidate.provider === 'cosign')
      : undefined;
  const cosignWorkerReady = assetsError === undefined && cosignAsset?.state === 'ready';
  const cosignWorkerImage =
    cosignAsset?.configuredImage || configuration.signature.cosign.workerImage;
  const signatureStatus: SecurityRuntimeToolStatus =
    configuration.signature.verify && cosignExecution === 'worker'
      ? {
          enabled: true,
          command: cosignWorkerImage,
          commandAvailable: cosignWorkerReady,
          status: cosignWorkerReady ? 'ready' : 'missing',
          message: cosignWorkerReady
            ? 'Cosign worker is ready for signature verification'
            : assetsError || cosignAsset?.lastError || 'Cosign worker image is not ready',
        }
      : buildSignatureRuntimeStatus(signatureCheck);
  const requirements = [
    ...providerStatuses
      .filter((provider) => provider.status !== 'ready')
      .map((provider) =>
        execution(provider.provider) === 'command'
          ? `Install ${provider.provider} (configured command: "${provider.command}")`
          : `Pull and warm ${provider.provider} worker (${provider.command})`,
      ),
    cosignExecution === 'worker' && !cosignWorkerReady
      ? `Pull and warm cosign worker (${cosignWorkerImage})`
      : undefined,
    buildRequirement('cosign', signatureCheck),
  ].filter(isDefinedValue);

  const ready =
    configuration.enabled &&
    providerStatuses.every((provider) => provider.status === 'ready') &&
    (!configuration.signature.verify || signatureStatus.status === 'ready');

  return {
    checkedAt: new Date().toISOString(),
    ready,
    backend,
    availabilityPolicy: configuration.availabilityPolicy || 'block',
    gate: {
      mode: configuration.gate?.mode || 'on',
      allowNoWorse: configuration.gate?.allowNoWorse === true,
    },
    scanner: scannerStatus,
    signature: signatureStatus,
    sbom: {
      enabled: configuration.sbom.enabled,
      formats: configuration.sbom.formats,
      generator: sbomGenerator,
    },
    providers: providerStatuses,
    assets,
    requirements,
  };
}

export function getScannerAssetManager(): ScannerAssetManager {
  return getDefaultScannerRuntime().assets;
}
