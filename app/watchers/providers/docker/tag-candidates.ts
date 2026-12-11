import { RE2JS } from 're2js';
import semver from 'semver';

import type { Container, ContainerResult } from '../../../model/container.js';
import { filterLineSkippedTags } from '../../../model/skip-scope.js';
import { isLocalBaseLookup, isPinGateGoverned, type TagFamilyPolicy } from '../../../tag/family.js';
import { compileFilterRegex } from '../../../tag/filter-regex.js';
import {
  diff as diffSemver,
  isGreaterOrEqual as isGreaterOrEqualSemver,
  isGreater as isGreaterSemver,
  parse as parseSemver,
  transform as transformTag,
} from '../../../tag/index.js';
import {
  getNumericTagShapeFromTransformedTag,
  getNumericTagShape as getSharedNumericTagShape,
  type NumericTagShape,
} from '../../../tag/precision.js';
import {
  canApplyCeiling,
  getRunningVersion,
  isWithinCeiling,
  normalizeTagCeiling,
  type RunningVersion,
  substituteRunningVersionVariables,
  type TagCeiling,
} from '../../../tag/running-version.js';
import {
  getActiveUpgradeStop,
  isWithinUpgradeStop,
  parseUpgradeStops,
  type UpgradeStop,
} from '../../../tag/upgrade-stops.js';
import {
  getReleaseMaturityEvidence,
  type ReleaseMaturityEvidence,
  selectVersionPopulation,
  type VersionTagSource,
} from '../../../tag/version-population.js';

interface TagCandidatesLogger {
  warn(message: string): void;
  debug?: (message: string) => void;
}

/**
 * Compile an include/exclude filter with the shared RE2 helper, keeping the
 * reason it logged so a failure can be reported as the container's lookup error.
 */
function compileFilter(
  kind: 'include' | 'exclude',
  pattern: string,
  logger: TagCandidatesLogger,
): { regex: { test(value: string): boolean } } | { error: string } {
  let reason = '';
  const regex = compileFilterRegex(pattern, {
    warn: (message) => {
      reason = message;
      logger.warn(message);
    },
  });
  if (regex === null) {
    return {
      error: `Tag ${kind} filter "${pattern}" is invalid, so no tags were considered: ${reason}`,
    };
  }
  return { regex };
}

/**
 * Resolve running-version variables (`${major}`, `${minor}`, `${patch}`,
 * `${flavor}`) in a dd.tag.include / dd.tag.exclude pattern. Returns null (and
 * warns) when the running tag cannot supply a variable the pattern uses.
 */
function resolveFilterPattern(
  pattern: string,
  label: 'include' | 'exclude',
  container: Container,
  running: RunningVersion | null,
  logContainer: TagCandidatesLogger,
): string | null {
  const substitution = substituteRunningVersionVariables(pattern, running);
  if ('pattern' in substitution) {
    return substitution.pattern;
  }
  const variables = substitution.missing.map((name) => `\${${name}}`).join(', ');
  logContainer.warn(
    `dd.tag.${label} "${pattern}" uses ${variables}, which the running tag "${container.image.tag.value}" cannot supply. No candidates are offered from this filter.`,
  );
  return null;
}

/**
 * Apply include/exclude regex filters to tags.
 * Returns the filtered tags and whether include-filter recovery mode is active.
 * A pattern that does not compile fails closed: no tag survives and `filterError`
 * names the bad pattern, so a typo never widens the candidate set.
 * Filters may use running-version variables; a filter whose variables cannot be
 * resolved fails safe by offering no candidates at all.
 */
function applyIncludeExcludeFilters(
  container: Container,
  tags: string[],
  logContainer: TagCandidatesLogger,
): { filteredTags: string[]; allowIncludeFilterRecovery: boolean; filterError?: string } {
  let filteredTags = tags;
  let allowIncludeFilterRecovery = false;
  const usesVariables = (pattern: string | undefined) => pattern?.includes('${') ?? false;
  const running =
    usesVariables(container.includeTags) || usesVariables(container.excludeTags)
      ? getRunningVersion(transformTag(container.transformTags, container.image.tag.value))
      : null;

  if (container.includeTags) {
    const includePattern = resolveFilterPattern(
      container.includeTags,
      'include',
      container,
      running,
      logContainer,
    );
    if (includePattern === null) {
      return { filteredTags: [], allowIncludeFilterRecovery: false };
    }
    const includeTagsRegex = compileFilter('include', includePattern, logContainer);
    if ('error' in includeTagsRegex) {
      return { filteredTags: [], allowIncludeFilterRecovery, filterError: includeTagsRegex.error };
    }
    const { regex } = includeTagsRegex;
    filteredTags = filteredTags.filter((tag) => regex.test(tag));
    if (container.image.tag.semver && !regex.test(container.image.tag.value)) {
      logContainer.warn(
        `Current tag "${container.image.tag.value}" does not match includeTags regex "${container.includeTags}". Looking for a newer tag within the filtered tags.`,
      );
      allowIncludeFilterRecovery = true;
    }
  } else {
    filteredTags = filteredTags.filter((tag) => !tag.startsWith('sha'));
  }

  if (container.excludeTags) {
    const excludePattern = resolveFilterPattern(
      container.excludeTags,
      'exclude',
      container,
      running,
      logContainer,
    );
    if (excludePattern === null) {
      return { filteredTags: [], allowIncludeFilterRecovery: false };
    }
    const excludeTagsRegex = compileFilter('exclude', excludePattern, logContainer);
    if ('error' in excludeTagsRegex) {
      return { filteredTags: [], allowIncludeFilterRecovery, filterError: excludeTagsRegex.error };
    }
    const { regex } = excludeTagsRegex;
    filteredTags = filteredTags.filter((tag) => !regex.test(tag));
  }

  filteredTags = filteredTags.filter((tag) => !tag.endsWith('.sig'));
  return { filteredTags, allowIncludeFilterRecovery };
}

export function getFirstDigitIndex(value: string): number {
  return value.search(/[0-9]/);
}

export function getCurrentPrefix(value: string): string {
  const firstDigitIndex = getFirstDigitIndex(value);
  return firstDigitIndex >= 0 ? value.slice(0, firstDigitIndex) : '';
}

function startsWithDigit(value: string): boolean {
  return getFirstDigitIndex(value) === 0;
}

