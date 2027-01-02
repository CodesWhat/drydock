import { execFile } from 'node:child_process';
import { isAbsolute as isAbsolutePath, win32 as win32Path } from 'node:path';
import { getSecurityConfiguration, type SecuritySbomFormat } from '../configuration/index.js';
import {
  DOCKER_READ_TIMEOUT_MS,
  readWithDeadline,
} from '../triggers/providers/docker/docker-read-deadline.js';
import type { ScannerAssetManager, ScannerAssetStatus } from './assets.js';
import { resolveProviderExecution, resolveTrivyServer } from './backend-resolution.js';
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
  /** One part per scanner naming its database, `<scanner>:unnamed` where the setup can't. */
  updatedAt: string;
  /** Trivy's `version` answer from the same read, for the provenance of a scan. */
  trivyVersion?: unknown;
}

type DatabaseProvider = 'trivy' | 'grype';

const COMMAND_CHECK_TIMEOUT_MS = 4_000;
const COMMAND_CHECK_BUFFER_BYTES = 256 * 1024;
const TRIVY_DB_STATUS_CACHE_TTL_MS = 5 * 60 * 1000;
const TRIVY_DB_STATUS_TIMEOUT_MS = 10_000;
const TRIVY_DB_STATUS_MAX_BUFFER = 512 * 1024;
// `grype db status` checksums the whole database, about 4 GB, which takes over 30s on a disk
// slower than about 140 MB/s, in a worker or as a local command.
const GRYPE_DB_STATUS_TIMEOUT_MS = 2 * 60 * 1000;
const DISALLOWED_COMMAND_CHARACTERS_PATTERN = /[;|$]/;

let databaseStatusCache: { status: TrivyDatabaseStatus; expiresAt: number } | undefined;
let runningDatabaseRead: Promise<TrivyDatabaseStatus | undefined> | undefined;
/** The one shared read that starts when the running one ends. */
let nextDatabaseRead: Promise<TrivyDatabaseStatus | undefined> | undefined;
/** Commands that have reported a database date, so silence from one is a failed read. */
const commandsWithDatabase = new Set<DatabaseProvider>();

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

/** Forget every status read, including which commands have named a database. */
export function clearTrivyDatabaseStatusCache(): void {
  databaseStatusCache = undefined;
  runningDatabaseRead = undefined;
  nextDatabaseRead = undefined;
  commandsWithDatabase.clear();
}

