import { isRelativeSecurityGateEnabled } from '../../../configuration/index.js';
import log from '../../../log/index.js';
import {
  type Container,
  type ContainerImage,
  type ContainerResult,
  fullName,
  validate as validateContainer,
} from '../../../model/container.js';
import { shouldCollectReleaseMaturity } from '../../../model/maturity-policy.js';
import type Registry from '../../../registries/Registry.js';
import type { RegistryLookupOptions } from '../../../registries/Registry.js';
import * as registry from '../../../registry/index.js';
import { isCredentialedInstance } from '../../../registry/index.js';
import {
  getFastLaneCandidateDigests,
  isSecurityFastLaneEnabled,
} from '../../../security/fast-lane.js';
import { isLocalBaseLookup, isPinGateGoverned } from '../../../tag/family.js';
import { compileFilterRegex } from '../../../tag/filter-regex.js';
import { suggest as suggestTag } from '../../../tag/suggest.js';
import { computeUpdateCandidates } from '../../../tag/update-candidates.js';
import { getErrorMessage } from '../../../util/error.js';
import { LruCache } from '../../../util/lru-cache.js';
import { getTagSuggestionGeneration, trackTagSuggestion } from '../../tag-suggestion-refresh.js';
import { getImageForRegistryLookup } from './docker-helpers.js';
import { ddTagSuggest } from './label.js';
import {
  buildReleaseProofCacheKey,
  getCachedReleaseProofDigest,
  rememberReleaseProofDigest,
} from './release-proof-cache.js';
import {
  getReleaseMaturityEvidenceForContainer,
  getReleaseMaturityLookupCandidates,
  getTagCandidates,
} from './tag-candidates.js';

interface ContainerTagLookupProvider {
  normalizeImage: (image: ContainerImage) => ContainerImage;
  getTags: (image: Container['image'], options?: RegistryLookupOptions) => Promise<string[]>;
  getImageManifestDigest: (
    image: Container['image'],
    digest?: string,
    options?: RegistryLookupOptions,
  ) => Promise<{
    digest?: string;
    indexDigest?: string;
    indexUnverified?: true;
    platformBindingMismatch?: true;
    created?: string;
    softwareVersion?: string;
    version?: number;
  }>;
  getImagePublishedAt?: (
    image: Container['image'],
    tag?: string,
    options?: RegistryLookupOptions,
  ) => Promise<string | undefined>;
  publishedAtIsPushDate?: boolean;
}

/**
 * Build the image view used for registry HTTP queries.
 *
 * The container record stores the *deploy identity* — the image name and
 * registry URL the user actually has running. When a `dd.registry.lookup.image`
 * label diverts tag/manifest lookups to a different image (e.g. a private
 * mirror running `myreg/nextcloud` looking up tags from `library/nextcloud` on
 * Docker Hub), the substitution must only apply at the registry-query
 * boundary. This helper performs that substitution and applies the matched
 * provider's URL/path normalization (e.g. `https://.../v2`, `library/` prefix)
 * so the call site receives an image ready for HTTP requests without mutating
 * the container's deploy identity.
 */
function getImageForRegistryQuery(
  image: ContainerImage,
  registryProvider: Pick<ContainerTagLookupProvider, 'normalizeImage'>,
): ContainerImage {
  return registryProvider.normalizeImage(getImageForRegistryLookup(image));
}

export interface ContainerWatchLogger {
  error: (message: string) => void;
  warn: (message: string) => void;
  debug: (message: string) => void;
}

function filterTagsForDigestComparison(
  container: Container,
  tags: string[],
  logContainer: Pick<ContainerWatchLogger, 'warn'>,
): string[] {
  let filteredTags = tags.filter(
    (tag) => tag !== '' && !tag.startsWith('sha') && !tag.endsWith('.sig'),
  );

  const includeTagsRegex = container.includeTags
    ? compileFilterRegex(container.includeTags, logContainer)
    : null;
  if (includeTagsRegex) {
    filteredTags = filteredTags.filter((tag) => includeTagsRegex.test(tag));
  }

  const excludeTagsRegex = container.excludeTags
    ? compileFilterRegex(container.excludeTags, logContainer)
    : null;
  if (excludeTagsRegex) {
    filteredTags = filteredTags.filter((tag) => !excludeTagsRegex.test(tag));
  }

  return filteredTags;
}

