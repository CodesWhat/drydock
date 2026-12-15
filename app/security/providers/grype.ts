import type { ScannerProvenance } from '../provenance.js';
import { hasValidCommandPath } from '../runtime.js';
import type { ContainerVulnerability } from '../scan.js';
import { readGrypePlatform } from '../scan-platform.js';
import { parseScannerJson } from '../scanner-json.js';

const GRYPE_MAX_OUTPUT_ENV_VAR = 'DD_SECURITY_GRYPE_MAXOUTPUTBYTES';

export function buildGrypeOutputLimitMessage(maxOutputBytes: number): string {
  return `Grype output exceeded ${maxOutputBytes} bytes; raise ${GRYPE_MAX_OUTPUT_ENV_VAR} to scan this image`;
}

export interface GrypeInvocationOptions {
  image: string;
  /**
   * Scan this `docker save` archive (a `docker-archive:` source) instead of the registry
   * reference. The platform and credentials belong to a registry pull, so they are dropped.
   */
  archivePath?: string;
  platform?: string;
  auth?: {
    username?: string;
    password?: string;
  };
}

export interface GrypeInvocationConfiguration {
  command?: string;
  timeout: number;
  maxOutputBytes: number;
  extraArgs?: unknown;
}

export interface GrypeInvocation {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  timeout: number;
  maxBuffer: number;
  maxBufferExceededMessage: string;
  commandName: string;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function toSortedUniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return Array.from(
    new Set(value.map(toTrimmedString).filter((item): item is string => item !== undefined)),
  ).sort();
}

function normalizeGrypeSeverity(value: unknown): ContainerVulnerability['severity'] {
  const severity = toTrimmedString(value)?.toUpperCase();
  switch (severity) {
    case 'CRITICAL':
    case 'HIGH':
    case 'MEDIUM':
    case 'LOW':
      return severity;
    default:
      return 'UNKNOWN';
  }
}

function getTarget(artifact: JsonRecord): string | undefined {
  const locations = Array.isArray(artifact.locations) ? artifact.locations : [];
  const paths = locations.flatMap((location) => {
    if (!isRecord(location)) {
      return [];
    }
    const path = toTrimmedString(location.path);
    return path ? [path] : [];
  });
  return Array.from(new Set(paths)).sort()[0];
}

function getFixedVersion(vulnerability: JsonRecord): string | undefined {
  const fix = isRecord(vulnerability.fix) ? vulnerability.fix : {};
  const versions = toSortedUniqueStrings(fix.versions);
  return versions.length > 0 ? versions.join(', ') : undefined;
}

function getPrimaryUrl(vulnerability: JsonRecord): string | undefined {
  const dataSource = toTrimmedString(vulnerability.dataSource);
  if (dataSource) {
    return dataSource;
  }
  return toSortedUniqueStrings(vulnerability.urls)[0];
}

export interface GrypeReport {
  vulnerabilities: ContainerVulnerability[];
  /** `os/arch[/variant]` of the image Grype scanned, when it reports one. */
  reportedPlatform?: string;
  /** Grype's own version and DB build, which its JSON carries for free. */
  provenance?: ScannerProvenance;
}

function readGrypeProvenance(parsed: unknown): ScannerProvenance | undefined {
  const descriptor = isRecord(parsed) && isRecord(parsed.descriptor) ? parsed.descriptor : {};
  const db = isRecord(descriptor.db) ? descriptor.db : {};
  const status = isRecord(db.status) ? db.status : db;
  const version = toTrimmedString(descriptor.version);
  const built = toTrimmedString(status.built);
  if (!version || !built) {
    return undefined;
  }
  const checksum = toTrimmedString(status.checksum);
  return { scanner: 'grype', version, dbBuild: checksum ? `${built}#${checksum}` : built };
}

export function parseGrypeOutput(output: string, maxOutputBytes: number): ContainerVulnerability[] {
  return parseGrypeReport(output, maxOutputBytes).vulnerabilities;
}

