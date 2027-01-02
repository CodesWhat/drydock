import fs from 'node:fs';
import os from 'node:os';
import type { Request } from 'express';
import joi from 'joi';
import { RE2JS } from 're2js';
import setValue from 'set-value';
import {
  AUTOHEAL_MAX_RETRIES_LIMIT,
  type AutohealDefaults,
  BUILT_IN_AUTOHEAL_DEFAULTS,
  parseAutohealDuration,
} from '../autoheal/policy.js';
import { logWarn } from '../log/warn.js';
import { resolveConfiguredPath } from '../runtime/paths.js';
import { parseEnvNonNegativeInteger, toPositiveInteger } from '../util/parse.js';
import { isAuthenticationProviderEnvKey } from './auth-env-key.js';
import { getConfigFileInterpolatedKeys, getConfigFileLayer } from './file/layer.js';
import { type ConfigValueSource, mergeConfigLayers, toSettingKey } from './file/sources.js';

const VAR_FILE_SUFFIX = '__FILE';
const MIN_TRIVY_MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MB
const MAX_TRIVY_MAX_OUTPUT_BYTES = 1024 * 1024 * 1024; // 1 GB
const DEFAULT_TRIVY_MAX_OUTPUT_BYTES = 64 * 1024 * 1024; // 64 MB
const MIN_GRYPE_MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MB
const MAX_GRYPE_MAX_OUTPUT_BYTES = 1024 * 1024 * 1024; // 1 GB
const DEFAULT_GRYPE_MAX_OUTPUT_BYTES = 128 * 1024 * 1024; // 128 MB
const MAX_SECRET_FILE_SIZE_BYTES = 1024 * 1024;
const SECRET_FILE_READ_CHUNK_BYTES = 64 * 1024;
export const SECURITY_SEVERITY_VALUES = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export const SECURITY_SBOM_FORMAT_VALUES = ['spdx-json', 'cyclonedx-json'] as const;
const SERVER_COOKIE_SAMESITE_VALUES = ['strict', 'lax', 'none'] as const;
const DEFAULT_SECURITY_BLOCK_SEVERITY = 'CRITICAL,HIGH';
const DEFAULT_SECURITY_SBOM_FORMATS = 'spdx-json';
const DEFAULT_SECURITY_WORKER_MEMORY_BYTES = 1024 * 1024 * 1024;
// Docker rejects container memory limits below 6 MiB.
const MIN_SECURITY_WORKER_MEMORY_BYTES = 6 * 1024 * 1024;
const DEFAULT_SECURITY_WORKER_PIDS_LIMIT = 256;
const MIN_SECURITY_WORKER_PIDS_LIMIT = 32;
const MAX_SECURITY_WORKER_PIDS_LIMIT = 32768;
const SECURITY_WORKER_MEMORY_UNITS = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as const;
// Scanner worker pins (tag plus index digest). Renovate bumps these constants through the
// regex manager in renovate.json, so keep the `const DEFAULT_<NAME>_WORKER_IMAGE = '<image>:<tag>@sha256:<digest>'` shape.
const DEFAULT_TRIVY_WORKER_IMAGE =
  'ghcr.io/aquasecurity/trivy:0.76.1@sha256:790fd66d1697395d8693d1acaa1ea702406a20f109b6fc7bac8db623eca6c06c';
const DEFAULT_GRYPE_WORKER_IMAGE =
  'ghcr.io/anchore/grype:v0.121.0@sha256:621d56d1d68106b787022c81546f7e0a36202a25d1239f0c20195fab8c16f7ea';
const DEFAULT_SYFT_WORKER_IMAGE =
  'ghcr.io/anchore/syft:v1.55.0@sha256:4cc92b64ca74ffca4c94d4c8fcc01f217731375300be14d0b6eeb2e82eaa110a';
const DEFAULT_COSIGN_WORKER_IMAGE =
  'ghcr.io/sigstore/cosign/cosign:v3.1.4@sha256:0f06154836d2de34f887a5c273506d52ca43edaa1d9e53e6510fa78a48f69c2d';
const DEFAULT_PORTWING_POLL_INTERVAL = 300;
const DEFAULT_DIGEST_WATCH_SCHEMA = joi.boolean().label('DD_DEFAULTS_WATCH_DIGEST');
const ROLLBACK_AUTO_SCHEMA = joi.boolean().label('DD_ROLLBACK_AUTO');
export const DEFAULT_ROLLBACK_WINDOW_MS = 300_000;
export const DEFAULT_ROLLBACK_INTERVAL_MS = 10_000;

export type SecuritySeverity = (typeof SECURITY_SEVERITY_VALUES)[number];
export type SecuritySbomFormat = (typeof SECURITY_SBOM_FORMAT_VALUES)[number];

/*
 * Get a prop by path from environment variables.
 * @param prop
 * @returns {{}}
 */
export function get(prop: string, env: Record<string, string | undefined> = process.env) {
  const object: Record<string, unknown> = {};
  const envVarPattern = prop.replaceAll('.', '_').toUpperCase();
  const matchingEnvVars = Object.keys(env).filter((envKey) => envKey.startsWith(envVarPattern));
  matchingEnvVars.forEach((matchingEnvVar) => {
    const envVarValue = env[matchingEnvVar];
    const matchingPropPath = matchingEnvVar.replaceAll('_', '.').toLowerCase();
    const matchingPropPathWithoutPrefix = matchingPropPath.replaceAll(`${prop}.`, '');
    setValue(object, matchingPropPathWithoutPrefix, envVarValue);
  });
  return object;
}

function secretFileTooLargeError(secretFileEnvVar: string): Error {
  return new Error(
    `Secret file for ${secretFileEnvVar} exceeds maximum size of ${MAX_SECRET_FILE_SIZE_BYTES} bytes`,
  );
}

async function readBoundedSecretFile(
  secretFile: fs.promises.FileHandle,
  secretFileEnvVar: string,
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  while (totalBytes <= MAX_SECRET_FILE_SIZE_BYTES) {
    const bytesRemaining = MAX_SECRET_FILE_SIZE_BYTES + 1 - totalBytes;
    const buffer = Buffer.allocUnsafe(Math.min(SECRET_FILE_READ_CHUNK_BYTES, bytesRemaining));
    const { bytesRead } = await secretFile.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) {
      break;
    }
    chunks.push(buffer.subarray(0, bytesRead));
    totalBytes += bytesRead;
  }

  if (totalBytes > MAX_SECRET_FILE_SIZE_BYTES) {
    throw secretFileTooLargeError(secretFileEnvVar);
  }
  return Buffer.concat(chunks, totalBytes).toString('utf-8');
}

/**
 * Lookup external secrets defined in files.
 * @param ddEnvVars
 */
export async function replaceSecrets(ddEnvVars: Record<string, string | undefined>) {
  const secretFileEnvVars = Object.keys(ddEnvVars).filter((ddEnvVar) =>
    ddEnvVar.toUpperCase().endsWith(VAR_FILE_SUFFIX),
  );
  for (const secretFileEnvVar of secretFileEnvVars) {
    const secretKey = secretFileEnvVar.replaceAll(VAR_FILE_SUFFIX, '');
    const secretFilePath = resolveConfiguredPath(ddEnvVars[secretFileEnvVar], {
      label: `${secretFileEnvVar} path`,
    });

    const secretFile = await fs.promises.open(secretFilePath, 'r');
    let secretFileValue: string;
    try {
      const secretStats = await secretFile.stat();
      if (!secretStats.isFile()) {
        throw new Error(`Secret file for ${secretFileEnvVar} must be a regular file`);
      }
      if (secretStats.size > MAX_SECRET_FILE_SIZE_BYTES) {
        throw secretFileTooLargeError(secretFileEnvVar);
      }

      // Permission check: warn if the opened file is readable by group or others.
      // On non-POSIX platforms (Windows), mode bits are synthetic and do not reflect
      // ACL-based access control, so we skip the check there to avoid false warnings.
      if (os.platform() !== 'win32' && (secretStats.mode & 0o077) !== 0) {
        logWarn(
          `Secret file "${secretFilePath}" (${secretFileEnvVar}) is readable by group or others ` +
            `(mode 0${(secretStats.mode & 0o777).toString(8).padStart(3, '0')}). ` +
            `Restrict permissions with: chmod 600 "${secretFilePath}"`,
        );
      }

      secretFileValue = await readBoundedSecretFile(secretFile, secretFileEnvVar);
    } finally {
      await secretFile.close();
    }

    delete ddEnvVars[secretFileEnvVar];
    // Trim trailing whitespace/newlines to match the Docker *_FILE convention:
    // the official postgres image resolves POSTGRES_PASSWORD_FILE via shell $(< file),
    // which strips the trailing newline that editors and `echo` add. trimEnd()
    // handles both LF and CRLF while preserving leading and internal whitespace.
    ddEnvVars[secretKey] = secretFileValue.trimEnd();
  }
}

// 1. Get a copy of all DD_ environment variables.
export const ddEnvVars: Record<string, string | undefined> = {};
let packageVersionCache: string | undefined;
let packageVersionResolved = false;
let detectedServerName: string | undefined;

Object.keys(process.env)
  .filter((envVar) => envVar.toUpperCase().startsWith('DD_'))
  .forEach((envVar) => {
    ddEnvVars[envVar] = process.env[envVar];
  });

