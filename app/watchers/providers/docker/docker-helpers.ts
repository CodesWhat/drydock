import log from '../../../log/index.js';
import {
  type Container,
  type ContainerImage,
  getComposeProjectService,
} from '../../../model/container.js';
import { isDockerHostSegment } from '../../../registries/registry-binding.js';
import { parse as parseSemver, transform as transformTag } from '../../../tag/index.js';
import type { TagPrecision } from '../../../tag/precision.js';
import { LruCache } from '../../../util/lru-cache.js';
import parse from '../../../util/parse-image-name.js';

export interface ResolvedImgset {
  name: string;
  includeTags?: string;
  excludeTags?: string;
  transformTags?: string;
  tagFamily?: string;
  tagPinInfo?: boolean;
  tagCeiling?: string;
  tagStops?: string;
  linkTemplate?: string;
  displayName?: string;
  displayIcon?: string;
  triggerInclude?: string;
  triggerExclude?: string;
  registryLookupImage?: string;
  registryLookupUrl?: string;
  watchDigest?: string;
  inspectTagPath?: string;
}

type UnknownRecord = Record<string, unknown>;

const RECREATED_ALIAS_PATTERN = /^([a-f0-9]{12})_(.+)$/i;

interface ContainerWithNames {
  Id?: unknown;
  Names?: string[];
}

interface ParsedImageLike {
  path?: string;
  domain?: string;
}

interface DigestWatchContext {
  parsedImage: ParsedImageLike;
  isSemver: boolean;
  tagPrecision: TagPrecision;
  currentTag?: string;
  summaryImageReference?: string;
}

interface ImageWithRepoDigests {
  RepoDigests?: string[];
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null;
}

export function buildFallbackContainerReport(container: Container, message: string) {
  const containerWithError = {
    ...container,
  };
  delete containerWithError.result;
  containerWithError.error = {
    message,
  };
  containerWithError.updateAvailable = false;
  if (!containerWithError.updateKind) {
    containerWithError.updateKind = { kind: 'unknown' };
  }
  return {
    container: containerWithError,
    changed: false,
  };
}

export function getRecreateOptions(previous: Container, next: Container) {
  // A Docker name can move between watcher topics or Compose services.
  const before = getComposeProjectService(previous);
  const after = getComposeProjectService(next);
  const sameTopic =
    (previous.watcher || '') === (next.watcher || '') &&
    before?.project === after?.project &&
    before?.service === after?.service;
  return sameTopic ? { replacementExpected: true } : { retainLifecycle: true };
}

/**
 * Get old containers to prune.
 * @param newContainers
 * @param containersFromTheStore
 * @returns {*[]|*}
 */
export function getOldContainers(newContainers: Container[], containersFromTheStore: Container[]) {
  if (!containersFromTheStore || !newContainers) {
    return [];
  }
  const newContainerIds = new Set(newContainers.map((container) => container.id));
  return containersFromTheStore.filter(
    (containerFromStore) => !newContainerIds.has(containerFromStore.id),
  );
}

/**
 * True only when a failed inspect says the container is gone. Any other failure leaves the
 * question open.
 */
export function isMissingContainerError(error: unknown): boolean {
  const { statusCode, message } = (error ?? {}) as { statusCode?: unknown; message?: unknown };
  if (statusCode !== undefined) {
    return statusCode === 404;
  }
  return /no such container/i.test(String(message));
}

/**
 * True when the same Docker API call may well succeed if repeated: no HTTP answer, a 408, a
 * 429 or a server error. A Swarm worker's "not a swarm manager" 503, a 501 and a proxy's 403
 * are settled answers that would repeat on every scan.
 */
export function isTransientDockerApiError(error: unknown): boolean {
  const { statusCode, message } = (error ?? {}) as { statusCode?: unknown; message?: unknown };
  if (typeof statusCode !== 'number') {
    return true;
  }
  if (statusCode === 408 || statusCode === 429) {
    return true;
  }
  return statusCode >= 500 && statusCode !== 501 && !/not a swarm manager/i.test(String(message));
}