export function parseGrypeReport(output: string, maxOutputBytes: number): GrypeReport {
  const outputBytes = Buffer.byteLength(output, 'utf8');
  if (outputBytes > maxOutputBytes) {
    throw new Error(
      `Grype output is too large to parse (${outputBytes} bytes); max supported is ${maxOutputBytes} bytes; raise ${GRYPE_MAX_OUTPUT_ENV_VAR} to scan this image`,
    );
  }

  const parsed = parseScannerJson(output, 'Grype', GRYPE_MAX_OUTPUT_ENV_VAR);
  if (!isRecord(parsed) || !Array.isArray(parsed.matches)) {
    return {
      vulnerabilities: [],
      reportedPlatform: readGrypePlatform(parsed),
      provenance: readGrypeProvenance(parsed),
    };
  }

  const vulnerabilities = parsed.matches.flatMap((match): ContainerVulnerability[] => {
    if (!isRecord(match)) {
      return [];
    }
    const artifact = isRecord(match.artifact) ? match.artifact : {};
    const vulnerability = isRecord(match.vulnerability) ? match.vulnerability : {};

    return [
      {
        id: toTrimmedString(vulnerability.id) || 'unknown-vulnerability',
        target: getTarget(artifact),
        packageName: toTrimmedString(artifact.name),
        installedVersion: toTrimmedString(artifact.version),
        fixedVersion: getFixedVersion(vulnerability),
        severity: normalizeGrypeSeverity(vulnerability.severity),
        title: toTrimmedString(vulnerability.description),
        primaryUrl: getPrimaryUrl(vulnerability),
      },
    ];
  });
  return {
    vulnerabilities,
    reportedPlatform: readGrypePlatform(parsed),
    provenance: readGrypeProvenance(parsed),
  };
}

function validateExtraArgs(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('Grype extra arguments must be an array of non-empty strings');
  }

  return value.map((item) => {
    if (typeof item !== 'string' || item.trim() === '' || item.includes('\0')) {
      throw new Error(
        'Grype extra arguments must be an array of non-empty strings without NUL bytes',
      );
    }
    const argument = item.trim();
    if (
      argument === '--output' ||
      argument.startsWith('--output=') ||
      argument === '-o' ||
      argument.startsWith('-o=') ||
      argument === '--file' ||
      argument.startsWith('--file=') ||
      argument === '-f' ||
      argument.startsWith('-f=')
    ) {
      throw new Error('Grype extra arguments cannot override JSON or file output');
    }
    return argument;
  });
}

/**
 * `grype db update` arguments. Only the config file flags carry over from the operator's extra
 * arguments, so a `db.update-url` mirror set there is honoured by the update as well as the scan.
 */
export function buildGrypeWarmupArgs(extraArgs: unknown): string[] {
  const validated = validateExtraArgs(extraArgs);
  const configArgs: string[] = [];
  for (let index = 0; index < validated.length; index += 1) {
    const argument = validated[index];
    if (argument.startsWith('--config=')) {
      configArgs.push(argument);
    } else if ((argument === '-c' || argument === '--config') && index + 1 < validated.length) {
      configArgs.push(argument, validated[index + 1]);
      index += 1;
    }
  }
  return ['db', 'update', ...configArgs];
}

export function buildGrypeInvocation(
  options: GrypeInvocationOptions,
  configuration: GrypeInvocationConfiguration,
): GrypeInvocation {
  const command = `${configuration.command || 'grype'}`.trim() || 'grype';
  if (!hasValidCommandPath(command)) {
    throw new Error(`Grype command "${command}" is invalid; use a command name or absolute path`);
  }

  // The database is updated once by the warm-up. Grype takes no lock on it, so scans that each
  // updated it would download and unpack a full copy apiece.
  const env: NodeJS.ProcessEnv = { ...process.env, GRYPE_DB_AUTO_UPDATE: 'false' };
  if (options.auth?.password !== undefined && options.archivePath === undefined) {
    env.SYFT_REGISTRY_AUTH_USERNAME = options.auth.username ?? '';
    env.SYFT_REGISTRY_AUTH_PASSWORD = options.auth.password;
  }

  const extraArgs = validateExtraArgs(configuration.extraArgs);
  const operatorSetsPlatform = extraArgs.some(
    (argument) => argument === '--platform' || argument.startsWith('--platform='),
  );
  return {
    command,
    args: [
      '--output',
      'json',
      ...(options.platform && !operatorSetsPlatform && options.archivePath === undefined
        ? ['--platform', options.platform]
        : []),
      ...extraArgs,
      options.archivePath === undefined
        ? `registry:${options.image}`
        : `docker-archive:${options.archivePath}`,
    ],
    env,
    timeout: configuration.timeout,
    maxBuffer: configuration.maxOutputBytes,
    maxBufferExceededMessage: buildGrypeOutputLimitMessage(configuration.maxOutputBytes),
    commandName: 'Grype',
  };
}