// 2. Read whatever drydock.yml layer app/index.ts's bootstrap already loaded
// (if any) into file/layer.ts. Loading and its own failure modes — silent
// when the default path is absent, fatal (naming the path) when an explicit
// DD_CONFIG_FILE is absent or the file fails parsing or its own hardening
// checks — live entirely in file/loader.ts, which this module never imports:
// that keeps this module free of fs calls at import time, since it's
// imported by nearly every test file. `configFileInterpolatedKeys` names
// the keys whose file value came from `${NAME}` substitution (decision D1)
// rather than literal file text, so the merge below can attribute them as
// `env` even though they physically arrived via the file layer.
//
// Exported (and mutable) rather than the plain local `const` a one-shot
// bootstrap read would otherwise be: `file/layer.ts`'s own copy of this set
// is kept current on every reload (`setConfigFileLayer`), but a snapshot
// taken once here at import time would silently go stale the moment the
// file changed underneath it. `applyConfigurationReload` below is what
// keeps this singleton current after that point, mutating it in place for
// the same reason `ddEnvVars`/`configFileSources` are mutated rather than
// reassigned — every module that imported this binding keeps seeing live
// values. `file/diff.ts`'s `buildCandidateEnvAndDiff` is why it needs to
// stay current at all: an interpolated key's `configFileSources` entry
// reads `'env'` exactly like a genuinely environment-owned key's does, and
// this is the only way it can tell the two apart on a *later* reload.
const configFileLayer = getConfigFileLayer();
const configFileInterpolatedFileKeys = getConfigFileInterpolatedKeys();
// Keyed by setting (`DD_X`) like `configFileSources`, whichever spelling the
// file used; the merge below still takes the file's own `DD_X__FILE` names.
export const configFileInterpolatedKeys: Set<string> = new Set(
  [...configFileInterpolatedFileKeys].map(toSettingKey),
);

// 3. Merge the file layer beneath the real environment: a setting already
// provided in step 1 wins, an unset one is filled in from the file, and Joi
// defaults are untouched either way — the whole env > file > defaults
// precedence is this one test, done in mergeConfigLayers. `DD_X` and
// `DD_X__FILE` count as the same setting there, so step 4 never resolves a
// file `_file` node over a value the environment set, nor a file value beside
// a secret file the environment named. Records which layer
// supplied each key; an interpolated key attributes as `env` even though it
// reached ddEnvVars via the file layer.
export const configFileSources: Record<string, ConfigValueSource> = mergeConfigLayers(
  ddEnvVars,
  configFileLayer,
  configFileInterpolatedFileKeys,
);

// The `DD_X__FILE` path each file-supplied secret-file setting was resolved
// from, keyed by setting (`DD_X`). `replaceSecrets` below consumes the path and
// leaves only the secret's contents in `ddEnvVars`, so this is the only record
// of what is actually live; `POST /config/validate` compares against it rather
// than the latest published file layer, which can move ahead of the live state
// when a restart-required setting changes (`applyConfigurationReload`).
export const configFileSecretPaths: Record<string, string> = Object.fromEntries(
  Object.entries(configFileLayer)
    .filter(
      ([key, path]) =>
        key.endsWith('__FILE') &&
        ddEnvVars[key] === path &&
        (configFileSources[toSettingKey(key)] === 'file' ||
          configFileInterpolatedKeys.has(toSettingKey(key))),
    )
    .map(([key, path]) => [toSettingKey(key), path]),
);

// 4. Replace all secret files referenced by their secret values. Runs after
// the merge so a file-sourced `_file` node — flattened to the same `__FILE`
// suffix an env-set secret uses — resolves through this one path either way.
await replaceSecrets(ddEnvVars);

getDefaultDigestWatch();
getAutohealDefaults();
getRollbackDefaults();

/**
 * Validate the merged configuration against every component schema —
 * roadmap 7.1 slice 2 — so a drydock.yml mistake is reported with its YAML
 * path and the underlying Joi message before anything starts, instead of
 * surfacing later as a partial-degrade warning (a bad trigger silently
 * skipped) or, for the section schemas, an unhandled throw from
 * whichever call site reads them first (`getServerConfiguration()` during
 * `api.init()`, etc).
 *
 * Scoped to configurations a file actually touched: when `configFileSources`
 * has no `'file'`-sourced key (a pure env-only deployment, no drydock.yml or
 * an empty one), only watcher configurations are validated (an invalid watcher
 * must stop startup on every install). Every other kind is skipped, which is
 * deliberate, not an optimization — every one of today's
 * env-only call sites (registerComponents' try/warn/continue for triggers,
 * registries and authentications; api.init()'s unconditional section-schema
 * reads) already runs unchanged, so gating on "did a file contribute
 * anything" is what keeps this function from turning a previously-degraded-
 * but-running env-only deployment into a hard startup failure. A real
 * drydock.yml gets the full, stricter walk this slice exists for.
 *
 * Dynamically imports `./file/validate.js` (rather than a static import) so
 * this module and that one — which reads `ddEnvVars` and the discoverer
 * functions back from here — don't form a circular import. Never invoked at
 * this module's own top level: the real startup sequence (`app/index.ts`)
 * calls it explicitly, before registry.init(), so an import of this module
 * for any other reason (the hundreds of test files that only want
 * `getLogLevel()` or similar) never triggers it.
 */
export async function validateStartupConfiguration(): Promise<{
  errors: Array<{ path: string; envKey: string; message: string }>;
}> {
  const hasFileSourcedValue = Object.values(configFileSources).includes('file');
  const { validateConfiguration } = await import('./file/validate.js');
  if (!hasFileSourcedValue) {
    // Env-only: every other kind keeps its register-time try/warn/continue,
    // but an invalid watcher (bad filter regex, restart-loop threshold) must
    // stop startup the same way it does with a drydock.yml.
    return validateConfiguration(ddEnvVars, { watchersOnly: true });
  }
  return validateConfiguration(ddEnvVars);
}

/**
 * Apply the per-key delta a successful configuration reload computed
 * (roadmap 7.1 slice 6, `configuration/file/reload.ts`) to the running
 * `ddEnvVars`/`configFileSources` singletons, in place — the same mutate-
 * don't-reassign discipline step 3 above already follows, so every module
 * that imported either binding at its own import time keeps seeing live
 * values.
 *
 * Deliberately narrow: `envDelta`/`sourcesDelta` carry only the keys
 * `reload.ts` decided to actually apply (reloadable-section keys that
 * changed), never every key in the new file — a restart-required key that
 * changed is reported in the reload's `restart` diff but must never reach
 * here, and an unchanged key has no reason to. A `value`/`source` of
 * `undefined` for a key means the key is gone in the new file (and not
 * re-supplied by the real environment either): deleted outright, rather
 * than left present with an `undefined` value, so a later
 * `Object.keys(ddEnvVars)` walk (`get()` above, every section getter) never
 * sees it.
 *
 * `secretPathsDelta` carries the secret-file path of every reloadable-section
 * setting the file now supplies (`undefined`: it no longer does), applied the
 * same way. Restart-required settings never appear in it, so
 * `configFileSecretPaths` keeps naming what is actually live for them.
 *
 * `newInterpolatedKeys` — `reload.ts`'s full, whole-file interpolated-keys
 * set for the reload just applied (the same set it hands `setConfigFileLayer`)
 * — keeps `configFileInterpolatedKeys` in sync for exactly the keys this
 * call already touches: a touched key present in `newInterpolatedKeys` is
 * added, and one that's absent (no longer interpolated, now a literal file
 * value, genuinely environment-owned, or removed outright) is deleted.
 * Reading the *whole-file* set rather than a pre-narrowed one is safe
 * precisely because the loop below only ever looks up keys already in
 * `envDelta`'s narrow domain — a restart-required key's interpolation
 * status in the new file is never consulted here, matching every other
 * per-key mutation in this function.
 */
export function applyConfigurationReload(
  envDelta: Record<string, string | undefined>,
  sourcesDelta: Record<string, ConfigValueSource | undefined>,
  newInterpolatedKeys: ReadonlySet<string> = new Set(),
  secretPathsDelta: Record<string, string | undefined> = {},
): void {
  for (const [key, secretPath] of Object.entries(secretPathsDelta)) {
    if (secretPath === undefined) {
      delete configFileSecretPaths[key];
    } else {
      configFileSecretPaths[key] = secretPath;
    }
  }
  for (const [key, value] of Object.entries(envDelta)) {
    if (value === undefined) {
      delete ddEnvVars[key];
    } else {
      ddEnvVars[key] = value;
    }
  }
  for (const [key, source] of Object.entries(sourcesDelta)) {
    if (source === undefined) {
      delete configFileSources[key];
    } else {
      configFileSources[key] = source;
    }
  }
  for (const key of Object.keys(envDelta)) {
    if (envDelta[key] !== undefined && newInterpolatedKeys.has(key)) {
      configFileInterpolatedKeys.add(key);
    } else {
      configFileInterpolatedKeys.delete(key);
    }
  }
}

export function getVersion() {
  const configuredVersion = ddEnvVars.DD_VERSION?.trim();
  if (configuredVersion && configuredVersion.toLowerCase() !== 'unknown') {
    return configuredVersion;
  }

  if (!packageVersionResolved) {
    packageVersionResolved = true;
    const packageJsonCandidates = [
      new URL('../package.json', import.meta.url),
      new URL('../../package.json', import.meta.url),
    ];

    for (const packageJsonUrl of packageJsonCandidates) {
      try {
        const packageJsonRaw = fs.readFileSync(packageJsonUrl, 'utf-8');
        const packageJson = JSON.parse(packageJsonRaw) as { version?: unknown };
        if (typeof packageJson.version === 'string' && packageJson.version.trim()) {
          packageVersionCache = packageJson.version.trim();
          break;
        }
      } catch {
        // Continue until we find a readable package.json with a version field.
      }
    }
  }

  return packageVersionCache || 'unknown';
}

/**
 * Get the server name used to identify this Drydock instance in notifications.
 * Configured via DD_SERVER_NAME, then a detected daemon host name, then os.hostname().
 */
export function getServerName(): string {
  const configured = ddEnvVars.DD_SERVER_NAME?.trim();
  if (configured) {
    return configured;
  }
  if (detectedServerName) {
    return detectedServerName;
  }
  return os.hostname();
}

export function setDetectedServerName(name: string | undefined): void {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  detectedServerName = trimmed || undefined;
}

export function getDetectedServerName(): string | undefined {
  return detectedServerName;
}

export function getLogLevel() {
  return ddEnvVars.DD_LOG_LEVEL || 'info';
}

export function getLogFormat() {
  return ddEnvVars.DD_LOG_FORMAT?.toLowerCase() === 'json' ? 'json' : 'text';
}

export function getLogTimestampsEnabled() {
  return ddEnvVars.DD_LOG_TIMESTAMPS?.trim().toLowerCase() !== 'false';
}

export function getLogBufferEnabled() {
  return ddEnvVars.DD_LOG_BUFFER_ENABLED?.trim().toLowerCase() !== 'false';
}