/**
 * Store container ids to treat as "still in watch scope" when pruning (#869).
 * An id is affirmatively OUT of scope only when it was actually present in
 * this cycle's raw Docker list (`rawListedContainers`) but filtered out by
 * the dd.watch / watchbydefault check (absent from `filteredContainers`) —
 * that's a real "no longer watched" signal. An id absent from the raw list
 * entirely can't be evaluated against the label filter this cycle at all:
 * with WATCHALL=false (the default), a merely-stopped container is never
 * returned by Docker's list API in the first place (see the
 * WATCHALL/WATCHBYDEFAULT matrix in
 * content/docs/current/configuration/watchers/index.mdx), yet its store
 * record must still be kept (status updated) rather than deleted so the UI
 * keeps showing a start button. Treating "absent from the raw list" as
 * "still in scope" preserves that existing behavior while still catching a
 * container that's running but has fallen out of scope via labels.
 */
export function getStillInWatchScopeContainerIds(
  rawListedContainers: { Id?: unknown }[],
  filteredContainers: { Id?: unknown }[],
  containersFromTheStore: Container[],
): Set<string> {
  const toIdSet = (containers: { Id?: unknown }[]) =>
    new Set(
      containers
        .map((container) => container.Id)
        .filter((id): id is string => typeof id === 'string' && id !== ''),
    );
  const rawListedContainerIds = toIdSet(rawListedContainers);
  const filteredContainerIds = toIdSet(filteredContainers);
  return new Set(
    containersFromTheStore
      .filter(
        (container) =>
          typeof container.id === 'string' &&
          (filteredContainerIds.has(container.id) || !rawListedContainerIds.has(container.id)),
      )
      .map((container) => container.id),
  );
}

/**
 * Extract the raw first name from a Docker container summary, stripping only
 * the leading slash. Does NOT canonicalize alias prefixes — used by alias
 * filtering which needs to detect the raw alias pattern.
 */