function getPrefixFilterWarning(currentPrefix: string): string {
  if (currentPrefix) {
    return `No tags found with existing prefix: '${currentPrefix}'; check your regex filters`;
  }
  return 'No tags found starting with a number (no prefix); check your regex filters';
}

function hasLeadingZero(value: string): boolean {
  return value.length > 1 && value.startsWith('0');
}

export const getNumericTagShape = getSharedNumericTagShape;

function getReleaseMaturitySourcesForContainer(
  container: Container,
  tags: string[],
  logger: TagCandidatesLogger,
): VersionTagSource[] {
  const { filteredTags } = applyIncludeExcludeFilters(container, tags, logger);
  const currentShape = getNumericTagShape(container.image.tag.value, container.transformTags);
  const normalizePrefix = (value: string) => (value === 'v' || value === 'V' ? '' : value);
  const referenceShape = currentShape
    ? {
        ...currentShape,
        prefix: normalizePrefix(currentShape.prefix),
        numericSegments: [...currentShape.numericSegments, '0', '0'].slice(0, 3),
      }
    : null;
  return filteredTags
    .map((tag) => ({
      tag,
      versionTag: transformTag(container.transformTags, tag),
    }))
    .filter((source) => {
      if (!referenceShape) return true;
      const shape = getNumericTagShapeFromTransformedTag(source.versionTag);
      return (
        shape &&
        isStrictFamilyMatch(referenceShape, { ...shape, prefix: normalizePrefix(shape.prefix) })
      );
    });
}

function isReleaseVersionInPin(container: Container, version: string): boolean {
  const currentShape = getNumericTagShape(container.image.tag.value, container.transformTags);
  const parts = version.split('.');
  return (
    !currentShape ||
    currentShape.numericSegments.length >= 3 ||
    currentShape.numericSegments.every((part, index) => Number(part) === Number(parts[index]))
  );
}

export function getReleaseMaturityLookupCandidates(
  container: Container,
  tags: string[],
  logger: TagCandidatesLogger,
): VersionTagSource[] {
  const versions = new Map<string, VersionTagSource[]>();
  const seenTags = new Set<string>();
  for (const source of getReleaseMaturitySourcesForContainer(container, tags, logger)) {
    const evidence = getReleaseMaturityEvidence(source.versionTag, []);
    if (
      evidence &&
      isReleaseVersionInPin(container, evidence.version) &&
      !seenTags.has(source.tag)
    ) {
      const aliases = versions.get(evidence.version) ?? [];
      aliases.push({ tag: source.tag, versionTag: evidence.version });
      versions.set(evidence.version, aliases);
      seenTags.add(source.tag);
    }
  }
  return [...versions.values()]
    .sort((left, right) => semver.rcompare(left[0].versionTag, right[0].versionTag))
    .flat()
    .slice(0, 8);
}

export function getReleaseMaturityEvidenceForContainer(
  container: Container,
  tags: string[],
  result: ContainerResult,
  logger: TagCandidatesLogger,
): ReleaseMaturityEvidence | undefined {
  const sources = getReleaseMaturitySourcesForContainer(container, tags, logger);
  const evidence =
    getReleaseMaturityEvidence(transformTag(container.transformTags, result.tag), sources) ??
    (result.softwareVersion
      ? getReleaseMaturityEvidence(result.softwareVersion, sources)
      : undefined);
  if (evidence && !isReleaseVersionInPin(container, evidence.version)) return undefined;
  return evidence;
}

interface SemverCandidateFilterStats {
  input: number;
  afterPrefix: number;
  afterSemver: number;
  afterFamily: number;
  afterGreater: number;
  output: number;
  crossFamilyGreaterDropped: number;
  prefixSkipped: boolean;
}

interface TagInsight {
  tag: string;
  kind: 'major' | 'minor' | 'patch';
}

interface TagCandidatesResult {
  tags: string[];
  noUpdateReason?: string;
  /** Set when an include/exclude regex is invalid; surfaced as the container's lookup error. */
  error?: string;
  insight?: TagInsight;
}

function normalizeSuffixTemplate(suffix: string): string {
  return suffix.toLowerCase().replace(/\d+/g, '#');
}

/**
 * #498: pre-compiled RE2 pattern for isPrereleaseSuffix(). Matches only
 * conventional prerelease identifiers, optionally followed by a numeric
 * qualifier (e.g. "-rc.1", "-beta2") — never a variant/build suffix like
 * "-openvino" or "-alpine3.19". Compiled once at module load, mirroring the
 * REJECTED_CREDENTIAL_DEFAULT_PATTERN pattern in BaseRegistry.ts.
 */
const PRERELEASE_SUFFIX_PATTERN = RE2JS.compile(
  '^[-._]?(rc|alpha|beta|pre|preview|dev|next|canary|snapshot)([._-]?[0-9]+)*$',
);

/**
 * #498: true when `suffix` is a conventional prerelease identifier (rc,
 * alpha, beta, pre, preview, dev, next, canary, snapshot — optionally
 * followed by a numeric qualifier). Lets a prerelease-pinned tag (e.g.
 * "1.5.2-rc.1") see its own bare GA release ("1.5.2") in isSuffixCompatible,
 * without opening the door to unrelated variant suffixes.
 */
export function isPrereleaseSuffix(suffix: string): boolean {
  return PRERELEASE_SUFFIX_PATTERN.matches(suffix.toLowerCase());
}

/**
 * DR-125: true when `longerTemplate` is `shorterTemplate` plus a trailing
 * extension made up entirely of digit placeholders ("#") and their
 * separators ("."), e.g. "-alpine" -> "-alpine#.#" ("-alpine3.21"). This is
 * the *only* startsWith-style relationship isSuffixCompatible still allows:
 * it lets a bare variant suffix and a more numerically-precise spelling of
 * the same variant see each other (see compareSuffixCounters's "-alpine" vs
 * "-alpine3.21" comment), while still requiring an exact template match for
 * everything else. A trailing extension that introduces new letters (e.g.
 * "-alpine" -> "-alpine-perl", "-alpine-slim" -> "-alpine") names a
 * different variant, not a more precise version of the same one, and must
 * stay rejected.
 */