export function getLocalWatcherEnabled() {
  return ddEnvVars.DD_LOCAL_WATCHER?.trim().toLowerCase() !== 'false';
}

export function getDefaultDigestWatch(): boolean | undefined {
  const { value, error } = DEFAULT_DIGEST_WATCH_SCHEMA.validate(ddEnvVars.DD_DEFAULTS_WATCH_DIGEST);
  if (error) {
    throw error;
  }
  return value;
}

function autohealDurationSchema(label: string, defaultMs: number) {
  // Stryker disable next-line MethodExpression: equivalent, parseAutohealDuration trims its input itself
  return joi
    .string()
    .trim()
    .custom((value: string, helpers) => {
      const ms = parseAutohealDuration(value);
      return ms === undefined ? helpers.error('any.invalid') : ms;
    }, 'auto-heal duration')
    .default(defaultMs)
    .label(label);
}

/**
 * Global auto-heal defaults from `DD_AUTOHEAL_*`. Containers override each
 * field with their `dd.autoheal*` labels (see `resolveAutohealPolicy`).
 *
 * - `DD_AUTOHEAL_ENABLED`: enable for every container (default false).
 * - `DD_AUTOHEAL_DELAY`: wait before a restart (default 30s, max 24h).
 * - `DD_AUTOHEAL_MAX_RETRIES`: restarts per unhealthy episode (default 3, 0-100).
 * - `DD_AUTOHEAL_COOLDOWN`: minimum time between restarts (default 5m, max 24h).
 *
 * Durations take an integer plus an optional s/m/h unit; a bare integer is
 * seconds. An invalid value throws, which fails startup.
 */
export function getAutohealDefaults(): AutohealDefaults {
  const schema = joi.object().keys({
    enabled: joi.boolean().default(BUILT_IN_AUTOHEAL_DEFAULTS.enabled).label('DD_AUTOHEAL_ENABLED'),
    delayMs: autohealDurationSchema('DD_AUTOHEAL_DELAY', BUILT_IN_AUTOHEAL_DEFAULTS.delayMs),
    maxRetries: joi
      .number()
      .integer()
      .min(0)
      .max(AUTOHEAL_MAX_RETRIES_LIMIT)
      .default(BUILT_IN_AUTOHEAL_DEFAULTS.maxRetries)
      .label('DD_AUTOHEAL_MAX_RETRIES'),
    cooldownMs: autohealDurationSchema(
      'DD_AUTOHEAL_COOLDOWN',
      BUILT_IN_AUTOHEAL_DEFAULTS.cooldownMs,
    ),
  });
  const { value, error } = schema.validate({
    enabled: ddEnvVars.DD_AUTOHEAL_ENABLED,
    delayMs: ddEnvVars.DD_AUTOHEAL_DELAY,
    maxRetries: ddEnvVars.DD_AUTOHEAL_MAX_RETRIES,
    cooldownMs: ddEnvVars.DD_AUTOHEAL_COOLDOWN,
  });
  if (error) {
    throw error;
  }
  return value as AutohealDefaults;
}

export interface RollbackDefaults {
  auto: boolean;
  window: number;
  interval: number;
}

// Same bounds the dd.rollback.window / dd.rollback.interval labels enforce: a
// plain positive integer of milliseconds. The label falls back to its default
// with a warning; an environment default fails startup instead.
function getRollbackDurationDefault(
  name: 'DD_ROLLBACK_WINDOW' | 'DD_ROLLBACK_INTERVAL',
  fallback: number,
): number {
  const parsed = parseEnvNonNegativeInteger(ddEnvVars[name] ?? String(fallback), name);
  if (parsed === undefined || parsed <= 0) {
    throw new Error(`${name} must be a positive integer number of milliseconds`);
  }
  return parsed;
}

/**
 * Process-wide defaults for the post-update auto-rollback labels
 * (`dd.rollback.auto`, `dd.rollback.window`, `dd.rollback.interval`). A
 * container label overrides each field on its own.
 */
export function getRollbackDefaults(): RollbackDefaults {
  const { value, error } = ROLLBACK_AUTO_SCHEMA.validate(ddEnvVars.DD_ROLLBACK_AUTO);
  if (error) {
    throw error;
  }
  return {
    auto: value ?? false,
    window: getRollbackDurationDefault('DD_ROLLBACK_WINDOW', DEFAULT_ROLLBACK_WINDOW_MS),
    interval: getRollbackDurationDefault('DD_ROLLBACK_INTERVAL', DEFAULT_ROLLBACK_INTERVAL_MS),
  };
}

function envFlagEnabled(value: string | undefined) {
  return value?.trim().toLowerCase() === 'true';
}

export function getExperimentalPortwingEnabled() {
  const value = ddEnvVars.DD_EXPERIMENTAL_PORTWING;
  if (value === undefined) {
    return true;
  }
  return envFlagEnabled(value);
}

export function getPortwingPollInterval(): number {
  return toPositiveInteger(ddEnvVars.DD_PORTWING_POLL_INTERVAL, DEFAULT_PORTWING_POLL_INTERVAL);
}

/**
 * Plaintext (non-TLS) Portwing enrollment needs BOTH of these, mirroring the
 * agent, which refuses a plaintext enrollment unless ALLOW_INSECURE_ENROLLMENT
 * and ALLOW_INSECURE_EDGE_URL are both set. Each defaults to false.
 */
export function getPortwingAllowInsecureEnrollment(): boolean {
  return envFlagEnabled(ddEnvVars.DD_PORTWING_ALLOW_INSECURE_ENROLLMENT);
}

export function getPortwingAllowInsecureEdgeUrl(): boolean {
  return envFlagEnabled(ddEnvVars.DD_PORTWING_ALLOW_INSECURE_EDGE_URL);
}

/**
 * Return whether the wud-card compatibility mount (a narrow, opt-in shim
 * that serves WUD-shaped responses for the Home Assistant "wud-card"
 * integration at /api) is enabled. Defaults to false/OFF.
 */
export function getWudCardCompatEnabled() {
  return envFlagEnabled(ddEnvVars.DD_COMPAT_WUDCARD);
}

/**
 * `DD_UPDATE_CROSS_HOST_ORDERING` (experimental, default false): lets
 * `dd.depends_on=<agent>:<name>` build dependency edges across hosts.
 */
export function getCrossHostOrderingEnabled(): boolean {
  return envFlagEnabled(ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING);
}

/**
 * `DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT` (ms): how long a wave waits for a remote
 * upstream update to reach a terminal status before its dependents are skipped
 * as `upstream-unconfirmed`. Defaults to `defaultMs` (the active-operation TTL,
 * passed in because the store owns that value). An unset value uses the
 * default silently; an invalid one warns and uses the default.
 */
export function getCrossHostWaitTimeoutMs(defaultMs: number): number {
  const raw = ddEnvVars.DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT?.trim();
  if (!raw) {
    return defaultMs;
  }
  const parsed = toPositiveInteger(raw, 0);
  if (parsed === 0) {
    logWarn(
      `Invalid DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT "${raw}": expected a positive integer in milliseconds. Falling back to ${defaultMs}.`,
    );
    return defaultMs;
  }
  return parsed;
}

/**
 * Return the path configured via DD_PORTWING_AUTHORIZED_KEYS, or undefined if unset.
 * When set, drydock loads this authorized_keys file at startup to pre-populate
 * the agent-key registry without requiring one-by-one REST API registration.
 */
export function getPortwingAuthorizedKeysPath(): string | undefined {
  const raw = ddEnvVars.DD_PORTWING_AUTHORIZED_KEYS?.trim();
  return raw || undefined;
}

// Longest suffix first: `_MAINTENANCE_WINDOW` is a prefix of the other two as a string, so a
// shorter-first walk would never reach `_MAINTENANCE_WINDOW_TZ` / `_MAINTENANCE_WINDOW_SCOPE`
// if the match were ever loosened from endsWith to includes.
export const WATCHER_MAINTENANCE_ENV_ALIASES = [
  ['_MAINTENANCE_WINDOW_SCOPE', 'maintenancewindowscope'],
  ['_MAINTENANCE_WINDOW_TZ', 'maintenancewindowtz'],
  ['_MAINTENANCE_WINDOW', 'maintenancewindow'],
] as const;

function parseWatcherMaintenanceEnvAlias(envKey: string) {
  const envKeyUpper = envKey.toUpperCase();
  const prefix = 'DD_WATCHER_';

  if (!envKeyUpper.startsWith(prefix)) {
    return undefined;
  }

  for (const [suffix, key] of WATCHER_MAINTENANCE_ENV_ALIASES) {
    if (!envKeyUpper.endsWith(suffix)) {
      continue;
    }
    const watcherName = envKeyUpper.slice(prefix.length, -suffix.length);
    if (!watcherName) {
      return undefined;
    }
    return { watcherName: watcherName.toLowerCase(), key };
  }

  return undefined;
}

function normalizeWatcherMaintenanceEnvAliases(
  watcherConfigurations: Record<string, Record<string, unknown>>,
) {
  Object.entries(ddEnvVars).forEach(([envKey, envValue]) => {
    const parsedEnvAlias = parseWatcherMaintenanceEnvAlias(envKey);
    if (!parsedEnvAlias || envValue === undefined) {
      return;
    }
    if (!watcherConfigurations[parsedEnvAlias.watcherName]) {
      watcherConfigurations[parsedEnvAlias.watcherName] = {};
    }
    watcherConfigurations[parsedEnvAlias.watcherName][parsedEnvAlias.key] = envValue;
  });

  Object.values(watcherConfigurations).forEach((watcherConfiguration) => {
    delete watcherConfiguration.maintenance;
  });
}

function normalizeWatcherMaturityEnvAliases(
  watcherConfigurations: Record<string, Record<string, unknown>>,
) {
  const aliases = [
    ['_MATURITY_SKIP_RELEASES', 'maturityskipreleases'],
    ['_MATURITY_RELEASE_FALLBACK_DAYS', 'maturityreleasefallbackdays'],
    ['_MATURITY_MIN_AGE_DAYS', 'maturityminagedays'],
    ['_MATURITY_MODE', 'maturitymode'],
  ] as const;
  Object.entries(ddEnvVars).forEach(([envKey, envValue]) => {
    const envKeyUpper = envKey.toUpperCase();
    if (!envKeyUpper.startsWith('DD_WATCHER_') || envValue === undefined) {
      return;
    }
    const alias = aliases.find(([suffix]) => envKeyUpper.endsWith(suffix));
    if (!alias) {
      return;
    }
    const watcherName = envKeyUpper.slice('DD_WATCHER_'.length, -alias[0].length).toLowerCase();
    if (!watcherName) {
      return;
    }
    watcherConfigurations[watcherName] ??= {};
    watcherConfigurations[watcherName][alias[1]] = envValue;
  });
  Object.values(watcherConfigurations).forEach((configuration) => {
    delete configuration.maturity;
  });
}