function resolveDigestComparisonTag(
  container: Container,
  tags: string[],
  logContainer: ContainerWatchLogger,
): string | undefined {
  const filteredTags = filterTagsForDigestComparison(container, tags, logContainer);
  if (filteredTags.length === 0) {
    return undefined;
  }

  const latestTag = filteredTags.find((tag) => tag.toLowerCase() === 'latest');
  if (latestTag) {
    return latestTag;
  }

  const suggestedTag = suggestTag(
    {
      includeTags: container.includeTags,
      excludeTags: container.excludeTags,
      image: {
        ...container.image,
        tag: {
          ...container.image.tag,
          value: 'latest',
          semver: false,
        },
      },
    },
    filteredTags,
    logContainer,
  );
  if (suggestedTag) {
    return suggestedTag;
  }

  return [...filteredTags].sort((left, right) => right.localeCompare(left))[0];
}

function getRegistries(): Record<string, Registry> {
  return registry.getState().registry;
}

/**
 * Pick the best-matching registry provider for an image.
 *
 * When multiple providers match (e.g. both `ghcr.public` and `ghcr.token`
 * match `ghcr.io` images), credentialed instances win over anonymous ones so
 * the user's PAT is always preferred. Within a tier, instances are sorted
 * alphabetically by name for deterministic selection regardless of object
 * insertion order.
 */
function pickRegistryProvider(image: ContainerImage): Registry | undefined {
  const matches = Object.values(getRegistries()).filter((p) => p.match(image));
  if (matches.length === 0) {
    return undefined;
  }
  if (matches.length === 1) {
    return matches[0];
  }

  const isCredentialed = (p: Registry): boolean => isCredentialedInstance(p.configuration);

  const credentialed = matches.filter(isCredentialed).sort((a, b) => a.name.localeCompare(b.name));
  if (credentialed.length > 0) {
    log.debug(
      `Routing ${image.name} to credentialed ${credentialed[0].getId()} (${matches.length} matched)`,
    );
    return credentialed[0];
  }

  const anonymous = matches.slice().sort((a, b) => a.name.localeCompare(b.name));
  log.debug(`Routing ${image.name} to anonymous ${anonymous[0].getId()} (no credentialed match)`);
  return anonymous[0];
}

export function normalizeContainer(container: Container) {
  const containerWithNormalizedImage = {
    ...container,
    image: {
      ...container.image,
      registry: { ...container.image.registry },
    },
  };
  const imageForMatching = getImageForRegistryLookup(containerWithNormalizedImage.image);
  const registryProvider = pickRegistryProvider(imageForMatching);
  if (registryProvider) {
    // `image.name` is the deploy identity — what gets written to compose
    // files, recreated, and shown in the UI. We must not overwrite it with
    // the lookup-substituted view or any provider name mutation.
    containerWithNormalizedImage.image.registry.name = registryProvider.getId();
    // `image.name` and `image.registry.url` must reflect the provider's
    // canonical forms when the deploy image itself belongs to this provider.
    // For Docker Hub: un-prefixed names like `nginx` become `library/nginx`,
    // and the URL is rewritten from `docker.io` to `https://registry-1.docker.io/v2`.
    // Registry HTTP callers, getImageFullName, the Prometheus image_name and
    // image_registry_url labels, and the Docker trigger's self-update helper
    // all rely on these canonical forms.
    //
    // Exception: when a dd.registry.lookup.image label diverts queries to a
    // different registry than the deploy registry (e.g. harbor.example.com mirror
    // looking up tags from Docker Hub), neither the name nor the URL should be
    // rewritten — the deploy identity must be preserved as-is. This is the fix
    // for #336. We detect this by checking whether the provider also matches the
    // deploy image directly; if it does not, the lookup label is doing the
    // diversion and both fields are left untouched.
    if (registryProvider.match(containerWithNormalizedImage.image)) {
      const normalized = registryProvider.normalizeImage(containerWithNormalizedImage.image);
      containerWithNormalizedImage.image.name = normalized.name;
      containerWithNormalizedImage.image.registry.url = normalized.registry.url;
    }
  } else {
    log.warn(`${fullName(container)} - No Registry Provider found`);
    containerWithNormalizedImage.image.registry.name = 'unknown';
  }
  return validateContainer(containerWithNormalizedImage);
}