function isPrecisionOnlyExtension(shorterTemplate: string, longerTemplate: string): boolean {
  if (!longerTemplate.startsWith(shorterTemplate)) {
    return false;
  }
  const extra = longerTemplate.slice(shorterTemplate.length);
  // A genuine precision-only extension needs at least one digit placeholder
  // ("#"); punctuation alone (e.g. a trailing "." or "..") is not a more
  // precise spelling of the same variant and must stay rejected.
  return extra.length > 0 && /^\.?#(?:\.#)*$/.test(extra);
}

/**
 * #501: `allowPrereleaseToGA` scopes the #498 prerelease->GA widening to the
 * informational insight path only (computePinGateInsight). Every other caller
 * passes false, so the actionable path — which shares this function via
 * isSemverFamilyMatch/isStrictFamilyMatch — never treats a bare GA release as
 * an actionable update candidate for a prerelease-pinned container, even
 * under dd.tag.family=loose or a permissive includeTags filter.
 */
function isSuffixCompatible(
  referenceSuffix: string,
  candidateSuffix: string,
  allowPrereleaseToGA: boolean,
): boolean {
  if (referenceSuffix === '') {
    return candidateSuffix === '';
  }
  if (candidateSuffix === '') {
    // #498/#501: a prerelease-pinned reference (e.g. "1.5.2-rc.1") can see its
    // own GA release ("1.5.2") only when the caller opts in (the insight path)
    // and the reference suffix is a conventional prerelease identifier.
    // Variant suffixes (e.g. "-openvino", "-alpine") never accept a bare
    // candidate; a bare tag says nothing about which variant it belongs to.
    return allowPrereleaseToGA && isPrereleaseSuffix(referenceSuffix);
  }
  const referenceTemplate = normalizeSuffixTemplate(referenceSuffix);
  const candidateTemplate = normalizeSuffixTemplate(candidateSuffix);
  if (candidateTemplate === referenceTemplate) {
    return true;
  }
  // DR-125: a candidate whose variant template merely names a different
  // build/variant (e.g. "-alpine-perl", "-alpine-slim", "-perl" against an
  // "-alpine" reference) must be rejected under both family policies — only
  // a same-variant, precision-only extension (digits/dots) is accepted.
  return candidateTemplate.length > referenceTemplate.length
    ? isPrecisionOnlyExtension(referenceTemplate, candidateTemplate)
    : isPrecisionOnlyExtension(candidateTemplate, referenceTemplate);
}

function getTagFamilyPolicy(
  container: Container,
  logContainer: TagCandidatesLogger,
): TagFamilyPolicy {
  if (!container.tagFamily) {
    return 'strict';
  }
  const normalizedPolicy = container.tagFamily.trim().toLowerCase();
  if (normalizedPolicy === 'strict' || normalizedPolicy === 'loose') {
    return normalizedPolicy;
  }
  logContainer.warn(`Invalid tag family policy "${container.tagFamily}", falling back to "strict"`);
  return 'strict';
}

function isStrictFamilyMatch(
  referenceShape: NumericTagShape,
  candidateShape: NumericTagShape,
  allowPrereleaseToGA = false,
): boolean {
  if (candidateShape.prefix !== referenceShape.prefix) {
    return false;
  }

  if (!isSuffixCompatible(referenceShape.suffix, candidateShape.suffix, allowPrereleaseToGA)) {
    return false;
  }

  // For CalVer-style tags (major >= 1000, e.g. 2025.11.1), relax the
  // leading-zero check so zero-padded months like '02' are accepted.
  const majorValue = Number.parseInt(referenceShape.numericSegments[0], 10);
  const isCalVer = !Number.isNaN(majorValue) && majorValue >= 1000;

  return candidateShape.numericSegments.every((segment, index) => {
    if (!hasLeadingZero(segment)) return true;
    const referenceSegment = referenceShape.numericSegments[index];
    if (referenceSegment !== undefined && hasLeadingZero(referenceSegment)) return true;
    // Candidate has a leading zero but reference doesn't.
    // Only allow this for CalVer tags where zero-padded months are normal.
    return isCalVer;
  });
}

function hasExpectedPrefix(tag: string, currentPrefix: string): boolean {
  return currentPrefix ? tag.startsWith(currentPrefix) : startsWithDigit(tag);
}

function isSemverFamilyMatch(
  transformedTag: string,
  referenceShape: NumericTagShape | null,
  referenceGroups: number | undefined,
  tagFamilyPolicy: TagFamilyPolicy,
  allowPrereleaseToGA: boolean,
): boolean {
  if (!referenceShape || referenceGroups === undefined) {
    return true;
  }

  const candidateShape = getNumericTagShapeFromTransformedTag(transformedTag);
  if (!candidateShape || candidateShape.numericSegments.length !== referenceGroups) {
    return false;
  }

  // #498: the suffix/variant guard must hold regardless of tag-family policy.
  // Loose mode only relaxes prefix equality and leading-zero rules — it must
  // never let a bare tag or a different variant cross a suffixed reference.
  // #501: allowPrereleaseToGA defaults to false here, so the actionable path
  // never treats a bare GA release as a match for a prerelease-pinned
  // reference — only computePinGateInsight opts in.
  if (!isSuffixCompatible(referenceShape.suffix, candidateShape.suffix, allowPrereleaseToGA)) {
    return false;
  }

  if (tagFamilyPolicy === 'loose') {
    return true;
  }

  return isStrictFamilyMatch(referenceShape, candidateShape, allowPrereleaseToGA);
}

function isGreaterCandidateTag(
  transformedTag: string,
  currentTransformedTag: string,
  allowIncludeFilterRecovery: boolean,
): boolean {
  if (transformedTag === currentTransformedTag) {
    return false;
  }

  // #1499: recovery lets a current tag outside dd.tag.include move into the
  // include family, but never backwards. Compare the numeric core only (the
  // suffix that put the current tag outside the filter is ignored); a tie or
  // a missing numeric shape means no safe "newer" claim, so it is not offered.
  if (allowIncludeFilterRecovery) {
    const currentShape = getNumericTagShapeFromTransformedTag(currentTransformedTag);
    const candidateShape = getNumericTagShapeFromTransformedTag(transformedTag);
    return (
      currentShape !== null &&
      candidateShape !== null &&
      compareNumericSegmentsDescending(currentShape, candidateShape) > 0
    );
  }

  // #918: prefer the numeric-shape-aware comparison whenever a safe ordering
  // can be established from it — it compares trailing numeric counters (e.g.
  // "-ls101" vs "-ls99") and multi-component version cores (e.g.
  // "4.0.19.2979" vs "4.0.9.2244") numerically instead of relying on
  // semver's alphanumeric-prerelease and loose-clean handling, neither of
  // which was designed for either shape and both silently mis-rank them (see
  // compareByNumericShape for the full explanation). Falls back to the
  // legacy semver-based check only when no safe shape-based ordering can be
  // established (e.g. no numeric shape at all, or a core tie between
  // suffixes of different precision).
  const shapeComparison = compareByNumericShape(
    getNumericTagShapeFromTransformedTag(currentTransformedTag),
    getNumericTagShapeFromTransformedTag(transformedTag),
  );
  if (shapeComparison !== null) {
    return shapeComparison > 0;
  }

  // Strict: floating aliases like "3.3" and "3.3.0" are semver-equal to the
  // current tag. They are aliases, not higher versions.
  return isGreaterSemver(transformedTag, currentTransformedTag);
}