export function getRawContainerName(container: { Names?: string[] }): string {
  const names = container.Names;
  if (!names || names.length === 0) {
    return '';
  }
  const first = names[0];
  return typeof first === 'string' ? first.replace(/^\//, '') : '';
}

/**
 * Extract the canonical container name. Unconditionally strips Docker recreate
 * alias prefixes (e.g. `8bf70beac570_termix` → `termix`) when the name matches
 * the `^[a-f0-9]{12}_.+` pattern.
 *
 * Previous versions only stripped when the hex prefix matched the container ID,
 * but this failed in environments where the Docker API (via socket proxies like
 * linuxserver/socket-proxy) returned unexpected ID formats or timing. The
 * unconditional approach is safe because no legitimate container naming
 * convention uses a 12-character lowercase hex prefix followed by underscore.
 *
 * When Names contains both an alias and the canonical name during a rename,
 * prefers the non-alias entry.
 */
export function getContainerName(container: ContainerWithNames) {
  const names = container.Names;
  if (!names || names.length === 0) {
    return '';
  }

  // When Docker renames a container during recreate, Names may contain both
  // the transient alias ("/8bf70beac570_termix") and the canonical name ("/termix").
  // Prefer the first non-alias name.
  if (names.length > 1) {
    for (const raw of names) {
      if (typeof raw !== 'string') {
        continue;
      }
      const stripped = raw.replace(/^\//, '');
      if (!RECREATED_ALIAS_PATTERN.test(stripped)) {
        return stripped;
      }
    }
  }

  // Single name (or all names are aliases) — unconditionally strip alias prefix.
  const containerName = getRawContainerName(container);
  const aliasMatch = containerName.match(RECREATED_ALIAS_PATTERN);
  if (aliasMatch) {
    return aliasMatch[2];
  }

  return containerName;
}

/**
 * Strip a Docker recreate alias prefix from a container name unconditionally.
 * Used by the event-update path where Docker inspect returns a single Name
 * rather than a Names array.
 */
export function canonicalizeContainerName(name: string, _containerId?: string): string {
  const aliasMatch = name.match(RECREATED_ALIAS_PATTERN);
  if (aliasMatch) {
    return aliasMatch[2];
  }
  return name;
}

export function getContainerDisplayName(
  containerName: string,
  parsedImagePath: string,
  displayName?: string,
) {
  if (displayName && displayName.trim() !== '') {
    return displayName;
  }

  return containerName;
}

function normalizeConfigStringValue(value: unknown) {
  if (typeof value !== 'string') {
    return undefined;
  }
  const valueTrimmed = value.trim();
  return valueTrimmed === '' ? undefined : valueTrimmed;
}

function normalizeConfigBooleanValue(value: unknown) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const valueNormalized = value.trim().toLowerCase();
  if (valueNormalized === 'true') {
    return true;
  }
  if (valueNormalized === 'false') {
    return false;
  }
  return undefined;
}

function getNestedValue(value: unknown, path: string) {
  return path
    .split('.')
    .filter((item) => item !== '')
    .reduce<unknown>((nestedValue, item) => {
      if (!isRecord(nestedValue)) {
        return undefined;
      }
      return nestedValue[item];
    }, value);
}

export function getFirstConfigString(value: unknown, paths: string[]) {
  for (const path of paths) {
    const pathValue = normalizeConfigStringValue(getNestedValue(value, path));
    if (pathValue !== undefined) {
      return pathValue;
    }
  }
  return undefined;
}

export function getFirstConfigBoolean(value: unknown, paths: string[]) {
  for (const path of paths) {
    const pathValue = normalizeConfigBooleanValue(getNestedValue(value, path));
    if (pathValue !== undefined) {
      return pathValue;
    }
  }
  return undefined;
}

export function getContainerConfigBooleanValue(...values: unknown[]) {
  for (const value of values) {
    const valueNormalized = normalizeConfigBooleanValue(value);
    if (valueNormalized !== undefined) {
      return valueNormalized;
    }
  }
  return undefined;
}

export function getImageReferenceCandidates(path?: string, domain?: string) {
  const pathNormalized = normalizeConfigStringValue(path)?.toLowerCase();
  if (!pathNormalized) {
    return [];
  }
  const domainNormalized = normalizeConfigStringValue(domain)?.toLowerCase();
  const pathWithoutLibraryPrefix = pathNormalized.startsWith('library/')
    ? pathNormalized.substring('library/'.length)
    : pathNormalized;
  const candidates = new Set<string>([
    pathNormalized,
    pathWithoutLibraryPrefix,
    `docker.io/${pathNormalized}`,
    `docker.io/${pathWithoutLibraryPrefix}`,
    `registry-1.docker.io/${pathNormalized}`,
    `registry-1.docker.io/${pathWithoutLibraryPrefix}`,
  ]);
  if (domainNormalized) {
    candidates.add(`${domainNormalized}/${pathNormalized}`);
    candidates.add(`${domainNormalized}/${pathWithoutLibraryPrefix}`);
  }
  return Array.from(candidates).filter((candidate) => candidate !== '');
}

export function getImageReferenceCandidatesFromPattern(pattern: string) {
  const patternNormalized = normalizeConfigStringValue(pattern);
  if (!patternNormalized) {
    return [];
  }
  try {
    const parsedPattern = parse(patternNormalized.toLowerCase());
    if (!parsedPattern.path) {
      return [patternNormalized.toLowerCase()];
    }
    return getImageReferenceCandidates(parsedPattern.path, parsedPattern.domain);
  } catch (_error: unknown) {
    log.debug(`Invalid imgset image pattern "${patternNormalized}" - using normalized value`);
    return [patternNormalized.toLowerCase()];
  }
}

export function getImageReferenceCandidatesFromParsedImage(parsedImage: ParsedImageLike) {
  return getImageReferenceCandidates(parsedImage?.path, parsedImage?.domain);
}

export function getImgsetSpecificity(imagePattern: string, parsedImage: ParsedImageLike) {
  const patternCandidates = getImageReferenceCandidatesFromPattern(imagePattern);
  const imageCandidates = getImageReferenceCandidatesFromParsedImage(parsedImage);
  const imageCandidateSet = new Set(imageCandidates);

  const hasMatch = patternCandidates.some((patternCandidate) =>
    imageCandidateSet.has(patternCandidate),
  );
  if (!hasMatch) {
    return -1;
  }
  return patternCandidates.reduce(
    (maxSpecificity, patternCandidate) => Math.max(maxSpecificity, patternCandidate.length),
    0,
  );
}

export function getResolvedImgsetConfiguration(
  name: string,
  imgsetConfiguration: unknown,
): ResolvedImgset {
  return {
    name,
    includeTags: getFirstConfigString(imgsetConfiguration, [
      'tag.include',
      'includeTags',
      'include',
    ]),
    excludeTags: getFirstConfigString(imgsetConfiguration, [
      'tag.exclude',
      'excludeTags',
      'exclude',
    ]),
    transformTags: getFirstConfigString(imgsetConfiguration, [
      'tag.transform',
      'transformTags',
      'transform',
    ]),
    tagFamily: getFirstConfigString(imgsetConfiguration, ['tag.family']),
    tagPinInfo: getFirstConfigBoolean(imgsetConfiguration, ['tag.pin.info']),
    tagCeiling: getFirstConfigString(imgsetConfiguration, ['tag.ceiling']),
    tagStops: getFirstConfigString(imgsetConfiguration, ['tag.stops']),
    linkTemplate: getFirstConfigString(imgsetConfiguration, ['link.template', 'linkTemplate']),
    displayName: getFirstConfigString(imgsetConfiguration, ['display.name', 'displayName']),
    displayIcon: getFirstConfigString(imgsetConfiguration, ['display.icon', 'displayIcon']),
    triggerInclude: getFirstConfigString(imgsetConfiguration, [
      'trigger.include',
      'triggerInclude',
    ]),
    triggerExclude: getFirstConfigString(imgsetConfiguration, [
      'trigger.exclude',
      'triggerExclude',
    ]),
    registryLookupImage: getFirstConfigString(imgsetConfiguration, [
      'registry.lookup.image',
      'registryLookupImage',
      'lookupImage',
    ]),
    registryLookupUrl: getFirstConfigString(imgsetConfiguration, [
      'registry.lookup.url',
      'registryLookupUrl',
      'lookupUrl',
    ]),
    watchDigest: getFirstConfigString(imgsetConfiguration, ['watch.digest', 'watchDigest']),
    inspectTagPath: getFirstConfigString(imgsetConfiguration, [
      'inspect.tag.path',
      'inspectTagPath',
    ]),
  };
}

export function getContainerConfigValue(
  labelValue: string | undefined,
  imgsetValue: string | undefined,
) {
  return normalizeConfigStringValue(labelValue) || normalizeConfigStringValue(imgsetValue);
}

export function normalizeConfigNumberValue(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsedNumber = Number(value);
    if (Number.isFinite(parsedNumber)) {
      return parsedNumber;
    }
  }
  return undefined;
}