/**
 * Resolve the registry provider for a container from the registry the queries
 * will actually hit: the lookup-substituted image, not the provider name stored
 * with the container. A stored name can be stale (classification changed between
 * versions, or the lookup label was edited), and the provider chosen here supplies
 * the credentials, so it has to be the one matched against the requested URL.
 */
function resolveRegistryProvider(container: Container): Registry | undefined {
  return pickRegistryProvider(getImageForRegistryLookup(container.image));
}

/**
 * The platform and index digests of a new tag, for the security fast lane and the relative
 * security gate. Only these two are taken from the lookup: `created` stays out, because without
 * digest watch it would read as a registry-side update of the running tag. The platform digest
 * is the one picked for this container's architecture and OS, as digest watch picks it.
 *
 * Fails closed to `undefined`, which leaves the update exactly as it was found, with no fast lane
 * and no relative verdict for it: on a failed lookup, on anything that is not a real content
 * digest, and when the platform was reached through a manifest list whose digest couldn't be
 * verified, which must not pass for a single-arch image.
 */
async function resolveTagCandidateDigests(
  container: Container,
  registryProvider: ContainerTagLookupProvider,
  candidateTag: string,
  lookupOptions: RegistryLookupOptions,
  logContainer: ContainerWatchLogger,
): Promise<{ digest: string; indexDigest?: string } | undefined> {
  const queryImage = getImageForRegistryQuery(
    { ...container.image, tag: { ...container.image.tag, value: candidateTag } },
    registryProvider,
  );
  try {
    const remote = await registryProvider.getImageManifestDigest(
      queryImage,
      undefined,
      lookupOptions,
    );
    if (remote.indexUnverified || remote.platformBindingMismatch) {
      logContainer.debug(
        `Candidate digest skipped for ${candidateTag}: its platform digest could not be bound to a verified manifest list`,
      );
      return undefined;
    }
    return getFastLaneCandidateDigests(remote);
  } catch (error: unknown) {
    logContainer.warn(
      `Candidate digest lookup failed for ${candidateTag} (${getErrorMessage(error)})`,
    );
    return undefined;
  }
}

/**
 * Resolve remote digest information when digest watching is enabled.
 * Updates `container.image.digest.value` and populates digest/created on `result`.
 *
 * When the remote manifest is a v2 (manifest-list-capable) reference, a
 * single local anchor (`container.image.digest.repo`) is not always the
 * right one to normalize against: a local Docker image can carry several
 * `repo@digest` RepoDigests entries for one Image ID (pull/retag
 * accumulation), and `container.image.digest.repoDigests` — populated in
 * `docker-image-details-orchestration.ts` via `getOrderedRepoDigests` — holds
 * the full ordered candidate list (#669). This compares every candidate in
 * order (cheap raw match first, then a normalize-and-compare registry call
 * per remaining candidate) instead of trusting a single anchor, and
 * re-anchors `container.image.digest.repo` to whichever candidate actually
 * matched so a store poisoned with a stale/wrong anchor self-heals.
 */
