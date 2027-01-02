import Docker from 'dockerode';
import { getSecurityConfiguration } from '../configuration/index.js';
import log from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { getErrorMessage } from '../util/error.js';
import {
  createScannerAssetManager,
  type ScannerAssetAuditEvent,
  type ScannerAssetManager,
  type ScannerAssetProvider,
  type ScannerAssetProviderId,
} from './assets.js';
import {
  type BackendResolutionConfiguration,
  resolveProviderExecution,
} from './backend-resolution.js';
import { createDockerScannerBackend, type ScannerInputArchive } from './backends/docker.js';
import {
  SCANNER_WORKER_SCRATCH_TARGET,
  SCANNER_WORKER_WORK_TARGET,
} from './scanner-worker-paths.js';

/** A worker or staged input younger than this is never reaped; see `reapStaleInputs`. */
const MIN_STALE_INPUT_AGE_MS = 2 * 60 * 60 * 1000;

type ScannerBackend = {
  run(options: {
    image: string;
    args: string[];
    inputVolume?: { scanId: string; target: string; scratchTarget: string };
    env?: Record<string, string>;
    timeoutMs: number;
    maxOutputBytes: number;
    pullMissingImage?: boolean;
    signal?: AbortSignal;
  }): Promise<{ stdout: string }>;
  stageInput(options: {
    image: string;
    scanId: string;
    archive: ScannerInputArchive;
    target: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<void>;
  removeInput(scanId: string): Promise<void>;
  reapStaleInputs(olderThanMs: number): Promise<{ containers: number; volumes: number }>;
  pullImage(
    image: string,
    auth?: { username?: string; password?: string },
    timeoutMs?: number,
  ): Promise<void>;
  inspectImage(image: string): Promise<{ digest: string; version?: string }>;
};

type ProviderCommandSettings = { command?: string; commandExplicit?: boolean };

type ScannerRuntimeConfiguration = BackendResolutionConfiguration & {
  scanner: string;
  backend: string;
  trivy: { workerImage: string; timeout: number } & ProviderCommandSettings;
  grype: { workerImage: string; timeout: number } & ProviderCommandSettings;
  syft: { workerImage: string; timeout: number } & ProviderCommandSettings;
  signature?: {
    verify: boolean;
    cosign: { workerImage: string; timeout: number } & ProviderCommandSettings;
  };
  sbom: { enabled: boolean; generator?: string };
  docker?: {
    socket: string;
    host: string;
    port: number;
    protocol: 'http' | 'https';
    network: string;
    cacheVolumePrefix: string;
    workerMemoryBytes?: number;
    workerPidsLimit?: number;
  };
};

export interface ScannerWorkerInvocation {
  provider: ScannerAssetProviderId;
  args: string[];
  /**
   * A scan staged with `stageInput`. The worker mounts its volume read-only at
   * SCANNER_WORKER_SCRATCH_TARGET, and its own scratch volume and `TMPDIR` move to
   * SCANNER_WORKER_WORK_TARGET.
   */
  inputScanId?: string;
  env?: NodeJS.ProcessEnv | Record<string, string>;
  /** `false` fails the run on a missing image instead of pulling it. */
  pullMissingImage?: boolean;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}

interface CreateScannerRuntimeOptions {
  pruneGrypeDownloads?: () => Promise<void>;
  configuration: ScannerRuntimeConfiguration;
  backends: Partial<Record<ScannerAssetProviderId, ScannerBackend>>;
  audit?: (event: ScannerAssetAuditEvent) => void | Promise<void>;
}

const PROVIDER_ENV_ALLOWLIST: Record<ScannerAssetProviderId, readonly string[]> = {
  trivy: ['TRIVY_USERNAME', 'TRIVY_PASSWORD'],
  grype: ['GRYPE_DB_AUTO_UPDATE', 'SYFT_REGISTRY_AUTH_USERNAME', 'SYFT_REGISTRY_AUTH_PASSWORD'],
  syft: ['SYFT_REGISTRY_AUTH_USERNAME', 'SYFT_REGISTRY_AUTH_PASSWORD'],
  cosign: ['COSIGN_REGISTRY_USERNAME', 'COSIGN_REGISTRY_PASSWORD', 'COSIGN_PUBLIC_KEY'],
};

// The cosign worker runs as a non-root user and only /tmp (tmpfs) is writable by it, so the
// sigstore trust root cache lives there instead of the shared cache volume.
const PROVIDER_CACHE_ENV: Record<ScannerAssetProviderId, Record<string, string>> = {
  // TMPDIR points at a per-worker scratch volume (removed with the worker) because the 64 MiB
  // tmpfs cannot hold the Grype database download or Syft/Trivy image layer extraction, and the
  // shared cache volume would keep whatever an interrupted worker leaves behind.
  trivy: { TRIVY_CACHE_DIR: '/cache', TMPDIR: SCANNER_WORKER_SCRATCH_TARGET },
  grype: { GRYPE_DB_CACHE_DIR: '/cache', TMPDIR: SCANNER_WORKER_SCRATCH_TARGET },
  syft: { SYFT_CACHE_DIR: '/cache', TMPDIR: SCANNER_WORKER_SCRATCH_TARGET },
  cosign: { HOME: '/tmp', TUF_ROOT: '/tmp/tuf' },
};

const SUPPORTED_BACKENDS = ['auto', 'command', 'docker', 'remote'];

function getProviderSettings(
  configuration: ScannerRuntimeConfiguration,
  provider: ScannerAssetProviderId,
): { workerImage: string; timeout: number } {
  return provider === 'cosign'
    ? (configuration.signature as NonNullable<ScannerRuntimeConfiguration['signature']>).cosign
    : configuration[provider];
}

function getWorkerImage(
  configuration: ScannerRuntimeConfiguration,
  provider: ScannerAssetProviderId,
): string {
  return getProviderSettings(configuration, provider).workerImage;
}

function getProviderTimeout(
  configuration: ScannerRuntimeConfiguration,
  provider: ScannerAssetProviderId,
): number {
  return getProviderSettings(configuration, provider).timeout;
}

function resolveSbomGenerator(configuration: ScannerRuntimeConfiguration): 'trivy' | 'syft' {
  if (configuration.sbom.generator === 'trivy' || configuration.sbom.generator === 'syft') {
    return configuration.sbom.generator;
  }
  return configuration.scanner === 'grype' ? 'syft' : 'trivy';
}

function selectProviderIds(
  configuration: ScannerRuntimeConfiguration,
  sbomGenerator: 'trivy' | 'syft',
): ScannerAssetProviderId[] {
  const providers = new Set<ScannerAssetProviderId>();
  if (configuration.scanner === 'trivy' || configuration.scanner === 'both') {
    providers.add('trivy');
  }
  if (configuration.scanner === 'grype' || configuration.scanner === 'both') {
    providers.add('grype');
  }
  if (configuration.sbom.enabled && providers.size > 0) {
    providers.add(sbomGenerator);
  }
  if (configuration.signature?.verify) {
    providers.add('cosign');
  }
  return (['trivy', 'grype', 'syft', 'cosign'] as const).filter(
    (provider) =>
      providers.has(provider) && resolveProviderExecution(provider, configuration) === 'worker',
  );
}

export function configuredWorkerProviders(
  configuration: ScannerRuntimeConfiguration,
): ScannerAssetProviderId[] {
  return selectProviderIds(configuration, resolveSbomGenerator(configuration));
}

function requireBackend(
  backends: Partial<Record<ScannerAssetProviderId, ScannerBackend>>,
  provider: ScannerAssetProviderId,
): ScannerBackend {
  const backend = backends[provider];
  if (!backend) {
    throw new Error(`Docker scanner backend for ${provider} is not configured`);
  }
  return backend;
}

function filterWorkerEnvironment(
  provider: ScannerAssetProviderId,
  environment: ScannerWorkerInvocation['env'],
  tmpdir: string | undefined,
): Record<string, string> {
  const filtered = { ...PROVIDER_CACHE_ENV[provider], ...(tmpdir ? { TMPDIR: tmpdir } : {}) };
  for (const key of PROVIDER_ENV_ALLOWLIST[provider]) {
    const value = environment?.[key];
    if (typeof value === 'string') {
      filtered[key] = value;
    }
  }
  return filtered;
}

function getWarmupArgs(provider: ScannerAssetProviderId, timeout: number): string[] | undefined {
  if (provider === 'trivy') {
    return [
      'image',
      '--download-db-only',
      '--timeout',
      `${Math.max(1, Math.ceil(timeout / 1000))}s`,
    ];
  }
  return provider === 'grype' ? ['db', 'update'] : undefined;
}

export interface ScannerInputStage {
  /** Worker provider whose pinned image the stager container is created from. */
  provider: ScannerAssetProviderId;
  scanId: string;
  /** The exported image on the Drydock host. */
  archive: ScannerInputArchive;
  signal?: AbortSignal;
}

export function createScannerRuntime(options: CreateScannerRuntimeOptions): {
  run: (invocation: ScannerWorkerInvocation) => Promise<string>;
  stageInput: (stage: ScannerInputStage) => Promise<void>;
  removeInput: (provider: ScannerAssetProviderId, scanId: string) => Promise<void>;
  reapStaleInputs: () => Promise<{ containers: number; volumes: number }>;
  /** How old a leftover has to be before `reapStaleInputs` removes it. */
  staleInputAgeMs: () => number;
  assets: ScannerAssetManager;
  sbomGenerator: 'trivy' | 'syft';
} {
  if (!SUPPORTED_BACKENDS.includes(options.configuration.backend)) {
    throw new Error(
      `Docker scanner runtime does not support backend ${options.configuration.backend}`,
    );
  }
  const assetBackend = options.configuration.backend === 'remote' ? 'remote' : 'docker';
  const sbomGenerator = resolveSbomGenerator(options.configuration);
  const providerIds = selectProviderIds(options.configuration, sbomGenerator);
  providerIds.forEach((provider) => requireBackend(options.backends, provider));

  async function run(invocation: ScannerWorkerInvocation): Promise<string> {
    const backend = requireBackend(options.backends, invocation.provider);
    const result = await backend.run({
      image: getWorkerImage(options.configuration, invocation.provider),
      args: invocation.args,
      ...(invocation.inputScanId
        ? {
            inputVolume: {
              scanId: invocation.inputScanId,
              target: SCANNER_WORKER_SCRATCH_TARGET,
              scratchTarget: SCANNER_WORKER_WORK_TARGET,
            },
          }
        : {}),
      env: filterWorkerEnvironment(
        invocation.provider,
        invocation.env,
        invocation.inputScanId ? SCANNER_WORKER_WORK_TARGET : undefined,
      ),
      timeoutMs: invocation.timeoutMs,
      maxOutputBytes: invocation.maxOutputBytes,
      pullMissingImage: invocation.pullMissingImage,
      signal: invocation.signal,
    });
    return result.stdout;
  }

  async function stageInput(stage: ScannerInputStage): Promise<void> {
    await requireBackend(options.backends, stage.provider).stageInput({
      image: getWorkerImage(options.configuration, stage.provider),
      scanId: stage.scanId,
      archive: stage.archive,
      target: SCANNER_WORKER_SCRATCH_TARGET,
      timeoutMs: getProviderTimeout(options.configuration, stage.provider),
      signal: stage.signal,
    });
  }

  async function removeInput(provider: ScannerAssetProviderId, scanId: string): Promise<void> {
    await requireBackend(options.backends, provider).removeInput(scanId);
  }

  // A worker never outlives its provider's timeout (Trivy's run gets 30s of grace), so the age
  // limit is 2 hours or twice the longest timeout, whichever is more: a scan still running here
  // is never reaped. Another Drydock on the same engine may allow longer, which is why the
  // backend never removes a running worker.
  function staleInputAgeMs(): number {
    const longestTimeoutMs = Math.max(
      ...(['trivy', 'grype', 'syft'] as const).map((provider) =>
        getProviderTimeout(options.configuration, provider),
      ),
      options.configuration.signature?.cosign.timeout ?? 0,
    );
    return Math.max(MIN_STALE_INPUT_AGE_MS, 2 * longestTimeoutMs);
  }

  // Every provider backend talks to the same Docker engine, so any one of them can list and
  // remove the leftovers.
  async function reapStaleInputs(): Promise<{ containers: number; volumes: number }> {
    const backend = Object.values(options.backends)[0];
    if (!backend) {
      return { containers: 0, volumes: 0 };
    }
    return backend.reapStaleInputs(staleInputAgeMs());
  }

  const providers: ScannerAssetProvider[] = providerIds.map((provider) => {
    const backend = requireBackend(options.backends, provider);
    const configuredImage = getWorkerImage(options.configuration, provider);
    let cacheUpdatedAt: string | undefined;
    let databaseUpdatedAt: string | undefined;
    return {
      id: provider,
      backend: assetBackend,
      configuredImage,
      async inspect() {
        try {
          const inspected = await backend.inspectImage(configuredImage);
          return {
            resolvedDigest: inspected.digest,
            version: inspected.version,
            cacheUpdatedAt,
            databaseUpdatedAt,
          };
        } catch (error: unknown) {
          const statusCode = (error as { statusCode?: unknown })?.statusCode;
          if (statusCode === 404) {
            return undefined;
          }
          throw error;
        }
      },
      async pull(auth) {
        await backend.pullImage(
          configuredImage,
          auth,
          getProviderTimeout(options.configuration, provider),
        );
        cacheUpdatedAt = new Date().toISOString();
      },
      async warm() {
        await backend.pullImage(
          configuredImage,
          undefined,
          getProviderTimeout(options.configuration, provider),
        );
        cacheUpdatedAt = new Date().toISOString();
        const args = getWarmupArgs(provider, getProviderTimeout(options.configuration, provider));
        if (!args) {
          return;
        }
        if (provider === 'grype') {
          await options.pruneGrypeDownloads?.();
        }
        await run({
          provider,
          args,
          timeoutMs: getProviderTimeout(options.configuration, provider),
          maxOutputBytes: 512 * 1024,
        });
        databaseUpdatedAt = new Date().toISOString();
      },
    };
  });

  return {
    run,
    stageInput,
    removeInput,
    reapStaleInputs,
    staleInputAgeMs,
    assets: createScannerAssetManager({ providers, audit: options.audit }),
    sbomGenerator,
  };
}

// Grype unpacks alongside the database, outside TMPDIR. Its scratch-based image
// has no filesystem utilities. Run the pinned Alpine helper with only this cache.
const GRYPE_CLEANUP_IMAGE =
  'alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf';
const GRYPE_CLEANUP_SCRIPT = `
for dir in /cache/grype-db-download*; do
  [ -d "$dir" ] && [ ! -L "$dir" ] || continue
  suffix=\${dir#/cache/grype-db-download}
  case "$suffix" in ''|*[!0-9]*|???????????*) continue ;; esac
  recent=$(find "$dir" -xdev ! -mmin "+$1" -print -quit)
  [ -z "$recent" ] || continue
  find "$dir" -xdev -depth -delete
done`;

async function pruneGrypeDownloads(client: Docker, configuration: ScannerRuntimeConfiguration) {
  const ageMinutes = Math.max(15, Math.ceil(configuration.grype.timeout / 60000) + 5);
  try {
    const backend = createDockerScannerBackend({
      client,
      cacheDir: `volume:${configuration.docker.cacheVolumePrefix}-grype`,
      hardening: { networkMode: 'none', memoryBytes: 64 * 1024 * 1024, pidsLimit: 16 },
    });
    await backend.run({
      image: GRYPE_CLEANUP_IMAGE,
      args: ['sh', '-ec', GRYPE_CLEANUP_SCRIPT, 'cleanup', String(ageMinutes)],
      timeoutMs: 30000,
      maxOutputBytes: 4096,
    });
  } catch (error: unknown) {
    log
      .child({ component: 'security.grype-warmup' })
      .warn(
        `Grype cache cleanup failed. Check the scanner cache for interrupted downloads (${sanitizeLogParam(getErrorMessage(error))})`,
      );
  }
}

let defaultRuntime: ReturnType<typeof createScannerRuntime> | undefined;
let defaultRuntimeFingerprint = '';

export function getDefaultScannerRuntime(): ReturnType<typeof createScannerRuntime> {
  const configuration = getSecurityConfiguration();
  const fingerprint = JSON.stringify({
    backend: configuration.backend,
    scanner: configuration.scanner,
    sbom: configuration.sbom,
    trivy: configuration.trivy,
    grype: configuration.grype,
    syft: configuration.syft,
    signature: configuration.signature,
    docker: configuration.docker,
  });
  if (defaultRuntime && defaultRuntimeFingerprint === fingerprint) {
    return defaultRuntime;
  }

  const dockerOptions = configuration.docker.host
    ? {
        host: configuration.docker.host,
        port: configuration.docker.port,
        protocol: configuration.docker.protocol,
      }
    : { socketPath: configuration.docker.socket };
  const dockerClient = new Docker(dockerOptions);
  const providerIds = ['trivy', 'grype', 'syft', 'cosign'] as const;
  const backends = Object.fromEntries(
    providerIds.map((provider) => {
      const cacheDir = `volume:${configuration.docker.cacheVolumePrefix}-${provider}`;
      return [
        provider,
        createDockerScannerBackend({
          client: dockerClient,
          cacheDir,
          hardening: {
            networkMode: configuration.docker.network,
            memoryBytes: configuration.docker.workerMemoryBytes,
            pidsLimit: configuration.docker.workerPidsLimit,
            ...(provider === 'cosign' ? {} : { scratchTarget: SCANNER_WORKER_SCRATCH_TARGET }),
          },
        }),
      ];
    }),
  ) as CreateScannerRuntimeOptions['backends'];

  defaultRuntime = createScannerRuntime({
    pruneGrypeDownloads: () => pruneGrypeDownloads(dockerClient, configuration),
    configuration,
    backends,
    audit: async (event) => {
      const { recordAuditEvent } = await import('../api/audit-events.js');
      recordAuditEvent({
        action: event.action,
        status: event.action.endsWith('-failed')
          ? 'error'
          : event.action.endsWith('-started')
            ? 'info'
            : 'success',
        containerName: 'system',
        details: `${event.provider} ${event.action}: ${event.diagnostics.error || event.diagnostics.resolvedDigest || event.state}`,
      });
    },
  });
  defaultRuntimeFingerprint = fingerprint;
  return defaultRuntime;
}

/** @internal test helper. */
export function clearDefaultScannerRuntime(): void {
  defaultRuntime = undefined;
  defaultRuntimeFingerprint = '';
}