export function getFirstConfigNumber(value: unknown, paths: string[]) {
  for (const path of paths) {
    const pathValue = normalizeConfigNumberValue(getNestedValue(value, path));
    if (pathValue !== undefined) {
      return pathValue;
    }
  }
  return undefined;
}

/**
 * Return the ordered list of digest values from a Docker image's RepoDigests,
 * preferring entries whose repo component matches the container's own image
 * reference over entries pulled/retagged from a foreign repo (#669).
 *
 * A local Docker image object can carry multiple `repo@digest` entries for a
 * single Image ID with no ordering guarantee (pull/retag accumulation), so
 * blindly trusting index 0 can anchor digest-update detection to the wrong
 * manifest. `referenceCandidates` should be built via
 * `getImageReferenceCandidates`/`getImageReferenceCandidatesFromParsedImage`
 * so Docker Hub aliasing (`docker.io`/`registry-1.docker.io`/`library/`
 * prefix) is handled the same way as imgset matching.
 *
 * When one or more entries match a candidate, only the matching entries are
 * returned (in their original RepoDigests order). When none match — or no
 * candidates were supplied — every entry is returned, in original order, so
 * callers never regress to `undefined` just because identity was unknown or
 * unmatched. Only an empty/undefined RepoDigests list returns `undefined`.
 * @param containerImage
 * @param referenceCandidates
 * @returns {string[]|undefined} ordered digest values
 */
export function getOrderedRepoDigests(
  containerImage: ImageWithRepoDigests,
  referenceCandidates: string[] = [],
): string[] | undefined {
  const repoDigests = containerImage.RepoDigests;
  if (!repoDigests || repoDigests.length === 0) {
    return undefined;
  }

  const entries = repoDigests
    .map((fullDigest) => {
      const separatorIndex = fullDigest.indexOf('@');
      // Reject malformed entries with a missing separator or an empty
      // repo/digest component: an empty digest would pass the model's
      // `!== undefined` guards and compare as a phantom "change".
      if (separatorIndex <= 0 || separatorIndex === fullDigest.length - 1) {
        return undefined;
      }
      return {
        repo: fullDigest.substring(0, separatorIndex).toLowerCase(),
        digest: fullDigest.substring(separatorIndex + 1),
      };
    })
    .filter((entry): entry is { repo: string; digest: string } => entry !== undefined);

  if (entries.length === 0) {
    return undefined;
  }

  if (referenceCandidates.length > 0) {
    const candidateSet = new Set(referenceCandidates);
    const matchingDigests = entries
      .filter((entry) => candidateSet.has(entry.repo))
      .map((entry) => entry.digest);
    if (matchingDigests.length > 0) {
      return matchingDigests;
    }
  }

  return entries.map((entry) => entry.digest);
}