async function handleDigestWatch(
  container: Container,
  registryProvider: ContainerTagLookupProvider,
  tagsCandidates: string[],
  result: ContainerResult,
  lookupOptions: RegistryLookupOptions,
) {
  const imageToGetDigestFrom =
    tagsCandidates.length > 0
      ? {
          ...container.image,
          tag: { ...container.image.tag, value: tagsCandidates[0] },
        }
      : container.image;

  const queryImage = getImageForRegistryQuery(imageToGetDigestFrom, registryProvider);
  const remoteDigest = await registryProvider.getImageManifestDigest(
    queryImage,
    undefined,
    lookupOptions,
  );

  result.digest = remoteDigest.digest;
  // Always set together with the digest it belongs to, so a stale index never pairs with a new
  // platform digest. When the registry reports the platform digest isn't the entry the verified
  // list selects for it, the pair isn't bound: keep the platform digest and drop the index, so the
  // fast-lane and maturity install guards only accept a pull that matches the platform digest.
  if (remoteDigest.indexDigest !== undefined && !remoteDigest.platformBindingMismatch) {
    result.indexDigest = remoteDigest.indexDigest;
  } else {
    delete result.indexDigest;
  }
  result.created = remoteDigest.created;
  if (remoteDigest.softwareVersion) {
    result.softwareVersion = remoteDigest.softwareVersion;
  }

  if (remoteDigest.version !== 2) {
    container.image.digest.value = container.image.digest.repo;
    return;
  }

  const { repoDigests } = container.image.digest;
  const anchors: string[] =
    repoDigests && repoDigests.length > 0
      ? repoDigests
      : // findNewVersion only calls handleDigestWatch when digest.repo is
        // truthy (`container.image.digest.watch && container.image.digest.repo`),
        // so this legacy fallback always has exactly one entry.
        [container.image.digest.repo as string];

  // Cheap path: a raw anchor already equal to the remote digest needs no
  // registry call at all — this also covers today's single-anchor case with
  // no behavior change beyond skipping one now-redundant lookup. Discovery
  // seeds anchors with the RepoDigest, which is the manifest-list (index)
  // digest, so an anchor equal to the remote index digest is the same raw
  // match even though result.digest holds the platform digest.
  const rawMatch = anchors.find(
    (anchor) =>
      anchor === result.digest ||
      (remoteDigest.indexDigest !== undefined && anchor === remoteDigest.indexDigest),
  );
  if (rawMatch !== undefined) {
    container.image.digest.value = result.digest;
    container.image.digest.repo = rawMatch;
    return;
  }

  let firstNormalizedValue: string | undefined;
  let hasNormalizedValue = false;
  let lastError: unknown;

  for (const anchor of anchors) {
    try {
      const normalized = await registryProvider.getImageManifestDigest(
        queryImage,
        anchor,
        lookupOptions,
      );
      if (!hasNormalizedValue) {
        firstNormalizedValue = normalized.digest;
        hasNormalizedValue = true;
      }
      if (normalized.digest === result.digest) {
        container.image.digest.value = result.digest;
        container.image.digest.repo = anchor;
        return;
      }
    } catch (error: unknown) {
      // A GC'd/unreachable manifest for this anchor is itself evidence the
      // anchor is stale — skip it and keep trying the remaining candidates.
      lastError = error;
    }
  }

  if (!hasNormalizedValue) {
    // Every candidate failed to normalize — propagate the failure so
    // findNewVersion records it as lookupError, rather than silently coercing
    // a total failure into "no update". When the tag is unchanged, clear the
    // remote platform digest and its index first: digest.value is still the
    // local index digest here, and comparing that against the platform digest
    // would report a false update. The `!== undefined` guards in the container
    // model then suppress the digest verdict, and watchContainer keeps any
    // previous verdict. A newer tag already decides the verdict by itself, so
    // its candidate digest stays for identity, approval and trigger consumers.
    if (result.tag === container.image.tag.value) {
      result.unresolvedDigest = result.digest;
      delete result.digest;
      delete result.indexDigest;
    }
    throw lastError;
  }

  // No anchor matched: preserve today's semantics for a genuine same-tag
  // republish by flagging an update against the first anchor's normalized
  // value.
  container.image.digest.value = firstNormalizedValue;
}