function normalizeWatcherDiscoveryEnvAliases(
  watcherConfigurations: Record<string, Record<string, unknown>>,
) {
  const aliases = [['_DISCOVERY_SETTLE_MS', 'discoverysettlems']] as const;
  Object.entries(ddEnvVars).forEach(([envKey, envValue]) => {
    const envKeyUpper = envKey.toUpperCase();
    if (!envKeyUpper.startsWith('DD_WATCHER_') || envValue === undefined) {
      return;
    }
    const alias = aliases.find(([suffix]) => envKeyUpper.endsWith(suffix));
    if (!alias) {
      return;
    }
    const watcherName = envKeyUpper.slice('DD_WATCHER_'.length, -alias[0].length).toLowerCase();
    if (!watcherName) {
      return;
    }
    watcherConfigurations[watcherName] ??= {};
    watcherConfigurations[watcherName][alias[1]] = envValue;
  });
  Object.values(watcherConfigurations).forEach((configuration) => {
    delete configuration.discovery;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeRecords(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  Object.keys(override).forEach((key) => {
    const baseValue = merged[key];
    const overrideValue = override[key];
    if (isRecord(baseValue) && isRecord(overrideValue)) {
      merged[key] = mergeRecords(baseValue, overrideValue);
      return;
    }
    merged[key] = overrideValue;
  });
  return merged;
}

/**
 * Trigger types classified as "action" for the purposes of suggesting a
 * DD_ACTION_ / DD_NOTIFICATION_ replacement for a legacy DD_TRIGGER_* env
 * var below. Mirrors the taxonomy in `triggers/trigger-category.ts`
 * (`ACTION_TRIGGER_TYPES`), but is duplicated here rather than imported —
 * same reasoning as that module's own duplication comment: this is one of
 * the lowest-level modules in the app (nearly everything reads
 * `ddEnvVars`/`get()` from it during startup), so pulling in trigger-domain
 * modules here risks a require cycle.
 */
const ACTION_TRIGGER_ENV_TYPES = new Set(['docker', 'dockercompose', 'portainer', 'command']);

/** WUD 9.x trigger providers Drydock renamed; `config migrate` applies the same renames. */
const RENAMED_TRIGGER_ENV_TYPES = new Map([
  ['githubactions', 'GITHUBDISPATCH'],
  ['gitlabci', 'GITLABPIPELINE'],
]);

/**
 * Suggest the DD_ACTION_ / DD_NOTIFICATION_ replacement for a detected
 * DD_TRIGGER_* environment variable, based on the trigger type segment
 * (DD_TRIGGER_<TYPE>_<NAME>_...).
 */
function getLegacyTriggerEnvReplacement(envKeyUpper: string): string {
  const prefix = 'DD_TRIGGER_';
  const remainder = envKeyUpper.slice(prefix.length);
  const [typeSegment, ...rest] = remainder.split('_');
  const renamedType = RENAMED_TRIGGER_ENV_TYPES.get(typeSegment.toLowerCase());
  const replacementPrefix = ACTION_TRIGGER_ENV_TYPES.has(typeSegment.toLowerCase())
    ? 'DD_ACTION_'
    : 'DD_NOTIFICATION_';
  return `${replacementPrefix}${[renamedType ?? typeSegment, ...rest].join('_')}`;
}

/**
 * Fail startup with a clear, actionable error when any legacy DD_TRIGGER_*
 * environment variable is present. DD_TRIGGER_* was deprecated in v1.5.0,
 * logged at error level throughout v1.6.0, and is removed entirely in
 * v1.7.0 (see DEPRECATIONS.md). Every detected variable is listed with its
 * exact replacement so a single startup failure is enough to fix a config
 * in one pass, without an iterative fail/retry loop.
 */
function assertNoLegacyTriggerEnvVars(): void {
  const legacyEnvVarKeys = Array.from(
    new Set(
      Object.keys(ddEnvVars)
        .filter((envKey) => ddEnvVars[envKey] !== undefined)
        .map((envKey) => envKey.toUpperCase())
        .filter((envKeyUpper) => envKeyUpper.startsWith('DD_TRIGGER_')),
    ),
  ).sort();

  if (legacyEnvVarKeys.length === 0) {
    return;
  }

  const replacementLines = legacyEnvVarKeys
    .map((envKeyUpper) => `  - ${envKeyUpper} → ${getLegacyTriggerEnvReplacement(envKeyUpper)}`)
    .join('\n');

  throw new Error(
    `The DD_TRIGGER_* environment variable prefix was removed in v1.7.0. ` +
      `Rename ${legacyEnvVarKeys.length} detected variable(s) before starting drydock:\n${replacementLines}\n` +
      `Run "node dist/index.js config migrate --source trigger" to rewrite these automatically, ` +
      `or see https://getdrydock.com/docs/deprecations#legacy-trigger-prefix for manual migration steps.`,
  );
}

function getTriggerConfigurationsForPrefix(prefix: string) {
  return get(prefix, ddEnvVars) as Record<string, Record<string, unknown>>;
}
/**
 * Get watcher configuration.
 */
export function getWatcherConfigurations() {
  const watcherConfigurations = get('dd.watcher', ddEnvVars) as Record<
    string,
    Record<string, unknown>
  >;
  normalizeWatcherMaintenanceEnvAliases(watcherConfigurations);
  normalizeWatcherMaturityEnvAliases(watcherConfigurations);
  normalizeWatcherDiscoveryEnvAliases(watcherConfigurations);
  return watcherConfigurations;
}

/**
 * Whether a watcher's `socket` was explicitly configured (env var or config
 * file — both already merged into `ddEnvVars` by the time this runs) rather
 * than left unset for the Docker watcher's Joi schema to default.
 *
 * `resolveDockerSocketPath` (docker-socket-resolution.ts) needs this signal:
 * without it, an operator who explicitly sets
 * `DD_WATCHER_<name>_SOCKET=/var/run/docker.sock` is indistinguishable, once
 * Joi has filled in the same default for an unset socket, from one who never
 * configured a socket at all — and gets silently rerouted to a detected
 * Podman socket instead of the failure they'd expect (#10.4 forward-port
 * review finding 1). Deliberately a side-channel lookup rather than a field
 * added to the watcher configuration object: Docker.ts's Joi schema (and its
 * line-count ratchet in Docker.structure.test.ts) has no room for an extra
 * key, and validation would reject one it doesn't declare.
 */
export function isWatcherSocketExplicitlyConfigured(watcherName: string): boolean {
  const watcherConfiguration = getWatcherConfigurations()[watcherName.toLowerCase()];
  return Boolean(watcherConfiguration && Object.hasOwn(watcherConfiguration, 'socket'));
}

/**
 * Get trigger configurations.
 */
export function getTriggerConfigurations() {
  assertNoLegacyTriggerEnvVars();
  const actionTriggerConfigurations = getTriggerConfigurationsForPrefix('dd.action');
  const notificationTriggerConfigurations = getTriggerConfigurationsForPrefix('dd.notification');

  return mergeRecords(actionTriggerConfigurations, notificationTriggerConfigurations);
}

/**
 * Get registry configurations.
 * @returns {*}
 */
export function getRegistryConfigurations() {
  return get('dd.registry', ddEnvVars);
}

/**
 * Get authentication configurations.
 *
 * Variables under the prefix that configure no provider are left out (see
 * `isAuthenticationProviderEnvKey`), so `DD_AUTH_TOTP_*` isn't discovered as a
 * provider literally named `totp`, the same reason
 * `getAgentConfigurations` excludes `DD_AGENT_ALLOW_INSECURE_SECRET`.
 * @returns {*}
 */
export function getAuthenticationConfigurations() {
  const authEnvVars = Object.fromEntries(
    Object.entries(ddEnvVars).filter(([key]) => isAuthenticationProviderEnvKey(key)),
  );
  return get('dd.auth', authEnvVars);
}

/**
 * Get two-factor (TOTP) settings.
 *
 * `DD_AUTH_TOTP_ALLOWHTTP` is the one operator switch under the prefix: it
 * lets factor management run over plain HTTP, which is refused otherwise
 * because the seed and the recovery codes are shown in those responses. The
 * key ring and its active key id share the prefix but are secrets with a
 * loader of their own (`loadTotpKeyringFromEnv`), so this schema passes them
 * by: they are neither validated nor returned here.
 *
 * Only the switch is handed to the validator, rather than everything under
 * the prefix the way the other section getters do. A Joi error keeps the whole
 * object it was given, and the key ring must never ride out of here in one.
 */
export function getTotpConfiguration(): { allowhttp: boolean } {
  const configurationSchema = joi.object().keys({
    allowhttp: joi.boolean().default(false),
  });

  const configurationToValidate = configurationSchema.validate({
    allowhttp: ddEnvVars.DD_AUTH_TOTP_ALLOWHTTP,
  });
  if (configurationToValidate.error) {
    throw configurationToValidate.error;
  }
  return configurationToValidate.value;
}

/**
 * Get Agent configurations.
 *
 * `DD_AGENT_ALLOW_INSECURE_SECRET` is a flat boolean flag (read directly by
 * `AgentClient`), not a per-agent setting. Excluded here so it doesn't get
 * parsed as an agent literally named `allow`.
 * @returns {*}
 */
export function getAgentConfigurations() {
  const { DD_AGENT_ALLOW_INSECURE_SECRET: _ignored, ...agentEnvVars } = ddEnvVars;
  return get('dd.agent', agentEnvVars);
}

/**
 * Get Input configurations.
 *
 * `DD_STORE_DB_FILE` is excluded from the generic dotted-path walk below: its
 * two-word suffix would otherwise land as a nested `db.file`
 * (`get()` treats every `_` after the prefix as a path separator, the same
 * reason `getAgentConfigurations` excludes `DD_AGENT_ALLOW_INSECURE_SECRET`
 * above), while every caller of this store configuration wants it as a flat
 * `dbFile` alongside `path` and `file`.
 */
export function getStoreConfiguration() {
  const { DD_STORE_DB_FILE: dbFileEnvVar, ...storeEnvVars } = ddEnvVars;
  const configuration = get('dd.store', storeEnvVars) as Record<string, unknown>;
  const dbFile = dbFileEnvVar?.trim();
  if (dbFile) {
    configuration.dbFile = dbFile;
  }
  return configuration;
}

const SERVER_BASE_PATH_PATTERN = /^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;

// http(s)://host[:port], optional leading "*." wildcard label, or a bracketed IPv6 literal.
// No path, query or fragment.
const SERVER_FRAME_ANCESTOR_ORIGIN_PATTERN =
  /^https?:\/\/(?:(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/**
 * Parse DD_SERVER_FRAMEANCESTORS: a comma-separated allowlist of origins.
 * Returns the normalized (lowercased) origins, or an Error message naming the
 * first bad entry. An empty value means "not set".
 */
export function parseServerFrameAncestors(
  value: string,
): { origins: string[] } | { error: string } {
  if (value.trim() === '') {
    return { origins: [] };
  }
  const origins: string[] = [];
  for (const rawEntry of value.split(',')) {
    const entry = rawEntry.trim();
    if (entry === '') {
      return { error: 'contains an empty entry' };
    }
    if (!SERVER_FRAME_ANCESTOR_ORIGIN_PATTERN.test(entry)) {
      return {
        error: `entry "${entry}" is not a valid origin (expected http(s)://host[:port] with no path, query or fragment)`,
      };
    }
    const normalized = entry.toLowerCase();
    if (!origins.includes(normalized)) {
      origins.push(normalized);
    }
  }
  return { origins };
}

/**
 * Normalize DD_SERVER_BASEPATH: '' and '/' mean "served at the root", anything
 * else gets one leading slash and no trailing slash. Returns undefined when the
 * value is not a plain path made of URL-safe segments.
 */
export function normalizeServerBasePath(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === '' || /^\/+$/.test(trimmed)) {
    return '';
  }
  const normalized = `/${trimmed.replace(/^\/+/, '').replace(/\/+$/, '')}`;
  if (!SERVER_BASE_PATH_PATTERN.test(normalized) || normalized.split('/').some((s) => s === '..')) {
    return undefined;
  }
  return normalized;
}

/**
 * Get Server configurations.
 */
export function getServerConfiguration() {
  const configurationFromEnv = get('dd.server', ddEnvVars);
  const configurationSchema = joi.object().keys({
    enabled: joi.boolean().default(true),
    basepath: joi
      .string()
      .allow('')
      .custom((value: string, helpers) => {
        const normalized = normalizeServerBasePath(value);
        if (normalized === undefined) {
          return helpers.error('any.invalid');
        }
        return normalized;
      }, 'base path normalization')
      .default(''),
    port: joi.number().default(3000).integer().min(0).max(65535),
    tls: joi
      .object({
        enabled: joi.boolean().default(false),
        key: joi.string().when('enabled', {
          is: true,
          then: joi.required(),
          otherwise: joi.optional(),
        }),
        cert: joi.string().when('enabled', {
          is: true,
          then: joi.required(),
          otherwise: joi.optional(),
        }),
      })
      .default({}),
    cors: joi
      .object({
        enabled: joi.boolean().default(false),
        origin: joi.string().trim().min(1).when('enabled', {
          is: true,
          then: joi.required(),
          otherwise: joi.optional(),
        }),
        methods: joi.string().default('GET,HEAD,PUT,PATCH,POST,DELETE'),
      })
      .default({}),
    compression: joi
      .object({
        enabled: joi.boolean().default(true),
        threshold: joi.number().integer().min(0).default(1024),
      })
      .default({}),
    ui: joi
      .object({
        enabled: joi.boolean().default(true),
        instancename: joi.string().trim().empty(''),
      })
      .default({}),
    feature: joi
      .object({
        delete: joi.boolean().default(true),
        containeractions: joi.boolean().default(true),
        imagebuilds: joi.boolean().default(false),
      })
      .default({
        delete: true,
        containeractions: true,
        imagebuilds: false,
      }),
    imagebuilds: joi
      .object({
        timeout: joi.number().integer().min(1).max(1440).default(60),
        history: joi.number().integer().min(1).max(1000).default(100),
      })
      .default({ timeout: 60, history: 100 }),
    cookie: joi
      .object({
        samesite: joi
          .string()
          .trim()
          .lowercase()
          .valid(...SERVER_COOKIE_SAMESITE_VALUES)
          .default('lax'),
      })
      .default({}),
    frameancestors: joi
      .string()
      .allow('')
      .custom((value: string, helpers) => {
        const parsed = parseServerFrameAncestors(value);
        if ('error' in parsed) {
          return helpers.error('any.invalid', { message: parsed.error });
        }
        return parsed.origins;
      }, 'frame ancestors parsing')
      .messages({
        'any.invalid': 'DD_SERVER_FRAMEANCESTORS {{#message}}',
      })
      .default([]),
    trustproxy: joi
      .alternatives()
      .try(joi.boolean(), joi.number().integer().min(0), joi.string())
      .default(false),
    session: joi
      .object({
        maxconcurrentsessions: joi.number().integer().min(1).default(5),
      })
      .default({}),
    ratelimit: joi
      .object({
        identitykeying: joi.boolean(),
        max: joi.number().integer().min(1),
      })
      .optional(),
    metrics: joi
      .object({
        auth: joi.boolean().default(true),
        token: joi.string().min(16).allow('').default(''),
      })
      .default({}),
  });

  // Validate Configuration
  const configurationToValidate = configurationSchema.validate(configurationFromEnv, {
    stripUnknown: true,
  });
  if (configurationToValidate.error) {
    throw configurationToValidate.error;
  }
  return configurationToValidate.value;
}

/**
 * Get Prometheus configurations.
 */
export function getPrometheusConfiguration() {
  const configurationFromEnv = get('dd.prometheus', ddEnvVars);
  const configurationSchema = joi.object().keys({
    enabled: joi.boolean().default(true),
  });

  const configurationToValidate = configurationSchema.validate(configurationFromEnv);
  if (configurationToValidate.error) {
    throw configurationToValidate.error;
  }
  return configurationToValidate.value;
}

export const REGISTRY_WEBHOOK_PROVIDERS = [
  'dockerhub',
  'ghcr',
  'harbor',
  'quay',
  'acr',
  'ecr',
  'distribution',
] as const;
export type RegistryWebhookProvider = (typeof REGISTRY_WEBHOOK_PROVIDERS)[number];

export const REGISTRY_WEBHOOK_AUTH_MODES = ['hmac', 'path', 'query', 'bearer'] as const;
export type RegistryWebhookAuthMode = (typeof REGISTRY_WEBHOOK_AUTH_MODES)[number];

export interface RegistryWebhookProviderAuth {
  modes: RegistryWebhookAuthMode[];
  /** Effective static secret: the provider's own, else the shared one. Empty when none. */
  staticSecret: string;
}

interface RegistryWebhookAuthSource {
  staticsecret?: string;
  registries?: Partial<Record<RegistryWebhookProvider, { modes?: string; secret?: string }>>;
}

function normalizeRegistryWebhookAuth(
  source: RegistryWebhookAuthSource,
): Record<RegistryWebhookProvider, RegistryWebhookProviderAuth> {
  const result = {} as Record<RegistryWebhookProvider, RegistryWebhookProviderAuth>;
  for (const provider of REGISTRY_WEBHOOK_PROVIDERS) {
    const providerSource = source.registries?.[provider];
    const rawModes = (providerSource?.modes ?? '')
      .split(',')
      .map((mode) => mode.trim().toLowerCase())
      .filter((mode) => mode !== '');
    const modes: RegistryWebhookAuthMode[] = [];
    for (const rawMode of rawModes) {
      if (!(REGISTRY_WEBHOOK_AUTH_MODES as readonly string[]).includes(rawMode)) {
        throw new Error(
          `Invalid registry webhook auth mode "${rawMode}" for ${provider} (DD_SERVER_WEBHOOK_REGISTRIES_${provider.toUpperCase()}_MODES). Allowed values: ${REGISTRY_WEBHOOK_AUTH_MODES.join(', ')}`,
        );
      }
      if (!modes.includes(rawMode as RegistryWebhookAuthMode)) {
        modes.push(rawMode as RegistryWebhookAuthMode);
      }
    }
    result[provider] = {
      modes: modes.length > 0 ? modes : ['hmac'],
      staticSecret: providerSource?.secret || source.staticsecret || '',
    };
  }
  return result;
}

/**
 * Get Webhook configurations.
 */
export function getWebhookConfiguration() {
  const configurationFromEnv = get('dd.server.webhook', ddEnvVars);
  const configurationSchema = joi.object().keys({
    enabled: joi.boolean().default(false),
    secret: joi.string().allow('').default(''),
    // Static secret for registries that cannot sign (Docker Hub, Quay, Harbor, ACR).
    staticsecret: joi.string().min(16).allow(''),
    registries: joi.object(
      Object.fromEntries(
        REGISTRY_WEBHOOK_PROVIDERS.map((provider) => [
          provider,
          joi.object({
            modes: joi.string().allow(''),
            secret: joi.string().min(16).allow(''),
          }),
        ]),
      ),
    ),
    token: joi.string().allow('').default(''),
    tokens: joi
      .object({
        watchall: joi.string().allow('').default(''),
        watch: joi.string().allow('').default(''),
        update: joi.string().allow('').default(''),
      })
      .default({
        watchall: '',
        watch: '',
        update: '',
      }),
  });
  const configurationToValidate = configurationSchema.validate(configurationFromEnv);
  if (configurationToValidate.error) {
    throw configurationToValidate.error;
  }

  const configuration = configurationToValidate.value;
  const hasAnyToken = [
    configuration.token,
    configuration.tokens.watchall,
    configuration.tokens.watch,
    configuration.tokens.update,
  ].some((token) => token.length > 0);
  const registryAuth = normalizeRegistryWebhookAuth(configuration);
  const hasStaticSecret =
    Boolean(configuration.staticsecret) ||
    REGISTRY_WEBHOOK_PROVIDERS.some((provider) =>
      Boolean(configuration.registries?.[provider]?.secret),
    );
  const hasSecret = configuration.secret.length > 0 || hasStaticSecret;

  const endpointTokens = [
    configuration.tokens.watchall,
    configuration.tokens.watch,
    configuration.tokens.update,
  ];
  const hasAnyEndpointToken = endpointTokens.some((token) => token.length > 0);
  const hasAllEndpointTokens = endpointTokens.every((token) => token.length > 0);

  if (configuration.enabled && hasAnyEndpointToken && !hasAllEndpointTokens) {
    throw new Error(
      'All endpoint-specific webhook tokens (DD_SERVER_WEBHOOK_TOKENS_WATCHALL, DD_SERVER_WEBHOOK_TOKENS_WATCH, DD_SERVER_WEBHOOK_TOKENS_UPDATE) must be configured together when any DD_SERVER_WEBHOOK_TOKENS_* value is set',
    );
  }

  if (configuration.enabled && !hasAnyToken && !hasSecret) {
    throw new Error(
      'At least one webhook auth mechanism (DD_SERVER_WEBHOOK_SECRET, DD_SERVER_WEBHOOK_STATICSECRET, DD_SERVER_WEBHOOK_TOKEN, or DD_SERVER_WEBHOOK_TOKENS_*) must be configured when webhooks are enabled',
    );
  }

  if (configuration.enabled) {
    for (const provider of REGISTRY_WEBHOOK_PROVIDERS) {
      const { modes, staticSecret } = registryAuth[provider];
      if (!staticSecret && modes.some((mode) => mode !== 'hmac')) {
        throw new Error(
          `Registry webhook ${provider} allows static-secret auth but no secret is configured (DD_SERVER_WEBHOOK_STATICSECRET or DD_SERVER_WEBHOOK_REGISTRIES_${provider.toUpperCase()}_SECRET)`,
        );
      }
    }
  }

  return configuration;
}

/**
 * Per-provider registry webhook auth: the allowed modes (default `hmac`, the
 * pre-1.8 behaviour) and the static secret that path, query and bearer modes
 * compare against.
 */
export function getRegistryWebhookAuthConfiguration() {
  return normalizeRegistryWebhookAuth(getWebhookConfiguration());
}

function parseSecuritySeverityList(rawValue: string): SecuritySeverity[] {
  if (rawValue.trim().toUpperCase() === 'NONE') {
    return [];
  }
  return parseDelimitedEnumList(
    rawValue,
    DEFAULT_SECURITY_BLOCK_SEVERITY,
    (value) => value.toUpperCase(),
    (severity): severity is SecuritySeverity =>
      SECURITY_SEVERITY_VALUES.includes(severity as SecuritySeverity),
    {
      onInvalidValues: ({ invalidValues, parsedValues, defaultValues }) => {
        const warningBase = `Invalid DD_SECURITY_BLOCK_SEVERITY values: ${invalidValues.join(', ')}. Allowed values: NONE, ${SECURITY_SEVERITY_VALUES.join(', ')}.`;
        if (parsedValues.length === 0) {
          console.warn(`${warningBase} Falling back to defaults: ${defaultValues.join(', ')}.`);
        } else {
          console.warn(`${warningBase} Invalid values were ignored.`);
        }
      },
    },
  );
}

function parseSecuritySbomFormatList(rawValue: string): SecuritySbomFormat[] {
  return parseDelimitedEnumList(
    rawValue,
    DEFAULT_SECURITY_SBOM_FORMATS,
    (format) => format.toLowerCase(),
    (format): format is SecuritySbomFormat =>
      SECURITY_SBOM_FORMAT_VALUES.includes(format as SecuritySbomFormat),
    {
      onInvalidValues: ({ invalidValues, parsedValues, defaultValues }) => {
        const warningBase = `Invalid DD_SECURITY_SBOM_FORMATS values: ${invalidValues.join(', ')}. Allowed values: ${SECURITY_SBOM_FORMAT_VALUES.join(', ')}.`;
        if (parsedValues.length === 0) {
          // Stryker disable next-line StringLiteral: equivalent, the SBOM default list has one entry so the join separator never shows
          logWarn(`${warningBase} Falling back to defaults: ${defaultValues.join(', ')}.`);
        } else {
          logWarn(`${warningBase} Invalid values were ignored.`);
        }
      },
    },
  );
}

function parseSecurityExtraArgs(rawValue: string | undefined, envName: string): string[] {
  if (!rawValue || rawValue.trim() === '') {
    return [];
  }
  try {
    const parsed = JSON.parse(rawValue);
    if (
      !Array.isArray(parsed) ||
      parsed.some(
        // Stryker disable next-line ConditionalExpression: equivalent, a non-string entry has no trim() so the TypeError lands in the same catch
        (value) => typeof value !== 'string' || value.trim() === '' || value.includes('\0'),
      )
    ) {
      // Stryker disable next-line StringLiteral: equivalent, the catch below discards this message
      throw new Error('invalid');
    }
    return parsed.map((value) => value.trim());
  } catch {
    throw new Error(`${envName} must be a JSON array of strings`);
  }
}

function parseDelimitedEnumList<T extends string>(
  rawValue: string,
  defaultRawValue: string,
  normalizeValue: (value: string) => string,
  isAllowedValue: (value: string) => value is T,
  options: {
    onInvalidValues: (context: {
      defaultValues: T[];
      parsedValues: T[];
      invalidValues: string[];
    }) => void;
  },
): T[] {
  // The defaults are module constants with no padding or empty entries.
  const defaultValues = defaultRawValue.split(',').filter(isAllowedValue);

  // An unset or all-empty list leaves parsedValues empty below, which already returns the defaults.
  const configuredValues = rawValue
    .split(',')
    .map((value) => normalizeValue(value.trim()))
    .filter((value) => value !== '');

  const deduplicatedValues = Array.from(new Set(configuredValues));
  const parsedValues = deduplicatedValues.filter(isAllowedValue);
  const invalidValues = deduplicatedValues.filter((value) => !isAllowedValue(value));
  if (invalidValues.length > 0) {
    options.onInvalidValues({
      defaultValues,
      parsedValues,
      invalidValues,
    });
  }
  if (parsedValues.length === 0) {
    return defaultValues;
  }
  return parsedValues;
}

function validateCosignKeyPath(rawKeyPath: string): string {
  if (!rawKeyPath) {
    return '';
  }

  const message = 'DD_SECURITY_COSIGN_KEY must reference an existing regular file';
  const resolvedKeyPath = resolveConfiguredPath(rawKeyPath, {
    label: 'DD_SECURITY_COSIGN_KEY',
  });

  try {
    const keyStats = fs.statSync(resolvedKeyPath);
    if (!keyStats.isFile()) {
      throw new Error(message);
    }
  } catch {
    throw new Error(message);
  }

  return resolvedKeyPath;
}

const COSIGN_NO_PATH_TRAVERSAL = /^(?!.*\.\.)/;

type CosignTrustPolicyInput = {
  identity: string;
  identityregexp: string;
  issuer: string;
  issuerregexp: string;
  unconfigured: string;
  keysdir: string;
};

export type CosignTrustPolicyConfiguration = {
  identityRegexp: string;
  issuerRegexp: string;
  unconfigured: 'verify' | 'warn' | 'skip';
  keysDir: string;
};

function assertCosignRegexpCompiles(envName: string, pattern: string): void {
  try {
    RE2JS.compile(pattern);
  } catch (e: unknown) {
    const reason = (e as Error).message;
    throw new Error(`${envName} is not a valid regular expression: ${reason}`);
  }
}

function validateCosignKeysDir(rawKeysDir: string): string {
  if (!rawKeysDir) {
    return '';
  }
  const message = 'DD_SECURITY_COSIGN_KEYSDIR must reference an existing directory';
  const resolvedKeysDir = resolveConfiguredPath(rawKeysDir, {
    label: 'DD_SECURITY_COSIGN_KEYSDIR',
  });
  try {
    if (!fs.statSync(resolvedKeysDir).isDirectory()) {
      throw new Error(message);
    }
  } catch {
    throw new Error(message);
  }
  return resolvedKeysDir;
}

/**
 * Validate and normalize the per-container cosign trust policy settings
 * (DD_SECURITY_COSIGN_IDENTITYREGEXP, _ISSUERREGEXP, _UNCONFIGURED, _KEYSDIR).
 */
function resolveCosignTrustPolicy(cosign: CosignTrustPolicyInput): CosignTrustPolicyConfiguration {
  const { identity, identityregexp: identityRegexp, issuer, issuerregexp: issuerRegexp } = cosign;
  if (identity && identityRegexp) {
    throw new Error(
      'DD_SECURITY_COSIGN_IDENTITY and DD_SECURITY_COSIGN_IDENTITYREGEXP cannot both be set',
    );
  }
  if (issuer && issuerRegexp) {
    throw new Error(
      'DD_SECURITY_COSIGN_ISSUER and DD_SECURITY_COSIGN_ISSUERREGEXP cannot both be set',
    );
  }
  // An unset regexp is '' and RE2 compiles the empty pattern, so no guard is needed.
  assertCosignRegexpCompiles('DD_SECURITY_COSIGN_IDENTITYREGEXP', identityRegexp);
  assertCosignRegexpCompiles('DD_SECURITY_COSIGN_ISSUERREGEXP', issuerRegexp);
  return {
    identityRegexp,
    issuerRegexp,
    unconfigured: cosign.unconfigured.toLowerCase() as 'verify' | 'warn' | 'skip',
    keysDir: validateCosignKeysDir(cosign.keysdir),
  };
}

const cosignTrustPolicySchemaKeys = {
  identityregexp: joi.string().allow('').default(''),
  issuerregexp: joi.string().allow('').default(''),
  unconfigured: joi.string().insensitive().valid('verify', 'warn', 'skip').default('verify'),
  keysdir: joi
    .string()
    .allow('')
    .default('')
    .pattern(COSIGN_NO_PATH_TRAVERSAL, 'no path traversal'),
};

/**
 * Per-container cosign trust policy settings. Kept apart from
 * getSecurityConfiguration() so that function's returned shape is unchanged.
 */
export function getCosignTrustPolicyConfiguration(): CosignTrustPolicyConfiguration {
  const configurationFromEnv = get('dd.security.cosign', ddEnvVars);
  const configurationSchema = joi.object().keys({
    identity: joi.string().allow('').default(''),
    issuer: joi.string().allow('').default(''),
    ...cosignTrustPolicySchemaKeys,
  });
  const configurationToValidate = configurationSchema.validate(configurationFromEnv, {
    stripUnknown: true,
  });
  if (configurationToValidate.error) {
    throw configurationToValidate.error;
  }
  return resolveCosignTrustPolicy(configurationToValidate.value);
}

/**
 * Parse DD_SECURITY_WORKER_MEMORY: an integer with an optional b/k/m/g suffix (case-insensitive).
 * Empty means the default.
 */
function parseSecurityWorkerMemory(value: string): number {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '') {
    return DEFAULT_SECURITY_WORKER_MEMORY_BYTES;
  }
  const match = /^(\d+)([bkmg]?)$/.exec(trimmed);
  const bytes = match
    ? Number(match[1]) *
      SECURITY_WORKER_MEMORY_UNITS[(match[2] || 'b') as keyof typeof SECURITY_WORKER_MEMORY_UNITS]
    : Number.NaN;
  if (!Number.isSafeInteger(bytes) || bytes < MIN_SECURITY_WORKER_MEMORY_BYTES) {
    throw new Error(
      `Invalid DD_SECURITY_WORKER_MEMORY value: ${trimmed}. Use an integer with an optional b, k, m or g suffix (for example 1g or 1536m) of at least 6m.`,
    );
  }
  return bytes;
}

/**
 * Whether DD_SECURITY_GATE_RELATIVE is on. Read on its own so per-container callers (update
 * eligibility) do not validate the whole security configuration for one flag.
 */
export function isRelativeSecurityGateEnabled(): boolean {
  const gate = get('dd.security.gate', ddEnvVars) as { relative?: unknown };
  const { value } = joi.boolean().default(false).validate(gate.relative);
  return value === true;
}

const SECURITY_KEV_DEFAULT_URL =
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
const SECURITY_KEV_DEFAULT_REFRESH_MS = 24 * 60 * 60 * 1000;
/** The catalog changes a few times a week, so refreshing faster than this only loads the host. */
const SECURITY_KEV_MIN_REFRESH_MS = 60 * 1000;

/**
 * The CISA KEV feed settings (`DD_SECURITY_KEV_*`). Opt-in: with `enabled` false nothing is
 * fetched. `refresh` takes the same duration format as the auto-heal options (an integer with an
 * optional s, m or h unit, bare numbers are seconds) from 1m to 24h. Read on its own, like
 * isRelativeSecurityGateEnabled, so the feed does not validate the whole security configuration.
 */
export function getSecurityKevConfiguration(): {
  enabled: boolean;
  url: string;
  refreshMs: number;
} {
  const kev = get('dd.security.kev', ddEnvVars);
  const schema = joi.object({
    enabled: joi.boolean().default(false),
    url: joi
      .string()
      .trim()
      .uri({ scheme: ['http', 'https'] })
      .empty('')
      .default(SECURITY_KEV_DEFAULT_URL)
      .label('DD_SECURITY_KEV_URL'),
    refresh: joi
      .string()
      .trim()
      .empty('')
      .custom((value: string, helpers) => {
        const ms = parseAutohealDuration(value);
        return ms === undefined || ms < SECURITY_KEV_MIN_REFRESH_MS
          ? helpers.error('any.invalid')
          : ms;
      }, 'KEV refresh duration')
      .default(SECURITY_KEV_DEFAULT_REFRESH_MS)
      .label('DD_SECURITY_KEV_REFRESH'),
  });
  const { value, error } = schema.validate(kev, { stripUnknown: true });
  if (error) {
    throw error;
  }
  return { enabled: value.enabled, url: value.url, refreshMs: value.refresh };
}

/**
 * The severities DD_SECURITY_BLOCK_SEVERITY blocks on. Read on its own, like
 * isRelativeSecurityGateEnabled, so per-container callers skip the full validation.
 */
export function getSecurityBlockSeverities(): SecuritySeverity[] {
  const block = get('dd.security.block', ddEnvVars) as { severity?: unknown };
  return parseSecuritySeverityList(
    typeof block.severity === 'string' ? block.severity : DEFAULT_SECURITY_BLOCK_SEVERITY,
  );
}

/**
 * Parse DD_SECURITY_WORKER_PIDS_LIMIT: a plain integer between 32 and 32768. Empty means the default.
 */
function parseSecurityWorkerPidsLimit(value: string): number {
  const trimmed = value.trim();
  if (trimmed === '') {
    return DEFAULT_SECURITY_WORKER_PIDS_LIMIT;
  }
  const limit = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (
    !Number.isSafeInteger(limit) ||
    limit < MIN_SECURITY_WORKER_PIDS_LIMIT ||
    limit > MAX_SECURITY_WORKER_PIDS_LIMIT
  ) {
    throw new Error(
      `Invalid DD_SECURITY_WORKER_PIDS_LIMIT value: ${trimmed}. Use a plain integer from ${MIN_SECURITY_WORKER_PIDS_LIMIT} to ${MAX_SECURITY_WORKER_PIDS_LIMIT}.`,
    );
  }
  return limit;
}

export function getSecurityConfiguration() {
  const configurationFromEnv = get('dd.security', ddEnvVars);
  const configurationSchema = joi.object().keys({
    scanner: joi.string().insensitive().valid('trivy', 'grype', 'both').allow('').default(''),
    backend: joi
      .string()
      .insensitive()
      .valid('auto', 'command', 'docker', 'remote')
      .default('auto'),
    availability: joi
      .object({
        policy: joi.string().insensitive().valid('block', 'warn').default('block'),
      })
      .default(),
    docker: joi
      .object({
        socket: joi.string().default('/var/run/docker.sock'),
        host: joi.string().allow('').default(''),
        port: joi.number().integer().min(1).max(65535).default(2375),
        protocol: joi.string().valid('http', 'https').default('http'),
        network: joi.string().default('bridge'),
        cache: joi.object({ volume: joi.string().default('drydock-scanner-cache') }).default(),
      })
      .default(),
    worker: joi
      .object({
        memory: joi.string().allow('').default(''),
        pids: joi.object({ limit: joi.string().allow('').default('') }).default(),
      })
      .default(),
    block: joi
      .object({
        severity: joi.string().allow('').default(DEFAULT_SECURITY_BLOCK_SEVERITY),
      })
      .default(),
    trivy: joi
      .object({
        server: joi.string().allow('').default(''),
        command: joi.string().default('trivy'),
        timeout: joi.number().integer().min(1000).default(600000),
        maxoutputbytes: joi
          .number()
          .integer()
          .min(MIN_TRIVY_MAX_OUTPUT_BYTES)
          .max(MAX_TRIVY_MAX_OUTPUT_BYTES)
          .default(DEFAULT_TRIVY_MAX_OUTPUT_BYTES),
        args: joi.string().allow(''),
        image: joi
          .object({
            src: joi.string().allow('').default(''),
          })
          .default(),
        worker: joi
          .object({
            image: joi.string().default(DEFAULT_TRIVY_WORKER_IMAGE),
          })
          .default(),
      })
      .default(),
    grype: joi
      .object({
        command: joi.string().default('grype'),
        timeout: joi.number().integer().min(1000).default(600000),
        maxoutputbytes: joi
          .number()
          .integer()
          .min(MIN_GRYPE_MAX_OUTPUT_BYTES)
          .max(MAX_GRYPE_MAX_OUTPUT_BYTES)
          .default(DEFAULT_GRYPE_MAX_OUTPUT_BYTES),
        args: joi.string().allow(''),
        worker: joi
          .object({
            image: joi.string().default(DEFAULT_GRYPE_WORKER_IMAGE),
          })
          .default(),
      })
      .default(),
    verify: joi
      .object({
        signatures: joi.boolean().default(false),
      })
      .default(),
    cosign: joi
      .object({
        command: joi.string().default('cosign'),
        timeout: joi.number().integer().min(1000).default(60000),
        key: joi
          .string()
          .allow('')
          .default('')
          .pattern(/^(?!.*\.\.)/, 'no path traversal'),
        identity: joi.string().allow('').default(''),
        issuer: joi.string().allow('').default(''),
        ...cosignTrustPolicySchemaKeys,
        worker: joi
          .object({
            image: joi.string().default(DEFAULT_COSIGN_WORKER_IMAGE),
          })
          .default(),
      })
      .default(),
    sbom: joi
      .object({
        enabled: joi.boolean().default(false),
        formats: joi.string().allow('').default(DEFAULT_SECURITY_SBOM_FORMATS),
        generator: joi.string().insensitive().valid('auto', 'trivy', 'syft').default('auto'),
      })
      .default(),
    syft: joi
      .object({
        command: joi.string().default('syft'),
        timeout: joi.number().integer().min(1000).default(600000),
        args: joi.string().allow(''),
        worker: joi
          .object({
            image: joi.string().default(DEFAULT_SYFT_WORKER_IMAGE),
          })
          .default(),
      })
      .default(),
    gate: joi
      .object({
        mode: joi.string().insensitive().valid('on', 'off').default('on'),
        relative: joi.boolean().default(false),
      })
      .default(),
    prune: joi
      .object({
        onblock: joi.boolean().default(true),
      })
      .default(),
    scan: joi
      .object({
        cron: joi.string().allow('').default(''),
        jitter: joi.number().integer().min(0).default(60000),
        concurrency: joi.number().integer().min(1).default(4),
        notifications: joi.boolean().default(false),
        batch: joi
          .object({
            timeout: joi.number().integer().min(0).default(1800000),
          })
          .default(),
      })
      .default(),
  });

  const configurationToValidate = configurationSchema.validate(configurationFromEnv, {
    stripUnknown: true,
  });
  if (configurationToValidate.error) {
    throw configurationToValidate.error;
  }

  const configuration = configurationToValidate.value;
  const scanner = configuration.scanner ? configuration.scanner.toLowerCase() : '';
  const backend = configuration.backend.toLowerCase() as 'auto' | 'command' | 'docker' | 'remote';
  if (backend === 'remote' && (scanner !== 'trivy' || !configuration.trivy.server.trim())) {
    throw new Error(
      'DD_SECURITY_BACKEND=remote requires DD_SECURITY_SCANNER=trivy and DD_SECURITY_TRIVY_SERVER',
    );
  }
  const blockSeverities = parseSecuritySeverityList(configuration.block.severity);
  const sbomFormats = parseSecuritySbomFormatList(configuration.sbom.formats);
  const workerMemoryBytes = parseSecurityWorkerMemory(configuration.worker.memory);
  const cosignKey = validateCosignKeyPath(configuration.cosign.key);
  const workerPidsLimit = parseSecurityWorkerPidsLimit(configuration.worker.pids.limit);
  resolveCosignTrustPolicy({
    identity: configuration.cosign.identity,
    issuer: configuration.cosign.issuer,
    identityregexp: configuration.cosign.identityregexp,
    issuerregexp: configuration.cosign.issuerregexp,
    unconfigured: configuration.cosign.unconfigured,
    keysdir: configuration.cosign.keysdir,
  });
  // `auto` backend treats an explicitly set DD_SECURITY_<PROVIDER>_COMMAND as a request for the
  // local command even when it does not resolve, so a typo fails loudly instead of silently
  // switching to a worker.
  const isCommandExplicit = (provider: 'trivy' | 'grype' | 'syft' | 'cosign') => {
    const providerConfiguration = configurationFromEnv[provider] as
      | { command?: unknown }
      | undefined;
    return (
      typeof providerConfiguration?.command === 'string' &&
      providerConfiguration.command.trim() !== ''
    );
  };

  return {
    enabled: scanner !== '',
    scanner,
    backend,
    availabilityPolicy: configuration.availability.policy.toLowerCase() as 'block' | 'warn',
    docker: {
      socket: configuration.docker.socket,
      host: configuration.docker.host,
      port: configuration.docker.port,
      protocol: configuration.docker.protocol as 'http' | 'https',
      network: configuration.docker.network,
      cacheVolumePrefix: configuration.docker.cache.volume,
      workerMemoryBytes,
      workerPidsLimit,
    },
    blockSeverities,
    trivy: {
      server: configuration.trivy.server,
      command: configuration.trivy.command,
      commandExplicit: isCommandExplicit('trivy'),
      timeout: configuration.trivy.timeout,
      maxOutputBytes: configuration.trivy.maxoutputbytes,
      imageSrc: configuration.trivy.image.src,
      extraArgs: parseSecurityExtraArgs(configuration.trivy.args, 'DD_SECURITY_TRIVY_ARGS'),
      workerImage: configuration.trivy.worker.image,
    },
    grype: {
      command: configuration.grype.command,
      commandExplicit: isCommandExplicit('grype'),
      timeout: configuration.grype.timeout,
      maxOutputBytes: configuration.grype.maxoutputbytes,
      extraArgs: parseSecurityExtraArgs(configuration.grype.args, 'DD_SECURITY_GRYPE_ARGS'),
      workerImage: configuration.grype.worker.image,
    },
    signature: {
      verify: Boolean(configuration.verify.signatures),
      cosign: {
        command: configuration.cosign.command,
        timeout: configuration.cosign.timeout,
        key: cosignKey,
        identity: configuration.cosign.identity,
        issuer: configuration.cosign.issuer,
        commandExplicit: isCommandExplicit('cosign'),
        workerImage: configuration.cosign.worker.image,
      },
    },
    sbom: {
      enabled: Boolean(configuration.sbom.enabled),
      formats: sbomFormats,
      generator: configuration.sbom.generator.toLowerCase() as 'auto' | 'trivy' | 'syft',
    },
    syft: {
      command: configuration.syft.command,
      commandExplicit: isCommandExplicit('syft'),
      timeout: configuration.syft.timeout,
      extraArgs: parseSecurityExtraArgs(configuration.syft.args, 'DD_SECURITY_SYFT_ARGS'),
      workerImage: configuration.syft.worker.image,
    },
    gate: {
      mode: configuration.gate.mode.toLowerCase() as 'on' | 'off',
      allowNoWorse: Boolean(configuration.gate.relative),
    },
    prune: {
      onBlock: configuration.prune.onblock !== false,
    },
    scan: {
      cron: configuration.scan.cron,
      jitter: configuration.scan.jitter,
      concurrency: configuration.scan.concurrency,
      batchTimeout: configuration.scan.batch.timeout,
      notifications: Boolean(configuration.scan.notifications),
    },
  };
}

export type SecurityConfiguration = Pick<
  ReturnType<typeof getSecurityConfiguration>,
  'enabled' | 'scanner' | 'gate' | 'prune'
> & {
  backend?: ReturnType<typeof getSecurityConfiguration>['backend'];
  scan: Pick<ReturnType<typeof getSecurityConfiguration>['scan'], 'concurrency'>;
  availabilityPolicy?: ReturnType<typeof getSecurityConfiguration>['availabilityPolicy'];
  sbom: Pick<ReturnType<typeof getSecurityConfiguration>['sbom'], 'enabled' | 'formats'> &
    Partial<Pick<ReturnType<typeof getSecurityConfiguration>['sbom'], 'generator'>>;
  signature: Pick<ReturnType<typeof getSecurityConfiguration>['signature'], 'verify'> & {
    cosign?: Partial<
      Pick<
        ReturnType<typeof getSecurityConfiguration>['signature']['cosign'],
        'key' | 'identity' | 'issuer'
      >
    >;
  };
};

/**
 * Get maturity gate sweep scheduler configuration.
 */
export function getMaturitySweepConfiguration() {
  const configurationFromEnv = get('dd.maturity.sweep', ddEnvVars);
  const configurationSchema = joi.object().keys({
    cron: joi.string().allow('').default('*/5 * * * *'),
  });

  const configurationToValidate = configurationSchema.validate(configurationFromEnv);
  if (configurationToValidate.error) {
    throw configurationToValidate.error;
  }
  return configurationToValidate.value;
}

/**
 * Notification alert tuning from `DD_ALERTS_*`.
 *
 * - `DD_ALERTS_AGENTVERSIONPATCH`: also alert on a patch-only agent/controller version difference.
 * - `DD_ALERTS_QUIETHOURS_SCHEDULE`, `_TZ`, `_RULES`, `_EXEMPT`: the global quiet-hours window.
 */
export function getNotificationAlertsConfiguration() {
  const configurationFromEnv = get('dd.alerts', ddEnvVars);
  const configurationSchema = joi.object().keys({
    agentversionpatch: joi.boolean().default(false),
    quiethours: joi
      .object()
      .keys({
        schedule: joi.string().allow('').default(''),
        tz: joi.string().default('UTC'),
        rules: joi.string().allow('').default(''),
        exempt: joi.string().allow('').default('security-alert,update-failed'),
      })
      .default(),
  });

  const configurationToValidate = configurationSchema.validate(configurationFromEnv);
  if (configurationToValidate.error) {
    throw configurationToValidate.error;
  }
  return configurationToValidate.value as {
    agentversionpatch: boolean;
    quiethours: { schedule: string; tz: string; rules: string; exempt: string };
  };
}

const DNS_MODE_VALUES = ['ipv4first', 'ipv6first', 'verbatim'] as const;
export type DnsMode = (typeof DNS_MODE_VALUES)[number];

/**
 * Get DNS result ordering mode from DD_DNS_MODE.
 * Defaults to 'ipv4first' to work around musl libc (Alpine) resolver issues (#161).
 */
export function getDnsMode(): DnsMode {
  const raw = ddEnvVars.DD_DNS_MODE?.trim().toLowerCase();
  if (raw && DNS_MODE_VALUES.includes(raw as DnsMode)) {
    return raw as DnsMode;
  }
  return 'ipv4first';
}

function parseSafePublicUrlCandidate(value: unknown): URL | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmedValue = value.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control char detection for input validation
  const controlCharacterPattern = /[\x00-\x1F\x7F]/;
  if (controlCharacterPattern.test(trimmedValue)) {
    return undefined;
  }

  let parsedUrl: URL;
  // An empty string is not a valid URL, so it falls out through the catch below.
  try {
    parsedUrl = new URL(trimmedValue);
  } catch {
    return undefined;
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return undefined;
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    return undefined;
  }
  return parsedUrl;
}

/**
 * The validated `DD_PUBLIC_URL` origin, or undefined when it is unset or unsafe. Request-free,
 * for notifications that have no inbound request to infer a host from.
 */
export function getConfiguredPublicUrl(): string | undefined {
  return parseSafePublicUrlCandidate(ddEnvVars.DD_PUBLIC_URL)?.origin;
}

export function getPublicUrl(req: Request) {
  const publicUrl = ddEnvVars.DD_PUBLIC_URL;
  const configuredPublicUrl = parseSafePublicUrlCandidate(publicUrl);
  const basePath = getServerConfiguration().basepath as string;
  if (configuredPublicUrl) {
    return `${configuredPublicUrl.origin}${basePath}`;
  }
  if (typeof publicUrl === 'string' && publicUrl.trim().length > 0) {
    return basePath || '/';
  }

  // Try to infer from request, with strict validation to prevent host/header injection.
  // Express leaves hostname undefined when the Host header is missing even though the type says
  // string, so the fallbacks stay.
  // Stryker disable next-line StringLiteral: equivalent, any non-URL fallback fails the same parse
  const protocol = typeof req.protocol === 'string' ? req.protocol : '';
  // Stryker disable next-line StringLiteral: equivalent, any non-URL fallback fails the same parse
  const hostname = typeof req.hostname === 'string' ? req.hostname : '';
  const inferredPublicUrl = parseSafePublicUrlCandidate(`${protocol}://${hostname}`);
  if (!inferredPublicUrl) {
    return basePath || '/';
  }
  if (inferredPublicUrl.hostname !== hostname.toLowerCase()) {
    return basePath || '/';
  }
  return `${inferredPublicUrl.origin}${basePath}`;
}