/**
 * Get image repo digest (first candidate from `getOrderedRepoDigests`).
 * Kept for callers with no container identity to match against.
 * @param containerImage
 * @returns {*} digest
 */
export function getRepoDigest(containerImage: ImageWithRepoDigests) {
  return getOrderedRepoDigests(containerImage)?.[0];
}

/**
 * Resolve a value in a Docker inspect payload from a slash-separated path.
 * Example: Config/Labels/org.opencontainers.image.version
 */
export function getInspectValueByPath(containerInspect: unknown, path: string) {
  if (!path) {
    return undefined;
  }
  const pathSegments = path.split('/').filter((segment) => segment !== '');
  return pathSegments.reduce<unknown>((value, key) => {
    if (value === undefined || value === null) {
      return undefined;
    }
    return (value as UnknownRecord)[key];
  }, containerInspect);
}

/**
 * Try to derive a semver tag from a Docker inspect path.
 */
export function getSemverTagFromInspectPath(
  containerInspect: unknown,
  inspectPath: string,
  transformTags: string,
) {
  const inspectValue = getInspectValueByPath(containerInspect, inspectPath);
  if (inspectValue === undefined || inspectValue === null) {
    return undefined;
  }
  const tagValue = `${inspectValue}`.trim();
  if (tagValue === '') {
    return undefined;
  }
  const parsedTag = parseSemver(transformTag(transformTags, tagValue));
  return parsedTag?.version;
}

function isDockerHubDomain(domain?: string) {
  if (!domain || domain === '') {
    return true;
  }
  if (domain === 'docker.io') {
    return true;
  }
  return domain.endsWith('.docker.io');
}

function hasMeaningfulDigestComparisonTag(currentTag?: string) {
  return typeof currentTag === 'string' && currentTag !== '' && currentTag !== 'unknown';
}

function shouldWatchDigestForUnlabeledImage(context: DigestWatchContext) {
  const { currentTag } = context;

  // Floating tags (v3, 1, 1.4, latest, stable) AND fully-pinned specific tags
  // (1.4.5, v1.13.3) both compare by digest by default so a rebuilt image
  // republished under the same tag is detected. Cross-version climbing for
  // pinned tags stays opt-in via dd.tag.include / dd.tag.family=loose (see
  // the specific-tag pin gate in tag-candidates.ts).
  //
  // This also covers digest-pinned refs (`sha256:...` tags) and runtimes that
  // expose a digest-backed summary reference while inspect still recovers a
  // floating tag such as `:latest`: both carry a meaningful current tag.
  return hasMeaningfulDigestComparisonTag(currentTag);
}

/**
 * Return true if container digest must be watched.
 * @param {string} watchDigestLabelValue - the value of dd.watch.digest label
 * @param {object} parsedImage - object containing at least `domain` property
 * @param {boolean} isSemver - true if the current image tag is a semver tag
 * @param {TagPrecision} tagPrecision - whether the tag is specific or floating
 * @param {string} currentTag - the resolved current tag value, if any
 * @param {string} summaryImageReference - the raw image reference from container summary, if any
 * @param {boolean} digestWatchDefault - the installation default, if configured
 * @returns {boolean}
 */
export function isDigestToWatch(
  watchDigestLabelValue: string,
  ...[parsedImage, isSemver, tagPrecision, currentTag, summaryImageReference, digestWatchDefault]: [
    ParsedImageLike,
    boolean,
    TagPrecision,
    string | undefined,
    string | undefined,
    boolean?,
  ]
) {
  const digestWatchContext: DigestWatchContext = {
    parsedImage,
    isSemver,
    tagPrecision,
    currentTag,
    summaryImageReference,
  };

  if (watchDigestLabelValue !== undefined && watchDigestLabelValue !== '') {
    const shouldWatch = watchDigestLabelValue.toLowerCase() === 'true';
    if (shouldWatch && isDockerHubDomain(parsedImage.domain)) {
      log.warn(
        `Watching digest for image ${parsedImage.path} with domain ${parsedImage.domain ?? 'docker.io'} may result in throttled requests`,
      );
    }
    return shouldWatch;
  }
  return digestWatchDefault ?? shouldWatchDigestForUnlabeledImage(digestWatchContext);
}