async function resolveAliasReleaseMaturity(
  container: Container,
  tags: string[],
  result: ContainerResult,
  registryProvider: ContainerTagLookupProvider,
  lookupOptions: RegistryLookupOptions,
  logger: ContainerWatchLogger,
) {
  if (!result.digest) return;
  for (const source of getReleaseMaturityLookupCandidates(container, tags, logger)) {
    try {
      const image = { ...container.image, tag: { ...container.image.tag, value: source.tag } };
      const queryImage = getImageForRegistryQuery(image, registryProvider);
      const cacheKey = buildReleaseProofCacheKey({
        registry: container.image.registry.name,
        registryUrl: queryImage.registry.url,
        imageName: queryImage.name,
        os: queryImage.os,
        architecture: queryImage.architecture,
        variant: queryImage.variant,
        tag: source.tag,
      });
      let proofDigest = getCachedReleaseProofDigest(cacheKey, result.digest);
      if (proofDigest === undefined) {
        const manifest = await registryProvider.getImageManifestDigest(
          queryImage,
          undefined,
          lookupOptions,
        );
        proofDigest = manifest.digest;
        if (proofDigest) {
          rememberReleaseProofDigest(cacheKey, proofDigest, result.digest);
        }
      }
      if (proofDigest === result.digest) {
        result.releaseMaturity = getReleaseMaturityEvidenceForContainer(
          container,
          tags,
          { tag: source.tag },
          logger,
        );
        return;
      }
    } catch (error: unknown) {
      logger.warn(`Release version proof lookup failed (${getErrorMessage(error)})`);
    }
  }
}

/**
 * Whether the registry still serves the manifest `digest` of this container's lookup image.
 * A tag move can leave an old digest untagged, and a registry is free to drop untagged
 * manifests, so a lag target is only adopted while this holds. Resolves false only when the
 * registry says the manifest is gone (404, or no registry configured); a rate limit, timeout
 * or outage rejects, so the caller can tell "gone" from "could not ask".
 */
export async function probeManifestDigest(
  container: Container,
  digest: string,
  options: RegistryLookupOptions = {},
): Promise<boolean> {
  const registryProvider = resolveRegistryProvider(container);
  if (!registryProvider) {
    return false;
  }
  try {
    await registryProvider.getImageManifestDigest(
      getImageForRegistryQuery(container.image, registryProvider),
      digest,
      options,
    );
    return true;
  } catch (error: unknown) {
    if ((error as { response?: { status?: unknown } })?.response?.status === 404) {
      return false;
    }
    throw error;
  }
}

export interface FindNewVersionOptions {
  pinInfoEnabled?: boolean;
  collectReleaseMaturity?: boolean;
  useRegistryPollCache?: boolean;
}

type SuggestionEntry = {
  value: string | null;
  expires: number;
  generation: number;
  /** Order the lookups started listing in: two of one generation can overlap. */
  sequence: number;
};
let suggestionSequence = 0;
const suggestionCaches = new WeakMap<
  ContainerTagLookupProvider,
  LruCache<string, SuggestionEntry>
>();
const suggestionTtlMs = 24 * 60 * 60 * 1000;

function isTagSuggestionDisabled(container: Container): boolean {
  return container.labels?.[ddTagSuggest]?.trim().toLowerCase() === 'false';
}

function getSuggestionCache(provider: ContainerTagLookupProvider) {
  let cache = suggestionCaches.get(provider);
  if (!cache) {
    cache = new LruCache(2048);
    suggestionCaches.set(provider, cache);
  }
  return cache;
}

// The only cache write. Lookups overlap, so one never replaces what a later one listed, and
// is given that newer suggestion instead of its own.
function writeSuggestion(
  cache: LruCache<string, SuggestionEntry>,
  key: string,
  entry: SuggestionEntry,
): string | null {
  const current = cache.get(key);
  if (current && current.sequence > entry.sequence) {
    return current.value;
  }
  // A later lookup that failed may have marked the entry with a newer generation.
  const generation = Math.max(entry.generation, current?.generation ?? entry.generation);
  cache.set(key, { ...entry, generation });
  return entry.value;
}

// A failed refresh keeps what is cached now, which another check may have stored while this
// one was listing, and later polls don't retry it.
function keepCachedSuggestion(
  cache: LruCache<string, SuggestionEntry>,
  key: string,
  generation: number,
): string | null {
  const current = cache.get(key);
  if (!current || current.expires <= Date.now()) {
    return null;
  }
  return writeSuggestion(cache, key, { ...current, generation });
}

