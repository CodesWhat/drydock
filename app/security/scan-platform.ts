/**
 * Platform helpers for the update security gate. A multi-arch tag resolves to an index, and a
 * scanner pointed at the index scans whichever child its own host prefers. The gate passes the
 * platform of the image the target daemon will actually run and checks what the scanner reports.
 */

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clean(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  return trimmed === '' ? undefined : trimmed;
}

interface PlatformParts {
  os: string;
  arch: string;
  variant?: string;
}

function normalizeParts(
  osName: unknown,
  arch: unknown,
  variant: unknown,
): PlatformParts | undefined {
  const normalizedOs = clean(osName);
  let normalizedArch = clean(arch);
  if (!normalizedOs || !normalizedArch) {
    return undefined;
  }
  if (normalizedArch === 'x86_64' || normalizedArch === 'x86-64') {
    normalizedArch = 'amd64';
  } else if (normalizedArch === 'aarch64') {
    normalizedArch = 'arm64';
  }
  let normalizedVariant = clean(variant);
  if (normalizedArch === 'arm64' && normalizedVariant === 'v8') {
    normalizedVariant = undefined;
  }
  return {
    os: normalizedOs,
    arch: normalizedArch,
    ...(normalizedVariant ? { variant: normalizedVariant } : {}),
  };
}

function format(parts: PlatformParts | undefined): string | undefined {
  if (!parts) {
    return undefined;
  }
  return `${parts.os}/${parts.arch}${parts.variant ? `/${parts.variant}` : ''}`;
}

function parsePlatformString(value: string): PlatformParts | undefined {
  const [osName, arch, variant] = value.split('/');
  return normalizeParts(osName, arch, variant);
}

/** `os/arch[/variant]` from a Docker image inspect, or undefined when it is not reported. */
export function platformFromImageInspect(
  inspected: { Os?: unknown; Architecture?: unknown; Variant?: unknown } | undefined | null,
): string | undefined {
  if (!inspected) {
    return undefined;
  }
  return format(normalizeParts(inspected.Os, inspected.Architecture, inspected.Variant));
}

/** Platform of the image a Trivy JSON report scanned. */
export function readTrivyPlatform(raw: unknown): string | undefined {
  if (!isRecord(raw) || !isRecord(raw.Metadata) || !isRecord(raw.Metadata.ImageConfig)) {
    return undefined;
  }
  const config = raw.Metadata.ImageConfig;
  return format(normalizeParts(config.os, config.architecture, config.variant));
}

/** Platform of the image a Grype JSON report scanned. */
export function readGrypePlatform(raw: unknown): string | undefined {
  if (!isRecord(raw) || !isRecord(raw.source) || !isRecord(raw.source.target)) {
    return undefined;
  }
  const target = raw.source.target;
  return format(
    normalizeParts(target.os, target.architecture, target.architectureVariant ?? target.variant),
  );
}

/**
 * True when the scanner's reported platform is the expected one. An unreported platform cannot
 * be verified and passes. A variant only counts when both sides report one.
 */
export function platformsMatch(expected: string, reported: string | undefined): boolean {
  if (reported === undefined) {
    return true;
  }
  const wanted = parsePlatformString(expected);
  const seen = parsePlatformString(reported);
  if (!wanted || !seen) {
    return true;
  }
  if (wanted.os !== seen.os || wanted.arch !== seen.arch) {
    return false;
  }
  return !wanted.variant || !seen.variant || wanted.variant === seen.variant;
}

export class ScanPlatformMismatchError extends Error {
  readonly expected: string;
  readonly scanned: string;

  constructor(expected: string, scanned: string) {
    super(`Security scanner scanned ${scanned}, expected ${expected}`);
    this.name = 'ScanPlatformMismatchError';
    this.expected = expected;
    this.scanned = scanned;
  }
}