function trackCrossFamilyGreaterDrop(
  stats: SemverCandidateFilterStats,
  greaterThanCurrent: boolean,
): void {
  if (greaterThanCurrent) {
    stats.crossFamilyGreaterDropped += 1;
  }
}

interface CeilingState {
  ceiling?: TagCeiling;
  running: RunningVersion;
  /** The next required upgrade stop (dd.tag.stops) the running version has not reached. */
  stop?: UpgradeStop;
}

const MAX_CEILING_IGNORED_KEYS = 1000;
const ceilingIgnoredLogged = new Set<string>();

function logCeilingIgnoredOnce(container: Container, logContainer: TagCandidatesLogger): void {
  const key = `${container.image.name}:${container.image.tag.value}:${container.tagCeiling}:${container.tagStops}`;
  if (ceilingIgnoredLogged.has(key)) {
    return;
  }
  if (ceilingIgnoredLogged.size >= MAX_CEILING_IGNORED_KEYS) {
    ceilingIgnoredLogged.clear();
  }
  ceilingIgnoredLogged.add(key);
  logContainer.debug?.(
    `${[
      container.tagCeiling ? `dd.tag.ceiling=${container.tagCeiling}` : undefined,
      container.tagStops ? `dd.tag.stops=${container.tagStops}` : undefined,
    ]
      .filter(Boolean)
      .join(
        ' and ',
      )} ignored: running tag "${container.image.tag.value}" is not a semver version with enough segments`,
  );
}

function resolveCeiling(
  container: Container,
  logContainer: TagCandidatesLogger,
): TagCeiling | undefined {
  const ceiling = normalizeTagCeiling(container.tagCeiling);
  if (ceiling === 'invalid') {
    logContainer.warn(
      `Invalid tag ceiling "${container.tagCeiling}", ignoring it (use "major" or "minor")`,
    );
    return undefined;
  }
  return ceiling;
}

function resolveUpgradeStops(
  container: Container,
  logContainer: TagCandidatesLogger,
): UpgradeStop[] {
  const { stops, invalid } = parseUpgradeStops(container.tagStops);
  if (invalid.length > 0) {
    logContainer.warn(
      `Ignoring invalid dd.tag.stops entries ${invalid.map((entry) => `"${entry}"`).join(', ')} (use dotted versions such as "27,28" or "13.8.8")`,
    );
  }
  return stops;
}

/**
 * Resolve the running-version constraints: the ceiling (dd.tag.ceiling) and the
 * next required upgrade stop (dd.tag.stops). An invalid value warns and is
 * ignored; a running tag that is not semver (or has too few segments for the
 * ceiling) leaves the ceiling unable to apply, which is logged once at debug.
 */
function getCeilingState(
  container: Container,
  logContainer: TagCandidatesLogger,
): CeilingState | undefined {
  const ceiling = resolveCeiling(container, logContainer);
  const stops = resolveUpgradeStops(container, logContainer);
  if (ceiling === undefined && stops.length === 0) {
    return undefined;
  }
  const running = getRunningVersion(
    transformTag(container.transformTags, container.image.tag.value),
  );
  if (!running) {
    logCeilingIgnoredOnce(container, logContainer);
    return undefined;
  }
  const applicableCeiling = ceiling && canApplyCeiling(ceiling, running) ? ceiling : undefined;
  if (ceiling && !applicableCeiling) {
    logCeilingIgnoredOnce(container, logContainer);
  }
  const stop = getActiveUpgradeStop(stops, running);
  if (!applicableCeiling && !stop) {
    return undefined;
  }
  return { ceiling: applicableCeiling, running, stop };
}

interface SemverCandidateFilterContext {
  transformTags: string | undefined;
  currentPrefix: string;
  currentTransformedTag: string;
  referenceShape: NumericTagShape | null;
  referenceGroups: number | undefined;
  tagFamilyPolicy: TagFamilyPolicy;
  applyPrefixFilter: boolean;
  allowIncludeFilterRecovery: boolean;
  // #501: only true for the computePinGateInsight() call chain — never for
  // the actionable candidate path.
  allowPrereleaseToGA: boolean;
  ceilingState: CeilingState | undefined;
}

function shouldIncludeSemverCandidate(
  tag: string,
  context: SemverCandidateFilterContext,
  stats: SemverCandidateFilterStats,
): boolean {
  if (context.applyPrefixFilter && !hasExpectedPrefix(tag, context.currentPrefix)) {
    return false;
  }
  stats.afterPrefix += 1;

  const transformedTag = transformTag(context.transformTags, tag);
  if (parseSemver(transformedTag) === null) {
    return false;
  }
  const { ceilingState } = context;
  if (
    ceilingState?.ceiling &&
    !isWithinCeiling(ceilingState.ceiling, ceilingState.running, transformedTag)
  ) {
    return false;
  }
  if (ceilingState?.stop && !isWithinUpgradeStop(ceilingState.stop, transformedTag)) {
    return false;
  }
  stats.afterSemver += 1;

  const familyMatch = isSemverFamilyMatch(
    transformedTag,
    context.referenceShape,
    context.referenceGroups,
    context.tagFamilyPolicy,
    context.allowPrereleaseToGA,
  );
  const greaterThanCurrent = isGreaterCandidateTag(
    transformedTag,
    context.currentTransformedTag,
    context.allowIncludeFilterRecovery,
  );

  if (!familyMatch) {
    trackCrossFamilyGreaterDrop(stats, greaterThanCurrent);
    return false;
  }
  stats.afterFamily += 1;

  if (!greaterThanCurrent) {
    return false;
  }
  stats.afterGreater += 1;

  return true;
}