export function shouldUpdateDisplayNameFromContainerName(
  newName: string,
  oldName: string,
  oldDisplayName: string | undefined,
) {
  return (
    newName !== '' &&
    oldName !== newName &&
    (oldDisplayName === oldName || oldDisplayName === undefined || oldDisplayName === '')
  );
}

/**
 * How many image and lookup value pairs the ignored-tag warning remembers. Label values come
 * from containers and change as they are recreated, so the record is capped: past it, the
 * least recently warned pair is forgotten and warns again if it comes back.
 */
export const WARNED_LOOKUP_IMAGE_TAGS_MAX_ENTRIES = 1000;

const warnedLookupImageTags = new LruCache<string, true>(WARNED_LOOKUP_IMAGE_TAGS_MAX_ENTRIES);

function warnLookupImageTagIgnored(imageName: string, lookupImage: string) {
  const warnKey = `${imageName}|${lookupImage}`;
  if (warnedLookupImageTags.get(warnKey)) {
    return;
  }
  warnedLookupImageTags.set(warnKey, true);
  log.warn(
    `The tag or digest in dd.registry.lookup.image "${lookupImage}" for image ${imageName} is ignored. Only the registry and image name are used.`,
  );
}

/**
 * A slash-free lookup value (a trailing `@sha256:...` digest is ignored) is a registry hostname only when the part
 * before the first colon is `localhost` or has a dot (`ghcr.io`, `localhost:5000`,
 * `registry.example.com:5000`), the Docker host rule that `isDockerHostSegment` owns. The
 * parser has already rejected an uppercase value by the time this runs. Anything else, such as `telegraf`, `redis:7` or
 * `myregistry:5000`, is a Docker Hub image name. The colon is cut off first because here it
 * starts a tag, not a port.
 */
function isBareRegistryHost(value: string) {
  if (value.includes('/')) {
    return false;
  }
  return isDockerHostSegment(value.split('@', 1)[0].split(':', 1)[0]);
}

/**
 * Build an image candidate used for registry matching and tag lookups.
 * The lookup value can be:
 * - an image reference (preferred): ghcr.io/user/image or library/nginx
 * - a legacy registry url: https://registry-1.docker.io
 */
export function getImageForRegistryLookup(image: ContainerImage) {
  const lookupImage = image.registry.lookupImage || image.registry.lookupUrl || '';
  const lookupImageTrimmed = lookupImage.trim();
  if (lookupImageTrimmed === '') {
    return image;
  }

  // Legacy fallback: support plain registry URL values from older experiments.
  if (/^https?:\/\//i.test(lookupImageTrimmed)) {
    try {
      const lookupUrl = new URL(lookupImageTrimmed).hostname;
      return {
        ...image,
        registry: {
          ...image.registry,
          url: lookupUrl,
        },
      };
    } catch (_error: unknown) {
      log.debug(`Invalid registry lookup URL "${lookupImageTrimmed}" - using image defaults`);
      return image;
    }
  }

  const parsedLookupImage = parse(lookupImageTrimmed);
  const parsedPath = parsedLookupImage.path;
  const parsedDomain = parsedLookupImage.domain;

  // If only a registry hostname was provided, keep the original image name.
  if (parsedPath && !parsedDomain && isBareRegistryHost(lookupImageTrimmed)) {
    // A port (`host:5000`) is dropped silently. Anything else after the colon is not
    // a port and is ignored with a warning.
    const suffix = lookupImageTrimmed.slice(lookupImageTrimmed.indexOf(':') + 1);
    if (
      parsedLookupImage.digest ||
      (lookupImageTrimmed.includes(':') && !/^[0-9]+$/.test(suffix))
    ) {
      warnLookupImageTagIgnored(image.name, lookupImageTrimmed);
    }
    return {
      ...image,
      registry: {
        ...image.registry,
        url: parsedPath,
      },
    };
  }

  if (!parsedPath) {
    return image;
  }

  if (parsedLookupImage.tag || parsedLookupImage.digest) {
    warnLookupImageTagIgnored(image.name, lookupImageTrimmed);
  }

  // A name without a registry or namespace is a Docker Hub library image, as Docker resolves it.
  const lookupName =
    parsedDomain || lookupImageTrimmed.includes('/') ? parsedPath : `library/${parsedPath}`;

  return {
    ...image,
    registry: {
      ...image.registry,
      url: parsedDomain || 'registry-1.docker.io',
    },
    name: lookupName,
  };
}