async function loadComparisonTags(
  container: Container,
  provider: ContainerTagLookupProvider,
  options: RegistryLookupOptions,
  logger: ContainerWatchLogger,
  policy: { pinInfoEnabled: boolean; collectMaturity: boolean },
) {
  const image = getImageForRegistryQuery(container.image, provider);
  const tag = container.image.tag;
  const suggestionDisabled = isTagSuggestionDisabled(container);
  // The cache answers only an unfiltered latest or untagged watch, so only those may fill it.
  const latestOrUntagged = tag.value.trim().toLowerCase() === 'latest' || tag.value.trim() === '';
  const usesSuggestionCache = !suggestionDisabled && !container.includeTags && latestOrUntagged;
  const key = JSON.stringify([image.registry.url, image.name, container.excludeTags]);
  // Read before listing, so a "check now" that lands meanwhile still counts as newer.
  const generation = getTagSuggestionGeneration();
  const sequence = ++suggestionSequence;
  const rememberSuggestion = (value: string | null) =>
    writeSuggestion(getSuggestionCache(provider), key, {
      value,
      expires: Date.now() + suggestionTtlMs,
      generation,
      sequence,
    });
  // A newer check can finish while the caller is still looking up digests or dates.
  const comparisonTags = (tags: string[] | undefined, fallback: string | null) => ({
    tags,
    readSuggestion: () => {
      const current = usesSuggestionCache ? getSuggestionCache(provider).get(key) : undefined;
      return current && (current.sequence > sequence || current.expires > Date.now())
        ? current.value
        : fallback;
    },
  });
  const decisionNeedsTags =
    policy.collectMaturity ||
    Boolean(container.includeTags) ||
    (tag.semver && (policy.pinInfoEnabled || !isPinGateGoverned(container)));
  if (!options.usePollCycleCache || decisionNeedsTags) {
    let tags: string[];
    try {
      tags = await provider.getTags(image, options);
    } catch (error) {
      // A recheck of a digest-only latest watch lists for the suggestion alone, so a failed list
      // must not stop its digest check.
      const hasDigestCheck = container.image.digest.watch && container.image.digest.repo;
      if (decisionNeedsTags || !latestOrUntagged || !hasDigestCheck) {
        throw error;
      }
      logger.debug(`Tag suggestion unavailable (${getErrorMessage(error)})`);
      const suggestion = usesSuggestionCache
        ? keepCachedSuggestion(getSuggestionCache(provider), key, generation)
        : null;
      return comparisonTags(undefined, suggestion);
    }
    const listed = suggestionDisabled ? null : suggestTag(container, tags, logger);
    const suggestion = usesSuggestionCache ? rememberSuggestion(listed) : listed;
    return comparisonTags(tags, suggestion);
  }

  // Only the badge needs a list on a digest-only latest watch. Never reuse it for update decisions.
  if (!usesSuggestionCache) {
    return comparisonTags(undefined, null);
  }
  const cache = getSuggestionCache(provider);
  const cached = cache.get(key);
  const unexpired = cached && cached.expires > Date.now() ? cached : undefined;
  if (unexpired?.generation === generation) {
    return comparisonTags(undefined, unexpired.value);
  }
  let tags: string[];
  try {
    tags = await provider.getTags(image, options);
  } catch (error) {
    logger.debug(`Tag suggestion unavailable (${getErrorMessage(error)})`);
    return comparisonTags(undefined, keepCachedSuggestion(cache, key, generation));
  }
  const suggestion = rememberSuggestion(suggestTag(container, tags, logger));
  return comparisonTags(tags, suggestion);
}