function filterSemverCandidatesOnePass(
  tags: string[],
  container: Container,
  tagFamilyPolicy: TagFamilyPolicy,
  applyPrefixFilter: boolean,
  allowIncludeFilterRecovery: boolean,
  allowPrereleaseToGA: boolean,
  ceilingState: CeilingState | undefined = undefined,
): { filteredTags: string[]; currentPrefix: string; stats: SemverCandidateFilterStats } {
  const currentTag = container.image.tag.value;
  const currentPrefix = getCurrentPrefix(currentTag);
  const currentTransformedTag = transformTag(container.transformTags, currentTag);
  const referenceShape = getNumericTagShapeFromTransformedTag(currentTransformedTag);
  const referenceGroups = referenceShape?.numericSegments.length;
  const context: SemverCandidateFilterContext = {
    transformTags: container.transformTags,
    currentPrefix,
    currentTransformedTag,
    referenceShape,
    referenceGroups,
    tagFamilyPolicy,
    applyPrefixFilter,
    allowIncludeFilterRecovery,
    allowPrereleaseToGA,
    ceilingState,
  };

  const stats: SemverCandidateFilterStats = {
    input: tags.length,
    afterPrefix: 0,
    afterSemver: 0,
    afterFamily: 0,
    afterGreater: 0,
    output: 0,
    crossFamilyGreaterDropped: 0,
    prefixSkipped: !applyPrefixFilter,
  };

  const filteredTags = tags.filter((tag) => shouldIncludeSemverCandidate(tag, context, stats));

  stats.output = filteredTags.length;
  return { filteredTags, currentPrefix, stats };
}

function logSemverCandidateFilterStats(
  logContainer: TagCandidatesLogger,
  tagFamilyPolicy: TagFamilyPolicy,
  stats: SemverCandidateFilterStats,
): void {
  if (typeof logContainer?.debug !== 'function') {
    return;
  }

  const prefixDropped = stats.prefixSkipped ? 0 : stats.input - stats.afterPrefix;
  const semverDropped = stats.afterPrefix - stats.afterSemver;
  const familyDropped = stats.afterSemver - stats.afterFamily;
  const greaterDropped = stats.afterFamily - stats.afterGreater;
  const prefixCounter = stats.prefixSkipped ? 'skipped' : `${stats.afterPrefix}`;

  logContainer.debug(
    `Tag candidate filter counters (${tagFamilyPolicy}): input=${stats.input}, prefix=${prefixCounter}, semver=${stats.afterSemver}, family=${stats.afterFamily}, greater=${stats.afterGreater}, output=${stats.output}; dropped(prefix=${prefixDropped}, semver=${semverDropped}, family=${familyDropped}, greater=${greaterDropped})`,
  );
}

/**
 * Filter tags to only those with the same number of numeric segments
 * and inferred family as the current tag.
 */
export function filterBySegmentCount(tags: string[], container: Container): string[] {
  const referenceShape = getNumericTagShape(container.image.tag.value, container.transformTags);
  if (!referenceShape) {
    return tags;
  }

  const referenceGroups = referenceShape.numericSegments.length;

  return tags.filter((tag) => {
    const candidateShape = getNumericTagShape(tag, container.transformTags);
    if (!candidateShape || candidateShape.numericSegments.length !== referenceGroups) {
      return false;
    }

    return isStrictFamilyMatch(referenceShape, candidateShape);
  });
}

/**
 * #921: strip leading zeros from a digit run, matching the value
 * Number.parseInt(run, 10) would have produced (e.g. "007" -> "7"; "000" ->
 * "0"), but as a string so no precision is lost for runs longer than
 * Number.MAX_SAFE_INTEGER can represent exactly.
 */
function normalizeDigitRun(run: string): string {
  const stripped = run.replace(/^0+/, '');
  return stripped === '' ? '0' : stripped;
}

/**
 * #921: compare two digit-run strings numerically without ever converting
 * either to a Number, so runs of arbitrary length compare exactly. Above
 * Number.MAX_SAFE_INTEGER, distinct digit strings can round to the same
 * double (e.g. "9007199254740993" and "9007199254740992" both parse to
 * 9007199254740992), which silently turned a genuinely higher tag into a
 * tie. After stripping leading zeros, two non-negative integers compare
 * correctly by comparing string length first (a longer digit string is
 * always the larger value) and only falling back to a lexical compare when
 * the lengths match, which is exact for equal-length digit strings. Returns
 * the same descending-sort "b minus a" convention as
 * compareNumericSegmentsDescending/compareNumericTuplesDescending below
 * (negative when `a` is numerically greater, positive when `b` is greater,
 * 0 on an exact tie — including a leading-zero pair like "007" and "7").
 */
function compareDigitRunsDescending(a: string, b: string): number {
  const normalizedA = normalizeDigitRun(a);
  const normalizedB = normalizeDigitRun(b);
  if (normalizedA.length !== normalizedB.length) {
    return normalizedB.length - normalizedA.length;
  }
  if (normalizedA === normalizedB) {
    return 0;
  }
  return normalizedA < normalizedB ? 1 : -1;
}

/**
 * Compare two numeric-tag shapes by their numeric segments only (descending),
 * matching semver major/minor/patch precedence but ignoring the suffix.
 * Missing trailing segments are treated as 0. Returns 0 when all segments tie.
 */
function compareNumericSegmentsDescending(a: NumericTagShape, b: NumericTagShape): number {
  const segmentCount = Math.max(a.numericSegments.length, b.numericSegments.length);
  for (let i = 0; i < segmentCount; i += 1) {
    const aSegment = a.numericSegments[i] ?? '0';
    const bSegment = b.numericSegments[i] ?? '0';
    const comparison = compareDigitRunsDescending(aSegment, bSegment);
    if (comparison !== 0) {
      return comparison;
    }
  }
  return 0;
}

/**
 * #498: when numeric segments tie, prefer the candidate whose suffix template
 * exactly matches the reference's over one that is merely suffix-compatible.
 * Without this, semver treats the suffix as a prerelease field, so a bare tag
 * or a differently-precise variant (e.g. "-alpine3.21") can outrank the exact
 * match (e.g. "-alpine") at the same numeric version.
 */
