import { execFile } from 'node:child_process';
import { isAbsolute as isAbsolutePath, win32 as win32Path } from 'node:path';
import { getSecurityConfiguration, type SecuritySbomFormat } from '../configuration/index.js';
import type { ScannerAssetManager, ScannerAssetStatus } from './assets.js';
import { resolveProviderExecution } from './backend-resolution.js';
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

async function getGrypeDatabaseUpdatedAt(command: string): Promise<string | undefined> {
  const parsed = await runDatabaseStatusCommand(command, ['db', 'status', '-o', 'json']);
  const built = parsed?.built ?? parsed?.database?.built ?? parsed?.db?.built;
  return typeof built === 'string' && built.trim() ? built.trim() : undefined;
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

const TRIVY_VERSION_ARGS = ['version', '--format', 'json'];

/**
 * `trivy version --format json` (the version and the DB build), through the local command or
 * the worker. Run once per database state by the scan provenance cache, never once per scan.
 * Rejects when Trivy can't report it.
 */
export async function loadTrivyVersionPayload(): Promise<unknown> {
  const configuration = getSecurityConfiguration();
  if (resolveProviderExecution('trivy', configuration) === 'worker') {
    const output = await getDefaultScannerRuntime().run({
      provider: 'trivy',
      args: TRIVY_VERSION_ARGS,
      timeoutMs: TRIVY_DB_STATUS_TIMEOUT_MS,
      maxOutputBytes: TRIVY_DB_STATUS_MAX_BUFFER,
    });
    return JSON.parse(output);
  }
  const command = `${configuration.trivy.command || 'trivy'}`.trim() || 'trivy';
  if (!hasValidCommandPath(command)) {
    throw new Error(`Trivy command "${command}" is invalid`);
  }
  const payload = await runDatabaseStatusCommand(command, TRIVY_VERSION_ARGS);
  if (payload === undefined) {
    throw new Error('Trivy did not report its version');
  }
  return payload;
}

export async function getTrivyDatabaseStatus(): Promise<TrivyDatabaseStatus | undefined> {
  const now = Date.now();
  if (trivyDbStatusCache && trivyDbStatusCache.expiresAt > now) {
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
    scannerProviderIds.some(
      (provider) => resolveProviderExecution(provider, configuration) === 'worker',
    )
  ) {
    try {
      const assets = await getDefaultScannerRuntime().assets.status();
      const selected = assets.filter((asset) =>
        scannerProviderIds.includes(asset.provider as 'trivy' | 'grype'),
      );
      // An asset that could not be inspected keeps its old metadata, which must not stand in
      // for the current database and let a cached verdict be served.
      if (selected.length === 0 || selected.some((asset) => asset.state === 'error')) {
        return undefined;
      }
      return {
        updatedAt: selected
          .map(
            (asset) =>
              `${asset.provider}:${asset.resolvedDigest || asset.configuredImage}:${asset.databaseUpdatedAt || asset.cacheUpdatedAt || 'unknown'}`,
          )
          .sort()
          .join('|'),
      };
    } catch {
      return undefined;
    }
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
    const parsed = await runDatabaseStatusCommand(trivyCommand, ['version', '--format', 'json']);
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