export async function findNewVersion(
  container: Container,
  logContainer: ContainerWatchLogger,
  options: FindNewVersionOptions = {},
): Promise<ContainerResult> {
  const { pinInfoEnabled = true, useRegistryPollCache = false } = options;
  const lookupOptions: RegistryLookupOptions = {
    usePollCycleCache: useRegistryPollCache,
  };
  const registryProvider: ContainerTagLookupProvider | undefined =
    resolveRegistryProvider(container);
  if (!registryProvider) {
    logContainer.error(`Unsupported registry (${container.image.registry.name})`);
    return {
      tag: container.image.tag.value,
      lookupError: `no configured registry matches ${container.image.registry.url || container.image.registry.name}`,
    };
  }

  const result: ContainerResult = { tag: container.image.tag.value };

  const currentTag = container.image.tag.value;
  const isDigestOnlyTag = currentTag.startsWith('sha256:');

  // Digest-pinned images cannot do tag comparison, but they can still use
  // digest watch to compare the currently pinned digest against the registry.
  if (isDigestOnlyTag) {
    logContainer.debug('Digest-only image — no tag available for version comparison');
    result.noUpdateReason = 'Running by digest — no tag to compare';

    if (container.image.digest.watch && container.image.digest.repo) {
      const tags = await registryProvider.getTags(
        getImageForRegistryQuery(container.image, registryProvider),
        lookupOptions,
      );
      const comparisonTag = resolveDigestComparisonTag(container, tags, logContainer);

      if (comparisonTag) {
        await handleDigestWatch(
          container,
          registryProvider,
          [comparisonTag],
          result,
          lookupOptions,
        );
        try {
          if (typeof registryProvider.getImagePublishedAt === 'function') {
            const publishedAt = await registryProvider.getImagePublishedAt(
              getImageForRegistryQuery(container.image, registryProvider),
              comparisonTag,
              lookupOptions,
            );
            if (typeof publishedAt === 'string') {
              result.publishedAt = publishedAt;
              if (registryProvider.publishedAtIsPushDate === true) {
                result.publishedAtTrusted = true;
              }
            }
          }
        } catch (error: unknown) {
          if (typeof logContainer.warn === 'function') {
            logContainer.warn(`Remote publish date lookup failed (${getErrorMessage(error)})`);
          }
        }
      } else {
        logContainer.debug('Digest-only image — no registry tag candidate available');
      }
    }

    return result;
  }

  // Unknown tags do not provide enough information for either tag or digest
  // comparison, so keep the previous no-update behavior.
  if (currentTag === 'unknown') {
    logContainer.debug('Digest-only image — no tag available for version comparison');
    result.noUpdateReason = 'Running by digest — no tag to compare';
    return result;
  }

  // Locally-built images (docker build / docker load) have no RepoDigests, so
  // there's no registry-hosted reference to query — calling getTags would just
  // 401/404 against an anonymous token and get counted as a watch error (the
  // macvlan-incident nightly-error-count spam). isLocalImage is derived once at
  // discovery/refresh time from the live Docker image inspect (empty
  // RepoDigests), NOT from digest.repo directly: many registry-backed
  // containers simply have digest watching disabled and never populate
  // digest.repo, so gating on its absence would wrongly skip real registries.
  //
  // Exception: an explicit dd.registry.lookup.image label declares the upstream
  // base the user built from, so that reference is a real registry target. The
  // lookup then reports base image updates (notification-only, see
  // isLocalBuildContainer guards in the update actions).
  if (container.image.isLocalImage && !isLocalBaseLookup(container)) {
    logContainer.debug('Locally-built image (no repository digest) — registry not queried');
    result.noUpdateReason = 'Locally-built image (no repository digest) — registry not queried';
    return result;
  }

  const collectMaturity =
    options.collectReleaseMaturity === true || shouldCollectReleaseMaturity(container);
  const comparisonTags = await loadComparisonTags(
    container,
    registryProvider,
    lookupOptions,
    logContainer,
    { pinInfoEnabled, collectMaturity },
  );

  const { tags: availableTags } = comparisonTags;
  const tags = availableTags ?? [];
  const {
    tags: tagsCandidates,
    noUpdateReason,
    insight,
    error: tagFilterError,
  } = getTagCandidates(container, tags, logContainer, pinInfoEnabled);
  if (tagFilterError) {
    result.lookupError = tagFilterError;
  }
  if (noUpdateReason) {
    result.noUpdateReason = noUpdateReason;
  }
  // #498: the pin-gate informational insight is additive only — it must never
  // affect result.tag/updateAvailable/updateKind or trigger dispatch.
  if (insight) {
    result.updateInsight = insight;
  }

  // The first one in the array is the highest. Record this before the digest
  // watch below: it's derived purely from semver comparison against the tag
  // list, so a digest lookup failure must never erase an already-found tag.
  if (tagsCandidates && tagsCandidates.length > 0) {
    [result.tag] = tagsCandidates;
  }

  // Must watch digest? => Find local/remote digests on registry
  if (container.image.digest.watch && container.image.digest.repo) {
    try {
      await handleDigestWatch(container, registryProvider, tagsCandidates, result, lookupOptions);
    } catch (error: unknown) {
      const errorMessage = getErrorMessage(error);
      logContainer.warn(`Digest watch failed (${errorMessage})`);
      result.lookupError = errorMessage;
    }
  }

  // The security fast lane binds its scan and the install check to the candidate's digests, and
  // the relative gate clears a blocked running image only on a candidate scan bound to one.
  // Digest watch is the only other thing that resolves them, so a tag update without it gets them
  // here, for those containers only, so no other container pays for the lookup. They are kept
  // apart from `result` until the release-maturity probe below has run: a recorded digest is
  // what switches that probe on, and it must not be switched on for this lookup's sake.
  const candidateDigests =
    tagsCandidates.length > 0 &&
    !(container.image.digest.watch && container.image.digest.repo) &&
    (isSecurityFastLaneEnabled(container) ||
      (container.security?.scan?.status === 'blocked' && isRelativeSecurityGateEnabled()))
      ? await resolveTagCandidateDigests(
          container,
          registryProvider,
          tagsCandidates[0],
          lookupOptions,
          logContainer,
        )
      : undefined;

  // Per-type candidates are additive: the primary result.tag above is untouched.
  // Only tag updates have types; digest-only and non-semver updates keep just
  // the primary. Recorded only when two or more types are on offer, since a
  // lone candidate is the primary. The primary's digests are the only ones the
  // lookup resolves.
  if (container.image.tag.semver && tagsCandidates && tagsCandidates.length > 0) {
    // The controller's hint asks for evidence on a container whose own policy doesn't show it
    // (an agent's), the same as it does for the primary's alias probe below.
    const collectReleaseMaturity =
      options.collectReleaseMaturity === true || shouldCollectReleaseMaturity(container);
    const updateCandidates = computeUpdateCandidates(
      tagsCandidates,
      container.image.tag.value,
      container.transformTags,
      candidateDigests
        ? { tag: result.tag, ...candidateDigests }
        : { tag: result.tag, digest: result.digest, indexDigest: result.indexDigest },
      // A candidate picked in the primary's place has to be judged on its own release count,
      // from the tag list already in hand. Only needed when a policy counts releases, or the
      // controller asks for it.
      collectReleaseMaturity
        ? (candidateTag) =>
            getReleaseMaturityEvidenceForContainer(
              container,
              tags,
              { tag: candidateTag },
              logContainer,
            )
        : undefined,
    );
    if (updateCandidates) {
      result.updateCandidates = updateCandidates;
    }
  }

  const releaseMaturity =
    availableTags && getReleaseMaturityEvidenceForContainer(container, tags, result, logContainer);
  if (releaseMaturity) {
    result.releaseMaturity = releaseMaturity;
  }

  if (!result.releaseMaturity && collectMaturity) {
    await resolveAliasReleaseMaturity(
      container,
      tags,
      result,
      registryProvider,
      lookupOptions,
      logContainer,
    );
  }

  if (candidateDigests) {
    result.digest = candidateDigests.digest;
    if (candidateDigests.indexDigest !== undefined) {
      result.indexDigest = candidateDigests.indexDigest;
    }
  }

  const publishedTag = result.tag || container.image.tag.value;
  try {
    if (typeof registryProvider.getImagePublishedAt === 'function') {
      const publishedAt = await registryProvider.getImagePublishedAt(
        getImageForRegistryQuery(container.image, registryProvider),
        publishedTag,
        lookupOptions,
      );
      if (typeof publishedAt === 'string') {
        result.publishedAt = publishedAt;
        if (registryProvider.publishedAtIsPushDate === true) {
          result.publishedAtTrusted = true;
        }
      }
    }
  } catch (error: unknown) {
    if (typeof logContainer.warn === 'function') {
      logContainer.warn(`Remote publish date lookup failed (${getErrorMessage(error)})`);
    }
  }

  trackTagSuggestion(result, comparisonTags.readSuggestion);

  return result;
}