function compareExactSuffixMatch(
  a: NumericTagShape,
  b: NumericTagShape,
  referenceSuffixTemplate: string | undefined,
): number {
  if (referenceSuffixTemplate === undefined) {
    return 0;
  }
  const aExact = normalizeSuffixTemplate(a.suffix) === referenceSuffixTemplate;
  const bExact = normalizeSuffixTemplate(b.suffix) === referenceSuffixTemplate;
  if (aExact === bExact) {
    return 0;
  }
  return aExact ? -1 : 1;
}

/**
 * #918: the numeric runs embedded in a suffix, in order (e.g. "-ls101" ->
 * ["101"]; "b3.dev101-ls250" -> ["3", "101", "250"]). Kept as raw digit
 * strings (#921) rather than parsed to Number, so a run longer than
 * Number.MAX_SAFE_INTEGER can still be compared exactly — see
 * compareDigitRunsDescending.
 */
function getSuffixDigitRuns(suffix: string): string[] {
  return suffix.match(/\d+/g) ?? [];
}

/**
 * #918: compare two digit-run tuples element-by-element, most-significant
 * first, using the same descending-sort "b minus a" convention as
 * compareNumericSegmentsDescending above (negative when `a` is numerically
 * greater). Its sole caller (compareSuffixCounters) only ever passes
 * equal-length tuples: two suffixes whose normalized templates match are
 * guaranteed to have the same count of digit runs, one '#' per run.
 */
function compareNumericTuplesDescending(a: string[], b: string[]): number {
  for (let i = 0; i < a.length; i += 1) {
    const comparison = compareDigitRunsDescending(a[i], b[i]);
    if (comparison !== 0) {
      return comparison;
    }
  }
  return 0;
}

/**
 * #918: compare two shapes' suffixes by their own embedded numeric counters
 * (e.g. "-ls101" vs "-ls99", or "b3.dev101-ls250" vs "b3.dev99-ls235").
 * LinuxServer.io-style images bump such a counter on every rebuild; generic
 * semver treats the whole suffix as a single alphanumeric prerelease
 * identifier and compares it lexically (ASCII), so "ls101" < "ls99" — the
 * digit '1' sorts below '9' at the first differing character even though
 * 101 > 99. Comparing the digit runs numerically instead fixes that, but is
 * only safe when both suffixes reduce to the exact same digit-free
 * template: a differently-precise suffix (e.g. "-alpine" vs "-alpine3.21")
 * has no positional correspondence between its digit runs, so this returns
 * null rather than guessing.
 */
function compareSuffixCounters(a: NumericTagShape, b: NumericTagShape): number | null {
  if (normalizeSuffixTemplate(a.suffix) !== normalizeSuffixTemplate(b.suffix)) {
    return null;
  }
  return compareNumericTuplesDescending(getSuffixDigitRuns(a.suffix), getSuffixDigitRuns(b.suffix));
}

/**
 * #918: safe, numeric-counter-aware comparison between two same-shaped tags,
 * used as the primary "is candidate greater than reference" check (see
 * isGreaterCandidateTag) instead of trusting generic semver/coerce parsing,
 * which was never designed for either shape it fixes here: a trailing
 * numeric counter inside an otherwise-identical suffix (see
 * compareSuffixCounters), and a 4+ component version core (e.g.
 * "4.0.19.2979-ls322"), which falls outside semver entirely and gets
 * mangled asymmetrically by the semver library's loose-mode cleanup versus
 * its own coerce() fallback — comparing the raw numeric segments here
 * sidesteps that corruption altogether.
 *
 * Returns the same descending-sort "b minus a" convention as
 * compareNumericSegmentsDescending (negative when `a` is greater, positive
 * when `b` is greater, 0 on an exact tie), or null when neither shape is
 * derivable, or the version-core ties and the suffixes don't share an exact
 * template: no safe total ordering exists via this method, and callers must
 * fall back rather than guess.
 */
function compareByNumericShape(
  a: NumericTagShape | null,
  b: NumericTagShape | null,
): number | null {
  if (!a || !b) {
    return null;
  }
  const coreComparison = compareNumericSegmentsDescending(a, b);
  if (coreComparison !== 0) {
    return coreComparison;
  }
  return compareSuffixCounters(a, b);
}

/**
 * Sort tags by semver in descending order (mutates the array).
 * Pre-computes transformed tags to avoid recompiling the transform formula
 * on every comparator call (O(n log n) calls for an n-element array).
 * Ties on numeric segments are broken in favor of the candidate whose suffix
 * template exactly matches referenceTag's (#498) — when referenceTag has no
 * derivable numeric shape (e.g. a rolling alias), the tie-break is skipped.
 */
function sortSemverDescending(
  tags: string[],
  transformTags: string | undefined,
  referenceTag: string,
): void {
  const referenceShape = getNumericTagShapeFromTransformedTag(
    transformTag(transformTags, referenceTag),
  );
  const referenceSuffixTemplate = referenceShape
    ? normalizeSuffixTemplate(referenceShape.suffix)
    : undefined;

  const transformed = tags.map((tag) => {
    const transformedTag = transformTag(transformTags, tag);
    return {
      tag,
      transformed: transformedTag,
      shape: getNumericTagShapeFromTransformedTag(transformedTag),
    };
  });
  transformed.sort((a, b) => {
    if (a.shape && b.shape) {
      const numericComparison = compareNumericSegmentsDescending(a.shape, b.shape);
      if (numericComparison !== 0) {
        return numericComparison;
      }
      const suffixComparison = compareExactSuffixMatch(a.shape, b.shape, referenceSuffixTemplate);
      if (suffixComparison !== 0) {
        return suffixComparison;
      }
      // #918: numeric segments tie and neither candidate's suffix template
      // (or both) matches the reference's exactly — if the two candidates'
      // own suffix templates match each other exactly, rank them by their
      // embedded numeric counters (e.g. "-ls105" above "-ls99") instead of
      // falling through to semver's lexical prerelease comparison below.
      const counterComparison = compareSuffixCounters(a.shape, b.shape);
      if (counterComparison !== null && counterComparison !== 0) {
        return counterComparison;
      }
    }
    if (isGreaterSemver(b.transformed, a.transformed)) {
      return 1;
    }
    // Semver-equal tags tie. Returning -1 here as well made the comparator
    // inconsistent (a < b and b < a), so their order depended on the sort.
    return isGreaterOrEqualSemver(b.transformed, a.transformed) ? 0 : -1;
  });
  for (let i = 0; i < tags.length; i += 1) {
    tags[i] = transformed[i].tag;
  }
}