async function runDatabaseStatusCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<ScannerDatabaseStatusPayload | undefined> {
  try {
    const exited = new Promise<string>((resolve, reject) => {
      execFile(
        command,
        args,
        {
          timeout: timeoutMs,
          // A command may ignore SIGTERM and never exit.
          killSignal: 'SIGKILL',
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
    // A killed process can still take arbitrarily long to be reaped.
    const output = await readWithDeadline(exited, `Database status from ${command}`, timeoutMs);
    const parsed: unknown = JSON.parse(output);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as ScannerDatabaseStatusPayload)
      : undefined;
  } catch {
    return undefined;
  }
}

/** `trivy version` as JSON, against the cache directory the scans are told to use. */
function trivyVersionArgs(extraArgs: string[] = []): string[] {
  // Like the CLI, the last one wins.
  const index = extraArgs
    .map((argument) => argument === '--cache-dir' || argument.startsWith('--cache-dir='))
    .lastIndexOf(true);
  const cacheDir =
    index < 0 ? [] : extraArgs.slice(index, index + (extraArgs[index] === '--cache-dir' ? 2 : 1));
  return ['version', '--format', 'json', ...cacheDir];
}

/** A short-lived worker that only reports on the database in the provider's cache volume. */
function runDatabaseStatusWorker(
  provider: DatabaseProvider,
  args: string[],
  providerTimeoutMs: number,
): Promise<string> {
  const deadlineMs = provider === 'grype' ? GRYPE_DB_STATUS_TIMEOUT_MS : DOCKER_READ_TIMEOUT_MS;
  const timeoutMs = Math.min(deadlineMs, providerTimeoutMs);
  return readWithDeadline(
    getDefaultScannerRuntime().run({
      provider,
      args,
      timeoutMs,
      maxOutputBytes: TRIVY_DB_STATUS_MAX_BUFFER,
      pullMissingImage: false,
    }),
    `Database status from the ${provider} worker`,
    timeoutMs,
  );
}

/**
 * `trivy version --format json` (the version and the DB build), through the local command or
 * the worker. Rejects when Trivy can't report it.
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
  const payload = await runDatabaseStatusCommand(command, args, TRIVY_DB_STATUS_TIMEOUT_MS);
  if (payload === undefined) {
    throw new Error('Trivy did not report its version');
  }
  if (readTrivyUpdatedAt(payload)) {
    commandsWithDatabase.add('trivy');
  }
  return payload;
}

function readTrivyUpdatedAt(payload: unknown): string | undefined {
  const updatedAt = (payload as ScannerDatabaseStatusPayload | undefined)?.VulnerabilityDB
    ?.UpdatedAt;
  return typeof updatedAt === 'string' && updatedAt.trim() ? updatedAt.trim() : undefined;
}

function readGrypeBuilt(parsed: ScannerDatabaseStatusPayload | undefined): string | undefined {
  const built = parsed?.built ?? parsed?.database?.built ?? parsed?.db?.built;
  return typeof built === 'string' && built.trim() ? built.trim() : undefined;
}

/** What one scanner reports about its database, with Trivy's whole answer for provenance. */
async function askForDatabase(
  provider: DatabaseProvider,
  configuration: ReturnType<typeof getSecurityConfiguration>,
): Promise<{ updatedAt: string | undefined; trivyVersion?: unknown }> {
  if (provider === 'trivy') {
    const trivyVersion = await loadTrivyVersionPayload().catch(() => undefined);
    return { updatedAt: readTrivyUpdatedAt(trivyVersion), trivyVersion };
  }
  const args = ['db', 'status', '-o', 'json'];
  if (resolveProviderExecution('grype', configuration) === 'worker') {
    const output = await runDatabaseStatusWorker('grype', args, configuration.grype.timeout);
    return { updatedAt: readGrypeBuilt(JSON.parse(output) ?? undefined) };
  }
  const command = `${configuration.grype.command || ''}`.trim() || 'grype';
  const timeoutMs = Math.min(GRYPE_DB_STATUS_TIMEOUT_MS, configuration.grype.timeout);
  return { updatedAt: readGrypeBuilt(await runDatabaseStatusCommand(command, args, timeoutMs)) };
}

// Flags that load a config file, which can send a scanner to a database the status read never
// sees. pflag also takes `-c` with its value attached, or bundled behind boolean short flags.
const CONFIG_FILE_FLAG = /^(?:-[dhqv]*c|--(?:config|profile)(?:=|$))/;

/** The Trivy server owns its database, and a config file can point a scanner anywhere. */
function cannotNameDatabase(
  provider: DatabaseProvider,
  configuration: ReturnType<typeof getSecurityConfiguration>,
): boolean {
  if (provider === 'trivy' && resolveTrivyServer(configuration) !== '') {
    return true;
  }
  const inherited =
    resolveProviderExecution(provider, configuration) === 'command'
      ? process.env[`${provider.toUpperCase()}_CONFIG`]
      : '';
  return (
    Boolean(inherited) ||
    (configuration[provider].extraArgs ?? []).some((argument) => CONFIG_FILE_FLAG.test(argument))
  );
}

/** One scanner's part of the status, or undefined when its database can't be read right now. */
async function readProviderDatabase(
  provider: DatabaseProvider,
  configuration: ReturnType<typeof getSecurityConfiguration>,
  assets: ScannerAssetStatus[],
): Promise<{ part: string; trivyVersion?: unknown } | undefined> {
  const unnamed = { part: `${provider}:unnamed` };
  if (cannotNameDatabase(provider, configuration)) {
    return unnamed;
  }
  const inWorker = resolveProviderExecution(provider, configuration) === 'worker';
  let image: string | undefined;
  if (inWorker) {
    const asset = assets.find((candidate) => candidate.provider === provider);
    // Only a present, idle image is asked.
    if (asset?.state !== 'ready') {
      return undefined;
    }
    image = asset.resolvedDigest || asset.configuredImage;
  }
  const { updatedAt, trivyVersion } = await askForDatabase(provider, configuration);
  if (updatedAt) {
    if (!inWorker) {
      commandsWithDatabase.add(provider);
    }
    return { part: [provider, image, updatedAt].filter(isDefinedValue).join(':'), trivyVersion };
  }
  // A worker normally names one. A command that never has is a setup that can't.
  return inWorker || commandsWithDatabase.has(provider) ? undefined : unnamed;
}

/** Undefined when any configured scanner's database can't be read right now. */
async function readDatabaseStatus(): Promise<TrivyDatabaseStatus | undefined> {
  try {
    const configuration = getSecurityConfiguration();
    const providers: DatabaseProvider[] =
      configuration.scanner === 'both'
        ? ['trivy', 'grype']
        : [configuration.scanner === 'grype' ? 'grype' : 'trivy'];
    const asksWorker = providers.some(
      (provider) =>
        !cannotNameDatabase(provider, configuration) &&
        resolveProviderExecution(provider, configuration) === 'worker',
    );
    const assets = asksWorker ? await getDefaultScannerRuntime().assets.status() : [];
    // Every scanner's read settles before this one does, so the next never overlaps it.
    const databases = await Promise.all(
      providers.map((provider) =>
        readProviderDatabase(provider, configuration, assets).catch(() => undefined),
      ),
    );
    if (!databases.every(isDefinedValue)) {
      return undefined;
    }
    return {
      updatedAt: databases
        .map(({ part }) => part)
        .sort()
        .join('|'),
      trivyVersion: databases.find(({ trivyVersion }) => trivyVersion)?.trivyVersion,
    };
  } catch {
    return undefined;
  }
}

/**
 * A read that starts after this call. Reads run one at a time, so everyone who asks before it
 * starts shares it.
 */
function readDatabaseStatusNext(): Promise<TrivyDatabaseStatus | undefined> {
  nextDatabaseRead ??= Promise.resolve(runningDatabaseRead).then(() => {
    nextDatabaseRead = undefined;
    runningDatabaseRead = readDatabaseStatus().then((status) => {
      runningDatabaseRead = undefined;
      // A failed read also drops the older answer.
      databaseStatusCache = status && {
        status,
        expiresAt: Date.now() + TRIVY_DB_STATUS_CACHE_TTL_MS,
      };
      return status;
    });
    return runningDatabaseRead;
  });
  return nextDatabaseRead;
}

/**
 * The databases behind the configured scanners, reused for a few minutes. `fresh` waits for a
 * read that starts now or later, never one that may predate what the caller saw.
 */
export async function getTrivyDatabaseStatus({
  fresh = false,
}: {
  fresh?: boolean;
} = {}): Promise<TrivyDatabaseStatus | undefined> {
  if (!fresh) {
    if (databaseStatusCache && databaseStatusCache.expiresAt > Date.now()) {
      return databaseStatusCache.status;
    }
    if (runningDatabaseRead) {
      return runningDatabaseRead;
    }
  }
  return readDatabaseStatusNext();
}

export async function getSecurityRuntimeStatus(): Promise<SecurityRuntimeStatus> {
  const configuration = getSecurityConfiguration();
  const sbomEnabled = configuration.enabled && configuration.sbom.enabled;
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
    new Set([...scannerProviders, ...(sbomEnabled ? [sbomGenerator] : [])]),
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
      enabled: sbomEnabled,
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