/**
 * #498: classify a pin-gate insight's version bump as major/minor/patch.
 * diffSemver() treats a shared suffix as a semver prerelease field, so a
 * cross-major bump between two same-suffix tags reports as "premajor" (not
 * "major") — fold the pre-* variants into their release counterpart. Any
 * other outcome (e.g. a pure suffix/variant change with no numeric bump)
 * collapses to "patch", the least severe of the three reported kinds.
 */
function toPinInfoKind(
  currentTransformedTag: string,
  candidateTransformedTag: string,
): TagInsight['kind'] {
  const semverDiffResult = diffSemver(currentTransformedTag, candidateTransformedTag);
  switch (semverDiffResult) {
    case 'major':
    case 'premajor':
      return 'major';
    case 'minor':
    case 'preminor':
      return 'minor';
    default:
      return 'patch';
  }
}

/**
 * #498 (nit): true when a same-numeric-core candidate represents a genuine
 * version step rather than the same version described with a more precise
 * suffix. Two cases count as genuine: the suffix template is unchanged and
 * only its digit qualifier moved (e.g. "-rc.1" -> "-rc.2"), or the reference
 * suffix is a conventional prerelease identifier and the candidate is its
 * bare GA release (e.g. "-rc.1" -> ""). Anything else at the same core
 * version — most notably a suffix template growing more precise, e.g.
 * "-alpine" -> "-alpine3.21" — describes the same version, not a newer one.
 */
function isMeaningfulSameCoreCandidate(
  currentShape: NumericTagShape,
  candidateShape: NumericTagShape,
): boolean {
  if (candidateShape.suffix === '' && isPrereleaseSuffix(currentShape.suffix)) {
    return true;
  }
  return (
    normalizeSuffixTemplate(currentShape.suffix) === normalizeSuffixTemplate(candidateShape.suffix)
  );
}

/**
 * #498 (nit): drop pin-gate candidates that only grow the current tag's
 * suffix precision at the same numeric core version (see
 * isMeaningfulSameCoreCandidate above) — those describe the same version,
 * not an update, and must never be reported as an insight.
 */
function filterMeaningfulInsightCandidates(
  candidates: string[],
  container: Container,
  currentShape: NumericTagShape | null,
): string[] {
  if (!currentShape) {
    return candidates;
  }
  return candidates.filter((candidateTag) => {
    const candidateTransformedTag = transformTag(container.transformTags, candidateTag);
    const candidateShape = getNumericTagShapeFromTransformedTag(candidateTransformedTag);
    // #498: defensive only. A candidate only reaches this array by surviving
    // isSemverFamilyMatch, which (whenever currentShape here is non-null,
    // i.e. its own reference-shape computation was non-null) requires that
    // same candidate to have produced a non-null shape there too — computed
    // from the exact same (container.transformTags, candidateTag) inputs.
    /* v8 ignore next 3 -- unreachable given the invariant above; kept for type-safety and defense-in-depth */
    if (!candidateShape) {
      return true;
    }
    if (compareNumericSegmentsDescending(currentShape, candidateShape) !== 0) {
      return true;
    }
    return isMeaningfulSameCoreCandidate(currentShape, candidateShape);
  });
}

/**
 * #498: compute the informational "what's newer" insight for a container
 * caught by the pin gate (specific-precision, unlabeled, non-loose). Reuses
 * the same one-pass semver-family filter as the actionable path, but always
 * under strict-style family matching — the pin gate is only ever entered
 * when the container's own policy is already non-loose, so this mirrors that
 * policy rather than overriding it. Cross-MAJOR jumps are allowed (that is
 * the entire point of the informational channel); crossing a suffix/variant
 * boundary is not.
 *
 * #501: this is the *only* call site that passes allowPrereleaseToGA=true —
 * a prerelease-pinned reference (e.g. "1.5.2-rc.1") sees its own bare GA
 * release ("1.5.2") here, for information only. The actionable path never
 * sets this flag, so the same widening cannot make a bare GA release an
 * actionable update candidate.
 */
function computePinGateInsight(
  container: Container,
  filteredTags: string[],
  ceilingState: CeilingState | undefined,
): TagInsight | undefined {
  const { filteredTags: insightCandidates } = filterSemverCandidatesOnePass(
    filteredTags,
    container,
    'strict',
    true,
    false,
    true,
    ceilingState,
  );

  if (insightCandidates.length === 0) {
    return undefined;
  }

  const currentTransformedTag = transformTag(container.transformTags, container.image.tag.value);
  const currentShape = getNumericTagShapeFromTransformedTag(currentTransformedTag);

  const meaningfulCandidates = filterMeaningfulInsightCandidates(
    insightCandidates,
    container,
    currentShape,
  );

  if (meaningfulCandidates.length === 0) {
    return undefined;
  }

  sortSemverDescending(meaningfulCandidates, container.transformTags, container.image.tag.value);

  const winningTag = meaningfulCandidates[0];
  const winningTransformedTag = transformTag(container.transformTags, winningTag);

  return {
    tag: winningTag,
    kind: toPinInfoKind(currentTransformedTag, winningTransformedTag),
  };
}

/**
 * #498: the pin gate's digest-disabled noUpdateReason must never contradict a
 * rendered updateInsight badge. When digest watching is off and no insight
 * will be shown either (opt-out via tag.pin.info=false, or no newer
 * same-family tag exists), no update detection of any kind is running — the
 * original, stronger wording. But when an insight *will* still be shown,
 * only actionable update detection (anything that could fire a trigger) is
 * off; the newer-tag badge is still real and still worth surfacing.
 */
function getPinGateDigestDisabledNoUpdateReason(
  currentTagValue: string,
  hasInsight: boolean,
): string {
  const remedy =
    'Remove the digest-watch override (dd.watch.digest=false label or imgset watch.digest=false) to detect same-tag rebuilds, or set dd.tag.family=loose or add a dd.tag.include filter to allow semver version climbing.';
  if (hasInsight) {
    return `Pinned tag "${currentTagValue}": digest watching is disabled for this container, so no actionable update detection is running (a newer same-family tag is still shown for information). ${remedy}`;
  }
  return `Pinned tag "${currentTagValue}": digest watching is disabled for this container, so no update detection is running. ${remedy}`;
}

/**
 * Filter candidate tags (based on tag name).
 * @param container
 * @param tags
 * @param logContainer
 * @param computeInsight when true (default), also compute the pin-gate
 *   informational insight (#498). Watchers can opt out via tag.pin.info=false.
 * @returns {*}
 */
export function getTagCandidates(
  container: Container,
  tags: string[],
  logContainer: TagCandidatesLogger,
  computeInsight = true,
): TagCandidatesResult {
  const {
    filteredTags: includedTags,
    allowIncludeFilterRecovery,
    filterError,
  } = applyIncludeExcludeFilters(container, tags, logContainer);
  if (filterError) {
    return { tags: [], error: filterError };
  }
  // Rejected major/minor lines never compete, so the next eligible tag is the one offered.
  const baseTags = filterLineSkippedTags(
    includedTags,
    container.updatePolicy?.skipTags,
    container.transformTags,
  );

  const ceilingState = getCeilingState(container, logContainer);

  if (!container.image.tag.semver && !container.includeTags) {
    return { tags: [] };
  }

  if (!container.image.tag.semver) {
    // Non-semver tag with includeTags filter: advise best semver tag
    logContainer.warn(
      `Current tag "${container.image.tag.value}" is not semver but includeTags filter "${container.includeTags}" is set. Advising best semver tag from filtered candidates.`,
    );
    const versionTagSources: VersionTagSource[] = baseTags.map((tag) => ({
      tag,
      versionTag: transformTag(container.transformTags, tag),
    }));
    // #859: never let a bare integer build-number tag ("168") outrank a real
    // dotted release ("1.43.3") — shares its partition rule with
    // tag/suggest.ts's suggested-tag badge (see selectVersionPopulation) so
    // the two paths cannot drift. Eligibility here stays permissive (any tag
    // that parses as semver, prereleases included) to preserve this
    // fallback's existing best-effort behavior; only the bare-integer-vs-real
    // partition is shared.
    const semverTags = selectVersionPopulation(
      versionTagSources,
      (source) => parseSemver(source.versionTag) !== null,
    ).map((source) => source.tag);
    sortSemverDescending(semverTags, container.transformTags, container.image.tag.value);
    return { tags: semverTags };
  }

  // Semver image -> find higher semver tag
  let filteredTags = baseTags;
  const tagFamilyPolicy = getTagFamilyPolicy(container, logContainer);

  if (
    container.image.tag.tagPrecision === 'floating' &&
    tagFamilyPolicy === 'strict' &&
    !isLocalBaseLookup(container)
  ) {
    const digestWatchEnabled = Boolean(container.image.digest?.watch);
    const noUpdateReason = digestWatchEnabled
      ? `Floating tag alias "${container.image.tag.value}" is compared by digest in strict tag-family mode. Set dd.tag.family=loose to allow cross-tag semver updates.`
      : `Floating tag alias "${container.image.tag.value}": digest watching is disabled for this container, so no update detection is running. Remove the digest-watch override (dd.watch.digest=false label or imgset watch.digest=false) to detect same-tag rebuilds, or set dd.tag.family=loose to allow cross-tag semver updates.`;
    if (typeof logContainer?.debug === 'function') {
      logContainer.debug(noUpdateReason);
    }
    return {
      tags: [],
      noUpdateReason: digestWatchEnabled ? undefined : noUpdateReason,
    };
  }

  // A 'specific' (fully-pinned) tag is digest-only by default.
  // Opt out with dd.tag.include filter OR dd.tag.family=loose.
  // Shares its entry condition with the model's `tagPinGated` field via
  // isPinGateGoverned() so the UI pin glyph and this gate cannot drift.
  if (isPinGateGoverned(container)) {
    const digestWatchEnabled = Boolean(container.image.digest?.watch);
    const insight = computeInsight
      ? computePinGateInsight(container, filteredTags, ceilingState)
      : undefined;
    const noUpdateReason = digestWatchEnabled
      ? `Pinned tag "${container.image.tag.value}" is compared by digest only. Set dd.tag.family=loose or add a dd.tag.include filter to allow semver version climbing.`
      : getPinGateDigestDisabledNoUpdateReason(container.image.tag.value, Boolean(insight));
    if (typeof logContainer?.debug === 'function') {
      logContainer.debug(noUpdateReason);
    }
    return {
      tags: [],
      noUpdateReason: digestWatchEnabled ? undefined : noUpdateReason,
      insight,
    };
  }

  if (filteredTags.length === 0) {
    logContainer.warn('No tags found after filtering; check you regex filters');
  }

  const {
    filteredTags: semverTagCandidates,
    currentPrefix,
    stats,
  } = filterSemverCandidatesOnePass(
    filteredTags,
    container,
    tagFamilyPolicy,
    !container.includeTags,
    allowIncludeFilterRecovery,
    false,
    ceilingState,
  );
  filteredTags = semverTagCandidates;

  if (allowIncludeFilterRecovery && filteredTags.length === 0) {
    logContainer.warn(
      `Current tag "${container.image.tag.value}" is outside dd.tag.include "${container.includeTags}" and no newer tag matching it was found.`,
    );
  }

  if (!container.includeTags && stats.afterPrefix === 0) {
    logContainer.warn(getPrefixFilterWarning(currentPrefix));
  }

  let noUpdateReason: string | undefined;
  if (tagFamilyPolicy === 'strict') {
    if (stats.afterSemver > 0 && stats.afterFamily === 0) {
      logContainer.warn(
        `No tags found in the same inferred family as "${container.image.tag.value}". Set dd.tag.family=loose to allow cross-family semver updates.`,
      );
    } else if (stats.crossFamilyGreaterDropped > 0 && stats.output === 0) {
      noUpdateReason = `Strict tag-family policy filtered out ${stats.crossFamilyGreaterDropped} higher semver tag(s) outside the inferred family of "${container.image.tag.value}". Set dd.tag.family=loose to restore cross-family update behavior.`;
      logContainer.warn(noUpdateReason);
    }
  }

  logSemverCandidateFilterStats(logContainer, tagFamilyPolicy, stats);

  sortSemverDescending(filteredTags, container.transformTags, container.image.tag.value);
  return { tags: filteredTags, noUpdateReason };
}
